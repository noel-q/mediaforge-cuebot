import {
  deleteCueBotTempFile,
  prepareUrlInput,
  UrlIngestError
} from "@mediaforge/media-core";
import type { ButtonInteraction } from "discord.js";
import { isIntroReviewer } from "../commands/intro.js";
import { introRepository } from "../intros/intro-repository.js";
import { parsePlayButtonId } from "../search/render-search-results.js";
import { searchCache } from "../search/search-cache.js";
import { voiceSessionManager } from "../voice/runtime.js";
import { VoiceSessionError } from "../voice/voice-session.js";

function getFriendlyPlayError(error: unknown): string {
  if (error instanceof UrlIngestError) {
    return error.message;
  }

  if (error instanceof VoiceSessionError) {
    return error.message;
  }

  if (error instanceof Error) {
    return `CueBot could not prepare that track: ${error.message}`;
  }

  return "CueBot could not prepare that track for an unknown reason.";
}

export async function handleButtonInteraction(interaction: ButtonInteraction): Promise<void> {
  // Handle intro moderation buttons
  if (interaction.customId.startsWith("intro:")) {
    await handleIntroButtonInteraction(interaction);
    return;
  }

  const parsed = parsePlayButtonId(interaction.customId);

  if (!parsed) {
    return;
  }


  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      content: "These search results belong to another user. Run /search to create your own.",
      ephemeral: true
    });
    return;
  }

  await interaction.deferReply({ ephemeral: false });

  const guildId = interaction.guildId;

  if (!guildId || !interaction.guild) {
    await interaction.editReply("Please use CueBot inside a Discord server.");
    return;
  }

  const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);

  if (!member?.voice.channel) {
    await interaction.editReply("Join a voice channel first, then choose a result.");
    return;
  }

  const track = searchCache.get(guildId, parsed.userId, parsed.resultId);

  if (!track) {
    await interaction.editReply("Those search results expired. Run /search again.");
    return;
  }

  if (!track.pageUrl) {
    await interaction.editReply("That result cannot be played.");
    return;
  }

  await interaction.editReply(`Preparing: **${track.title}**...`);

  try {
    await interaction.message.edit({
      content: `${interaction.message.content}\n\nSelected: **${track.title}**`,
      components: []
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Button play search message update failed: ${message}`);
  }

  console.log(
    [
      "Button play started:",
      `guild=${guildId}`,
      `user=${interaction.user.id}`,
      `resultId=${parsed.resultId}`,
      `providerId=${track.providerId}`
    ].join(" ")
  );

  let queueItem;

  try {
    queueItem = await prepareUrlInput(
      { url: track.pageUrl },
      { guildId, requestedByUserId: interaction.user.id }
    );
    queueItem.metadata.title = track.title;

    if (track.artist) {
      queueItem.metadata.artist = track.artist;
    }
  } catch (error) {
    console.error(
      `Button play prepareUrlInput failed: guild=${guildId} resultId=${parsed.resultId}`
    );
    await interaction.editReply(getFriendlyPlayError(error));
    return;
  }

  const preparedFilePath = queueItem.preparedFilePath ?? queueItem.metadata.preparedFilePath ?? "";

  try {
    await voiceSessionManager.ensureSession(guildId, member);
    const queuePosition = voiceSessionManager.enqueue(guildId, queueItem);
    const playbackStart = voiceSessionManager.startIfIdle(guildId);
    const currentTrack = voiceSessionManager.getCurrent(guildId);
    const isPlaying = playbackStart.started || currentTrack?.id === queueItem.id;
    const statusLabel = isPlaying ? "Now playing" : "Queued";

    console.log(
      [
        "Button play completed:",
        `guild=${guildId}`,
        `trackId=${queueItem.id}`,
        `status=${statusLabel}`,
        `queuePosition=${queuePosition}`
      ].join(" ")
    );

    const replyLines: string[] = [
      isPlaying
        ? `Now playing: **${track.title}**`
        : `Queued: **${track.title}** at position ${queuePosition}`
    ];

    if (track.artist) {
      replyLines.push(`by ${track.artist}`);
    }

    replyLines.push("Reminder: only use media you have permission to play.");

    await interaction.editReply(replyLines.join("\n"));
  } catch (error) {
    console.error(
      `Button play voice/queue failed: guild=${guildId} trackId=${queueItem.id}`
    );

    await deleteCueBotTempFile(preparedFilePath).catch((cleanupError: unknown) => {
      const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
      console.error(`Button play temp cleanup failed: ${message}`);
    });

    await interaction.editReply(getFriendlyPlayError(error));
  }
}

async function handleIntroButtonInteraction(interaction: ButtonInteraction): Promise<void> {
  const guildId = interaction.guildId;
  if (!guildId || !interaction.guild) {
    await interaction.reply({ content: "Intro buttons can only be used inside a server.", ephemeral: true });
    return;
  }

  const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  if (!member) {
    await interaction.reply({ content: "Could not resolve server member.", ephemeral: true });
    return;
  }

  const parts = interaction.customId.split(":");
  const action = parts[1];

  if (action === "select") {
    const memberId = parts[2];
    const assetId = parts[3];

    if (!memberId || !assetId) {
      await interaction.reply({ content: "Invalid intro selection.", ephemeral: true });
      return;
    }

    if (interaction.user.id !== memberId) {
      await interaction.reply({ content: "You can only select your own intro.", ephemeral: true });
      return;
    }

    try {
      const state = await introRepository.setActiveIntro(guildId, memberId, assetId);
      const asset = await introRepository.getAsset(guildId, assetId);
      const title = asset?.originalFileName ?? "selected intro";
      await interaction.reply({
        content: `Active intro set to **${title}** (ID: \`${state.activeAssetId}\`).`,
        ephemeral: true
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await interaction.reply({ content: `Could not select that intro: ${message}`, ephemeral: true });
    }

    return;
  }

  if (action === "delete") {
    const memberId = parts[2];
    const assetId = parts[3];

    if (!memberId || !assetId) {
      await interaction.reply({ content: "Invalid intro deletion.", ephemeral: true });
      return;
    }

    if (interaction.user.id !== memberId) {
      await interaction.reply({ content: "You can only delete your own intros.", ephemeral: true });
      return;
    }

    try {
      const existingAsset = await introRepository.getAsset(guildId, assetId);
      if (!existingAsset) {
        await interaction.reply({ content: "That intro no longer exists.", ephemeral: true });
        return;
      }

      if (existingAsset.memberId !== memberId) {
        await interaction.reply({ content: "You can only delete your own intros.", ephemeral: true });
        return;
      }

      const asset = await introRepository.deleteAsset(guildId, assetId);
      if (!asset) {
        await interaction.reply({ content: "That intro no longer exists.", ephemeral: true });
        return;
      }

      await interaction.update({
        content: `${interaction.message.content}\n\n🗑️ Deleted **${asset.originalFileName ?? "intro"}** permanently.`,
        components: []
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await interaction.reply({ content: `Could not delete that intro: ${message}`, ephemeral: true });
    }

    return;
  }

  if (action === "assign") {
    const memberId = parts[2];
    const assetId = parts[3];

    if (!memberId || !assetId) {
      await interaction.reply({ content: "Invalid intro assignment.", ephemeral: true });
      return;
    }

    const settings = await introRepository.getSettings(guildId);
    if (!isIntroReviewer(member, settings)) {
      await interaction.reply({ content: "You do not have permission to assign intros.", ephemeral: true });
      return;
    }

    try {
      const state = await introRepository.setActiveIntro(guildId, memberId, assetId);
      const asset = await introRepository.getAsset(guildId, assetId);
      await interaction.update({
        content: `${interaction.message.content}\n\n✅ Assigned **${asset?.originalFileName ?? "intro"}** to <@${memberId}> (ID: \`${state.activeAssetId}\`).`,
        components: []
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await interaction.reply({ content: `Could not assign that intro: ${message}`, ephemeral: true });
    }

    return;
  }

  const settings = await introRepository.getSettings(guildId);
  if (!isIntroReviewer(member, settings)) {
    await interaction.reply({
      content: "You do not have permission to review intro submissions.",
      ephemeral: true
    });
    return;
  }

  const assetId = parts[2];

  if (!assetId) {
    await interaction.reply({ content: "Invalid intro button interaction.", ephemeral: true });
    return;
  }

  try {
    if (action === "approve") {
      const asset = await introRepository.approveAsset(guildId, assetId, interaction.user.id);
      const assignMemberId = parts[3];
      if (assignMemberId) {
        await introRepository.setActiveIntro(guildId, assignMemberId, asset.id);
      }
      await interaction.update({
        content: assignMemberId
          ? `${interaction.message.content}\n\n✅ **Approved & Assigned**: Intro \`${asset.id}\` was assigned to <@${assignMemberId}>.`
          : `${interaction.message.content}\n\n✅ **Approved**: Intro \`${asset.id}\` is now in the reusable intro library.`,
        components: []
      });
    } else if (action === "reject") {
      const asset = await introRepository.rejectAsset(guildId, assetId, interaction.user.id, "Rejected via review button");
      await interaction.update({
        content: `${interaction.message.content}\n\n❌ **Rejected**: Intro \`${asset.id}\` for <@${asset.memberId}>`,
        components: []
      });
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await interaction.reply({ content: `Action failed: ${msg}`, ephemeral: true });
  }
}
