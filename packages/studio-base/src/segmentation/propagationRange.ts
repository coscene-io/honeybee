// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { cameraStepTarget, sortCameraFrames } from "./cameraFrames";
import type { SourceFrameLoader } from "./sourceFrames";
import type { SegmentationFrame } from "./types";

/** How far one click propagates on each side of the seed: seconds of video or source frames. */
export type PropagationRange = { unit: "seconds" | "frames"; value: number };
export type PropagationRangeUnit = PropagationRange["unit"];
export type PropagationSide = "forward" | "backward";

/**
 * Largest range on one side of the seed ("both" runs each side with it). The server stops a run
 * at 9000 frames, but the client keeps every result as an unsaved draft and submits them in
 * batches, and 10 s of 20 instances already takes about half a minute: 1800 frames keeps a run
 * within what the editor handles well, so a range of seconds is also cut to 1800 frames on a
 * faster camera (60 s is 1800 frames at 30 fps). STOP still ends it early.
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
 * Frames of the seed's camera the range reaches on one side of the seed, in log-time order and one
 * per log time; the seed is excluded. A range past the recording's edge ends at the edge, and a
 * range of seconds holds at most `MAX_PROPAGATION_RANGE.frames` frames (the nearest to the seed),
 * whatever the camera's frame rate.
 */
export function propagationRangeFrames(
  frames: readonly SegmentationFrame[],
  seed: SegmentationFrame,
  side: PropagationSide,
  range: PropagationRange,
): SegmentationFrame[] {
  const seedNs = BigInt(seed.logTimeNs);
  const camera = sortCameraFrames(frames.filter((item) => item.videoId === seed.videoId));
  const direction = side === "forward" ? 1 : -1;
  const count =
    range.unit === "frames" ? range.value : Math.min(MAX_PROPAGATION_RANGE.frames, camera.length);
  const stepEnd = cameraStepTarget(camera, seedNs, direction, count);
  if (stepEnd == undefined) {
    return [];
  }
  let endNs = stepEnd;
  if (range.unit === "seconds") {
    const rangeNs = secondsToNs(range.value);
    const timeEnd = side === "forward" ? seedNs + rangeNs : seedNs - rangeNs;
    endNs = side === "forward" ? minNs(endNs, timeEnd) : maxNs(endNs, timeEnd);
  }
  return camera.filter((item) => {
    const time = BigInt(item.logTimeNs);
    return side === "forward" ? time > seedNs && time <= endNs : time < seedNs && time >= endNs;
  });
}

/**
 * About how many frames a range of seconds covers on a camera of `fps`, before the per-side cap;
 * undefined when the frame rate is unknown.
 */
export function estimatedRangeFrames(seconds: number, fps: number | undefined): number | undefined {
  return fps != undefined && fps > 0 ? Math.round(seconds * fps) : undefined;
}

/**
 * The frame rate of one camera from the frames listed so far: the median gap between neighbouring
 * frames, so windows not read yet (long gaps) do not skew it. Undefined with fewer than two frames.
 */
export function measuredCameraFps(
  frames: readonly SegmentationFrame[],
  videoId: string,
): number | undefined {
  const times = sortCameraFrames(frames.filter((item) => item.videoId === videoId)).map((item) =>
    BigInt(item.logTimeNs),
  );
  const gaps: bigint[] = [];
  for (let index = 1; index < times.length; index++) {
    gaps.push(times[index]! - times[index - 1]!);
  }
  if (gaps.length === 0) {
    return undefined;
  }
  gaps.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const median = Number(gaps[Math.floor(gaps.length / 2)]!);
  return median > 0 ? 1e9 / median : undefined;
}

const minNs = (a: bigint, b: bigint) => (a < b ? a : b);
const maxNs = (a: bigint, b: bigint) => (a > b ? a : b);

function secondsToNs(seconds: number): bigint {
  // Whole milliseconds (see PATTERNS), so the product is exact.
  return BigInt(Math.round(seconds * 1000)) * 1_000_000n;
}
