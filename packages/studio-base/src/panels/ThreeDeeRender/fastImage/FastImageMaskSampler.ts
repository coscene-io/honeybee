// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import Logger from "@foxglove/log";
import { toNanoSec, type Time } from "@foxglove/rostime";
import type {
  MaskOverlayControls,
  SegmentationMaskOverlay,
  SegmentationMaskStyle,
} from "@foxglove/studio-base/segmentation/imageSource";
import type { SharedMaskPlanes } from "@foxglove/studio-base/segmentation/maskOverlay/sharedMaskPlanes";

import { peekSharedImageCompositor } from "./SharedImageCompositor";
import { MAX_MASK_SLOTS, maskPlaneBytes, type CompositeMaskDraw } from "./compositeMask";

const log = Logger.getLogger(__filename);
const reportedErrors = new Set<string>();

const PREFETCH_MIN_FRAMES = 8;
const PREFETCH_MAX_FRAMES = 24;
const PREFETCH_MIN_HORIZON_NS = 300_000_000n;
const PREFETCH_MAX_HORIZON_NS = 1_000_000_000n;
const FALLBACK_COLOR: readonly [number, number, number] = [0, 0.54, 0.48];

/**
 * What one FastImage panel needs to draw masks without a React subscription. The viewport calls
 * `resolve` while it paints; style and plane readiness call `onChange` so a paused frame is redrawn.
 */
export type FastImageMaskSource = {
  topic: () => string | undefined;
  overlay: SegmentationMaskOverlay;
  controls?: MaskOverlayControls;
  planes: SharedMaskPlanes;
  /** 0 or Infinity when the GL limit is not known yet. The compositor checks again at upload. */
  maxTextureSize: () => number;
};

function bitmask(flags: readonly boolean[], from: number): number {
  let mask = 0;
  const end = Math.min(flags.length, from + 32);
  for (let slot = from; slot < end; slot++) {
    if (flags[slot] === true) {
      mask |= 1 << (slot - from);
    }
  }
  return mask >>> 0;
}

function reportOnce(message: string): void {
  if (reportedErrors.has(message)) {
    return;
  }
  reportedErrors.add(message);
  log.warn(message);
}

/**
 * Picks the mask for the exact receive time on screen. A miss draws nothing: never a neighbouring
 * frame. Prefetch matches SegmentationMaskLayer so the shared CPU cache stays warm during playback.
 */
export class FastImageMaskSampler {
  readonly #colors = new Float32Array(MAX_MASK_SLOTS * 3);
  readonly #cache;
  readonly #removeConsumer: () => void;
  readonly #unsubscribe: Array<() => void>;
  #wants = false;
  #wantsFresh = false;
  #cachedTopic: string | undefined;
  #lastLogTimeNs: bigint | undefined;
  #lastTopic: string | undefined;
  #displayStepNs = 0;
  #disposed = false;

  public constructor(
    private readonly source: FastImageMaskSource,
    private readonly onChange: () => void,
  ) {
    this.#cache = source.planes.get();
    const invalidate = () => {
      this.#wantsFresh = false;
      if (!this.#disposed) {
        this.onChange();
      }
    };
    this.#removeConsumer = this.#cache.addConsumer(this);
    this.#unsubscribe = [source.overlay.subscribe(invalidate), this.#cache.onReady(invalidate)];
    if (source.controls) {
      this.#unsubscribe.push(source.controls.subscribe(invalidate));
    }
  }

  /** This camera has masks, so the panel must leave the Canvas2D / WebGPU zero-copy path. */
  public wantsCompositor(): boolean {
    const topic = this.source.topic();
    if (topic !== this.#cachedTopic) {
      this.#cachedTopic = topic;
      this.#wantsFresh = false;
    }
    if (!this.#wantsFresh) {
      this.#wants = this.#computeWants(topic);
      this.#wantsFresh = true;
    }
    return this.#wants;
  }

  /**
   * The mask for this receive time, or undefined when that exact frame has no mask or its planes
   * are not built yet. Call only while painting: the returned color buffer is reused next time.
   */
  public resolve(receiveTime: Time): CompositeMaskDraw | undefined {
    const source = this.source.overlay.get();
    const topic = this.source.topic();
    if (!source || topic == undefined) {
      this.#cache.updateConsumer(this, { active: false });
      return undefined;
    }
    const time = toNanoSec(receiveTime);
    const logTimeNs = time.toString();
    const frame = source.frame(topic, logTimeNs, this.source.controls?.getState());
    const upcoming = source.upcoming(topic, logTimeNs, this.#prefetchWindow(topic, time));
    this.#cache.updateConsumer(this, {
      active: frame != undefined || upcoming.length > 0,
      displayed: frame?.geometry.id,
    });
    if (upcoming.length > 0) {
      const frameBytes = Math.max(
        ...upcoming.map((item) => maskPlaneBytes(item.width, item.height, item.counts.length)),
      );
      const ahead = this.#cache.framesAhead(frameBytes, upcoming.length);
      for (const geometry of upcoming.slice(0, ahead)) {
        this.#cache.request(geometry);
      }
    }
    if (!frame) {
      return undefined;
    }
    const { geometry, style } = frame;
    const limit = this.source.maxTextureSize();
    if (limit > 0 && Number.isFinite(limit) && Math.max(geometry.width, geometry.height) > limit) {
      reportOnce(`Mask ${geometry.width}×${geometry.height} exceeds MAX_TEXTURE_SIZE ${limit}`);
      return undefined;
    }
    const planes = this.#cache.get(geometry);
    if (!planes) {
      const error = this.#cache.error(geometry);
      if (error) {
        reportOnce(error);
      }
      return undefined;
    }
    return {
      owner: this,
      geometryId: geometry.id,
      width: planes.width,
      height: planes.height,
      format: planes.format,
      planes: planes.planes,
      colors: this.#fillColors(style, planes.slots),
      visLo: bitmask(style.visible, 0),
      visHi: bitmask(style.visible, 32),
      selLo: bitmask(style.selected, 0),
      selHi: bitmask(style.selected, 32),
      opacity: style.opacity,
    };
  }

  public dispose(): void {
    this.#disposed = true;
    for (const unsubscribe of this.#unsubscribe) {
      unsubscribe();
    }
    this.#unsubscribe.length = 0;
    this.#removeConsumer();
    this.#cache.updateConsumer(this, { active: false });
    peekSharedImageCompositor()?.releaseMaskOwner(this);
  }

  #computeWants(topic: string | undefined): boolean {
    const overlay = this.source.overlay.get();
    if (!overlay || topic == undefined) {
      return false;
    }
    if (overlay.expects?.(topic) === true) {
      return true;
    }
    if (overlay.frame(topic, "0") != undefined) {
      return true;
    }
    return overlay.upcoming(topic, "-1", { minFrames: 1, maxFrames: 1, horizonNs: 0n }).length > 0;
  }

  #prefetchWindow(
    topic: string,
    time: bigint,
  ): { minFrames: number; maxFrames: number; horizonNs: bigint } {
    const last = this.#lastLogTimeNs;
    if (
      last != undefined &&
      topic === this.#lastTopic &&
      time > last &&
      time - last < 2_000_000_000n
    ) {
      const step = Number(time - last);
      this.#displayStepNs =
        this.#displayStepNs === 0 ? step : this.#displayStepNs * 0.7 + step * 0.3;
    } else if (topic !== this.#lastTopic || last == undefined || time < last) {
      this.#displayStepNs = 0;
    }
    this.#lastLogTimeNs = time;
    this.#lastTopic = topic;
    const wanted = BigInt(Math.round(this.#displayStepNs * 2));
    const horizonNs =
      wanted < PREFETCH_MIN_HORIZON_NS
        ? PREFETCH_MIN_HORIZON_NS
        : wanted > PREFETCH_MAX_HORIZON_NS
          ? PREFETCH_MAX_HORIZON_NS
          : wanted;
    return { minFrames: PREFETCH_MIN_FRAMES, maxFrames: PREFETCH_MAX_FRAMES, horizonNs };
  }

  #fillColors(style: SegmentationMaskStyle, slots: number): Float32Array {
    const colors = this.#colors;
    colors.fill(0);
    const count = Math.min(slots, MAX_MASK_SLOTS);
    for (let slot = 0; slot < count; slot++) {
      const color = style.colors[slot] ?? FALLBACK_COLOR;
      colors[slot * 3] = color[0];
      colors[slot * 3 + 1] = color[1];
      colors[slot * 3 + 2] = color[2];
    }
    return colors;
  }
}
