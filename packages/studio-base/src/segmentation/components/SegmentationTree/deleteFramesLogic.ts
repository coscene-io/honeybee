// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { SegmentationDocument, SegmentationFrame } from "../../types";

/** The most frames either side of the current one a single delete may reach. */
export const MAX_DELETE_FRAMES_SIDE = 200;

/**
 * The current frame plus up to `before` earlier and `after` later frames of the same camera, in
 * time order. Frames the document does not list yet are not in the result.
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
  const sameCamera = document.frames
    .filter((frame) => frame.videoId === current.videoId)
    .sort((a, b) => (BigInt(a.logTimeNs) < BigInt(b.logTimeNs) ? -1 : 1));
  const at = sameCamera.findIndex((frame) => frame.id === current.id);
  return sameCamera.slice(Math.max(0, at - Math.max(0, before)), at + Math.max(0, after) + 1);
}
