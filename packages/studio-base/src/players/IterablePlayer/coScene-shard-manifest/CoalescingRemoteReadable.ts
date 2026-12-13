// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { McapTypes } from "@mcap/core";
import race from "race-as-promised";

// HTTP-served IReadable that batches small reads into bigger range requests
// and streams the response body, so callers get their bytes as soon as the
// requested prefix arrives — they don't wait for the rest of the read-ahead
// window to download.
//
// Behavior:
//   read(offset, size) —
//     - cache hit (active range covers [offset, offset+size]): wait until
//       the requested prefix has arrived, then resolve with a slice.
//     - cache miss: abort any in-flight fetch, start a new range request for
//       max(size, readAhead) bytes (clamped to file end), stream into a
//       pre-allocated buffer, resolve the caller as soon as `size` bytes are
//       available; keep streaming in the background to fill the rest of the
//       window for subsequent reads.
//
// One active window per instance: a backwards seek or a jump beyond the
// current window aborts the in-flight fetch and starts a new one. Memory
// cost is bounded by readAheadBytes per open shard.
//
// KNOWN ISSUE — seek latency under HTTP/1.1 connection limits:
//   When a seek invalidates the active window, we abort() the in-flight
//   stream and issue a new range request for the new offset. Browsers
//   limit concurrent connections per origin (typically 6 for HTTP/1.1, far
//   higher for HTTP/2), and aborting one connection doesn't always free a
//   slot synchronously — the browser may keep the socket in a half-closed
//   state until TCP cleanup completes. As a result, on backends served
//   over HTTP/1.1 a fast scrub through the timeline can stall briefly
//   waiting for the previous fetch's slot to be released before the new
//   range request begins. HTTP/2 backends don't have this problem because
//   all streams share one socket and RST_STREAM frees the slot
//   immediately. Future fix candidates: (1) keep the previous window's
//   already-downloaded bytes around as a small ring of past windows
//   instead of discarding them on abort, (2) issue the new fetch from a
//   different fetch queue / Worker, (3) skip abort when the queue is
//   nearly full and let the previous fetch finish in the background.
//   Tracked for follow-up; not blocking PoC.

type FetchWaiter = {
  needed: number;
  resolve: () => void;
  reject: (e: unknown) => void;
  cleanup: () => void;
};

type ActiveFetch = {
  offset: bigint;
  end: bigint;
  abortController: AbortController;
  externalAbortSignal?: AbortSignal;
  externalAbortHandler?: () => void;
  buffer: Uint8Array;
  bytesDownloaded: number;
  waiters: FetchWaiter[];
  error?: unknown;
  done: boolean;
};

type CompletedWindow = {
  offset: bigint;
  end: bigint;
  buffer: Uint8Array;
};

type ActiveUrlRefresh = {
  generation: number;
  failedUrl: string;
  abortController: AbortController;
  promise: Promise<string>;
  waiters: number;
  settled: boolean;
  cleanup: () => void;
};

export const DEFAULT_REFRESH_URL_TIMEOUT_MS = 10_000;
const MAX_EXACT_RANGE_EXPAND_BYTES = 1024n * 1024n; // 1 MiB

export type ExactByteRange = {
  start: bigint;
  end: bigint;
};

export type CoalescingReadOptions = {
  /**
   * Optional per-read cancellation signal. Aborting this signal removes only this caller's waiter
   * and immediately rejects with `AbortError` without disrupting other live waiters sharing the
   * same fetch window. When the last waiter on an in-flight fetch aborts, the underlying HTTP
   * fetch is aborted immediately so stale downloads do not saturate bandwidth.
   */
  abortSignal?: AbortSignal;
  /**
   * Optional per-read override for read-ahead bytes on a cache miss (e.g., `0` for exact-size
   * reverse backfill reads).
   */
  readAheadBytes?: number;
};

export type CoalescingRemoteReadableOptions = {
  /**
   * Optional single-flight URL refresher invoked once when a Range request receives HTTP 401/403
   * (e.g., when a pre-signed object-storage URL expires during a long playback session).
   * Receives an `AbortSignal` that aborts if all waiting reads cancel, the readable aborts, or
   * `refreshUrlTimeoutMs` elapses.
   */
  refreshUrl?: (signal: AbortSignal) => Promise<string>;
  /**
   * Maximum time in milliseconds to wait for an in-flight `refreshUrl()` call before abandoning it
   * so subsequent requests can initiate a fresh refresh attempt. Defaults to 10_000 ms.
   */
  refreshUrlTimeoutMs?: number;
  /**
   * Controls `Content-Range` enforcement on HTTP 206 responses:
   * - `"strict"`: requires `Content-Range: bytes <start>-<end>/<total>` with an exact numeric
   *   `<total>` matching `fileSizeBytes` (relies on `Access-Control-Expose-Headers: Content-Range`).
   * - `"if-present"` (default): validates `Content-Range` whenever exposed by the response.
   */
  contentRangeValidation?: "strict" | "if-present";
  /**
   * Optional bounded byte budget for retaining recently completed Range windows in an LRU cache
   * after a miss replaces the active window. Defaults to `0` (only the single active window is
   * retained).
   */
  maxCachedBytes?: number;
};

export class CoalescingRemoteReadable implements McapTypes.IReadable<CoalescingReadOptions> {
  #url: string;
  #readAhead: bigint;
  #fileSize: bigint;
  #abortSignal?: AbortSignal;
  #refreshUrl?: (signal: AbortSignal) => Promise<string>;
  #refreshUrlTimeoutMs: number;
  #contentRangeValidation: "strict" | "if-present";
  #maxCachedBytes: number;
  #cachedBytes = 0;
  #completedWindows: CompletedWindow[] = [];
  #exactReadRanges: ExactByteRange[] = [];
  #refreshGeneration = 0;
  #activeRefresh?: ActiveUrlRefresh;
  #active?: ActiveFetch;

  public constructor(
    url: string,
    readAheadBytes: number,
    fileSizeBytes: number,
    abortSignal?: AbortSignal,
    options?: CoalescingRemoteReadableOptions,
  ) {
    if (!Number.isFinite(fileSizeBytes) || fileSizeBytes < 0) {
      throw new Error(`CoalescingRemoteReadable invalid file size: ${fileSizeBytes}`);
    }
    this.#url = url;
    this.#readAhead = BigInt(Math.max(0, Math.floor(readAheadBytes)));
    this.#fileSize = BigInt(Math.floor(fileSizeBytes));
    this.#abortSignal = abortSignal;
    this.#refreshUrl = options?.refreshUrl;
    this.#refreshUrlTimeoutMs = options?.refreshUrlTimeoutMs ?? DEFAULT_REFRESH_URL_TIMEOUT_MS;
    this.#contentRangeValidation = options?.contentRangeValidation ?? "if-present";
    this.#maxCachedBytes =
      options?.maxCachedBytes != undefined && Number.isFinite(options.maxCachedBytes)
        ? Math.max(0, Math.floor(options.maxCachedBytes))
        : 0;
  }

  public setReadAheadBytes(readAheadBytes: number): void {
    this.#readAhead = BigInt(Math.max(0, Math.floor(readAheadBytes)));
  }

  /**
   * Registers byte ranges (e.g. MCAP `MessageIndex` regions located after each `Chunk`) that
   * should never trigger multi-MiB forward read-ahead on a cache miss. On a miss within one of
   * these ranges, the fetch is bounded to the exact range instead of stretching to `readAhead`.
   */
  public setExactReadRanges(ranges: readonly ExactByteRange[]): void {
    const valid = ranges
      .filter((range) => range.start >= 0n && range.end > range.start)
      .map((range) => ({ start: range.start, end: range.end }))
      .sort((a, b) => {
        if (a.start !== b.start) {
          return a.start < b.start ? -1 : 1;
        }
        return a.end > b.end ? -1 : a.end < b.end ? 1 : 0;
      });
    const merged: ExactByteRange[] = [];
    for (const range of valid) {
      const prev = merged[merged.length - 1];
      if (prev != undefined && range.start < prev.end) {
        if (range.end > prev.end) {
          prev.end = range.end;
        }
      } else {
        merged.push(range);
      }
    }
    this.#exactReadRanges = merged;
  }

  public clearCache(): void {
    this.#completedWindows = [];
    this.#cachedBytes = 0;
    const active = this.#active;
    if (active?.waiters.length === 0) {
      if (!active.done) {
        active.abortController.abort();
      }
      this.#active = undefined;
    }
  }

  public async open(): Promise<void> {
    return;
  }

  public async size(): Promise<bigint> {
    return this.#fileSize;
  }

  public async read(
    offset: bigint,
    size: bigint,
    options?: CoalescingReadOptions,
  ): Promise<Uint8Array> {
    const readAbortSignal = options?.abortSignal;
    if (isAborted(this.#abortSignal) || isAborted(readAbortSignal)) {
      throw abortError();
    }

    if (size === 0n) {
      return new Uint8Array();
    }
    if (offset < 0n || size < 0n) {
      throw new Error(`CoalescingRemoteReadable.read invalid input ${offset} ${size}`);
    }

    const fileSize = await this.size();
    if (isAborted(this.#abortSignal) || isAborted(readAbortSignal)) {
      throw abortError();
    }
    if (offset + size > fileSize) {
      throw new Error(
        `CoalescingRemoteReadable.read past end of file: offset=${offset} size=${size} fileSize=${fileSize}`,
      );
    }

    // Active window covers this read? Never reuse a failed or aborted window so retries at the
    // same offset can trigger a fresh URL refresh / range fetch.
    const active = this.#active;
    if (
      active != undefined &&
      active.error == undefined &&
      !active.abortController.signal.aborted &&
      offset >= active.offset &&
      offset + size <= active.end
    ) {
      const localStart = Number(offset - active.offset);
      const neededBytes = localStart + Number(size);
      await this.#waitForFetchBytes(active, neededBytes, readAbortSignal);
      if (isAborted(this.#abortSignal) || isAborted(readAbortSignal)) {
        throw abortError();
      }
      return active.buffer.subarray(localStart, neededBytes);
    }

    // Completed LRU window cache hit?
    const cached = this.#findCompletedWindow(offset, size);
    if (cached != undefined) {
      const localStart = Number(offset - cached.offset);
      return cached.buffer.subarray(localStart, localStart + Number(size));
    }

    // Miss: start a new streaming range fetch. Retain a completed previous window in the bounded
    // LRU cache when enabled; if the previous fetch is only filling read-ahead in the background
    // with no waiters, abort it immediately; if another read() is actively waiting on it, let that
    // fetch finish so concurrent MCAP reads do not turn an internal cache miss into an AbortError.
    if (active != undefined) {
      if (active.done && active.error == undefined && !active.abortController.signal.aborted) {
        this.#cacheCompletedWindow(active);
      } else if (!active.done && active.waiters.length === 0) {
        active.abortController.abort();
        if (this.#active === active) {
          this.#active = undefined;
        }
      }
    }

    const { fetchOffset, fetchSize } = this.#computeFetchRange(offset, size, fileSize, options);

    const next = this.#startStreamingFetch(fetchOffset, fetchSize);
    this.#active = next;

    const localStart = Number(offset - fetchOffset);
    const neededBytes = localStart + Number(size);
    await this.#waitForFetchBytes(next, neededBytes, readAbortSignal);
    if (isAborted(this.#abortSignal) || isAborted(readAbortSignal)) {
      throw abortError();
    }
    return next.buffer.subarray(localStart, neededBytes);
  }

  #findExactReadRange(offset: bigint, size: bigint): ExactByteRange | undefined {
    const ranges = this.#exactReadRanges;
    if (ranges.length === 0) {
      return undefined;
    }
    let lo = 0;
    let hi = ranges.length - 1;
    let candidate = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (ranges[mid]!.start <= offset) {
        candidate = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (candidate === -1) {
      return undefined;
    }
    const range = ranges[candidate]!;
    return offset + size <= range.end ? range : undefined;
  }

  #computeFetchRange(
    offset: bigint,
    size: bigint,
    fileSize: bigint,
    options: CoalescingReadOptions | undefined,
  ): { fetchOffset: bigint; fetchSize: bigint } {
    const exactRange = this.#findExactReadRange(offset, size);
    if (exactRange != undefined) {
      const rangeSize = exactRange.end - exactRange.start;
      if (exactRange.end <= fileSize && rangeSize <= MAX_EXACT_RANGE_EXPAND_BYTES) {
        return { fetchOffset: exactRange.start, fetchSize: rangeSize };
      }
      return { fetchOffset: offset, fetchSize: size };
    }

    const effectiveReadAhead =
      options?.readAheadBytes != undefined && Number.isFinite(options.readAheadBytes)
        ? BigInt(Math.max(0, Math.floor(options.readAheadBytes)))
        : this.#readAhead;
    const requested = size > effectiveReadAhead ? size : effectiveReadAhead;
    const remaining = fileSize - offset;
    const fetchSize = requested < remaining ? requested : remaining;
    return { fetchOffset: offset, fetchSize };
  }

  #findCompletedWindow(offset: bigint, size: bigint): CompletedWindow | undefined {
    const end = offset + size;
    for (let i = this.#completedWindows.length - 1; i >= 0; i--) {
      const win = this.#completedWindows[i]!;
      if (offset >= win.offset && end <= win.end) {
        // Promote to MRU position.
        if (i !== this.#completedWindows.length - 1) {
          this.#completedWindows.splice(i, 1);
          this.#completedWindows.push(win);
        }
        return win;
      }
    }
    return undefined;
  }

  #cacheCompletedWindow(state: ActiveFetch): void {
    if (
      this.#maxCachedBytes <= 0 ||
      !state.done ||
      state.error != undefined ||
      state.abortController.signal.aborted ||
      isAborted(this.#abortSignal)
    ) {
      return;
    }
    const byteLength = state.buffer.byteLength;
    if (byteLength === 0 || byteLength > this.#maxCachedBytes) {
      return;
    }

    // Remove any existing cached windows completely subsumed by the new window.
    for (let i = this.#completedWindows.length - 1; i >= 0; i--) {
      const existing = this.#completedWindows[i]!;
      if (existing.offset >= state.offset && existing.end <= state.end) {
        this.#completedWindows.splice(i, 1);
        this.#cachedBytes -= existing.buffer.byteLength;
      }
    }

    this.#completedWindows.push({
      offset: state.offset,
      end: state.end,
      buffer: state.buffer,
    });
    this.#cachedBytes += byteLength;

    while (this.#cachedBytes > this.#maxCachedBytes && this.#completedWindows.length > 0) {
      const evicted = this.#completedWindows.shift()!;
      this.#cachedBytes -= evicted.buffer.byteLength;
    }
  }

  async #waitForFetchBytes(
    state: ActiveFetch,
    neededBytes: number,
    readAbortSignal: AbortSignal | undefined,
  ): Promise<void> {
    if (isAborted(this.#abortSignal) || isAborted(readAbortSignal)) {
      throw abortError();
    }
    if (state.error != undefined) {
      throw asError(state.error);
    }
    if (state.done || state.bytesDownloaded >= neededBytes) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let onReadAbort: (() => void) | undefined;

      const cleanup = () => {
        if (readAbortSignal != undefined && onReadAbort != undefined) {
          readAbortSignal.removeEventListener("abort", onReadAbort);
          onReadAbort = undefined;
        }
      };

      const waiter: FetchWaiter = {
        needed: neededBytes,
        resolve: () => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          resolve();
        },
        reject: (err: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(asError(err));
        },
        cleanup,
      };

      state.waiters.push(waiter);

      if (readAbortSignal != undefined) {
        onReadAbort = () => {
          if (settled) {
            return;
          }
          settled = true;
          const idx = state.waiters.indexOf(waiter);
          if (idx !== -1) {
            state.waiters.splice(idx, 1);
          }
          cleanup();
          if (!state.done && state.waiters.length === 0) {
            state.abortController.abort();
            if (this.#active === state) {
              this.#active = undefined;
            }
          }
          reject(abortError());
        };
        if (readAbortSignal.aborted) {
          onReadAbort();
        } else {
          readAbortSignal.addEventListener("abort", onReadAbort, { once: true });
        }
      }
    });
  }

  #startStreamingFetch(offset: bigint, size: bigint): ActiveFetch {
    const sizeNum = Number(size);
    const buffer = new Uint8Array(sizeNum);
    const abortController = new AbortController();
    const state: ActiveFetch = {
      offset,
      end: offset + size,
      abortController,
      buffer,
      bytesDownloaded: 0,
      waiters: [],
      done: false,
    };
    const externalAbortSignal = this.#abortSignal;
    if (externalAbortSignal != undefined) {
      const externalAbortHandler = () => {
        abortController.abort();
      };
      state.externalAbortSignal = externalAbortSignal;
      state.externalAbortHandler = externalAbortHandler;
      if (externalAbortSignal.aborted) {
        abortController.abort();
      } else {
        externalAbortSignal.addEventListener("abort", externalAbortHandler, { once: true });
      }
    }

    const end = offset + size - 1n;
    const rangeMode = offset > 0n || offset + size < this.#fileSize ? "partial" : "full";
    const refreshUrl =
      this.#refreshUrl != undefined
        ? async (failedUrl: string, signal: AbortSignal) =>
            await this.#refreshUrlSingleFlight(failedUrl, signal)
        : undefined;
    void runFetch({
      getUrl: () => this.#url,
      refreshUrl,
      offset,
      end,
      fileSize: this.#fileSize,
      sizeNum,
      rangeMode,
      contentRangeValidation: this.#contentRangeValidation,
      signal: abortController.signal,
      state,
      onComplete: () => {
        if (this.#active !== state) {
          this.#cacheCompletedWindow(state);
        }
      },
      onFailure: () => {
        if (this.#active === state) {
          this.#active = undefined;
        }
      },
    });
    return state;
  }

  async #refreshUrlSingleFlight(failedUrl: string, signal: AbortSignal): Promise<string> {
    if (this.#refreshUrl == undefined) {
      throw new Error("URL refresh callback is not configured");
    }
    if (isAborted(this.#abortSignal) || isAborted(signal)) {
      throw abortError();
    }
    // Another concurrent Range request already refreshed the URL.
    if (this.#url !== failedUrl) {
      return this.#url;
    }

    let entry = this.#activeRefresh;
    if (entry == undefined) {
      const generation = ++this.#refreshGeneration;
      const refresher = this.#refreshUrl;
      const refreshAbortController = new AbortController();
      const externalAbortSignal = this.#abortSignal;
      let onExternalAbort: (() => void) | undefined;
      if (externalAbortSignal != undefined) {
        onExternalAbort = () => {
          refreshAbortController.abort();
        };
        if (externalAbortSignal.aborted) {
          refreshAbortController.abort();
        } else {
          externalAbortSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
      }

      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timeoutId != undefined) {
          clearTimeout(timeoutId);
          timeoutId = undefined;
        }
        if (externalAbortSignal != undefined && onExternalAbort != undefined) {
          externalAbortSignal.removeEventListener("abort", onExternalAbort);
          onExternalAbort = undefined;
        }
      };

      const nextEntry: ActiveUrlRefresh = {
        generation,
        failedUrl,
        abortController: refreshAbortController,
        promise: Promise.resolve(""),
        waiters: 0,
        settled: false,
        cleanup,
      };

      const rawRefreshPromise = (async () => {
        const nextUrl = await refresher(refreshAbortController.signal);
        if (isAborted(this.#abortSignal) || isAborted(refreshAbortController.signal)) {
          throw abortError();
        }
        if (typeof nextUrl !== "string" || nextUrl.trim().length === 0) {
          throw new Error("URL refresh returned an empty URL");
        }
        // Ignore late completion if this attempt was abandoned (all waiters aborted) or timed out.
        if (generation !== this.#refreshGeneration) {
          throw new Error("URL refresh was superseded");
        }
        if (this.#url === failedUrl) {
          this.#url = nextUrl;
        }
        return this.#url;
      })();
      rawRefreshPromise.catch(() => {});

      const racers: Array<Promise<string>> = [rawRefreshPromise];
      if (this.#refreshUrlTimeoutMs > 0) {
        racers.push(
          new Promise<string>((_resolve, reject) => {
            timeoutId = setTimeout(() => {
              cleanup();
              if (this.#activeRefresh === nextEntry) {
                this.#refreshGeneration++;
                this.#activeRefresh = undefined;
              }
              refreshAbortController.abort();
              reject(new Error(`URL refresh timed out after ${this.#refreshUrlTimeoutMs}ms`));
            }, this.#refreshUrlTimeoutMs);
          }),
        );
      }

      const boundedPromise = race(racers).finally(() => {
        nextEntry.settled = true;
        cleanup();
        if (this.#activeRefresh === nextEntry) {
          this.#activeRefresh = undefined;
        }
      });
      // Prevent unhandled rejection noise if every waiting caller already aborted.
      boundedPromise.catch(() => {});

      nextEntry.promise = boundedPromise;
      this.#activeRefresh = nextEntry;
      entry = nextEntry;
    }

    entry.waiters++;
    let released = false;
    const releaseWaiter = () => {
      if (released) {
        return;
      }
      released = true;
      entry.waiters--;
      if (entry.waiters === 0 && !entry.settled && this.#activeRefresh === entry) {
        entry.cleanup();
        this.#refreshGeneration++;
        this.#activeRefresh = undefined;
        entry.abortController.abort();
      }
    };
    const onSignalAbort = () => {
      releaseWaiter();
    };
    if (isAborted(signal)) {
      releaseWaiter();
      throw abortError();
    }
    signal.addEventListener("abort", onSignalAbort, { once: true });
    try {
      return await raceWithAbort(entry.promise, signal);
    } finally {
      signal.removeEventListener("abort", onSignalAbort);
      releaseWaiter();
    }
  }
}

function notifyWaiters(state: ActiveFetch): void {
  const remaining: ActiveFetch["waiters"] = [];
  for (const w of state.waiters) {
    if (state.error != undefined) {
      w.reject(state.error);
    } else if (state.done || state.bytesDownloaded >= w.needed) {
      w.resolve();
    } else {
      remaining.push(w);
    }
  }
  state.waiters = remaining;
}

function asError(value: unknown): Error | DOMException {
  if (value instanceof Error || value instanceof DOMException) {
    return value;
  }
  if (typeof value === "string") {
    return new Error(value);
  }
  try {
    return new Error(JSON.stringify(value));
  } catch {
    return new Error("Unknown error");
  }
}

function abortError(): DOMException {
  return new DOMException("signal is aborted without reason", "AbortError");
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (isAborted(signal)) {
    throw abortError();
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<T>((_resolve, reject) => {
    onAbort = () => {
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await race([promise, abortPromise]);
  } finally {
    if (onAbort != undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

const CONTENT_RANGE_PATTERN = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i;

/**
 * Validates `Content-Range: bytes <start>-<end>/<total>` on HTTP 206 responses.
 * In `"strict"` mode (used by direct object-storage playback, which relies on
 * `Access-Control-Expose-Headers: Content-Range` on the storage proxy/bucket), the header MUST
 * be present and MUST carry an exact numeric `<total>` matching `expectedFileSize`.
 */
function validateContentRange(args: {
  header: string | undefined;
  expectedStart: bigint;
  expectedEnd: bigint;
  expectedFileSize: bigint;
  validationMode: "strict" | "if-present";
  url: string;
}): void {
  const { header, expectedStart, expectedEnd, expectedFileSize, validationMode, url } = args;
  if (header == undefined) {
    if (validationMode === "strict") {
      throw new Error(
        `Range ${expectedStart}-${expectedEnd} on ${url} missing Content-Range header (requires Access-Control-Expose-Headers: Content-Range)`,
      );
    }
    return;
  }
  const match = CONTENT_RANGE_PATTERN.exec(header.trim());
  if (!match) {
    throw new Error(
      `Range ${expectedStart}-${expectedEnd} on ${url} returned malformed Content-Range: ${header}`,
    );
  }
  const actualStart = BigInt(match[1]!);
  const actualEnd = BigInt(match[2]!);
  const totalPart = match[3]!;
  if (actualStart !== expectedStart || actualEnd !== expectedEnd) {
    throw new Error(
      `Range ${expectedStart}-${expectedEnd} on ${url} returned mismatched Content-Range: ${header}`,
    );
  }
  if (totalPart === "*") {
    if (validationMode === "strict") {
      throw new Error(
        `Range ${expectedStart}-${expectedEnd} on ${url} returned wildcard Content-Range total "*", expected ${expectedFileSize}`,
      );
    }
    return;
  }
  if (BigInt(totalPart) !== expectedFileSize) {
    throw new Error(
      `Range ${expectedStart}-${expectedEnd} on ${url} returned Content-Range total ${totalPart}, expected ${expectedFileSize}`,
    );
  }
}

type RunFetchArgs = {
  getUrl: () => string;
  refreshUrl?: (failedUrl: string, signal: AbortSignal) => Promise<string>;
  offset: bigint;
  end: bigint;
  fileSize: bigint;
  sizeNum: number;
  rangeMode: "partial" | "full";
  contentRangeValidation: "strict" | "if-present";
  signal: AbortSignal;
  state: ActiveFetch;
  onComplete: () => void;
  onFailure: () => void;
};

function cancelBodyBestEffort(body: Response["body"] | undefined): void {
  if (body != undefined && typeof body.cancel === "function") {
    void body.cancel().catch(() => {});
  }
}

function cancelReaderBestEffort(reader: ReadableStreamDefaultReader<Uint8Array> | undefined): void {
  if (reader != undefined && typeof reader.cancel === "function") {
    void reader.cancel().catch(() => {});
  }
}

function cleanupExternalAbortListener(state: ActiveFetch): void {
  if (state.externalAbortSignal != undefined && state.externalAbortHandler != undefined) {
    state.externalAbortSignal.removeEventListener("abort", state.externalAbortHandler);
    state.externalAbortHandler = undefined;
  }
}

async function runFetch({
  getUrl,
  refreshUrl,
  offset,
  end,
  fileSize,
  sizeNum,
  rangeMode,
  contentRangeValidation,
  signal,
  state,
  onComplete,
  onFailure,
}: RunFetchArgs): Promise<void> {
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const onFetchAbort = () => {
    cleanupExternalAbortListener(state);
    if (state.error == undefined && !state.done) {
      state.error = abortError();
      onFailure();
      notifyWaiters(state);
    }
    cancelReaderBestEffort(activeReader);
  };
  if (isAborted(signal)) {
    onFetchAbort();
    return;
  }
  signal.addEventListener("abort", onFetchAbort, { once: true });

  try {
    let url = getUrl();
    let resp: Response | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      url = getUrl();
      const response = await fetch(url, {
        headers: { range: `bytes=${offset}-${end}` },
        signal,
      });
      if (isAborted(signal)) {
        cancelBodyBestEffort(response.body);
        throw abortError();
      }
      if (
        attempt === 0 &&
        (response.status === 401 || response.status === 403) &&
        refreshUrl != undefined
      ) {
        cancelBodyBestEffort(response.body);
        if (isAborted(signal)) {
          throw abortError();
        }
        await refreshUrl(url, signal);
        if (isAborted(signal)) {
          throw abortError();
        }
        continue;
      }
      resp = response;
      break;
    }

    if (resp == undefined) {
      throw new Error(`Range ${offset}-${end} on ${url} did not produce a response`);
    }
    if (!resp.ok && resp.status !== 206) {
      cancelBodyBestEffort(resp.body);
      throw new Error(`Range ${offset}-${end} on ${url} failed: ${resp.status} ${resp.statusText}`);
    }
    if (rangeMode === "partial" && resp.status !== 206) {
      cancelBodyBestEffort(resp.body);
      throw new Error(
        `Range ${offset}-${end} on ${url} expected HTTP 206 Partial Content, got ${resp.status}`,
      );
    }
    if (resp.status === 206) {
      const headers = resp.headers as Partial<Headers> | undefined;
      const contentRangeHeader =
        typeof headers?.get === "function"
          ? (headers.get("content-range") ?? undefined)
          : undefined;
      try {
        validateContentRange({
          header: contentRangeHeader,
          expectedStart: offset,
          expectedEnd: end,
          expectedFileSize: fileSize,
          validationMode: contentRangeValidation,
          url,
        });
      } catch (err) {
        cancelBodyBestEffort(resp.body);
        throw err;
      }
    }
    const body = resp.body;
    if (body == undefined) {
      // Some environments don't expose a body stream; fall back to
      // arrayBuffer(). Bytes still arrive all-at-once, but at least the
      // call doesn't hang.
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (isAborted(signal) || state.error != undefined) {
        throw abortError();
      }
      if (buf.byteLength !== sizeNum) {
        throw new Error(
          `Range ${offset}-${end} returned ${buf.byteLength} bytes, expected ${sizeNum}`,
        );
      }
      state.buffer.set(buf, 0);
      state.bytesDownloaded = sizeNum;
      state.done = true;
      onComplete();
      notifyWaiters(state);
      return;
    }
    const reader = body.getReader();
    activeReader = reader;
    for (;;) {
      const { value, done } = await reader.read();
      if (isAborted(signal) || state.error != undefined) {
        cancelReaderBestEffort(reader);
        throw abortError();
      }
      if (done) {
        break;
      }
      if (state.bytesDownloaded + value.byteLength > sizeNum) {
        cancelReaderBestEffort(reader);
        throw new Error(
          `Range ${offset}-${end} returned more bytes than requested (got ${
            state.bytesDownloaded + value.byteLength
          }, expected ≤${sizeNum})`,
        );
      }
      state.buffer.set(value, state.bytesDownloaded);
      state.bytesDownloaded += value.byteLength;
      notifyWaiters(state);
    }
    if (state.bytesDownloaded !== sizeNum) {
      throw new Error(
        `Range ${offset}-${end} truncated: got ${state.bytesDownloaded}, expected ${sizeNum}`,
      );
    }
    state.done = true;
    onComplete();
    notifyWaiters(state);
  } catch (err) {
    state.error ??= err;
    onFailure();
    notifyWaiters(state);
  } finally {
    activeReader = undefined;
    signal.removeEventListener("abort", onFetchAbort);
    cleanupExternalAbortListener(state);
  }
}
