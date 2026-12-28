// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";

import { abortSignalTransferHandler } from "@foxglove/comlink-transfer-handlers";
import { ComlinkWrap } from "@foxglove/den/worker";
import { Immutable, MessageEvent, Time } from "@foxglove/studio";

import type { OmittedTopicRange } from "./ComlinkTransferIteratorCursor";
import type {
  GetBackfillMessagesArgs,
  IMessageCursor,
  IteratorResult,
  MessageIteratorArgs,
  IterableSourceInitializeArgs,
  ISerializedIterableSource,
  Initalization,
} from "./IIterableSource";
import { PrefetchingMessageCursor } from "./PrefetchingMessageCursor";
import type { WorkerSerializedIterableSourceWorker } from "./WorkerSerializedIterableSourceWorker";
import { computeWorkerCursorBatchDurationMs } from "./workerCursorBatchDuration";

Comlink.transferHandlers.set("abortsignal", abortSignalTransferHandler);

type ConstructorArgs = {
  initWorker: () => Worker;
  initArgs: IterableSourceInitializeArgs;
};

export class WorkerSerializedIterableSource implements ISerializedIterableSource {
  readonly #args: ConstructorArgs;

  #sourceWorkerRemote?: Comlink.Remote<WorkerSerializedIterableSourceWorker>;
  #disposeRemote?: () => void;
  #playbackSpeed = 1.0;
  #pendingOmittedTopicRanges: OmittedTopicRange[] = [];
  public readonly sourceType = "serialized";

  public constructor(args: ConstructorArgs) {
    this.#args = args;
  }

  public setPlaybackSpeed(speed: number): void {
    this.#playbackSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1.0;
    const remote: Partial<Comlink.Remote<WorkerSerializedIterableSourceWorker>> | undefined =
      this.#sourceWorkerRemote;
    if (typeof remote?.setPlaybackSpeed === "function") {
      void Promise.resolve(remote.setPlaybackSpeed(this.#playbackSpeed)).catch(() => {});
    }
  }

  public consumeOmittedTopicRanges(): OmittedTopicRange[] {
    if (this.#pendingOmittedTopicRanges.length === 0) {
      return [];
    }
    const drained = this.#pendingOmittedTopicRanges;
    this.#pendingOmittedTopicRanges = [];
    return drained;
  }

  public async initialize(): Promise<Initalization> {
    this.#disposeRemote?.();

    // Note: this launches the worker.
    const worker = this.#args.initWorker();

    const { remote: initializeWorker, dispose } =
      ComlinkWrap<
        (args: IterableSourceInitializeArgs) => Comlink.Remote<WorkerSerializedIterableSourceWorker>
      >(worker);

    this.#disposeRemote = dispose;
    this.#sourceWorkerRemote = await initializeWorker(this.#args.initArgs);
    const initResult = await this.#sourceWorkerRemote.initialize();
    const remoteWithSpeed: Partial<Comlink.Remote<WorkerSerializedIterableSourceWorker>> =
      this.#sourceWorkerRemote;
    if (this.#playbackSpeed !== 1.0 && typeof remoteWithSpeed.setPlaybackSpeed === "function") {
      void Promise.resolve(remoteWithSpeed.setPlaybackSpeed(this.#playbackSpeed)).catch(() => {});
    }
    return initResult;
  }

  public async *messageIterator(
    args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
    if (this.#sourceWorkerRemote == undefined) {
      throw new Error(`WorkerIterableSource is not initialized`);
    }

    const { abortSignal, ...rest } = args;
    const cursorAbortController = new AbortController();
    const abortCursor = () => {
      cursorAbortController.abort();
    };
    if (abortSignal?.aborted === true) {
      abortCursor();
    } else {
      abortSignal?.addEventListener("abort", abortCursor, { once: true });
    }
    const cursor = new PrefetchingMessageCursor(
      this.getMessageCursor({ ...rest, abort: cursorAbortController.signal }),
      { prefetchDepth: () => (this.#playbackSpeed > 1 ? 2 : 1) },
    );
    try {
      for (;;) {
        const batchDurationMs = computeWorkerCursorBatchDurationMs(this.#playbackSpeed);
        const results = await cursor.nextBatch(batchDurationMs);
        if (!results || results.length === 0) {
          break;
        }
        yield* results;
      }
    } finally {
      abortSignal?.removeEventListener("abort", abortCursor);
      abortCursor();
      await cursor.end();
    }
  }

  public async getBackfillMessages(
    args: GetBackfillMessagesArgs,
  ): Promise<MessageEvent<Uint8Array>[]> {
    if (this.#sourceWorkerRemote == undefined) {
      throw new Error(`WorkerIterableSource is not initialized`);
    }

    // An AbortSignal is not clonable, so we remove it from the args and send it as a separate argumet
    // to our worker getBackfillMessages call. Our installed Comlink handler for AbortSignal handles
    // making the abort signal available within the worker.
    const { abortSignal, ...rest } = args;
    return await this.#sourceWorkerRemote.getBackfillMessages(rest, abortSignal);
  }

  public getMessageCursor(
    args: Immutable<MessageIteratorArgs & { abort?: AbortSignal }>,
  ): IMessageCursor<Uint8Array> {
    if (this.#sourceWorkerRemote == undefined) {
      throw new Error(`WorkerIterableSource is not initialized`);
    }

    // An AbortSignal is not clonable, so we remove it from the args and send it as a separate argument
    // to our worker getMessageCursor call. Our installed Comlink handler for AbortSignal handles
    // making the abort signal available within the worker.
    const { abort, abortSignal, ...rest } = args;
    const messageCursorPromise = this.#sourceWorkerRemote.getMessageCursor(
      rest,
      abort ?? abortSignal,
    );

    const recordOmittedRanges = (ranges: readonly OmittedTopicRange[]) => {
      for (const range of ranges) {
        this.#pendingOmittedTopicRanges.push(range);
      }
    };

    const cursor: IMessageCursor<Uint8Array> = {
      async next() {
        const messageCursor = await messageCursorPromise;
        return await messageCursor.next();
      },

      async nextBatch(durationMs: number) {
        const messageCursor = await messageCursorPromise;
        const maybeEnvelopeCursor: Partial<typeof messageCursor> = messageCursor;
        if (typeof maybeEnvelopeCursor.nextBatchWithOmittedRanges === "function") {
          const envelope = await maybeEnvelopeCursor.nextBatchWithOmittedRanges(durationMs);
          if (envelope == undefined) {
            return undefined;
          }
          if (envelope.omittedTopicRanges != undefined && envelope.omittedTopicRanges.length > 0) {
            recordOmittedRanges(envelope.omittedTopicRanges);
          }
          return envelope.results;
        }
        return await messageCursor.nextBatch(durationMs);
      },

      async readUntil(end: Time) {
        const messageCursor = await messageCursorPromise;
        return await messageCursor.readUntil(end);
      },

      async end() {
        const messageCursor = await messageCursorPromise;
        try {
          await messageCursor.end();
        } finally {
          messageCursor[Comlink.releaseProxy]();
        }
      },
    };

    return cursor;
  }

  public async terminate(): Promise<void> {
    this.#disposeRemote?.();
    // shouldn't normally have to do this, but if `initialize` is called after again we don't want
    // to reuse the old remote
    this.#disposeRemote = undefined;
    this.#sourceWorkerRemote = undefined;
    this.#pendingOmittedTopicRanges = [];
  }
}
