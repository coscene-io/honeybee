// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Point } from "@foxglove/studio-base/components/Chart/datasets";

import type { PlotViewport } from "./types";

// This is the desired number of data points for each plot across all signals
// and data sources. Beyond this threshold, ChartJS can no longer render at
// 60FPS.
export const MAX_POINTS = 5_000;

// Each interval can produce up to this many points
export const POINTS_PER_INTERVAL = 4;

// Points that appear within this threshold are visually indistinguishable
export const MINIMUM_PIXEL_DISTANCE = 3;

type IntervalItem = { xPixel: number; yPixel: number; label: string | undefined; index: number };

export type DownsampleInterpolation = "linear" | "step";

export type DownsampleOptions = {
  maxPoints?: number;
  interpolation?: DownsampleInterpolation;
};

// Contains the state of an ongoing downsample operation.
export type DownsampleState = {
  // The input to continueDownsample is an Iterable<Point> that produces only
  // new points. In other words, we don't pass in any points that have already
  // been consumed by the downsampling operation. Despite that, we have to be
  // able to calculate indices of the conceptual "complete" dataset, since
  // that's what the callers use to produce datasets that only contain those
  // indices. To do that, we keep track of the number of points that have been
  // consumed and use that to calculate the correct index.
  cursor: number;
  pixelPerXValue: number;
  pixelPerYValue: number;
  interpolation: DownsampleInterpolation;
  intFirst: IntervalItem | undefined;
  intLast: IntervalItem | undefined;
  intMin: IntervalItem | undefined;
  intMax: IntervalItem | undefined;
};

function resolveDownsampleOptions(maxPointsOrOptions?: number | DownsampleOptions): {
  maxPoints: number | undefined;
  interpolation: DownsampleInterpolation;
} {
  if (typeof maxPointsOrOptions === "number") {
    return { maxPoints: maxPointsOrOptions, interpolation: "linear" };
  }
  return {
    maxPoints: maxPointsOrOptions?.maxPoints,
    interpolation: maxPointsOrOptions?.interpolation ?? "linear",
  };
}

function collectIntervalCloseIndices(
  state: Pick<DownsampleState, "interpolation" | "intFirst" | "intLast" | "intMin" | "intMax">,
): number[] {
  const { interpolation, intMin, intMax, intLast, intFirst } = state;
  const indices: number[] = [];

  if (interpolation === "step") {
    // Under stepped ("before") rendering, omitting intLast when intFirst.yPixel === intLast.yPixel
    // drops flat-plateau endpoints (including viewport boundaries) and causes intra-interval spikes
    // that return to intFirst.yPixel to hold the wrong plateau height into the next interval.
    // Preserving intMin/intMax by index (rather than yPixel !== intLast.yPixel) also keeps the
    // first sample of an intra-interval step transition instead of shifting the edge to intLast.
    if (intMin && intMin.index !== intFirst?.index && intMin.index !== intLast?.index) {
      indices.push(intMin.index);
    }

    if (
      intMax &&
      intMax.index !== intFirst?.index &&
      intMax.index !== intLast?.index &&
      intMax.index !== intMin?.index
    ) {
      indices.push(intMax.index);
    }

    if (intLast && intLast.index !== intFirst?.index) {
      indices.push(intLast.index);
    }

    return indices;
  }

  // add the min value from previous interval if it doesn't match the first or last of that interval
  if (intMin && intMin.yPixel !== intFirst?.yPixel && intMin.yPixel !== intLast?.yPixel) {
    indices.push(intMin.index);
  }

  // add the max value from previous interval if it doesn't match the first or last of that interval
  if (intMax && intMax.yPixel !== intFirst?.yPixel && intMax.yPixel !== intLast?.yPixel) {
    indices.push(intMax.index);
  }

  // add the last value if it doesn't match the first
  if (intLast && intFirst?.yPixel !== intLast.yPixel) {
    indices.push(intLast.index);
  }

  return indices;
}

/**
 * Calculate the size of the intervals the downsampling operation should use,
 * expressed as a ratio of pixels to units in the coordinate frame of the plot.
 */
export function calculateIntervals(
  view: PlotViewport,
  pointsPerInterval: number,
  maxPoints?: number,
): {
  pixelPerXValue: number;
  pixelPerYValue: number;
} {
  const { bounds, width, height } = view;
  const numPixelIntervals = Math.trunc(width / MINIMUM_PIXEL_DISTANCE);
  // When maxPoints is provided, we should take either that constant or
  // the number of pixel-defined intervals, whichever is fewer
  const numPoints = Math.min(
    maxPoints ?? numPixelIntervals * pointsPerInterval,
    numPixelIntervals * pointsPerInterval,
  );
  // We then calculate the number of intervals based on the number of points we
  // decided on
  const numIntervals = Math.trunc(numPoints / pointsPerInterval);
  return {
    pixelPerXValue: numIntervals / (bounds.x.max - bounds.x.min),
    pixelPerYValue: height / (bounds.y.max - bounds.y.min),
  };
}

/**
 * Initialize a stateful downsampling operation with a fixed viewport and
 * maximum number of points (or options including interpolation mode).
 */
export function initDownsample(
  view: PlotViewport,
  maxPointsOrOptions?: number | DownsampleOptions,
): DownsampleState {
  const { maxPoints, interpolation } = resolveDownsampleOptions(maxPointsOrOptions);
  const { pixelPerXValue, pixelPerYValue } = calculateIntervals(
    view,
    POINTS_PER_INTERVAL,
    maxPoints,
  );

  return {
    pixelPerXValue,
    pixelPerYValue,
    interpolation,
    cursor: 0,
    intFirst: undefined,
    intLast: undefined,
    intMin: undefined,
    intMax: undefined,
  };
}

/**
 * Complete a downsampling operation by calculating the indices the last
 * interval produced.
 */
export function finishDownsample(state: DownsampleState): number[] {
  // Ensure that the indices are in the same order they appeared in the dataset
  return collectIntervalCloseIndices(state).sort((a, b) => a - b);
}

/**
 * Consume the provided `points` and return both the indices consuming these
 * points produced and the new state of the downsampling operation.
 *
 * `points` should consist solely of _new_ points.
 */
export function continueDownsample(
  points: Iterable<Point>,
  state: DownsampleState,
): [number[], DownsampleState] {
  const { pixelPerXValue, pixelPerYValue, interpolation, cursor } = state;
  let { intFirst, intLast, intMin, intMax } = state;

  const indices: number[] = [];
  let numPoints = 0;

  for (const datum of points) {
    const { index: relativeIndex, label } = datum;
    const index = cursor + relativeIndex;
    numPoints++;

    // Benchmarking shows, at least as of the time of this writing, that Math.trunc is
    // *much* faster than Math.round on this data.
    const x = Math.trunc(datum.x * pixelPerXValue);
    const y = Math.trunc(datum.y * pixelPerYValue);

    // interval has ended, we determine whether to write additional points for min/max/last. Always
    // create a new interval when encountering a new label to preserve the transition from one label to another
    if (intFirst?.xPixel !== x || (intLast?.label != undefined && intLast.label !== datum.label)) {
      const newPoints = collectIntervalCloseIndices({
        interpolation,
        intFirst,
        intLast,
        intMin,
        intMax,
      });

      // always add the first datum of a new interval
      newPoints.push(index);

      indices.push(...newPoints.sort((a, b) => a - b));

      intFirst = { xPixel: x, yPixel: y, index, label };
      intLast = { xPixel: x, yPixel: y, index, label };
      intMin = { xPixel: x, yPixel: y, index, label };
      intMax = { xPixel: x, yPixel: y, index, label };
      continue;
    }

    intLast ??= { xPixel: x, yPixel: y, index, label };
    intLast.xPixel = x;
    intLast.yPixel = y;
    intLast.index = index;
    intLast.label = label;

    if (intMin && y < intMin.yPixel) {
      intMin.yPixel = y;
      intMin.index = index;
      intMin.label = label;
    }

    if (intMax && y > intMax.yPixel) {
      intMax.yPixel = y;
      intMax.index = index;
      intMax.label = label;
    }
  }

  return [
    indices,
    {
      ...state,
      cursor: cursor + numPoints,
      intMax,
      intMin,
      intFirst,
      intLast,
    },
  ];
}

/**
 * Downsample a timeseries dataset by returning the indices of a subset of
 * points that are deemed to be representative of the original dataset when
 * rendered with the given viewport.
 *
 * This function assumes that points are sorted and that x- values are
 * monotonically increasing.
 *
 * If `maxPoints` is provided, downsampleTimeseries will return only up to `maxPoints` points.
 *
 * The downsampled data preserves the shape of the original data. The algorithm does this by
 * downsampling within an interval. Each interval tracks the first datum of the interval,
 * minimum y-value datum, maximum y-value datum, and the last datum of the interval.
 *
 * For each datum within the dataset, we determine first if it falls within the current interval.
 * - If the datum falls within the current interval we update the min/max y or last values. Then move
 *   to the next datum.
 * - If the datum falls outside the current interval, we determine whether to add the min/max and
 *   last datum to the downsampled dataset, and then move to the next datum.
 * - If first/min/max/last are all the same datum, then only one datum appears in the downsampled
 *   dataset.
 *
 * By tracking the first/min/max/last within an interval, the shape of the original data is preserved.
 * Points before the interval connect into the interval with the same slope line as the original
 * dataset, and the interval connects to the next interval with the same slope line as the original
 * data. The min/max entries preserve spikes within the data.
 */
export function downsampleTimeseries(
  points: Iterable<Point>,
  view: PlotViewport,
  maxPointsOrOptions?: number | DownsampleOptions,
): number[] {
  const [indices, state] = continueDownsample(points, initDownsample(view, maxPointsOrOptions));
  return [...indices, ...finishDownsample(state)];
}

export function downsampleScatter(
  points: Iterable<Point>,
  view: PlotViewport,
  isPreferred?: (index: number) => boolean,
): number[] {
  const { bounds, width, height } = view;

  const pixelPerXValue = width / (bounds.x.max - bounds.x.min);
  const pixelPerYValue = height / (bounds.y.max - bounds.y.min);
  const pixelPerRow = width;

  const indices: number[] = [];

  // A cell holds the output slot of a replaceable sample, or -1 once it is final.
  const sparse: number[] = [];
  let replaced = false;

  for (const datum of points) {
    // Out-of-bounds scatter points are ignored. We don't filter on y
    // because y values are needed to allow chart to auto scale to the correct
    // height.
    if (datum.x > bounds.x.max || datum.x < bounds.x.min) {
      continue;
    }

    const x = Math.round(datum.x * pixelPerXValue);
    const y = Math.round(datum.y * pixelPerYValue);

    // the locator is the x/y pixel value as one number
    const locator = y * pixelPerRow + x;
    const slot = sparse[locator];
    if (slot == undefined) {
      sparse[locator] = isPreferred && !isPreferred(datum.index) ? indices.length : -1;
      indices.push(datum.index);
    } else if (slot >= 0 && isPreferred?.(datum.index) === true) {
      indices[slot] = datum.index;
      sparse[locator] = -1;
      replaced = true;
    }
  }

  return replaced ? indices.sort((a, b) => a - b) : indices;
}
