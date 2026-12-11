// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { File as FileResource } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/file_pb";

import type { Time } from "@foxglove/rostime";
import { getReadAheadDurationDefaultTime } from "@foxglove/studio-base/constants/appSettingsDefaults";
import type { ExternalInitConfig } from "@foxglove/studio-base/context/CoreDataContext";
import type { DataSourceFactoryInitializeArgs } from "@foxglove/studio-base/context/PlayerSelectionContext";
import { IterablePlayer, WorkerIterableSource } from "@foxglove/studio-base/players/IterablePlayer";
import type { Initalization } from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import type { HybridDirectMiniMcapWorkerCallbacks } from "@foxglove/studio-base/players/IterablePlayer/coScene-data-platform/HybridDirectMiniMcapIterableSource";
import { RAW_PROFILE } from "@foxglove/studio-base/players/IterablePlayer/coScene-shard-manifest/profilePreference";
import type { Player, PlayerProblem } from "@foxglove/studio-base/players/types";
import type CoSceneConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import { BinaryOperator, CosQuery, SerializeOption } from "@foxglove/studio-base/util/coscene";
import { QueryFields } from "@foxglove/studio-base/util/queries";

import { definedUrlParams } from "./createShardManifestPlayer";

export const DIRECT_MINI_MCAP_PARAM = "directMiniMcap";
export const DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES = 500 * 1024 * 1024; // 500 MiB
export const DEFAULT_DIRECT_MINI_MCAP_PREINIT_TIMEOUT_MS = 8_000;

const LIST_FILES_PAGE_SIZE = 1000;
const MINI_MCAP_FILENAME_PATTERN = /(?:^|\/)(?:[^/]+\.)?mini\.mcap$/i;
const PAIRED_MINI_MCAP_BASENAME_PATTERN = /^(.+)\.mini\.mcap$/i;
const RAW_MCAP_BASENAME_PATTERN = /^(.+)\.mcap$/i;
const PLAYABLE_TIMELINE_EXTENSIONS = new Set([
  ".mcap",
  ".bag",
  ".db3",
  ".log",
  ".ulg",
  ".mp4",
  ".mkv",
  ".mov",
  ".avi",
]);

// Minimum valid MCAP trailing footer + magic length:
// Footer record (1B opcode + 8B uint64 length + 20B body) + 8B trailing magic = 37 bytes.
export const MCAP_TAIL_BYTES = 37;

export type DirectMiniMcapFallbackReason =
  | "disabled"
  | "raw-profile-requested"
  | "missing-context"
  | "unsupported-playback-mode"
  | "record-files-truncated"
  | "no-mini-mcap"
  | "multiple-playable-files"
  | "target-file-mismatch"
  | "file-size-exceeded"
  | "invalid-file-size"
  | "file-lookup-failed"
  | "presign-failed";

export type DirectMiniMcapCandidates = {
  miniFile: FileResource;
  miniDisplayName: string;
  miniSizeBytes: number;
  pairedRawFile?: FileResource;
  pairedRawDisplayName?: string;
  pairedRawSizeBytes?: number;
};

export type DirectMiniMcapCandidatesResolution =
  | { status: "ready"; candidates: DirectMiniMcapCandidates }
  | { status: "fallback"; reason: DirectMiniMcapFallbackReason; detail?: string };

export type DirectMiniMcapTarget = {
  fileName: string;
  displayName: string;
  sizeBytes: number;
  preSignedUrl: string;
  pairedRawFile?: {
    fileName: string;
    displayName: string;
    sizeBytes: number;
    preSignedUrl: string;
  };
};

export type DirectMiniMcapResolution =
  | { status: "ready"; target: DirectMiniMcapTarget }
  | { status: "fallback"; reason: DirectMiniMcapFallbackReason; detail?: string };

export type DirectMiniMcapConsoleApi = {
  getExternalInitConfig?: (
    ...args: Parameters<CoSceneConsoleApi["getExternalInitConfig"]>
  ) => ReturnType<CoSceneConsoleApi["getExternalInitConfig"]>;
  getFile?: (
    ...args: Parameters<CoSceneConsoleApi["getFile"]>
  ) => ReturnType<CoSceneConsoleApi["getFile"]>;
  listFiles?: (
    ...args: Parameters<CoSceneConsoleApi["listFiles"]>
  ) => ReturnType<CoSceneConsoleApi["listFiles"]>;
  generateFileDownloadUrl?: (
    ...args: Parameters<CoSceneConsoleApi["generateFileDownloadUrl"]>
  ) => ReturnType<CoSceneConsoleApi["generateFileDownloadUrl"]>;
};

function createRecursiveFilter(): string {
  const filter = CosQuery.Companion.empty();
  filter.setField(QueryFields.RECURSIVE, [BinaryOperator.EQ], ["true"]);
  return filter.toQueryString(new SerializeOption(false));
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function splitDirAndBase(filePath: string): { dir: string; base: string } {
  const normalized = filePath.trim();
  const slashIndex = normalized.lastIndexOf("/");
  if (slashIndex === -1) {
    return { dir: "", base: normalized };
  }
  return {
    dir: normalized.slice(0, slashIndex),
    base: normalized.slice(slashIndex + 1),
  };
}

export function isDirectMiniMcapEnabled(args: {
  params?: Record<string, string | undefined>;
  configEnabled?: boolean;
}): boolean {
  const paramValue = args.params?.[DIRECT_MINI_MCAP_PARAM]?.trim().toLowerCase();
  if (paramValue === "1" || paramValue === "true") {
    return true;
  }
  if (paramValue === "0" || paramValue === "false") {
    return false;
  }
  return args.configEnabled === true;
}

export function isMiniMcapFilename(filePath: string): boolean {
  const normalized = filePath.trim();
  if (normalized.length === 0 || normalized.endsWith("/")) {
    return false;
  }
  return MINI_MCAP_FILENAME_PATTERN.test(normalized);
}

export function isRawMcapFilename(filePath: string): boolean {
  const normalized = filePath.trim();
  if (normalized.length === 0 || normalized.endsWith("/") || isMiniMcapFilename(normalized)) {
    return false;
  }
  const { base } = splitDirAndBase(normalized);
  return RAW_MCAP_BASENAME_PATTERN.test(base);
}

/**
 * Checks whether `rawDisplayName` (`<stem>.mcap`) and `miniDisplayName`
 * (`<stem>.mini.mcap` or `<stem>-*.mini.mcap`) form a paired raw + compressed MCAP
 * within the same directory.
 */
export function isPairedRawAndMiniMcap(rawDisplayName: string, miniDisplayName: string): boolean {
  if (!isRawMcapFilename(rawDisplayName) || !isMiniMcapFilename(miniDisplayName)) {
    return false;
  }
  const rawParts = splitDirAndBase(rawDisplayName);
  const miniParts = splitDirAndBase(miniDisplayName);
  if (rawParts.dir !== miniParts.dir) {
    return false;
  }

  const rawMatch = RAW_MCAP_BASENAME_PATTERN.exec(rawParts.base);
  const miniMatch = PAIRED_MINI_MCAP_BASENAME_PATTERN.exec(miniParts.base);
  if (!rawMatch?.[1] || !miniMatch?.[1]) {
    return false;
  }

  const rawStem = rawMatch[1];
  const miniStem = miniMatch[1];
  return (
    miniStem === rawStem ||
    (miniStem.startsWith(`${rawStem}-`) && miniStem.length > rawStem.length + 1)
  );
}

export function isPlayableTimelineFile(filePath: string): boolean {
  const normalized = filePath.trim();
  if (normalized.length === 0 || normalized.endsWith("/")) {
    return false;
  }
  const dotIndex = normalized.lastIndexOf(".");
  if (dotIndex <= normalized.lastIndexOf("/")) {
    return false;
  }
  return PLAYABLE_TIMELINE_EXTENSIONS.has(normalized.slice(dotIndex).toLowerCase());
}

function getFileDisplayName(file: Pick<FileResource, "filename" | "name">): string {
  return file.filename.length > 0 ? file.filename : file.name;
}

function matchesTargetFile(
  targetFileName: string,
  file: Pick<FileResource, "filename" | "name">,
): boolean {
  return targetFileName === file.name || targetFileName === file.filename;
}

/**
 * Resolves whether a record or explicit file qualifies for direct `.mini.mcap` or paired
 * `<stem>.mcap` + `<stem>*.mini.mcap` hybrid playback, without signing URLs yet.
 * Keeping this step separate allows `CoSceneDataPlatformDataSourceFactory` to run `listFiles`
 * in parallel with `manifestExists` while preserving `ShardManifest` priority.
 */
export async function resolveDirectMiniMcapCandidates(args: {
  consoleApi: DirectMiniMcapConsoleApi;
  params?: Record<string, string | undefined>;
  externalInitConfig?: ExternalInitConfig;
  enabled: boolean;
  maxFileSizeBytes?: number;
}): Promise<DirectMiniMcapCandidatesResolution> {
  if (!args.enabled) {
    return { status: "fallback", reason: "disabled" };
  }

  // `?ds.profile=raw` bypasses frontend direct/Hybrid (and ShardManifest) playback and delegates
  // the requested playback `key` directly to backend `DataPlatformIterableSource` (`getStreams`).
  if (args.params?.profile === RAW_PROFILE) {
    return { status: "fallback", reason: "raw-profile-requested" };
  }

  const maxFileSizeBytes = args.maxFileSizeBytes ?? DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES;
  let initConfig = args.externalInitConfig;
  if (
    initConfig == undefined &&
    args.params?.key != undefined &&
    typeof args.consoleApi.getExternalInitConfig === "function"
  ) {
    try {
      initConfig = await args.consoleApi.getExternalInitConfig(args.params.key);
    } catch (error) {
      return {
        status: "fallback",
        reason: "missing-context",
        detail: `Failed to load externalInitConfig: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  if (initConfig == undefined) {
    return { status: "fallback", reason: "missing-context", detail: "No externalInitConfig" };
  }

  if (initConfig.jobRunsId || initConfig.workflowRunsId || initConfig.deviceId) {
    return {
      status: "fallback",
      reason: "unsupported-playback-mode",
      detail: "Job run or device playback requires data-platform backend",
    };
  }

  const files = initConfig.files;
  if (!Array.isArray(files) || files.length !== 1) {
    return {
      status: "fallback",
      reason: "unsupported-playback-mode",
      detail: `Expected single playback entry, got ${files?.length ?? 0}`,
    };
  }

  const entry = files[0]!;
  if ("jobRunsName" in entry) {
    return {
      status: "fallback",
      reason: "unsupported-playback-mode",
      detail: "Ghost/shadow mode playback requires data-platform backend",
    };
  }

  let miniFile: FileResource | undefined;
  let pairedRawFile: FileResource | undefined;

  if ("filename" in entry) {
    if (!isMiniMcapFilename(entry.filename)) {
      return {
        status: "fallback",
        reason: "no-mini-mcap",
        detail: `Explicit file is not a mini.mcap: ${entry.filename}`,
      };
    }

    if (
      initConfig.targetFileName != undefined &&
      initConfig.targetFileName.length > 0 &&
      initConfig.targetFileName !== entry.filename
    ) {
      return {
        status: "fallback",
        reason: "target-file-mismatch",
        detail: `targetFileName (${initConfig.targetFileName}) does not match explicit file (${entry.filename})`,
      };
    }

    if (typeof args.consoleApi.getFile !== "function") {
      return {
        status: "fallback",
        reason: "missing-context",
        detail: "consoleApi.getFile is unavailable",
      };
    }

    try {
      miniFile = await args.consoleApi.getFile({ name: entry.filename });
    } catch (error) {
      return {
        status: "fallback",
        reason: "file-lookup-failed",
        detail: `getFile failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  } else {
    if (typeof args.consoleApi.listFiles !== "function") {
      return {
        status: "fallback",
        reason: "missing-context",
        detail: "consoleApi.listFiles is unavailable",
      };
    }

    let listResponse;
    try {
      listResponse = await args.consoleApi.listFiles({
        parent: entry.recordName,
        pageSize: LIST_FILES_PAGE_SIZE,
        filter: createRecursiveFilter(),
        currentPage: 0,
      });
    } catch (error) {
      return {
        status: "fallback",
        reason: "file-lookup-failed",
        detail: `listFiles failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const returnedFiles = listResponse.files;
    if (
      listResponse.nextPageToken.length > 0 ||
      returnedFiles.length >= LIST_FILES_PAGE_SIZE ||
      (listResponse.totalSize > 0n && BigInt(returnedFiles.length) < listResponse.totalSize)
    ) {
      return {
        status: "fallback",
        reason: "record-files-truncated",
        detail: "Record file listing was paginated; conservatively falling back to getStreams",
      };
    }

    const playableFiles = returnedFiles.filter((file) =>
      isPlayableTimelineFile(getFileDisplayName(file)),
    );
    if (playableFiles.length === 0) {
      return { status: "fallback", reason: "no-mini-mcap" };
    }

    if (playableFiles.length === 1) {
      const soleFile = playableFiles[0]!;
      const soleDisplayName = getFileDisplayName(soleFile);
      if (!isMiniMcapFilename(soleDisplayName)) {
        return {
          status: "fallback",
          reason: "no-mini-mcap",
          detail: `Sole playable file is not a mini.mcap: ${soleDisplayName}`,
        };
      }

      if (
        initConfig.targetFileName != undefined &&
        initConfig.targetFileName.length > 0 &&
        !matchesTargetFile(initConfig.targetFileName, soleFile)
      ) {
        return {
          status: "fallback",
          reason: "target-file-mismatch",
          detail: `targetFileName (${initConfig.targetFileName}) does not match sole mini.mcap (${soleFile.name})`,
        };
      }

      miniFile = soleFile;
    } else if (playableFiles.length === 2) {
      const miniFiles = playableFiles.filter((file) =>
        isMiniMcapFilename(getFileDisplayName(file)),
      );
      const rawMcapFiles = playableFiles.filter((file) =>
        isRawMcapFilename(getFileDisplayName(file)),
      );

      if (miniFiles.length !== 1 || rawMcapFiles.length !== 1) {
        return {
          status: "fallback",
          reason: "multiple-playable-files",
          detail: `Record has ${playableFiles.length} playable timeline files that are not a paired .mcap + .mini.mcap`,
        };
      }

      const candidateMini = miniFiles[0]!;
      const candidateRaw = rawMcapFiles[0]!;
      const candidateMiniDisplay = getFileDisplayName(candidateMini);
      const candidateRawDisplay = getFileDisplayName(candidateRaw);

      if (!isPairedRawAndMiniMcap(candidateRawDisplay, candidateMiniDisplay)) {
        return {
          status: "fallback",
          reason: "multiple-playable-files",
          detail: `Unpaired .mcap (${candidateRawDisplay}) and .mini.mcap (${candidateMiniDisplay})`,
        };
      }

      if (
        initConfig.targetFileName != undefined &&
        initConfig.targetFileName.length > 0 &&
        !matchesTargetFile(initConfig.targetFileName, candidateMini) &&
        !matchesTargetFile(initConfig.targetFileName, candidateRaw)
      ) {
        return {
          status: "fallback",
          reason: "target-file-mismatch",
          detail: `targetFileName (${initConfig.targetFileName}) does not match paired mini.mcap or raw .mcap`,
        };
      }

      miniFile = candidateMini;
      pairedRawFile = candidateRaw;
    } else {
      return {
        status: "fallback",
        reason: "multiple-playable-files",
        detail: `Record has ${playableFiles.length} playable timeline files`,
      };
    }
  }

  const miniSizeBytes = Number(miniFile.size);
  if (!Number.isSafeInteger(miniSizeBytes) || miniSizeBytes < 0) {
    return {
      status: "fallback",
      reason: "file-size-exceeded",
      detail: `Invalid file metadata size: ${String(miniFile.size)}`,
    };
  }
  if (miniSizeBytes > maxFileSizeBytes) {
    return {
      status: "fallback",
      reason: "file-size-exceeded",
      detail: `File metadata size ${miniSizeBytes} exceeds max ${maxFileSizeBytes} bytes`,
    };
  }
  if (miniSizeBytes < MCAP_TAIL_BYTES) {
    return {
      status: "fallback",
      reason: "invalid-file-size",
      detail: `Mini MCAP metadata size ${miniSizeBytes} is smaller than an MCAP footer (${MCAP_TAIL_BYTES} bytes)`,
    };
  }

  let pairedRawSizeBytes: number | undefined;
  let pairedRawDisplayName: string | undefined;
  if (pairedRawFile != undefined) {
    const rawSize = Number(pairedRawFile.size);
    if (!Number.isSafeInteger(rawSize) || rawSize < MCAP_TAIL_BYTES) {
      // Fail closed on paired records so raw-only topics are never silently hidden.
      return {
        status: "fallback",
        reason: "invalid-file-size",
        detail: `Paired raw MCAP ${getFileDisplayName(pairedRawFile)} has invalid size: ${String(pairedRawFile.size)}`,
      };
    }
    pairedRawSizeBytes = rawSize;
    pairedRawDisplayName = getFileDisplayName(pairedRawFile);
  }

  return {
    status: "ready",
    candidates: {
      miniFile,
      miniDisplayName: getFileDisplayName(miniFile),
      miniSizeBytes,
      pairedRawFile,
      pairedRawDisplayName,
      pairedRawSizeBytes,
    },
  };
}

export async function generateValidatedFileDownloadUrl(
  consoleApi: DirectMiniMcapConsoleApi,
  file: FileResource,
  options?: { abortSignal?: AbortSignal },
): Promise<string> {
  if (typeof consoleApi.generateFileDownloadUrl !== "function") {
    throw new Error("consoleApi.generateFileDownloadUrl is unavailable");
  }
  const response =
    options?.abortSignal != undefined
      ? await consoleApi.generateFileDownloadUrl({ file }, { abortSignal: options.abortSignal })
      : await consoleApi.generateFileDownloadUrl({ file });
  if (!isHttpUrl(response.preSignedUrl)) {
    throw new Error("generateFileDownloadUrl returned an invalid or empty URL");
  }
  return response.preSignedUrl;
}

/**
 * Generates pre-signed object-storage URLs for the resolved `.mini.mcap` and (when paired)
 * its paired raw `.mcap` in parallel. Fails closed if either file cannot be presigned so
 * raw-only topics on paired records are never silently hidden.
 */
export async function presignDirectMiniMcapCandidates(args: {
  consoleApi: DirectMiniMcapConsoleApi;
  candidates: DirectMiniMcapCandidates;
}): Promise<DirectMiniMcapResolution> {
  if (typeof args.consoleApi.generateFileDownloadUrl !== "function") {
    return {
      status: "fallback",
      reason: "missing-context",
      detail: "consoleApi.generateFileDownloadUrl is unavailable",
    };
  }

  const { candidates } = args;
  const miniSignPromise = generateValidatedFileDownloadUrl(args.consoleApi, candidates.miniFile);
  const rawSignPromise =
    candidates.pairedRawFile != undefined
      ? generateValidatedFileDownloadUrl(args.consoleApi, candidates.pairedRawFile)
      : undefined;

  const [miniSettled, rawSettled] = await Promise.allSettled([
    miniSignPromise,
    rawSignPromise ?? Promise.resolve(undefined),
  ]);

  if (miniSettled.status === "rejected") {
    return {
      status: "fallback",
      reason: "presign-failed",
      detail: `generateFileDownloadUrl failed for mini.mcap: ${miniSettled.reason instanceof Error ? miniSettled.reason.message : String(miniSettled.reason)}`,
    };
  }

  let pairedRawTarget: DirectMiniMcapTarget["pairedRawFile"];
  if (
    candidates.pairedRawFile != undefined &&
    candidates.pairedRawDisplayName != undefined &&
    candidates.pairedRawSizeBytes != undefined
  ) {
    if (rawSettled.status === "rejected" || rawSettled.value == undefined) {
      const rawError =
        rawSettled.status === "rejected"
          ? rawSettled.reason instanceof Error
            ? rawSettled.reason.message
            : String(rawSettled.reason)
          : "empty URL";
      return {
        status: "fallback",
        reason: "presign-failed",
        detail: `generateFileDownloadUrl failed for paired raw MCAP ${candidates.pairedRawDisplayName}: ${rawError}`,
      };
    }

    pairedRawTarget = {
      fileName: candidates.pairedRawFile.name,
      displayName: candidates.pairedRawDisplayName,
      sizeBytes: candidates.pairedRawSizeBytes,
      preSignedUrl: rawSettled.value,
    };
  }

  return {
    status: "ready",
    target: {
      fileName: candidates.miniFile.name,
      displayName: candidates.miniDisplayName,
      sizeBytes: candidates.miniSizeBytes,
      preSignedUrl: miniSettled.value,
      pairedRawFile: pairedRawTarget,
    },
  };
}

function makeCancelableWorkerCallback<T>(fn: (abortSignal?: AbortSignal) => Promise<T>): {
  invoke: (requestId?: string) => Promise<T>;
  cancel: (requestId: string) => void;
  cancelAll: () => void;
} {
  const controllers = new Map<string, AbortController>();
  const invoke = async (requestId?: string): Promise<T> => {
    if (requestId == undefined) {
      return await fn(undefined);
    }
    const controller = new AbortController();
    controllers.get(requestId)?.abort();
    controllers.set(requestId, controller);
    try {
      return await fn(controller.signal);
    } finally {
      if (controllers.get(requestId) === controller) {
        controllers.delete(requestId);
      }
    }
  };
  const cancel = (requestId: string): void => {
    const controller = controllers.get(requestId);
    if (controller != undefined) {
      controllers.delete(requestId);
      controller.abort();
    }
  };
  const cancelAll = (): void => {
    for (const controller of controllers.values()) {
      controller.abort();
    }
    controllers.clear();
  };
  return { invoke, cancel, cancelAll };
}

export async function createDirectMiniMcapPlayer(args: {
  metricsCollector: DataSourceFactoryInitializeArgs["metricsCollector"];
  sourceId: string;
  target: DirectMiniMcapTarget;
  urlParams?: Record<string, string | undefined>;
  readAheadDuration?: Time;
  requestWindow?: Time;
  enablePlaybackSpillCache?: boolean;
  dataPlatformApi?: {
    baseUrl: string;
    bffUrl: string;
    auth?: string;
  };
  dataPlatformParams?: Record<string, string | undefined>;
  ensureSyncMedia?: (abortSignal?: AbortSignal) => Promise<void>;
  refreshMiniUrl?: (abortSignal?: AbortSignal) => Promise<string>;
  refreshPairedRawUrl?: (abortSignal?: AbortSignal) => Promise<string>;
  preinitializeTimeoutMs?: number;
  rawSummaryTimeoutMs?: number;
}): Promise<{ player: Player; initResult: Initalization }> {
  let player: IterablePlayer | undefined;
  const pendingProblems = new Map<string, PlayerProblem | undefined>();

  const syncMediaBridge = makeCancelableWorkerCallback(
    args.ensureSyncMedia ??
      (async () => {
        // No-op when no syncMedia coordinator is attached
      }),
  );
  const refreshMiniUrlBridge = makeCancelableWorkerCallback(
    args.refreshMiniUrl ??
      (async () => {
        throw new Error("Pre-signed URL refresh is unavailable for mini.mcap");
      }),
  );
  const refreshPairedRawUrlBridge = makeCancelableWorkerCallback(
    args.refreshPairedRawUrl ??
      (async () => {
        throw new Error("Pre-signed URL refresh is unavailable for paired raw MCAP");
      }),
  );

  const cancelAllBridges = () => {
    syncMediaBridge.cancelAll();
    refreshMiniUrlBridge.cancelAll();
    refreshPairedRawUrlBridge.cancelAll();
  };

  const initCallbacks: HybridDirectMiniMcapWorkerCallbacks = {
    ensureSyncMedia: syncMediaBridge.invoke,
    cancelSyncMedia: syncMediaBridge.cancel,
    refreshMiniUrl: refreshMiniUrlBridge.invoke,
    cancelRefreshMiniUrl: refreshMiniUrlBridge.cancel,
    refreshPairedRawUrl: refreshPairedRawUrlBridge.invoke,
    cancelRefreshPairedRawUrl: refreshPairedRawUrlBridge.cancel,
    reportProblem: (id, problem) => {
      if (player != undefined) {
        player.setProblem(id, problem);
      } else {
        pendingProblems.set(id, problem);
      }
    },
  };

  const source = new WorkerIterableSource({
    initWorker: () => {
      return new Worker(
        new URL(
          "@foxglove/studio-base/players/IterablePlayer/coScene-data-platform/HybridDirectMiniMcapIterableSource.worker",
          import.meta.url,
        ),
      );
    },
    initArgs: {
      hybridDirectMiniMcap: {
        miniFile: {
          url: args.target.preSignedUrl,
          sizeBytes: args.target.sizeBytes,
          displayName: args.target.displayName,
        },
        pairedRawFile:
          args.target.pairedRawFile != undefined
            ? {
                url: args.target.pairedRawFile.preSignedUrl,
                sizeBytes: args.target.pairedRawFile.sizeBytes,
                displayName: args.target.pairedRawFile.displayName,
              }
            : undefined,
        rawSummaryTimeoutMs: args.rawSummaryTimeoutMs,
      },
      api: args.dataPlatformApi,
      params: args.dataPlatformParams,
      requestWindow: args.requestWindow,
    },
    initCallbacks,
  });

  // Preinitialize inside the worker using CoalescingRemoteReadable + McapIndexedReader.Initialize
  // (no separate preflight GET / 37B Range probe). If Range/CORS/MCAP index validation or paired
  // raw summary verification fails, terminate cleanly and throw so the factory falls back to
  // DataPlatformIterableSource without rendering a blank error state.
  let initResult: Initalization;
  try {
    initResult = await source.preinitialize(
      args.preinitializeTimeoutMs ?? DEFAULT_DIRECT_MINI_MCAP_PREINIT_TIMEOUT_MS,
    );
  } catch (error) {
    cancelAllBridges();
    try {
      await source.terminate();
    } catch {
      // best-effort cleanup
    }
    throw error;
  }

  try {
    player = new IterablePlayer({
      metricsCollector: args.metricsCollector,
      source,
      sourceId: args.sourceId,
      urlParams: definedUrlParams(args.urlParams),
      readAheadDuration: args.readAheadDuration ?? getReadAheadDurationDefaultTime(),
      name: args.target.displayName,
      enablePlaybackSpillCache: args.enablePlaybackSpillCache === true,
    });
    for (const [id, problem] of pendingProblems) {
      player.setProblem(id, problem);
    }
    pendingProblems.clear();
    return { player, initResult };
  } catch (error) {
    cancelAllBridges();
    try {
      await source.terminate();
    } catch {
      // best-effort cleanup
    }
    throw error;
  }
}
