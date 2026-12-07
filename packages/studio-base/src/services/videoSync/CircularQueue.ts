// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers #private to WeakMap lookups; TS private compiles to direct V8 IC slots on the 60Hz/16x video hot path. */

/**
 * O(1) amortized double-ended circular buffer backed by a power-of-two array.
 * Replaces hot-path Array.shift(), Array.unshift(), and Array.splice(0, k) calls.
 */
export class CircularQueue<T> {
  private buf: Array<T | undefined>;
  private head = 0;
  private count = 0;
  private mask: number;

  public constructor(initialCapacity = 16) {
    let cap = 8;
    while (cap < initialCapacity) {
      cap <<= 1;
    }
    this.buf = new Array<T | undefined>(cap);
    this.mask = cap - 1;
  }

  public size(): number {
    return this.count;
  }

  public isEmpty(): boolean {
    return this.count === 0;
  }

  public push(item: T): void {
    if (this.count === this.buf.length) {
      this.grow();
    }
    const tail = (this.head + this.count) & this.mask;
    this.buf[tail] = item;
    this.count++;
  }

  public pushMany(items: readonly T[]): void {
    if (items.length === 0) {
      return;
    }
    this.ensureCapacity(this.count + items.length);
    for (const item of items) {
      const tail = (this.head + this.count) & this.mask;
      this.buf[tail] = item;
      this.count++;
    }
  }

  public unshift(item: T): void {
    if (this.count === this.buf.length) {
      this.grow();
    }
    this.head = (this.head - 1) & this.mask;
    this.buf[this.head] = item;
    this.count++;
  }

  /** Prepend `items` preserving their order: items[0] becomes the new front element. */
  public unshiftMany(items: readonly T[]): void {
    if (items.length === 0) {
      return;
    }
    this.ensureCapacity(this.count + items.length);
    for (let i = items.length - 1; i >= 0; i--) {
      this.head = (this.head - 1) & this.mask;
      this.buf[this.head] = items[i]!;
      this.count++;
    }
  }

  public shift(): T | undefined {
    if (this.count === 0) {
      return undefined;
    }
    const item = this.buf[this.head];
    this.buf[this.head] = undefined;
    this.head = (this.head + 1) & this.mask;
    this.count--;
    if (this.count === 0) {
      this.head = 0;
    }
    return item;
  }

  public pop(): T | undefined {
    if (this.count === 0) {
      return undefined;
    }
    this.count--;
    const tail = (this.head + this.count) & this.mask;
    const item = this.buf[tail];
    this.buf[tail] = undefined;
    if (this.count === 0) {
      this.head = 0;
    }
    return item;
  }

  public peek(): T | undefined {
    return this.count === 0 ? undefined : this.buf[this.head];
  }

  public peekLast(): T | undefined {
    if (this.count === 0) {
      return undefined;
    }
    return this.buf[(this.head + this.count - 1) & this.mask];
  }

  public at(index: number): T | undefined {
    const resolved = index < 0 ? this.count + index : index;
    if (resolved < 0 || resolved >= this.count) {
      return undefined;
    }
    return this.buf[(this.head + resolved) & this.mask];
  }

  /** Drop up to `count` items from the front in O(dropped) without shifting remaining elements. */
  public dropFront(dropCount: number): number {
    const n = Math.min(Math.max(0, dropCount), this.count);
    for (let i = 0; i < n; i++) {
      this.buf[this.head] = undefined;
      this.head = (this.head + 1) & this.mask;
    }
    this.count -= n;
    if (this.count === 0) {
      this.head = 0;
    }
    return n;
  }

  public clear(): void {
    for (let i = 0; i < this.count; i++) {
      this.buf[(this.head + i) & this.mask] = undefined;
    }
    this.head = 0;
    this.count = 0;
  }

  public findIndex(predicate: (item: T, index: number) => boolean): number {
    for (let i = 0; i < this.count; i++) {
      const item = this.buf[(this.head + i) & this.mask]!;
      if (predicate(item, i)) {
        return i;
      }
    }
    return -1;
  }

  public some(predicate: (item: T, index: number) => boolean): boolean {
    return this.findIndex(predicate) >= 0;
  }

  public toArray(): T[] {
    const out = new Array<T>(this.count);
    for (let i = 0; i < this.count; i++) {
      out[i] = this.buf[(this.head + i) & this.mask]!;
    }
    return out;
  }

  public *[Symbol.iterator](): IterableIterator<T> {
    for (let i = 0; i < this.count; i++) {
      yield this.buf[(this.head + i) & this.mask]!;
    }
  }

  private ensureCapacity(needed: number): void {
    if (needed <= this.buf.length) {
      return;
    }
    let nextCap = this.buf.length;
    while (nextCap < needed) {
      nextCap <<= 1;
    }
    this.resize(nextCap);
  }

  private grow(): void {
    this.resize(this.buf.length << 1);
  }

  private resize(nextCap: number): void {
    const next = new Array<T | undefined>(nextCap);
    for (let i = 0; i < this.count; i++) {
      next[i] = this.buf[(this.head + i) & this.mask];
    }
    this.buf = next;
    this.head = 0;
    this.mask = nextCap - 1;
  }
}

/**
 * Fixed-capacity O(1) numeric rolling window backed by Float64Array with lazy cached sorting.
 * Eliminates Array.shift() on every sample and redundant sorting when no new sample arrived.
 */
export class RollingNumberRing {
  private readonly values: Float64Array;
  private readonly capacity: number;
  private writeIdx = 0;
  private count = 0;
  private dirty = true;
  private sortedCache: Float64Array | undefined;
  private maxCache = 0;

  public constructor(capacity: number) {
    this.capacity = Math.max(1, Math.trunc(capacity));
    this.values = new Float64Array(this.capacity);
  }

  public size(): number {
    return this.count;
  }

  public push(value: number): void {
    if (!Number.isFinite(value)) {
      return;
    }
    this.values[this.writeIdx] = value;
    this.writeIdx = (this.writeIdx + 1) % this.capacity;
    if (this.count < this.capacity) {
      this.count++;
    }
    this.dirty = true;
  }

  public clear(): void {
    this.writeIdx = 0;
    this.count = 0;
    this.dirty = true;
    this.maxCache = 0;
  }

  public median(): number | undefined {
    if (this.count === 0) {
      return undefined;
    }
    const sorted = this.getSorted();
    return sorted[Math.floor(this.count / 2)];
  }

  public percentile(p: number): number | undefined {
    if (this.count === 0) {
      return undefined;
    }
    const sorted = this.getSorted();
    const index = Math.min(this.count - 1, Math.max(0, Math.ceil(this.count * p) - 1));
    return sorted[index];
  }

  public max(): number | undefined {
    if (this.count === 0) {
      return undefined;
    }
    this.getSorted();
    return this.maxCache;
  }

  private getSorted(): Float64Array {
    if (!this.dirty && this.sortedCache != undefined) {
      return this.sortedCache;
    }
    if (this.sortedCache?.length !== this.count) {
      this.sortedCache = new Float64Array(this.count);
    }
    if (this.count < this.capacity) {
      this.sortedCache.set(this.values.subarray(0, this.count));
    } else {
      this.sortedCache.set(this.values);
    }
    this.sortedCache.sort();
    this.maxCache = this.count > 0 ? this.sortedCache[this.count - 1]! : 0;
    this.dirty = false;
    return this.sortedCache;
  }
}
