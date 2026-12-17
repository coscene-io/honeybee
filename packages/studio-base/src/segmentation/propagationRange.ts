// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { SourceFrameLoader } from "./sourceFrames";
import type { SegmentationFrame } from "./types";

/** How far one click propagates on each side of the seed: seconds of video or source frames. */
export type PropagationRange = { unit: "seconds" | "frames"; value: number };
export type PropagationRangeUnit = PropagationRange["unit"];
export type PropagationSide = "forward" | "backward";

/**
 * Largest range on one side of the seed ("both" runs each side with it). The server stops a run
 * at 9000 frames, but the client keeps every result as an unsaved draft and submits them in
 * batches, and 10 s of 20 instances already takes about half a minute: one minute of 30 fps
 * video (1800 frames) keeps a run within what the editor handles well. STOP still ends it early.
 */
export const MAX_PROPAGATION_RANGE = { seconds: 60, frames: 1800 } as const satisfies Record<
  PropagationRangeUnit,
  number
>;

/** Seconds accept up to millisecond precision; frames are whole. */
const PATTERNS: Record<PropagationRangeUnit, RegExp> = {
  seconds: /^\d+(\.\d{1,3})?$/,
  frames: /^\d+$/,
};

export type PropagationRangeError = "rangeInvalidSeconds" | "rangeInvalidFrames" | "rangeTooLarge";

/** Reads a typed range: a positive number of seconds or frames within the limit. */
export function parsePropagationRange(
  text: string,
  unit: PropagationRangeUnit,
): { range: PropagationRange } | { error: PropagationRangeError } {
  const trimmed = text.trim();
  const value = Number(trimmed);
  if (!PATTERNS[unit].test(trimmed) || !(value > 0)) {
    return { error: unit === "frames" ? "rangeInvalidFrames" : "rangeInvalidSeconds" };
  }
  if (value > MAX_PROPAGATION_RANGE[unit]) {
    return { error: "rangeTooLarge" };
  }
  return { range: { unit, value } };
}

/** Reads the source frames the range covers, so every propagated frame has a local frame. */
export async function loadPropagationRange(
  loader: SourceFrameLoader | undefined,
  seedNs: bigint,
  sides: readonly PropagationSide[],
  range: PropagationRange,
): Promise<void> {
  if (!loader) {
    return;
  }
  if (range.unit === "frames") {
    await Promise.all(
      sides.map(async (side) => {
        await (side === "forward"
          ? loader.ensureFollowing(seedNs, range.value)
          : loader.ensurePreceding(seedNs, range.value));
      }),
    );
    return;
  }
  const rangeNs = secondsToNs(range.value);
  await loader.ensureRange(
    sides.includes("backward") ? seedNs - rangeNs : seedNs,
    sides.includes("forward") ? seedNs + rangeNs : seedNs,
  );
}

/**
 * Frames of the seed's video the range reaches on one side of the seed, in time order; the seed
 * is excluded. A range past the recording's edge ends at the edge.
 */
export function propagationRangeFrames(
  frames: readonly SegmentationFrame[],
  seed: SegmentationFrame,
  side: PropagationSide,
  range: PropagationRange,
): SegmentationFrame[] {
  const seedNs = BigInt(seed.logTimeNs);
  const rangeNs = range.unit === "seconds" ? secondsToNs(range.value) : undefined;
  const onSide = frames
    .filter((item) => {
      if (item.videoId !== seed.videoId) {
        return false;
      }
      const time = BigInt(item.logTimeNs);
      if (side === "forward") {
        return time > seedNs && (rangeNs == undefined || time <= seedNs + rangeNs);
      }
      return time < seedNs && (rangeNs == undefined || time >= seedNs - rangeNs);
    })
    .sort((a, b) => (BigInt(a.logTimeNs) < BigInt(b.logTimeNs) ? -1 : 1));
  if (range.unit === "seconds") {
    return onSide;
  }
  return side === "forward" ? onSide.slice(0, range.value) : onSide.slice(-range.value);
}

function secondsToNs(seconds: number): bigint {
  // Whole milliseconds (see PATTERNS), so the product is exact.
  return BigInt(Math.round(seconds * 1000)) * 1_000_000n;
}
