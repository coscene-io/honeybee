// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { CoalescingRemoteReadable } from "./CoalescingRemoteReadable";

function deferred<T>(): {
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

describe("CoalescingRemoteReadable", () => {
  it("uses the manifest-provided size without probing the URL with HEAD", async () => {
    const fetchMock = jest.fn();
    const originalFetch = global.fetch;
    global.fetch = fetchMock;

    try {
      const readable = new CoalescingRemoteReadable("https://example.com/shard.mcap", 1024, 4096);

      await readable.open();

      expect(await readable.size()).toBe(4096n);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("does not abort an in-flight range that still has a waiting read", async () => {
    const firstChunk = deferred<Uint8Array>();
    const secondChunk = deferred<Uint8Array>();
    const abortSignals: AbortSignal[] = [];
    const originalFetch = global.fetch;

    global.fetch = jest.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal | undefined;
      if (signal != undefined) {
        abortSignals.push(signal);
      }

      const chunk = abortSignals.length === 1 ? firstChunk.promise : secondChunk.promise;

      return {
        ok: true,
        status: 206,
        body: {
          getReader: () => {
            let sent = false;
            return {
              read: async () => {
                if (signal?.aborted === true) {
                  throw new DOMException("signal is aborted without reason", "AbortError");
                }
                if (sent) {
                  return { done: true, value: undefined };
                }
                sent = true;
                const value = await chunk;
                return { done: false, value };
              },
            };
          },
        },
      };
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable("https://example.com/shard.mcap", 4, 16);

      const firstRead = readable.read(0n, 4n);
      await Promise.resolve();
      const secondRead = readable.read(8n, 4n);
      await Promise.resolve();

      expect(abortSignals).toHaveLength(2);
      expect(abortSignals[0]?.aborted).toBe(false);

      firstChunk.resolve(new Uint8Array([1, 2, 3, 4]));
      secondChunk.resolve(new Uint8Array([8, 9, 10, 11]));

      await expect(firstRead).resolves.toEqual(new Uint8Array([1, 2, 3, 4]));
      await expect(secondRead).resolves.toEqual(new Uint8Array([8, 9, 10, 11]));
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("aborts an in-flight range when the external abort signal fires", async () => {
    const chunk = deferred<Uint8Array>();
    const abortController = new AbortController();
    const abortSignals: AbortSignal[] = [];
    const originalFetch = global.fetch;

    global.fetch = jest.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal | undefined;
      if (signal != undefined) {
        abortSignals.push(signal);
      }

      return {
        ok: true,
        status: 206,
        body: {
          getReader: () => ({
            read: async () => {
              if (signal?.aborted === true) {
                throw new DOMException("signal is aborted without reason", "AbortError");
              }
              await chunk.promise;
              return { done: false, value: new Uint8Array([1, 2, 3, 4]) };
            },
          }),
        },
      };
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable(
        "https://example.com/shard.mcap",
        4,
        16,
        abortController.signal,
      );

      const read = readable.read(0n, 4n);
      await Promise.resolve();

      abortController.abort();

      expect(abortSignals[0]?.aborted).toBe(true);
      await expect(read).rejects.toThrow("aborted");
    } finally {
      chunk.resolve(new Uint8Array([1, 2, 3, 4]));
      global.fetch = originalFetch;
    }
  });

  it("cancels and rejects partial range reads when the server responds with HTTP 200", async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: { cancel },
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable("https://example.com/file.mcap", 4, 16);
      await expect(readable.read(0n, 4n)).rejects.toThrow("HTTP 206");
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("supports adjusting readAheadBytes after initialization", async () => {
    const rangeHeaders: string[] = [];
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const range = headers.get("range") ?? "";
      rangeHeaders.push(range);
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const length = match ? Number(match[2]) - Number(match[1]) + 1 : 0;
      const bytes = new Uint8Array(length);
      return {
        ok: true,
        status: 206,
        arrayBuffer: async () => bytes.buffer,
      };
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable("https://example.com/file.mcap", 4, 64);
      await readable.read(0n, 2n);
      readable.setReadAheadBytes(16);
      await readable.read(16n, 2n);

      expect(rangeHeaders).toEqual(["bytes=0-3", "bytes=16-31"]);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("validates Content-Range start, end, total, and syntax on HTTP 206 responses", async () => {
    const originalFetch = global.fetch;

    const make206 = (contentRange: string, cancel = jest.fn().mockResolvedValue(undefined)) => ({
      ok: true,
      status: 206,
      headers: new Headers({ "content-range": contentRange }),
      body: { cancel },
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    });

    try {
      // Exact Content-Range match succeeds
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 206,
        headers: new Headers({ "content-range": "bytes 4-7/16" }),
        arrayBuffer: async () => new Uint8Array([4, 5, 6, 7]).buffer,
      }) as jest.MockedFunction<typeof fetch>;
      const okReadable = new CoalescingRemoteReadable("https://example.com/file.mcap", 4, 16);
      await expect(okReadable.read(4n, 4n)).resolves.toEqual(new Uint8Array([4, 5, 6, 7]));

      // Wildcard total '*' succeeds when start/end match
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 206,
        headers: new Headers({ "content-range": "bytes 4-7/*" }),
        arrayBuffer: async () => new Uint8Array([4, 5, 6, 7]).buffer,
      }) as jest.MockedFunction<typeof fetch>;
      const starReadable = new CoalescingRemoteReadable("https://example.com/file.mcap", 4, 16);
      await expect(starReadable.read(4n, 4n)).resolves.toEqual(new Uint8Array([4, 5, 6, 7]));

      // Wrong offset / end / total / malformed header must cancel body and reject
      for (const badHeader of ["bytes 0-3/16", "bytes 4-8/16", "bytes 4-7/32", "items 4-7/16"]) {
        const cancel = jest.fn().mockResolvedValue(undefined);
        global.fetch = jest
          .fn()
          .mockResolvedValue(make206(badHeader, cancel)) as jest.MockedFunction<typeof fetch>;
        const badReadable = new CoalescingRemoteReadable("https://example.com/file.mcap", 4, 16);
        await expect(badReadable.read(4n, 4n)).rejects.toThrow("Content-Range");
        expect(cancel).toHaveBeenCalledTimes(1);
      }
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("refreshes expired URLs once (single-flight across concurrent reads) on HTTP 401/403 and retries", async () => {
    const originalFetch = global.fetch;
    const refreshGate = deferred<string>();
    const refreshUrl = jest.fn(async () => await refreshGate.promise);
    const requestedUrls: string[] = [];

    global.fetch = jest
      .fn()
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        if (url.includes("sig=expired")) {
          return {
            ok: false,
            status: 403,
            statusText: "Forbidden",
            body: { cancel: jest.fn().mockResolvedValue(undefined) },
          };
        }
        const range = new Headers(init?.headers).get("range") ?? "";
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = Number(match?.[1] ?? 0);
        const end = Number(match?.[2] ?? 0);
        const bytes = new Uint8Array(end - start + 1).fill(start);
        return {
          ok: true,
          status: 206,
          headers: new Headers({ "content-range": `bytes ${start}-${end}/16` }),
          arrayBuffer: async () => bytes.buffer,
        };
      }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable(
        "https://example.com/file.mcap?sig=expired",
        4,
        16,
        undefined,
        { refreshUrl },
      );

      // Issue two concurrent misses against the expired URL; both hit 403 and share one refresh.
      const readA = readable.read(0n, 4n);
      const readB = readable.read(8n, 4n);
      await Promise.resolve();
      await Promise.resolve();

      refreshGate.resolve("https://example.com/file.mcap?sig=fresh");

      await expect(readA).resolves.toEqual(new Uint8Array([0, 0, 0, 0]));
      await expect(readB).resolves.toEqual(new Uint8Array([8, 8, 8, 8]));
      expect(refreshUrl).toHaveBeenCalledTimes(1);
      expect(requestedUrls.filter((u) => u.includes("sig=fresh"))).toHaveLength(2);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("propagates errors when URL refresh fails after HTTP 401/403", async () => {
    const originalFetch = global.fetch;
    const refreshUrl = jest.fn().mockRejectedValue(new Error("presign token expired"));
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable(
        "https://example.com/file.mcap?sig=expired",
        4,
        16,
        undefined,
        { refreshUrl },
      );
      await expect(readable.read(0n, 4n)).rejects.toThrow("presign token expired");
      expect(refreshUrl).toHaveBeenCalledTimes(1);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("rejects missing Content-Range and wildcard /* total in strict contentRangeValidation mode", async () => {
    const originalFetch = global.fetch;
    try {
      // Missing Content-Range header
      const cancelMissing = jest.fn().mockResolvedValue(undefined);
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 206,
        headers: new Headers(),
        body: { cancel: cancelMissing },
        arrayBuffer: async () => new Uint8Array([4, 5, 6, 7]).buffer,
      }) as jest.MockedFunction<typeof fetch>;

      const strictMissing = new CoalescingRemoteReadable(
        "https://example.com/file.mcap",
        4,
        16,
        undefined,
        { contentRangeValidation: "strict" },
      );
      await expect(strictMissing.read(4n, 4n)).rejects.toThrow("missing Content-Range");
      expect(cancelMissing).toHaveBeenCalledTimes(1);

      // Wildcard total /*
      const cancelWildcard = jest.fn().mockResolvedValue(undefined);
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 206,
        headers: new Headers({ "content-range": "bytes 4-7/*" }),
        body: { cancel: cancelWildcard },
        arrayBuffer: async () => new Uint8Array([4, 5, 6, 7]).buffer,
      }) as jest.MockedFunction<typeof fetch>;

      const strictWildcard = new CoalescingRemoteReadable(
        "https://example.com/file.mcap",
        4,
        16,
        undefined,
        { contentRangeValidation: "strict" },
      );
      await expect(strictWildcard.read(4n, 4n)).rejects.toThrow("wildcard Content-Range");
      expect(cancelWildcard).toHaveBeenCalledTimes(1);

      // Exact Content-Range succeeds in strict mode
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 206,
        headers: new Headers({ "content-range": "bytes 4-7/16" }),
        arrayBuffer: async () => new Uint8Array([4, 5, 6, 7]).buffer,
      }) as jest.MockedFunction<typeof fetch>;

      const strictOk = new CoalescingRemoteReadable(
        "https://example.com/file.mcap",
        4,
        16,
        undefined,
        { contentRangeValidation: "strict" },
      );
      await expect(strictOk.read(4n, 4n)).resolves.toEqual(new Uint8Array([4, 5, 6, 7]));
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("aborts immediately when abortSignal fires while refreshUrl is hanging", async () => {
    const originalFetch = global.fetch;
    const hungRefresh = deferred<string>();
    const externalAbort = new AbortController();

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable(
        "https://example.com/file.mcap?sig=expired",
        4,
        16,
        externalAbort.signal,
        {
          refreshUrl: async () => await hungRefresh.promise,
        },
      );

      const readPromise = readable.read(0n, 4n);
      await Promise.resolve();
      await Promise.resolve();

      externalAbort.abort();
      await expect(readPromise).rejects.toThrow("aborted");
    } finally {
      hungRefresh.resolve("https://example.com/file.mcap?sig=late");
      global.fetch = originalFetch;
    }
  });

  it("releases a stuck URL refresh on timeout so a subsequent 403 starts a fresh refresh and ignores late stale completions", async () => {
    const originalFetch = global.fetch;
    const stuckFirstRefresh = deferred<string>();
    const requestedUrls: string[] = [];
    let refreshAttempt = 0;

    const refreshUrl = jest.fn(async () => {
      refreshAttempt += 1;
      if (refreshAttempt === 1) {
        return await stuckFirstRefresh.promise;
      }
      return "https://example.com/file.mcap?sig=fresh";
    });

    global.fetch = jest
      .fn()
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        if (url.includes("sig=expired") || url.includes("sig=stale")) {
          return {
            ok: false,
            status: 403,
            statusText: "Forbidden",
            body: { cancel: jest.fn().mockResolvedValue(undefined) },
          };
        }
        const range = new Headers(init?.headers).get("range") ?? "";
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = Number(match?.[1] ?? 0);
        const end = Number(match?.[2] ?? 0);
        const bytes = new Uint8Array(end - start + 1).fill(start + 1);
        return {
          ok: true,
          status: 206,
          headers: new Headers({ "content-range": `bytes ${start}-${end}/16` }),
          arrayBuffer: async () => bytes.buffer,
        };
      }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable(
        "https://example.com/file.mcap?sig=expired",
        4,
        16,
        undefined,
        {
          refreshUrl,
          refreshUrlTimeoutMs: 30,
        },
      );

      // First read hits 403 and triggers stuckFirstRefresh, which times out and clears #activeRefresh.
      await expect(readable.read(0n, 4n)).rejects.toThrow("URL refresh timed out");
      expect(refreshUrl).toHaveBeenCalledTimes(1);

      // Next read hits 403, starts a fresh refresh #2, and succeeds cleanly.
      await expect(readable.read(4n, 4n)).resolves.toEqual(new Uint8Array([5, 5, 5, 5]));
      expect(refreshUrl).toHaveBeenCalledTimes(2);

      // Late completion of stuckFirstRefresh with a stale URL must be ignored and never clobber sig=fresh.
      stuckFirstRefresh.resolve("https://example.com/file.mcap?sig=stale");
      await Promise.resolve();
      await Promise.resolve();

      await expect(readable.read(8n, 4n)).resolves.toEqual(new Uint8Array([9, 9, 9, 9]));
      expect(requestedUrls.at(-1)).toBe("https://example.com/file.mcap?sig=fresh");
      expect(refreshUrl).toHaveBeenCalledTimes(2);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("evicts failed active windows on timeout and 403 so same-offset retries (including concurrent waiters) trigger a fresh refresh and succeed", async () => {
    const originalFetch = global.fetch;
    const stuckFirstRefresh = deferred<string>();
    const refreshSignals: AbortSignal[] = [];
    let refreshAttempt = 0;

    const refreshUrl = jest.fn(async (signal: AbortSignal) => {
      refreshSignals.push(signal);
      refreshAttempt += 1;
      if (refreshAttempt === 1) {
        return await stuckFirstRefresh.promise;
      }
      if (refreshAttempt === 2) {
        throw new Error("transient presign 503");
      }
      return "https://example.com/file.mcap?sig=fresh";
    });

    global.fetch = jest
      .fn()
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("sig=expired")) {
          return {
            ok: false,
            status: 403,
            statusText: "Forbidden",
            body: { cancel: jest.fn().mockResolvedValue(undefined) },
          };
        }
        const range = new Headers(init?.headers).get("range") ?? "";
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = Number(match?.[1] ?? 0);
        const end = Number(match?.[2] ?? 0);
        const bytes = new Uint8Array(end - start + 1).fill(42);
        return {
          ok: true,
          status: 206,
          headers: new Headers({ "content-range": `bytes ${start}-${end}/16` }),
          arrayBuffer: async () => bytes.buffer,
        };
      }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable(
        "https://example.com/file.mcap?sig=expired",
        8,
        16,
        undefined,
        {
          refreshUrl,
          refreshUrlTimeoutMs: 30,
        },
      );

      // 1. Two concurrent waiters on the same active window [0..8) both fail when refresh #1 times out,
      //    and refresh #1's AbortSignal is actually aborted.
      const firstReadA = readable.read(0n, 4n);
      const firstReadB = readable.read(0n, 4n);
      await expect(firstReadA).rejects.toThrow("URL refresh timed out");
      await expect(firstReadB).rejects.toThrow("URL refresh timed out");
      expect(refreshSignals[0]?.aborted).toBe(true);

      // 2. Retry at the EXACT SAME offset 0n, 4n must NOT replay the old cached window error:
      //    it triggers refresh #2 (which fails with transient 503) and evicts the failed window again.
      await expect(readable.read(0n, 4n)).rejects.toThrow("transient presign 503");
      expect(refreshUrl).toHaveBeenCalledTimes(2);

      // 3. Retry at the EXACT SAME offset 0n, 4n again triggers refresh #3 and returns fresh bytes!
      await expect(readable.read(0n, 4n)).resolves.toEqual(new Uint8Array([42, 42, 42, 42]));
      expect(refreshUrl).toHaveBeenCalledTimes(3);
    } finally {
      stuckFirstRefresh.resolve("https://example.com/file.mcap?sig=stale");
      global.fetch = originalFetch;
    }
  });

  it("aborts the AbortSignal passed to refreshUrl when all waiting callers abort", async () => {
    const originalFetch = global.fetch;
    const hungRefresh = deferred<string>();
    const externalAbort = new AbortController();
    let capturedRefreshSignal: AbortSignal | undefined;

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable(
        "https://example.com/file.mcap?sig=expired",
        4,
        16,
        externalAbort.signal,
        {
          refreshUrl: async (signal: AbortSignal) => {
            capturedRefreshSignal = signal;
            return await hungRefresh.promise;
          },
        },
      );

      const readPromise = readable.read(0n, 4n);
      await Promise.resolve();
      await Promise.resolve();
      expect(capturedRefreshSignal?.aborted).toBe(false);

      externalAbort.abort();
      await expect(readPromise).rejects.toThrow("aborted");
      expect(capturedRefreshSignal?.aborted).toBe(true);
    } finally {
      hungRefresh.resolve("https://example.com/file.mcap?sig=late");
      global.fetch = originalFetch;
    }
  });

  it("immediately unbinds external abortSignal listeners on abandonment even with a non-cooperative never-settling refresher", async () => {
    const originalFetch = global.fetch;
    const externalAbort = new AbortController();

    const activeListeners = new Set<EventListenerOrEventListenerObject>();
    const addSpy = jest
      .spyOn(externalAbort.signal, "addEventListener")
      .mockImplementation((type, listener, options) => {
        if (type === "abort") {
          activeListeners.add(listener);
        }
        EventTarget.prototype.addEventListener.call(externalAbort.signal, type, listener, options);
      });
    const removeSpy = jest
      .spyOn(externalAbort.signal, "removeEventListener")
      .mockImplementation((type, listener, options) => {
        if (type === "abort") {
          activeListeners.delete(listener);
        }
        EventTarget.prototype.removeEventListener.call(
          externalAbort.signal,
          type,
          listener,
          options,
        );
      });

    let allowSuccess = false;
    const refreshSignals: AbortSignal[] = [];
    const refreshUrl = jest.fn(async (signal: AbortSignal) => {
      refreshSignals.push(signal);
      if (!allowSuccess) {
        // Non-cooperative refresher: ignores abortSignal and NEVER settles!
        return await new Promise<string>(() => {});
      }
      return "https://example.com/file.mcap?sig=fresh";
    });

    global.fetch = jest
      .fn()
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("sig=expired")) {
          return {
            ok: false,
            status: 403,
            statusText: "Forbidden",
            body: { cancel: jest.fn().mockResolvedValue(undefined) },
          };
        }
        const range = new Headers(init?.headers).get("range") ?? "";
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = Number(match?.[1] ?? 0);
        const end = Number(match?.[2] ?? 0);
        const bytes = new Uint8Array(end - start + 1).fill(99);
        return {
          ok: true,
          status: 206,
          headers: new Headers({ "content-range": `bytes ${start}-${end}/16` }),
          arrayBuffer: async () => bytes.buffer,
        };
      }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable(
        "https://example.com/file.mcap?sig=expired",
        4,
        16,
        externalAbort.signal,
        {
          refreshUrl,
          refreshUrlTimeoutMs: 25,
        },
      );

      // Repeatedly hit 403 with a non-cooperative never-settling refresher:
      // every abandonment MUST immediately unbind its externalAbort.signal listener (0 leaks).
      for (let i = 0; i < 3; i++) {
        await expect(readable.read(0n, 4n)).rejects.toThrow("URL refresh timed out");
        expect(refreshSignals[i]?.aborted).toBe(true);
        expect(activeListeners.size).toBe(0);
      }

      // Next attempt with a healthy refresher recovers cleanly and leaves 0 listeners behind.
      allowSuccess = true;
      await expect(readable.read(0n, 4n)).resolves.toEqual(new Uint8Array([99, 99, 99, 99]));
      expect(activeListeners.size).toBe(0);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
      global.fetch = originalFetch;
    }
  });

  it("aborts only the cancelled waiter when sharing a window and aborts the fetch once the last waiter cancels", async () => {
    const originalFetch = global.fetch;
    const chunk = deferred<Uint8Array>();
    const abortSignals: AbortSignal[] = [];
    const readerCancels: jest.Mock[] = [];

    global.fetch = jest.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal | undefined;
      if (signal != undefined) {
        abortSignals.push(signal);
      }
      const cancel = jest.fn().mockResolvedValue(undefined);
      readerCancels.push(cancel);

      return {
        ok: true,
        status: 206,
        body: {
          getReader: () => {
            let sent = false;
            return {
              cancel,
              read: async () => {
                if (signal?.aborted === true) {
                  throw new DOMException("signal is aborted without reason", "AbortError");
                }
                if (sent) {
                  return { done: true, value: undefined };
                }
                sent = true;
                const value = await chunk.promise;
                return { done: false, value };
              },
            };
          },
        },
      };
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable("https://example.com/shard.mcap", 8, 32);

      // Two concurrent callers share one active fetch [0..8).
      const controllerA = new AbortController();
      const controllerB = new AbortController();
      const readA = readable.read(0n, 4n, { abortSignal: controllerA.signal });
      const readB = readable.read(4n, 4n, { abortSignal: controllerB.signal });
      await Promise.resolve();
      await Promise.resolve();

      expect(abortSignals).toHaveLength(1);
      expect(abortSignals[0]?.aborted).toBe(false);

      // Aborting caller A rejects A immediately WITHOUT aborting the shared fetch or caller B.
      controllerA.abort();
      await expect(readA).rejects.toMatchObject({ name: "AbortError" });
      expect(abortSignals[0]?.aborted).toBe(false);

      // Delivering bytes completes caller B cleanly.
      chunk.resolve(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]));
      await expect(readB).resolves.toEqual(new Uint8Array([4, 5, 6, 7]));

      // Now start a second window [16..24) where BOTH waiters abort before completion.
      const hungChunk = deferred<Uint8Array>();
      (global.fetch as jest.Mock).mockImplementationOnce(
        async (_url: string, init?: RequestInit) => {
          const signal = init?.signal as AbortSignal | undefined;
          if (signal != undefined) {
            abortSignals.push(signal);
          }
          const cancel = jest.fn().mockResolvedValue(undefined);
          readerCancels.push(cancel);
          return {
            ok: true,
            status: 206,
            body: {
              getReader: () => ({
                cancel,
                read: async () => {
                  const value = await hungChunk.promise;
                  return { done: false, value };
                },
              }),
            },
          };
        },
      );

      const controllerC = new AbortController();
      const controllerD = new AbortController();
      const readC = readable.read(16n, 4n, { abortSignal: controllerC.signal });
      const readD = readable.read(20n, 4n, { abortSignal: controllerD.signal });
      await Promise.resolve();
      await Promise.resolve();

      controllerC.abort();
      await expect(readC).rejects.toMatchObject({ name: "AbortError" });
      expect(abortSignals[1]?.aborted).toBe(false);

      // Aborting the last remaining waiter immediately aborts the underlying fetch & cancels reader.
      controllerD.abort();
      await expect(readD).rejects.toMatchObject({ name: "AbortError" });
      expect(abortSignals[1]?.aborted).toBe(true);
      expect(readerCancels[1]).toHaveBeenCalledTimes(1);

      // Subsequent read at the same offset recovers cleanly with a fresh fetch.
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 206,
        headers: new Headers({ "content-range": "bytes 16-23/32" }),
        arrayBuffer: async () => new Uint8Array([16, 17, 18, 19, 20, 21, 22, 23]).buffer,
      });
      await expect(readable.read(16n, 4n)).resolves.toEqual(new Uint8Array([16, 17, 18, 19]));
    } finally {
      chunk.resolve(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]));
      global.fetch = originalFetch;
    }
  });

  it("aborts an in-flight refreshUrl when the sole per-read AbortSignal cancels and cleans up listeners", async () => {
    const originalFetch = global.fetch;
    const hungRefresh = deferred<string>();
    let capturedRefreshSignal: AbortSignal | undefined;

    const perReadAbort = new AbortController();
    const activeListeners = new Set<EventListenerOrEventListenerObject>();
    const addSpy = jest
      .spyOn(perReadAbort.signal, "addEventListener")
      .mockImplementation((type, listener, options) => {
        if (type === "abort") {
          activeListeners.add(listener);
        }
        EventTarget.prototype.addEventListener.call(perReadAbort.signal, type, listener, options);
      });
    const removeSpy = jest
      .spyOn(perReadAbort.signal, "removeEventListener")
      .mockImplementation((type, listener, options) => {
        if (type === "abort") {
          activeListeners.delete(listener);
        }
        EventTarget.prototype.removeEventListener.call(
          perReadAbort.signal,
          type,
          listener,
          options,
        );
      });

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable(
        "https://example.com/file.mcap?sig=expired",
        4,
        16,
        undefined,
        {
          refreshUrl: async (signal: AbortSignal) => {
            capturedRefreshSignal = signal;
            return await hungRefresh.promise;
          },
        },
      );

      const readPromise = readable.read(0n, 4n, { abortSignal: perReadAbort.signal });
      await Promise.resolve();
      await Promise.resolve();
      expect(capturedRefreshSignal?.aborted).toBe(false);

      perReadAbort.abort();
      await expect(readPromise).rejects.toMatchObject({ name: "AbortError" });
      await Promise.resolve();
      expect(capturedRefreshSignal?.aborted).toBe(true);
      expect(activeListeners.size).toBe(0);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
      hungRefresh.resolve("https://example.com/file.mcap?sig=late");
      global.fetch = originalFetch;
    }
  });

  it("supports per-read maxReadAheadBytes caps, exact MessageIndex ranges, and bounded LRU window caching", async () => {
    const originalFetch = global.fetch;
    const fileData = new Uint8Array(4096);
    for (let i = 0; i < fileData.byteLength; i++) {
      fileData[i] = i & 0xff;
    }
    const requestedRanges: string[] = [];

    global.fetch = jest.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      requestedRanges.push(range);
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);
      const slice = fileData.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          "content-range": `bytes ${start}-${end}/${fileData.byteLength}`,
        }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    }) as jest.MockedFunction<typeof fetch>;

    try {
      // Playback readAhead = 2048, bounded completed-window cache = 1024 bytes.
      const readable = new CoalescingRemoteReadable(
        "https://example.com/mini.mcap",
        2048,
        fileData.byteLength,
        undefined,
        { maxCachedBytes: 1024 },
      );
      // Register two MessageIndex regions placed immediately after chunks [0..512) and [576..1088).
      readable.setExactReadRanges([
        { start: 512n, end: 576n },
        { start: 1088n, end: 1152n },
      ]);

      // 1. Reading a suffix of MessageIndex 0 ([544..576)) expands to the exact [512..576) range
      //    instead of launching a 2048-byte read-ahead.
      const idxSuffix = await readable.read(544n, 32n);
      expect(idxSuffix).toEqual(fileData.subarray(544, 576));
      expect(requestedRanges).toEqual(["bytes=512-575"]);

      // 2. Immediately reading Chunk 0 ([0..512)) with maxReadAheadBytes: 0 (backfill) fetches only
      //    Chunk 0 and retains MessageIndex 0 in the completed LRU cache.
      const chunk0 = await readable.read(0n, 512n, { maxReadAheadBytes: 0 });
      expect(chunk0).toEqual(fileData.subarray(0, 512));
      expect(requestedRanges).toEqual(["bytes=512-575", "bytes=0-511"]);

      // 3. Another topic reading the full MessageIndex 0 ([512..576)) and Chunk 0 ([0..512)) hits
      //    the cache with 0 extra HTTP requests.
      await expect(readable.read(512n, 64n, { maxReadAheadBytes: 0 })).resolves.toEqual(
        fileData.subarray(512, 576),
      );
      await expect(readable.read(0n, 512n, { maxReadAheadBytes: 0 })).resolves.toEqual(
        fileData.subarray(0, 512),
      );
      expect(requestedRanges).toEqual(["bytes=512-575", "bytes=0-511"]);

      // 4. Reading Chunk 1 ([576..1088)) with maxReadAheadBytes: 0 fetches exact bytes and keeps
      //    Chunk 0 (512 B) + MessageIndex 0 (64 B) within the 1024 B budget.
      await expect(readable.read(576n, 512n, { maxReadAheadBytes: 0 })).resolves.toEqual(
        fileData.subarray(576, 1088),
      );
      expect(requestedRanges).toEqual(["bytes=512-575", "bytes=0-511", "bytes=576-1087"]);

      // Chunk 0 is still cached (0 extra requests).
      await expect(readable.read(0n, 512n, { maxReadAheadBytes: 0 })).resolves.toEqual(
        fileData.subarray(0, 512),
      );
      expect(requestedRanges).toEqual(["bytes=512-575", "bytes=0-511", "bytes=576-1087"]);

      // 5. clearCache() drops cached windows so subsequent reads re-fetch.
      readable.clearCache();
      await expect(readable.read(0n, 512n, { maxReadAheadBytes: 0 })).resolves.toEqual(
        fileData.subarray(0, 512),
      );
      expect(requestedRanges).toHaveLength(4);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("clamps forward read-ahead to readAheadEndOffset and before cached LRU windows, and serves LRU hits over unfinished overlapping active windows", async () => {
    const originalFetch = global.fetch;
    const fileData = new Uint8Array(512);
    for (let i = 0; i < fileData.byteLength; i++) {
      fileData[i] = i & 0xff;
    }
    const overlapTailGate = deferred<Uint8Array>();
    const requestedRanges: string[] = [];

    global.fetch = jest.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      requestedRanges.push(range);
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);

      // Large explicit overlapping read [0..199] streams only [0..49] and stalls before byte 200.
      if (start === 0 && end === 199) {
        return {
          ok: true,
          status: 206,
          headers: new Headers({ "content-range": `bytes 0-199/${fileData.byteLength}` }),
          body: {
            getReader: () => {
              let step = 0;
              return {
                cancel: jest.fn().mockResolvedValue(undefined),
                read: async () => {
                  if (step === 0) {
                    step = 1;
                    return { done: false, value: fileData.subarray(0, 50) };
                  }
                  if (step === 1) {
                    step = 2;
                    const value = await overlapTailGate.promise;
                    return { done: false, value };
                  }
                  return { done: true, value: undefined };
                },
              };
            },
          },
        };
      }

      const slice = fileData.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({ "content-range": `bytes ${start}-${end}/${fileData.byteLength}` }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable(
        "https://example.com/mini.mcap",
        256,
        fileData.byteLength,
        undefined,
        { maxCachedBytes: 256 },
      );

      // 1. readAheadEndOffset clamps forward read-ahead without shrinking below offset + size.
      await expect(readable.read(300n, 40n, { readAheadEndOffset: 380n })).resolves.toEqual(
        fileData.subarray(300, 340),
      );
      expect(requestedRanges).toEqual(["bytes=300-379"]);

      // readAheadEndOffset below offset + size still fetches the caller's full required [400..450).
      await expect(readable.read(400n, 50n, { readAheadEndOffset: 420n })).resolves.toEqual(
        fileData.subarray(400, 450),
      );
      expect(requestedRanges).toEqual(["bytes=300-379", "bytes=400-449"]);

      // 2. Cache [100..200) via exact backfill read, then read [0..50) with 256-byte read-ahead:
      //    read-ahead MUST stop at offset 100 (right before cached [100..200))!
      await expect(readable.read(100n, 100n, { maxReadAheadBytes: 0 })).resolves.toEqual(
        fileData.subarray(100, 200),
      );
      await expect(readable.read(0n, 50n)).resolves.toEqual(fileData.subarray(0, 50));
      expect(requestedRanges.at(-1)).toBe("bytes=0-99");

      // 3. Even if an unfinished active fetch explicitly spans [0..200) (stalled at byte 50),
      //    a concurrent read of [100..200) MUST still hit the completed LRU immediately!
      const overlappingFullRead = readable.read(0n, 200n);
      await Promise.resolve();
      await Promise.resolve();
      await expect(readable.read(100n, 100n)).resolves.toEqual(fileData.subarray(100, 200));

      overlapTailGate.resolve(fileData.subarray(50, 200));
      await expect(overlappingFullRead).resolves.toEqual(fileData.subarray(0, 200));
    } finally {
      overlapTailGate.resolve(fileData.subarray(50, 200));
      global.fetch = originalFetch;
    }
  });

  it("aborts superseded in-flight fetches as soon as their last waiter resolves and on clearCache()", async () => {
    const originalFetch = global.fetch;
    const firstPrefix = deferred<Uint8Array>();
    const firstTail = deferred<Uint8Array>();
    const secondChunk = deferred<Uint8Array>();
    const fetchSignals: AbortSignal[] = [];
    const readerCancels: jest.Mock[] = [];

    global.fetch = jest.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal | undefined;
      if (signal != undefined) {
        fetchSignals.push(signal);
      }
      const cancel = jest.fn().mockResolvedValue(undefined);
      readerCancels.push(cancel);

      if (fetchSignals.length === 1) {
        return {
          ok: true,
          status: 206,
          body: {
            getReader: () => {
              let step = 0;
              return {
                cancel,
                read: async () => {
                  if (signal?.aborted === true) {
                    throw new DOMException("signal is aborted without reason", "AbortError");
                  }
                  if (step === 0) {
                    step = 1;
                    return { done: false, value: await firstPrefix.promise };
                  }
                  if (step === 1) {
                    step = 2;
                    return { done: false, value: await firstTail.promise };
                  }
                  return { done: true, value: undefined };
                },
              };
            },
          },
        };
      }

      return {
        ok: true,
        status: 206,
        body: {
          getReader: () => {
            let sent = false;
            return {
              cancel,
              read: async () => {
                if (signal?.aborted === true) {
                  throw new DOMException("signal is aborted without reason", "AbortError");
                }
                if (sent) {
                  return { done: true, value: undefined };
                }
                sent = true;
                return { done: false, value: await secondChunk.promise };
              },
            };
          },
        },
      };
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable("https://example.com/shard.mcap", 8, 64);

      // Reader A starts an 8-byte fetch [0..8) needing 4 bytes; Reader B misses at [16..24) and
      // supersedes Fetch 1 while Reader A is still waiting.
      const readA = readable.read(0n, 4n);
      await Promise.resolve();
      const readB = readable.read(16n, 4n);
      await Promise.resolve();

      expect(fetchSignals).toHaveLength(2);
      expect(fetchSignals[0]?.aborted).toBe(false);

      // Delivering only Reader A's 4-byte prefix resolves A and IMMEDIATELY aborts superseded
      // Fetch 1 without downloading its remaining 4-byte read-ahead tail.
      firstPrefix.resolve(new Uint8Array([0, 1, 2, 3]));
      await expect(readA).resolves.toEqual(new Uint8Array([0, 1, 2, 3]));
      expect(fetchSignals[0]?.aborted).toBe(true);
      expect(readerCancels[0]).toHaveBeenCalledTimes(1);

      secondChunk.resolve(new Uint8Array([16, 17, 18, 19, 20, 21, 22, 23]));
      await expect(readB).resolves.toEqual(new Uint8Array([16, 17, 18, 19]));

      // Now test clearCache() aborting a superseded fetch that still has a waiting reader.
      const hungA = deferred<Uint8Array>();
      const hungB = deferred<Uint8Array>();
      (global.fetch as jest.Mock)
        .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
          const signal = init?.signal as AbortSignal | undefined;
          if (signal != undefined) {
            fetchSignals.push(signal);
          }
          const cancel = jest.fn().mockResolvedValue(undefined);
          readerCancels.push(cancel);
          return {
            ok: true,
            status: 206,
            body: {
              getReader: () => ({
                cancel,
                read: async () => ({ done: false, value: await hungA.promise }),
              }),
            },
          };
        })
        .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
          const signal = init?.signal as AbortSignal | undefined;
          if (signal != undefined) {
            fetchSignals.push(signal);
          }
          const cancel = jest.fn().mockResolvedValue(undefined);
          readerCancels.push(cancel);
          return {
            ok: true,
            status: 206,
            body: {
              getReader: () => ({
                cancel,
                read: async () => ({ done: false, value: await hungB.promise }),
              }),
            },
          };
        });

      const readC = readable.read(32n, 4n);
      await Promise.resolve();
      const controllerD = new AbortController();
      const readD = readable.read(48n, 4n, { abortSignal: controllerD.signal });
      await Promise.resolve();

      expect(fetchSignals).toHaveLength(4);
      expect(fetchSignals[2]?.aborted).toBe(false);

      readable.clearCache();
      expect(fetchSignals[2]?.aborted).toBe(true);
      await expect(readC).rejects.toMatchObject({ name: "AbortError" });

      controllerD.abort();
      await expect(readD).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      firstPrefix.resolve(new Uint8Array([0, 1, 2, 3]));
      firstTail.resolve(new Uint8Array([4, 5, 6, 7]));
      secondChunk.resolve(new Uint8Array([16, 17, 18, 19, 20, 21, 22, 23]));
      global.fetch = originalFetch;
    }
  });

  it("evicts least-recently-used completed windows when exceeding maxCachedBytes", async () => {
    const originalFetch = global.fetch;
    const fileData = new Uint8Array(4096);
    for (let i = 0; i < fileData.byteLength; i++) {
      fileData[i] = i & 0xff;
    }
    const requestedRanges: string[] = [];

    global.fetch = jest.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      requestedRanges.push(range);
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);
      const slice = fileData.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          "content-range": `bytes ${start}-${end}/${fileData.byteLength}`,
        }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    }) as jest.MockedFunction<typeof fetch>;

    try {
      // LRU budget = 1024 B (fits exactly two 512 B completed windows in addition to #active).
      const readable = new CoalescingRemoteReadable(
        "https://example.com/lru.mcap",
        2048,
        fileData.byteLength,
        undefined,
        { maxCachedBytes: 1024 },
      );

      // Load W0 [0..512), W1 [512..1024), W2 [1024..1536) -> #active = W2, LRU = [W0, W1] (1024 B).
      await readable.read(0n, 512n, { maxReadAheadBytes: 0 });
      await readable.read(512n, 512n, { maxReadAheadBytes: 0 });
      await readable.read(1024n, 512n, { maxReadAheadBytes: 0 });
      expect(requestedRanges).toEqual(["bytes=0-511", "bytes=512-1023", "bytes=1024-1535"]);

      // Touch W0 to promote it to MRU: LRU order is now [W1 (oldest), W0 (newest)].
      await expect(readable.read(0n, 512n, { maxReadAheadBytes: 0 })).resolves.toEqual(
        fileData.subarray(0, 512),
      );
      expect(requestedRanges).toHaveLength(3);

      // Load W3 [1536..2048): W2 enters LRU (1536 B > 1024 B), evicting W1 (LRU) while keeping W0 & W2!
      await readable.read(1536n, 512n, { maxReadAheadBytes: 0 });
      expect(requestedRanges).toHaveLength(4);

      // W0 and W2 must still be cached (0 extra fetches).
      await expect(readable.read(0n, 512n, { maxReadAheadBytes: 0 })).resolves.toEqual(
        fileData.subarray(0, 512),
      );
      await expect(readable.read(1024n, 512n, { maxReadAheadBytes: 0 })).resolves.toEqual(
        fileData.subarray(1024, 1536),
      );
      expect(requestedRanges).toHaveLength(4);

      // W1 was evicted and must trigger a fresh Range fetch.
      await expect(readable.read(512n, 512n, { maxReadAheadBytes: 0 })).resolves.toEqual(
        fileData.subarray(512, 1024),
      );
      expect(requestedRanges).toEqual([
        "bytes=0-511",
        "bytes=512-1023",
        "bytes=1024-1535",
        "bytes=1536-2047",
        "bytes=512-1023",
      ]);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("caches an exact-size streaming fetch in the LRU as soon as all bytes arrive before the trailing stream EOF tick", async () => {
    const originalFetch = global.fetch;
    const fileData = new Uint8Array(1024);
    for (let i = 0; i < fileData.byteLength; i++) {
      fileData[i] = i & 0xff;
    }

    const eofGate = deferred<void>();
    const requestedRanges: string[] = [];
    const fetchSignals: AbortSignal[] = [];

    global.fetch = jest.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      requestedRanges.push(range);
      const signal = init?.signal as AbortSignal | undefined;
      if (signal != undefined) {
        fetchSignals.push(signal);
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);
      const slice = fileData.subarray(start, end + 1);

      // Stream the first fetch (MessageIndex [512..575]) with all bytes in chunk 1, but hold
      // the trailing { done: true } EOF tick on eofGate to simulate browser ReadableStream timing.
      if (start === 512 && end === 575) {
        return {
          ok: true,
          status: 206,
          headers: new Headers({
            "content-range": `bytes ${start}-${end}/${fileData.byteLength}`,
          }),
          body: {
            getReader: () => {
              let sent = false;
              return {
                cancel: jest.fn().mockResolvedValue(undefined),
                read: async () => {
                  if (!sent) {
                    sent = true;
                    return { done: false, value: slice };
                  }
                  await eofGate.promise;
                  return { done: true, value: undefined };
                },
              };
            },
          },
        };
      }

      return {
        ok: true,
        status: 206,
        headers: new Headers({
          "content-range": `bytes ${start}-${end}/${fileData.byteLength}`,
        }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable(
        "https://example.com/mini.mcap",
        512,
        fileData.byteLength,
        undefined,
        { maxCachedBytes: 1024 },
      );
      readable.setExactReadRanges([{ start: 512n, end: 576n }]);

      // 1. Read MessageIndex [512..576): resolves as soon as all 64 bytes arrive (while eofGate
      //    is STILL pending!).
      await expect(readable.read(512n, 64n)).resolves.toEqual(fileData.subarray(512, 576));

      // 2. Immediately issue the following Chunk read [0..512) BEFORE eofGate resolves:
      //    MessageIndex fetch MUST NOT be aborted and MUST be retained in the completed LRU!
      await expect(readable.read(0n, 512n, { maxReadAheadBytes: 0 })).resolves.toEqual(
        fileData.subarray(0, 512),
      );
      expect(fetchSignals[0]?.aborted).toBe(false);

      // 3. Re-reading MessageIndex [512..576) hits the LRU cache with 0 extra HTTP requests.
      await expect(readable.read(512n, 64n)).resolves.toEqual(fileData.subarray(512, 576));
      expect(requestedRanges).toEqual(["bytes=512-575", "bytes=0-511"]);
    } finally {
      eofGate.resolve();
      global.fetch = originalFetch;
    }
  });

  it("pipelines next-window prefetch past 50% sequential consumption, promotes on advance, and aborts immediately on seek", async () => {
    const originalFetch = global.fetch;
    const fileData = new Uint8Array(64);
    for (let i = 0; i < fileData.byteLength; i++) {
      fileData[i] = i;
    }
    const requestedRanges: string[] = [];
    const fetchSignals: AbortSignal[] = [];
    const stalledPrefetch = deferred<Uint8Array>();

    global.fetch = jest.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      requestedRanges.push(range);
      const signal = init?.signal as AbortSignal | undefined;
      if (signal != undefined) {
        fetchSignals.push(signal);
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = Number(match?.[2] ?? 0);
      const slice = fileData.subarray(start, end + 1);

      // Keep the 3rd window ([32..47]) in-flight so we can assert immediate abort on seek.
      if (start === 32 && end === 47) {
        return {
          ok: true,
          status: 206,
          headers: new Headers({ "content-range": `bytes ${start}-${end}/${fileData.byteLength}` }),
          body: {
            getReader: () => ({
              cancel: jest.fn().mockResolvedValue(undefined),
              read: async () => {
                const value = await stalledPrefetch.promise;
                return { done: false, value };
              },
            }),
          },
        };
      }

      return {
        ok: true,
        status: 206,
        headers: new Headers({ "content-range": `bytes ${start}-${end}/${fileData.byteLength}` }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    }) as jest.MockedFunction<typeof fetch>;

    try {
      const readable = new CoalescingRemoteReadable(
        "https://prefetch-test.example.com/stream.mcap",
        16,
        fileData.byteLength,
        undefined,
        { maxCachedBytes: 64, enablePipelinedPrefetch: true, prefetchMinWindowBytes: 16 },
      );

      // Window 0 [0..16): initial read does not prefetch yet.
      await expect(readable.read(0n, 4n)).resolves.toEqual(fileData.subarray(0, 4));
      expect(requestedRanges).toEqual(["bytes=0-15"]);

      // Sequential read past 50% of Window 0 triggers speculative prefetch of Window 1 [16..32).
      await expect(readable.read(8n, 4n)).resolves.toEqual(fileData.subarray(8, 12));
      expect(requestedRanges).toEqual(["bytes=0-15", "bytes=16-31"]);

      // Advancing sequentially into Window 1 promotes the already-prefetched window with 0 extra fetches!
      await expect(readable.read(16n, 4n)).resolves.toEqual(fileData.subarray(16, 20));
      expect(requestedRanges).toEqual(["bytes=0-15", "bytes=16-31"]);

      // Crossing 50% of Window 1 starts speculative prefetch of Window 2 [32..48) (which stalls).
      await expect(readable.read(24n, 4n)).resolves.toEqual(fileData.subarray(24, 28));
      expect(requestedRanges).toEqual(["bytes=0-15", "bytes=16-31", "bytes=32-47"]);
      expect(fetchSignals[2]?.aborted).toBe(false);

      // Jumping to a cold seek offset [48..64) immediately aborts the in-flight Window 2 prefetch!
      await expect(readable.read(48n, 4n)).resolves.toEqual(fileData.subarray(48, 52));
      expect(fetchSignals[2]?.aborted).toBe(true);
    } finally {
      stalledPrefetch.resolve(fileData.subarray(32, 48));
      global.fetch = originalFetch;
    }
  });

  it("promotes a queued 5th-camera prefetch immediately to a reserved demand slot when read() advances into it", async () => {
    const originalFetch = global.fetch;
    const origin = "https://five-cam-promote.example.com";
    const fileData = new Uint8Array(64);
    for (let i = 0; i < fileData.byteLength; i++) {
      fileData[i] = i;
    }
    const prefetchGates: Array<ReturnType<typeof deferred<Uint8Array>>> = [];
    const startedUrls: string[] = [];

    global.fetch = jest
      .fn()
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const range = new Headers(init?.headers).get("range") ?? "";
        startedUrls.push(`${url}#${range}`);
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = Number(match?.[1] ?? 0);
        const end = Number(match?.[2] ?? 0);
        const slice = fileData.subarray(start, end + 1);

        // Hold the 4 cameras' Window 1 prefetches open; let cam5 Window 1 resolve immediately once started.
        if (start === 16 && !url.includes("cam5")) {
          const gate = deferred<Uint8Array>();
          prefetchGates.push(gate);
          return {
            ok: true,
            status: 206,
            headers: new Headers({
              "content-range": `bytes ${start}-${end}/${fileData.byteLength}`,
            }),
            body: {
              getReader: () => {
                let sent = false;
                return {
                  cancel: jest.fn().mockResolvedValue(undefined),
                  read: async () => {
                    if (sent) {
                      return { done: true, value: undefined };
                    }
                    sent = true;
                    return { done: false, value: await gate.promise };
                  },
                };
              },
            },
          };
        }

        return {
          ok: true,
          status: 206,
          headers: new Headers({ "content-range": `bytes ${start}-${end}/${fileData.byteLength}` }),
          arrayBuffer: async () =>
            slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
        };
      }) as jest.MockedFunction<typeof fetch>;

    const readables = [1, 2, 3, 4, 5].map(
      (idx) =>
        new CoalescingRemoteReadable(
          `${origin}/cam${idx}.mcap`,
          16,
          fileData.byteLength,
          undefined,
          {
            maxCachedBytes: 64,
            enablePipelinedPrefetch: true,
            prefetchMinWindowBytes: 16,
          },
        ),
    );

    try {
      // Trigger Window 1 prefetch on cams 1..4 (fills all 4 prefetch slots on the shared origin).
      for (let i = 0; i < 4; i++) {
        await readables[i]!.read(0n, 4n);
        await readables[i]!.read(8n, 4n);
      }
      // Trigger Window 1 prefetch on cam 5 -> queued in #prefetchQueue (4/4 prefetch slots busy).
      await readables[4]!.read(0n, 4n);
      await readables[4]!.read(8n, 4n);
      await Promise.resolve();
      expect(startedUrls.some((entry) => entry.includes("cam5.mcap#bytes=16-31"))).toBe(false);

      // Cam 5 advances into Window 1 -> promotes queued prefetch to a reserved demand slot (5/6)
      // and completes immediately while cams 1..4 prefetches remain blocked!
      await expect(readables[4]!.read(16n, 4n)).resolves.toEqual(fileData.subarray(16, 20));
      expect(startedUrls.some((entry) => entry.includes("cam5.mcap#bytes=16-31"))).toBe(true);
    } finally {
      for (const gate of prefetchGates) {
        gate.resolve(fileData.subarray(16, 32));
      }
      for (const readable of readables) {
        readable.clearCache();
      }
      global.fetch = originalFetch;
    }
  });

  it("clamps read-ahead to exact chunk size and disables speculative prefetch on bandwidth-starved slow links", async () => {
    const fileData = new Uint8Array(1024 * 1024); // 1 MiB
    for (let i = 0; i < fileData.byteLength; i++) {
      fileData[i] = i & 0xff;
    }
    const requestedRanges: string[] = [];
    const originalFetch = global.fetch;

    // Simulate a slow link (~320 KiB/s: 64 KiB body takes ~200ms) while configured read-ahead is
    // 512 KiB and slowThroughputBytesPerSec is 512 KiB/s.
    let fakeNowMs = 1000;
    const nowSpy = jest.spyOn(performance, "now").mockImplementation(() => fakeNowMs);

    global.fetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const rangeHeader = new Headers(init?.headers).get("range") ?? "";
      requestedRanges.push(rangeHeader);
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      const start = Number(match![1]);
      const end = Number(match![2]);
      const slice = fileData.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          "content-range": `bytes ${start}-${end}/${fileData.byteLength}`,
        }),
        arrayBuffer: async () => {
          // Simulate 250ms body download for 64 KiB (~262 KiB/s < 512 KiB/s threshold).
          fakeNowMs += 250;
          return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
        },
      } as unknown as Response;
    });

    const readable = new CoalescingRemoteReadable(
      "https://slow-shard-test.invalid/cam4-heavy.mcap",
      512 * 1024, // 512 KiB normal read-ahead
      fileData.byteLength,
      undefined,
      {
        maxCachedBytes: 256 * 1024,
        enablePipelinedPrefetch: true,
        slowThroughputBytesPerSec: 512 * 1024,
      },
    );

    try {
      // First exact read (e.g. backfill chunk of 64 KiB) measures slow throughput (~262 KiB/s).
      const first = await readable.read(0n, 64n * 1024n, { maxReadAheadBytes: 0 });
      expect(first.byteLength).toBe(64 * 1024);
      expect(readable.isSlowLink()).toBe(true);
      expect(requestedRanges).toEqual(["bytes=0-65535"]);

      // Second read WITHOUT maxReadAheadBytes cap must clamp to exact requested 64 KiB (NOT 512 KiB!)
      // and must NOT trigger speculative pipelined prefetch.
      const second = await readable.read(128n * 1024n, 64n * 1024n);
      expect(second.byteLength).toBe(64 * 1024);
      expect(requestedRanges).toEqual(["bytes=0-65535", "bytes=131072-196607"]);
    } finally {
      readable.clearCache();
      nowSpy.mockRestore();
      global.fetch = originalFetch;
    }
  });

  it("recovers from isSlowLink() and restores full read-ahead once chunk downloads become fast again", async () => {
    const fileData = new Uint8Array(1024 * 1024); // 1 MiB
    const requestedRanges: string[] = [];
    const originalFetch = global.fetch;

    let fakeNowMs = 1000;
    let simulatedBytesPerSec = 150 * 1024; // starts throttled at 150 KiB/s (< 512 KiB/s)
    const nowSpy = jest.spyOn(performance, "now").mockImplementation(() => fakeNowMs);

    global.fetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const rangeHeader = new Headers(init?.headers).get("range") ?? "";
      requestedRanges.push(rangeHeader);
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      const start = Number(match![1]);
      const end = Number(match![2]);
      const slice = fileData.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          "content-range": `bytes ${start}-${end}/${fileData.byteLength}`,
        }),
        arrayBuffer: async () => {
          fakeNowMs += (slice.byteLength / simulatedBytesPerSec) * 1000;
          return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
        },
      } as unknown as Response;
    });

    const readable = new CoalescingRemoteReadable(
      "https://slow-recovery-test.invalid/cam4.mcap",
      256 * 1024, // 256 KiB normal read-ahead
      fileData.byteLength,
      undefined,
      {
        maxCachedBytes: 256 * 1024,
        enablePipelinedPrefetch: false,
        slowThroughputBytesPerSec: 512 * 1024,
      },
    );

    try {
      // 1. Slow transfer (150 KiB/s) enables slow-link clamping.
      await readable.read(0n, 64n * 1024n);
      expect(readable.isSlowLink()).toBe(true);

      // 2. Link recovers to 20 MiB/s: next clamped single-chunk 64 KiB read completes in ~3.1ms
      // (< 100ms!) and MUST still update throughput EWMA so isSlowLink() clears back to false.
      simulatedBytesPerSec = 20 * 1024 * 1024;
      await readable.read(256n * 1024n, 64n * 1024n);
      expect(requestedRanges[1]).toBe(`bytes=${256 * 1024}-${320 * 1024 - 1}`);
      expect(readable.isSlowLink()).toBe(false);

      // 3. Subsequent miss restores full 256 KiB read-ahead!
      await readable.read(512n * 1024n, 64n * 1024n);
      expect(requestedRanges[2]).toBe(`bytes=${512 * 1024}-${768 * 1024 - 1}`);
    } finally {
      readable.clearCache();
      nowSpy.mockRestore();
      global.fetch = originalFetch;
    }
  });

  it("disables double-buffered pipelined prefetch by default to avoid duplicate buffers and over-fetching", async () => {
    const fileData = new Uint8Array(64);
    for (let i = 0; i < fileData.byteLength; i++) {
      fileData[i] = i;
    }
    const requestedRanges: string[] = [];
    const originalFetch = global.fetch;

    global.fetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const rangeHeader = new Headers(init?.headers).get("range") ?? "";
      requestedRanges.push(rangeHeader);
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      const start = Number(match![1]);
      const end = Number(match![2]);
      const slice = fileData.subarray(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({ "content-range": `bytes ${start}-${end}/${fileData.byteLength}` }),
        arrayBuffer: async () =>
          slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      } as Response;
    });

    try {
      const readable = new CoalescingRemoteReadable(
        "https://default-no-prefetch.example.com/stream.mcap",
        16,
        fileData.byteLength,
        undefined,
        { maxCachedBytes: 64, prefetchMinWindowBytes: 16 },
      );

      // Sequential reads past 50% of Window 0 [0..16) MUST NOT launch a speculative Window 1 prefetch.
      await expect(readable.read(0n, 4n)).resolves.toEqual(fileData.subarray(0, 4));
      await expect(readable.read(8n, 4n)).resolves.toEqual(fileData.subarray(8, 12));
      expect(requestedRanges).toEqual(["bytes=0-15"]);
      readable.clearCache();
    } finally {
      global.fetch = originalFetch;
    }
  });
});
