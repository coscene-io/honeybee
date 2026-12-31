/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, render, screen } from "@testing-library/react";
import EventEmitter from "eventemitter3";
import { createInstance } from "i18next";
import { createElement } from "react";
import { I18nextProvider, initReactI18next } from "react-i18next";

import { plot as enPlot } from "@foxglove/studio-base/i18n/en/plot";
import ThemeProvider from "@foxglove/studio-base/theme/ThemeProvider";

import type { ChartScales } from "./ChartRenderer";
import type { PlotCoordinator } from "./PlotCoordinator";
import { PlotMeasurementOverlay } from "./PlotMeasurementOverlay";
import {
  computeMeasurementDelta,
  createMeasurementPoint,
  formatDurationDelta,
  formatLatchedAge,
  formatMeasurementDisplayValue,
  formatMeasurementNumber,
  formatSignedMeasurementNumber,
  MeasurementPoint,
  nextMeasurementPoints,
  projectMeasurementPoint,
  resolveMeasurementPath,
  resolveMeasurementPointYAxisID,
  resolveMeasurementYScale,
} from "./plotMeasurement";

it("invalidates a measurement only when its raw or resolved coordinate path changes", () => {
  const path = "/wheel.speed.@mul($scale)";
  const original = resolveMeasurementPath(path, { scale: 1 });
  expect(resolveMeasurementPath(path, { scale: 1, unrelated: 2 })).toBe(original);
  expect(resolveMeasurementPath(path, { scale: 10 })).not.toBe(original);
  expect(resolveMeasurementPath("/p.x", {})).not.toBe(resolveMeasurementPath("/p.z", {}));
});

const DUAL_Y_SCALES: ChartScales = {
  x: { min: 0, max: 10, left: 50, right: 450, top: 220, bottom: 250 },
  y: { min: 0, max: 20, left: 0, right: 50, top: 20, bottom: 220 },
  y1: { min: 0, max: 1000, left: 450, right: 500, top: 20, bottom: 220 },
  chartArea: { left: 50, right: 450, top: 20, bottom: 220 },
};

const SINGLE_Y_SCALES: ChartScales = {
  x: DUAL_Y_SCALES.x,
  y: DUAL_Y_SCALES.y,
  chartArea: DUAL_Y_SCALES.chartArea,
};

async function createPlotI18n() {
  const i18n = createInstance();
  await i18n.use(initReactI18next).init({
    lng: "en",
    resources: { en: { plot: enPlot } },
    interpolation: { escapeValue: false },
  });
  return i18n;
}

function makeMockCoordinator(initialScales: ChartScales | undefined) {
  const emitter = new EventEmitter();
  let currentScales = initialScales;
  const coordinator = {
    getLatestScales: () => currentScales,
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
  } as unknown as PlotCoordinator;

  return {
    coordinator,
    emitScales: (nextScales: ChartScales | undefined) => {
      currentScales = nextScales;
      emitter.emit("scalesChanged", nextScales);
    },
  };
}

describe("plotMeasurement", () => {
  it("cycles clicked points through single inspection, dual delta, and fresh reset", () => {
    const a: MeasurementPoint = { x: 1, y: 2, configIndex: 0, yAxisID: "y" };
    const b: MeasurementPoint = { x: 4, y: 6, configIndex: 1, yAxisID: "y1" };
    const c: MeasurementPoint = { x: 10, y: -3 };

    expect(nextMeasurementPoints([], a)).toEqual([a]);
    expect(nextMeasurementPoints([a], b)).toEqual([a, b]);
    expect(nextMeasurementPoints([a, b], c)).toEqual([c]);
  });

  it("resolves measurement point Y-axis IDs with primary default", () => {
    expect(resolveMeasurementPointYAxisID({})).toBe("y");
    expect(resolveMeasurementPointYAxisID({ yAxisID: "y" })).toBe("y");
    expect(resolveMeasurementPointYAxisID({ yAxisID: "y1" })).toBe("y1");
  });

  it("creates normalized measurement points from candidates and configured paths", () => {
    const paths = [{ yAxisID: "y" as const }, { yAxisID: "y1" as const }, {}];

    expect(createMeasurementPoint({ x: 2, y: 5 })).toEqual({
      x: 2,
      y: 5,
      yAxisID: "y",
    });

    expect(createMeasurementPoint({ x: 3, y: 500, value: 500, configIndex: 1 }, { paths })).toEqual(
      {
        x: 3,
        y: 500,
        value: 500,
        configIndex: 1,
        yAxisID: "y1",
      },
    );

    expect(createMeasurementPoint({ x: 3, y: 10, configIndex: 2 }, { paths })).toEqual({
      x: 3,
      y: 10,
      configIndex: 2,
      yAxisID: "y",
    });

    // Explicit candidate yAxisID takes precedence over paths lookup.
    expect(
      createMeasurementPoint({ x: 3, y: 500, configIndex: 0, yAxisID: "y1" }, { paths }),
    ).toEqual({
      x: 3,
      y: 500,
      configIndex: 0,
      yAxisID: "y1",
    });
  });

  it("selects scales.y1 for secondary-axis points and falls back to scales.y when unavailable", () => {
    expect(resolveMeasurementYScale(undefined, { yAxisID: "y1" })).toBeUndefined();
    expect(resolveMeasurementYScale(DUAL_Y_SCALES, {})).toBe(DUAL_Y_SCALES.y);
    expect(resolveMeasurementYScale(DUAL_Y_SCALES, { yAxisID: "y" })).toBe(DUAL_Y_SCALES.y);
    expect(resolveMeasurementYScale(DUAL_Y_SCALES, { yAxisID: "y1" })).toBe(DUAL_Y_SCALES.y1);
    expect(resolveMeasurementYScale(SINGLE_Y_SCALES, { yAxisID: "y1" })).toBe(SINGLE_Y_SCALES.y);
  });

  it("projects points onto primary or secondary Y scales and reports chart-area bounds", () => {
    const primaryProjected = projectMeasurementPoint({ x: 5, y: 10, yAxisID: "y" }, DUAL_Y_SCALES);
    expect(primaryProjected).toEqual({
      px: 250,
      py: 120,
      inChartX: true,
      inChartY: true,
      inChart: true,
      yAxisID: "y",
    });

    // y = 750 on y1 [0, 1000] maps to top + 0.25 * 200 = 70 (whereas on y [0, 20] it would be off-chart).
    const secondaryProjected = projectMeasurementPoint(
      { x: 2.5, y: 750, yAxisID: "y1" },
      DUAL_Y_SCALES,
    );
    expect(secondaryProjected).toEqual({
      px: 150,
      py: 70,
      inChartX: true,
      inChartY: true,
      inChart: true,
      yAxisID: "y1",
    });

    // Falls back to scales.y when scales.y1 is absent.
    const fallbackProjected = projectMeasurementPoint(
      { x: 2.5, y: 15, yAxisID: "y1" },
      SINGLE_Y_SCALES,
    );
    expect(fallbackProjected).toEqual({
      px: 150,
      py: 70,
      inChartX: true,
      inChartY: true,
      inChart: true,
      yAxisID: "y1",
    });

    const outOfBounds = projectMeasurementPoint({ x: 12, y: 10, yAxisID: "y" }, DUAL_Y_SCALES);
    expect(outOfBounds.inChartX).toBe(false);
    expect(outOfBounds.inChartY).toBe(true);
    expect(outOfBounds.inChart).toBe(false);
  });

  it("computes dx, dy, slope, and optional Euclidean distance for same-axis primary points", () => {
    const a: MeasurementPoint = { x: 1, y: 2 };
    const b: MeasurementPoint = { x: 4, y: 6, yAxisID: "y" };

    expect(computeMeasurementDelta(a, b, { includeDistance: false })).toEqual({
      sameYAxis: true,
      yAxisID: "y",
      dx: 3,
      dy: 4,
      slope: 4 / 3,
    });
    expect(computeMeasurementDelta(a, b, { includeDistance: true })).toEqual({
      sameYAxis: true,
      yAxisID: "y",
      dx: 3,
      dy: 4,
      slope: 4 / 3,
      distance: 5,
    });
  });

  it("computes dx, dy, slope, and optional Euclidean distance for same-axis secondary points", () => {
    const a: MeasurementPoint = { x: 2, y: 100, yAxisID: "y1" };
    const b: MeasurementPoint = { x: 5, y: 400, yAxisID: "y1" };

    expect(computeMeasurementDelta(a, b, { includeDistance: false })).toEqual({
      sameYAxis: true,
      yAxisID: "y1",
      dx: 3,
      dy: 300,
      slope: 100,
    });
    expect(computeMeasurementDelta(a, b, { includeDistance: true })).toEqual({
      sameYAxis: true,
      yAxisID: "y1",
      dx: 3,
      dy: 300,
      slope: 100,
      distance: Math.hypot(3, 300),
    });
  });

  it("handles zero dx (omits slope) and zero dy with negative dx (normalizes -0 slope)", () => {
    const verticalDelta = computeMeasurementDelta(
      { x: 5, y: 2, yAxisID: "y" },
      { x: 5, y: 10, yAxisID: "y" },
      { includeDistance: true },
    );
    expect(verticalDelta).toEqual({
      sameYAxis: true,
      yAxisID: "y",
      dx: 0,
      dy: 8,
      distance: 8,
    });
    expect(verticalDelta.slope).toBeUndefined();

    const horizontalDelta = computeMeasurementDelta(
      { x: 5, y: 4, yAxisID: "y1" },
      { x: 2, y: 4, yAxisID: "y1" },
    );
    expect(horizontalDelta.sameYAxis).toBe(true);
    expect(Object.is(horizontalDelta.slope, 0)).toBe(true);
  });

  it("omits dy, slope, and distance when measuring across different Y axes", () => {
    const primary: MeasurementPoint = { x: 1, y: 2, yAxisID: "y" };
    const implicitPrimary: MeasurementPoint = { x: 1, y: 2 };
    const secondary: MeasurementPoint = { x: 4, y: 500, yAxisID: "y1" };

    const deltaAB = computeMeasurementDelta(primary, secondary, { includeDistance: true });
    expect(deltaAB).toEqual({ sameYAxis: false, dx: 3 });
    expect(deltaAB.dy).toBeUndefined();
    expect(deltaAB.slope).toBeUndefined();
    expect(deltaAB.distance).toBeUndefined();
    expect(deltaAB.yAxisID).toBeUndefined();

    const deltaBA = computeMeasurementDelta(secondary, implicitPrimary, { includeDistance: false });
    expect(deltaBA).toEqual({ sameYAxis: false, dx: -3 });
    expect(deltaBA.dy).toBeUndefined();
    expect(deltaBA.slope).toBeUndefined();
  });

  it("formats numbers, signed deltas, durations, and latched ages cleanly", () => {
    expect(formatMeasurementNumber(0)).toBe("0");
    expect(formatMeasurementNumber(-0)).toBe("0");
    expect(formatMeasurementNumber(0.1 + 0.2)).toBe("0.3");
    expect(formatMeasurementNumber(1e-6)).toBe("1e-6");
    expect(formatMeasurementNumber(12_345_678)).toBe("1.2346e+7");

    expect(formatSignedMeasurementNumber(2.5)).toBe("+2.5");
    expect(formatSignedMeasurementNumber(-2.5)).toBe("-2.5");
    expect(formatSignedMeasurementNumber(0)).toBe("0");

    expect(formatDurationDelta(0)).toBe("0s");
    expect(formatDurationDelta(0.42)).toBe("+420ms");
    expect(formatDurationDelta(-1.25)).toBe("-1.25s");
    expect(formatDurationDelta(72.5)).toBe("+1m 12.5s");

    expect(formatLatchedAge(0)).toBe("0ms");
    expect(formatLatchedAge(0.0002)).toBe("<1ms");
    expect(formatLatchedAge(0.4)).toBe("400ms");
    expect(formatLatchedAge(1.25)).toBe("1.25s");
    expect(formatLatchedAge(12.34)).toBe("12.3s");
    expect(formatLatchedAge(125)).toBe("2m 5s");
  });

  it("formats display values for numbers, booleans, bigints, strings, and Time values", () => {
    expect(formatMeasurementDisplayValue({ x: 0, y: 3.5 })).toBe("3.5");
    expect(formatMeasurementDisplayValue({ x: 0, y: 1, value: true })).toBe("true");
    expect(formatMeasurementDisplayValue({ x: 0, y: 10, value: 9007199254740993n })).toBe(
      "9007199254740993",
    );
    expect(formatMeasurementDisplayValue({ x: 0, y: 0, value: "ACTIVE" })).toBe("ACTIVE");
    expect(
      formatMeasurementDisplayValue({ x: 0, y: 0, value: { sec: 12, nsec: 500_000_000 } }),
    ).toBe("12.5");
  });
});

describe("PlotMeasurementOverlay dual Y-axis rendering", () => {
  it("projects y1 points via scales.y1 and shows Different Y axes for cross-axis measurements", async () => {
    const i18n = await createPlotI18n();
    const { coordinator, emitScales } = makeMockCoordinator(DUAL_Y_SCALES);
    const points: MeasurementPoint[] = [
      { x: 2, y: 10, configIndex: 0, yAxisID: "y" },
      { x: 6, y: 750, configIndex: 1, yAxisID: "y1" },
    ];

    render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          ThemeProvider,
          { isDark: true },
          createElement(PlotMeasurementOverlay, {
            coordinator,
            points,
            xAxisMode: "timestamp",
            colorsByConfigIndex: { 0: "#ff0000", 1: "#00ff00" },
            labelsByConfigIndex: { 0: "/vel", 1: "/rpm" },
            legendDisplay: "floating",
            onClear: jest.fn(),
          }),
        ),
      ),
    );

    const markerA = screen.getByTestId("plot-measurement-marker-A");
    const markerB = screen.getByTestId("plot-measurement-marker-B");
    expect(markerA.getAttribute("data-yaxis")).toBe("y");
    expect(markerB.getAttribute("data-yaxis")).toBe("y1");

    const circleA = markerA.querySelector("circle");
    const circleB = markerB.querySelector("circle");
    expect(circleA?.getAttribute("cy")).toBe("120");
    expect(circleB?.getAttribute("cy")).toBe("70");

    expect(screen.getByTestId("plot-measurement-axis-A").textContent).toBe("Primary Y Axis");
    expect(screen.getByTestId("plot-measurement-axis-B").textContent).toBe("Secondary Y Axis");
    expect(screen.getByTestId("plot-measurement-delta-x").textContent).toBe("+4s");
    expect(screen.getByTestId("plot-measurement-different-y-axes").textContent).toBe(
      "Different Y axes",
    );
    expect(screen.queryByTestId("plot-measurement-delta-y")).toBeNull();
    expect(screen.queryByTestId("plot-measurement-slope")).toBeNull();
    expect(screen.queryByTestId("plot-measurement-distance")).toBeNull();

    // When scales.y1 disappears, y1 point falls back to scales.y without throwing.
    act(() => {
      emitScales(SINGLE_Y_SCALES);
    });
    expect(markerB.querySelector("circle")).toBeNull();
  });

  it("suppresses XY chord segment and distance for cross-axis XY measurements", async () => {
    const i18n = await createPlotI18n();
    const { coordinator } = makeMockCoordinator(DUAL_Y_SCALES);

    render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          ThemeProvider,
          { isDark: true },
          createElement(PlotMeasurementOverlay, {
            coordinator,
            points: [
              { x: 2, y: 10, configIndex: 0, yAxisID: "y" },
              { x: 6, y: 750, configIndex: 1, yAxisID: "y1" },
            ],
            xAxisMode: "custom",
            colorsByConfigIndex: { 0: "#ff0000", 1: "#00ff00" },
            labelsByConfigIndex: { 0: "/x_vs_y", 1: "/x_vs_y1" },
            legendDisplay: "floating",
            onClear: jest.fn(),
          }),
        ),
      ),
    );

    const svg = screen.getByTestId("plot-measurement-svg");
    expect(svg.querySelector('line[stroke-dasharray="4 3"]')).toBeNull();
    expect(screen.getByTestId("plot-measurement-delta-x").textContent).toBe("+4");
    expect(screen.getByTestId("plot-measurement-different-y-axes").textContent).toBe(
      "Different Y axes",
    );
    expect(screen.queryByTestId("plot-measurement-distance")).toBeNull();
  });

  it("renders deltaY and slope for same-axis secondary points and hides axis tags on single-Y plots", async () => {
    const i18n = await createPlotI18n();
    const { coordinator: dualCoord } = makeMockCoordinator(DUAL_Y_SCALES);

    const { unmount } = render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          ThemeProvider,
          { isDark: true },
          createElement(PlotMeasurementOverlay, {
            coordinator: dualCoord,
            points: [
              { x: 2, y: 200, configIndex: 1, yAxisID: "y1" },
              { x: 4, y: 600, configIndex: 1, yAxisID: "y1" },
            ],
            xAxisMode: "timestamp",
            colorsByConfigIndex: { 1: "#00ff00" },
            labelsByConfigIndex: { 1: "/rpm" },
            legendDisplay: "floating",
            onClear: jest.fn(),
          }),
        ),
      ),
    );

    expect(screen.getByTestId("plot-measurement-delta-x").textContent).toBe("+2s");
    expect(screen.getByTestId("plot-measurement-delta-y").textContent).toBe("+400");
    expect(screen.getByTestId("plot-measurement-slope").textContent).toBe("+200/s");
    expect(screen.queryByTestId("plot-measurement-different-y-axes")).toBeNull();
    expect(screen.getByTestId("plot-measurement-axis-A").textContent).toBe("Secondary Y Axis");
    expect(screen.getByTestId("plot-measurement-axis-B").textContent).toBe("Secondary Y Axis");

    unmount();

    const { coordinator: singleCoord } = makeMockCoordinator(SINGLE_Y_SCALES);
    render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          ThemeProvider,
          { isDark: true },
          createElement(PlotMeasurementOverlay, {
            coordinator: singleCoord,
            points: [
              { x: 1, y: 2, configIndex: 0 },
              { x: 4, y: 6, configIndex: 0 },
            ],
            xAxisMode: "custom",
            colorsByConfigIndex: { 0: "#ff0000" },
            labelsByConfigIndex: { 0: "/pose" },
            legendDisplay: "floating",
            onClear: jest.fn(),
          }),
        ),
      ),
    );

    expect(screen.queryByTestId("plot-measurement-axis-A")).toBeNull();
    expect(screen.queryByTestId("plot-measurement-axis-B")).toBeNull();
    expect(screen.getByTestId("plot-measurement-delta-x").textContent).toBe("+3");
    expect(screen.getByTestId("plot-measurement-delta-y").textContent).toBe("+4");
    expect(screen.getByTestId("plot-measurement-slope").textContent).toBe("+1.333333");
    expect(screen.getByTestId("plot-measurement-distance").textContent).toBe("5");
    expect(
      screen.getByTestId("plot-measurement-svg").querySelector('line[stroke-dasharray="4 3"]'),
    ).not.toBeNull();
  });
});
