import type { QueueItem } from "@mediaforge/shared";
import {
  AudioPlayerStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  type AudioPlayer,
  type AudioResource,
  type VoiceConnection
} from "@discordjs/voice";
import type { GuildMember, VoiceBasedChannel } from "discord.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { unlink } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { QueueManager } from "./queue-manager.js";

interface GuildVoiceSession {
  connection: VoiceConnection;
  player: AudioPlayer;
  mode: PlaybackMode;
  /**
   * Offset already baked into the resource the player is holding. A resumed
   * track is a fresh FFmpeg stream that seeked forward, so its own
   * `playbackDuration` restarts at zero and cannot be used on its own.
   */
  playbackBaseOffsetMs: number;
  interruptedMusic?: InterruptedMusic;
  resumeProcess?: ChildProcessWithoutNullStreams;
  cleanupTimer?: NodeJS.Timeout;
}

export type PlaybackMode = "idle" | "music-playing" | "intro-playing" | "resuming-music";

interface InterruptedMusic {
  item: QueueItem;
  offsetMs: number;
}

export class VoiceSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceSessionError";
  }
}

export interface PlaybackStartResult {
  started: boolean;
  reason?: string;
}

/**
 * Seams for the Discord voice runtime and the process/file system. Production
 * code uses the defaults; tests replace them with fakes so the playback state
 * machine can be driven without a real voice connection.
 */
export interface VoiceSessionDependencies {
  joinChannel: (guildId: string, voiceChannel: VoiceBasedChannel) => VoiceConnection;
  createPlayer: () => AudioPlayer;
  createResource: (input: string | Readable, options?: { inputType?: StreamType }) => AudioResource;
  spawnProcess: (command: string, args: readonly string[]) => ChildProcessWithoutNullStreams;
  fileExists: (filePath: string) => boolean;
  deleteFile: (filePath: string) => Promise<void>;
  waitForConnectionReady: (connection: VoiceConnection, timeoutMs: number) => Promise<unknown>;
}

const defaultDependencies: VoiceSessionDependencies = {
  joinChannel: (guildId, voiceChannel) =>
    joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator
    }),
  createPlayer: () =>
    createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Play
      }
    }),
  createResource: (input, options) => createAudioResource(input, options),
  spawnProcess: (command, args) => spawn(command, [...args]),
  fileExists: (filePath) => existsSync(filePath),
  deleteFile: (filePath) => unlink(filePath),
  waitForConnectionReady: (connection, timeoutMs) =>
    entersState(connection, VoiceConnectionStatus.Ready, timeoutMs)
};

function getPreparedFilePath(item: QueueItem): string | undefined {
  return item.preparedFilePath ?? item.metadata.preparedFilePath;
}

function findRepoRoot(startDirectory: string): string {
  let currentDirectory = path.resolve(startDirectory);

  while (true) {
    if (existsSync(path.join(currentDirectory, "pnpm-workspace.yaml"))) {
      return currentDirectory;
    }

    const parentDirectory = path.dirname(currentDirectory);

    if (parentDirectory === currentDirectory) {
      return path.resolve(startDirectory);
    }

    currentDirectory = parentDirectory;
  }
}

function isInsideDirectory(filePath: string, directoryPath: string): boolean {
  const relative = path.relative(path.resolve(directoryPath), path.resolve(filePath));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export class VoiceSessionManager {
  private readonly sessions = new Map<string, GuildVoiceSession>();
  private readonly tempDirectory = path.join(findRepoRoot(process.cwd()), "storage", "cuebot-temp");
  private readonly dependencies: VoiceSessionDependencies;

  constructor(
    private readonly queueManager: QueueManager,
    dependencies: Partial<VoiceSessionDependencies> = {}
  ) {
    this.dependencies = { ...defaultDependencies, ...dependencies };
  }

  getCurrent(guildId: string): QueueItem | undefined {
    return this.queueManager.getCurrent(guildId);
  }

  getQueue(guildId: string): QueueItem[] {
    return this.queueManager.getQueue(guildId);
  }

  enqueue(guildId: string, item: QueueItem): number {
    return this.queueManager.enqueue(guildId, item);
  }

  /**
   * Current playback mode, or `undefined` when no session exists. The
   * voice-state listener uses this to decide whether an intro can start.
   */
  getPlaybackMode(guildId: string): PlaybackMode | undefined {
    return this.sessions.get(guildId)?.mode;
  }

  /** The channel containing the current guild session, if CueBot has one. */
  getVoiceChannelId(guildId: string): string | undefined {
    return this.sessions.get(guildId)?.connection.joinConfig.channelId ?? undefined;
  }

  /**
   * Plays a short intro immediately. When music is playing, it is resumed from
   * the captured playback offset after the intro completes. Callers should use
   * this only after applying their join, cooldown, and moderation policies.
   */
  playIntroThenResume(guildId: string, introFilePath: string): PlaybackStartResult {
    const session = this.sessions.get(guildId);

    if (!session) {
      return { started: false, reason: "No voice session exists for this server." };
    }

    if (!this.dependencies.fileExists(introFilePath)) {
      return { started: false, reason: "The selected intro file is no longer available." };
    }

    if (session.mode !== "idle" && session.mode !== "music-playing") {
      return { started: false, reason: "CueBot is already handling an intro or music resume." };
    }

    const previousMode = session.mode;

    if (session.mode === "music-playing") {
      if (session.player.state.status !== AudioPlayerStatus.Playing) {
        return { started: false, reason: "Music is not actively playing." };
      }

      const currentItem = this.queueManager.getCurrent(guildId);

      if (!currentItem) {
        return { started: false, reason: "No current music item is available to resume." };
      }

      // The resource restarts its own clock after every seek, so the offset
      // already baked into it has to be added back.
      const offsetMs = session.playbackBaseOffsetMs + session.player.state.resource.playbackDuration;
      session.interruptedMusic = { item: currentItem, offsetMs };
      console.log(
        `CueBot interrupting music for intro: guild=${guildId} trackId=${currentItem.id} offsetMs=${offsetMs}`
      );
    }

    this.clearDisconnectTimer(session);
    session.mode = "intro-playing";

    try {
      session.player.play(this.dependencies.createResource(introFilePath));
    } catch (error) {
      // Leaving the session in `intro-playing` would reject every later intro,
      // so restore the previous state and report the failure to the caller.
      const message = error instanceof Error ? error.message : String(error);
      console.error(`CueBot intro playback failed to start: guild=${guildId} message=${message}`);
      session.mode = previousMode;
      session.interruptedMusic = undefined;

      if (previousMode === "idle") {
        // Nothing is playing and the disconnect timer was cleared above, so
        // re-arm it rather than parking CueBot in the channel.
        this.scheduleDisconnect(guildId);
      }

      return { started: false, reason: "CueBot could not start that intro." };
    }

    console.log(`CueBot intro playback started: guild=${guildId} path=${introFilePath}`);
    return { started: true };
  }

  async ensureSession(guildId: string, member: GuildMember): Promise<GuildVoiceSession> {
    const voiceChannel = member.voice.channel;

    if (!voiceChannel) {
      throw new VoiceSessionError("Please join a voice channel before using /play.");
    }

    const existingSession = this.sessions.get(guildId);

    if (existingSession) {
      this.clearDisconnectTimer(existingSession);
      console.log(`CueBot voice session reused: guild=${guildId} channel=${voiceChannel.id}`);
      return existingSession;
    }

    console.log(`CueBot joining voice channel: guild=${guildId} channel=${voiceChannel.id}`);
    const session = this.createSession(guildId, voiceChannel);
    this.sessions.set(guildId, session);

    try {
      await this.dependencies.waitForConnectionReady(session.connection, 20_000);
    } catch (error) {
      // Leaving the half-open session in the map would block every later
      // command in this guild behind a connection that never became ready.
      const message = error instanceof Error ? error.message : String(error);
      console.error(`CueBot voice connection never became ready: guild=${guildId} message=${message}`);
      this.sessions.delete(guildId);
      this.clearDisconnectTimer(session);
      this.destroyConnection(session);
      throw new VoiceSessionError("CueBot could not connect to that voice channel. Please try again.");
    }

    console.log(`CueBot voice connection ready: guild=${guildId} channel=${voiceChannel.id}`);
    // A caller that joins and then fails to start anything must not leave
    // CueBot parked in the channel. Every playback path clears this timer.
    this.scheduleDisconnect(guildId);
    return session;
  }

  startIfIdle(guildId: string): PlaybackStartResult {
    const session = this.sessions.get(guildId);

    if (!session) {
      return { started: false, reason: "No voice session exists for this server." };
    }

    if (session.player.state.status !== AudioPlayerStatus.Idle) {
      return { started: false, reason: `Audio player is ${session.player.state.status}.` };
    }

    return this.playNext(guildId);
  }

  pause(guildId: string): boolean {
    const session = this.sessions.get(guildId);

    if (session && session.mode !== "music-playing") {
      // Pausing an intro would strand the interrupted track behind it.
      return false;
    }

    const paused = session?.player.pause() ?? false;

    if (paused) {
      this.queueManager.setPaused(guildId, true);
    }

    return paused;
  }

  resume(guildId: string): boolean {
    const session = this.sessions.get(guildId);
    const resumed = session?.player.unpause() ?? false;

    if (resumed) {
      this.queueManager.setPaused(guildId, false);
    }

    return resumed;
  }

  skip(guildId: string): QueueItem | undefined {
    const session = this.sessions.get(guildId);

    if (session && session.mode !== "idle") {
      // /skip during an intro or a resume skips the interrupted music item as
      // well. Drop the pending resume and let the forced idle event below take
      // the normal "track finished" path.
      session.interruptedMusic = undefined;
      session.mode = "music-playing";
    }

    const skipped = this.queueManager.skip(guildId);

    if (session) {
      this.stopResumeProcess(session);
    }

    session?.player.stop(true);

    if (skipped) {
      void this.cleanupQueueItem(skipped);
    }

    return skipped;
  }

  async stop(guildId: string): Promise<QueueItem[]> {
    const session = this.sessions.get(guildId);
    const clearedItems = this.queueManager.clear(guildId);

    if (session) {
      // Remove the session before stopping the player: `player.stop(true)`
      // emits its idle event synchronously, and a handler that still found the
      // session would schedule a disconnect timer against the connection this
      // method is about to destroy.
      this.sessions.delete(guildId);
      this.clearDisconnectTimer(session);
      session.mode = "idle";
      session.interruptedMusic = undefined;
      this.stopResumeProcess(session);
      session.player.stop(true);
      this.destroyConnection(session);
    }

    await Promise.all(clearedItems.map((item) => this.cleanupQueueItem(item)));
    return clearedItems;
  }

  private createSession(guildId: string, voiceChannel: VoiceBasedChannel): GuildVoiceSession {
    console.log(`Creating CueBot voice connection: guild=${guildId} channel=${voiceChannel.id}`);
    const connection = this.dependencies.joinChannel(guildId, voiceChannel);
    const player = this.dependencies.createPlayer();
    const session: GuildVoiceSession = {
      connection,
      player,
      mode: "idle",
      playbackBaseOffsetMs: 0
    };

    connection.subscribe(player);
    console.log(`CueBot audio player subscribed: guild=${guildId} channel=${voiceChannel.id}`);

    player.on("stateChange", (oldState, newState) => {
      console.log(
        `CueBot audio player status changed: guild=${guildId} ${oldState.status} -> ${newState.status}`
      );

      if (session.mode === "resuming-music" && newState.status === AudioPlayerStatus.Playing) {
        session.mode = "music-playing";
      }
    });

    connection.on("stateChange", (oldState, newState) => {
      console.log(
        `CueBot voice connection status changed: guild=${guildId} ${oldState.status} -> ${newState.status}`
      );
    });

    player.on(AudioPlayerStatus.Idle, () => {
      console.log(`CueBot playback idle: guild=${guildId}`);
      this.handlePlaybackIdle(guildId);
    });

    player.on("error", (error) => {
      console.error(`CueBot playback error: guild=${guildId} message=${error.message}`);
      const currentSession = this.sessions.get(guildId);

      if (!currentSession) {
        return;
      }

      if (currentSession.mode === "intro-playing") {
        this.completeIntro(guildId);
        return;
      }

      this.abandonCurrentTrack(guildId, currentSession);
    });

    connection.on(VoiceConnectionStatus.Disconnected, () => {
      console.log(`CueBot voice connection disconnected: guild=${guildId}`);
      void this.stop(guildId).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Failed to clean up disconnected session in guild ${guildId}: ${message}`);
      });
    });

    return session;
  }

  private playNext(guildId: string): PlaybackStartResult {
    const session = this.sessions.get(guildId);

    if (!session) {
      return { started: false, reason: "No voice session exists for this server." };
    }

    const nextItem = this.queueManager.dequeue(guildId);

    if (!nextItem) {
      return { started: false, reason: "Queue is empty." };
    }

    const preparedFilePath = getPreparedFilePath(nextItem);

    if (!preparedFilePath) {
      console.error(`Queue item ${nextItem.id} has no prepared file path.`);
      return this.playNext(guildId);
    }

    this.stopResumeProcess(session);
    this.clearDisconnectTimer(session);
    this.queueManager.setCurrent(guildId, nextItem);
    session.mode = "music-playing";
    session.playbackBaseOffsetMs = 0;
    console.log(`CueBot creating audio resource: guild=${guildId} trackId=${nextItem.id} path=${preparedFilePath}`);
    const resource = this.dependencies.createResource(preparedFilePath);
    console.log(`CueBot audio resource created: guild=${guildId} trackId=${nextItem.id}`);
    session.player.play(resource);
    console.log(`CueBot audio player play called: guild=${guildId} trackId=${nextItem.id}`);
    return { started: true };
  }

  private handlePlaybackIdle(guildId: string): void {
    const session = this.sessions.get(guildId);

    if (!session) {
      return;
    }

    if (session.mode === "intro-playing") {
      this.completeIntro(guildId);
      return;
    }

    if (session.mode === "resuming-music") {
      // A successful resume flips the mode to `music-playing` as soon as the
      // seeked stream becomes readable, so an idle event here means the seek
      // stream never produced audio (missing FFmpeg, unreadable input, or an
      // offset past the end of the track). Treat it as a failed track rather
      // than swallowing it, otherwise the session wedges with no queue
      // progress and no disconnect timer.
      console.error(`CueBot could not resume interrupted music: guild=${guildId}`);
      this.abandonCurrentTrack(guildId, session);
      return;
    }

    const completed = this.queueManager.getCurrent(guildId);
    this.queueManager.setCurrent(guildId, undefined);
    session.mode = "idle";
    session.playbackBaseOffsetMs = 0;

    if (completed) {
      void this.cleanupQueueItem(completed);
    }

    if (!this.playNext(guildId).started) {
      this.scheduleDisconnect(guildId);
    }
  }

  /**
   * Drops the current track after a playback failure and moves on to the queue,
   * or schedules the idle disconnect when nothing is left to play.
   */
  private abandonCurrentTrack(guildId: string, session: GuildVoiceSession): void {
    const failed = this.queueManager.getCurrent(guildId);
    this.queueManager.setCurrent(guildId, undefined);
    this.stopResumeProcess(session);
    session.mode = "idle";
    session.playbackBaseOffsetMs = 0;
    session.interruptedMusic = undefined;

    if (failed) {
      void this.cleanupQueueItem(failed);
    }

    if (!this.playNext(guildId).started) {
      this.scheduleDisconnect(guildId);
    }
  }

  private resumeInterruptedMusic(guildId: string): void {
    const session = this.sessions.get(guildId);

    if (!session) {
      return;
    }

    const interrupted = session.interruptedMusic;
    session.interruptedMusic = undefined;

    if (!interrupted) {
      // The intro played over an idle session. Anything queued while the intro
      // was running still has to start, otherwise it sits in the queue until
      // the session is torn down.
      session.mode = "idle";
      session.playbackBaseOffsetMs = 0;

      if (!this.playNext(guildId).started) {
        this.scheduleDisconnect(guildId);
      }

      return;
    }

    const preparedFilePath = getPreparedFilePath(interrupted.item);

    if (!preparedFilePath) {
      console.error(`CueBot could not resume track ${interrupted.item.id}: prepared file path is missing.`);
      this.abandonCurrentTrack(guildId, session);
      return;
    }

    try {
      this.stopResumeProcess(session);
      const resource = this.createSeekedAudioResource(preparedFilePath, interrupted.offsetMs, guildId);
      session.mode = "resuming-music";
      session.playbackBaseOffsetMs = Math.max(0, interrupted.offsetMs);
      session.player.play(resource);
      console.log(
        `CueBot resumed interrupted music: guild=${guildId} trackId=${interrupted.item.id} offsetMs=${interrupted.offsetMs}`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`CueBot failed to resume interrupted music: guild=${guildId} message=${message}`);
      this.abandonCurrentTrack(guildId, session);
    }
  }

  private completeIntro(guildId: string): void {
    const session = this.sessions.get(guildId);

    if (!session || session.mode !== "intro-playing") {
      return;
    }

    // Mark this before resuming so an error and an idle event from the same
    // intro cannot resume the interrupted track twice.
    session.mode = "resuming-music";
    this.resumeInterruptedMusic(guildId);
  }

  private createSeekedAudioResource(filePath: string, offsetMs: number, guildId: string): AudioResource {
    const offsetSeconds = (Math.max(0, offsetMs) / 1_000).toFixed(3);
    const ffmpegPath = process.env.FFMPEG_PATH?.trim() || "ffmpeg";
    // `-ss` before `-i` seeks on the input. Output-side seeking decodes and
    // discards everything before the offset, which leaves the channel silent
    // for the whole decode when a track is interrupted minutes in.
    const ffmpegProcess = this.dependencies.spawnProcess(ffmpegPath, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      offsetSeconds,
      "-i",
      filePath,
      "-map",
      "0:a:0",
      "-vn",
      "-f",
      "s16le",
      "-ar",
      "48000",
      "-ac",
      "2",
      "pipe:1"
    ]);
    const session = this.sessions.get(guildId);

    if (session) {
      session.resumeProcess = ffmpegProcess;
    }

    ffmpegProcess.stderr.on("data", (chunk: Buffer) => {
      const message = chunk.toString().trim();

      if (message) {
        console.error(`CueBot FFmpeg resume output: guild=${guildId} ${message}`);
      }
    });
    ffmpegProcess.once("error", (error: Error) => {
      console.error(`CueBot FFmpeg resume process failed: guild=${guildId} message=${error.message}`);
    });
    ffmpegProcess.once("close", () => {
      if (session && session.resumeProcess === ffmpegProcess) {
        session.resumeProcess = undefined;
      }
    });

    return this.dependencies.createResource(ffmpegProcess.stdout, { inputType: StreamType.Raw });
  }

  private stopResumeProcess(session: GuildVoiceSession): void {
    const resumeProcess = session.resumeProcess;

    if (!resumeProcess) {
      return;
    }

    session.resumeProcess = undefined;
    resumeProcess.kill();
  }

  private clearDisconnectTimer(session: GuildVoiceSession): void {
    if (session.cleanupTimer) {
      clearTimeout(session.cleanupTimer);
      session.cleanupTimer = undefined;
    }
  }

  private destroyConnection(session: GuildVoiceSession): void {
    if (session.connection.state.status === VoiceConnectionStatus.Destroyed) {
      return;
    }

    session.connection.destroy();
  }

  private scheduleDisconnect(guildId: string): void {
    const session = this.sessions.get(guildId);

    if (!session) {
      return;
    }

    // Without this a second failure would leave the earlier timer pending, and
    // it would later tear down a session that had been rebuilt in the meantime.
    this.clearDisconnectTimer(session);
    session.cleanupTimer = setTimeout(() => {
      session.cleanupTimer = undefined;

      if (this.sessions.get(guildId) !== session) {
        return;
      }

      this.stopResumeProcess(session);
      this.sessions.delete(guildId);
      this.destroyConnection(session);
      console.log(`Disconnected idle CueBot voice session in guild ${guildId}.`);
    }, 15_000);
  }

  private async cleanupQueueItem(item: QueueItem): Promise<void> {
    const preparedFilePath = getPreparedFilePath(item);

    if (!preparedFilePath || !isInsideDirectory(preparedFilePath, this.tempDirectory)) {
      return;
    }

    await this.dependencies.deleteFile(preparedFilePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") {
        console.error(`Failed to delete temp file for track ${item.id}: ${error.message}`);
      }
    });
  }
}
