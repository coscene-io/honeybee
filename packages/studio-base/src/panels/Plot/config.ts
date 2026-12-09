// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { TFunction } from "i18next";

import { Time } from "@foxglove/rostime";
import { Immutable } from "@foxglove/studio";
import { MessagePathDataItem } from "@foxglove/studio-base/components/MessagePathSyntax/useCachedGetMessagePathDataItems";
import { MessageEvent } from "@foxglove/studio-base/players/types";
import { PANEL_TITLE_CONFIG_KEY } from "@foxglove/studio-base/util/layout";
import { TimestampMethod } from "@foxglove/studio-base/util/time";

export type Messages = Record<string, MessageEvent[]>;

export type BasePlotPath = {
  value: string;
  enabled: boolean;
};

export type XAxisPlotPath = {
  value: string;
  /** @deprecated No longer used; kept optional for legacy layouts. */
  enabled?: boolean;
};

export type PlotLegendDisplay =
  | "floating"
  | "floating-top-right"
  | "floating-bottom-left"
  | "floating-bottom-right"
  | "top"
  | "left"
  | "none";

export function isFloatingLegendDisplay(display: PlotLegendDisplay): boolean {
  return (
    display === "floating" ||
    display === "floating-top-right" ||
    display === "floating-bottom-left" ||
    display === "floating-bottom-right"
  );
}

export type PlotInterpolation = "linear" | "step";

export type PlotYAxisID = "y" | "y1";

export type PlotAspectRatioMode = "independent" | "equal";

export type PlotPath = BasePlotPath & {
  color?: string;
  label?: string;
  timestampMethod: TimestampMethod;
  showLine?: boolean;
  lineSize?: number;
  expansionState?: "collapsed" | "expanded";
  /** Line interpolation mode. Defaults to `"linear"`; ignored for reference lines and XY modes. */
  interpolation?: PlotInterpolation;
  /** Target Y-axis scale. Defaults to `"y"` (primary left Y-axis). */
  yAxisID?: PlotYAxisID;
};

export type PlotXAxisVal =
  // x-axis is either receive time since start or header stamp since start
  | "timestamp"
  // The message path values from the latest message for each series. The x-axis is the array
  // "index" of the item and y-axis is the item value
  | "index"
  // The x-axis are values from message path items (accumulated). Each series produces y-values from
  // its message path items. The x/y values are paired by their respective array index locations.
  | "custom"
  // Similar to "index" mode except the x-axis the message path item values and the y-axis are the
  // correspondible series message path value at the same array index. Only the latest message is used
  // for x-axis and each series
  | "currentCustom"
  // Deprecated layout value. Normalize to "timestamp" before using the config.
  | "partialTimestamp";

export type ActivePlotXAxisVal = Exclude<PlotXAxisVal, "partialTimestamp">;

export function normalizePlotXAxisVal(xAxisVal: PlotXAxisVal): ActivePlotXAxisVal {
  return xAxisVal === "partialTimestamp" ? "timestamp" : xAxisVal;
}

/** Returns true for XY plot modes (`"custom"` accumulated or `"currentCustom"` current). */
export function isXYPlotXAxisVal(xAxisVal: PlotXAxisVal): boolean {
  const normalized = normalizePlotXAxisVal(xAxisVal);
  return normalized === "custom" || normalized === "currentCustom";
}

export type PlotDataItem = {
  queriedData: MessagePathDataItem[];
  receiveTime: Time;
  headerStamp?: Time;
};

/**
 * A "reference line" plot path is a numeric value. It creates a horizontal line on the plot at the
 * specified value.
 * @returns true if the series config is a reference line
 */
export function isReferenceLinePlotPathType(path: Immutable<PlotPath>): boolean {
  return !isNaN(Number.parseFloat(path.value));
}

/**
 * Returns true if step interpolation is applicable for a path in the given X-axis mode.
 * Reference lines and XY modes (`custom` / `currentCustom`) do not use step interpolation.
 */
export function supportsStepInterpolation(
  path: Immutable<PlotPath>,
  xAxisVal: PlotXAxisVal,
): boolean {
  return !isReferenceLinePlotPathType(path) && !isXYPlotXAxisVal(xAxisVal);
}

/** Resolve effective interpolation mode (`"linear"` or `"step"`), defaulting to `"linear"`. */
export function resolvePlotInterpolation(
  path: Immutable<PlotPath>,
  xAxisVal: PlotXAxisVal,
): PlotInterpolation {
  if (!supportsStepInterpolation(path, xAxisVal)) {
    return "linear";
  }
  return path.interpolation === "step" ? "step" : "linear";
}

/** Resolve a path's Y-axis assignment, defaulting to `"y"` (primary left Y-axis). */
export function resolvePlotPathYAxisID(path: Immutable<Pick<PlotPath, "yAxisID">>): PlotYAxisID {
  return path.yAxisID === "y1" ? "y1" : "y";
}

/**
 * Returns true if any configured path (enabled or disabled, series or reference line) is assigned
 * to the secondary Y-axis (`"y1"`). Use for stable legend grouping and settings visibility.
 */
export function hasSecondaryYAxisPaths(paths: readonly Immutable<PlotPath>[]): boolean {
  return paths.some((path) => resolvePlotPathYAxisID(path) === "y1");
}

/**
 * Returns true if at least one enabled, non-empty path (series or reference line) is assigned
 * to the secondary Y-axis (`"y1"`). Use to determine whether the right Y-axis scale is active.
 */
export function hasActiveSecondaryYAxis(paths: readonly Immutable<PlotPath>[]): boolean {
  return paths.some(
    (path) => path.enabled && path.value.trim().length > 0 && resolvePlotPathYAxisID(path) === "y1",
  );
}

/** Resolve whether secondary Y-axis tick labels should be shown (defaults to `true`). */
export function resolveShowY1AxisLabels(
  config: Immutable<Pick<PlotConfig, "showY1AxisLabels">>,
): boolean {
  return config.showY1AxisLabels ?? true;
}

/**
 * Resolve effective XY aspect ratio mode. Non-XY modes always resolve to `"independent"`.
 */
export function resolvePlotAspectRatioMode(
  config: Immutable<Pick<PlotConfig, "aspectRatioMode" | "xAxisVal">>,
): PlotAspectRatioMode {
  if (!isXYPlotXAxisVal(config.xAxisVal)) {
    return "independent";
  }
  return config.aspectRatioMode === "equal" ? "equal" : "independent";
}

/**
 * Coalesces null, undefined and empty string to undefined.
 */
function presence<T>(value: undefined | T): undefined | T {
  if (value === "") {
    return undefined;
  }

  return value ?? undefined;
}

export function plotPathDisplayName(
  path: Readonly<PlotPath>,
  index: number,
  t: TFunction<"plot">,
): string {
  return presence(path.label) ?? presence(path.value) ?? `${t("series")} ${index + 1}`;
}
type DeprecatedPlotConfig = {
  showSidebar?: boolean;
  sidebarWidth?: number;
};

export type PlotConfig = DeprecatedPlotConfig & {
  paths: PlotPath[];
  minXValue?: number;
  maxXValue?: number;
  minYValue?: string | number;
  maxYValue?: string | number;
  /** Secondary (right) Y-axis bounds; omitted in legacy layouts. */
  minY1Value?: string | number;
  maxY1Value?: string | number;
  showLegend: boolean;
  legendDisplay: PlotLegendDisplay;
  showPlotValuesInLegend: boolean;
  showXAxisLabels: boolean;
  showYAxisLabels: boolean;
  /** Show tick labels on the secondary (right) Y-axis. Defaults to `true` when omitted. */
  showY1AxisLabels?: boolean;
  isSynced: boolean;
  xAxisVal: PlotXAxisVal;
  xAxisPath?: XAxisPlotPath;
  followingViewWidth?: number;
  /** XY plot axis scaling ratio (`"independent"` or `"equal"` 1:1 lock). Defaults to `"independent"`. */
  aspectRatioMode?: PlotAspectRatioMode;
  sidebarDimension: number;
  [PANEL_TITLE_CONFIG_KEY]?: string;
};
