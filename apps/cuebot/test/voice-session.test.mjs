import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { QueueManager } from "../dist/voice/queue-manager.js";
import { VoiceSessionManager } from "../dist/voice/voice-session.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const tempDirectory = path.join(repoRoot, "storage", "cuebot-temp");

/**
 * Minimal stand-in for `@discordjs/voice`'s AudioPlayer. It reproduces the
 * parts the session manager depends on: `stateChange` always fires, the status
 * event fires only when the status actually changes, `stop(true)` transitions
 * to idle synchronously, and a stream that ends before it becomes readable
 * takes the player from buffering straight back to idle.
 */
class FakeAudioPlayer extends EventEmitter {
  constructor() {
    super();
    this.state = { status: "idle" };
    this.playedResources = [];
  }

  setState(newState) {
    const oldState = this.state;
    this.state = newState;
    this.emit("stateChange", oldState, newState);

    if (oldState.status !== newState.status) {
      this.emit(newState.status, oldState, newState);
    }
  }

  play(resource) {
    this.playedResources.push(resource);
    this.setState({ status: "buffering", resource });
  }

  stop() {
    if (this.state.status === "idle") {
      return false;
    }

    this.setState({ status: "idle" });
    return true;
  }

  pause() {
    if (this.state.status !== "playing") {
      return false;
    }

    this.setState({ ...this.state, status: "paused" });
    return true;
  }

  unpause() {
    if (this.state.status !== "paused") {
      return false;
    }

    this.setState({ ...this.state, status: "playing" });
    return true;
  }

  get currentResource() {
    return this.state.resource;
  }

  /** The resource produced audio: buffering -> playing. */
  becomeReadable() {
    assert.equal(this.state.status, "buffering", "player is not buffering");
    this.setState({ status: "playing", resource: this.state.resource, playbackDuration: 0 });
    this.state.resource.playbackDuration = 0;
  }

  /** Simulated playback progress on the resource currently being played. */
  advance(milliseconds) {
    this.state.resource.playbackDuration += milliseconds;
  }

  /** The resource played to its natural end. */
  finish() {
    this.setState({ status: "idle" });
  }

  /** The stream ended before producing audio (buffering -> idle). */
  failBeforeReadable() {
    assert.equal(this.state.status, "buffering", "player is not buffering");
    this.setState({ status: "idle" });
  }

  /** A stream error on the resource currently being played. */
  emitError(message) {
    const resource = this.state.resource;
    this.emit("error", Object.assign(new Error(message), { resource }));

    if (this.state.status !== "idle" && this.state.resource === resource) {
      this.setState({ status: "idle" });
    }
  }
}

class FakeVoiceConnection extends EventEmitter {
  constructor() {
    super();
    this.state = { status: "ready" };
    this.destroyCount = 0;
  }

  subscribe() {
    return { unsubscribe: () => true };
  }

  destroy() {
    if (this.state.status === "destroyed") {
      throw new Error("Cannot destroy VoiceConnection - it has already been destroyed");
    }

    this.destroyCount += 1;
    const oldState = this.state;
    this.state = { status: "destroyed" };
    this.emit("stateChange", oldState, this.state);
  }
}

function createFakeProcess(command, args) {
  const child = new EventEmitter();
  child.command = command;
  child.args = [...args];
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}

function createQueueItem(id, { insideTempDirectory = true } = {}) {
  const preparedFilePath = insideTempDirectory
    ? path.join(tempDirectory, `${id}.mp3`)
    : path.join(repoRoot, "assets", `${id}.mp3`);

  return {
    id,
    guildId: "guild-1",
    requestedByUserId: "user-1",
    status: "queued",
    enqueuedAt: new Date().toISOString(),
    preparedFilePath,
    metadata: {
      id: `meta-${id}`,
      title: `Track ${id}`,
      sourceType: "local_file",
      preparedFilePath,
      createdAt: new Date().toISOString()
    }
  };
}

function createHarness(t, { missingFiles = [], connectionReady } = {}) {
  // Every session can schedule the 15s idle disconnect, so all tests run on
  // mocked timers and assert the teardown explicitly.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queueManager = new QueueManager();
  const player = new FakeAudioPlayer();
  const connection = new FakeVoiceConnection();
  const spawnedProcesses = [];
  const deletedFiles = [];
  const missing = new Set(missingFiles);

  const manager = new VoiceSessionManager(queueManager, {
    joinChannel: () => connection,
    createPlayer: () => player,
    createResource: (input, options) => ({ input, options, playbackDuration: 0 }),
    spawnProcess: (command, args) => {
      const child = createFakeProcess(command, args);
      spawnedProcesses.push(child);
      return child;
    },
    fileExists: (filePath) => !missing.has(filePath),
    deleteFile: async (filePath) => {
      deletedFiles.push(filePath);
    },
    waitForConnectionReady: connectionReady ?? (async () => undefined)
  });

  const member = {
    voice: {
      channel: {
        id: "channel-1",
        guild: { voiceAdapterCreator: () => ({}) }
      }
    }
  };

  return { manager, queueManager, player, connection, spawnedProcesses, deletedFiles, member };
}

/** Joins, queues the given items, and starts the first one playing. */
async function startMusic(harness, items) {
  await harness.manager.ensureSession("guild-1", harness.member);

  for (const item of items) {
    harness.manager.enqueue("guild-1", item);
  }

  assert.equal(harness.manager.startIfIdle("guild-1").started, true);
  harness.player.becomeReadable();
  return harness;
}

const introPath = "/intros/guild-1/member-1.opus";

test("intro over music keeps the interrupted track current and does not advance the queue", async (t) => {
  const harness = createHarness(t);
  const first = createQueueItem("a");
  const second = createQueueItem("b");
  await startMusic(harness, [first, second]);
  harness.player.advance(42_000);

  const result = harness.manager.playIntroThenResume("guild-1", introPath);

  assert.deepEqual(result, { started: true });
  assert.equal(harness.manager.getPlaybackMode("guild-1"), "intro-playing");
  assert.equal(harness.player.currentResource.input, introPath);
  assert.equal(harness.manager.getCurrent("guild-1").id, "a");
  assert.deepEqual(
    harness.manager.getQueue("guild-1").map((item) => item.id),
    ["b"]
  );
  assert.deepEqual(harness.deletedFiles, []);
});

test("intro completion resumes the interrupted track from its captured offset", async (t) => {
  const harness = createHarness(t);
  const first = createQueueItem("a");
  await startMusic(harness, [first]);
  harness.player.advance(42_500);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();
  harness.player.finish();

  assert.equal(harness.spawnedProcesses.length, 1);
  const ffmpegArgs = harness.spawnedProcesses[0].args;
  assert.equal(ffmpegArgs[ffmpegArgs.indexOf("-ss") + 1], "42.500");
  assert.ok(ffmpegArgs.indexOf("-ss") < ffmpegArgs.indexOf("-i"), "-ss must seek on the input");
  assert.equal(ffmpegArgs[ffmpegArgs.indexOf("-i") + 1], first.preparedFilePath);
  assert.equal(harness.player.currentResource.options.inputType, "raw");
  assert.equal(harness.manager.getPlaybackMode("guild-1"), "resuming-music");
  assert.equal(harness.manager.getCurrent("guild-1").id, "a");

  harness.player.becomeReadable();
  assert.equal(harness.manager.getPlaybackMode("guild-1"), "music-playing");
  assert.deepEqual(harness.deletedFiles, []);
});

test("a second intro resumes from the absolute track position, not the seeked resource clock", async (t) => {
  const harness = createHarness(t);
  await startMusic(harness, [createQueueItem("a")]);
  harness.player.advance(60_000);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();
  harness.player.finish();
  harness.player.becomeReadable();
  harness.player.advance(30_000);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();
  harness.player.finish();

  assert.equal(harness.spawnedProcesses.length, 2);
  const secondArgs = harness.spawnedProcesses[1].args;
  assert.equal(secondArgs[secondArgs.indexOf("-ss") + 1], "90.000");
});

test("a resume stream that never produces audio does not wedge the session", async (t) => {
  const harness = createHarness(t);
  const first = createQueueItem("a");
  const second = createQueueItem("b");
  await startMusic(harness, [first, second]);
  harness.player.advance(10_000);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();
  harness.player.finish();
  // FFmpeg exited without writing any PCM (missing binary, unreadable input,
  // or an offset past the end of the track).
  harness.player.failBeforeReadable();

  assert.equal(harness.manager.getCurrent("guild-1").id, "b", "queue must keep moving");
  assert.equal(harness.manager.getPlaybackMode("guild-1"), "music-playing");
  assert.deepEqual(harness.deletedFiles, [first.preparedFilePath]);
  assert.equal(harness.spawnedProcesses[0].killed, true, "the dead FFmpeg process must be reaped");
});

test("a failed resume with an empty queue disconnects instead of holding the channel", async (t) => {
  const harness = createHarness(t);
  await startMusic(harness, [createQueueItem("a")]);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();
  harness.player.finish();
  harness.player.failBeforeReadable();

  assert.equal(harness.manager.getPlaybackMode("guild-1"), "idle");
  t.mock.timers.tick(15_000);
  assert.equal(harness.connection.destroyCount, 1);
  assert.equal(harness.manager.getPlaybackMode("guild-1"), undefined);
});

test("an intro over an idle session plays a track queued while the intro was running", async (t) => {
  const harness = createHarness(t);
  await harness.manager.ensureSession("guild-1", harness.member);

  assert.equal(harness.manager.playIntroThenResume("guild-1", introPath).started, true);
  harness.player.becomeReadable();

  const queued = createQueueItem("a");
  harness.manager.enqueue("guild-1", queued);
  assert.equal(harness.manager.startIfIdle("guild-1").started, false, "the intro owns the player");

  harness.player.finish();

  assert.equal(harness.manager.getCurrent("guild-1").id, "a");
  assert.equal(harness.player.currentResource.input, queued.preparedFilePath);
  assert.equal(harness.spawnedProcesses.length, 0, "an idle-session intro has nothing to seek");
});

test("an intro over an idle session with an empty queue schedules the idle disconnect", async (t) => {
  const harness = createHarness(t);
  await harness.manager.ensureSession("guild-1", harness.member);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();
  harness.player.finish();

  t.mock.timers.tick(15_000);
  assert.equal(harness.connection.destroyCount, 1);
});

test("joining for an intro that never starts does not park CueBot in the channel", async (t) => {
  const harness = createHarness(t, { missingFiles: [introPath] });
  await harness.manager.ensureSession("guild-1", harness.member);

  // The active intro vanished between the lookup and playback.
  assert.equal(harness.manager.playIntroThenResume("guild-1", introPath).started, false);

  t.mock.timers.tick(15_000);
  assert.equal(harness.connection.destroyCount, 1);
  assert.equal(harness.manager.getPlaybackMode("guild-1"), undefined);
});

test("an intro that throws on an idle session still releases the channel", async (t) => {
  const harness = createHarness(t);
  await harness.manager.ensureSession("guild-1", harness.member);
  harness.player.play = () => {
    throw new Error("Invalid pipeline constructed for string resource");
  };

  assert.equal(harness.manager.playIntroThenResume("guild-1", introPath).started, false);

  t.mock.timers.tick(15_000);
  assert.equal(harness.connection.destroyCount, 1);
});

test("a fresh join does not disconnect while music is playing", async (t) => {
  const harness = createHarness(t);
  await startMusic(harness, [createQueueItem("a")]);

  t.mock.timers.tick(60_000);

  assert.equal(harness.connection.destroyCount, 0);
  assert.equal(harness.manager.getPlaybackMode("guild-1"), "music-playing");
});

test("a voice connection that never becomes ready is not left behind", async (t) => {
  const harness = createHarness(t, {
    connectionReady: async () => {
      throw new Error("connection timed out");
    }
  });

  await assert.rejects(
    async () => harness.manager.ensureSession("guild-1", harness.member),
    (error) => error.name === "VoiceSessionError"
  );

  assert.equal(harness.manager.getPlaybackMode("guild-1"), undefined);
  assert.equal(harness.connection.destroyCount, 1);
  t.mock.timers.tick(60_000);
  assert.equal(harness.connection.destroyCount, 1);
});

test("a join during an active intro is rejected rather than queued", async (t) => {
  const harness = createHarness(t);
  await startMusic(harness, [createQueueItem("a")]);

  assert.equal(harness.manager.playIntroThenResume("guild-1", introPath).started, true);
  harness.player.becomeReadable();

  const second = harness.manager.playIntroThenResume("guild-1", "/intros/guild-1/member-2.opus");
  assert.equal(second.started, false);
  assert.match(second.reason, /already handling/i);
  assert.equal(harness.player.currentResource.input, introPath);

  // Also rejected while the interrupted track is being re-seeked.
  harness.player.finish();
  assert.equal(harness.manager.getPlaybackMode("guild-1"), "resuming-music");
  assert.equal(harness.manager.playIntroThenResume("guild-1", introPath).started, false);
});

test("a missing intro file leaves the music untouched", async (t) => {
  const harness = createHarness(t, { missingFiles: [introPath] });
  await startMusic(harness, [createQueueItem("a")]);
  harness.player.advance(5_000);

  const result = harness.manager.playIntroThenResume("guild-1", introPath);

  assert.equal(result.started, false);
  assert.match(result.reason, /no longer available/i);
  assert.equal(harness.manager.getPlaybackMode("guild-1"), "music-playing");
  assert.equal(harness.player.state.status, "playing");
  assert.equal(harness.player.currentResource.playbackDuration, 5_000);
});

test("an intro that cannot start restores the previous playback state", async (t) => {
  const harness = createHarness(t);
  await startMusic(harness, [createQueueItem("a")]);
  harness.player.advance(5_000);
  harness.player.play = () => {
    throw new Error("Invalid pipeline constructed for string resource");
  };

  const failed = harness.manager.playIntroThenResume("guild-1", introPath);

  assert.equal(failed.started, false);
  assert.equal(harness.manager.getPlaybackMode("guild-1"), "music-playing");

  // The session must not be stuck rejecting every later intro.
  delete harness.player.play;
  assert.equal(harness.manager.playIntroThenResume("guild-1", introPath).started, true);
});

test("a player error during an intro resumes the interrupted track exactly once", async (t) => {
  const harness = createHarness(t);
  await startMusic(harness, [createQueueItem("a")]);
  harness.player.advance(12_000);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();
  // The real player emits `error` and then transitions to idle; both must not
  // resume the interrupted track.
  harness.player.emitError("intro stream broke");

  assert.equal(harness.spawnedProcesses.length, 1);
  assert.equal(harness.spawnedProcesses[0].args.includes("12.000"), true);
  assert.equal(harness.manager.getCurrent("guild-1").id, "a");
});

test("/skip during an intro skips the interrupted track and never resumes it", async (t) => {
  const harness = createHarness(t);
  const first = createQueueItem("a");
  const second = createQueueItem("b");
  await startMusic(harness, [first, second]);
  harness.player.advance(20_000);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();

  const skipped = harness.manager.skip("guild-1");

  assert.equal(skipped.id, "a");
  assert.equal(harness.spawnedProcesses.length, 0, "a skipped track must not be re-seeked");
  assert.equal(harness.manager.getCurrent("guild-1").id, "b");
  assert.equal(harness.player.currentResource.input, second.preparedFilePath);
  assert.deepEqual(harness.deletedFiles, [first.preparedFilePath]);
});

test("/skip during a resume stops FFmpeg and moves to the next track", async (t) => {
  const harness = createHarness(t);
  const first = createQueueItem("a");
  const second = createQueueItem("b");
  await startMusic(harness, [first, second]);
  harness.player.advance(20_000);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();
  harness.player.finish();
  assert.equal(harness.manager.getPlaybackMode("guild-1"), "resuming-music");

  const skipped = harness.manager.skip("guild-1");

  assert.equal(skipped.id, "a");
  assert.equal(harness.spawnedProcesses[0].killed, true);
  assert.equal(harness.manager.getCurrent("guild-1").id, "b");
  assert.equal(harness.manager.getPlaybackMode("guild-1"), "music-playing");
});

test("/stop during an intro clears everything and leaves no pending disconnect timer", async (t) => {
  const harness = createHarness(t);
  const first = createQueueItem("a");
  const second = createQueueItem("b");
  await startMusic(harness, [first, second]);
  harness.player.advance(20_000);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();

  const cleared = await harness.manager.stop("guild-1");

  assert.deepEqual(
    cleared.map((item) => item.id),
    ["a", "b"]
  );
  assert.equal(harness.spawnedProcesses.length, 0);
  assert.equal(harness.connection.destroyCount, 1);
  assert.equal(harness.manager.getPlaybackMode("guild-1"), undefined);
  assert.deepEqual(harness.deletedFiles.sort(), [first.preparedFilePath, second.preparedFilePath].sort());

  // A stale timer here would destroy an already destroyed connection and throw
  // from a timer callback.
  t.mock.timers.tick(60_000);
  assert.equal(harness.connection.destroyCount, 1);
});

test("/stop during a resume kills FFmpeg and destroys the connection once", async (t) => {
  const harness = createHarness(t);
  await startMusic(harness, [createQueueItem("a")]);
  harness.player.advance(20_000);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();
  harness.player.finish();

  await harness.manager.stop("guild-1");

  assert.equal(harness.spawnedProcesses[0].killed, true);
  assert.equal(harness.connection.destroyCount, 1);
  t.mock.timers.tick(60_000);
  assert.equal(harness.connection.destroyCount, 1);
});

test("a voice disconnect during an intro tears the session down safely", async (t) => {
  const harness = createHarness(t);
  await startMusic(harness, [createQueueItem("a")]);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();
  harness.connection.emit("disconnected");
  await Promise.resolve();

  assert.equal(harness.manager.getPlaybackMode("guild-1"), undefined);
  assert.equal(harness.connection.destroyCount, 1);
  t.mock.timers.tick(60_000);
  assert.equal(harness.connection.destroyCount, 1);
});

test("repeated failures do not leave overlapping disconnect timers", async (t) => {
  const harness = createHarness(t);
  await startMusic(harness, [createQueueItem("a")]);

  harness.player.finish();
  assert.equal(harness.manager.getPlaybackMode("guild-1"), "idle");

  harness.manager.enqueue("guild-1", createQueueItem("b"));
  assert.equal(harness.manager.startIfIdle("guild-1").started, true);
  harness.player.becomeReadable();
  harness.player.finish();

  t.mock.timers.tick(15_000);
  assert.equal(harness.connection.destroyCount, 1);
  t.mock.timers.tick(60_000);
  assert.equal(harness.connection.destroyCount, 1, "an orphaned timer must not fire a second destroy");
});

test("a queued /play cancels the pending idle disconnect", async (t) => {
  const harness = createHarness(t);
  await startMusic(harness, [createQueueItem("a")]);
  harness.player.finish();

  t.mock.timers.tick(10_000);
  await harness.manager.ensureSession("guild-1", harness.member);
  t.mock.timers.tick(10_000);

  assert.equal(harness.connection.destroyCount, 0);
  assert.equal(harness.manager.getPlaybackMode("guild-1"), "idle");
});

test("/pause is refused while an intro or resume owns the player", async (t) => {
  const harness = createHarness(t);
  await startMusic(harness, [createQueueItem("a")]);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();

  assert.equal(harness.manager.pause("guild-1"), false);
  assert.equal(harness.player.state.status, "playing");

  harness.player.finish();
  assert.equal(harness.manager.pause("guild-1"), false);
});

test("an intro is refused while music is paused", async (t) => {
  const harness = createHarness(t);
  await startMusic(harness, [createQueueItem("a")]);
  assert.equal(harness.manager.pause("guild-1"), true);

  const result = harness.manager.playIntroThenResume("guild-1", introPath);

  assert.equal(result.started, false);
  assert.match(result.reason, /not actively playing/i);
  assert.equal(harness.player.state.status, "paused");
});

test("a track outside the managed temp directory is never deleted", async (t) => {
  const harness = createHarness(t);
  const external = createQueueItem("external", { insideTempDirectory: false });
  await startMusic(harness, [external]);

  harness.manager.playIntroThenResume("guild-1", introPath);
  harness.player.becomeReadable();
  harness.manager.skip("guild-1");

  assert.deepEqual(harness.deletedFiles, []);
});
