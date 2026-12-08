import assert from "node:assert/strict";
import test from "node:test";

import { VoiceIntroWelcomeManager } from "../dist/intros/voice-intro-welcome.js";

const guildId = "guild-1";
const channelId = "channel-1";
const asset = {
  id: "asset-1",
  filePath: "/intros/guild-1/member-1/asset-1.opus"
};

function createHarness(overrides = {}) {
  const calls = {
    getSettings: 0,
    isOnCooldown: 0,
    getActiveIntro: 0,
    markIntroPlayed: 0,
    ensureSession: 0,
    playIntroThenResume: 0
  };
  let activeChannelId = overrides.activeChannelId;
  const repository = {
    getSettings: async () => {
      calls.getSettings += 1;
      return { enabled: overrides.enabled ?? true };
    },
    isOnCooldown: async () => {
      calls.isOnCooldown += 1;
      return overrides.onCooldown ?? false;
    },
    getActiveIntro: async () => {
      calls.getActiveIntro += 1;
      return overrides.asset === undefined ? asset : overrides.asset;
    },
    markIntroPlayed: async () => {
      calls.markIntroPlayed += 1;
    }
  };
  const voiceSessions = {
    getVoiceChannelId: () => activeChannelId,
    ensureSession: async (_guildId, member) => {
      calls.ensureSession += 1;
      activeChannelId = member.voice.channelId;
    },
    playIntroThenResume: () => {
      calls.playIntroThenResume += 1;
      return { started: overrides.playbackStarts ?? true };
    }
  };
  const manager = new VoiceIntroWelcomeManager({
    introRepository: repository,
    voiceSessions,
    now: () => new Date("2026-07-31T12:00:00.000Z")
  });
  const member = { id: "member-1", voice: { channelId } };

  return { calls, manager, member, repository };
}

test("starts an approved intro for a joining member and records the cooldown", async () => {
  const { calls, manager, member } = createHarness();

  await manager.handleMemberJoined({ guildId, member, channelId });

  assert.equal(calls.ensureSession, 1);
  assert.equal(calls.playIntroThenResume, 1);
  assert.equal(calls.markIntroPlayed, 1);
});

test("does not join or play when intros are disabled, cooling down, or unavailable", async () => {
  for (const overrides of [{ enabled: false }, { onCooldown: true }, { asset: null }]) {
    const { calls, manager, member } = createHarness(overrides);
    await manager.handleMemberJoined({ guildId, member, channelId });
    assert.equal(calls.ensureSession, 0);
    assert.equal(calls.playIntroThenResume, 0);
    assert.equal(calls.markIntroPlayed, 0);
  }
});

test("does not move an existing CueBot session to another voice channel", async () => {
  const { calls, manager, member } = createHarness({ activeChannelId: "other-channel" });

  await manager.handleMemberJoined({ guildId, member, channelId });

  assert.equal(calls.ensureSession, 0);
  assert.equal(calls.playIntroThenResume, 0);
});

test("does not mark cooldown when playback declines to start", async () => {
  const { calls, manager, member } = createHarness({ activeChannelId: channelId, playbackStarts: false });

  await manager.handleMemberJoined({ guildId, member, channelId });

  assert.equal(calls.playIntroThenResume, 1);
  assert.equal(calls.markIntroPlayed, 0);
});

test("first concurrent join wins the welcome lock", async () => {
  let releaseSettings;
  const settingsReady = new Promise((resolve) => {
    releaseSettings = resolve;
  });
  const { calls, manager, member, repository } = createHarness();
  repository.getSettings = async () => {
    calls.getSettings += 1;
    await settingsReady;
    return { enabled: true };
  };

  const firstJoin = manager.handleMemberJoined({ guildId, member, channelId });
  const secondJoin = manager.handleMemberJoined({
    guildId,
    member: { id: "member-2", voice: { channelId } },
    channelId
  });
  releaseSettings();
  await Promise.all([firstJoin, secondJoin]);

  assert.equal(calls.getSettings, 1);
  assert.equal(calls.playIntroThenResume, 1);
  assert.equal(calls.markIntroPlayed, 1);
});

test("voice-state events ignore bots, channel moves, and leaves", async () => {
  const { calls, manager, member } = createHarness();
  const memberWithUser = { ...member, user: { bot: false } };

  await manager.handleVoiceStateUpdate(
    { channelId: "old-channel" },
    { id: member.id, channelId, member: memberWithUser, guild: { id: guildId } },
    "cuebot-id"
  );
  await manager.handleVoiceStateUpdate(
    { channelId: null },
    { id: "cuebot-id", channelId, member: memberWithUser, guild: { id: guildId } },
    "cuebot-id"
  );
  await manager.handleVoiceStateUpdate(
    { channelId: null },
    { id: member.id, channelId: null, member: memberWithUser, guild: { id: guildId } },
    "cuebot-id"
  );

  assert.equal(calls.playIntroThenResume, 0);
});
