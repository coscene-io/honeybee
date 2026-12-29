// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";

import { abortSignalTransferHandler } from "@foxglove/comlink-transfer-handlers";
import { parseChannel } from "@foxglove/mcap-support";
import { Immutable, MessageEvent } from "@foxglove/studio";
import { COMPRESSED_VIDEO_DATATYPES } from "@foxglove/studio-base/panels/ThreeDeeRender/foxglove";

import { ComlinkTransferIteratorCursor, OmittedTopicRange } from "./ComlinkTransferIteratorCursor";
import type {
  GetBackfillMessagesArgs,
  IteratorResult,
  MessageIteratorArgs,
  ISerializedIterableSource,
  Initalization,
} from "./IIterableSource";
import { IteratorCursor } from "./IteratorCursor";
import { prepareTransferableEvents } from "./WorkerIterableSourceWorker";
import {
  getTopicHevcPpsMap,
  type PreDecodedCompressedVideo,
  scanCompressedVideoPayloadNal,
  type SerializedVideoWorkerHint,
} from "./workerCursorBatchDuration";

export type ComlinkBackfillWithVideoHints = {
  events: MessageEvent<Uint8Array>[];
  videoHints?: (SerializedVideoWorkerHint | undefined)[];
};

function hasStrictIntegerTime(value: unknown): value is { sec: number; nsec: number } {
  if (value == undefined || typeof value !== "object") {
    return false;
  }
  const time = value as Record<string, unknown>;
  let keyCount = 0;
  for (const key in time) {
    if (!Object.prototype.hasOwnProperty.call(time, key)) {
      continue;
    }
    if (key !== "sec" && key !== "nsec") {
      return false;
    }
    keyCount++;
  }
  return (
    keyCount === 2 &&
    typeof time["sec"] === "number" &&
    typeof time["nsec"] === "number" &&
    Number.isSafeInteger(time["sec"]) &&
    Number.isSafeInteger(time["nsec"])
  );
}

function isStandardCompressedVideoShape(obj: Record<string, unknown>): boolean {
  let keyCount = 0;
  for (const key in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      continue;
    }
    if (key !== "timestamp" && key !== "frame_id" && key !== "data" && key !== "format") {
      return false;
    }
    keyCount++;
  }
  return keyCount === 4;
}

export class WorkerSerializedIterableSourceWorker implements ISerializedIterableSource {
  #source: ISerializedIterableSource;
  readonly #videoDeserializersByTopic = new Map<string, (data: ArrayBufferView) => unknown>();
  readonly #hevcPpsMapByTopic = new Map<string, Map<number, number>>();

  public constructor(source: ISerializedIterableSource) {
    this.#source = source;
  }

  public readonly sourceType = "serialized";

  public async initialize(): Promise<Initalization> {
    const initResult = await this.#source.initialize();
    this.#videoDeserializersByTopic.clear();
    this.#hevcPpsMapByTopic.clear();
    const seenTopics = new Set<string>();
    for (const topic of initResult.topics) {
      // Fall back to main-thread DeserializingIterableSource if a topic appears multiple times
      // (ambiguous/duplicate channels or schemas) so first-valid-entry-wins semantics stay exact.
      if (seenTopics.has(topic.name)) {
        this.#videoDeserializersByTopic.delete(topic.name);
        continue;
      }
      seenTopics.add(topic.name);
      if (
        topic.schemaName == undefined ||
        !COMPRESSED_VIDEO_DATATYPES.has(topic.schemaName) ||
        topic.messageEncoding == undefined
      ) {
        continue;
      }
      try {
        const schema =
          topic.schemaData != undefined && topic.schemaEncoding != undefined
            ? {
                name: topic.schemaName,
                encoding: topic.schemaEncoding,
                data: topic.schemaData,
              }
            : undefined;
        const { deserialize } = parseChannel({
          messageEncoding: topic.messageEncoding,
          schema,
        });
        this.#videoDeserializersByTopic.set(topic.name, deserialize);
      } catch {
        // Leave broken/unsupported video schemas to DeserializingIterableSource on main thread.
      }
    }
    return initResult;
  }

  public setPlaybackSpeed(speed: number): void {
    (this.#source as { setPlaybackSpeed?: (s: number) => void }).setPlaybackSpeed?.(speed);
  }

  readonly #prescanVideoEvent = (
    event: MessageEvent<Uint8Array>,
  ): SerializedVideoWorkerHint | undefined => {
    const deserialize = this.#videoDeserializersByTopic.get(event.topic);
    if (deserialize == undefined || event.message.byteLength === 0) {
      return undefined;
    }
    try {
      const decoded = deserialize(event.message) as Record<string, unknown> | undefined;
      if (decoded == undefined || typeof decoded !== "object") {
        return undefined;
      }
      const timestamp = decoded["timestamp"];
      const frameId = decoded["frame_id"];
      const format = decoded["format"];
      const data = decoded["data"];
      const validStrictTime = hasStrictIntegerTime(timestamp);
      const validLooseTime =
        validStrictTime ||
        (timestamp != undefined &&
          typeof timestamp === "object" &&
          typeof (timestamp as { sec?: unknown }).sec === "number" &&
          typeof (timestamp as { nsec?: unknown }).nsec === "number" &&
          Number.isSafeInteger((timestamp as { sec: number }).sec) &&
          Number.isSafeInteger((timestamp as { nsec: number }).nsec));
      if (
        !validLooseTime ||
        typeof frameId !== "string" ||
        typeof format !== "string" ||
        !(data instanceof Uint8Array)
      ) {
        return undefined;
      }

      const ppsMap =
        format === "h265" ? getTopicHevcPpsMap(this.#hevcPpsMapByTopic, event.topic) : undefined;
      const nalMeta = scanCompressedVideoPayloadNal(format, data, ppsMap);

      let preDecoded: PreDecodedCompressedVideo | undefined;
      const raw = event.message;
      if (
        validStrictTime &&
        isStandardCompressedVideoShape(decoded) &&
        data.buffer === raw.buffer &&
        data.byteOffset >= raw.byteOffset &&
        data.byteOffset + data.byteLength <= raw.byteOffset + raw.byteLength
      ) {
        preDecoded = {
          timestamp: { sec: timestamp.sec, nsec: timestamp.nsec },
          frame_id: frameId,
          format,
          dataOffset: data.byteOffset - raw.byteOffset,
          dataLength: data.byteLength,
        };
      }

      if (nalMeta == undefined && preDecoded == undefined) {
        return undefined;
      }
      return {
        ...(nalMeta != undefined ? { nalMeta } : {}),
        ...(preDecoded != undefined ? { preDecoded } : {}),
      };
    } catch {
      return undefined;
    }
  };

  public messageIterator(
    args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> & Comlink.ProxyMarked {
    return Comlink.proxy(this.#source.messageIterator(args));
  }

  public async getBackfillMessages(
    args: Omit<GetBackfillMessagesArgs, "abortSignal">,
    // abortSignal is a separate argument so it can be proxied by comlink since AbortSignal is not
    // clonable (and needs to signal across the worker boundary)
    abortSignal?: AbortSignal,
  ): Promise<MessageEvent<Uint8Array>[]> {
    const messages = await this.#source.getBackfillMessages({
      ...args,
      abortSignal,
    });
    const prepared = prepareTransferableEvents(messages);
    return prepared.transferables.length > 0
      ? Comlink.transfer(prepared.events, prepared.transferables)
      : prepared.events;
  }

  public async getBackfillMessagesWithVideoHints(
    args: Omit<GetBackfillMessagesArgs, "abortSignal">,
    abortSignal?: AbortSignal,
  ): Promise<ComlinkBackfillWithVideoHints> {
    const messages = await this.#source.getBackfillMessages({
      ...args,
      abortSignal,
    });
    let videoHints: (SerializedVideoWorkerHint | undefined)[] | undefined;
    if (this.#videoDeserializersByTopic.size > 0) {
      for (let i = 0; i < messages.length; i++) {
        const hint = this.#prescanVideoEvent(messages[i]!);
        if (hint != undefined) {
          videoHints ??= new Array<SerializedVideoWorkerHint | undefined>(messages.length);
          videoHints[i] = hint;
        }
      }
    }
    const prepared = prepareTransferableEvents(messages);
    const envelope: ComlinkBackfillWithVideoHints =
      videoHints != undefined
        ? { events: prepared.events, videoHints }
        : { events: prepared.events };
    return prepared.transferables.length > 0
      ? Comlink.transfer(envelope, prepared.transferables)
      : envelope;
  }

  public getMessageCursor(
    args: Omit<Immutable<MessageIteratorArgs>, "abortSignal">,
    abort?: AbortSignal,
  ): ComlinkTransferIteratorCursor & Comlink.ProxyMarked {
    const iter = this.#source.messageIterator({
      ...args,
      abortSignal: abort,
    }) as AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> & {
      consumeOmittedTopicRanges?: () => OmittedTopicRange[];
    };
    const iterConsumeOmitted =
      typeof iter.consumeOmittedTopicRanges === "function"
        ? () => iter.consumeOmittedTopicRanges!()
        : undefined;
    const sourceWithOmitted = this.#source as {
      consumeOmittedTopicRanges?: () => OmittedTopicRange[];
    };
    const consumeOmitted =
      iterConsumeOmitted ??
      (typeof sourceWithOmitted.consumeOmittedTopicRanges === "function"
        ? () => sourceWithOmitted.consumeOmittedTopicRanges!()
        : undefined);
    const prescanVideo =
      this.#videoDeserializersByTopic.size > 0 ? this.#prescanVideoEvent : undefined;
    const cursor = new ComlinkTransferIteratorCursor(
      new IteratorCursor<Uint8Array>(iter, abort),
      undefined,
      consumeOmitted,
      prescanVideo,
    );
    return Comlink.proxy(cursor);
  }
}

Comlink.transferHandlers.set("abortsignal", abortSignalTransferHandler);
