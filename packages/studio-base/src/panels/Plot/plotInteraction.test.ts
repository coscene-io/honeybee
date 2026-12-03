// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { ChartScales } from "./ChartRenderer";
import {
  computeBoxZoomBounds,
  computeBoxZoomRect,
  getAxisRegionAtPoint,
  pixelToXValue,
  pixelToYValue,
  resolveBoxZoomMode,
  resolveWheelZoomDelta,
  resolveWheelZoomMode,
  xValueToPixel,
  yValueToPixel,
} from "./plotInteraction";

const sampleScales: ChartScales = {
  x: { min: 0, max: 100, left: 50, right: 550, top: 360, bottom: 400 },
  y: { min: -10, max: 10, left: 0, right: 50, top: 20, bottom: 360 },
  chartArea: { left: 50, right: 550, top: 20, bottom: 360 },
};

describe("plotInteraction", () => {
  describe("getAxisRegionAtPoint", () => {
    it("identifies chart area, y-axis region, and x-axis region", () => {
      expect(getAxisRegionAtPoint({ x: 200, y: 150 }, sampleScales)).toBe("chart");
      expect(getAxisRegionAtPoint({ x: 25, y: 150 }, sampleScales)).toBe("y");
      expect(getAxisRegionAtPoint({ x: 200, y: 380 }, sampleScales)).toBe("x");
      expect(getAxisRegionAtPoint({ x: 20, y: 380 }, sampleScales)).toBe("chart");
      expect(getAxisRegionAtPoint({ x: 25, y: 150 }, undefined)).toBe("chart");
    });
  });

  describe("resolveWheelZoomMode", () => {
    it("prioritizes modifier keys over axis hover and defaults", () => {
      expect(
        resolveWheelZoomMode({
          point: { x: 25, y: 150 },
          scales: sampleScales,
          altKey: true,
          shiftKey: false,
          defaultMode: "xy",
        }),
      ).toBe("x");

      expect(
        resolveWheelZoomMode({
          point: { x: 200, y: 380 },
          scales: sampleScales,
          altKey: false,
          shiftKey: true,
          defaultMode: "x",
        }),
      ).toBe("y");

      expect(
        resolveWheelZoomMode({
          point: { x: 200, y: 150 },
          scales: sampleScales,
          altKey: true,
          shiftKey: true,
          defaultMode: "x",
        }),
      ).toBe("xy");
    });

    it("falls back to axis hover when no modifiers are active", () => {
      expect(
        resolveWheelZoomMode({
          point: { x: 25, y: 150 },
          scales: sampleScales,
          altKey: false,
          shiftKey: false,
          defaultMode: "x",
        }),
      ).toBe("y");

      expect(
        resolveWheelZoomMode({
          point: { x: 200, y: 380 },
          scales: sampleScales,
          altKey: false,
          shiftKey: false,
          defaultMode: "xy",
        }),
      ).toBe("x");
    });

    it("supports legacy v/b zoom overrides and plot-mode defaults", () => {
      expect(
        resolveWheelZoomMode({
          point: { x: 200, y: 150 },
          scales: sampleScales,
          altKey: false,
          shiftKey: false,
          legacyZoomMode: "y",
          defaultMode: "x",
        }),
      ).toBe("y");

      expect(
        resolveWheelZoomMode({
          point: { x: 200, y: 150 },
          scales: sampleScales,
          altKey: false,
          shiftKey: false,
          defaultMode: "xy",
        }),
      ).toBe("xy");
    });
  });

  describe("resolveWheelZoomDelta", () => {
    it("uses deltaY normally, falls back to deltaX with Shift on macOS, and ignores pure horizontal scrolls", () => {
      expect(resolveWheelZoomDelta({ deltaX: 0, deltaY: -120, shiftKey: false })).toBe(-120);
      expect(resolveWheelZoomDelta({ deltaX: -80, deltaY: 0, shiftKey: true })).toBe(-80);
      expect(resolveWheelZoomDelta({ deltaX: -80, deltaY: 0, shiftKey: false })).toBeUndefined();
      expect(resolveWheelZoomDelta({ deltaX: 0, deltaY: 0, shiftKey: true })).toBeUndefined();
    });
  });

  describe("resolveBoxZoomMode", () => {
    it("maps modifiers to x, y, or xy constraints", () => {
      expect(resolveBoxZoomMode({ altKey: false, shiftKey: false })).toBe("xy");
      expect(resolveBoxZoomMode({ altKey: true, shiftKey: false })).toBe("x");
      expect(resolveBoxZoomMode({ altKey: false, shiftKey: true })).toBe("y");
      expect(resolveBoxZoomMode({ altKey: true, shiftKey: true })).toBe("xy");
    });
  });

  describe("pixel and value conversions", () => {
    it("round-trips X and Y values accurately with inverted canvas Y", () => {
      expect(pixelToXValue(sampleScales.x, 50)).toBeCloseTo(0);
      expect(pixelToXValue(sampleScales.x, 300)).toBeCloseTo(50);
      expect(pixelToXValue(sampleScales.x, 550)).toBeCloseTo(100);
      expect(xValueToPixel(sampleScales.x, 50)).toBeCloseTo(300);

      expect(pixelToYValue(sampleScales.y, 20)).toBeCloseTo(10);
      expect(pixelToYValue(sampleScales.y, 190)).toBeCloseTo(0);
      expect(pixelToYValue(sampleScales.y, 360)).toBeCloseTo(-10);
      expect(yValueToPixel(sampleScales.y, 0)).toBeCloseTo(190);
      expect(yValueToPixel(sampleScales.y, 10)).toBeCloseTo(20);
      expect(yValueToPixel(sampleScales.y, -10)).toBeCloseTo(360);
    });

    it("returns undefined for missing or degenerate scales", () => {
      const zeroWidth = { min: 0, max: 10, left: 50, right: 50, top: 0, bottom: 100 };
      expect(pixelToXValue(undefined, 50)).toBeUndefined();
      expect(pixelToXValue(zeroWidth, 50)).toBeUndefined();
      expect(xValueToPixel({ ...sampleScales.x, min: 5, max: 5 }, 5)).toBeUndefined();
      expect(pixelToYValue({ ...sampleScales.y, top: 10, bottom: 10 }, 10)).toBeUndefined();
      expect(yValueToPixel({ ...sampleScales.y, min: 5, max: 5 }, 5)).toBeUndefined();
    });
  });

  describe("computeBoxZoomRect and computeBoxZoomBounds", () => {
    it("clamps box rectangles to chartArea and spans full height/width in single-axis modes", () => {
      expect(
        computeBoxZoomRect({
          start: { x: 10, y: 100 },
          end: { x: 300, y: 200 },
          chartArea: sampleScales.chartArea,
          mode: "xy",
        }),
      ).toEqual({ left: 50, top: 100, width: 250, height: 100 });

      expect(
        computeBoxZoomRect({
          start: { x: 150, y: 100 },
          end: { x: 300, y: 110 },
          chartArea: sampleScales.chartArea,
          mode: "x",
        }),
      ).toEqual({ left: 150, top: 20, width: 150, height: 340 });

      expect(
        computeBoxZoomRect({
          start: { x: 150, y: 100 },
          end: { x: 160, y: 270 },
          chartArea: sampleScales.chartArea,
          mode: "y",
        }),
      ).toEqual({ left: 50, top: 100, width: 500, height: 170 });
    });

    it("computes ordered data bounds for xy, x-only, y-only, and reverse drags", () => {
      const xy = computeBoxZoomBounds({
        start: { x: 300, y: 360 },
        end: { x: 150, y: 190 },
        scales: sampleScales,
        mode: "xy",
      });
      expect(xy).toEqual({
        x: { min: 20, max: 50 },
        y: { min: -10, max: 0 },
      });

      const xOnly = computeBoxZoomBounds({
        start: { x: 150, y: 100 },
        end: { x: 300, y: 250 },
        scales: sampleScales,
        mode: "x",
      });
      expect(xOnly).toEqual({ x: { min: 20, max: 50 } });

      const yOnly = computeBoxZoomBounds({
        start: { x: 150, y: 20 },
        end: { x: 300, y: 190 },
        scales: sampleScales,
        mode: "y",
      });
      expect(yOnly).toEqual({ y: { min: 0, max: 10 } });
    });

    it("ignores sub-threshold clicks and keeps valid single-axis slices in xy mode", () => {
      expect(
        computeBoxZoomBounds({
          start: { x: 150, y: 100 },
          end: { x: 152, y: 101 },
          scales: sampleScales,
          mode: "xy",
        }),
      ).toBeUndefined();

      expect(
        computeBoxZoomBounds({
          start: { x: 150, y: 100 },
          end: { x: 300, y: 101 },
          scales: sampleScales,
          mode: "xy",
        }),
      ).toEqual({ x: { min: 20, max: 50 } });
    });
  });
});
