// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/
import * as Comlink from "@coscene-io/comlink";

import { add as addTime, compare } from "@foxglove/rostime";
import { MessageEvent, Time } from "@foxglove/studio";

import type { IMessageCursor, IteratorResult } from "./IIterableSource";
import { prepareTransferableResults } from "./WorkerIterableSourceWorker";
import {
  type SerializedVideoWorkerHint,
  WORKER_CURSOR_MAX_BATCH_BYTES,
} from "./workerCursorBatchDuration";

const TIME_ZERO = Object.freeze({ sec: 0, nsec: 0 });

export type OmittedTopicRange = {
  topic: string;
  startNs: bigint;
  endNs: bigint;
};

export type ComlinkBatchWithOmittedRanges<MessageType = Uint8Array> = {
  results: IteratorResult<MessageType>[];
  omittedTopicRanges?: OmittedTopicRange[];
  videoHints?: (SerializedVideoWorkerHint | undefined)[];
  done?: boolean;
};

export type ComlinkNextWithOmittedRanges<MessageType = Uint8Array> = {
  result: IteratorResult<MessageType> | undefined;
  omittedTopicRanges?: OmittedTopicRange[];
  videoHint?: SerializedVideoWorkerHint;
  done?: boolean;
};

/**
 * Wraps a IMessageCursor<Uint8Array> and returns message-events with calls to Comlink.transfer.
 * This allows ArrayBuffers to be transferred rather than being structuredClone'd which is significantly faster.
 * Shared-slab subarray views (`byteOffset > 0` or aliased buffers) are safely packed into a single
 * transferable slab so worker-cached chunks are never detached and `DataCloneError` cannot occur.
 * This class must only be used for worker communication because otherwise Comlink's internal transfer
 * buffer will never be emptied leading to an OOM.
 */
class ComlinkTransferIteratorCursor implements IMessageCursor<Uint8Array> {
  #cursor: IMessageCursor<Uint8Array>;
  readonly #maxBatchBytes: number;
  readonly #consumeOmittedTopicRanges?: () => OmittedTopicRange[];
  readonly #prescanVideoEvent?: (
    event: MessageEvent<Uint8Array>,
  ) => SerializedVideoWorkerHint | undefined;
  #readQueue: Promise<unknown> = Promise.resolve();
  #ended = false;

  public constructor(
    cursor: IMessageCursor<Uint8Array>,
    maxBatchBytes = WORKER_CURSOR_MAX_BATCH_BYTES,
    consumeOmittedTopicRanges?: () => OmittedTopicRange[],
    prescanVideoEvent?: (event: MessageEvent<Uint8Array>) => SerializedVideoWorkerHint | undefined,
  ) {
    this.#cursor = cursor;
    this.#maxBatchBytes = maxBatchBytes;
    this.#consumeOmittedTopicRanges = consumeOmittedTopicRanges;
    this.#prescanVideoEvent = prescanVideoEvent;
  }

  async #enqueueRead<T>(operation: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      if (this.#ended) {
        return undefined as T;
      }
      return await operation();
    };
    const next = this.#readQueue.then(run, run);
    this.#readQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return await next;
  }

  public async next(): ReturnType<IMessageCursor<Uint8Array>["next"]> {
    return await this.#enqueueRead(async () => {
      const next = await this.#cursor.next();
      if (next == undefined) {
        return next;
      }

      const prepared = prepareTransferableResults([next]);
      const item = prepared.results[0]!;
      return prepared.transferables.length > 0
        ? Comlink.transfer(item, prepared.transferables)
        : item;
    });
  }

  public async nextWithOmittedRanges(): Promise<ComlinkNextWithOmittedRanges | undefined> {
    return await this.#enqueueRead(async () => {
      const next = await this.#cursor.next();
      const omitted = this.#consumeOmittedTopicRanges?.();
      if (next == undefined) {
        if (omitted != undefined && omitted.length > 0) {
          return { result: undefined, omittedTopicRanges: omitted, done: true };
        }
        return undefined;
      }

      const videoHint =
        next.type === "message-event" && this.#prescanVideoEvent != undefined
          ? this.#prescanVideoEvent(next.msgEvent)
          : undefined;
      const prepared = prepareTransferableResults([next]);
      const item = prepared.results[0]!;
      const envelope: ComlinkNextWithOmittedRanges = {
        result: item,
        ...(omitted != undefined && omitted.length > 0 ? { omittedTopicRanges: omitted } : {}),
        ...(videoHint != undefined ? { videoHint } : {}),
      };
      return prepared.transferables.length > 0
        ? Comlink.transfer(envelope, prepared.transferables)
        : envelope;
    });
  }

  public async nextBatch(durationMs: number): Promise<IteratorResult<Uint8Array>[] | undefined> {
    return await this.#enqueueRead(async () => {
      const batch =
        this.#maxBatchBytes > 0
          ? await this.#collectByteBoundedBatch(durationMs)
          : await this.#cursor.nextBatch(durationMs);
      if (batch == undefined) {
        return batch;
      }

      const prepared = prepareTransferableResults(batch);
      return prepared.transferables.length > 0
        ? Comlink.transfer(prepared.results, prepared.transferables)
        : prepared.results;
    });
  }

  public async nextBatchWithOmittedRanges(
    durationMs: number,
  ): Promise<ComlinkBatchWithOmittedRanges | undefined> {
    return await this.#enqueueRead(async () => {
      const batch =
        this.#maxBatchBytes > 0
          ? await this.#collectByteBoundedBatch(durationMs)
          : await this.#cursor.nextBatch(durationMs);
      const omitted = this.#consumeOmittedTopicRanges?.();
      if (batch == undefined) {
        if (omitted != undefined && omitted.length > 0) {
          return { results: [], omittedTopicRanges: omitted, done: true };
        }
        return undefined;
      }

      let videoHints: (SerializedVideoWorkerHint | undefined)[] | undefined;
      if (this.#prescanVideoEvent != undefined) {
        for (let i = 0; i < batch.length; i++) {
          const item = batch[i]!;
          if (item.type !== "message-event") {
            continue;
          }
          const hint = this.#prescanVideoEvent(item.msgEvent);
          if (hint != undefined) {
            videoHints ??= new Array<SerializedVideoWorkerHint | undefined>(batch.length);
            videoHints[i] = hint;
          }
        }
      }

      const prepared = prepareTransferableResults(batch);
      const envelope: ComlinkBatchWithOmittedRanges = {
        results: prepared.results,
        ...(omitted != undefined && omitted.length > 0 ? { omittedTopicRanges: omitted } : {}),
        ...(videoHints != undefined ? { videoHints } : {}),
      };
      return prepared.transferables.length > 0
        ? Comlink.transfer(envelope, prepared.transferables)
        : envelope;
    });
  }

  public async readUntil(end: Time): ReturnType<IMessageCursor<Uint8Array>["readUntil"]> {
    return await this.#enqueueRead(async () => {
      const results = await this.#cursor.readUntil(end);
      if (results == undefined) {
        return results;
      }

      const prepared = prepareTransferableResults(results);
      return prepared.transferables.length > 0
        ? Comlink.transfer(prepared.results, prepared.transferables)
        : prepared.results;
    });
  }

  public async end(): ReturnType<IMessageCursor<Uint8Array>["end"]> {
    this.#ended = true;
    await this.#cursor.end();
    // Drain and discard any trailing omitted ranges emitted during abort/cleanup so nothing leaks.
    this.#consumeOmittedTopicRanges?.();
  }

  #isEnded(): boolean {
    return this.#ended;
  }

  async #collectByteBoundedBatch(
    durationMs: number,
  ): Promise<IteratorResult<Uint8Array>[] | undefined> {
    if (this.#isEnded()) {
      return undefined;
    }
    const firstResult = await this.#cursor.next();
    if (!firstResult || this.#isEnded()) {
      return undefined;
    }
    if (firstResult.type === "problem") {
      return [firstResult];
    }

    const results: IteratorResult<Uint8Array>[] = [firstResult];
    let batchBytes =
      firstResult.type === "message-event" ? firstResult.msgEvent.message.byteLength : 0;
    let cutoffTime: Time = TIME_ZERO;
    switch (firstResult.type) {
      case "stamp":
        cutoffTime = addTime(firstResult.stamp, { sec: 0, nsec: durationMs * 1e6 });
        break;
      case "message-event":
        cutoffTime = addTime(firstResult.msgEvent.receiveTime, { sec: 0, nsec: durationMs * 1e6 });
        break;
    }

    while (batchBytes < this.#maxBatchBytes && !this.#isEnded()) {
      const result = await this.#cursor.next();
      if (!result || this.#isEnded()) {
        return results;
      }

      results.push(result);
      if (result.type === "message-event") {
        batchBytes += result.msgEvent.message.byteLength;
      }

      if (result.type === "problem") {
        break;
      }
      if (result.type === "stamp" && compare(result.stamp, cutoffTime) > 0) {
        break;
      }
      if (result.type === "message-event" && compare(result.msgEvent.receiveTime, cutoffTime) > 0) {
        break;
      }
    }
    return results;
  }
}

export { ComlinkTransferIteratorCursor };
