// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { add as addTime, compare } from "@foxglove/rostime";
import { Time } from "@foxglove/studio";

import type { IMessageCursor, IteratorResult } from "./IIterableSource";

type PendingBatch<MessageType> = {
  durationMs: number;
  promise: Promise<IteratorResult<MessageType>[] | undefined>;
};

type PendingBatchResult<MessageType> =
  | { status: "none" }
  | { durationMs: number; status: "done" | "empty" }
  | { batch: IteratorResult<MessageType>[]; durationMs: number; status: "data" };

/** Hard upper bound on concurrent prefetched worker batches (<= 2 MiB in-flight with 1 MiB batches). */
export const MAX_PREFETCH_DEPTH = 2;

export type PrefetchingMessageCursorOptions = {
  /**
   * Number of `nextBatch` RPCs to keep in flight ahead of consumption (clamped to `1..2`).
   * Defaults to `1`. Pass `2` (or a dynamic getter returning `2` at playback speed > 1x) for
   * bounded double-buffered pipelining across the worker boundary.
   */
  prefetchDepth?: number | (() => number);
};

/**
 * Wraps a message cursor and keeps 1..2 nextBatch calls in flight.
 *
 * Worker-backed cursors otherwise only start loading the next batch after the main thread asks for it.
 * Prefetching overlaps worker/network reads with main-thread processing of the current batch.
 */
export class PrefetchingMessageCursor<
  MessageType = unknown,
> implements IMessageCursor<MessageType> {
  #cursor: IMessageCursor<MessageType>;
  #prefetchDepth: number | (() => number);
  #pendingBatches: PendingBatch<MessageType>[] = [];
  #bufferedResults: IteratorResult<MessageType>[] = [];
  #cursorExhausted = false;

  public constructor(
    cursor: IMessageCursor<MessageType>,
    options?: PrefetchingMessageCursorOptions,
  ) {
    this.#cursor = cursor;
    this.#prefetchDepth = options?.prefetchDepth ?? 1;
  }

  #targetPrefetchDepth(): number {
    const raw =
      typeof this.#prefetchDepth === "function" ? this.#prefetchDepth() : this.#prefetchDepth;
    return Number.isFinite(raw) ? Math.min(MAX_PREFETCH_DEPTH, Math.max(1, Math.floor(raw))) : 1;
  }

  public async next(): ReturnType<IMessageCursor<MessageType>["next"]> {
    const buffered = await this.#shiftBufferedResult();
    if (buffered.hasBufferedResult) {
      return buffered.result;
    }

    return await this.#cursor.next();
  }

  public async nextBatch(durationMs: number): ReturnType<IMessageCursor<MessageType>["nextBatch"]> {
    const hadBufferedResults = this.#bufferedResults.length > 0;
    const pendingBatch =
      this.#pendingBatches.length === 0
        ? { status: "none" as const }
        : await this.#consumeNextPendingBatch();

    let batch: IteratorResult<MessageType>[] | undefined;
    let exhausted = pendingBatch.status === "done";
    if (
      pendingBatch.status === "data" &&
      pendingBatch.durationMs === durationMs &&
      !hadBufferedResults
    ) {
      batch = pendingBatch.batch;
    } else {
      this.#bufferPendingBatch(pendingBatch);
    }

    if (batch == undefined) {
      if (this.#bufferedResults.length > 0) {
        ({ batch, exhausted } = await this.#readBatchFromBufferedResults(durationMs));
      } else if (pendingBatch.status === "done") {
        batch = undefined;
      } else if (pendingBatch.status === "empty") {
        batch = [];
      } else {
        batch = await this.#cursor.nextBatch(durationMs);
        exhausted = batch == undefined;
      }
    }

    if (exhausted) {
      this.#cursorExhausted = true;
    }

    if (!this.#cursorExhausted && batch != undefined && batch.length > 0) {
      this.#topUpPrefetch(durationMs);
    }

    return batch;
  }

  public async readUntil(end: Time): ReturnType<IMessageCursor<MessageType>["readUntil"]> {
    let sawDone = this.#cursorExhausted;
    while (this.#pendingBatches.length > 0) {
      const pendingBatch = await this.#consumeNextPendingBatch();
      if (pendingBatch.status === "done") {
        sawDone = true;
        this.#cursorExhausted = true;
      } else {
        this.#bufferPendingBatch(pendingBatch);
      }
    }

    const results: IteratorResult<MessageType>[] = [];
    while (this.#bufferedResults.length > 0) {
      const result = this.#bufferedResults[0]!;
      if (this.#isReadUntilBoundary(result, end)) {
        return results;
      }
      results.push(this.#bufferedResults.shift()!);
    }

    if (sawDone) {
      return results.length === 0 ? undefined : results;
    }

    const remainingResults = await this.#cursor.readUntil(end);
    if (remainingResults == undefined) {
      this.#cursorExhausted = true;
      return results.length === 0 ? undefined : results;
    }

    return results.concat(remainingResults);
  }

  public async end(): ReturnType<IMessageCursor<MessageType>["end"]> {
    const pendingBatches = this.#pendingBatches;
    this.#pendingBatches = [];
    this.#bufferedResults = [];
    for (const pending of pendingBatches) {
      void pending.promise.catch(() => {
        // Prevent an unhandled rejection if the prefetch completes after the cursor has been ended.
      });
    }
    await this.#cursor.end();
  }

  async #consumeNextPendingBatch(): Promise<PendingBatchResult<MessageType>> {
    const pendingBatch = this.#pendingBatches.shift();
    if (pendingBatch == undefined) {
      return { status: "none" };
    }

    const batch = await pendingBatch.promise;
    if (batch == undefined) {
      this.#cursorExhausted = true;
      return { durationMs: pendingBatch.durationMs, status: "done" };
    }
    if (batch.length === 0) {
      return { durationMs: pendingBatch.durationMs, status: "empty" };
    }

    return { batch, durationMs: pendingBatch.durationMs, status: "data" };
  }

  #bufferPendingBatch(pendingBatch: PendingBatchResult<MessageType>): void {
    if (pendingBatch.status === "data") {
      this.#bufferedResults.push(...pendingBatch.batch);
    }
  }

  async #shiftBufferedResult(): Promise<{
    hasBufferedResult: boolean;
    result: IteratorResult<MessageType> | undefined;
  }> {
    if (this.#bufferedResults.length > 0) {
      return { hasBufferedResult: true, result: this.#bufferedResults.shift() };
    }

    while (this.#pendingBatches.length > 0) {
      const pendingBatch = await this.#consumeNextPendingBatch();
      this.#bufferPendingBatch(pendingBatch);
      if (this.#bufferedResults.length > 0) {
        return { hasBufferedResult: true, result: this.#bufferedResults.shift() };
      }
      if (pendingBatch.status === "done") {
        return { hasBufferedResult: true, result: undefined };
      }
    }

    return { hasBufferedResult: false, result: undefined };
  }

  async #readBatchFromBufferedResults(durationMs: number): Promise<{
    batch: IteratorResult<MessageType>[] | undefined;
    exhausted: boolean;
  }> {
    const firstResult =
      this.#bufferedResults.shift() ?? (await this.#shiftNextFromPendingOrCursor());
    if (firstResult == undefined) {
      return { batch: undefined, exhausted: true };
    }

    const batch: IteratorResult<MessageType>[] = [firstResult];
    if (firstResult.type === "problem") {
      return { batch, exhausted: false };
    }

    const cutoffTime =
      firstResult.type === "stamp"
        ? addTime(firstResult.stamp, { sec: 0, nsec: durationMs * 1e6 })
        : addTime(firstResult.msgEvent.receiveTime, { sec: 0, nsec: durationMs * 1e6 });

    for (;;) {
      const result = this.#bufferedResults.shift() ?? (await this.#shiftNextFromPendingOrCursor());
      if (result == undefined) {
        return { batch, exhausted: true };
      }

      batch.push(result);
      if (this.#isBatchBoundary(result, cutoffTime)) {
        return { batch, exhausted: false };
      }
    }
  }

  async #shiftNextFromPendingOrCursor(): Promise<IteratorResult<MessageType> | undefined> {
    while (this.#pendingBatches.length > 0) {
      const pendingBatch = await this.#consumeNextPendingBatch();
      this.#bufferPendingBatch(pendingBatch);
      if (this.#bufferedResults.length > 0) {
        return this.#bufferedResults.shift();
      }
      if (pendingBatch.status === "done") {
        return undefined;
      }
    }
    return await this.#cursor.next();
  }

  #topUpPrefetch(durationMs: number): void {
    const targetDepth = this.#targetPrefetchDepth();
    while (this.#pendingBatches.length < targetDepth && !this.#cursorExhausted) {
      const promise = this.#cursor.nextBatch(durationMs);
      this.#pendingBatches.push({ durationMs, promise });
      void promise.catch(() => {
        // The next read will observe this error. This catch only prevents an unhandled rejection if
        // the caller ends the cursor before consuming the prefetched batch.
      });
    }
  }

  #isBatchBoundary(result: IteratorResult<MessageType>, cutoffTime: Time): boolean {
    if (result.type === "problem") {
      return true;
    }
    if (result.type === "stamp") {
      return compare(result.stamp, cutoffTime) > 0;
    }
    return compare(result.msgEvent.receiveTime, cutoffTime) > 0;
  }

  #isReadUntilBoundary(result: IteratorResult<MessageType>, end: Time): boolean {
    if (result.type === "stamp") {
      return compare(result.stamp, end) >= 0;
    }
    if (result.type === "message-event") {
      return compare(result.msgEvent.receiveTime, end) > 0;
    }
    return false;
  }
}
