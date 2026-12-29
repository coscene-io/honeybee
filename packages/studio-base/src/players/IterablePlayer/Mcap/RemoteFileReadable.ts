// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { McapTypes } from "@mcap/core";

import BrowserHttpReader from "@foxglove/studio-base/util/BrowserHttpReader";
import { FileReader } from "@foxglove/studio-base/util/CachedFilelike";

import type { McapIndexedReadOptions } from "./McapIndexedIterableSource";
import {
  type GrantedSlot,
  getOriginConcurrencyLimiter,
} from "../coScene-shard-manifest/CoalescingRemoteReadable";

const MAX_CACHE_ENTRIES = 2048;
export const DEFAULT_REMOTE_MCAP_CACHE_SIZE_BYTES = 48 * 1024 * 1024; // 48 MiB (lean worker Range LRU; CachingIterableSource caches decoded messages)
const DEFAULT_CACHE_SIZE_IN_BYTES = DEFAULT_REMOTE_MCAP_CACHE_SIZE_BYTES;
const DISPOSED_ERROR_MESSAGE = "The remote MCAP reader has been disposed";

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

export class RemoteRangeReadError extends Error {}
class RetryableRangeReadError extends RemoteRangeReadError {}

type CacheEntry = {
  start: number;
  end: number;
  data: Uint8Array;
};

type PendingRead = {
  start: number;
  end: number;
  isPrefetch: boolean;
  controller: AbortController;
  waiters: Set<(result: Uint8Array | Error) => void>;
  promoteSlot?: () => void;
};

export type RemoteFileReadableOptions = {
  fileReader?: FileReader;
  cacheSizeInBytes?: number;
};

/**
 * An exact-range HTTP reader for MCAP files with a bounded LRU cache and in-flight request
 * deduplication. Unlike CachedFilelike, it never launches background read-ahead streams after
 * satisfying a read.
 */
export class RemoteFileReadable implements McapTypes.IReadable<McapIndexedReadOptions> {
  readonly #url: string;
  readonly #fileReader: FileReader;
  readonly #cacheSizeInBytes: number;
  readonly #pendingReads = new Set<PendingRead>();
  readonly #cancelPendingOps = new Set<() => void>();
  #fileSize?: number;
  #openPromise?: Promise<void>;
  #cacheEntries: CacheEntry[] = [];
  #cachedBytes = 0;
  #disposed = false;

  public constructor(url: string, options: RemoteFileReadableOptions = {}) {
    this.#url = url;
    this.#fileReader = options.fileReader ?? new BrowserHttpReader(url);
    this.#cacheSizeInBytes = options.cacheSizeInBytes ?? DEFAULT_CACHE_SIZE_IN_BYTES;
    if (!Number.isSafeInteger(this.#cacheSizeInBytes) || this.#cacheSizeInBytes < 0) {
      throw new Error(`Invalid remote MCAP cache size: ${this.#cacheSizeInBytes}`);
    }
  }

  public async open(): Promise<void> {
    this.#throwIfDisposed();
    if (this.#fileSize != undefined) {
      return;
    }
    if (!this.#openPromise) {
      this.#openPromise = this.#openOnce().finally(() => {
        this.#openPromise = undefined;
      });
    }
    await this.#openPromise;
    this.#throwIfDisposed();
  }

  public async size(): Promise<bigint> {
    await this.open();
    return BigInt(this.#requireFileSize());
  }

  public async read(
    offset: bigint,
    size: bigint,
    options?: McapIndexedReadOptions,
  ): Promise<Uint8Array> {
    await this.open();
    const signal = options?.abortSignal;
    if (signal?.aborted === true) {
      throw new DOMException("MCAP range cancelled", "AbortError");
    }
    this.#throwIfDisposed();
    if (offset < 0n || size < 0n) {
      throw new Error(`Invalid remote MCAP read: offset ${offset}, size ${size}`);
    }
    if (offset + size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Read too large: offset ${offset}, size ${size}`);
    }
    const fileSize = this.#requireFileSize();
    if (offset + size > BigInt(fileSize)) {
      throw new Error(
        `Read past end of remote MCAP file: offset ${offset}, size ${size}, fileSize ${fileSize}`,
      );
    }
    if (size === 0n) {
      return new Uint8Array();
    }

    const numberOffset = Number(offset);
    const numberSize = Number(size);
    const cached = this.#getCached(numberOffset, numberSize);
    if (cached) {
      return cached;
    }

    const end = numberOffset + numberSize;
    const existing = this.#findPendingRead(numberOffset, end);
    if (existing == undefined) {
      // A demand cache miss outside any in-flight prefetch indicates a seek or jump; abort
      // stale unwaited prefetches immediately so urgent seeks are never starved.
      this.cancelPrefetches();
    } else if (existing.isPrefetch) {
      existing.isPrefetch = false;
      existing.promoteSlot?.();
    }
    const pending: PendingRead = existing ?? {
      start: numberOffset,
      end,
      isPrefetch: false,
      controller: new AbortController(),
      waiters: new Set(),
    };
    const result = new Promise<Uint8Array>((resolve, reject) => {
      const finish = (data: Uint8Array | Error) => {
        signal?.removeEventListener("abort", cancel);
        pending.waiters.delete(finish);
        if (data instanceof Error) {
          reject(data);
        } else {
          resolve(data.subarray(numberOffset - pending.start, end - pending.start));
        }
      };
      const cancel = () => {
        // A retry must not rejoin a stalled fetch. Existing consumers can still finish.
        this.#pendingReads.delete(pending);
        signal?.removeEventListener("abort", cancel);
        pending.waiters.delete(finish);
        reject(new DOMException("MCAP range cancelled", "AbortError"));
        if (pending.waiters.size === 0) {
          pending.controller.abort();
        }
      };
      pending.waiters.add(finish);
      signal?.addEventListener("abort", cancel, { once: true });
    });
    if (!existing) {
      this.#pendingReads.add(pending);
      void this.#loadRange(pending);
    }
    return await result;
  }

  /**
   * Speculatively prefetches an exact byte range into the LRU cache using a low-priority per-origin
   * concurrency slot so urgent demand reads and cold seeks are never starved. Transparently
   * deduplicates with demand `read()` calls and aborts immediately on seek or `dispose()`.
   */
  public prefetch(offset: bigint, size: bigint): void {
    if (this.#disposed || this.#fileSize == undefined || size <= 0n || offset < 0n) {
      return;
    }
    if (offset + size > BigInt(this.#fileSize) || offset + size > BigInt(Number.MAX_SAFE_INTEGER)) {
      return;
    }
    const numberOffset = Number(offset);
    const numberSize = Number(size);
    if (numberSize > this.#cacheSizeInBytes) {
      return;
    }
    const end = numberOffset + numberSize;
    if (this.#getCached(numberOffset, numberSize) != undefined) {
      return;
    }
    if (this.#findPendingRead(numberOffset, end) != undefined) {
      return;
    }
    const pending: PendingRead = {
      start: numberOffset,
      end,
      isPrefetch: true,
      controller: new AbortController(),
      waiters: new Set(),
    };
    this.#pendingReads.add(pending);
    void this.#loadRange(pending);
  }

  /** Immediately cancels any unwaited speculative prefetches (e.g. on seek). */
  public cancelPrefetches(): void {
    for (const pending of Array.from(this.#pendingReads)) {
      if (pending.isPrefetch && pending.waiters.size === 0) {
        this.#pendingReads.delete(pending);
        pending.controller.abort();
      }
    }
  }

  async #loadRange(pending: PendingRead): Promise<void> {
    let result: Uint8Array | Error;
    const limiter = getOriginConcurrencyLimiter(this.#url);
    const priority = pending.isPrefetch ? "prefetch" : "demand";
    let grantedSlot: GrantedSlot | undefined;
    try {
      const { start, end, controller } = pending;
      if (this.#isDisposed()) {
        throw new Error(DISPOSED_ERROR_MESSAGE);
      }
      if (isSignalAborted(controller.signal)) {
        throw new DOMException("MCAP range cancelled", "AbortError");
      }
      const syncSlot = limiter.tryAcquireSync(priority);
      if (syncSlot != undefined) {
        grantedSlot = syncSlot;
        pending.promoteSlot = () => {
          syncSlot.promoteToDemand();
        };
      } else {
        const acquisition = limiter.acquireHandle(priority, controller.signal);
        pending.promoteSlot = acquisition.promoteToDemand;
        grantedSlot = await acquisition.promise;
      }
      this.#throwIfDisposed();
      if (isSignalAborted(controller.signal)) {
        throw new DOMException("MCAP range cancelled", "AbortError");
      }
      result = await this.#fetchRange(start, end - start, controller.signal);
      this.#throwIfDisposed();
    } catch (error) {
      if (this.#isDisposed()) {
        result = new Error(DISPOSED_ERROR_MESSAGE);
      } else {
        result = error instanceof Error ? error : new Error(String(error));
      }
    } finally {
      pending.promoteSlot = undefined;
      grantedSlot?.release();
    }
    this.#pendingReads.delete(pending);
    for (const finish of pending.waiters) {
      finish(result);
    }
  }

  public dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    // Abort every pending read/prefetch (including those queued in the global per-origin limiter
    // before #fetchRangeOnce registers in #cancelPendingOps) so no limiter waiters or promises leak.
    for (const pending of Array.from(this.#pendingReads)) {
      pending.controller.abort();
    }
    for (const cancelOp of [...this.#cancelPendingOps]) {
      cancelOp();
    }
    this.#pendingReads.clear();
    this.#cacheEntries = [];
    this.#cachedBytes = 0;
  }

  async #openOnce(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const controller = new AbortController();
      const cancelOpen = () => {
        if (settled) {
          return;
        }
        settled = true;
        this.#cancelPendingOps.delete(cancelOpen);
        controller.abort();
        reject(new Error(DISPOSED_ERROR_MESSAGE));
      };
      this.#cancelPendingOps.add(cancelOpen);

      this.#fileReader
        .open(controller.signal)
        .then(({ size }) => {
          if (settled) {
            return;
          }
          settled = true;
          this.#cancelPendingOps.delete(cancelOpen);
          if (this.#disposed) {
            reject(new Error(DISPOSED_ERROR_MESSAGE));
            return;
          }
          if (!Number.isSafeInteger(size) || size < 0) {
            reject(new Error(`Invalid remote MCAP file size: ${size}`));
            return;
          }
          this.#fileSize = size;
          resolve();
        })
        .catch((err: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          this.#cancelPendingOps.delete(cancelOpen);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }

  async #fetchRange(offset: number, size: number, signal: AbortSignal): Promise<Uint8Array> {
    try {
      return await this.#fetchRangeOnce(offset, size, signal);
    } catch (error) {
      if (!(error instanceof RetryableRangeReadError) || this.#disposed || signal.aborted) {
        throw error;
      }
      return await this.#fetchRangeOnce(offset, size, signal);
    }
  }

  async #fetchRangeOnce(offset: number, size: number, signal: AbortSignal): Promise<Uint8Array> {
    this.#throwIfDisposed();
    if (signal.aborted) {
      throw new DOMException("MCAP range cancelled", "AbortError");
    }
    return await new Promise((resolve, reject) => {
      // Large chunk lengths come from remote metadata. Grow only as bytes arrive,
      // without rejecting valid chunks that exceed the normal cache budget.
      let data = new Uint8Array(size <= DEFAULT_CACHE_SIZE_IN_BYTES ? size : 0);
      const stream = this.#fileReader.fetch(offset, size);
      let bytesRead = 0;
      let settled = false;

      const settle = ({ destroyStream }: { destroyStream: boolean }): boolean => {
        if (settled) {
          return false;
        }
        settled = true;
        signal.removeEventListener("abort", cancelRead);
        this.#cancelPendingOps.delete(cancelRead);
        if (destroyStream) {
          stream.destroy();
        }
        return true;
      };

      const rejectRead = (error: Error): void => {
        if (!settle({ destroyStream: true })) {
          return;
        }
        reject(error);
      };

      const cancelRead = () => {
        rejectRead(new Error(DISPOSED_ERROR_MESSAGE));
      };
      this.#cancelPendingOps.add(cancelRead);
      signal.addEventListener("abort", cancelRead, { once: true });

      stream.on("data", (chunk: Uint8Array) => {
        if (settled) {
          // If a misbehaving server continues streaming bytes past the requested range, abort it.
          stream.destroy();
          return;
        }
        if (bytesRead + chunk.byteLength > size) {
          rejectRead(
            new RemoteRangeReadError(
              `Remote MCAP range response exceeded ${size} bytes at offset ${offset}`,
            ),
          );
          return;
        }

        const required = bytesRead + chunk.byteLength;
        if (required > data.length) {
          const grown = new Uint8Array(Math.min(size, Math.max(required, data.length * 2)));
          grown.set(data);
          data = grown;
        }
        data.set(chunk, bytesRead);
        bytesRead += chunk.byteLength;
        if (bytesRead === size) {
          // Let FetchReader reach EOF naturally instead of calling AbortController.abort() on a
          // completed exact-range 206 response.
          if (!settle({ destroyStream: false })) {
            return;
          }
          this.#storeCached(offset, data);
          resolve(data);
        }
      });
      stream.on("end", () => {
        if (!settled) {
          rejectRead(
            new RetryableRangeReadError(
              `Short remote MCAP range read at offset ${offset}: expected ${size}, got ${bytesRead}`,
            ),
          );
        }
      });
      stream.on("error", (err: Error) => {
        rejectRead(new RetryableRangeReadError(err.message, { cause: err }));
      });
    });
  }

  #findPendingRead(start: number, end: number): PendingRead | undefined {
    for (const pending of this.#pendingReads) {
      if (pending.start <= start && pending.end >= end) {
        return pending;
      }
    }
    return undefined;
  }

  #getCached(offset: number, size: number): Uint8Array | undefined {
    const end = offset + size;
    for (let index = this.#cacheEntries.length - 1; index >= 0; index--) {
      const entry = this.#cacheEntries[index]!;
      if (entry.start <= offset && entry.end >= end) {
        this.#cacheEntries.splice(index, 1);
        this.#cacheEntries.push(entry);
        return entry.data.subarray(offset - entry.start, end - entry.start);
      }
    }
    return undefined;
  }

  #storeCached(offset: number, data: Uint8Array): void {
    if (data.byteLength === 0 || data.byteLength > this.#cacheSizeInBytes) {
      return;
    }
    const end = offset + data.byteLength;
    for (let index = this.#cacheEntries.length - 1; index >= 0; index--) {
      const entry = this.#cacheEntries[index]!;
      if (entry.start >= offset && entry.end <= end) {
        this.#cacheEntries.splice(index, 1);
        this.#cachedBytes -= entry.data.byteLength;
      }
    }

    this.#cacheEntries.push({ start: offset, end, data });
    this.#cachedBytes += data.byteLength;
    while (
      this.#cachedBytes > this.#cacheSizeInBytes ||
      this.#cacheEntries.length > MAX_CACHE_ENTRIES
    ) {
      const evicted = this.#cacheEntries.shift();
      if (!evicted) {
        break;
      }
      this.#cachedBytes -= evicted.data.byteLength;
    }
  }

  #requireFileSize(): number {
    if (this.#fileSize == undefined) {
      throw new Error("Remote MCAP reader is not open");
    }
    return this.#fileSize;
  }

  #isDisposed(): boolean {
    return this.#disposed;
  }

  #throwIfDisposed(): void {
    if (this.#disposed) {
      throw new Error(DISPOSED_ERROR_MESSAGE);
    }
  }
}
