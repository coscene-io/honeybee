// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { PinholeCameraModel } from "@foxglove/den/image";

import {
  type ImageRotation,
  type NormalizedFrustum,
  type UndistortedPlaneBounds,
  hasNonZeroDistortion,
} from "./ImageViewTransform";

/**
 * CPU copy of the mask fragment shader's projection (`FAST_IMAGE_MASK_FRAGMENT_SHADER`).
 * Screen uv is the backing-store uv: (0, 0) is the top left, the same as `vScreenUv`.
 * Returns the raw image pixel the shader would sample, or undefined where the shader draws the
 * background and therefore no mask (outside the image, or outside the distorted plane).
 */
export function compositorImagePixel(args: {
  screenU: number;
  screenV: number;
  frustum: NormalizedFrustum;
  rotation: ImageRotation;
  cameraModel: PinholeCameraModel | undefined;
  planeBounds: UndistortedPlaneBounds | undefined;
  sourceWidth: number;
  sourceHeight: number;
}): { x: number; y: number } | undefined {
  const { frustum, rotation, cameraModel: model, planeBounds, sourceWidth, sourceHeight } = args;
  const vx = frustum.left + (frustum.right - frustum.left) * args.screenU;
  const vy = frustum.top + (frustum.bottom - frustum.top) * args.screenV;
  let px: number;
  let py: number;
  if (rotation === 0) {
    px = vx;
    py = -vy;
  } else if (rotation === 90) {
    px = -vy;
    py = -vx;
  } else if (rotation === 180) {
    px = -vx;
    py = vy;
  } else {
    px = vy;
    py = vx;
  }

  const distorted = hasNonZeroDistortion(model);
  if (distorted && planeBounds) {
    if (
      px < planeBounds.minX ||
      px > planeBounds.maxX ||
      py < planeBounds.minY ||
      py > planeBounds.maxY
    ) {
      return undefined;
    }
  }
  if (distorted && model) {
    const D = model.D;
    const k1 = D[0];
    const k2 = D[1];
    const p1 = D[2];
    const p2 = D[3];
    const k3 = D[4];
    const k4 = D[5];
    const k5 = D[6];
    const k6 = D[7];
    const xx = px * px;
    const yy = py * py;
    const xy = px * py;
    const r2 = xx + yy;
    const r4 = r2 * r2;
    const r6 = r4 * r2;
    const denom = 1 + k4 * r2 + k5 * r4 + k6 * r6;
    if (Math.abs(denom) < 1e-6) {
      return undefined;
    }
    const cdist = (1 + k1 * r2 + k2 * r4 + k3 * r6) / denom;
    const dx = 2 * p1 * xy + p2 * (r2 + 2 * xx);
    const dy = p1 * (r2 + 2 * yy) + 2 * p2 * xy;
    px = px * cdist + dx;
    py = py * cdist + dy;
  }

  const fx = model ? model.K[0] : 500;
  const fy = model ? model.K[4] : 500;
  const cx = model ? model.K[2] : sourceWidth / 2;
  const cy = model ? model.K[5] : sourceHeight / 2;
  const modelW = model ? model.width : sourceWidth;
  const modelH = model ? model.height : sourceHeight;
  if (!(modelW > 0) || !(modelH > 0)) {
    return undefined;
  }
  const rawU = (px * fx + cx) / modelW;
  const rawV = (py * fy + cy) / modelH;
  if (rawU < 0 || rawU > 1 || rawV < 0 || rawV > 1) {
    return undefined;
  }
  return { x: rawU * modelW, y: rawV * modelH };
}
