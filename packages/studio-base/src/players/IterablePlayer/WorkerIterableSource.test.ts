// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";

import { ComlinkWrap } from "@foxglove/den/worker";
import { mockTopicSelection } from "@foxglove/studio-base/test/mocks/mockTopicSelection";

import { Initalization, IteratorResult, MessageIteratorArgs } from "./IIterableSource";
import { WorkerIterableSource } from "./WorkerIterableSource";
import { WorkerSerializedIterableSource } from "./WorkerSerializedIterableSource";
import { getNalScanMeta, getPreDecodedCompressedVideo } from "./workerCursorBatchDuration";

jest.mock("@foxglove/den/worker", () => ({
  ComlinkWrap: jest.fn(),
}));

type Deferred<T> = {
  promise: Promise<T>;
  reject: (err: unknown) => void;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function stamp(sec: number): IteratorResult {
  return { type: "stamp", stamp: { sec, nsec: 0 } };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

const initResult: Initalization = {
  start: { sec: 0, nsec: 0 },
  end: { sec: 1, nsec: 0 },
  topics: [],
  topicStats: new Map(),
  profile: undefined,
  problems: [],
  datatypes: new Map(),
  publishersByTopic: new Map(),
};

const iteratorArgs: MessageIteratorArgs = {
  topics: mockTopicSelection("a"),
  start: { sec: 0, nsec: 0 },
};

function setupWorkerRemote() {
  const first = deferred<IteratorResult[] | undefined>();
  const second = deferred<IteratorResult[] | undefined>();
  const releaseProxy = jest.fn();
  const remoteCursor = {
    next: jest.fn(async () => undefined),
    nextBatch: jest
      .fn<Promise<IteratorResult[] | undefined>, [number]>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(undefined),
    readUntil: jest.fn(async () => []),
    end: jest.fn(async () => {}),
    [Comlink.releaseProxy]: releaseProxy,
  };
  let cursorAbortSignal: AbortSignal | undefined;
  const sourceWorkerRemote = {
    initialize: jest.fn(async () => initResult),
    getBackfillMessages: jest.fn(async () => []),
    getMessageCursor: jest.fn(async (_args: MessageIteratorArgs, abortSignal?: AbortSignal) => {
      cursorAbortSignal = abortSignal;
      return remoteCursor;
    }),
    terminate: jest.fn(async () => {}),
  };
  const initializeWorker = jest.fn(async () => sourceWorkerRemote);
  const dispose = jest.fn();
  (ComlinkWrap as jest.Mock).mockReturnValue({ remote: initializeWorker, dispose });

  return {
    dispose,
    first,
    second,
    remoteCursor,
    releaseProxy,
    sourceWorkerRemote,
    getCursorAbortSignal: () => cursorAbortSignal,
  };
}

describe("WorkerIterableSource", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("prefetches the next worker cursor batch during message iteration", async () => {
    const { first, second, remoteCursor, releaseProxy } = setupWorkerRemote();
    const source = new WorkerIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });
    await source.initialize();

    const iterator = source.messageIterator(iteratorArgs);
    const firstRead = iterator.next();
    await flushPromises();
    expect(remoteCursor.nextBatch).toHaveBeenCalledTimes(1);

    first.resolve([stamp(1)]);
    await expect(firstRead).resolves.toEqual({ done: false, value: stamp(1) });
    expect(remoteCursor.nextBatch).toHaveBeenCalledTimes(2);

    const secondRead = iterator.next();
    expect(remoteCursor.nextBatch).toHaveBeenCalledTimes(2);

    second.resolve([stamp(2)]);
    await expect(secondRead).resolves.toEqual({ done: false, value: stamp(2) });

    await iterator.return?.();
    expect(releaseProxy).toHaveBeenCalledTimes(1);
  });

  it("returns an unwrapped worker cursor from getMessageCursor", async () => {
    const { first, remoteCursor, releaseProxy } = setupWorkerRemote();
    const source = new WorkerIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });
    await source.initialize();

    const cursor = source.getMessageCursor(iteratorArgs);
    const firstRead = cursor.nextBatch(100);
    await flushPromises();
    expect(remoteCursor.nextBatch).toHaveBeenCalledTimes(1);

    first.resolve([stamp(1)]);
    await expect(firstRead).resolves.toEqual([stamp(1)]);
    expect(remoteCursor.nextBatch).toHaveBeenCalledTimes(1);

    await cursor.end();
    expect(releaseProxy).toHaveBeenCalledTimes(1);
  });

  it("disposes the worker remote when remote termination fails", async () => {
    const { dispose, sourceWorkerRemote } = setupWorkerRemote();
    sourceWorkerRemote.terminate.mockRejectedValueOnce(new Error("terminate failed"));
    const source = new WorkerIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });
    await source.initialize();

    await expect(source.terminate()).rejects.toThrow("terminate failed");
    expect(dispose).toHaveBeenCalledTimes(1);

    await expect(source.terminate()).resolves.toBeUndefined();
    expect(sourceWorkerRemote.terminate).toHaveBeenCalledTimes(1);
  });

  it.each(["handshake", "metadata"])(
    "bounds preinitialization when the worker %s never responds",
    async (stage) => {
      jest.useFakeTimers();
      const { dispose, sourceWorkerRemote } = setupWorkerRemote();
      const gate = deferred<void>();
      if (stage === "handshake") {
        (ComlinkWrap as jest.Mock).mockReturnValue({
          remote: jest.fn(async () => {
            await gate.promise;
            return sourceWorkerRemote;
          }),
          dispose,
        });
      } else {
        sourceWorkerRemote.initialize.mockImplementationOnce(async () => {
          await gate.promise;
          return initResult;
        });
      }
      const source = new WorkerIterableSource({ initWorker: () => ({}) as Worker, initArgs: {} });
      let initializationError: unknown;
      const initializing = source.preinitialize().catch((error: unknown) => {
        initializationError = error;
      });
      try {
        await flushPromises();
        await jest.advanceTimersByTimeAsync(15_000);
        expect(initializationError).toEqual(
          expect.objectContaining({ message: "Timed out preinitializing worker source" }),
        );
        expect(dispose).toHaveBeenCalledTimes(1);
        gate.resolve();
        await initializing;
        await expect(source.initialize()).rejects.toBe(initializationError);
        expect(ComlinkWrap).toHaveBeenCalledTimes(1);
      } finally {
        gate.resolve();
        await initializing;
        await source.terminate();
        jest.useRealTimers();
      }
    },
  );

  it("reuses an explicitly preinitialized worker when the player initializes", async () => {
    const { dispose, sourceWorkerRemote } = setupWorkerRemote();
    const source = new WorkerIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });

    await expect(source.preinitialize()).resolves.toBe(initResult);
    await expect(source.initialize()).resolves.toBe(initResult);

    expect(ComlinkWrap).toHaveBeenCalledTimes(1);
    expect(sourceWorkerRemote.initialize).toHaveBeenCalledTimes(1);

    await source.terminate();
    expect(sourceWorkerRemote.terminate).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("does not publish a worker remote that arrives after termination", async () => {
    const { dispose, sourceWorkerRemote } = setupWorkerRemote();
    const remote = deferred<typeof sourceWorkerRemote>();
    (ComlinkWrap as jest.Mock).mockReturnValue({
      remote: jest.fn(async () => await remote.promise),
      dispose,
    });
    const source = new WorkerIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });

    const initialization = source.initialize();
    await source.terminate();
    remote.resolve(sourceWorkerRemote);

    await expect(initialization).rejects.toThrow(
      "WorkerIterableSource initialization was cancelled",
    );
    expect(sourceWorkerRemote.initialize).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    "forwards the caller's abort (already aborted: %s)",
    async (beforeRead) => {
      const { first, getCursorAbortSignal } = setupWorkerRemote();
      const source = new WorkerIterableSource({ initWorker: () => ({}) as Worker, initArgs: {} });
      await source.initialize();
      const controller = new AbortController();
      if (beforeRead) {
        controller.abort();
      }
      const iterator = source.messageIterator({ ...iteratorArgs, abortSignal: controller.signal });
      const read = iterator.next();
      await flushPromises();
      expect(getCursorAbortSignal()?.aborted).toBe(beforeRead);
      controller.abort();
      expect(getCursorAbortSignal()?.aborted).toBe(true);
      first.resolve(undefined);
      await read;
    },
  );

  it("aborts an in-flight prefetched batch when message iteration ends", async () => {
    const { first, getCursorAbortSignal, remoteCursor } = setupWorkerRemote();
    const source = new WorkerIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });
    await source.initialize();

    const iterator = source.messageIterator(iteratorArgs);
    const firstRead = iterator.next();
    first.resolve([stamp(1)]);
    await firstRead;

    const iteratorEnd = iterator.return?.();
    await flushPromises();

    expect(getCursorAbortSignal()?.aborted).toBe(true);
    await iteratorEnd;
    expect(remoteCursor.end).toHaveBeenCalledTimes(1);
  });

  it("scales worker cursor batch duration with playback speed and enables double-buffered prefetch above 1x", async () => {
    const { first, second, remoteCursor } = setupWorkerRemote();
    const third = deferred<IteratorResult[] | undefined>();
    remoteCursor.nextBatch
      .mockReset()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise)
      .mockResolvedValueOnce(undefined);

    const source = new WorkerIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });
    await source.initialize();
    source.setPlaybackSpeed(5);

    const iterator = source.messageIterator(iteratorArgs);
    const firstRead = iterator.next();
    await flushPromises();
    expect(remoteCursor.nextBatch).toHaveBeenCalledWith(750);
    expect(remoteCursor.nextBatch).toHaveBeenCalledTimes(1);

    // At 5x speed (prefetchDepth=2), resolving batch 1 launches 2 pipelined batches in flight.
    first.resolve([stamp(1)]);
    await expect(firstRead).resolves.toEqual({ done: false, value: stamp(1) });
    expect(remoteCursor.nextBatch).toHaveBeenCalledTimes(3);
    expect(remoteCursor.nextBatch).toHaveBeenNthCalledWith(2, 750);
    expect(remoteCursor.nextBatch).toHaveBeenNthCalledWith(3, 750);

    second.resolve(undefined);
    third.resolve(undefined);
    await iterator.return?.();
  });
});

describe("WorkerSerializedIterableSource", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("prefetches the next serialized worker cursor batch during message iteration", async () => {
    const { first, second, remoteCursor, releaseProxy } = setupWorkerRemote();
    const source = new WorkerSerializedIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });
    await source.initialize();

    const iterator = source.messageIterator(iteratorArgs);
    const firstRead = iterator.next();
    await flushPromises();
    expect(remoteCursor.nextBatch).toHaveBeenCalledTimes(1);

    first.resolve([stamp(1)]);
    await expect(firstRead).resolves.toEqual({ done: false, value: stamp(1) });
    expect(remoteCursor.nextBatch).toHaveBeenCalledTimes(2);

    const secondRead = iterator.next();
    expect(remoteCursor.nextBatch).toHaveBeenCalledTimes(2);

    second.resolve([stamp(2)]);
    await expect(secondRead).resolves.toEqual({ done: false, value: stamp(2) });

    await iterator.return?.();
    expect(releaseProxy).toHaveBeenCalledTimes(1);
  });

  it("uses 100ms batches for serialized worker message iteration", async () => {
    const { remoteCursor } = setupWorkerRemote();
    remoteCursor.nextBatch.mockReset().mockResolvedValueOnce(undefined);
    const source = new WorkerSerializedIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });
    await source.initialize();

    const iterator = source.messageIterator(iteratorArgs);
    await iterator.next();

    expect(remoteCursor.nextBatch).toHaveBeenCalledWith(100);
  });

  it("aborts an in-flight serialized prefetch when message iteration ends", async () => {
    const { first, getCursorAbortSignal, remoteCursor } = setupWorkerRemote();
    const source = new WorkerSerializedIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });
    await source.initialize();

    const iterator = source.messageIterator(iteratorArgs);
    const firstRead = iterator.next();
    first.resolve([stamp(1)]);
    await firstRead;

    const iteratorEnd = iterator.return?.();
    await flushPromises();

    expect(getCursorAbortSignal()?.aborted).toBe(true);
    await iteratorEnd;
    expect(remoteCursor.end).toHaveBeenCalledTimes(1);
  });

  it("scales serialized worker cursor batch duration with playback speed and enables double-buffered prefetch above 1x", async () => {
    const { first, second, remoteCursor } = setupWorkerRemote();
    const third = deferred<IteratorResult[] | undefined>();
    remoteCursor.nextBatch
      .mockReset()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise)
      .mockResolvedValueOnce(undefined);

    const source = new WorkerSerializedIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });
    await source.initialize();
    source.setPlaybackSpeed(5);

    const iterator = source.messageIterator(iteratorArgs);
    const firstRead = iterator.next();
    await flushPromises();
    expect(remoteCursor.nextBatch).toHaveBeenCalledWith(750);
    expect(remoteCursor.nextBatch).toHaveBeenCalledTimes(1);

    // At 5x speed (prefetchDepth=2), resolving batch 1 launches 2 pipelined batches in flight.
    first.resolve([stamp(1)]);
    await expect(firstRead).resolves.toEqual({ done: false, value: stamp(1) });
    expect(remoteCursor.nextBatch).toHaveBeenCalledTimes(3);
    expect(remoteCursor.nextBatch).toHaveBeenNthCalledWith(2, 750);
    expect(remoteCursor.nextBatch).toHaveBeenNthCalledWith(3, 750);

    second.resolve(undefined);
    third.resolve(undefined);
    await iterator.return?.();
  });

  it("defers prefetched batch omittedTopicRanges until consumed, delivers EOF omitted ranges, and isolates aborted iterators", async () => {
    const releaseProxy = jest.fn();
    type Envelope = {
      results: IteratorResult<Uint8Array>[];
      omittedTopicRanges?: Array<{ topic: string; startNs: bigint; endNs: bigint }>;
      done?: boolean;
    };
    const makeRemoteCursor = (batches: Array<Envelope | undefined>) => {
      let idx = 0;
      return {
        next: jest.fn(async () => undefined),
        nextWithOmittedRanges: jest.fn(async () => undefined),
        nextBatch: jest.fn(async () => undefined),
        nextBatchWithOmittedRanges: jest.fn(async () => batches[idx++]),
        readUntil: jest.fn(async () => []),
        end: jest.fn(async () => {}),
        [Comlink.releaseProxy]: releaseProxy,
      };
    };

    const cursorA = makeRemoteCursor([
      { results: [stamp(1) as IteratorResult<Uint8Array>] },
      {
        results: [stamp(2) as IteratorResult<Uint8Array>],
        omittedTopicRanges: [{ topic: "/cam4", startNs: 2_000_000_000n, endNs: 3_000_000_000n }],
      },
      {
        results: [],
        omittedTopicRanges: [{ topic: "/cam4", startNs: 3_000_000_000n, endNs: 5_000_000_000n }],
        done: true,
      },
    ]);
    const cursorB = makeRemoteCursor([
      { results: [stamp(1) as IteratorResult<Uint8Array>] },
      {
        results: [stamp(2) as IteratorResult<Uint8Array>],
        omittedTopicRanges: [{ topic: "/cam4", startNs: 2_000_000_000n, endNs: 4_000_000_000n }],
      },
      undefined,
    ]);
    const cursorC = makeRemoteCursor([
      { results: [stamp(1) as IteratorResult<Uint8Array>] },
      undefined,
    ]);

    let cursorIdx = 0;
    const cursors = [cursorA, cursorB, cursorC];
    const sourceWorkerRemote = {
      initialize: jest.fn(async () => initResult),
      setPlaybackSpeed: jest.fn(async () => {}),
      getBackfillMessages: jest.fn(async () => []),
      getMessageCursor: jest.fn(async () => cursors[cursorIdx++]!),
      terminate: jest.fn(async () => {}),
    };
    (ComlinkWrap as jest.Mock).mockReturnValue({
      remote: jest.fn(async () => sourceWorkerRemote),
      dispose: jest.fn(),
    });

    const source = new WorkerSerializedIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });
    await source.initialize();
    source.setPlaybackSpeed(3); // prefetchDepth = 2

    // Pass A: Batch 2 and EOF are prefetched while Batch 1 is consumed, yet Batch 1 sees 0 omitted
    // ranges until Batch 2 is actually yielded, and EOF omitted ranges arrive right on completion!
    const iterA = source.messageIterator(iteratorArgs);
    await expect(iterA.next()).resolves.toEqual({ done: false, value: stamp(1) });
    await flushPromises();
    expect(cursorA.nextBatchWithOmittedRanges).toHaveBeenCalledTimes(3);
    expect(iterA.consumeOmittedTopicRanges?.()).toEqual([]);

    await expect(iterA.next()).resolves.toEqual({ done: false, value: stamp(2) });
    expect(iterA.consumeOmittedTopicRanges?.()).toEqual([
      { topic: "/cam4", startNs: 2_000_000_000n, endNs: 3_000_000_000n },
    ]);

    await expect(iterA.next()).resolves.toEqual({ done: true, value: undefined });
    expect(iterA.consumeOmittedTopicRanges?.()).toEqual([
      { topic: "/cam4", startNs: 3_000_000_000n, endNs: 5_000_000_000n },
    ]);

    // Pass B: Abort after Batch 1 (while Batch 2 with omitted ranges was prefetched) -> must NOT
    // apply Batch 2's omitted ranges to Pass B or leak them into Pass C!
    const iterB = source.messageIterator(iteratorArgs);
    await expect(iterB.next()).resolves.toEqual({ done: false, value: stamp(1) });
    await flushPromises();
    expect(iterB.consumeOmittedTopicRanges?.()).toEqual([]);
    await iterB.return?.();
    expect(iterB.consumeOmittedTopicRanges?.()).toEqual([]);

    // Pass C: Clean iterator sees zero leaked omitted ranges.
    const iterC = source.messageIterator(iteratorArgs);
    await expect(iterC.next()).resolves.toEqual({ done: false, value: stamp(1) });
    await expect(iterC.next()).resolves.toEqual({ done: true, value: undefined });
    expect(iterC.consumeOmittedTopicRanges?.()).toEqual([]);
  });

  it("attaches worker-scanned NAL metadata via Symbol.for('honeybee.nalScanMeta') on WorkerIterableSource and WorkerSerializedIterableSource", async () => {
    const nalMeta = {
      nalFlags: 3,
      isKeyframe: true,
      mayNeedRewrite: false,
      isDisposable: false,
      hasConfig: false,
      hasBFrames: false,
      format: "h264" as const,
      byteLength: 8,
    };
    const videoEvent = {
      topic: "/cam0",
      receiveTime: { sec: 1, nsec: 0 },
      message: {
        timestamp: { sec: 1, nsec: 0 },
        frame_id: "cam0",
        format: "h264",
        data: new Uint8Array(8),
      },
      sizeInBytes: 8,
      schemaName: "foxglove.CompressedVideo",
    };

    // 1. WorkerIterableSource (nextBatchWithMeta + getBackfillMessagesWithMeta)
    const metaCursor = {
      next: jest.fn(async () => undefined),
      nextBatch: jest.fn(async () => undefined),
      nextBatchWithMeta: jest
        .fn()
        .mockResolvedValueOnce({
          results: [{ type: "message-event", msgEvent: videoEvent }],
          nalScanMeta: [nalMeta],
        })
        .mockResolvedValueOnce(undefined),
      readUntil: jest.fn(async () => []),
      end: jest.fn(async () => {}),
      [Comlink.releaseProxy]: jest.fn(),
    };
    const deserRemote = {
      initialize: jest.fn(async () => initResult),
      getBackfillMessages: jest.fn(async () => []),
      getBackfillMessagesWithMeta: jest.fn(async () => ({
        events: [{ ...videoEvent }],
        nalScanMeta: [nalMeta],
      })),
      getMessageCursor: jest.fn(async () => metaCursor),
      terminate: jest.fn(async () => {}),
    };
    (ComlinkWrap as jest.Mock).mockReturnValue({
      remote: jest.fn(async () => deserRemote),
      dispose: jest.fn(),
    });

    const deserSource = new WorkerIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });
    await deserSource.initialize();
    const iter = deserSource.messageIterator(iteratorArgs);
    const first = await iter.next();
    expect(first.done).toBe(false);
    if (first.done !== true && first.value.type === "message-event") {
      expect(getNalScanMeta(first.value.msgEvent)).toEqual(nalMeta);
    }
    await iter.return?.();

    const backfill = await deserSource.getBackfillMessages({
      topics: mockTopicSelection("/cam0"),
      time: { sec: 1, nsec: 0 },
    });
    expect(getNalScanMeta(backfill[0])).toEqual(nalMeta);

    // 2. WorkerSerializedIterableSource (nextBatchWithOmittedRanges videoHints)
    const preDecoded = {
      timestamp: { sec: 1, nsec: 0 },
      frame_id: "cam0",
      format: "h264",
      dataOffset: 0,
      dataLength: 8,
    };
    const rawEvent = {
      topic: "/cam0",
      receiveTime: { sec: 1, nsec: 0 },
      message: new Uint8Array(8),
      sizeInBytes: 8,
      schemaName: "foxglove.CompressedVideo",
    };
    const serializedCursor = {
      next: jest.fn(async () => undefined),
      nextWithOmittedRanges: jest.fn(async () => undefined),
      nextBatch: jest.fn(async () => undefined),
      nextBatchWithOmittedRanges: jest
        .fn()
        .mockResolvedValueOnce({
          results: [{ type: "message-event", msgEvent: rawEvent }],
          videoHints: [{ nalMeta, preDecoded }],
        })
        .mockResolvedValueOnce(undefined),
      readUntil: jest.fn(async () => []),
      end: jest.fn(async () => {}),
      [Comlink.releaseProxy]: jest.fn(),
    };
    const serializedRemote = {
      initialize: jest.fn(async () => initResult),
      setPlaybackSpeed: jest.fn(async () => {}),
      getBackfillMessages: jest.fn(async () => []),
      getMessageCursor: jest.fn(async () => serializedCursor),
      terminate: jest.fn(async () => {}),
    };
    (ComlinkWrap as jest.Mock).mockReturnValue({
      remote: jest.fn(async () => serializedRemote),
      dispose: jest.fn(),
    });

    const serializedSource = new WorkerSerializedIterableSource({
      initWorker: () => ({}) as Worker,
      initArgs: {},
    });
    await serializedSource.initialize();
    const serIter = serializedSource.messageIterator(iteratorArgs);
    const serFirst = await serIter.next();
    expect(serFirst.done).toBe(false);
    if (serFirst.done !== true && serFirst.value.type === "message-event") {
      expect(getNalScanMeta(serFirst.value.msgEvent)).toEqual(nalMeta);
      expect(getPreDecodedCompressedVideo(serFirst.value.msgEvent)).toEqual(preDecoded);
    }
    await serIter.return?.();
  });
});
