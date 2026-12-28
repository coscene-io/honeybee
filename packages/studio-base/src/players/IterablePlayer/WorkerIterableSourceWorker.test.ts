// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";

import { MessageEvent } from "@foxglove/studio";
import { mockTopicSelection } from "@foxglove/studio-base/test/mocks/mockTopicSelection";

import { ComlinkTransferIteratorCursor } from "./ComlinkTransferIteratorCursor";
import {
  GetBackfillMessagesArgs,
  IIterableSource,
  ISerializedIterableSource,
  Initalization,
  IteratorResult,
  MessageIteratorArgs,
} from "./IIterableSource";
import { IteratorCursor } from "./IteratorCursor";
import { PrefetchingMessageCursor } from "./PrefetchingMessageCursor";
import {
  SafeComlinkTransferCursor,
  WorkerIterableSourceWorker,
  prepareTransferableResults,
} from "./WorkerIterableSourceWorker";
import { WorkerSerializedIterableSourceWorker } from "./WorkerSerializedIterableSourceWorker";

jest.mock("@coscene-io/comlink", () => {
  const actual = jest.requireActual<typeof Comlink>("@coscene-io/comlink");
  return {
    ...actual,
    transfer: jest.fn(actual.transfer),
  };
});

class TestSource implements IIterableSource {
  public messageIteratorArgs: MessageIteratorArgs | undefined;

  public async initialize(): Promise<Initalization> {
    return {
      start: { sec: 0, nsec: 0 },
      end: { sec: 1, nsec: 0 },
      topics: [],
      topicStats: new Map(),
      profile: undefined,
      problems: [],
      datatypes: new Map(),
      publishersByTopic: new Map(),
    };
  }

  public async *messageIterator(
    args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult>> {
    this.messageIteratorArgs = args;
    yield* [];
  }

  public async getBackfillMessages(_args: GetBackfillMessagesArgs): Promise<MessageEvent[]> {
    return [];
  }
}

class TestSerializedSource implements ISerializedIterableSource {
  public readonly sourceType = "serialized";
  public messageIteratorArgs: MessageIteratorArgs | undefined;

  public async initialize(): Promise<Initalization> {
    return {
      start: { sec: 0, nsec: 0 },
      end: { sec: 1, nsec: 0 },
      topics: [],
      topicStats: new Map(),
      profile: undefined,
      problems: [],
      datatypes: new Map(),
      publishersByTopic: new Map(),
    };
  }

  public async *messageIterator(
    args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
    this.messageIteratorArgs = args;
    yield* [];
  }

  public async getBackfillMessages(
    _args: GetBackfillMessagesArgs,
  ): Promise<MessageEvent<Uint8Array>[]> {
    return [];
  }
}

describe("WorkerIterableSourceWorker", () => {
  it("passes the cursor abort signal to the source message iterator args", async () => {
    const source = new TestSource();
    const worker = new WorkerIterableSourceWorker(source);
    const abortController = new AbortController();

    const cursor = worker.getMessageCursor(
      {
        topics: mockTopicSelection("a"),
        start: { sec: 0, nsec: 0 },
      },
      abortController.signal,
    );
    await cursor.next();

    expect(source.messageIteratorArgs?.abortSignal).toBe(abortController.signal);
  });

  it("packs Protobuf/CDR subarray Uint8Array payloads (byteOffset > 0) into a single transferable slab without mutating source slabs", async () => {
    const sharedChunkSlab = new Uint8Array(1024);
    for (let i = 0; i < sharedChunkSlab.byteLength; i++) {
      sharedChunkSlab[i] = i & 0xff;
    }
    const sliceA = sharedChunkSlab.subarray(16, 116); // byteOffset > 0
    const sliceB = sharedChunkSlab.subarray(200, 400); // byteOffset > 0
    const soleOwned = new Uint8Array([1, 2, 3, 4]);

    const rawResults: IteratorResult[] = [
      {
        type: "message-event",
        msgEvent: {
          topic: "/cam0",
          receiveTime: { sec: 0, nsec: 0 },
          message: { format: "h264", data: sliceA },
          sizeInBytes: sliceA.byteLength,
          schemaName: "foxglove.CompressedVideo",
        },
      },
      {
        type: "message-event",
        msgEvent: {
          topic: "/cam1",
          receiveTime: { sec: 0, nsec: 10_000_000 },
          message: { format: "h264", data: sliceB },
          sizeInBytes: sliceB.byteLength,
          schemaName: "foxglove.CompressedVideo",
        },
      },
      {
        type: "message-event",
        msgEvent: {
          topic: "/cam2",
          receiveTime: { sec: 0, nsec: 20_000_000 },
          message: { format: "h264", data: soleOwned },
          sizeInBytes: soleOwned.byteLength,
          schemaName: "foxglove.CompressedVideo",
        },
      },
    ];

    const prepared = prepareTransferableResults(rawResults);
    // 1 sole-owned buffer + 1 packed slab buffer covering BOTH byteOffset>0 views (never the source chunk slab!).
    expect(prepared.transferables).toHaveLength(2);
    expect(prepared.transferables).toContain(soleOwned.buffer);
    expect(prepared.transferables).not.toContain(sharedChunkSlab.buffer);

    const out0 = prepared.results[0] as Extract<IteratorResult, { type: "message-event" }>;
    const out1 = prepared.results[1] as Extract<IteratorResult, { type: "message-event" }>;
    const out0Data = (out0.msgEvent.message as { data: Uint8Array }).data;
    const out1Data = (out1.msgEvent.message as { data: Uint8Array }).data;
    expect(out0Data).toEqual(sliceA);
    expect(out1Data).toEqual(sliceB);
    expect(out0Data.buffer).toBe(out1Data.buffer);
    expect(out0Data.buffer).not.toBe(sharedChunkSlab.buffer);
    expect(prepared.transferables).toContain(out0Data.buffer);

    // SafeComlinkTransferCursor respects byte cap and passes transferables to Comlink.transfer.
    const transferMock = jest.mocked(Comlink.transfer);
    transferMock.mockClear();
    async function* gen(): AsyncIterableIterator<Readonly<IteratorResult>> {
      yield* rawResults;
    }
    const safeCursor = new SafeComlinkTransferCursor(new IteratorCursor(gen()), 150);
    const batch1 = await safeCursor.nextBatch(500);
    // Byte cap 150 stops after 2 messages (100 + 200 >= 150), deferring the 3rd to the next batch.
    expect(batch1).toHaveLength(2);
    expect(transferMock).toHaveBeenCalledTimes(1);
    const passedTransferables = transferMock.mock.calls[0]?.[1];
    expect(passedTransferables).toHaveLength(1);
    expect(passedTransferables).not.toContain(sharedChunkSlab.buffer);

    const batch2 = await safeCursor.nextBatch(500);
    expect(batch2).toHaveLength(1);
  });

  it("serializes concurrent nextBatch calls from PrefetchingMessageCursor(prefetchDepth=2) over SafeComlinkTransferCursor without interleaving or drops", async () => {
    const totalFrames = 24;
    async function* asyncVideoFrames(): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (let i = 0; i < totalFrames; i++) {
        // Asynchronous delay per item to expose any race between concurrent nextBatch calls.
        await new Promise((resolve) => setTimeout(resolve, 0));
        yield {
          type: "message-event",
          msgEvent: {
            topic: "/cam0",
            receiveTime: { sec: 0, nsec: i * 10_000_000 },
            message: { seq: i, data: new Uint8Array([i & 0xff, (i + 1) & 0xff]) },
            sizeInBytes: 64,
            schemaName: "foxglove.CompressedVideo",
          },
        };
      }
    }

    const safeCursor = new SafeComlinkTransferCursor(new IteratorCursor(asyncVideoFrames()), 128);
    const prefetching = new PrefetchingMessageCursor(safeCursor, { prefetchDepth: 2 });

    const observedSeqs: number[] = [];
    const observedTimesNs: number[] = [];
    for (;;) {
      const batch = await prefetching.nextBatch(25);
      if (!batch || batch.length === 0) {
        break;
      }
      for (const item of batch) {
        if (item.type === "message-event") {
          observedSeqs.push((item.msgEvent.message as { seq: number }).seq);
          observedTimesNs.push(item.msgEvent.receiveTime.nsec);
        }
      }
    }
    await prefetching.end();

    expect(observedSeqs).toEqual(Array.from({ length: totalFrames }, (_, i) => i));
    for (let i = 1; i < observedTimesNs.length; i++) {
      expect(observedTimesNs[i]!).toBeGreaterThan(observedTimesNs[i - 1]!);
    }
  });
});

describe("WorkerSerializedIterableSourceWorker", () => {
  it("passes the cursor abort signal to the serialized source message iterator args", async () => {
    const source = new TestSerializedSource();
    const worker = new WorkerSerializedIterableSourceWorker(source);
    const abortController = new AbortController();

    const cursor = worker.getMessageCursor(
      {
        topics: mockTopicSelection("a"),
        start: { sec: 0, nsec: 0 },
      },
      abortController.signal,
    );
    await cursor.next();

    expect(source.messageIteratorArgs?.abortSignal).toBe(abortController.signal);
  });

  it("transfers buffers cleanly on ComlinkTransferIteratorCursor.readUntil without detaching shared slabs", async () => {
    const sharedSlab = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const transferMock = jest.mocked(Comlink.transfer);
    transferMock.mockClear();
    async function* gen(): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
      yield {
        type: "message-event",
        msgEvent: {
          topic: "/cam",
          receiveTime: { sec: 0, nsec: 100 },
          message: sharedSlab.subarray(0, 3),
          sizeInBytes: 3,
          schemaName: "foxglove.CompressedVideo",
        },
      };
      yield {
        type: "message-event",
        msgEvent: {
          topic: "/cam",
          receiveTime: { sec: 0, nsec: 200 },
          message: sharedSlab.subarray(3, 6),
          sizeInBytes: 3,
          schemaName: "foxglove.CompressedVideo",
        },
      };
    }

    const cursor = new ComlinkTransferIteratorCursor(new IteratorCursor<Uint8Array>(gen()));
    const results = await cursor.readUntil({ sec: 1, nsec: 0 });
    expect(results).toHaveLength(2);
    expect(transferMock).toHaveBeenCalledTimes(1);
    const transferables = transferMock.mock.calls[0]?.[1];
    expect(transferables).toHaveLength(1);
    expect(transferables).not.toContain(sharedSlab.buffer);
  });

  it("serializes concurrent nextBatch calls from PrefetchingMessageCursor(prefetchDepth=2) over ComlinkTransferIteratorCursor without interleaving or drops", async () => {
    const totalFrames = 24;
    async function* asyncSerializedFrames(): AsyncIterableIterator<
      Readonly<IteratorResult<Uint8Array>>
    > {
      for (let i = 0; i < totalFrames; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        yield {
          type: "message-event",
          msgEvent: {
            topic: "/cam0",
            receiveTime: { sec: 0, nsec: i * 10_000_000 },
            message: new Uint8Array([i, 0xaa, 0xbb, 0xcc]),
            sizeInBytes: 4,
            schemaName: "foxglove.CompressedVideo",
          },
        };
      }
    }

    const transferCursor = new ComlinkTransferIteratorCursor(
      new IteratorCursor<Uint8Array>(asyncSerializedFrames()),
      8,
    );
    const prefetching = new PrefetchingMessageCursor<Uint8Array>(transferCursor, {
      prefetchDepth: 2,
    });

    const observedBytes: number[] = [];
    const observedTimesNs: number[] = [];
    for (;;) {
      const batch = await prefetching.nextBatch(25);
      if (!batch || batch.length === 0) {
        break;
      }
      for (const item of batch) {
        if (item.type === "message-event") {
          observedBytes.push(item.msgEvent.message[0]!);
          observedTimesNs.push(item.msgEvent.receiveTime.nsec);
        }
      }
    }
    await prefetching.end();

    expect(observedBytes).toEqual(Array.from({ length: totalFrames }, (_, i) => i));
    for (let i = 1; i < observedTimesNs.length; i++) {
      expect(observedTimesNs[i]!).toBeGreaterThan(observedTimesNs[i - 1]!);
    }
  });

  it("piggybacks omittedTopicRanges onto ComlinkTransferIteratorCursor.nextBatchWithOmittedRanges and forwards setPlaybackSpeed", async () => {
    const speeds: number[] = [];
    let pendingOmitted = [{ topic: "/cam4", startNs: 2_000_000_000n, endNs: 5_000_000_000n }];
    const source: ISerializedIterableSource & {
      setPlaybackSpeed: (speed: number) => void;
      consumeOmittedTopicRanges: () => Array<{ topic: string; startNs: bigint; endNs: bigint }>;
    } = {
      sourceType: "serialized",
      initialize: async () => ({
        start: { sec: 0, nsec: 0 },
        end: { sec: 10, nsec: 0 },
        topics: [],
        topicStats: new Map(),
        datatypes: new Map(),
        profile: undefined,
        problems: [],
        publishersByTopic: new Map(),
      }),
      setPlaybackSpeed: (speed: number) => {
        speeds.push(speed);
      },
      consumeOmittedTopicRanges: () => {
        const out = pendingOmitted;
        pendingOmitted = [];
        return out;
      },
      async *messageIterator() {
        yield {
          type: "message-event" as const,
          msgEvent: {
            topic: "/cam0",
            receiveTime: { sec: 3, nsec: 0 },
            message: new Uint8Array([1, 2, 3, 4]),
            sizeInBytes: 4,
            schemaName: "foxglove.CompressedVideo",
          },
        };
      },
      getBackfillMessages: async () => [],
    };

    const worker = new WorkerSerializedIterableSourceWorker(source);
    worker.setPlaybackSpeed(3);
    expect(speeds).toEqual([3]);

    const cursor = worker.getMessageCursor({ topics: new Map() });
    const envelope = await cursor.nextBatchWithOmittedRanges(200);
    expect(envelope?.results).toHaveLength(1);
    expect(envelope?.omittedTopicRanges).toEqual([
      { topic: "/cam4", startNs: 2_000_000_000n, endNs: 5_000_000_000n },
    ]);
    await expect(cursor.nextBatchWithOmittedRanges(200)).resolves.toBeUndefined();
    await cursor.end();
  });
});
