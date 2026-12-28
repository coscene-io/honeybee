// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";
import { McapIndexedReader, McapTypes } from "@mcap/core";
import race from "race-as-promised";

import Logger from "@foxglove/log";
import { loadDecompressHandlers } from "@foxglove/mcap-support";
import { compare, Time } from "@foxglove/rostime";
import { Immutable, MessageEvent } from "@foxglove/studio";
import { COMPRESSED_VIDEO_DATATYPES } from "@foxglove/studio-base/panels/ThreeDeeRender/foxglove";
import { DeserializingIterableSource } from "@foxglove/studio-base/players/IterablePlayer/DeserializingIterableSource";
import {
  GetBackfillMessagesArgs,
  HybridDirectMiniMcapFileArg,
  IDeserializedIterableSource,
  IIterableSource,
  Initalization,
  IterableSourceInitializeArgs,
  IteratorResult,
  MessageIteratorArgs,
  TopicWithDecodingInfo,
} from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import { McapIndexedIterableSource } from "@foxglove/studio-base/players/IterablePlayer/Mcap/McapIndexedIterableSource";
import {
  CoalescingReadOptions,
  CoalescingRemoteReadable,
  ExactByteRange,
} from "@foxglove/studio-base/players/IterablePlayer/coScene-shard-manifest/CoalescingRemoteReadable";
import { mergeShards } from "@foxglove/studio-base/players/IterablePlayer/coScene-shard-manifest/mergeShards";
import { PlayerProblem, TopicSelection, TopicStats } from "@foxglove/studio-base/players/types";
import ConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import { RosDatatypes } from "@foxglove/studio-base/types/RosDatatypes";

import { DataPlatformIterableSource } from "./DataPlatformIterableSource";

const log = Logger.getLogger(__filename);

// Keep initial Range reads small so McapIndexedReader.Initialize only fetches
// header (4 KiB), footer (37 B), and the exact summary section — never a multi-MB body.
const INIT_READ_AHEAD_BYTES = 4 * 1024;
const PLAYBACK_READ_AHEAD_MIN_BYTES = 1 * 1024 * 1024; // 1 MiB
const PLAYBACK_READ_AHEAD_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB
// Bounded LRU budget (in addition to the active streaming window) for recently completed Range
// windows (128 MiB holds ~40+ 3 MiB MCAP chunks, keeping minutes of multi-camera rewind history
// hot in worker RAM). Paired with exact MessageIndex ranges and exact backfill/bounded-lookback
// reads so multi-topic backfills, cross-chunk keyframe lookbacks, and nearby seeks reuse completed
// bytes without redundant Range fetches.
const MINI_READABLE_MAX_CACHED_BYTES = 128 * 1024 * 1024; // 128 MiB

function collectMessageIndexRanges(
  chunkIndexes: readonly McapTypes.TypedMcapRecords["ChunkIndex"][],
): ExactByteRange[] {
  const ranges: ExactByteRange[] = [];
  for (const chunk of chunkIndexes) {
    if (chunk.messageIndexLength <= 0n || chunk.messageIndexOffsets.size === 0) {
      continue;
    }
    let minOffset: bigint | undefined;
    for (const offset of chunk.messageIndexOffsets.values()) {
      if (minOffset == undefined || offset < minOffset) {
        minOffset = offset;
      }
    }
    if (minOffset != undefined) {
      ranges.push({
        start: minOffset,
        end: minOffset + chunk.messageIndexLength,
      });
    }
  }
  return ranges;
}

export const DEFAULT_RAW_SUMMARY_TIMEOUT_MS = 1_800;
export const DEFAULT_RAW_INIT_TIMEOUT_MS = 5_000;
export const DEFAULT_RAW_STREAM_TIMEOUT_MS = 5_000;

export const HYBRID_RAW_FALLBACK_PROBLEM_ID = "hybrid-raw-fallback";
const RAW_FALLBACK_PROBLEM_CONNECTION_ID = 0x7fffffff;

export function rawFallbackProblemId(operation: "stream" | "backfill", topic: string): string {
  return `${HYBRID_RAW_FALLBACK_PROBLEM_ID}:${operation}:${topic}`;
}

function computePlaybackReadAheadBytes(fileSizeBytes: number): number {
  if (fileSizeBytes <= PLAYBACK_READ_AHEAD_MIN_BYTES) {
    return Math.max(INIT_READ_AHEAD_BYTES, fileSizeBytes);
  }
  return Math.min(PLAYBACK_READ_AHEAD_MAX_BYTES, fileSizeBytes);
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function abortError(): DOMException {
  return new DOMException("signal is aborted without reason", "AbortError");
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" &&
      error != undefined &&
      "name" in error &&
      error.name === "AbortError")
  );
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function raceWithAbortAndTimeout<T>(
  promise: Promise<T>,
  options: {
    abortSignal?: AbortSignal;
    timeoutMs?: number;
    timeoutMessage: string;
    onTimeout?: () => void;
  },
): Promise<T> {
  const { abortSignal, timeoutMs, timeoutMessage, onTimeout } = options;
  if (isAborted(abortSignal)) {
    throw abortError();
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const racers: Array<Promise<T>> = [promise];

  if (abortSignal != undefined) {
    racers.push(
      new Promise<T>((_resolve, reject) => {
        onAbort = () => {
          reject(abortError());
        };
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }

  if (timeoutMs != undefined && timeoutMs > 0) {
    racers.push(
      new Promise<T>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
          onTimeout?.();
          reject(new Error(timeoutMessage));
        }, timeoutMs);
      }),
    );
  }

  try {
    return await race(racers);
  } finally {
    if (timeoutId != undefined) {
      clearTimeout(timeoutId);
    }
    if (abortSignal != undefined && onAbort != undefined) {
      abortSignal.removeEventListener("abort", onAbort);
    }
  }
}

type ChannelDefinition = {
  channelId: number;
  messageEncoding: string;
  schemaName: string | undefined;
  schemaEncoding: string | undefined;
  schemaData: Uint8Array | undefined;
};

function uint8ArraysEqual(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === b) {
    return true;
  }
  if (a == undefined || b == undefined) {
    return false;
  }
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function channelDefinitionsEqual(a: ChannelDefinition, b: ChannelDefinition): boolean {
  return (
    a.messageEncoding === b.messageEncoding &&
    a.schemaName === b.schemaName &&
    a.schemaEncoding === b.schemaEncoding &&
    uint8ArraysEqual(a.schemaData, b.schemaData)
  );
}

function collectChannelDefinitionsByTopic(
  reader: McapIndexedReader<CoalescingReadOptions>,
  label: string,
): Map<string, ChannelDefinition[]> {
  const byTopic = new Map<string, ChannelDefinition[]>();
  for (const channel of reader.channelsById.values()) {
    const schema = channel.schemaId === 0 ? undefined : reader.schemasById.get(channel.schemaId);
    if (channel.schemaId !== 0 && schema == undefined) {
      throw new Error(
        `${label} channel ${channel.id} (topic "${channel.topic}") references missing schema id ${channel.schemaId}`,
      );
    }
    let list = byTopic.get(channel.topic);
    if (list == undefined) {
      list = [];
      byTopic.set(channel.topic, list);
    }
    list.push({
      channelId: channel.id,
      messageEncoding: channel.messageEncoding,
      schemaName: schema?.name,
      schemaEncoding: schema?.encoding,
      schemaData: schema?.data,
    });
  }
  return byTopic;
}

function collectTopicChunkIndexes(
  reader: McapIndexedReader<CoalescingReadOptions>,
  label: string,
): {
  chunksByTopic: Map<string, McapTypes.TypedMcapRecords["ChunkIndex"][]>;
  channelsSeenInChunks: Set<number>;
} {
  const topicByChannelId = new Map<number, string>();
  for (const channel of reader.channelsById.values()) {
    topicByChannelId.set(channel.id, channel.topic);
  }
  const chunksByTopic = new Map<string, McapTypes.TypedMcapRecords["ChunkIndex"][]>();
  const channelsSeenInChunks = new Set<number>();
  for (const chunk of reader.chunkIndexes) {
    if (chunk.messageIndexOffsets.size === 0) {
      throw new Error(
        `${label} chunk [${chunk.messageStartTime}, ${chunk.messageEndTime}] is missing per-channel messageIndexOffsets needed to verify shared-topic coverage`,
      );
    }
    const seenTopicsInChunk = new Set<string>();
    for (const channelId of chunk.messageIndexOffsets.keys()) {
      channelsSeenInChunks.add(channelId);
      const topic = topicByChannelId.get(channelId);
      if (topic == undefined) {
        throw new Error(
          `${label} chunk [${chunk.messageStartTime}, ${chunk.messageEndTime}] references unknown channel ${channelId}`,
        );
      }
      if (seenTopicsInChunk.has(topic)) {
        continue;
      }
      seenTopicsInChunk.add(topic);
      let list = chunksByTopic.get(topic);
      if (list == undefined) {
        list = [];
        chunksByTopic.set(topic, list);
      }
      list.push(chunk);
    }
  }
  return { chunksByTopic, channelsSeenInChunks };
}

function collectSharedTopicMessageCounts(
  reader: McapIndexedReader<CoalescingReadOptions>,
  sharedTopicNames: ReadonlySet<string>,
  chunksByTopic: ReadonlyMap<string, McapTypes.TypedMcapRecords["ChunkIndex"][]>,
  channelsSeenInChunks: ReadonlySet<number>,
  label: string,
): Map<string, bigint> {
  const statistics = reader.statistics;
  if (statistics == undefined) {
    throw new Error(
      `${label} is missing statistics summary needed to verify shared-topic coverage`,
    );
  }
  if (statistics.messageCount > 0n && statistics.channelMessageCounts.size === 0) {
    throw new Error(
      `${label} statistics summary omits channelMessageCounts needed to verify shared-topic coverage`,
    );
  }

  const countsByTopic = new Map<string, bigint>();
  for (const channel of reader.channelsById.values()) {
    if (!sharedTopicNames.has(channel.topic)) {
      continue;
    }
    const count = statistics.channelMessageCounts.get(channel.id);
    if (count == undefined || count < 0n) {
      throw new Error(
        `${label} statistics.channelMessageCounts is missing explicit count for shared channel ${channel.id} (topic "${channel.topic}")`,
      );
    }
    const appearsInChunks = channelsSeenInChunks.has(channel.id);
    if (count > 0n && !appearsInChunks) {
      throw new Error(
        `${label} statistics reports ${count} messages for shared channel ${channel.id} (topic "${channel.topic}") without indexed chunks`,
      );
    }
    if (count === 0n && appearsInChunks) {
      throw new Error(
        `${label} statistics reports 0 messages for shared channel ${channel.id} (topic "${channel.topic}") despite indexed chunk entries`,
      );
    }
    countsByTopic.set(channel.topic, (countsByTopic.get(channel.topic) ?? 0n) + count);
  }

  for (const topicName of sharedTopicNames) {
    const count = countsByTopic.get(topicName);
    if (count == undefined) {
      throw new Error(`${label} is missing channel message count for shared topic "${topicName}"`);
    }
    const topicChunks = chunksByTopic.get(topicName) ?? [];
    if (count > 0n && topicChunks.length === 0) {
      throw new Error(
        `${label} reports ${count} messages for shared topic "${topicName}" without indexed chunks`,
      );
    }
  }

  return countsByTopic;
}

/**
 * Summary-only shared-topic coverage validation between paired `<stem>.mcap` and `<stem>*.mini.mcap`.
 *
 * Design contract (intentionally 0 startup `MessageIndex` Range reads so 700+ MiB / 150+ chunk
 * recordings still open in ~2 Range requests per file):
 * 1. Every shared channel must have an explicit non-negative entry in `statistics.channelMessageCounts`
 *    (cross-checked against `chunkIndexes` presence — missing entries are never defaulted to `0n`)
 *    and exact topic-level count equality (`miniTopicCount === rawTopicCount`).
 * 2. Every shared topic's mini chunk time span must cover the raw topic's chunk time span
 *    (`miniTopicStart <= rawMinStart && rawMaxEnd <= miniTopicEnd`), without requiring per-chunk
 *    overlap so legitimately re-chunked paired derivatives pass cleanly.
 * 3. Once Summary-level validation passes, the paired `.mini.mcap` is the authoritative fast-path
 *    source for shared topics. Passing `?ds.profile=raw` bypasses frontend direct/Hybrid (and
 *    ShardManifest) playback and routes the requested playback `key` directly to backend
 *    `DataPlatformIterableSource` (`getStreams`).
 */
function validateSharedTopicCoverage(
  miniReader: McapIndexedReader<CoalescingReadOptions>,
  rawReader: McapIndexedReader<CoalescingReadOptions>,
  sharedTopicNames: ReadonlySet<string>,
): void {
  if (sharedTopicNames.size === 0) {
    return;
  }

  const miniIndex = collectTopicChunkIndexes(miniReader, "Mini MCAP");
  const rawIndex = collectTopicChunkIndexes(rawReader, "Paired raw MCAP");
  const miniCountsByTopic = collectSharedTopicMessageCounts(
    miniReader,
    sharedTopicNames,
    miniIndex.chunksByTopic,
    miniIndex.channelsSeenInChunks,
    "Mini MCAP",
  );
  const rawCountsByTopic = collectSharedTopicMessageCounts(
    rawReader,
    sharedTopicNames,
    rawIndex.chunksByTopic,
    rawIndex.channelsSeenInChunks,
    "Paired raw MCAP",
  );

  for (const topicName of sharedTopicNames) {
    const rawCount = rawCountsByTopic.get(topicName)!;
    const miniCount = miniCountsByTopic.get(topicName)!;
    if (miniCount !== rawCount) {
      throw new Error(
        `Shared topic "${topicName}" message count mismatch between mini.mcap (${miniCount}) and raw .mcap (${rawCount})`,
      );
    }

    const rawChunks = rawIndex.chunksByTopic.get(topicName) ?? [];
    if (rawCount === 0n && rawChunks.length === 0) {
      continue;
    }

    const miniChunks = miniIndex.chunksByTopic.get(topicName) ?? [];
    const firstMiniChunk = miniChunks[0];
    if (firstMiniChunk == undefined) {
      throw new Error(
        `Paired mini.mcap has no indexed chunks covering shared topic "${topicName}"`,
      );
    }

    let miniTopicStart = firstMiniChunk.messageStartTime;
    let miniTopicEnd = firstMiniChunk.messageEndTime;
    for (const miniChunk of miniChunks) {
      if (miniChunk.messageStartTime < miniTopicStart) {
        miniTopicStart = miniChunk.messageStartTime;
      }
      if (miniChunk.messageEndTime > miniTopicEnd) {
        miniTopicEnd = miniChunk.messageEndTime;
      }
    }

    for (const rawChunk of rawChunks) {
      if (rawChunk.messageStartTime < miniTopicStart || rawChunk.messageEndTime > miniTopicEnd) {
        throw new Error(
          `Paired mini.mcap time range [${miniTopicStart}, ${miniTopicEnd}] for shared topic "${topicName}" does not cover shared-topic raw chunk [${rawChunk.messageStartTime}, ${rawChunk.messageEndTime}]`,
        );
      }
    }
  }
}

function extractInitProblemsByTopic(
  problems: readonly PlayerProblem[],
): Map<string, PlayerProblem> {
  const byTopic = new Map<string, PlayerProblem>();
  for (const problem of problems) {
    if (problem.severity !== "error" || problem.topic == undefined || problem.topic.length === 0) {
      continue;
    }
    if (!byTopic.has(problem.topic)) {
      byTopic.set(problem.topic, problem);
    }
  }
  return byTopic;
}

type RawFallbackState = {
  source: IIterableSource;
  usableTopics: ReadonlySet<string>;
  initProblemsByTopic: ReadonlyMap<string, PlayerProblem>;
};

type InFlightInitAttempt = {
  abortController: AbortController;
  source?: IIterableSource;
};

type ActiveBackfillRun = {
  generationsByTopic: ReadonlyMap<string, number>;
  topicsWithProblemInRun: Set<string>;
};

export type HybridDirectMiniMcapWorkerCallbacks = {
  ensureSyncMedia: (requestId?: string) => Promise<void>;
  cancelSyncMedia: (requestId: string) => void;
  refreshMiniUrl: (requestId?: string) => Promise<string>;
  cancelRefreshMiniUrl: (requestId: string) => void;
  refreshPairedRawUrl: (requestId?: string) => Promise<string>;
  cancelRefreshPairedRawUrl: (requestId: string) => void;
  reportProblem: (id: string, problem: PlayerProblem | undefined) => void;
};

export type RawFallbackSourceHooks = {
  onBackfillProblem: (
    problem: PlayerProblem,
    topic: string | undefined,
    requestedTopics: readonly string[],
    abortSignal?: AbortSignal,
  ) => void;
};

export type HybridDirectMiniMcapIterableSourceOptions = {
  miniFile: HybridDirectMiniMcapFileArg;
  pairedRawFile?: HybridDirectMiniMcapFileArg;
  rawSummaryTimeoutMs?: number;
  rawInitTimeoutMs?: number;
  rawStreamTimeoutMs?: number;
  createRawFallbackSource?: (hooks?: RawFallbackSourceHooks) => IIterableSource;
  ensureSyncMedia?: (abortSignal?: AbortSignal) => Promise<void>;
  refreshMiniUrl?: (abortSignal?: AbortSignal) => Promise<string>;
  refreshPairedRawUrl?: (abortSignal?: AbortSignal) => Promise<string>;
  reportProblem?: (id: string, problem: PlayerProblem | undefined) => void;
  onTerminate?: () => void | Promise<void>;
};

/**
 * Hybrid playback source for single `.mini.mcap` and paired `<stem>.mcap` + `<stem>*.mini.mcap`
 * records:
 * 1. Primary path: reads `.mini.mcap` directly from object storage via `CoalescingRemoteReadable`
 *    (strict `Content-Range` + single-flight pre-signed URL refresh on 401/403) +
 *    `McapIndexedIterableSource` + `DeserializingIterableSource` (zero backend cold reads).
 * 2. Paired raw summary discovery (Summary-only validation contract, ~2 Range requests per file
 *    and 0 startup `MessageIndex` scans so 700+ MiB / 150+ chunk recordings open in <200ms): reads
 *    only the footer + summary of `<stem>.mcap` in parallel, checks raw parse completeness (no
 *    dropped channels / error problems), validates full shared-topic channel & `schema.data` byte
 *    equivalence, explicit per-channel `statistics.channelMessageCounts` (`miniCount === rawCount`),
 *    and per-topic `[miniMinStart, miniMaxEnd]` chunk time-span coverage, failing closed (fallback
 *    to `DataPlatformIterableSource`) on any discrepancy. Once Summary-level checks pass,
 *    `.mini.mcap` is the authoritative fast-path source for shared topics; `?ds.profile=raw`
 *    bypasses frontend direct/Hybrid (and ShardManifest) playback and routes the requested playback
 *    `key` directly to backend `DataPlatformIterableSource` (`getStreams`).
 * 3. Lazy per-topic routing: topics present in `.mini.mcap` are always served directly; raw-only
 *    topics lazily initialize `DataPlatformIterableSource` (generation-fenced, abortable, and
 *    time-bounded) and merge with `.mini.mcap` via `mergeShards` with non-blocking timeout cleanup
 *    and per-topic/operation clearable `PlayerProblem` reporting so slow/stuck raw streams never
 *    deadlock mini cameras.
 */
export class HybridDirectMiniMcapIterableSource implements IDeserializedIterableSource {
  public readonly sourceType = "deserialized";

  readonly #miniFile: HybridDirectMiniMcapFileArg;
  readonly #pairedRawFile?: HybridDirectMiniMcapFileArg;
  readonly #rawSummaryTimeoutMs: number;
  readonly #rawInitTimeoutMs: number;
  readonly #rawStreamTimeoutMs: number;
  readonly #createRawFallbackSource?: (hooks?: RawFallbackSourceHooks) => IIterableSource;
  readonly #ensureSyncMedia?: (abortSignal?: AbortSignal) => Promise<void>;
  readonly #refreshMiniUrl?: (abortSignal?: AbortSignal) => Promise<string>;
  readonly #refreshPairedRawUrl?: (abortSignal?: AbortSignal) => Promise<string>;
  readonly #reportProblem?: (id: string, problem: PlayerProblem | undefined) => void;
  readonly #onTerminate?: () => void | Promise<void>;

  #miniSource?: DeserializingIterableSource;
  #miniReadable?: CoalescingRemoteReadable;
  #miniAbortController?: AbortController;
  #miniTopicNames = new Set<string>();
  #rawOnlyTopicNames = new Set<string>();

  #rawFallbackState?: RawFallbackState;
  #rawFallbackPromise?: Promise<RawFallbackState>;
  #rawFallbackGeneration = 0;
  #inFlightInitAttempts = new Set<InFlightInitAttempt>();

  #activeProblemIds = new Set<string>();
  #operationTopicGeneration = new Map<string, number>();
  #activeBackfillsBySignal = new Map<AbortSignal, ActiveBackfillRun>();
  #terminated = false;

  public constructor(options: HybridDirectMiniMcapIterableSourceOptions) {
    this.#miniFile = options.miniFile;
    this.#pairedRawFile = options.pairedRawFile;
    this.#rawSummaryTimeoutMs = options.rawSummaryTimeoutMs ?? DEFAULT_RAW_SUMMARY_TIMEOUT_MS;
    this.#rawInitTimeoutMs = options.rawInitTimeoutMs ?? DEFAULT_RAW_INIT_TIMEOUT_MS;
    this.#rawStreamTimeoutMs = options.rawStreamTimeoutMs ?? DEFAULT_RAW_STREAM_TIMEOUT_MS;
    this.#createRawFallbackSource = options.createRawFallbackSource;
    this.#ensureSyncMedia = options.ensureSyncMedia;
    this.#refreshMiniUrl = options.refreshMiniUrl;
    this.#refreshPairedRawUrl = options.refreshPairedRawUrl;
    this.#reportProblem = options.reportProblem;
    this.#onTerminate = options.onTerminate;
  }

  public async initialize(): Promise<Initalization> {
    const decompressHandlers = await loadDecompressHandlers();

    const miniInitAbortController = new AbortController();
    const rawAbortController = new AbortController();
    this.#miniAbortController = miniInitAbortController;

    const rawTimeoutState = { timedOut: false };
    let rawTimeoutId: ReturnType<typeof setTimeout> | undefined;
    if (this.#pairedRawFile != undefined && this.#rawSummaryTimeoutMs > 0) {
      rawTimeoutId = setTimeout(() => {
        rawTimeoutState.timedOut = true;
        rawAbortController.abort();
      }, this.#rawSummaryTimeoutMs);
    }

    const miniPromise = this.#initializeMiniSource(
      decompressHandlers,
      miniInitAbortController.signal,
    );
    const rawSummaryPromise =
      this.#pairedRawFile != undefined
        ? this.#discoverRawSummary(
            this.#pairedRawFile,
            decompressHandlers,
            rawAbortController.signal,
            rawTimeoutState,
          )
        : Promise.resolve(undefined);

    let miniResult: {
      reader: McapIndexedReader<CoalescingReadOptions>;
      readable: CoalescingRemoteReadable;
      init: Initalization;
    };
    let rawSummary:
      { reader: McapIndexedReader<CoalescingReadOptions>; init: Initalization } | undefined;
    try {
      // Fail fast if either primary mini.mcap OR paired raw.mcap summary discovery fails:
      // never silently drop raw-only topics on a paired record.
      [miniResult, rawSummary] = await Promise.all([miniPromise, rawSummaryPromise]);
    } catch (error) {
      if (rawTimeoutId != undefined) {
        clearTimeout(rawTimeoutId);
      }
      miniInitAbortController.abort();
      rawAbortController.abort();
      void miniPromise.catch(() => {});
      void rawSummaryPromise.catch(() => {});
      throw error;
    }

    const { reader: miniReader, readable: miniReadable, init: miniInit } = miniResult;
    const miniTopicsByName = new Map<string, TopicWithDecodingInfo>();
    for (const topic of miniInit.topics) {
      miniTopicsByName.set(topic.name, topic);
    }

    this.#miniTopicNames = new Set(miniTopicsByName.keys());
    this.#rawOnlyTopicNames = new Set<string>();

    const topics: TopicWithDecodingInfo[] = [...miniInit.topics];
    const topicStats = new Map<string, TopicStats>(miniInit.topicStats);
    const datatypes: RosDatatypes = new Map(miniInit.datatypes);
    const publishersByTopic = new Map<string, Set<string>>();
    for (const [topic, publishers] of miniInit.publishersByTopic) {
      publishersByTopic.set(topic, new Set(publishers));
    }
    const problems: PlayerProblem[] = [...miniInit.problems];

    let start: Time = miniInit.start;
    let end: Time = miniInit.end;

    try {
      if (rawSummary != undefined) {
        const { reader: rawReader, init: rawInit } = rawSummary;

        // Fail closed if McapIndexedIterableSource encountered any schema/channel errors on raw.mcap
        // so broken-schema raw-only topics are never silently dropped from the topic catalog.
        const rawErrorProblem = rawInit.problems.find((problem) => problem.severity === "error");
        if (rawErrorProblem != undefined) {
          throw new Error(`Paired raw MCAP has initialization error: ${rawErrorProblem.message}`);
        }

        const parsedRawTopicNames = new Set(rawInit.topics.map((topic) => topic.name));
        for (const channel of rawReader.channelsById.values()) {
          if (!parsedRawTopicNames.has(channel.topic)) {
            throw new Error(
              `Paired raw MCAP channel ${channel.id} (topic "${channel.topic}") was skipped during schema parsing`,
            );
          }
        }

        // Compare every channel (including duplicates and raw schema.data bytes) for all shared topics.
        const miniChannelDefsByTopic = collectChannelDefinitionsByTopic(miniReader, "Mini MCAP");
        const rawChannelDefsByTopic = collectChannelDefinitionsByTopic(
          rawReader,
          "Paired raw MCAP",
        );

        for (const [topicName, rawDefs] of rawChannelDefsByTopic) {
          const miniDefs = miniChannelDefsByTopic.get(topicName);
          if (miniDefs == undefined) {
            continue;
          }
          const canonical = miniDefs[0];
          if (canonical == undefined) {
            throw new Error(`Mini MCAP has no channel definition for shared topic "${topicName}"`);
          }
          for (const miniDef of miniDefs) {
            if (!channelDefinitionsEqual(canonical, miniDef)) {
              throw new Error(
                `Mini MCAP has conflicting duplicate channels on shared topic "${topicName}"`,
              );
            }
          }
          for (const rawDef of rawDefs) {
            if (!channelDefinitionsEqual(canonical, rawDef)) {
              throw new Error(
                `Shared topic "${topicName}" has incompatible channel/schema definition between mini.mcap and raw .mcap (channel ${rawDef.channelId})`,
              );
            }
          }
        }

        // Summary-only per-topic coverage validation (0 startup MessageIndex Range reads;
        // ?ds.profile=raw bypasses frontend direct/Hybrid playback and delegates the key directly
        // to backend DataPlatformIterableSource / getStreams).
        const sharedTopicNames = new Set<string>();
        for (const topicName of rawChannelDefsByTopic.keys()) {
          if (this.#miniTopicNames.has(topicName)) {
            sharedTopicNames.add(topicName);
          }
        }
        validateSharedTopicCoverage(miniReader, rawReader, sharedTopicNames);

        for (const rawTopic of rawInit.topics) {
          if (this.#miniTopicNames.has(rawTopic.name)) {
            continue;
          }
          if (this.#rawOnlyTopicNames.has(rawTopic.name)) {
            continue;
          }

          this.#rawOnlyTopicNames.add(rawTopic.name);
          topics.push(rawTopic);

          const rawStats = rawInit.topicStats.get(rawTopic.name);
          if (rawStats != undefined) {
            topicStats.set(rawTopic.name, rawStats);
          }

          const rawPublishers = rawInit.publishersByTopic.get(rawTopic.name);
          if (rawPublishers != undefined) {
            publishersByTopic.set(rawTopic.name, new Set(rawPublishers));
          }
        }

        if (this.#rawOnlyTopicNames.size > 0) {
          for (const [name, datatype] of rawInit.datatypes) {
            if (!datatypes.has(name)) {
              datatypes.set(name, datatype);
            }
          }
          if (compare(rawInit.start, start) < 0) {
            start = rawInit.start;
          }
          if (compare(rawInit.end, end) > 0) {
            end = rawInit.end;
          }
        }

        log.info(
          `Hybrid mini.mcap ready: ${this.#miniTopicNames.size} mini topics, ${this.#rawOnlyTopicNames.size} raw-only topics discovered from ${this.#pairedRawFile?.displayName ?? "paired raw mcap"}`,
        );
      }

      miniReadable.setExactReadRanges(collectMessageIndexRanges(miniReader.chunkIndexes));
      miniReadable.setReadAheadBytes(computePlaybackReadAheadBytes(this.#miniFile.sizeBytes));
      this.#miniReadable = miniReadable;
    } catch (error) {
      miniInitAbortController.abort();
      miniReadable.clearCache();
      if (rawTimeoutState.timedOut && this.#pairedRawFile != undefined) {
        throw new Error(
          `Paired raw MCAP summary discovery timed out after ${this.#rawSummaryTimeoutMs}ms for ${this.#pairedRawFile.displayName}`,
        );
      }
      throw error;
    } finally {
      if (rawTimeoutId != undefined) {
        clearTimeout(rawTimeoutId);
      }
      rawAbortController.abort();
    }

    const readerHasCompressedVideoTopic = (
      reader: McapIndexedReader<CoalescingReadOptions>,
    ): boolean => {
      for (const channel of reader.channelsById.values()) {
        const schema = reader.schemasById.get(channel.schemaId);
        if (schema != undefined && COMPRESSED_VIDEO_DATATYPES.has(schema.name)) {
          return true;
        }
      }
      return false;
    };

    const hasCompressedVideoTopic =
      topics.some(
        (topic) =>
          topic.schemaName != undefined && COMPRESSED_VIDEO_DATATYPES.has(topic.schemaName),
      ) ||
      readerHasCompressedVideoTopic(miniReader) ||
      (rawSummary != undefined && readerHasCompressedVideoTopic(rawSummary.reader));

    return {
      ...miniInit,
      start,
      end,
      topics,
      topicStats,
      datatypes,
      publishersByTopic,
      problems,
      hasCompressedVideoTopic,
      name: this.#miniFile.displayName,
    };
  }

  async #initializeMiniSource(
    decompressHandlers: McapTypes.DecompressHandlers,
    initAbortSignal: AbortSignal,
  ): Promise<{
    reader: McapIndexedReader<CoalescingReadOptions>;
    readable: CoalescingRemoteReadable;
    init: Initalization;
  }> {
    const miniReadable = new CoalescingRemoteReadable(
      this.#miniFile.url,
      INIT_READ_AHEAD_BYTES,
      this.#miniFile.sizeBytes,
      initAbortSignal,
      {
        refreshUrl: this.#refreshMiniUrl,
        contentRangeValidation: "strict",
        maxCachedBytes: MINI_READABLE_MAX_CACHED_BYTES,
      },
    );
    await miniReadable.open();

    const miniReader = await McapIndexedReader.Initialize({
      readable: miniReadable,
      decompressHandlers,
    });
    if (miniReader.chunkIndexes.length === 0 || miniReader.channelsById.size === 0) {
      throw new Error(
        `Mini MCAP ${this.#miniFile.displayName} has no indexed chunks or channels (chunks=${miniReader.chunkIndexes.length}, channels=${miniReader.channelsById.size})`,
      );
    }

    const miniMcapSource = new McapIndexedIterableSource(miniReader, {
      exactBackfillReads: true,
      exactBoundedRangeReads: true,
    });
    const miniSource = new DeserializingIterableSource(miniMcapSource);
    const miniInit = await miniSource.initialize();
    this.#miniSource = miniSource;
    return { reader: miniReader, readable: miniReadable, init: miniInit };
  }

  async #discoverRawSummary(
    rawFile: HybridDirectMiniMcapFileArg,
    decompressHandlers: McapTypes.DecompressHandlers,
    abortSignal: AbortSignal,
    timeoutState: { timedOut: boolean },
  ): Promise<{ reader: McapIndexedReader<CoalescingReadOptions>; init: Initalization }> {
    try {
      const rawReadable = new CoalescingRemoteReadable(
        rawFile.url,
        INIT_READ_AHEAD_BYTES,
        rawFile.sizeBytes,
        abortSignal,
        {
          refreshUrl: this.#refreshPairedRawUrl,
          contentRangeValidation: "strict",
        },
      );
      await rawReadable.open();

      const rawReader = await McapIndexedReader.Initialize({
        readable: rawReadable,
        decompressHandlers,
      });
      if (rawReader.chunkIndexes.length === 0 || rawReader.channelsById.size === 0) {
        throw new Error(
          `Paired raw MCAP ${rawFile.displayName} has no indexed chunks or channels (chunks=${rawReader.chunkIndexes.length}, channels=${rawReader.channelsById.size})`,
        );
      }

      const rawMetaSource = new McapIndexedIterableSource(rawReader);
      const rawInit = await rawMetaSource.initialize();
      return { reader: rawReader, init: rawInit };
    } catch (error) {
      if (timeoutState.timedOut) {
        throw new Error(
          `Paired raw MCAP summary discovery timed out after ${this.#rawSummaryTimeoutMs}ms for ${rawFile.displayName}`,
        );
      }
      throw error;
    }
  }

  #partitionTopics(topics: Immutable<TopicSelection>): {
    miniTopics: TopicSelection;
    rawOnlyTopics: TopicSelection;
  } {
    const miniTopics: TopicSelection = new Map();
    const rawOnlyTopics: TopicSelection = new Map();
    for (const [topic, payload] of topics) {
      const mutablePayload =
        payload.fields != undefined
          ? { ...payload, fields: [...payload.fields] }
          : { topic: payload.topic, preloadType: payload.preloadType };
      if (this.#miniTopicNames.has(topic)) {
        miniTopics.set(topic, mutablePayload);
      } else if (this.#rawOnlyTopicNames.has(topic)) {
        rawOnlyTopics.set(topic, mutablePayload);
      }
    }
    return { miniTopics, rawOnlyTopics };
  }

  #isTerminated(): boolean {
    return this.#terminated;
  }

  #setProblem(id: string, problem: PlayerProblem | undefined): void {
    if (problem == undefined) {
      if (!this.#activeProblemIds.delete(id)) {
        return;
      }
      this.#reportProblem?.(id, undefined);
      return;
    }
    this.#activeProblemIds.add(id);
    this.#reportProblem?.(id, problem);
  }

  #beginOperationForTopics(
    operation: "stream" | "backfill",
    topics: readonly string[],
  ): Map<string, number> {
    const generations = new Map<string, number>();
    for (const topic of topics) {
      const id = rawFallbackProblemId(operation, topic);
      const nextGen = (this.#operationTopicGeneration.get(id) ?? 0) + 1;
      this.#operationTopicGeneration.set(id, nextGen);
      generations.set(topic, nextGen);
    }
    return generations;
  }

  #isCurrentOperationGeneration(
    operation: "stream" | "backfill",
    topic: string,
    generation: number,
  ): boolean {
    return (
      this.#operationTopicGeneration.get(rawFallbackProblemId(operation, topic)) === generation
    );
  }

  #setScopedProblem(
    operation: "stream" | "backfill",
    topic: string,
    generation: number,
    problem: PlayerProblem | undefined,
  ): void {
    if (!this.#isCurrentOperationGeneration(operation, topic, generation)) {
      return;
    }
    this.#setProblem(rawFallbackProblemId(operation, topic), problem);
  }

  #partitionUsableRawTopics(
    rawOnlyTopics: TopicSelection,
    rawState: RawFallbackState,
  ): {
    usableRawTopics: TopicSelection;
    unusableProblems: Array<{ topic: string; problem: PlayerProblem }>;
  } {
    const usableRawTopics: TopicSelection = new Map();
    const unusableProblems: Array<{ topic: string; problem: PlayerProblem }> = [];
    for (const [topic, payload] of rawOnlyTopics) {
      const initProblem = rawState.initProblemsByTopic.get(topic);
      if (initProblem != undefined) {
        unusableProblems.push({
          topic,
          problem: {
            severity: "warn",
            message: `Raw-only topic "${topic}" could not be initialized by data-platform: ${initProblem.message}`,
            tip:
              initProblem.tip ??
              "Primary mini.mcap playback continues uninterrupted. Use ?ds.profile=raw to fall back fully to data-platform streaming.",
            error: initProblem.error,
          },
        });
        continue;
      }
      if (!rawState.usableTopics.has(topic)) {
        unusableProblems.push({
          topic,
          problem: {
            severity: "warn",
            message: `Raw-only topic "${topic}" is not available from data-platform metadata`,
            tip: "Primary mini.mcap playback continues uninterrupted. Use ?ds.profile=raw to fall back fully to data-platform streaming.",
          },
        });
        continue;
      }
      usableRawTopics.set(topic, payload);
    }
    return { usableRawTopics, unusableProblems };
  }

  async #ensureRawFallbackSource(abortSignal?: AbortSignal): Promise<RawFallbackState> {
    if (this.#isTerminated()) {
      throw new Error("HybridDirectMiniMcapIterableSource has been terminated");
    }
    if (isAborted(abortSignal)) {
      throw abortError();
    }
    if (this.#rawFallbackState != undefined) {
      return this.#rawFallbackState;
    }
    if (this.#createRawFallbackSource == undefined) {
      throw new Error("DataPlatform fallback source is unavailable for raw-only topics");
    }

    if (this.#rawFallbackPromise == undefined) {
      const generation = ++this.#rawFallbackGeneration;
      const attemptAbort = new AbortController();
      const attempt: InFlightInitAttempt = { abortController: attemptAbort };
      this.#inFlightInitAttempts.add(attempt);

      const disposeAttempt = () => {
        attemptAbort.abort();
        const attemptSource = attempt.source;
        if (attemptSource != undefined && attemptSource !== this.#rawFallbackState?.source) {
          attempt.source = undefined;
          void attemptSource.terminate?.().catch(() => {});
        }
        this.#inFlightInitAttempts.delete(attempt);
      };

      const isStale = () =>
        this.#isTerminated() ||
        generation !== this.#rawFallbackGeneration ||
        attemptAbort.signal.aborted;

      const hooks: RawFallbackSourceHooks = {
        onBackfillProblem: (problem, topic, requestedTopics, callAbortSignal) => {
          if (callAbortSignal != undefined) {
            const activeRun = this.#activeBackfillsBySignal.get(callAbortSignal);
            if (activeRun == undefined) {
              return;
            }
            const affectedTopics = topic != undefined ? [topic] : requestedTopics;
            for (const affectedTopic of affectedTopics) {
              const gen = activeRun.generationsByTopic.get(affectedTopic);
              if (
                gen == undefined ||
                !this.#isCurrentOperationGeneration("backfill", affectedTopic, gen)
              ) {
                continue;
              }
              activeRun.topicsWithProblemInRun.add(affectedTopic);
              this.#setScopedProblem("backfill", affectedTopic, gen, problem);
            }
            return;
          }

          const affectedTopics = topic != undefined ? [topic] : requestedTopics;
          for (const affectedTopic of affectedTopics) {
            const currentGen = this.#operationTopicGeneration.get(
              rawFallbackProblemId("backfill", affectedTopic),
            );
            for (const activeRun of this.#activeBackfillsBySignal.values()) {
              if (
                currentGen != undefined &&
                activeRun.generationsByTopic.get(affectedTopic) === currentGen
              ) {
                activeRun.topicsWithProblemInRun.add(affectedTopic);
              }
            }
            if (currentGen != undefined) {
              this.#setScopedProblem("backfill", affectedTopic, currentGen, problem);
            } else {
              this.#setProblem(rawFallbackProblemId("backfill", affectedTopic), problem);
            }
          }
        },
      };

      const initAttempt = (async (): Promise<RawFallbackState> => {
        try {
          await this.#ensureSyncMedia?.(attemptAbort.signal);
          if (isStale()) {
            throw new Error("Raw-only data-platform initialization was superseded");
          }
          const source = this.#createRawFallbackSource!(hooks);
          attempt.source = source;
          const initResult = await source.initialize(attemptAbort.signal);
          if (isStale()) {
            if (attempt.source === source) {
              attempt.source = undefined;
              await source.terminate?.();
            }
            throw new Error("Raw-only data-platform initialization was superseded");
          }
          const usableTopics = new Set(initResult.topics.map((topic) => topic.name));
          const initProblemsByTopic = extractInitProblemsByTopic(initResult.problems);
          const state: RawFallbackState = {
            source,
            usableTopics,
            initProblemsByTopic,
          };
          this.#rawFallbackState = state;
          this.#inFlightInitAttempts.delete(attempt);
          return state;
        } catch (error) {
          disposeAttempt();
          throw error;
        }
      })();

      // Prevent unhandled rejection noise when an invalidated attempt settles later.
      initAttempt.catch(() => {});

      const boundedInitPromise = raceWithAbortAndTimeout(initAttempt, {
        abortSignal: attemptAbort.signal,
        timeoutMs: this.#rawInitTimeoutMs,
        timeoutMessage: `Timed out after ${this.#rawInitTimeoutMs}ms initializing raw-only data-platform fallback`,
        onTimeout: () => {
          // Advance generation, abort the underlying fetch/syncMedia signal, and terminate any
          // in-flight source immediately so timed-out metadata requests never leak.
          if (this.#rawFallbackGeneration === generation) {
            this.#rawFallbackGeneration++;
          }
          disposeAttempt();
          if (this.#rawFallbackPromise === boundedInitPromise) {
            this.#rawFallbackPromise = undefined;
          }
        },
      }).catch((error: unknown) => {
        if (this.#rawFallbackPromise === boundedInitPromise) {
          this.#rawFallbackPromise = undefined;
        }
        throw error;
      });

      boundedInitPromise.catch(() => {});
      this.#rawFallbackPromise = boundedInitPromise;
    }

    return await raceWithAbortAndTimeout(this.#rawFallbackPromise, {
      abortSignal,
      timeoutMessage: "Raw-only data-platform initialization aborted",
    });
  }

  async *#createResilientRawIterator(
    args: Immutable<MessageIteratorArgs>,
    rawOnlyTopics: TopicSelection,
  ): AsyncIterableIterator<Readonly<IteratorResult>> {
    const rawAbortController = new AbortController();
    const externalAbortSignal = args.abortSignal;
    const onExternalAbort = () => {
      rawAbortController.abort();
    };
    if (externalAbortSignal != undefined) {
      if (externalAbortSignal.aborted) {
        rawAbortController.abort();
        return;
      }
      externalAbortSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const requestedRawTopicNames = Array.from(rawOnlyTopics.keys());
    const streamGenByTopic = this.#beginOperationForTopics("stream", requestedRawTopicNames);
    const topicsWithProblemInRun = new Set<string>();
    let activeTopicNames = requestedRawTopicNames;
    let rawIterator: AsyncIterableIterator<Readonly<IteratorResult>> | undefined;
    try {
      const rawState = await this.#ensureRawFallbackSource(rawAbortController.signal);
      if (isAborted(externalAbortSignal)) {
        return;
      }

      const { usableRawTopics, unusableProblems } = this.#partitionUsableRawTopics(
        rawOnlyTopics,
        rawState,
      );
      for (const { topic, problem } of unusableProblems) {
        const gen = streamGenByTopic.get(topic);
        if (gen == undefined || !this.#isCurrentOperationGeneration("stream", topic, gen)) {
          continue;
        }
        topicsWithProblemInRun.add(topic);
        this.#setScopedProblem("stream", topic, gen, problem);
        if (this.#reportProblem == undefined) {
          yield {
            type: "problem",
            connectionId: RAW_FALLBACK_PROBLEM_CONNECTION_ID,
            topic,
            problem,
          };
        }
      }

      if (usableRawTopics.size === 0) {
        return;
      }

      activeTopicNames = Array.from(usableRawTopics.keys());
      rawIterator = rawState.source.messageIterator({
        ...args,
        topics: usableRawTopics,
        abortSignal: rawAbortController.signal,
      });

      const topicList = activeTopicNames.join(", ");
      for (;;) {
        if (isAborted(externalAbortSignal)) {
          return;
        }
        const next = await raceWithAbortAndTimeout(rawIterator.next(), {
          abortSignal: externalAbortSignal,
          timeoutMs: this.#rawStreamTimeoutMs,
          timeoutMessage: `Raw-only stream timed out after ${this.#rawStreamTimeoutMs}ms for (${topicList})`,
          onTimeout: () => {
            rawAbortController.abort();
          },
        });
        if (next.done === true) {
          // Clear stream warnings only for topics in this subscription that finished cleanly
          // and whose generation has not been superseded by a newer stream.
          for (const topic of activeTopicNames) {
            const gen = streamGenByTopic.get(topic);
            if (gen != undefined && !topicsWithProblemInRun.has(topic)) {
              this.#setScopedProblem("stream", topic, gen, undefined);
            }
          }
          return;
        }
        if (isAborted(externalAbortSignal)) {
          return;
        }
        if (next.value.type === "problem") {
          const problemTopic = next.value.topic;
          const affectedTopics =
            problemTopic != undefined && streamGenByTopic.has(problemTopic)
              ? [problemTopic]
              : activeTopicNames;
          let anyCurrent = false;
          for (const topic of affectedTopics) {
            const gen = streamGenByTopic.get(topic);
            if (gen == undefined || !this.#isCurrentOperationGeneration("stream", topic, gen)) {
              continue;
            }
            anyCurrent = true;
            topicsWithProblemInRun.add(topic);
            if (this.#reportProblem != undefined) {
              this.#setScopedProblem("stream", topic, gen, next.value.problem);
            }
          }
          if (this.#reportProblem == undefined && anyCurrent) {
            yield next.value;
          }
          continue;
        }
        if (next.value.type === "message-event") {
          const msgTopic = next.value.msgEvent.topic;
          const gen = streamGenByTopic.get(msgTopic);
          if (gen != undefined && !topicsWithProblemInRun.has(msgTopic)) {
            this.#setScopedProblem("stream", msgTopic, gen, undefined);
          }
        }
        yield next.value;
      }
    } catch (error) {
      if (isAborted(externalAbortSignal) && isAbortError(error)) {
        return;
      }
      rawAbortController.abort();
      const topicList = activeTopicNames.join(", ");
      log.warn(
        `Raw-only fallback stream failed for [${topicList}]; continuing mini.mcap playback:`,
        error,
      );
      const problem: PlayerProblem = {
        severity: "warn",
        message: `Failed to load raw-only topics (${topicList}): ${formatErrorMessage(error)}`,
        tip: "Primary mini.mcap playback continues uninterrupted. Use ?ds.profile=raw to fall back fully to data-platform streaming.",
      };
      let anyCurrent = false;
      for (const topic of activeTopicNames) {
        const gen = streamGenByTopic.get(topic);
        if (gen == undefined || !this.#isCurrentOperationGeneration("stream", topic, gen)) {
          continue;
        }
        anyCurrent = true;
        this.#setScopedProblem("stream", topic, gen, problem);
      }
      if (this.#reportProblem == undefined && anyCurrent) {
        yield {
          type: "problem",
          connectionId: RAW_FALLBACK_PROBLEM_CONNECTION_ID,
          topic: activeTopicNames.length === 1 ? activeTopicNames[0] : undefined,
          problem,
        };
      }
    } finally {
      if (externalAbortSignal != undefined) {
        externalAbortSignal.removeEventListener("abort", onExternalAbort);
      }
      rawAbortController.abort();
      // Never await rawIterator.return() on the playback path: JS async generators queue
      // .return() behind a stalled .next(), which would deadlock mergeShards and mini.mcap
      // cameras if the underlying stream ignores abortSignal.
      void rawIterator?.return?.().catch(() => {});
    }
  }

  public async *messageIterator(
    args: Immutable<MessageIteratorArgs>,
  ): AsyncIterableIterator<Readonly<IteratorResult>> {
    const miniSource = this.#miniSource;
    if (miniSource == undefined) {
      throw new Error("HybridDirectMiniMcapIterableSource is not initialized");
    }
    if (isAborted(args.abortSignal) || args.topics.size === 0) {
      return;
    }

    const { miniTopics, rawOnlyTopics } = this.#partitionTopics(args.topics);
    if (miniTopics.size === 0 && rawOnlyTopics.size === 0) {
      return;
    }

    if (rawOnlyTopics.size === 0) {
      yield* miniSource.messageIterator({
        ...args,
        topics: miniTopics,
      });
      return;
    }

    const rawIter = this.#createResilientRawIterator(args, rawOnlyTopics);
    if (miniTopics.size === 0) {
      yield* rawIter;
      return;
    }

    const miniIter = miniSource
      .messageIterator({
        ...args,
        topics: miniTopics,
      })
      [Symbol.asyncIterator]();

    yield* mergeShards<unknown>([miniIter, rawIter[Symbol.asyncIterator]()], args.abortSignal);
  }

  public async getBackfillMessages(
    args: Immutable<GetBackfillMessagesArgs>,
  ): Promise<MessageEvent[]> {
    const miniSource = this.#miniSource;
    if (miniSource == undefined) {
      throw new Error("HybridDirectMiniMcapIterableSource is not initialized");
    }
    if (isAborted(args.abortSignal) || args.topics.size === 0) {
      return [];
    }

    const { miniTopics, rawOnlyTopics } = this.#partitionTopics(args.topics);
    if (miniTopics.size === 0 && rawOnlyTopics.size === 0) {
      return [];
    }

    if (rawOnlyTopics.size === 0) {
      try {
        return await miniSource.getBackfillMessages({
          ...args,
          topics: miniTopics,
        });
      } catch (error) {
        if (isAborted(args.abortSignal) && isAbortError(error)) {
          return [];
        }
        throw error;
      }
    }

    const miniPromise =
      miniTopics.size > 0
        ? miniSource
            .getBackfillMessages({
              ...args,
              topics: miniTopics,
            })
            .catch((error: unknown) => {
              if (isAborted(args.abortSignal) && isAbortError(error)) {
                return [] as MessageEvent[];
              }
              throw error;
            })
        : Promise.resolve<MessageEvent[]>([]);

    const requestedRawTopicNames = Array.from(rawOnlyTopics.keys());
    const rawPromise = (async (): Promise<MessageEvent[]> => {
      const rawAbortController = new AbortController();
      const externalAbortSignal = args.abortSignal;
      const onExternalAbort = () => {
        rawAbortController.abort();
      };
      if (externalAbortSignal != undefined) {
        if (externalAbortSignal.aborted) {
          rawAbortController.abort();
          return [];
        }
        externalAbortSignal.addEventListener("abort", onExternalAbort, { once: true });
      }

      const backfillGenByTopic = this.#beginOperationForTopics("backfill", requestedRawTopicNames);
      const activeRun: ActiveBackfillRun = {
        generationsByTopic: backfillGenByTopic,
        topicsWithProblemInRun: new Set<string>(),
      };
      this.#activeBackfillsBySignal.set(rawAbortController.signal, activeRun);
      let activeTopicNames = requestedRawTopicNames;

      try {
        const rawState = await this.#ensureRawFallbackSource(rawAbortController.signal);
        if (isAborted(externalAbortSignal)) {
          return [];
        }

        const { usableRawTopics, unusableProblems } = this.#partitionUsableRawTopics(
          rawOnlyTopics,
          rawState,
        );
        for (const { topic, problem } of unusableProblems) {
          const gen = backfillGenByTopic.get(topic);
          if (gen != undefined) {
            activeRun.topicsWithProblemInRun.add(topic);
            this.#setScopedProblem("backfill", topic, gen, problem);
          }
        }

        if (usableRawTopics.size === 0) {
          return [];
        }

        activeTopicNames = Array.from(usableRawTopics.keys());
        const topicList = activeTopicNames.join(", ");
        const messages = await raceWithAbortAndTimeout(
          rawState.source.getBackfillMessages({
            ...args,
            topics: usableRawTopics,
            abortSignal: rawAbortController.signal,
          }),
          {
            abortSignal: externalAbortSignal,
            timeoutMs: this.#rawStreamTimeoutMs,
            timeoutMessage: `Raw-only backfill timed out after ${this.#rawStreamTimeoutMs}ms for (${topicList})`,
            onTimeout: () => {
              rawAbortController.abort();
            },
          },
        );
        if (!isAborted(externalAbortSignal)) {
          // Clear backfill warnings only for topics in this request that had no underlying problem
          // and whose generation has not been superseded by a newer backfill.
          for (const topic of activeTopicNames) {
            const gen = backfillGenByTopic.get(topic);
            if (gen != undefined && !activeRun.topicsWithProblemInRun.has(topic)) {
              this.#setScopedProblem("backfill", topic, gen, undefined);
            }
          }
        }
        return messages;
      } catch (error) {
        if (isAborted(externalAbortSignal) && isAbortError(error)) {
          return [];
        }
        rawAbortController.abort();
        const topicList = activeTopicNames.join(", ");
        log.warn(`Raw-only backfill failed for [${topicList}]:`, error);
        const problem: PlayerProblem = {
          severity: "warn",
          message: `Failed to backfill raw-only topics (${topicList}): ${formatErrorMessage(error)}`,
          tip: "Primary mini.mcap playback continues uninterrupted. Use ?ds.profile=raw to fall back fully to data-platform streaming.",
        };
        for (const topic of activeTopicNames) {
          const gen = backfillGenByTopic.get(topic);
          if (gen != undefined) {
            this.#setScopedProblem("backfill", topic, gen, problem);
          }
        }
        return [];
      } finally {
        this.#activeBackfillsBySignal.delete(rawAbortController.signal);
        if (externalAbortSignal != undefined) {
          externalAbortSignal.removeEventListener("abort", onExternalAbort);
        }
        rawAbortController.abort();
      }
    })();

    const [miniMessages, rawMessages] = await Promise.all([miniPromise, rawPromise]);
    if (isAborted(args.abortSignal)) {
      return [];
    }
    if (rawMessages.length === 0) {
      return miniMessages;
    }
    if (miniMessages.length === 0) {
      return rawMessages;
    }

    const merged = [...miniMessages, ...rawMessages];
    merged.sort((a, b) => compare(a.receiveTime, b.receiveTime));
    return merged;
  }

  public setPlaybackSpeed(speed: number): void {
    this.#miniSource?.setPlaybackSpeed(speed);
  }

  public async terminate(): Promise<void> {
    this.#terminated = true;
    this.#miniAbortController?.abort();
    this.#miniAbortController = undefined;
    this.#miniReadable?.clearCache();
    this.#miniReadable = undefined;
    this.#rawFallbackGeneration++;
    this.#rawFallbackPromise = undefined;
    const inFlightAttempts = Array.from(this.#inFlightInitAttempts);
    this.#inFlightInitAttempts.clear();
    const terminatePromises: Array<Promise<void>> = [];
    for (const attempt of inFlightAttempts) {
      attempt.abortController.abort();
      const attemptSource = attempt.source;
      attempt.source = undefined;
      if (attemptSource != undefined && attemptSource !== this.#rawFallbackState?.source) {
        terminatePromises.push(Promise.resolve(attemptSource.terminate?.()).catch(() => {}));
      }
    }
    if (this.#miniSource != undefined) {
      terminatePromises.push(this.#miniSource.terminate());
    }
    if (this.#rawFallbackState?.source != undefined) {
      terminatePromises.push(Promise.resolve(this.#rawFallbackState.source.terminate?.()));
    }
    await Promise.all(terminatePromises);
    await this.#onTerminate?.();
  }
}

export function initialize(
  args: IterableSourceInitializeArgs,
  callbacks?: Comlink.Remote<HybridDirectMiniMcapWorkerCallbacks>,
): HybridDirectMiniMcapIterableSource {
  const hybridConfig = args.hybridDirectMiniMcap;
  if (hybridConfig == undefined) {
    throw new Error("hybridDirectMiniMcap config is required");
  }

  const { api, params, requestWindow } = args;
  const projectId = params?.projectId;
  const warehouseId = params?.warehouseId;
  const key = params?.key;
  const canCreateDataPlatformFallback =
    api != undefined &&
    projectId != undefined &&
    projectId.length > 0 &&
    warehouseId != undefined &&
    warehouseId.length > 0 &&
    key != undefined &&
    key.length > 0;

  let workerConsoleApi: ConsoleApi | undefined;
  const getWorkerConsoleApi = (): ConsoleApi => {
    if (workerConsoleApi == undefined) {
      if (!canCreateDataPlatformFallback) {
        throw new Error("DataPlatform fallback API configuration is incomplete");
      }
      workerConsoleApi = new ConsoleApi(api.baseUrl, api.bffUrl, api.auth ?? "");
      void workerConsoleApi.setApiBaseInfo(
        {
          warehouseId,
          projectId,
          recordId: params?.recordId,
        },
        { fetchPermissionList: false },
      );
    }
    return workerConsoleApi;
  };

  let nextCallbackRequestSeq = 0;
  const invokeCancelable = async <T>(
    invoke: (requestId: string) => Promise<T>,
    cancel: ((requestId: string) => Promise<void> | void) | undefined,
    abortSignal: AbortSignal | undefined,
    abortMessage: string,
  ): Promise<T> => {
    if (isAborted(abortSignal)) {
      throw abortError();
    }
    const requestId = `hybrid-cb-${++nextCallbackRequestSeq}`;
    let onAbort: (() => void) | undefined;
    if (abortSignal != undefined && cancel != undefined) {
      onAbort = () => {
        void Promise.resolve(cancel(requestId)).catch(() => {});
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      return await raceWithAbortAndTimeout(invoke(requestId), {
        abortSignal,
        timeoutMessage: abortMessage,
      });
    } finally {
      if (abortSignal != undefined && onAbort != undefined) {
        abortSignal.removeEventListener("abort", onAbort);
      }
    }
  };

  const ensureSyncMedia =
    callbacks != undefined
      ? async (abortSignal?: AbortSignal) => {
          await invokeCancelable(
            async (requestId) => {
              await callbacks.ensureSyncMedia(requestId);
            },
            async (requestId) => {
              await callbacks.cancelSyncMedia(requestId);
            },
            abortSignal,
            "syncMedia aborted",
          );
        }
      : canCreateDataPlatformFallback
        ? async (abortSignal?: AbortSignal) => {
            await raceWithAbortAndTimeout(getWorkerConsoleApi().syncMedia({ key, abortSignal }), {
              abortSignal,
              timeoutMessage: "syncMedia aborted",
            });
          }
        : undefined;

  const refreshMiniUrl =
    callbacks != undefined
      ? async (abortSignal?: AbortSignal): Promise<string> => {
          return await invokeCancelable(
            async (requestId) => await callbacks.refreshMiniUrl(requestId),
            async (requestId) => {
              await callbacks.cancelRefreshMiniUrl(requestId);
            },
            abortSignal,
            "refreshMiniUrl aborted",
          );
        }
      : undefined;

  const refreshPairedRawUrl =
    callbacks != undefined && hybridConfig.pairedRawFile != undefined
      ? async (abortSignal?: AbortSignal): Promise<string> => {
          return await invokeCancelable(
            async (requestId) => await callbacks.refreshPairedRawUrl(requestId),
            async (requestId) => {
              await callbacks.cancelRefreshPairedRawUrl(requestId);
            },
            abortSignal,
            "refreshPairedRawUrl aborted",
          );
        }
      : undefined;

  const reportProblem =
    callbacks != undefined
      ? (id: string, problem: PlayerProblem | undefined) => {
          void Promise.resolve(callbacks.reportProblem(id, problem)).catch(() => {});
        }
      : undefined;

  const createRawFallbackSource = canCreateDataPlatformFallback
    ? (hooks?: RawFallbackSourceHooks) =>
        new DataPlatformIterableSource({
          api: getWorkerConsoleApi(),
          params: {
            key,
            projectName: `warehouses/${warehouseId}/projects/${projectId}`,
          },
          requestWindow,
          onBackfillProblem: hooks?.onBackfillProblem,
        })
    : undefined;

  return new HybridDirectMiniMcapIterableSource({
    miniFile: hybridConfig.miniFile,
    pairedRawFile: hybridConfig.pairedRawFile,
    rawSummaryTimeoutMs: hybridConfig.rawSummaryTimeoutMs,
    createRawFallbackSource,
    ensureSyncMedia,
    refreshMiniUrl,
    refreshPairedRawUrl,
    reportProblem,
    onTerminate: () => {
      callbacks?.[Comlink.releaseProxy]();
    },
  });
}
