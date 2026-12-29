// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";
import { McapChunkBuilder, McapIndexedReader, McapRecordBuilder, McapWriter } from "@mcap/core";

import { TempBuffer } from "@foxglove/mcap-support";
import { fromNanoSec } from "@foxglove/rostime";
import { MessageEvent } from "@foxglove/studio";
import { BufferedIterableSource } from "@foxglove/studio-base/players/IterablePlayer/BufferedIterableSource";
import {
  IIterableSource,
  Initalization,
  IteratorResult,
} from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import { IterablePlayer } from "@foxglove/studio-base/players/IterablePlayer/IterablePlayer";
import { PlayerPresence, PlayerProblem, PlayerState } from "@foxglove/studio-base/players/types";
import CoSceneConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import { mockTopicSelection } from "@foxglove/studio-base/test/mocks/mockTopicSelection";

import { DataPlatformIterableSource } from "./DataPlatformIterableSource";
import {
  HYBRID_RAW_FALLBACK_PROBLEM_ID,
  HybridDirectMiniMcapIterableSource,
  initialize as initializeHybridSource,
  MINI_READABLE_MAX_CACHED_BYTES,
  rawFallbackProblemId,
  type HybridDirectMiniMcapWorkerCallbacks,
  type RawFallbackSourceHooks,
} from "./HybridDirectMiniMcapIterableSource";

async function drainIterator(iter: AsyncIterable<unknown>): Promise<void> {
  for await (const item of iter) {
    void item;
  }
}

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
  messageEncoding?: string;
  schemaEncoding?: string;
  schemaText?: string;
  messages: Array<{ timeNs: bigint; text: string }>;
};

async function buildIndexedMcap(
  channels: FixtureChannel[],
  options?: {
    useSummary?: boolean;
    useStatistics?: boolean;
    useMessageIndex?: boolean;
    chunkSize?: number;
  },
): Promise<Uint8Array> {
  const buffer = new TempBuffer();
  const useSummary = options?.useSummary !== false;
  const writer = new McapWriter({
    writable: buffer,
    useChunks: useSummary,
    useSummaryOffsets: useSummary,
    useStatistics: options?.useStatistics ?? useSummary,
    useMessageIndex: options?.useMessageIndex ?? useSummary,
    useChunkIndex: useSummary,
    chunkSize: options?.chunkSize,
  });
  await writer.start({ library: "test", profile: "ros2" });

  for (const ch of channels) {
    const schemaId = await writer.registerSchema({
      name: ch.schemaName ?? "std_msgs/msg/String",
      encoding: ch.schemaEncoding ?? "ros2msg",
      data: new TextEncoder().encode(ch.schemaText ?? "string data\n"),
    });
    const channelId = await writer.registerChannel({
      schemaId,
      topic: ch.topic,
      messageEncoding: ch.messageEncoding ?? "cdr",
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

function makeRangeFetch(
  files: Record<string, Uint8Array | "fail" | "hang" | "http200" | "http403">,
) {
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
    if (entry === "http403") {
      const cancel = jest.fn().mockResolvedValue(undefined);
      return {
        ok: false,
        status: 403,
        statusText: "Forbidden",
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
      headers: new Headers({
        "content-range": `bytes ${start}-${end}/${entry.byteLength}`,
      }),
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
  hangStream?: boolean;
  hangAfterFirstMessage?: boolean;
}): {
  source: IIterableSource;
  initialize: jest.Mock;
  messageIterator: jest.Mock;
  getBackfillMessages: jest.Mock;
  terminate: jest.Mock;
  lastStreamAbortSignal: () => AbortSignal | undefined;
} {
  let latestAbortSignal: AbortSignal | undefined;

  const initialize = jest.fn(async (): Promise<Initalization> => {
    if (args.initError) {
      throw args.initError;
    }
    const inferredTopicNames = new Set<string>();
    for (const msg of args.messages ?? []) {
      inferredTopicNames.add(msg.topic);
    }
    for (const msg of args.backfillMessages ?? []) {
      inferredTopicNames.add(msg.topic);
    }
    const defaultTopics = Array.from(inferredTopicNames).map((name) => ({
      name,
      schemaName: "std_msgs/msg/String",
    }));
    return {
      start: { sec: 1, nsec: 0 },
      end: { sec: 10, nsec: 0 },
      topics: defaultTopics,
      topicStats: new Map(),
      datatypes: new Map(),
      profile: "ros2",
      problems: [],
      publishersByTopic: new Map(),
      ...args.initResult,
    };
  });

  const messageIterator = jest.fn(async function* (iterArgs: {
    abortSignal?: AbortSignal;
  }): AsyncIterableIterator<Readonly<IteratorResult>> {
    latestAbortSignal = iterArgs.abortSignal;
    if (args.streamError) {
      throw args.streamError;
    }
    if (args.hangStream === true) {
      await new Promise<void>((_resolve, reject) => {
        iterArgs.abortSignal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("signal is aborted without reason", "AbortError"));
          },
          { once: true },
        );
      });
    }
    for (const msgEvent of args.messages ?? []) {
      yield { type: "message-event", msgEvent };
      if (args.hangAfterFirstMessage === true) {
        await new Promise<void>((_resolve, reject) => {
          iterArgs.abortSignal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("signal is aborted without reason", "AbortError"));
            },
            { once: true },
          );
        });
      }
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
    lastStreamAbortSignal: () => latestAbortSignal,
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
        topics: [{ name: "/cam/compressed", schemaName: "std_msgs/msg/String" }],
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

  it("reports clearable problems for both stream and backfill failures and clears them on recovery", async () => {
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

    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes }).fetchMock;

    let failStream = true;
    let failBackfill = true;
    const rawSource: IIterableSource = {
      initialize: jest.fn(async () => ({
        start: fromNanoSec(1_000_000_000n),
        end: fromNanoSec(2_000_000_000n),
        topics: [{ name: "/lidar/points", schemaName: "std_msgs/msg/String" }],
        topicStats: new Map(),
        datatypes: new Map(),
        profile: "ros2",
        problems: [],
        publishersByTopic: new Map(),
      })),
      messageIterator: jest.fn(async function* () {
        if (failStream) {
          throw new Error("getStreams 503");
        }
        yield {
          type: "message-event" as const,
          msgEvent: {
            topic: "/lidar/points",
            receiveTime: fromNanoSec(1_500_000_000n),
            message: { data: "recovered-raw-1.5" },
            sizeInBytes: 8,
            schemaName: "std_msgs/msg/String",
          },
        };
      }),
      getBackfillMessages: jest.fn(async () => {
        if (failBackfill) {
          throw new Error("backfill 503");
        }
        return [
          {
            topic: "/lidar/points",
            receiveTime: fromNanoSec(1_500_000_000n),
            message: { data: "recovered-backfill-1.5" },
            sizeInBytes: 8,
            schemaName: "std_msgs/msg/String",
          },
        ];
      }),
    };

    const problemUpdates: Array<{ id: string; problem: PlayerProblem | undefined }> = [];
    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      createRawFallbackSource: () => rawSource,
      reportProblem: (id, problem) => {
        problemUpdates.push({ id, problem });
      },
    });

    await source.initialize();

    const streamProblemId = rawFallbackProblemId("stream", "/lidar/points");
    const backfillProblemId = rawFallbackProblemId("backfill", "/lidar/points");

    // 1. Stream failure reports warning via reportProblem while mini.mcap keeps playing
    const firstStream: IteratorResult[] = [];
    for await (const item of source.messageIterator({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(5_000_000_000n),
    })) {
      firstStream.push(item);
    }
    expect(firstStream.filter((r) => r.type === "message-event")).toHaveLength(2);
    expect(problemUpdates.at(-1)).toMatchObject({
      id: streamProblemId,
      problem: { severity: "warn" },
    });

    // 2. Subsequent healthy stream clears the stream problem
    failStream = false;
    const recoveredStream: IteratorResult[] = [];
    for await (const item of source.messageIterator({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(5_000_000_000n),
    })) {
      recoveredStream.push(item);
    }
    expect(recoveredStream.filter((r) => r.type === "message-event")).toHaveLength(3);
    expect(problemUpdates.at(-1)).toEqual({
      id: streamProblemId,
      problem: undefined,
    });

    // 3. Backfill failure reports warning instead of silently swallowing it, while returning mini backfill
    const failedBackfill = await source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      time: fromNanoSec(1_500_000_000n),
    });
    expect(failedBackfill.map((m) => m.topic)).toEqual(["/cam/h264"]);
    expect(problemUpdates.at(-1)).toMatchObject({
      id: backfillProblemId,
      problem: { severity: "warn" },
    });

    // 4. Subsequent healthy backfill clears the backfill problem
    failBackfill = false;
    const recoveredBackfill = await source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      time: fromNanoSec(1_500_000_000n),
    });
    expect(recoveredBackfill.map((m) => m.topic)).toEqual(["/cam/h264", "/lidar/points"]);
    expect(problemUpdates.at(-1)).toEqual({
      id: backfillProblemId,
      problem: undefined,
    });

    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("scopes problems per topic and operation and propagates underlying stream/backfill problems without premature clearing", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "mini-1.0" }] },
    ]);
    const rawBytes = await buildIndexedMcap([
      { topic: "/topicA", messages: [{ timeNs: 1_000_000_000n, text: "a" }] },
      { topic: "/topicB", messages: [{ timeNs: 1_000_000_000n, text: "b" }] },
    ]);
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes }).fetchMock;

    let failTopicAStream = true;
    let emitUnderlyingStreamProblem = false;
    let emitUnderlyingBackfillProblem = false;
    let capturedHooks: RawFallbackSourceHooks | undefined;

    const rawSource: IIterableSource = {
      initialize: jest.fn(async () => ({
        start: fromNanoSec(1_000_000_000n),
        end: fromNanoSec(2_000_000_000n),
        topics: [
          { name: "/topicA", schemaName: "std_msgs/msg/String" },
          { name: "/topicB", schemaName: "std_msgs/msg/String" },
        ],
        topicStats: new Map(),
        datatypes: new Map(),
        profile: "ros2",
        problems: [],
        publishersByTopic: new Map(),
      })),
      messageIterator: jest.fn(async function* (iterArgs: {
        topics: ReadonlyMap<string, unknown>;
      }) {
        if (iterArgs.topics.has("/topicA") && failTopicAStream) {
          throw new Error("topicA stream 503");
        }
        if (iterArgs.topics.has("/topicA") && emitUnderlyingStreamProblem) {
          yield {
            type: "problem" as const,
            connectionId: 7,
            topic: "/topicA",
            problem: { severity: "error" as const, message: "deserialize failed on /topicA" },
          };
          return;
        }
        for (const topic of iterArgs.topics.keys()) {
          yield {
            type: "message-event" as const,
            msgEvent: {
              topic,
              receiveTime: fromNanoSec(1_000_000_000n),
              message: { data: `ok-${topic}` },
              sizeInBytes: 8,
              schemaName: "std_msgs/msg/String",
            },
          };
        }
      }),
      getBackfillMessages: jest.fn(
        async (backfillArgs: {
          topics: ReadonlyMap<string, unknown>;
          abortSignal?: AbortSignal;
        }) => {
          if (emitUnderlyingBackfillProblem && backfillArgs.topics.has("/topicB")) {
            capturedHooks?.onBackfillProblem(
              { severity: "error", message: "corrupt backfill payload on /topicB" },
              "/topicB",
              ["/topicB"],
              backfillArgs.abortSignal,
            );
            return [];
          }
          return Array.from(backfillArgs.topics.keys()).map((topic) => ({
            topic,
            receiveTime: fromNanoSec(1_000_000_000n),
            message: { data: `bf-${topic}` },
            sizeInBytes: 8,
            schemaName: "std_msgs/msg/String",
          }));
        },
      ),
    };

    const activeProblems = new Map<string, PlayerProblem>();
    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      createRawFallbackSource: (hooks) => {
        capturedHooks = hooks;
        return rawSource;
      },
      reportProblem: (id, problem) => {
        if (problem == undefined) {
          activeProblems.delete(id);
        } else {
          activeProblems.set(id, problem);
        }
      },
    });
    await source.initialize();

    const topicAStreamId = rawFallbackProblemId("stream", "/topicA");
    const topicBBackfillId = rawFallbackProblemId("backfill", "/topicB");

    // 1. /topicA stream fails -> problem recorded under /topicA stream key
    await drainIterator(
      source.messageIterator({
        topics: mockTopicSelection("/topicA"),
        start: fromNanoSec(0n),
        end: fromNanoSec(2_000_000_000n),
      }),
    );
    expect(activeProblems.has(topicAStreamId)).toBe(true);

    // 2. Unrelated healthy /topicB backfill AND /topicB stream must NOT clear /topicA's problem
    await source.getBackfillMessages({
      topics: mockTopicSelection("/topicB"),
      time: fromNanoSec(1_500_000_000n),
    });
    await drainIterator(
      source.messageIterator({
        topics: mockTopicSelection("/topicB"),
        start: fromNanoSec(0n),
        end: fromNanoSec(2_000_000_000n),
      }),
    );
    expect(activeProblems.has(topicAStreamId)).toBe(true);

    // 3. Even /topicA healthy backfill must NOT clear /topicA's stream problem
    await source.getBackfillMessages({
      topics: mockTopicSelection("/topicA"),
      time: fromNanoSec(1_500_000_000n),
    });
    expect(activeProblems.has(topicAStreamId)).toBe(true);

    // 4. Underlying stream problem on /topicA is preserved (not cleared when generator finishes)
    failTopicAStream = false;
    emitUnderlyingStreamProblem = true;
    await drainIterator(
      source.messageIterator({
        topics: mockTopicSelection("/topicA"),
        start: fromNanoSec(0n),
        end: fromNanoSec(2_000_000_000n),
      }),
    );
    expect(activeProblems.get(topicAStreamId)?.message).toContain("deserialize failed on /topicA");

    // 5. Healthy /topicA stream finally clears /topicA's stream problem
    emitUnderlyingStreamProblem = false;
    await drainIterator(
      source.messageIterator({
        topics: mockTopicSelection("/topicA"),
        start: fromNanoSec(0n),
        end: fromNanoSec(2_000_000_000n),
      }),
    );
    expect(activeProblems.has(topicAStreamId)).toBe(false);

    // 6. Underlying backfill problem on /topicB is surfaced and preserved until healthy /topicB backfill
    emitUnderlyingBackfillProblem = true;
    await source.getBackfillMessages({
      topics: mockTopicSelection("/topicB"),
      time: fromNanoSec(1_500_000_000n),
    });
    expect(activeProblems.get(topicBBackfillId)?.message).toContain(
      "corrupt backfill payload on /topicB",
    );

    emitUnderlyingBackfillProblem = false;
    await source.getBackfillMessages({
      topics: mockTopicSelection("/topicB"),
      time: fromNanoSec(1_500_000_000n),
    });
    expect(activeProblems.has(topicBBackfillId)).toBe(false);

    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("bounds slow/stalled raw streams so mini.mcap cameras never deadlock and aborts stuck raw init on abortSignal", async () => {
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

    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes }).fetchMock;

    // Case A: Stalled raw stream (hangs before first message) times out, aborts raw branch,
    // emits warning, and allows all mini.mcap frames to stream cleanly.
    const stalledFallback = makeFakeRawFallbackSource({
      initResult: { topics: [{ name: "/lidar/points", schemaName: "std_msgs/msg/String" }] },
      hangStream: true,
    });
    const reportedProblems: Array<PlayerProblem | undefined> = [];
    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      rawStreamTimeoutMs: 40,
      createRawFallbackSource: () => stalledFallback.source,
      reportProblem: (_id, problem) => {
        reportedProblems.push(problem);
      },
    });
    await source.initialize();

    const streamed: string[] = [];
    for await (const item of source.messageIterator({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(5_000_000_000n),
    })) {
      if (item.type === "message-event") {
        streamed.push((item.msgEvent.message as { data: string }).data);
      }
    }
    expect(streamed).toEqual(["mini-1.0", "mini-2.0"]);
    expect(stalledFallback.lastStreamAbortSignal()?.aborted).toBe(true);
    expect(reportedProblems.at(-1)).toMatchObject({ severity: "warn" });
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();

    // Case B: Caller abortSignal cancels pending ensureSyncMedia / raw init immediately
    // without waiting for rawInitTimeoutMs and without emitting a spurious warning.
    const abortableProblems: Array<PlayerProblem | undefined> = [];
    let releaseSync!: () => void;
    const hungSync = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const abortableSource = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      rawInitTimeoutMs: 5_000,
      ensureSyncMedia: async () => {
        await hungSync;
      },
      createRawFallbackSource: () => makeFakeRawFallbackSource({}).source,
      reportProblem: (_id, problem) => {
        abortableProblems.push(problem);
      },
    });
    await abortableSource.initialize();

    const callerAbort = new AbortController();
    const iter = abortableSource.messageIterator({
      topics: mockTopicSelection("/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(5_000_000_000n),
      abortSignal: callerAbort.signal,
    });
    const nextPromise = iter.next();
    await Promise.resolve();
    callerAbort.abort();

    const nextResult = await nextPromise;
    expect(nextResult.done).toBe(true);
    expect(abortableProblems).toEqual([]);
    releaseSync();

    // Case C: Mid-stream stall (raw yields 1 message, then hangs on subsequent next())
    // aborts raw branch after rawStreamTimeoutMs and lets remaining mini.mcap frames finish.
    const midStallFallback = makeFakeRawFallbackSource({
      messages: [
        {
          topic: "/lidar/points",
          receiveTime: fromNanoSec(1_500_000_000n),
          message: { data: "raw-1.5" },
          sizeInBytes: 8,
          schemaName: "std_msgs/msg/String",
        },
      ],
      hangAfterFirstMessage: true,
    });
    const midStallProblems: Array<PlayerProblem | undefined> = [];
    const midStallSource = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      rawStreamTimeoutMs: 40,
      createRawFallbackSource: () => midStallFallback.source,
      reportProblem: (_id, problem) => {
        midStallProblems.push(problem);
      },
    });
    await midStallSource.initialize();

    const midStreamed: string[] = [];
    for await (const item of midStallSource.messageIterator({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(5_000_000_000n),
    })) {
      if (item.type === "message-event") {
        midStreamed.push((item.msgEvent.message as { data: string }).data);
      }
    }
    expect(midStreamed).toEqual(["mini-1.0", "raw-1.5", "mini-2.0"]);
    expect(midStallFallback.lastStreamAbortSignal()?.aborted).toBe(true);
    expect(midStallProblems.at(-1)).toMatchObject({ severity: "warn" });
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("never deadlocks mini.mcap when a non-cooperative raw async generator ignores abortSignal on first packet or mid-stream", async () => {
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
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes }).fetchMock;

    // Non-cooperative generator #1: hangs forever on first .next() and ignores abortSignal
    const nonCooperativeFirstSource: IIterableSource = {
      initialize: jest.fn(async () => ({
        start: fromNanoSec(1_000_000_000n),
        end: fromNanoSec(2_000_000_000n),
        topics: [{ name: "/lidar/points", schemaName: "std_msgs/msg/String" }],
        topicStats: new Map(),
        datatypes: new Map(),
        profile: "ros2",
        problems: [],
        publishersByTopic: new Map(),
      })),
      messageIterator: jest.fn(async function* () {
        // Deliberately ignores abortSignal and never resolves
        await new Promise<void>(() => {});
        yield { type: "stamp" as const, stamp: fromNanoSec(0n) };
      }),
      getBackfillMessages: jest.fn(async () => []),
    };

    const sourceFirst = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      rawStreamTimeoutMs: 30,
      createRawFallbackSource: () => nonCooperativeFirstSource,
    });
    await sourceFirst.initialize();

    const firstOut: string[] = [];
    for await (const item of sourceFirst.messageIterator({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(5_000_000_000n),
    })) {
      if (item.type === "message-event") {
        firstOut.push((item.msgEvent.message as { data: string }).data);
      }
    }
    expect(firstOut).toEqual(["mini-1.0", "mini-2.0"]);

    // Non-cooperative generator #2: yields 1 raw message, then hangs forever ignoring abortSignal
    const nonCooperativeMidSource: IIterableSource = {
      initialize: jest.fn(async () => ({
        start: fromNanoSec(1_000_000_000n),
        end: fromNanoSec(2_000_000_000n),
        topics: [{ name: "/lidar/points", schemaName: "std_msgs/msg/String" }],
        topicStats: new Map(),
        datatypes: new Map(),
        profile: "ros2",
        problems: [],
        publishersByTopic: new Map(),
      })),
      messageIterator: jest.fn(async function* () {
        yield {
          type: "message-event" as const,
          msgEvent: {
            topic: "/lidar/points",
            receiveTime: fromNanoSec(1_500_000_000n),
            message: { data: "raw-1.5" },
            sizeInBytes: 8,
            schemaName: "std_msgs/msg/String",
          },
        };
        // Deliberately ignores abortSignal and never resolves
        await new Promise<never>(() => {});
      }),
      getBackfillMessages: jest.fn(async () => []),
    };

    const sourceMid = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      rawStreamTimeoutMs: 30,
      createRawFallbackSource: () => nonCooperativeMidSource,
    });
    await sourceMid.initialize();

    const midOut: string[] = [];
    for await (const item of sourceMid.messageIterator({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(5_000_000_000n),
    })) {
      if (item.type === "message-event") {
        midOut.push((item.msgEvent.message as { data: string }).data);
      }
    }
    expect(midOut).toEqual(["mini-1.0", "raw-1.5", "mini-2.0"]);
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("prevents timed-out raw initialization attempts from overwriting a newer retry or leaking on terminate", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "mini-1.0" }] },
    ]);
    const rawBytes = await buildIndexedMcap([
      { topic: "/lidar/points", messages: [{ timeNs: 1_500_000_000n, text: "raw-1.5" }] },
    ]);
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes }).fetchMock;

    let resolveLateSource1Init!: () => void;
    const lateSource1Terminate = jest.fn(async () => {});
    const lateSource1: IIterableSource = {
      initialize: jest.fn(async () => {
        await new Promise<void>((resolve) => {
          resolveLateSource1Init = resolve;
        });
        return {
          start: fromNanoSec(1_000_000_000n),
          end: fromNanoSec(2_000_000_000n),
          topics: [{ name: "/lidar/points", schemaName: "std_msgs/msg/String" }],
          topicStats: new Map(),
          datatypes: new Map(),
          profile: "ros2",
          problems: [],
          publishersByTopic: new Map(),
        };
      }),
      messageIterator: jest.fn(async function* () {
        yield {
          type: "message-event" as const,
          msgEvent: {
            topic: "/lidar/points",
            receiveTime: fromNanoSec(1_500_000_000n),
            message: { data: "stale-source1" },
            sizeInBytes: 8,
            schemaName: "std_msgs/msg/String",
          },
        };
      }),
      getBackfillMessages: jest.fn(async () => []),
      terminate: lateSource1Terminate,
    };

    const freshSource2Terminate = jest.fn(async () => {});
    const freshSource2: IIterableSource = {
      initialize: jest.fn(async () => ({
        start: fromNanoSec(1_000_000_000n),
        end: fromNanoSec(2_000_000_000n),
        topics: [{ name: "/lidar/points", schemaName: "std_msgs/msg/String" }],
        topicStats: new Map(),
        datatypes: new Map(),
        profile: "ros2",
        problems: [],
        publishersByTopic: new Map(),
      })),
      messageIterator: jest.fn(async function* () {
        yield {
          type: "message-event" as const,
          msgEvent: {
            topic: "/lidar/points",
            receiveTime: fromNanoSec(1_500_000_000n),
            message: { data: "fresh-source2" },
            sizeInBytes: 8,
            schemaName: "std_msgs/msg/String",
          },
        };
      }),
      getBackfillMessages: jest.fn(async () => []),
      terminate: freshSource2Terminate,
    };

    const syncAbortSignals: Array<AbortSignal | undefined> = [];
    let attempt = 0;
    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      rawInitTimeoutMs: 30,
      ensureSyncMedia: async (signal) => {
        syncAbortSignals.push(signal);
      },
      createRawFallbackSource: () => {
        attempt += 1;
        return attempt === 1 ? lateSource1 : freshSource2;
      },
    });
    await source.initialize();

    // 1. First attempt times out -> attempt #1 abort signal is aborted
    await drainIterator(
      source.messageIterator({
        topics: mockTopicSelection("/lidar/points"),
        start: fromNanoSec(0n),
        end: fromNanoSec(2_000_000_000n),
      }),
    );
    expect(syncAbortSignals[0]?.aborted).toBe(true);

    // 2. Retry succeeds with freshSource2
    const retryOut: string[] = [];
    for await (const item of source.messageIterator({
      topics: mockTopicSelection("/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(2_000_000_000n),
    })) {
      if (item.type === "message-event") {
        retryOut.push((item.msgEvent.message as { data: string }).data);
      }
    }
    expect(retryOut).toEqual(["fresh-source2"]);

    // 3. Stale source1 finally resolves late -> must be terminated and NOT overwrite freshSource2
    resolveLateSource1Init();
    await Promise.resolve();
    await Promise.resolve();
    expect(lateSource1Terminate).toHaveBeenCalledTimes(1);

    const postLateOut: string[] = [];
    for await (const item of source.messageIterator({
      topics: mockTopicSelection("/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(2_000_000_000n),
    })) {
      if (item.type === "message-event") {
        postLateOut.push((item.msgEvent.message as { data: string }).data);
      }
    }
    expect(postLateOut).toEqual(["fresh-source2"]);

    // 4. Terminating HybridDirectMiniMcapIterableSource terminates freshSource2 cleanly
    await source.terminate();
    expect(freshSource2Terminate).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("refreshes expired pre-signed URLs on HTTP 403 for both mini.mcap and paired raw .mcap", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "refreshed-mini" }] },
    ]);
    const rawBytes = await buildIndexedMcap([
      { topic: "/cam/compressed", messages: [{ timeNs: 1_500_000_000n, text: "refreshed-raw" }] },
    ]);

    const expiredMiniUrl = `${miniUrl}?sig=expired`;
    const freshMiniUrl = `${miniUrl}?sig=fresh`;
    const expiredRawUrl = `${rawUrl}?sig=expired`;
    const freshRawUrl = `${rawUrl}?sig=fresh`;

    global.fetch = makeRangeFetch({
      [expiredMiniUrl]: "http403",
      [freshMiniUrl]: miniBytes,
      [expiredRawUrl]: "http403",
      [freshRawUrl]: rawBytes,
    }).fetchMock;

    const refreshMiniUrl = jest.fn(async () => freshMiniUrl);
    const refreshPairedRawUrl = jest.fn(async () => freshRawUrl);

    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: expiredMiniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: {
        url: expiredRawUrl,
        sizeBytes: rawBytes.byteLength,
        displayName: "raw.mcap",
      },
      refreshMiniUrl,
      refreshPairedRawUrl,
    });

    const init = await source.initialize();
    expect(init.topics.map((t) => t.name).sort()).toEqual(["/cam/compressed", "/cam/h264"]);
    expect(refreshMiniUrl).toHaveBeenCalledTimes(1);
    expect(refreshPairedRawUrl).toHaveBeenCalledTimes(1);
  });

  it("fails closed on initialize when paired raw summary discovery fails, times out, or is unindexed", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "mini-only" }] },
    ]);
    const unindexedRaw = await buildIndexedMcap(
      [{ topic: "/cam/compressed", messages: [{ timeNs: 1_500_000_000n, text: "raw" }] }],
      { useSummary: false },
    );

    // Case 1: paired raw network failure
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: "fail" }).fetchMock;
    const sourceFail = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: 700_000_000, displayName: "raw.mcap" },
    });
    await expect(sourceFail.initialize()).rejects.toThrow();

    // Case 2: paired raw summary timeout
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: "hang" }).fetchMock;
    const sourceTimeout = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: 700_000_000, displayName: "raw.mcap" },
      rawSummaryTimeoutMs: 30,
    });
    await expect(sourceTimeout.initialize()).rejects.toThrow("timed out");

    // Case 3: paired raw MCAP is unindexed
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: unindexedRaw }).fetchMock;
    const sourceUnindexed = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: unindexedRaw.byteLength, displayName: "raw.mcap" },
    });
    await expect(sourceUnindexed.initialize()).rejects.toThrow();

    // Case 4: paired raw MCAP contains a raw-only channel with unparseable schema/encoding
    const badSchemaRaw = await buildIndexedMcap([
      {
        topic: "/cam/h264",
        messages: [{ timeNs: 1_000_000_000n, text: "shared" }],
      },
      {
        topic: "/broken/raw_only",
        messageEncoding: "unsupported-encoding",
        schemaEncoding: "unsupported-schema-encoding",
        messages: [{ timeNs: 1_000_000_000n, text: "bad" }],
      },
    ]);
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: badSchemaRaw }).fetchMock;
    const sourceBadSchema = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: badSchemaRaw.byteLength, displayName: "raw.mcap" },
    });
    await expect(sourceBadSchema.initialize()).rejects.toThrow("initialization error");
  });

  it("validates shared-topic schema.data bytes, duplicate channels, and strict shared-topic edge time coverage", async () => {
    const miniBytes = await buildIndexedMcap([
      {
        topic: "/joint_states",
        schemaName: "std_msgs/msg/String",
        schemaText: "string data\n",
        messages: [
          { timeNs: 10_000_000_000n, text: "m1" },
          { timeNs: 20_000_000_000n, text: "m2" },
        ],
      },
    ]);

    // Case 1: Incompatible schemaName on shared topic -> reject for fallback
    const mismatchedSchemaRaw = await buildIndexedMcap([
      {
        topic: "/joint_states",
        schemaName: "sensor_msgs/msg/JointState",
        messages: [{ timeNs: 15_000_000_000n, text: "r1" }],
      },
    ]);
    global.fetch = makeRangeFetch({
      [miniUrl]: miniBytes,
      [rawUrl]: mismatchedSchemaRaw,
    }).fetchMock;
    await expect(
      new HybridDirectMiniMcapIterableSource({
        miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
        pairedRawFile: {
          url: rawUrl,
          sizeBytes: mismatchedSchemaRaw.byteLength,
          displayName: "raw.mcap",
        },
      }).initialize(),
    ).rejects.toThrow("incompatible channel/schema");

    // Case 2: Same schemaName/encoding but DIFFERENT schema.data bytes -> reject for fallback
    const differentSchemaBytesRaw = await buildIndexedMcap([
      {
        topic: "/joint_states",
        schemaName: "std_msgs/msg/String",
        schemaText: "string data\nint32 extra_field\n",
        messages: [{ timeNs: 15_000_000_000n, text: "r1" }],
      },
    ]);
    global.fetch = makeRangeFetch({
      [miniUrl]: miniBytes,
      [rawUrl]: differentSchemaBytesRaw,
    }).fetchMock;
    await expect(
      new HybridDirectMiniMcapIterableSource({
        miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
        pairedRawFile: {
          url: rawUrl,
          sizeBytes: differentSchemaBytesRaw.byteLength,
          displayName: "raw.mcap",
        },
      }).initialize(),
    ).rejects.toThrow("incompatible channel/schema");

    // Case 3: Duplicate channel on shared topic where 2nd channel has incompatible schema -> reject
    const duplicateIncompatibleChannelRaw = await buildIndexedMcap([
      {
        topic: "/joint_states",
        schemaName: "std_msgs/msg/String",
        schemaText: "string data\n",
        messages: [{ timeNs: 12_000_000_000n, text: "r1" }],
      },
      {
        topic: "/joint_states",
        schemaName: "std_msgs/msg/String",
        schemaText: "string other_field\n",
        messages: [{ timeNs: 15_000_000_000n, text: "r2" }],
      },
    ]);
    global.fetch = makeRangeFetch({
      [miniUrl]: miniBytes,
      [rawUrl]: duplicateIncompatibleChannelRaw,
    }).fetchMock;
    await expect(
      new HybridDirectMiniMcapIterableSource({
        miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
        pairedRawFile: {
          url: rawUrl,
          sizeBytes: duplicateIncompatibleChannelRaw.byteLength,
          displayName: "raw.mcap",
        },
      }).initialize(),
    ).rejects.toThrow("incompatible channel/schema");

    // Case 4: Shared topic extends 1s BEFORE mini start (left edge!) -> reject (no 5s silent truncation)
    const leftEdgeRaw = await buildIndexedMcap([
      {
        topic: "/joint_states",
        schemaName: "std_msgs/msg/String",
        schemaText: "string data\n",
        messages: [
          { timeNs: 9_000_000_000n, text: "before-mini" },
          { timeNs: 20_000_000_000n, text: "in-mini" },
        ],
      },
    ]);
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: leftEdgeRaw }).fetchMock;
    await expect(
      new HybridDirectMiniMcapIterableSource({
        miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
        pairedRawFile: { url: rawUrl, sizeBytes: leftEdgeRaw.byteLength, displayName: "raw.mcap" },
      }).initialize(),
    ).rejects.toThrow("does not cover shared-topic raw chunk");

    // Case 5: Shared topic extends 1s AFTER mini end (right edge!) -> reject (no 5s silent truncation)
    const rightEdgeRaw = await buildIndexedMcap([
      {
        topic: "/joint_states",
        schemaName: "std_msgs/msg/String",
        schemaText: "string data\n",
        messages: [
          { timeNs: 10_000_000_000n, text: "in-mini" },
          { timeNs: 21_000_000_000n, text: "after-mini" },
        ],
      },
    ]);
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rightEdgeRaw }).fetchMock;
    await expect(
      new HybridDirectMiniMcapIterableSource({
        miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
        pairedRawFile: {
          url: rawUrl,
          sizeBytes: rightEdgeRaw.byteLength,
          displayName: "raw.mcap",
        },
      }).initialize(),
    ).rejects.toThrow("does not cover shared-topic raw chunk");

    // Case 6: Raw-only topic chunk extends beyond mini bounds -> ALLOWED and expands timeline
    const rawOnlyExtendedRaw = await buildIndexedMcap([
      {
        topic: "/lidar/points",
        schemaName: "std_msgs/msg/String",
        schemaText: "string data\n",
        messages: [
          { timeNs: 5_000_000_000n, text: "early-lidar" },
          { timeNs: 25_000_000_000n, text: "late-lidar" },
        ],
      },
    ]);
    global.fetch = makeRangeFetch({
      [miniUrl]: miniBytes,
      [rawUrl]: rawOnlyExtendedRaw,
    }).fetchMock;
    const init = await new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: {
        url: rawUrl,
        sizeBytes: rawOnlyExtendedRaw.byteLength,
        displayName: "raw.mcap",
      },
    }).initialize();
    expect(init.start).toEqual(fromNanoSec(5_000_000_000n));
    expect(init.end).toEqual(fromNanoSec(25_000_000_000n));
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

  it("wires worker initialize() callbacks and clears problems via IterablePlayer.setProblem", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "mini-1" }] },
    ]);
    const expiredUrl = `${miniUrl}?sig=expired`;
    const freshUrl = `${miniUrl}?sig=fresh`;
    global.fetch = makeRangeFetch({
      [expiredUrl]: "http403",
      [freshUrl]: miniBytes,
    }).fetchMock;

    const releaseProxy = jest.fn();
    const reportProblem = jest.fn(async () => {});
    const callbacks = {
      ensureSyncMedia: jest.fn(async () => {}),
      cancelSyncMedia: jest.fn(),
      refreshMiniUrl: jest.fn(async () => freshUrl),
      cancelRefreshMiniUrl: jest.fn(),
      refreshPairedRawUrl: jest.fn(async () => rawUrl),
      cancelRefreshPairedRawUrl: jest.fn(),
      reportProblem,
      [Comlink.releaseProxy]: releaseProxy,
    } as unknown as Comlink.Remote<HybridDirectMiniMcapWorkerCallbacks>;

    const source = initializeHybridSource(
      {
        hybridDirectMiniMcap: {
          miniFile: {
            url: expiredUrl,
            sizeBytes: miniBytes.byteLength,
            displayName: "drive.mini.mcap",
          },
        },
      },
      callbacks,
    );

    const player = new IterablePlayer({
      source,
      sourceId: "coscene-data-platform",
      enablePreload: false,
    });

    const emittedStates: PlayerState[] = [];
    let resolvePresent!: () => void;
    const presentPromise = new Promise<void>((resolve) => {
      resolvePresent = resolve;
    });
    let resolveProblemAdded!: () => void;
    const problemAddedPromise = new Promise<void>((resolve) => {
      resolveProblemAdded = resolve;
    });
    let resolveProblemCleared!: () => void;
    const problemClearedPromise = new Promise<void>((resolve) => {
      resolveProblemCleared = resolve;
    });
    let sawProblem = false;

    player.setListener(async (state) => {
      emittedStates.push(state);
      if (state.presence === PlayerPresence.PRESENT) {
        resolvePresent();
      }
      if ((state.problems?.length ?? 0) > 0) {
        sawProblem = true;
        resolveProblemAdded();
      } else if (sawProblem && (state.problems?.length ?? 0) === 0) {
        resolveProblemCleared();
      }
    });

    await presentPromise;
    player.setProblem(HYBRID_RAW_FALLBACK_PROBLEM_ID, {
      severity: "warn",
      message: "raw fallback timed out",
    });
    await problemAddedPromise;
    expect(emittedStates.at(-1)?.problems).toEqual([
      { severity: "warn", message: "raw fallback timed out" },
    ]);

    player.setProblem(HYBRID_RAW_FALLBACK_PROBLEM_ID, undefined);
    await problemClearedPromise;
    expect(emittedStates.at(-1)?.problems).toEqual([]);
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();

    await player.close();
    await player.isClosed;
    // Allow IterablePlayer's 100ms START_DELAY_MS timer to settle before Jest exits
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(releaseProxy).toHaveBeenCalledTimes(1);
  });

  it("validates per-topic shared coverage: catches internal gaps, per-topic endpoints inside global mini range, message count drops, and missing statistics/message indexes", async () => {
    // Topic /clock spans 0..100s in BOTH mini and raw, while /joint_states has gaps/mismatches.
    // Using chunkSize: 1 puts each message in its own chunk so per-topic chunk intervals are distinct.
    const miniMultiTopic = await buildIndexedMcap(
      [
        {
          topic: "/clock",
          messages: [
            { timeNs: 0n, text: "clk-0" },
            { timeNs: 100_000_000_000n, text: "clk-100" },
          ],
        },
        {
          topic: "/joint_states",
          messages: [
            { timeNs: 10_000_000_000n, text: "j-10" },
            { timeNs: 90_000_000_000n, text: "j-90" },
          ],
        },
      ],
      { chunkSize: 1 },
    );

    // Case 1: Internal gap at 50s on /joint_states (fewer messages in mini than raw)
    const rawWithInternalGap = await buildIndexedMcap(
      [
        {
          topic: "/clock",
          messages: [
            { timeNs: 0n, text: "clk-0" },
            { timeNs: 100_000_000_000n, text: "clk-100" },
          ],
        },
        {
          topic: "/joint_states",
          messages: [
            { timeNs: 10_000_000_000n, text: "j-10" },
            { timeNs: 50_000_000_000n, text: "j-50" },
            { timeNs: 90_000_000_000n, text: "j-90" },
          ],
        },
      ],
      { chunkSize: 1 },
    );
    global.fetch = makeRangeFetch({
      [miniUrl]: miniMultiTopic,
      [rawUrl]: rawWithInternalGap,
    }).fetchMock;
    await expect(
      new HybridDirectMiniMcapIterableSource({
        miniFile: { url: miniUrl, sizeBytes: miniMultiTopic.byteLength, displayName: "mini.mcap" },
        pairedRawFile: {
          url: rawUrl,
          sizeBytes: rawWithInternalGap.byteLength,
          displayName: "raw.mcap",
        },
      }).initialize(),
    ).rejects.toThrow("message count mismatch");

    // Case 2: Summary-only contract accepts a paired file with equal message counts (3 === 3) and
    // full per-topic time span coverage [10s..90s] even when internal chunks are re-chunked into
    // non-overlapping sub-intervals (avoids false-rejecting legitimately re-chunked derivatives).
    const miniRechunkedNonOverlapping = await buildIndexedMcap(
      [
        {
          topic: "/clock",
          messages: [
            { timeNs: 0n, text: "clk-0" },
            { timeNs: 100_000_000_000n, text: "clk-100" },
          ],
        },
        {
          topic: "/joint_states",
          messages: [
            { timeNs: 10_000_000_000n, text: "j-10a" },
            { timeNs: 10_000_000_000n, text: "j-10b" },
            { timeNs: 90_000_000_000n, text: "j-90" },
          ],
        },
      ],
      { chunkSize: 1 },
    );
    global.fetch = makeRangeFetch({
      [miniUrl]: miniRechunkedNonOverlapping,
      [rawUrl]: rawWithInternalGap,
    }).fetchMock;
    const rechunkedInit = await new HybridDirectMiniMcapIterableSource({
      miniFile: {
        url: miniUrl,
        sizeBytes: miniRechunkedNonOverlapping.byteLength,
        displayName: "mini.mcap",
      },
      pairedRawFile: {
        url: rawUrl,
        sizeBytes: rawWithInternalGap.byteLength,
        displayName: "raw.mcap",
      },
    }).initialize();
    expect(rechunkedInit.topics.map((t) => t.name)).toEqual(["/clock", "/joint_states"]);

    // Case 3: Per-topic left endpoint gap inside global [0, 100s] (raw /joint_states at 5s while mini starts at 10s)
    const rawPerTopicLeftGap = await buildIndexedMcap(
      [
        {
          topic: "/clock",
          messages: [
            { timeNs: 0n, text: "clk-0" },
            { timeNs: 100_000_000_000n, text: "clk-100" },
          ],
        },
        {
          topic: "/joint_states",
          messages: [
            { timeNs: 5_000_000_000n, text: "j-5" },
            { timeNs: 90_000_000_000n, text: "j-90" },
          ],
        },
      ],
      { chunkSize: 1 },
    );
    global.fetch = makeRangeFetch({
      [miniUrl]: miniMultiTopic,
      [rawUrl]: rawPerTopicLeftGap,
    }).fetchMock;
    await expect(
      new HybridDirectMiniMcapIterableSource({
        miniFile: { url: miniUrl, sizeBytes: miniMultiTopic.byteLength, displayName: "mini.mcap" },
        pairedRawFile: {
          url: rawUrl,
          sizeBytes: rawPerTopicLeftGap.byteLength,
          displayName: "raw.mcap",
        },
      }).initialize(),
    ).rejects.toThrow("does not cover shared-topic raw chunk");

    // Case 4: Per-topic right endpoint gap inside global [0, 100s] (raw /joint_states at 95s while mini ends at 90s)
    const rawPerTopicRightGap = await buildIndexedMcap(
      [
        {
          topic: "/clock",
          messages: [
            { timeNs: 0n, text: "clk-0" },
            { timeNs: 100_000_000_000n, text: "clk-100" },
          ],
        },
        {
          topic: "/joint_states",
          messages: [
            { timeNs: 10_000_000_000n, text: "j-10" },
            { timeNs: 95_000_000_000n, text: "j-95" },
          ],
        },
      ],
      { chunkSize: 1 },
    );
    global.fetch = makeRangeFetch({
      [miniUrl]: miniMultiTopic,
      [rawUrl]: rawPerTopicRightGap,
    }).fetchMock;
    await expect(
      new HybridDirectMiniMcapIterableSource({
        miniFile: { url: miniUrl, sizeBytes: miniMultiTopic.byteLength, displayName: "mini.mcap" },
        pairedRawFile: {
          url: rawUrl,
          sizeBytes: rawPerTopicRightGap.byteLength,
          displayName: "raw.mcap",
        },
      }).initialize(),
    ).rejects.toThrow("does not cover shared-topic raw chunk");

    // Case 5: Missing statistics summary -> conservatively fail closed
    const rawNoStats = await buildIndexedMcap(
      [
        {
          topic: "/joint_states",
          messages: [
            { timeNs: 10_000_000_000n, text: "j-10" },
            { timeNs: 90_000_000_000n, text: "j-90" },
          ],
        },
      ],
      { useStatistics: false, chunkSize: 1 },
    );
    global.fetch = makeRangeFetch({
      [miniUrl]: miniMultiTopic,
      [rawUrl]: rawNoStats,
    }).fetchMock;
    await expect(
      new HybridDirectMiniMcapIterableSource({
        miniFile: { url: miniUrl, sizeBytes: miniMultiTopic.byteLength, displayName: "mini.mcap" },
        pairedRawFile: { url: rawUrl, sizeBytes: rawNoStats.byteLength, displayName: "raw.mcap" },
      }).initialize(),
    ).rejects.toThrow("missing statistics summary");

    // Case 6: Missing per-channel messageIndexOffsets -> conservatively fail closed
    const rawNoMsgIndex = await buildIndexedMcap(
      [
        {
          topic: "/joint_states",
          messages: [
            { timeNs: 10_000_000_000n, text: "j-10" },
            { timeNs: 90_000_000_000n, text: "j-90" },
          ],
        },
      ],
      { useMessageIndex: false, chunkSize: 1 },
    );
    global.fetch = makeRangeFetch({
      [miniUrl]: miniMultiTopic,
      [rawUrl]: rawNoMsgIndex,
    }).fetchMock;
    await expect(
      new HybridDirectMiniMcapIterableSource({
        miniFile: { url: miniUrl, sizeBytes: miniMultiTopic.byteLength, displayName: "mini.mcap" },
        pairedRawFile: {
          url: rawUrl,
          sizeBytes: rawNoMsgIndex.byteLength,
          displayName: "raw.mcap",
        },
      }).initialize(),
    ).rejects.toThrow("messageIndexOffsets");
  });

  it("aborts never-returning DataPlatformIterableSource.initialize(abortSignal) / consoleApi.topics() on both timeout and terminate()", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "mini-1.0" }] },
    ]);
    const rawBytes = await buildIndexedMcap([
      { topic: "/lidar/points", messages: [{ timeNs: 1_500_000_000n, text: "raw-1.5" }] },
    ]);
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes }).fetchMock;

    // Case 1: Timeout aborts the real consoleApi.topics() AbortSignal immediately
    const timeoutTopicsSignals: Array<AbortSignal | undefined> = [];
    const timeoutSource = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      rawInitTimeoutMs: 30,
      createRawFallbackSource: (hooks) =>
        new DataPlatformIterableSource({
          api: {
            topics: jest.fn(async (_key: string, options?: { abortSignal?: AbortSignal }) => {
              timeoutTopicsSignals.push(options?.abortSignal);
              return await new Promise<never>(() => {});
            }),
            getStreams: jest.fn(),
          },
          params: { key: "k", projectName: "warehouses/w/projects/p" },
          onBackfillProblem: hooks?.onBackfillProblem,
        }),
    });
    await timeoutSource.initialize();

    await drainIterator(
      timeoutSource.messageIterator({
        topics: mockTopicSelection("/lidar/points"),
        start: fromNanoSec(0n),
        end: fromNanoSec(2_000_000_000n),
      }),
    );
    expect(timeoutTopicsSignals).toHaveLength(1);
    expect(timeoutTopicsSignals[0]?.aborted).toBe(true);
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();

    // Case 2: terminate() aborts an in-flight consoleApi.topics() AbortSignal and terminates the source
    const terminateTopicsSignals: Array<AbortSignal | undefined> = [];
    let terminateStartedResolve!: () => void;
    const terminateStarted = new Promise<void>((resolve) => {
      terminateStartedResolve = resolve;
    });
    const inFlightSourceTerminate = jest.fn(async () => {});
    const terminateSource = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      rawInitTimeoutMs: 5_000,
      createRawFallbackSource: (hooks) => {
        const dpSource: IIterableSource = new DataPlatformIterableSource({
          api: {
            topics: jest.fn(async (_key: string, options?: { abortSignal?: AbortSignal }) => {
              terminateTopicsSignals.push(options?.abortSignal);
              terminateStartedResolve();
              return await new Promise<never>(() => {});
            }),
            getStreams: jest.fn(),
          },
          params: { key: "k", projectName: "warehouses/w/projects/p" },
          onBackfillProblem: hooks?.onBackfillProblem,
        });
        dpSource.terminate = inFlightSourceTerminate;
        return dpSource;
      },
    });
    await terminateSource.initialize();

    const iter = terminateSource.messageIterator({
      topics: mockTopicSelection("/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(2_000_000_000n),
    });
    const nextPromise = iter.next();
    await terminateStarted;

    expect(terminateTopicsSignals[0]?.aborted).toBe(false);
    await terminateSource.terminate();

    expect(terminateTopicsSignals[0]?.aborted).toBe(true);
    expect(inFlightSourceTerminate).toHaveBeenCalledTimes(1);
    await nextPromise;
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("reports per-topic warnings when DataPlatformIterableSource.initialize() omits a raw-only topic or fails schema parsing instead of silently succeeding", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "mini-1.0" }] },
    ]);
    const rawBytes = await buildIndexedMcap([
      { topic: "/lidar/good", messages: [{ timeNs: 1_200_000_000n, text: "good" }] },
      { topic: "/lidar/missing", messages: [{ timeNs: 1_400_000_000n, text: "missing" }] },
      { topic: "/lidar/bad_schema", messages: [{ timeNs: 1_600_000_000n, text: "bad" }] },
    ]);
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes }).fetchMock;

    const rawFallback = makeFakeRawFallbackSource({
      initResult: {
        topics: [{ name: "/lidar/good", schemaName: "std_msgs/msg/String" }],
        problems: [
          {
            severity: "error",
            topic: "/lidar/bad_schema",
            message: "Unsupported schema format",
          },
        ],
      },
      messages: [
        {
          topic: "/lidar/good",
          receiveTime: fromNanoSec(1_200_000_000n),
          message: { data: "good-stream" },
          sizeInBytes: 8,
          schemaName: "std_msgs/msg/String",
        },
      ],
      backfillMessages: [
        {
          topic: "/lidar/good",
          receiveTime: fromNanoSec(1_200_000_000n),
          message: { data: "good-backfill" },
          sizeInBytes: 8,
          schemaName: "std_msgs/msg/String",
        },
      ],
    });

    const activeProblems = new Map<string, PlayerProblem>();
    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      createRawFallbackSource: () => rawFallback.source,
      reportProblem: (id, problem) => {
        if (problem == undefined) {
          activeProblems.delete(id);
        } else {
          activeProblems.set(id, problem);
        }
      },
    });
    await source.initialize();

    // Stream all 3 raw-only topics: /lidar/good streams cleanly while /lidar/missing and
    // /lidar/bad_schema immediately surface actionable per-topic warnings.
    const streamedTopics: string[] = [];
    for await (const item of source.messageIterator({
      topics: mockTopicSelection("/lidar/good", "/lidar/missing", "/lidar/bad_schema"),
      start: fromNanoSec(0n),
      end: fromNanoSec(2_000_000_000n),
    })) {
      if (item.type === "message-event") {
        streamedTopics.push(item.msgEvent.topic);
      }
    }
    expect(streamedTopics).toEqual(["/lidar/good"]);
    expect(activeProblems.has(rawFallbackProblemId("stream", "/lidar/good"))).toBe(false);
    expect(activeProblems.get(rawFallbackProblemId("stream", "/lidar/missing"))?.message).toContain(
      "not available from data-platform metadata",
    );
    expect(
      activeProblems.get(rawFallbackProblemId("stream", "/lidar/bad_schema"))?.message,
    ).toContain("Unsupported schema format");

    // Backfill all 3 raw-only topics: /lidar/good returns backfill messages while unusable topics warn.
    const backfilled = await source.getBackfillMessages({
      topics: mockTopicSelection("/lidar/good", "/lidar/missing", "/lidar/bad_schema"),
      time: fromNanoSec(1_500_000_000n),
    });
    expect(backfilled.map((m) => m.topic)).toEqual(["/lidar/good"]);
    expect(activeProblems.has(rawFallbackProblemId("backfill", "/lidar/good"))).toBe(false);
    expect(
      activeProblems.get(rawFallbackProblemId("backfill", "/lidar/missing"))?.message,
    ).toContain("not available from data-platform metadata");
    expect(
      activeProblems.get(rawFallbackProblemId("backfill", "/lidar/bad_schema"))?.message,
    ).toContain("Unsupported schema format");
  });

  it("fences concurrent out-of-order stream and backfill operations by per-(operation, topic) launch generation", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "mini-1.0" }] },
    ]);
    const rawBytes = await buildIndexedMcap([
      { topic: "/lidar/points", messages: [{ timeNs: 1_500_000_000n, text: "raw-1.5" }] },
    ]);
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes }).fetchMock;

    let streamCall = 0;
    let releaseStreamA!: () => void;
    const streamAGate = new Promise<void>((resolve) => {
      releaseStreamA = resolve;
    });

    let backfillCall = 0;
    let releaseBackfillA!: () => void;
    const backfillAGate = new Promise<void>((resolve) => {
      releaseBackfillA = resolve;
    });

    const rawSource: IIterableSource = {
      initialize: jest.fn(async () => ({
        start: fromNanoSec(1_000_000_000n),
        end: fromNanoSec(2_000_000_000n),
        topics: [{ name: "/lidar/points", schemaName: "std_msgs/msg/String" }],
        topicStats: new Map(),
        datatypes: new Map(),
        profile: "ros2",
        problems: [],
        publishersByTopic: new Map(),
      })),
      messageIterator: jest.fn(async function* () {
        streamCall += 1;
        if (streamCall === 1) {
          // Stream A waits until after Stream B has timed out, then emits a healthy message & completes.
          await streamAGate;
          yield {
            type: "message-event" as const,
            msgEvent: {
              topic: "/lidar/points",
              receiveTime: fromNanoSec(1_500_000_000n),
              message: { data: "late-stream-a" },
              sizeInBytes: 8,
              schemaName: "std_msgs/msg/String",
            },
          };
          return;
        }
        // Stream B hangs and times out.
        await new Promise<void>(() => {});
      }),
      getBackfillMessages: jest.fn(async () => {
        backfillCall += 1;
        if (backfillCall === 1) {
          // Backfill A resolves late AFTER Backfill B times out.
          await backfillAGate;
          return [
            {
              topic: "/lidar/points",
              receiveTime: fromNanoSec(1_500_000_000n),
              message: { data: "late-backfill-a" },
              sizeInBytes: 8,
              schemaName: "std_msgs/msg/String",
            },
          ];
        }
        // Backfill B hangs and times out.
        return await new Promise<MessageEvent[]>(() => {});
      }),
    };

    const activeProblems = new Map<string, PlayerProblem>();
    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      rawStreamTimeoutMs: 40,
      createRawFallbackSource: () => rawSource,
      reportProblem: (id, problem) => {
        if (problem == undefined) {
          activeProblems.delete(id);
        } else {
          activeProblems.set(id, problem);
        }
      },
    });
    await source.initialize();

    const backfillId = rawFallbackProblemId("backfill", "/lidar/points");
    const streamId = rawFallbackProblemId("stream", "/lidar/points");

    // 1. Out-of-order concurrent backfill: A starts first (gen=1), B starts second (gen=2) & times out.
    const backfillA = source.getBackfillMessages({
      topics: mockTopicSelection("/lidar/points"),
      time: fromNanoSec(1_500_000_000n),
    });
    await Promise.resolve();
    const backfillB = source.getBackfillMessages({
      topics: mockTopicSelection("/lidar/points"),
      time: fromNanoSec(1_500_000_000n),
    });

    await backfillB;
    expect(activeProblems.get(backfillId)?.message).toContain("timed out");

    // Now Backfill A completes cleanly — stale gen=1 MUST NOT clear Backfill B's warning!
    releaseBackfillA();
    await backfillA;
    expect(activeProblems.get(backfillId)?.message).toContain("timed out");

    // 2. Out-of-order concurrent stream: A starts first (gen=1), B starts second (gen=2) & times out.
    const streamA = drainIterator(
      source.messageIterator({
        topics: mockTopicSelection("/lidar/points"),
        start: fromNanoSec(0n),
        end: fromNanoSec(2_000_000_000n),
      }),
    );
    await Promise.resolve();
    const streamB = drainIterator(
      source.messageIterator({
        topics: mockTopicSelection("/lidar/points"),
        start: fromNanoSec(0n),
        end: fromNanoSec(2_000_000_000n),
      }),
    );

    await streamB;
    expect(activeProblems.get(streamId)?.message).toContain("timed out");

    // Now Stream A emits a message and finishes cleanly — stale gen=1 MUST NOT clear Stream B's warning!
    releaseStreamA();
    await streamA;
    expect(activeProblems.get(streamId)?.message).toContain("timed out");

    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("attributes single-topic stream and backfill problems exclusively to the affected topic without polluting healthy sibling topics", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "mini-1.0" }] },
    ]);
    const rawBytes = await buildIndexedMcap([
      { topic: "/topicGood", messages: [{ timeNs: 1_200_000_000n, text: "good" }] },
      { topic: "/topicBad", messages: [{ timeNs: 1_400_000_000n, text: "bad" }] },
    ]);
    global.fetch = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes }).fetchMock;

    let failBadInStream = true;
    let failBadInBackfill = true;
    let capturedHooks: RawFallbackSourceHooks | undefined;

    const rawSource: IIterableSource = {
      initialize: jest.fn(async () => ({
        start: fromNanoSec(1_000_000_000n),
        end: fromNanoSec(2_000_000_000n),
        topics: [
          { name: "/topicGood", schemaName: "std_msgs/msg/String" },
          { name: "/topicBad", schemaName: "std_msgs/msg/String" },
        ],
        topicStats: new Map(),
        datatypes: new Map(),
        profile: "ros2",
        problems: [],
        publishersByTopic: new Map(),
      })),
      messageIterator: jest.fn(async function* (iterArgs: {
        topics: ReadonlyMap<string, unknown>;
      }) {
        if (iterArgs.topics.has("/topicBad") && failBadInStream) {
          yield {
            type: "problem" as const,
            connectionId: 42,
            topic: "/topicBad",
            problem: { severity: "error" as const, message: "corrupt frame on /topicBad" },
          };
        }
        for (const topic of iterArgs.topics.keys()) {
          if (topic === "/topicBad" && failBadInStream) {
            continue;
          }
          yield {
            type: "message-event" as const,
            msgEvent: {
              topic,
              receiveTime: fromNanoSec(1_200_000_000n),
              message: { data: `ok-${topic}` },
              sizeInBytes: 8,
              schemaName: "std_msgs/msg/String",
            },
          };
        }
      }),
      getBackfillMessages: jest.fn(
        async (backfillArgs: {
          topics: ReadonlyMap<string, unknown>;
          abortSignal?: AbortSignal;
        }) => {
          const requestedTopics = Array.from(backfillArgs.topics.keys());
          if (backfillArgs.topics.has("/topicBad") && failBadInBackfill) {
            capturedHooks?.onBackfillProblem(
              { severity: "error", message: "corrupt backfill on /topicBad" },
              "/topicBad",
              requestedTopics,
              backfillArgs.abortSignal,
            );
          }
          return requestedTopics
            .filter((topic) => !(topic === "/topicBad" && failBadInBackfill))
            .map((topic) => ({
              topic,
              receiveTime: fromNanoSec(1_200_000_000n),
              message: { data: `bf-${topic}` },
              sizeInBytes: 8,
              schemaName: "std_msgs/msg/String",
            }));
        },
      ),
    };

    const activeProblems = new Map<string, PlayerProblem>();
    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      createRawFallbackSource: (hooks) => {
        capturedHooks = hooks;
        return rawSource;
      },
      reportProblem: (id, problem) => {
        if (problem == undefined) {
          activeProblems.delete(id);
        } else {
          activeProblems.set(id, problem);
        }
      },
    });
    await source.initialize();

    const goodStreamId = rawFallbackProblemId("stream", "/topicGood");
    const badStreamId = rawFallbackProblemId("stream", "/topicBad");
    const goodBackfillId = rawFallbackProblemId("backfill", "/topicGood");
    const badBackfillId = rawFallbackProblemId("backfill", "/topicBad");

    // 1. Mixed stream batch: ONLY /topicBad gets a stream warning; /topicGood stays clean!
    await drainIterator(
      source.messageIterator({
        topics: mockTopicSelection("/topicGood", "/topicBad"),
        start: fromNanoSec(0n),
        end: fromNanoSec(2_000_000_000n),
      }),
    );
    expect(activeProblems.has(goodStreamId)).toBe(false);
    expect(activeProblems.get(badStreamId)?.message).toContain("corrupt frame on /topicBad");

    // 2. Mixed backfill batch: ONLY /topicBad gets a backfill warning; /topicGood stays clean!
    const mixedBackfill = await source.getBackfillMessages({
      topics: mockTopicSelection("/topicGood", "/topicBad"),
      time: fromNanoSec(1_500_000_000n),
    });
    expect(mixedBackfill.map((m) => m.topic)).toEqual(["/topicGood"]);
    expect(activeProblems.has(goodBackfillId)).toBe(false);
    expect(activeProblems.get(badBackfillId)?.message).toContain("corrupt backfill on /topicBad");

    // 3. /topicBad recovers independently in both stream and backfill
    failBadInStream = false;
    await drainIterator(
      source.messageIterator({
        topics: mockTopicSelection("/topicGood", "/topicBad"),
        start: fromNanoSec(0n),
        end: fromNanoSec(2_000_000_000n),
      }),
    );
    expect(activeProblems.has(badStreamId)).toBe(false);

    failBadInBackfill = false;
    const recoveredBackfill = await source.getBackfillMessages({
      topics: mockTopicSelection("/topicGood", "/topicBad"),
      time: fromNanoSec(1_500_000_000n),
    });
    expect(recoveredBackfill.map((m) => m.topic)).toEqual(["/topicGood", "/topicBad"]);
    expect(activeProblems.has(badBackfillId)).toBe(false);
  });

  it("validates re-chunked paired files using only MCAP Summary metadata without startup MessageIndex Range scans", async () => {
    // Summary-only validation contract:
    // Paired <stem>.mcap + <stem>*.mini.mcap files (e.g., 700+ MiB / 150+ chunks) intentionally
    // validate shared topics purely from MCAP Summary metadata (schema bytes, explicit
    // channelMessageCounts with miniCount === rawCount, per-topic [miniMinStart, miniMaxEnd]
    // chunk time-span coverage) without issuing per-chunk startup MessageIndex Range requests.
    // Passing ?ds.profile=raw bypasses frontend direct/Hybrid playback and routes the requested
    // playback key directly to backend DataPlatformIterableSource (getStreams).
    const rawSingleChunk = await buildIndexedMcap(
      [
        {
          topic: "/joint_states",
          messages: [
            { timeNs: 10_000_000_000n, text: "r-10" },
            { timeNs: 50_000_000_000n, text: "r-50" },
            { timeNs: 90_000_000_000n, text: "r-90" },
          ],
        },
      ],
      { chunkSize: 1_000_000 },
    );

    const miniRechunked = await buildIndexedMcap(
      [
        {
          topic: "/joint_states",
          messages: [
            { timeNs: 10_000_000_000n, text: "m-10" },
            { timeNs: 50_000_000_000n, text: "m-50" },
            { timeNs: 90_000_000_000n, text: "m-90" },
          ],
        },
      ],
      { chunkSize: 1 },
    );

    const { fetchMock, requestedRangesByUrl } = makeRangeFetch({
      [miniUrl]: miniRechunked,
      [rawUrl]: rawSingleChunk,
    });
    global.fetch = fetchMock;

    const init = await new HybridDirectMiniMcapIterableSource({
      miniFile: {
        url: miniUrl,
        sizeBytes: miniRechunked.byteLength,
        displayName: "mini.mcap",
      },
      pairedRawFile: {
        url: rawUrl,
        sizeBytes: rawSingleChunk.byteLength,
        displayName: "raw.mcap",
      },
    }).initialize();
    expect(init.topics.map((t) => t.name)).toEqual(["/joint_states"]);
    // Only header + footer/summary Range reads were issued (zero startup MessageIndex scans)
    expect((requestedRangesByUrl.get(rawUrl) ?? []).length).toBeLessThanOrEqual(3);
    expect((requestedRangesByUrl.get(miniUrl) ?? []).length).toBeLessThanOrEqual(3);
  });

  it("rejects paired raw MCAP with partially-populated statistics.channelMessageCounts instead of defaulting missing channels to 0", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/clock", messages: [{ timeNs: 1_000_000_000n, text: "c1" }] },
      { topic: "/joint_states", messages: [{ timeNs: 1_000_000_000n, text: "j1" }] },
    ]);

    // Manually build a valid indexed MCAP with 2 channels (/clock id=1, /joint_states id=2),
    // where statistics.channelMessageCounts ONLY includes channel 1 and omits channel 2!
    const builder = new McapRecordBuilder();
    builder.writeMagic();
    builder.writeHeader({ profile: "ros2", library: "test" });

    const schemaData = new TextEncoder().encode("string data\n");
    const chunk = new McapChunkBuilder({ useMessageIndex: true });
    chunk.addSchema({
      id: 1,
      name: "std_msgs/msg/String",
      encoding: "ros2msg",
      data: schemaData,
    });
    chunk.addChannel({
      id: 1,
      schemaId: 1,
      topic: "/clock",
      messageEncoding: "cdr",
      metadata: new Map(),
    });
    chunk.addChannel({
      id: 2,
      schemaId: 1,
      topic: "/joint_states",
      messageEncoding: "cdr",
      metadata: new Map(),
    });
    chunk.addMessage({
      channelId: 1,
      sequence: 1,
      logTime: 1_000_000_000n,
      publishTime: 1_000_000_000n,
      data: encodeCdrString("c1"),
    });
    chunk.addMessage({
      channelId: 2,
      sequence: 1,
      logTime: 1_000_000_000n,
      publishTime: 1_000_000_000n,
      data: encodeCdrString("j1"),
    });

    const chunkStartOffset = BigInt(builder.length);
    const chunkLength = builder.writeChunk({
      messageStartTime: chunk.messageStartTime,
      messageEndTime: chunk.messageEndTime,
      uncompressedSize: BigInt(chunk.buffer.length),
      uncompressedCrc: 0,
      compression: "",
      records: chunk.buffer,
    });
    const messageIndexStart = BigInt(builder.length);
    let messageIndexLength = 0n;
    const messageIndexOffsets = new Map<number, bigint>();
    for (const messageIndex of chunk.indices) {
      messageIndexOffsets.set(messageIndex.channelId, messageIndexStart + messageIndexLength);
      messageIndexLength += builder.writeMessageIndex(messageIndex);
    }
    builder.writeDataEnd({ dataSectionCrc: 0 });

    const summaryStart = BigInt(builder.length);
    builder.writeSchema({
      id: 1,
      name: "std_msgs/msg/String",
      encoding: "ros2msg",
      data: schemaData,
    });
    builder.writeChannel({
      id: 1,
      schemaId: 1,
      topic: "/clock",
      messageEncoding: "cdr",
      metadata: new Map(),
    });
    builder.writeChannel({
      id: 2,
      schemaId: 1,
      topic: "/joint_states",
      messageEncoding: "cdr",
      metadata: new Map(),
    });
    builder.writeChunkIndex({
      messageStartTime: chunk.messageStartTime,
      messageEndTime: chunk.messageEndTime,
      chunkStartOffset,
      chunkLength,
      messageIndexOffsets,
      messageIndexLength,
      compression: "",
      compressedSize: BigInt(chunk.buffer.byteLength),
      uncompressedSize: BigInt(chunk.buffer.byteLength),
    });
    // Deliberately omit channel 2 (/joint_states) from channelMessageCounts!
    builder.writeStatistics({
      messageCount: 2n,
      schemaCount: 1,
      channelCount: 2,
      attachmentCount: 0,
      metadataCount: 0,
      chunkCount: 1,
      messageStartTime: 1_000_000_000n,
      messageEndTime: 1_000_000_000n,
      channelMessageCounts: new Map([[1, 1n]]),
    });
    builder.writeFooter({
      summaryStart,
      summaryOffsetStart: 0n,
      summaryCrc: 0,
    });
    builder.writeMagic();
    const partialStatsRaw = builder.buffer;

    global.fetch = makeRangeFetch({
      [miniUrl]: miniBytes,
      [rawUrl]: partialStatsRaw,
    }).fetchMock;

    await expect(
      new HybridDirectMiniMcapIterableSource({
        miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
        pairedRawFile: {
          url: rawUrl,
          sizeBytes: partialStatsRaw.byteLength,
          displayName: "raw.mcap",
        },
      }).initialize(),
    ).rejects.toThrow("missing explicit count for shared channel 2");
  });

  it("cancels underlying PATCH /v1/data/sync across worker callbacks on timeout so retry succeeds, and aborts refreshMiniUrl across worker callbacks", async () => {
    const miniBytes = await buildIndexedMcap([
      { topic: "/cam/h264", messages: [{ timeNs: 1_000_000_000n, text: "mini-1.0" }] },
    ]);
    const rawBytes = await buildIndexedMcap([
      { topic: "/lidar/points", messages: [{ timeNs: 1_500_000_000n, text: "raw-1.5" }] },
    ]);

    const patchSignals: Array<AbortSignal | undefined> = [];
    let patchCount = 0;
    const rangeHandler = makeRangeFetch({ [miniUrl]: miniBytes, [rawUrl]: rawBytes }).fetchMock;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/data/sync")) {
        patchCount += 1;
        const signal = init?.signal ?? undefined;
        patchSignals.push(signal);
        if (patchCount === 1) {
          // First syncMedia PATCH hangs until cancelled across the worker callback bridge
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
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v1/data/getMetadata")) {
        return new Response(
          JSON.stringify({
            start: "1970-01-01T00:00:01.000Z",
            end: "1970-01-01T00:00:02.000Z",
            topics: [
              {
                topic: "/lidar/points",
                encoding: "json",
                schemaName: "JsonMsg",
                schemaEncoding: "jsonschema",
                schema: Buffer.from('{"type":"object"}').toString("base64"),
                version: "1",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return await rangeHandler(input, init);
    });

    // Real main-thread CoSceneConsoleApi wired behind cancelable Comlink callbacks
    const mainConsoleApi = new CoSceneConsoleApi(
      "https://console.example.com",
      "https://bff.example.com",
      "Bearer test",
    );
    await mainConsoleApi.setApiBaseInfo(
      { warehouseId: "w", projectId: "p", recordId: "r" },
      { fetchPermissionList: false },
    );

    const syncControllers = new Map<string, AbortController>();
    const refreshControllers = new Map<string, AbortController>();
    const refreshSignals: AbortSignal[] = [];
    const callbacks = {
      ensureSyncMedia: jest.fn(async (requestId?: string) => {
        const controller = new AbortController();
        if (requestId != undefined) {
          syncControllers.set(requestId, controller);
        }
        try {
          await mainConsoleApi.ensureSyncMedia("worker-sync-key", {
            abortSignal: controller.signal,
          });
        } finally {
          if (requestId != undefined) {
            syncControllers.delete(requestId);
          }
        }
      }),
      cancelSyncMedia: jest.fn((requestId: string) => {
        const controller = syncControllers.get(requestId);
        syncControllers.delete(requestId);
        controller?.abort();
      }),
      refreshMiniUrl: jest.fn(async (requestId?: string) => {
        const controller = new AbortController();
        refreshSignals.push(controller.signal);
        if (requestId != undefined) {
          refreshControllers.set(requestId, controller);
        }
        return await new Promise<string>((_resolve, reject) => {
          controller.signal.addEventListener(
            "abort",
            () => {
              reject(new DOMException("aborted", "AbortError"));
            },
            { once: true },
          );
        });
      }),
      cancelRefreshMiniUrl: jest.fn((requestId: string) => {
        const controller = refreshControllers.get(requestId);
        refreshControllers.delete(requestId);
        controller?.abort();
      }),
      refreshPairedRawUrl: jest.fn(async () => rawUrl),
      cancelRefreshPairedRawUrl: jest.fn(),
      reportProblem: jest.fn(),
      [Comlink.releaseProxy]: jest.fn(),
    } as unknown as Comlink.Remote<HybridDirectMiniMcapWorkerCallbacks>;

    const hybrid = initializeHybridSource(
      {
        hybridDirectMiniMcap: {
          miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
          pairedRawFile: {
            url: rawUrl,
            sizeBytes: rawBytes.byteLength,
            displayName: "raw.mcap",
          },
        },
        api: { baseUrl: "https://console.example.com", bffUrl: "https://bff.example.com" },
        params: { warehouseId: "w", projectId: "p", key: "worker-sync-key" },
      },
      callbacks,
    );
    await hybrid.initialize();

    // 1. First raw-only stream through worker initialize() starts PATCH #1 (hung); calling
    //    terminate() invokes cancelSyncMedia(requestId), aborting PATCH #1 and evicting it from
    //    mainConsoleApi.#syncMediaStates.
    const iter1 = hybrid.messageIterator({
      topics: mockTopicSelection("/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(2_000_000_000n),
    });
    const next1 = iter1.next();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(patchCount).toBe(1);
    expect(patchSignals[0]?.aborted).toBe(false);

    await hybrid.terminate();
    await next1;
    expect(patchSignals[0]?.aborted).toBe(true);
    expect(callbacks.cancelSyncMedia).toHaveBeenCalledTimes(1);

    // 2. Subsequent retry against the SAME mainConsoleApi starts a brand-new PATCH #2 and succeeds!
    const hybridRetry = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      ensureSyncMedia: async (abortSignal) => {
        await mainConsoleApi.ensureSyncMedia("worker-sync-key", { abortSignal });
      },
      createRawFallbackSource: () =>
        makeFakeRawFallbackSource({
          initResult: { topics: [{ name: "/lidar/points", schemaName: "std_msgs/msg/String" }] },
          messages: [
            {
              topic: "/lidar/points",
              receiveTime: fromNanoSec(1_500_000_000n),
              message: { data: "retry-ok" },
              sizeInBytes: 8,
              schemaName: "std_msgs/msg/String",
            },
          ],
        }).source,
    });
    await hybridRetry.initialize();

    const retryValues: string[] = [];
    for await (const item of hybridRetry.messageIterator({
      topics: mockTopicSelection("/lidar/points"),
      start: fromNanoSec(0n),
      end: fromNanoSec(2_000_000_000n),
    })) {
      if (item.type === "message-event") {
        retryValues.push((item.msgEvent.message as { data: string }).data);
      }
    }
    expect(patchCount).toBe(2);
    expect(retryValues).toEqual(["retry-ok"]);

    // 3. Also verify worker initialize() cancels refreshMiniUrl across Comlink on terminate()
    const expiredMiniUrl = "https://storage.example.com/expired.mini.mcap";
    global.fetch = makeRangeFetch({ [expiredMiniUrl]: "http403" }).fetchMock;
    const expiringHybrid = initializeHybridSource(
      {
        hybridDirectMiniMcap: {
          miniFile: { url: expiredMiniUrl, sizeBytes: miniBytes.byteLength, displayName: "m.mcap" },
        },
      },
      callbacks,
    );
    const initPromise = expiringHybrid.initialize();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(refreshSignals).toHaveLength(1);
    expect(refreshSignals[0]?.aborted).toBe(false);

    await expiringHybrid.terminate();
    await expect(initPromise).rejects.toThrow();
    expect(refreshSignals[0]?.aborted).toBe(true);
    expect(callbacks.cancelRefreshMiniUrl).toHaveBeenCalledTimes(1);

    await hybridRetry.terminate();
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("reports hasCompressedVideoTopic accurately from mini and paired raw MCAP channels", async () => {
    const miniWithVideo = await buildIndexedMcap([
      {
        topic: "/cam/h264",
        schemaName: "foxglove.CompressedVideo",
        messages: [{ timeNs: 1_000_000_000n, text: "frame" }],
      },
    ]);
    const miniWithoutVideo = await buildIndexedMcap([
      {
        topic: "/imu",
        schemaName: "std_msgs/msg/String",
        messages: [
          { timeNs: 1_000_000_000n, text: "imu-1" },
          { timeNs: 2_000_000_000n, text: "imu-2" },
        ],
      },
    ]);
    const rawWithVideo = await buildIndexedMcap([
      {
        topic: "/imu",
        schemaName: "std_msgs/msg/String",
        messages: [
          { timeNs: 1_000_000_000n, text: "imu-1" },
          { timeNs: 2_000_000_000n, text: "imu-2" },
        ],
      },
      {
        topic: "/raw_cam/h264",
        schemaName: "foxglove.CompressedVideo",
        messages: [{ timeNs: 1_500_000_000n, text: "frame" }],
      },
    ]);
    const rawWithoutVideo = await buildIndexedMcap([
      {
        topic: "/imu",
        schemaName: "std_msgs/msg/String",
        messages: [
          { timeNs: 1_000_000_000n, text: "imu-1" },
          { timeNs: 2_000_000_000n, text: "imu-2" },
        ],
      },
      {
        topic: "/lidar/points",
        schemaName: "std_msgs/msg/String",
        messages: [{ timeNs: 1_500_000_000n, text: "pts" }],
      },
    ]);

    // 1. Mini has CompressedVideo -> true
    global.fetch = makeRangeFetch({ [miniUrl]: miniWithVideo }).fetchMock;
    const miniVideoSource = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniWithVideo.byteLength, displayName: "mini.mcap" },
    });
    expect((await miniVideoSource.initialize()).hasCompressedVideoTopic).toBe(true);
    await miniVideoSource.terminate();

    // 2. Only paired raw has CompressedVideo -> true
    global.fetch = makeRangeFetch({
      [miniUrl]: miniWithoutVideo,
      [rawUrl]: rawWithVideo,
    }).fetchMock;
    const rawVideoSource = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniWithoutVideo.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawWithVideo.byteLength, displayName: "raw.mcap" },
    });
    expect((await rawVideoSource.initialize()).hasCompressedVideoTopic).toBe(true);
    await rawVideoSource.terminate();

    // 3. Neither mini nor raw has CompressedVideo -> false
    global.fetch = makeRangeFetch({
      [miniUrl]: miniWithoutVideo,
      [rawUrl]: rawWithoutVideo,
    }).fetchMock;
    const noVideoSource = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniWithoutVideo.byteLength, displayName: "mini.mcap" },
      pairedRawFile: {
        url: rawUrl,
        sizeBytes: rawWithoutVideo.byteLength,
        displayName: "raw.mcap",
      },
    });
    expect((await noVideoSource.initialize()).hasCompressedVideoTopic).toBe(false);
    await noVideoSource.terminate();
  });

  it("cancels in-flight mini.mcap Range fetches on pure-mini and mixed mini+raw getBackfillMessages abort", async () => {
    const miniBytes = await buildIndexedMcap(
      [
        {
          topic: "/cam/h264",
          messages: [
            { timeNs: 1_000_000_000n, text: "m1".padEnd(3000, ".") },
            { timeNs: 5_000_000_000n, text: "m5".padEnd(3000, ".") },
          ],
        },
      ],
      { chunkSize: 2048 },
    );
    const rawBytes = await buildIndexedMcap([
      {
        topic: "/lidar/points",
        messages: [{ timeNs: 5_000_000_000n, text: "raw-lidar-5" }],
      },
    ]);

    let stallMiniReads = false;
    const stalledMiniSignals: AbortSignal[] = [];
    let onMiniStall: (() => void) | undefined;

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const bytes = url === miniUrl ? miniBytes : rawBytes;
      const range = new Headers(init?.headers).get("range") ?? "";
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);

      if (url === miniUrl && stallMiniReads) {
        const signal = init?.signal as AbortSignal | undefined;
        if (signal != undefined) {
          stalledMiniSignals.push(signal);
        }
        onMiniStall?.();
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

      const slice = bytes.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          "content-range": `bytes ${start}-${end}/${bytes.byteLength}`,
        }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      } as Response;
    });

    let rawBackfillSignal: AbortSignal | undefined;
    let stallRawBackfill = false;
    let onRawBackfillEntered: (() => void) | undefined;
    const fakeFallback = makeFakeRawFallbackSource({
      backfillMessages: [
        {
          topic: "/lidar/points",
          receiveTime: fromNanoSec(5_000_000_000n),
          message: { data: "raw-lidar-5" },
          sizeInBytes: 16,
          schemaName: "std_msgs/msg/String",
        },
      ],
    });
    fakeFallback.getBackfillMessages.mockImplementation(
      async (args: { abortSignal?: AbortSignal }) => {
        rawBackfillSignal = args.abortSignal;
        onRawBackfillEntered?.();
        if (stallRawBackfill) {
          return await new Promise<MessageEvent[]>((_resolve, reject) => {
            args.abortSignal?.addEventListener(
              "abort",
              () => {
                reject(new DOMException("signal is aborted without reason", "AbortError"));
              },
              { once: true },
            );
          });
        }
        return [
          {
            topic: "/lidar/points",
            receiveTime: fromNanoSec(5_000_000_000n),
            message: { data: "raw-lidar-5" },
            sizeInBytes: 16,
            schemaName: "std_msgs/msg/String",
          },
        ];
      },
    );

    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: { url: miniUrl, sizeBytes: miniBytes.byteLength, displayName: "mini.mcap" },
      pairedRawFile: { url: rawUrl, sizeBytes: rawBytes.byteLength, displayName: "raw.mcap" },
      createRawFallbackSource: () => fakeFallback.source,
    });
    await source.initialize();

    // 1. Pure-mini backfill abort cancels in-flight Range fetch immediately and returns [].
    stallMiniReads = true;
    const firstMiniStalled = new Promise<void>((resolve) => {
      onMiniStall = resolve;
    });
    const pureMiniAbort = new AbortController();
    const pureMiniPromise = source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264"),
      time: fromNanoSec(5_000_000_000n),
      abortSignal: pureMiniAbort.signal,
    });
    await firstMiniStalled;
    expect(stalledMiniSignals).toHaveLength(1);
    expect(stalledMiniSignals[0]?.aborted).toBe(false);

    pureMiniAbort.abort();
    await expect(pureMiniPromise).resolves.toEqual([]);
    expect(stalledMiniSignals[0]?.aborted).toBe(true);

    // 2. Mixed mini+raw backfill abort cancels BOTH mini Range fetch and raw fallback signal.
    stallRawBackfill = true;
    const secondMiniStalled = new Promise<void>((resolve) => {
      onMiniStall = resolve;
    });
    const rawEntered = new Promise<void>((resolve) => {
      onRawBackfillEntered = resolve;
    });
    const mixedAbort = new AbortController();
    const mixedPromise = source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      time: fromNanoSec(5_000_000_000n),
      abortSignal: mixedAbort.signal,
    });
    await Promise.all([secondMiniStalled, rawEntered]);
    expect(stalledMiniSignals).toHaveLength(2);
    expect(stalledMiniSignals[1]?.aborted).toBe(false);
    expect(rawBackfillSignal?.aborted).toBe(false);

    mixedAbort.abort();
    await expect(mixedPromise).resolves.toEqual([]);
    expect(stalledMiniSignals[1]?.aborted).toBe(true);
    expect(rawBackfillSignal?.aborted).toBe(true);

    // 3. Subsequent replacement seek succeeds cleanly on both mini and raw topics.
    stallMiniReads = false;
    stallRawBackfill = false;
    const recovered = await source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264", "/lidar/points"),
      time: fromNanoSec(5_000_000_000n),
    });
    expect(recovered.map((m) => m.topic).sort()).toEqual(["/cam/h264", "/lidar/points"]);
    await source.terminate();
  });

  it("aborts in-flight mini.mcap read-ahead via BufferedIterableSource.stopProducer() and resolves rapid consecutive seeks without MessageIndex read-ahead thrashing", async () => {
    // Build a >1 MiB multi-chunk .mini.mcap (5 chunks at 1s, 25s, 45s, 70s, 95s, ~260 KiB each)
    // so HybridDirectMiniMcapIterableSource configures >1 MiB playback read-ahead.
    const chunkPayloadSize = 260 * 1024;
    const miniBytes = await buildIndexedMcap(
      [
        {
          topic: "/cam/front",
          messages: [
            { timeNs: 1_000_000_000n, text: "t01".padEnd(chunkPayloadSize, "a") },
            { timeNs: 25_000_000_000n, text: "t25".padEnd(chunkPayloadSize, "b") },
            { timeNs: 45_000_000_000n, text: "t45".padEnd(chunkPayloadSize, "c") },
            { timeNs: 70_000_000_000n, text: "t70".padEnd(chunkPayloadSize, "d") },
            { timeNs: 95_000_000_000n, text: "t95".padEnd(chunkPayloadSize, "e") },
          ],
        },
      ],
      { chunkSize: 200 * 1024 },
    );
    expect(miniBytes.byteLength).toBeGreaterThan(1024 * 1024);

    type RecordedFetch = {
      start: number;
      end: number;
      length: number;
      signal: AbortSignal | undefined;
    };
    const recordedFetches: RecordedFetch[] = [];
    let stallPredicate: ((start: number, length: number) => boolean) | undefined;

    global.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);
      const length = end - start + 1;
      const signal = init?.signal as AbortSignal | undefined;
      recordedFetches.push({ start, end, length, signal });

      if (stallPredicate?.(start, length) === true) {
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

      const slice = miniBytes.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          "content-range": `bytes ${start}-${end}/${miniBytes.byteLength}`,
        }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      } as Response;
    });

    const hybrid = new HybridDirectMiniMcapIterableSource({
      miniFile: {
        url: miniUrl,
        sizeBytes: miniBytes.byteLength,
        displayName: "bench-5chunks.mini.mcap",
      },
    });
    const buffered = new BufferedIterableSource(hybrid);
    await buffered.initialize();

    // Part A: Background producer stalls mid-chunk -> stopProducer() cancels its fetch immediately.
    recordedFetches.length = 0;
    stallPredicate = (_start, length) => length > 64 * 1024;
    const producerIter = buffered.messageIterator({
      topics: mockTopicSelection("/cam/front"),
      start: fromNanoSec(25_000_000_000n),
    });
    for (let i = 0; i < 20 && !recordedFetches.some((f) => f.length > 64 * 1024); i++) {
      await Promise.resolve();
    }
    const stalledProducerFetch = recordedFetches.find((f) => f.length > 64 * 1024);
    expect(stalledProducerFetch).toBeDefined();
    expect(stalledProducerFetch?.signal?.aborted).toBe(false);

    // Every MessageIndex read before the stalled chunk MUST have been tiny (exact MessageIndex
    // size, NEVER stretched to >1 MiB playback read-ahead!).
    const indexFetchesBeforeProducer = recordedFetches.filter((f) => f !== stalledProducerFetch);
    expect(indexFetchesBeforeProducer.length).toBeGreaterThan(0);
    for (const idxFetch of indexFetchesBeforeProducer) {
      expect(idxFetch.length).toBeLessThan(8 * 1024);
      expect(idxFetch.signal?.aborted).toBe(false);
    }

    await buffered.stopProducer();
    expect(stalledProducerFetch?.signal?.aborted).toBe(true);
    await producerIter.return?.();

    // Part B: Overlapping producer + bounded keyframe lookback + rapid consecutive seeks
    // (25s -> 45s -> 70s -> 95s) where prior reads stall mid-chunk and overlap with incoming seeks.
    recordedFetches.length = 0;
    stallPredicate = (_start, length) => length > 64 * 1024;
    const waitForChunkFetchAfter = async (index: number): Promise<RecordedFetch> => {
      for (let i = 0; i < 40; i++) {
        const match = recordedFetches.slice(index).find((f) => f.length > 64 * 1024);
        if (match != undefined) {
          return match;
        }
        await Promise.resolve();
      }
      throw new Error(`Expected chunk fetch after index ${index}`);
    };

    // Overlap a running forward producer (25s), a bounded keyframe lookback at an earlier chunk
    // (1s..25s, superseding the producer's active window), and a backfill seek (45s) concurrently,
    // then launch 70s before cancelling 45s + lookback + producer.
    const overlapProducerStart = recordedFetches.length;
    const overlapProducerIter = buffered.messageIterator({
      topics: mockTopicSelection("/cam/front"),
      start: fromNanoSec(25_000_000_000n),
    });
    const overlapProducerFetch = await waitForChunkFetchAfter(overlapProducerStart);

    const lookbackAbort = new AbortController();
    const lookbackStart = recordedFetches.length;
    const lookbackPromise = drainIterator(
      hybrid.messageIterator({
        topics: mockTopicSelection("/cam/front"),
        start: fromNanoSec(1_000_000_000n),
        end: fromNanoSec(25_000_000_000n),
        consumptionType: "full",
        abortSignal: lookbackAbort.signal,
      }),
    );
    const lookbackFetch = await waitForChunkFetchAfter(lookbackStart);
    // Bounded 2-chunk lookback (1s..25s) coalesces chunks 0..1 via readAheadEndOffset (<700 KiB),
    // staying strictly bounded instead of reading ahead through the rest of the >1 MiB file.
    expect(lookbackFetch.length).toBeLessThan(700 * 1024);

    const seek45Abort = new AbortController();
    const seek45Start = recordedFetches.length;
    const seek45Promise = hybrid.getBackfillMessages({
      topics: mockTopicSelection("/cam/front"),
      time: fromNanoSec(45_000_000_000n),
      abortSignal: seek45Abort.signal,
    });
    const seek45Fetch = await waitForChunkFetchAfter(seek45Start);
    expect(seek45Fetch.length).toBeLessThan(400 * 1024);

    // Launch 70s backfill WHILE 45s, lookback, and producer are still in flight, then cancel them!
    const seek70Abort = new AbortController();
    const seek70Start = recordedFetches.length;
    const seek70Promise = hybrid.getBackfillMessages({
      topics: mockTopicSelection("/cam/front"),
      time: fromNanoSec(70_000_000_000n),
      abortSignal: seek70Abort.signal,
    });
    const seek70Fetch = await waitForChunkFetchAfter(seek70Start);
    expect(seek70Fetch.length).toBeLessThan(400 * 1024);

    lookbackAbort.abort();
    seek45Abort.abort();
    await buffered.stopProducer();
    await overlapProducerIter.return?.();
    await lookbackPromise;
    await expect(seek45Promise).resolves.toEqual([]);
    expect(overlapProducerFetch.signal?.aborted).toBe(true);
    expect(lookbackFetch.signal?.aborted).toBe(true);
    expect(seek45Fetch.signal?.aborted).toBe(true);
    expect(seek70Fetch.signal?.aborted).toBe(false);

    // Cancel 70s as the final 95s seek arrives un-stalled.
    const beforeFinalCount = recordedFetches.length;
    stallPredicate = undefined;
    seek70Abort.abort();
    const finalBackfillPromise = hybrid.getBackfillMessages({
      topics: mockTopicSelection("/cam/front"),
      time: fromNanoSec(95_000_000_000n),
    });
    await expect(seek70Promise).resolves.toEqual([]);
    expect(seek70Fetch.signal?.aborted).toBe(true);

    const finalBackfill = await finalBackfillPromise;
    expect(finalBackfill).toHaveLength(1);
    expect(finalBackfill[0]?.receiveTime).toEqual(fromNanoSec(95_000_000_000n));
    expect((finalBackfill[0]?.message as { data: string }).data.startsWith("t95")).toBe(true);

    const finalFetches = recordedFetches.slice(beforeFinalCount);
    // Exactly 2 Range requests: 1 tiny MessageIndex (<8 KiB) + 1 exact Chunk (<400 KiB), 0 aborts!
    expect(finalFetches).toHaveLength(2);
    expect(finalFetches[0]!.length).toBeLessThan(8 * 1024);
    expect(finalFetches[1]!.length).toBeLessThan(400 * 1024);
    expect(finalFetches.every((f) => f.signal?.aborted === false)).toBe(true);

    await buffered.terminate();
  });

  it("reuses LRU-cached seek chunk N during a cross-chunk keyframe lookback without oversized read-ahead", async () => {
    // 5 chunks (~260 KiB each, total >1 MiB so playback read-ahead is >1 MiB).
    const chunkPayloadSize = 260 * 1024;
    const miniBytes = await buildIndexedMcap(
      [
        {
          topic: "/cam/front",
          messages: [
            { timeNs: 1_000_000_000n, text: "t01".padEnd(chunkPayloadSize, "a") },
            { timeNs: 25_000_000_000n, text: "t25".padEnd(chunkPayloadSize, "b") },
            { timeNs: 45_000_000_000n, text: "t45".padEnd(chunkPayloadSize, "c") },
            { timeNs: 70_000_000_000n, text: "t70".padEnd(chunkPayloadSize, "d") },
            { timeNs: 95_000_000_000n, text: "t95".padEnd(chunkPayloadSize, "e") },
          ],
        },
      ],
      { chunkSize: 200 * 1024 },
    );
    expect(miniBytes.byteLength).toBeGreaterThan(1024 * 1024);

    const recordedFetches: Array<{ start: number; end: number; length: number }> = [];
    global.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);
      recordedFetches.push({ start, end, length: end - start + 1 });
      const slice = miniBytes.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          "content-range": `bytes ${start}-${end}/${miniBytes.byteLength}`,
        }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      } as Response;
    });

    const source = new HybridDirectMiniMcapIterableSource({
      miniFile: {
        url: miniUrl,
        sizeBytes: miniBytes.byteLength,
        displayName: "lookback-5chunks.mini.mcap",
      },
    });
    await source.initialize();

    // 1. Seek backfill at 70s caches Chunk N (70s) and its MessageIndex in the LRU.
    recordedFetches.length = 0;
    const backfill = await source.getBackfillMessages({
      topics: mockTopicSelection("/cam/front"),
      time: fromNanoSec(70_000_000_000n),
    });
    expect(backfill).toHaveLength(1);
    expect((backfill[0]?.message as { data: string }).data.startsWith("t70")).toBe(true);
    expect(recordedFetches).toHaveLength(2);

    // 2. Bounded cross-chunk keyframe lookback from 45s (Chunk N-1) to 70s (Chunk N):
    //    - Must fetch ONLY Chunk N-1 + MessageIndex N-1 with exact sizes (never >1 MiB read-ahead)
    //    - Must serve Chunk N + MessageIndex N from LRU with 0 extra fetches!
    recordedFetches.length = 0;
    const lookbackMessages: MessageEvent[] = [];
    for await (const item of source.messageIterator({
      topics: mockTopicSelection("/cam/front"),
      start: fromNanoSec(45_000_000_000n),
      end: fromNanoSec(70_000_000_000n),
      consumptionType: "full",
    })) {
      if (item.type === "message-event") {
        lookbackMessages.push(item.msgEvent);
      }
    }

    expect(lookbackMessages.map((m) => (m.message as { data: string }).data.slice(0, 3))).toEqual([
      "t45",
      "t70",
    ]);
    expect(recordedFetches).toHaveLength(2);
    expect(recordedFetches[0]!.length).toBeLessThan(8 * 1024);
    expect(recordedFetches[1]!.length).toBeLessThan(400 * 1024);

    await source.terminate();
  });

  it("coalesces cold 3-chunk bounded ranges and never overshoots past the bounded end offset on >3-chunk ranges", async () => {
    // 6 chunks (~260 KiB each, total ~1.56 MiB > 1 MiB playback read-ahead).
    const chunkPayloadSize = 260 * 1024;
    const miniBytes = await buildIndexedMcap(
      [
        {
          topic: "/cam/front",
          messages: [
            { timeNs: 1_000_000_000n, text: "t01".padEnd(chunkPayloadSize, "a") },
            { timeNs: 15_000_000_000n, text: "t15".padEnd(chunkPayloadSize, "b") },
            { timeNs: 30_000_000_000n, text: "t30".padEnd(chunkPayloadSize, "c") },
            { timeNs: 45_000_000_000n, text: "t45".padEnd(chunkPayloadSize, "d") },
            { timeNs: 60_000_000_000n, text: "t60".padEnd(chunkPayloadSize, "e") },
            { timeNs: 75_000_000_000n, text: "t75".padEnd(chunkPayloadSize, "f") },
          ],
        },
      ],
      { chunkSize: 200 * 1024 },
    );
    expect(miniBytes.byteLength).toBeGreaterThan(1024 * 1024);

    // Inspect exact chunk boundaries from the MCAP index so we can assert exact byte bounds.
    const indexReader = await McapIndexedReader.Initialize({
      readable: {
        size: async () => BigInt(miniBytes.byteLength),
        read: async (offset, size) =>
          miniBytes.subarray(Number(offset), Number(offset) + Number(size)),
      },
    });
    expect(indexReader.chunkIndexes).toHaveLength(6);
    const chunkEndOffset = (chunkIdx: number): number => {
      const chunk = indexReader.chunkIndexes[chunkIdx]!;
      let minIdxOffset = chunk.chunkStartOffset + chunk.chunkLength;
      for (const off of chunk.messageIndexOffsets.values()) {
        if (off < minIdxOffset) {
          minIdxOffset = off;
        }
      }
      return Number(minIdxOffset + chunk.messageIndexLength);
    };

    const recordedFetches: Array<{ start: number; end: number; length: number }> = [];
    global.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);
      recordedFetches.push({ start, end, length: end - start + 1 });
      const slice = miniBytes.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          "content-range": `bytes ${start}-${end}/${miniBytes.byteLength}`,
        }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      } as Response;
    });

    // Part 1: Cold 3-chunk bounded range (1s..30s = chunks 0..2) must coalesce into ONE chunk
    // Range request (2 total requests: 1 tiny MessageIndex 0 + 1 coalesced 3-chunk window), NOT 6!
    const sourceA = new HybridDirectMiniMcapIterableSource({
      miniFile: {
        url: miniUrl,
        sizeBytes: miniBytes.byteLength,
        displayName: "bounded-3chunks.mini.mcap",
      },
    });
    await sourceA.initialize();

    recordedFetches.length = 0;
    const msgs3: MessageEvent[] = [];
    for await (const item of sourceA.messageIterator({
      topics: mockTopicSelection("/cam/front"),
      start: fromNanoSec(1_000_000_000n),
      end: fromNanoSec(30_000_000_000n),
      consumptionType: "full",
    })) {
      if (item.type === "message-event") {
        msgs3.push(item.msgEvent);
      }
    }
    expect(msgs3.map((m) => (m.message as { data: string }).data.slice(0, 3))).toEqual([
      "t01",
      "t15",
      "t30",
    ]);
    expect(recordedFetches).toHaveLength(2);
    expect(recordedFetches[0]!.length).toBeLessThan(8 * 1024);
    expect(recordedFetches[1]!.end).toBe(chunkEndOffset(2) - 1);
    await sourceA.terminate();

    // Part 2: Bounded >3-chunk range (1s..45s = 4 chunks out of 6) must NEVER overshoot past
    // chunk 3's end offset (0 bytes read from chunks 4 or 5).
    const sourceB = new HybridDirectMiniMcapIterableSource({
      miniFile: {
        url: miniUrl,
        sizeBytes: miniBytes.byteLength,
        displayName: "bounded-4chunks.mini.mcap",
      },
    });
    await sourceB.initialize();

    recordedFetches.length = 0;
    const msgs4: MessageEvent[] = [];
    for await (const item of sourceB.messageIterator({
      topics: mockTopicSelection("/cam/front"),
      start: fromNanoSec(1_000_000_000n),
      end: fromNanoSec(45_000_000_000n),
      consumptionType: "full",
    })) {
      if (item.type === "message-event") {
        msgs4.push(item.msgEvent);
      }
    }
    expect(msgs4.map((m) => (m.message as { data: string }).data.slice(0, 3))).toEqual([
      "t01",
      "t15",
      "t30",
      "t45",
    ]);
    const chunk3End = chunkEndOffset(3);
    expect(recordedFetches.length).toBeGreaterThan(0);
    for (const req of recordedFetches) {
      expect(req.end).toBeLessThan(chunk3End);
    }
    await sourceB.terminate();
  });

  it("caps worker Range LRU cache to 32 MiB for 16 GB Windows low-memory footprint", () => {
    expect(MINI_READABLE_MAX_CACHED_BYTES).toBe(32 * 1024 * 1024);
  });
});
