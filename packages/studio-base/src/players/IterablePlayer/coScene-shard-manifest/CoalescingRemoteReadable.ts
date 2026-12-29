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
//   read(offset, size, options?) —
//     - ready active hit (#active covers [offset, offset+size] and those bytes are already
//       downloaded): resolve immediately with a slice.
//     - completed-window LRU hit (when maxCachedBytes > 0 and a cached completed window covers
//       [offset, offset+size]): promote to MRU and resolve immediately without waiting on an
//       unfinished #active window.
//     - in-flight active hit (#active covers [offset, offset+size] and is still streaming):
//       wait until the requested prefix arrives (or options.abortSignal fires), then resolve.
//     - cache miss: move a completed #active window into the bounded LRU (when enabled); abort
//       an unwaited in-flight #active window; if #active still has active waiters, mark it as
//       superseded so it stays alive only until its remaining waiters resolve/abort, then abort
//       immediately. Start a new range request sized by exact ranges (setExactReadRanges) or
//       max(size, effectiveReadAhead) clamped to file end, options.readAheadEndOffset, and any
//       already-cached LRU windows ahead of the required bytes; resolve as soon as `size` bytes
//       arrive, and continue streaming the rest of the window in the background.
//
// Memory cost is bounded by the active window (max(size, readAheadBytes)) plus maxCachedBytes
// (default 0) plus any temporarily superseded fetches still serving active waiters.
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
  promoteSlot?: () => void;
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
const DEFAULT_PREFETCH_MIN_WINDOW_BYTES = 64 * 1024; // 64 KiB
const DEFAULT_MAX_CONCURRENT_PER_ORIGIN = 6;
const MAX_PREFETCH_CONCURRENT_PER_ORIGIN = 4;
const DEFAULT_SLOW_THROUGHPUT_BYTES_PER_SEC = 512 * 1024; // 512 KiB/s
const THROUGHPUT_MIN_SAMPLE_BYTES = 64 * 1024; // 64 KiB
const THROUGHPUT_MIN_SAMPLE_MS = 100;

type SlotPriority = "demand" | "prefetch";

export type GrantedSlot = {
  release: () => void;
  promoteToDemand: () => void;
};

export type SlotAcquisition = {
  promise: Promise<GrantedSlot>;
  promoteToDemand: () => void;
};

type QueuedSlotWaiter = {
  priority: SlotPriority;
  resolve: (slot: GrantedSlot) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
};

class OriginConcurrencyLimiter {
  readonly #maxConcurrent: number;
  readonly #maxPrefetchConcurrent: number;
  #activeTotal = 0;
  #activePrefetch = 0;
  #demandQueue: QueuedSlotWaiter[] = [];
  #prefetchQueue: QueuedSlotWaiter[] = [];

  public constructor(
    maxConcurrent = DEFAULT_MAX_CONCURRENT_PER_ORIGIN,
    maxPrefetchConcurrent = MAX_PREFETCH_CONCURRENT_PER_ORIGIN,
  ) {
    this.#maxConcurrent = maxConcurrent;
    this.#maxPrefetchConcurrent = Math.min(maxConcurrent, maxPrefetchConcurrent);
  }

  public tryAcquireSync(priority: SlotPriority): GrantedSlot | undefined {
    if (priority === "demand") {
      if (this.#activeTotal < this.#maxConcurrent) {
        return this.#grantSlot("demand");
      }
      return undefined;
    }
    if (
      this.#demandQueue.length === 0 &&
      this.#activeTotal < this.#maxConcurrent &&
      this.#activePrefetch < this.#maxPrefetchConcurrent
    ) {
      return this.#grantSlot("prefetch");
    }
    return undefined;
  }

  public acquireHandle(priority: SlotPriority, signal?: AbortSignal): SlotAcquisition {
    if (isAborted(signal)) {
      return {
        promise: Promise.reject(abortError()),
        promoteToDemand: () => {},
      };
    }
    const syncSlot = this.tryAcquireSync(priority);
    if (syncSlot != undefined) {
      return {
        promise: Promise.resolve(syncSlot),
        promoteToDemand: () => {
          syncSlot.promoteToDemand();
        },
      };
    }

    let settled = false;
    let grantedSlot: GrantedSlot | undefined;
    let waiterRef: QueuedSlotWaiter | undefined;

    const promise = new Promise<GrantedSlot>((resolve, reject) => {
      const queue = priority === "demand" ? this.#demandQueue : this.#prefetchQueue;
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (signal != undefined && onAbort != undefined) {
          signal.removeEventListener("abort", onAbort);
          onAbort = undefined;
        }
      };
      const waiter: QueuedSlotWaiter = {
        priority,
        resolve: (slot) => {
          settled = true;
          grantedSlot = slot;
          cleanup();
          resolve(slot);
        },
        reject: (err) => {
          settled = true;
          cleanup();
          reject(asError(err));
        },
        cleanup,
      };
      waiterRef = waiter;
      if (signal != undefined) {
        onAbort = () => {
          const activeQueue =
            waiter.priority === "demand" ? this.#demandQueue : this.#prefetchQueue;
          const idx = activeQueue.indexOf(waiter);
          if (idx >= 0) {
            activeQueue.splice(idx, 1);
          }
          waiter.reject(abortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      queue.push(waiter);
    });

    const promoteToDemand = () => {
      if (grantedSlot != undefined) {
        grantedSlot.promoteToDemand();
        return;
      }
      if (settled || waiterRef == undefined || waiterRef.priority === "demand") {
        return;
      }
      const idx = this.#prefetchQueue.indexOf(waiterRef);
      if (idx >= 0) {
        this.#prefetchQueue.splice(idx, 1);
        waiterRef.priority = "demand";
        this.#demandQueue.push(waiterRef);
        this.#drainQueues();
      }
    };

    return { promise, promoteToDemand };
  }

  public async acquire(priority: SlotPriority, signal?: AbortSignal): Promise<GrantedSlot> {
    return await this.acquireHandle(priority, signal).promise;
  }

  #grantSlot(initialPriority: SlotPriority): GrantedSlot {
    this.#activeTotal++;
    let currentPriority = initialPriority;
    if (currentPriority === "prefetch") {
      this.#activePrefetch++;
    }
    let released = false;
    return {
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.#activeTotal--;
        if (currentPriority === "prefetch") {
          this.#activePrefetch--;
        }
        this.#drainQueues();
      },
      promoteToDemand: () => {
        if (released || currentPriority === "demand") {
          return;
        }
        currentPriority = "demand";
        this.#activePrefetch--;
        this.#drainQueues();
      },
    };
  }

  #drainQueues(): void {
    while (this.#activeTotal < this.#maxConcurrent) {
      if (this.#demandQueue.length > 0) {
        const next = this.#demandQueue.shift()!;
        next.resolve(this.#grantSlot("demand"));
        continue;
      }
      if (this.#prefetchQueue.length > 0 && this.#activePrefetch < this.#maxPrefetchConcurrent) {
        const next = this.#prefetchQueue.shift()!;
        next.resolve(this.#grantSlot("prefetch"));
        continue;
      }
      break;
    }
  }
}

const originLimiters = new Map<string, OriginConcurrencyLimiter>();

function getOriginKey(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "default";
  }
}

export function getOriginConcurrencyLimiter(url: string): OriginConcurrencyLimiter {
  const key = getOriginKey(url);
  let limiter = originLimiters.get(key);
  if (!limiter) {
    limiter = new OriginConcurrencyLimiter();
    originLimiters.set(key, limiter);
  }
  return limiter;
}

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
   * Optional upper bound on read-ahead bytes for this cache miss (never increases beyond the
   * configured read-ahead window; e.g. `0` for exact-size reverse backfill reads).
   */
  maxReadAheadBytes?: number;
  /**
   * Optional exclusive file byte offset beyond which forward read-ahead should not extend
   * (e.g. the end of the last chunk+MessageIndex overlapping a bounded range read). Never
   * shrinks a fetch below the caller's requested `[offset, offset + size)`.
   */
  readAheadEndOffset?: bigint;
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
  /**
   * Enables double-buffered pipelined next-window prefetch when sequential reads pass 50% of the
   * active streaming window. Defaults to `false` to avoid duplicate worker Range buffers and
   * over-fetching on 16 GB Windows iGPU machines.
   */
  enablePipelinedPrefetch?: boolean;
  /**
   * Minimum active streaming window byte size required before triggering pipelined prefetch
   * (avoids speculative fetches on tiny init probes). Defaults to 64 KiB.
   */
  prefetchMinWindowBytes?: number;
  /**
   * Body transfer throughput threshold (bytes/sec, excluding RTT) below which this readable is
   * treated as bandwidth-starved: speculative multi-MiB read-ahead is clamped to exact requested
   * chunk reads and background pipelined prefetch is disabled so a throttled shard does not hold
   * long-running Range streams or waste bandwidth on stale data. Defaults to 512 KiB/s (`0`
   * disables adaptive slow-link clamping).
   */
  slowThroughputBytesPerSec?: number;
};

export class CoalescingRemoteReadable implements McapTypes.IReadable<CoalescingReadOptions> {
  #url: string;
  #readAhead: bigint;
  #fileSize: bigint;
  #abortSignal?: AbortSignal;
  #temporaryAbortSignal?: AbortSignal;
  #refreshUrl?: (signal: AbortSignal) => Promise<string>;
  #refreshUrlTimeoutMs: number;
  #contentRangeValidation: "strict" | "if-present";
  #maxCachedBytes: number;
  #enablePipelinedPrefetch: boolean;
  #prefetchMinWindowBytes: number;
  #slowThroughputBytesPerSec: number;
  #observedBytesPerSec?: number;
  #cachedBytes = 0;
  #completedWindows: CompletedWindow[] = [];
  #exactReadRanges: ExactByteRange[] = [];
  #refreshGeneration = 0;
  #activeRefresh?: ActiveUrlRefresh;
  #active?: ActiveFetch;
  #activeSequentialHits = 0;
  #prefetch?: ActiveFetch;
  #supersededFetches = new Set<ActiveFetch>();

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
    this.#enablePipelinedPrefetch = options?.enablePipelinedPrefetch ?? false;
    this.#prefetchMinWindowBytes =
      options?.prefetchMinWindowBytes != undefined &&
      Number.isFinite(options.prefetchMinWindowBytes)
        ? Math.max(1, Math.floor(options.prefetchMinWindowBytes))
        : DEFAULT_PREFETCH_MIN_WINDOW_BYTES;
    this.#slowThroughputBytesPerSec =
      options?.slowThroughputBytesPerSec != undefined &&
      Number.isFinite(options.slowThroughputBytesPerSec)
        ? Math.max(0, Math.floor(options.slowThroughputBytesPerSec))
        : DEFAULT_SLOW_THROUGHPUT_BYTES_PER_SEC;
  }

  public isSlowLink(): boolean {
    return (
      this.#slowThroughputBytesPerSec > 0 &&
      this.#observedBytesPerSec != undefined &&
      this.#observedBytesPerSec < this.#slowThroughputBytesPerSec
    );
  }

  #recordThroughputSample(bytesPerSec: number): void {
    if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
      return;
    }
    this.#observedBytesPerSec =
      this.#observedBytesPerSec == undefined
        ? bytesPerSec
        : this.#observedBytesPerSec * 0.5 + bytesPerSec * 0.5;
  }

  /**
   * Attaches or clears a temporary abort signal (e.g. during lazy `McapIndexedReader.Initialize()`
   * where the caller cannot pass per-read `CoalescingReadOptions`). Clearing it keeps the readable
   * persistent across future seeks and iterators.
   */
  public setTemporaryAbortSignal(signal: AbortSignal | undefined): void {
    this.#temporaryAbortSignal = signal;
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
    this.#activeSequentialHits = 0;
    this.#abortPrefetch();
    const active = this.#active;
    if (active?.waiters.length === 0) {
      if (!active.done) {
        active.abortController.abort();
      }
      this.#active = undefined;
    }
    for (const superseded of Array.from(this.#supersededFetches)) {
      this.#supersededFetches.delete(superseded);
      if (!superseded.done) {
        superseded.abortController.abort();
      }
    }
  }

  #abortPrefetch(): void {
    const prefetch = this.#prefetch;
    if (prefetch == undefined) {
      return;
    }
    this.#prefetch = undefined;
    if (!prefetch.done && prefetch.waiters.length === 0) {
      prefetch.abortController.abort();
    }
  }

  #maybeStartPrefetch(
    active: ActiveFetch,
    neededBytes: number,
    fileSize: bigint,
    options: CoalescingReadOptions | undefined,
  ): void {
    if (
      !this.#enablePipelinedPrefetch ||
      this.isSlowLink() ||
      this.#readAhead <= 0n ||
      options?.maxReadAheadBytes === 0 ||
      options?.readAheadEndOffset != undefined ||
      active.buffer.byteLength < this.#prefetchMinWindowBytes ||
      this.#activeSequentialHits < 2 ||
      neededBytes < active.buffer.byteLength / 2 ||
      active.end >= fileSize ||
      isAborted(this.#abortSignal) ||
      isAborted(this.#temporaryAbortSignal)
    ) {
      return;
    }

    const nextOffset = active.end;
    if (
      this.#prefetch != undefined &&
      this.#prefetch.error == undefined &&
      !this.#prefetch.abortController.signal.aborted &&
      this.#prefetch.offset === nextOffset
    ) {
      return;
    }

    // Do not prefetch if the next byte is already covered by LRU or is an exact-only index range.
    if (
      this.#findCompletedWindow(nextOffset, 1n) != undefined ||
      this.#findExactReadRange(nextOffset, 1n) != undefined
    ) {
      return;
    }

    const { fetchOffset, fetchSize } = this.#computeFetchRange(nextOffset, 1n, fileSize, undefined);
    if (fetchSize <= 0n || fetchOffset !== nextOffset) {
      return;
    }

    this.#abortPrefetch();
    this.#prefetch = this.#startStreamingFetch(fetchOffset, fetchSize, "prefetch");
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
    const readAbortSignal = options?.abortSignal ?? this.#temporaryAbortSignal;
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

    // 1. Ready hit in #active (already downloaded — instant, zero wait).
    // Never reuse a failed or aborted window so retries at the same offset trigger a fresh fetch.
    const active = this.#active;
    const activeCovers =
      active != undefined &&
      active.error == undefined &&
      !active.abortController.signal.aborted &&
      offset >= active.offset &&
      offset + size <= active.end;
    if (activeCovers) {
      const localStart = Number(offset - active.offset);
      const neededBytes = localStart + Number(size);
      if (active.done || active.bytesDownloaded >= neededBytes) {
        this.#activeSequentialHits++;
        this.#maybeStartPrefetch(active, neededBytes, fileSize, options);
        return active.buffer.subarray(localStart, neededBytes);
      }
    }

    // 2. Instant hit in completed-window LRU before waiting on an unfinished #active window.
    const cached = this.#findCompletedWindow(offset, size);
    if (cached != undefined) {
      const localStart = Number(offset - cached.offset);
      return cached.buffer.subarray(localStart, localStart + Number(size));
    }

    // 3. Fall back to waiting on an unfinished #active window covering [offset, offset + size).
    if (activeCovers) {
      const localStart = Number(offset - active.offset);
      const neededBytes = localStart + Number(size);
      this.#activeSequentialHits++;
      this.#maybeStartPrefetch(active, neededBytes, fileSize, options);
      await this.#waitForFetchBytes(active, neededBytes, readAbortSignal);
      if (isAborted(this.#abortSignal) || isAborted(readAbortSignal)) {
        throw abortError();
      }
      return active.buffer.subarray(localStart, neededBytes);
    }

    // 4. Promote an in-flight or completed pipelined #prefetch window if it covers this read!
    const prefetch = this.#prefetch;
    const prefetchCovers =
      prefetch != undefined &&
      prefetch.error == undefined &&
      !prefetch.abortController.signal.aborted &&
      offset >= prefetch.offset &&
      offset + size <= prefetch.end;
    if (prefetchCovers) {
      if (active != undefined) {
        if (active.done && active.error == undefined && !active.abortController.signal.aborted) {
          this.#cacheCompletedWindow(active);
        } else if (!active.done) {
          if (active.waiters.length === 0) {
            active.abortController.abort();
          } else {
            this.#supersededFetches.add(active);
          }
        }
      }
      this.#prefetch = undefined;
      this.#active = prefetch;
      this.#activeSequentialHits = 1;
      // Promote any queued or active prefetch concurrency slot to demand priority immediately so
      // 5+ cameras never stall behind MAX_PREFETCH_CONCURRENT_PER_ORIGIN while demand slots are free.
      prefetch.promoteSlot?.();
      const localStart = Number(offset - prefetch.offset);
      const neededBytes = localStart + Number(size);
      if (!prefetch.done && prefetch.bytesDownloaded < neededBytes) {
        await this.#waitForFetchBytes(prefetch, neededBytes, readAbortSignal);
        if (isAborted(this.#abortSignal) || isAborted(readAbortSignal)) {
          throw abortError();
        }
      }
      return prefetch.buffer.subarray(localStart, neededBytes);
    }

    // Miss: cancel any unwaited speculative prefetch immediately so cold seeks never contend with
    // stale background downloads (retaining a completed prefetch window in LRU if enabled).
    if (prefetch != undefined) {
      if (
        prefetch.done &&
        prefetch.error == undefined &&
        !prefetch.abortController.signal.aborted
      ) {
        this.#cacheCompletedWindow(prefetch);
        this.#prefetch = undefined;
      } else {
        this.#abortPrefetch();
      }
    }

    // Retain a completed previous active window in the bounded LRU cache when enabled; if the
    // previous fetch is only filling read-ahead in the background with no waiters, abort it
    // immediately; if another read() is actively waiting on it, mark it superseded so it stays
    // alive only until its remaining waiters settle and then aborts.
    if (active != undefined) {
      if (active.done && active.error == undefined && !active.abortController.signal.aborted) {
        this.#cacheCompletedWindow(active);
      } else if (!active.done) {
        if (active.waiters.length === 0) {
          active.abortController.abort();
          if (this.#active === active) {
            this.#active = undefined;
          }
        } else {
          this.#supersededFetches.add(active);
        }
      }
    }

    const { fetchOffset, fetchSize } = this.#computeFetchRange(offset, size, fileSize, options);

    const next = this.#startStreamingFetch(fetchOffset, fetchSize, "demand");
    this.#active = next;
    this.#activeSequentialHits = 1;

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

  #isExactReadRange(offset: bigint, end: bigint): boolean {
    const size = end - offset;
    return size > 0n && this.#findExactReadRange(offset, size) != undefined;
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

    let effectiveReadAhead = this.isSlowLink() ? 0n : this.#readAhead;
    if (options?.maxReadAheadBytes != undefined && Number.isFinite(options.maxReadAheadBytes)) {
      const cap = BigInt(Math.max(0, Math.floor(options.maxReadAheadBytes)));
      if (cap < effectiveReadAhead) {
        effectiveReadAhead = cap;
      }
    }

    const requiredEnd = offset + size;
    const requested = size > effectiveReadAhead ? size : effectiveReadAhead;
    let desiredEnd = offset + requested;
    if (desiredEnd > fileSize) {
      desiredEnd = fileSize;
    }

    // Clamp forward read-ahead to the caller's bounded range end (never below requiredEnd).
    if (options?.readAheadEndOffset != undefined && options.readAheadEndOffset < desiredEnd) {
      desiredEnd =
        options.readAheadEndOffset > requiredEnd ? options.readAheadEndOffset : requiredEnd;
    }

    // Clamp forward read-ahead before any already-cached non-index window starting inside
    // [requiredEnd, desiredEnd) so lookbacks/seeks never re-download cached chunks.
    if (desiredEnd > requiredEnd && this.#completedWindows.length > 0) {
      for (const win of this.#completedWindows) {
        if (
          win.offset >= requiredEnd &&
          win.offset < desiredEnd &&
          !this.#isExactReadRange(win.offset, win.end)
        ) {
          desiredEnd = win.offset;
        }
      }

      // Trim any trailing suffix of [requiredEnd, desiredEnd) already present in the completed
      // window LRU (such as a chunk's trailing MessageIndex right before a cached chunk).
      let trimmed = true;
      while (trimmed && desiredEnd > requiredEnd) {
        trimmed = false;
        for (const win of this.#completedWindows) {
          if (win.offset < desiredEnd && win.end >= desiredEnd) {
            const nextEnd = win.offset > requiredEnd ? win.offset : requiredEnd;
            if (nextEnd < desiredEnd) {
              desiredEnd = nextEnd;
              trimmed = true;
            }
          }
        }
      }
    }

    return { fetchOffset: offset, fetchSize: desiredEnd - offset };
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
            this.#supersededFetches.delete(state);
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

  #startStreamingFetch(offset: bigint, size: bigint, priority: SlotPriority): ActiveFetch {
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
      priority,
      signal: abortController.signal,
      state,
      onWaitersChanged: () => {
        if (this.#supersededFetches.has(state) && !state.done && state.waiters.length === 0) {
          this.#supersededFetches.delete(state);
          state.abortController.abort();
        }
      },
      onComplete: () => {
        this.#supersededFetches.delete(state);
        if (this.#active !== state && this.#prefetch !== state) {
          this.#cacheCompletedWindow(state);
        }
      },
      onFailure: () => {
        this.#supersededFetches.delete(state);
        if (this.#active === state) {
          this.#active = undefined;
        }
        if (this.#prefetch === state) {
          this.#prefetch = undefined;
        }
      },
      onThroughputSample: (bytesPerSec: number) => {
        this.#recordThroughputSample(bytesPerSec);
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
  priority: SlotPriority;
  signal: AbortSignal;
  state: ActiveFetch;
  onWaitersChanged: () => void;
  onComplete: () => void;
  onFailure: () => void;
  onThroughputSample: (bytesPerSec: number) => void;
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
  priority,
  signal,
  state,
  onWaitersChanged,
  onComplete,
  onFailure,
  onThroughputSample,
}: RunFetchArgs): Promise<void> {
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let grantedSlot: GrantedSlot | undefined;
  const onFetchAbort = () => {
    cleanupExternalAbortListener(state);
    if (state.error == undefined && !state.done) {
      state.error = abortError();
      onFailure();
      notifyWaiters(state);
    }
    cancelReaderBestEffort(activeReader);
    grantedSlot?.release();
    grantedSlot = undefined;
  };
  if (isAborted(signal)) {
    onFetchAbort();
    return;
  }
  signal.addEventListener("abort", onFetchAbort, { once: true });

  try {
    const limiter = getOriginConcurrencyLimiter(getUrl());
    // Acquire synchronously when a slot is available so demand reads issue fetch() immediately
    // with zero extra microtask hop.
    const syncSlot = limiter.tryAcquireSync(priority);
    if (syncSlot != undefined) {
      grantedSlot = syncSlot;
      state.promoteSlot = () => {
        syncSlot.promoteToDemand();
      };
    } else {
      const acquisition = limiter.acquireHandle(priority, signal);
      state.promoteSlot = acquisition.promoteToDemand;
      grantedSlot = await acquisition.promise;
    }
    if (isAborted(signal)) {
      throw abortError();
    }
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
    const headersReceivedMs = performance.now();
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
      const bodyElapsedMs = performance.now() - headersReceivedMs;
      if (buf.byteLength >= THROUGHPUT_MIN_SAMPLE_BYTES) {
        onThroughputSample((buf.byteLength * 1000) / Math.max(bodyElapsedMs, 1));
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
    let lastThroughputSampleBytes = 0;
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
      const isTransferComplete = state.bytesDownloaded === sizeNum;
      if (
        isTransferComplete ||
        state.bytesDownloaded - lastThroughputSampleBytes >= THROUGHPUT_MIN_SAMPLE_BYTES
      ) {
        const bodyElapsedMs = performance.now() - headersReceivedMs;
        if (
          state.bytesDownloaded >= THROUGHPUT_MIN_SAMPLE_BYTES &&
          (isTransferComplete || bodyElapsedMs >= THROUGHPUT_MIN_SAMPLE_MS)
        ) {
          onThroughputSample((state.bytesDownloaded * 1000) / Math.max(bodyElapsedMs, 1));
          lastThroughputSampleBytes = state.bytesDownloaded;
        }
      }
      if (state.bytesDownloaded === sizeNum) {
        // All requested bytes for this Range window have arrived; mark done and unbind external
        // abort listeners before waking waiters so an immediately-following miss caches this
        // window in the LRU instead of aborting it while awaiting the stream's trailing EOF tick.
        state.done = true;
        cleanupExternalAbortListener(state);
        onComplete();
        notifyWaiters(state);
        try {
          const trailing = await reader.read();
          if (!trailing.done) {
            cancelReaderBestEffort(reader);
          }
        } catch {
          // Best-effort EOF drain; the exact requested byte range is already complete.
        }
        return;
      }
      notifyWaiters(state);
      onWaitersChanged();
      if (isAborted(signal)) {
        return;
      }
    }
    throw new Error(
      `Range ${offset}-${end} truncated: got ${state.bytesDownloaded}, expected ${sizeNum}`,
    );
  } catch (err) {
    state.error ??= err;
    onFailure();
    notifyWaiters(state);
  } finally {
    activeReader = undefined;
    state.promoteSlot = undefined;
    grantedSlot?.release();
    grantedSlot = undefined;
    signal.removeEventListener("abort", onFetchAbort);
    cleanupExternalAbortListener(state);
  }
}
