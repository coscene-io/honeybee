// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { McapIndexedReader, McapTypes } from "@mcap/core";

import Logger from "@foxglove/log";
import { ParsedChannel, parseChannel } from "@foxglove/mcap-support";
import { Time, compare, fromNanoSec, toNanoSec } from "@foxglove/rostime";
import { MessageEvent } from "@foxglove/studio";
import {
  GetBackfillMessagesArgs,
  IteratorResult,
  MessageIteratorArgs,
  ISerializedIterableSource,
  Initalization,
  TopicWithDecodingInfo,
} from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import { PlayerProblem, TopicStats } from "@foxglove/studio-base/players/types";
import { RosDatatypes } from "@foxglove/studio-base/types/RosDatatypes";

const log = Logger.getLogger(__filename);
const MAX_PARALLEL_BACKFILL_GROUPS = 6;

type ChunkIndex = McapTypes.TypedMcapRecords["ChunkIndex"];

function findLastChunkStartingAtOrBefore(
  chunks: readonly ChunkIndex[],
  targetTimeNs: bigint,
): ChunkIndex | undefined {
  let lo = 0;
  let hi = chunks.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (chunks[mid]!.messageStartTime <= targetTimeNs) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 ? chunks[best] : undefined;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length <= 1 || limit <= 1) {
    for (const item of items) {
      await worker(item);
    }
    return;
  }
  let nextIdx = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        await worker(items[idx]!);
      }
    }),
  );
}

export type McapIndexedReadOptions = {
  abortSignal?: AbortSignal;
  maxReadAheadBytes?: number;
  readAheadEndOffset?: bigint;
};

export type McapIndexedIterableSourceOptions = {
  /**
   * When true, reverse `getBackfillMessages` reads pass `maxReadAheadBytes: 0` (exact chunk/index
   * fetches) instead of stretching misses to the underlying readable's forward read-ahead window.
   * Only enable when the underlying readable caches recently completed windows (e.g. an LRU cache)
   * so multi-topic backfills do not evict and re-download the same chunk once per topic.
   */
  exactBackfillReads?: boolean;
  /**
   * When true, bounded `messageIterator` calls (`consumptionType === "full"` with an explicit
   * `end`, such as keyframe lookbacks) pass `readAheadEndOffset` set to the exact end of the last
   * matching chunk/index so cold multi-chunk ranges coalesce without overshooting past `end`.
   */
  exactBoundedRangeReads?: boolean;
};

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

export class McapIndexedIterableSource implements ISerializedIterableSource {
  #reader: McapIndexedReader<McapIndexedReadOptions>;
  #exactBackfillReads: boolean;
  #exactBoundedRangeReads: boolean;
  #channelInfoById = new Map<
    number,
    {
      channel: McapTypes.Channel;
      parsedChannel: ParsedChannel;
      schemaName: string | undefined;
    }
  >();
  #start?: Time;
  #end?: Time;
  // Lazily built per-channel sorted chunk lists for O(log C) range/backfill lookups.
  #chunksByChannelId?: Map<number, ChunkIndex[]>;
  #channelIdsByTopic = new Map<string, number[]>();
  #hasUnindexedChunks = false;

  public readonly sourceType = "serialized";

  public constructor(
    reader: McapIndexedReader<McapIndexedReadOptions>,
    options?: McapIndexedIterableSourceOptions,
  ) {
    this.#reader = reader;
    this.#exactBackfillReads = options?.exactBackfillReads ?? false;
    this.#exactBoundedRangeReads = options?.exactBoundedRangeReads ?? false;
  }

  public async initialize(): Promise<Initalization> {
    let startTime: bigint | undefined;
    let endTime: bigint | undefined;
    for (const chunk of this.#reader.chunkIndexes) {
      if (startTime == undefined || chunk.messageStartTime < startTime) {
        startTime = chunk.messageStartTime;
      }
      if (endTime == undefined || chunk.messageEndTime > endTime) {
        endTime = chunk.messageEndTime;
      }
    }

    const topicStats = new Map<string, TopicStats>();
    const topicsByName = new Map<string, TopicWithDecodingInfo>();
    const datatypes: RosDatatypes = new Map();
    const problems: PlayerProblem[] = [];
    const publishersByTopic = new Map<string, Set<string>>();

    this.#channelInfoById.clear();
    this.#channelIdsByTopic.clear();
    this.#chunksByChannelId = undefined;
    this.#hasUnindexedChunks = false;

    for (const channel of this.#reader.channelsById.values()) {
      const schema = this.#reader.schemasById.get(channel.schemaId);
      if (channel.schemaId !== 0 && schema == undefined) {
        problems.push({
          severity: "error",
          message: `Missing schema info for schema id ${channel.schemaId} (channel ${channel.id}, topic ${channel.topic})`,
        });
        continue;
      }

      let parsedChannel;
      try {
        parsedChannel = parseChannel({ messageEncoding: channel.messageEncoding, schema });
      } catch (error) {
        problems.push({
          severity: "error",
          message: `Error in topic ${channel.topic} (channel ${channel.id}): ${error.message}`,
          error,
        });
        continue;
      }
      this.#channelInfoById.set(channel.id, {
        channel,
        parsedChannel,
        schemaName: schema?.name,
      });
      let topicChannelIds = this.#channelIdsByTopic.get(channel.topic);
      if (!topicChannelIds) {
        topicChannelIds = [];
        this.#channelIdsByTopic.set(channel.topic, topicChannelIds);
      }
      topicChannelIds.push(channel.id);

      let topic = topicsByName.get(channel.topic);
      if (!topic) {
        topic = {
          name: channel.topic,
          schemaName: schema?.name,
          messageEncoding: channel.messageEncoding,
          schemaData: schema?.data,
          schemaEncoding: schema?.encoding,
        };
        topicsByName.set(channel.topic, topic);

        const numMessages = this.#reader.statistics?.channelMessageCounts.get(channel.id);
        if (numMessages != undefined) {
          topicStats.set(channel.topic, { numMessages: Number(numMessages) });
        }
      }

      // Track the publisher for this topic. "callerid" is defined in the MCAP ROS 1 Well-known
      // profile at <https://mcap.dev/specification/appendix.html>. We skip the profile check to
      // allow non-ROS profiles to utilize this functionality as well
      const publisherId = channel.metadata.get("callerid") ?? String(channel.id);
      let publishers = publishersByTopic.get(channel.topic);
      if (!publishers) {
        publishers = new Set();
        publishersByTopic.set(channel.topic, publishers);
      }
      publishers.add(publisherId);

      // Final datatypes is an unholy union of schemas across all channels
      for (const [name, datatype] of parsedChannel.datatypes) {
        datatypes.set(name, datatype);
      }
    }

    this.#start = fromNanoSec(startTime ?? 0n);
    this.#end = fromNanoSec(endTime ?? startTime ?? 0n);

    return {
      start: this.#start,
      end: this.#end,
      topics: [...topicsByName.values()],
      datatypes,
      profile: this.#reader.header.profile,
      problems,
      publishersByTopic,
      topicStats,
    };
  }

  public async *messageIterator(
    args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
    const topics = args.topics;
    const start = args.start ?? this.#start;
    const end = args.end ?? this.#end;
    const abortSignal = args.abortSignal;

    if (isAborted(abortSignal) || topics.size === 0 || !start || !end) {
      return;
    }

    const topicNames = Array.from(topics.keys());
    const startNs = toNanoSec(start);
    const endNs = toNanoSec(end);
    const readAheadEndOffset =
      this.#exactBoundedRangeReads && args.consumptionType === "full" && args.end != undefined
        ? this.#computeBoundedRangeEndOffset(startNs, endNs, topics)
        : undefined;
    const readOptions: McapIndexedReadOptions | undefined =
      abortSignal != undefined || readAheadEndOffset != undefined
        ? { abortSignal, readAheadEndOffset }
        : undefined;

    try {
      for await (const message of this.#reader.readMessages({
        startTime: startNs,
        endTime: endNs,
        topics: topicNames,
        validateCrcs: false,
        readOptions,
      })) {
        if (isAborted(abortSignal)) {
          return;
        }
        const channelInfo = this.#channelInfoById.get(message.channelId);
        if (!channelInfo) {
          yield {
            type: "problem",
            connectionId: message.channelId,
            problem: {
              message: `Received message on channel ${message.channelId} without prior channel info`,
              severity: "error",
            },
          };
          continue;
        }
        try {
          yield {
            type: "message-event",
            msgEvent: {
              topic: channelInfo.channel.topic,
              receiveTime: fromNanoSec(message.logTime),
              publishTime: fromNanoSec(message.publishTime),
              message: message.data,
              sizeInBytes: message.data.byteLength,
              schemaName: channelInfo.schemaName ?? "",
            },
          };
        } catch (error) {
          yield {
            type: "problem",
            connectionId: message.channelId,
            problem: {
              message: `Error decoding message on ${channelInfo.channel.topic}`,
              error,
              severity: "error",
            },
          };
        }
      }
    } catch (error) {
      if (isAborted(abortSignal) && isAbortError(error)) {
        return;
      }
      throw error;
    }
  }

  public async getBackfillMessages(
    args: GetBackfillMessagesArgs,
  ): Promise<MessageEvent<Uint8Array>[]> {
    const { topics, time, abortSignal } = args;
    if (isAborted(abortSignal) || topics.size === 0) {
      return [];
    }

    const targetTimeNs = toNanoSec(time);
    const readOptions: McapIndexedReadOptions | undefined =
      abortSignal != undefined || this.#exactBackfillReads
        ? {
            abortSignal,
            // When opt-in exact backfill is enabled (paired with an LRU-backed readable), keep
            // reverse seeks to exact chunk/index fetches rather than stretching into forward
            // multi-MiB read-ahead that is discarded on rapid scrubs.
            maxReadAheadBytes: this.#exactBackfillReads ? 0 : undefined,
          }
        : undefined;

    const messages: MessageEvent<Uint8Array>[] = [];

    // Group topics by their latest candidate chunk offset so topics living in different chunks
    // execute in parallel (1 RTT across cameras/latched topics) while topics sharing the same
    // chunk coalesce onto the loaded chunk without redundant fetches.
    const groupsByChunkKey = new Map<string, string[]>();
    for (const topic of topics.keys()) {
      const latestChunk = this.#findLatestChunkForTopic(topic, targetTimeNs);
      const key =
        latestChunk != undefined
          ? `chunk:${latestChunk.chunkStartOffset.toString()}`
          : `topic:${topic}`;
      let group = groupsByChunkKey.get(key);
      if (!group) {
        group = [];
        groupsByChunkKey.set(key, group);
      }
      group.push(topic);
    }

    const fetchTopicBackfill = async (topic: string): Promise<void> => {
      if (isAborted(abortSignal)) {
        return;
      }
      // NOTE: An iterator is made for each topic to get the latest message on that topic.
      // A single iterator for all the topics could result in iterating through many
      // irrelevant messages to get to an older message on a topic.
      for await (const message of this.#reader.readMessages({
        endTime: targetTimeNs,
        topics: [topic],
        reverse: true,
        validateCrcs: false,
        readOptions,
      })) {
        if (isAborted(abortSignal)) {
          return;
        }
        const channelInfo = this.#channelInfoById.get(message.channelId);
        if (!channelInfo) {
          log.error(`Missing channel info for channel: ${message.channelId} on topic: ${topic}`);
          continue;
        }

        messages.push({
          topic: channelInfo.channel.topic,
          receiveTime: fromNanoSec(message.logTime),
          publishTime: fromNanoSec(message.publishTime),
          message: message.data,
          sizeInBytes: message.data.byteLength,
          schemaName: channelInfo.schemaName ?? "",
        });

        break;
      }
    };

    try {
      const groups = Array.from(groupsByChunkKey.values());
      await runWithConcurrency(groups, MAX_PARALLEL_BACKFILL_GROUPS, async (groupTopics) => {
        for (const topic of groupTopics) {
          if (isAborted(abortSignal)) {
            return;
          }
          await fetchTopicBackfill(topic);
        }
      });
    } catch (error) {
      if (isAborted(abortSignal) && isAbortError(error)) {
        return [];
      }
      throw error;
    }

    if (isAborted(abortSignal)) {
      return [];
    }
    messages.sort((a, b) => compare(a.receiveTime, b.receiveTime));
    return messages;
  }

  #ensureChunkIndexByChannel(): Map<number, ChunkIndex[]> {
    if (this.#chunksByChannelId != undefined) {
      return this.#chunksByChannelId;
    }
    const byChannel = new Map<number, ChunkIndex[]>();
    let hasUnindexed = false;
    for (const chunk of this.#reader.chunkIndexes) {
      if (chunk.messageIndexOffsets.size === 0) {
        hasUnindexed = true;
        continue;
      }
      for (const channelId of chunk.messageIndexOffsets.keys()) {
        let list = byChannel.get(channelId);
        if (!list) {
          list = [];
          byChannel.set(channelId, list);
        }
        list.push(chunk);
      }
    }
    for (const list of byChannel.values()) {
      list.sort((a, b) =>
        a.messageStartTime < b.messageStartTime
          ? -1
          : a.messageStartTime > b.messageStartTime
            ? 1
            : 0,
      );
    }
    this.#hasUnindexedChunks = hasUnindexed;
    this.#chunksByChannelId = byChannel;
    return byChannel;
  }

  /**
   * Returns the inclusive `[startNs, endNs]` message time range of the MCAP chunk covering
   * `timeNs` for any of the given topics, or `undefined` when chunks are unindexed or no matching
   * chunk spans `timeNs`. O(log C) via the lazily-built per-channel chunk index.
   */
  public getChunkTimeRangeAt(
    topics: ReadonlySet<string>,
    timeNs: bigint,
  ): { startNs: bigint; endNs: bigint } | undefined {
    const byChannel = this.#ensureChunkIndexByChannel();
    if (this.#hasUnindexedChunks) {
      return undefined;
    }
    let minStart: bigint | undefined;
    let maxEnd: bigint | undefined;
    for (const topic of topics) {
      const channelIds = this.#channelIdsByTopic.get(topic);
      if (!channelIds) {
        continue;
      }
      for (const channelId of channelIds) {
        const chunks = byChannel.get(channelId);
        if (!chunks || chunks.length === 0) {
          continue;
        }
        const chunk = findLastChunkStartingAtOrBefore(chunks, timeNs);
        if (chunk != undefined && chunk.messageEndTime >= timeNs) {
          if (minStart == undefined || chunk.messageStartTime < minStart) {
            minStart = chunk.messageStartTime;
          }
          if (maxEnd == undefined || chunk.messageEndTime > maxEnd) {
            maxEnd = chunk.messageEndTime;
          }
        }
      }
    }
    if (minStart == undefined || maxEnd == undefined) {
      return undefined;
    }
    return { startNs: minStart, endNs: maxEnd };
  }

  #findLatestChunkForTopic(topic: string, targetTimeNs: bigint): ChunkIndex | undefined {
    const channelIds = this.#channelIdsByTopic.get(topic);
    if (!channelIds || channelIds.length === 0) {
      return undefined;
    }
    const byChannel = this.#ensureChunkIndexByChannel();
    let best: ChunkIndex | undefined;
    for (const channelId of channelIds) {
      const chunks = byChannel.get(channelId);
      if (!chunks || chunks.length === 0) {
        continue;
      }
      const candidate = findLastChunkStartingAtOrBefore(chunks, targetTimeNs);
      if (
        candidate != undefined &&
        (best == undefined || candidate.messageEndTime > best.messageEndTime)
      ) {
        best = candidate;
      }
    }
    return best;
  }

  #computeBoundedRangeEndOffset(
    startNs: bigint,
    endNs: bigint,
    topics: MessageIteratorArgs["topics"],
  ): bigint | undefined {
    const byChannel = this.#ensureChunkIndexByChannel();
    const relevantChannels = new Set<number>();
    for (const topic of topics.keys()) {
      const ids = this.#channelIdsByTopic.get(topic);
      if (ids) {
        for (const id of ids) {
          relevantChannels.add(id);
        }
      }
    }

    const updateMaxEnd = (chunk: ChunkIndex, currentMax: bigint | undefined): bigint => {
      let chunkEnd = chunk.chunkStartOffset + chunk.chunkLength;
      if (chunk.messageIndexLength > 0n && chunk.messageIndexOffsets.size > 0) {
        let minMsgIndexOffset: bigint | undefined;
        for (const offset of chunk.messageIndexOffsets.values()) {
          if (minMsgIndexOffset == undefined || offset < minMsgIndexOffset) {
            minMsgIndexOffset = offset;
          }
        }
        if (minMsgIndexOffset != undefined) {
          const msgIndexEnd = minMsgIndexOffset + chunk.messageIndexLength;
          if (msgIndexEnd > chunkEnd) {
            chunkEnd = msgIndexEnd;
          }
        }
      }
      return currentMax == undefined || chunkEnd > currentMax ? chunkEnd : currentMax;
    };

    let maxEndOffset: bigint | undefined;

    if (!this.#hasUnindexedChunks && relevantChannels.size > 0) {
      // Fast O(C_topic) lookup via lazy per-channel chunk time index.
      const seenChunks = new Set<bigint>();
      for (const channelId of relevantChannels) {
        const chunks = byChannel.get(channelId);
        if (!chunks) {
          continue;
        }
        // Binary search to skip chunks starting strictly after endNs.
        let hi = chunks.length - 1;
        let lo = 0;
        let lastPossible = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          if (chunks[mid]!.messageStartTime <= endNs) {
            lastPossible = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        for (let i = lastPossible; i >= 0; i--) {
          const chunk = chunks[i]!;
          if (chunk.messageEndTime < startNs) {
            // Chunks are sorted by messageStartTime; keep scanning only if earlier chunks could
            // overlap (rare out-of-order endTimes), otherwise stop early once well before startNs.
            continue;
          }
          if (seenChunks.has(chunk.chunkStartOffset)) {
            continue;
          }
          seenChunks.add(chunk.chunkStartOffset);
          maxEndOffset = updateMaxEnd(chunk, maxEndOffset);
        }
      }
      return maxEndOffset;
    }

    for (const chunk of this.#reader.chunkIndexes) {
      if (chunk.messageStartTime > endNs || chunk.messageEndTime < startNs) {
        continue;
      }
      if (chunk.messageIndexOffsets.size > 0 && relevantChannels.size > 0) {
        let hasRelevantChannel = false;
        for (const channelId of relevantChannels) {
          if (chunk.messageIndexOffsets.has(channelId)) {
            hasRelevantChannel = true;
            break;
          }
        }
        if (!hasRelevantChannel) {
          continue;
        }
      }
      maxEndOffset = updateMaxEnd(chunk, maxEndOffset);
    }

    return maxEndOffset;
  }
}
