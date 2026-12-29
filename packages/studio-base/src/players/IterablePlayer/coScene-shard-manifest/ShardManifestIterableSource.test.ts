// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { McapIndexedReader, McapTypes } from "@mcap/core";

import { loadDecompressHandlers } from "@foxglove/mcap-support";
import { Initalization } from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import { McapIndexedIterableSource } from "@foxglove/studio-base/players/IterablePlayer/Mcap/McapIndexedIterableSource";
import { mockTopicSelection } from "@foxglove/studio-base/test/mocks/mockTopicSelection";

import {
  MAX_PER_SHARD_LRU_CACHE_BYTES,
  MIN_PER_SHARD_LRU_CACHE_BYTES,
  SHARD_READ_AHEAD_MAX_BYTES,
  SHARD_READ_AHEAD_SECONDS,
  ShardManifestIterableSource,
  TOTAL_SHARD_LRU_CACHE_BYTES,
} from "./ShardManifestIterableSource";
import { Manifest, ShardEntry } from "./manifest";

jest.mock("@mcap/core", () => ({
  McapIndexedReader: {
    Initialize: jest.fn(),
  },
}));

jest.mock("@foxglove/mcap-support", () => ({
  loadDecompressHandlers: jest.fn(),
}));

jest.mock("@foxglove/studio-base/players/IterablePlayer/Mcap/McapIndexedIterableSource", () => ({
  McapIndexedIterableSource: jest.fn(),
}));

const mockInitializeReader = McapIndexedReader.Initialize as jest.MockedFunction<
  typeof McapIndexedReader.Initialize
>;
const mockLoadDecompressHandlers = loadDecompressHandlers as jest.MockedFunction<
  typeof loadDecompressHandlers
>;
const mockMcapIndexedIterableSource = McapIndexedIterableSource as jest.MockedClass<
  typeof McapIndexedIterableSource
>;
const mockReader = {} as unknown as McapIndexedReader;
const mockDecompressHandlers: McapTypes.DecompressHandlers = {};

function mockDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function shard(id: string): ShardEntry {
  return {
    id,
    kind: "topic",
    topic: "/cam/h264",
    schema: "CompressedImage",
    profile: "480p10",
    filename: `${id}.mcap`,
    sizeBytes: 1024,
    sha256: "0".repeat(64),
    timeRange: { startNs: "0", endNs: "1000000000" },
    topics: [{ name: "/cam/h264", schema: "CompressedImage", messageCount: 1 }],
    messageCount: 1,
  };
}

function manifest(): Manifest {
  return {
    version: 1,
    sourceFiles: [
      {
        name: "record",
        sha256: "0".repeat(64),
        sizeBytes: 2048,
        timeRange: { startNs: "0", endNs: "1000000000" },
      },
    ],
    profiles: [{ id: "480p10", modality: "video", label: "480p", params: { h: 480, fps: 10 } }],
    shards: [shard("input-a"), shard("input-b")],
  };
}

function mockSecondShardTimeRange(startNs: string, endNs: string): void {
  const modifiedManifest = manifest();
  modifiedManifest.shards[1] = {
    ...modifiedManifest.shards[1]!,
    timeRange: { startNs, endNs },
  };
  global.fetch = jest.fn(
    async (..._args: Parameters<typeof fetch>): Promise<Response> =>
      ({
        ok: true,
        json: async () => modifiedManifest,
      }) as Response,
  );
}

function initResult(): Initalization {
  return {
    start: { sec: 0, nsec: 0 },
    end: { sec: 1, nsec: 0 },
    topics: [{ name: "/cam/h264", schemaName: "CompressedImage" }],
    topicStats: new Map(),
    datatypes: new Map(),
    profile: undefined,
    problems: [],
    publishersByTopic: new Map(),
  };
}

function indexedSource(): McapIndexedIterableSource {
  return {
    sourceType: "serialized",
    initialize: jest.fn(async () => initResult()),
    messageIterator: jest.fn(async function* () {
      yield* [];
    }),
    getBackfillMessages: jest.fn(async () => []),
  } as unknown as McapIndexedIterableSource;
}

describe("ShardManifestIterableSource", () => {
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    global.fetch = jest.fn(
      async (..._args: Parameters<typeof fetch>): Promise<Response> =>
        ({
          ok: true,
          json: async () => manifest(),
        }) as Response,
    );

    mockInitializeReader.mockReset();
    mockInitializeReader.mockResolvedValue(mockReader);
    mockLoadDecompressHandlers.mockReset();
    mockLoadDecompressHandlers.mockResolvedValue(mockDecompressHandlers);
    mockMcapIndexedIterableSource.mockReset();
    mockMcapIndexedIterableSource.mockImplementation(() => indexedSource());
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("reuses persistent eager readers and lazily opens uncached shard readers across seeks", async () => {
    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });

    await source.initialize();
    // input-a was opened eagerly during initialize(); input-b stays lazy.
    expect(mockInitializeReader).toHaveBeenCalledTimes(1);

    const pendingOpens: Array<ReturnType<typeof mockDeferred<McapIndexedReader>>> = [];
    mockInitializeReader.mockReset();
    mockInitializeReader.mockImplementation(async () => {
      const pending = mockDeferred<McapIndexedReader>();
      pendingOpens.push(pending);
      return await pending.promise;
    });

    const iterator = source.messageIterator({
      topics: mockTopicSelection("/cam/h264"),
      start: { sec: 0, nsec: 0 },
      end: { sec: 1, nsec: 0 },
      consumptionType: "partial",
    });

    const next = iterator.next();
    await Promise.resolve();

    // Only input-b needs a lazy open; input-a is reused directly from #openChildren.
    expect(pendingOpens).toHaveLength(1);

    pendingOpens[0]!.resolve(mockReader);
    await expect(next).resolves.toEqual({ done: true, value: undefined });

    // A subsequent seek / messageIterator over the same shards must reuse BOTH persistent readers
    // with zero header/footer/summary re-fetches!
    mockInitializeReader.mockClear();
    const secondIterator = source.messageIterator({
      topics: mockTopicSelection("/cam/h264"),
      start: { sec: 0, nsec: 0 },
      end: { sec: 1, nsec: 0 },
      consumptionType: "partial",
    });
    await expect(secondIterator.next()).resolves.toEqual({ done: true, value: undefined });
    expect(mockInitializeReader).not.toHaveBeenCalled();

    // Subsequent backfill also reuses both persistent readers with 0 re-opens.
    await source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264"),
      time: { sec: 0, nsec: 500_000_000 },
    });
    expect(mockInitializeReader).not.toHaveBeenCalled();
  });

  it("cancels an in-flight lazy shard open without caching it when aborted", async () => {
    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });
    const abortController = new AbortController();

    await source.initialize();

    const pendingOpens: Array<ReturnType<typeof mockDeferred<McapIndexedReader>>> = [];
    mockInitializeReader.mockReset();
    mockInitializeReader.mockImplementation(async () => {
      const pending = mockDeferred<McapIndexedReader>();
      pendingOpens.push(pending);
      return await pending.promise;
    });

    const iterator = source.messageIterator({
      topics: mockTopicSelection("/cam/h264"),
      start: { sec: 0, nsec: 0 },
      end: { sec: 1, nsec: 0 },
      consumptionType: "partial",
      abortSignal: abortController.signal,
    });

    const next = iterator.next();
    await Promise.resolve();
    expect(pendingOpens).toHaveLength(1);

    abortController.abort();
    const abortError = new DOMException("signal is aborted without reason", "AbortError");
    pendingOpens[0]!.reject(abortError);

    await expect(next).resolves.toEqual({ done: true, value: undefined });

    mockInitializeReader.mockReset();
    mockInitializeReader.mockResolvedValue(mockReader);

    // input-b was never cached when its lazy open aborted, so backfill now opens it once.
    await source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264"),
      time: { sec: 0, nsec: 0 },
    });

    expect(mockInitializeReader).toHaveBeenCalledTimes(1);
  });

  it("cancels an abortable lazy backfill shard open via temporary abort signal while reusing eager readers", async () => {
    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });
    const abortController = new AbortController();
    const abortPromise = new Promise<void>((resolve) => {
      abortController.signal.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
    });

    await source.initialize();

    mockInitializeReader.mockReset();
    mockInitializeReader.mockImplementation(async ({ readable }) => {
      await abortPromise;
      await readable.read(0n, 1n);
      return mockReader;
    });

    const backfill = source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264"),
      time: { sec: 0, nsec: 0 },
      abortSignal: abortController.signal,
    });

    await Promise.resolve();
    abortController.abort();

    await expect(backfill).resolves.toEqual([]);
    // Only lazy input-b attempted to open; eager input-a was already cached.
    expect(mockInitializeReader).toHaveBeenCalledTimes(1);

    mockInitializeReader.mockReset();
    mockInitializeReader.mockResolvedValue(mockReader);

    await source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264"),
      time: { sec: 0, nsec: 0 },
    });

    expect(mockInitializeReader).toHaveBeenCalledTimes(1);
  });

  it("runs getBackfillMessages in parallel across matching shards", async () => {
    const gateA = mockDeferred<void>();
    const gateB = mockDeferred<void>();
    let startedCount = 0;
    const sources: McapIndexedIterableSource[] = [];
    mockMcapIndexedIterableSource.mockImplementation(() => {
      const idx = sources.length;
      const src = {
        sourceType: "serialized",
        initialize: jest.fn(async () => initResult()),
        messageIterator: jest.fn(async function* () {
          yield* [];
        }),
        getBackfillMessages: jest.fn(async () => {
          startedCount++;
          await (idx === 0 ? gateA.promise : gateB.promise);
          return [
            {
              topic: "/cam/h264",
              receiveTime: { sec: 0, nsec: idx === 0 ? 100 : 200 },
              message: new Uint8Array([idx]),
              sizeInBytes: 1,
              schemaName: "CompressedImage",
            },
          ];
        }),
      } as unknown as McapIndexedIterableSource;
      sources.push(src);
      return src;
    });

    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });
    await source.initialize();

    const backfillPromise = source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264"),
      time: { sec: 1, nsec: 0 },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    // Both shard backfill calls must be in flight simultaneously (not serialized).
    expect(startedCount).toBe(2);

    gateB.resolve();
    gateA.resolve();
    const results = await backfillPromise;
    expect(results.map((m) => m.receiveTime.nsec)).toEqual([100, 200]);
  });

  it("preserves non-abort errors from backfill lazy shard opens", async () => {
    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });

    await source.initialize();

    mockInitializeReader.mockReset();
    mockInitializeReader.mockRejectedValue(new Error("open failed"));

    await expect(
      source.getBackfillMessages({
        topics: mockTopicSelection("/cam/h264"),
        time: { sec: 0, nsec: 0 },
      }),
    ).rejects.toThrow("open failed");
  });

  it("skips backfill shards whose first message is after the target", async () => {
    mockSecondShardTimeRange("500000000", "1000000000");

    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });
    await source.initialize();
    expect(mockMcapIndexedIterableSource).toHaveBeenCalledTimes(1);

    await source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264"),
      time: { sec: 0, nsec: 100_000_000 },
    });

    expect(mockMcapIndexedIterableSource).toHaveBeenCalledTimes(1);
  });

  it("includes a backfill shard whose first message is at the target", async () => {
    mockSecondShardTimeRange("100000000", "1000000000");

    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });
    await source.initialize();

    await source.getBackfillMessages({
      topics: mockTopicSelection("/cam/h264"),
      time: { sec: 0, nsec: 100_000_000 },
    });

    expect(mockMcapIndexedIterableSource).toHaveBeenCalledTimes(2);
  });

  it("skips message iterator shards outside the requested time range", async () => {
    mockSecondShardTimeRange("500000000", "1000000000");

    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });
    await source.initialize();
    mockInitializeReader.mockClear();

    const iterator = source.messageIterator({
      topics: mockTopicSelection("/cam/h264"),
      start: { sec: 0, nsec: 0 },
      end: { sec: 0, nsec: 100_000_000 },
      consumptionType: "partial",
    });
    await iterator.next();

    // input-a is reused from #openChildren and input-b is pruned -> 0 new opens.
    expect(mockInitializeReader).toHaveBeenCalledTimes(0);
  });

  it("skips message iterator shards that end before the requested time range", async () => {
    mockSecondShardTimeRange("0", "100000000");

    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });
    await source.initialize();
    mockInitializeReader.mockClear();

    const iterator = source.messageIterator({
      topics: mockTopicSelection("/cam/h264"),
      start: { sec: 0, nsec: 500_000_000 },
      end: { sec: 0, nsec: 600_000_000 },
      consumptionType: "partial",
    });
    await iterator.next();

    // input-a is reused from #openChildren and input-b is pruned -> 0 new opens.
    expect(mockInitializeReader).toHaveBeenCalledTimes(0);
  });

  it("includes a message iterator shard that starts at the requested range end", async () => {
    mockSecondShardTimeRange("100000000", "1000000000");

    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });
    await source.initialize();
    mockInitializeReader.mockClear();

    const iterator = source.messageIterator({
      topics: mockTopicSelection("/cam/h264"),
      start: { sec: 0, nsec: 0 },
      end: { sec: 0, nsec: 100_000_000 },
      consumptionType: "partial",
    });
    await iterator.next();

    // input-a is reused from #openChildren; input-b is lazily opened -> 1 new open.
    expect(mockInitializeReader).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: "empty-string", startNs: "", endNs: "" },
    { label: "whitespace", startNs: " ", endNs: " " },
    { label: "non-numeric", startNs: "NaN", endNs: "abc" },
    { label: "reversed", startNs: "1000000000", endNs: "0" },
  ])(
    "conservatively keeps message iterator shards with a $label time range",
    async ({ startNs, endNs }) => {
      // BigInt("") silently coerces to 0n and reversed ranges compare "validly", so a naive
      // comparison would prune a shard that still contains data. Malformed ranges must fall back
      // to reading the shard.
      mockSecondShardTimeRange(startNs, endNs);

      const source = new ShardManifestIterableSource({
        manifestUrl: "https://example.com/manifest.json",
      });
      await source.initialize();
      mockInitializeReader.mockClear();

      const iterator = source.messageIterator({
        topics: mockTopicSelection("/cam/h264"),
        start: { sec: 0, nsec: 500_000_000 },
        end: { sec: 0, nsec: 600_000_000 },
        consumptionType: "partial",
      });
      await iterator.next();

      // input-a is reused from #openChildren; input-b is lazily opened -> 1 new open.
      expect(mockInitializeReader).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { label: "empty-string", startNs: "", endNs: "" },
    { label: "reversed", startNs: "1000000000", endNs: "0" },
  ])(
    "conservatively keeps backfill shards with a $label time range",
    async ({ startNs, endNs }) => {
      mockSecondShardTimeRange(startNs, endNs);

      const source = new ShardManifestIterableSource({
        manifestUrl: "https://example.com/manifest.json",
      });
      await source.initialize();
      expect(mockMcapIndexedIterableSource).toHaveBeenCalledTimes(1);

      await source.getBackfillMessages({
        topics: mockTopicSelection("/cam/h264"),
        time: { sec: 0, nsec: 100_000_000 },
      });

      expect(mockMcapIndexedIterableSource).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    {
      label: "start",
      start: undefined,
      end: { sec: 0, nsec: 100_000_000 },
    },
    {
      label: "end",
      start: { sec: 0, nsec: 0 },
      end: undefined,
    },
    {
      label: "both bounds",
      start: undefined,
      end: undefined,
    },
  ])("does not prune shards when $label is omitted", async ({ start, end }) => {
    mockSecondShardTimeRange("500000000", "1000000000");

    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });
    await source.initialize();
    mockInitializeReader.mockClear();

    const iterator = source.messageIterator({
      topics: mockTopicSelection("/cam/h264"),
      start,
      end,
      consumptionType: "partial",
    });
    await iterator.next();

    // input-a is reused from #openChildren; input-b is lazily opened -> 1 new open.
    expect(mockInitializeReader).toHaveBeenCalledTimes(1);
  });

  it("reports hasCompressedVideoTopic as true even when preferredProfile excludes the compressed video shard", async () => {
    const manifestWithExcludedVideo: Manifest = {
      version: 1,
      sourceFiles: [
        {
          name: "record",
          sha256: "0".repeat(64),
          sizeBytes: 2048,
          timeRange: { startNs: "0", endNs: "1000000000" },
        },
      ],
      profiles: [
        { id: "480p10", modality: "video", label: "480p", params: { h: 480, fps: 10 } },
        { id: "720p15", modality: "video", label: "720p", params: { h: 720, fps: 15 } },
      ],
      shards: [
        {
          id: "tail-0",
          kind: "tail",
          filename: "tail.mcap",
          sizeBytes: 512,
          sha256: "0".repeat(64),
          timeRange: { startNs: "0", endNs: "1000000000" },
          topics: [{ name: "/imu", schema: "sensor_msgs/Imu", messageCount: 1 }],
        },
        {
          id: "cam-480p",
          kind: "topic",
          topic: "/cam/h264",
          schema: "foxglove.CompressedVideo",
          profile: "480p10",
          filename: "cam-480p.mcap",
          sizeBytes: 1024,
          sha256: "0".repeat(64),
          timeRange: { startNs: "0", endNs: "1000000000" },
          topics: [{ name: "/cam/h264", schema: "foxglove.CompressedVideo", messageCount: 1 }],
          messageCount: 1,
        },
      ],
    };
    global.fetch = jest.fn(
      async (..._args: Parameters<typeof fetch>): Promise<Response> =>
        ({
          ok: true,
          json: async () => manifestWithExcludedVideo,
        }) as Response,
    );
    mockMcapIndexedIterableSource.mockImplementation(
      () =>
        ({
          sourceType: "serialized",
          initialize: jest.fn(async () => ({
            ...initResult(),
            topics: [{ name: "/imu", schemaName: "sensor_msgs/Imu" }],
          })),
          messageIterator: jest.fn(async function* () {
            yield* [];
          }),
          getBackfillMessages: jest.fn(async () => []),
        }) as unknown as McapIndexedIterableSource,
    );

    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
      preferredProfile: "720p15",
    });
    const init = await source.initialize();

    expect(init.topics).toEqual([{ name: "/imu", schemaName: "sensor_msgs/Imu" }]);
    expect(init.hasCompressedVideoTopic).toBe(true);
  });

  it("reports hasCompressedVideoTopic as true when a compressed video channel has an unparseable schema", async () => {
    const manifestWithBrokenVideo: Manifest = {
      version: 1,
      sourceFiles: [
        {
          name: "record",
          sha256: "0".repeat(64),
          sizeBytes: 2048,
          timeRange: { startNs: "0", endNs: "1000000000" },
        },
      ],
      profiles: [{ id: "480p10", modality: "video", label: "480p", params: { h: 480, fps: 10 } }],
      shards: [
        {
          id: "cam-broken",
          kind: "topic",
          topic: "/cam/h264",
          schema: "foxglove.CompressedVideo",
          profile: "480p10",
          filename: "cam-broken.mcap",
          sizeBytes: 1024,
          sha256: "0".repeat(64),
          timeRange: { startNs: "0", endNs: "1000000000" },
          topics: [{ name: "/cam/h264", schema: "foxglove.CompressedVideo", messageCount: 1 }],
          messageCount: 1,
        },
      ],
    };
    global.fetch = jest.fn(
      async (..._args: Parameters<typeof fetch>): Promise<Response> =>
        ({
          ok: true,
          json: async () => manifestWithBrokenVideo,
        }) as Response,
    );
    mockMcapIndexedIterableSource.mockImplementation(
      () =>
        ({
          sourceType: "serialized",
          initialize: jest.fn(async () => ({
            ...initResult(),
            topics: [],
            problems: [{ severity: "error", message: "Failed to parse schema" }],
          })),
          messageIterator: jest.fn(async function* () {
            yield* [];
          }),
          getBackfillMessages: jest.fn(async () => []),
        }) as unknown as McapIndexedIterableSource,
    );

    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });
    const init = await source.initialize();

    expect(init.topics).toEqual([]);
    expect(init.problems).toHaveLength(1);
    expect(init.hasCompressedVideoTopic).toBe(true);
  });

  it("keeps delayed state messages in order during partial playback", async () => {
    const data = manifest();
    data.shards[1] = {
      ...shard("tail"),
      kind: "tail",
      topic: undefined,
      schema: undefined,
      profile: undefined,
      topics: [{ name: "/tf", schema: "tf2_msgs/TFMessage", messageCount: 2 }],
    };
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => data }) as Response);
    // initialize() opens the tail before opening the video lazily.
    const child = (topic: string, schemaName: string) =>
      ({
        sourceType: "serialized",
        initialize: async () => ({ ...initResult(), topics: [{ name: topic, schemaName }] }),
        async *messageIterator() {
          for (const nsec of [0, topic === "/tf" ? 250_000_000 : 500_000_000]) {
            if (topic === "/tf" && nsec > 0) {
              await new Promise((resolve) => setTimeout(resolve, 160));
            }
            yield {
              type: "message-event" as const,
              msgEvent: {
                topic,
                schemaName,
                receiveTime: { sec: 0, nsec },
                message: new Uint8Array([1]),
                sizeInBytes: 1,
              },
            };
          }
        },
      }) as unknown as McapIndexedIterableSource;
    mockMcapIndexedIterableSource
      .mockImplementationOnce(() => child("/tf", "tf2_msgs/TFMessage"))
      .mockImplementationOnce(() => child("/cam/h264", "CompressedImage"));
    const source = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
    });
    await source.initialize();
    const times: number[] = [];
    for await (const item of source.messageIterator({
      topics: mockTopicSelection("/cam/h264", "/tf"),
      start: { sec: 0, nsec: 0 },
      end: { sec: 1, nsec: 0 },
      consumptionType: "partial",
    })) {
      if (item.type === "message-event") {
        times.push(item.msgEvent.receiveTime.nsec);
      }
    }
    expect(times).toEqual([0, 0, 250_000_000, 500_000_000]);
  });

  it("streams 4 healthy camera shards without stalling when shard 5 blocks 500ms/call and preserves exact CachingIterableSource backfill/range semantics", async () => {
    const { CachingIterableSource } = await import("../CachingIterableSource");
    const NS_PER_SEC = 1_000_000_000n;
    const topics = ["/cam0", "/cam1", "/cam2", "/cam3", "/cam4"];
    const multiCamManifest: Manifest = {
      version: 1,
      sourceFiles: [
        {
          name: "multicam",
          sha256: "0".repeat(64),
          sizeBytes: 10240,
          timeRange: { startNs: "0", endNs: (5n * NS_PER_SEC).toString() },
        },
      ],
      profiles: [
        { id: "native", modality: "video", label: "Native", params: { h: 1080, fps: 30 } },
      ],
      shards: topics.map((topic, idx) => ({
        id: `cam-${idx}`,
        kind: "topic",
        topic,
        schema: "foxglove.CompressedVideo",
        profile: "native",
        filename: `cam-${idx}.mcap`,
        sizeBytes: 2048,
        sha256: "0".repeat(64),
        timeRange: { startNs: "0", endNs: (5n * NS_PER_SEC).toString() },
        topics: [{ name: topic, schema: "foxglove.CompressedVideo", messageCount: 6 }],
        messageCount: 6,
      })),
    };

    global.fetch = jest.fn(
      async (..._args: Parameters<typeof fetch>): Promise<Response> =>
        ({
          ok: true,
          json: async () => multiCamManifest,
        }) as Response,
    );

    const cam4StallGate = mockDeferred<void>();
    let cam4SlowEnabled = true;
    const backfillCallsByTopic = new Map<string, number>();

    mockInitializeReader.mockImplementation(
      async ({ readable }) => readable as unknown as McapIndexedReader,
    );

    let shardAssignIdx = 0;
    mockMcapIndexedIterableSource.mockImplementation(() => {
      const idx = shardAssignIdx++;
      const topic = topics[idx] ?? "/cam0";
      return {
        sourceType: "serialized",
        initialize: jest.fn(async () => ({
          start: { sec: 0, nsec: 0 },
          end: { sec: 5, nsec: 0 },
          topics: [{ name: topic, schemaName: "foxglove.CompressedVideo" }],
          topicStats: new Map([[topic, { numMessages: 6 }]]),
          datatypes: new Map(),
          profile: undefined,
          problems: [],
          publishersByTopic: new Map(),
        })),
        messageIterator: jest.fn(async function* (args: {
          start?: { sec: number; nsec: number };
          end?: { sec: number; nsec: number };
        }) {
          const startSec = args.start?.sec ?? 0;
          const endSec = args.end?.sec ?? 5;
          for (let sec = startSec; sec <= endSec; sec++) {
            if (topic === "/cam4" && cam4SlowEnabled && sec >= 1) {
              await cam4StallGate.promise;
            }
            yield {
              type: "message-event" as const,
              msgEvent: {
                topic,
                receiveTime: { sec, nsec: 0 },
                message: new Uint8Array([idx, sec]),
                sizeInBytes: 2,
                schemaName: "foxglove.CompressedVideo",
              },
            };
          }
        }),
        getBackfillMessages: jest.fn(async (args: { time: { sec: number; nsec: number } }) => {
          backfillCallsByTopic.set(topic, (backfillCallsByTopic.get(topic) ?? 0) + 1);
          const sec = Math.min(5, Math.max(0, args.time.sec));
          return [
            {
              topic,
              receiveTime: { sec, nsec: 0 },
              message: new Uint8Array([idx, sec]),
              sizeInBytes: 2,
              schemaName: "foxglove.CompressedVideo",
            },
          ];
        }),
      } as unknown as McapIndexedIterableSource;
    });

    const shardSource = new ShardManifestIterableSource({
      manifestUrl: "https://example.com/manifest.json",
      maxShardStallMs: 25,
    });
    const cachingSource = new CachingIterableSource<Uint8Array>(shardSource);
    await cachingSource.initialize();

    const allSelection = mockTopicSelection(...topics);
    const t0 = Date.now();
    const streamed: Array<{ topic: string; sec: number }> = [];
    for await (const res of cachingSource.messageIterator({
      topics: allSelection,
      start: { sec: 0, nsec: 0 },
      end: { sec: 5, nsec: 0 },
      consumptionType: "partial",
    })) {
      if (res.type === "message-event") {
        streamed.push({ topic: res.msgEvent.topic, sec: res.msgEvent.receiveTime.sec });
      }
    }
    const elapsedMs = Date.now() - t0;

    // 4 healthy cameras finish all 6 seconds immediately (< 250ms) even though /cam4 never unblocked.
    expect(elapsedMs).toBeLessThan(250);
    for (const healthyTopic of ["/cam0", "/cam1", "/cam2", "/cam3"]) {
      expect(streamed.filter((m) => m.topic === healthyTopic).map((m) => m.sec)).toEqual([
        0, 1, 2, 3, 4, 5,
      ]);
    }
    // Strictly monotonic timestamps across the merged stream.
    for (let i = 1; i < streamed.length; i++) {
      expect(streamed[i]!.sec).toBeGreaterThanOrEqual(streamed[i - 1]!.sec);
    }

    // CachingIterableSource must keep healthy cams cached while refusing stale cached reads for /cam4!
    const healthyRange = cachingSource.readCachedRange({
      topics: new Set(["/cam0", "/cam1", "/cam2", "/cam3"]),
      start: { sec: 2, nsec: 0 },
      end: { sec: 4, nsec: 0 },
    });
    expect(healthyRange.complete).toBe(true);
    expect(healthyRange.messages).toHaveLength(12);

    const omittedCam4Range = cachingSource.readCachedRange({
      topics: new Set(["/cam4"]),
      start: { sec: 2, nsec: 0 },
      end: { sec: 4, nsec: 0 },
    });
    expect(omittedCam4Range.complete).toBe(false);

    // Backfill at sec=3 must serve healthy cams from RAM (0 source backfill calls) AND fetch exact
    // authentic sec=3 frame for /cam4 from the underlying shard (never stale sec=0!).
    backfillCallsByTopic.clear();
    const backfill = await cachingSource.getBackfillMessages({
      topics: allSelection,
      time: { sec: 3, nsec: 0 },
    });
    expect(backfillCallsByTopic.get("/cam0")).toBeUndefined();
    expect(backfillCallsByTopic.get("/cam4")).toBe(1);
    const cam4Backfill = backfill.find((m) => m.topic === "/cam4");
    expect(cam4Backfill?.receiveTime).toEqual({ sec: 3, nsec: 0 });
    expect(cam4Backfill?.message).toEqual(new Uint8Array([4, 3]));

    // Once /cam4 recovers, re-reading restores full 5-camera completeness in cache!
    cam4SlowEnabled = false;
    cam4StallGate.resolve();
    const recovered: Array<{ topic: string; sec: number }> = [];
    for await (const res of cachingSource.messageIterator({
      topics: allSelection,
      start: { sec: 0, nsec: 0 },
      end: { sec: 5, nsec: 0 },
      consumptionType: "partial",
    })) {
      if (res.type === "message-event") {
        recovered.push({ topic: res.msgEvent.topic, sec: res.msgEvent.receiveTime.sec });
      }
    }
    expect(recovered.filter((m) => m.topic === "/cam4").map((m) => m.sec)).toEqual([
      0, 1, 2, 3, 4, 5,
    ]);
    expect(
      cachingSource.readCachedRange({
        topics: new Set(["/cam4"]),
        start: { sec: 2, nsec: 0 },
        end: { sec: 4, nsec: 0 },
      }).complete,
    ).toBe(true);

    await cachingSource.terminate();
  });

  it("caps shared shard Range LRU to 32 MiB ([4 MiB, 16 MiB]/shard) and read-ahead to 8s / 8 MiB", () => {
    expect(TOTAL_SHARD_LRU_CACHE_BYTES).toBe(32 * 1024 * 1024);
    expect(MIN_PER_SHARD_LRU_CACHE_BYTES).toBe(4 * 1024 * 1024);
    expect(MAX_PER_SHARD_LRU_CACHE_BYTES).toBe(16 * 1024 * 1024);
    expect(SHARD_READ_AHEAD_SECONDS).toBe(8);
    expect(SHARD_READ_AHEAD_MAX_BYTES).toBe(8 * 1024 * 1024);
  });
});
