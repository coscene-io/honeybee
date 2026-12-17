// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { Bounds1D } from "@foxglove/studio-base/types/Bounds";

import type { ChartScales, UpdateAction } from "./ChartRenderer";
import type { OffscreenCanvasRenderer } from "./OffscreenCanvasRenderer";
import { PlotCoordinator } from "./PlotCoordinator";
import type {
  CsvDataChunkCallback,
  GetViewportDatasetsResult,
  IDatasetsBuilder,
} from "./builders/IDatasetsBuilder";
import type { PlotConfig, PlotPath } from "./config";
import { PlayerPresence, PlayerState } from "../../players/types";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitForCondition(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  throw new Error("Timed out waiting for coordinator work");
}

function makePlayerState({
  active = true,
  currentSec = 1,
  lastSeekTime = 1,
  playerId = "player-1",
}: {
  active?: boolean;
  currentSec?: number;
  lastSeekTime?: number;
  playerId?: string;
} = {}): PlayerState {
  return {
    activeData: active
      ? {
          messages: [],
          currentTime: { sec: currentSec, nsec: 0 },
          endTime: { sec: 10, nsec: 0 },
          lastSeekTime,
          topics: [],
          speed: 1,
          isPlaying: false,
          repeatEnabled: false,
          topicStats: new Map(),
          startTime: { sec: 0, nsec: 0 },
          datatypes: new Map(),
          totalBytesReceived: 0,
        }
      : undefined,
    capabilities: [],
    presence: PlayerPresence.PRESENT,
    profile: undefined,
    playerId,
    progress: { fullyLoadedFractionRanges: [] },
  };
}

function makeConfig(paths: PlotPath[] = []): PlotConfig {
  return {
    paths,
    showXAxisLabels: true,
    showYAxisLabels: true,
    showLegend: true,
    legendDisplay: "floating",
    showPlotValuesInLegend: true,
    isSynced: false,
    xAxisVal: "timestamp",
    sidebarDimension: 240,
  };
}

function makeRenderer(): OffscreenCanvasRenderer {
  return {
    update: jest.fn(async () => undefined),
    updateDatasets: jest.fn(async () => undefined),
  } as unknown as OffscreenCanvasRenderer;
}

function makeBuilder(
  getViewportDatasets: IDatasetsBuilder["getViewportDatasets"],
): IDatasetsBuilder {
  return {
    handlePlayerState: jest.fn(() => undefined),
    setSeries: jest.fn(),
    getViewportDatasets,
    getCsvData: jest.fn(async () => []),
    forEachCsvDataChunk: jest.fn(async () => true),
  };
}

const emptyViewportResult = (): GetViewportDatasetsResult => ({
  datasetsByConfigIndex: [],
  pathsWithMismatchedDataLengths: new Set<string>(),
});

describe("PlotCoordinator", () => {
  it("emits worker legend values using original config indexes", async () => {
    const getViewportDatasets = jest.fn(async () => ({
      ...emptyViewportResult(),
      currentValuesByConfigIndex: [undefined, "001.50"],
    }));
    const builder = makeBuilder(getViewportDatasets);
    const setSeries = jest.fn();
    builder.setSeries = setSeries;
    const coordinator = new PlotCoordinator(makeRenderer(), builder);
    const currentValuesChanged = jest.fn();
    coordinator.on("currentValuesChanged", currentValuesChanged);
    coordinator.handleConfig(
      makeConfig([
        { enabled: true, timestampMethod: "receiveTime", value: "42" },
        { enabled: true, timestampMethod: "receiveTime", value: "/foo.val" },
      ]),
      "light",
      {},
    );
    coordinator.handlePlayerState(makePlayerState({ currentSec: 5 }));

    await waitForCondition(() =>
      currentValuesChanged.mock.calls.some(
        ([values]) => (values as readonly unknown[])[1] === "001.50",
      ),
    );

    expect(setSeries).toHaveBeenCalledWith([
      expect.objectContaining({ configIndex: 1, messagePath: "/foo.val" }),
    ]);
    expect(getViewportDatasets).toHaveBeenCalledWith(expect.any(Object), { sec: 5, nsec: 0 });
    expect(currentValuesChanged).toHaveBeenCalledWith([undefined, "001.50"]);
    coordinator.destroy();
  });

  it.each(["seek", "source", "config"] as const)(
    "discards a delayed legend response after a %s epoch change",
    async (change) => {
      const stale = deferred<GetViewportDatasetsResult>();
      const getViewportDatasets = jest
        .fn<
          ReturnType<IDatasetsBuilder["getViewportDatasets"]>,
          Parameters<IDatasetsBuilder["getViewportDatasets"]>
        >()
        .mockImplementationOnce(async () => await stale.promise)
        .mockResolvedValue({
          ...emptyViewportResult(),
          currentValuesByConfigIndex: ["fresh"],
        });
      const builder = makeBuilder(getViewportDatasets);
      const coordinator = new PlotCoordinator(makeRenderer(), builder);
      const values: (readonly unknown[])[] = [];
      coordinator.on("currentValuesChanged", (current) => values.push([...current]));
      coordinator.handleConfig(
        makeConfig([{ enabled: true, timestampMethod: "receiveTime", value: "/foo.val" }]),
        "light",
        {},
      );
      coordinator.handlePlayerState(makePlayerState());
      await waitForCondition(() => getViewportDatasets.mock.calls.length === 1);
      values.length = 0;

      switch (change) {
        case "seek":
          coordinator.handlePlayerState(makePlayerState({ currentSec: 2, lastSeekTime: 2 }));
          break;
        case "source":
          coordinator.handlePlayerState(makePlayerState({ currentSec: 2, playerId: "player-2" }));
          break;
        case "config":
          coordinator.handleConfig(
            makeConfig([{ enabled: true, timestampMethod: "receiveTime", value: "/bar.val" }]),
            "light",
            {},
          );
          break;
      }

      stale.resolve({
        ...emptyViewportResult(),
        currentValuesByConfigIndex: ["stale"],
      });
      await waitForCondition(() => values.some((current) => current[0] === "fresh"));

      expect(values.some((current) => current[0] === "stale")).toBe(false);
      coordinator.destroy();
    },
  );

  it("accepts an in-flight legend response during normal playback and then catches up", async () => {
    const first = deferred<GetViewportDatasetsResult>();
    const getViewportDatasets = jest
      .fn<
        ReturnType<IDatasetsBuilder["getViewportDatasets"]>,
        Parameters<IDatasetsBuilder["getViewportDatasets"]>
      >()
      .mockImplementationOnce(async () => await first.promise)
      .mockResolvedValue({
        ...emptyViewportResult(),
        currentValuesByConfigIndex: ["frame-two"],
      });
    const coordinator = new PlotCoordinator(makeRenderer(), makeBuilder(getViewportDatasets));
    const values: (readonly unknown[])[] = [];
    coordinator.on("currentValuesChanged", (current) => values.push([...current]));
    coordinator.handlePlayerState(makePlayerState({ currentSec: 1 }));
    await waitForCondition(() => getViewportDatasets.mock.calls.length === 1);
    values.length = 0;

    coordinator.handlePlayerState(makePlayerState({ currentSec: 2 }));
    first.resolve({
      ...emptyViewportResult(),
      currentValuesByConfigIndex: ["frame-one"],
    });
    await waitForCondition(() => values.some((current) => current[0] === "frame-two"));

    expect(values.findIndex((current) => current[0] === "frame-one")).toBeGreaterThanOrEqual(0);
    expect(values.findIndex((current) => current[0] === "frame-two")).toBeGreaterThan(
      values.findIndex((current) => current[0] === "frame-one"),
    );
    expect(getViewportDatasets.mock.calls[0]?.[1]).toEqual({ sec: 1, nsec: 0 });
    expect(getViewportDatasets.mock.calls.at(-1)?.[1]).toEqual({ sec: 2, nsec: 0 });
    coordinator.destroy();
  });

  it("aborts in-flight block processing when the source changes without new blocks", async () => {
    const builder = makeBuilder(jest.fn(async () => emptyViewportResult()));
    let checkAbort: (() => Promise<boolean>) | undefined;
    builder.handleBlocks = jest.fn(
      async (...args: Parameters<NonNullable<IDatasetsBuilder["handleBlocks"]>>) => {
        checkAbort = args[2];
      },
    );
    const coordinator = new PlotCoordinator(makeRenderer(), builder);

    const blocks = [{ messagesByTopic: {}, sizeInBytes: 0 }];
    const firstState = makePlayerState({ playerId: "player-1" });
    coordinator.handlePlayerState({
      ...firstState,
      progress: {
        ...firstState.progress,
        messageCache: { blocks, startTime: { sec: 0, nsec: 0 } },
      },
    });
    await waitForCondition(() => checkAbort != undefined);
    expect(await checkAbort!()).toBe(false);

    // The next source emits before its own blocks exist. The stale loop must stop so it cannot
    // append the previous source's history after the new source's resets.
    coordinator.handlePlayerState(makePlayerState({ playerId: "player-2" }));
    expect(await checkAbort!()).toBe(true);
    coordinator.destroy();
  });

  it("forwards an inactive source switch to the builder and keeps the legend cleared", async () => {
    const getViewportDatasets = jest.fn(
      async (_viewport, currentValuesAt): Promise<GetViewportDatasetsResult> => ({
        ...emptyViewportResult(),
        ...(currentValuesAt != undefined ? { currentValuesByConfigIndex: ["old"] } : {}),
      }),
    );
    const builder = makeBuilder(getViewportDatasets);
    const handlePlayerState = jest.fn(() => undefined);
    builder.handlePlayerState = handlePlayerState;
    const coordinator = new PlotCoordinator(makeRenderer(), builder);
    const values: (readonly unknown[])[] = [];
    coordinator.on("currentValuesChanged", (current) => values.push([...current]));
    coordinator.handlePlayerState(makePlayerState());
    await waitForCondition(() => values.some((current) => current[0] === "old"));
    values.length = 0;

    const inactiveState = makePlayerState({ active: false, playerId: "player-2" });
    coordinator.handlePlayerState(inactiveState);
    await waitForCondition(() => getViewportDatasets.mock.calls.length >= 2);

    expect(handlePlayerState).toHaveBeenLastCalledWith(inactiveState);
    expect(getViewportDatasets.mock.calls.at(-1)?.[1]).toBeUndefined();
    expect(values).toContainEqual([]);
    expect(values.some((current) => current[0] === "old")).toBe(false);
    coordinator.destroy();
  });

  it("suppresses a delayed legend result after destroy", async () => {
    const pending = deferred<GetViewportDatasetsResult>();
    const getViewportDatasets = jest.fn(async () => await pending.promise);
    const coordinator = new PlotCoordinator(makeRenderer(), makeBuilder(getViewportDatasets));
    const currentValuesChanged = jest.fn();
    coordinator.on("currentValuesChanged", currentValuesChanged);
    coordinator.handlePlayerState(makePlayerState());
    await waitForCondition(() => getViewportDatasets.mock.calls.length === 1);
    currentValuesChanged.mockClear();

    coordinator.destroy();
    pending.resolve({
      ...emptyViewportResult(),
      currentValuesByConfigIndex: ["late"],
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    expect(currentValuesChanged).not.toHaveBeenCalled();
  });

  it("uses an accepted custom range batch's exact x bounds as the reset viewport", async () => {
    const update = jest.fn(async () => undefined);
    const renderer = {
      update,
      updateDatasets: jest.fn(async () => undefined),
    } as unknown as OffscreenCanvasRenderer;
    const builder = {
      handlePlayerState: jest.fn(() => undefined),
      setSeries: jest.fn(),
      getViewportDatasets: jest.fn(async () => ({
        datasetsByConfigIndex: [],
        pathsWithMismatchedDataLengths: new Set<string>(),
      })),
      getCsvData: jest.fn(async () => []),
      forEachCsvDataChunk: jest.fn(async () => true),
    } satisfies IDatasetsBuilder;
    const coordinator = new PlotCoordinator(renderer, builder);

    coordinator.handleRangeDataUpdated({ min: -7.5, max: 42 });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        xBounds: { min: -7.5, max: 42 },
      }),
    );
    coordinator.destroy();
  });

  it("uses a builder's bounded CSV stream without materializing the legacy result", async () => {
    const renderer = {
      update: jest.fn(async () => undefined),
      updateDatasets: jest.fn(async () => undefined),
    } as unknown as OffscreenCanvasRenderer;
    const getCsvData = jest.fn(async () => []);
    const forEachCsvDataChunk = jest.fn(
      async (callback: CsvDataChunkCallback, maxDatums?: number) => {
        expect(maxDatums).toBe(3);
        await callback([
          {
            label: "/foo.val",
            data: [{ x: 0, y: 1, receiveTime: { sec: 0, nsec: 0 }, value: 1 }],
          },
        ]);
        return true;
      },
    );
    const builder = {
      handlePlayerState: jest.fn(() => undefined),
      setSeries: jest.fn(),
      getViewportDatasets: jest.fn(async () => ({
        datasetsByConfigIndex: [],
        pathsWithMismatchedDataLengths: new Set<string>(),
      })),
      getCsvData,
      forEachCsvDataChunk,
    } satisfies IDatasetsBuilder;
    const coordinator = new PlotCoordinator(renderer, builder);
    const callback = jest.fn(async () => undefined);

    await expect(coordinator.forEachCsvDataChunk(callback, 3)).resolves.toBe(true);

    expect(forEachCsvDataChunk).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith([
      expect.objectContaining({ label: "/foo.val", data: expect.any(Array) }),
    ]);
    expect(getCsvData).not.toHaveBeenCalled();
    coordinator.destroy();
  });

  it("refreshes reset bounds when a viewport request reports worker-side x eviction", async () => {
    const update = jest.fn(async () => undefined);
    const builder = {
      handlePlayerState: jest.fn(() => ({ min: 0, max: 100 })),
      setSeries: jest.fn(),
      getViewportDatasets: jest.fn(async () => ({
        datasetsByConfigIndex: [],
        pathsWithMismatchedDataLengths: new Set<string>(),
        datasetRange: { min: 10, max: 90 },
      })),
      getCsvData: jest.fn(async () => []),
      forEachCsvDataChunk: jest.fn(async () => true),
    } satisfies IDatasetsBuilder;
    const renderer = {
      update,
      updateDatasets: jest.fn(async () => undefined),
    } as unknown as OffscreenCanvasRenderer;
    const coordinator = new PlotCoordinator(renderer, builder);

    coordinator.handleRangeDataUpdated({ min: 0, max: 100 });
    for (let index = 0; index < 3; index++) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }

    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({ xBounds: { min: 10, max: 90 } }),
    );
    coordinator.destroy();
  });

  it("applies box-zoom bounds, emits timeseriesBounds only when X changes, and converts pixels", async () => {
    const baseScales: ChartScales = {
      x: { min: 0, max: 100, left: 50, right: 550, top: 360, bottom: 400 },
      y: { min: -10, max: 10, left: 0, right: 50, top: 20, bottom: 360 },
      chartArea: { left: 50, right: 550, top: 20, bottom: 360 },
    };
    const update = jest.fn(async (action: UpdateAction): Promise<ChartScales> => ({
      ...baseScales,
      x: {
        ...baseScales.x,
        min: action.xBounds?.min ?? baseScales.x.min,
        max: action.xBounds?.max ?? baseScales.x.max,
      },
      y: {
        ...baseScales.y,
        min: action.yBounds?.min ?? baseScales.y.min,
        max: action.yBounds?.max ?? baseScales.y.max,
      },
    }));
    const renderer = {
      update,
      updateDatasets: jest.fn(async () => undefined),
    } as unknown as OffscreenCanvasRenderer;
    const coordinator = new PlotCoordinator(
      renderer,
      makeBuilder(jest.fn(async () => emptyViewportResult())),
    );
    const timeseriesBounds = jest.fn();
    const viewportChange = jest.fn();
    const scalesChanged = jest.fn();
    coordinator.on("timeseriesBounds", timeseriesBounds);
    coordinator.on("viewportChange", viewportChange);
    coordinator.on("scalesChanged", scalesChanged);

    coordinator.setInteractionBounds({ x: { min: 20, max: 40 }, y: { min: -2, max: 4 } });
    await waitForCondition(() => update.mock.calls.length === 1);

    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        xBounds: { min: 20, max: 40 },
        yBounds: { min: -2, max: 4 },
      }),
    );
    expect(timeseriesBounds).toHaveBeenCalledTimes(1);
    expect(timeseriesBounds).toHaveBeenLastCalledWith({ min: 20, max: 40 });
    expect(viewportChange).toHaveBeenLastCalledWith(true);
    expect(scalesChanged).toHaveBeenCalled();

    // Pixel <-> value conversions reflect the updated scales.
    expect(coordinator.getValueAtPixel({ x: 300, y: 190 })).toEqual({ x: 30, y: 1 });
    expect(coordinator.getPixelForValue({ x: 30, y: 1 })).toEqual({ x: 300, y: 190 });

    // Reset restores clean viewport state.
    coordinator.resetBounds();
    await waitForCondition(() => update.mock.calls.length === 2);
    expect(viewportChange).toHaveBeenLastCalledWith(false);

    // Y-only box zoom updates Y bounds and enables reset without emitting timeseriesBounds.
    timeseriesBounds.mockClear();
    coordinator.setInteractionBounds({ y: { min: 1, max: 5 } });
    await waitForCondition(() => update.mock.calls.length === 3);
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        yBounds: { min: 1, max: 5 },
      }),
    );
    expect(timeseriesBounds).not.toHaveBeenCalled();
    expect(viewportChange).toHaveBeenLastCalledWith(true);
    coordinator.destroy();
  });

  it("does not emit timeseriesBounds or lock X bounds on a Y-only wheel zoom", async () => {
    let currentY = { min: -10, max: 10 };
    const makeScales = (): ChartScales => ({
      x: { min: 0, max: 100, left: 50, right: 550, top: 360, bottom: 400 },
      y: { min: currentY.min, max: currentY.max, left: 0, right: 50, top: 20, bottom: 360 },
      chartArea: { left: 50, right: 550, top: 20, bottom: 360 },
    });
    const update = jest.fn(async (action: UpdateAction): Promise<ChartScales> => {
      if (
        action.interactionEvents?.some((ev) => ev.type === "wheel" && ev.zoomMode === "y") === true
      ) {
        currentY = { min: -5, max: 5 };
      }
      return makeScales();
    });
    const renderer = {
      update,
      updateDatasets: jest.fn(async () => makeScales()),
    } as unknown as OffscreenCanvasRenderer;
    const coordinator = new PlotCoordinator(
      renderer,
      makeBuilder(jest.fn(async () => emptyViewportResult())),
    );
    const timeseriesBounds = jest.fn();
    const viewportChange = jest.fn();
    coordinator.on("timeseriesBounds", timeseriesBounds);
    coordinator.on("viewportChange", viewportChange);

    // Seed initial scales.
    coordinator.handleRangeDataUpdated({ min: 0, max: 100 });
    await waitForCondition(() => coordinator.getLatestScales() != undefined);
    timeseriesBounds.mockClear();

    coordinator.addInteractionEvent({
      type: "wheel",
      zoomMode: "y",
      cancelable: false,
      deltaX: 0,
      deltaY: -100,
      clientX: 25,
      clientY: 190,
      boundingClientRect: {
        left: 0,
        top: 0,
        right: 600,
        bottom: 400,
        width: 600,
        height: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      },
    });
    await waitForCondition(
      () => currentY.max === 5 && viewportChange.mock.calls.at(-1)?.[0] === true,
    );

    expect(timeseriesBounds).not.toHaveBeenCalled();

    // Global X bounds from a synced sibling plot still apply while keeping the Y zoom.
    coordinator.setGlobalBounds({ min: 10, max: 60 });
    await waitForCondition(() =>
      update.mock.calls.some(([action]) => action.xBounds?.min === 10 && action.xBounds.max === 60),
    );
    coordinator.destroy();
  });

  it("does not lock X bounds when a Y-only wheel coalesces with a following-window playback advance", async () => {
    let currentX = { min: 0, max: 10 };
    let currentY = { min: -10, max: 10 };
    const makeScales = (): ChartScales => ({
      x: { min: currentX.min, max: currentX.max, left: 50, right: 550, top: 360, bottom: 400 },
      y: { min: currentY.min, max: currentY.max, left: 0, right: 50, top: 20, bottom: 360 },
      chartArea: { left: 50, right: 550, top: 20, bottom: 360 },
    });
    const update = jest.fn(async (action: UpdateAction): Promise<ChartScales> => {
      if (action.xBounds?.min != undefined && action.xBounds.max != undefined) {
        currentX = { min: action.xBounds.min, max: action.xBounds.max };
      }
      if (
        action.interactionEvents?.some((ev) => ev.type === "wheel" && ev.zoomMode === "y") === true
      ) {
        currentY = { min: -4, max: 4 };
      }
      return makeScales();
    });
    const renderer = {
      update,
      updateDatasets: jest.fn(async () => makeScales()),
    } as unknown as OffscreenCanvasRenderer;
    const coordinator = new PlotCoordinator(
      renderer,
      makeBuilder(jest.fn(async () => emptyViewportResult())),
    );
    const timeseriesBounds = jest.fn();
    coordinator.on("timeseriesBounds", timeseriesBounds);

    coordinator.handleConfig(
      { ...makeConfig(), followingViewWidth: 10, xAxisVal: "timestamp" },
      "light",
      {},
    );
    coordinator.handlePlayerState(makePlayerState({ currentSec: 10 }));
    await waitForCondition(() => coordinator.getLatestScales()?.x.max === 10);
    timeseriesBounds.mockClear();

    // Coalesce a playback advance and a Y-only wheel zoom into the same render cycle.
    coordinator.handlePlayerState(makePlayerState({ currentSec: 12 }));
    coordinator.addInteractionEvent({
      type: "wheel",
      zoomMode: "y",
      cancelable: false,
      deltaX: 0,
      deltaY: -100,
      clientX: 25,
      clientY: 190,
      boundingClientRect: {
        left: 0,
        top: 0,
        right: 600,
        bottom: 400,
        width: 600,
        height: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      },
    });
    await waitForCondition(() => currentY.max === 4 && currentX.max === 12);

    expect(timeseriesBounds).not.toHaveBeenCalled();

    // Following window still advances on the next playback frame.
    coordinator.handlePlayerState(makePlayerState({ currentSec: 15 }));
    await waitForCondition(() =>
      update.mock.calls.some(([action]) => action.xBounds?.min === 5 && action.xBounds.max === 15),
    );
    coordinator.destroy();
  });

  it("highlights a series without rebuilding datasets and forwards latched lookups", async () => {
    const update = jest.fn(async () => undefined);
    const renderer = {
      update,
      updateDatasets: jest.fn(async () => undefined),
    } as unknown as OffscreenCanvasRenderer;
    const getViewportDatasets = jest.fn(async () => emptyViewportResult());
    const builder = makeBuilder(getViewportDatasets);
    builder.getLatchedValuesAtX = jest.fn(async () => [
      { configIndex: 0, x: 4.5, y: 12, value: 12 },
    ]);
    const coordinator = new PlotCoordinator(renderer, builder);

    coordinator.setHighlightedSeriesIndex(0);
    await waitForCondition(() => update.mock.calls.length === 1);
    expect(update).toHaveBeenLastCalledWith({
      type: "update",
      highlightedSeries: { configIndex: 0 },
    });
    expect(getViewportDatasets).not.toHaveBeenCalled();

    await expect(coordinator.getLatchedValuesAtX(5)).resolves.toEqual([
      { configIndex: 0, x: 4.5, y: 12, value: 12 },
    ]);

    coordinator.destroy();
    await expect(coordinator.getLatchedValuesAtX(5)).resolves.toEqual([]);
  });

  it("threads interpolation, dual Y-axis config, y1 bounds, and isolated y1 wheel/box interactions", async () => {
    let currentY = { min: 0, max: 10 };
    let currentY1 = { min: 0, max: 100 };
    const makeScales = (axisMode: "single" | "dual"): ChartScales => ({
      x: { min: 0, max: 10, left: 50, right: 550, top: 360, bottom: 400 },
      y: { min: currentY.min, max: currentY.max, left: 0, right: 50, top: 20, bottom: 360 },
      ...(axisMode === "dual"
        ? {
            y1: {
              min: currentY1.min,
              max: currentY1.max,
              left: 550,
              right: 600,
              top: 20,
              bottom: 360,
            },
          }
        : undefined),
      chartArea: { left: 50, right: 550, top: 20, bottom: 360 },
    });

    let secondaryActive = false;
    const update = jest.fn(async (action: UpdateAction): Promise<ChartScales> => {
      if (action.hasSecondaryYAxis != undefined) {
        secondaryActive = action.hasSecondaryYAxis;
      }
      if (action.yBounds?.min != undefined && action.yBounds.max != undefined) {
        currentY = { min: action.yBounds.min, max: action.yBounds.max };
      }
      if (action.y1Bounds?.min != undefined && action.y1Bounds.max != undefined) {
        currentY1 = { min: action.y1Bounds.min, max: action.y1Bounds.max };
      }
      if (
        action.interactionEvents?.some((ev) => ev.type === "wheel" && ev.yAxisTarget === "y1") ===
        true
      ) {
        currentY1 = { min: 20, max: 80 };
      }
      return makeScales(secondaryActive ? "dual" : "single");
    });
    const renderer = {
      update,
      updateDatasets: jest.fn(async () => makeScales(secondaryActive ? "dual" : "single")),
    } as unknown as OffscreenCanvasRenderer;
    const getViewportDatasets = jest.fn<
      ReturnType<IDatasetsBuilder["getViewportDatasets"]>,
      Parameters<IDatasetsBuilder["getViewportDatasets"]>
    >(async () => emptyViewportResult());
    const builder = makeBuilder(getViewportDatasets);
    const setSeries = jest.fn();
    builder.setSeries = setSeries;
    const coordinator = new PlotCoordinator(renderer, builder);
    const timeseriesBounds = jest.fn();
    const viewportChange = jest.fn();
    coordinator.on("timeseriesBounds", timeseriesBounds);
    coordinator.on("viewportChange", viewportChange);

    coordinator.handleConfig(
      {
        ...makeConfig([
          {
            enabled: true,
            timestampMethod: "receiveTime",
            value: "/a.val",
            interpolation: "step",
            yAxisID: "y",
          },
          {
            enabled: true,
            timestampMethod: "receiveTime",
            value: "/b.val",
            interpolation: "linear",
            yAxisID: "y1",
          },
          {
            enabled: true,
            timestampMethod: "receiveTime",
            value: "50",
            interpolation: "step",
            yAxisID: "y1",
          },
        ]),
        showY1AxisLabels: false,
        minY1Value: 0,
        maxY1Value: 100,
      },
      "light",
      {},
    );
    await waitForCondition(() => getViewportDatasets.mock.calls.length >= 1);

    expect(setSeries).toHaveBeenCalledWith([
      expect.objectContaining({ configIndex: 0, interpolation: "step", yAxisID: "y" }),
      expect.objectContaining({ configIndex: 1, interpolation: "linear", yAxisID: "y1" }),
    ]);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        hasSecondaryYAxis: true,
        showY1AxisLabels: false,
        y1Bounds: { min: 0, max: 100 },
        referenceLines: [expect.objectContaining({ value: 50, yAxisID: "y1" })],
      }),
    );
    expect(getViewportDatasets.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        bounds: expect.objectContaining({
          y1: { min: 0, max: 100 },
        }),
      }),
    );

    // Coordinate conversion supports explicit y1 scale selection.
    expect(coordinator.getValueAtPixel({ x: 300, y: 190 }, { yAxisID: "y" })).toEqual({
      x: 5,
      y: 5,
    });
    expect(coordinator.getValueAtPixel({ x: 300, y: 190 }, { yAxisID: "y1" })).toEqual({
      x: 5,
      y: 50,
    });
    expect(coordinator.getPixelForValue({ x: 5, y: 50 }, { yAxisID: "y1" })).toEqual({
      x: 300,
      y: 190,
    });

    // Isolated y1 wheel zoom updates y1 interaction bounds without emitting timeseriesBounds.
    timeseriesBounds.mockClear();
    coordinator.addInteractionEvent({
      type: "wheel",
      zoomMode: "y",
      yAxisTarget: "y1",
      cancelable: false,
      deltaX: 0,
      deltaY: -100,
      clientX: 575,
      clientY: 190,
      boundingClientRect: {
        left: 0,
        top: 0,
        right: 600,
        bottom: 400,
        width: 600,
        height: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      },
    });
    await waitForCondition(
      () =>
        getViewportDatasets.mock.calls.at(-1)?.[0]?.bounds.y1?.min === 20 &&
        getViewportDatasets.mock.calls.at(-1)?.[0]?.bounds.y1?.max === 80,
    );
    expect(timeseriesBounds).not.toHaveBeenCalled();
    expect(viewportChange).toHaveBeenLastCalledWith(true);

    // Reset clears y1 interaction bounds back to config bounds.
    coordinator.resetBounds();
    await waitForCondition(() => viewportChange.mock.calls.at(-1)?.[0] === false);
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        y1Bounds: { min: 0, max: 100 },
      }),
    );

    // Explicit y1 box zoom sets y1 bounds and enables reset without emitting timeseriesBounds.
    coordinator.setInteractionBounds({ y1: { min: 10, max: 40 } });
    await waitForCondition(() => viewportChange.mock.calls.at(-1)?.[0] === true);
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        y1Bounds: { min: 10, max: 40 },
      }),
    );
    expect(timeseriesBounds).not.toHaveBeenCalled();
    coordinator.destroy();
  });

  it("forwards XY aspectRatioMode and synced timeHighlightWindow without altering XY axes", async () => {
    const update = jest.fn(async () => undefined);
    const updateDatasets = jest.fn(async () => undefined);
    const renderer = {
      update,
      updateDatasets,
    } as unknown as OffscreenCanvasRenderer;
    const getViewportDatasets = jest.fn<
      ReturnType<IDatasetsBuilder["getViewportDatasets"]>,
      Parameters<IDatasetsBuilder["getViewportDatasets"]>
    >(async () => emptyViewportResult());
    const builder = makeBuilder(getViewportDatasets);
    const setSeries = jest.fn();
    builder.setSeries = setSeries;
    const coordinator = new PlotCoordinator(renderer, builder);
    const timeseriesBounds = jest.fn();
    const viewportChange = jest.fn();
    coordinator.on("timeseriesBounds", timeseriesBounds);
    coordinator.on("viewportChange", viewportChange);

    coordinator.handleConfig(
      {
        ...makeConfig([
          {
            enabled: true,
            timestampMethod: "receiveTime",
            value: "/xy.y",
            interpolation: "step",
          },
        ]),
        xAxisVal: "custom",
        isSynced: true,
        aspectRatioMode: "equal",
      },
      "light",
      {},
    );
    coordinator.handlePlayerState(makePlayerState({ currentSec: 5 }));
    await waitForCondition(() => getViewportDatasets.mock.calls.length >= 1);

    // Step interpolation is forced to linear in XY mode; aspectRatioMode is forwarded to renderer.
    expect(setSeries).toHaveBeenCalledWith([
      expect.objectContaining({ configIndex: 0, interpolation: "linear" }),
    ]);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        aspectRatioMode: "equal",
      }),
    );

    const updateCallsBeforeSync = update.mock.calls.length;
    const datasetCallsBeforeSync = getViewportDatasets.mock.calls.length;
    coordinator.setSyncedTimeBounds({ min: 1, max: 4 });
    await waitForCondition(() => getViewportDatasets.mock.calls.length > datasetCallsBeforeSync);

    // Setting synced time window only rebuilds datasets with timeHighlightWindow; axes stay stable.
    expect(update.mock.calls.length).toBe(updateCallsBeforeSync);
    expect(timeseriesBounds).not.toHaveBeenCalled();
    expect(viewportChange).not.toHaveBeenCalledWith(true);
    expect(getViewportDatasets.mock.calls.at(-1)?.[0]?.timeHighlightWindow).toEqual({
      startTime: { sec: 0, nsec: 0 },
      bounds: { min: 1, max: 4 },
    });

    // Clearing synced time bounds removes timeHighlightWindow immediately.
    const datasetCallsBeforeClear = getViewportDatasets.mock.calls.length;
    coordinator.setSyncedTimeBounds(undefined);
    await waitForCondition(() => getViewportDatasets.mock.calls.length > datasetCallsBeforeClear);
    expect(getViewportDatasets.mock.calls.at(-1)?.[0]?.timeHighlightWindow).toBeUndefined();
    coordinator.destroy();
  });

  it("queries the visible equal-aspect X range without writing it back as a requested bound", async () => {
    const chartArea = { left: 20, right: 420, top: 0, bottom: 400 };
    const requested = { min: 0, max: 1 };
    const expanded = { min: -49.5, max: 50.5 };
    const afterData = { min: -59.5, max: 60.5 };
    const scales = (x: Bounds1D): ChartScales => ({
      x: { ...chartArea, ...x },
      y: { ...chartArea, min: 0, max: x.max - x.min },
      chartArea,
    });
    const update = jest.fn(async () => scales(expanded));
    const renderer = {
      update,
      updateDatasets: jest.fn(async () => scales(afterData)),
    } as unknown as OffscreenCanvasRenderer;
    const queries: Array<Partial<Bounds1D> | undefined> = [];
    const coordinator = new PlotCoordinator(
      renderer,
      makeBuilder(async (viewport) => {
        queries.push(viewport.bounds.x);
        return emptyViewportResult();
      }),
    );
    coordinator.handleConfig(
      {
        ...makeConfig(),
        xAxisVal: "custom",
        aspectRatioMode: "equal",
        minXValue: requested.min,
        maxXValue: requested.max,
      },
      "light",
      {},
    );
    await waitForCondition(() => queries.length >= 2);
    expect(queries).toEqual([expanded, afterData]);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ xBounds: requested }));
    coordinator.destroy();
  });

  it("locks both X and Y interaction bounds during single-axis pan in XY 1:1 equal mode", async () => {
    const initialScales = {
      x: { min: 0, max: 10, left: 40, right: 380, top: 20, bottom: 560 },
      y: { min: -2, max: 12, left: 40, right: 380, top: 20, bottom: 560 },
      chartArea: { left: 40, right: 380, top: 20, bottom: 560 },
    };
    const verticalPanScales = {
      ...initialScales,
      y: { ...initialScales.y, min: 3, max: 17 },
    };
    const horizontalPanScales = {
      ...initialScales,
      x: { ...initialScales.x, min: -4, max: 6 },
    };
    let currentScales = initialScales;

    const update = jest.fn(async (action: UpdateAction) => {
      if (
        action.interactionEvents?.some(
          (event) => event.type === "panmove" && event.deltaY !== 0,
        ) === true
      ) {
        currentScales = verticalPanScales;
      } else if (
        action.interactionEvents?.some(
          (event) => event.type === "panmove" && event.deltaX !== 0,
        ) === true
      ) {
        currentScales = horizontalPanScales;
      } else if (action.xBounds?.min == undefined && action.yBounds?.min == undefined) {
        currentScales = initialScales;
      }
      return currentScales;
    });
    const updateDatasets = jest.fn(async () => undefined);
    const renderer = {
      update,
      updateDatasets,
    } as unknown as OffscreenCanvasRenderer;
    const getViewportDatasets = jest.fn<
      ReturnType<IDatasetsBuilder["getViewportDatasets"]>,
      Parameters<IDatasetsBuilder["getViewportDatasets"]>
    >(async () => emptyViewportResult());
    const builder = makeBuilder(getViewportDatasets);
    const coordinator = new PlotCoordinator(renderer, builder);
    const viewportChange = jest.fn();
    coordinator.on("viewportChange", viewportChange);

    const rect = {
      left: 0,
      top: 0,
      right: 400,
      bottom: 600,
      width: 400,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };

    const equalConfig = {
      ...makeConfig([
        {
          enabled: true,
          timestampMethod: "receiveTime",
          value: "/xy.y",
        },
      ]),
      xAxisVal: "currentCustom" as const,
      aspectRatioMode: "equal" as const,
    };

    coordinator.handleConfig(equalConfig, "light", {});
    coordinator.handlePlayerState(makePlayerState({ currentSec: 1 }));
    await waitForCondition(() => getViewportDatasets.mock.calls.length >= 1);

    // Pure vertical pan in equal mode must lock auto-ranged X too so subsequent renders keep X stable.
    coordinator.addInteractionEvent({
      type: "panmove",
      cancelable: false,
      deltaX: 0,
      deltaY: 200,
      boundingClientRect: rect,
    });
    await waitForCondition(() => viewportChange.mock.calls.at(-1)?.[0] === true);
    expect(getViewportDatasets.mock.calls.at(-1)?.[0]?.bounds).toEqual(
      expect.objectContaining({
        x: { min: 0, max: 10 },
        y: { min: 3, max: 17 },
      }),
    );

    const updateCallsBeforePlayerState = update.mock.calls.length;
    coordinator.handlePlayerState(makePlayerState({ currentSec: 2 }));
    await waitForCondition(() => update.mock.calls.length > updateCallsBeforePlayerState);
    expect(update.mock.calls.at(-1)?.[0]?.xBounds).toEqual({ min: 0, max: 10 });

    // Reset clears both locked X and Y interaction bounds cleanly.
    coordinator.resetBounds();
    await waitForCondition(() => viewportChange.mock.calls.at(-1)?.[0] === false);
    expect(update.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        xBounds: { min: undefined, max: undefined },
        yBounds: { min: undefined, max: undefined },
      }),
    );

    // Pure horizontal pan in equal mode must lock auto-ranged Y too (even across aspect mode toggle).
    coordinator.addInteractionEvent({
      type: "panmove",
      cancelable: false,
      deltaX: 200,
      deltaY: 0,
      boundingClientRect: rect,
    });
    await waitForCondition(() => viewportChange.mock.calls.at(-1)?.[0] === true);
    expect(getViewportDatasets.mock.calls.at(-1)?.[0]?.bounds).toEqual(
      expect.objectContaining({
        x: { min: -4, max: 6 },
        y: { min: -2, max: 12 },
      }),
    );

    const updateCallsBeforeModeToggle = update.mock.calls.length;
    coordinator.handleConfig({ ...equalConfig, aspectRatioMode: "independent" }, "light", {});
    await waitForCondition(() => update.mock.calls.length > updateCallsBeforeModeToggle);
    expect(update.mock.calls.at(-1)?.[0]?.yBounds).toEqual({ min: -2, max: 12 });

    coordinator.destroy();
  });
});
