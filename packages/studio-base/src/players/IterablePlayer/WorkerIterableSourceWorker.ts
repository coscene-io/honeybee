// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";

import { abortSignalTransferHandler } from "@foxglove/comlink-transfer-handlers";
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

function isDedicatedWorkerContext(): boolean {
  return (
    typeof WorkerGlobalScope !== "undefined" &&
    typeof self !== "undefined" &&
    self instanceof WorkerGlobalScope
  );
}

/**
 * Collect sole-owned, deduplicated ArrayBuffers from deserialized MessageEvents (e.g., DataPlatform
 * CompressedVideo / CompressedImage Uint8Array payloads) so Comlink transfers them zero-copy instead
 * of structured-cloning multi-MB frames across the worker boundary.
 *
 * Strictly checks `byteOffset === 0 && byteLength === buffer.byteLength` so shared slab buffers
 * (which could be aliased by multiple messages or retained internally) are NEVER detached.
 */
function collectTransferableArrayBuffers(events: readonly MessageEvent[]): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  for (const event of events) {
    const msg = event.message;
    if (msg instanceof Uint8Array) {
      if (
        msg.byteOffset === 0 &&
        msg.byteLength === msg.buffer.byteLength &&
        msg.buffer instanceof ArrayBuffer
      ) {
        seen.add(msg.buffer);
      }
      continue;
    }
    if (msg != undefined && typeof msg === "object" && "data" in msg) {
      const data = (msg as { data?: unknown }).data;
      if (
        data instanceof Uint8Array &&
        data.byteOffset === 0 &&
        data.byteLength === data.buffer.byteLength &&
        data.buffer instanceof ArrayBuffer
      ) {
        seen.add(data.buffer);
      }
    }
  }
  return seen.size > 0 ? Array.from(seen) : [];
}

function collectTransferablesFromResults(results: readonly IteratorResult[]): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  for (const iterResult of results) {
    if (iterResult.type !== "message-event") {
      continue;
    }
    const msg = iterResult.msgEvent.message;
    if (msg instanceof Uint8Array) {
      if (
        msg.byteOffset === 0 &&
        msg.byteLength === msg.buffer.byteLength &&
        msg.buffer instanceof ArrayBuffer
      ) {
        seen.add(msg.buffer);
      }
      continue;
    }
    if (msg != undefined && typeof msg === "object" && "data" in msg) {
      const data = (msg as { data?: unknown }).data;
      if (
        data instanceof Uint8Array &&
        data.byteOffset === 0 &&
        data.byteLength === data.buffer.byteLength &&
        data.buffer instanceof ArrayBuffer
      ) {
        seen.add(data.buffer);
      }
    }
  }
  return seen.size > 0 ? Array.from(seen) : [];
}

class SafeComlinkTransferCursor implements IMessageCursor {
  readonly #cursor: IMessageCursor;

  public constructor(cursor: IMessageCursor) {
    this.#cursor = cursor;
  }

  public async next(): ReturnType<IMessageCursor["next"]> {
    const next = await this.#cursor.next();
    if (next == undefined) {
      return next;
    }
    const transferables = collectTransferablesFromResults([next]);
    return transferables.length > 0 ? Comlink.transfer(next, transferables) : next;
  }

  public async nextBatch(durationMs: number): Promise<IteratorResult[] | undefined> {
    const batch = await this.#cursor.nextBatch(durationMs);
    if (batch == undefined) {
      return batch;
    }
    const transferables = collectTransferablesFromResults(batch);
    return transferables.length > 0 ? Comlink.transfer(batch, transferables) : batch;
  }

  public async readUntil(end: Time): ReturnType<IMessageCursor["readUntil"]> {
    const results = await this.#cursor.readUntil(end);
    if (results == undefined) {
      return results;
    }
    const transferables = collectTransferablesFromResults(results);
    return transferables.length > 0 ? Comlink.transfer(results, transferables) : results;
  }

  public async end(): ReturnType<IMessageCursor["end"]> {
    await this.#cursor.end();
  }
}

export class WorkerIterableSourceWorker implements IIterableSource {
  protected _source: IIterableSource;

  public constructor(source: IIterableSource) {
    this._source = source;
  }

  public async initialize(): Promise<Initalization> {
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
      const transferables = collectTransferableArrayBuffers(messages);
      if (transferables.length > 0) {
        return Comlink.transfer(messages, transferables);
      }
    }
    return messages;
  }

  public getMessageCursor(
    args: Omit<Immutable<MessageIteratorArgs>, "abortSignal">,
    abort?: AbortSignal,
  ): IMessageCursor & Comlink.ProxyMarked {
    const iter = this._source.messageIterator({ ...args, abortSignal: abort });
    const baseCursor = new IteratorCursor(iter, abort);
    const cursor = isDedicatedWorkerContext()
      ? new SafeComlinkTransferCursor(baseCursor)
      : baseCursor;
    return Comlink.proxy(cursor);
  }

  public async terminate(): Promise<void> {
    await this._source.terminate?.();
  }
}

Comlink.transferHandlers.set("abortsignal", abortSignalTransferHandler);
