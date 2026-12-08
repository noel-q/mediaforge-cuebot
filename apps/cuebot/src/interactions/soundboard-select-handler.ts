import { prepareIntroFromUrl } from "@mediaforge/media-core";
import type { IntroAsset } from "@mediaforge/shared";
import type { StringSelectMenuInteraction } from "discord.js";
import { unlink } from "node:fs/promises";
import path from "node:path";
import { isIntroReviewer } from "../commands/intro.js";
import { introRepository } from "../intros/intro-repository.js";

const maxIntroFileBytes = 8 * 1024 * 1024;

interface SoundboardSelection {
  requesterId: string;
  memberId: string;
  startSeconds: number;
  durationSeconds: number;
}

function parseSoundboardSelection(customId: string): SoundboardSelection | undefined {
  const parts = customId.split(":");
  if (parts.length !== 6 || parts[0] !== "intro" || parts[1] !== "soundboard") {
    return undefined;
  }

  const startSeconds = Number(parts[4]);
  const durationSeconds = Number(parts[5]);
  if (!parts[2] || !parts[3] || !Number.isInteger(startSeconds) || !Number.isInteger(durationSeconds) || startSeconds < 0 || durationSeconds < 1) {
    return undefined;
  }

  return { requesterId: parts[2], memberId: parts[3], startSeconds, durationSeconds };
}

export async function handleSoundboardSelectInteraction(interaction: StringSelectMenuInteraction): Promise<void> {
  if (!interaction.customId.startsWith("intro:soundboard:")) {
    return;
  }

  const selection = parseSoundboardSelection(interaction.customId);
  const guildId = interaction.guildId;
  if (!selection || !guildId || !interaction.guild || interaction.values.length !== 1) {
    await interaction.reply({ content: "That soundboard selection is invalid or has expired.", ephemeral: true });
    return;
  }

  if (interaction.user.id !== selection.requesterId) {
    await interaction.reply({ content: "This soundboard picker belongs to another user. Run `/intro submit-soundboard` yourself.", ephemeral: true });
    return;
  }

  const settings = await introRepository.getSettings(guildId);
  if (!settings.enabled) {
    await interaction.reply({ content: "Voice intros are currently disabled for this server.", ephemeral: true });
    return;
  }

  const requester = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  if (!requester) {
    await interaction.reply({ content: "Could not resolve your server membership.", ephemeral: true });
    return;
  }

  if (selection.memberId !== interaction.user.id && !isIntroReviewer(requester, settings)) {
    await interaction.reply({ content: "Only a moderator or intro reviewer can submit an intro for another member.", ephemeral: true });
    return;
  }

  const sound = await interaction.guild.soundboardSounds.fetch(interaction.values[0]).catch(() => null);
  if (!sound || !sound.available) {
    await interaction.reply({ content: "That soundboard sound is no longer available.", ephemeral: true });
    return;
  }

  await interaction.deferReply({ ephemeral: true });
  const outputDirectory = path.join(introRepository.getStorageDirectory(), guildId, selection.memberId);

  let prepared;
  try {
    prepared = await prepareIntroFromUrl(
      { url: sound.url },
      {
        guildId,
        memberId: selection.memberId,
        submittedByUserId: interaction.user.id,
        maxDurationMs: settings.maxDurationMs,
        clipStartMs: selection.startSeconds * 1_000,
        clipDurationMs: selection.durationSeconds * 1_000,
        maxSizeBytes: Math.min(settings.maxStorageBytes, maxIntroFileBytes),
        outputDirectory
      }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await interaction.editReply(`Failed to import soundboard sound: ${message}`);
    return;
  }

  let asset: IntroAsset;
  try {
    asset = await introRepository.createAsset({
      guildId,
      memberId: selection.memberId,
      submittedByUserId: interaction.user.id,
      sourceType: prepared.sourceType,
      sourceUri: sound.url,
      originalFileName: sound.name,
      clipStartMs: prepared.clipStartMs,
      filePath: prepared.filePath,
      durationMs: prepared.durationMs,
      sizeBytes: prepared.sizeBytes
    });
  } catch (error) {
    await unlink(prepared.filePath).catch(() => {});
    const message = error instanceof Error ? error.message : String(error);
    await interaction.editReply(`Failed to submit soundboard intro: ${message}`);
    return;
  }

  await interaction.message.edit({
    content: `${interaction.message.content}\n\nSelected: **${sound.name}**`,
    components: []
  }).catch(() => {});
  await interaction.editReply(
    [
      "Your soundboard intro submission has been recorded.",
      `Title: **${sound.name}**`,
      `Clip: ${selection.startSeconds}s–${(selection.startSeconds + asset.durationMs / 1_000).toFixed(1)}s (${asset.durationMs / 1_000}s)`,
      selection.memberId !== interaction.user.id ? `For: <@${selection.memberId}>` : "",
      "It is pending review by a server moderator."
    ].filter(Boolean).join("\n")
  );
}
