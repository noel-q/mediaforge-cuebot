import type { GuildMember, VoiceState } from "discord.js";
import { introRepository, type IntroRepository } from "./intro-repository.js";
import { voiceSessionManager } from "../voice/runtime.js";

type IntroRepositoryPort = Pick<
  IntroRepository,
  "getSettings" | "isOnCooldown" | "getActiveIntro" | "markIntroPlayed"
>;

interface VoiceSessionPort {
  getVoiceChannelId(guildId: string): string | undefined;
  ensureSession(guildId: string, member: GuildMember): Promise<unknown>;
  playIntroThenResume(guildId: string, introFilePath: string): {
    started: boolean;
    reason?: string;
  };
}

export interface VoiceIntroWelcomeDependencies {
  introRepository: IntroRepositoryPort;
  voiceSessions: VoiceSessionPort;
  now: () => Date;
}

export interface VoiceIntroJoinCandidate {
  guildId: string;
  member: GuildMember;
  channelId: string;
}

const defaultDependencies: VoiceIntroWelcomeDependencies = {
  introRepository,
  voiceSessions: voiceSessionManager,
  now: () => new Date()
};

/**
 * Coordinates the policy around an immediate voice intro. Playback itself is
 * owned by VoiceSessionManager; this class decides whether it may begin.
 */
export class VoiceIntroWelcomeManager {
  private readonly welcomeLocks = new Set<string>();
  private readonly dependencies: VoiceIntroWelcomeDependencies;

  constructor(dependencies: Partial<VoiceIntroWelcomeDependencies> = {}) {
    this.dependencies = { ...defaultDependencies, ...dependencies };
  }

  async handleVoiceStateUpdate(
    oldState: VoiceState,
    newState: VoiceState,
    botUserId: string | undefined
  ): Promise<void> {
    // A move between voice channels is deliberately not a new welcome. It
    // avoids repeated intros when a member is simply moving around a server.
    if (oldState.channelId || !newState.channelId || newState.id === botUserId) {
      return;
    }

    const member = newState.member;

    if (!member || member.user.bot) {
      return;
    }

    await this.handleMemberJoined({
      guildId: newState.guild.id,
      member,
      channelId: newState.channelId
    });
  }

  async handleMemberJoined(candidate: VoiceIntroJoinCandidate): Promise<void> {
    const { guildId, member, channelId } = candidate;

    // Lock before any asynchronous repository work. The first Discord event
    // received wins; later joins are intentionally ignored, never queued.
    if (this.welcomeLocks.has(guildId)) {
      return;
    }

    this.welcomeLocks.add(guildId);

    try {
      const settings = await this.dependencies.introRepository.getSettings(guildId);

      if (!settings.enabled) {
        return;
      }

      // The member may have left while settings were read. Do not make CueBot
      // join an empty or unrelated channel based on a stale state event.
      if (member.voice.channelId !== channelId) {
        return;
      }

      const now = this.dependencies.now();
      const onCooldown = await this.dependencies.introRepository.isOnCooldown(
        guildId,
        member.id,
        now
      );

      if (onCooldown) {
        return;
      }

      const asset = await this.dependencies.introRepository.getActiveIntro(guildId, member.id);

      if (!asset) {
        return;
      }

      const existingChannelId = this.dependencies.voiceSessions.getVoiceChannelId(guildId);

      // Never move a CueBot session away from its current channel merely to
      // welcome someone elsewhere. This protects active music playback.
      if (existingChannelId && existingChannelId !== channelId) {
        return;
      }

      if (!existingChannelId) {
        await this.dependencies.voiceSessions.ensureSession(guildId, member);

        if (this.dependencies.voiceSessions.getVoiceChannelId(guildId) !== channelId) {
          return;
        }
      }

      const playback = this.dependencies.voiceSessions.playIntroThenResume(guildId, asset.filePath);

      if (!playback.started) {
        console.log(
          `CueBot intro not started: guild=${guildId} member=${member.id} reason=${playback.reason ?? "unknown"}`
        );
        return;
      }

      await this.dependencies.introRepository.markIntroPlayed(guildId, member.id, now);
      console.log(`CueBot welcome intro started: guild=${guildId} member=${member.id} assetId=${asset.id}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`CueBot intro welcome failed: guild=${guildId} member=${member.id} message=${message}`);
    } finally {
      this.welcomeLocks.delete(guildId);
    }
  }
}

export const voiceIntroWelcomeManager = new VoiceIntroWelcomeManager();
