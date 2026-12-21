// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import BrowserHttpReader from "./BrowserHttpReader";
import CachedFilelike, { InvalidRangeResponseError } from "./CachedFilelike";

function createResponse(
  body: Uint8Array | undefined,
  init: { status: number; statusText?: string; headers?: Record<string, string> },
): { response: Response; cancelSpy: jest.Mock } {
  const cancelSpy = jest.fn(async () => undefined);
  const stream =
    body == undefined
      ? undefined
      : new ReadableStream<Uint8Array>({
          start(controller) {
            if (body.byteLength > 0) {
              controller.enqueue(body);
            }
            controller.close();
          },
          cancel: cancelSpy,
        });
  const response = new Response(stream, {
    status: init.status,
    statusText: init.statusText,
    headers: init.headers,
  });
  return { response, cancelSpy };
}

function getRangeHeader(init?: RequestInit): string | undefined {
  return new Headers(init?.headers).get("range") ?? undefined;
}

describe("BrowserHttpReader", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe("open()", () => {
    it("probes with Range: bytes=0-0 and parses total size from 206 Content-Range without unranged GET", async () => {
      const { response, cancelSpy } = createResponse(new Uint8Array([0x89]), {
        status: 206,
        headers: {
          "content-range": "bytes 0-0/144702058",
          "content-length": "1",
          etag: '"tos-etag-1"',
        },
      });
      const signals: (AbortSignal | undefined)[] = [];
      const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal ?? undefined);
        return response;
      });
      globalThis.fetch = fetchMock;

      const reader = new BrowserHttpReader("https://tos.example.com/recording.mini.mcap");
      const result = await reader.open();

      expect(result).toEqual({
        size: 144702058,
        identifier: '"tos-etag-1"',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe("https://tos.example.com/recording.mini.mcap");
      expect(init?.cache).toBe("no-store");
      expect(getRangeHeader(init)).toBe("bytes=0-0");
      expect(signals[0]?.aborted).toBe(false);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    });

    it("falls back to last-modified for identifier when etag is absent", async () => {
      const { response } = createResponse(new Uint8Array([0]), {
        status: 206,
        headers: {
          "content-range": "bytes 0-0/1024",
          "last-modified": "Wed, 21 Oct 2025 07:28:00 GMT",
        },
      });
      globalThis.fetch = jest.fn(async () => response);

      const reader = new BrowserHttpReader("https://example.com/file.mcap");
      await expect(reader.open()).resolves.toEqual({
        size: 1024,
        identifier: "Wed, 21 Oct 2025 07:28:00 GMT",
      });
    });

    it("falls back to unranged GET + abort when 206 omits Content-Range (e.g. CORS hidden)", async () => {
      const signals: (AbortSignal | undefined)[] = [];
      const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal ?? undefined);
        if (getRangeHeader(init) === "bytes=0-0") {
          return createResponse(new Uint8Array([0x89]), {
            status: 206,
            headers: { "content-length": "1" },
          }).response;
        }
        return createResponse(new Uint8Array([0x89]), {
          status: 200,
          headers: {
            "content-length": "987654",
            etag: '"cors-etag"',
          },
        }).response;
      });
      globalThis.fetch = fetchMock;

      const reader = new BrowserHttpReader("https://cors.example.com/file.mcap");
      const result = await reader.open();

      expect(result).toEqual({
        size: 987654,
        identifier: '"cors-etag"',
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(getRangeHeader(fetchMock.mock.calls[0]?.[1])).toBe("bytes=0-0");
      expect(getRangeHeader(fetchMock.mock.calls[1]?.[1])).toBeUndefined();
      expect(fetchMock.mock.calls[1]?.[1]?.cache).toBe("no-store");
      expect(signals[1]?.aborted).toBe(true);
    });

    it("reuses aborted 200 response when server ignores bytes=0-0 but returns Accept-Ranges and Content-Length", async () => {
      const signals: (AbortSignal | undefined)[] = [];
      const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal ?? undefined);
        return createResponse(new Uint8Array(64), {
          status: 200,
          headers: {
            "accept-ranges": "bytes",
            "content-length": "524288",
            etag: '"etag-200"',
          },
        }).response;
      });
      globalThis.fetch = fetchMock;

      const reader = new BrowserHttpReader("https://legacy.example.com/file.mcap");
      const result = await reader.open();

      expect(result).toEqual({
        size: 524288,
        identifier: '"etag-200"',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(signals[0]?.aborted).toBe(true);
    });

    it("falls back to unranged GET when server returns 200 without Accept-Ranges for a ranged probe", async () => {
      const signals: (AbortSignal | undefined)[] = [];
      const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal ?? undefined);
        if (getRangeHeader(init) != undefined) {
          return createResponse(new Uint8Array(16), {
            status: 200,
            headers: { "content-length": "4096" },
          }).response;
        }
        return createResponse(new Uint8Array(16), {
          status: 200,
          headers: {
            "accept-ranges": "bytes",
            "content-length": "4096",
          },
        }).response;
      });
      globalThis.fetch = fetchMock;

      const reader = new BrowserHttpReader("https://quirky.example.com/file.mcap");
      await expect(reader.open()).resolves.toEqual({
        size: 4096,
        identifier: undefined,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(true);
    });

    it("handles empty 0-byte files via 416 Content-Range: bytes */0 without fallback", async () => {
      const fetchMock = jest.fn(async () => {
        return createResponse(undefined, {
          status: 416,
          headers: {
            "content-range": "bytes */0",
            etag: '"empty-etag"',
          },
        }).response;
      });
      globalThis.fetch = fetchMock;

      const reader = new BrowserHttpReader("https://example.com/empty.mcap");
      await expect(reader.open()).resolves.toEqual({
        size: 0,
        identifier: '"empty-etag"',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("falls back to unranged GET when 416 hides Content-Range on a 0-byte file", async () => {
      const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (getRangeHeader(init) != undefined) {
          return createResponse(undefined, { status: 416 }).response;
        }
        return createResponse(undefined, {
          status: 200,
          headers: {
            "accept-ranges": "bytes",
            "content-length": "0",
          },
        }).response;
      });
      globalThis.fetch = fetchMock;

      const reader = new BrowserHttpReader("https://example.com/empty-cors.mcap");
      await expect(reader.open()).resolves.toEqual({
        size: 0,
        identifier: undefined,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("throws immediately on non-OK HTTP status without retrying", async () => {
      const fetchMock = jest.fn(async () => {
        return createResponse(undefined, { status: 404, statusText: "Not Found" }).response;
      });
      globalThis.fetch = fetchMock;

      const reader = new BrowserHttpReader("https://example.com/missing.mcap");
      await expect(reader.open()).rejects.toThrow(
        "Fetching remote file failed. <https://example.com/missing.mcap> Status code: 404.",
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("throws a CORS-helpful error when fetch rejects", async () => {
      globalThis.fetch = jest.fn(async () => {
        throw new TypeError("Failed to fetch");
      });

      const reader = new BrowserHttpReader("https://blocked.example.com/file.mcap");
      await expect(reader.open()).rejects.toThrow(/Fetching remote file failed.*CORS/s);
    });

    it("throws when server does not advertise HTTP Range support", async () => {
      const fetchMock = jest.fn(async () => {
        return createResponse(new Uint8Array(16), {
          status: 200,
          headers: { "content-length": "1024" },
        }).response;
      });
      globalThis.fetch = fetchMock;

      const reader = new BrowserHttpReader("https://no-range.example.com/file.mcap");
      await expect(reader.open()).rejects.toThrow(
        /Support for HTTP Range requests was not detected/,
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("throws when fallback 200 response is missing Content-Length", async () => {
      const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (getRangeHeader(init) != undefined) {
          return createResponse(new Uint8Array([0]), { status: 206 }).response;
        }
        return createResponse(new Uint8Array([0]), {
          status: 200,
          headers: { "accept-ranges": "bytes" },
        }).response;
      });
      globalThis.fetch = fetchMock;

      const reader = new BrowserHttpReader("https://chunked.example.com/file.mcap");
      await expect(reader.open()).rejects.toThrow(
        "Remote file is missing file size. <https://chunked.example.com/file.mcap>",
      );
    });
  });

  describe("fetch()", () => {
    it.each([200, 206])("rejects a misaddressed nonzero range (HTTP %i)", async (status) => {
      globalThis.fetch = jest.fn(
        async () =>
          createResponse(Uint8Array.of(1, 2), {
            status,
            headers: { "content-range": "bytes 0-1/500" },
          }).response,
      );
      const stream = new BrowserHttpReader("https://example.com/test.mcap").fetch(100, 2);
      const result = new Promise<void>((resolve, reject) => {
        stream.on("data", () => {
          resolve();
        });
        stream.on("error", reject);
      });
      await expect(result).rejects.toThrow(/range/i);
    });

    it.each([200, 206])(
      "stops remote BAG reconnects on a wrong offset (HTTP %i)",
      async (status) => {
        const reconnect = jest.fn();
        const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          if (getRangeHeader(init) === "bytes=0-0") {
            return createResponse(Uint8Array.of(1), {
              status: 206,
              headers: { "content-range": "bytes 0-0/500" },
            }).response;
          }
          return createResponse(Uint8Array.of(1, 2), {
            status,
            headers: { "content-range": "bytes 0-1/500" },
          }).response;
        });
        globalThis.fetch = fetchMock;
        const file = new CachedFilelike({
          fileReader: new BrowserHttpReader("https://example.com/remote.bag"),
          keepReconnectingCallback: reconnect,
        });
        await file.open();
        await expect(file.read(100, 2)).rejects.toBeInstanceOf(InvalidRangeResponseError);
        await expect(file.read(200, 2)).rejects.toBeInstanceOf(InvalidRangeResponseError);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(reconnect).not.toHaveBeenCalled();
      },
    );

    it("requests the exact inclusive byte range and streams the bytes", async () => {
      const payload = Uint8Array.of(10, 11, 12, 13, 14);
      const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        expect(getRangeHeader(init)).toBe("bytes=100-104");
        return createResponse(payload, {
          status: 206,
          headers: { "content-range": "bytes 100-104/1000" },
        }).response;
      });
      globalThis.fetch = fetchMock;

      const reader = new BrowserHttpReader("https://example.com/file.mcap");
      const stream = reader.fetch(100, 5);
      const chunks: Uint8Array[] = [];
      await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk: Uint8Array) => {
          chunks.push(chunk);
        });
        stream.on("end", resolve);
        stream.on("error", reject);
      });

      expect(Buffer.concat(chunks)).toEqual(Buffer.from(payload));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
