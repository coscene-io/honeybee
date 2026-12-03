// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  computeMeasurementDelta,
  formatDurationDelta,
  formatLatchedAge,
  formatMeasurementDisplayValue,
  formatMeasurementNumber,
  formatSignedMeasurementNumber,
  nextMeasurementPoints,
} from "./plotMeasurement";

describe("plotMeasurement", () => {
  it("cycles clicked points through single inspection, dual delta, and fresh reset", () => {
    const a = { x: 1, y: 2, configIndex: 0 };
    const b = { x: 4, y: 6, configIndex: 1 };
    const c = { x: 10, y: -3 };

    expect(nextMeasurementPoints([], a)).toEqual([a]);
    expect(nextMeasurementPoints([a], b)).toEqual([a, b]);
    expect(nextMeasurementPoints([a, b], c)).toEqual([c]);
  });

  it("computes dx, dy, and optional Euclidean distance for XY plots", () => {
    const a = { x: 1, y: 2 };
    const b = { x: 4, y: 6 };

    expect(computeMeasurementDelta(a, b, { includeDistance: false })).toEqual({ dx: 3, dy: 4 });
    expect(computeMeasurementDelta(a, b, { includeDistance: true })).toEqual({
      dx: 3,
      dy: 4,
      distance: 5,
    });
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
