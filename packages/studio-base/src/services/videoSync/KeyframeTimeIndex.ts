// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers #private to WeakMap lookups; TS private compiles to direct V8 IC slots on the 60Hz/16x video hot path. */

const DEFAULT_MAX_ENTRIES = 20_000;
const INITIAL_CAPACITY = 64;

/**
 * Persistent, GC-free sorted BigInt64Array index of known keyframe receiveTimeNs values.
 * Survives VideoGopCache byte eviction so cold seeks jump directly to the exact preceding IDR.
 */
export class KeyframeTimeIndex {
  private times: BigInt64Array;
  private coverageEnds: BigInt64Array;
  private count = 0;
  private readonly maxEntries: number;

  public constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
    const initialCap = Math.min(INITIAL_CAPACITY, this.maxEntries + 1);
    this.times = new BigInt64Array(initialCap);
    this.coverageEnds = new BigInt64Array(initialCap);
  }

  public size(): number {
    return this.count;
  }

  /** Record a keyframe receiveTimeNs in sorted unique order. Returns true if newly inserted. */
  public add(receiveTimeNs: bigint): boolean {
    if (this.count > 0) {
      const last = this.times[this.count - 1]!;
      if (receiveTimeNs === last) {
        return false;
      }
      if (receiveTimeNs > last) {
        this.ensureCapacity(this.count + 1);
        this.clampCoverageBefore(this.count - 1, receiveTimeNs);
        this.times[this.count] = receiveTimeNs;
        this.coverageEnds[this.count] = receiveTimeNs;
        this.count++;
        this.enforceCap();
        return true;
      }
    } else {
      this.ensureCapacity(1);
      this.times[0] = receiveTimeNs;
      this.coverageEnds[0] = receiveTimeNs;
      this.count = 1;
      return true;
    }

    // Binary search for insertion index.
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const val = this.times[mid]!;
      if (val < receiveTimeNs) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo < this.count && this.times[lo] === receiveTimeNs) {
      return false;
    }

    this.ensureCapacity(this.count + 1);
    if (lo < this.count) {
      this.times.copyWithin(lo + 1, lo, this.count);
      this.coverageEnds.copyWithin(lo + 1, lo, this.count);
    }
    this.times[lo] = receiveTimeNs;
    this.coverageEnds[lo] = receiveTimeNs;
    this.count++;
    if (lo > 0) {
      this.clampCoverageBefore(lo - 1, receiveTimeNs);
    }
    this.enforceCap();
    return true;
  }

  /**
   * Extend the continuously observed GOP coverage end for `keyframeReceiveTimeNs` up to
   * `observedEndNs` (clamped before any subsequent known keyframe).
   */
  public extendCoverage(keyframeReceiveTimeNs: bigint, observedEndNs: bigint): void {
    if (this.count === 0 || observedEndNs <= keyframeReceiveTimeNs) {
      return;
    }
    // O(1) fast path for appending frames during forward playback.
    const lastIdx = this.count - 1;
    if (this.times[lastIdx] === keyframeReceiveTimeNs) {
      if (observedEndNs > this.coverageEnds[lastIdx]!) {
        this.coverageEnds[lastIdx] = observedEndNs;
      }
      return;
    }

    const idx = this.findIndex(keyframeReceiveTimeNs);
    if (idx < 0) {
      return;
    }
    const maxAllowedEnd = idx + 1 < this.count ? this.times[idx + 1]! - 1n : observedEndNs;
    const clampedEnd = observedEndNs <= maxAllowedEnd ? observedEndNs : maxAllowedEnd;
    if (clampedEnd > this.coverageEnds[idx]!) {
      this.coverageEnds[idx] = clampedEnd;
    }
  }

  /** Continuously observed GOP coverage end for `keyframeReceiveTimeNs`, or undefined if unknown. */
  public coverageEndFor(keyframeReceiveTimeNs: bigint): bigint | undefined {
    if (this.count === 0) {
      return undefined;
    }
    const lastIdx = this.count - 1;
    if (this.times[lastIdx] === keyframeReceiveTimeNs) {
      return this.coverageEnds[lastIdx]!;
    }
    const idx = this.findIndex(keyframeReceiveTimeNs);
    return idx >= 0 ? this.coverageEnds[idx]! : undefined;
  }

  /** Largest known keyframe receiveTimeNs <= targetTimeNs, or undefined. */
  public nearestAtOrBefore(targetTimeNs: bigint): bigint | undefined {
    if (this.count === 0 || this.times[0]! > targetTimeNs) {
      return undefined;
    }
    if (this.times[this.count - 1]! <= targetTimeNs) {
      return this.times[this.count - 1]!;
    }
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.times[mid]! <= targetTimeNs) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo > 0 ? this.times[lo - 1]! : undefined;
  }

  /** Smallest known keyframe receiveTimeNs > targetTimeNs, or undefined. */
  public nearestAfter(targetTimeNs: bigint): bigint | undefined {
    if (this.count === 0 || this.times[this.count - 1]! <= targetTimeNs) {
      return undefined;
    }
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.times[mid]! <= targetTimeNs) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo < this.count ? this.times[lo]! : undefined;
  }

  public clear(): void {
    this.count = 0;
  }

  public toArray(): bigint[] {
    const out: bigint[] = [];
    for (let i = 0; i < this.count; i++) {
      out.push(this.times[i]!);
    }
    return out;
  }

  private findIndex(receiveTimeNs: bigint): number {
    let lo = 0;
    let hi = this.count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const val = this.times[mid]!;
      if (val === receiveTimeNs) {
        return mid;
      }
      if (val < receiveTimeNs) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return -1;
  }

  private clampCoverageBefore(prevIdx: number, nextKeyframeNs: bigint): void {
    const prevStart = this.times[prevIdx]!;
    if (this.coverageEnds[prevIdx]! >= nextKeyframeNs) {
      const clamped = nextKeyframeNs - 1n;
      this.coverageEnds[prevIdx] = clamped >= prevStart ? clamped : prevStart;
    }
  }

  private ensureCapacity(needed: number): void {
    if (needed <= this.times.length) {
      return;
    }
    const nextCap = Math.min(this.maxEntries + 1, Math.max(needed, this.times.length * 2));
    const nextTimes = new BigInt64Array(nextCap);
    nextTimes.set(this.times.subarray(0, this.count));
    this.times = nextTimes;

    const nextCoverage = new BigInt64Array(nextCap);
    nextCoverage.set(this.coverageEnds.subarray(0, this.count));
    this.coverageEnds = nextCoverage;
  }

  private enforceCap(): void {
    if (this.count <= this.maxEntries) {
      return;
    }
    const drop = this.count - this.maxEntries;
    this.times.copyWithin(0, drop, this.count);
    this.coverageEnds.copyWithin(0, drop, this.count);
    this.count = this.maxEntries;
  }
}
