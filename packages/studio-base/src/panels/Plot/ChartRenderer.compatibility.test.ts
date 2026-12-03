/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Chart, registerables } from "chart.js";

import { ChartRenderer } from "./ChartRenderer";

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
        borderColor: "#f5774d",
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
    expect(chart.data.datasets[1]?.borderColor).toBe("rgba(245, 119, 77, 0.25)");

    renderer.update({ type: "update", highlightedSeries: { configIndex: undefined } });
    expect(chart.data.datasets[0]?.borderWidth).toBe(1);
    expect(chart.data.datasets[1]?.borderColor).toBe("#f5774d");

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
