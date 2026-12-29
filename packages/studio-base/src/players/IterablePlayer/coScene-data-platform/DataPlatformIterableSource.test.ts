// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { McapWriter } from "@mcap/core";
import race from "race-as-promised";

import { TempBuffer } from "@foxglove/mcap-support";
import { mockTopicSelection } from "@foxglove/studio-base/test/mocks/mockTopicSelection";

import {
  DataPlatformInterableSourceConsoleApi,
  DataPlatformIterableSource,
} from "./DataPlatformIterableSource";

async function delay(ms: number): Promise<"timeout"> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
  return "timeout";
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await delay(10);
  }
  expect(predicate()).toBe(true);
}

describe("DataPlatformIterableSource", () => {
  function makeApi(
    getStreams: DataPlatformInterableSourceConsoleApi["getStreams"],
  ): DataPlatformInterableSourceConsoleApi {
    return {
      async topics() {
        return {
          start: "1970-01-01T00:00:00.000Z",
          end: "1970-01-01T00:00:03.000Z",
          metaData: [
            {
              topic: "/json",
              encoding: "json",
              schemaName: "JsonMessage",
              schemaEncoding: "jsonschema",
              schema: new TextEncoder().encode(JSON.stringify({ type: "object" })),
              version: "1",
            },
          ],
        };
      },
      getStreams,
    };
  }

  it("aborts the active getStreams request when the iterator abort signal fires", async () => {
    let getStreamsSignal: AbortSignal | undefined;

    const api = makeApi(async ({ signal }) => {
      getStreamsSignal = signal;
      return await new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });

    const source = new DataPlatformIterableSource({
      api,
      params: { key: "record-id", projectName: "warehouses/w/projects/p" },
      requestWindow: { sec: 1, nsec: 0 },
    });
    await source.initialize();

    const abortController = new AbortController();
    const iterator = source.messageIterator({
      topics: mockTopicSelection("/json"),
      start: { sec: 0, nsec: 0 },
      end: { sec: 0, nsec: 0 },
      consumptionType: "partial",
      abortSignal: abortController.signal,
    });

    const nextPromise = iterator.next();
    await waitFor(() => getStreamsSignal != undefined);

    abortController.abort();

    expect(getStreamsSignal?.aborted).toBe(true);
    await expect(race([nextPromise, delay(50)])).resolves.toMatchObject({
      done: true,
    });
  });

  it("does not request the next partial window after the iterator abort signal fires", async () => {
    const abortController = new AbortController();
    const getStreams = jest.fn(async ({ signal }) => {
      return await new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
        abortController.abort();
        if (signal.aborted === true) {
          reject(new DOMException("Aborted", "AbortError"));
        }
      });
    });
    const source = new DataPlatformIterableSource({
      api: makeApi(getStreams),
      params: { key: "record-id", projectName: "warehouses/w/projects/p" },
      requestWindow: { sec: 1, nsec: 0 },
    });
    await source.initialize();

    const iterator = source.messageIterator({
      topics: mockTopicSelection("/json"),
      start: { sec: 0, nsec: 0 },
      end: { sec: 3, nsec: 0 },
      consumptionType: "partial",
      abortSignal: abortController.signal,
    });

    await expect(race([iterator.next(), delay(50)])).resolves.toEqual({ done: true });
    expect(getStreams).toHaveBeenCalledTimes(1);
    expect(getStreams.mock.calls[0]?.[0].signal.aborted).toBe(true);
  });

  it("does not request streams when the iterator abort signal is already aborted", async () => {
    const abortController = new AbortController();
    abortController.abort();
    const getStreams = jest.fn(async () => {
      throw new Error("should not request streams");
    });
    const source = new DataPlatformIterableSource({
      api: makeApi(getStreams),
      params: { key: "record-id", projectName: "warehouses/w/projects/p" },
      requestWindow: { sec: 1, nsec: 0 },
    });
    await source.initialize();

    const iterator = source.messageIterator({
      topics: mockTopicSelection("/json"),
      start: { sec: 0, nsec: 0 },
      end: { sec: 3, nsec: 0 },
      consumptionType: "partial",
      abortSignal: abortController.signal,
    });

    await expect(iterator.next()).resolves.toEqual({ done: true });
    expect(getStreams).not.toHaveBeenCalled();
  });

  it("forwards abortSignal from initialize() to consoleApi.topics()", async () => {
    let topicsSignal: AbortSignal | undefined;
    const topics = jest.fn(async (_key: string, options?: { abortSignal?: AbortSignal }) => {
      topicsSignal = options?.abortSignal;
      return await new Promise<
        Awaited<ReturnType<DataPlatformInterableSourceConsoleApi["topics"]>>
      >((_resolve, reject) => {
        options?.abortSignal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });

    const source = new DataPlatformIterableSource({
      api: {
        topics,
        getStreams: jest.fn(),
      },
      params: { key: "record-id", projectName: "warehouses/w/projects/p" },
    });

    const abortController = new AbortController();
    const initPromise = source.initialize(abortController.signal);
    await waitFor(() => topicsSignal != undefined);

    abortController.abort();
    expect(topicsSignal?.aborted).toBe(true);
    await expect(initPromise).rejects.toThrow("Aborted");
  });

  it("attaches structured topic metadata to schema initialization PlayerProblems", async () => {
    const source = new DataPlatformIterableSource({
      api: {
        topics: async () => ({
          start: "1970-01-01T00:00:00.000Z",
          end: "1970-01-01T00:00:03.000Z",
          metaData: [
            {
              topic: "/missing_schema",
              encoding: "cdr",
              schemaName: "std_msgs/msg/String",
              schemaEncoding: "ros2msg",
              schema: undefined,
              version: "1",
            },
            {
              topic: "/bad_schema",
              encoding: "unsupported_encoding",
              schemaName: "BadMsg",
              schemaEncoding: "unsupported_schema_encoding",
              schema: new Uint8Array([1, 2, 3]),
              version: "1",
            },
          ],
        }),
        getStreams: jest.fn(),
      },
      params: { key: "record-id", projectName: "warehouses/w/projects/p" },
    });

    const init = await source.initialize();
    expect(init.topics).toEqual([]);
    expect(init.problems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ severity: "error", topic: "/missing_schema" }),
        expect.objectContaining({ severity: "error", topic: "/bad_schema" }),
      ]),
    );
  });

  it("preserves hasCompressedVideoTopic from raw metadata even when CompressedVideo schemas fail or are missing", async () => {
    const api: DataPlatformInterableSourceConsoleApi = {
      async topics() {
        return {
          start: "1970-01-01T00:00:00.000Z",
          end: "1970-01-01T00:00:03.000Z",
          metaData: [
            {
              topic: "/camera/missing_schema",
              encoding: "protobuf",
              schemaName: "foxglove.CompressedVideo",
              schemaEncoding: "protobuf",
              version: "1",
            },
            {
              topic: "/camera/broken_schema",
              encoding: "protobuf",
              schemaName: "foxglove.CompressedVideo",
              schemaEncoding: "protobuf",
              schema: new Uint8Array([0xff, 0x00, 0xfe]),
              version: "1",
            },
          ],
        };
      },
      getStreams: jest.fn(),
    };

    const source = new DataPlatformIterableSource({
      api,
      params: { key: "record-id", projectName: "warehouses/w/projects/p" },
      requestWindow: { sec: 1, nsec: 0 },
    });
    const init = await source.initialize();

    expect(init.topics).toEqual([]);
    expect(init.problems.length).toBeGreaterThan(0);
    expect(init.hasCompressedVideoTopic).toBe(true);
  });

  it("reports hasCompressedVideoTopic as false when raw metadata has no compressed video channels", async () => {
    const source = new DataPlatformIterableSource({
      api: makeApi(jest.fn()),
      params: { key: "record-id", projectName: "warehouses/w/projects/p" },
      requestWindow: { sec: 1, nsec: 0 },
    });
    const init = await source.initialize();

    expect(init.hasCompressedVideoTopic).toBe(false);
  });

  it("aborts a promoted activePrefetch stream immediately when args.abortSignal fires", async () => {
    const textEncoder = new TextEncoder();
    const mcapBuf = new TempBuffer();
    const writer = new McapWriter({ writable: mcapBuf });
    await writer.start({ library: "test", profile: "" });
    const schemaId = await writer.registerSchema({
      name: "JsonMessage",
      encoding: "jsonschema",
      data: textEncoder.encode(JSON.stringify({ type: "object" })),
    });
    const channelId = await writer.registerChannel({
      schemaId,
      topic: "/json",
      messageEncoding: "json",
      metadata: new Map(),
    });
    await writer.addMessage({
      channelId,
      sequence: 1,
      logTime: 500_000_000n,
      publishTime: 500_000_000n,
      data: textEncoder.encode(JSON.stringify({ ok: true })),
    });
    await writer.end();
    const window0Bytes = mcapBuf.get();

    const signals: AbortSignal[] = [];
    const getStreams = jest.fn(async ({ signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      if (signals.length === 1) {
        // Window 0 returns a valid single-message MCAP stream so pipelined prefetch starts Window 1.
        return {
          ok: true,
          status: 200,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(window0Bytes);
              controller.close();
            },
          }),
        } as unknown as Response;
      }
      // Window 1 (prefetched and then promoted to activePrefetch) blocks until its signal aborts.
      return await new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });

    const source = new DataPlatformIterableSource({
      api: makeApi(getStreams as DataPlatformInterableSourceConsoleApi["getStreams"]),
      params: { key: "record-id", projectName: "warehouses/w/projects/p" },
      requestWindow: { sec: 1, nsec: 0 },
    });
    await source.initialize();

    const abortController = new AbortController();
    const iterator = source.messageIterator({
      topics: mockTopicSelection("/json"),
      start: { sec: 0, nsec: 0 },
      end: { sec: 3, nsec: 0 },
      consumptionType: "partial",
      abortSignal: abortController.signal,
    });

    // Consume Window 0 message + stamp so Window 1 is promoted to activePrefetch.
    const msg0 = await iterator.next();
    expect(msg0.done).toBe(false);
    expect(msg0.value).toMatchObject({ type: "message-event" });
    const stamp0 = await iterator.next();
    expect(stamp0.done).toBe(false);
    expect(stamp0.value).toMatchObject({ type: "stamp" });

    // Now pull from the promoted activePrefetch (Window 1) and abort external abortSignal.
    const promotedNext = iterator.next();
    await waitFor(() => signals.length >= 2);
    expect(signals[1]?.aborted).toBe(false);

    abortController.abort();
    expect(signals[1]?.aborted).toBe(true);
    await expect(race([promotedNext, delay(100)])).resolves.toEqual({
      done: true,
      value: undefined,
    });
  });
});
