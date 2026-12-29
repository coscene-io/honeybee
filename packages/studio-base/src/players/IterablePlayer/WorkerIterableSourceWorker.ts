// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";

import { abortSignalTransferHandler } from "@foxglove/comlink-transfer-handlers";
import { add as addTime, compare } from "@foxglove/rostime";
import { Immutable, MessageEvent, Time } from "@foxglove/studio";

import type {
  GetBackfillMessagesArgs,
  IIterableSource,
  IMessageCursor,
  Initalization,
  IteratorResult,
  MessageIteratorArgs,
} from "./IIterableSource";
import { IteratorCursor } from "./IteratorCursor";
import {
  type PreScannedNalMeta,
  scanDeserializedMessageEventNal,
  WORKER_CURSOR_MAX_BATCH_BYTES,
} from "./workerCursorBatchDuration";

const TIME_ZERO = Object.freeze({ sec: 0, nsec: 0 });

export type ComlinkBatchWithNalMeta<MessageType = unknown> = {
  results: IteratorResult<MessageType>[];
  nalScanMeta?: (PreScannedNalMeta | undefined)[];
  done?: boolean;
};

export type ComlinkNextWithNalMeta<MessageType = unknown> = {
  result: IteratorResult<MessageType> | undefined;
  nalScanMeta?: PreScannedNalMeta;
  done?: boolean;
};

export type ComlinkBackfillWithNalMeta<MessageType = unknown> = {
  events: MessageEvent<MessageType>[];
  nalScanMeta?: (PreScannedNalMeta | undefined)[];
};

function buildResultsNalScanMeta(
  results: readonly IteratorResult[],
  hevcPpsMapByTopic: Map<string, Map<number, number>>,
): (PreScannedNalMeta | undefined)[] | undefined {
  let metaList: (PreScannedNalMeta | undefined)[] | undefined;
  for (let i = 0; i < results.length; i++) {
    const item = results[i]!;
    if (item.type !== "message-event") {
      continue;
    }
    const meta = scanDeserializedMessageEventNal(item.msgEvent, hevcPpsMapByTopic);
    if (meta != undefined) {
      metaList ??= new Array<PreScannedNalMeta | undefined>(results.length);
      metaList[i] = meta;
    }
  }
  return metaList;
}

function buildEventsNalScanMeta(
  events: readonly MessageEvent[],
  hevcPpsMapByTopic: Map<string, Map<number, number>>,
): (PreScannedNalMeta | undefined)[] | undefined {
  let metaList: (PreScannedNalMeta | undefined)[] | undefined;
  for (let i = 0; i < events.length; i++) {
    const meta = scanDeserializedMessageEventNal(events[i]!, hevcPpsMapByTopic);
    if (meta != undefined) {
      metaList ??= new Array<PreScannedNalMeta | undefined>(events.length);
      metaList[i] = meta;
    }
  }
  return metaList;
}

function isDedicatedWorkerContext(): boolean {
  return (
    typeof WorkerGlobalScope !== "undefined" &&
    typeof self !== "undefined" &&
    self instanceof WorkerGlobalScope
  );
}

type PackEntry = {
  index: number;
  kind: "direct" | "data";
  view: Uint8Array;
};

function isSoleOwnedArrayBufferView(view: Uint8Array): boolean {
  return (
    view.byteOffset === 0 &&
    view.byteLength === view.buffer.byteLength &&
    view.buffer instanceof ArrayBuffer
  );
}

function extractBinaryView(
  msg: unknown,
): { kind: "direct" | "data"; view: Uint8Array } | undefined {
  if (msg instanceof Uint8Array) {
    return msg.byteLength > 0 ? { kind: "direct", view: msg } : undefined;
  }
  if (msg != undefined && typeof msg === "object" && "data" in msg) {
    const data = (msg as { data?: unknown }).data;
    if (data instanceof Uint8Array && data.byteLength > 0) {
      return { kind: "data", view: data };
    }
  }
  return undefined;
}

/**
 * Prepare deserialized MessageEvents for zero-copy Comlink transfer across the worker boundary:
 * - Sole-owned, non-aliased `Uint8Array` backing `ArrayBuffer`s transfer directly with 0 copies.
 * - Subarray views (`byteOffset > 0 || byteLength < buffer.byteLength`, which Protobuf, ROS1, and
 *   ROS2 CDR decoders always produce from shared chunk buffers) or duplicate buffer aliases are
 *   packed into a SINGLE contiguous transferable `ArrayBuffer` slab so 100% of frame bytes cross
 *   `postMessage` zero-copy without detaching or corrupting worker-cached chunk slabs.
 */
export function prepareTransferableEvents<T extends MessageEvent>(
  events: readonly T[],
): { events: T[]; transferables: Transferable[] } {
  const soleBuffers = new Set<ArrayBuffer>();
  const toPack: PackEntry[] = [];
  let totalPackBytes = 0;

  for (let i = 0; i < events.length; i++) {
    const extracted = extractBinaryView(events[i]!.message);
    if (!extracted) {
      continue;
    }
    const { kind, view } = extracted;
    if (isSoleOwnedArrayBufferView(view) && !soleBuffers.has(view.buffer as ArrayBuffer)) {
      soleBuffers.add(view.buffer as ArrayBuffer);
    } else {
      toPack.push({ index: i, kind, view });
      totalPackBytes += view.byteLength;
    }
  }

  if (totalPackBytes === 0) {
    return {
      events: events as T[],
      transferables: soleBuffers.size > 0 ? Array.from(soleBuffers) : [],
    };
  }

  const packSlab = new Uint8Array(totalPackBytes);
  const outEvents = events.slice();
  let cursor = 0;
  for (const entry of toPack) {
    const len = entry.view.byteLength;
    packSlab.set(entry.view, cursor);
    const packedView = packSlab.subarray(cursor, cursor + len);
    cursor += len;
    const orig = outEvents[entry.index]!;
    if (entry.kind === "direct") {
      outEvents[entry.index] = {
        ...orig,
        message: packedView,
      };
    } else {
      const origMsg = orig.message as Record<string, unknown>;
      outEvents[entry.index] = {
        ...orig,
        message: {
          ...origMsg,
          data: packedView,
        },
      };
    }
  }

  const transferables: Transferable[] = Array.from(soleBuffers);
  transferables.push(packSlab.buffer);
  return { events: outEvents, transferables };
}

/**
 * Prepare IteratorResults for zero-copy Comlink transfer (both sole-owned buffers and packed
 * shared-slab Protobuf/CDR `Uint8Array` views).
 */
export function prepareTransferableResults<T extends IteratorResult>(
  results: readonly T[],
): { results: T[]; transferables: Transferable[] } {
  const soleBuffers = new Set<ArrayBuffer>();
  const toPack: PackEntry[] = [];
  let totalPackBytes = 0;

  for (let i = 0; i < results.length; i++) {
    const iterResult = results[i]!;
    if (iterResult.type !== "message-event") {
      continue;
    }
    const extracted = extractBinaryView(iterResult.msgEvent.message);
    if (!extracted) {
      continue;
    }
    const { kind, view } = extracted;
    if (isSoleOwnedArrayBufferView(view) && !soleBuffers.has(view.buffer as ArrayBuffer)) {
      soleBuffers.add(view.buffer as ArrayBuffer);
    } else {
      toPack.push({ index: i, kind, view });
      totalPackBytes += view.byteLength;
    }
  }

  if (totalPackBytes === 0) {
    return {
      results: results as T[],
      transferables: soleBuffers.size > 0 ? Array.from(soleBuffers) : [],
    };
  }

  const packSlab = new Uint8Array(totalPackBytes);
  const outResults = results.slice();
  let cursor = 0;
  for (const entry of toPack) {
    const len = entry.view.byteLength;
    packSlab.set(entry.view, cursor);
    const packedView = packSlab.subarray(cursor, cursor + len);
    cursor += len;
    const origResult = outResults[entry.index] as Extract<T, { type: "message-event" }>;
    if (entry.kind === "direct") {
      outResults[entry.index] = {
        ...origResult,
        msgEvent: {
          ...origResult.msgEvent,
          message: packedView,
        },
      };
    } else {
      const origMsg = origResult.msgEvent.message as Record<string, unknown>;
      outResults[entry.index] = {
        ...origResult,
        msgEvent: {
          ...origResult.msgEvent,
          message: {
            ...origMsg,
            data: packedView,
          },
        },
      };
    }
  }

  const transferables: Transferable[] = Array.from(soleBuffers);
  transferables.push(packSlab.buffer);
  return { results: outResults, transferables };
}

function estimateResultPayloadBytes(result: IteratorResult): number {
  if (result.type !== "message-event") {
    return 0;
  }
  const extracted = extractBinaryView(result.msgEvent.message);
  if (extracted != undefined) {
    return extracted.view.byteLength;
  }
  return Number.isFinite(result.msgEvent.sizeInBytes) && result.msgEvent.sizeInBytes > 0
    ? result.msgEvent.sizeInBytes
    : 0;
}

export class SafeComlinkTransferCursor implements IMessageCursor {
  readonly #cursor: IMessageCursor;
  readonly #maxBatchBytes: number;
  readonly #hevcPpsMapByTopic: Map<string, Map<number, number>>;
  readonly #enableTransfer: boolean;
  #readQueue: Promise<unknown> = Promise.resolve();
  #ended = false;

  public constructor(
    cursor: IMessageCursor,
    maxBatchBytes = WORKER_CURSOR_MAX_BATCH_BYTES,
    hevcPpsMapByTopic = new Map<string, Map<number, number>>(),
    // eslint-disable-next-line @coscene-io/no-boolean-parameters
    enableTransfer = true,
  ) {
    this.#cursor = cursor;
    this.#maxBatchBytes = maxBatchBytes;
    this.#hevcPpsMapByTopic = hevcPpsMapByTopic;
    this.#enableTransfer = enableTransfer;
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

  public async next(): ReturnType<IMessageCursor["next"]> {
    return await this.#enqueueRead(async () => {
      const next = await this.#cursor.next();
      if (next == undefined) {
        return next;
      }
      if (!this.#enableTransfer) {
        return next;
      }
      const prepared = prepareTransferableResults([next]);
      const item = prepared.results[0]!;
      return prepared.transferables.length > 0
        ? Comlink.transfer(item, prepared.transferables)
        : item;
    });
  }

  public async nextWithMeta(): Promise<ComlinkNextWithNalMeta | undefined> {
    return await this.#enqueueRead(async () => {
      const next = await this.#cursor.next();
      if (next == undefined) {
        return undefined;
      }
      const nalScanMeta =
        next.type === "message-event"
          ? scanDeserializedMessageEventNal(next.msgEvent, this.#hevcPpsMapByTopic)
          : undefined;
      if (!this.#enableTransfer) {
        return nalScanMeta != undefined ? { result: next, nalScanMeta } : { result: next };
      }
      const prepared = prepareTransferableResults([next]);
      const item = prepared.results[0]!;
      const envelope: ComlinkNextWithNalMeta =
        nalScanMeta != undefined ? { result: item, nalScanMeta } : { result: item };
      return prepared.transferables.length > 0
        ? Comlink.transfer(envelope, prepared.transferables)
        : envelope;
    });
  }

  public async nextBatch(durationMs: number): Promise<IteratorResult[] | undefined> {
    return await this.#enqueueRead(async () => {
      const batch =
        this.#maxBatchBytes > 0
          ? await this.#collectByteBoundedBatch(durationMs)
          : await this.#cursor.nextBatch(durationMs);
      if (batch == undefined) {
        return batch;
      }
      if (!this.#enableTransfer) {
        return batch;
      }
      const prepared = prepareTransferableResults(batch);
      return prepared.transferables.length > 0
        ? Comlink.transfer(prepared.results, prepared.transferables)
        : prepared.results;
    });
  }

  public async nextBatchWithMeta(durationMs: number): Promise<ComlinkBatchWithNalMeta | undefined> {
    return await this.#enqueueRead(async () => {
      const batch =
        this.#maxBatchBytes > 0
          ? await this.#collectByteBoundedBatch(durationMs)
          : await this.#cursor.nextBatch(durationMs);
      if (batch == undefined) {
        return undefined;
      }
      const nalScanMeta = buildResultsNalScanMeta(batch, this.#hevcPpsMapByTopic);
      if (!this.#enableTransfer) {
        return nalScanMeta != undefined ? { results: batch, nalScanMeta } : { results: batch };
      }
      const prepared = prepareTransferableResults(batch);
      const envelope: ComlinkBatchWithNalMeta =
        nalScanMeta != undefined
          ? { results: prepared.results, nalScanMeta }
          : { results: prepared.results };
      return prepared.transferables.length > 0
        ? Comlink.transfer(envelope, prepared.transferables)
        : envelope;
    });
  }

  public async readUntil(end: Time): ReturnType<IMessageCursor["readUntil"]> {
    return await this.#enqueueRead(async () => {
      const results = await this.#cursor.readUntil(end);
      if (results == undefined) {
        return results;
      }
      if (!this.#enableTransfer) {
        return results;
      }
      const prepared = prepareTransferableResults(results);
      return prepared.transferables.length > 0
        ? Comlink.transfer(prepared.results, prepared.transferables)
        : prepared.results;
    });
  }

  public async end(): ReturnType<IMessageCursor["end"]> {
    this.#ended = true;
    await this.#cursor.end();
  }

  #isEnded(): boolean {
    return this.#ended;
  }

  async #collectByteBoundedBatch(durationMs: number): Promise<IteratorResult[] | undefined> {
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

    const results: IteratorResult[] = [firstResult];
    let batchBytes = estimateResultPayloadBytes(firstResult);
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
      batchBytes += estimateResultPayloadBytes(result);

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

export class WorkerIterableSourceWorker implements IIterableSource {
  protected _source: IIterableSource;
  readonly #hevcPpsMapByTopic = new Map<string, Map<number, number>>();

  public constructor(source: IIterableSource) {
    this._source = source;
  }

  public async initialize(): Promise<Initalization> {
    this.#hevcPpsMapByTopic.clear();
    return await this._source.initialize();
  }

  public messageIterator(
    args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult>> & Comlink.ProxyMarked {
    return Comlink.proxy(this._source.messageIterator(args));
  }

  public async getBackfillMessages(
    args: Omit<GetBackfillMessagesArgs, "abortSignal">,
    // abortSignal is a separate argument so it can be proxied by comlink since AbortSignal is not
    // clonable (and needs to signal across the worker boundary)
    abortSignal?: AbortSignal,
  ): Promise<MessageEvent[]> {
    const messages = await this._source.getBackfillMessages({
      ...args,
      abortSignal,
    });
    if (isDedicatedWorkerContext()) {
      const prepared = prepareTransferableEvents(messages);
      if (prepared.transferables.length > 0) {
        return Comlink.transfer(prepared.events, prepared.transferables);
      }
      return prepared.events;
    }
    return messages;
  }

  public async getBackfillMessagesWithMeta(
    args: Omit<GetBackfillMessagesArgs, "abortSignal">,
    abortSignal?: AbortSignal,
  ): Promise<ComlinkBackfillWithNalMeta> {
    const messages = await this._source.getBackfillMessages({
      ...args,
      abortSignal,
    });
    const nalScanMeta = buildEventsNalScanMeta(messages, this.#hevcPpsMapByTopic);
    if (isDedicatedWorkerContext()) {
      const prepared = prepareTransferableEvents(messages);
      const envelope: ComlinkBackfillWithNalMeta =
        nalScanMeta != undefined
          ? { events: prepared.events, nalScanMeta }
          : { events: prepared.events };
      if (prepared.transferables.length > 0) {
        return Comlink.transfer(envelope, prepared.transferables);
      }
      return envelope;
    }
    return nalScanMeta != undefined ? { events: messages, nalScanMeta } : { events: messages };
  }

  public getMessageCursor(
    args: Omit<Immutable<MessageIteratorArgs>, "abortSignal">,
    abort?: AbortSignal,
  ): SafeComlinkTransferCursor & Comlink.ProxyMarked {
    const iter = this._source.messageIterator({ ...args, abortSignal: abort });
    const baseCursor = new IteratorCursor(iter, abort);
    // Always wrap in SafeComlinkTransferCursor so Comlink proxies always expose nextWithMeta /
    // nextBatchWithMeta (typeof comlinkProxy.anyProp === "function" even outside DedicatedWorker),
    // while gating Comlink.transfer strictly on isDedicatedWorkerContext() to prevent leaks.
    const cursor = new SafeComlinkTransferCursor(
      baseCursor,
      undefined,
      this.#hevcPpsMapByTopic,
      isDedicatedWorkerContext(),
    );
    return Comlink.proxy(cursor);
  }

  public async terminate(): Promise<void> {
    this.#hevcPpsMapByTopic.clear();
    await this._source.terminate?.();
  }
}

Comlink.transferHandlers.set("abortsignal", abortSignalTransferHandler);
