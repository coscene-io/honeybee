// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Immutable } from "@foxglove/studio";
import { Bounds, Bounds1D } from "@foxglove/studio-base/types/Bounds";

import type { ChartArea, ChartScales, Scale, ZoomMode } from "./ChartRenderer";

export type ChartPoint = {
  x: number;
  y: number;
};

export type AxisRegion = "x" | "y" | "chart";

export type BoxZoomRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export const MIN_BOX_ZOOM_PIXELS = 4;

function isPointInsideRect(
  point: ChartPoint,
  rect: { left: number; right: number; top: number; bottom: number },
): boolean {
  return (
    point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom
  );
}

/**
 * Determine whether a canvas-local pointer position lies over the X axis area, Y axis area,
 * or the main chart area.
 */
export function getAxisRegionAtPoint(
  point: ChartPoint,
  scales: Immutable<ChartScales> | undefined,
): AxisRegion {
  if (!scales) {
    return "chart";
  }

  const { chartArea, x, y } = scales;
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
    (point.y > chartArea.bottom && point.x >= chartArea.left && point.x <= chartArea.right) ||
    isPointInsideRect(point, x)
  ) {
    return "x";
  }

  return "chart";
}

/**
 * Resolve which axis (or axes) a wheel gesture should zoom.
 *
 * Priority:
 * 1. Explicit modifier keys (Shift+Alt => xy, Shift => y, Alt/Option => x)
 * 2. Legacy keyboard hold overrides (v => y, b => xy)
 * 3. Direct hover over the Y or X axis region
 * 4. Plot-mode default ("x" for timestamp/index, "xy" for XY plots)
 */
export function resolveWheelZoomMode(args: {
  point: ChartPoint;
  scales?: Immutable<ChartScales>;
  altKey: boolean;
  shiftKey: boolean;
  legacyZoomMode?: ZoomMode;
  defaultMode: ZoomMode;
}): ZoomMode {
  const { point, scales, altKey, shiftKey, legacyZoomMode, defaultMode } = args;

  if (altKey && shiftKey) {
    return "xy";
  }
  if (shiftKey) {
    return "y";
  }
  if (altKey) {
    return "x";
  }
  if (legacyZoomMode != undefined && legacyZoomMode !== "x") {
    return legacyZoomMode;
  }

  const axisRegion = getAxisRegionAtPoint(point, scales);
  if (axisRegion === "x" || axisRegion === "y") {
    return axisRegion;
  }

  return defaultMode;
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
 * Resolve axis constraints for drag box zoom from modifier keys.
 * Alt/Option constrains to X only, Shift constrains to Y only, otherwise XY.
 */
export function resolveBoxZoomMode(args: { altKey: boolean; shiftKey: boolean }): ZoomMode {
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

/**
 * Convert a completed box-zoom drag into data-space bounds for the active axes.
 * Returns undefined when the drag does not meet the minimum pixel threshold.
 */
export function computeBoxZoomBounds(args: {
  start: ChartPoint;
  end: ChartPoint;
  scales: Immutable<ChartScales>;
  mode: ZoomMode;
  minPixels?: number;
}): Partial<Bounds> | undefined {
  const { scales, mode, minPixels = MIN_BOX_ZOOM_PIXELS } = args;
  const start = clampPointToChartArea(args.start, scales.chartArea);
  const end = clampPointToChartArea(args.end, scales.chartArea);

  const dx = Math.abs(end.x - start.x);
  const dy = Math.abs(end.y - start.y);

  const shouldZoomX = (mode === "x" || mode === "xy") && dx >= minPixels;
  const shouldZoomY = (mode === "y" || mode === "xy") && dy >= minPixels;

  if (!shouldZoomX && !shouldZoomY) {
    return undefined;
  }

  const nextBounds: Partial<Bounds> = {};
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
  }

  return nextBounds.x != undefined || nextBounds.y != undefined ? nextBounds : undefined;
}
