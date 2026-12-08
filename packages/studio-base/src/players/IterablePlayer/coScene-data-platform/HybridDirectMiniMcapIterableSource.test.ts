// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { McapWriter } from "@mcap/core";

import { TempBuffer } from "@foxglove/mcap-support";
import { fromNanoSec } from "@foxglove/rostime";
import { MessageEvent } from "@foxglove/studio";
import {
  IIterableSource,
  Initalization,
  IteratorResult,
} from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import { mockTopicSelection } from "@foxglove/studio-base/test/mocks/mockTopicSelection";

import { HybridDirectMiniMcapIterableSource } from "./HybridDirectMiniMcapIterableSource";

function encodeCdrString(text: string): Uint8Array {
  const utf8 = new TextEncoder().encode(text);
  const lengthWithNull = utf8.byteLength + 1;
  const buf = new Uint8Array(4 + 4 + lengthWithNull);
  // CDR little-endian encapsulation header
  buf[0] = 0x00;
  buf[1] = 0x01;
  buf[2] = 0x00;
  buf[3] = 0x00;
  new DataView(buf.buffer).setUint32(4, lengthWithNull, true);
  buf.set(utf8, 8);
  buf[8 + utf8.byteLength] = 0x00;
  return buf;
}

type FixtureChannel = {
  topic: string;
  schemaName?: string;
  messages: Array<{ timeNs: bigint; text: string }>;
};

async function buildIndexedMcap(
  channels: FixtureChannel[],
  options?: { useSummary?: boolean },
): Promise<Uint8Array> {
  const buffer = new TempBuffer();
  const useSummary = options?.useSummary !== false;
  const writer = new McapWriter({
    writable: buffer,
    useChunks: useSummary,
    useSummaryOffsets: useSummary,
    useStatistics: useSummary,
    useMessageIndex: useSummary,
    useChunkIndex: useSummary,
  });
  await writer.start({ library: "test", profile: "ros2" });

  for (const ch of channels) {
    const schemaId = await writer.registerSchema({
      name: ch.schemaName ?? "std_msgs/msg/String",
      encoding: "ros2msg",
      data: new TextEncoder().encode("string data\n"),
    });
    const channelId = await writer.registerChannel({
      schemaId,
      topic: ch.topic,
      messageEncoding: "cdr",
      metadata: new Map(),
    });
    let seq = 1;
    for (const msg of ch.messages) {
      await writer.addMessage({
        channelId,
        sequence: seq++,
        logTime: msg.timeNs,
        publishTime: msg.timeNs,
        data: encodeCdrString(msg.text),
      });
    }
  }

  await writer.end();
  return buffer.get();
}

function makeRangeFetch(files: Record<string, Uint8Array | "fail" | "hang" | "http200">) {
  const requestedRangesByUrl = new Map<string, string[]>();
  const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const entry = files[url];
    if (entry == undefined || entry === "fail") {
      throw new TypeError(`Network error for ${url}`);
    }
    if (entry === "hang") {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("signal is aborted without reason", "AbortError"));
          },
          { once: true },
        );
      });
    }
    if (entry === "http200") {
      const cancel = jest.fn().mockResolvedValue(undefined);
      return {
        ok: true,
        status: 200,
        body: { cancel },
      } as unknown as Response;
    }

    const headers = new Headers(init?.headers);
    const range = headers.get("range");
    if (range == undefined) {
      throw new Error(`Expected Range header for ${url}`);
    }
    const list = requestedRangesByUrl.get(url) ?? [];
    list.push(range);
    requestedRangesByUrl.set(url, list);

    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) {
      return { ok: false, status: 400, statusText: "Bad Request" } as Response;
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    const slice = entry.subarray(start, end + 1);
    return {
      ok: true,
      status: 206,
      arrayBuffer: async () =>
        slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
    } as Response;
  });

  return { fetchMock, requestedRangesByUrl };
}

function makeFakeRawFallbackSource(args: {
  initResult?: Partial<Initalization>;
  messages?: MessageEvent[];
  backfillMessages?: MessageEvent[];
  initError?: Error;
  streamError?: Error;
  backfillError?: Error;
}): {
  source: IIterableSource;
  initialize: jest.Mock;
  messageIterator: jest.Mock;
  getBackfillMessages: jest.Mock;
  terminate: jest.Mock;
} {
  const initialize = jest.fn(async (): Promise<Initalization> => {
    if (args.initError) {
      throw args.initError;
    }
    return {
      start: { sec: 1, nsec: 0 },
      end: { sec: 10, nsec: 0 },
      topics: [],
      topicStats: new Map(),
      datatypes: new Map(),
      profile: "ros2",
      problems: [],
      publishersByTopic: new Map(),
      ...args.initResult,
    };
  });

  const messageIterator = jest.fn(async function* (): AsyncIterableIterator<
    Readonly<IteratorResult>
  > {
    if (args.streamError) {
      throw args.streamError;
    }
    for (const msgEvent of args.messages ?? []) {
      yield { type: "message-event", msgEvent };
    }
  });

  const getBackfillMessages = jest.fn(async (): Promise<MessageEvent[]> => {
    if (args.backfillError) {
      throw args.backfillError;
    }
    return args.backfillMessages ?? [];
  });

  const terminate = jest.fn(async () => {});

  return {
    source: {
      initialize,
      messageIterator,
      getBackfillMessages,
      terminate,
    },
    initialize,
    messageIterator,
    getBackfillMessages,
    terminate,
  };
}

describe("HybridDirectMiniMcapIterableSource", () => {
  const originalFetch = global.fetch;
  const miniUrl = "https://storage.example.com/HY-CJ-260721-10-P2-27-VBR-crf-23-full.mini.mcap";
  const rawUrl = "https://storage.example.com/HY-CJ-260721-10-P2-27.mcap";

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("discovers deduplicated raw-only topics and keeps DataPlatform at 0 calls when only mini topics are subscribed", async () => {
    const miniBytes = await buildIndexedMcap([
      {
        topic: "/cam/h264",
        messages: [
          { timeNs: 1_000_000_000n, text: "mini-cam-1" },
          { timeNs: 3_000_000_000n, text: "mini-cam-3" },
        ],
      },
      {
        topic: "/joint_states",
        messages: [{ timeNs: 2_000_000_000n, text: "mini-joint-2" }],
      },
    ]);
    const rawBytes = await buildIndexedMcap([
      {
        topic: "/cam/compressed",
        messages: [{ timeNs: 1_500_000_000n, text: "raw-jpeg-1.5" }],
      },
      {
        // Duplicate scalar topic present in both files: must stay owned by mini.mcap
        topic: "/joint_states",
        messages: [{ timeNs: 2_000_000_000n, text: "raw-joint-2" }],
      },
    ]);

    const { fetchMock } = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes });
    global.fetch = fetchMock;

    const createRawFallbackSource = jest.fn();
    const ensureSyncMedia = jest.fn(async () => {});

    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: {
        url: miniUrl,
        sizeBytes: miniBytes.byteLength,
        displayName: "HY-CJ-260721-10-P2-27-VBR-crf-23-full.mini.mcap",
      },
      pairedRawFile: {
        url: rawUrl,
        sizeBytes: rawBytes.byteLength,
        displayName: "HY-CJ-260721-10-P2-27.mcap",
      },
      createRawFallbackSource,
      ensureSyncMedia,
    });

    const init = await source.initialize();
    const topicNames = init.topics.map((t) => t.name).sort();
    expect(topicNames).toEqual(["/cam/compressed", "/cam/h264", "/joint_states"]);
    // No duplicate /joint_states entries
    expect(init.topics.filter((t) => t.name === "/joint_states")).toHaveLength(1);
    expect(init.topicStats.get("/cam/compressed")).toEqual({ numMessages: 1 });

    // Subscribe to mini topics + an unknown topic from a shared layout: 0 backend calls!
    const results: IteratorResult[] = [];
    for await (const item of source.messageIterator({
      topics: mockTopicSelection("/cam/h264", "/joint_states", "/absent_layout_topic"),
      start: fromNanoSec(0n),
      end: fromNanoSec(5_000_000_000n),
    })) {
      results.push(item);
    }

    expect(createRawFallbackSource).not.toHaveBeenCalled();
    expect(ensureSyncMedia).not.toHaveBeenCalled();
    expect(
      results.map((r) =>
        r.type === "message-event"
          ? { topic: r.msgEvent.topic, data: (r.msgEvent.message as { data: string }).data }
          : r.type,
      ),
    ).toEqual([
      { topic: "/cam/h264", data: "mini-cam-1" },
      { topic: "/joint_states", data: "mini-joint-2" },
      { topic: "/cam/h264", data: "mini-cam-3" },
    ]);

    const backfill = await source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264", "/joint_states"),
      time: fromNanoSec(2_500_000_000n),
    });
    expect(createRawFallbackSource).not.toHaveBeenCalled();
    expect(backfill.map((m) => (m.message as { data: string }).data)).toEqual([
      "mini-cam-1",
      "mini-joint-2",
    ]);
  });

  it("lazily awaits syncMedia and initializes DataPlatform when a raw-only topic is subscribed", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "mini-1" }] },
    ]);
    const rawBytes = await buildIndexedMcap([
      { topic: "/cam/compressed", messages: [{ timeNs: 1_500_000_000n, text: "raw-1.5" }] },
    ]);

    const { fetchMock } = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes });
    global.fetch = fetchMock;

    const callOrder: string[] = [];
    const ensureSyncMedia = jest.fn(async () => {
      callOrder.push("ensureSyncMedia");
    });
    const fakeFallback = makeFakeRawFallbackSource({
      messages: [
        {
          topic: "/cam/compressed",
          receiveTime: fromNanoSec(1_500_000_000n),
          message: { data: "streamed-raw-1.5" },
          sizeInBytes: 16,
          schemaName: "std_msgs/msg/String",
        },
      ],
    });
    fakeFallback.initialize.mockImplementation(async () => {
      callOrder.push("rawSource.initialize");
      return {
        start: fromNanoSec(1_000_000_000n),
        end: fromNanoSec(2_000_000_000n),
        topics: [],
        topicStats: new Map(),
        datatypes: new Map(),
        profile: "ros2",
        problems: [],
        publishersByTopic: new Map(),
      };
    });

    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      createRawFallbackSource: () => fakeFallback.source,
      ensureSyncMedia,
    });

    await source.initialize();
    expect(ensureSyncMedia).not.toHaveBeenCalled();
    expect(fakeFallback.initialize).not.toHaveBeenCalled();

    const results: IteratorResult[] = [];
    for await (const item of source.messageIterator({
      topics: mockTopicSelection("/cam/compressed"),
      start: fromNanoSec(0n),
      end: fromNanoSec(5_000_000_000n),
    })) {
      results.push(item);
    }

    expect(callOrder).toEqual(["ensureSyncMedia", "rawSource.initialize"]);
    expect(fakeFallback.messageIterator).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      type: "message-event",
      msgEvent: {
        topic: "/cam/compressed",
        message: { data: "streamed-raw-1.5" },
      },
    });
  });

  it("merges mini.mcap and raw-only topics in timestamp order for both messageIterator and backfill", async () => {
    const miniBytes = await buildIndexedMcap([
      {
        topic: "/cam/h264",
        messages: [
          { timeNs: 1_000_000_000n, text: "mini-1.0" },
          { timeNs: 3_000_000_000n, text: "mini-3.0" },
        ],
      },
    ]);
    const rawBytes = await buildIndexedMcap([
      {
        topic: "/lidar/points",
        messages: [
          { timeNs: 2_000_000_000n, text: "raw-2.0" },
          { timeNs: 4_000_000_000n, text: "raw-4.0" },
        ],
      },
    ]);

    const { fetchMock } = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes });
    global.fetch = fetchMock;

    const fakeFallback = makeFakeRawFallbackSource({
      messages: [
        {
          topic: "/lidar/points",
          receiveTime: fromNanoSec(2_000_000_000n),
          message: { data: "raw-2.0" },
          sizeInBytes: 8,
          schemaName: "std_msgs/msg/String",
        },
        {
          topic: "/lidar/points",
          receiveTime: fromNanoSec(4_000_000_000n),
          message: { data: "raw-4.0" },
          sizeInBytes: 8,
          schemaName: "std_msgs/msg/String",
        },
      ],
      backfillMessages: [
        {
          topic: "/lidar/points",
          receiveTime: fromNanoSec(2_000_000_000n),
          message: { data: "backfill-raw-2.0" },
          sizeInBytes: 8,
          schemaName: "std_msgs/msg/String",
        },
      ],
    });

    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      createRawFallbackSource: () => fakeFallback.source,
    });

    await source.initialize();

    const merged: Array<{ topic: string; data: string }> = [];
    for await (const item of source.messageIterator({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(5_000_000_000n),
    })) {
      if (item.type === "message-event") {
        merged.push({
          topic: item.msgEvent.topic,
          data: (item.msgEvent.message as { data: string }).data,
        });
      }
    }

    expect(merged).toEqual([
      { topic: "/cam/h264", data: "mini-1.0" },
      { topic: "/lidar/points", data: "raw-2.0" },
      { topic: "/cam/h264", data: "mini-3.0" },
      { topic: "/lidar/points", data: "raw-4.0" },
    ]);

    // Raw fallback was only asked for raw-only topics, not /cam/h264
    const fallbackIteratorTopics = Array.from(
      (fakeFallback.messageIterator.mock.calls[0]?.[0]?.topics as Map<string, unknown>).keys(),
    );
    expect(fallbackIteratorTopics).toEqual(["/lidar/points"]);

    const backfill = await source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      time: fromNanoSec(2_500_000_000n),
    });
    expect(
      backfill.map((m) => ({ topic: m.topic, data: (m.message as { data: string }).data })),
    ).toEqual([
      { topic: "/cam/h264", data: "mini-1.0" },
      { topic: "/lidar/points", data: "backfill-raw-2.0" },
    ]);
  });

  it("isolates raw-only fallback errors without crashing mini.mcap playback", async () => {
    const miniBytes = await buildIndexedMcap([
      {
        topic: "/cam/h264",
        messages: [
          { timeNs: 1_000_000_000n, text: "mini-1.0" },
          { timeNs: 2_000_000_000n, text: "mini-2.0" },
        ],
      },
    ]);
    const rawBytes = await buildIndexedMcap([
      { topic: "/lidar/points", messages: [{ timeNs: 1_500_000_000n, text: "raw-1.5" }] },
    ]);

    const { fetchMock } = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes });
    global.fetch = fetchMock;

    const failingFallback = makeFakeRawFallbackSource({
      streamError: new Error("getStreams 503"),
      backfillError: new Error("backfill 503"),
    });

    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      createRawFallbackSource: () => failingFallback.source,
    });

    await source.initialize();

    const results: IteratorResult[] = [];
    for await (const item of source.messageIterator({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(5_000_000_000n),
    })) {
      results.push(item);
    }

    const messageEvents = results.filter((r) => r.type === "message-event");
    const problems = results.filter((r) => r.type === "problem");
    expect(messageEvents).toHaveLength(2);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      type: "problem",
      problem: { severity: "warn" },
    });

    // Backfill still returns mini.mcap messages even if raw-only backfill fails
    const backfill = await source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      time: fromNanoSec(1_500_000_000n),
    });
    expect(backfill).toHaveLength(1);
    expect(backfill[0]?.topic).toBe("/cam/h264");
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("continues playing mini.mcap normally when paired raw summary discovery fails or times out", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "mini-only" }] },
    ]);

    // Case 1: paired raw fetch fails
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: "fail" }).fetchMock;
    const sourceFail = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: 700_000_000, displayName: "raw.mcap" },
    });
    const initFail = await sourceFail.initialize();
    expect(initFail.topics.map((t) => t.name)).toEqual(["/cam/h264"]);

    // Case 2: paired raw fetch times out
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: "hang" }).fetchMock;
    const sourceTimeout = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: 700_000_000, displayName: "raw.mcap" },
      rawSummaryTimeoutMs: 30,
    });
    const initTimeout = await sourceTimeout.initialize();
    expect(initTimeout.topics.map((t) => t.name)).toEqual(["/cam/h264"]);

    const msgs: IteratorResult[] = [];
    for await (const item of sourceTimeout.messageIterator({
      topics: mockTopicSelection("/cam/h264"),
      start: fromNanoSec(0n),
      end: fromNanoSec(2_000_000_000n),
    })) {
      msgs.push(item);
    }
    expect(msgs).toHaveLength(1);
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("rejects initialization when mini.mcap is unindexed or Range fails so factory can fall back cleanly", async () => {
    const unindexedMini = await buildIndexedMcap(
      [{ topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "unindexed" }] }],
      { useSummary: false },
    );

    global.fetch = makeRangeFetch({ [miniUrl]: unindexedMini }).fetchMock;
    const unindexedSource = new HybridDirectMiniMcapIterableSource({
      miniFile: {
        url: miniUrl,
        sizeBytes: unindexedMini.byteLength,
        displayName: "unindexed.mini.mcap",
      },
    });
    await expect(unindexedSource.initialize()).rejects.toThrow();

    global.fetch = makeRangeFetch({ [miniUrl]: "http200" }).fetchMock;
    const noRangeSource = new HybridDirectMiniMcapIterableSource({
      miniFile: {
        url: miniUrl,
        sizeBytes: 100_000,
        displayName: "norange.mini.mcap",
      },
    });
    await expect(noRangeSource.initialize()).rejects.toThrow("HTTP 206");
  });
});
