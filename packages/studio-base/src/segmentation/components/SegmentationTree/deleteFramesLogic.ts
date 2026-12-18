// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { cameraStepTarget, sortCameraFrames } from "../../cameraFrames";
import type { SegmentationDocument, SegmentationFrame } from "../../types";

/** The most frames either side of the current one a single delete may reach. */
export const MAX_DELETE_FRAMES_SIDE = 200;

export type DeleteFramesScope = "camera" | "all";

const compareNs = (a: string, b: string): number => {
  const left = BigInt(a);
  const right = BigInt(b);
  return left < right ? -1 : left > right ? 1 : 0;
};

/**
 * A whole number of frames between 0 and the per-side limit, or undefined for anything else
 * (empty, negative, fractional, too large, not a number).
 */
export function parseFrameCount(value: string): number | undefined {
  if (!/^\d+$/.test(value.trim())) {
    return undefined;
  }
  const count = Number(value);
  return count <= MAX_DELETE_FRAMES_SIDE ? count : undefined;
}

/**
 * The current frame plus up to `before` earlier and `after` later frames of its camera, in time
 * order, one per log time. Stepping uses the same functions as the playback bar, so a span ends
 * where the camera's frames end. Frames the document does not list yet are not in the result.
 */
export function framesAroundCurrent(
  document: SegmentationDocument,
  currentFrameId: string | undefined,
  before: number,
  after: number,
): SegmentationFrame[] {
  const current = document.frames.find((frame) => frame.id === currentFrameId);
  if (!current) {
    return [];
  }
  const camera = sortCameraFrames(
    document.frames.filter((frame) => frame.videoId === current.videoId),
  );
  const currentNs = BigInt(current.logTimeNs);
  const from =
    before > 0 ? (cameraStepTarget(camera, currentNs, -1, before) ?? currentNs) : currentNs;
  const to = after > 0 ? (cameraStepTarget(camera, currentNs, 1, after) ?? currentNs) : currentNs;
  return camera.filter((frame) => {
    const time = BigInt(frame.logTimeNs);
    return time >= from && time <= to;
  });
}

/**
 * The frames a delete reaches. For one camera, the current frame and its neighbours. For all
 * cameras, every frame of every open camera (`isOpen`, the current camera always) inside the time
 * span those neighbours cover. A closed camera's frames stay in the document, but its panel is
 * gone, so the delete leaves them alone.
 */
export function framesToDelete(
  document: SegmentationDocument,
  currentFrameId: string | undefined,
  before: number,
  after: number,
  scope: DeleteFramesScope,
  isOpen: (videoId: string) => boolean = () => true,
): { frames: SegmentationFrame[]; cameras: number } {
  const own = framesAroundCurrent(document, currentFrameId, before, after);
  const first = own[0];
  const last = own.at(-1);
  if (scope === "camera" || !first || !last) {
    return { frames: own, cameras: own.length > 0 ? 1 : 0 };
  }
  const byCamera = new Map<string, SegmentationFrame[]>();
  for (const frame of document.frames) {
    if (
      (frame.videoId === first.videoId || isOpen(frame.videoId)) &&
      compareNs(frame.logTimeNs, first.logTimeNs) >= 0 &&
      compareNs(frame.logTimeNs, last.logTimeNs) <= 0
    ) {
      byCamera.set(frame.videoId, [...(byCamera.get(frame.videoId) ?? []), frame]);
    }
  }
  const frames = [...byCamera.values()].flatMap((list) => sortCameraFrames(list));
  return { frames, cameras: new Set(frames.map((frame) => frame.videoId)).size };
}
