// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { pickFields } from "@foxglove/den/records";
import Logger from "@foxglove/log";
import { parseChannel } from "@foxglove/mcap-support";
import { MessageEvent } from "@foxglove/studio";
import {
  MessageIteratorArgs,
  IteratorResult,
  GetBackfillMessagesArgs,
  IDeserializedIterableSource,
  Initalization,
  IIterableSource,
} from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import {
  estimateObjectStructureSize,
  sumArrayBufferViewBytes,
} from "@foxglove/studio-base/players/messageMemoryEstimation";
import { SubscribePayload } from "@foxglove/studio-base/players/types";

import { copyNalScanMeta, getPreDecodedCompressedVideo } from "./workerCursorBatchDuration";

const log = Logger.getLogger(__filename);

// Computes the subscription hash for a given topic & subscription payload pair.
// In the simplest case, when there are no message slicing fields, the subscription hash is just
// the topic name. If there are slicing fields, the hash is computed as the topic name appended
// by "+" seperated message slicing fields.
function computeSubscriptionHash(topic: string, subscribePayload: SubscribePayload): string {
  return subscribePayload.fields ? topic + "+" + subscribePayload.fields.join("+") : topic;
}

/**
 * Iterable source that deserializes messages from a raw iterable source (messages are Uint8Arrays).
 */
export class DeserializingIterableSource implements IDeserializedIterableSource {
  #source: IIterableSource<Uint8Array>;
  #deserializersByTopic: Record<string, (data: ArrayBufferView) => unknown> = {};
  #messageStructureSizeBySubHash: Record<string, number> = {};
  #connectionIdByTopic: Record<string, number> = {};

  public readonly sourceType = "deserialized";

  public constructor(source: IIterableSource<Uint8Array>) {
    this.#source = source;
  }

  public async initialize(): Promise<Initalization> {
    return this.initializeDeserializers(await this.#source.initialize());
  }

  public initializeDeserializers(initResult: Initalization): Initalization {
    const problems: Initalization["problems"] = [];

    let nextConnectionId = 0;
    for (const {
      name: topic,
      messageEncoding,
      schemaName,
      schemaData,
      schemaEncoding,
    } of initResult.topics) {
      this.#connectionIdByTopic[topic] = nextConnectionId++;

      if (this.#deserializersByTopic[topic] == undefined) {
        try {
          if (messageEncoding == undefined) {
            throw new Error(`Unspecified message encoding for topic ${topic}`);
          }

          const schema =
            schemaName != undefined && schemaData != undefined && schemaEncoding != undefined
              ? {
                  name: schemaName,
                  encoding: schemaEncoding,
                  data: schemaData,
                }
              : undefined;

          const { deserialize } = parseChannel({
            messageEncoding,
            schema,
          });
          this.#deserializersByTopic[topic] = deserialize;
        } catch (error) {
          // This should in practice never happen as the underlying source filters out invalid topics
          problems.push({
            severity: "error",
            message: `Error in topic ${topic}: ${error.message}`,
            error,
          });
        }
      }
    }

    return { ...initResult, problems: initResult.problems.concat(problems) };
  }

  public messageIterator(
    args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult>> {
    // Compute the unique subscription hash for every topic + subscription payload pair which will
    // be used to lookup message size estimates. This is done here to avoid having to compute the
    // the subscription hash for every new message event.
    const subscribePayloadWithHashByTopic = new Map(
      Array.from(args.topics, ([topic, subscribePayload]) => [
        topic,
        {
          ...subscribePayload,
          subscriptionHash: computeSubscriptionHash(topic, subscribePayload),
        },
      ]),
    );

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    const rawIterator = self.#source.messageIterator(args) as AsyncIterableIterator<
      Readonly<IteratorResult<Uint8Array>>
    > & {
      consumeOmittedTopicRanges?: () => Array<{ topic: string; startNs: bigint; endNs: bigint }>;
    };
    const gen = (async function* deserializedIterableGenerator() {
      try {
        for await (const iterResult of rawIterator) {
          if (iterResult.type !== "message-event") {
            yield iterResult;
            continue;
          }

          try {
            const subscription = subscribePayloadWithHashByTopic.get(iterResult.msgEvent.topic);
            if (!subscription) {
              throw new Error(
                `Received message on topic ${iterResult.msgEvent.topic} which was not subscribed to.`,
              );
            }

            const deserializedMsgEvent = self.#deserializeMessage(
              iterResult.msgEvent,
              subscription,
            );
            yield {
              type: iterResult.type,
              msgEvent: deserializedMsgEvent,
            };
          } catch (err) {
            const connectionId = self.#connectionIdByTopic[iterResult.msgEvent.topic] ?? 0;
            yield {
              type: "problem",
              connectionId,
              problem: {
                severity: "error",
                message: `Failed to deserialize message on topic ${
                  iterResult.msgEvent.topic
                }. ${err.toString()}`,
                tip: `Check that your input file is not corrupted.`,
              },
            };
          }
        }
      } finally {
        await rawIterator.return?.();
      }
    })() as AsyncIterableIterator<Readonly<IteratorResult>> & {
      consumeOmittedTopicRanges?: () => Array<{ topic: string; startNs: bigint; endNs: bigint }>;
    };
    if (typeof rawIterator.consumeOmittedTopicRanges === "function") {
      gen.consumeOmittedTopicRanges = () => rawIterator.consumeOmittedTopicRanges!();
    }
    return gen;
  }

  public async getBackfillMessages(args: GetBackfillMessagesArgs): Promise<MessageEvent[]> {
    // Compute the unique subscription hash for every topic + subscription payload pair which will
    // be used to lookup message size estimates. This is done here to avoid having to compute the
    // the subscription hash for every new message event.
    const subscribePayloadWithHashByTopic = new Map(
      Array.from(args.topics, ([topic, subscribePayload]) => [
        topic,
        {
          ...subscribePayload,
          subscriptionHash: computeSubscriptionHash(topic, subscribePayload),
        },
      ]),
    );

    const rawMessages = await this.#source.getBackfillMessages(args);
    const deserializedMsgs: MessageEvent[] = [];
    for (const rawMsg of rawMessages) {
      try {
        const subscription = subscribePayloadWithHashByTopic.get(rawMsg.topic);
        if (!subscription) {
          throw new Error(`Received message on topic ${rawMsg.topic} which was not subscribed to.`);
        }
        deserializedMsgs.push(this.#deserializeMessage(rawMsg, subscription));
      } catch (err) {
        // We simply log errors here as there is no way to pass errors/problems to the caller.
        // Besides this, the error has most likely been already surfaced to the user during normal iteration.
        log.error(err);
      }
    }

    return deserializedMsgs;
  }

  public setPlaybackSpeed(speed: number): void {
    (this.#source as { setPlaybackSpeed?: (s: number) => void }).setPlaybackSpeed?.(speed);
  }

  public consumeOmittedTopicRanges(): Array<{ topic: string; startNs: bigint; endNs: bigint }> {
    return (
      (
        this.#source as {
          consumeOmittedTopicRanges?: () => Array<{
            topic: string;
            startNs: bigint;
            endNs: bigint;
          }>;
        }
      ).consumeOmittedTopicRanges?.() ?? []
    );
  }

  public async terminate(): Promise<void> {
    await this.#source.terminate?.();
  }

  #deserializeMessage(
    rawMessageEvent: MessageEvent<Uint8Array>,
    subscription: SubscribePayload & { subscriptionHash: string },
  ): MessageEvent {
    const { topic, message } = rawMessageEvent;

    const deserialize = this.#deserializersByTopic[topic];
    if (!deserialize) {
      throw new Error(`Failed to find deserializer for topic ${topic}`);
    }

    // Fast path: reuse worker-extracted CompressedVideo header + relative subarray slice without
    // re-running protobuf/CDR deserialization or ArrayBufferView traversal on the main thread.
    const preDecoded =
      subscription.fields == undefined ? getPreDecodedCompressedVideo(rawMessageEvent) : undefined;
    if (
      preDecoded != undefined &&
      preDecoded.dataOffset >= 0 &&
      preDecoded.dataLength >= 0 &&
      preDecoded.dataOffset + preDecoded.dataLength <= message.byteLength
    ) {
      const msg = {
        timestamp: preDecoded.timestamp,
        frame_id: preDecoded.frame_id,
        format: preDecoded.format,
        data: message.subarray(
          preDecoded.dataOffset,
          preDecoded.dataOffset + preDecoded.dataLength,
        ),
      };
      let structureSize = this.#messageStructureSizeBySubHash[subscription.subscriptionHash];
      if (structureSize == undefined) {
        structureSize = estimateObjectStructureSize(msg);
        this.#messageStructureSizeBySubHash[subscription.subscriptionHash] = structureSize;
      }
      const sizeInBytes = Math.max(message.byteLength, structureSize + preDecoded.dataLength);
      return copyNalScanMeta(rawMessageEvent, {
        ...rawMessageEvent,
        message: msg,
        sizeInBytes,
      });
    }

    const deserializedMessage = deserialize(message) as Record<string, unknown>;
    const msg = subscription.fields
      ? pickFields(deserializedMessage, subscription.fields)
      : deserializedMessage;

    // Cache only the fixed structural object overhead per subscription hash and add exact dynamic
    // ArrayBufferView byte lengths per message so an initial 400 KB video I-frame never inflates
    // every subsequent 10 KB P-frame's cache accounting.
    let structureSize = this.#messageStructureSizeBySubHash[subscription.subscriptionHash];
    if (structureSize == undefined) {
      structureSize = estimateObjectStructureSize(msg);
      this.#messageStructureSizeBySubHash[subscription.subscriptionHash] = structureSize;
    }
    const msgSizeEstimate = structureSize + sumArrayBufferViewBytes(msg);

    // For sliced messages we use the estimated message size whereas for non-sliced messages
    // take whatever size is bigger.
    const sizeInBytes = subscription.fields
      ? msgSizeEstimate
      : Math.max(message.byteLength, msgSizeEstimate);

    const result: MessageEvent = {
      ...rawMessageEvent,
      message: msg,
      sizeInBytes,
    };
    if (subscription.fields == undefined) {
      copyNalScanMeta(rawMessageEvent, result);
    }
    return result;
  }
}
