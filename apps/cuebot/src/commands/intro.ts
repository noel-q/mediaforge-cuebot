import {
  IntroPreparationError,
  prepareIntroFromAttachment,
  prepareIntroFromUrl
} from "@mediaforge/media-core";
import type { GuildIntroSettings, IntroAsset } from "@mediaforge/shared";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  GuildMember,
  PermissionFlagsBits,
  SlashCommandBuilder,
  StringSelectMenuBuilder
} from "discord.js";
import { unlink } from "node:fs/promises";
import path from "node:path";
import { introRepository } from "../intros/intro-repository.js";
import type { CommandModule } from "./command.js";

export function isIntroReviewer(member: GuildMember, settings: GuildIntroSettings): boolean {
  if (member.id === member.guild.ownerId) {
    return true;
  }
  if (member.permissions.has(PermissionFlagsBits.ManageGuild)) {
    return true;
  }
  if (settings.reviewerRoleIds && settings.reviewerRoleIds.length > 0) {
    return settings.reviewerRoleIds.some((roleId) => member.roles.cache.has(roleId));
  }
  return false;
}

export function createReviewButtons(assetId: string, assignMemberId?: string): ActionRowBuilder<ButtonBuilder> {
  const approveButton = new ButtonBuilder()
    .setCustomId(assignMemberId ? `intro:approve:${assetId}:${assignMemberId}` : `intro:approve:${assetId}`)
    .setLabel(assignMemberId ? "Approve & Assign" : "Approve")
    .setStyle(ButtonStyle.Success);

  const rejectButton = new ButtonBuilder()
    .setCustomId(`intro:reject:${assetId}`)
    .setLabel("Reject")
    .setStyle(ButtonStyle.Danger);

  return new ActionRowBuilder<ButtonBuilder>().addComponents(approveButton, rejectButton);
}

function createRejectButton(assetId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`intro:reject:${assetId}`)
      .setLabel("Reject")
      .setStyle(ButtonStyle.Danger)
  );
}

export const introCommand: CommandModule = {
  data: new SlashCommandBuilder()
    .setName("intro")
    .setDescription("Manage server intro sounds")
    .addSubcommand((sub) =>
      sub
        .setName("submit")
        .setDescription("Submit an audio attachment for your voice intro")
        .addAttachmentOption((opt) =>
          opt.setName("attachment").setDescription("Audio file (mp3, wav, m4a, ogg, webm)").setRequired(true)
        )
        .addIntegerOption((opt) =>
          opt.setName("start_seconds").setDescription("Seconds into the video/audio where your intro starts").setMinValue(0).setMaxValue(3600).setRequired(true)
        )
        .addIntegerOption((opt) =>
          opt.setName("duration_seconds").setDescription("How many seconds your intro lasts (up to the server limit)").setMinValue(1).setMaxValue(10).setRequired(true)
        )
        .addUserOption((opt) =>
          opt.setName("member").setDescription("Member this intro is for (moderators only for other members)")
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("submit-url")
        .setDescription("Submit a media URL for your voice intro")
        .addStringOption((opt) =>
          opt.setName("url").setDescription("Direct media or YouTube URL").setRequired(true)
        )
        .addIntegerOption((opt) =>
          opt.setName("start_seconds").setDescription("Seconds into the video where your intro starts").setMinValue(0).setMaxValue(900).setRequired(true)
        )
        .addIntegerOption((opt) =>
          opt.setName("duration_seconds").setDescription("How many seconds your intro lasts (up to the server limit)").setMinValue(1).setMaxValue(10).setRequired(true)
        )
        .addUserOption((opt) =>
          opt.setName("member").setDescription("Member this intro is for (moderators only for other members)")
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("submit-soundboard")
        .setDescription("Choose a sound from this server's Discord soundboard")
        .addIntegerOption((opt) =>
          opt.setName("start_seconds").setDescription("Seconds into the sound where your intro starts").setMinValue(0).setMaxValue(5).setRequired(true)
        )
        .addIntegerOption((opt) =>
          opt.setName("duration_seconds").setDescription("How many seconds your intro lasts (up to the server limit)").setMinValue(1).setMaxValue(10).setRequired(true)
        )
        .addUserOption((opt) =>
          opt.setName("member").setDescription("Member this intro is for (moderators only for other members)")
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("my-intros")
        .setDescription("Show your approved intros and choose your active one")
    )
    .addSubcommand((sub) =>
      sub
        .setName("delete")
        .setDescription("Choose one of your intro submissions to permanently delete")
    )
    .addSubcommand((sub) =>
      sub
        .setName("review")
        .setDescription("List intro submissions for moderation")
        .addStringOption((opt) =>
          opt
            .setName("status")
            .setDescription("Filter status")
            .addChoices(
              { name: "Pending", value: "pending" },
              { name: "Approved", value: "approved" },
              { name: "Rejected", value: "rejected" }
            )
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("approve")
        .setDescription("Choose a pending intro to approve, optionally assigning it too")
        .addUserOption((opt) => opt.setName("member").setDescription("Optional member to assign when approving"))
    )
    .addSubcommand((sub) =>
      sub
        .setName("reject")
        .setDescription("Choose a pending intro to reject")
    )
    .addSubcommand((sub) =>
      sub
        .setName("assign")
        .setDescription("Choose an approved library intro to assign to a member")
        .addUserOption((opt) => opt.setName("member").setDescription("Target member").setRequired(true))
        .addStringOption((opt) => opt.setName("asset_id").setDescription("Optional approved Asset ID (normally choose from the list)"))
    )
    .addSubcommand((sub) =>
      sub
        .setName("remove")
        .setDescription("Remove a member's current intro assignment")
        .addUserOption((opt) => opt.setName("member").setDescription("Target member").setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName("settings")
        .setDescription("Configure guild intro settings")
        .addBooleanOption((opt) => opt.setName("enabled").setDescription("Enable voice intros for this server"))
        .addIntegerOption((opt) => opt.setName("cooldown_seconds").setDescription("Cooldown per member in seconds"))
        .addIntegerOption((opt) =>
          opt.setName("max_duration_seconds").setDescription("Maximum clip length allowed for members (1-10)").setMinValue(1).setMaxValue(10)
        )
        .addIntegerOption((opt) => opt.setName("max_storage_mb").setDescription("Storage limit per guild in MB"))
        .addStringOption((opt) =>
          opt
            .setName("reviewer_role_action")
            .setDescription("Action for reviewer role")
            .addChoices(
              { name: "Add role", value: "add" },
              { name: "Remove role", value: "remove" },
              { name: "Clear all reviewer roles", value: "clear" }
            )
        )
        .addRoleOption((opt) => opt.setName("reviewer_role").setDescription("Reviewer role to add or remove"))
    ),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const guildId = interaction.guildId;
    if (!guildId || !interaction.guild) {
      await interaction.reply({
        content: "The `/intro` command can only be used inside a server.",
        ephemeral: true
      });
      return;
    }

    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member) {
      await interaction.reply({ content: "Could not resolve server member.", ephemeral: true });
      return;
    }

    const subcommand = interaction.options.getSubcommand();
    const settings = await introRepository.getSettings(guildId);
    const isReviewer = isIntroReviewer(member, settings);

    switch (subcommand) {
      case "submit":
      case "submit-url": {
        await handleSubmit(interaction, guildId, member, subcommand, settings, isReviewer);
        break;
      }
      case "submit-soundboard": {
        await handleSoundboardSubmitPicker(interaction, guildId, member, settings, isReviewer);
        break;
      }
      case "my-intros": {
        await handleMyIntros(interaction, guildId, member.id);
        break;
      }
      case "delete": {
        await handleDelete(interaction, guildId, member.id);
        break;
      }
      case "review": {
        if (!isReviewer) {
          await interaction.reply({ content: "Only intro reviewers or moderators can review intros.", ephemeral: true });
          return;
        }
        await handleReview(interaction, guildId);
        break;
      }
      case "approve": {
        if (!isReviewer) {
          await interaction.reply({ content: "Only intro reviewers or moderators can approve intros.", ephemeral: true });
          return;
        }
        await handleApprove(interaction, guildId);
        break;
      }
      case "reject": {
        if (!isReviewer) {
          await interaction.reply({ content: "Only intro reviewers or moderators can reject intros.", ephemeral: true });
          return;
        }
        await handleReject(interaction, guildId);
        break;
      }
      case "assign": {
        if (!isReviewer) {
          await interaction.reply({ content: "Only intro reviewers or moderators can assign intros.", ephemeral: true });
          return;
        }
        await handleAssign(interaction, guildId);
        break;
      }
      case "remove": {
        if (!isReviewer) {
          await interaction.reply({ content: "Only intro reviewers or moderators can remove intros.", ephemeral: true });
          return;
        }
        await handleRemove(interaction, guildId);
        break;
      }
      case "settings": {
        if (!isReviewer) {
          await interaction.reply({ content: "Only intro reviewers or moderators can change settings.", ephemeral: true });
          return;
        }
        await handleSettings(interaction, guildId, settings);
        break;
      }
    }
  }
};

// A prepared intro is at most ten seconds of Opus, so anything approaching this
// means something went wrong with the encode.
const maxIntroFileBytes = 8 * 1024 * 1024;

async function handleSubmit(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  member: GuildMember,
  subcommand: string,
  settings: GuildIntroSettings,
  isReviewer: boolean
): Promise<void> {
  if (!settings.enabled) {
    await interaction.reply({
      content:
        "Voice intros are turned off for this server. A moderator can enable them with `/intro settings enabled:true`.",
      ephemeral: true
    });
    return;
  }

  await interaction.deferReply({ ephemeral: true });

  const targetMember = interaction.options.getUser("member") ?? interaction.user;
  if (targetMember.id !== interaction.user.id && !isReviewer) {
    await interaction.editReply("Only a moderator or intro reviewer can submit an intro for another member.");
    return;
  }

  const outputDirectory = path.join(
    introRepository.getStorageDirectory(),
    guildId,
    targetMember.id
  );

  let prepared;
  const clipStartMs = interaction.options.getInteger("start_seconds", true) * 1_000;
  const clipDurationMs = interaction.options.getInteger("duration_seconds", true) * 1_000;
  try {
    if (subcommand === "submit") {
      const attachment = interaction.options.getAttachment("attachment", true);
      prepared = await prepareIntroFromAttachment(
        {
          filename: attachment.name,
          contentType: attachment.contentType ?? undefined,
          sizeBytes: attachment.size,
          url: attachment.url
        },
        {
          guildId,
          memberId: targetMember.id,
          submittedByUserId: interaction.user.id,
          maxDurationMs: settings.maxDurationMs,
          clipStartMs,
          clipDurationMs,
          maxSizeBytes: Math.min(settings.maxStorageBytes, maxIntroFileBytes),
          outputDirectory
        }
      );
    } else {
      const url = interaction.options.getString("url", true);
      prepared = await prepareIntroFromUrl(
        { url },
        {
          guildId,
          memberId: targetMember.id,
          submittedByUserId: interaction.user.id,
          maxDurationMs: settings.maxDurationMs,
          clipStartMs,
          clipDurationMs,
          maxSizeBytes: Math.min(settings.maxStorageBytes, maxIntroFileBytes),
          outputDirectory
        }
      );
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await interaction.editReply(`Failed to prepare intro: ${msg}`);
    return;
  }

  // Register in repository
  let asset: IntroAsset;
  try {
    asset = await introRepository.createAsset({
      guildId,
      memberId: targetMember.id,
      submittedByUserId: interaction.user.id,
      sourceType: prepared.sourceType,
      sourceUri: prepared.sourceUri,
      originalFileName: prepared.originalFileName,
      clipStartMs: prepared.clipStartMs,
      filePath: prepared.filePath,
      durationMs: prepared.durationMs,
      sizeBytes: prepared.sizeBytes
    });
  } catch (error) {
    // If repository creation fails (e.g. storage limit), delete newly generated intro file!
    await unlink(prepared.filePath).catch(() => {});
    const msg = error instanceof Error ? error.message : String(error);
    await interaction.editReply(`Failed to submit intro: ${msg}`);
    return;
  }

  await interaction.editReply(
    [
      "Your intro submission has been recorded.",
      `Title: **${getIntroTitle(asset)}**`,
      `Clip: ${formatClipRange(asset)}`,
      targetMember.id !== interaction.user.id ? `For: <@${targetMember.id}>` : "",
      `ID: \`${asset.id}\``,
      "It is pending review by a server moderator."
    ].filter(Boolean).join("\n")
  );
}

async function handleSoundboardSubmitPicker(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  member: GuildMember,
  settings: GuildIntroSettings,
  isReviewer: boolean
): Promise<void> {
  if (!settings.enabled) {
    await interaction.reply({
      content: "Voice intros are turned off for this server. A moderator can enable them with `/intro settings enabled:true`.",
      ephemeral: true
    });
    return;
  }

  const targetMember = interaction.options.getUser("member") ?? interaction.user;
  if (targetMember.id !== interaction.user.id && !isReviewer) {
    await interaction.reply({ content: "Only a moderator or intro reviewer can submit an intro for another member.", ephemeral: true });
    return;
  }

  const sounds = await interaction.guild!.soundboardSounds.fetch();
  const availableSounds = [...sounds.values()].filter((sound) => sound.available).slice(0, 25);
  if (availableSounds.length === 0) {
    await interaction.reply({ content: "This server has no available soundboard sounds to import.", ephemeral: true });
    return;
  }

  const startSeconds = interaction.options.getInteger("start_seconds", true);
  const durationSeconds = interaction.options.getInteger("duration_seconds", true);
  const customId = `intro:soundboard:${interaction.user.id}:${targetMember.id}:${startSeconds}:${durationSeconds}`;
  const picker = new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder("Choose a Discord soundboard sound")
    .addOptions(availableSounds.map((sound) => ({
      label: sound.name.slice(0, 100),
      value: sound.soundId,
      description: `${Math.round(sound.volume * 100)}% volume`.slice(0, 100)
    })));

  const suffix = sounds.size > availableSounds.length
    ? ` Showing the first ${availableSounds.length} available sounds.`
    : "";
  await interaction.reply({
    content: `Choose a soundboard sound for a ${durationSeconds}s clip starting at ${startSeconds}s.${suffix}`,
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(picker)],
    ephemeral: true
  });
}

function getIntroTitle(asset: Pick<IntroAsset, "originalFileName" | "sourceUri">): string {
  return asset.originalFileName?.trim() || asset.sourceUri?.trim() || "Untitled intro";
}

function formatClipRange(asset: Pick<IntroAsset, "clipStartMs" | "durationMs">): string {
  const startSeconds = (asset.clipStartMs ?? 0) / 1_000;
  const endSeconds = startSeconds + asset.durationMs / 1_000;
  return `${startSeconds.toFixed(1)}s–${endSeconds.toFixed(1)}s (${asset.durationMs / 1_000}s)`;
}

function createIntroSelectionButtons(assets: IntroAsset[]): ActionRowBuilder<ButtonBuilder> {
  const buttons = assets.map((asset) =>
    new ButtonBuilder()
      .setCustomId(`intro:select:${asset.memberId}:${asset.id}`)
      .setLabel(`Use: ${getIntroTitle(asset).slice(0, 70)}`)
      .setStyle(ButtonStyle.Primary)
  );

  return new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
}

function createIntroDeleteButtons(assets: IntroAsset[]): ActionRowBuilder<ButtonBuilder> {
  const buttons = assets.map((asset) =>
    new ButtonBuilder()
      .setCustomId(`intro:delete:${asset.memberId}:${asset.id}`)
      .setLabel(`Delete: ${getIntroTitle(asset).slice(0, 66)}`)
      .setStyle(ButtonStyle.Danger)
  );

  return new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
}

function createIntroAssignButtons(memberId: string, assets: IntroAsset[]): ActionRowBuilder<ButtonBuilder> {
  const buttons = assets.map((asset) =>
    new ButtonBuilder()
      .setCustomId(`intro:assign:${memberId}:${asset.id}`)
      .setLabel(`Assign: ${getIntroTitle(asset).slice(0, 66)}`)
      .setStyle(ButtonStyle.Primary)
  );

  return new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
}

async function handleMyIntros(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  memberId: string
): Promise<void> {
  const [assets, active] = await Promise.all([
    introRepository.listAssets(guildId, { memberId, status: "approved" }),
    introRepository.getActiveIntro(guildId, memberId)
  ]);

  if (assets.length === 0) {
    await interaction.reply({
      content: "You have no approved intros yet. Submit one with `/intro submit` or `/intro submit-url`, then wait for a moderator to approve it.",
      ephemeral: true
    });
    return;
  }

  const displayedAssets = assets.slice(0, 5);
  const lines = displayedAssets.map((asset) => {
    const activeLabel = asset.id === active?.id ? " — **Active**" : "";
    return `• **${getIntroTitle(asset)}** — ${formatClipRange(asset)}${activeLabel}`;
  });
  const suffix = assets.length > displayedAssets.length
    ? `\n\nShowing your newest ${displayedAssets.length} approved intros.`
    : "";

  await interaction.reply({
    content: `**Your approved intros**\n${lines.join("\n")}\n\nChoose one to make it active.${suffix}`,
    components: [createIntroSelectionButtons(displayedAssets)],
    ephemeral: true
  });
}

async function handleDelete(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  memberId: string
): Promise<void> {
  const assets = await introRepository.listAssets(guildId, { memberId });

  if (assets.length === 0) {
    await interaction.reply({ content: "You have no intro submissions to delete.", ephemeral: true });
    return;
  }

  const displayedAssets = assets.slice(0, 5);
  const lines = displayedAssets.map(
    (asset) => `• **${getIntroTitle(asset)}** — ${formatClipRange(asset)} — ${asset.status}`
  );
  const suffix = assets.length > displayedAssets.length
    ? "\n\nShowing your newest 5 submissions. Delete these first, then run `/intro delete` again."
    : "";

  await interaction.reply({
    content: `**Delete one of your intros**\n${lines.join("\n")}\n\nThis permanently removes the stored audio.${suffix}`,
    components: [createIntroDeleteButtons(displayedAssets)],
    ephemeral: true
  });
}

async function handleReview(
  interaction: ChatInputCommandInteraction,
  guildId: string
): Promise<void> {
  const statusFilter = (interaction.options.getString("status") ?? "pending") as "pending" | "approved" | "rejected";
  const assets = await introRepository.listAssets(guildId, { status: statusFilter });

  if (assets.length === 0) {
    await interaction.reply({
      content: `No ${statusFilter} intro submissions found.`,
      ephemeral: true
    });
    return;
  }

  const displayedAssets = assets.slice(0, 5);
  const lines = displayedAssets.map(
    (a, index) =>
      `**${index + 1}. ${getIntroTitle(a)}**\nMember: <@${a.memberId}> • Clip: ${formatClipRange(a)} • ID: \`${a.id}\``
  );

  const responseOptions: { content: string; components?: ActionRowBuilder<ButtonBuilder>[]; ephemeral: boolean } = {
    content: [
      `**Intro Submissions (${statusFilter})**`,
      lines.join("\n\n"),
      assets.length > displayedAssets.length ? `Showing the newest ${displayedAssets.length} of ${assets.length}.` : ""
    ].filter(Boolean).join("\n\n"),
    ephemeral: true
  };

  if (statusFilter === "pending") {
    responseOptions.components = displayedAssets.map((asset) => createReviewButtons(asset.id));
  }

  await interaction.reply(responseOptions);
}

async function handleApprove(
  interaction: ChatInputCommandInteraction,
  guildId: string
): Promise<void> {
  const assignMember = interaction.options.getUser("member");
  await handleApprovalPicker(interaction, guildId, assignMember?.id);
}

async function handleApprovalPicker(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  assignMemberId?: string
): Promise<void> {
  const assets = await introRepository.listAssets(guildId, { status: "pending" });

  if (assets.length === 0) {
    await interaction.reply({ content: "There are no pending intros to approve.", ephemeral: true });
    return;
  }

  const displayedAssets = assets.slice(0, 5);
  const lines = displayedAssets.map(
    (asset, index) => `**${index + 1}. ${getIntroTitle(asset)}** — <@${asset.memberId}> — ${formatClipRange(asset)}`
  );
  const suffix = assets.length > displayedAssets.length
    ? `\n\nShowing the newest ${displayedAssets.length} of ${assets.length} pending intros.`
    : "";
  const assignment = assignMemberId
    ? `\n\nApproved item will also be assigned to <@${assignMemberId}>.`
    : "";

  await interaction.reply({
    content: `**Choose an intro to approve**\n${lines.join("\n")}\n\nPress Approve for the item you want.${assignment}${suffix}`,
    components: displayedAssets.map((asset) => createReviewButtons(asset.id, assignMemberId)),
    ephemeral: true
  });
}

async function handleReject(
  interaction: ChatInputCommandInteraction,
  guildId: string
): Promise<void> {
  const assets = await introRepository.listAssets(guildId, { status: "pending" });
  if (assets.length === 0) {
    await interaction.reply({ content: "There are no pending intros to reject.", ephemeral: true });
    return;
  }

  const displayedAssets = assets.slice(0, 5);
  const lines = displayedAssets.map(
    (asset, index) => `**${index + 1}. ${getIntroTitle(asset)}** — <@${asset.memberId}> — ${formatClipRange(asset)}`
  );
  const suffix = assets.length > displayedAssets.length
    ? `\n\nShowing the newest ${displayedAssets.length} of ${assets.length} pending intros.`
    : "";
  await interaction.reply({
    content: `**Choose an intro to reject**\n${lines.join("\n")}\n\nRejection permanently deletes the stored audio.${suffix}`,
    components: displayedAssets.map((asset) => createRejectButton(asset.id)),
    ephemeral: true
  });
}

async function handleAssign(
  interaction: ChatInputCommandInteraction,
  guildId: string
): Promise<void> {
  const targetUser = interaction.options.getUser("member", true);
  const assetId = interaction.options.getString("asset_id");

  if (!assetId) {
    const assets = await introRepository.listAssets(guildId, { status: "approved" });
    if (assets.length === 0) {
      await interaction.reply({
        content: "There are no approved intros in the library yet. Approve one with `/intro review` first.",
        ephemeral: true
      });
      return;
    }

    const displayedAssets = assets.slice(0, 5);
    const lines = displayedAssets.map(
      (asset, index) => `**${index + 1}. ${getIntroTitle(asset)}** — ${formatClipRange(asset)}`
    );
    const suffix = assets.length > displayedAssets.length
      ? `\n\nShowing the newest ${displayedAssets.length} of ${assets.length} approved intros.`
      : "";

    await interaction.reply({
      content: `**Assign an intro to <@${targetUser.id}>**\n${lines.join("\n")}\n\nChoose one below.${suffix}`,
      components: [createIntroAssignButtons(targetUser.id, displayedAssets)],
      ephemeral: true
    });
    return;
  }

  try {
    await introRepository.setActiveIntro(guildId, targetUser.id, assetId);
    await interaction.reply({
      content: `Assigned approved intro \`${assetId}\` to <@${targetUser.id}>.`,
      ephemeral: true
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await interaction.reply({ content: `Assignment failed: ${msg}`, ephemeral: true });
  }
}

async function handleRemove(
  interaction: ChatInputCommandInteraction,
  guildId: string
): Promise<void> {
  const targetUser = interaction.options.getUser("member", true);

  await introRepository.clearActiveIntro(guildId, targetUser.id);

  await interaction.reply({
    content: `Removed the active intro assignment for <@${targetUser.id}>. Shared library intros were kept.`,
    ephemeral: true
  });
}

async function handleSettings(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  currentSettings: GuildIntroSettings
): Promise<void> {
  const enabled = interaction.options.getBoolean("enabled");
  const cooldownSeconds = interaction.options.getInteger("cooldown_seconds");
  const maxDurationSeconds = interaction.options.getInteger("max_duration_seconds");
  const maxStorageMb = interaction.options.getInteger("max_storage_mb");
  const reviewerRoleAction = interaction.options.getString("reviewer_role_action");
  const reviewerRole = interaction.options.getRole("reviewer_role");

  const patch: Partial<Omit<GuildIntroSettings, "guildId" | "updatedAt">> = {};

  if (enabled !== null) {
    patch.enabled = enabled;
  }
  if (cooldownSeconds !== null) {
    patch.cooldownMs = Math.max(0, cooldownSeconds) * 1000;
  }
  if (maxDurationSeconds !== null) {
    patch.maxDurationMs = maxDurationSeconds * 1_000;
  }
  if (maxStorageMb !== null) {
    patch.maxStorageBytes = Math.max(1, maxStorageMb) * 1024 * 1024;
  }

  // Handle reviewer roles with explicit add/remove/clear semantics
  if (reviewerRoleAction === "clear") {
    patch.reviewerRoleIds = [];
  } else if (reviewerRole) {
    const roleId = reviewerRole.id;
    const currentRoles = [...(currentSettings.reviewerRoleIds ?? [])];
    const action = reviewerRoleAction ?? "add";

    if (action === "add") {
      if (!currentRoles.includes(roleId)) {
        patch.reviewerRoleIds = [...currentRoles, roleId];
      }
    } else if (action === "remove") {
      patch.reviewerRoleIds = currentRoles.filter((id) => id !== roleId);
    }
  }

  const updated = await introRepository.updateSettings(guildId, patch);

  const roleMentions = updated.reviewerRoleIds.length > 0
    ? updated.reviewerRoleIds.map((r) => `<@&${r}>`).join(", ")
    : "None (Guild Owner & ManageGuild only)";

  await interaction.reply({
    content: [
      "**Updated Intro Settings**:",
      `• Enabled: \`${updated.enabled}\``,
      `• Cooldown: \`${updated.cooldownMs / 1000}s\``,
      `• Maximum Clip Length: \`${updated.maxDurationMs / 1000}s\``,
      `• Storage Limit: \`${(updated.maxStorageBytes / (1024 * 1024)).toFixed(0)} MB\``,
      `• Reviewer Roles: ${roleMentions}`
    ].join("\n"),
    ephemeral: true
  });
}
