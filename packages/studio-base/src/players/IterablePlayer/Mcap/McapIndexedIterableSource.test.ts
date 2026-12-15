// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { McapIndexedReader, McapWriter } from "@mcap/core";

import { TempBuffer } from "@foxglove/mcap-support";
import { fromNanoSec } from "@foxglove/rostime";
import { BufferedIterableSource } from "@foxglove/studio-base/players/IterablePlayer/BufferedIterableSource";
import { CoalescingRemoteReadable } from "@foxglove/studio-base/players/IterablePlayer/coScene-shard-manifest/CoalescingRemoteReadable";
import { mockTopicSelection } from "@foxglove/studio-base/test/mocks/mockTopicSelection";

import { McapIndexedIterableSource } from "./McapIndexedIterableSource";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function encodeCdrString(text: string): Uint8Array {
  const utf8 = new TextEncoder().encode(text);
  const lengthWithNull = utf8.byteLength + 1;
  const buf = new Uint8Array(4 + 4 + lengthWithNull);
  buf[0] = 0x00;
  buf[1] = 0x01;
  buf[2] = 0x00;
  buf[3] = 0x00;
  new DataView(buf.buffer).setUint32(4, lengthWithNull, true);
  buf.set(utf8, 8);
  buf[8 + utf8.byteLength] = 0x00;
  return buf;
}

async function buildMultiChunkMcap(
  entries: Array<{ topic: string; timeNs: bigint; payloadBytes: number; label: string }>,
  chunkSize = 4096,
): Promise<Uint8Array> {
  const buffer = new TempBuffer();
  const writer = new McapWriter({
    writable: buffer,
    useChunks: true,
    useSummaryOffsets: true,
    useStatistics: true,
    useMessageIndex: true,
    useChunkIndex: true,
    chunkSize,
  });
  await writer.start({ library: "test", profile: "ros2" });

  const schemaId = await writer.registerSchema({
    name: "std_msgs/msg/String",
    encoding: "ros2msg",
    data: new TextEncoder().encode("string data\n"),
  });
  const channelIdByTopic = new Map<string, number>();
  let seq = 1;
  for (const entry of entries) {
    let channelId = channelIdByTopic.get(entry.topic);
    if (channelId == undefined) {
      channelId = await writer.registerChannel({
        schemaId,
        topic: entry.topic,
        messageEncoding: "cdr",
        metadata: new Map(),
      });
      channelIdByTopic.set(entry.topic, channelId);
    }
    const padded = entry.label.padEnd(entry.payloadBytes, ".");
    await writer.addMessage({
      channelId,
      sequence: seq++,
      logTime: entry.timeNs,
      publishTime: entry.timeNs,
      data: encodeCdrString(padded),
    });
  }

  await writer.end();
  return buffer.get();
}

describe("McapIndexedIterableSource cancellation and read-ahead", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("cancels in-flight Range fetches when getBackfillMessages is aborted and keeps the reader healthy", async () => {
    const mcapBytes = await buildMultiChunkMcap(
      [
        { topic: "/a", timeNs: 1_000_000_000n, payloadBytes: 2500, label: "a-1" },
        { topic: "/a", timeNs: 2_000_000_000n, payloadBytes: 2500, label: "a-2" },
        { topic: "/a", timeNs: 3_000_000_000n, payloadBytes: 2500, label: "a-3" },
      ],
      2048,
    );

    let stallNextFetch = false;
    const stalledSignals: AbortSignal[] = [];
    const requestedLengths: number[] = [];

    global.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);
      requestedLengths.push(end - start + 1);

      if (stallNextFetch) {
        stallNextFetch = false;
        const signal = init?.signal as AbortSignal | undefined;
        if (signal != undefined) {
          stalledSignals.push(signal);
        }
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("signal is aborted without reason", "AbortError"));
            },
            { once: true },
          );
        });
      }

      const slice = mcapBytes.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          "content-range": `bytes ${start}-${end}/${mcapBytes.byteLength}`,
        }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      } as Response;
    });

    const readable = new CoalescingRemoteReadable(
      "https://example.com/test.mini.mcap",
      1024,
      mcapBytes.byteLength,
      undefined,
      { maxCachedBytes: 64 * 1024 },
    );
    const reader = await McapIndexedReader.Initialize({ readable });
    // Configure large playback read-ahead after init to verify backfill uses exact reads.
    readable.setReadAheadBytes(mcapBytes.byteLength);

    const source = new McapIndexedIterableSource(reader, { exactBackfillReads: true });
    await source.initialize();

    requestedLengths.length = 0;
    stallNextFetch = true;
    const abortController = new AbortController();
    const abortedBackfill = source.getBackfillMessages({
      topics: mockTopicSelection("/a"),
      time: fromNanoSec(2_500_000_000n),
      abortSignal: abortController.signal,
    });

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(stalledSignals).toHaveLength(1);
    expect(stalledSignals[0]?.aborted).toBe(false);

    abortController.abort();
    await expect(abortedBackfill).resolves.toEqual([]);
    expect(stalledSignals[0]?.aborted).toBe(true);

    // Reader must remain completely healthy for the replacement seek, and backfill reads must
    // NOT stretch to the full playback read-ahead size.
    requestedLengths.length = 0;
    const nextBackfill = await source.getBackfillMessages({
      topics: mockTopicSelection("/a"),
      time: fromNanoSec(3_000_000_000n),
    });
    expect(nextBackfill).toHaveLength(1);
    expect(nextBackfill[0]?.receiveTime).toEqual(fromNanoSec(3_000_000_000n));
    expect(requestedLengths.length).toBeGreaterThan(0);
    for (const len of requestedLengths) {
      expect(len).toBeLessThan(mcapBytes.byteLength);
    }
  });

  it("cancels in-flight Range fetches via BufferedIterableSource.stopProducer() without blocking", async () => {
    const mcapBytes = await buildMultiChunkMcap(
      [
        { topic: "/cam", timeNs: 1_000_000_000n, payloadBytes: 3000, label: "c1" },
        { topic: "/cam", timeNs: 5_000_000_000n, payloadBytes: 3000, label: "c2" },
        { topic: "/cam", timeNs: 10_000_000_000n, payloadBytes: 3000, label: "c3" },
      ],
      2048,
    );

    let stallAfterInit = false;
    const stalledSignals: AbortSignal[] = [];
    const stallEntered = deferred<void>();

    global.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);

      if (stallAfterInit) {
        const signal = init?.signal as AbortSignal | undefined;
        if (signal != undefined) {
          stalledSignals.push(signal);
        }
        stallEntered.resolve();
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("signal is aborted without reason", "AbortError"));
            },
            { once: true },
          );
        });
      }

      const slice = mcapBytes.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          "content-range": `bytes ${start}-${end}/${mcapBytes.byteLength}`,
        }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      } as Response;
    });

    const readable = new CoalescingRemoteReadable(
      "https://example.com/stream.mini.mcap",
      128,
      mcapBytes.byteLength,
      undefined,
      { maxCachedBytes: 64 * 1024 },
    );
    const reader = await McapIndexedReader.Initialize({ readable });
    readable.setReadAheadBytes(4096);

    const mcapSource = new McapIndexedIterableSource(reader);
    const buffered = new BufferedIterableSource(mcapSource);
    await buffered.initialize();

    // Stall the background producer mid-chunk read and verify stopProducer() unblocks immediately.
    stallAfterInit = true;
    const iter = buffered.messageIterator({
      topics: mockTopicSelection("/cam"),
      start: fromNanoSec(1_000_000_000n),
    });

    await stallEntered.promise;
    expect(stalledSignals).toHaveLength(1);
    expect(stalledSignals[0]?.aborted).toBe(false);

    await buffered.stopProducer();
    expect(stalledSignals[0]?.aborted).toBe(true);
    await iter.return?.();

    // Subsequent reads after abort must succeed cleanly.
    stallAfterInit = false;
    const backfill = await buffered.getBackfillMessages({
      topics: mockTopicSelection("/cam"),
      time: fromNanoSec(10_000_000_000n),
    });
    expect(backfill).toHaveLength(1);
    expect(backfill[0]?.receiveTime).toEqual(fromNanoSec(10_000_000_000n));
  });

  it("preserves single-window read-ahead reuse for multi-topic backfill when maxCachedBytes is unset (ShardManifest regression)", async () => {
    // Simulate a multi-topic shard with 2 chunks where maxCachedBytes is unset (0) and
    // McapIndexedIterableSource uses default options (exactBackfillReads: false).
    // All 6 topics share Chunk 2; Chunk 2 must be fetched only ONCE across all 6 topics.
    const mcapBytes = await buildMultiChunkMcap(
      [
        { topic: "/t1", timeNs: 1_000_000_000n, payloadBytes: 4096, label: "c1-t1" },
        { topic: "/t2", timeNs: 1_000_000_000n, payloadBytes: 4096, label: "c1-t2" },
        { topic: "/t1", timeNs: 5_000_000_000n, payloadBytes: 512, label: "c2-t1" },
        { topic: "/t2", timeNs: 5_100_000_000n, payloadBytes: 512, label: "c2-t2" },
        { topic: "/t3", timeNs: 5_200_000_000n, payloadBytes: 512, label: "c2-t3" },
        { topic: "/t4", timeNs: 5_300_000_000n, payloadBytes: 512, label: "c2-t4" },
        { topic: "/t5", timeNs: 5_400_000_000n, payloadBytes: 512, label: "c2-t5" },
        { topic: "/t6", timeNs: 5_500_000_000n, payloadBytes: 512, label: "c2-t6" },
      ],
      6144,
    );

    const requestedRanges: Array<{ start: number; end: number }> = [];
    global.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);
      requestedRanges.push({ start, end });
      const slice = mcapBytes.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          "content-range": `bytes ${start}-${end}/${mcapBytes.byteLength}`,
        }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      } as Response;
    });

    // maxCachedBytes is intentionally unset (default 0), matching ShardManifestIterableSource.
    const readable = new CoalescingRemoteReadable(
      "https://example.com/tail-shard.mcap",
      128,
      mcapBytes.byteLength,
    );
    const reader = await McapIndexedReader.Initialize({ readable });
    expect(reader.chunkIndexes).toHaveLength(2);
    // Set shard playback read-ahead large enough to cover Chunk 2 + its trailing MessageIndex,
    // without covering the whole file.
    const targetChunk = reader.chunkIndexes[1]!;
    expect(targetChunk.messageIndexOffsets.size).toBe(6);
    const chunkPlusIndexBytes = Number(targetChunk.chunkLength + targetChunk.messageIndexLength);
    readable.setReadAheadBytes(chunkPlusIndexBytes + 512);

    const source = new McapIndexedIterableSource(reader);
    await source.initialize();

    requestedRanges.length = 0;
    const msgs = await source.getBackfillMessages({
      topics: mockTopicSelection("/t6", "/t5", "/t4", "/t3", "/t2", "/t1"),
      time: fromNanoSec(6_000_000_000n),
    });

    expect(msgs.map((m) => m.topic)).toEqual(["/t1", "/t2", "/t3", "/t4", "/t5", "/t6"]);
    // Topic 1 reads MessageIndex N then Chunk N (with readAhead covering Chunk N + MessageIndex N);
    // Topics 2..6 must ALL hit that single active window — zero chunk re-downloads!
    const chunkFetches = requestedRanges.filter(
      (r) => BigInt(r.start) === targetChunk.chunkStartOffset,
    );
    expect(chunkFetches).toHaveLength(1);
    expect(requestedRanges).toHaveLength(2);
  });
});
