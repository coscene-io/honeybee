// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  MAX_MASK_SLOTS as CODEC_MAX_SLOTS,
  planeBytes,
} from "@foxglove/studio-base/segmentation/maskOverlay/maskPlanes";

import {
  ImageViewTransform,
  createFallbackCameraInfo,
  type ImageRotation,
} from "./ImageViewTransform";
import { FAST_IMAGE_MASK_FRAGMENT_SHADER, MAX_MASK_SLOTS, maskPlaneBytes } from "./compositeMask";
import { compositorImagePixel } from "./compositeMaskMath";
import { normalizeCameraInfo } from "../renderables/projections";
import type { CameraInfo } from "../ros";

const CANVAS_W = 640;
const CANVAS_H = 480;
const IMAGE_W = 1280;
const IMAGE_H = 720;

function distortedInfo(): CameraInfo {
  return normalizeCameraInfo({
    header: { seq: 0, stamp: { sec: 0, nsec: 0 }, frame_id: "cam" },
    width: IMAGE_W,
    height: IMAGE_H,
    distortion_model: "plumb_bob",
    D: [-0.15, 0.01, 0.001, -0.001, 0.02, 0, 0, 0],
    K: [600, 0, 640, 0, 600, 360, 0, 0, 1],
    R: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    P: [600, 0, 640, 0, 0, 600, 360, 0, 0, 0, 1, 0],
  });
}

function view(options: {
  rotation?: ImageRotation;
  flipHorizontal?: boolean;
  flipVertical?: boolean;
  distorted?: boolean;
  zoom?: number;
  pan?: readonly [number, number];
}): ImageViewTransform {
  const transform = new ImageViewTransform();
  transform.setCanvasSize(CANVAS_W, CANVAS_H);
  transform.setImageDimensions(IMAGE_W, IMAGE_H);
  transform.setCameraInfo(
    options.distorted === true ? distortedInfo() : createFallbackCameraInfo(IMAGE_W, IMAGE_H),
  );
  transform.setRotation(options.rotation ?? 0);
  transform.setFlipHorizontal(options.flipHorizontal ?? false);
  transform.setFlipVertical(options.flipVertical ?? false);
  if (options.zoom != undefined) {
    transform.zoomAt(options.zoom, CANVAS_W / 2, CANVAS_H / 2);
  }
  if (options.pan != undefined) {
    transform.panBy(options.pan[0], options.pan[1]);
  }
  return transform;
}

function expectAligned(transform: ImageViewTransform): void {
  const model = transform.getCameraModel()!;
  const planeBounds = transform.getUndistortedPlaneBounds();
  let matched = 0;
  for (let y = 8; y < CANVAS_H; y += 24) {
    for (let x = 8; x < CANVAS_W; x += 24) {
      const cpu = { x: 0, y: 0 };
      transform.canvasToImagePixel(cpu, x, y);
      const gpu = compositorImagePixel({
        screenU: x / CANVAS_W,
        screenV: y / CANVAS_H,
        frustum: transform.getFrustum(),
        rotation: transform.getRotation(),
        cameraModel: model,
        planeBounds,
        sourceWidth: IMAGE_W,
        sourceHeight: IMAGE_H,
      });
      if (gpu) {
        expect(gpu.x).toBeCloseTo(cpu.x, 5);
        expect(gpu.y).toBeCloseTo(cpu.y, 5);
        matched += 1;
      } else {
        const outsideImage =
          cpu.x < -1e-3 ||
          cpu.y < -1e-3 ||
          cpu.x > model.width + 1e-3 ||
          cpu.y > model.height + 1e-3;
        const plane = { x: 0, y: 0 };
        transform.canvasToNormalizedPlane(plane, x, y);
        const outsidePlane =
          planeBounds != undefined &&
          (plane.x < planeBounds.minX ||
            plane.x > planeBounds.maxX ||
            plane.y < planeBounds.minY ||
            plane.y > planeBounds.maxY);
        expect(outsideImage || outsidePlane).toBe(true);
      }
    }
  }
  expect(matched).toBeGreaterThanOrEqual(20);
}

describe("compositorImagePixel", () => {
  it.each([
    { rotation: 0 as const },
    { rotation: 90 as const },
    { rotation: 180 as const },
    { rotation: 270 as const },
    { rotation: 0 as const, flipHorizontal: true },
    { rotation: 0 as const, flipVertical: true },
    { rotation: 90 as const, flipHorizontal: true, flipVertical: true },
    { rotation: 0 as const, zoom: 2, pan: [30, -20] as const },
    { rotation: 180 as const, distorted: true },
    { rotation: 0 as const, distorted: true, zoom: 1.5 },
    { rotation: 270 as const, distorted: true, flipHorizontal: true },
  ])("matches ImageViewTransform for %j", (options) => {
    expectAligned(view(options));
  });

  it("keeps the mask shader on the same projection and transposed fetch", () => {
    expect(FAST_IMAGE_MASK_FRAGMENT_SHADER).toContain("vec2 pixel = rawUv * uMaskSize");
    expect(FAST_IMAGE_MASK_FRAGMENT_SHADER).toContain("ivec2 t = ivec2(p.y, p.x)");
    expect(FAST_IMAGE_MASK_FRAGMENT_SHADER).toContain("p = vec2(vx, -vy)");
    expect(FAST_IMAGE_MASK_FRAGMENT_SHADER).toContain("p = vec2(-vy, -vx)");
    expect(FAST_IMAGE_MASK_FRAGMENT_SHADER).toContain("p = vec2(-vx, vy)");
    expect(FAST_IMAGE_MASK_FRAGMENT_SHADER).toContain("p = vec2(vy, vx)");
    expect(FAST_IMAGE_MASK_FRAGMENT_SHADER).toContain("fwidth(pixel)");
    expect(MAX_MASK_SLOTS).toBe(CODEC_MAX_SLOTS);
    expect(maskPlaneBytes(8, 4, 1)).toBe(planeBytes(8, 4, 1));
    expect(maskPlaneBytes(8, 4, 40)).toBe(planeBytes(8, 4, 40));
  });
});
