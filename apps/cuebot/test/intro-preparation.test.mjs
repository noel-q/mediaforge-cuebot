import {
  IntroPreparationError,
  prepareIntroFromAttachment,
  prepareIntroFromUrl
} from "@mediaforge/media-core";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const guildId = "guild-1";
const memberId = "member-1";

async function withWorkspace(fn) {
  const workspace = await mkdtemp(path.join(tmpdir(), "cuebot-intro-prep-test-"));
  try {
    const sourcePath = path.join(workspace, "source.mp3");
    await writeFile(sourcePath, "fake source media");
    const outputDirectory = path.join(workspace, "intros", guildId, memberId);
    await fn({ workspace, sourcePath, outputDirectory });
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
}

function createOptions(outputDirectory, overrides = {}) {
  return {
    guildId,
    memberId,
    submittedByUserId: "user-1",
    maxDurationMs: 10_000,
    maxSizeBytes: 8 * 1024 * 1024,
    outputDirectory,
    ...overrides
  };
}

/** Fakes the ingest + FFmpeg layer so preparation runs without network or media tools. */
function createDependencies(sourcePath, { sourceDurationMs = 15_000, probeCodec = "mp3" } = {}) {
  const recorded = { ffmpegCalls: [], probedPaths: [] };
  const queueItem = {
    id: "queue-1",
    guildId,
    requestedByUserId: "user-1",
    status: "ready",
    enqueuedAt: new Date().toISOString(),
    preparedFilePath: sourcePath,
    metadata: {
      id: "meta-1",
      title: "Source Track",
      sourceType: "local_file",
      preparedFilePath: sourcePath,
      createdAt: new Date().toISOString()
    }
  };

  return {
    recorded,
    dependencies: {
      prepareAttachment: async () => queueItem,
      prepareUrl: async () => queueItem,
      ffprobeService: {
        probe: async (filePath) => {
          recorded.probedPaths.push(filePath);
          return filePath === sourcePath
            ? { durationMs: sourceDurationMs, codecName: probeCodec, formatName: "mp3" }
            : { durationMs: 10_000, codecName: "opus", formatName: "ogg" };
        }
      },
      ffmpegService: {
        run: async (options) => {
          recorded.ffmpegCalls.push(options);
          await writeFile(options.outputPath, "encoded opus bytes");
        }
      }
    }
  };
}

test("rejects identifiers that could escape the intro storage layout", async () => {
  const invalidOptions = createOptions("/tmp", { guildId: "../invalid-guild" });

  await assert.rejects(
    async () =>
      prepareIntroFromAttachment({ filename: "test.mp3", url: "http://example.com/test.mp3" }, invalidOptions),
    (err) => err instanceof IntroPreparationError && err.code === "unsupported_source"
  );

  await assert.rejects(
    async () => prepareIntroFromUrl({ url: "http://example.com/test.mp3" }, invalidOptions),
    (err) => err instanceof IntroPreparationError && err.code === "unsupported_source"
  );
});

test("an attachment is trimmed to the ten-second cap and encoded to Opus", async () => {
  await withWorkspace(async ({ sourcePath, outputDirectory }) => {
    const { recorded, dependencies } = createDependencies(sourcePath);

    const prepared = await prepareIntroFromAttachment(
      { filename: "clip.mp3", url: "http://example.com/clip.mp3" },
      createOptions(outputDirectory),
      dependencies
    );

    assert.equal(recorded.ffmpegCalls.length, 1);
    const args = recorded.ffmpegCalls[0].args;
    assert.equal(args[args.indexOf("-t") + 1], "10.000", "output is capped at ten seconds");
    assert.ok(args.includes("libopus"));
    assert.deepEqual(args.slice(args.indexOf("-ar"), args.indexOf("-ar") + 2), ["-ar", "48000"]);
    assert.deepEqual(args.slice(args.indexOf("-ac"), args.indexOf("-ac") + 2), ["-ac", "2"]);

    assert.equal(path.dirname(prepared.filePath), outputDirectory);
    assert.equal(path.extname(prepared.filePath), ".opus");
    assert.equal(prepared.sourceType, "discord_attachment");
    assert.equal(prepared.originalFileName, "clip.mp3");
    assert.ok(prepared.sizeBytes > 0);
    assert.equal(existsSync(prepared.filePath), true);
  });
});

test("a shorter source keeps its own duration under the cap", async () => {
  await withWorkspace(async ({ sourcePath, outputDirectory }) => {
    const { recorded, dependencies } = createDependencies(sourcePath, { sourceDurationMs: 4_000 });
    dependencies.ffprobeService.probe = async (filePath) => {
      recorded.probedPaths.push(filePath);
      return filePath === sourcePath
        ? { durationMs: 4_000, codecName: "mp3" }
        : { durationMs: 4_000, codecName: "opus" };
    };

    const prepared = await prepareIntroFromUrl(
      { url: "http://example.com/clip.mp3" },
      createOptions(outputDirectory),
      dependencies
    );

    // Clamp to the remaining source duration rather than asking FFmpeg for a
    // longer clip than the media can provide.
    assert.equal(recorded.ffmpegCalls[0].args[recorded.ffmpegCalls[0].args.indexOf("-t") + 1], "4.000");
    assert.equal(prepared.durationMs, 4_000);
    assert.equal(prepared.sourceType, "mediaforge_url");
  });
});

test("a guild setting below ten seconds tightens the cap", async () => {
  await withWorkspace(async ({ sourcePath, outputDirectory }) => {
    const { recorded, dependencies } = createDependencies(sourcePath);

    await prepareIntroFromAttachment(
      { filename: "clip.mp3", url: "http://example.com/clip.mp3" },
      createOptions(outputDirectory, { maxDurationMs: 5_000 }),
      dependencies
    );

    const args = recorded.ffmpegCalls[0].args;
    assert.equal(args[args.indexOf("-t") + 1], "5.000");
  });
});

test("a caller cannot raise the cap above ten seconds", async () => {
  await withWorkspace(async ({ sourcePath, outputDirectory }) => {
    const { recorded, dependencies } = createDependencies(sourcePath);

    await prepareIntroFromAttachment(
      { filename: "clip.mp3", url: "http://example.com/clip.mp3" },
      createOptions(outputDirectory, { maxDurationMs: 60_000 }),
      dependencies
    );

    const args = recorded.ffmpegCalls[0].args;
    assert.equal(args[args.indexOf("-t") + 1], "10.000");
  });
});

test("an attachment can use a chosen start time and a shorter clip duration", async () => {
  await withWorkspace(async ({ sourcePath, outputDirectory }) => {
    const { recorded, dependencies } = createDependencies(sourcePath, { sourceDurationMs: 30_000 });

    const prepared = await prepareIntroFromAttachment(
      { filename: "clip.mp3", url: "http://example.com/clip.mp3" },
      createOptions(outputDirectory, { clipStartMs: 12_000, clipDurationMs: 5_000 }),
      dependencies
    );

    const args = recorded.ffmpegCalls[0].args;
    assert.equal(args[args.indexOf("-ss") + 1], "12.000");
    assert.equal(args[args.indexOf("-t") + 1], "5.000");
    assert.equal(prepared.clipStartMs, 12_000);
  });
});

test("media with no audio stream is rejected before encoding", async () => {
  await withWorkspace(async ({ sourcePath, outputDirectory }) => {
    const { recorded, dependencies } = createDependencies(sourcePath);
    dependencies.ffprobeService.probe = async () => ({ durationMs: 5_000, formatName: "mp4" });

    await assert.rejects(
      async () =>
        prepareIntroFromAttachment(
          { filename: "clip.mp4", url: "http://example.com/clip.mp4" },
          createOptions(outputDirectory),
          dependencies
        ),
      (err) => err instanceof IntroPreparationError && err.code === "no_audio_stream"
    );

    assert.equal(recorded.ffmpegCalls.length, 0);
  });
});

test("the output directory must be the managed guild/member folder", async () => {
  await withWorkspace(async ({ workspace, sourcePath }) => {
    const { recorded, dependencies } = createDependencies(sourcePath);
    const strayDirectory = path.join(workspace, "somewhere-else");
    await mkdir(strayDirectory, { recursive: true });

    await assert.rejects(
      async () =>
        prepareIntroFromAttachment(
          { filename: "clip.mp3", url: "http://example.com/clip.mp3" },
          createOptions(strayDirectory),
          dependencies
        ),
      (err) => err instanceof IntroPreparationError && err.code === "unsupported_source"
    );

    assert.equal(recorded.ffmpegCalls.length, 0);
  });
});

test("an ingest failure keeps its own reason instead of blaming FFmpeg", async () => {
  await withWorkspace(async ({ sourcePath, outputDirectory }) => {
    const { dependencies } = createDependencies(sourcePath);
    const { AttachmentIngestError } = await import("@mediaforge/media-core");
    dependencies.prepareAttachment = async () => {
      throw new AttachmentIngestError("unsupported_file_type", "Unsupported file type. Please attach mp3.");
    };

    await assert.rejects(
      async () =>
        prepareIntroFromAttachment(
          { filename: "clip.txt", url: "http://example.com/clip.txt" },
          createOptions(outputDirectory),
          dependencies
        ),
      (err) =>
        err instanceof IntroPreparationError &&
        err.code === "unsupported_source" &&
        err.message.includes("Unsupported file type")
    );
  });
});
