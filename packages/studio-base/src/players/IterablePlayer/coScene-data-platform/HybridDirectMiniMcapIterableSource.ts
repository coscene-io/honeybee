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
import { compare, Time, toNanoSec } from "@foxglove/rostime";
import { Immutable, MessageEvent } from "@foxglove/studio";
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
import { CoalescingRemoteReadable } from "@foxglove/studio-base/players/IterablePlayer/coScene-shard-manifest/CoalescingRemoteReadable";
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
  reader: McapIndexedReader,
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

export type HybridDirectMiniMcapWorkerCallbacks = {
  ensureSyncMedia: () => Promise<void>;
  refreshMiniUrl: () => Promise<string>;
  refreshPairedRawUrl: () => Promise<string>;
  reportProblem: (id: string, problem: PlayerProblem | undefined) => void;
};

export type RawFallbackSourceHooks = {
  onBackfillProblem: (problem: PlayerProblem, topics: readonly string[]) => void;
};

export type HybridDirectMiniMcapIterableSourceOptions = {
  miniFile: HybridDirectMiniMcapFileArg;
  pairedRawFile?: HybridDirectMiniMcapFileArg;
  rawSummaryTimeoutMs?: number;
  rawInitTimeoutMs?: number;
  rawStreamTimeoutMs?: number;
  createRawFallbackSource?: (hooks?: RawFallbackSourceHooks) => IIterableSource;
  ensureSyncMedia?: (abortSignal?: AbortSignal) => Promise<void>;
  refreshMiniUrl?: () => Promise<string>;
  refreshPairedRawUrl?: () => Promise<string>;
  reportProblem?: (id: string, problem: PlayerProblem | undefined) => void;
  onTerminate?: () => void | Promise<void>;
};

/**
 * Hybrid playback source for single `.mini.mcap` and paired `<stem>.mcap` + `<stem>*.mini.mcap`
 * records:
 * 1. Primary path: reads `.mini.mcap` directly from object storage via `CoalescingRemoteReadable`
 *    (strict `Content-Range` + single-flight pre-signed URL refresh on 401/403) +
 *    `McapIndexedIterableSource` + `DeserializingIterableSource` (zero backend cold reads).
 * 2. Paired raw summary discovery: reads only the footer + summary (~tens of KB) of `<stem>.mcap`
 *    in parallel, checks raw parse completeness (no dropped channels / error problems), validates
 *    full shared-topic channel & `schema.data` byte equivalence and complete shared-topic timeline
 *    coverage, and fails closed (clean fallback to `DataPlatformIterableSource`) on any discrepancy.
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
  readonly #refreshMiniUrl?: () => Promise<string>;
  readonly #refreshPairedRawUrl?: () => Promise<string>;
  readonly #reportProblem?: (id: string, problem: PlayerProblem | undefined) => void;
  readonly #onTerminate?: () => void | Promise<void>;

  #miniSource?: DeserializingIterableSource;
  #miniTopicNames = new Set<string>();
  #rawOnlyTopicNames = new Set<string>();

  #rawFallbackSource?: IIterableSource;
  #rawFallbackPromise?: Promise<IIterableSource>;
  #rawFallbackGeneration = 0;
  #rawFallbackAttemptAbort?: AbortController;

  #activeProblemIds = new Set<string>();
  #backfillProblemSeqByTopic = new Map<string, number>();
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

    const miniPromise = this.#initializeMiniSource(
      decompressHandlers,
      miniInitAbortController.signal,
    );
    const rawSummaryPromise =
      this.#pairedRawFile != undefined
        ? this.#discoverRawSummary(this.#pairedRawFile, decompressHandlers, rawAbortController)
        : Promise.resolve(undefined);

    let miniResult: { reader: McapIndexedReader; init: Initalization };
    let rawSummary: { reader: McapIndexedReader; init: Initalization } | undefined;
    try {
      // Fail fast if either primary mini.mcap OR paired raw.mcap summary discovery fails:
      // never silently drop raw-only topics on a paired record.
      [miniResult, rawSummary] = await Promise.all([miniPromise, rawSummaryPromise]);
    } catch (error) {
      miniInitAbortController.abort();
      rawAbortController.abort();
      void miniPromise.catch(() => {});
      void rawSummaryPromise.catch(() => {});
      throw error;
    }

    const { reader: miniReader, init: miniInit } = miniResult;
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
      const rawChannelDefsByTopic = collectChannelDefinitionsByTopic(rawReader, "Paired raw MCAP");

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

      // Verify full timeline coverage for all shared topics: no shared-topic chunk in raw.mcap may
      // extend outside mini.mcap's [start, end] range. Only chunks containing exclusively raw-only
      // topics are allowed to extend the reported playback timeline (since raw-only topics are
      // served by the lazy DataPlatform fallback).
      const miniStartNs = toNanoSec(miniInit.start);
      const miniEndNs = toNanoSec(miniInit.end);
      const sharedRawChannelIds = new Set<number>();
      for (const channel of rawReader.channelsById.values()) {
        if (this.#miniTopicNames.has(channel.topic)) {
          sharedRawChannelIds.add(channel.id);
        }
      }

      for (const chunk of rawReader.chunkIndexes) {
        let chunkHasSharedChannel = false;
        if (chunk.messageIndexOffsets.size > 0) {
          for (const channelId of chunk.messageIndexOffsets.keys()) {
            if (sharedRawChannelIds.has(channelId)) {
              chunkHasSharedChannel = true;
              break;
            }
          }
        } else {
          // Without per-channel messageIndexOffsets, conservatively assume shared topics may be present.
          chunkHasSharedChannel = sharedRawChannelIds.size > 0;
        }

        if (
          chunkHasSharedChannel &&
          (chunk.messageStartTime < miniStartNs || chunk.messageEndTime > miniEndNs)
        ) {
          throw new Error(
            `Paired mini.mcap time range [${miniStartNs}, ${miniEndNs}] does not cover shared-topic raw chunk [${chunk.messageStartTime}, ${chunk.messageEndTime}]`,
          );
        }
      }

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

    return {
      ...miniInit,
      start,
      end,
      topics,
      topicStats,
      datatypes,
      publishersByTopic,
      problems,
      name: this.#miniFile.displayName,
    };
  }

  async #initializeMiniSource(
    decompressHandlers: McapTypes.DecompressHandlers,
    initAbortSignal: AbortSignal,
  ): Promise<{ reader: McapIndexedReader; init: Initalization }> {
    const miniReadable = new CoalescingRemoteReadable(
      this.#miniFile.url,
      INIT_READ_AHEAD_BYTES,
      this.#miniFile.sizeBytes,
      initAbortSignal,
      {
        refreshUrl: this.#refreshMiniUrl,
        contentRangeValidation: "strict",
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

    miniReadable.setReadAheadBytes(computePlaybackReadAheadBytes(this.#miniFile.sizeBytes));

    const miniMcapSource = new McapIndexedIterableSource(miniReader);
    const miniSource = new DeserializingIterableSource(miniMcapSource);
    const miniInit = await miniSource.initialize();
    this.#miniSource = miniSource;
    return { reader: miniReader, init: miniInit };
  }

  async #discoverRawSummary(
    rawFile: HybridDirectMiniMcapFileArg,
    decompressHandlers: McapTypes.DecompressHandlers,
    abortController: AbortController,
  ): Promise<{ reader: McapIndexedReader; init: Initalization }> {
    const timeoutState = { timedOut: false };
    const timeoutId = setTimeout(() => {
      timeoutState.timedOut = true;
      abortController.abort();
    }, this.#rawSummaryTimeoutMs);

    try {
      const rawReadable = new CoalescingRemoteReadable(
        rawFile.url,
        INIT_READ_AHEAD_BYTES,
        rawFile.sizeBytes,
        abortController.signal,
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
    } finally {
      clearTimeout(timeoutId);
      abortController.abort();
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

  #setTopicOperationProblems(
    operation: "stream" | "backfill",
    topics: Iterable<string>,
    problem: PlayerProblem | undefined,
  ): void {
    for (const topic of topics) {
      this.#setProblem(rawFallbackProblemId(operation, topic), problem);
    }
  }

  async #ensureRawFallbackSource(abortSignal?: AbortSignal): Promise<IIterableSource> {
    if (this.#isTerminated()) {
      throw new Error("HybridDirectMiniMcapIterableSource has been terminated");
    }
    if (isAborted(abortSignal)) {
      throw abortError();
    }
    if (this.#rawFallbackSource != undefined) {
      return this.#rawFallbackSource;
    }
    if (this.#createRawFallbackSource == undefined) {
      throw new Error("DataPlatform fallback source is unavailable for raw-only topics");
    }

    if (this.#rawFallbackPromise == undefined) {
      const generation = ++this.#rawFallbackGeneration;
      const attemptAbort = new AbortController();
      this.#rawFallbackAttemptAbort = attemptAbort;

      const isStale = () =>
        this.#isTerminated() ||
        generation !== this.#rawFallbackGeneration ||
        attemptAbort.signal.aborted;

      const hooks: RawFallbackSourceHooks = {
        onBackfillProblem: (problem, topics) => {
          for (const topic of topics) {
            this.#backfillProblemSeqByTopic.set(
              topic,
              (this.#backfillProblemSeqByTopic.get(topic) ?? 0) + 1,
            );
            this.#setProblem(rawFallbackProblemId("backfill", topic), problem);
          }
        },
      };

      const initAttempt = (async (): Promise<IIterableSource> => {
        let source: IIterableSource | undefined;
        try {
          await this.#ensureSyncMedia?.(attemptAbort.signal);
          if (isStale()) {
            throw new Error("Raw-only data-platform initialization was superseded");
          }
          source = this.#createRawFallbackSource!(hooks);
          await source.initialize();
          if (isStale()) {
            await source.terminate?.();
            throw new Error("Raw-only data-platform initialization was superseded");
          }
          this.#rawFallbackSource = source;
          return source;
        } catch (error) {
          if (source != undefined && source !== this.#rawFallbackSource) {
            void source.terminate?.().catch(() => {});
          }
          throw error;
        }
      })();

      // Prevent unhandled rejection noise when an invalidated attempt settles later.
      initAttempt.catch(() => {});

      const boundedInitPromise = raceWithAbortAndTimeout(initAttempt, {
        timeoutMs: this.#rawInitTimeoutMs,
        timeoutMessage: `Timed out after ${this.#rawInitTimeoutMs}ms initializing raw-only data-platform fallback`,
        onTimeout: () => {
          // Advance generation and abort this attempt so any late resolution disposes itself
          // instead of overwriting a newer retry or leaking after terminate().
          if (this.#rawFallbackGeneration === generation) {
            this.#rawFallbackGeneration++;
          }
          attemptAbort.abort();
          if (this.#rawFallbackPromise === boundedInitPromise) {
            this.#rawFallbackPromise = undefined;
          }
          if (this.#rawFallbackAttemptAbort === attemptAbort) {
            this.#rawFallbackAttemptAbort = undefined;
          }
        },
      }).catch((error: unknown) => {
        if (this.#rawFallbackPromise === boundedInitPromise) {
          this.#rawFallbackPromise = undefined;
        }
        if (this.#rawFallbackAttemptAbort === attemptAbort) {
          this.#rawFallbackAttemptAbort = undefined;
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
    const topicsWithProblemInRun = new Set<string>();
    let rawIterator: AsyncIterableIterator<Readonly<IteratorResult>> | undefined;
    try {
      const rawSource = await this.#ensureRawFallbackSource(rawAbortController.signal);
      if (isAborted(externalAbortSignal)) {
        return;
      }

      rawIterator = rawSource.messageIterator({
        ...args,
        topics: rawOnlyTopics,
        abortSignal: rawAbortController.signal,
      });

      const topicList = requestedRawTopicNames.join(", ");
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
          // Clear stream warnings only for topics in this subscription that finished cleanly.
          for (const topic of requestedRawTopicNames) {
            if (!topicsWithProblemInRun.has(topic)) {
              this.#setProblem(rawFallbackProblemId("stream", topic), undefined);
            }
          }
          return;
        }
        if (isAborted(externalAbortSignal)) {
          return;
        }
        if (next.value.type === "problem") {
          for (const topic of requestedRawTopicNames) {
            topicsWithProblemInRun.add(topic);
          }
          if (this.#reportProblem != undefined) {
            this.#setTopicOperationProblems("stream", requestedRawTopicNames, next.value.problem);
          } else {
            yield next.value;
          }
          continue;
        }
        if (next.value.type === "message-event") {
          const msgTopic = next.value.msgEvent.topic;
          if (!topicsWithProblemInRun.has(msgTopic)) {
            this.#setProblem(rawFallbackProblemId("stream", msgTopic), undefined);
          }
        }
        yield next.value;
      }
    } catch (error) {
      if (isAborted(externalAbortSignal) && isAbortError(error)) {
        return;
      }
      rawAbortController.abort();
      const topicList = requestedRawTopicNames.join(", ");
      log.warn(
        `Raw-only fallback stream failed for [${topicList}]; continuing mini.mcap playback:`,
        error,
      );
      const problem: PlayerProblem = {
        severity: "warn",
        message: `Failed to load raw-only topics (${topicList}): ${formatErrorMessage(error)}`,
        tip: "Primary mini.mcap playback continues uninterrupted. Use ?ds.profile=raw to fall back fully to data-platform streaming.",
      };
      this.#setTopicOperationProblems("stream", requestedRawTopicNames, problem);
      if (this.#reportProblem == undefined) {
        yield {
          type: "problem",
          connectionId: RAW_FALLBACK_PROBLEM_CONNECTION_ID,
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
      return await miniSource.getBackfillMessages({
        ...args,
        topics: miniTopics,
      });
    }

    const miniPromise =
      miniTopics.size > 0
        ? miniSource.getBackfillMessages({
            ...args,
            topics: miniTopics,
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

      const backfillStartSeqByTopic = new Map<string, number>();
      for (const topic of requestedRawTopicNames) {
        backfillStartSeqByTopic.set(topic, this.#backfillProblemSeqByTopic.get(topic) ?? 0);
      }

      try {
        const rawSource = await this.#ensureRawFallbackSource(rawAbortController.signal);
        if (isAborted(externalAbortSignal)) {
          return [];
        }
        const topicList = requestedRawTopicNames.join(", ");
        const messages = await raceWithAbortAndTimeout(
          rawSource.getBackfillMessages({
            ...args,
            topics: rawOnlyTopics,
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
          // Clear backfill warnings only for topics in this request that had no underlying problem.
          for (const topic of requestedRawTopicNames) {
            if (
              (this.#backfillProblemSeqByTopic.get(topic) ?? 0) ===
              backfillStartSeqByTopic.get(topic)
            ) {
              this.#setProblem(rawFallbackProblemId("backfill", topic), undefined);
            }
          }
        }
        return messages;
      } catch (error) {
        if (isAborted(externalAbortSignal) && isAbortError(error)) {
          return [];
        }
        rawAbortController.abort();
        const topicList = requestedRawTopicNames.join(", ");
        log.warn(`Raw-only backfill failed for [${topicList}]:`, error);
        this.#setTopicOperationProblems("backfill", requestedRawTopicNames, {
          severity: "warn",
          message: `Failed to backfill raw-only topics (${topicList}): ${formatErrorMessage(error)}`,
          tip: "Primary mini.mcap playback continues uninterrupted. Use ?ds.profile=raw to fall back fully to data-platform streaming.",
        });
        return [];
      } finally {
        if (externalAbortSignal != undefined) {
          externalAbortSignal.removeEventListener("abort", onExternalAbort);
        }
        rawAbortController.abort();
      }
    })();

    const [miniMessages, rawMessages] = await Promise.all([miniPromise, rawPromise]);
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

  public async terminate(): Promise<void> {
    this.#terminated = true;
    this.#rawFallbackGeneration++;
    this.#rawFallbackAttemptAbort?.abort();
    this.#rawFallbackAttemptAbort = undefined;
    this.#rawFallbackPromise = undefined;
    await this.#miniSource?.terminate();
    await this.#rawFallbackSource?.terminate?.();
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

  const ensureSyncMedia =
    callbacks != undefined
      ? async (abortSignal?: AbortSignal) => {
          await raceWithAbortAndTimeout(callbacks.ensureSyncMedia(), {
            abortSignal,
            timeoutMessage: "syncMedia aborted",
          });
        }
      : canCreateDataPlatformFallback
        ? async (abortSignal?: AbortSignal) => {
            await raceWithAbortAndTimeout(getWorkerConsoleApi().syncMedia({ key }), {
              abortSignal,
              timeoutMessage: "syncMedia aborted",
            });
          }
        : undefined;

  const refreshMiniUrl =
    callbacks != undefined
      ? async (): Promise<string> => {
          return await callbacks.refreshMiniUrl();
        }
      : undefined;

  const refreshPairedRawUrl =
    callbacks != undefined && hybridConfig.pairedRawFile != undefined
      ? async (): Promise<string> => {
          return await callbacks.refreshPairedRawUrl();
        }
      : undefined;

  const reportProblem =
    callbacks != undefined
      ? (id: string, problem: PlayerProblem | undefined) => {
          void callbacks.reportProblem(id, problem).catch(() => {});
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
