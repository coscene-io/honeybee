/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Chart, LinearScaleOptions, registerables } from "chart.js";
import AnnotationPlugin from "chartjs-plugin-annotation";

import { ChartRenderer, Datum } from "./ChartRenderer";
import { PackedDatasetWriter } from "./PackedDataset";

function withChartRenderer(
  width: number,
  height: number,
  run: (renderer: ChartRenderer, canvas: HTMLCanvasElement) => void,
): void {
  Chart.register(...registerables, AnnotationPlugin);
  const originalOffscreenCanvas = globalThis.OffscreenCanvas;
  // Select Chart.js's real BasicPlatform as in the worker; canvas drawing comes from jest-canvas-mock.
  globalThis.OffscreenCanvas = HTMLCanvasElement as unknown as typeof OffscreenCanvas;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  try {
    const renderer = new ChartRenderer({
      canvas: canvas as unknown as OffscreenCanvas,
      devicePixelRatio: 1,
      gridColor: "#888",
      tickColor: "#fff",
    });
    run(renderer, canvas);
  } finally {
    Chart.getChart(canvas)?.destroy();
    globalThis.OffscreenCanvas = originalOffscreenCanvas;
  }
}

it("keeps the zoom fork's worker wheel and pan bridge compatible with Chart.js 4", () => {
  Chart.register(...registerables);
  const originalOffscreenCanvas = globalThis.OffscreenCanvas;
  // Select Chart.js's real BasicPlatform as in the worker; canvas drawing comes from jest-canvas-mock.
  globalThis.OffscreenCanvas = HTMLCanvasElement as unknown as typeof OffscreenCanvas;
  const canvas = document.createElement("canvas");
  canvas.width = 600;
  canvas.height = 400;
  try {
    const renderer = new ChartRenderer({
      canvas: canvas as unknown as OffscreenCanvas,
      devicePixelRatio: 1,
      gridColor: "#888",
      tickColor: "#fff",
    });
    renderer.updateDatasets([
      {
        data: [
          { x: 0, y: 0 },
          { x: 100, y: 1 },
        ],
      },
    ]);
    const initial = renderer.update({
      type: "update",
      xBounds: { min: 0, max: 100 },
      yBounds: { min: 0, max: 1 },
    })!;
    expect(initial.chartArea.right).toBeGreaterThan(initial.chartArea.left);
    expect(initial.chartArea.bottom).toBeGreaterThan(initial.chartArea.top);
    const base = {
      boundingClientRect: new DOMRect(0, 0, 600, 400),
      deltaX: 0,
      deltaY: 0,
      cancelable: false,
    };
    const zoomed = renderer.update({
      type: "update",
      interactionEvents: [{ ...base, type: "wheel", clientX: 300, clientY: 200, deltaY: -100 }],
    })!;
    expect(zoomed.x.max - zoomed.x.min).toBeLessThan(initial.x.max - initial.x.min);
    expect(zoomed.y.max - zoomed.y.min).toBeCloseTo(initial.y.max - initial.y.min);

    const zoomedYOnly = renderer.update({
      type: "update",
      interactionEvents: [
        { ...base, type: "wheel", clientX: 300, clientY: 200, deltaY: -100, zoomMode: "y" },
      ],
    })!;
    expect(zoomedYOnly.x.min).toBeCloseTo(zoomed.x.min);
    expect(zoomedYOnly.x.max).toBeCloseTo(zoomed.x.max);
    expect(zoomedYOnly.y.max - zoomedYOnly.y.min).toBeLessThan(zoomed.y.max - zoomed.y.min);

    const zoomedXY = renderer.update({
      type: "update",
      interactionEvents: [
        { ...base, type: "wheel", clientX: 300, clientY: 200, deltaY: -100, zoomMode: "xy" },
      ],
    })!;
    expect(zoomedXY.x.max - zoomedXY.x.min).toBeLessThan(zoomedYOnly.x.max - zoomedYOnly.x.min);
    expect(zoomedXY.y.max - zoomedXY.y.min).toBeLessThan(zoomedYOnly.y.max - zoomedYOnly.y.min);

    const panned = renderer.update({
      type: "update",
      interactionEvents: [
        { ...base, type: "panstart", center: { x: 300, y: 200 } },
        { ...base, type: "panmove", deltaX: 40 },
        { ...base, type: "panend" },
      ],
    })!;
    expect(panned.x.min).not.toBe(zoomedXY.x.min);
    expect(panned.x.max - panned.x.min).toBeCloseTo(zoomedXY.x.max - zoomedXY.x.min);

    // Highlighting boosts the active series and dims sibling series, and clearing restores defaults.
    renderer.updateDatasets([
      {
        borderColor: "#4e98e2",
        borderWidth: 1,
        pointRadius: 2,
        data: [
          { x: 0, y: 0 },
          { x: 50, y: 0.5 },
          { x: 100, y: 1 },
        ],
      },
      {
        borderColor: "rebeccapurple",
        borderWidth: 1,
        pointRadius: 2,
        data: [
          { x: 0, y: 1 },
          { x: 50, y: 0.5 },
          { x: 100, y: 0 },
        ],
      },
    ]);
    const resetScales = renderer.update({
      type: "update",
      xBounds: { min: 0, max: 100 },
      yBounds: { min: 0, max: 1 },
      highlightedSeries: { configIndex: 0 },
    })!;
    const chart = Chart.getChart(canvas)!;
    expect(chart.data.datasets[0]?.borderWidth).toBeGreaterThan(1);
    expect(chart.data.datasets[1]?.borderColor).toBe("rgba(102, 51, 153, 0.25)");

    renderer.update({ type: "update", highlightedSeries: { configIndex: undefined } });
    expect(chart.data.datasets[0]?.borderWidth).toBe(1);
    expect(chart.data.datasets[1]?.borderColor).toBe("rebeccapurple");

    const midX = (resetScales.x.left + resetScales.x.right) / 2;
    const midY = (resetScales.y.top + resetScales.y.bottom) / 2;
    const hovered = renderer.getElementsAtPixel({ x: midX, y: midY });
    expect(hovered.length).toBeGreaterThan(0);
    expect(hovered[0]?.distancePx).toBeLessThan(1);
  } finally {
    Chart.getChart(canvas)?.destroy();
    globalThis.OffscreenCanvas = originalOffscreenCanvas;
  }
});

it("supports dual Y-axis scaling, reference lines, isolated y/y1 wheel zoom, and y1 hit testing", () => {
  withChartRenderer(600, 400, (renderer, canvas) => {
    renderer.updateDatasets([
      {
        yAxisID: "y",
        stepped: "before",
        borderColor: "#4e98e2",
        data: [
          { x: 0, y: 0 },
          { x: 50, y: 5 },
          { x: 100, y: 10 },
        ],
      },
      {
        yAxisID: "y1",
        borderColor: "#f5774d",
        data: [
          { x: 0, y: 0 },
          { x: 50, y: 900 },
          { x: 100, y: 1000 },
        ],
      },
    ]);

    const initial = renderer.update({
      type: "update",
      hasSecondaryYAxis: true,
      showY1AxisLabels: true,
      xBounds: { min: 0, max: 100 },
      yBounds: { min: 0, max: 10 },
      y1Bounds: { min: 0, max: 1000 },
      referenceLines: [{ color: "#00ff00", value: 500, yAxisID: "y1" }],
    })!;

    expect(initial.y1).toBeDefined();
    expect(initial.y1?.min).toBe(0);
    expect(initial.y1?.max).toBe(1000);
    const chart = Chart.getChart(canvas) as Chart<"scatter", Datum[]>;
    const y1Options = chart.options.scales?.y1 as Partial<LinearScaleOptions> | undefined;
    expect(y1Options?.position).toBe("right");
    expect(y1Options?.grid?.drawOnChartArea).toBe(false);
    expect(chart.data.datasets[0]?.stepped).toBe("before");
    expect(chart.options.plugins?.annotation?.annotations).toEqual([
      expect.objectContaining({ scaleID: "y1", value: 500 }),
    ]);

    const base = {
      boundingClientRect: new DOMRect(0, 0, 600, 400),
      deltaX: 0,
      deltaY: 0,
      cancelable: false,
    };

    // Isolated y1 wheel zoom modifies only y1, leaving x and primary y untouched.
    const zoomedY1Only = renderer.update({
      type: "update",
      interactionEvents: [
        {
          ...base,
          type: "wheel",
          clientX: 575,
          clientY: 200,
          deltaY: -100,
          zoomMode: "y",
          yAxisTarget: "y1",
        },
      ],
    })!;
    expect(zoomedY1Only.x.min).toBeCloseTo(initial.x.min);
    expect(zoomedY1Only.x.max).toBeCloseTo(initial.x.max);
    expect(zoomedY1Only.y.min).toBeCloseTo(initial.y.min);
    expect(zoomedY1Only.y.max).toBeCloseTo(initial.y.max);
    expect(zoomedY1Only.y1!.max - zoomedY1Only.y1!.min).toBeLessThan(1000);

    // Isolated primary y wheel zoom modifies only y, leaving x and y1 untouched.
    const zoomedYOnly = renderer.update({
      type: "update",
      interactionEvents: [
        {
          ...base,
          type: "wheel",
          clientX: 25,
          clientY: 200,
          deltaY: -100,
          zoomMode: "y",
          yAxisTarget: "y",
        },
      ],
    })!;
    expect(zoomedYOnly.y.max - zoomedYOnly.y.min).toBeLessThan(10);
    expect(zoomedYOnly.y1!.min).toBeCloseTo(zoomedY1Only.y1!.min);
    expect(zoomedYOnly.y1!.max).toBeCloseTo(zoomedY1Only.y1!.max);

    // Hit-testing near (50, 900) on y1 projects using scales.y1 and identifies yAxisID: "y1".
    const resetScales = renderer.update({
      type: "update",
      xBounds: { min: 0, max: 100 },
      yBounds: { min: 0, max: 10 },
      y1Bounds: { min: 0, max: 1000 },
    })!;
    const px = (resetScales.x.left + resetScales.x.right) / 2;
    const pyFor900 =
      resetScales.y1!.top + ((1000 - 900) / 1000) * (resetScales.y1!.bottom - resetScales.y1!.top);
    const hits = renderer.getElementsAtPixel({ x: px, y: pyFor900 });
    expect(hits[0]?.configIndex).toBe(1);
    expect(hits[0]?.yAxisID).toBe("y1");
    expect(hits[0]?.data.y).toBe(900);
    expect(hits[0]?.distancePx).toBeLessThan(1);

    // The tooltip still groups by X. A measurement snaps in two dimensions even when
    // the click falls just outside the point's horizontal hit radius.
    const offset = { x: px + 8, y: pyFor900 };
    expect(renderer.getElementsAtPixel(offset)).toHaveLength(0);
    const [nearest] = renderer.getElementsAtPixel(offset, "nearest");
    expect(nearest).toMatchObject({ configIndex: 1, yAxisID: "y1", data: { y: 900 } });
    expect(nearest?.distancePx).toBeCloseTo(8);

    // Disabling secondary Y-axis removes y1 from reported scales.
    renderer.updateDatasets([
      {
        yAxisID: "y",
        data: [
          { x: 0, y: 0 },
          { x: 100, y: 10 },
        ],
      },
    ]);
    const disabledScales = renderer.update({
      type: "update",
      hasSecondaryYAxis: false,
    })!;
    expect(disabledScales.y1).toBeUndefined();
  });
});

it("enforces XY 1:1 equal aspect ratio across auto-range, repeated resizes, wheel zoom, and pan", () => {
  withChartRenderer(600, 400, (renderer) => {
    renderer.updateDatasets([
      {
        data: [
          { x: 0, y: 0 },
          { x: 10, y: 10 },
        ],
      },
    ]);

    const initial = renderer.update({
      type: "update",
      aspectRatioMode: "equal",
      xBounds: { min: 0, max: 10 },
      yBounds: { min: 0, max: 10 },
    })!;
    const density = (scales: typeof initial) => {
      const w = scales.chartArea.right - scales.chartArea.left;
      const h = scales.chartArea.bottom - scales.chartArea.top;
      return {
        dx: (scales.x.max - scales.x.min) / w,
        dy: (scales.y.max - scales.y.min) / h,
      };
    };
    const d0 = density(initial);
    expect(d0.dx).toBeCloseTo(d0.dy, 6);

    // Resizing 600x400 -> 400x600 -> 600x400 maintains 1:1 without compounding zoom-out.
    const portrait = renderer.update({
      type: "update",
      size: { width: 400, height: 600 },
    })!;
    const dPortrait = density(portrait);
    expect(dPortrait.dx).toBeCloseTo(dPortrait.dy, 6);

    const backToLandscape = renderer.update({
      type: "update",
      size: { width: 600, height: 400 },
    })!;
    expect(backToLandscape.x.min).toBeCloseTo(initial.x.min, 4);
    expect(backToLandscape.x.max).toBeCloseTo(initial.x.max, 4);
    expect(backToLandscape.y.min).toBeCloseTo(initial.y.min, 4);
    expect(backToLandscape.y.max).toBeCloseTo(initial.y.max, 4);

    // Wheel zoom in equal mode scales both axes uniformly preserving 1:1.
    const base = {
      boundingClientRect: new DOMRect(0, 0, 600, 400),
      deltaX: 0,
      deltaY: 0,
      cancelable: false,
    };
    const zoomed = renderer.update({
      type: "update",
      interactionEvents: [
        {
          ...base,
          type: "wheel",
          clientX: 300,
          clientY: 200,
          deltaY: -100,
          zoomMode: "xy",
          lockAspectRatio: true,
        },
      ],
    })!;
    const dZoomed = density(zoomed);
    expect(dZoomed.dx).toBeCloseTo(dZoomed.dy, 6);
    expect(zoomed.x.max - zoomed.x.min).toBeLessThan(initial.x.max - initial.x.min);

    // Panning preserves exact 1:1 spans while translating both axes.
    const panned = renderer.update({
      type: "update",
      interactionEvents: [
        { ...base, type: "panstart", center: { x: 300, y: 200 }, deltaX: 0, deltaY: 0 },
        { ...base, type: "panmove", deltaX: 50, deltaY: -25 },
        { ...base, type: "panend", deltaX: 50, deltaY: -25 },
      ],
    })!;
    const dPanned = density(panned);
    expect(dPanned.dx).toBeCloseTo(dPanned.dy, 6);
    expect(panned.x.max - panned.x.min).toBeCloseTo(zoomed.x.max - zoomed.x.min, 5);
    expect(panned.x.min).not.toBeCloseTo(zoomed.x.min, 3);
    expect(panned.y.min).not.toBeCloseTo(zoomed.y.min, 3);
  });
});

it("dims out-of-window XY points/segments and composes cleanly with hover highlighting", () => {
  withChartRenderer(600, 400, (renderer, canvas) => {
    const writer0 = new PackedDatasetWriter(3, { trackInWindow: true });
    writer0.set(0, 0, 0, 0, "outside");
    writer0.set(1, 5, 5, 5, "inside");
    writer0.set(2, 10, 10, 10, "inside");

    const writer1 = new PackedDatasetWriter(2, { trackInWindow: true });
    writer1.set(0, 0, 10, 10, "inside");
    writer1.set(1, 10, 0, 0, "outside");

    renderer.updateDatasets([
      {
        borderColor: "#4e98e2",
        pointBackgroundColor: "#4e98e2",
        pointBorderColor: "transparent",
        borderWidth: 1,
        pointRadius: 2,
        data: [],
        packedData: writer0.finish(),
      },
      {
        borderColor: "#f5774d",
        pointBackgroundColor: "#f5774d",
        pointBorderColor: "transparent",
        borderWidth: 1,
        pointRadius: 2,
        data: [],
        packedData: writer1.finish(),
      },
    ]);

    const chart = Chart.getChart(canvas) as Chart<"scatter", Datum[]>;
    const ds0 = chart.data.datasets[0];
    const ds1 = chart.data.datasets[1];
    if (!ds0 || !ds1) {
      throw new Error("Expected two datasets on chart");
    }

    // Segment (0->1) has outside endpoint -> dimmed; segment (1->2) has both inside -> full color.
    const segBorder0 = (
      ds0.segment as {
        borderColor: (ctx: { p0DataIndex: number; p1DataIndex: number }) => string;
      }
    ).borderColor;
    const ptBg0 = ds0.pointBackgroundColor as (ctx: { dataIndex: number }) => string;
    expect(segBorder0({ p0DataIndex: 0, p1DataIndex: 1 })).toBe("rgba(78, 152, 226, 0.2)");
    expect(segBorder0({ p0DataIndex: 1, p1DataIndex: 2 })).toBe("#4e98e2");
    expect(ptBg0({ dataIndex: 0 })).toBe("rgba(78, 152, 226, 0.2)");
    expect(ptBg0({ dataIndex: 1 })).toBe("#4e98e2");

    // Highlighting series 0 dims sibling series 1 while preserving per-point time-window dimming.
    renderer.update({ type: "update", highlightedSeries: { configIndex: 0 } });
    const ptBg1Dimmed = ds1.pointBackgroundColor as (ctx: { dataIndex: number }) => string;
    expect(ptBg1Dimmed({ dataIndex: 0 })).toBe("rgba(245, 119, 77, 0.25)");
    expect(ptBg1Dimmed({ dataIndex: 1 })).toBe("rgba(245, 119, 77, 0.05)");

    // Clearing highlight restores time-window dimming cleanly without clobbering it.
    renderer.update({ type: "update", highlightedSeries: { configIndex: undefined } });
    const ptBg1Restored = ds1.pointBackgroundColor as (ctx: { dataIndex: number }) => string;
    expect(ptBg1Restored({ dataIndex: 0 })).toBe("#f5774d");
    expect(ptBg1Restored({ dataIndex: 1 })).toBe("rgba(245, 119, 77, 0.2)");
  });
});

it("keeps the orthogonal auto-ranged axis stable during single-axis pan in XY 1:1 equal mode", () => {
  const diagonal = Array.from({ length: 11 }, (_, idx) => ({ x: idx, y: idx }));

  // Repro A: landscape 600x400, auto Y, pure horizontal pan must not re-auto-range Y.
  withChartRenderer(600, 400, (renderer) => {
    renderer.updateDatasets([{ data: diagonal }]);
    const initial = renderer.update({
      type: "update",
      aspectRatioMode: "equal",
      xBounds: { min: 0, max: 10 },
      yBounds: { min: undefined, max: undefined },
    })!;

    const base = {
      boundingClientRect: new DOMRect(0, 0, 600, 400),
      deltaX: 0,
      deltaY: 0,
      cancelable: false,
    };
    const panned = renderer.update({
      type: "update",
      interactionEvents: [
        { ...base, type: "panstart", center: { x: 300, y: 200 }, deltaX: 0, deltaY: 0 },
        { ...base, type: "panmove", deltaX: 200, deltaY: 0 },
        { ...base, type: "panend", deltaX: 200, deltaY: 0 },
      ],
    })!;
    const afterFollowupRender = renderer.update({ type: "update" })!;

    expect(panned.x.min).toBeLessThan(initial.x.min);
    expect(panned.y.min).toBeCloseTo(initial.y.min, 6);
    expect(panned.y.max).toBeCloseTo(initial.y.max, 6);
    expect(afterFollowupRender.y.min).toBeCloseTo(initial.y.min, 6);
    expect(afterFollowupRender.y.max).toBeCloseTo(initial.y.max, 6);
    const w = panned.chartArea.right - panned.chartArea.left;
    const h = panned.chartArea.bottom - panned.chartArea.top;
    expect((panned.x.max - panned.x.min) / w).toBeCloseTo((panned.y.max - panned.y.min) / h, 6);
  });

  // Repro B: portrait 400x600, auto X & auto Y, pure vertical pan must not re-auto-range X.
  withChartRenderer(400, 600, (renderer) => {
    renderer.updateDatasets([{ data: diagonal }]);
    const initial = renderer.update({
      type: "update",
      aspectRatioMode: "equal",
      xBounds: { min: undefined, max: undefined },
      yBounds: { min: undefined, max: undefined },
    })!;

    const base = {
      boundingClientRect: new DOMRect(0, 0, 400, 600),
      deltaX: 0,
      deltaY: 0,
      cancelable: false,
    };
    const panned = renderer.update({
      type: "update",
      interactionEvents: [
        { ...base, type: "panstart", center: { x: 200, y: 300 }, deltaX: 0, deltaY: 0 },
        { ...base, type: "panmove", deltaX: 0, deltaY: 200 },
        { ...base, type: "panend", deltaX: 0, deltaY: 200 },
      ],
    })!;
    const afterFollowupRender = renderer.update({ type: "update" })!;

    expect(panned.y.min).toBeGreaterThan(initial.y.min);
    expect(panned.x.min).toBeCloseTo(initial.x.min, 6);
    expect(panned.x.max).toBeCloseTo(initial.x.max, 6);
    expect(afterFollowupRender.x.min).toBeCloseTo(initial.x.min, 6);
    expect(afterFollowupRender.x.max).toBeCloseTo(initial.x.max, 6);
    const w = panned.chartArea.right - panned.chartArea.left;
    const h = panned.chartArea.bottom - panned.chartArea.top;
    expect((panned.x.max - panned.x.min) / w).toBeCloseTo((panned.y.max - panned.y.min) / h, 6);
  });
});
