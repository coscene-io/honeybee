// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";

import { NalFlags } from "@foxglove/den/video";
import { MessageEvent } from "@foxglove/studio";
import { mockTopicSelection } from "@foxglove/studio-base/test/mocks/mockTopicSelection";

import { ComlinkTransferIteratorCursor } from "./ComlinkTransferIteratorCursor";
import { DeserializingIterableSource } from "./DeserializingIterableSource";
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
import {
  attachNalScanMeta,
  attachPreDecodedCompressedVideo,
  getNalScanMeta,
} from "./workerCursorBatchDuration";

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

  it("delivers EOF trailing omittedTopicRanges and isolates aborted cursor omitted ranges from new iterators", async () => {
    let iteratorCount = 0;
    const source: ISerializedIterableSource = {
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
      messageIterator() {
        const id = ++iteratorCount;
        const omitted: Array<{ topic: string; startNs: bigint; endNs: bigint }> = [];
        const gen = (async function* () {
          try {
            yield {
              type: "message-event" as const,
              msgEvent: {
                topic: "/cam0",
                receiveTime: { sec: 1, nsec: 0 },
                message: new Uint8Array([id]),
                sizeInBytes: 1,
                schemaName: "foxglove.CompressedVideo",
              },
            };
            if (id === 1) {
              // Emit a trailing omitted range right before EOF (e.g. isShardExhaustedPast).
              omitted.push({ topic: "/cam4", startNs: 1_000_000_000n, endNs: 10_000_000_000n });
            } else if (id === 2) {
              // Second iterator will be ended early and emit omitted range in finally.
              yield {
                type: "message-event" as const,
                msgEvent: {
                  topic: "/cam0",
                  receiveTime: { sec: 5, nsec: 0 },
                  message: new Uint8Array([id]),
                  sizeInBytes: 1,
                  schemaName: "foxglove.CompressedVideo",
                },
              };
            }
          } finally {
            if (id === 2) {
              omitted.push({ topic: "/cam4", startNs: 1_000_000_000n, endNs: 4_000_000_000n });
            }
          }
        })() as AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> & {
          consumeOmittedTopicRanges?: () => Array<{
            topic: string;
            startNs: bigint;
            endNs: bigint;
          }>;
        };
        gen.consumeOmittedTopicRanges = () => omitted.splice(0, omitted.length);
        return gen;
      },
      getBackfillMessages: async () => [],
    };

    const worker = new WorkerSerializedIterableSourceWorker(source);

    // Cursor 1: single message arrives in batch 1, EOF flush delivers trailing omitted range on batch 2!
    const cursor1 = worker.getMessageCursor({ topics: new Map() });
    const first = await cursor1.nextWithOmittedRanges();
    expect(first?.result?.type).toBe("message-event");
    expect(first?.omittedTopicRanges).toBeUndefined();
    const eof = await cursor1.nextBatchWithOmittedRanges(100);
    expect(eof).toEqual({
      results: [],
      omittedTopicRanges: [{ topic: "/cam4", startNs: 1_000_000_000n, endNs: 10_000_000_000n }],
      done: true,
    });
    await cursor1.end();

    // Cursor 2: read one message then end() early -> cleanup omitted range is discarded, NOT leaked!
    const cursor2 = worker.getMessageCursor({ topics: new Map() });
    await cursor2.nextWithOmittedRanges();
    await cursor2.end();

    // Cursor 3: fresh healthy iterator must see ZERO omitted ranges from cursor 2!
    const cursor3 = worker.getMessageCursor({ topics: new Map() });
    const c3Batch = await cursor3.nextBatchWithOmittedRanges(100);
    expect(c3Batch?.results).toHaveLength(1);
    expect(c3Batch?.omittedTopicRanges).toBeUndefined();
    await expect(cursor3.nextBatchWithOmittedRanges(100)).resolves.toBeUndefined();
    await cursor3.end();
  });

  it("scans deserialized CompressedVideo NAL headers off main thread in SafeComlinkTransferCursor and getBackfillMessagesWithMeta", async () => {
    const idrBytes = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00]);
    const refPBytes = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x00]);
    const dispBBytes = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x01, 0xa0, 0x00]);
    const nonAnnexB = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

    const events: MessageEvent[] = [
      {
        topic: "/cam0",
        receiveTime: { sec: 1, nsec: 0 },
        message: {
          timestamp: { sec: 1, nsec: 0 },
          frame_id: "cam0",
          format: "h264",
          data: idrBytes,
        },
        sizeInBytes: idrBytes.byteLength,
        schemaName: "foxglove.CompressedVideo",
      },
      {
        topic: "/cam0",
        receiveTime: { sec: 1, nsec: 33_000_000 },
        message: {
          timestamp: { sec: 1, nsec: 33_000_000 },
          frame_id: "cam0",
          format: "h264",
          data: refPBytes,
        },
        sizeInBytes: refPBytes.byteLength,
        schemaName: "foxglove.CompressedVideo",
      },
      {
        topic: "/cam0",
        receiveTime: { sec: 1, nsec: 66_000_000 },
        message: {
          timestamp: { sec: 1, nsec: 66_000_000 },
          frame_id: "cam0",
          format: "h264",
          data: dispBBytes,
        },
        sizeInBytes: dispBBytes.byteLength,
        schemaName: "foxglove.CompressedVideo",
      },
      {
        topic: "/cam0",
        receiveTime: { sec: 1, nsec: 99_000_000 },
        message: {
          timestamp: { sec: 1, nsec: 99_000_000 },
          frame_id: "cam0",
          format: "h264",
          data: nonAnnexB,
        },
        sizeInBytes: nonAnnexB.byteLength,
        schemaName: "foxglove.CompressedVideo",
      },
    ];

    async function* gen(): AsyncIterableIterator<Readonly<IteratorResult>> {
      for (const msgEvent of events) {
        yield { type: "message-event", msgEvent };
      }
    }

    const cursor = new SafeComlinkTransferCursor(new IteratorCursor(gen()));
    const envelope = await cursor.nextBatchWithMeta(500);
    expect(envelope?.results).toHaveLength(4);
    expect(envelope?.nalScanMeta).toHaveLength(4);

    // IDR keyframe
    expect(envelope?.nalScanMeta?.[0]).toMatchObject({
      isKeyframe: true,
      isDisposable: false,
      format: "h264",
      byteLength: idrBytes.byteLength,
    });
    expect((envelope?.nalScanMeta?.[0]?.nalFlags ?? 0) & NalFlags.Keyframe).not.toBe(0);

    // Reference P-frame
    expect(envelope?.nalScanMeta?.[1]).toMatchObject({
      isKeyframe: false,
      isDisposable: false,
      format: "h264",
      byteLength: refPBytes.byteLength,
    });

    // Disposable non-ref B-frame
    expect(envelope?.nalScanMeta?.[2]).toMatchObject({
      isKeyframe: false,
      isDisposable: true,
      format: "h264",
      byteLength: dispBBytes.byteLength,
    });
    expect((envelope?.nalScanMeta?.[2]?.nalFlags ?? 0) & NalFlags.IsBSlice).not.toBe(0);

    // Non-Annex-B frame returns undefined so TopicVideoTrack falls back cleanly.
    expect(envelope?.nalScanMeta?.[3]).toBeUndefined();

    const source = new TestSource();
    source.getBackfillMessages = async () => [events[0]!];
    const worker = new WorkerIterableSourceWorker(source);
    const backfill = await worker.getBackfillMessagesWithMeta({
      topics: mockTopicSelection("/cam0"),
      time: { sec: 1, nsec: 0 },
    });
    expect(backfill.events).toHaveLength(1);
    expect(backfill.nalScanMeta?.[0]?.isKeyframe).toBe(true);
  });

  it("pre-decodes and NAL-scans serialized ROS2 CDR CompressedVideo in WorkerSerializedIterableSourceWorker across packSlab without payload copies", async () => {
    // Encode a ROS2 CDR foxglove_msgs/msg/CompressedVideo message into a shared chunk slab.
    const encodeCdrCompressedVideo = (
      sec: number,
      nsec: number,
      frameId: string,
      data: Uint8Array,
      format: string,
    ): Uint8Array => {
      const enc = new TextEncoder();
      const frameBytes = enc.encode(frameId);
      const formatBytes = enc.encode(format);
      const parts: number[] = [];
      const pushU32 = (v: number) => {
        parts.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
      };
      const align4 = () => {
        // CDR alignment is relative to the 4-byte encapsulation header.
        while ((parts.length - 4) % 4 !== 0) {
          parts.push(0);
        }
      };
      // Encapsulation header: CDR_LE
      parts.push(0x00, 0x01, 0x00, 0x00);
      pushU32(sec);
      pushU32(nsec);
      pushU32(frameBytes.length + 1);
      parts.push(...frameBytes, 0);
      align4();
      pushU32(data.byteLength);
      parts.push(...data);
      align4();
      pushU32(formatBytes.length + 1);
      parts.push(...formatBytes, 0);
      return new Uint8Array(parts);
    };

    const idrPayload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00]);
    const encoded = encodeCdrCompressedVideo(12, 345_000_000, "cam_front", idrPayload, "h264");
    // Place inside a larger chunk slab (byteOffset > 0) so ComlinkTransferIteratorCursor packs it!
    const chunkSlab = new Uint8Array(encoded.byteLength + 32);
    chunkSlab.set(encoded, 16);
    const rawSubarray = chunkSlab.subarray(16, 16 + encoded.byteLength);

    const schemaText = [
      "builtin_interfaces/Time timestamp",
      "string frame_id",
      "uint8[] data",
      "string format",
      "================================================================================",
      "MSG: builtin_interfaces/Time",
      "int32 sec",
      "uint32 nanosec",
    ].join("\n");
    const schemaData = new TextEncoder().encode(schemaText);

    const serializedSource: ISerializedIterableSource = {
      sourceType: "serialized",
      async initialize() {
        return {
          start: { sec: 0, nsec: 0 },
          end: { sec: 20, nsec: 0 },
          topics: [
            {
              name: "/cam_front",
              schemaName: "foxglove_msgs/msg/CompressedVideo",
              messageEncoding: "cdr",
              schemaEncoding: "ros2msg",
              schemaData,
            },
          ],
          topicStats: new Map(),
          profile: undefined,
          problems: [],
          datatypes: new Map(),
          publishersByTopic: new Map(),
        };
      },
      async *messageIterator() {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "/cam_front",
            receiveTime: { sec: 12, nsec: 345_000_000 },
            message: rawSubarray,
            sizeInBytes: rawSubarray.byteLength,
            schemaName: "foxglove_msgs/msg/CompressedVideo",
          },
        };
      },
      async getBackfillMessages() {
        return [];
      },
    };

    const worker = new WorkerSerializedIterableSourceWorker(serializedSource);
    const init = await worker.initialize();
    const cursor = worker.getMessageCursor({ topics: mockTopicSelection("/cam_front") });
    const envelope = await cursor.nextBatchWithOmittedRanges(500);
    expect(envelope?.results).toHaveLength(1);
    const hint = envelope?.videoHints?.[0];
    expect(hint?.nalMeta).toMatchObject({
      isKeyframe: true,
      isDisposable: false,
      format: "h264",
      byteLength: idrPayload.byteLength,
    });
    expect(hint?.preDecoded).toMatchObject({
      timestamp: { sec: 12, nsec: 345_000_000 },
      frame_id: "cam_front",
      format: "h264",
      dataLength: idrPayload.byteLength,
    });

    // Simulate main-thread WorkerSerializedIterableSource attaching the hints onto the packed event
    // and passing it through DeserializingIterableSource.
    const packedResult = envelope!.results[0] as Extract<
      IteratorResult<Uint8Array>,
      { type: "message-event" }
    >;
    attachNalScanMeta(packedResult.msgEvent, hint?.nalMeta);
    attachPreDecodedCompressedVideo(packedResult.msgEvent, hint?.preDecoded);

    const passthroughSerialized: ISerializedIterableSource = {
      sourceType: "serialized",
      initialize: async () => init,
      async *messageIterator() {
        yield packedResult;
      },
      getBackfillMessages: async () => [],
    };
    const deser = new DeserializingIterableSource(passthroughSerialized);
    await deser.initialize();
    const out: MessageEvent[] = [];
    for await (const res of deser.messageIterator({
      topics: mockTopicSelection("/cam_front"),
    })) {
      if (res.type === "message-event") {
        out.push(res.msgEvent);
      }
    }
    expect(out).toHaveLength(1);
    const msg = out[0]!.message as {
      timestamp: { sec: number; nsec: number };
      frame_id: string;
      format: string;
      data: Uint8Array;
    };
    expect(msg.timestamp).toEqual({ sec: 12, nsec: 345_000_000 });
    expect(msg.frame_id).toBe("cam_front");
    expect(msg.format).toBe("h264");
    expect(msg.data).toEqual(idrPayload);
    // Zero-copy subarray of the transferred packed message buffer!
    expect(msg.data.buffer).toBe(packedResult.msgEvent.message.buffer);
    // Non-enumerable Symbol.for("honeybee.nalScanMeta") survived all the way to the consumer!
    expect(getNalScanMeta(out[0])).toEqual(hint?.nalMeta);
    expect(Object.keys(out[0]!)).toEqual([
      "topic",
      "receiveTime",
      "message",
      "sizeInBytes",
      "schemaName",
    ]);

    await cursor.end();
  });

  it("always exposes nextWithMeta/nextBatchWithMeta on WorkerIterableSourceWorker cursor outside DedicatedWorker without leaking Comlink.transfer", async () => {
    const idrBytes = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00]);
    const source = new TestSource();
    source.messageIterator = async function* () {
      yield {
        type: "message-event",
        msgEvent: {
          topic: "/cam0",
          receiveTime: { sec: 1, nsec: 0 },
          message: {
            timestamp: { sec: 1, nsec: 0 },
            frame_id: "cam0",
            format: "h264",
            data: idrBytes,
          },
          sizeInBytes: idrBytes.byteLength,
          schemaName: "foxglove.CompressedVideo",
        },
      };
    };

    const transferMock = jest.mocked(Comlink.transfer);
    transferMock.mockClear();

    const worker = new WorkerIterableSourceWorker(source);
    await worker.initialize();
    const cursor = worker.getMessageCursor({ topics: mockTopicSelection("/cam0") });
    const envelope = await cursor.nextBatchWithMeta(500);
    expect(envelope?.results).toHaveLength(1);
    expect(envelope?.nalScanMeta?.[0]?.isKeyframe).toBe(true);
    // Outside a dedicated worker, Comlink.transfer must NOT be called (avoids transfer cache leaks).
    expect(transferMock).not.toHaveBeenCalled();

    await cursor.end();
    await worker.terminate();
  });

  it("falls back to main-thread deserialization for duplicate/ambiguous topics and custom extra timestamp fields", async () => {
    const idrPayload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00]);
    const schemaText = [
      "builtin_interfaces/Time timestamp",
      "string frame_id",
      "uint8[] data",
      "string format",
      "================================================================================",
      "MSG: builtin_interfaces/Time",
      "int32 sec",
      "uint32 nanosec",
    ].join("\n");
    const schemaData = new TextEncoder().encode(schemaText);

    // Duplicate topic entry in initResult.topics (e.g. non-video followed by video) -> must disable
    // worker prescan for that topic so DeserializingIterableSource's first-valid-wins is authoritative.
    const dupSource: ISerializedIterableSource = {
      sourceType: "serialized",
      async initialize() {
        return {
          start: { sec: 0, nsec: 0 },
          end: { sec: 10, nsec: 0 },
          topics: [
            { name: "/dup_cam", schemaName: "std_msgs/String", messageEncoding: "json" },
            {
              name: "/dup_cam",
              schemaName: "foxglove_msgs/msg/CompressedVideo",
              messageEncoding: "cdr",
              schemaEncoding: "ros2msg",
              schemaData,
            },
          ],
          topicStats: new Map(),
          profile: undefined,
          problems: [],
          datatypes: new Map(),
          publishersByTopic: new Map(),
        };
      },
      async *messageIterator() {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "/dup_cam",
            receiveTime: { sec: 1, nsec: 0 },
            message: new Uint8Array([1, 2, 3, 4]),
            sizeInBytes: 4,
            schemaName: "foxglove_msgs/msg/CompressedVideo",
          },
        };
      },
      async getBackfillMessages() {
        return [];
      },
    };

    const dupWorker = new WorkerSerializedIterableSourceWorker(dupSource);
    await dupWorker.initialize();
    const dupCursor = dupWorker.getMessageCursor({ topics: mockTopicSelection("/dup_cam") });
    const dupBatch = await dupCursor.nextBatchWithOmittedRanges(500);
    expect(dupBatch?.videoHints).toBeUndefined();
    await dupCursor.end();

    // Custom schema with extra field on `timestamp` -> must NOT emit preDecoded (so extra field
    // is never dropped on main thread), while still safely scanning nalMeta!
    const customTimestampSchema = new TextEncoder().encode(
      [
        "foxglove_msgs/CustomTime timestamp",
        "string frame_id",
        "uint8[] data",
        "string format",
        "================================================================================",
        "MSG: foxglove_msgs/CustomTime",
        "int32 sec",
        "uint32 nsec",
        "uint32 extra_tag",
      ].join("\n"),
    );
    const enc = new TextEncoder();
    const parts: number[] = [0x00, 0x01, 0x00, 0x00];
    const pushU32 = (v: number) => {
      parts.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    };
    const align4 = () => {
      while ((parts.length - 4) % 4 !== 0) {
        parts.push(0);
      }
    };
    pushU32(5); // sec
    pushU32(100); // nsec
    pushU32(999); // extra_tag
    const frameBytes = enc.encode("cam_custom");
    pushU32(frameBytes.length + 1);
    parts.push(...frameBytes, 0);
    align4();
    pushU32(idrPayload.byteLength);
    parts.push(...idrPayload);
    align4();
    const fmtBytes = enc.encode("h264");
    pushU32(fmtBytes.length + 1);
    parts.push(...fmtBytes, 0);
    const customEncoded = new Uint8Array(parts);

    const customSource: ISerializedIterableSource = {
      sourceType: "serialized",
      async initialize() {
        return {
          start: { sec: 0, nsec: 0 },
          end: { sec: 10, nsec: 0 },
          topics: [
            {
              name: "/custom_cam",
              schemaName: "foxglove_msgs/msg/CompressedVideo",
              messageEncoding: "cdr",
              schemaEncoding: "ros2msg",
              schemaData: customTimestampSchema,
            },
          ],
          topicStats: new Map(),
          profile: undefined,
          problems: [],
          datatypes: new Map(),
          publishersByTopic: new Map(),
        };
      },
      async *messageIterator() {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "/custom_cam",
            receiveTime: { sec: 5, nsec: 100 },
            message: customEncoded,
            sizeInBytes: customEncoded.byteLength,
            schemaName: "foxglove_msgs/msg/CompressedVideo",
          },
        };
      },
      async getBackfillMessages() {
        return [];
      },
    };

    const customWorker = new WorkerSerializedIterableSourceWorker(customSource);
    await customWorker.initialize();
    const customCursor = customWorker.getMessageCursor({
      topics: mockTopicSelection("/custom_cam"),
    });
    const customBatch = await customCursor.nextBatchWithOmittedRanges(500);
    expect(customBatch?.videoHints?.[0]?.preDecoded).toBeUndefined();
    expect(customBatch?.videoHints?.[0]?.nalMeta?.isKeyframe).toBe(true);
    await customCursor.end();
  });
});
