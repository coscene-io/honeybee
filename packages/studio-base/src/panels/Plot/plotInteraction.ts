// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Immutable } from "@foxglove/studio";
import { Bounds, Bounds1D } from "@foxglove/studio-base/types/Bounds";

import type { ChartArea, ChartScales, Scale, ZoomMode } from "./ChartRenderer";
import type { PlotAspectRatioMode } from "./config";

export type ChartPoint = {
  x: number;
  y: number;
};

export type AxisRegion = "x" | "y" | "y1" | "chart";

export type AxisRegionOptions = {
  /**
   * Controls whether the right-side secondary Y-axis region (`"y1"`) is hit-testable.
   * When omitted, defaults to `"enabled"` iff `scales.y1` is defined.
   */
  secondaryYAxis?: "enabled" | "disabled";
};

export type WheelZoomYAxisTarget = "none" | "y" | "y1" | "both";

export type WheelZoomScaleID = "x" | "y" | "y1";

export type WheelZoomResolution = {
  /** Chart.js zoom-plugin direction mode (`"x" | "y" | "xy"`). */
  mode: ZoomMode;
  /** Whether the X-axis participates in this wheel zoom. */
  zoomX: boolean;
  /** Which Y-axis scale(s) participate in this wheel zoom. */
  yAxisTarget: WheelZoomYAxisTarget;
  /** Concrete scale IDs targeted by this wheel zoom. */
  targetScales: readonly WheelZoomScaleID[];
  /** Whether X and primary Y must zoom uniformly to preserve 1:1 pixel aspect ratio. */
  lockAspectRatio: boolean;
};

export type ResolveWheelZoomArgs = {
  point: ChartPoint;
  scales?: Immutable<ChartScales>;
  altKey: boolean;
  shiftKey: boolean;
  legacyZoomMode?: ZoomMode;
  defaultMode: ZoomMode;
  /**
   * Controls whether the secondary Y-axis (`"y1"`) is active for hit-testing and target resolution.
   * When omitted, defaults to `"enabled"` iff `scales?.y1` is defined.
   */
  secondaryYAxis?: "enabled" | "disabled";
  /** XY aspect ratio lock mode. Defaults to `"independent"`. */
  aspectRatioMode?: PlotAspectRatioMode;
};

export type BoxZoomRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type PlotInteractionBounds = Partial<Bounds> & {
  /** Secondary (right) Y-axis bounds when dual Y-axis is active. */
  y1?: Bounds1D;
};

export type EqualAspectBounds = {
  x: Bounds1D;
  y: Bounds1D;
};

export type EqualAspectInteractionBounds = EqualAspectBounds & {
  /** Secondary (right) Y-axis bounds when dual Y-axis is active. */
  y1?: Bounds1D;
};

export const MIN_BOX_ZOOM_PIXELS = 4;
export const DEFAULT_WHEEL_ZOOM_SPEED = 0.1;
export const DEFAULT_EQUAL_ASPECT_ZERO_SPAN = 1;

const EQUAL_DENSITY_REL_EPSILON = 1e-12;

function isPointInsideRect(
  point: ChartPoint,
  rect: { left: number; right: number; top: number; bottom: number },
): boolean {
  return (
    point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom
  );
}

function isSecondaryYAxisEnabled(
  scales: Immutable<ChartScales> | undefined,
  secondaryYAxis?: "enabled" | "disabled",
): boolean {
  if (secondaryYAxis === "enabled") {
    return true;
  }
  if (secondaryYAxis === "disabled") {
    return false;
  }
  return scales?.y1 != undefined;
}

/**
 * Determine whether a canvas-local pointer position lies over the X axis area, primary Y axis area,
 * secondary Y axis area (`"y1"`), or the main chart area.
 */
export function getAxisRegionAtPoint(
  point: ChartPoint,
  scales: Immutable<ChartScales> | undefined,
  options?: AxisRegionOptions,
): AxisRegion {
  if (!scales) {
    return "chart";
  }

  const { chartArea, x, y, y1 } = scales;
  if (isPointInsideRect(point, chartArea)) {
    return "chart";
  }

  if (
    (point.x < chartArea.left && point.y >= chartArea.top && point.y <= chartArea.bottom) ||
    isPointInsideRect(point, y)
  ) {
    return "y";
  }

  if (
    isSecondaryYAxisEnabled(scales, options?.secondaryYAxis) &&
    ((point.x > chartArea.right && point.y >= chartArea.top && point.y <= chartArea.bottom) ||
      (y1 != undefined && isPointInsideRect(point, y1)))
  ) {
    return "y1";
  }

  if (
    (point.y > chartArea.bottom && point.x >= chartArea.left && point.x <= chartArea.right) ||
    isPointInsideRect(point, x)
  ) {
    return "x";
  }

  return "chart";
}

function makeWheelZoomResolution(args: {
  mode: ZoomMode;
  yAxisTarget: WheelZoomYAxisTarget;
  lockAspectRatio: boolean;
}): WheelZoomResolution {
  const { mode, yAxisTarget, lockAspectRatio } = args;
  const zoomX = mode === "x" || mode === "xy";
  const targetScales: WheelZoomScaleID[] = [];
  if (zoomX) {
    targetScales.push("x");
  }
  if (yAxisTarget === "y" || yAxisTarget === "both") {
    targetScales.push("y");
  }
  if (yAxisTarget === "y1" || yAxisTarget === "both") {
    targetScales.push("y1");
  }
  return {
    mode,
    zoomX,
    yAxisTarget,
    targetScales,
    lockAspectRatio,
  };
}

/**
 * Resolve exact axis targets for a wheel zoom gesture, supporting dual Y-axis hover isolation
 * (`"y"` vs `"y1"`) and XY 1:1 aspect ratio locking.
 *
 * Priority:
 * 1. In `aspectRatioMode === "equal"`:
 *    - Direct hover over `"y1"` (with no modifiers / legacy overrides) zooms `"y1"` only without
 *      disturbing the 1:1 X:Y lock.
 *    - All other gestures lock to uniform `"xy"` zoom (plus `"y1"` if active).
 * 2. Explicit modifier keys (Shift+Alt => xy, Shift => all active Y axes, Alt/Option => x)
 * 3. Legacy keyboard hold overrides (v => all active Y axes, b => xy)
 * 4. Direct hover over the `"y"`, `"y1"`, or `"x"` axis region
 * 5. Plot-mode default ("x" for timestamp/index, "xy" for XY plots)
 */
export function resolveWheelZoomTarget(args: ResolveWheelZoomArgs): WheelZoomResolution {
  const {
    point,
    scales,
    altKey,
    shiftKey,
    legacyZoomMode,
    defaultMode,
    secondaryYAxis,
    aspectRatioMode = "independent",
  } = args;

  const hasSecondaryY = isSecondaryYAxisEnabled(scales, secondaryYAxis);
  const allYTarget: WheelZoomYAxisTarget = hasSecondaryY ? "both" : "y";
  const axisRegion = getAxisRegionAtPoint(point, scales, { secondaryYAxis });
  const hasExplicitOverride =
    altKey || shiftKey || (legacyZoomMode != undefined && legacyZoomMode !== "x");

  if (aspectRatioMode === "equal") {
    if (hasSecondaryY && !hasExplicitOverride && axisRegion === "y1") {
      return makeWheelZoomResolution({
        mode: "y",
        yAxisTarget: "y1",
        lockAspectRatio: false,
      });
    }
    return makeWheelZoomResolution({
      mode: "xy",
      yAxisTarget: allYTarget,
      lockAspectRatio: true,
    });
  }

  if (altKey && shiftKey) {
    return makeWheelZoomResolution({
      mode: "xy",
      yAxisTarget: allYTarget,
      lockAspectRatio: false,
    });
  }
  if (shiftKey) {
    return makeWheelZoomResolution({
      mode: "y",
      yAxisTarget: allYTarget,
      lockAspectRatio: false,
    });
  }
  if (altKey) {
    return makeWheelZoomResolution({
      mode: "x",
      yAxisTarget: "none",
      lockAspectRatio: false,
    });
  }
  if (legacyZoomMode != undefined && legacyZoomMode !== "x") {
    return makeWheelZoomResolution({
      mode: legacyZoomMode,
      yAxisTarget: allYTarget,
      lockAspectRatio: false,
    });
  }

  if (axisRegion === "x") {
    return makeWheelZoomResolution({
      mode: "x",
      yAxisTarget: "none",
      lockAspectRatio: false,
    });
  }
  if (axisRegion === "y") {
    return makeWheelZoomResolution({
      mode: "y",
      yAxisTarget: "y",
      lockAspectRatio: false,
    });
  }
  if (axisRegion === "y1") {
    return makeWheelZoomResolution({
      mode: "y",
      yAxisTarget: "y1",
      lockAspectRatio: false,
    });
  }

  return makeWheelZoomResolution({
    mode: defaultMode,
    yAxisTarget: defaultMode === "x" ? "none" : allYTarget,
    lockAspectRatio: false,
  });
}

/**
 * Resolve which axis direction (`"x" | "y" | "xy"`) a wheel gesture should zoom.
 *
 * For dual Y-axis targeting (`"y"` vs `"y1"`) and aspect-ratio lock metadata, use
 * `resolveWheelZoomTarget`.
 */
export function resolveWheelZoomMode(args: ResolveWheelZoomArgs): ZoomMode {
  return resolveWheelZoomTarget(args).mode;
}

/**
 * Normalize wheel deltas for zoom interactions.
 *
 * On macOS, holding Shift while scrolling a vertical wheel converts deltaY into deltaX.
 * Pure horizontal swipes without Shift return undefined so they do not spuriously zoom out.
 */
export function resolveWheelZoomDelta(args: {
  deltaX: number;
  deltaY: number;
  shiftKey: boolean;
}): number | undefined {
  const { deltaX, deltaY, shiftKey } = args;
  if (deltaY !== 0) {
    return deltaY;
  }
  if (shiftKey && deltaX !== 0) {
    return deltaX;
  }
  return undefined;
}

/**
 * Convert a normalized wheel `deltaY` into a uniform span multiplier matching
 * `@foxglove/chartjs-plugin-zoom` speed semantics:
 * - `deltaY < 0` (scroll up = zoom in): `1 - speed` (`< 1`, shrinks visible span)
 * - `deltaY > 0` (scroll down = zoom out): `1 + speed` (`> 1`, expands visible span)
 * - `deltaY === 0` or non-finite: `1` (no zoom)
 */
export function resolveWheelZoomFactor(args: { deltaY: number; speed?: number }): number {
  const { deltaY, speed = DEFAULT_WHEEL_ZOOM_SPEED } = args;
  if (!Number.isFinite(deltaY) || deltaY === 0) {
    return 1;
  }
  const safeSpeed =
    Number.isFinite(speed) && speed > 0 && speed < 1 ? speed : DEFAULT_WHEEL_ZOOM_SPEED;
  return deltaY < 0 ? 1 - safeSpeed : 1 + safeSpeed;
}

/**
 * Resolve axis constraints for drag box zoom from modifier keys.
 * In `aspectRatioMode === "equal"`, always locks to `"xy"` to preserve the 1:1 ratio.
 * Otherwise Alt/Option constrains to X only, Shift constrains to Y only, and default is XY.
 */
export function resolveBoxZoomMode(args: {
  altKey: boolean;
  shiftKey: boolean;
  aspectRatioMode?: PlotAspectRatioMode;
}): ZoomMode {
  if (args.aspectRatioMode === "equal") {
    return "xy";
  }
  if (args.altKey && !args.shiftKey) {
    return "x";
  }
  if (args.shiftKey && !args.altKey) {
    return "y";
  }
  return "xy";
}

export function clampPointToChartArea(
  point: ChartPoint,
  chartArea: Immutable<ChartArea>,
): ChartPoint {
  return {
    x: Math.min(Math.max(point.x, chartArea.left), chartArea.right),
    y: Math.min(Math.max(point.y, chartArea.top), chartArea.bottom),
  };
}

export function computeBoxZoomRect(args: {
  start: ChartPoint;
  end: ChartPoint;
  chartArea: Immutable<ChartArea>;
  mode: ZoomMode;
}): BoxZoomRect {
  const { chartArea, mode } = args;
  const start = clampPointToChartArea(args.start, chartArea);
  const end = clampPointToChartArea(args.end, chartArea);

  const left = mode === "y" ? chartArea.left : Math.min(start.x, end.x);
  const right = mode === "y" ? chartArea.right : Math.max(start.x, end.x);
  const top = mode === "x" ? chartArea.top : Math.min(start.y, end.y);
  const bottom = mode === "x" ? chartArea.bottom : Math.max(start.y, end.y);

  return {
    left,
    top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

export function pixelToXValue(
  scale: Immutable<Scale> | undefined,
  pixelX: number,
): number | undefined {
  if (!scale) {
    return undefined;
  }
  const pixelRange = scale.right - scale.left;
  if (pixelRange <= 0) {
    return undefined;
  }
  return scale.min + ((pixelX - scale.left) / pixelRange) * (scale.max - scale.min);
}

export function pixelToYValue(
  scale: Immutable<Scale> | undefined,
  pixelY: number,
): number | undefined {
  if (!scale) {
    return undefined;
  }
  const pixelRange = scale.bottom - scale.top;
  if (pixelRange <= 0) {
    return undefined;
  }
  // Canvas Y increases downward, so top corresponds to max and bottom corresponds to min.
  return scale.max - ((pixelY - scale.top) / pixelRange) * (scale.max - scale.min);
}

export function xValueToPixel(
  scale: Immutable<Scale> | undefined,
  value: number,
): number | undefined {
  if (!scale) {
    return undefined;
  }
  const valueRange = scale.max - scale.min;
  const pixelRange = scale.right - scale.left;
  if (valueRange === 0 || pixelRange <= 0) {
    return undefined;
  }
  return scale.left + ((value - scale.min) / valueRange) * pixelRange;
}

export function yValueToPixel(
  scale: Immutable<Scale> | undefined,
  value: number,
): number | undefined {
  if (!scale) {
    return undefined;
  }
  const valueRange = scale.max - scale.min;
  const pixelRange = scale.bottom - scale.top;
  if (valueRange === 0 || pixelRange <= 0) {
    return undefined;
  }
  return scale.top + ((scale.max - value) / valueRange) * pixelRange;
}

function makeValidBounds1D(a: number | undefined, b: number | undefined): Bounds1D | undefined {
  if (a == undefined || b == undefined || !Number.isFinite(a) || !Number.isFinite(b)) {
    return undefined;
  }
  const min = Math.min(a, b);
  const max = Math.max(a, b);
  if (max <= min) {
    return undefined;
  }
  return { min, max };
}

function makeOrderedFiniteBounds1D(
  a: number | undefined,
  b: number | undefined,
): Bounds1D | undefined {
  if (a == undefined || b == undefined || !Number.isFinite(a) || !Number.isFinite(b)) {
    return undefined;
  }
  return { min: Math.min(a, b), max: Math.max(a, b) };
}

/**
 * Scale a 1D axis bound around `focalValue` by `zoomFactor`.
 *
 * `zoomFactor` is the span multiplier:
 * - `zoomFactor < 1` zooms in (shrinks visible span)
 * - `zoomFactor > 1` zooms out (expands visible span)
 *
 * `focalValue` remains at the exact same relative position within `[min, max]`.
 */
export function computeScaleWheelZoomBounds(args: {
  bounds: Immutable<Bounds1D>;
  focalValue: number;
  zoomFactor: number;
}): Bounds1D | undefined {
  const { bounds, focalValue, zoomFactor } = args;
  if (
    !Number.isFinite(bounds.min) ||
    !Number.isFinite(bounds.max) ||
    !Number.isFinite(focalValue) ||
    !Number.isFinite(zoomFactor) ||
    zoomFactor <= 0
  ) {
    return undefined;
  }

  const min = Math.min(bounds.min, bounds.max);
  const max = Math.max(bounds.min, bounds.max);
  const span = max - min;
  if (span === 0) {
    return { min, max };
  }

  const nextMin = focalValue - (focalValue - min) * zoomFactor;
  const nextMax = focalValue + (max - focalValue) * zoomFactor;
  if (!Number.isFinite(nextMin) || !Number.isFinite(nextMax) || nextMax <= nextMin) {
    return undefined;
  }

  return { min: nextMin, max: nextMax };
}

/**
 * Adjust X and Y data bounds so both axes share an exact 1:1 data-units-per-pixel density:
 * `(outX.max - outX.min) / chartWidth === (outY.max - outY.min) / chartHeight`.
 *
 * Always expands (never clips) the narrower-density axis symmetrically around its center so
 * all points inside the input `[x.min, x.max] x [y.min, y.max]` remain visible.
 *
 * - If one axis has zero span (`min === max`) and the other has positive span, the zero-span
 *   axis is expanded symmetrically around its value to match the positive-span density.
 * - If both axes have zero span, both are expanded symmetrically using `zeroSpanFallback`
 *   (default `1`) across the shorter pixel dimension so the result is finite, centered, and 1:1.
 * - Returns `undefined` when dimensions are non-positive/non-finite or bounds are non-finite.
 */
export function computeEqualAspectBounds(args: {
  x: Immutable<Bounds1D>;
  y: Immutable<Bounds1D>;
  chartWidth: number;
  chartHeight: number;
  zeroSpanFallback?: number;
}): EqualAspectBounds | undefined {
  const { chartWidth, chartHeight, zeroSpanFallback = DEFAULT_EQUAL_ASPECT_ZERO_SPAN } = args;
  if (
    !Number.isFinite(chartWidth) ||
    !Number.isFinite(chartHeight) ||
    chartWidth <= 0 ||
    chartHeight <= 0 ||
    !Number.isFinite(args.x.min) ||
    !Number.isFinite(args.x.max) ||
    !Number.isFinite(args.y.min) ||
    !Number.isFinite(args.y.max)
  ) {
    return undefined;
  }

  const xMin = Math.min(args.x.min, args.x.max);
  const xMax = Math.max(args.x.min, args.x.max);
  const yMin = Math.min(args.y.min, args.y.max);
  const yMax = Math.max(args.y.min, args.y.max);

  const spanX = xMax - xMin;
  const spanY = yMax - yMin;

  if (!Number.isFinite(spanX) || !Number.isFinite(spanY)) {
    return undefined;
  }

  if (spanX === 0 && spanY === 0) {
    const safeZeroSpan =
      Number.isFinite(zeroSpanFallback) && zeroSpanFallback > 0
        ? zeroSpanFallback
        : DEFAULT_EQUAL_ASPECT_ZERO_SPAN;
    const minDimension = Math.min(chartWidth, chartHeight);
    const density = safeZeroSpan / minDimension;
    const halfSpanX = (density * chartWidth) / 2;
    const halfSpanY = (density * chartHeight) / 2;
    const outX: Bounds1D = { min: xMin - halfSpanX, max: xMin + halfSpanX };
    const outY: Bounds1D = { min: yMin - halfSpanY, max: yMin + halfSpanY };
    if (
      !Number.isFinite(outX.min) ||
      !Number.isFinite(outX.max) ||
      !Number.isFinite(outY.min) ||
      !Number.isFinite(outY.max)
    ) {
      return undefined;
    }
    return { x: outX, y: outY };
  }

  const densityX = spanX / chartWidth;
  const densityY = spanY / chartHeight;
  const maxDensity = Math.max(densityX, densityY);
  const densityRoundingError =
    (4 * Number.EPSILON * Math.max(Math.abs(xMin), Math.abs(xMax), spanX)) / chartWidth +
    (4 * Number.EPSILON * Math.max(Math.abs(yMin), Math.abs(yMax), spanY)) / chartHeight;
  const densityTolerance = Math.max(maxDensity * EQUAL_DENSITY_REL_EPSILON, densityRoundingError);

  if (Math.abs(densityX - densityY) <= densityTolerance) {
    return {
      x: { min: xMin, max: xMax },
      y: { min: yMin, max: yMax },
    };
  }

  let outX: Bounds1D;
  let outY: Bounds1D;
  if (densityX > densityY) {
    outX = { min: xMin, max: xMax };
    const centerY = yMin + spanY / 2;
    const halfSpanY = (densityX * chartHeight) / 2;
    outY = { min: centerY - halfSpanY, max: centerY + halfSpanY };
  } else {
    outY = { min: yMin, max: yMax };
    const centerX = xMin + spanX / 2;
    const halfSpanX = (densityY * chartWidth) / 2;
    outX = { min: centerX - halfSpanX, max: centerX + halfSpanX };
  }

  if (
    !Number.isFinite(outX.min) ||
    !Number.isFinite(outX.max) ||
    !Number.isFinite(outY.min) ||
    !Number.isFinite(outY.max) ||
    outX.max <= outX.min ||
    outY.max <= outY.min
  ) {
    return undefined;
  }

  return { x: outX, y: outY };
}

/**
 * Convert a completed box-zoom drag into equal-aspect (1:1) data bounds that fully contain
 * the dragged box and are centered on it. When `scales.y1` is present and the vertical drag
 * meets `minPixels`, `y1` bounds are also computed from the selection's vertical pixel range.
 *
 * Returns `undefined` when neither axis meets `minPixels` or scales/dimensions are invalid.
 */
export function computeEqualAspectBoxZoomBounds(args: {
  start: ChartPoint;
  end: ChartPoint;
  scales: Immutable<ChartScales>;
  minPixels?: number;
  chartWidth?: number;
  chartHeight?: number;
}): EqualAspectInteractionBounds | undefined {
  const { scales, minPixels = MIN_BOX_ZOOM_PIXELS } = args;
  const start = clampPointToChartArea(args.start, scales.chartArea);
  const end = clampPointToChartArea(args.end, scales.chartArea);

  const dx = Math.abs(end.x - start.x);
  const dy = Math.abs(end.y - start.y);
  if (dx < minPixels && dy < minPixels) {
    return undefined;
  }

  const rawX = makeOrderedFiniteBounds1D(
    pixelToXValue(scales.x, start.x),
    pixelToXValue(scales.x, end.x),
  );
  const rawY = makeOrderedFiniteBounds1D(
    pixelToYValue(scales.y, start.y),
    pixelToYValue(scales.y, end.y),
  );
  if (!rawX || !rawY) {
    return undefined;
  }

  const chartWidth = args.chartWidth ?? scales.chartArea.right - scales.chartArea.left;
  const chartHeight = args.chartHeight ?? scales.chartArea.bottom - scales.chartArea.top;

  const equalized = computeEqualAspectBounds({
    x: rawX,
    y: rawY,
    chartWidth,
    chartHeight,
  });
  if (!equalized) {
    return undefined;
  }

  const result: EqualAspectInteractionBounds = {
    x: equalized.x,
    y: equalized.y,
  };

  if (scales.y1 != undefined && dy >= minPixels) {
    const y1Bounds = makeValidBounds1D(
      pixelToYValue(scales.y1, start.y),
      pixelToYValue(scales.y1, end.y),
    );
    if (y1Bounds) {
      result.y1 = y1Bounds;
    }
  }

  return result;
}

/**
 * Scale both X and Y bounds uniformly around `(focalX, focalY)` by `zoomFactor` while strictly
 * preserving a 1:1 data-units-per-pixel ratio (`chartWidth` x `chartHeight`).
 *
 * - `zoomFactor < 1` zooms in (shrinks visible span)
 * - `zoomFactor > 1` zooms out (expands visible span)
 *
 * When input `(x, y)` are already equalized, the data coordinate `(focalX, focalY)` stays at the
 * exact same fractional screen position (pixel-invariant zoom under the cursor).
 */
export function computeEqualAspectWheelZoomBounds(args: {
  x: Immutable<Bounds1D>;
  y: Immutable<Bounds1D>;
  focalX: number;
  focalY: number;
  zoomFactor: number;
  chartWidth: number;
  chartHeight: number;
}): EqualAspectBounds | undefined {
  const { focalX, focalY, zoomFactor, chartWidth, chartHeight } = args;
  if (
    !Number.isFinite(focalX) ||
    !Number.isFinite(focalY) ||
    !Number.isFinite(zoomFactor) ||
    zoomFactor <= 0
  ) {
    return undefined;
  }

  const equalized = computeEqualAspectBounds({
    x: args.x,
    y: args.y,
    chartWidth,
    chartHeight,
  });
  if (!equalized) {
    return undefined;
  }

  const spanX = equalized.x.max - equalized.x.min;
  const spanY = equalized.y.max - equalized.y.min;
  if (spanX <= 0 || spanY <= 0) {
    return undefined;
  }

  const baseDensity = spanX / chartWidth;
  const nextDensity = baseDensity * zoomFactor;
  if (!Number.isFinite(nextDensity) || nextDensity <= 0) {
    return undefined;
  }

  const tx = (focalX - equalized.x.min) / spanX;
  const ty = (focalY - equalized.y.min) / spanY;
  const nextSpanX = nextDensity * chartWidth;
  const nextSpanY = nextDensity * chartHeight;

  const nextX: Bounds1D = {
    min: focalX - tx * nextSpanX,
    max: focalX + (1 - tx) * nextSpanX,
  };
  const nextY: Bounds1D = {
    min: focalY - ty * nextSpanY,
    max: focalY + (1 - ty) * nextSpanY,
  };

  if (
    !Number.isFinite(nextX.min) ||
    !Number.isFinite(nextX.max) ||
    !Number.isFinite(nextY.min) ||
    !Number.isFinite(nextY.max) ||
    nextX.max <= nextX.min ||
    nextY.max <= nextY.min
  ) {
    return undefined;
  }

  return { x: nextX, y: nextY };
}

/**
 * Translate equal-aspect X and Y bounds by a screen-space drag delta (`deltaPixelX`, `deltaPixelY`)
 * using the exact same data-units-per-pixel density on both axes so 1:1 spans are strictly preserved.
 *
 * Matches canvas / `@foxglove/chartjs-plugin-zoom` pan polarity:
 * - Positive `deltaPixelX` (drag right) shifts visible X bounds down (content moves right).
 * - Positive `deltaPixelY` (drag down) shifts visible Y bounds up (content moves down).
 */
export function computeEqualAspectPanBounds(args: {
  x: Immutable<Bounds1D>;
  y: Immutable<Bounds1D>;
  deltaPixelX: number;
  deltaPixelY: number;
  chartWidth: number;
  chartHeight: number;
}): EqualAspectBounds | undefined {
  const { deltaPixelX, deltaPixelY, chartWidth, chartHeight } = args;
  if (!Number.isFinite(deltaPixelX) || !Number.isFinite(deltaPixelY)) {
    return undefined;
  }

  const equalized = computeEqualAspectBounds({
    x: args.x,
    y: args.y,
    chartWidth,
    chartHeight,
  });
  if (!equalized) {
    return undefined;
  }

  const density = (equalized.x.max - equalized.x.min) / chartWidth;
  const deltaDataX = -deltaPixelX * density;
  const deltaDataY = deltaPixelY * density;

  const nextX: Bounds1D = {
    min: equalized.x.min + deltaDataX,
    max: equalized.x.max + deltaDataX,
  };
  const nextY: Bounds1D = {
    min: equalized.y.min + deltaDataY,
    max: equalized.y.max + deltaDataY,
  };

  if (
    !Number.isFinite(nextX.min) ||
    !Number.isFinite(nextX.max) ||
    !Number.isFinite(nextY.min) ||
    !Number.isFinite(nextY.max)
  ) {
    return undefined;
  }

  return { x: nextX, y: nextY };
}

/**
 * Convert a completed box-zoom drag into data-space bounds for the active axes.
 *
 * - When `scales.y1` is provided and vertical zoom is active, also computes `y1` bounds from the
 *   selection box's vertical pixel range.
 * - When `aspectRatioMode === "equal"`, delegates to `computeEqualAspectBoxZoomBounds` so the
 *   resulting `{ x, y }` bounds contain the entire selection at an exact 1:1 pixel ratio.
 * - Returns `undefined` when the drag does not meet the minimum pixel threshold.
 */
export function computeBoxZoomBounds(args: {
  start: ChartPoint;
  end: ChartPoint;
  scales: Immutable<ChartScales>;
  mode: ZoomMode;
  minPixels?: number;
  aspectRatioMode?: PlotAspectRatioMode;
}): PlotInteractionBounds | undefined {
  const { scales, mode, minPixels = MIN_BOX_ZOOM_PIXELS, aspectRatioMode = "independent" } = args;

  if (aspectRatioMode === "equal") {
    return computeEqualAspectBoxZoomBounds({
      start: args.start,
      end: args.end,
      scales,
      minPixels,
    });
  }

  const start = clampPointToChartArea(args.start, scales.chartArea);
  const end = clampPointToChartArea(args.end, scales.chartArea);

  const dx = Math.abs(end.x - start.x);
  const dy = Math.abs(end.y - start.y);

  const shouldZoomX = (mode === "x" || mode === "xy") && dx >= minPixels;
  const shouldZoomY = (mode === "y" || mode === "xy") && dy >= minPixels;

  if (!shouldZoomX && !shouldZoomY) {
    return undefined;
  }

  const nextBounds: PlotInteractionBounds = {};
  if (shouldZoomX) {
    const xBounds = makeValidBounds1D(
      pixelToXValue(scales.x, start.x),
      pixelToXValue(scales.x, end.x),
    );
    if (xBounds) {
      nextBounds.x = xBounds;
    }
  }
  if (shouldZoomY) {
    const yBounds = makeValidBounds1D(
      pixelToYValue(scales.y, start.y),
      pixelToYValue(scales.y, end.y),
    );
    if (yBounds) {
      nextBounds.y = yBounds;
    }
    if (scales.y1 != undefined) {
      const y1Bounds = makeValidBounds1D(
        pixelToYValue(scales.y1, start.y),
        pixelToYValue(scales.y1, end.y),
      );
      if (y1Bounds) {
        nextBounds.y1 = y1Bounds;
      }
    }
  }

  return nextBounds.x != undefined || nextBounds.y != undefined || nextBounds.y1 != undefined
    ? nextBounds
    : undefined;
}
