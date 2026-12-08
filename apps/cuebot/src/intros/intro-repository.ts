import type {
  GuildIntroSettings,
  IntroApprovalStatus,
  IntroAsset,
  MemberIntroState
} from "@mediaforge/shared";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export type IntroRepositoryErrorCode =
  | "not_found"
  | "not_approved"
  | "wrong_member"
  | "storage_limit"
  | "invalid_state";

export class IntroRepositoryError extends Error {
  constructor(
    readonly code: IntroRepositoryErrorCode,
    message: string
  ) {
    super(message);
    this.name = "IntroRepositoryError";
  }
}

interface GuildIntroData {
  settings: GuildIntroSettings;
  assets: Record<string, IntroAsset>;
  memberStates: Record<string, MemberIntroState>;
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

function getDefaultStorageDirectory(): string {
  return path.join(findRepoRoot(process.cwd()), "storage", "cuebot-intros");
}

function assertSafeIdentifier(value: string, name: string): void {
  if (!value || typeof value !== "string" || !/^[a-zA-Z0-9_-]+$/.test(value)) {
    throw new IntroRepositoryError(
      "invalid_state",
      `Invalid ${name}: must contain only alphanumeric characters, hyphens, or underscores.`
    );
  }
}

function isInsideDirectory(filePath: string, parentDirectory: string): boolean {
  const relative = path.relative(path.resolve(parentDirectory), path.resolve(filePath));
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

const defaultSettings = (guildId: string): GuildIntroSettings => ({
  guildId,
  enabled: false,
  reviewerRoleIds: [],
  maxDurationMs: 10_000,
  cooldownMs: 300_000,
  maxStorageBytes: 52_428_800, // 50 MB
  updatedAt: new Date().toISOString()
});

export class IntroRepository {
  private readonly storageDir: string;
  private readonly guildWriteQueues = new Map<string, Promise<unknown>>();

  constructor(storageDirectory?: string) {
    this.storageDir = path.resolve(storageDirectory ?? getDefaultStorageDirectory());
  }

  /**
   * Serialises every read-modify-write cycle for a guild. Without this a
   * `markIntroPlayed()` from the voice listener and a concurrent `/intro`
   * command both load the same index and the second save silently discards the
   * first one's change.
   */
  private withGuildLock<T>(guildId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.guildWriteQueues.get(guildId) ?? Promise.resolve();
    const next = previous.then(operation, operation);
    this.guildWriteQueues.set(
      guildId,
      next.catch(() => undefined)
    );
    return next;
  }

  getStorageDirectory(): string {
    return this.storageDir;
  }

  private getGuildDirectory(guildId: string): string {
    assertSafeIdentifier(guildId, "guildId");
    const dir = path.join(this.storageDir, guildId);
    if (!isInsideDirectory(dir, this.storageDir)) {
      throw new IntroRepositoryError("invalid_state", "Guild path outside storage directory boundary.");
    }
    return dir;
  }

  private getGuildIndexPath(guildId: string): string {
    return path.join(this.getGuildDirectory(guildId), "index.json");
  }

  private async loadGuildData(guildId: string): Promise<GuildIntroData> {
    const indexPath = this.getGuildIndexPath(guildId);
    if (!existsSync(indexPath)) {
      return {
        settings: defaultSettings(guildId),
        assets: {},
        memberStates: {}
      };
    }

    try {
      const content = await readFile(indexPath, "utf8");
      const parsed = JSON.parse(content) as GuildIntroData;
      return {
        settings: {
          ...defaultSettings(guildId),
          ...parsed.settings,
          guildId
        },
        assets: parsed.assets ?? {},
        memberStates: parsed.memberStates ?? {}
      };
    } catch (error) {
      // Returning defaults here means the next save would overwrite the damaged
      // file and lose every approved intro for good. Keep a copy first so the
      // guild's state can be recovered by hand.
      const message = error instanceof Error ? error.message : String(error);
      console.error(`CueBot could not read intro index for guild ${guildId}: ${message}`);
      const quarantinePath = `${indexPath}.corrupt-${Date.now()}`;
      await rename(indexPath, quarantinePath).then(
        () => console.error(`Damaged intro index moved to ${quarantinePath}.`),
        () => undefined
      );

      return {
        settings: defaultSettings(guildId),
        assets: {},
        memberStates: {}
      };
    }
  }

  private async saveGuildData(guildId: string, data: GuildIntroData): Promise<void> {
    const guildDir = this.getGuildDirectory(guildId);
    await mkdir(guildDir, { recursive: true });

    const indexPath = this.getGuildIndexPath(guildId);
    const tempPath = `${indexPath}.tmp`;

    const jsonContent = JSON.stringify(data, null, 2);
    await writeFile(tempPath, jsonContent, "utf8");
    await rename(tempPath, indexPath);
  }

  private async safeUnlinkAudioFile(filePath: string): Promise<void> {
    if (!filePath) return;
    const resolved = path.resolve(filePath);
    const relative = path.relative(this.storageDir, resolved);

    // `relative` is empty when the path *is* the storage root, which must never
    // be unlinked.
    if (!relative || !isInsideDirectory(resolved, this.storageDir) || !existsSync(resolved)) {
      return;
    }

    await unlink(resolved).catch((err: unknown) => {
      console.error(`Failed to unlink intro audio file: ${filePath}, error=${String(err)}`);
    });
  }

  async getSettings(guildId: string): Promise<GuildIntroSettings> {
    const data = await this.loadGuildData(guildId);
    return data.settings;
  }

  async updateSettings(
    guildId: string,
    patch: Partial<Omit<GuildIntroSettings, "guildId" | "updatedAt">>
  ): Promise<GuildIntroSettings> {
    return this.withGuildLock(guildId, async () => {
      const data = await this.loadGuildData(guildId);

      const updatedSettings: GuildIntroSettings = {
        ...data.settings,
        ...patch,
        maxDurationMs: patch.maxDurationMs !== undefined
          ? Math.min(patch.maxDurationMs, 10_000)
          : data.settings.maxDurationMs,
        guildId,
        updatedAt: new Date().toISOString()
      };

      data.settings = updatedSettings;
      await this.saveGuildData(guildId, data);
      return updatedSettings;
    });
  }

  async getGuildStorageBytes(guildId: string): Promise<number> {
    const data = await this.loadGuildData(guildId);
    let total = 0;
    for (const asset of Object.values(data.assets)) {
      if (asset.status !== "rejected") {
        total += asset.sizeBytes || 0;
      }
    }
    return total;
  }

  async createAsset(asset: Omit<IntroAsset, "id" | "status" | "createdAt">): Promise<IntroAsset> {
    assertSafeIdentifier(asset.guildId, "guildId");
    assertSafeIdentifier(asset.memberId, "memberId");

    return this.withGuildLock(asset.guildId, async () => {
      const data = await this.loadGuildData(asset.guildId);
      const currentBytes = await this.getGuildStorageBytes(asset.guildId);

      if (currentBytes + asset.sizeBytes > data.settings.maxStorageBytes) {
        throw new IntroRepositoryError(
          "storage_limit",
          `Guild intro storage limit reached (${currentBytes} + ${asset.sizeBytes} > ${data.settings.maxStorageBytes} bytes).`
        );
      }

      const id = randomUUID();
      const createdAt = new Date().toISOString();

      const newAsset: IntroAsset = {
        ...asset,
        id,
        status: "pending",
        createdAt
      };

      data.assets[id] = newAsset;
      await this.saveGuildData(asset.guildId, data);
      return newAsset;
    });
  }

  async getAsset(guildId: string, assetId: string): Promise<IntroAsset | undefined> {
    assertSafeIdentifier(guildId, "guildId");
    assertSafeIdentifier(assetId, "assetId");

    const data = await this.loadGuildData(guildId);
    return data.assets[assetId];
  }

  async listAssets(
    guildId: string,
    filter?: { memberId?: string; status?: IntroApprovalStatus }
  ): Promise<IntroAsset[]> {
    const data = await this.loadGuildData(guildId);
    let list = Object.values(data.assets);

    if (filter?.memberId) {
      list = list.filter((a) => a.memberId === filter.memberId);
    }
    if (filter?.status) {
      list = list.filter((a) => a.status === filter.status);
    }

    return list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  async approveAsset(
    guildId: string,
    assetId: string,
    reviewerId: string,
    options?: { activate?: boolean }
  ): Promise<IntroAsset> {
    assertSafeIdentifier(guildId, "guildId");
    assertSafeIdentifier(assetId, "assetId");

    return this.withGuildLock(guildId, async () => {
      const data = await this.loadGuildData(guildId);
      const asset = data.assets[assetId];

      if (!asset) {
        throw new IntroRepositoryError("not_found", `Intro asset ${assetId} not found.`);
      }

      // Rejection deletes the audio, so a rejected asset can never be revived.
      // Without this an "approved" intro would silently never play.
      if (asset.status === "rejected") {
        throw new IntroRepositoryError(
          "invalid_state",
          `Intro asset ${assetId} was rejected and its audio was deleted. Ask for a new submission.`
        );
      }

      if (!asset.filePath || !existsSync(asset.filePath)) {
        throw new IntroRepositoryError(
          "not_found",
          `Intro audio for asset ${assetId} is missing from disk.`
        );
      }

      asset.status = "approved";
      asset.reviewedByUserId = reviewerId;
      asset.reviewedAt = new Date().toISOString();
      asset.rejectionReason = undefined;

      if (options?.activate) {
        data.memberStates[asset.memberId] = {
          ...(data.memberStates[asset.memberId] ?? { guildId, memberId: asset.memberId }),
          activeAssetId: assetId
        };
      }

      await this.saveGuildData(guildId, data);
      return asset;
    });
  }

  async rejectAsset(
    guildId: string,
    assetId: string,
    reviewerId: string,
    reason?: string
  ): Promise<IntroAsset> {
    assertSafeIdentifier(guildId, "guildId");
    assertSafeIdentifier(assetId, "assetId");

    return this.withGuildLock(guildId, async () => {
      const data = await this.loadGuildData(guildId);
      const asset = data.assets[assetId];

      if (!asset) {
        throw new IntroRepositoryError("not_found", `Intro asset ${assetId} not found.`);
      }

      asset.status = "rejected";
      asset.reviewedByUserId = reviewerId;
      asset.reviewedAt = new Date().toISOString();
      asset.rejectionReason = reason;

      // One library asset can be assigned to several members.
      for (const memberState of Object.values(data.memberStates)) {
        if (memberState.activeAssetId === assetId) {
          delete memberState.activeAssetId;
        }
      }

      // Safely delete audio file from disk
      await this.safeUnlinkAudioFile(asset.filePath);

      await this.saveGuildData(guildId, data);
      return asset;
    });
  }

  async deleteAsset(guildId: string, assetId: string): Promise<IntroAsset | undefined> {
    assertSafeIdentifier(guildId, "guildId");
    assertSafeIdentifier(assetId, "assetId");

    return this.withGuildLock(guildId, async () => {
      const data = await this.loadGuildData(guildId);
      const asset = data.assets[assetId];

      if (!asset) {
        return undefined;
      }

      // Clear the item from every member using this shared library asset.
      for (const memberState of Object.values(data.memberStates)) {
        if (memberState.activeAssetId === assetId) {
          delete memberState.activeAssetId;
        }
      }

      // Safely delete audio file from disk
      await this.safeUnlinkAudioFile(asset.filePath);

      delete data.assets[assetId];
      await this.saveGuildData(guildId, data);
      return asset;
    });
  }

  async setActiveIntro(
    guildId: string,
    memberId: string,
    assetId: string
  ): Promise<MemberIntroState> {
    assertSafeIdentifier(guildId, "guildId");
    assertSafeIdentifier(memberId, "memberId");
    assertSafeIdentifier(assetId, "assetId");

    return this.withGuildLock(guildId, async () => {
      const data = await this.loadGuildData(guildId);
      const asset = data.assets[assetId];

      if (!asset) {
        throw new IntroRepositoryError("not_found", `Intro asset ${assetId} not found.`);
      }

      if (asset.status !== "approved") {
        throw new IntroRepositoryError(
          "not_approved",
          `Cannot set unapproved asset ${assetId} as active intro.`
        );
      }

      const currentState = data.memberStates[memberId] ?? { guildId, memberId };
      const updatedState: MemberIntroState = {
        ...currentState,
        activeAssetId: assetId
      };

      data.memberStates[memberId] = updatedState;
      await this.saveGuildData(guildId, data);
      return updatedState;
    });
  }

  async clearActiveIntro(guildId: string, memberId: string): Promise<void> {
    assertSafeIdentifier(guildId, "guildId");
    assertSafeIdentifier(memberId, "memberId");

    await this.withGuildLock(guildId, async () => {
      const data = await this.loadGuildData(guildId);

      if (data.memberStates[memberId]) {
        delete data.memberStates[memberId].activeAssetId;
        await this.saveGuildData(guildId, data);
      }
    });
  }

  async getActiveIntro(guildId: string, memberId: string): Promise<IntroAsset | undefined> {
    assertSafeIdentifier(guildId, "guildId");
    assertSafeIdentifier(memberId, "memberId");

    const data = await this.loadGuildData(guildId);
    const state = data.memberStates[memberId];

    if (!state?.activeAssetId) {
      return undefined;
    }

    const asset = data.assets[state.activeAssetId];

    if (!asset || asset.status !== "approved") {
      return undefined;
    }

    if (!asset.filePath || !existsSync(asset.filePath)) {
      return undefined;
    }

    return asset;
  }

  async markIntroPlayed(guildId: string, memberId: string, playedAt: Date): Promise<void> {
    assertSafeIdentifier(guildId, "guildId");
    assertSafeIdentifier(memberId, "memberId");

    await this.withGuildLock(guildId, async () => {
      const data = await this.loadGuildData(guildId);
      const currentState = data.memberStates[memberId] ?? { guildId, memberId };
      data.memberStates[memberId] = {
        ...currentState,
        lastPlayedAt: playedAt.toISOString()
      };

      await this.saveGuildData(guildId, data);
    });
  }

  async isOnCooldown(guildId: string, memberId: string, now: Date): Promise<boolean> {
    assertSafeIdentifier(guildId, "guildId");
    assertSafeIdentifier(memberId, "memberId");

    const data = await this.loadGuildData(guildId);
    const state = data.memberStates[memberId];

    if (!state?.lastPlayedAt) {
      return false;
    }

    const lastPlayedMs = new Date(state.lastPlayedAt).getTime();
    if (Number.isNaN(lastPlayedMs)) {
      return false;
    }

    const elapsedMs = now.getTime() - lastPlayedMs;
    return elapsedMs < data.settings.cooldownMs;
  }
}

export const introRepository = new IntroRepository();
