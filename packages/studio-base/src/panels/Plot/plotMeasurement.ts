// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { isTime, toSec } from "@foxglove/rostime";
import { Immutable } from "@foxglove/studio";

import type { OriginalValue } from "./datum";

export type MeasurementPoint = {
  x: number;
  y: number;
  /** Original datum value when snapped to a plotted sample. */
  value?: OriginalValue;
  /** Original index in `config.paths` when snapped to a plotted series. */
  configIndex?: number;
};

export type MeasurementDelta = {
  dx: number;
  dy: number;
  /** Straight-line Euclidean distance between two points (populated for XY plots). */
  distance?: number;
};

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
  options: { includeDistance: boolean },
): MeasurementDelta {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return {
    dx,
    dy,
    ...(options.includeDistance ? { distance: Math.hypot(dx, dy) } : undefined),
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
