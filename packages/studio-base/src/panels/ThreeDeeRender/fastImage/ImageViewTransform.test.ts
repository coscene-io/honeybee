// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as THREE from "three";

import { PinholeCameraModel } from "@foxglove/den/image";

import {
  ImageViewTransform,
  createFallbackCameraInfo,
  hasNonZeroDistortion,
  type ImageRotation,
} from "./ImageViewTransform";
import { ImageModeCamera } from "../renderables/ImageMode/ImageModeCamera";
import { normalizeCameraInfo } from "../renderables/projections";
import type { CameraInfo } from "../ros";

function projectViaImageModeCamera(
  camera: ImageModeCamera,
  model: PinholeCameraModel,
  canvasWidth: number,
  canvasHeight: number,
  px: number,
  py: number,
): { x: number; y: number } {
  camera.updateMatrixWorld(true);
  const worldPt = new THREE.Vector3();
  model.projectPixelTo3dPlane(worldPt, { x: px, y: py });
  worldPt.project(camera);
  return {
    x: (worldPt.x * 0.5 + 0.5) * canvasWidth,
    y: (0.5 - worldPt.y * 0.5) * canvasHeight,
  };
}

function makeDistortedCameraInfo(k1: number): CameraInfo {
  return normalizeCameraInfo({
    header: { seq: 0, stamp: { sec: 0, nsec: 0 }, frame_id: "cam" },
    width: 1280,
    height: 720,
    distortion_model: "plumb_bob",
    D: [k1, 0, 0, 0, 0],
    K: [600, 0, 640, 0, 600, 360, 0, 0, 1],
    R: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    P: [600, 0, 640, 0, 0, 600, 360, 0, 0, 0, 1, 0],
  });
}

describe("ImageViewTransform", () => {
  const rotations: readonly ImageRotation[] = [0, 90, 180, 270];
  const flips: readonly [boolean, boolean][] = [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ];

  it.each(
    rotations.flatMap((rotation) =>
      flips.map(([flipHorizontal, flipVertical]) => ({
        rotation,
        flipHorizontal,
        flipVertical,
      })),
    ),
  )(
    "matches ImageModeCamera pixel projection for rotation=$rotation flipH=$flipHorizontal flipV=$flipVertical with zoom and pan",
    ({ rotation, flipHorizontal, flipVertical }) => {
      const imgW = 1920;
      const imgH = 1080;
      const canvasW = 640;
      const canvasH = 480;

      const info = createFallbackCameraInfo(imgW, imgH);
      const model = new PinholeCameraModel(info);

      const camera = new ImageModeCamera();
      camera.setCanvasSize(canvasW, canvasH);
      camera.setRotation(rotation);
      camera.setFlipHorizontal(flipHorizontal);
      camera.setFlipVertical(flipVertical);
      camera.updateCamera(model);

      const transform = new ImageViewTransform();
      transform.setCanvasSize(canvasW, canvasH);
      transform.setImageDimensions(imgW, imgH);
      transform.setRotation(rotation);
      transform.setFlipHorizontal(flipHorizontal);
      transform.setFlipVertical(flipVertical);

      // Apply cursor-centered zoom and pan on both
      camera.updateZoomFromWheel(2.25, new THREE.Vector2(210, 130));
      transform.zoomAt(2.25, 210, 130);

      const panOffset = new THREE.Vector2();
      camera.getPanOffset(panOffset);
      camera.setPanOffset(panOffset.clone().add(new THREE.Vector2(-35, 42)));
      transform.panBy(-35, 42);

      expect(transform.getEffectiveScale()).toBeCloseTo(camera.getEffectiveScale(), 6);

      const samplePixels: readonly [number, number][] = [
        [0, 0],
        [imgW, 0],
        [0, imgH],
        [imgW, imgH],
        [imgW / 2, imgH / 2],
        [432, 789],
      ];

      const out = { x: 0, y: 0 };
      const roundTrip = { x: 0, y: 0 };
      for (const [px, py] of samplePixels) {
        const expected = projectViaImageModeCamera(camera, model, canvasW, canvasH, px, py);
        transform.imagePixelToCanvas(out, px, py);
        expect(out.x).toBeCloseTo(expected.x, 3);
        expect(out.y).toBeCloseTo(expected.y, 3);

        transform.canvasToImagePixel(roundTrip, out.x, out.y);
        expect(roundTrip.x).toBeCloseTo(px, 3);
        expect(roundTrip.y).toBeCloseTo(py, 3);
      }
    },
  );

  it("keeps cursor point fixed during cursor-centered wheel zoom and clamps to [0.5, 50]", () => {
    const transform = new ImageViewTransform();
    transform.setCanvasSize(800, 600);
    transform.setImageDimensions(1600, 1200);

    const anchorCanvasX = 275;
    const anchorCanvasY = 410;
    const beforeImg = transform.canvasToImagePixel({ x: 0, y: 0 }, anchorCanvasX, anchorCanvasY);

    transform.zoomAt(2.5, anchorCanvasX, anchorCanvasY);
    expect(transform.hasModifiedView()).toBe(true);
    expect(transform.getUserZoom()).toBeCloseTo(2.5, 6);

    const afterImg = transform.canvasToImagePixel({ x: 0, y: 0 }, anchorCanvasX, anchorCanvasY);
    expect(afterImg.x).toBeCloseTo(beforeImg.x, 4);
    expect(afterImg.y).toBeCloseTo(beforeImg.y, 4);

    // Upper clamp at 50x
    transform.zoomAt(100, anchorCanvasX, anchorCanvasY);
    expect(transform.getUserZoom()).toBe(50);

    // Lower clamp at 0.5x
    transform.zoomAt(0.001, anchorCanvasX, anchorCanvasY);
    expect(transform.getUserZoom()).toBe(0.5);

    // Reset restores clean unmodified view
    expect(transform.resetModifications()).toBe(true);
    expect(transform.hasModifiedView()).toBe(false);
    expect(transform.getUserZoom()).toBe(1);
    expect(transform.getPanOffset()).toEqual({ x: 0, y: 0 });
  });

  it("computes closed-form O(1) getNativeImageView for undistorted cameras and returns undefined when lens distortion warps >0.5px", () => {
    const transform = new ImageViewTransform();
    transform.setCanvasSize(800, 600);
    transform.setImageDimensions(1280, 720);

    const undistortedView = transform.getNativeImageView();
    expect(undistortedView).toBeDefined();
    expect(undistortedView?.width).toBe(800);
    expect(undistortedView?.height).toBe(600);
    expect(undistortedView?.imageWidth).toBe(1280);
    expect(undistortedView?.imageHeight).toBe(720);

    // Verify matrix maps native image corners identically to imagePixelToCanvas
    const m = undistortedView!.matrix;
    const projected = transform.imagePixelToCanvas({ x: 0, y: 0 }, 1280, 720);
    expect(m[0] * 1280 + m[2] * 720 + m[4]).toBeCloseTo(projected.x, 4);
    expect(m[1] * 1280 + m[3] * 720 + m[5]).toBeCloseTo(projected.y, 4);

    // Strongly distorted plumb_bob camera warps > 0.5px from affine -> undefined
    transform.setCameraInfo(makeDistortedCameraInfo(-0.35));
    expect(transform.hasDistortion()).toBe(true);
    expect(hasNonZeroDistortion(transform.getCameraModel())).toBe(true);
    expect(transform.getNativeImageView()).toBeUndefined();

    // Clearing calibration restores undistorted fallback affine view
    transform.setCameraInfo(undefined);
    expect(transform.hasDistortion()).toBe(false);
    expect(transform.getNativeImageView()).toBeDefined();
  });

  it.each([
    ["cleared", undefined],
    ["invalid", { ...makeDistortedCameraInfo(-0.1), width: 0 }],
  ] as const)("fits the current image after calibration is %s", (_reason, nextInfo) => {
    const transform = new ImageViewTransform();
    transform.setCanvasSize(640, 480);
    transform.setImageDimensions(640, 480);
    transform.setCameraInfo(makeDistortedCameraInfo(-0.1));
    transform.setImageDimensions(1280, 720);
    expect(transform.hasDistortion()).toBe(true);

    transform.setCameraInfo(nextInfo);
    expect(transform.setImageDimensions(1280, 720)).toBe(false);
    // A 16:9 frame fits the 4:3 canvas with 60px bars above and below.
    const [scaleX, , , scaleY, left, top] = transform.getAffineMatrix()!;
    expect(scaleX).toBeCloseTo(0.5);
    expect(scaleY).toBeCloseTo(0.5);
    expect(left).toBeCloseTo(0);
    expect(top).toBeCloseTo(60);
    const center = transform.imagePixelToCanvas({ x: 0, y: 0 }, 640, 360);
    expect(center.x).toBeCloseTo(320);
    expect(center.y).toBeCloseTo(240);
  });

  it("round-trips imagePixelToCanvas <-> canvasToImagePixel under radial distortion", () => {
    const transform = new ImageViewTransform();
    transform.setCanvasSize(960, 540);
    transform.setImageDimensions(1280, 720);
    transform.setCameraInfo(makeDistortedCameraInfo(-0.22));

    const canvasPt = transform.imagePixelToCanvas({ x: 0, y: 0 }, 320, 180);
    const backPt = transform.canvasToImagePixel({ x: 0, y: 0 }, canvasPt.x, canvasPt.y);
    expect(backPt.x).toBeCloseTo(320, 1);
    expect(backPt.y).toBeCloseTo(180, 1);
  });

  it("does not bump version when setting identical dimensions or identical CameraInfo", () => {
    const transform = new ImageViewTransform();
    transform.setCanvasSize(640, 480);
    transform.setImageDimensions(1920, 1080);
    const v1 = transform.getVersion();

    expect(transform.setCanvasSize(640, 480)).toBe(false);
    expect(transform.setImageDimensions(1920, 1080)).toBe(false);
    expect(transform.getVersion()).toBe(v1);

    const infoA = makeDistortedCameraInfo(-0.1);
    const infoB = makeDistortedCameraInfo(-0.1);
    expect(transform.setCameraInfo(infoA)).toBe(true);
    const v2 = transform.getVersion();
    expect(transform.setCameraInfo(infoB)).toBe(false);
    expect(transform.getVersion()).toBe(v2);
  });
});
