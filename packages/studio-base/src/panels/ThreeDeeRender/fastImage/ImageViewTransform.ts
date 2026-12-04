// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers JS #private to WeakMap lookups; TS private compiles to direct V8 hidden-class slots on hot render paths. */

import { PinholeCameraModel } from "@foxglove/den/image";
import type { NativeImageView } from "@foxglove/studio-base/segmentation/nativeImageTransform";

import { DEFAULT_FOCAL_LENGTH } from "../renderables/ImageMode/constants";
import { cameraInfosEqual, normalizeCameraInfo } from "../renderables/projections";
import type { CameraInfo } from "../ros";

const MIN_USER_ZOOM = 0.5;
const MAX_USER_ZOOM = 50;
const AFFINE_TOLERANCE_PX = 0.5;

export type ImageRotation = 0 | 90 | 180 | 270;

export type Affine2DMatrix = [number, number, number, number, number, number];

/** Normalized frustum edges on the z=1 camera plane (near factor divided out). */
export type NormalizedFrustum = Readonly<{
  left: number;
  right: number;
  top: number;
  bottom: number;
}>;

/** Bounds of the distorted image projected onto the undistorted z=1 plane. */
export type UndistortedPlaneBounds = Readonly<{
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}>;

const tempPoint2 = { x: 0, y: 0 };
const tempPoint3 = { x: 0, y: 0, z: 0 };

export function hasNonZeroDistortion(model: PinholeCameraModel | undefined): boolean {
  if (model == undefined) {
    return false;
  }
  for (const coeff of model.D) {
    if (coeff !== 0) {
      return true;
    }
  }
  return false;
}

export function createFallbackCameraInfo(width: number, height: number): CameraInfo {
  const cx = width / 2;
  const cy = height / 2;
  const fx = DEFAULT_FOCAL_LENGTH;
  const fy = DEFAULT_FOCAL_LENGTH;
  return normalizeCameraInfo({
    header: { seq: 0, stamp: { sec: 0, nsec: 0 }, frame_id: "" },
    height,
    width,
    distortion_model: "",
    R: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    D: [],
    // prettier-ignore
    K: [
      fx, 0, cx,
      0, fy, cy,
      0, 0, 1,
    ],
    // prettier-ignore
    P: [
      fx, 0, cx, 0,
      0, fy, cy, 0,
      0, 0, 1, 0,
    ],
  });
}

/**
 * Exact 2D mathematical equivalent of `ImageModeCamera` + `ImageRenderable` projection,
 * without Three.js Matrix4 allocations or 10,201-vertex geometry scans.
 */
export class ImageViewTransform {
  private canvasWidth = 0;
  private canvasHeight = 0;
  private imageWidth = 0;
  private imageHeight = 0;

  private calibrationInfo: CameraInfo | undefined;
  private calibrationModel: PinholeCameraModel | undefined;
  private fallbackModel: PinholeCameraModel | undefined;
  private fallbackWidth = 0;
  private fallbackHeight = 0;

  private rotation: ImageRotation = 0;
  private flipHorizontal = false;
  private flipVertical = false;

  private panOffsetX = 0;
  private panOffsetY = 0;
  private userZoom = 1;
  private viewModified = false;

  private aspectZoomX = 1;
  private aspectZoomY = 1;
  private frustum: NormalizedFrustum = { left: -1, right: 1, top: 1, bottom: -1 };

  private version = 0;
  private cachedNativeViewVersion = -1;
  private cachedNativeView: NativeImageView | undefined;
  private cachedBoundsModel: PinholeCameraModel | undefined;
  private cachedBounds: UndistortedPlaneBounds | undefined;

  public getVersion(): number {
    return this.version;
  }

  public getCanvasWidth(): number {
    return this.canvasWidth;
  }

  public getCanvasHeight(): number {
    return this.canvasHeight;
  }

  public getImageWidth(): number {
    return this.imageWidth;
  }

  public getImageHeight(): number {
    return this.imageHeight;
  }

  public getRotation(): ImageRotation {
    return this.rotation;
  }

  public getFlipHorizontal(): boolean {
    return this.flipHorizontal;
  }

  public getFlipVertical(): boolean {
    return this.flipVertical;
  }

  public getUserZoom(): number {
    return this.userZoom;
  }

  public hasModifiedView(): boolean {
    return this.viewModified;
  }

  public getCameraModel(): PinholeCameraModel | undefined {
    return this.calibrationModel ?? this.fallbackModel;
  }

  public hasDistortion(): boolean {
    return hasNonZeroDistortion(this.getCameraModel());
  }

  public getFrustum(): NormalizedFrustum {
    return this.frustum;
  }

  public setCanvasSize(width: number, height: number): boolean {
    const safeW = Number.isFinite(width) && width > 0 ? width : 0;
    const safeH = Number.isFinite(height) && height > 0 ? height : 0;
    if (safeW === this.canvasWidth && safeH === this.canvasHeight) {
      return false;
    }
    this.canvasWidth = safeW;
    this.canvasHeight = safeH;
    this.recompute();
    return true;
  }

  public setImageDimensions(width: number, height: number): boolean {
    const safeW = Number.isFinite(width) && width > 0 ? width : 0;
    const safeH = Number.isFinite(height) && height > 0 ? height : 0;
    if (safeW === this.imageWidth && safeH === this.imageHeight) {
      return false;
    }
    this.imageWidth = safeW;
    this.imageHeight = safeH;
    if (
      this.calibrationModel == undefined &&
      safeW > 0 &&
      safeH > 0 &&
      (this.fallbackWidth !== safeW || this.fallbackHeight !== safeH)
    ) {
      this.fallbackWidth = safeW;
      this.fallbackHeight = safeH;
      this.fallbackModel = new PinholeCameraModel(createFallbackCameraInfo(safeW, safeH));
    }
    this.recompute();
    return true;
  }

  public setCameraInfo(info: CameraInfo | undefined): boolean {
    if (cameraInfosEqual(this.calibrationInfo, info)) {
      return false;
    }
    this.calibrationInfo = info;
    if (info == undefined) {
      this.calibrationModel = undefined;
      if (this.imageWidth > 0 && this.imageHeight > 0 && this.fallbackModel == undefined) {
        this.fallbackWidth = this.imageWidth;
        this.fallbackHeight = this.imageHeight;
        this.fallbackModel = new PinholeCameraModel(
          createFallbackCameraInfo(this.imageWidth, this.imageHeight),
        );
      }
    } else {
      try {
        this.calibrationModel = new PinholeCameraModel(info);
      } catch {
        this.calibrationModel = undefined;
      }
    }
    this.recompute();
    return true;
  }

  public setRotation(rotation: ImageRotation): boolean {
    let valid: ImageRotation;
    switch (rotation) {
      case 0:
      case 90:
      case 180:
      case 270:
        valid = rotation;
        break;
      default:
        valid = 0;
        break;
    }
    if (valid === this.rotation) {
      return false;
    }
    this.rotation = valid;
    this.panOffsetX = 0;
    this.panOffsetY = 0;
    this.userZoom = 1;
    this.viewModified = false;
    this.recompute();
    return true;
  }

  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  public setFlipHorizontal(flipHorizontal: boolean): boolean {
    if (flipHorizontal === this.flipHorizontal) {
      return false;
    }
    this.flipHorizontal = flipHorizontal;
    this.panOffsetX = 0;
    this.panOffsetY = 0;
    this.userZoom = 1;
    this.viewModified = false;
    this.recompute();
    return true;
  }

  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  public setFlipVertical(flipVertical: boolean): boolean {
    if (flipVertical === this.flipVertical) {
      return false;
    }
    this.flipVertical = flipVertical;
    this.panOffsetX = 0;
    this.panOffsetY = 0;
    this.userZoom = 1;
    this.viewModified = false;
    this.recompute();
    return true;
  }

  public resetModifications(): boolean {
    const changed =
      this.panOffsetX !== 0 || this.panOffsetY !== 0 || this.userZoom !== 1 || this.viewModified;
    this.panOffsetX = 0;
    this.panOffsetY = 0;
    this.userZoom = 1;
    this.viewModified = false;
    if (changed) {
      this.recompute();
    }
    return changed;
  }

  public getPanOffset(): { x: number; y: number } {
    return { x: this.panOffsetX, y: this.panOffsetY };
  }

  public setPanOffset(x: number, y: number): boolean {
    if (x === this.panOffsetX && y === this.panOffsetY) {
      return false;
    }
    this.panOffsetX = x;
    this.panOffsetY = y;
    this.viewModified = true;
    this.recompute();
    return true;
  }

  public panBy(dx: number, dy: number): boolean {
    if (dx === 0 && dy === 0) {
      return false;
    }
    return this.setPanOffset(this.panOffsetX + dx, this.panOffsetY + dy);
  }

  public zoomAt(ratio: number, canvasX: number, canvasY: number): boolean {
    if (!Number.isFinite(ratio) || ratio <= 0) {
      return false;
    }
    const newZoom = Math.min(MAX_USER_ZOOM, Math.max(MIN_USER_ZOOM, this.userZoom * ratio));
    const finalRatio = newZoom / this.userZoom;
    const halfWidth = this.canvasWidth / 2;
    const halfHeight = this.canvasHeight / 2;
    this.panOffsetX = (halfWidth + this.panOffsetX - canvasX) * finalRatio - halfWidth + canvasX;
    this.panOffsetY = (halfHeight + this.panOffsetY - canvasY) * finalRatio - halfHeight + canvasY;
    this.userZoom = newZoom;
    this.viewModified = true;
    this.recompute();
    return true;
  }

  /** Ratio of CSS pixels per image pixel, matching `ImageModeCamera.getEffectiveScale()`. */
  public getEffectiveScale(): number {
    const model = this.getCameraModel();
    if (!model || this.canvasWidth <= 0 || this.canvasHeight <= 0) {
      return 1;
    }
    let cw = this.canvasWidth;
    let ch = this.canvasHeight;
    if (this.rotation === 90 || this.rotation === 270) {
      const tmp = cw;
      cw = ch;
      ch = tmp;
    }
    return Math.min((cw / model.width) * this.aspectZoomX, (ch / model.height) * this.aspectZoomY);
  }

  /** Map undistorted z=1 camera plane point `(xu, yu)` to canvas CSS pixel `(x, y)`. */
  public normalizedPlaneToCanvas(
    out: { x: number; y: number },
    xu: number,
    yu: number,
  ): { x: number; y: number } {
    let vx: number;
    let vy: number;
    switch (this.rotation) {
      case 0:
        vx = xu;
        vy = -yu;
        break;
      case 90:
        vx = -yu;
        vy = -xu;
        break;
      case 180:
        vx = -xu;
        vy = yu;
        break;
      case 270:
        vx = yu;
        vy = xu;
        break;
    }
    const { left, right, top, bottom } = this.frustum;
    const spanX = right - left;
    const spanY = top - bottom;
    out.x = spanX !== 0 ? ((vx - left) / spanX) * this.canvasWidth : 0;
    out.y = spanY !== 0 ? ((top - vy) / spanY) * this.canvasHeight : 0;
    return out;
  }

  /** Map canvas CSS pixel `(canvasX, canvasY)` back to undistorted z=1 camera plane `(xu, yu)`. */
  public canvasToNormalizedPlane(
    out: { x: number; y: number },
    canvasX: number,
    canvasY: number,
  ): { x: number; y: number } {
    if (this.canvasWidth <= 0 || this.canvasHeight <= 0) {
      out.x = 0;
      out.y = 0;
      return out;
    }
    const { left, right, top, bottom } = this.frustum;
    const vx = left + (canvasX / this.canvasWidth) * (right - left);
    const vy = top - (canvasY / this.canvasHeight) * (top - bottom);
    switch (this.rotation) {
      case 0:
        out.x = vx;
        out.y = -vy;
        break;
      case 90:
        out.x = -vy;
        out.y = -vx;
        break;
      case 180:
        out.x = -vx;
        out.y = vy;
        break;
      case 270:
        out.x = vy;
        out.y = vx;
        break;
    }
    return out;
  }

  /** Map raw image pixel `(px, py)` (including lens undistortion when calibrated) to canvas CSS pixel. */
  public imagePixelToCanvas(
    out: { x: number; y: number },
    px: number,
    py: number,
  ): { x: number; y: number } {
    const model = this.getCameraModel();
    if (!model) {
      out.x = px;
      out.y = py;
      return out;
    }
    if (hasNonZeroDistortion(model)) {
      tempPoint2.x = px;
      tempPoint2.y = py;
      model.projectPixelTo3dPlane(tempPoint3, tempPoint2);
      return this.normalizedPlaneToCanvas(out, tempPoint3.x, tempPoint3.y);
    }
    const fx = model.K[0];
    const fy = model.K[4];
    const cx = model.K[2];
    const cy = model.K[5];
    return this.normalizedPlaneToCanvas(out, (px - cx) / fx, (py - cy) / fy);
  }

  /** Map canvas CSS pixel `(canvasX, canvasY)` back to raw image pixel `(px, py)`. */
  public canvasToImagePixel(
    out: { x: number; y: number },
    canvasX: number,
    canvasY: number,
  ): { x: number; y: number } {
    const model = this.getCameraModel();
    if (!model) {
      out.x = canvasX;
      out.y = canvasY;
      return out;
    }
    this.canvasToNormalizedPlane(tempPoint2, canvasX, canvasY);
    let xd = tempPoint2.x;
    let yd = tempPoint2.y;
    if (hasNonZeroDistortion(model)) {
      const [k1, k2, p1, p2, k3, k4, k5, k6] = model.D;
      const xx = xd * xd;
      const yy = yd * yd;
      const xy = xd * yd;
      const r2 = xx + yy;
      const r4 = r2 * r2;
      const r6 = r4 * r2;
      const cdist = (1 + k1 * r2 + k2 * r4 + k3 * r6) / (1 + k4 * r2 + k5 * r4 + k6 * r6);
      const dx = 2 * p1 * xy + p2 * (r2 + 2 * xx);
      const dy = p1 * (r2 + 2 * yy) + 2 * p2 * xy;
      xd = xd * cdist + dx;
      yd = yd * cdist + dy;
    }
    out.x = xd * model.K[0] + model.K[2];
    out.y = yd * model.K[4] + model.K[5];
    return out;
  }

  /**
   * Closed-form 2x3 affine matrix `[a, b, c, d, e, f]` mapping raw image pixels `(x, y)`
   * to canvas CSS pixels `(a*x + c*y + e, b*x + d*y + f)` for Canvas2D `ctx.setTransform`.
   */
  public getAffineMatrix(
    imageWidth = this.imageWidth,
    imageHeight = this.imageHeight,
  ): Affine2DMatrix | undefined {
    const model = this.getCameraModel();
    if (
      !model ||
      this.canvasWidth <= 0 ||
      this.canvasHeight <= 0 ||
      imageWidth <= 0 ||
      imageHeight <= 0
    ) {
      return undefined;
    }
    // Project image corners (0,0), (model.width,0), (0,model.height) in model pixel space,
    // scaled by source image dimensions so `drawImage(source, 0, 0)` matches ImageRenderable UV mapping.
    const origin = { x: 0, y: 0 };
    const right = { x: 0, y: 0 };
    const bottom = { x: 0, y: 0 };
    this.imagePixelToCanvas(origin, 0, 0);
    this.imagePixelToCanvas(right, model.width, 0);
    this.imagePixelToCanvas(bottom, 0, model.height);

    const matrix: Affine2DMatrix = [
      (right.x - origin.x) / imageWidth,
      (right.y - origin.y) / imageWidth,
      (bottom.x - origin.x) / imageHeight,
      (bottom.y - origin.y) / imageHeight,
      origin.x,
      origin.y,
    ];
    if (
      !matrix.every(Number.isFinite) ||
      Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) < 1e-12
    ) {
      return undefined;
    }
    return matrix;
  }

  /**
   * Closed-form O(1) replacement for `cachedNativeImageView` (which scanned 10,201 mesh vertices).
   * Preserves exact parity with `nativeImageTransform.ts`: returns `undefined` whenever lens
   * distortion warps any sampled image point > 0.5 CSS px from the affine matrix.
   */
  public getNativeImageView(): NativeImageView | undefined {
    if (this.cachedNativeViewVersion === this.version) {
      return this.cachedNativeView;
    }
    this.cachedNativeViewVersion = this.version;

    const model = this.getCameraModel();
    const width = this.canvasWidth;
    const height = this.canvasHeight;
    const imageWidth = this.imageWidth;
    const imageHeight = this.imageHeight;
    if (!model || width <= 0 || height <= 0 || imageWidth <= 0 || imageHeight <= 0) {
      this.cachedNativeView = undefined;
      return undefined;
    }

    const matrix = this.getAffineMatrix(imageWidth, imageHeight);
    if (!matrix) {
      this.cachedNativeView = undefined;
      return undefined;
    }

    // Undistorted pinhole cameras are mathematically exact affine transforms (0.0px error).
    if (hasNonZeroDistortion(model)) {
      const SAMPLES = 8;
      const projected = { x: 0, y: 0 };
      for (let iy = 0; iy <= SAMPLES; iy++) {
        const v = iy / SAMPLES;
        const modelY = v * model.height;
        const imgY = v * imageHeight;
        for (let ix = 0; ix <= SAMPLES; ix++) {
          const u = ix / SAMPLES;
          const modelX = u * model.width;
          const imgX = u * imageWidth;
          this.imagePixelToCanvas(projected, modelX, modelY);
          const affX = matrix[0] * imgX + matrix[2] * imgY + matrix[4];
          const affY = matrix[1] * imgX + matrix[3] * imgY + matrix[5];
          if (Math.hypot(projected.x - affX, projected.y - affY) > AFFINE_TOLERANCE_PX) {
            this.cachedNativeView = undefined;
            return undefined;
          }
        }
      }
    }

    this.cachedNativeView = {
      width,
      height,
      imageWidth,
      imageHeight,
      matrix,
    };
    return this.cachedNativeView;
  }

  /**
   * Computes the bounding box of the distorted image on the undistorted z=1 plane
   * (cached per camera model) so the GLSL shader rejects out-of-FOV folded polynomial regions.
   */
  public getUndistortedPlaneBounds(): UndistortedPlaneBounds | undefined {
    const model = this.getCameraModel();
    if (!model) {
      return undefined;
    }
    if (this.cachedBoundsModel === model && this.cachedBounds != undefined) {
      return this.cachedBounds;
    }
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    const STEPS = 32;
    const sample = (px: number, py: number) => {
      tempPoint2.x = px;
      tempPoint2.y = py;
      model.projectPixelTo3dPlane(tempPoint3, tempPoint2);
      if (Number.isFinite(tempPoint3.x) && Number.isFinite(tempPoint3.y)) {
        if (tempPoint3.x < minX) {
          minX = tempPoint3.x;
        }
        if (tempPoint3.x > maxX) {
          maxX = tempPoint3.x;
        }
        if (tempPoint3.y < minY) {
          minY = tempPoint3.y;
        }
        if (tempPoint3.y > maxY) {
          maxY = tempPoint3.y;
        }
      }
    };
    for (let i = 0; i <= STEPS; i++) {
      const t = i / STEPS;
      sample(t * model.width, 0);
      sample(t * model.width, model.height);
      sample(0, t * model.height);
      sample(model.width, t * model.height);
    }
    const bounds: UndistortedPlaneBounds = { minX, maxX, minY, maxY };
    this.cachedBoundsModel = model;
    this.cachedBounds = bounds;
    return bounds;
  }

  private recompute(): void {
    this.version++;
    const model = this.getCameraModel();
    if (!model || this.canvasWidth <= 0 || this.canvasHeight <= 0) {
      return;
    }

    // 1. Aspect zoom (exact match to ImageModeCamera.#updateAspectZoom)
    this.aspectZoomX = this.userZoom;
    this.aspectZoomY = this.userZoom;
    const { width: imgWidth, height: imgHeight } = model;
    const fx = model.P[0];
    const fy = model.P[5];
    let rendererAspect = this.canvasWidth / this.canvasHeight;
    const imageAspect = imgWidth / fx / (imgHeight / fy);
    if (this.rotation === 90 || this.rotation === 270) {
      rendererAspect = 1 / rendererAspect;
    }
    if (imageAspect > rendererAspect) {
      this.aspectZoomY = (this.aspectZoomY / imageAspect) * rendererAspect;
    } else {
      this.aspectZoomX = (this.aspectZoomX / rendererAspect) * imageAspect;
    }

    // 2. Normalized frustum (exact match to ImageModeCamera.#getProjection with near factored out)
    const scale = this.getEffectiveScale();
    const flipPanX = this.flipHorizontal ? -1 : 1;
    const flipPanY = this.flipVertical ? -1 : 1;
    let panX: number;
    let panY: number;
    switch (this.rotation) {
      case 0:
        panX = this.panOffsetX * (fx / fy) * flipPanX;
        panY = this.panOffsetY * flipPanY;
        break;
      case 90:
        panX = this.panOffsetY * (fx / fy) * flipPanY;
        panY = -this.panOffsetX * flipPanX;
        break;
      case 180:
        panX = -this.panOffsetX * (fx / fy) * flipPanX;
        panY = -this.panOffsetY * flipPanY;
        break;
      case 270:
        panX = -this.panOffsetY * (fx / fy) * flipPanY;
        panY = this.panOffsetX * flipPanX;
        break;
    }
    const cx = model.P[2] + panX / scale;
    const cy = model.P[6] + panY / scale;

    const xOffset = ((1 / this.aspectZoomX - 1) * imgWidth) / 2;
    const yOffset = ((1 / this.aspectZoomY - 1) * imgHeight) / 2;

    const left0 = -(cx + xOffset) / fx;
    const right0 = (imgWidth - cx + xOffset) / fx;
    const top0 = (cy + yOffset) / fy;
    const bottom0 = -(imgHeight - cy + yOffset) / fy;

    let left: number;
    let right: number;
    let top: number;
    let bottom: number;
    switch (this.rotation) {
      case 0:
        left = left0;
        right = right0;
        top = top0;
        bottom = bottom0;
        break;
      case 90:
        left = bottom0;
        right = top0;
        top = -left0;
        bottom = -right0;
        break;
      case 180:
        left = -right0;
        right = -left0;
        top = -bottom0;
        bottom = -top0;
        break;
      case 270:
        left = -top0;
        right = -bottom0;
        top = right0;
        bottom = left0;
        break;
    }

    if (this.flipHorizontal) {
      const tmp = left;
      left = right;
      right = tmp;
    }
    if (this.flipVertical) {
      const tmp = top;
      top = bottom;
      bottom = tmp;
    }

    this.frustum = { left, right, top, bottom };
  }
}
