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

import { ShardManifestIterableSource } from "./ShardManifestIterableSource";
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
});
