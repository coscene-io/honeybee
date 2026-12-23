// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { parseMessagePath } from "@foxglove/message-path";
import { isTime, toSec } from "@foxglove/rostime";
import { Immutable } from "@foxglove/studio";
import { stringifyMessagePath } from "@foxglove/studio-base/components/MessagePathSyntax/stringifyRosPath";
import { fillInGlobalVariablesInPath } from "@foxglove/studio-base/components/MessagePathSyntax/useCachedGetMessagePathDataItems";
import type { GlobalVariables } from "@foxglove/studio-base/hooks/useGlobalVariables";

import type { ChartScales, Scale } from "./ChartRenderer";
import { PlotPath, PlotYAxisID, resolvePlotPathYAxisID } from "./config";
import type { OriginalValue } from "./datum";
import { xValueToPixel, yValueToPixel } from "./plotInteraction";

/** Use the same resolved path as the dataset when deciding whether a measurement is still valid. */
export function resolveMeasurementPath(path: string, variables: GlobalVariables): string {
  const parsed = path.includes("$") ? parseMessagePath(path) : undefined;
  return parsed ? stringifyMessagePath(fillInGlobalVariablesInPath(parsed, variables)) : path;
}

export type MeasurementPoint = {
  x: number;
  y: number;
  /** Original datum value when snapped to a plotted sample. */
  value?: OriginalValue;
  /** Original index in `config.paths` when snapped to a plotted series. */
  configIndex?: number;
  /** Y-axis scale this point belongs to. Defaults to `"y"` (primary left Y-axis). */
  yAxisID?: PlotYAxisID;
};

export type MeasurementPointCandidate = {
  x: number;
  y: number;
  value?: OriginalValue;
  configIndex?: number;
  yAxisID?: PlotYAxisID;
};

export type MeasurementDelta =
  | {
      sameYAxis: true;
      yAxisID: PlotYAxisID;
      dx: number;
      dy: number;
      /** Rate of change (`dy / dx`), omitted when `dx === 0` or non-finite. */
      slope?: number;
      /** Straight-line Euclidean distance between two points (populated for XY plots). */
      distance?: number;
    }
  | {
      sameYAxis: false;
      yAxisID?: undefined;
      dx: number;
      dy?: undefined;
      slope?: undefined;
      distance?: undefined;
    };

export type ProjectedMeasurementPoint = {
  px: number | undefined;
  py: number | undefined;
  inChartX: boolean;
  inChartY: boolean;
  inChart: boolean;
  yAxisID: PlotYAxisID;
};

/** Resolve a measurement point's Y-axis assignment, defaulting to `"y"`. */
export function resolveMeasurementPointYAxisID(
  point: Immutable<Pick<MeasurementPoint, "yAxisID">>,
): PlotYAxisID {
  return resolvePlotPathYAxisID(point);
}

/**
 * Build a normalized `MeasurementPoint` with `yAxisID` defaulting to `"y"` (or inferred from
 * `options.paths[candidate.configIndex]` when `candidate.yAxisID` is omitted).
 */
export function createMeasurementPoint(
  candidate: Immutable<MeasurementPointCandidate>,
  options?: { paths?: readonly Immutable<Pick<PlotPath, "yAxisID">>[] },
): MeasurementPoint {
  const pathAtConfigIndex =
    candidate.configIndex != undefined ? options?.paths?.[candidate.configIndex] : undefined;
  const yAxisID: PlotYAxisID =
    candidate.yAxisID != undefined
      ? resolvePlotPathYAxisID({ yAxisID: candidate.yAxisID })
      : pathAtConfigIndex != undefined
        ? resolvePlotPathYAxisID(pathAtConfigIndex)
        : "y";

  return {
    x: candidate.x,
    y: candidate.y,
    ...(candidate.value != undefined ? { value: candidate.value } : undefined),
    ...(candidate.configIndex != undefined ? { configIndex: candidate.configIndex } : undefined),
    yAxisID,
  };
}

/**
 * Select the Y scale used to project a measurement point: `scales.y1` for secondary-axis points
 * (falling back to `scales.y` if `scales.y1` is unavailable), and `scales.y` otherwise.
 */
export function resolveMeasurementYScale(
  scales: Immutable<ChartScales> | undefined,
  point: Immutable<Pick<MeasurementPoint, "yAxisID">>,
): Immutable<Scale> | undefined {
  if (!scales) {
    return undefined;
  }
  if (resolveMeasurementPointYAxisID(point) === "y1") {
    return scales.y1 ?? scales.y;
  }
  return scales.y;
}

/** Project a measurement point from data coordinates into canvas pixel coordinates. */
export function projectMeasurementPoint(
  point: Immutable<MeasurementPoint>,
  scales: Immutable<ChartScales>,
): ProjectedMeasurementPoint {
  const yAxisID = resolveMeasurementPointYAxisID(point);
  const yScale = resolveMeasurementYScale(scales, point);
  const px = xValueToPixel(scales.x, point.x);
  const py = yValueToPixel(yScale, point.y);
  const { chartArea } = scales;
  const inChartX = px != undefined && px >= chartArea.left && px <= chartArea.right;
  const inChartY = py != undefined && py >= chartArea.top && py <= chartArea.bottom;
  return {
    px,
    py,
    inChartX,
    inChartY,
    inChart: inChartX && inChartY,
    yAxisID,
  };
}

/**
 * State transition for clicking in inspection/measurement mode:
 * - 0 points -> [next]
 * - 1 point  -> [first, next]
 * - 2 points -> [next] (starts a fresh measurement)
 */
export function nextMeasurementPoints(
  current: readonly MeasurementPoint[],
  next: MeasurementPoint,
): MeasurementPoint[] {
  if (current.length === 1 && current[0] != undefined) {
    return [current[0], next];
  }
  return [next];
}

export function computeMeasurementDelta(
  a: Immutable<MeasurementPoint>,
  b: Immutable<MeasurementPoint>,
  options?: { includeDistance?: boolean },
): MeasurementDelta {
  const dx = b.x - a.x;
  const yAxisA = resolveMeasurementPointYAxisID(a);
  const yAxisB = resolveMeasurementPointYAxisID(b);
  if (yAxisA !== yAxisB) {
    return {
      sameYAxis: false,
      dx,
    };
  }

  const dy = b.y - a.y;
  const rawSlope = dx !== 0 ? dy / dx : undefined;
  const slope =
    rawSlope != undefined && Number.isFinite(rawSlope)
      ? rawSlope === 0
        ? 0
        : rawSlope
      : undefined;

  return {
    sameYAxis: true,
    yAxisID: yAxisA,
    dx,
    dy,
    ...(slope != undefined ? { slope } : undefined),
    ...(options?.includeDistance === true ? { distance: Math.hypot(dx, dy) } : undefined),
  };
}

export function formatMeasurementNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return String(value);
  }
  if (value === 0) {
    return "0";
  }
  const abs = Math.abs(value);
  if (abs < 1e-4 || abs >= 1e7) {
    return value.toExponential(4).replace(/\.?0+e/, "e");
  }
  return Number(value.toPrecision(7)).toString();
}

export function formatSignedMeasurementNumber(value: number): string {
  const formatted = formatMeasurementNumber(value);
  return value > 0 ? `+${formatted}` : formatted;
}

export function formatDurationDelta(seconds: number): string {
  if (!Number.isFinite(seconds)) {
    return String(seconds);
  }
  if (seconds === 0) {
    return "0s";
  }
  const sign = seconds > 0 ? "+" : "-";
  const abs = Math.abs(seconds);
  if (abs < 1) {
    return `${sign}${formatMeasurementNumber(abs * 1000)}ms`;
  }
  if (abs < 60) {
    return `${sign}${formatMeasurementNumber(abs)}s`;
  }
  const minutes = Math.floor(abs / 60);
  const remainingSeconds = abs - minutes * 60;
  return `${sign}${minutes}m ${formatMeasurementNumber(remainingSeconds)}s`;
}

/**
 * Format how long ago a latched sample occurred relative to the cursor timestamp.
 */
export function formatLatchedAge(ageSeconds: number): string {
  if (!Number.isFinite(ageSeconds) || ageSeconds <= 0) {
    return "0ms";
  }
  if (ageSeconds < 0.001) {
    return "<1ms";
  }
  if (ageSeconds < 1) {
    return `${Math.round(ageSeconds * 1000)}ms`;
  }
  if (ageSeconds < 60) {
    const decimals = ageSeconds < 10 ? 2 : 1;
    return `${Number(ageSeconds.toFixed(decimals))}s`;
  }
  const minutes = Math.floor(ageSeconds / 60);
  const remainingSeconds = Math.round(ageSeconds - minutes * 60);
  if (remainingSeconds === 60) {
    return `${minutes + 1}m 0s`;
  }
  return `${minutes}m ${remainingSeconds}s`;
}

export function formatMeasurementDisplayValue(point: Immutable<MeasurementPoint>): string {
  const value = point.value;
  if (value == undefined) {
    return formatMeasurementNumber(point.y);
  }
  switch (typeof value) {
    case "number":
      return formatMeasurementNumber(value);
    case "bigint":
    case "boolean":
      return value.toString();
    case "string":
      return value;
    case "object":
      if (isTime(value)) {
        return formatMeasurementNumber(toSec(value));
      }
      return formatMeasurementNumber(point.y);
  }
}
