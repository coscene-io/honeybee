// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";
import { McapIndexedReader, McapTypes } from "@mcap/core";

import Logger from "@foxglove/log";
import { loadDecompressHandlers } from "@foxglove/mcap-support";
import { compare, Time } from "@foxglove/rostime";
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

export type HybridDirectMiniMcapWorkerCallbacks = {
  ensureSyncMedia: () => Promise<void>;
};

export type HybridDirectMiniMcapIterableSourceOptions = {
  miniFile: HybridDirectMiniMcapFileArg;
  pairedRawFile?: HybridDirectMiniMcapFileArg;
  rawSummaryTimeoutMs?: number;
  createRawFallbackSource?: () => IIterableSource;
  ensureSyncMedia?: () => Promise<void>;
  onTerminate?: () => void | Promise<void>;
};

/**
 * Hybrid playback source for single `.mini.mcap` and paired `<stem>.mcap` + `<stem>*.mini.mcap`
 * records:
 * 1. Primary path: reads `.mini.mcap` directly from object storage via `CoalescingRemoteReadable`
 *    + `McapIndexedIterableSource` + `DeserializingIterableSource` (zero backend cold reads).
 * 2. Paired raw summary discovery: best-effort reads only the footer + summary (~tens of KB) of
 *    `<stem>.mcap` in parallel to surface raw-only topics without touching its multi-hundred-MB
 *    body or calling `/v1/data/getMetadata`.
 * 3. Lazy per-topic routing: topics present in `.mini.mcap` are always served directly; raw-only
 *    topics lazily initialize `DataPlatformIterableSource` (after `syncMedia`) and merge with
 *    `.mini.mcap` via `mergeShards`. When no raw-only topics are subscribed, zero backend stream
 *    or metadata requests are issued.
 */
export class HybridDirectMiniMcapIterableSource implements IDeserializedIterableSource {
  public readonly sourceType = "deserialized";

  readonly #miniFile: HybridDirectMiniMcapFileArg;
  readonly #pairedRawFile?: HybridDirectMiniMcapFileArg;
  readonly #rawSummaryTimeoutMs: number;
  readonly #createRawFallbackSource?: () => IIterableSource;
  readonly #ensureSyncMedia?: () => Promise<void>;
  readonly #onTerminate?: () => void | Promise<void>;

  #miniSource?: DeserializingIterableSource;
  #miniTopicNames = new Set<string>();
  #rawOnlyTopicNames = new Set<string>();

  #rawFallbackSource?: IIterableSource;
  #rawFallbackPromise?: Promise<IIterableSource>;
  #terminated = false;

  public constructor(options: HybridDirectMiniMcapIterableSourceOptions) {
    this.#miniFile = options.miniFile;
    this.#pairedRawFile = options.pairedRawFile;
    this.#rawSummaryTimeoutMs = options.rawSummaryTimeoutMs ?? DEFAULT_RAW_SUMMARY_TIMEOUT_MS;
    this.#createRawFallbackSource = options.createRawFallbackSource;
    this.#ensureSyncMedia = options.ensureSyncMedia;
    this.#onTerminate = options.onTerminate;
  }

  public async initialize(): Promise<Initalization> {
    const decompressHandlers = await loadDecompressHandlers();

    const rawAbortController = new AbortController();
    const rawSummaryPromise =
      this.#pairedRawFile != undefined
        ? this.#discoverRawSummary(this.#pairedRawFile, decompressHandlers, rawAbortController)
        : Promise.resolve(undefined);

    let miniInit: Initalization;
    try {
      miniInit = await this.#initializeMiniSource(decompressHandlers);
    } catch (error) {
      rawAbortController.abort();
      void rawSummaryPromise.catch(() => {});
      throw error;
    }

    const rawSummary = await rawSummaryPromise;

    this.#miniTopicNames = new Set(miniInit.topics.map((topic) => topic.name));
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
        if (this.#miniTopicNames.has(rawTopic.name)) {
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
        if (rawSummary.hasChunks) {
          if (compare(rawSummary.init.start, start) < 0) {
            start = rawSummary.init.start;
          }
          if (compare(rawSummary.init.end, end) > 0) {
            end = rawSummary.init.end;
          }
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
  ): Promise<Initalization> {
    const miniReadable = new CoalescingRemoteReadable(
      this.#miniFile.url,
      INIT_READ_AHEAD_BYTES,
      this.#miniFile.sizeBytes,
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
  ): Promise<{ init: Initalization; hasChunks: boolean } | undefined> {
    const timeoutId = setTimeout(() => {
      abortController.abort();
    }, this.#rawSummaryTimeoutMs);

    try {
      const rawReadable = new CoalescingRemoteReadable(
        rawFile.url,
        INIT_READ_AHEAD_BYTES,
        rawFile.sizeBytes,
        abortController.signal,
      );
      await rawReadable.open();

      const rawReader = await McapIndexedReader.Initialize({
        readable: rawReadable,
        decompressHandlers,
      });
      if (rawReader.channelsById.size === 0) {
        return undefined;
      }

      const rawMetaSource = new McapIndexedIterableSource(rawReader);
      const rawInit = await rawMetaSource.initialize();
      return {
        init: rawInit,
        hasChunks: rawReader.chunkIndexes.length > 0,
      };
    } catch (error) {
      log.warn(
        `Paired raw MCAP summary discovery unavailable for ${rawFile.displayName}; continuing with mini.mcap topics only:`,
        error,
      );
      return undefined;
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

  async #ensureRawFallbackSource(): Promise<IIterableSource> {
    if (this.#isTerminated()) {
      throw new Error("HybridDirectMiniMcapIterableSource has been terminated");
    }
    if (this.#rawFallbackSource != undefined) {
      return this.#rawFallbackSource;
    }
    if (this.#createRawFallbackSource == undefined) {
      throw new Error("DataPlatform fallback source is unavailable for raw-only topics");
    }

    if (this.#rawFallbackPromise == undefined) {
      this.#rawFallbackPromise = (async () => {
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
      })().catch((error: unknown) => {
        this.#rawFallbackPromise = undefined;
        throw error;
      });
    }

    return await this.#rawFallbackPromise;
  }

  async *#createResilientRawIterator(
    args: Immutable<MessageIteratorArgs>,
    rawOnlyTopics: TopicSelection,
  ): AsyncIterableIterator<Readonly<IteratorResult>> {
    let rawIterator: AsyncIterableIterator<Readonly<IteratorResult>> | undefined;
    try {
      const rawSource = await this.#ensureRawFallbackSource();
      if (isAborted(args.abortSignal)) {
        return;
      }

      rawIterator = rawSource.messageIterator({
        ...args,
        topics: rawOnlyTopics,
      });

      for await (const item of rawIterator) {
        if (isAborted(args.abortSignal)) {
          return;
        }
        yield item;
      }
    } catch (error) {
      if (isAborted(args.abortSignal) && isAbortError(error)) {
        return;
      }
      const topicList = Array.from(rawOnlyTopics.keys()).join(", ");
      log.warn(
        `Raw-only fallback stream failed for [${topicList}]; continuing mini.mcap playback:`,
        error,
      );
      yield {
        type: "problem",
        connectionId: RAW_FALLBACK_PROBLEM_CONNECTION_ID,
        problem: {
          severity: "warn",
          message: `Failed to load raw-only topics (${topicList}): ${formatErrorMessage(error)}`,
          tip: "Primary mini.mcap playback continues uninterrupted. Use ?ds.profile=raw to fall back fully to data-platform streaming.",
        },
      };
    } finally {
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
      try {
        const rawSource = await this.#ensureRawFallbackSource();
        if (isAborted(args.abortSignal)) {
          return [];
        }
        return await rawSource.getBackfillMessages({
          ...args,
          topics: rawOnlyTopics,
        });
      } catch (error) {
        if (isAborted(args.abortSignal) && isAbortError(error)) {
          return [];
        }
        log.warn(
          `Raw-only backfill failed for [${Array.from(rawOnlyTopics.keys()).join(", ")}]:`,
          error,
        );
        return [];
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
    onTerminate: () => {
      callbacks?.[Comlink.releaseProxy]();
    },
  });
}
