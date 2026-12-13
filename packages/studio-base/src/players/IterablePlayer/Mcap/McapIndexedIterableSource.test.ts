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

    const source = new McapIndexedIterableSource(reader);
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

  it("orders multi-topic backfill by earliest messageIndexOffset so shared-chunk topics reuse one MessageIndex fetch", async () => {
    const mcapBytes = await buildMultiChunkMcap(
      [
        { topic: "/t1", timeNs: 1_000_000_000n, payloadBytes: 2048, label: "t1" },
        { topic: "/t2", timeNs: 1_100_000_000n, payloadBytes: 2048, label: "t2" },
        { topic: "/t3", timeNs: 1_200_000_000n, payloadBytes: 2048, label: "t3" },
      ],
      64 * 1024,
    );

    const requestedRanges: string[] = [];
    global.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      requestedRanges.push(range);
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);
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
      "https://example.com/multi.mcap",
      128,
      mcapBytes.byteLength,
      undefined,
      { maxCachedBytes: 64 * 1024 },
    );
    const reader = await McapIndexedReader.Initialize({ readable });
    const source = new McapIndexedIterableSource(reader);
    await source.initialize();

    requestedRanges.length = 0;
    // Request topics in reverse channel order (/t3, /t2, /t1) — without ordering this would issue
    // 3 progressively wider MessageIndex Range requests instead of 1.
    const msgs = await source.getBackfillMessages({
      topics: mockTopicSelection("/t3", "/t2", "/t1"),
      time: fromNanoSec(1_500_000_000n),
    });

    expect(msgs.map((m) => m.topic)).toEqual(["/t1", "/t2", "/t3"]);
    // Exactly 2 Range requests total: 1 MessageIndex read + 1 Chunk read (0 duplicate index RTTs).
    expect(requestedRanges).toHaveLength(2);
  });
});
