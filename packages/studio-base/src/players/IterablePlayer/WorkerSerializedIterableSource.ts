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
import {
  attachNalScanMeta,
  attachPreDecodedCompressedVideo,
  computeWorkerCursorBatchDurationMs,
} from "./workerCursorBatchDuration";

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

  public messageIterator(args: MessageIteratorArgs): AsyncIterableIterator<
    Readonly<IteratorResult<Uint8Array>>
  > & {
    consumeOmittedTopicRanges?: () => OmittedTopicRange[];
  } {
    if (this.#sourceWorkerRemote == undefined) {
      throw new Error(`WorkerIterableSource is not initialized`);
    }

    // Scope omitted-range tracking strictly to this iterator instance and associate each batch's
    // omitted ranges with its first yielded item (and EOF omitted ranges with actual EOF arrival)
    // so prefetched batches never taint earlier batches or leak across aborted/new iterators.
    const iteratorOmitted: OmittedTopicRange[] = [];
    const omittedByItem = new WeakMap<Readonly<IteratorResult<Uint8Array>>, OmittedTopicRange[]>();
    const eofOmitted: OmittedTopicRange[] = [];
    const attachOmittedToItem = (
      item: Readonly<IteratorResult<Uint8Array>>,
      ranges: readonly OmittedTopicRange[],
    ) => {
      const existing = omittedByItem.get(item);
      if (existing != undefined) {
        existing.push(...ranges);
      } else {
        omittedByItem.set(item, [...ranges]);
      }
    };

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

    const baseCursor = this.#createMessageCursor(
      { ...rest, abort: cursorAbortController.signal },
      {
        onBatchOmittedRanges: ({ firstItem, ranges, done }) => {
          if (done || firstItem == undefined) {
            eofOmitted.push(...ranges);
          } else {
            attachOmittedToItem(firstItem, ranges);
          }
        },
      },
    );
    const cursor = new PrefetchingMessageCursor(baseCursor, {
      prefetchDepth: () => (this.#playbackSpeed > 1 ? 2 : 1),
    });

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    const iter = (async function* serializedWorkerIterator(): AsyncIterableIterator<
      Readonly<IteratorResult<Uint8Array>>
    > {
      try {
        for (;;) {
          const batchDurationMs = computeWorkerCursorBatchDurationMs(self.#playbackSpeed);
          const results = await cursor.nextBatch(batchDurationMs);
          if (!results || results.length === 0) {
            if (eofOmitted.length > 0) {
              iteratorOmitted.push(...eofOmitted);
              eofOmitted.length = 0;
            }
            break;
          }
          for (const item of results) {
            const itemOmitted = omittedByItem.get(item);
            if (itemOmitted != undefined) {
              omittedByItem.delete(item);
              iteratorOmitted.push(...itemOmitted);
            }
            yield item;
          }
        }
      } finally {
        abortSignal?.removeEventListener("abort", abortCursor);
        abortCursor();
        eofOmitted.length = 0;
        await cursor.end();
      }
    })() as AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> & {
      consumeOmittedTopicRanges?: () => OmittedTopicRange[];
    };

    iter.consumeOmittedTopicRanges = () => {
      if (iteratorOmitted.length === 0) {
        return [];
      }
      return iteratorOmitted.splice(0, iteratorOmitted.length);
    };
    return iter;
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
    const remoteWithHints: Partial<Comlink.Remote<WorkerSerializedIterableSourceWorker>> =
      this.#sourceWorkerRemote;
    if (typeof remoteWithHints.getBackfillMessagesWithVideoHints === "function") {
      const envelope = await remoteWithHints.getBackfillMessagesWithVideoHints(rest, abortSignal);
      if (envelope.videoHints != undefined) {
        for (let i = 0; i < envelope.events.length; i++) {
          const hint = envelope.videoHints[i];
          if (hint != undefined) {
            attachNalScanMeta(envelope.events[i]!, hint.nalMeta);
            attachPreDecodedCompressedVideo(envelope.events[i]!, hint.preDecoded);
          }
        }
      }
      return envelope.events;
    }
    return await this.#sourceWorkerRemote.getBackfillMessages(rest, abortSignal);
  }

  public getMessageCursor(
    args: Immutable<MessageIteratorArgs & { abort?: AbortSignal }>,
  ): IMessageCursor<Uint8Array> {
    return this.#createMessageCursor(args);
  }

  #createMessageCursor(
    args: Immutable<MessageIteratorArgs & { abort?: AbortSignal }>,
    options?: {
      onBatchOmittedRanges?: (event: {
        firstItem: Readonly<IteratorResult<Uint8Array>> | undefined;
        ranges: readonly OmittedTopicRange[];
        done: boolean;
      }) => void;
    },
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
    const onBatchOmittedRanges = options?.onBatchOmittedRanges;

    const cursor: IMessageCursor<Uint8Array> = {
      async next() {
        const messageCursor = await messageCursorPromise;
        if (onBatchOmittedRanges != undefined) {
          const maybeEnvelopeCursor: Partial<typeof messageCursor> = messageCursor;
          if (typeof maybeEnvelopeCursor.nextWithOmittedRanges === "function") {
            const envelope = await maybeEnvelopeCursor.nextWithOmittedRanges();
            if (envelope == undefined) {
              return undefined;
            }
            if (
              envelope.omittedTopicRanges != undefined &&
              envelope.omittedTopicRanges.length > 0
            ) {
              onBatchOmittedRanges({
                firstItem: envelope.result,
                ranges: envelope.omittedTopicRanges,
                done: envelope.done === true,
              });
            }
            if (envelope.result?.type === "message-event" && envelope.videoHint != undefined) {
              attachNalScanMeta(envelope.result.msgEvent, envelope.videoHint.nalMeta);
              attachPreDecodedCompressedVideo(
                envelope.result.msgEvent,
                envelope.videoHint.preDecoded,
              );
            }
            return envelope.done === true ? undefined : envelope.result;
          }
        }
        return await messageCursor.next();
      },

      async nextBatch(durationMs: number) {
        const messageCursor = await messageCursorPromise;
        if (onBatchOmittedRanges != undefined) {
          const maybeEnvelopeCursor: Partial<typeof messageCursor> = messageCursor;
          if (typeof maybeEnvelopeCursor.nextBatchWithOmittedRanges === "function") {
            const envelope = await maybeEnvelopeCursor.nextBatchWithOmittedRanges(durationMs);
            if (envelope == undefined) {
              return undefined;
            }
            if (
              envelope.omittedTopicRanges != undefined &&
              envelope.omittedTopicRanges.length > 0
            ) {
              onBatchOmittedRanges({
                firstItem: envelope.results[0],
                ranges: envelope.omittedTopicRanges,
                done: envelope.done === true,
              });
            }
            if (envelope.videoHints != undefined) {
              for (let i = 0; i < envelope.results.length; i++) {
                const item = envelope.results[i];
                const hint = envelope.videoHints[i];
                if (item?.type === "message-event" && hint != undefined) {
                  attachNalScanMeta(item.msgEvent, hint.nalMeta);
                  attachPreDecodedCompressedVideo(item.msgEvent, hint.preDecoded);
                }
              }
            }
            return envelope.done === true ? undefined : envelope.results;
          }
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
  }
}
