import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { IntroRepository, IntroRepositoryError } from "../dist/intros/intro-repository.js";

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "cuebot-intro-repo-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test("IntroRepository - settings defaults and update round-trip", async () => {
  await withTempDir(async (tempDir) => {
    const repo = new IntroRepository(tempDir);
    const guildId = "guild-123";

    const defaults = await repo.getSettings(guildId);
    assert.equal(defaults.guildId, guildId);
    assert.equal(defaults.enabled, false);
    assert.deepEqual(defaults.reviewerRoleIds, []);
    assert.equal(defaults.maxDurationMs, 10_000);
    assert.equal(defaults.cooldownMs, 300_000);

    const updated = await repo.updateSettings(guildId, {
      enabled: true,
      cooldownMs: 60_000,
      reviewerRoleIds: ["role-1", "role-2"]
    });

    assert.equal(updated.enabled, true);
    assert.equal(updated.cooldownMs, 60_000);
    assert.deepEqual(updated.reviewerRoleIds, ["role-1", "role-2"]);

    // Reload from fresh repository instance
    const freshRepo = new IntroRepository(tempDir);
    const reloaded = await freshRepo.getSettings(guildId);
    assert.equal(reloaded.enabled, true);
    assert.equal(reloaded.cooldownMs, 60_000);
    assert.deepEqual(reloaded.reviewerRoleIds, ["role-1", "role-2"]);
  });
});

test("IntroRepository - asset creation, approval, and active intro flow", async () => {
  await withTempDir(async (tempDir) => {
    const repo = new IntroRepository(tempDir);
    const guildId = "guild-100";
    const memberId = "member-200";
    const reviewerId = "reviewer-300";

    // Create dummy audio file inside tempDir/guild-100/member-200/
    const audioDir = path.join(tempDir, guildId, memberId);
    await mkdir(audioDir, { recursive: true });
    const audioFile = path.join(audioDir, "intro-1.opus");
    await writeFile(audioFile, "dummy audio content");

    const created = await repo.createAsset({
      guildId,
      memberId,
      submittedByUserId: memberId,
      sourceType: "discord_attachment",
      filePath: audioFile,
      durationMs: 5000,
      sizeBytes: 100
    });

    assert.equal(created.status, "pending");
    assert.equal(created.guildId, guildId);
    assert.equal(created.memberId, memberId);

    // Active intro before approval must return undefined
    const activeBefore = await repo.getActiveIntro(guildId, memberId);
    assert.equal(activeBefore, undefined);

    // Setting unapproved asset as active should throw not_approved
    await assert.rejects(
      async () => {
        await repo.setActiveIntro(guildId, memberId, created.id);
      },
      (err) => err instanceof IntroRepositoryError && err.code === "not_approved"
    );

    const approved = await repo.approveAsset(guildId, created.id, reviewerId);
    assert.equal(approved.status, "approved");

    // Approved intros are reusable library assets: one intro can be assigned
    // to more than one member.
    const sharedState = await repo.setActiveIntro(guildId, "other-member", created.id);
    assert.equal(sharedState.activeAssetId, created.id);
    assert.equal((await repo.getActiveIntro(guildId, "other-member"))?.id, created.id);

    // Set active intro
    const activeState = await repo.setActiveIntro(guildId, memberId, created.id);
    assert.equal(activeState.activeAssetId, created.id);

    // getActiveIntro should now return approved asset
    const activeAsset = await repo.getActiveIntro(guildId, memberId);
    assert.equal(activeAsset?.id, created.id);
    assert.equal(activeAsset?.status, "approved");
  });
});

test("IntroRepository - getActiveIntro returns undefined when audio file is missing on disk", async () => {
  await withTempDir(async (tempDir) => {
    const repo = new IntroRepository(tempDir);
    const guildId = "guild-100";
    const memberId = "member-200";

    const audioDir = path.join(tempDir, guildId, memberId);
    await mkdir(audioDir, { recursive: true });
    const audioFile = path.join(audioDir, "vanishing.opus");
    await writeFile(audioFile, "dummy audio content");

    const asset = await repo.createAsset({
      guildId,
      memberId,
      submittedByUserId: memberId,
      sourceType: "discord_attachment",
      filePath: audioFile,
      durationMs: 5000,
      sizeBytes: 100
    });

    await repo.approveAsset(guildId, asset.id, "reviewer-1", { activate: true });
    assert.equal((await repo.getActiveIntro(guildId, memberId))?.id, asset.id);

    // The audio disappears from disk outside CueBot.
    await rm(audioFile);
    const active = await repo.getActiveIntro(guildId, memberId);
    assert.equal(active, undefined);
  });
});

test("IntroRepository - approval is refused for missing or rejected audio", async () => {
  await withTempDir(async (tempDir) => {
    const repo = new IntroRepository(tempDir);
    const guildId = "guild-approve";
    const memberId = "member-approve";

    const audioDir = path.join(tempDir, guildId, memberId);
    await mkdir(audioDir, { recursive: true });
    const audioFile = path.join(audioDir, "intro.opus");
    await writeFile(audioFile, "dummy audio content");

    const ghost = await repo.createAsset({
      guildId,
      memberId,
      submittedByUserId: memberId,
      sourceType: "discord_attachment",
      filePath: path.join(audioDir, "never-written.opus"),
      durationMs: 5000,
      sizeBytes: 100
    });

    await assert.rejects(
      async () => repo.approveAsset(guildId, ghost.id, "reviewer-1"),
      (err) => err instanceof IntroRepositoryError && err.code === "not_found"
    );

    const asset = await repo.createAsset({
      guildId,
      memberId,
      submittedByUserId: memberId,
      sourceType: "discord_attachment",
      filePath: audioFile,
      durationMs: 5000,
      sizeBytes: 100
    });

    await repo.rejectAsset(guildId, asset.id, "reviewer-1", "no");
    assert.equal(existsSync(audioFile), false);

    // Rejection deleted the audio, so approving it afterwards would create an
    // "approved" intro that can never play.
    await assert.rejects(
      async () => repo.approveAsset(guildId, asset.id, "reviewer-1"),
      (err) => err instanceof IntroRepositoryError && err.code === "invalid_state"
    );
  });
});

test("IntroRepository - concurrent writes to a guild do not lose updates", async () => {
  await withTempDir(async (tempDir) => {
    const repo = new IntroRepository(tempDir);
    const guildId = "guild-concurrent";
    const playedAt = new Date("2026-07-31T12:00:00.000Z");

    await Promise.all([
      repo.markIntroPlayed(guildId, "member-1", playedAt),
      repo.updateSettings(guildId, { enabled: true, cooldownMs: 42_000 }),
      repo.markIntroPlayed(guildId, "member-2", playedAt)
    ]);

    const fresh = new IntroRepository(tempDir);
    const settings = await fresh.getSettings(guildId);

    assert.equal(settings.enabled, true, "settings write survived");
    assert.equal(settings.cooldownMs, 42_000);
    assert.equal(await fresh.isOnCooldown(guildId, "member-1", playedAt), true);
    assert.equal(await fresh.isOnCooldown(guildId, "member-2", playedAt), true);
  });
});

test("IntroRepository - a damaged index is preserved instead of silently overwritten", async () => {
  await withTempDir(async (tempDir) => {
    const repo = new IntroRepository(tempDir);
    const guildId = "guild-corrupt";

    await repo.updateSettings(guildId, { enabled: true });
    const indexPath = path.join(tempDir, guildId, "index.json");
    await writeFile(indexPath, "{ this is not json");

    const settings = await repo.getSettings(guildId);
    assert.equal(settings.enabled, false, "falls back to safe defaults");

    const preserved = (await readdir(path.join(tempDir, guildId))).filter((name) =>
      name.includes(".corrupt-")
    );
    assert.equal(preserved.length, 1, "the damaged file is kept for recovery");
  });
});

test("IntroRepository - never unlinks a file outside its storage directory", async () => {
  await withTempDir(async (tempDir) => {
    const storageDir = path.join(tempDir, "intros");
    const outsideFile = path.join(tempDir, "important.opus");
    await mkdir(storageDir, { recursive: true });
    await writeFile(outsideFile, "not ours to delete");

    const repo = new IntroRepository(storageDir);
    const guildId = "guild-escape";

    const asset = await repo.createAsset({
      guildId,
      memberId: "member-escape",
      submittedByUserId: "member-escape",
      sourceType: "discord_attachment",
      filePath: outsideFile,
      durationMs: 5000,
      sizeBytes: 100
    });

    await repo.rejectAsset(guildId, asset.id, "reviewer-1", "escaping");
    assert.equal(existsSync(outsideFile), true);

    await repo.deleteAsset(guildId, asset.id);
    assert.equal(existsSync(outsideFile), true);
  });
});

test("IntroRepository - rejection removes audio file and clears active intro", async () => {
  await withTempDir(async (tempDir) => {
    const repo = new IntroRepository(tempDir);
    const guildId = "guild-100";
    const memberId = "member-200";

    const audioDir = path.join(tempDir, guildId, memberId);
    await mkdir(audioDir, { recursive: true });
    const audioFile = path.join(audioDir, "intro-reject.opus");
    await writeFile(audioFile, "audio file content");

    const asset = await repo.createAsset({
      guildId,
      memberId,
      submittedByUserId: memberId,
      sourceType: "discord_attachment",
      filePath: audioFile,
      durationMs: 5000,
      sizeBytes: 100
    });

    await repo.approveAsset(guildId, asset.id, "reviewer-1", { activate: true });
    assert.equal(existsSync(audioFile), true);

    const rejected = await repo.rejectAsset(guildId, asset.id, "reviewer-1", "Inappropriate content");
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.rejectionReason, "Inappropriate content");

    // Audio file should be unlinked
    assert.equal(existsSync(audioFile), false);

    // Active intro should be cleared
    const active = await repo.getActiveIntro(guildId, memberId);
    assert.equal(active, undefined);
  });
});

test("IntroRepository - storage limit enforcement", async () => {
  await withTempDir(async (tempDir) => {
    const repo = new IntroRepository(tempDir);
    const guildId = "guild-limit";

    // Set max storage to 500 bytes
    await repo.updateSettings(guildId, { maxStorageBytes: 500 });

    await repo.createAsset({
      guildId,
      memberId: "m1",
      submittedByUserId: "m1",
      sourceType: "discord_attachment",
      filePath: path.join(tempDir, "f1.opus"),
      durationMs: 3000,
      sizeBytes: 300
    });

    // Second asset exceeding 500 bytes (300 + 300 = 600) should throw storage_limit
    await assert.rejects(
      async () => {
        await repo.createAsset({
          guildId,
          memberId: "m2",
          submittedByUserId: "m2",
          sourceType: "discord_attachment",
          filePath: path.join(tempDir, "f2.opus"),
          durationMs: 3000,
          sizeBytes: 300
        });
      },
      (err) => err instanceof IntroRepositoryError && err.code === "storage_limit"
    );
  });
});

test("IntroRepository - cooldown boundary calculations", async () => {
  await withTempDir(async (tempDir) => {
    const repo = new IntroRepository(tempDir);
    const guildId = "guild-cooldown";
    const memberId = "member-cd";

    // Cooldown set to 10 seconds (10,000ms)
    await repo.updateSettings(guildId, { cooldownMs: 10_000 });

    const now = new Date("2026-07-31T12:00:00.000Z");
    assert.equal(await repo.isOnCooldown(guildId, memberId, now), false);

    // Mark played at 12:00:00
    await repo.markIntroPlayed(guildId, memberId, now);

    // 5 seconds later -> on cooldown
    const fiveSecsLater = new Date("2026-07-31T12:00:05.000Z");
    assert.equal(await repo.isOnCooldown(guildId, memberId, fiveSecsLater), true);

    // 11 seconds later -> cooldown expired
    const elevenSecsLater = new Date("2026-07-31T12:00:11.000Z");
    assert.equal(await repo.isOnCooldown(guildId, memberId, elevenSecsLater), false);
  });
});

test("IntroRepository - safe path validation & containment", async () => {
  await withTempDir(async (tempDir) => {
    const repo = new IntroRepository(tempDir);

    // Attempting invalid guildId containing path traversal should throw invalid_state
    await assert.rejects(
      async () => {
        await repo.getSettings("../invalid-guild");
      },
      (err) => err instanceof IntroRepositoryError && err.code === "invalid_state"
    );
  });
});
