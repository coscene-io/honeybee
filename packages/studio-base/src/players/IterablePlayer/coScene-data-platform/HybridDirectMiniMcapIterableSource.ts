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
export const DEFAULT_MAX_PAIRED_TIME_SKEW_NS = 5_000_000_000n; // 5 seconds

export const HYBRID_RAW_FALLBACK_PROBLEM_ID = "hybrid-raw-fallback";
const RAW_FALLBACK_PROBLEM_CONNECTION_ID = 0x7fffffff;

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

function topicsShareCompatibleDefinition(
  miniTopic: TopicWithDecodingInfo,
  rawTopic: TopicWithDecodingInfo,
): boolean {
  return (
    miniTopic.schemaName === rawTopic.schemaName &&
    miniTopic.messageEncoding === rawTopic.messageEncoding &&
    miniTopic.schemaEncoding === rawTopic.schemaEncoding
  );
}

export type HybridDirectMiniMcapWorkerCallbacks = {
  ensureSyncMedia: () => Promise<void>;
  refreshMiniUrl: () => Promise<string>;
  refreshPairedRawUrl: () => Promise<string>;
  reportProblem: (id: string, problem: PlayerProblem | undefined) => void;
};

export type HybridDirectMiniMcapIterableSourceOptions = {
  miniFile: HybridDirectMiniMcapFileArg;
  pairedRawFile?: HybridDirectMiniMcapFileArg;
  rawSummaryTimeoutMs?: number;
  rawInitTimeoutMs?: number;
  rawStreamTimeoutMs?: number;
  maxPairedTimeSkewNs?: bigint;
  createRawFallbackSource?: () => IIterableSource;
  ensureSyncMedia?: () => Promise<void>;
  refreshMiniUrl?: () => Promise<string>;
  refreshPairedRawUrl?: () => Promise<string>;
  reportProblem?: (id: string, problem: PlayerProblem | undefined) => void;
  onTerminate?: () => void | Promise<void>;
};

/**
 * Hybrid playback source for single `.mini.mcap` and paired `<stem>.mcap` + `<stem>*.mini.mcap`
 * records:
 * 1. Primary path: reads `.mini.mcap` directly from object storage via `CoalescingRemoteReadable`
 *    (with single-flight pre-signed URL refresh on 401/403) + `McapIndexedIterableSource` +
 *    `DeserializingIterableSource` (zero backend cold reads).
 * 2. Paired raw summary discovery: reads only the footer + summary (~tens of KB) of `<stem>.mcap`
 *    in parallel, validates shared-topic schema/encoding compatibility and timeline coverage, and
 *    fails closed (triggering clean fallback to `DataPlatformIterableSource`) if raw summary
 *    discovery fails/times out or reveals incompatible shared topics / truncated mini coverage.
 * 3. Lazy per-topic routing: topics present in `.mini.mcap` are always served directly; raw-only
 *    topics lazily initialize `DataPlatformIterableSource` (after `syncMedia`, abortable and
 *    time-bounded) and merge with `.mini.mcap` via `mergeShards` with stall/timeout isolation and
 *    clearable `PlayerProblem` reporting so slow/stuck raw streams never deadlock mini cameras.
 */
export class HybridDirectMiniMcapIterableSource implements IDeserializedIterableSource {
  public readonly sourceType = "deserialized";

  readonly #miniFile: HybridDirectMiniMcapFileArg;
  readonly #pairedRawFile?: HybridDirectMiniMcapFileArg;
  readonly #rawSummaryTimeoutMs: number;
  readonly #rawInitTimeoutMs: number;
  readonly #rawStreamTimeoutMs: number;
  readonly #maxPairedTimeSkewNs: bigint;
  readonly #createRawFallbackSource?: () => IIterableSource;
  readonly #ensureSyncMedia?: () => Promise<void>;
  readonly #refreshMiniUrl?: () => Promise<string>;
  readonly #refreshPairedRawUrl?: () => Promise<string>;
  readonly #reportProblem?: (id: string, problem: PlayerProblem | undefined) => void;
  readonly #onTerminate?: () => void | Promise<void>;

  #miniSource?: DeserializingIterableSource;
  #miniTopicNames = new Set<string>();
  #rawOnlyTopicNames = new Set<string>();

  #rawFallbackSource?: IIterableSource;
  #rawFallbackPromise?: Promise<IIterableSource>;
  #hasRawFallbackProblem = false;
  #terminated = false;

  public constructor(options: HybridDirectMiniMcapIterableSourceOptions) {
    this.#miniFile = options.miniFile;
    this.#pairedRawFile = options.pairedRawFile;
    this.#rawSummaryTimeoutMs = options.rawSummaryTimeoutMs ?? DEFAULT_RAW_SUMMARY_TIMEOUT_MS;
    this.#rawInitTimeoutMs = options.rawInitTimeoutMs ?? DEFAULT_RAW_INIT_TIMEOUT_MS;
    this.#rawStreamTimeoutMs = options.rawStreamTimeoutMs ?? DEFAULT_RAW_STREAM_TIMEOUT_MS;
    this.#maxPairedTimeSkewNs = options.maxPairedTimeSkewNs ?? DEFAULT_MAX_PAIRED_TIME_SKEW_NS;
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

    let miniInit: Initalization;
    let rawSummary: { init: Initalization; hasChunks: boolean } | undefined;
    try {
      // Fail fast if either primary mini.mcap OR paired raw.mcap summary discovery fails:
      // never silently drop raw-only topics on a paired record.
      [miniInit, rawSummary] = await Promise.all([miniPromise, rawSummaryPromise]);
    } catch (error) {
      miniInitAbortController.abort();
      rawAbortController.abort();
      void miniPromise.catch(() => {});
      void rawSummaryPromise.catch(() => {});
      throw error;
    }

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
      for (const rawTopic of rawSummary.init.topics) {
        const existingMiniTopic = miniTopicsByName.get(rawTopic.name);
        if (existingMiniTopic != undefined) {
          if (!topicsShareCompatibleDefinition(existingMiniTopic, rawTopic)) {
            throw new Error(
              `Shared topic "${rawTopic.name}" has incompatible schema/encoding between mini.mcap (${existingMiniTopic.schemaName ?? "<none>"}/${existingMiniTopic.messageEncoding ?? "<none>"}/${existingMiniTopic.schemaEncoding ?? "<none>"}) and raw .mcap (${rawTopic.schemaName ?? "<none>"}/${rawTopic.messageEncoding ?? "<none>"}/${rawTopic.schemaEncoding ?? "<none>"})`,
            );
          }
          continue;
        }
        if (this.#rawOnlyTopicNames.has(rawTopic.name)) {
          continue;
        }

        this.#rawOnlyTopicNames.add(rawTopic.name);
        topics.push(rawTopic);

        const rawStats = rawSummary.init.topicStats.get(rawTopic.name);
        if (rawStats != undefined) {
          topicStats.set(rawTopic.name, rawStats);
        }

        const rawPublishers = rawSummary.init.publishersByTopic.get(rawTopic.name);
        if (rawPublishers != undefined) {
          publishersByTopic.set(rawTopic.name, new Set(rawPublishers));
        }
      }

      if (this.#rawOnlyTopicNames.size > 0) {
        for (const [name, datatype] of rawSummary.init.datatypes) {
          if (!datatypes.has(name)) {
            datatypes.set(name, datatype);
          }
        }
      }

      // Always verify timeline coverage against paired raw .mcap bounds (even when there are no
      // raw-only topics) so truncated mini.mcap files fall back to DataPlatform instead of
      // silently dropping edge data.
      if (rawSummary.hasChunks) {
        const startSkewNs = toNanoSec(miniInit.start) - toNanoSec(rawSummary.init.start);
        const endSkewNs = toNanoSec(rawSummary.init.end) - toNanoSec(miniInit.end);
        if (startSkewNs > this.#maxPairedTimeSkewNs || endSkewNs > this.#maxPairedTimeSkewNs) {
          throw new Error(
            `Paired mini.mcap time range does not cover raw .mcap bounds (startSkewNs=${startSkewNs}, endSkewNs=${endSkewNs}, maxAllowedNs=${this.#maxPairedTimeSkewNs})`,
          );
        }
        if (compare(rawSummary.init.start, start) < 0) {
          start = rawSummary.init.start;
        }
        if (compare(rawSummary.init.end, end) > 0) {
          end = rawSummary.init.end;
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
  ): Promise<Initalization> {
    const miniReadable = new CoalescingRemoteReadable(
      this.#miniFile.url,
      INIT_READ_AHEAD_BYTES,
      this.#miniFile.sizeBytes,
      initAbortSignal,
      this.#refreshMiniUrl != undefined ? { refreshUrl: this.#refreshMiniUrl } : undefined,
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
    return miniInit;
  }

  async #discoverRawSummary(
    rawFile: HybridDirectMiniMcapFileArg,
    decompressHandlers: McapTypes.DecompressHandlers,
    abortController: AbortController,
  ): Promise<{ init: Initalization; hasChunks: boolean }> {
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
        this.#refreshPairedRawUrl != undefined
          ? { refreshUrl: this.#refreshPairedRawUrl }
          : undefined,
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
      return {
        init: rawInit,
        hasChunks: rawReader.chunkIndexes.length > 0,
      };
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

  #setRawFallbackProblem(problem: PlayerProblem | undefined): void {
    if (problem == undefined) {
      if (!this.#hasRawFallbackProblem) {
        return;
      }
      this.#hasRawFallbackProblem = false;
      this.#reportProblem?.(HYBRID_RAW_FALLBACK_PROBLEM_ID, undefined);
      return;
    }
    this.#hasRawFallbackProblem = true;
    this.#reportProblem?.(HYBRID_RAW_FALLBACK_PROBLEM_ID, problem);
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
      const initPromise = (async () => {
        await this.#ensureSyncMedia?.();
        if (this.#isTerminated()) {
          throw new Error("HybridDirectMiniMcapIterableSource has been terminated");
        }
        const source = this.#createRawFallbackSource!();
        await source.initialize();
        if (this.#isTerminated()) {
          await source.terminate?.();
          throw new Error("HybridDirectMiniMcapIterableSource has been terminated");
        }
        this.#rawFallbackSource = source;
        return source;
      })();

      const boundedInitPromise = raceWithAbortAndTimeout(initPromise, {
        timeoutMs: this.#rawInitTimeoutMs,
        timeoutMessage: `Timed out after ${this.#rawInitTimeoutMs}ms initializing raw-only data-platform fallback`,
      }).catch((error: unknown) => {
        if (this.#rawFallbackPromise === boundedInitPromise) {
          this.#rawFallbackPromise = undefined;
        }
        throw error;
      });

      // Prevent unhandled rejections if the bounded init rejects after a caller already aborted.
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

      const topicList = Array.from(rawOnlyTopics.keys()).join(", ");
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
          // Completed cleanly without error: clear any prior fallback warning.
          this.#setRawFallbackProblem(undefined);
          return;
        }
        if (isAborted(externalAbortSignal)) {
          return;
        }
        if (next.value.type === "message-event") {
          this.#setRawFallbackProblem(undefined);
        }
        yield next.value;
      }
    } catch (error) {
      if (isAborted(externalAbortSignal) && isAbortError(error)) {
        return;
      }
      rawAbortController.abort();
      const topicList = Array.from(rawOnlyTopics.keys()).join(", ");
      log.warn(
        `Raw-only fallback stream failed for [${topicList}]; continuing mini.mcap playback:`,
        error,
      );
      const problem: PlayerProblem = {
        severity: "warn",
        message: `Failed to load raw-only topics (${topicList}): ${formatErrorMessage(error)}`,
        tip: "Primary mini.mcap playback continues uninterrupted. Use ?ds.profile=raw to fall back fully to data-platform streaming.",
      };
      this.#setRawFallbackProblem(problem);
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
      try {
        await rawIterator?.return?.();
      } catch {
        // best-effort cleanup
      }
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

      try {
        const rawSource = await this.#ensureRawFallbackSource(rawAbortController.signal);
        if (isAborted(externalAbortSignal)) {
          return [];
        }
        const topicList = Array.from(rawOnlyTopics.keys()).join(", ");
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
          this.#setRawFallbackProblem(undefined);
        }
        return messages;
      } catch (error) {
        if (isAborted(externalAbortSignal) && isAbortError(error)) {
          return [];
        }
        rawAbortController.abort();
        const topicList = Array.from(rawOnlyTopics.keys()).join(", ");
        log.warn(`Raw-only backfill failed for [${topicList}]:`, error);
        this.#setRawFallbackProblem({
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
      ? async () => {
          await callbacks.ensureSyncMedia();
        }
      : canCreateDataPlatformFallback
        ? async () => {
            await getWorkerConsoleApi().syncMedia({ key });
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
    ? () =>
        new DataPlatformIterableSource({
          api: getWorkerConsoleApi(),
          params: {
            key,
            projectName: `warehouses/${warehouseId}/projects/${projectId}`,
          },
          requestWindow,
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
