// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { captureException } from "@sentry/core";
import * as _ from "lodash-es";

import Logger from "@foxglove/log";
import { parseChannel } from "@foxglove/mcap-support";
import { clampTime, fromRFC3339String, add as addTime, compare, Time } from "@foxglove/rostime";
import { getRequestWindowDefaultTime } from "@foxglove/studio-base/constants/appSettingsDefaults";
import { COMPRESSED_VIDEO_DATATYPES } from "@foxglove/studio-base/panels/ThreeDeeRender/foxglove";
import {
  PlayerProblem,
  Topic,
  TopicStats,
  type MessageEvent,
} from "@foxglove/studio-base/players/types";
import ConsoleApi, { CoverageResponse } from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import { RosDatatypes } from "@foxglove/studio-base/types/RosDatatypes";

import { streamMessages, ParsedChannelAndEncodings, StreamParams } from "./streamMessages";
import {
  IIterableSource,
  Initalization,
  MessageIteratorArgs,
  IteratorResult,
  GetBackfillMessagesArgs,
  IterableSourceInitializeArgs,
} from "../IIterableSource";

const log = Logger.getLogger(__filename);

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

/**
 * The console api methods used by DataPlatformIterableSource.
 *
 * This scopes the required interface to a small subset of ConsoleApi to make it easier to mock/stub
 * for tests.
 */
export type DataPlatformInterableSourceConsoleApi = Pick<ConsoleApi, "topics" | "getStreams">;

type DataPlatformSourceParameters = {
  projectName?: string;
  key: string;
};

type DataPlatformIterableSourceOptions = {
  api: DataPlatformInterableSourceConsoleApi;
  params: DataPlatformSourceParameters;
  requestWindow?: Time;
  onBackfillProblem?: (
    problem: PlayerProblem,
    topic: string | undefined,
    requestedTopics: readonly string[],
    abortSignal?: AbortSignal,
  ) => void;
};

export class DataPlatformIterableSource implements IIterableSource {
  readonly #consoleApi: DataPlatformInterableSourceConsoleApi;
  readonly #onBackfillProblem?: (
    problem: PlayerProblem,
    topic: string | undefined,
    requestedTopics: readonly string[],
    abortSignal?: AbortSignal,
  ) => void;

  #knownTopicNames: string[] = [];
  #params: DataPlatformSourceParameters;
  #start?: Time;
  #end?: Time;

  #requestWindow: Time = getRequestWindowDefaultTime();

  /**
   * Cached readers for each schema so we don't have to re-parse definitions on each stream request.
   * Although each topic is usually homogeneous, technically it is possible to have different
   * encoding or schema for each topic, so we store all the ones we've seen.
   */
  #parsedChannelsByTopic = new Map<string, ParsedChannelAndEncodings[]>();

  #coverage: CoverageResponse[] = [];

  public constructor(options: DataPlatformIterableSourceOptions) {
    this.#consoleApi = options.api;
    this.#onBackfillProblem = options.onBackfillProblem;
    this.#params = options.params;

    this.#requestWindow = options.requestWindow ?? getRequestWindowDefaultTime();
  }

  public async initialize(abortSignal?: AbortSignal): Promise<Initalization> {
    // get topics
    const originalTopics =
      abortSignal != undefined
        ? await this.#consoleApi.topics(this.#params.key, { abortSignal })
        : await this.#consoleApi.topics(this.#params.key);

    const rawTopics = originalTopics.metaData;

    const coverageStart = originalTopics.start;
    const coverageEnd = originalTopics.end;

    const coverageStartTime = fromRFC3339String(coverageStart)!;
    const coverageEndTime = fromRFC3339String(coverageEnd)!;

    this.#start = coverageStartTime;
    this.#end = coverageEndTime;

    const params = {
      ...this.#params,
      start: coverageStartTime,
      end: coverageEndTime,
    };

    const topics: Topic[] = [];
    const topicStats = new Map<string, TopicStats>();
    const datatypes: RosDatatypes = new Map();
    const problems: PlayerProblem[] = [];
    rawTopics: for (const rawTopic of rawTopics) {
      const {
        topic,
        encoding: messageEncoding,
        schemaEncoding,
        schema,
        schemaName,
        messageCount,
        messageFrequency,
      } = rawTopic;
      if (schema == undefined) {
        problems.push({ message: `Missing schema for ${topic}`, severity: "error", topic });
        continue;
      }

      let parsedChannels = this.#parsedChannelsByTopic.get(topic);
      if (!parsedChannels) {
        parsedChannels = [];
        this.#parsedChannelsByTopic.set(topic, parsedChannels);
      }
      for (const info of parsedChannels) {
        if (
          info.messageEncoding === messageEncoding &&
          info.schemaEncoding === schemaEncoding &&
          _.isEqual(info.schema, schema)
        ) {
          continue rawTopics;
        }
      }

      try {
        const parsedChannel = parseChannel({
          messageEncoding,
          schema: { name: schemaName, data: schema, encoding: schemaEncoding },
        });

        topics.push({ name: topic, schemaName, messageCount, messageFrequency });
        parsedChannels.push({ messageEncoding, schemaEncoding, schema, parsedChannel });

        // Final datatypes is an unholy union of schemas across all channels
        for (const [name, datatype] of parsedChannel.datatypes) {
          datatypes.set(name, datatype);
        }
      } catch (err) {
        captureException(err, { extra: { rawTopic } });
        problems.push({
          message: `Failed to parse schema for topic ${topic}`,
          severity: "error",
          topic,
          error: err,
        });
      }
    }

    let profile: string | undefined;

    // Workaround for https://github.com/foxglove/studio/issues/4690.
    // If all topics use ros1/2 schemas and message encodings, assume we are working with the ros1/2 profile data.
    if (
      rawTopics.length > 0 &&
      rawTopics.every((topic) => topic.encoding === "ros1" && topic.schemaEncoding === "ros1msg")
    ) {
      profile = "ros1";
    } else if (
      rawTopics.length > 0 &&
      rawTopics.every(
        (topic) =>
          topic.encoding === "cdr" &&
          (topic.schemaEncoding === "ros2msg" || topic.schemaEncoding === "ros2idl"),
      )
    ) {
      profile = "ros2";
    }

    const hasCompressedVideoTopic = rawTopics.some((topic) =>
      COMPRESSED_VIDEO_DATATYPES.has(topic.schemaName),
    );

    this.#knownTopicNames = topics.map((topic) => topic.name);
    return {
      topics,
      topicStats,
      datatypes,
      start: params.start,
      end: params.end,
      profile,
      problems,
      publishersByTopic: new Map(),
      hasCompressedVideoTopic,
    };
  }

  public async *messageIterator(
    args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult>> {
    log.debug("message iterator", args);

    if (isAborted(args.abortSignal)) {
      return;
    }

    const topics = args.topics;
    const topicNames = Array.from(topics.keys());

    // only firest req need fetch complete topic state
    let fetchCompleteTopicState = args.fetchCompleteTopicState;

    if (!this.#start || !this.#end) {
      throw new Error("DataPlatformIterableSource not initialized");
    }

    const parsedChannelsByTopic = this.#parsedChannelsByTopic;

    // Data platform treats topic array length 0 as "all topics". Until that is changed, we filter out
    // empty topic requests
    if (topics.size === 0) {
      return;
    }

    // If the topics available to us don't overlap with the topics we know about then we avoid
    // making any requests since there's no data to return
    const matchingTopics = topicNames.reduce((count, topicName) => {
      return this.#knownTopicNames.includes(topicName) ? count + 1 : count;
    }, 0);
    if (matchingTopics === 0) {
      log.debug("no matching topics to stream");
      return;
    }

    const streamStart = args.start ?? this.#start;
    const streamEnd = clampTime(args.end ?? this.#end, this.#start, this.#end);

    if (args.consumptionType === "full") {
      if (isAborted(args.abortSignal)) {
        return;
      }

      const streamByParams: StreamParams = {
        start: streamStart,
        end: streamEnd,
        id: this.#params.key,
        projectName: this.#params.projectName,
        topics: topicNames,
        fetchCompleteTopicState,
      };

      const stream = streamMessages({
        api: this.#consoleApi,
        signal: args.abortSignal,
        parsedChannelsByTopic,
        params: streamByParams,
      });

      for await (const messages of stream) {
        if (isAborted(args.abortSignal)) {
          return;
        }
        for (const message of messages) {
          if (isAborted(args.abortSignal)) {
            return;
          }
          yield message;
        }
      }

      if (isAborted(args.abortSignal)) {
        return;
      }

      if (fetchCompleteTopicState === "complete") {
        fetchCompleteTopicState = "incremental";
      }

      return;
    }

    const computeNextWindow = (prevEnd: Time): { start: Time; end: Time } | undefined => {
      if (compare(prevEnd, streamEnd) >= 0) {
        return undefined;
      }
      let nextStart = addTime(prevEnd, { sec: 0, nsec: 1 });

      // Assumes coverage regions are sorted by start time
      for (const coverage of this.#coverage) {
        const end = fromRFC3339String(coverage.end);
        const start = fromRFC3339String(coverage.start);
        if (!start || !end) {
          continue;
        }

        // if nextStart is in a coverage region, then allow this nextStart to be used
        if (compare(nextStart, start) >= 0 && compare(nextStart, end) <= 0) {
          break;
        }

        // if nextStart is completely before a coverage region then we reset nextStart to the
        // start of the coverage region. Since coverage regions are sorted by start time, if we get
        // here we know that nextStart did not fall into a previous coverage region
        if (compare(nextStart, end) <= 0 && compare(nextStart, start) < 0) {
          nextStart = start;
          log.debug("start is in a coverage gap, adjusting start to next coverage range", start);
          break;
        }
      }

      nextStart = clampTime(nextStart, streamStart, streamEnd);
      const nextEnd = clampTime(addTime(nextStart, this.#requestWindow), streamStart, streamEnd);
      return { start: nextStart, end: nextEnd };
    };

    type PrefetchedWindow = {
      start: Time;
      end: Time;
      abortController: AbortController;
      stream: AsyncGenerator<Readonly<IteratorResult>[]>;
      firstNext: Promise<globalThis.IteratorResult<Readonly<IteratorResult>[]>>;
    };

    let prefetched: PrefetchedWindow | undefined;
    let activePrefetch: PrefetchedWindow | undefined;
    const cancelPrefetched = () => {
      if (!prefetched) {
        return;
      }
      const target = prefetched;
      prefetched = undefined;
      target.abortController.abort();
      void target.firstNext.catch(() => {});
      void target.stream.return(undefined).catch(() => {});
    };
    const cancelActivePrefetch = () => {
      if (!activePrefetch) {
        return;
      }
      const target = activePrefetch;
      target.abortController.abort();
      void target.firstNext.catch(() => {});
      void target.stream.return(undefined).catch(() => {});
    };

    const onExternalAbort = () => {
      cancelPrefetched();
      cancelActivePrefetch();
    };
    args.abortSignal?.addEventListener("abort", onExternalAbort, { once: true });

    let localStart = streamStart;
    let localEnd = clampTime(addTime(localStart, this.#requestWindow), streamStart, streamEnd);

    const startPrefetchFor = (rangeWindow: { start: Time; end: Time }): void => {
      if (prefetched != undefined || isAborted(args.abortSignal)) {
        return;
      }
      const prefetchAbortController = new AbortController();
      const nextStream = streamMessages({
        api: this.#consoleApi,
        signal: prefetchAbortController.signal,
        parsedChannelsByTopic,
        params: {
          start: rangeWindow.start,
          end: rangeWindow.end,
          id: this.#params.key,
          projectName: this.#params.projectName,
          topics: topicNames,
          fetchCompleteTopicState:
            fetchCompleteTopicState === "complete" ? "incremental" : fetchCompleteTopicState,
        },
      });
      const firstNext = nextStream.next();
      // Prevent unhandled rejection if the iterator terminates/aborts before consuming prefetched.
      firstNext.catch(() => {});
      prefetched = {
        start: rangeWindow.start,
        end: rangeWindow.end,
        abortController: prefetchAbortController,
        stream: nextStream,
        firstNext,
      };
    };

    try {
      for (;;) {
        if (isAborted(args.abortSignal)) {
          return;
        }

        const nextWindow = computeNextWindow(localEnd);
        activePrefetch = undefined;
        let stream: AsyncGenerator<Readonly<IteratorResult>[]>;

        if (
          prefetched != undefined &&
          compare(prefetched.start, localStart) === 0 &&
          compare(prefetched.end, localEnd) === 0
        ) {
          activePrefetch = prefetched;
          prefetched = undefined;
          stream = activePrefetch.stream;
        } else {
          cancelPrefetched();
          const streamByParams: StreamParams = {
            start: localStart,
            end: localEnd,
            id: this.#params.key,
            projectName: this.#params.projectName,
            topics: topicNames,
            fetchCompleteTopicState,
          };
          stream = streamMessages({
            api: this.#consoleApi,
            signal: args.abortSignal,
            parsedChannelsByTopic,
            params: streamByParams,
          });
        }

        let startedNextPrefetch = false;
        const maybeStartNextPrefetch = () => {
          if (!startedNextPrefetch && nextWindow != undefined && !isAborted(args.abortSignal)) {
            startedNextPrefetch = true;
            startPrefetchFor(nextWindow);
          }
        };

        try {
          if (activePrefetch != undefined) {
            const first = await activePrefetch.firstNext;
            if (isAborted(args.abortSignal)) {
              return;
            }
            if (first.done !== true) {
              maybeStartNextPrefetch();
              for (const message of first.value) {
                if (isAborted(args.abortSignal)) {
                  return;
                }
                yield message;
              }
              for await (const messages of stream) {
                if (isAborted(args.abortSignal)) {
                  return;
                }
                for (const message of messages) {
                  if (isAborted(args.abortSignal)) {
                    return;
                  }
                  yield message;
                }
              }
            }
          } else {
            for await (const messages of stream) {
              if (isAborted(args.abortSignal)) {
                return;
              }
              // Only launch pipelined prefetch once the active window has established its stream
              // and delivered its first batch so immediately-aborted windows never fire extra RPCs.
              maybeStartNextPrefetch();
              for (const message of messages) {
                if (isAborted(args.abortSignal)) {
                  return;
                }
                yield message;
              }
            }
          }
        } catch (error) {
          if (isAborted(args.abortSignal) && isAbortError(error)) {
            return;
          }
          throw error;
        } finally {
          if (activePrefetch != undefined) {
            activePrefetch.abortController.abort();
            activePrefetch = undefined;
          }
          void stream.return(undefined).catch(() => {});
        }

        if (isAborted(args.abortSignal)) {
          return;
        }

        if (compare(localEnd, streamEnd) >= 0) {
          return;
        }

        if (fetchCompleteTopicState === "complete") {
          fetchCompleteTopicState = "incremental";
        }

        yield { type: "stamp", stamp: localEnd };

        if (!nextWindow) {
          return;
        }
        localStart = nextWindow.start;
        localEnd = nextWindow.end;
      }
    } finally {
      args.abortSignal?.removeEventListener("abort", onExternalAbort);
      cancelPrefetched();
    }
  }

  public async getBackfillMessages({
    topics,
    time,
    abortSignal,
  }: GetBackfillMessagesArgs): Promise<MessageEvent[]> {
    // Data platform treats topic array length 0 as "all topics". Until that is changed, we filter out
    // empty topic requests
    if (topics.size === 0) {
      return [];
    }

    const streamByParams: StreamParams = {
      start: time,
      end: time,
      id: this.#params.key,
      projectName: this.#params.projectName,
      topics: Array.from(topics.keys()),
      fetchCompleteTopicState: "complete",
    };

    streamByParams.replayPolicy = "lastPerChannel";
    streamByParams.replayLookbackSeconds = 30 * 60;

    const messages: MessageEvent[] = [];
    for await (const block of streamMessages({
      api: this.#consoleApi,
      parsedChannelsByTopic: this.#parsedChannelsByTopic,
      signal: abortSignal,
      params: streamByParams,
    })) {
      for (const message of block) {
        if (message.type === "message-event") {
          messages.push(message.msgEvent);
        }

        if (message.type === "problem") {
          const requestedTopics = Array.from(topics.keys());
          log.warn(`Problem during backfill: ${message.problem.message}`, {
            severity: message.problem.severity,
            tip: message.problem.tip,
            topic: message.topic,
            topics: requestedTopics,
            time,
          });
          this.#onBackfillProblem?.(message.problem, message.topic, requestedTopics, abortSignal);
        }
      }
    }

    return messages;
  }
}

export function initialize(args: IterableSourceInitializeArgs): DataPlatformIterableSource {
  const { api, params, requestWindow } = args;
  if (!params) {
    throw new Error("params is required for data platform source");
  }

  if (!api) {
    throw new Error("api is required for data platform");
  }

  const projectId = params.projectId;
  const warehouseId = params.warehouseId;
  const key = params.key;

  if (!projectId) {
    throw new Error("projectId is required for data platform source");
  }

  if (!warehouseId) {
    throw new Error("warehouseId is required for data platform source");
  }

  if (!key) {
    throw new Error("key is undefined");
  }

  const dpSourceParams: DataPlatformSourceParameters = {
    key,
    projectName: `warehouses/${warehouseId}/projects/${projectId}`,
  };

  const consoleApi = new ConsoleApi(api.baseUrl, api.bffUrl, api.auth ?? "");
  void consoleApi.setApiBaseInfo(
    {
      warehouseId,
      projectId,
      recordId: params.recordId,
    },
    { fetchPermissionList: false },
  );

  return new DataPlatformIterableSource({
    api: consoleApi,
    params: dpSourceParams,
    requestWindow,
  });
}
