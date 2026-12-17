// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as R from "ramda";

import { iterateObjects } from "@foxglove/studio-base/components/Chart/datasets";

import {
  MINIMUM_PIXEL_DISTANCE,
  downsampleTimeseries,
  initDownsample,
  continueDownsample,
  finishDownsample,
  downsampleScatter,
  DownsampleState,
} from "./downsample";

describe("downsampleTimeseries", () => {
  const bounds = {
    width: 100,
    height: 100,
    bounds: { x: { min: 0, max: 100 }, y: { min: 0, max: 100 } },
  };

  it("merges nearby points", () => {
    const result = downsampleTimeseries(
      iterateObjects([
        { x: 0, y: 0, value: 0 },
        { x: 10, y: 0, value: 0 },
        { x: 20, y: 0, value: 0 },
        { x: 20, y: 1, value: 1 },
        { x: 20, y: 10, value: 10 },
        { x: 20, y: 20, value: 20 },
      ]),
      bounds,
    );
    expect(result).toEqual([0, 1, 2, 5]);
  });

  // This test ensures that splitting up the dataset into arbitrary pieces
  // still results in the same downsampled points.
  it("correctly pauses and resumes downsampling", () => {
    const realBounds = {
      width: 648,
      height: 1466,
      bounds: { x: { min: 0, max: 1785 }, y: { min: -1, max: 1 } },
    };

    const numPoints = 10_000;
    const deltaX = realBounds.bounds.x.max / numPoints;
    const dataset = R.range(0, numPoints).map((v) => {
      const x = v * deltaX;
      return {
        x,
        y: Math.cos(x),
        value: 0,
      };
    });

    const fullPoints = downsampleTimeseries(iterateObjects(dataset), realBounds);

    const numSplits = 400;
    const [indices, finalState] = R.reduce(
      (a: [number[], DownsampleState], v) => {
        const [oldIndices, oldState] = a;
        const [newIndices, newState] = continueDownsample(iterateObjects(v), oldState);
        return [[...oldIndices, ...newIndices], newState];
      },
      [[], initDownsample(realBounds)],
      R.splitEvery(Math.trunc(numPoints / numSplits), dataset),
    );

    const partialPoints = [...indices, ...finishDownsample(finalState)];
    expect(fullPoints).toEqual(partialPoints);
  });

  it("preserves distinctly labeled segments", () => {
    const result = downsampleTimeseries(
      iterateObjects([
        { x: 0, y: 0, value: 0, label: "1" },
        { x: 10, y: 0, value: 0, label: "2" },
        { x: 20, y: 0, value: 0 },
        { x: 20, y: 1, value: 1 },
        { x: 20, y: 10, value: 10 },
        { x: 20, y: 20, value: 20 },
      ]),
      bounds,
    );
    expect(result).toEqual([0, 1, 2, 5]);
  });

  it("should keep the min/max values within an interval", () => {
    const result = downsampleTimeseries(
      iterateObjects([
        { x: 0, y: 0, value: 0 },
        { x: 0, y: 100, value: 100 },
        { x: 0, y: -20, value: -20 },
        { x: 0, y: 4, value: 4 },
      ]),
      bounds,
    );
    expect(result).toEqual([0, 1, 2, 3]);
  });

  it("should keep entry/exit datum to an interval", () => {
    const result = downsampleTimeseries(
      iterateObjects([
        { x: 0, y: 0, value: 0 },
        { x: 1, y: 0, value: 0 },
        { x: 1, y: 100, value: 100 },
        { x: 1, y: 4, value: 4 },
        { x: 2, y: 5, value: 5 },
      ]),
      {
        ...bounds,
        width: bounds.width * MINIMUM_PIXEL_DISTANCE,
      },
    );
    expect(result).toEqual([0, 1, 2, 3, 4]);
  });

  it("should not produce out-of-order points", () => {
    const result = downsampleTimeseries(
      iterateObjects([
        { x: 0, y: 15, value: 0 },
        { x: 1, y: 100, value: 0 },
        { x: 2, y: 10, value: 0 },
        { x: 3, y: 15, value: 0 },
      ]),
      bounds,
      6, // two intervals
    );
    expect(result).toEqual([...result].sort((a, b) => a - b));
    expect(result).toEqual([0, 1, 2]);
  });

  describe("step interpolation", () => {
    // width=30 / MINIMUM_PIXEL_DISTANCE=3 => 10 intervals across [0, 100] => 10 x-units per bucket
    const steppedBounds = {
      width: 30,
      height: 100,
      bounds: { x: { min: 0, max: 100 }, y: { min: 0, max: 100 } },
    };

    it("preserves flat-plateau endpoints before transitions and at the trailing boundary", () => {
      const points = [
        { x: 0, y: 10, value: 10 },
        { x: 4, y: 10, value: 10 },
        { x: 9, y: 10, value: 10 },
        { x: 10, y: 50, value: 50 },
        { x: 14, y: 50, value: 50 },
        { x: 19, y: 50, value: 50 },
      ];

      expect(downsampleTimeseries(iterateObjects(points), steppedBounds)).toEqual([0, 3]);
      expect(
        downsampleTimeseries(iterateObjects(points), steppedBounds, { interpolation: "step" }),
      ).toEqual([0, 2, 3, 5]);
    });

    it("preserves the interval exit point after an intra-interval spike returning to intFirst y", () => {
      const points = [
        { x: 0, y: 15, value: 15 },
        { x: 2, y: 100, value: 100 },
        { x: 4, y: 10, value: 10 },
        { x: 8, y: 15, value: 15 },
        { x: 50, y: 15, value: 15 },
      ];

      // Linear mode drops index 3 because intFirst.yPixel === intLast.yPixel.
      expect(downsampleTimeseries(iterateObjects(points), steppedBounds)).toEqual([0, 1, 2, 4]);
      // Step mode keeps index 3 so the stepped line returns to y=15 before the long gap to x=50.
      const stepped = downsampleTimeseries(iterateObjects(points), steppedBounds, {
        interpolation: "step",
      });
      expect(stepped).toEqual([0, 1, 2, 3, 4]);
      expect(stepped).toEqual([...stepped].sort((a, b) => a - b));
    });

    it("preserves intra-interval step transitions even when min/max matches intLast y", () => {
      const stepUp = [
        { x: 0, y: 0, value: 0 },
        { x: 1, y: 100, value: 100 },
        { x: 5, y: 100, value: 100 },
        { x: 9, y: 100, value: 100 },
      ];
      expect(
        downsampleTimeseries(iterateObjects(stepUp), steppedBounds, { interpolation: "step" }),
      ).toEqual([0, 1, 3]);

      const stepDown = [
        { x: 0, y: 100, value: 100 },
        { x: 1, y: 0, value: 0 },
        { x: 5, y: 0, value: 0 },
        { x: 9, y: 0, value: 0 },
      ];
      expect(
        downsampleTimeseries(iterateObjects(stepDown), steppedBounds, { interpolation: "step" }),
      ).toEqual([0, 1, 3]);
    });

    it("does not duplicate indices for empty or single-point intervals", () => {
      expect(
        downsampleTimeseries(iterateObjects([]), steppedBounds, { interpolation: "step" }),
      ).toEqual([]);
      expect(
        downsampleTimeseries(iterateObjects([{ x: 0, y: 10, value: 10 }]), steppedBounds, {
          interpolation: "step",
        }),
      ).toEqual([0]);
      expect(
        downsampleTimeseries(
          iterateObjects([
            { x: 0, y: 10, value: 10 },
            { x: 10, y: 10, value: 10 },
            { x: 20, y: 20, value: 20 },
          ]),
          steppedBounds,
          { interpolation: "step" },
        ),
      ).toEqual([0, 1, 2]);
    });

    it("correctly pauses and resumes stepped downsampling", () => {
      const realBounds = {
        width: 648,
        height: 1466,
        bounds: { x: { min: 0, max: 1785 }, y: { min: -1, max: 1 } },
      };

      const numPoints = 10_000;
      const deltaX = realBounds.bounds.x.max / numPoints;
      const dataset = R.range(0, numPoints).map((v) => {
        const x = v * deltaX;
        // Piecewise-constant steps with occasional brief pulses
        const plateau = Math.floor(v / 75) % 4 === 0 ? 0.5 : -0.5;
        const y = v % 137 === 0 ? 1 : plateau;
        return { x, y, value: y };
      });

      const fullPoints = downsampleTimeseries(iterateObjects(dataset), realBounds, {
        maxPoints: 1200,
        interpolation: "step",
      });

      const numSplits = 400;
      const [indices, finalState] = R.reduce(
        (a: [number[], DownsampleState], v) => {
          const [oldIndices, oldState] = a;
          const [newIndices, newState] = continueDownsample(iterateObjects(v), oldState);
          return [[...oldIndices, ...newIndices], newState];
        },
        [[], initDownsample(realBounds, { maxPoints: 1200, interpolation: "step" })],
        R.splitEvery(Math.trunc(numPoints / numSplits), dataset),
      );

      const partialPoints = [...indices, ...finishDownsample(finalState)];
      expect(partialPoints).toEqual(fullPoints);
      expect(partialPoints[0]).toBe(0);
      expect(partialPoints.at(-1)).toBe(numPoints - 1);
    });
  });
});

describe("downsampleScatter", () => {
  const bounds = {
    width: 100,
    height: 100,
    bounds: { x: { min: 0, max: 100 }, y: { min: 0, max: 100 } },
  };

  it("ignores out of bounds points", () => {
    const result = downsampleScatter(
      iterateObjects([
        { x: -1, y: 0, value: 0 },
        { x: 0, y: -1, value: -1 },
        { x: 200, y: 0, value: 0 },
        { x: 0, y: 200, value: 200 },
      ]),
      bounds,
    );
    expect(result).toEqual([1, 3]);
  });

  it("merges nearby points", () => {
    const result = downsampleScatter(
      iterateObjects([
        { x: 0, y: 0, value: 0 },
        { x: 0, y: 0.4, value: 0.4 },
        { x: 0, y: 0.8, value: 0.8 },
        { x: 0, y: 1, value: 1 },
      ]),
      bounds,
    );
    expect(result).toEqual([0, 2]);
  });
});
