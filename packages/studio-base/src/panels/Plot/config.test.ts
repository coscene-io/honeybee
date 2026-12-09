// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  hasActiveSecondaryYAxis,
  hasSecondaryYAxisPaths,
  isFloatingLegendDisplay,
  isReferenceLinePlotPathType,
  isXYPlotXAxisVal,
  normalizePlotXAxisVal,
  PlotPath,
  resolvePlotAspectRatioMode,
  resolvePlotInterpolation,
  resolvePlotPathYAxisID,
  resolveShowY1AxisLabels,
  supportsStepInterpolation,
} from "./config";

describe("isFloatingLegendDisplay", () => {
  it.each([
    "floating",
    "floating-top-right",
    "floating-bottom-left",
    "floating-bottom-right",
  ] as const)("returns true for '%s'", (display) => {
    expect(isFloatingLegendDisplay(display)).toBe(true);
  });

  it.each(["left", "top", "none"] as const)("returns false for '%s'", (display) => {
    expect(isFloatingLegendDisplay(display)).toBe(false);
  });
});

describe("normalizePlotXAxisVal", () => {
  it("migrates the deprecated partial timestamp layout value", () => {
    expect(normalizePlotXAxisVal("partialTimestamp")).toBe("timestamp");
  });

  it.each(["timestamp", "index", "custom", "currentCustom"] as const)(
    "keeps the active '%s' value",
    (value) => {
      expect(normalizePlotXAxisVal(value)).toBe(value);
    },
  );
});

describe("isReferenceLinePlotPathType", () => {
  it.each(["0", "1.2", "1e6"])("returns true for '%s'", (value) => {
    expect(
      isReferenceLinePlotPathType({ value, enabled: true, timestampMethod: "receiveTime" }),
    ).toBe(true);
  });

  it.each([
    "",
    "x",
    "x.y",
    ".y",
    '/tf{child_frame_id=="base_link"}',
    '"topic with spaces"."field with spaces"',
  ])("returns false for '%s'", (value) => {
    expect(
      isReferenceLinePlotPathType({ value, enabled: true, timestampMethod: "receiveTime" }),
    ).toBe(false);
  });
});

describe("isXYPlotXAxisVal", () => {
  it.each(["custom", "currentCustom"] as const)("returns true for '%s'", (xAxisVal) => {
    expect(isXYPlotXAxisVal(xAxisVal)).toBe(true);
  });

  it.each(["timestamp", "partialTimestamp", "index"] as const)(
    "returns false for '%s'",
    (xAxisVal) => {
      expect(isXYPlotXAxisVal(xAxisVal)).toBe(false);
    },
  );
});

describe("step interpolation helpers", () => {
  const seriesPath: PlotPath = {
    value: "/topic.data",
    enabled: true,
    timestampMethod: "receiveTime",
    interpolation: "step",
  };
  const referencePath: PlotPath = {
    value: "42",
    enabled: true,
    timestampMethod: "receiveTime",
    interpolation: "step",
  };

  it("supports step interpolation on non-reference paths in timestamp and index modes", () => {
    expect(supportsStepInterpolation(seriesPath, "timestamp")).toBe(true);
    expect(supportsStepInterpolation(seriesPath, "partialTimestamp")).toBe(true);
    expect(supportsStepInterpolation(seriesPath, "index")).toBe(true);
    expect(resolvePlotInterpolation(seriesPath, "timestamp")).toBe("step");
    expect(resolvePlotInterpolation(seriesPath, "index")).toBe("step");
  });

  it("defaults omitted interpolation to linear", () => {
    expect(
      resolvePlotInterpolation(
        { value: "/topic.data", enabled: true, timestampMethod: "receiveTime" },
        "timestamp",
      ),
    ).toBe("linear");
  });

  it("ignores step interpolation for reference lines and XY modes", () => {
    expect(supportsStepInterpolation(referencePath, "timestamp")).toBe(false);
    expect(resolvePlotInterpolation(referencePath, "timestamp")).toBe("linear");
    expect(supportsStepInterpolation(seriesPath, "custom")).toBe(false);
    expect(supportsStepInterpolation(seriesPath, "currentCustom")).toBe(false);
    expect(resolvePlotInterpolation(seriesPath, "custom")).toBe("linear");
    expect(resolvePlotInterpolation(seriesPath, "currentCustom")).toBe("linear");
  });
});

describe("dual Y-axis helpers", () => {
  it("defaults omitted yAxisID to primary 'y'", () => {
    expect(resolvePlotPathYAxisID({})).toBe("y");
    expect(resolvePlotPathYAxisID({ yAxisID: "y" })).toBe("y");
    expect(resolvePlotPathYAxisID({ yAxisID: "y1" })).toBe("y1");
  });

  it("distinguishes configured vs active secondary Y-axis paths", () => {
    const primaryOnly: PlotPath[] = [
      { value: "/a.x", enabled: true, timestampMethod: "receiveTime" },
    ];
    expect(hasSecondaryYAxisPaths(primaryOnly)).toBe(false);
    expect(hasActiveSecondaryYAxis(primaryOnly)).toBe(false);

    const disabledSecondary: PlotPath[] = [
      { value: "/a.x", enabled: true, timestampMethod: "receiveTime" },
      { value: "/b.y", enabled: false, timestampMethod: "receiveTime", yAxisID: "y1" },
    ];
    expect(hasSecondaryYAxisPaths(disabledSecondary)).toBe(true);
    expect(hasActiveSecondaryYAxis(disabledSecondary)).toBe(false);

    const emptySecondary: PlotPath[] = [
      { value: "  ", enabled: true, timestampMethod: "receiveTime", yAxisID: "y1" },
    ];
    expect(hasSecondaryYAxisPaths(emptySecondary)).toBe(true);
    expect(hasActiveSecondaryYAxis(emptySecondary)).toBe(false);

    const activeSeriesSecondary: PlotPath[] = [
      { value: "/b.y", enabled: true, timestampMethod: "receiveTime", yAxisID: "y1" },
    ];
    expect(hasSecondaryYAxisPaths(activeSeriesSecondary)).toBe(true);
    expect(hasActiveSecondaryYAxis(activeSeriesSecondary)).toBe(true);

    const activeRefLineSecondary: PlotPath[] = [
      { value: "10", enabled: true, timestampMethod: "receiveTime", yAxisID: "y1" },
    ];
    expect(hasSecondaryYAxisPaths(activeRefLineSecondary)).toBe(true);
    expect(hasActiveSecondaryYAxis(activeRefLineSecondary)).toBe(true);
  });

  it("defaults showY1AxisLabels to true when omitted", () => {
    expect(resolveShowY1AxisLabels({})).toBe(true);
    expect(resolveShowY1AxisLabels({ showY1AxisLabels: true })).toBe(true);
    expect(resolveShowY1AxisLabels({ showY1AxisLabels: false })).toBe(false);
  });
});

describe("resolvePlotAspectRatioMode", () => {
  it("resolves equal only in XY modes and defaults to independent", () => {
    expect(resolvePlotAspectRatioMode({ xAxisVal: "custom" })).toBe("independent");
    expect(resolvePlotAspectRatioMode({ xAxisVal: "custom", aspectRatioMode: "equal" })).toBe(
      "equal",
    );
    expect(
      resolvePlotAspectRatioMode({ xAxisVal: "currentCustom", aspectRatioMode: "equal" }),
    ).toBe("equal");
    expect(resolvePlotAspectRatioMode({ xAxisVal: "timestamp", aspectRatioMode: "equal" })).toBe(
      "independent",
    );
    expect(resolvePlotAspectRatioMode({ xAxisVal: "index", aspectRatioMode: "equal" })).toBe(
      "independent",
    );
  });
});
