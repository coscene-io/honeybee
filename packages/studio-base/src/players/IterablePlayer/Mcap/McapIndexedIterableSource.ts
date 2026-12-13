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

export type McapIndexedReadOptions = {
  abortSignal?: AbortSignal;
  readAheadBytes?: number;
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
  #channelInfoById = new Map<
    number,
    {
      channel: McapTypes.Channel;
      parsedChannel: ParsedChannel;
      schemaName: string | undefined;
    }
  >();
  #channelIdsByTopic = new Map<string, number[]>();
  #start?: Time;
  #end?: Time;

  public readonly sourceType = "serialized";

  public constructor(reader: McapIndexedReader<McapIndexedReadOptions>) {
    this.#reader = reader;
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
      if (topicChannelIds == undefined) {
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
    const readOptions: McapIndexedReadOptions | undefined =
      abortSignal != undefined ? { abortSignal } : undefined;

    try {
      for await (const message of this.#reader.readMessages({
        startTime: toNanoSec(start),
        endTime: toNanoSec(end),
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
    const readOptions: McapIndexedReadOptions = {
      abortSignal,
      // Reverse backfill seeks only need the target chunk(s) and their message indexes; avoid
      // stretching misses into multi-MiB forward read-ahead that gets discarded on seeks.
      readAheadBytes: 0,
    };

    const orderedTopics = this.#orderBackfillTopics(topics.keys(), targetTimeNs);
    const messages: MessageEvent<Uint8Array>[] = [];
    try {
      for (const topic of orderedTopics) {
        if (isAborted(abortSignal)) {
          return [];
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
            return [];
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
      }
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

  /**
   * Orders backfill topics so channels with earlier `messageIndexOffsets` in the latest chunk
   * overlapping `targetTimeNs` run first. When multiple topics share that chunk, the first read
   * covers the widest `[offset, messageIndexEnd)` suffix so later topics hit the cached window.
   */
  #orderBackfillTopics(topics: Iterable<string>, targetTimeNs: bigint): string[] {
    const topicList = Array.from(topics);
    if (topicList.length <= 1) {
      return topicList;
    }

    let targetChunk: McapTypes.TypedMcapRecords["ChunkIndex"] | undefined;
    for (let i = this.#reader.chunkIndexes.length - 1; i >= 0; i--) {
      const chunk = this.#reader.chunkIndexes[i]!;
      if (chunk.messageStartTime <= targetTimeNs) {
        targetChunk = chunk;
        break;
      }
    }
    if (targetChunk == undefined) {
      return topicList;
    }

    const offsetByTopic = new Map<string, bigint>();
    for (const topic of topicList) {
      const channelIds = this.#channelIdsByTopic.get(topic);
      if (channelIds == undefined) {
        continue;
      }
      let minOffset: bigint | undefined;
      for (const channelId of channelIds) {
        const offset = targetChunk.messageIndexOffsets.get(channelId);
        if (offset != undefined && (minOffset == undefined || offset < minOffset)) {
          minOffset = offset;
        }
      }
      if (minOffset != undefined) {
        offsetByTopic.set(topic, minOffset);
      }
    }
    if (offsetByTopic.size <= 1) {
      return topicList;
    }

    topicList.sort((a, b) => {
      const offsetA = offsetByTopic.get(a);
      const offsetB = offsetByTopic.get(b);
      if (offsetA == undefined && offsetB == undefined) {
        return 0;
      }
      if (offsetA == undefined) {
        return 1;
      }
      if (offsetB == undefined) {
        return -1;
      }
      return offsetA < offsetB ? -1 : offsetA > offsetB ? 1 : 0;
    });
    return topicList;
  }
}
