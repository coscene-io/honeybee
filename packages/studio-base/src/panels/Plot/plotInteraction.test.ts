// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { ChartScales } from "./ChartRenderer";
import {
  computeBoxZoomBounds,
  computeBoxZoomRect,
  computeEqualAspectBounds,
  computeEqualAspectBoxZoomBounds,
  computeEqualAspectPanBounds,
  computeEqualAspectWheelZoomBounds,
  computeScaleWheelZoomBounds,
  DEFAULT_EQUAL_ASPECT_ZERO_SPAN,
  getAxisRegionAtPoint,
  pixelToXValue,
  pixelToYValue,
  resolveBoxZoomMode,
  resolveWheelZoomDelta,
  resolveWheelZoomFactor,
  resolveWheelZoomMode,
  resolveWheelZoomTarget,
  xValueToPixel,
  yValueToPixel,
} from "./plotInteraction";

const sampleScales: ChartScales = {
  x: { min: 0, max: 100, left: 50, right: 550, top: 360, bottom: 400 },
  y: { min: -10, max: 10, left: 0, right: 50, top: 20, bottom: 360 },
  chartArea: { left: 50, right: 550, top: 20, bottom: 360 },
};

const dualYScales: ChartScales = {
  ...sampleScales,
  y1: { min: 0, max: 1000, left: 550, right: 610, top: 20, bottom: 360 },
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

    it("detects secondary y1 region when enabled or when scales.y1 is present", () => {
      // Without scales.y1 and without option: right of chartArea falls back to "chart"
      expect(getAxisRegionAtPoint({ x: 575, y: 150 }, sampleScales)).toBe("chart");

      // With scales.y1 present: auto-detects "y1"
      expect(getAxisRegionAtPoint({ x: 575, y: 150 }, dualYScales)).toBe("y1");
      expect(getAxisRegionAtPoint({ x: 551, y: 20 }, dualYScales)).toBe("y1");
      expect(getAxisRegionAtPoint({ x: 551, y: 360 }, dualYScales)).toBe("y1");

      // Exact chartArea right edge remains inside "chart"
      expect(getAxisRegionAtPoint({ x: 550, y: 150 }, dualYScales)).toBe("chart");

      // Top-right and bottom-right corners outside chartArea vertical span return "chart"
      expect(getAxisRegionAtPoint({ x: 575, y: 10 }, dualYScales)).toBe("chart");
      expect(getAxisRegionAtPoint({ x: 575, y: 380 }, dualYScales)).toBe("chart");

      // Explicit options override auto-detection
      expect(
        getAxisRegionAtPoint({ x: 575, y: 150 }, sampleScales, { secondaryYAxis: "enabled" }),
      ).toBe("y1");
      expect(
        getAxisRegionAtPoint({ x: 575, y: 150 }, dualYScales, { secondaryYAxis: "disabled" }),
      ).toBe("chart");
      expect(
        getAxisRegionAtPoint({ x: 575, y: 150 }, undefined, { secondaryYAxis: "enabled" }),
      ).toBe("chart");
    });

    it("detects points inside an extended y1 scale bounding box", () => {
      const extendedY1Scales: ChartScales = {
        ...sampleScales,
        y1: { min: 0, max: 100, left: 550, right: 610, top: 10, bottom: 370 },
      };
      expect(getAxisRegionAtPoint({ x: 580, y: 15 }, extendedY1Scales)).toBe("y1");
      expect(
        getAxisRegionAtPoint({ x: 580, y: 15 }, extendedY1Scales, { secondaryYAxis: "disabled" }),
      ).toBe("chart");
    });
  });

  describe("resolveWheelZoomMode and resolveWheelZoomTarget", () => {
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

    it("isolates primary y vs secondary y1 when hovering each axis in dual-Y mode", () => {
      expect(
        resolveWheelZoomTarget({
          point: { x: 25, y: 150 },
          scales: dualYScales,
          altKey: false,
          shiftKey: false,
          defaultMode: "x",
        }),
      ).toEqual({
        mode: "y",
        zoomX: false,
        yAxisTarget: "y",
        targetScales: ["y"],
        lockAspectRatio: false,
      });

      expect(
        resolveWheelZoomTarget({
          point: { x: 575, y: 150 },
          scales: dualYScales,
          altKey: false,
          shiftKey: false,
          defaultMode: "x",
        }),
      ).toEqual({
        mode: "y",
        zoomX: false,
        yAxisTarget: "y1",
        targetScales: ["y1"],
        lockAspectRatio: false,
      });

      expect(
        resolveWheelZoomMode({
          point: { x: 575, y: 150 },
          scales: dualYScales,
          altKey: false,
          shiftKey: false,
          defaultMode: "x",
        }),
      ).toBe("y");
    });

    it("targets both y and y1 for explicit Y/XY modifiers and defaults in dual-Y mode", () => {
      expect(
        resolveWheelZoomTarget({
          point: { x: 200, y: 150 },
          scales: dualYScales,
          altKey: false,
          shiftKey: true,
          defaultMode: "x",
        }),
      ).toEqual({
        mode: "y",
        zoomX: false,
        yAxisTarget: "both",
        targetScales: ["y", "y1"],
        lockAspectRatio: false,
      });

      expect(
        resolveWheelZoomTarget({
          point: { x: 200, y: 150 },
          scales: dualYScales,
          altKey: true,
          shiftKey: true,
          defaultMode: "x",
        }),
      ).toEqual({
        mode: "xy",
        zoomX: true,
        yAxisTarget: "both",
        targetScales: ["x", "y", "y1"],
        lockAspectRatio: false,
      });

      expect(
        resolveWheelZoomTarget({
          point: { x: 200, y: 150 },
          scales: dualYScales,
          altKey: false,
          shiftKey: false,
          defaultMode: "xy",
        }),
      ).toEqual({
        mode: "xy",
        zoomX: true,
        yAxisTarget: "both",
        targetScales: ["x", "y", "y1"],
        lockAspectRatio: false,
      });

      expect(
        resolveWheelZoomTarget({
          point: { x: 200, y: 150 },
          scales: dualYScales,
          altKey: false,
          shiftKey: false,
          defaultMode: "x",
        }),
      ).toEqual({
        mode: "x",
        zoomX: true,
        yAxisTarget: "none",
        targetScales: ["x"],
        lockAspectRatio: false,
      });

      // When secondary Y is disabled explicitly, y1 is excluded even if present on scales
      expect(
        resolveWheelZoomTarget({
          point: { x: 575, y: 150 },
          scales: dualYScales,
          altKey: false,
          shiftKey: false,
          defaultMode: "xy",
          secondaryYAxis: "disabled",
        }),
      ).toEqual({
        mode: "xy",
        zoomX: true,
        yAxisTarget: "y",
        targetScales: ["x", "y"],
        lockAspectRatio: false,
      });
    });

    it("locks wheel zoom to linked xy in equal aspect ratio mode except isolated y1 hover", () => {
      // Hovering X, hovering Y, Alt-only, Shift-only, and legacy v all lock to uniform xy
      for (const override of [
        { point: { x: 200, y: 150 }, altKey: false, shiftKey: false },
        { point: { x: 200, y: 380 }, altKey: false, shiftKey: false },
        { point: { x: 25, y: 150 }, altKey: false, shiftKey: false },
        { point: { x: 200, y: 150 }, altKey: true, shiftKey: false },
        { point: { x: 200, y: 150 }, altKey: false, shiftKey: true },
        { point: { x: 200, y: 150 }, altKey: false, shiftKey: false, legacyZoomMode: "y" as const },
      ]) {
        expect(
          resolveWheelZoomTarget({
            ...override,
            scales: sampleScales,
            defaultMode: "x",
            aspectRatioMode: "equal",
          }),
        ).toEqual({
          mode: "xy",
          zoomX: true,
          yAxisTarget: "y",
          targetScales: ["x", "y"],
          lockAspectRatio: true,
        });
      }

      // With dual Y active in equal mode:
      // - chart hover locks x:y and also includes y1
      expect(
        resolveWheelZoomTarget({
          point: { x: 200, y: 150 },
          scales: dualYScales,
          altKey: false,
          shiftKey: false,
          defaultMode: "xy",
          aspectRatioMode: "equal",
        }),
      ).toEqual({
        mode: "xy",
        zoomX: true,
        yAxisTarget: "both",
        targetScales: ["x", "y", "y1"],
        lockAspectRatio: true,
      });

      // - hovering y1 with no modifiers scales only y1 so x:y 1:1 remains intact
      expect(
        resolveWheelZoomTarget({
          point: { x: 575, y: 150 },
          scales: dualYScales,
          altKey: false,
          shiftKey: false,
          defaultMode: "xy",
          aspectRatioMode: "equal",
        }),
      ).toEqual({
        mode: "y",
        zoomX: false,
        yAxisTarget: "y1",
        targetScales: ["y1"],
        lockAspectRatio: false,
      });
    });
  });

  describe("resolveWheelZoomDelta and resolveWheelZoomFactor", () => {
    it("uses deltaY normally, falls back to deltaX with Shift on macOS, and ignores pure horizontal scrolls", () => {
      expect(resolveWheelZoomDelta({ deltaX: 0, deltaY: -120, shiftKey: false })).toBe(-120);
      expect(resolveWheelZoomDelta({ deltaX: -80, deltaY: 0, shiftKey: true })).toBe(-80);
      expect(resolveWheelZoomDelta({ deltaX: -80, deltaY: 0, shiftKey: false })).toBeUndefined();
      expect(resolveWheelZoomDelta({ deltaX: 0, deltaY: 0, shiftKey: true })).toBeUndefined();
    });

    it("maps wheel deltaY to span zoom multipliers matching zoom plugin semantics", () => {
      expect(resolveWheelZoomFactor({ deltaY: -100 })).toBeCloseTo(0.9);
      expect(resolveWheelZoomFactor({ deltaY: 100 })).toBeCloseTo(1.1);
      expect(resolveWheelZoomFactor({ deltaY: 0 })).toBe(1);
      expect(resolveWheelZoomFactor({ deltaY: Number.NaN })).toBe(1);
      expect(resolveWheelZoomFactor({ deltaY: -100, speed: 0.2 })).toBeCloseTo(0.8);
      expect(resolveWheelZoomFactor({ deltaY: 100, speed: 0.2 })).toBeCloseTo(1.2);
      // Invalid speeds fall back to default 0.1
      expect(resolveWheelZoomFactor({ deltaY: -100, speed: 0 })).toBeCloseTo(0.9);
      expect(resolveWheelZoomFactor({ deltaY: -100, speed: 1 })).toBeCloseTo(0.9);
      expect(resolveWheelZoomFactor({ deltaY: -100, speed: Number.NaN })).toBeCloseTo(0.9);
    });
  });

  describe("resolveBoxZoomMode", () => {
    it("maps modifiers to x, y, or xy constraints", () => {
      expect(resolveBoxZoomMode({ altKey: false, shiftKey: false })).toBe("xy");
      expect(resolveBoxZoomMode({ altKey: true, shiftKey: false })).toBe("x");
      expect(resolveBoxZoomMode({ altKey: false, shiftKey: true })).toBe("y");
      expect(resolveBoxZoomMode({ altKey: true, shiftKey: true })).toBe("xy");
    });

    it("locks box zoom mode to xy when aspectRatioMode is equal", () => {
      expect(resolveBoxZoomMode({ altKey: true, shiftKey: false, aspectRatioMode: "equal" })).toBe(
        "xy",
      );
      expect(resolveBoxZoomMode({ altKey: false, shiftKey: true, aspectRatioMode: "equal" })).toBe(
        "xy",
      );
      expect(resolveBoxZoomMode({ altKey: false, shiftKey: false, aspectRatioMode: "equal" })).toBe(
        "xy",
      );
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

  describe("computeScaleWheelZoomBounds", () => {
    it("zooms in and out around the focal value while keeping focal relative position invariant", () => {
      const zoomedIn = computeScaleWheelZoomBounds({
        bounds: { min: 0, max: 100 },
        focalValue: 25,
        zoomFactor: 0.5,
      });
      expect(zoomedIn).toEqual({ min: 12.5, max: 62.5 });
      expect((25 - zoomedIn!.min) / (zoomedIn!.max - zoomedIn!.min)).toBeCloseTo(0.25);

      const zoomedOut = computeScaleWheelZoomBounds({
        bounds: { min: 0, max: 100 },
        focalValue: 25,
        zoomFactor: 2,
      });
      expect(zoomedOut).toEqual({ min: -25, max: 175 });
      expect((25 - zoomedOut!.min) / (zoomedOut!.max - zoomedOut!.min)).toBeCloseTo(0.25);
    });

    it("handles zero-span bounds and rejects invalid zoom factors or non-finite inputs", () => {
      expect(
        computeScaleWheelZoomBounds({
          bounds: { min: 5, max: 5 },
          focalValue: 5,
          zoomFactor: 0.9,
        }),
      ).toEqual({ min: 5, max: 5 });

      expect(
        computeScaleWheelZoomBounds({
          bounds: { min: 0, max: 10 },
          focalValue: 5,
          zoomFactor: 0,
        }),
      ).toBeUndefined();
      expect(
        computeScaleWheelZoomBounds({
          bounds: { min: 0, max: 10 },
          focalValue: 5,
          zoomFactor: -1,
        }),
      ).toBeUndefined();
      expect(
        computeScaleWheelZoomBounds({
          bounds: { min: Number.NaN, max: 10 },
          focalValue: 5,
          zoomFactor: 0.9,
        }),
      ).toBeUndefined();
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

    it("computes y1 bounds alongside y when scales.y1 is provided", () => {
      const xyDual = computeBoxZoomBounds({
        start: { x: 300, y: 360 },
        end: { x: 150, y: 190 },
        scales: dualYScales,
        mode: "xy",
      });
      expect(xyDual).toEqual({
        x: { min: 20, max: 50 },
        y: { min: -10, max: 0 },
        y1: { min: 0, max: 500 },
      });

      const yOnlyDual = computeBoxZoomBounds({
        start: { x: 150, y: 20 },
        end: { x: 300, y: 190 },
        scales: dualYScales,
        mode: "y",
      });
      expect(yOnlyDual).toEqual({
        y: { min: 0, max: 10 },
        y1: { min: 500, max: 1000 },
      });

      // X-only mode does not emit y or y1
      const xOnlyDual = computeBoxZoomBounds({
        start: { x: 150, y: 20 },
        end: { x: 300, y: 190 },
        scales: dualYScales,
        mode: "x",
      });
      expect(xOnlyDual).toEqual({ x: { min: 20, max: 50 } });

      // Sub-threshold vertical slice in xy mode omits both y and y1
      const xSliceDual = computeBoxZoomBounds({
        start: { x: 150, y: 100 },
        end: { x: 300, y: 101 },
        scales: dualYScales,
        mode: "xy",
      });
      expect(xSliceDual).toEqual({ x: { min: 20, max: 50 } });

      // Degenerate primary y scale still allows valid y1 bounds
      const degenerateYScales: ChartScales = {
        ...dualYScales,
        y: { ...dualYScales.y, min: 5, max: 5 },
      };
      expect(
        computeBoxZoomBounds({
          start: { x: 150, y: 20 },
          end: { x: 151, y: 190 },
          scales: degenerateYScales,
          mode: "y",
        }),
      ).toEqual({ y1: { min: 500, max: 1000 } });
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

    it("delegates to equal-aspect box zoom when aspectRatioMode is equal", () => {
      const equalFromModeX = computeBoxZoomBounds({
        start: { x: 150, y: 105 },
        end: { x: 300, y: 275 },
        scales: sampleScales,
        mode: "x",
        aspectRatioMode: "equal",
      });
      expect(equalFromModeX).toBeDefined();
      const chartWidth = sampleScales.chartArea.right - sampleScales.chartArea.left;
      const chartHeight = sampleScales.chartArea.bottom - sampleScales.chartArea.top;
      const xDensity = (equalFromModeX!.x!.max - equalFromModeX!.x!.min) / chartWidth;
      const yDensity = (equalFromModeX!.y!.max - equalFromModeX!.y!.min) / chartHeight;
      expect(xDensity).toBeCloseTo(yDensity, 10);
    });
  });

  describe("computeEqualAspectBounds", () => {
    it("expands Y symmetrically when X has higher data density (never clipping)", () => {
      // X density = 40/400 = 0.1, Y density = 10/200 = 0.05 -> expand Y to span 20 around center 5
      const result = computeEqualAspectBounds({
        x: { min: 0, max: 40 },
        y: { min: 0, max: 10 },
        chartWidth: 400,
        chartHeight: 200,
      });
      expect(result).toBeDefined();
      expect(result!.x).toEqual({ min: 0, max: 40 });
      expect(result!.y.min).toBeCloseTo(-5, 10);
      expect(result!.y.max).toBeCloseTo(15, 10);
      expect((result!.x.max - result!.x.min) / 400).toBeCloseTo(
        (result!.y.max - result!.y.min) / 200,
        10,
      );
      // Containment check
      expect(result!.y.min).toBeLessThanOrEqual(0);
      expect(result!.y.max).toBeGreaterThanOrEqual(10);
    });

    it("expands X symmetrically when Y has higher data density (never clipping)", () => {
      // X density = 10/400 = 0.025, Y density = 20/200 = 0.1 -> expand X to span 40 around center 15
      const result = computeEqualAspectBounds({
        x: { min: 10, max: 20 },
        y: { min: -10, max: 10 },
        chartWidth: 400,
        chartHeight: 200,
      });
      expect(result).toBeDefined();
      expect(result!.y).toEqual({ min: -10, max: 10 });
      expect(result!.x.min).toBeCloseTo(-5, 10);
      expect(result!.x.max).toBeCloseTo(35, 10);
      expect((result!.x.max - result!.x.min) / 400).toBeCloseTo(
        (result!.y.max - result!.y.min) / 200,
        10,
      );
      expect(result!.x.min).toBeLessThanOrEqual(10);
      expect(result!.x.max).toBeGreaterThanOrEqual(20);
    });

    it("is idempotent across repeated calls even with large coordinate offsets", () => {
      const first = computeEqualAspectBounds({
        x: { min: 1_000_000, max: 1_000_010 },
        y: { min: -20, max: 20 },
        chartWidth: 537,
        chartHeight: 313,
      });
      expect(first).toBeDefined();

      let current = first!;
      for (let i = 0; i < 20; i++) {
        const next = computeEqualAspectBounds({
          x: current.x,
          y: current.y,
          chartWidth: 537,
          chartHeight: 313,
        });
        expect(next).toEqual(current);
        current = next!;
      }
    });

    it("handles one zero-span axis and both zero-span axes without NaN or Infinity", () => {
      // Vertical line (spanX === 0, spanY > 0)
      const vertical = computeEqualAspectBounds({
        x: { min: 5, max: 5 },
        y: { min: 0, max: 10 },
        chartWidth: 400,
        chartHeight: 200,
      });
      expect(vertical).toEqual({
        x: { min: -5, max: 15 },
        y: { min: 0, max: 10 },
      });

      // Horizontal line (spanY === 0, spanX > 0)
      const horizontal = computeEqualAspectBounds({
        x: { min: 0, max: 40 },
        y: { min: 3, max: 3 },
        chartWidth: 400,
        chartHeight: 200,
      });
      expect(horizontal).toEqual({
        x: { min: 0, max: 40 },
        y: { min: -7, max: 13 },
      });

      // Single stationary point (spanX === 0, spanY === 0)
      const singleWide = computeEqualAspectBounds({
        x: { min: 12.5, max: 12.5 },
        y: { min: -3.2, max: -3.2 },
        chartWidth: 400,
        chartHeight: 200,
      });
      expect(singleWide).toBeDefined();
      expect(singleWide!.y.max - singleWide!.y.min).toBeCloseTo(DEFAULT_EQUAL_ASPECT_ZERO_SPAN, 10);
      expect(singleWide!.x.max - singleWide!.x.min).toBeCloseTo(
        DEFAULT_EQUAL_ASPECT_ZERO_SPAN * 2,
        10,
      );
      expect((singleWide!.x.min + singleWide!.x.max) / 2).toBeCloseTo(12.5, 10);
      expect((singleWide!.y.min + singleWide!.y.max) / 2).toBeCloseTo(-3.2, 10);
      expect((singleWide!.x.max - singleWide!.x.min) / 400).toBeCloseTo(
        (singleWide!.y.max - singleWide!.y.min) / 200,
        10,
      );

      // Tall viewport single point puts fallback span on shorter width
      const singleTall = computeEqualAspectBounds({
        x: { min: 0, max: 0 },
        y: { min: 0, max: 0 },
        chartWidth: 200,
        chartHeight: 600,
      });
      expect(singleTall).toBeDefined();
      expect(singleTall!.x.max - singleTall!.x.min).toBeCloseTo(DEFAULT_EQUAL_ASPECT_ZERO_SPAN, 10);
      expect(singleTall!.y.max - singleTall!.y.min).toBeCloseTo(
        DEFAULT_EQUAL_ASPECT_ZERO_SPAN * 3,
        10,
      );
    });

    it("normalizes inverted bounds and rejects zero/negative/non-finite dimensions or bounds", () => {
      expect(
        computeEqualAspectBounds({
          x: { min: 40, max: 0 },
          y: { min: 10, max: 0 },
          chartWidth: 400,
          chartHeight: 200,
        }),
      ).toEqual({
        x: { min: 0, max: 40 },
        y: { min: -5, max: 15 },
      });

      expect(
        computeEqualAspectBounds({
          x: { min: 0, max: 10 },
          y: { min: 0, max: 10 },
          chartWidth: 0,
          chartHeight: 200,
        }),
      ).toBeUndefined();
      expect(
        computeEqualAspectBounds({
          x: { min: 0, max: 10 },
          y: { min: 0, max: 10 },
          chartWidth: 400,
          chartHeight: -10,
        }),
      ).toBeUndefined();
      expect(
        computeEqualAspectBounds({
          x: { min: 0, max: 10 },
          y: { min: 0, max: 10 },
          chartWidth: Number.NaN,
          chartHeight: 200,
        }),
      ).toBeUndefined();
      expect(
        computeEqualAspectBounds({
          x: { min: Number.NEGATIVE_INFINITY, max: 10 },
          y: { min: 0, max: 10 },
          chartWidth: 400,
          chartHeight: 200,
        }),
      ).toBeUndefined();
    });

    it("re-equalizes cleanly across viewport resizes without clipping original data", () => {
      const dataX = { min: -10, max: 10 };
      const dataY = { min: -5, max: 5 };

      for (const size of [
        { width: 400, height: 200 },
        { width: 400, height: 400 },
        { width: 200, height: 600 },
        { width: 800, height: 150 },
      ]) {
        const eq = computeEqualAspectBounds({
          x: dataX,
          y: dataY,
          chartWidth: size.width,
          chartHeight: size.height,
        });
        expect(eq).toBeDefined();
        expect(eq!.x.min).toBeLessThanOrEqual(dataX.min);
        expect(eq!.x.max).toBeGreaterThanOrEqual(dataX.max);
        expect(eq!.y.min).toBeLessThanOrEqual(dataY.min);
        expect(eq!.y.max).toBeGreaterThanOrEqual(dataY.max);
        expect((eq!.x.max - eq!.x.min) / size.width).toBeCloseTo(
          (eq!.y.max - eq!.y.min) / size.height,
          10,
        );
      }
    });
  });

  describe("computeEqualAspectBoxZoomBounds", () => {
    const equalScales: ChartScales = {
      // chartArea is 400 x 200; x=[0,100] (0.25/px), y=[0,50] (0.25/px)
      x: { min: 0, max: 100, left: 50, right: 450, top: 220, bottom: 250 },
      y: { min: 0, max: 50, left: 0, right: 50, top: 20, bottom: 220 },
      chartArea: { left: 50, right: 450, top: 20, bottom: 220 },
    };

    it("contains the full dragged box centered on the box at exact 1:1 ratio (expanding X for tall box)", () => {
      // 100px x 100px square box on 400x200 chart -> rawX=[25,50] (span 25), rawY=[20,45] (span 25)
      // Y density = 25/200 = 0.125 > X density = 25/400 = 0.0625 -> X expands to [12.5, 62.5]
      const result = computeEqualAspectBoxZoomBounds({
        start: { x: 150, y: 40 },
        end: { x: 250, y: 140 },
        scales: equalScales,
      });
      expect(result).toBeDefined();
      expect(result!.y.min).toBeCloseTo(20, 10);
      expect(result!.y.max).toBeCloseTo(45, 10);
      expect(result!.x.min).toBeCloseTo(12.5, 10);
      expect(result!.x.max).toBeCloseTo(62.5, 10);
      // Centered on raw box center (37.5, 32.5)
      expect((result!.x.min + result!.x.max) / 2).toBeCloseTo(37.5, 10);
      expect((result!.y.min + result!.y.max) / 2).toBeCloseTo(32.5, 10);
      // Exact 1:1 ratio
      expect((result!.x.max - result!.x.min) / 400).toBeCloseTo(
        (result!.y.max - result!.y.min) / 200,
        10,
      );
    });

    it("contains the full dragged box centered on the box at exact 1:1 ratio (expanding Y for wide box)", () => {
      // 200px x 40px box -> rawX=[25,75] (span 50), rawY=[25,35] (span 10)
      // X density = 50/400 = 0.125 > Y density = 10/200 = 0.05 -> Y expands to [17.5, 42.5]
      const result = computeEqualAspectBoxZoomBounds({
        start: { x: 350, y: 120 },
        end: { x: 150, y: 80 }, // reverse drag
        scales: equalScales,
      });
      expect(result).toBeDefined();
      expect(result!.x.min).toBeCloseTo(25, 10);
      expect(result!.x.max).toBeCloseTo(75, 10);
      expect(result!.y.min).toBeCloseTo(17.5, 10);
      expect(result!.y.max).toBeCloseTo(42.5, 10);
      expect((result!.x.max - result!.x.min) / 400).toBeCloseTo(
        (result!.y.max - result!.y.min) / 200,
        10,
      );
    });

    it("handles thin 1D drags, sub-threshold clicks, and optional secondary y1 bounds", () => {
      // Horizontal line drag (dx = 100 >= 4, dy = 0): expands Y symmetrically around dragged Y
      const thinHorizontal = computeEqualAspectBoxZoomBounds({
        start: { x: 150, y: 120 },
        end: { x: 250, y: 120 },
        scales: equalScales,
      });
      expect(thinHorizontal).toBeDefined();
      expect(thinHorizontal!.x).toEqual({ min: 25, max: 50 });
      expect((thinHorizontal!.y.min + thinHorizontal!.y.max) / 2).toBeCloseTo(25, 10);
      expect((thinHorizontal!.x.max - thinHorizontal!.x.min) / 400).toBeCloseTo(
        (thinHorizontal!.y.max - thinHorizontal!.y.min) / 200,
        10,
      );

      // Sub-threshold click returns undefined
      expect(
        computeEqualAspectBoxZoomBounds({
          start: { x: 150, y: 120 },
          end: { x: 152, y: 121 },
          scales: equalScales,
        }),
      ).toBeUndefined();

      // Includes y1 when scales.y1 is present and dy >= minPixels
      const dualEqualScales: ChartScales = {
        ...equalScales,
        y1: { min: 0, max: 200, left: 450, right: 500, top: 20, bottom: 220 },
      };
      const dualResult = computeEqualAspectBoxZoomBounds({
        start: { x: 150, y: 40 },
        end: { x: 250, y: 140 },
        scales: dualEqualScales,
      });
      expect(dualResult?.y1).toEqual({ min: 80, max: 180 });
    });
  });

  describe("computeEqualAspectWheelZoomBounds", () => {
    it("keeps the focal data point pixel-invariant while strictly preserving 1:1 ratio", () => {
      const chartWidth = 400;
      const chartHeight = 200;
      const startX = { min: 0, max: 100 };
      const startY = { min: 0, max: 50 };
      const focalX = 30;
      const focalY = 10;

      const makeScaleX = (b: { min: number; max: number }) => ({
        min: b.min,
        max: b.max,
        left: 50,
        right: 50 + chartWidth,
        top: 220,
        bottom: 250,
      });
      const makeScaleY = (b: { min: number; max: number }) => ({
        min: b.min,
        max: b.max,
        left: 0,
        right: 50,
        top: 20,
        bottom: 20 + chartHeight,
      });

      const initialPixelX = xValueToPixel(makeScaleX(startX), focalX)!;
      const initialPixelY = yValueToPixel(makeScaleY(startY), focalY)!;

      // Zoom in 2x
      const zoomedIn = computeEqualAspectWheelZoomBounds({
        x: startX,
        y: startY,
        focalX,
        focalY,
        zoomFactor: 0.5,
        chartWidth,
        chartHeight,
      });
      expect(zoomedIn).toBeDefined();
      expect(xValueToPixel(makeScaleX(zoomedIn!.x), focalX)).toBeCloseTo(initialPixelX, 10);
      expect(yValueToPixel(makeScaleY(zoomedIn!.y), focalY)).toBeCloseTo(initialPixelY, 10);
      expect((zoomedIn!.x.max - zoomedIn!.x.min) / chartWidth).toBeCloseTo(
        (zoomedIn!.y.max - zoomedIn!.y.min) / chartHeight,
        10,
      );
      expect(zoomedIn!.x.max - zoomedIn!.x.min).toBeCloseTo(50, 10);
      expect(zoomedIn!.y.max - zoomedIn!.y.min).toBeCloseTo(25, 10);

      // Zoom out 2x
      const zoomedOut = computeEqualAspectWheelZoomBounds({
        x: startX,
        y: startY,
        focalX,
        focalY,
        zoomFactor: 2,
        chartWidth,
        chartHeight,
      });
      expect(zoomedOut).toBeDefined();
      expect(xValueToPixel(makeScaleX(zoomedOut!.x), focalX)).toBeCloseTo(initialPixelX, 10);
      expect(yValueToPixel(makeScaleY(zoomedOut!.y), focalY)).toBeCloseTo(initialPixelY, 10);
      expect((zoomedOut!.x.max - zoomedOut!.x.min) / chartWidth).toBeCloseTo(
        (zoomedOut!.y.max - zoomedOut!.y.min) / chartHeight,
        10,
      );
    });

    it("maintains exact 1:1 ratio and focal invariance across many sequential wheel steps", () => {
      const chartWidth = 533;
      const chartHeight = 317;
      let current = computeEqualAspectBounds({
        x: { min: -25, max: 75 },
        y: { min: -10, max: 20 },
        chartWidth,
        chartHeight,
      })!;
      const focalX = 12.34;
      const focalY = 7.89;
      const initialTx = (focalX - current.x.min) / (current.x.max - current.x.min);
      const initialTy = (focalY - current.y.min) / (current.y.max - current.y.min);

      for (let i = 0; i < 40; i++) {
        const next = computeEqualAspectWheelZoomBounds({
          x: current.x,
          y: current.y,
          focalX,
          focalY,
          zoomFactor: i < 20 ? 0.9 : 1.1,
          chartWidth,
          chartHeight,
        });
        expect(next).toBeDefined();
        current = next!;
        expect((current.x.max - current.x.min) / chartWidth).toBeCloseTo(
          (current.y.max - current.y.min) / chartHeight,
          10,
        );
        expect((focalX - current.x.min) / (current.x.max - current.x.min)).toBeCloseTo(
          initialTx,
          10,
        );
        expect((focalY - current.y.min) / (current.y.max - current.y.min)).toBeCloseTo(
          initialTy,
          10,
        );
      }
    });

    it("rejects non-positive zoomFactor, invalid dimensions, and non-finite coordinates", () => {
      expect(
        computeEqualAspectWheelZoomBounds({
          x: { min: 0, max: 10 },
          y: { min: 0, max: 10 },
          focalX: 5,
          focalY: 5,
          zoomFactor: 0,
          chartWidth: 400,
          chartHeight: 200,
        }),
      ).toBeUndefined();
      expect(
        computeEqualAspectWheelZoomBounds({
          x: { min: 0, max: 10 },
          y: { min: 0, max: 10 },
          focalX: Number.NaN,
          focalY: 5,
          zoomFactor: 0.9,
          chartWidth: 400,
          chartHeight: 200,
        }),
      ).toBeUndefined();
      expect(
        computeEqualAspectWheelZoomBounds({
          x: { min: 0, max: 10 },
          y: { min: 0, max: 10 },
          focalX: 5,
          focalY: 5,
          zoomFactor: 0.9,
          chartWidth: 0,
          chartHeight: 200,
        }),
      ).toBeUndefined();
    });
  });

  describe("computeEqualAspectPanBounds", () => {
    it("translates both axes with identical data-per-pixel density and canvas pan polarity", () => {
      // 400x200 chart with x=[0,100], y=[0,50] -> density = 0.25 units/px
      // Dragging right +40px shifts X bounds by -10; dragging down +20px shifts Y bounds by +5
      const panned = computeEqualAspectPanBounds({
        x: { min: 0, max: 100 },
        y: { min: 0, max: 50 },
        deltaPixelX: 40,
        deltaPixelY: 20,
        chartWidth: 400,
        chartHeight: 200,
      });
      expect(panned).toEqual({
        x: { min: -10, max: 90 },
        y: { min: 5, max: 55 },
      });
      expect((panned!.x.max - panned!.x.min) / 400).toBeCloseTo(
        (panned!.y.max - panned!.y.min) / 200,
        10,
      );
    });

    it("returns equalized bounds for zero delta and undefined for invalid inputs", () => {
      expect(
        computeEqualAspectPanBounds({
          x: { min: 0, max: 40 },
          y: { min: 0, max: 10 },
          deltaPixelX: 0,
          deltaPixelY: 0,
          chartWidth: 400,
          chartHeight: 200,
        }),
      ).toEqual({
        x: { min: 0, max: 40 },
        y: { min: -5, max: 15 },
      });

      expect(
        computeEqualAspectPanBounds({
          x: { min: 0, max: 40 },
          y: { min: 0, max: 20 },
          deltaPixelX: Number.NaN,
          deltaPixelY: 0,
          chartWidth: 400,
          chartHeight: 200,
        }),
      ).toBeUndefined();

      expect(
        computeEqualAspectPanBounds({
          x: { min: 0, max: 40 },
          y: { min: 0, max: 20 },
          deltaPixelX: 10,
          deltaPixelY: 10,
          chartWidth: 0,
          chartHeight: 200,
        }),
      ).toBeUndefined();
    });
  });
});
