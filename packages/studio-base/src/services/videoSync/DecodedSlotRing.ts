// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers #private to WeakMap lookups; TS private compiles to direct V8 IC slots on the 60Hz/16x video hot path. */

import type { MessageEvent } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";

import { closeVideoFrameSafe, type LiveVideoFrameTracker } from "./types";

export const MIN_DECODED_SLOTS_PER_TRACK = 1;
export const MAX_DECODED_SLOTS_PER_TRACK = 4;

export type DecodedSlotEntry = {
  epoch: number;
  frameSeq: number;
  receiveTimeNs: bigint;
  originalTimestampNs: bigint;
  frame: VideoFrame;
  event: MessageEvent<CompressedVideo>;
  submittedAtMs: number;
  decodedAtMs: number;
};

export type CheckedOutFrame = {
  frame: VideoFrame;
  event: MessageEvent<CompressedVideo>;
  receiveTimeNs: bigint;
  originalTimestampNs: bigint;
  onFrameClosed: () => void;
};

/**
 * Strictly bounded ring buffer of pre-decoded VideoFrames for one video topic.
 *
 * Enforces hardware GPU surface pool safety (at most `maxSlots` lookahead frames, default 3,
 * so displayed texture + lookahead <= 4 live VideoFrames per WebCodecs VideoDecoder).
 * Every VideoFrame inserted into the ring is accounted for via LiveVideoFrameTracker and closed
 * deterministically on eviction, supersession, prune, or clear.
 */
export class DecodedSlotRing {
  private maxSlots: number;
  private presentationOrderMode: "seq" | "pts" = "seq";
  private readonly entries: DecodedSlotEntry[] = [];
  private readonly tracker: LiveVideoFrameTracker;
  private readonly onEvicted?: (frameSeq: number) => void;

  public constructor(
    maxSlots: number,
    tracker: LiveVideoFrameTracker,
    onEvicted?: (frameSeq: number) => void,
  ) {
    this.maxSlots = clampSlots(maxSlots);
    this.tracker = tracker;
    this.onEvicted = onEvicted;
  }

  public getSize(): number {
    return this.entries.length;
  }

  public getMaxSlots(): number {
    return this.maxSlots;
  }

  public setMaxSlots(maxSlots: number): void {
    this.maxSlots = clampSlots(maxSlots);
    this.evictToCapacity();
  }

  public setPresentationOrderMode(mode: "seq" | "pts"): void {
    this.presentationOrderMode = mode;
  }

  /** Insert a newly decoded frame (caller must already have incremented tracker.acquired()). */
  public insert(entry: DecodedSlotEntry): void {
    const existingIdx = this.entries.findIndex((item) => item.frameSeq === entry.frameSeq);
    if (existingIdx >= 0) {
      const existing = this.entries[existingIdx]!;
      this.closeEntry(existing);
      this.entries[existingIdx] = entry;
      return;
    }

    // Keep sorted ascending by frameSeq.
    let insertAt = this.entries.length;
    while (insertAt > 0 && this.entries[insertAt - 1]!.frameSeq > entry.frameSeq) {
      insertAt--;
    }
    this.entries.splice(insertAt, 0, entry);
    this.evictToCapacity();
  }

  public hasFrameSeq(frameSeq: number): boolean {
    return this.entries.some((entry) => entry.frameSeq === frameSeq);
  }

  public getByFrameSeq(frameSeq: number): DecodedSlotEntry | undefined {
    return this.entries.find((entry) => entry.frameSeq === frameSeq);
  }

  public findByReceiveTimeNs(receiveTimeNs: bigint): DecodedSlotEntry | undefined {
    return this.entries.find((entry) => entry.receiveTimeNs === receiveTimeNs);
  }

  public latestFrameSeq(): number | undefined {
    return this.entries.at(-1)?.frameSeq;
  }

  /**
   * Check out a VideoFrame handle for presentation.
   * - "transfer": transfers single ownership out of the ring (zero clone).
   * - "clone": clones the GPU VideoFrame with independent close accounting.
   */
  public checkout(frameSeq: number, mode: "transfer" | "clone"): CheckedOutFrame | undefined {
    const index = this.entries.findIndex((item) => item.frameSeq === frameSeq);
    if (index < 0) {
      return undefined;
    }
    const entry = this.entries[index]!;
    if (mode === "transfer") {
      this.entries.splice(index, 1);
      return {
        frame: entry.frame,
        event: entry.event,
        receiveTimeNs: entry.receiveTimeNs,
        originalTimestampNs: entry.originalTimestampNs,
        onFrameClosed: this.makeCloseCallback(),
      };
    }

    const cloned = entry.frame.clone();
    this.tracker.acquired();
    return {
      frame: cloned,
      event: entry.event,
      receiveTimeNs: entry.receiveTimeNs,
      originalTimestampNs: entry.originalTimestampNs,
      onFrameClosed: this.makeCloseCallback(),
    };
  }

  /** Close and remove all entries older than `minFrameSeq`. */
  public pruneBefore(minFrameSeq: number): void {
    while (this.entries.length > 0 && this.entries[0]!.frameSeq < minFrameSeq) {
      const removed = this.entries.shift()!;
      this.closeEntry(removed);
    }
  }

  /**
   * Close and remove all entries with `originalTimestampNs < minOriginalTimestampNs`.
   * Used on B-frame streams where decode order (`frameSeq`) diverges from presentation order (`PTS`)
   * so committing an earlier-PTS B-frame never evicts a future-PTS reference P-frame!
   */
  public pruneBeforeTimestamp(minOriginalTimestampNs: bigint): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i]!.originalTimestampNs < minOriginalTimestampNs) {
        const [removed] = this.entries.splice(i, 1);
        if (removed != undefined) {
          this.closeEntry(removed);
        }
      }
    }
  }

  /** Close and remove every frame in the ring. */
  public clear(): void {
    while (this.entries.length > 0) {
      const removed = this.entries.pop()!;
      this.closeEntry(removed);
    }
  }

  private evictToCapacity(): void {
    while (this.entries.length > this.maxSlots) {
      let evictIdx = 0;
      if (this.presentationOrderMode === "pts") {
        // Evict the oldest presentation timestamp (smallest originalTimestampNs) so future-PTS
        // B-frame reference frames (e.g. P3 before B1/B2) survive until presented!
        let minTs = this.entries[0]!.originalTimestampNs;
        for (let i = 1; i < this.entries.length; i++) {
          const ts = this.entries[i]!.originalTimestampNs;
          if (ts < minTs) {
            minTs = ts;
            evictIdx = i;
          }
        }
      }
      const [evicted] = this.entries.splice(evictIdx, 1);
      if (evicted != undefined) {
        this.closeEntry(evicted);
        this.onEvicted?.(evicted.frameSeq);
      }
    }
  }

  private closeEntry(entry: DecodedSlotEntry): void {
    closeVideoFrameSafe(entry.frame);
    this.tracker.closed();
  }

  private makeCloseCallback(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.tracker.closed();
    };
  }
}

function clampSlots(slots: number): number {
  if (!Number.isFinite(slots)) {
    return 3;
  }
  return Math.max(
    MIN_DECODED_SLOTS_PER_TRACK,
    Math.min(MAX_DECODED_SLOTS_PER_TRACK, Math.trunc(slots)),
  );
}
