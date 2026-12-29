// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";
import race from "race-as-promised";

import { abortSignalTransferHandler } from "@foxglove/comlink-transfer-handlers";
import { ComlinkWrap } from "@foxglove/den/worker";
import { Immutable, MessageEvent, Time } from "@foxglove/studio";

import type {
  GetBackfillMessagesArgs,
  IMessageCursor,
  Initalization,
  IteratorResult,
  MessageIteratorArgs,
  IterableSourceInitializeArgs,
  IDeserializedIterableSource,
} from "./IIterableSource";
import { PrefetchingMessageCursor } from "./PrefetchingMessageCursor";
import type {
  SafeComlinkTransferCursor,
  WorkerIterableSourceWorker,
} from "./WorkerIterableSourceWorker";
import { attachNalScanMeta, computeWorkerCursorBatchDurationMs } from "./workerCursorBatchDuration";

Comlink.transferHandlers.set("abortsignal", abortSignalTransferHandler);

const PREINITIALIZE_TIMEOUT_MS = 15_000;

type WorkerInitCallbacks = Record<string, (...args: never[]) => unknown>;

type ConstructorArgs = {
  initWorker: () => Worker;
  initArgs: IterableSourceInitializeArgs;
  initCallbacks?: WorkerInitCallbacks;
};

export class WorkerIterableSource implements IDeserializedIterableSource {
  readonly #args: ConstructorArgs;

  #sourceWorkerRemote?: Comlink.Remote<WorkerIterableSourceWorker>;
  #disposeRemote?: () => void;
  #lifecycleGeneration = 0;
  #preinitialized?: Promise<Initalization>;
  #playbackSpeed = 1.0;

  public readonly sourceType = "deserialized";

  public constructor(args: ConstructorArgs) {
    this.#args = args;
  }

  public setPlaybackSpeed(speed: number): void {
    this.#playbackSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1.0;
  }

  public async initialize(): Promise<Initalization> {
    return await (this.#preinitialized ?? this.#initialize());
  }

  /** Initialize the worker now and reuse that exact source when its player installs a listener. */
  public async preinitialize(timeoutMs = PREINITIALIZE_TIMEOUT_MS): Promise<Initalization> {
    this.#preinitialized ??= this.#initialize(timeoutMs);
    return await this.#preinitialized;
  }

  async #initialize(timeoutMs?: number): Promise<Initalization> {
    const lifecycleGeneration = ++this.#lifecycleGeneration;
    this.#disposeRemote?.();
    this.#disposeRemote = undefined;
    this.#sourceWorkerRemote = undefined;

    // Note: this launches the worker.
    const worker = this.#args.initWorker();

    const { remote: initializeWorker, dispose } =
      ComlinkWrap<
        (
          args: IterableSourceInitializeArgs,
          callbacks?: Comlink.Remote<WorkerInitCallbacks>,
        ) => Comlink.Remote<WorkerIterableSourceWorker>
      >(worker);

    this.#disposeRemote = dispose;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const initializing = (async () => {
        const sourceWorkerRemote =
          this.#args.initCallbacks != undefined
            ? await initializeWorker(
                this.#args.initArgs,
                Comlink.proxy(
                  this.#args.initCallbacks,
                ) as unknown as Comlink.Remote<WorkerInitCallbacks>,
              )
            : await initializeWorker(this.#args.initArgs);
        if (lifecycleGeneration !== this.#lifecycleGeneration || this.#disposeRemote !== dispose) {
          throw new Error("WorkerIterableSource initialization was cancelled");
        }

        this.#sourceWorkerRemote = sourceWorkerRemote;
        const result = await sourceWorkerRemote.initialize();
        if (lifecycleGeneration !== this.#lifecycleGeneration || this.#disposeRemote !== dispose) {
          throw new Error("WorkerIterableSource initialization was cancelled");
        }
        return result;
      })();
      if (timeoutMs == undefined) {
        return await initializing;
      }
      return await race([
        initializing,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            reject(new Error("Timed out preinitializing worker source"));
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      if (lifecycleGeneration === this.#lifecycleGeneration && this.#disposeRemote === dispose) {
        this.#disposeRemote = undefined;
        this.#sourceWorkerRemote = undefined;
        // A stalled worker may also ignore remote terminate(), so dispose it directly.
        dispose();
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  public async *messageIterator(
    args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult>> {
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
        // Scale worker cursor batch duration dynamically with playback speed (100ms at <=1x up to
        // 1000ms at high speed, byte-capped at 1 MiB in the worker) paired with bounded
        // prefetching (<=2 MiB in-flight at >1x, <=1 MiB at 1x) to amortize Comlink RPC overhead.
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

  public async getBackfillMessages(args: GetBackfillMessagesArgs): Promise<MessageEvent[]> {
    if (this.#sourceWorkerRemote == undefined) {
      throw new Error(`WorkerIterableSource is not initialized`);
    }

    // An AbortSignal is not clonable, so we remove it from the args and send it as a separate argumet
    // to our worker getBackfillMessages call. Our installed Comlink handler for AbortSignal handles
    // making the abort signal available within the worker.
    const { abortSignal, ...rest } = args;
    const remoteWithMeta: Partial<Comlink.Remote<WorkerIterableSourceWorker>> =
      this.#sourceWorkerRemote;
    if (typeof remoteWithMeta.getBackfillMessagesWithMeta === "function") {
      const envelope = await remoteWithMeta.getBackfillMessagesWithMeta(rest, abortSignal);
      if (envelope.nalScanMeta != undefined) {
        for (let i = 0; i < envelope.events.length; i++) {
          const meta = envelope.nalScanMeta[i];
          if (meta != undefined) {
            attachNalScanMeta(envelope.events[i]!, meta);
          }
        }
      }
      return envelope.events;
    }
    return await this.#sourceWorkerRemote.getBackfillMessages(rest, abortSignal);
  }

  public getMessageCursor(
    args: Immutable<MessageIteratorArgs & { abort?: AbortSignal }>,
  ): IMessageCursor {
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

    const cursor: IMessageCursor = {
      async next() {
        const messageCursor = await messageCursorPromise;
        const maybeMetaCursor = messageCursor as unknown as Partial<SafeComlinkTransferCursor>;
        if (typeof maybeMetaCursor.nextWithMeta === "function") {
          const envelope = await maybeMetaCursor.nextWithMeta();
          if (envelope == undefined || envelope.done === true) {
            return undefined;
          }
          if (envelope.result?.type === "message-event" && envelope.nalScanMeta != undefined) {
            attachNalScanMeta(envelope.result.msgEvent, envelope.nalScanMeta);
          }
          return envelope.result;
        }
        return await messageCursor.next();
      },

      async nextBatch(durationMs: number) {
        const messageCursor = await messageCursorPromise;
        const maybeMetaCursor = messageCursor as unknown as Partial<SafeComlinkTransferCursor>;
        if (typeof maybeMetaCursor.nextBatchWithMeta === "function") {
          const envelope = await maybeMetaCursor.nextBatchWithMeta(durationMs);
          if (envelope == undefined || envelope.done === true) {
            return undefined;
          }
          if (envelope.nalScanMeta != undefined) {
            for (let i = 0; i < envelope.results.length; i++) {
              const item = envelope.results[i];
              const meta = envelope.nalScanMeta[i];
              if (item?.type === "message-event" && meta != undefined) {
                attachNalScanMeta(item.msgEvent, meta);
              }
            }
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
    this.#lifecycleGeneration++;
    this.#preinitialized = undefined;
    const sourceWorkerRemote = this.#sourceWorkerRemote;
    const disposeRemote = this.#disposeRemote;

    // Clear references before awaiting the remote so concurrent terminate calls cannot reuse it.
    this.#disposeRemote = undefined;
    this.#sourceWorkerRemote = undefined;

    try {
      await sourceWorkerRemote?.terminate();
    } finally {
      disposeRemote?.();
    }
  }
}
