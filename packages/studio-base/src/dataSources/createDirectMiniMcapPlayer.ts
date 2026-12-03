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
import {
  IterablePlayer,
  WorkerSerializedIterableSource,
} from "@foxglove/studio-base/players/IterablePlayer";
import { RAW_PROFILE } from "@foxglove/studio-base/players/IterablePlayer/coScene-shard-manifest/profilePreference";
import type { Player } from "@foxglove/studio-base/players/types";
import type CoSceneConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import { BinaryOperator, CosQuery, SerializeOption } from "@foxglove/studio-base/util/coscene";
import { QueryFields } from "@foxglove/studio-base/util/queries";

import { definedUrlParams } from "./createShardManifestPlayer";

export const DIRECT_MINI_MCAP_PARAM = "directMiniMcap";
export const DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES = 500 * 1024 * 1024; // 500 MiB
export const DEFAULT_DIRECT_MINI_MCAP_PROBE_TIMEOUT_MS = 5_000;

const LIST_FILES_PAGE_SIZE = 1000;
const MINI_MCAP_FILENAME_PATTERN = /(?:^|\/)(?:[^/]+\.)?mini\.mcap$/i;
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

// MCAP trailing bytes: Footer record (1-byte opcode 0x02 + 8-byte uint64 LE length 20 + 20-byte body)
// followed by 8-byte trailing magic ("\x89MCAP0\r\n").
const MCAP_MAGIC = new Uint8Array([0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a]);
const MCAP_FOOTER_OPCODE = 0x02;
const MCAP_FOOTER_BODY_LENGTH = 20n;
export const MCAP_TAIL_BYTES = 1 + 8 + 20 + MCAP_MAGIC.byteLength; // 37 bytes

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
  | "file-lookup-failed"
  | "presign-failed"
  | "probe-failed";

export type DirectMiniMcapTarget = {
  fileName: string;
  displayName: string;
  sizeBytes: number;
  preSignedUrl: string;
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

/**
 * Verify the 37-byte MCAP tail (Footer record + trailing magic) and check that
 * `summary_start > 0`, which guarantees the file has a summary section so
 * `McapIterableSource` will not silently fall back to downloading the whole file
 * into memory via `McapUnindexedIterableSource`.
 */
export function parseIndexedMcapTail(tailBytes: Uint8Array): {
  valid: boolean;
  indexed: boolean;
  reason?: string;
} {
  if (tailBytes.byteLength !== MCAP_TAIL_BYTES) {
    return {
      valid: false,
      indexed: false,
      reason: `Unexpected MCAP tail length: ${tailBytes.byteLength}`,
    };
  }

  const magicOffset = tailBytes.byteLength - MCAP_MAGIC.byteLength;
  for (let i = 0; i < MCAP_MAGIC.byteLength; i++) {
    if (tailBytes[magicOffset + i] !== MCAP_MAGIC[i]) {
      return {
        valid: false,
        indexed: false,
        reason: "Missing MCAP trailing magic bytes",
      };
    }
  }

  if (tailBytes[0] !== MCAP_FOOTER_OPCODE) {
    return {
      valid: false,
      indexed: false,
      reason: `Unexpected MCAP footer opcode: 0x${(tailBytes[0] ?? 0).toString(16)}`,
    };
  }

  const view = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength);
  const recordLength = view.getBigUint64(1, true);
  if (recordLength !== MCAP_FOOTER_BODY_LENGTH) {
    return {
      valid: false,
      indexed: false,
      reason: `Unexpected MCAP footer record length: ${recordLength}`,
    };
  }

  const summaryStart = view.getBigUint64(9, true);
  if (summaryStart === 0n) {
    return {
      valid: true,
      indexed: false,
      reason: "MCAP file has no summary index (summaryStart === 0)",
    };
  }

  return { valid: true, indexed: true };
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  options?: { abortAfterHeaders?: boolean },
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchFn(url, {
      ...init,
      signal: controller.signal,
    });
    if (options?.abortAfterHeaders === true) {
      controller.abort();
    }
    return response;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Preflight-probe a pre-signed object-storage URL before handing it to
 * `McapIterableSourceWorker`:
 * 1. Mirrors `BrowserHttpReader.open()` (`GET` aborted after headers) to verify
 *    CORS, `Accept-Ranges: bytes`, and `Content-Length` within the size limit.
 * 2. Issues a 37-byte `Range` GET for the MCAP footer to verify HTTP 206 support
 *    and confirm the MCAP carries a summary index.
 */
export async function probeDirectMiniMcapUrl(args: {
  url: string;
  maxFileSizeBytes: number;
  probeTimeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<
  | { ok: true; sizeBytes: number }
  | { ok: false; reason: DirectMiniMcapFallbackReason; detail: string }
> {
  const fetchFn = args.fetchFn ?? fetch;
  const timeoutMs = args.probeTimeoutMs ?? DEFAULT_DIRECT_MINI_MCAP_PROBE_TIMEOUT_MS;

  let headerResp: Response;
  try {
    headerResp = await fetchWithTimeout(fetchFn, args.url, { cache: "no-store" }, timeoutMs, {
      abortAfterHeaders: true,
    });
  } catch (error) {
    return {
      ok: false,
      reason: "probe-failed",
      detail: `Header probe failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!headerResp.ok) {
    return {
      ok: false,
      reason: "probe-failed",
      detail: `Header probe returned HTTP ${headerResp.status}`,
    };
  }

  if (headerResp.headers.get("accept-ranges") !== "bytes") {
    return {
      ok: false,
      reason: "probe-failed",
      detail: "Object storage response did not expose 'Accept-Ranges: bytes'",
    };
  }

  const contentLengthHeader = headerResp.headers.get("content-length");
  const contentLength = contentLengthHeader != undefined ? Number(contentLengthHeader) : Number.NaN;
  if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
    return {
      ok: false,
      reason: "probe-failed",
      detail: `Invalid or missing Content-Length header: ${String(contentLengthHeader)}`,
    };
  }

  if (contentLength > args.maxFileSizeBytes) {
    return {
      ok: false,
      reason: "file-size-exceeded",
      detail: `File size ${contentLength} exceeds max ${args.maxFileSizeBytes} bytes`,
    };
  }

  if (contentLength < MCAP_TAIL_BYTES) {
    return {
      ok: false,
      reason: "probe-failed",
      detail: `File too small to be a valid MCAP (${contentLength} bytes)`,
    };
  }

  const tailStart = contentLength - MCAP_TAIL_BYTES;
  const tailEnd = contentLength - 1;
  let rangeResp: Response;
  try {
    rangeResp = await fetchWithTimeout(
      fetchFn,
      args.url,
      {
        headers: { range: `bytes=${tailStart}-${tailEnd}` },
        cache: "no-store",
      },
      timeoutMs,
    );
  } catch (error) {
    return {
      ok: false,
      reason: "probe-failed",
      detail: `Range probe failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (rangeResp.status !== 206) {
    void rangeResp.body?.cancel().catch(() => {});
    return {
      ok: false,
      reason: "probe-failed",
      detail: `Expected HTTP 206 for Range probe, got ${rangeResp.status}`,
    };
  }

  let tailBytes: Uint8Array;
  try {
    tailBytes = new Uint8Array(await rangeResp.arrayBuffer());
  } catch (error) {
    return {
      ok: false,
      reason: "probe-failed",
      detail: `Failed reading Range probe body: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const parsedTail = parseIndexedMcapTail(tailBytes);
  if (!parsedTail.valid || !parsedTail.indexed) {
    return {
      ok: false,
      reason: "probe-failed",
      detail: parsedTail.reason ?? "MCAP footer probe failed",
    };
  }

  return { ok: true, sizeBytes: contentLength };
}

function getFileDisplayName(file: Pick<FileResource, "filename" | "name">): string {
  return file.filename.length > 0 ? file.filename : file.name;
}

export async function resolveDirectMiniMcapTarget(args: {
  consoleApi: DirectMiniMcapConsoleApi;
  params?: Record<string, string | undefined>;
  externalInitConfig?: ExternalInitConfig;
  enabled: boolean;
  maxFileSizeBytes?: number;
  probeTimeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<DirectMiniMcapResolution> {
  if (!args.enabled) {
    return { status: "fallback", reason: "disabled" };
  }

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

  let candidate: FileResource | undefined;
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
      candidate = await args.consoleApi.getFile({ name: entry.filename });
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

    if (playableFiles.length > 1) {
      return {
        status: "fallback",
        reason: "multiple-playable-files",
        detail: `Record has ${playableFiles.length} playable timeline files`,
      };
    }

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
      initConfig.targetFileName !== soleFile.name &&
      initConfig.targetFileName !== soleFile.filename
    ) {
      return {
        status: "fallback",
        reason: "target-file-mismatch",
        detail: `targetFileName (${initConfig.targetFileName}) does not match sole mini.mcap (${soleFile.name})`,
      };
    }

    candidate = soleFile;
  }

  const metadataSizeBytes = Number(candidate.size);
  if (!Number.isFinite(metadataSizeBytes) || metadataSizeBytes < 0) {
    return {
      status: "fallback",
      reason: "file-size-exceeded",
      detail: `Invalid file metadata size: ${String(candidate.size)}`,
    };
  }
  if (metadataSizeBytes > maxFileSizeBytes) {
    return {
      status: "fallback",
      reason: "file-size-exceeded",
      detail: `File metadata size ${metadataSizeBytes} exceeds max ${maxFileSizeBytes} bytes`,
    };
  }

  if (typeof args.consoleApi.generateFileDownloadUrl !== "function") {
    return {
      status: "fallback",
      reason: "missing-context",
      detail: "consoleApi.generateFileDownloadUrl is unavailable",
    };
  }

  let preSignedUrl: string;
  try {
    const response = await args.consoleApi.generateFileDownloadUrl({ file: candidate });
    preSignedUrl = response.preSignedUrl;
  } catch (error) {
    return {
      status: "fallback",
      reason: "presign-failed",
      detail: `generateFileDownloadUrl failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!isHttpUrl(preSignedUrl)) {
    return {
      status: "fallback",
      reason: "presign-failed",
      detail: "generateFileDownloadUrl returned an invalid or empty URL",
    };
  }

  const probe = await probeDirectMiniMcapUrl({
    url: preSignedUrl,
    maxFileSizeBytes,
    probeTimeoutMs: args.probeTimeoutMs,
    fetchFn: args.fetchFn,
  });
  if (!probe.ok) {
    return { status: "fallback", reason: probe.reason, detail: probe.detail };
  }

  return {
    status: "ready",
    target: {
      fileName: candidate.name,
      displayName: getFileDisplayName(candidate),
      sizeBytes: probe.sizeBytes,
      preSignedUrl,
    },
  };
}

export function createDirectMiniMcapPlayer(args: {
  metricsCollector: DataSourceFactoryInitializeArgs["metricsCollector"];
  sourceId: string;
  preSignedUrl: string;
  name: string;
  urlParams?: Record<string, string | undefined>;
  readAheadDuration?: Time;
  enablePlaybackSpillCache?: boolean;
}): Player {
  const source = new WorkerSerializedIterableSource({
    initWorker: () => {
      return new Worker(
        new URL(
          "@foxglove/studio-base/players/IterablePlayer/Mcap/McapIterableSourceWorker.worker",
          import.meta.url,
        ),
      );
    },
    initArgs: { url: args.preSignedUrl },
  });

  return new IterablePlayer({
    metricsCollector: args.metricsCollector,
    source,
    sourceId: args.sourceId,
    urlParams: definedUrlParams(args.urlParams),
    readAheadDuration: args.readAheadDuration ?? getReadAheadDurationDefaultTime(),
    name: args.name,
    enablePlaybackSpillCache: args.enablePlaybackSpillCache === true,
  });
}
