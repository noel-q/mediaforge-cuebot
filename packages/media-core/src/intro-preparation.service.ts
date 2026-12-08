import type { AttachmentInput, MediaSourceType, QueueItem, UrlInput } from "@mediaforge/shared";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { AttachmentIngestError, prepareAttachmentInput } from "./attachment-ingest.service.js";
import { deleteCueBotTempFile } from "./cleanup.service.js";
import { FfmpegService } from "./ffmpeg.service.js";
import { FfprobeService } from "./ffprobe.service.js";
import { prepareUrlInput, UrlIngestError } from "./url-ingest.service.js";

export interface PrepareIntroOptions {
  guildId: string;
  memberId: string;
  submittedByUserId: string;
  maxDurationMs: number; // clamp to 10_000
  clipStartMs?: number;
  clipDurationMs?: number;
  maxSizeBytes: number;
  outputDirectory: string; // storage/cuebot-intros/<guildId>/<memberId>
}

export interface PreparedIntro {
  filePath: string; // .opus
  durationMs: number;
  sizeBytes: number;
  sourceType: MediaSourceType;
  sourceUri?: string;
  originalFileName?: string;
  clipStartMs: number;
}

export type IntroPreparationErrorCode =
  | "unsupported_source"
  | "too_large"
  | "no_audio_stream"
  | "storage_limit"
  | "ffmpeg_failed";

export class IntroPreparationError extends Error {
  constructor(
    readonly code: IntroPreparationErrorCode,
    message: string
  ) {
    super(message);
    this.name = "IntroPreparationError";
  }
}

function validateIdentifier(id: string, name: string): void {
  if (!id || typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new IntroPreparationError(
      "unsupported_source",
      `Invalid ${name}: must contain only alphanumeric characters, underscores, or hyphens.`
    );
  }
}

function isInsideDirectory(filePath: string, parentDirectory: string): boolean {
  const relative = path.relative(path.resolve(parentDirectory), path.resolve(filePath));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

const defaultMaxDurationMs = 10_000;
const defaultMaxSizeBytes = 25 * 1024 * 1024; // 25 MB per file default

/**
 * Retrieval seams. Production uses the shared ingestion services; tests inject
 * fakes so preparation can be exercised without a network fetch or FFmpeg.
 */
export interface IntroPreparationDependencies {
  ffprobeService: Pick<FfprobeService, "probe">;
  ffmpegService: Pick<FfmpegService, "run">;
  prepareAttachment: typeof prepareAttachmentInput;
  prepareUrl: typeof prepareUrlInput;
}

/**
 * Keeps the reason a submission failed. Wrapping an ingest rejection as
 * `ffmpeg_failed` would tell a member their file type problem was an FFmpeg
 * fault.
 */
function toPreparationError(error: unknown, context: string): IntroPreparationError {
  if (error instanceof IntroPreparationError) {
    return error;
  }

  if (error instanceof AttachmentIngestError) {
    const code: IntroPreparationErrorCode =
      error.code === "file_too_large" || error.code === "invalid_content_length"
        ? "too_large"
        : "unsupported_source";
    return new IntroPreparationError(code, error.message);
  }

  if (error instanceof UrlIngestError) {
    const code: IntroPreparationErrorCode =
      error.code === "duration_too_long" ? "too_large" : "unsupported_source";
    return new IntroPreparationError(code, error.message);
  }

  const message = error instanceof Error ? error.message : String(error);
  return new IntroPreparationError("ffmpeg_failed", `${context}: ${message}`);
}

export async function prepareIntroFromAttachment(
  input: AttachmentInput,
  options: PrepareIntroOptions,
  deps: Partial<IntroPreparationDependencies> = {}
): Promise<PreparedIntro> {
  return prepareIntro(
    {
      sourceType: "discord_attachment",
      sourceUri: input.url,
      retrieve: (dependencies) =>
        dependencies.prepareAttachment(input, {
          guildId: options.guildId,
          requestedByUserId: options.submittedByUserId
        }),
      describe: () => input.filename,
      retrievalFailure: "Failed to retrieve attachment file.",
      context: "Attachment intro preparation failed"
    },
    options,
    deps
  );
}

export async function prepareIntroFromUrl(
  input: UrlInput,
  options: PrepareIntroOptions,
  deps: Partial<IntroPreparationDependencies> = {}
): Promise<PreparedIntro> {
  return prepareIntro(
    {
      sourceType: "mediaforge_url",
      sourceUri: input.url,
      retrieve: (dependencies) =>
        dependencies.prepareUrl(input, {
          guildId: options.guildId,
          requestedByUserId: options.submittedByUserId
        }),
      describe: (queueItem) => queueItem.metadata.title,
      retrievalFailure: "Failed to download URL media.",
      context: "URL intro preparation failed"
    },
    options,
    deps
  );
}

async function prepareIntro(
  source: {
    sourceType: MediaSourceType;
    sourceUri: string;
    retrieve: (dependencies: IntroPreparationDependencies) => Promise<QueueItem>;
    describe: (queueItem: QueueItem) => string | undefined;
    retrievalFailure: string;
    context: string;
  },
  options: PrepareIntroOptions,
  deps: Partial<IntroPreparationDependencies>
): Promise<PreparedIntro> {
  validateIdentifier(options.guildId, "guildId");
  validateIdentifier(options.memberId, "memberId");

  const dependencies: IntroPreparationDependencies = {
    ffprobeService: deps.ffprobeService ?? new FfprobeService(),
    ffmpegService: deps.ffmpegService ?? new FfmpegService(),
    prepareAttachment: deps.prepareAttachment ?? prepareAttachmentInput,
    prepareUrl: deps.prepareUrl ?? prepareUrlInput
  };

  let tempFilePath: string | undefined;

  try {
    const queueItem = await source.retrieve(dependencies);
    tempFilePath = queueItem.preparedFilePath ?? queueItem.metadata.preparedFilePath;

    if (!tempFilePath || !existsSync(tempFilePath)) {
      throw new IntroPreparationError("unsupported_source", source.retrievalFailure);
    }

    return await processInputToOpus({
      tempFilePath,
      sourceType: source.sourceType,
      sourceUri: source.sourceUri,
      originalFileName: source.describe(queueItem),
      options,
      ffprobeService: dependencies.ffprobeService,
      ffmpegService: dependencies.ffmpegService
    });
  } catch (error) {
    throw toPreparationError(error, source.context);
  } finally {
    if (tempFilePath) {
      await deleteCueBotTempFile(tempFilePath).catch(() => {});
    }
  }
}

async function processInputToOpus(params: {
  tempFilePath: string;
  sourceType: MediaSourceType;
  sourceUri?: string;
  originalFileName?: string;
  options: PrepareIntroOptions;
  ffprobeService: Pick<FfprobeService, "probe">;
  ffmpegService: Pick<FfmpegService, "run">;
}): Promise<PreparedIntro> {
  const { tempFilePath, sourceType, sourceUri, originalFileName, options, ffprobeService, ffmpegService } = params;

  // Probe media
  const probe = await ffprobeService.probe(tempFilePath);
  if (!probe.codecName) {
    throw new IntroPreparationError("no_audio_stream", "The provided media contains no valid audio stream.");
  }

  // The output directory is caller-supplied, so confirm it is the managed
  // per-member intro directory before anything is written into it.
  const targetDir = path.resolve(options.outputDirectory);

  if (
    path.basename(targetDir) !== options.memberId ||
    path.basename(path.dirname(targetDir)) !== options.guildId
  ) {
    throw new IntroPreparationError(
      "unsupported_source",
      "Intro output directory must be <intro-storage>/<guildId>/<memberId>."
    );
  }

  await mkdir(targetDir, { recursive: true });

  const assetId = randomUUID();
  const outputFilePath = path.join(targetDir, `${assetId}.opus`);

  if (!isInsideDirectory(outputFilePath, targetDir)) {
    throw new IntroPreparationError("unsupported_source", "Output path outside allowed storage boundary.");
  }

  const requestedStartMs = options.clipStartMs ?? 0;
  const requestedDurationMs = options.clipDurationMs;

  if (!Number.isFinite(requestedStartMs) || requestedStartMs < 0) {
    throw new IntroPreparationError("unsupported_source", "Clip start time must be zero or greater.");
  }

  if (requestedDurationMs !== undefined && (!Number.isFinite(requestedDurationMs) || requestedDurationMs <= 0)) {
    throw new IntroPreparationError("unsupported_source", "Clip duration must be greater than zero.");
  }

  const sourceDurationMs = probe.durationMs;

  if (sourceDurationMs !== undefined && requestedStartMs >= sourceDurationMs) {
    throw new IntroPreparationError(
      "unsupported_source",
      "Clip start time is after the end of the supplied media."
    );
  }

  const effectiveMaxDurationMs = Math.min(options.maxDurationMs || defaultMaxDurationMs, defaultMaxDurationMs);
  const requestedOrMaximumDurationMs = Math.min(
    requestedDurationMs ?? effectiveMaxDurationMs,
    effectiveMaxDurationMs
  );
  const effectiveDurationMs = sourceDurationMs === undefined
    ? requestedOrMaximumDurationMs
    : Math.min(requestedOrMaximumDurationMs, sourceDurationMs - requestedStartMs);
  const startSeconds = (requestedStartMs / 1000).toFixed(3);
  const capSeconds = (effectiveDurationMs / 1000).toFixed(3);

  // Encode with FFmpeg to Opus
  try {
    await ffmpegService.run({
      inputPath: tempFilePath,
      outputPath: outputFilePath,
      args: ["-vn", "-ss", startSeconds, "-t", capSeconds, "-acodec", "libopus", "-ar", "48000", "-ac", "2"]
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new IntroPreparationError("ffmpeg_failed", `FFmpeg intro encoding failed: ${msg}`);
  }

  // Probe generated file for duration & size
  const outStat = await stat(outputFilePath);
  const effectiveMaxSizeBytes = options.maxSizeBytes || defaultMaxSizeBytes;

  if (outStat.size > effectiveMaxSizeBytes) {
    await unlink(outputFilePath).catch(() => {});
    throw new IntroPreparationError(
      "too_large",
      `Encoded intro file size (${outStat.size} bytes) exceeds maximum limit (${effectiveMaxSizeBytes} bytes).`
    );
  }

  const outProbe = await ffprobeService.probe(outputFilePath);
  const durationMs = outProbe.durationMs ?? Math.min(probe.durationMs ?? effectiveMaxDurationMs, effectiveMaxDurationMs);

  return {
    filePath: outputFilePath,
    durationMs,
    sizeBytes: outStat.size,
    sourceType,
    sourceUri,
    originalFileName,
    clipStartMs: requestedStartMs
  };
}

export class IntroPreparationService {
  constructor(
    private readonly ffprobeService = new FfprobeService(),
    private readonly ffmpegService = new FfmpegService()
  ) {}

  async prepareIntroFromAttachment(
    input: AttachmentInput,
    options: PrepareIntroOptions
  ): Promise<PreparedIntro> {
    return prepareIntroFromAttachment(input, options, {
      ffprobeService: this.ffprobeService,
      ffmpegService: this.ffmpegService
    });
  }

  async prepareIntroFromUrl(
    input: UrlInput,
    options: PrepareIntroOptions
  ): Promise<PreparedIntro> {
    return prepareIntroFromUrl(input, options, {
      ffprobeService: this.ffprobeService,
      ffmpegService: this.ffmpegService
    });
  }
}
