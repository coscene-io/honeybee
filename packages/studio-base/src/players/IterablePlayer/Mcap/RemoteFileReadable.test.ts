// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { FileReader, FileStream } from "@foxglove/studio-base/util/CachedFilelike";

import { DEFAULT_REMOTE_MCAP_CACHE_SIZE_BYTES, RemoteFileReadable } from "./RemoteFileReadable";

type ControlledStream = {
  stream: FileStream;
  emitData: (chunk: Uint8Array) => void;
  emitEnd: () => void;
  emitError: (err: Error) => void;
  destroySpy: jest.Mock;
};

function createControlledStream(): ControlledStream {
  const listeners = new Map<string, ((value?: unknown) => void)[]>();
  const destroySpy = jest.fn();
  const stream = {
    on(event: string, listener: (value?: unknown) => void) {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
    },
    destroy: destroySpy,
  } as FileStream;

  return {
    stream,
    destroySpy,
    emitData(chunk: Uint8Array) {
      for (const listener of listeners.get("data") ?? []) {
        listener(chunk);
      }
    },
    emitEnd() {
      for (const listener of listeners.get("end") ?? []) {
        listener();
      }
    },
    emitError(err: Error) {
      for (const listener of listeners.get("error") ?? []) {
        listener(err);
      }
    },
  };
}

function createImmediateStream(
  data: Uint8Array,
  { emitEnd = true }: { emitEnd?: boolean } = {},
): { stream: FileStream; destroySpy: jest.Mock } {
  const controlled = createControlledStream();
  queueMicrotask(() => {
    if (controlled.destroySpy.mock.calls.length > 0) {
      return;
    }
    controlled.emitData(data);
    if (emitEnd) {
      controlled.emitEnd();
    }
  });
  return { stream: controlled.stream, destroySpy: controlled.destroySpy };
}

class MockFileReader implements FileReader {
  public readonly requests: { offset: number; length: number }[] = [];
  public readonly destroySpies: jest.Mock[] = [];
  public openCalls = 0;
  readonly #size: number;
  readonly #emitEnd: boolean;

  public constructor(size: number, { emitEnd = true }: { emitEnd?: boolean } = {}) {
    this.#size = size;
    this.#emitEnd = emitEnd;
  }

  public async open(): Promise<{ size: number }> {
    this.openCalls += 1;
    return { size: this.#size };
  }

  public fetch(offset: number, length: number): FileStream {
    this.requests.push({ offset, length });
    const data = Uint8Array.from({ length }, (_v, idx) => (offset + idx) & 0xff);
    const { stream, destroySpy } = createImmediateStream(data, { emitEnd: this.#emitEnd });
    this.destroySpies.push(destroySpy);
    return stream;
  }
}

describe("RemoteFileReadable", () => {
  it("fetches only exact requested ranges with zero background read-ahead and no abort on completion", async () => {
    const fileSize = 144_702_058;
    const fileReader = new MockFileReader(fileSize);
    const readable = new RemoteFileReadable("https://tos.example.com/sample.mini.mcap", {
      fileReader,
    });

    await readable.open();
    expect(await readable.size()).toBe(BigInt(fileSize));

    // Simulate MCAP IndexedReader initialization reads: header prefix, footer, summary
    const headerPrefix = await readable.read(0n, 17n);
    const footer = await readable.read(BigInt(fileSize - 37), 37n);
    const summary = await readable.read(BigInt(fileSize - 37 - 22_761), 22_761n);

    // Let any microtasks / timers run to confirm no background read-ahead is ever launched.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(headerPrefix.byteLength).toBe(17);
    expect(footer.byteLength).toBe(37);
    expect(summary.byteLength).toBe(22_761);
    expect(fileReader.openCalls).toBe(1);
    expect(fileReader.requests).toEqual([
      { offset: 0, length: 17 },
      { offset: fileSize - 37, length: 37 },
      { offset: fileSize - 37 - 22_761, length: 22_761 },
    ]);
    // Exact-size completions should NOT call stream.destroy() so FetchReader finishes EOF cleanly.
    for (const destroySpy of fileReader.destroySpies) {
      expect(destroySpy).not.toHaveBeenCalled();
    }
  });

  it("reuses containing cached ranges and evicts least-recently-used entries at the cache bound", async () => {
    const fileReader = new MockFileReader(1000);
    const readable = new RemoteFileReadable("https://example.com/file.mcap", {
      fileReader,
      cacheSizeInBytes: 20,
    });

    // Fetch [10, 20) (10 bytes) and hit subrange [12, 16) from cache.
    expect(await readable.read(10n, 10n)).toEqual(
      Uint8Array.from({ length: 10 }, (_v, idx) => 10 + idx),
    );
    expect(await readable.read(12n, 4n)).toEqual(Uint8Array.of(12, 13, 14, 15));
    expect(fileReader.requests).toEqual([{ offset: 10, length: 10 }]);

    // Fetch [30, 40) (cache now 20/20: [10,20), [30,40)).
    await readable.read(30n, 10n);
    // Touch [10, 20) so [30, 40) becomes LRU.
    await readable.read(10n, 5n);
    // Fetch [50, 60) -> evicts [30, 40), keeps [10, 20).
    await readable.read(50n, 10n);

    // [10, 20) is still cached; [30, 40) must be re-fetched.
    await readable.read(15n, 5n);
    await readable.read(30n, 10n);

    expect(fileReader.requests).toEqual([
      { offset: 10, length: 10 },
      { offset: 30, length: 10 },
      { offset: 50, length: 10 },
      { offset: 30, length: 10 },
    ]);
  });

  it("replaces subsumed cache entries without double-counting cached bytes", async () => {
    const fileReader = new MockFileReader(100);
    const readable = new RemoteFileReadable("https://example.com/file.mcap", {
      fileReader,
      cacheSizeInBytes: 20,
    });

    // Cache [0, 10) (10 bytes), then [10, 20) (10 bytes) -> total 20 bytes.
    await readable.read(0n, 10n);
    await readable.read(10n, 10n);
    // Fetch [0, 20) which subsumes both prior entries -> cache should remain 20/20.
    await readable.read(0n, 20n);
    // Reading inside [0, 20) should be a cache hit.
    await readable.read(5n, 10n);

    expect(fileReader.requests).toEqual([
      { offset: 0, length: 10 },
      { offset: 10, length: 10 },
      { offset: 0, length: 20 },
    ]);
  });

  it("allows reads larger than cacheSizeInBytes without throwing and skips caching them", async () => {
    const fileReader = new MockFileReader(100);
    const readable = new RemoteFileReadable("https://example.com/file.mcap", {
      fileReader,
      cacheSizeInBytes: 10,
    });

    const first = await readable.read(0n, 25n);
    const second = await readable.read(0n, 25n);

    expect(first.byteLength).toBe(25);
    expect(second).toEqual(first);
    expect(fileReader.requests).toEqual([
      { offset: 0, length: 25 },
      { offset: 0, length: 25 },
    ]);
  });

  it("deduplicates concurrent identical and subrange in-flight reads and concurrent open() calls", async () => {
    const controlled = createControlledStream();
    const openMock = jest.fn(async () => ({ size: 1000 }));
    const fetchMock = jest.fn(() => controlled.stream);
    const fileReader: FileReader = {
      open: openMock,
      fetch: fetchMock,
    };

    const readable = new RemoteFileReadable("https://example.com/file.mcap", { fileReader });

    const p1 = readable.read(100n, 20n);
    const p2 = readable.read(100n, 20n);
    const p3 = readable.read(105n, 5n);

    await new Promise((resolve) => setImmediate(resolve));

    expect(openMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(100, 20);

    const chunk1 = Uint8Array.from({ length: 10 }, (_v, idx) => 100 + idx);
    const chunk2 = Uint8Array.from({ length: 10 }, (_v, idx) => 110 + idx);
    controlled.emitData(chunk1);
    controlled.emitData(chunk2);
    controlled.emitEnd();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual(Uint8Array.from({ length: 20 }, (_v, idx) => 100 + idx));
    expect(r2).toEqual(r1);
    expect(r3).toEqual(Uint8Array.of(105, 106, 107, 108, 109));
  });

  it("lets a shared reader finish but starts a fresh request for a cancelled seek", async () => {
    const first = createControlledStream();
    const second = createControlledStream();
    const fetch = jest.fn().mockReturnValueOnce(first.stream).mockReturnValueOnce(second.stream);
    const fileReader: FileReader = { open: async () => ({ size: 20 }), fetch };
    const readable = new RemoteFileReadable("https://example.com/data.mcap", { fileReader });
    const seek = new AbortController();
    const old = readable.read(0n, 4n, { abortSignal: seek.signal });
    const shared = readable.read(1n, 2n);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fetch).toHaveBeenCalledTimes(1);
    seek.abort();
    await expect(old).rejects.toMatchObject({ name: "AbortError" });
    expect(first.destroySpy).not.toHaveBeenCalled();
    const retry = readable.read(0n, 4n);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fetch).toHaveBeenCalledTimes(2);
    second.emitData(Uint8Array.of(1, 2, 3, 4));
    await expect(retry).resolves.toEqual(Uint8Array.of(1, 2, 3, 4));
    first.emitData(Uint8Array.of(1, 2, 3, 4));
    await expect(shared).resolves.toEqual(Uint8Array.of(2, 3));
    readable.dispose();
  });

  it("cancels the HTTP size probe on disposal", async () => {
    const original = globalThis.fetch;
    let observed: AbortSignal | undefined;
    globalThis.fetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      observed = init?.signal ?? undefined;
      return await new Promise<Response>((_, reject) => {
        observed?.addEventListener("abort", () => {
          reject(new Error("cancelled"));
        });
      });
    });
    try {
      const readable = new RemoteFileReadable("https://example.com/data.mcap");
      const opening = readable.open();
      readable.dispose();
      await expect(opening).rejects.toThrow(/disposed/);
      expect(observed?.aborted).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("resolves cleanly even when a stream omits the end event after delivering all bytes", async () => {
    const fileReader = new MockFileReader(100, { emitEnd: false });
    const readable = new RemoteFileReadable("https://example.com/file.mcap", { fileReader });
    await expect(readable.read(4n, 4n)).resolves.toEqual(Uint8Array.of(4, 5, 6, 7));
  });

  it("does not preallocate a huge range from untrusted chunk metadata", async () => {
    const pending = createControlledStream();
    const fileReader: FileReader = {
      open: async () => ({ size: 2 ** 48 }),
      fetch: () => pending.stream,
    };
    const readable = new RemoteFileReadable("https://example.com/file.mcap", { fileReader });
    const stop = new AbortController();
    const read = readable.read(0n, 2n ** 48n, { abortSignal: stop.signal });
    await new Promise((resolve) => setImmediate(resolve));
    pending.emitData(Uint8Array.of(1, 2));
    pending.emitData(Uint8Array.of(3));
    stop.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    expect(pending.destroySpy).toHaveBeenCalledTimes(1);
  });

  it("handles 0-byte files and 0-length reads without fetching", async () => {
    const fileReader = new MockFileReader(0);
    const readable = new RemoteFileReadable("https://example.com/empty.mcap", { fileReader });

    await readable.open();
    expect(await readable.size()).toBe(0n);
    expect(await readable.read(0n, 0n)).toEqual(new Uint8Array());
    expect(fileReader.requests).toEqual([]);
  });

  it("rejects out-of-bounds, negative, oversized, short, and errored reads and allows retries", async () => {
    const streams: ControlledStream[] = [];
    const fetch = jest.fn((_offset: number, _length: number) => {
      const controlled = createControlledStream();
      streams.push(controlled);
      return controlled.stream;
    });
    const fileReader: FileReader = {
      open: jest.fn(async () => ({ size: 50 })),
      fetch,
    };
    const readable = new RemoteFileReadable("https://example.com/file.mcap", { fileReader });

    await expect(readable.read(-1n, 5n)).rejects.toThrow(/Invalid remote MCAP read/);
    await expect(readable.read(45n, 10n)).rejects.toThrow(/Read past end of remote MCAP file/);
    await expect(readable.read(BigInt(Number.MAX_SAFE_INTEGER), 1n)).rejects.toThrow(
      /Read too large/,
    );

    const shortPromise = readable.read(0n, 10n);
    await new Promise((resolve) => setImmediate(resolve));
    streams[0]!.emitData(new Uint8Array(4));
    streams[0]!.emitEnd();
    await new Promise((resolve) => setImmediate(resolve));
    streams[1]!.emitEnd();
    await expect(shortPromise).rejects.toThrow(/Short remote MCAP range read/);
    expect(streams[0]!.destroySpy).toHaveBeenCalledTimes(1);
    expect(streams[1]!.destroySpy).toHaveBeenCalledTimes(1);

    const overflowPromise = readable.read(0n, 10n);
    await new Promise((resolve) => setImmediate(resolve));
    streams[2]!.emitData(new Uint8Array(12));
    await expect(overflowPromise).rejects.toThrow(/exceeded 10 bytes/);

    const recovered = readable.read(5n, 10n);
    await new Promise((resolve) => setImmediate(resolve));
    streams[3]!.emitError(new Error("network reset"));
    await new Promise((resolve) => setImmediate(resolve));
    streams[4]!.emitData(new Uint8Array(10));
    await expect(recovered).resolves.toEqual(new Uint8Array(10));
    expect(fetch.mock.calls).toEqual([
      [0, 10],
      [0, 10],
      [0, 10],
      [5, 10],
      [5, 10],
    ]);
  });

  it("cancels in-flight reads and pending open() when disposed", async () => {
    const controlled = createControlledStream();
    const fetchMock = jest.fn(() => controlled.stream);
    const fileReader: FileReader = {
      open: jest.fn(async () => ({ size: 100 })),
      fetch: fetchMock,
    };
    const readable = new RemoteFileReadable("https://example.com/file.mcap", { fileReader });

    const pendingRead = readable.read(10n, 10n);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fetchMock).toHaveBeenCalledWith(10, 10);

    readable.dispose();

    await expect(pendingRead).rejects.toThrow("The remote MCAP reader has been disposed");
    expect(controlled.destroySpy).toHaveBeenCalledTimes(1);
    await expect(readable.read(0n, 1n)).rejects.toThrow("The remote MCAP reader has been disposed");
    await expect(readable.size()).rejects.toThrow("The remote MCAP reader has been disposed");

    // Also verify disposing while open() is still pending rejects immediately.
    const hangingReader: FileReader = {
      open: jest.fn(async () => await new Promise<{ size: number }>(() => undefined)),
      fetch: jest.fn(),
    };
    const readable2 = new RemoteFileReadable("https://example.com/slow.mcap", {
      fileReader: hangingReader,
    });
    const pendingOpen = readable2.open();
    readable2.dispose();
    await expect(pendingOpen).rejects.toThrow("The remote MCAP reader has been disposed");
  });

  it("aborts queued origin-limiter reads on dispose, skips cancelled queued prefetches, and promotes queued prefetches to reserved demand slots", async () => {
    // Use an isolated test origin so limiter slots are dedicated to this test.
    const origin = "https://limiter-test.example.com";
    const streams: ControlledStream[] = [];
    const fetchCalls: Array<{ offset: number; length: number }> = [];
    const fileReader: FileReader = {
      open: async () => ({ size: 1000 }),
      fetch: (offset: number, length: number) => {
        fetchCalls.push({ offset, length });
        const controlled = createControlledStream();
        streams.push(controlled);
        return controlled.stream;
      },
    };

    const readable = new RemoteFileReadable(`${origin}/cam.mcap`, { fileReader });
    await readable.open();

    // Fill all 4 prefetch slots (origin total = 4/6; 2 reserved demand slots remain free).
    readable.prefetch(0n, 10n);
    readable.prefetch(10n, 10n);
    readable.prefetch(20n, 10n);
    readable.prefetch(30n, 10n);
    // 5th and 6th prefetches queue in #prefetchQueue (do not start fetch yet).
    readable.prefetch(40n, 10n);
    readable.prefetch(50n, 10n);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fetchCalls).toHaveLength(4);

    // Promote queued 5th prefetch [40..50) via demand read(): must immediately acquire a reserved
    // demand slot (total = 5/6) and invoke fetch(40, 10) without waiting for the 4 prefetches!
    const promotedRead = readable.read(40n, 10n);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fetchCalls).toHaveLength(5);
    expect(fetchCalls[4]).toEqual({ offset: 40, length: 10 });
    streams[4]!.emitData(Uint8Array.from({ length: 10 }, (_v, idx) => idx));
    await expect(promotedRead).resolves.toEqual(Uint8Array.from({ length: 10 }, (_v, idx) => idx));

    // Cancel remaining queued 6th prefetch [50..60) before it acquires a slot: must NEVER call fetch!
    readable.cancelPrefetches();
    await new Promise((resolve) => setImmediate(resolve));
    expect(fetchCalls.some((c) => c.offset === 50)).toBe(false);

    // Fill all 6 origin slots with demand reads, queue a 7th demand read, and verify dispose()
    // rejects the queued 7th read immediately without hanging or leaking a limiter waiter.
    const blockerReadable = new RemoteFileReadable(`${origin}/blocker.mcap`, { fileReader });
    await blockerReadable.open();
    const blockers = [
      blockerReadable.read(100n, 4n),
      blockerReadable.read(110n, 4n),
      blockerReadable.read(120n, 4n),
      blockerReadable.read(130n, 4n),
      blockerReadable.read(140n, 4n),
      blockerReadable.read(150n, 4n),
    ];
    await new Promise((resolve) => setImmediate(resolve));

    const queuedReadable = new RemoteFileReadable(`${origin}/queued.mcap`, { fileReader });
    await queuedReadable.open();
    const queuedRead = queuedReadable.read(200n, 4n);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fetchCalls.some((c) => c.offset === 200)).toBe(false);

    queuedReadable.dispose();
    await expect(queuedRead).rejects.toThrow("The remote MCAP reader has been disposed");
    expect(fetchCalls.some((c) => c.offset === 200)).toBe(false);

    // Clean up all blocker slots so global limiter returns to 0 active.
    blockerReadable.dispose();
    readable.dispose();
    await Promise.allSettled(blockers);
  });

  it("uses a lean 48 MiB default Range LRU cache budget", () => {
    expect(DEFAULT_REMOTE_MCAP_CACHE_SIZE_BYTES).toBe(48 * 1024 * 1024);
  });
});
