// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { collectTransferableBuffers } from "@foxglove/den/worker";
import { parseMessagePath } from "@foxglove/message-path";
import { MAX_POINTS } from "@foxglove/studio-base/components/TimeBasedChart/downsample";

import {
  MAX_CSV_DATUMS_PER_CHUNK,
  SeriesConfigKey,
  SeriesItem,
  Viewport,
} from "./IDatasetsBuilder";
import {
  DataItem,
  TimestampDatasetsBuilderImpl,
  UpdateDataAction,
} from "./TimestampDatasetsBuilderImpl";
import { restoreUnpackedDataAccessor } from "../PackedDataset";

function makeSeries(
  key: string,
  configIndex: number,
  options: Partial<
    Pick<SeriesItem, "enabled" | "interpolation" | "showLine" | "timestampMethod" | "yAxisID">
  > & {
    path?: string;
  } = {},
): SeriesItem {
  const messagePath = options.path ?? `/topic_${key}.value`;
  const parsed = parseMessagePath(messagePath);
  if (parsed == undefined) {
    throw new Error(`Failed to parse test message path: ${messagePath}`);
  }

  return {
    key: key as SeriesConfigKey,
    configIndex,
    messagePath,
    parsed,
    color: "red",
    contrastColor: "white",
    timestampMethod: options.timestampMethod ?? "receiveTime",
    showLine: options.showLine ?? true,
    lineSize: 1,
    enabled: options.enabled ?? true,
    ...(options.interpolation != undefined ? { interpolation: options.interpolation } : undefined),
    ...(options.yAxisID != undefined ? { yAxisID: options.yAxisID } : undefined),
  };
}

function makeItem(x: number, y: number = x): DataItem {
  return {
    x,
    y,
    value: y,
    receiveTime: { sec: Math.max(0, Math.trunc(x)), nsec: 0 },
  };
}

function updateSeries(seriesItems: SeriesItem[]): UpdateDataAction {
  return { type: "update-series-config", seriesItems };
}

function append(
  type: "append-full" | "append-current" | "append-legend" | "append-playback-head",
  series: SeriesItem,
  items: DataItem[],
): UpdateDataAction {
  return { type, series: series.key, items };
}

function viewport(
  x: { min?: number; max?: number } = {},
  size: { width: number; height: number } = { width: 1_000, height: 1_000 },
  options: {
    following?: boolean;
    interactive?: boolean;
    y?: { min?: number; max?: number };
    y1?: { min?: number; max?: number };
  } = {},
): Viewport {
  return {
    bounds: { x, y: options.y, y1: options.y1 },
    size,
    following: options.following,
    interactive: options.interactive,
  };
}

function xValues(impl: TimestampDatasetsBuilderImpl, view: Viewport, configIndex = 0): number[] {
  return (impl.getViewportDatasets(view)[configIndex]?.data ?? []).map((datum) => datum.x);
}

describe("TimestampDatasetsBuilderImpl", () => {
  it("returns the latest exact value at or before playback time across all stores", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("legend", 0);
    const exactTime = { sec: 2, nsec: 123 };
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [
        { ...makeItem(1, 1), value: 1n, receiveTime: { sec: 1, nsec: 0 } },
        { ...makeItem(5, 5), value: "future", receiveTime: { sec: 5, nsec: 0 } },
      ]),
      append("append-playback-head", series, [
        { ...makeItem(2, 2), value: "earlier tie", receiveTime: { sec: 2, nsec: 0 } },
        { ...makeItem(2, 3), value: exactTime, receiveTime: { sec: 2, nsec: 0 } },
      ]),
    ]);

    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 2, nsec: 0 })
        .currentValuesByConfigIndex,
    ).toEqual([exactTime]);
    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 0, nsec: 0 })
        .currentValuesByConfigIndex,
    ).toEqual([undefined]);
  });

  it("uses sorted header stamps rather than receive order for current values", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("header-legend", 0, { timestampMethod: "headerStamp" });
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [
        {
          ...makeItem(9, 9),
          value: "nine",
          receiveTime: { sec: 1, nsec: 0 },
          headerStamp: { sec: 9, nsec: 0 },
        },
        {
          ...makeItem(2, 2),
          value: "two",
          receiveTime: { sec: 2, nsec: 0 },
          headerStamp: { sec: 2, nsec: 0 },
        },
        {
          ...makeItem(5, 5),
          value: "five",
          receiveTime: { sec: 3, nsec: 0 },
          headerStamp: { sec: 5, nsec: 0 },
        },
      ]),
    ]);

    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 4, nsec: 0 })
        .currentValuesByConfigIndex,
    ).toEqual(["two"]);
  });

  it("returns the plotted derivative value in the legend", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("derivative-legend", 0, {
      path: "/topic.value.@derivative",
      timestampMethod: "headerStamp",
    });
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [
        { ...makeItem(0, 0), headerStamp: { sec: 0, nsec: 0 } },
        { ...makeItem(2, 20), headerStamp: { sec: 2, nsec: 0 } },
      ]),
    ]);

    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 2, nsec: 0 })
        .currentValuesByConfigIndex,
    ).toEqual([10]);
  });

  it("plots delta and timedelta", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const delta = makeSeries("delta", 0, { path: "/topic.value.@delta" });
    impl.applyActions([
      updateSeries([delta]),
      append("append-full", delta, [makeItem(0, 1), makeItem(2, 4)]),
    ]);
    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 2, nsec: 0 })
        .currentValuesByConfigIndex,
    ).toEqual([3]);
  });

  it("exports timestamp CSV y as the time-series result", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const delta = makeSeries("csv-delta", 0, { path: "/topic.value.@delta" });
    impl.applyActions([
      updateSeries([delta]),
      append("append-full", delta, [makeItem(0, 1), makeItem(2, 4)]),
    ]);
    expect(impl.getCsvData()[0]?.data.map(({ x, y }) => ({ x, y }))).toEqual([
      { x: 0, y: NaN },
      { x: 2, y: 3 },
    ]);

    const timedelta = makeSeries("csv-timedelta", 1, { path: "/topic.value.@timedelta" });
    impl.applyActions([
      updateSeries([timedelta]),
      append("append-full", timedelta, [makeItem(0, 10), makeItem(2, 10)]),
    ]);
    expect(impl.getCsvData()[0]?.data.map(({ x, y }) => ({ x, y }))).toEqual([
      { x: 0, y: NaN },
      { x: 2, y: 2 },
    ]);
  });

  it("applies @derivative.@abs in the legend", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("der-abs", 0, { path: "/topic.value.@derivative.@abs" });
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [makeItem(0, 0), makeItem(2, -20)]),
    ]);
    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 2, nsec: 0 })
        .currentValuesByConfigIndex,
    ).toEqual([10]);
  });

  it("uses the latest preceding value across legend accumulators for a derivative", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("derivative-accumulators", 0, {
      path: "/topic.value.@derivative",
    });
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [makeItem(0, 0)]),
      append("append-playback-head", series, [makeItem(1, 10)]),
      append("append-legend", series, [makeItem(2, 30)]),
    ]);

    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 2, nsec: 0 })
        .currentValuesByConfigIndex,
    ).toEqual([20]);
  });

  it("keeps header-stamp current legends until full history covers their receive time", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("header-current", 0, { timestampMethod: "headerStamp" });
    impl.applyActions([
      updateSeries([series]),
      append("append-current", series, [
        {
          ...makeItem(5, 50),
          headerStamp: { sec: 5, nsec: 0 },
          receiveTime: { sec: 10, nsec: 0 },
        },
      ]),
      append("append-full", series, [
        {
          ...makeItem(100, 100),
          headerStamp: { sec: 100, nsec: 0 },
          receiveTime: { sec: 1, nsec: 0 },
        },
      ]),
    ]);

    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 5, nsec: 0 })
        .currentValuesByConfigIndex,
    ).toEqual([50]);
  });

  it("preserves header-stamp ordering when receive-time coverage retains a derivative legend", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("header-derivative-current", 0, {
      path: "/topic.value.@derivative",
      timestampMethod: "headerStamp",
    });
    impl.applyActions([
      updateSeries([series]),
      append("append-current", series, [
        {
          ...makeItem(5, 50),
          headerStamp: { sec: 5, nsec: 0 },
          receiveTime: { sec: 10, nsec: 0 },
        },
      ]),
      append("append-full", series, [
        {
          ...makeItem(0, 0),
          headerStamp: { sec: 0, nsec: 0 },
          receiveTime: { sec: 0, nsec: 0 },
        },
        {
          ...makeItem(100, 100),
          headerStamp: { sec: 100, nsec: 0 },
          receiveTime: { sec: 1, nsec: 0 },
        },
      ]),
    ]);

    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 5, nsec: 0 })
        .currentValuesByConfigIndex,
    ).toEqual([10]);
  });

  it("preserves append-order ties when receive-time coverage retains header-stamp legends", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("header-current-ties", 0, { timestampMethod: "headerStamp" });
    impl.applyActions([
      updateSeries([series]),
      append("append-current", series, [
        {
          ...makeItem(0, 0),
          headerStamp: { sec: 0, nsec: 0 },
          receiveTime: { sec: 0, nsec: 0 },
          value: "covered",
        },
        {
          ...makeItem(5, 1),
          headerStamp: { sec: 5, nsec: 0 },
          receiveTime: { sec: 10, nsec: 0 },
          value: "first",
        },
        {
          ...makeItem(5, 2),
          headerStamp: { sec: 5, nsec: 0 },
          receiveTime: { sec: 5, nsec: 0 },
          value: "second",
        },
      ]),
      append("append-full", series, [
        {
          ...makeItem(0, 0),
          headerStamp: { sec: 0, nsec: 0 },
          receiveTime: { sec: 0, nsec: 0 },
        },
      ]),
    ]);

    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 5, nsec: 0 })
        .currentValuesByConfigIndex,
    ).toEqual(["second"]);
  });

  it("keeps the last exact current value even when drawing deduplicates the point", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("current-exact-tie", 0);
    const receiveTime = { sec: 2, nsec: 3 };
    impl.applyActions([
      updateSeries([series]),
      append("append-current", series, [
        { ...makeItem(2, 7), receiveTime, value: "first" },
        { ...makeItem(2, 7), receiveTime, value: 9_007_199_254_740_993n },
      ]),
    ]);

    expect(impl.getViewportDatasets(viewport())[0]?.data).toEqual([{ x: 2, y: 7, value: "first" }]);
    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), receiveTime).currentValuesByConfigIndex,
    ).toEqual([9_007_199_254_740_993n]);
  });

  it.each([
    { expected: "full", order: ["current", "full"] as const },
    { expected: "current", order: ["full", "current"] as const },
  ])("uses action order for equal-time full/current ties: $order", ({ expected, order }) => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries(`action-${order.join("-")}`, 0);
    const receiveTime = { sec: 4, nsec: 0 };
    const actions = order.map((source): UpdateDataAction =>
      append(source === "full" ? "append-full" : "append-current", series, [
        {
          ...makeItem(4, 4),
          receiveTime,
          value: source,
        },
      ]),
    );
    impl.applyActions([updateSeries([series]), ...actions]);

    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), receiveTime).currentValuesByConfigIndex,
    ).toEqual([expected]);
  });

  it("orders collided Float64 header x values by exact Time", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("header-collision", 0, { timestampMethod: "headerStamp" });
    const earlier = { sec: 1_000_000_000, nsec: 1 };
    const later = { sec: 1_000_000_000, nsec: 2 };
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [
        { ...makeItem(1, 2), headerStamp: later, value: "later" },
        { ...makeItem(1, 1), headerStamp: earlier, value: "earlier" },
      ]),
    ]);

    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), earlier).currentValuesByConfigIndex,
    ).toEqual(["earlier"]);
    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), later).currentValuesByConfigIndex,
    ).toEqual(["later"]);
  });

  it("orders noncanonical header times independently of their normalized x values", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("noncanonical-header-order", 0, {
      timestampMethod: "headerStamp",
    });
    const earlierByExactCompare = { sec: 1, nsec: 2_000_000_000 };
    const laterByExactCompare = { sec: 2, nsec: 0 };
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [
        {
          ...makeItem(3, 3),
          headerStamp: earlierByExactCompare,
          value: "earlier",
        },
        {
          ...makeItem(2, 2),
          headerStamp: laterByExactCompare,
          value: "later",
        },
      ]),
    ]);

    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), earlierByExactCompare)
        .currentValuesByConfigIndex,
    ).toEqual(["earlier"]);
    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), laterByExactCompare)
        .currentValuesByConfigIndex,
    ).toEqual(["later"]);
  });

  it("bounds an oversized header playback-head action before encoding", () => {
    let encoded = 0;
    const impl = new TimestampDatasetsBuilderImpl({
      onStoredPointEncoded: () => encoded++,
    });
    const series = makeSeries("bounded-head", 0, { timestampMethod: "headerStamp" });
    const items = Array.from({ length: 100_000 }, (_, index) => {
      const sec = 99_999 - index;
      return {
        ...makeItem(sec, sec),
        headerStamp: { sec, nsec: 0 },
        value: sec,
      };
    });
    impl.applyActions([updateSeries([series]), append("append-playback-head", series, items)]);

    expect(impl.getLegendStorageStats()).toEqual({
      "bounded-head": {
        currentCapacity: 0,
        currentLength: 0,
        peakCurrentCapacity: 0,
        playbackHeadCapacity: 50_000,
        playbackHeadLength: 37_500,
        peakPlaybackHeadCapacity: 50_000,
      },
    });
    expect(encoded).toBe(0);
    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 62_500, nsec: 0 })
        .currentValuesByConfigIndex,
    ).toEqual([62_500]);
    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 62_499, nsec: 0 })
        .currentValuesByConfigIndex,
    ).toEqual([undefined]);
  });

  it("looks up current values logarithmically", () => {
    let visited = 0;
    const impl = new TimestampDatasetsBuilderImpl({
      onCurrentValuePointVisited: () => visited++,
    });
    const series = makeSeries("legend-probe", 0);
    impl.applyActions([
      updateSeries([series]),
      append(
        "append-full",
        series,
        Array.from({ length: 100_000 }, (_, index) => makeItem(index, index)),
      ),
    ]);

    expect(
      impl.getViewportDatasetsWithCurrentValues(viewport({ min: 99_990 }), {
        sec: 50_000,
        nsec: 0,
      }).currentValuesByConfigIndex,
    ).toEqual([50_000]);
    expect(visited).toBeLessThanOrEqual(20);
  });

  it("keeps worker storage reusable across consecutive combined transfers", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("legend-transfer", 0);
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [makeItem(1, 11), makeItem(2, 22)]),
    ]);

    for (let iteration = 0; iteration < 2; iteration++) {
      const result = impl.getViewportDatasetsWithCurrentValues(viewport(), { sec: 2, nsec: 0 });
      const transferables = collectTransferableBuffers(result);
      const clone = structuredClone(result, { transfer: transferables });
      clone.datasets.forEach(restoreUnpackedDataAccessor);
      expect(clone.datasets[0]?.data).toEqual([
        { x: 1, y: 11, value: 11 },
        { x: 2, y: 22, value: 22 },
      ]);
      expect(clone.currentValuesByConfigIndex).toEqual([22]);
      expect(transferables.every((buffer) => buffer.byteLength === 0)).toBe(true);
    }
  });

  it("keeps one datum on either side of the visible x range", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("viewport", 0);
    impl.applyActions([
      updateSeries([series]),
      append(
        "append-full",
        series,
        Array.from({ length: 6 }, (_, x) => makeItem(x)),
      ),
    ]);

    expect(xValues(impl, viewport({ min: 1.5, max: 3.5 }))).toEqual([1, 2, 3, 4]);
  });

  it("uses the datum before the left viewport neighbor when computing a derivative", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("derivative", 0, {
      path: "/topic.value.@derivative",
    });
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [
        makeItem(0, 0),
        makeItem(1, 2),
        makeItem(2, 6),
        makeItem(3, 12),
        makeItem(4, 20),
      ]),
    ]);

    expect(impl.getViewportDatasets(viewport({ min: 2.5, max: 3.5 }))[0]?.data).toEqual([
      { x: 2, y: 4, value: 4 },
      { x: 3, y: 6, value: 6 },
      { x: 4, y: 8, value: 8 },
    ]);
  });

  it("keeps the combined line-series result within the global point budget", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const first = makeSeries("first", 0);
    const second = makeSeries("second", 1);
    const items = Array.from({ length: 20_000 }, (_, x) => makeItem(x, Math.sin(x)));
    impl.applyActions([
      updateSeries([first, second]),
      append("append-full", first, items),
      append("append-full", second, items),
    ]);

    const datasets = impl.getViewportDatasets(
      viewport({ min: 0, max: 20_000 }, { width: 10_000, height: 1_000 }),
    );
    const totalPoints = datasets.reduce((sum, dataset) => sum + dataset.data.length, 0);

    expect(totalPoints).toBeGreaterThan(0);
    expect(totalPoints).toBeLessThanOrEqual(MAX_POINTS);
  });

  it("uses pixel occupancy for scatter data instead of enforcing MAX_POINTS as a hard cap", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("scatter", 0, { showLine: false });
    impl.applyActions([
      updateSeries([series]),
      append(
        "append-full",
        series,
        Array.from({ length: 6_000 }, (_, x) => makeItem(x)),
      ),
    ]);

    const data = impl.getViewportDatasets(
      viewport({ min: 0, max: 6_000 }, { width: 12_000, height: 1_000 }),
    )[0]?.data;

    expect(data).toHaveLength(6_000);
    expect(data!.length).toBeGreaterThan(MAX_POINTS);
  });

  it("still pixel-downsamples scatter series whose water-fill share is zero", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = Array.from({ length: MAX_POINTS + 1 }, (_, index) =>
      makeSeries(`scatter-${index}`, index, { showLine: false }),
    );
    impl.applyAction(updateSeries(series));
    for (const item of series) {
      impl.applyAction(append("append-full", item, [makeItem(0)]));
    }

    expect(impl.getViewportDatasets(viewport()).at(-1)?.data).toEqual([{ x: 0, y: 0, value: 0 }]);
  });

  it("keeps line datasets within the global budget even when per-series shares are below four", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = Array.from({ length: 2_000 }, (_, index) => makeSeries(`line-${index}`, index));
    const items = Array.from({ length: 10 }, (_, index) => makeItem(index, index % 2));
    impl.applyAction(updateSeries(series));
    for (const item of series) {
      impl.applyAction(append("append-full", item, items));
    }

    const total = impl
      .getViewportDatasets(viewport({}, { width: 1, height: 100 }))
      .reduce((sum, dataset) => sum + dataset.data.length, 0);
    expect(total).toBeLessThanOrEqual(MAX_POINTS);
  });

  it("keeps one visible real point when a discontinuous line receives a one-point budget", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = Array.from({ length: MAX_POINTS }, (_, index) =>
      makeSeries(`one-point-${index}`, index),
    );
    impl.applyAction(updateSeries(series));
    for (const item of series) {
      impl.applyActions([
        append("append-full", item, [makeItem(0, 0)]),
        append("append-current", item, [makeItem(1, 1)]),
      ]);
    }

    const datasets = impl.getViewportDatasets(viewport());
    expect(datasets).toHaveLength(MAX_POINTS);
    expect(datasets.every((dataset) => dataset.data.length === 1)).toBe(true);
    expect(
      datasets.every(
        (dataset) => Number.isFinite(dataset.data[0]?.x) && Number.isFinite(dataset.data[0]?.y),
      ),
    ).toBe(true);
  });

  it("merges full and current data and drops current values already covered by full data", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("full-current", 0, { showLine: false });
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [makeItem(0), makeItem(1)]),
      append("append-current", series, [makeItem(1), makeItem(2), makeItem(3)]),
    ]);

    expect(xValues(impl, viewport())).toEqual([0, 1, 2, 3]);
  });

  it("preserves duplicate full observations through an out-of-order merge", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("full-duplicates", 0, { showLine: false });
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [
        { ...makeItem(1, 7), receiveTime: { sec: 1, nsec: 0 } },
        { ...makeItem(1, 7), receiveTime: { sec: 2, nsec: 0 } },
      ]),
      // Force a merge instead of the ordered append path. Existing equal x/y observations must
      // remain distinct because CSV uses their receive timestamps.
      append("append-full", series, [{ ...makeItem(0, 3), receiveTime: { sec: 3, nsec: 0 } }]),
    ]);

    expect(
      impl.getCsvData()[0]?.data.map(({ x, y, receiveTime }) => ({ x, y, receiveTime })),
    ).toEqual([
      { x: 0, y: 3, receiveTime: { sec: 3, nsec: 0 } },
      { x: 1, y: 7, receiveTime: { sec: 1, nsec: 0 } },
      { x: 1, y: 7, receiveTime: { sec: 2, nsec: 0 } },
    ]);
  });

  it("continues deduplicating identical current observations", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("current-duplicates", 0, { showLine: false });
    impl.applyActions([
      updateSeries([series]),
      append("append-current", series, [
        { ...makeItem(1, 7), receiveTime: { sec: 1, nsec: 0 } },
        { ...makeItem(1, 7), receiveTime: { sec: 2, nsec: 0 } },
      ]),
    ]);

    expect(impl.getCsvData()[0]?.data).toHaveLength(1);
    expect(impl.getCsvData()[0]?.data[0]?.receiveTime).toEqual({ sec: 1, nsec: 0 });
  });

  it("does not encode side-table entries for discarded current duplicates", () => {
    let encoded = 0;
    const impl = new TimestampDatasetsBuilderImpl({
      onStoredPointEncoded: () => encoded++,
    });
    const series = makeSeries("current-side-table", 0, { showLine: false });
    impl.applyActions([
      updateSeries([series]),
      append(
        "append-current",
        series,
        Array.from({ length: 10_000 }, (_, index) => ({
          ...makeItem(1, 7),
          value: `unique-${index}`,
          receiveTime: { sec: 1, nsec: 1_000_000_000 + index },
        })),
      ),
      append("append-current", series, [
        {
          ...makeItem(1, 7),
          value: "another-duplicate",
          receiveTime: { sec: 2, nsec: 1_000_000_000 },
        },
      ]),
    ]);

    expect(encoded).toBe(1);
    expect(impl.getCsvData()[0]?.data).toEqual([expect.objectContaining({ value: "unique-0" })]);
  });

  it("culls current data in batches and retains the newest 37,500 values", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("current-cull", 0, { showLine: false });
    impl.applyActions([
      updateSeries([series]),
      append(
        "append-current",
        series,
        Array.from({ length: 40_000 }, (_, x) => makeItem(x)),
      ),
      append(
        "append-current",
        series,
        Array.from({ length: 20_000 }, (_, index) => makeItem(index + 40_000)),
      ),
    ]);

    const data = impl.getViewportDatasets(viewport({}, { width: 100_000, height: 100_000 }))[0]
      ?.data;

    expect(data).toHaveLength(37_500);
    expect(data?.[0]).toEqual({ x: 22_500, y: 22_500, value: 22_500 });
    expect(data?.[37_499]).toEqual({ x: 59_999, y: 59_999, value: 59_999 });
  });

  it("caps a single oversized current batch and retains its newest 37,500 values", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("single-current-cull", 0, { showLine: false });
    impl.applyActions([
      updateSeries([series]),
      append(
        "append-current",
        series,
        Array.from({ length: 60_000 }, (_, x) => makeItem(x)),
      ),
    ]);

    const data = impl.getViewportDatasets(viewport({}, { width: 100_000, height: 100_000 }))[0]
      ?.data;
    expect(data).toHaveLength(37_500);
    expect(data?.[0]?.x).toBe(22_500);
    expect(data?.at(-1)?.x).toBe(59_999);
  });

  it("omits disabled series from the result", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const disabled = makeSeries("disabled", 0, { enabled: false });
    const enabled = makeSeries("enabled", 1);
    impl.applyActions([
      updateSeries([disabled, enabled]),
      append("append-full", disabled, [makeItem(0, 1)]),
      append("append-full", enabled, [makeItem(0, 2)]),
    ]);

    const datasets = impl.getViewportDatasets(viewport());
    expect(datasets[0]).toBeUndefined();
    expect(datasets[1]?.data).toEqual([{ x: 0, y: 2, value: 2 }]);
  });

  it("does not let disabled series consume the line-series point budget", () => {
    const items = Array.from({ length: 20_000 }, (_, x) => makeItem(x, Math.sin(x)));
    const enabled = makeSeries("enabled-budget", 1);

    const withDisabled = new TimestampDatasetsBuilderImpl();
    const disabled = makeSeries("disabled-budget", 0, { enabled: false });
    withDisabled.applyActions([
      updateSeries([disabled, enabled]),
      append("append-full", disabled, items),
      append("append-full", enabled, items),
    ]);

    const enabledOnly = new TimestampDatasetsBuilderImpl();
    enabledOnly.applyActions([updateSeries([enabled]), append("append-full", enabled, items)]);

    expect(withDisabled.getViewportDatasets(viewport())[1]?.data).toEqual(
      enabledOnly.getViewportDatasets(viewport())[1]?.data,
    );
  });

  it("does not let scatter series shrink the line-series point budget", () => {
    const items = Array.from({ length: 20_000 }, (_, x) => makeItem(x, Math.sin(x)));
    const line = makeSeries("line-beside-scatter", 1);

    const withScatter = new TimestampDatasetsBuilderImpl();
    const scatter = makeSeries("scatter-beside-line", 0, { showLine: false });
    withScatter.applyActions([
      updateSeries([scatter, line]),
      append("append-full", scatter, items),
      append("append-full", line, items),
    ]);

    const lineOnly = new TimestampDatasetsBuilderImpl();
    lineOnly.applyActions([updateSeries([line]), append("append-full", line, items)]);

    const view = viewport({ min: 0, max: 20_000 }, { width: 10_000, height: 1_000 });
    expect(withScatter.getViewportDatasets(view)[1]?.data).toEqual(
      lineOnly.getViewportDatasets(view)[1]?.data,
    );
  });

  it("keeps bucket-downsampled extrema instead of re-thinning them to the exact budget", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("bucket-extrema", 0);
    // Every four-point pixel interval holds distinct first/max/min/last values, so the bucket
    // pass keeps all of them and its output exceeds the budget by the two edge-interval points.
    const cycle = [0, 3, -3, 1];
    const items = Array.from({ length: 5_010 }, (_, x) => makeItem(x, cycle[x % 4]));
    impl.applyActions([updateSeries([series]), append("append-full", series, items)]);

    const view: Viewport = {
      bounds: { x: { min: 0, max: 5_000 }, y: { min: -3, max: 3 } },
      size: { width: 10_000, height: 1_000 },
    };
    const data = impl.getViewportDatasets(view)[0]?.data ?? [];

    expect(data).toHaveLength(5_002);
    expect(data.filter((datum) => datum.y === -3)).toHaveLength(1_250);
    expect(data.filter((datum) => datum.y === 3)).toHaveLength(1_251);
  });

  it("sorts header-stamp batches and preserves compact original values for CSV", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("original-values", 0, {
      showLine: false,
      timestampMethod: "headerStamp",
    });
    const receiveTime = { sec: 7, nsec: 8 };
    const headerStamp = { sec: 9, nsec: 10 };
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [
        { x: 2, y: 2, value: "2", receiveTime, headerStamp },
        { x: 0, y: 1, value: true, receiveTime },
        { x: 1, y: 3, value: -18_446_744_073_709_551_616n, receiveTime, headerStamp },
      ]),
    ]);

    expect(xValues(impl, viewport())).toEqual([0, 1, 2]);
    expect(impl.getCsvData()[0]?.data.map((datum) => datum.value)).toEqual([
      true,
      -18_446_744_073_709_551_616n,
      "2",
    ]);
    expect(impl.getCsvData()[0]?.data[2]).toMatchObject({ receiveTime, headerStamp });
  });

  it("preserves noncanonical Time shapes in CSV and tooltip values", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("noncanonical-times", 0, { showLine: false });
    const receiveTime = { sec: 1, nsec: 1_000_000_000 };
    const headerStamp = { sec: 3, nsec: -1 };
    const value = { sec: 5, nsec: 1_000_000_000 };
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [{ x: 0, y: 5, receiveTime, headerStamp, value }]),
    ]);

    expect(impl.getCsvData()[0]?.data[0]).toEqual({
      x: 0,
      y: 5,
      receiveTime,
      headerStamp,
      value,
    });
    expect(impl.getViewportDatasets(viewport())[0]?.data).toEqual([{ x: 0, y: 5, value }]);
  });

  it("continues a CSV cursor across enabled series without changing value or time types", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const first = makeSeries("csv-first", 0);
    const disabled = makeSeries("csv-disabled", 1, { enabled: false });
    const second = makeSeries("csv-second", 2);
    const receiveTime = { sec: 7, nsec: 8 };
    const headerStamp = { sec: 9, nsec: 10 };
    impl.applyActions([
      updateSeries([first, disabled, second]),
      append("append-full", first, [
        { x: 0, y: 1, receiveTime, headerStamp, value: 9_999_999_999_999_001n },
        { x: 1, y: 2, receiveTime, value: { sec: 5, nsec: 1_000_000_000 } },
      ]),
      append("append-full", disabled, [makeItem(99)]),
      append("append-full", second, [makeItem(2), makeItem(3), makeItem(4)]),
    ]);

    const firstChunk = impl.getCsvDataChunk(undefined, 3);
    expect(firstChunk.nextCursor).toEqual({ seriesIndex: 1, datumIndex: 1 });
    expect(
      firstChunk.datasets.map(({ label, data }) => ({
        label,
        values: data.map((item) => item.value),
      })),
    ).toEqual([
      {
        label: first.messagePath,
        values: [9_999_999_999_999_001n, { sec: 5, nsec: 1_000_000_000 }],
      },
      { label: second.messagePath, values: [2] },
    ]);
    expect(firstChunk.datasets[0]?.data[0]).toMatchObject({ receiveTime, headerStamp });

    const secondChunk = impl.getCsvDataChunk(firstChunk.nextCursor, 3);
    expect(secondChunk).toEqual({
      datasets: [
        {
          label: second.messagePath,
          data: [
            expect.objectContaining({ x: 3, value: 3 }),
            expect.objectContaining({ x: 4, value: 4 }),
          ],
        },
      ],
    });
  });

  it("hard-caps a CSV cursor response at 10k datums", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("csv-cap", 0);
    impl.applyActions([
      updateSeries([series]),
      append(
        "append-full",
        series,
        Array.from({ length: MAX_CSV_DATUMS_PER_CHUNK + 1 }, (_, index) => makeItem(index)),
      ),
    ]);

    const firstChunk = impl.getCsvDataChunk(undefined, MAX_CSV_DATUMS_PER_CHUNK * 2);
    expect(firstChunk.datasets[0]?.data).toHaveLength(MAX_CSV_DATUMS_PER_CHUNK);
    expect(firstChunk.nextCursor).toEqual({
      seriesIndex: 0,
      datumIndex: MAX_CSV_DATUMS_PER_CHUNK,
    });
    expect(impl.getCsvDataChunk(firstChunk.nextCursor, MAX_CSV_DATUMS_PER_CHUNK)).toEqual({
      datasets: [
        {
          label: series.messagePath,
          data: [expect.objectContaining({ x: MAX_CSV_DATUMS_PER_CHUNK })],
        },
      ],
    });
  });

  it("returns stable defaults for empty data and a correct all-negative x range", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("range", 0, { showLine: false });
    impl.applyAction(updateSeries([series]));
    expect(impl.getXRange()).toEqual({ min: 0, max: 100 });

    impl.applyAction(append("append-full", series, [makeItem(-5), makeItem(-2)]));
    expect(impl.getXRange()).toEqual({ min: -5, max: -2 });
  });

  it("owns exact-length packed viewport columns", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("packed", 0, { showLine: false });
    impl.applyActions([
      updateSeries([series]),
      append("append-full", series, [makeItem(0), makeItem(1), makeItem(2)]),
    ]);

    const dataset = impl.getViewportDatasets(viewport())[0]!;
    expect(dataset.packedData?.points).toHaveLength(6);
    expect(dataset.packedData?.valueKinds).toHaveLength(3);
    expect(dataset.packedData?.valuePayloads).toHaveLength(3);
  });

  it("returns only the narrow viewport neighborhood from a million-point series", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("million", 0);
    impl.applyAction(updateSeries([series]));

    const batchSize = 10_000;
    for (let start = 0; start < 1_000_000; start += batchSize) {
      impl.applyAction(
        append(
          "append-full",
          series,
          Array.from({ length: batchSize }, (_, offset) => makeItem(start + offset)),
        ),
      );
    }

    expect(xValues(impl, viewport({ min: 10.25, max: 19.75 }))).toEqual([
      10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
    ]);
  });

  it("continues line downsampling from only a newly appended tail", () => {
    let visited = 0;
    const impl = new TimestampDatasetsBuilderImpl({
      onDownsamplePointVisited: () => visited++,
    });
    const series = makeSeries("incremental", 0);
    impl.applyActions([
      updateSeries([series]),
      append(
        "append-full",
        series,
        Array.from({ length: 10_000 }, (_, x) => makeItem(x, Math.sin(x))),
      ),
    ]);
    const autoRangeViewport: Viewport = {
      bounds: { y: { min: -2, max: 2 } },
      size: { width: 1_000, height: 1_000 },
    };
    impl.getViewportDatasets(autoRangeViewport);
    expect(visited).toBe(10_000);

    visited = 0;
    impl.applyAction(
      append(
        "append-full",
        series,
        Array.from({ length: 1_000 }, (_, offset) =>
          makeItem(10_000 + offset, Math.sin(10_000 + offset)),
        ),
      ),
    );
    impl.getViewportDatasets(autoRangeViewport);
    expect(visited).toBe(1_000);
  });

  it("matches a fresh downsample after cached appends and an auto-range grid change", () => {
    const series = makeSeries("cached-equivalence", 0);
    const cached = new TimestampDatasetsBuilderImpl();
    cached.applyActions([
      updateSeries([series]),
      append(
        "append-full",
        series,
        Array.from({ length: 10_000 }, (_, x) => makeItem(x, Math.sin(x))),
      ),
    ]);
    const autoRangeViewport: Viewport = {
      bounds: { y: { min: -2, max: 2 } },
      size: { width: 1_000, height: 1_000 },
    };
    cached.getViewportDatasets(autoRangeViewport);

    cached.applyAction(
      append(
        "append-full",
        series,
        Array.from({ length: 1_000 }, (_, offset) =>
          makeItem(10_000 + offset, Math.sin(10_000 + offset)),
        ),
      ),
    );
    const freshAtElevenThousand = new TimestampDatasetsBuilderImpl();
    freshAtElevenThousand.applyActions([
      updateSeries([series]),
      append(
        "append-full",
        series,
        Array.from({ length: 11_000 }, (_, x) => makeItem(x, Math.sin(x))),
      ),
    ]);
    expect(cached.getViewportDatasets(autoRangeViewport)[0]?.data).toEqual(
      freshAtElevenThousand.getViewportDatasets(autoRangeViewport)[0]?.data,
    );

    cached.applyAction(
      append(
        "append-full",
        series,
        Array.from({ length: 7_000 }, (_, offset) =>
          makeItem(11_000 + offset, Math.sin(11_000 + offset)),
        ),
      ),
    );
    const freshAtEighteenThousand = new TimestampDatasetsBuilderImpl();
    freshAtEighteenThousand.applyActions([
      updateSeries([series]),
      append(
        "append-full",
        series,
        Array.from({ length: 18_000 }, (_, x) => makeItem(x, Math.sin(x))),
      ),
    ]);
    expect(cached.getViewportDatasets(autoRangeViewport)[0]?.data).toEqual(
      freshAtEighteenThousand.getViewportDatasets(autoRangeViewport)[0]?.data,
    );
  });

  it("reuses the aligned following window when the playback head moves within one grid cell", () => {
    let downsampleVisited = 0;
    let extremaVisited = 0;
    const impl = new TimestampDatasetsBuilderImpl({
      onDownsamplePointVisited: () => downsampleVisited++,
      onExtremaPointVisited: () => extremaVisited++,
    });
    const series = makeSeries("following", 0);
    impl.applyActions([
      updateSeries([series]),
      append(
        "append-full",
        series,
        Array.from({ length: 30_000 }, (_, x) => makeItem(x, Math.sin(x))),
      ),
    ]);

    impl.getViewportDatasets(
      viewport({ min: 20_000, max: 21_000 }, { width: 100, height: 100 }, { following: true }),
    );
    expect(downsampleVisited).toBeGreaterThan(0);
    expect(extremaVisited).toBeGreaterThan(0);

    downsampleVisited = 0;
    extremaVisited = 0;
    impl.getViewportDatasets(
      viewport(
        { min: 20_000.25, max: 21_000.25 },
        { width: 100, height: 100 },
        { following: true },
      ),
    );
    expect(downsampleVisited).toBe(0);
    expect(extremaVisited).toBe(0);
  });

  it("reuses the downsample window while interactive pan/zoom stays within one grid cell", () => {
    let downsampleVisited = 0;
    let extremaVisited = 0;
    const impl = new TimestampDatasetsBuilderImpl({
      onDownsamplePointVisited: () => downsampleVisited++,
      onExtremaPointVisited: () => extremaVisited++,
    });
    const series = makeSeries("interactive", 0);
    impl.applyActions([
      updateSeries([series]),
      append(
        "append-full",
        series,
        Array.from({ length: 30_000 }, (_, x) => makeItem(x, Math.sin(x))),
      ),
    ]);

    impl.getViewportDatasets(
      viewport(
        { min: 20_000, max: 21_000 },
        { width: 100, height: 100 },
        { interactive: true, y: { min: -1, max: 1 } },
      ),
    );
    expect(downsampleVisited).toBeGreaterThan(0);
    expect(extremaVisited).toBeGreaterThan(0);

    // A small drag moves both axes but stays inside the aligned grid cell.
    downsampleVisited = 0;
    extremaVisited = 0;
    impl.getViewportDatasets(
      viewport(
        { min: 20_010.5, max: 21_010.5 },
        { width: 100, height: 100 },
        { interactive: true, y: { min: -0.99, max: 1.01 } },
      ),
    );
    expect(downsampleVisited).toBe(0);
    expect(extremaVisited).toBe(0);
  });

  it("keeps exact windows for scatter series during interactive pan/zoom", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const series = makeSeries("scatter-interactive", 0, { showLine: false });
    impl.applyActions([
      updateSeries([series]),
      append(
        "append-full",
        series,
        Array.from({ length: 6 }, (_, x) => makeItem(x)),
      ),
    ]);

    // Exact-bounds windowing: one datum on either side of the visible range, nothing more.
    expect(
      xValues(impl, viewport({ min: 1.5, max: 3.5 }, undefined, { interactive: true })),
    ).toEqual([1, 2, 3, 4]);
  });

  it("scans only an appended derivative tail when auto-ranging", () => {
    let downsampleVisited = 0;
    let extremaVisited = 0;
    const impl = new TimestampDatasetsBuilderImpl({
      onDownsamplePointVisited: () => downsampleVisited++,
      onExtremaPointVisited: () => extremaVisited++,
    });
    const series = makeSeries("derivative-tail", 0, {
      path: "/topic.value.@derivative",
    });
    impl.applyActions([
      updateSeries([series]),
      append(
        "append-full",
        series,
        Array.from({ length: 10_000 }, (_, x) => makeItem(x, x * 2)),
      ),
    ]);
    const autoRangeViewport = viewport({}, { width: 1_000, height: 1_000 });
    impl.getViewportDatasets(autoRangeViewport);
    expect(downsampleVisited).toBe(9_999);
    expect(extremaVisited).toBe(9_999);

    downsampleVisited = 0;
    extremaVisited = 0;
    impl.applyAction(
      append(
        "append-full",
        series,
        Array.from({ length: 1_000 }, (_, offset) =>
          makeItem(10_000 + offset, (10_000 + offset) * 2),
        ),
      ),
    );
    impl.getViewportDatasets(autoRangeViewport);
    expect(downsampleVisited).toBe(1_000);
    expect(extremaVisited).toBe(1_000);
  });

  it("looks up latched values at or before x across full, current, disabled, and derivative series", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const sparse = makeSeries("sparse", 0);
    const live = makeSeries("live", 1);
    const disabled = makeSeries("disabled", 2, { enabled: false });
    const deriv = makeSeries("deriv", 3, { path: "/topic.value.@delta" });

    impl.applyActions([
      updateSeries([sparse, live, disabled, deriv]),
      append("append-full", sparse, [makeItem(1, 10), makeItem(5, 50)]),
      append("append-full", live, [makeItem(1, 2)]),
      append("append-current", live, [makeItem(3, 8), makeItem(6, 14)]),
      append("append-full", disabled, [makeItem(1, 99)]),
      append("append-full", deriv, [makeItem(1, 10), makeItem(3, 25)]),
    ]);

    expect(impl.getLatchedValuesAtX(0.5)).toEqual([]);

    expect(impl.getLatchedValuesAtX(4)).toEqual([
      { configIndex: 0, x: 1, y: 10, value: 10 },
      { configIndex: 1, x: 3, y: 8, value: 8 },
      { configIndex: 3, x: 3, y: 15, value: 15 },
    ]);

    // At index 0 of a time-series delta chain there is no predecessor, so no latched value is returned.
    expect(impl.getLatchedValuesAtX(1)).toEqual([
      { configIndex: 0, x: 1, y: 10, value: 10 },
      { configIndex: 1, x: 1, y: 2, value: 2 },
    ]);
  });

  it("sets stepped: 'before' only for step interpolation and passes through yAxisID", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const defaultSeries = makeSeries("default", 0);
    const linearSeries = makeSeries("linear", 1, { interpolation: "linear", yAxisID: "y" });
    const stepSeries = makeSeries("step", 2, { interpolation: "step", yAxisID: "y1" });
    impl.applyActions([
      updateSeries([defaultSeries, linearSeries, stepSeries]),
      append("append-full", defaultSeries, [makeItem(0, 1), makeItem(1, 2)]),
      append("append-full", linearSeries, [makeItem(0, 1), makeItem(1, 2)]),
      append("append-full", stepSeries, [makeItem(0, 1), makeItem(1, 2)]),
    ]);

    const result = impl.getViewportDatasets(viewport());
    const transferables = collectTransferableBuffers(result);
    const cloned = structuredClone(result, { transfer: transferables });
    cloned.forEach(restoreUnpackedDataAccessor);

    expect(cloned[0]?.yAxisID).toBe("y");
    expect(cloned[0]?.stepped).toBeUndefined();
    expect("stepped" in cloned[0]!).toBe(false);

    expect(cloned[1]?.yAxisID).toBe("y");
    expect(cloned[1]?.stepped).toBeUndefined();
    expect("stepped" in cloned[1]!).toBe(false);

    expect(cloned[2]?.yAxisID).toBe("y1");
    expect(cloned[2]?.stepped).toBe("before");
  });

  it("preserves flat-plateau endpoints and viewport boundary neighbors under stepped downsampling", () => {
    const linearImpl = new TimestampDatasetsBuilderImpl();
    const stepImpl = new TimestampDatasetsBuilderImpl();
    const linearSeries = makeSeries("plateau", 0, { interpolation: "linear" });
    const stepSeries = makeSeries("plateau", 0, { interpolation: "step" });

    // 400 samples across x=[0..399], flat at y=10 up to x=199, stepping to y=80 at x=200..399.
    const items = Array.from({ length: 400 }, (_, x) => makeItem(x, x < 200 ? 10 : 80));
    linearImpl.applyActions([
      updateSeries([linearSeries]),
      append("append-full", linearSeries, items),
    ]);
    stepImpl.applyActions([updateSeries([stepSeries]), append("append-full", stepSeries, items)]);

    // Visible x window [50.5, 349.5] on width=30 (10 buckets => 30 x-units per bucket):
    // lowerBound - 1 is x=50, upperBound is x=350 (inside a flat trailing bucket at y=80).
    const view = viewport(
      { min: 50.5, max: 349.5 },
      { width: 30, height: 100 },
      { y: { min: 0, max: 100 } },
    );

    const linearData = linearImpl.getViewportDatasets(view)[0]!.data;
    const stepData = stepImpl.getViewportDatasets(view)[0]!.data;

    // Both keep the left viewport neighbor (lowerBound - 1 = 50).
    expect(linearData[0]).toEqual({ x: 50, y: 10, value: 10 });
    expect(stepData[0]).toEqual({ x: 50, y: 10, value: 10 });

    // Linear mode drops the trailing flat bucket's intLast (x=350, upperBound); step mode preserves it.
    expect(linearData.at(-1)?.x).toBeLessThan(350);
    expect(stepData.at(-1)).toEqual({ x: 350, y: 80, value: 80 });

    // The exact step transition point (x=200, y=80) is preserved in step mode without shifting.
    const firstHighIndex = stepData.findIndex((datum) => datum.y === 80);
    expect(firstHighIndex).toBeGreaterThan(0);
    expect(stepData[firstHighIndex]).toEqual({ x: 200, y: 80, value: 80 });
    expect(stepData[firstHighIndex - 1]?.y).toBe(10);
  });

  it("keeps combined stepped line series within the global point budget", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const first = makeSeries("step-first", 0, { interpolation: "step" });
    const second = makeSeries("step-second", 1, { interpolation: "step" });
    const items = Array.from({ length: 20_000 }, (_, x) =>
      makeItem(x, Math.floor(x / 50) % 2 === 0 ? 0 : 10),
    );
    impl.applyActions([
      updateSeries([first, second]),
      append("append-full", first, items),
      append("append-full", second, items),
    ]);

    const datasets = impl.getViewportDatasets(
      viewport({ min: 0, max: 20_000 }, { width: 10_000, height: 1_000 }),
    );
    const totalPoints = datasets.reduce((sum, dataset) => sum + dataset.data.length, 0);

    expect(totalPoints).toBeGreaterThan(0);
    expect(totalPoints).toBeLessThanOrEqual(MAX_POINTS);
  });

  it("invalidates downsampleCache cleanly when toggling linear <-> step or y <-> y1", () => {
    let visited = 0;
    const impl = new TimestampDatasetsBuilderImpl({
      onDownsamplePointVisited: () => visited++,
    });
    const baseLinear = makeSeries("toggle", 0, { interpolation: "linear", yAxisID: "y" });
    const baseStep = makeSeries("toggle", 0, { interpolation: "step", yAxisID: "y" });
    const secondaryStep = makeSeries("toggle", 0, { interpolation: "step", yAxisID: "y1" });

    // Flat plateau with a step transition so linear and step downsampling produce distinct outputs.
    const items = Array.from({ length: 400 }, (_, x) => makeItem(x, x < 200 ? 10 : 80));
    impl.applyActions([updateSeries([baseLinear]), append("append-full", baseLinear, items)]);

    const view = viewport(
      { min: 0, max: 399 },
      { width: 30, height: 100 },
      { y: { min: 0, max: 100 }, y1: { min: 0, max: 100 } },
    );

    const linearDataset = impl.getViewportDatasets(view)[0]!;
    expect(visited).toBe(400);
    expect(linearDataset.stepped).toBeUndefined();
    expect(linearDataset.yAxisID).toBe("y");

    // Repeated call with identical config hits the cache.
    visited = 0;
    impl.getViewportDatasets(view);
    expect(visited).toBe(0);

    // Toggling linear -> step invalidates the cache and returns stepped points.
    visited = 0;
    impl.applyAction(updateSeries([baseStep]));
    const stepDataset = impl.getViewportDatasets(view)[0]!;
    expect(visited).toBe(400);
    expect(stepDataset.stepped).toBe("before");
    expect(stepDataset.data.at(-1)?.x).toBe(399);
    expect(stepDataset.data.length).toBeGreaterThan(linearDataset.data.length);

    // Toggling y -> y1 invalidates the cache even when y and y1 bounds are equal.
    visited = 0;
    impl.applyAction(updateSeries([secondaryStep]));
    const y1Dataset = impl.getViewportDatasets(view)[0]!;
    expect(visited).toBe(400);
    expect(y1Dataset.yAxisID).toBe("y1");
    expect(y1Dataset.stepped).toBe("before");

    // Toggling back to linear invalidates the cache and omits stepped.
    visited = 0;
    impl.applyAction(updateSeries([baseLinear]));
    const backToLinearDataset = impl.getViewportDatasets(view)[0]!;
    expect(visited).toBe(400);
    expect(backToLinearDataset.stepped).toBeUndefined();
    expect("stepped" in backToLinearDataset).toBe(false);
    expect(backToLinearDataset.yAxisID).toBe("y");
    expect(backToLinearDataset.data).toEqual(linearDataset.data);
  });

  it("uses viewport.bounds.y1 for y1 line and scatter downsampling and falls back to extrema when y1 bounds are undefined", () => {
    const impl = new TimestampDatasetsBuilderImpl();
    const primaryLine = makeSeries("primary-line", 0, { yAxisID: "y" });
    const secondaryLine = makeSeries("secondary-line", 1, { yAxisID: "y1" });
    const secondaryScatter = makeSeries("secondary-scatter", 2, {
      yAxisID: "y1",
      showLine: false,
    });

    // Small-amplitude oscillation in [0, 1]: collapses to a single pixel under bounds.y=[0, 100_000],
    // but spans the full 100px height under bounds.y1=[0, 1] (or auto-ranged extrema).
    const items = Array.from({ length: 400 }, (_, x) => makeItem(x, x % 4 === 1 ? 1 : 0));
    impl.applyActions([
      updateSeries([primaryLine, secondaryLine, secondaryScatter]),
      append("append-full", primaryLine, items),
      append("append-full", secondaryLine, items),
      append("append-full", secondaryScatter, items),
    ]);

    const dualView = viewport(
      { min: 0, max: 399 },
      { width: 30, height: 100 },
      { y: { min: 0, max: 100_000 }, y1: { min: 0, max: 1 } },
    );
    const dualDatasets = impl.getViewportDatasets(dualView);

    // Primary line is quantized against bounds.y=[0, 100_000], so every y in [0, 1] maps to yPixel=0.
    expect(dualDatasets[0]?.yAxisID).toBe("y");
    expect(dualDatasets[0]?.data.every((datum) => datum.y === 0)).toBe(true);

    // Secondary line uses bounds.y1=[0, 1], preserving every y=1 peak across intervals.
    expect(dualDatasets[1]?.yAxisID).toBe("y1");
    expect(dualDatasets[1]?.data.some((datum) => datum.y === 1)).toBe(true);
    expect(dualDatasets[1]?.data.some((datum) => datum.y === 0)).toBe(true);

    // Secondary scatter also uses bounds.y1=[0, 1], preserving both y=0 and y=1 rows.
    expect(dualDatasets[2]?.yAxisID).toBe("y1");
    expect(dualDatasets[2]?.data.some((datum) => datum.y === 1)).toBe(true);
    expect(dualDatasets[2]?.data.some((datum) => datum.y === 0)).toBe(true);

    // When bounds.y1 is undefined, y1 falls back to its own extrema instead of viewport.bounds.y.
    const autoY1View = viewport(
      { min: 0, max: 399 },
      { width: 30, height: 100 },
      { y: { min: 0, max: 100_000 } },
    );
    const autoY1Datasets = impl.getViewportDatasets(autoY1View);
    expect(autoY1Datasets[1]?.data.some((datum) => datum.y === 1)).toBe(true);
    expect(autoY1Datasets[1]?.data.some((datum) => datum.y === 0)).toBe(true);
  });

  it("isolates downsampleCache across y and y1 bound updates and aligns interactive y1 bounds", () => {
    let visited = 0;
    const impl = new TimestampDatasetsBuilderImpl({
      onDownsamplePointVisited: () => visited++,
    });
    const secondary = makeSeries("y1-cache", 0, { yAxisID: "y1" });
    const items = Array.from({ length: 1_000 }, (_, x) => makeItem(x, Math.sin(x / 10)));
    impl.applyActions([updateSeries([secondary]), append("append-full", secondary, items)]);

    impl.getViewportDatasets(
      viewport(
        { min: 0, max: 999 },
        { width: 100, height: 100 },
        { interactive: true, y: { min: -10, max: 10 }, y1: { min: -1, max: 1 } },
      ),
    );
    expect(visited).toBe(1_000);

    // Changing only primary y bounds must not invalidate the y1 series cache.
    visited = 0;
    impl.getViewportDatasets(
      viewport(
        { min: 0, max: 999 },
        { width: 100, height: 100 },
        { interactive: true, y: { min: -500, max: 500 }, y1: { min: -1, max: 1 } },
      ),
    );
    expect(visited).toBe(0);

    // Small interactive y1 pan within the aligned grid cell reuses the cache.
    visited = 0;
    impl.getViewportDatasets(
      viewport(
        { min: 0, max: 999 },
        { width: 100, height: 100 },
        { interactive: true, y: { min: -500, max: 500 }, y1: { min: -0.99, max: 1.01 } },
      ),
    );
    expect(visited).toBe(0);

    // Large y1 bound change invalidates the cache.
    visited = 0;
    impl.getViewportDatasets(
      viewport(
        { min: 0, max: 999 },
        { width: 100, height: 100 },
        { interactive: true, y: { min: -500, max: 500 }, y1: { min: -100, max: 100 } },
      ),
    );
    expect(visited).toBe(1_000);
  });
});
