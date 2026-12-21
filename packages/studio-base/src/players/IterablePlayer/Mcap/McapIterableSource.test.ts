// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { IWritable, McapWriter } from "@mcap/core";
import { Blob } from "node:buffer";

import { TempBuffer } from "@foxglove/mcap-support";

import { McapIterableSource } from "./McapIterableSource";

const SIMULATED_FILE_SIZE = 144_702_058; // 144.7 MB (matches production .mini.mcap report)

/**
 * Sparse in-memory IWritable that records only written byte segments while allowing virtual gaps
 * so tests can construct a spec-valid 144.7 MB indexed MCAP in milliseconds and kilobytes of RAM.
 */
class SparseMcapBuffer implements IWritable {
  #position = 0n;
  #segments: { start: number; data: Uint8Array }[] = [];

  public position(): bigint {
    return this.#position;
  }

  public async write(data: Uint8Array): Promise<void> {
    if (data.byteLength === 0) {
      return;
    }
    this.#segments.push({
      start: Number(this.#position),
      data: data.slice(),
    });
    this.#position += BigInt(data.byteLength);
  }

  public skipTo(targetOffset: number): void {
    const target = BigInt(targetOffset);
    if (target < this.#position) {
      throw new Error(`Cannot skip backwards from ${this.#position} to ${targetOffset}`);
    }
    this.#position = target;
  }

  public totalSize(): number {
    return Number(this.#position);
  }

  public slice(start: number, end: number): Uint8Array<ArrayBuffer> {
    const length = end - start;
    const output = new Uint8Array(length);
    for (const seg of this.#segments) {
      const segEnd = seg.start + seg.data.byteLength;
      if (segEnd <= start || seg.start >= end) {
        continue;
      }
      const copyStart = Math.max(start, seg.start);
      const copyEnd = Math.min(end, segEnd);
      output.set(seg.data.subarray(copyStart - seg.start, copyEnd - seg.start), copyStart - start);
    }
    return output;
  }
}

async function buildLargeIndexedMcap(): Promise<SparseMcapBuffer> {
  const sparse = new SparseMcapBuffer();
  // Small chunkSize forces each message batch into its own chunk so chunks sit at distinct offsets.
  const writer = new McapWriter({ writable: sparse, chunkSize: 1 });
  await writer.start({ library: "test-suite", profile: "ros2" });

  const schemaId = await writer.registerSchema({
    name: "std_msgs/msg/String",
    encoding: "ros2msg",
    data: new TextEncoder().encode("string data\n"),
  });
  const channelA = await writer.registerChannel({
    schemaId,
    topic: "/topic_a",
    messageEncoding: "cdr",
    metadata: new Map(),
  });
  const channelB = await writer.registerChannel({
    schemaId,
    topic: "/topic_b",
    messageEncoding: "cdr",
    metadata: new Map(),
  });
  const channelUnused = await writer.registerChannel({
    schemaId,
    topic: "/unsubscribed",
    messageEncoding: "cdr",
    metadata: new Map(),
  });

  // Chunk 0 near start of file (t = 1s)
  await writer.addMessage({
    channelId: channelA,
    sequence: 1,
    publishTime: 1_000_000_000n,
    logTime: 1_000_000_000n,
    data: Uint8Array.of(1, 2, 3, 4),
  });

  // Chunk 1 near middle of the 144.7 MB file (t = 50s)
  sparse.skipTo(70_000_000);
  await writer.addMessage({
    channelId: channelB,
    sequence: 2,
    publishTime: 50_000_000_000n,
    logTime: 50_000_000_000n,
    data: Uint8Array.of(5, 6, 7, 8),
  });

  // Unsubscribed topic chunk at 100 MB (t = 75s)
  sparse.skipTo(100_000_000);
  await writer.addMessage({
    channelId: channelUnused,
    sequence: 3,
    publishTime: 75_000_000_000n,
    logTime: 75_000_000_000n,
    data: Uint8Array.of(9, 9, 9, 9),
  });

  // Chunk 2 near end of the 144.7 MB file (t = 100s) so final file size is ~144.7 MB.
  sparse.skipTo(SIMULATED_FILE_SIZE - 10_000);
  await writer.addMessage({
    channelId: channelA,
    sequence: 4,
    publishTime: 100_000_000_000n,
    logTime: 100_000_000_000n,
    data: Uint8Array.of(10, 11, 12, 13),
  });

  await writer.end();
  return sparse;
}

type RecordedRequest = {
  range: string | undefined;
  status: number;
  bytesServed: number;
  aborted: boolean;
};

function installRangeFetchMock(file: SparseMcapBuffer): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  const totalSize = file.totalSize();

  globalThis.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const rangeHeader = new Headers(init?.headers).get("range") ?? undefined;
    const record: RecordedRequest = {
      range: rangeHeader,
      status: 200,
      bytesServed: 0,
      aborted: init?.signal?.aborted ?? false,
    };
    init?.signal?.addEventListener("abort", () => {
      record.aborted = true;
    });
    requests.push(record);

    if (rangeHeader != undefined) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      if (!match) {
        record.status = 416;
        return new Response(undefined, { status: 416 });
      }
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), totalSize - 1);
      const slice = file.slice(start, end + 1);
      record.status = 206;
      record.bytesServed = slice.byteLength;
      return new Response(slice, {
        status: 206,
        headers: {
          "content-range": `bytes ${start}-${end}/${totalSize}`,
          "content-length": String(slice.byteLength),
          "accept-ranges": "bytes",
        },
      });
    }

    // Unranged GET should never happen for an indexed remote MCAP!
    record.status = 200;
    record.bytesServed = totalSize;
    return new Response(undefined, {
      status: 200,
      headers: {
        "content-length": String(totalSize),
        "accept-ranges": "bytes",
      },
    });
  });

  return requests;
}

describe("McapIterableSource", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns an appropriate error message for an empty MCAP file", async () => {
    const tempBuffer = new TempBuffer();

    const writer = new McapWriter({ writable: tempBuffer });
    await writer.start({ library: "", profile: "" });
    await writer.end();

    const source = new McapIterableSource({
      type: "file",
      // the global Blob definition exists in type definitions, but the constructor is
      // not available at runtime. We use node:buffer's Blob to test here, but the
      // type is technically not compatible with the global Blob type, so we cast
      // to get around this.
      file: new Blob([Uint8Array.from(tempBuffer.get())]) as unknown as globalThis.Blob,
    });
    const { problems } = await source.initialize();
    expect(problems).toEqual([
      {
        message: "This file contains no messages.",
        messageKey: "fileContainsNoMessages",
        severity: "warn",
      },
    ]);
  });

  it("loads a 144.7 MB indexed remote MCAP with exact ranges, zero 200 GETs, zero aborts, and cache reuse on seeks", async () => {
    const mcapFile = await buildLargeIndexedMcap();
    expect(mcapFile.totalSize()).toBeGreaterThan(144_000_000);
    const requests = installRangeFetchMock(mcapFile);

    const source = new McapIterableSource({
      type: "url",
      url: "https://tos.example.com/large.mini.mcap",
    });

    const init = await source.initialize();
    // Wait a tick to ensure no background read-ahead requests are fired after summary finishes.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(init.topics.map((t) => t.name)).toEqual(["/topic_a", "/topic_b", "/unsubscribed"]);
    expect(init.start).toEqual({ sec: 1, nsec: 0 });
    expect(init.end).toEqual({ sec: 100, nsec: 0 });

    // Assert initialization fired zero unranged 200 GETs, zero aborts, and zero large/full-file ranges.
    const initRequests = [...requests];
    expect(initRequests.filter((r) => r.range == undefined || r.status === 200)).toEqual([]);
    expect(initRequests.filter((r) => r.aborted)).toEqual([]);
    const totalInitBytes = initRequests.reduce((sum, r) => sum + r.bytesServed, 0);
    expect(totalInitBytes).toBeLessThan(16 * 1024);
    expect(Math.max(...initRequests.map((r) => r.bytesServed))).toBeLessThan(16 * 1024);

    // Read only /topic_a at t = 1s (Chunk 0 near start of file).
    const firstMessages = [];
    for await (const result of source.messageIterator({
      topics: new Map([["/topic_a", { topic: "/topic_a" }]]),
      start: { sec: 0, nsec: 0 },
      end: { sec: 10, nsec: 0 },
    })) {
      if (result.type === "message-event") {
        firstMessages.push(result.msgEvent);
      }
    }
    expect(firstMessages).toHaveLength(1);
    expect(firstMessages[0]?.message).toEqual(Uint8Array.of(1, 2, 3, 4));
    const afterChunk0RequestCount = requests.length;

    // Seek forward ~144 MB to t = 100s (Chunk 2 near end of file).
    const seekMessages = [];
    for await (const result of source.messageIterator({
      topics: new Map([["/topic_a", { topic: "/topic_a" }]]),
      start: { sec: 90, nsec: 0 },
      end: { sec: 110, nsec: 0 },
    })) {
      if (result.type === "message-event") {
        seekMessages.push(result.msgEvent);
      }
    }
    expect(seekMessages).toHaveLength(1);
    expect(seekMessages[0]?.message).toEqual(Uint8Array.of(10, 11, 12, 13));
    expect(requests.length).toBeGreaterThan(afterChunk0RequestCount);

    // Re-read Chunk 0 -> served completely from RemoteFileReadable LRU cache (0 new HTTP requests).
    const beforeCachedReread = requests.length;
    const rereadMessages = [];
    for await (const result of source.messageIterator({
      topics: new Map([["/topic_a", { topic: "/topic_a" }]]),
      start: { sec: 0, nsec: 0 },
      end: { sec: 10, nsec: 0 },
    })) {
      if (result.type === "message-event") {
        rereadMessages.push(result.msgEvent);
      }
    }
    expect(rereadMessages).toHaveLength(1);
    expect(requests.length).toBe(beforeCachedReread);

    // Backfill for /topic_b at t = 60s -> reads only Chunk 1 near 70 MB (never touches /unsubscribed chunk).
    const backfill = await source.getBackfillMessages({
      topics: new Map([["/topic_b", { topic: "/topic_b" }]]),
      time: { sec: 60, nsec: 0 },
    });
    expect(backfill).toHaveLength(1);
    expect(backfill[0]?.message).toEqual(Uint8Array.of(5, 6, 7, 8));

    // Across the entire session (init + read + 144 MB seek + cached reread + backfill):
    // 0 unranged 200 GETs, 0 aborted requests, 0 large/full-file range requests, and total bytes tiny!
    expect(requests.filter((r) => r.range == undefined || r.status === 200)).toEqual([]);
    expect(requests.filter((r) => r.aborted)).toEqual([]);
    const totalSessionBytes = requests.reduce((sum, r) => sum + r.bytesServed, 0);
    expect(totalSessionBytes).toBeLessThan(64 * 1024);

    await source.terminate();
  });

  it("does not download the whole file if the server ignores the header range", async () => {
    const ranges: (string | undefined)[] = [];
    globalThis.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? undefined;
      ranges.push(range);
      if (range === "bytes=0-0") {
        return new Response(Uint8Array.of(0x89), {
          status: 206,
          headers: { "content-range": `bytes 0-0/${SIMULATED_FILE_SIZE}` },
        });
      }
      return new Response(new Uint8Array(1024), { status: 200 });
    });
    const source = new McapIterableSource({ type: "url", url: "https://example.com/indexed.mcap" });
    try {
      await expect(source.initialize()).rejects.toThrow(/exceeded 17 bytes/);
      expect(ranges).toStrictEqual(["bytes=0-0", "bytes=0-16"]);
    } finally {
      await source.terminate();
    }
  });

  it("retries a failed index range once without starting a full-file download", async () => {
    const ranges: (string | undefined)[] = [];
    globalThis.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? undefined;
      ranges.push(range);
      if (range === "bytes=0-0") {
        return new Response(Uint8Array.of(0x89), {
          status: 206,
          headers: { "content-range": `bytes 0-0/${SIMULATED_FILE_SIZE}` },
        });
      }
      throw new Error("connection lost");
    });
    const source = new McapIterableSource({ type: "url", url: "https://example.com/indexed.mcap" });
    try {
      await expect(source.initialize()).rejects.toThrow(/connection lost/);
      expect(ranges).toStrictEqual(["bytes=0-0", "bytes=0-16", "bytes=0-16"]);
    } finally {
      await source.terminate();
    }
  });

  it("aborts in-flight range reads on terminate() without falling back to an unranged full-file GET", async () => {
    const requestedRanges: (string | undefined)[] = [];
    let abortObserved = false;

    globalThis.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const rangeHeader = new Headers(init?.headers).get("range") ?? undefined;
      requestedRanges.push(rangeHeader);

      if (rangeHeader === "bytes=0-0") {
        return new Response(new Uint8Array([0x89]), {
          status: 206,
          headers: {
            "content-range": `bytes 0-0/${SIMULATED_FILE_SIZE}`,
            "content-length": "1",
          },
        });
      }

      // Hang the header read so terminate() can abort it in-flight.
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          abortObserved = true;
          reject(new Error("aborted"));
        });
      });
    });

    const source = new McapIterableSource({
      type: "url",
      url: "https://tos.example.com/slow.mini.mcap",
    });

    const initPromise = source.initialize();
    // Wait until the header read (second fetch) is in-flight.
    for (let i = 0; i < 10 && requestedRanges.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(requestedRanges).toEqual(["bytes=0-0", "bytes=0-16"]);

    await source.terminate();

    await expect(initPromise).rejects.toThrow("McapIterableSource has been terminated");
    expect(abortObserved).toBe(true);
    // Crucial: must NOT have fired an unranged fallback fetch(source.url) after termination!
    expect(requestedRanges).toEqual(["bytes=0-0", "bytes=0-16"]);
  });

  it.each(["backfill", "iteration"])(
    "aborts a stalled %s Range and retries the same seek without terminating the source",
    async (operation) => {
      const file = await buildLargeIndexedMcap();
      const requests = installRangeFetchMock(file);
      const source = new McapIterableSource({
        type: "url",
        url: "https://example.com/record.mcap",
      });
      await source.initialize();
      const fetchRange = globalThis.fetch;
      let entered!: () => void;
      const reading = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let stalled: AbortSignal | undefined;
      let range: string | undefined;
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (stalled != undefined) {
          return await fetchRange(input, init);
        }
        stalled = init?.signal ?? undefined;
        range = new Headers(init?.headers).get("range") ?? undefined;
        entered();
        return await new Promise<Response>((_, reject) => {
          stalled?.addEventListener("abort", () => {
            reject(new DOMException("cancelled", "AbortError"));
          });
        });
      });
      const read = async (abortSignal?: AbortSignal) => {
        const topics = new Map([["/topic_a", { topic: "/topic_a" }]]);
        const time = { sec: 10, nsec: 0 };
        if (operation === "backfill") {
          return (await source.getBackfillMessages({ topics, time, abortSignal })).length;
        }
        for await (const event of source.messageIterator({
          topics,
          start: { sec: 0, nsec: 0 },
          end: time,
          consumptionType: "full",
          abortSignal,
        })) {
          if (event.type === "message-event") {
            return 1;
          }
        }
        return 0;
      };
      const controller = new AbortController();
      const old = read(controller.signal);
      await reading;
      controller.abort();
      await expect(old).resolves.toBe(0);
      expect(stalled?.aborted).toBe(true);
      requests.length = 0;
      await expect(read()).resolves.toBe(1);
      expect(range).toMatch(/^bytes=/);
      expect(requests[0]?.range).toBe(range);
      await source.terminate();
    },
  );

  it("aborts in-flight chunk reads when terminate() is called during iteration", async () => {
    const mcapFile = await buildLargeIndexedMcap();
    const totalSize = mcapFile.totalSize();
    let holdNextRead = false;
    let chunkAbortObserved = false;

    globalThis.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const rangeHeader = new Headers(init?.headers).get("range") ?? undefined;
      if (holdNextRead) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            chunkAbortObserved = true;
            reject(new Error("aborted"));
          });
        });
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader ?? "");
      if (!match) {
        return new Response(undefined, { status: 416 });
      }
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), totalSize - 1);
      const slice = mcapFile.slice(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          "content-range": `bytes ${start}-${end}/${totalSize}`,
          "content-length": String(slice.byteLength),
        },
      });
    });

    const source = new McapIterableSource({
      type: "url",
      url: "https://tos.example.com/playback.mini.mcap",
    });
    await source.initialize();

    holdNextRead = true;
    const iter = source.messageIterator({
      topics: new Map([["/topic_a", { topic: "/topic_a" }]]),
      start: { sec: 0, nsec: 0 },
      end: { sec: 10, nsec: 0 },
    });
    const nextPromise = iter.next();
    await new Promise((resolve) => setTimeout(resolve, 10));

    await source.terminate();

    await expect(nextPromise).rejects.toThrow("The remote MCAP reader has been disposed");
    expect(chunkAbortObserved).toBe(true);
  });

  it("falls back to streaming unindexed remote MCAP files cleanly", async () => {
    const tempBuffer = new TempBuffer();
    const writer = new McapWriter({
      writable: tempBuffer,
      useChunks: false,
      useChunkIndex: false,
      useMessageIndex: false,
      useStatistics: false,
      useSummaryOffsets: false,
      repeatSchemas: false,
      repeatChannels: false,
    });
    await writer.start({ library: "test-unindexed", profile: "ros2" });
    const schemaId = await writer.registerSchema({
      name: "std_msgs/msg/String",
      encoding: "ros2msg",
      data: new TextEncoder().encode("string data\n"),
    });
    const channelId = await writer.registerChannel({
      schemaId,
      topic: "/unindexed_topic",
      messageEncoding: "cdr",
      metadata: new Map(),
    });
    await writer.addMessage({
      channelId,
      sequence: 1,
      publishTime: 2_000_000_000n,
      logTime: 2_000_000_000n,
      data: Uint8Array.of(42),
    });
    await writer.end();

    const bytes = Uint8Array.from(tempBuffer.get());
    globalThis.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const rangeHeader = new Headers(init?.headers).get("range");
      if (rangeHeader != undefined) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        const start = Number(match![1]);
        const end = Math.min(Number(match![2]), bytes.byteLength - 1);
        const slice = bytes.slice(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            "content-range": `bytes ${start}-${end}/${bytes.byteLength}`,
            "content-length": String(slice.byteLength),
          },
        });
      }
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-length": String(bytes.byteLength),
          "accept-ranges": "bytes",
        },
      });
    });

    const source = new McapIterableSource({
      type: "url",
      url: "https://example.com/unindexed.mcap",
    });
    const init = await source.initialize();

    expect((console.error as jest.Mock).mock.calls).toEqual([
      [expect.objectContaining({ message: expect.stringContaining("File is not indexed") })],
    ]);
    (console.error as jest.Mock).mockClear();

    expect(init.topics.map((t) => t.name)).toEqual(["/unindexed_topic"]);
    expect(init.problems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: "This file is unindexed. Unindexed files may have degraded performance.",
        }),
      ]),
    );
    await source.terminate();
  });
});
