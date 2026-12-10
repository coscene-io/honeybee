// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import EventEmitter from "eventemitter3";

import { debouncePromise } from "@foxglove/den/async";
import { filterMap } from "@foxglove/den/collection";
import { parseMessagePath } from "@foxglove/message-path";
import { toSec, subtract as subtractTime } from "@foxglove/rostime";
import { Immutable, Time } from "@foxglove/studio";
import { stringifyMessagePath } from "@foxglove/studio-base/components/MessagePathSyntax/stringifyRosPath";
import { fillInGlobalVariablesInPath } from "@foxglove/studio-base/components/MessagePathSyntax/useCachedGetMessagePathDataItems";
import { GlobalVariables } from "@foxglove/studio-base/hooks/useGlobalVariables";
import { TimestampDatasetsBuilder } from "@foxglove/studio-base/panels/Plot/builders/TimestampDatasetsBuilder";
import { MessageBlock, PlayerState } from "@foxglove/studio-base/players/types";
import { Bounds1D } from "@foxglove/studio-base/types/Bounds";
import delay from "@foxglove/studio-base/util/delay";
import { getContrastColor, getLineColor } from "@foxglove/studio-base/util/plotColors";

import {
  ChartScales,
  Dataset,
  InteractionEvent,
  Scale,
  UpdateAction,
  ZoomMode,
} from "./ChartRenderer";
import { OffscreenCanvasRenderer } from "./OffscreenCanvasRenderer";
import {
  CsvDataChunkCallback,
  CsvDataset,
  IDatasetsBuilder,
  LatchedSeriesValue,
  MAX_CSV_DATUMS_PER_CHUNK,
  SeriesConfigKey,
  SeriesItem,
  Viewport,
} from "./builders/IDatasetsBuilder";
import {
  hasActiveSecondaryYAxis,
  isReferenceLinePlotPathType,
  PlotAspectRatioMode,
  PlotConfig,
  PlotXAxisVal,
  PlotYAxisID,
  resolvePlotAspectRatioMode,
  resolvePlotInterpolation,
  resolvePlotPathYAxisID,
  resolveShowY1AxisLabels,
} from "./config";
import {
  ChartPoint,
  pixelToXValue,
  pixelToYValue,
  PlotInteractionBounds,
  xValueToPixel,
  yValueToPixel,
} from "./plotInteraction";

type EventTypes = {
  timeseriesBounds(bounds: Immutable<Bounds1D>): void;

  /** X scale changed. */
  xScaleChanged(scale: Scale | undefined): void;

  /** Full chart scales and chart area changed. */
  scalesChanged(scales: ChartScales | undefined): void;

  /** Current values changed (for displaying in the legend) */
  currentValuesChanged(values: readonly unknown[]): void;

  /** Paths with mismatched data lengths were detected */
  pathsWithMismatchedDataLengthsChanged(pathsWithMismatchedDataLengths: string[]): void;

  /** Rendering updated the viewport. `canReset` is true if the viewport can be reset. */
  viewportChange(canReset: boolean): void;
};

const replaceUndefinedWithEmptyDataset = (dataset: Dataset | undefined) => dataset ?? { data: [] };

function parseOptionalBound(value: string | number | undefined): number | undefined {
  if (value == undefined || (typeof value === "string" && value.trim().length === 0)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function omitInteractionAxis(
  bounds: PlotInteractionBounds | undefined,
  axis: "x" | "y" | "y1",
): PlotInteractionBounds | undefined {
  if (!bounds) {
    return undefined;
  }
  const next: PlotInteractionBounds = {};
  if (axis !== "x" && bounds.x != undefined) {
    next.x = bounds.x;
  }
  if (axis !== "y" && bounds.y != undefined) {
    next.y = bounds.y;
  }
  if (axis !== "y1" && bounds.y1 != undefined) {
    next.y1 = bounds.y1;
  }
  return next.x != undefined || next.y != undefined || next.y1 != undefined ? next : undefined;
}

/**
 * PlotCoordinator interfaces commands and updates between the dataset builder and the chart
 * renderer.
 */
export class PlotCoordinator extends EventEmitter<EventTypes> {
  #renderer: OffscreenCanvasRenderer;
  #datasetsBuilder: IDatasetsBuilder;

  #configBounds: { x: Partial<Bounds1D>; y: Partial<Bounds1D>; y1: Partial<Bounds1D> } = {
    x: {},
    y: {},
    y1: {},
  };

  #globalBounds?: Immutable<Partial<Bounds1D>>;
  #syncedTimeBounds?: Immutable<Bounds1D>;
  #datasetRange?: Bounds1D;
  #followRange?: number;
  #interactionBounds?: PlotInteractionBounds;
  #pendingEmitTimeseriesBounds = false;

  #lastSeekTime = NaN;
  #playerId?: string;
  #startTime?: Immutable<Time>;
  #currentTime?: Immutable<Time>;
  /** Changes only across discontinuities, not every playback frame, to avoid response starvation. */
  #currentValuesEpoch = 0;

  /** Normalized series from latest config */
  #series: Immutable<SeriesItem[]> = [];
  /** Current value for each series to show in the legend */
  #currentValuesByConfigIndex: unknown[] = [];

  /** Flags indicating that new Y/Y1 bounds should be sent to the renderer because bounds were reset */
  #shouldResetY = false;
  #shouldResetY1 = false;

  #hasSecondaryYAxis = false;
  #aspectRatioMode: PlotAspectRatioMode = "independent";

  #updateAction: UpdateAction = { type: "update" };

  #isTimeseriesPlot: boolean = false;
  #currentSeconds?: number;

  #viewport: Viewport = {
    size: { width: 0, height: 0 },
    bounds: { x: undefined, y: undefined, y1: undefined },
  };

  #latestScales?: ChartScales;
  #highlightedSeriesIndex?: number;

  #queueDispatchRender = debouncePromise(this.#dispatchRender.bind(this));
  #queueDispatchHighlight = debouncePromise(this.#dispatchHighlight.bind(this));
  #queueDispatchDatasets = debouncePromise(this.#dispatchDatasets.bind(this));
  #queueBlocks = debouncePromise(this.#dispatchBlocks.bind(this));

  #destroyed = false;

  #latestBlocks?: Immutable<(MessageBlock | undefined)[]>;

  #xAxisVal: PlotXAxisVal = "timestamp";

  public constructor(renderer: OffscreenCanvasRenderer, builder: IDatasetsBuilder) {
    super();

    this.#renderer = renderer;
    this.#datasetsBuilder = builder;
  }

  /** Stop the coordinator from sending any future updates to the renderer.
   *  Don't destroy datasetsBuilder, let Plot.tsx manager it
   */
  public destroy(): void {
    this.#destroyed = true;
  }

  public isDestroyed(): boolean {
    return this.#destroyed;
  }

  public handlePlayerState(state: Immutable<PlayerState>): void {
    if (this.isDestroyed()) {
      return;
    }
    const activeData = state.activeData;
    if (!activeData) {
      this.#datasetRange = this.#datasetsBuilder.handlePlayerState(state);
      if (this.#currentTime != undefined || this.#playerId !== state.playerId) {
        if (this.#playerId !== state.playerId) {
          // Stop in-flight block processing for the previous source; its abort predicate
          // compares against #latestBlocks.
          this.#latestBlocks = undefined;
          this.#startTime = undefined;
        }
        this.#currentTime = undefined;
        this.#playerId = state.playerId;
        this.#currentValuesEpoch++;
        this.#currentValuesByConfigIndex = [];
        this.emit("currentValuesChanged", this.#currentValuesByConfigIndex);
      }
      this.#queueDispatchRender();
      return;
    }

    const { lastSeekTime, currentTime, startTime } = activeData;
    const sourceChanged = this.#playerId != undefined && this.#playerId !== state.playerId;
    this.#playerId = state.playerId;
    this.#startTime = startTime;
    this.#currentTime = currentTime;

    if (this.#isTimeseriesPlot) {
      const secondsSinceStart = toSec(subtractTime(currentTime, startTime));
      this.#currentSeconds = secondsSinceStart;
    }

    const datasetsRange = this.#datasetsBuilder.handlePlayerState(state);

    const blocks = state.progress.messageCache?.blocks;
    if (sourceChanged) {
      // The in-flight #dispatchBlocks loop aborts by comparing against #latestBlocks. When the
      // new source has not produced message-cache blocks yet, the stale reference would keep
      // that predicate false and let old-source appends land after the new source's resets.
      this.#latestBlocks = undefined;
    }
    if (blocks && this.#datasetsBuilder.handleBlocks) {
      this.#latestBlocks = blocks;
      this.#queueBlocks(activeData.startTime, blocks);
    }

    if (sourceChanged || lastSeekTime !== this.#lastSeekTime) {
      this.#currentValuesEpoch++;
      this.#currentValuesByConfigIndex = [];
      this.#lastSeekTime = lastSeekTime;
      this.emit("currentValuesChanged", this.#currentValuesByConfigIndex);
    }

    this.#datasetRange = datasetsRange;
    this.#queueDispatchRender();
  }

  public handleConfig(
    config: Immutable<PlotConfig>,
    colorScheme: "light" | "dark",
    globalVariables: GlobalVariables,
  ): void {
    if (this.isDestroyed()) {
      return;
    }
    // A pending worker result belongs to the previous config-index mapping.
    this.#currentValuesEpoch++;
    this.#xAxisVal = config.xAxisVal;
    this.#isTimeseriesPlot =
      config.xAxisVal === "timestamp" || config.xAxisVal === "partialTimestamp";
    if (!this.#isTimeseriesPlot) {
      this.#currentSeconds = undefined;
    }
    this.#followRange = config.followingViewWidth;

    const nextHasSecondaryYAxis = hasActiveSecondaryYAxis(config.paths);
    const nextAspectRatioMode = resolvePlotAspectRatioMode(config);
    const secondaryYAxisChanged = this.#hasSecondaryYAxis !== nextHasSecondaryYAxis;
    const aspectRatioModeChanged = this.#aspectRatioMode !== nextAspectRatioMode;
    this.#hasSecondaryYAxis = nextHasSecondaryYAxis;
    this.#aspectRatioMode = nextAspectRatioMode;

    const newConfigBounds = {
      x: {
        max: config.maxXValue,
        min: config.minXValue,
      },
      y: {
        max: parseOptionalBound(config.maxYValue),
        min: parseOptionalBound(config.minYValue),
      },
      y1: {
        max: parseOptionalBound(config.maxY1Value),
        min: parseOptionalBound(config.minY1Value),
      },
    };
    const configYBoundsChanged =
      this.#configBounds.y.min !== newConfigBounds.y.min ||
      this.#configBounds.y.max !== newConfigBounds.y.max;
    const configY1BoundsChanged =
      this.#configBounds.y1.min !== newConfigBounds.y1.min ||
      this.#configBounds.y1.max !== newConfigBounds.y1.max;
    this.#configBounds = newConfigBounds;

    const referenceLines = filterMap(config.paths, (path, idx) => {
      if (!path.enabled || !isReferenceLinePlotPathType(path)) {
        return;
      }

      const value = +path.value;
      if (isNaN(value)) {
        return;
      }

      return {
        color: getLineColor(path.color, idx),
        value,
        yAxisID: resolvePlotPathYAxisID(path),
      };
    });

    this.#updateAction.showXAxisLabels = config.showXAxisLabels;
    this.#updateAction.showYAxisLabels = config.showYAxisLabels;
    this.#updateAction.hasSecondaryYAxis = nextHasSecondaryYAxis;
    this.#updateAction.showY1AxisLabels = resolveShowY1AxisLabels(config);
    this.#updateAction.aspectRatioMode = nextAspectRatioMode;
    this.#updateAction.referenceLines = referenceLines;

    if (configYBoundsChanged) {
      // Config changes to yBounds always takes precedence over user interaction changes like pan/zoom
      this.#interactionBounds = omitInteractionAxis(this.#interactionBounds, "y");
      this.#updateAction.yBounds = this.#configBounds.y;
    } else if (aspectRatioModeChanged) {
      this.#updateAction.yBounds = this.#interactionBounds?.y ?? this.#configBounds.y;
    }

    if (configY1BoundsChanged) {
      this.#interactionBounds = omitInteractionAxis(this.#interactionBounds, "y1");
      if (nextHasSecondaryYAxis) {
        this.#updateAction.y1Bounds = this.#configBounds.y1;
      }
    } else if (!nextHasSecondaryYAxis) {
      this.#interactionBounds = omitInteractionAxis(this.#interactionBounds, "y1");
    } else if (secondaryYAxisChanged) {
      this.#updateAction.y1Bounds = this.#interactionBounds?.y1 ?? this.#configBounds.y1;
    }

    const newCurrentValuesByConfigIndex: unknown[] = [];
    this.#series = filterMap(config.paths, (path, idx): Immutable<SeriesItem> | undefined => {
      if (isReferenceLinePlotPathType(path)) {
        return;
      }

      const parsed = parseMessagePath(path.value);
      if (!parsed) {
        return;
      }

      const filledParsed = fillInGlobalVariablesInPath(parsed, globalVariables);

      // When global variables change the path.value is still the original value with the variable
      // names But we need to consider this as a new series (new block cursor) so we compute new
      // values when variables cause the resolved path value to update.
      //
      // We also want to re-compute values when the timestamp method changes. So we use a _key_ that
      // is the filled path and the timestamp method. If either change, we consider this a new
      // series.
      //
      // This key lets us treat series with the same name but different timestamp methods as distinct
      // using a key instead of the path index lets us preserve loaded data when a path is removed
      const key = `${path.timestampMethod}:${stringifyMessagePath(
        filledParsed,
      )}` as SeriesConfigKey;

      // Keep current values for paths that match existing ones
      const existingSeries = this.#series.find((series) => series.key === key);
      if (existingSeries != undefined) {
        newCurrentValuesByConfigIndex[idx] =
          this.#currentValuesByConfigIndex[existingSeries.configIndex];
      }

      const color = getLineColor(path.color, idx);
      return {
        key,
        configIndex: idx,
        messagePath: path.value,
        parsed: filledParsed,
        color,
        contrastColor: getContrastColor(colorScheme, color),
        lineSize: path.lineSize ?? 1.0,
        timestampMethod: path.timestampMethod,
        showLine: path.showLine ?? true,
        enabled: path.enabled,
        interpolation: resolvePlotInterpolation(path, config.xAxisVal),
        yAxisID: resolvePlotPathYAxisID(path),
      };
    });

    this.#datasetsBuilder.setSeries(this.#series);

    this.#currentValuesByConfigIndex = newCurrentValuesByConfigIndex;
    this.emit("currentValuesChanged", this.#currentValuesByConfigIndex);

    this.#queueDispatchRender();
  }

  public setGlobalBounds(bounds: Immutable<Bounds1D> | undefined): void {
    this.#globalBounds = bounds;
    this.#pendingEmitTimeseriesBounds = false;
    if (bounds == undefined) {
      // This happens when "reset view" is clicked in a different panel or otherwise cleared the global bounds
      this.#interactionBounds = undefined;
      this.#shouldResetY = true;
      this.#shouldResetY1 = true;
    } else if (this.#interactionBounds?.x != undefined) {
      this.#interactionBounds = omitInteractionAxis(this.#interactionBounds, "x");
    }
    this.#queueDispatchRender();
  }

  /**
   * Set or clear the synced time-window highlight bounds (seconds since `startTime`) for XY
   * accumulated plots. Updates per-point highlight masks without altering XY axis scales.
   */
  public setSyncedTimeBounds(bounds: Immutable<Bounds1D> | undefined): void {
    if (this.isDestroyed()) {
      return;
    }
    const prev = this.#syncedTimeBounds;
    if (prev?.min === bounds?.min && prev?.max === bounds?.max) {
      return;
    }
    this.#syncedTimeBounds = bounds ? { min: bounds.min, max: bounds.max } : undefined;
    this.#queueDispatchDatasets();
  }

  public setZoomMode(mode: ZoomMode): void {
    this.#updateAction.zoomMode = mode;
    this.#queueDispatchRender();
  }

  /** Highlight a single series on the rendered chart without rebuilding datasets. */
  public setHighlightedSeriesIndex(index: number | undefined): void {
    if (this.isDestroyed() || this.#highlightedSeriesIndex === index) {
      return;
    }
    this.#highlightedSeriesIndex = index;
    this.#queueDispatchHighlight();
  }

  /**
   * Look up the latest sample at or before `x` (seconds since start) for each enabled series.
   */
  public async getLatchedValuesAtX(x: number): Promise<readonly LatchedSeriesValue[]> {
    if (this.isDestroyed() || !this.#datasetsBuilder.getLatchedValuesAtX) {
      return [];
    }
    return await this.#datasetsBuilder.getLatchedValuesAtX(x);
  }

  /**
   * Apply explicit interaction bounds (for example from drag box zoom) on one or more axes.
   */
  public setInteractionBounds(bounds: Immutable<PlotInteractionBounds>): void {
    if (bounds.x == undefined && bounds.y == undefined && bounds.y1 == undefined) {
      return;
    }

    const nextBounds: PlotInteractionBounds = {
      ...this.#interactionBounds,
    };
    if (bounds.x != undefined) {
      nextBounds.x = { min: bounds.x.min, max: bounds.x.max };
      this.#pendingEmitTimeseriesBounds = true;
    }
    if (bounds.y != undefined) {
      nextBounds.y = { min: bounds.y.min, max: bounds.y.max };
      this.#updateAction.yBounds = nextBounds.y;
      this.#shouldResetY = false;
    }
    if (bounds.y1 != undefined && this.#hasSecondaryYAxis) {
      nextBounds.y1 = { min: bounds.y1.min, max: bounds.y1.max };
      this.#updateAction.y1Bounds = nextBounds.y1;
      this.#shouldResetY1 = false;
    }

    this.#interactionBounds = nextBounds;
    this.#queueDispatchRender();
  }

  public resetBounds(): void {
    this.#interactionBounds = undefined;
    this.#globalBounds = undefined;
    this.#pendingEmitTimeseriesBounds = false;
    this.#shouldResetY = true;
    this.#shouldResetY1 = true;
    this.#queueDispatchRender();
  }

  public setSize(size: { width: number; height: number }): void {
    this.#viewport.size = size;
    this.#updateAction.size = size;
    this.#queueDispatchRender();
  }

  public addInteractionEvent(ev: InteractionEvent): void {
    if (!this.#updateAction.interactionEvents) {
      this.#updateAction.interactionEvents = [];
    }
    this.#updateAction.interactionEvents.push(ev);
    this.#queueDispatchRender();
  }

  /** Schedules a viewport refresh after a backpressured range batch reaches the Dataset worker. */
  public handleRangeDataUpdated(datasetRange?: Immutable<Bounds1D>): void {
    if (!this.isDestroyed()) {
      if (datasetRange != undefined) {
        this.#datasetRange = datasetRange;
        this.#queueDispatchRender();
      }
      this.#queueDispatchDatasets();
    }
  }

  /** Return the latest rendered scales and chart area, if available. */
  public getLatestScales(): Immutable<ChartScales> | undefined {
    return this.#latestScales;
  }

  /** Get the plot x value at the canvas pixel x location */
  public getXValueAtPixel(pixelX: number): number {
    return pixelToXValue(this.#latestScales?.x, pixelX) ?? -1;
  }

  /** Convert a canvas pixel coordinate to plot data coordinates. */
  public getValueAtPixel(
    pixel: Immutable<ChartPoint>,
    options?: { yAxisID?: PlotYAxisID },
  ): ChartPoint | undefined {
    const x = pixelToXValue(this.#latestScales?.x, pixel.x);
    const yScale =
      options?.yAxisID === "y1"
        ? (this.#latestScales?.y1 ?? this.#latestScales?.y)
        : this.#latestScales?.y;
    const y = pixelToYValue(yScale, pixel.y);
    if (x == undefined || y == undefined) {
      return undefined;
    }
    return { x, y };
  }

  /** Convert a plot data coordinate to canvas pixel coordinates. */
  public getPixelForValue(
    value: Immutable<ChartPoint>,
    options?: { yAxisID?: PlotYAxisID },
  ): ChartPoint | undefined {
    const x = xValueToPixel(this.#latestScales?.x, value.x);
    const yScale =
      options?.yAxisID === "y1"
        ? (this.#latestScales?.y1 ?? this.#latestScales?.y)
        : this.#latestScales?.y;
    const y = yValueToPixel(yScale, value.y);
    if (x == undefined || y == undefined) {
      return undefined;
    }
    return { x, y };
  }

  /** Get the entire data for all series */
  public async getCsvData(): Promise<CsvDataset[]> {
    if (this.isDestroyed()) {
      return [];
    }
    return await this.#datasetsBuilder.getCsvData();
  }

  /** Visit bounded CSV data without retaining a full export on the main thread. */
  public async forEachCsvDataChunk(
    callback: CsvDataChunkCallback,
    maxDatums = MAX_CSV_DATUMS_PER_CHUNK,
  ): Promise<boolean> {
    if (this.isDestroyed()) {
      return false;
    }
    const guardedCallback: CsvDataChunkCallback = async (datasets) =>
      this.isDestroyed() ? false : await callback(datasets);
    return await this.#datasetsBuilder.forEachCsvDataChunk(guardedCallback, maxDatums);
  }

  /**
   * Return true if the plot viewport has deviated from the config or dataset bounds and can reset
   */
  async #canReset(): Promise<boolean> {
    if (
      this.#interactionBounds?.x != undefined ||
      this.#interactionBounds?.y != undefined ||
      this.#interactionBounds?.y1 != undefined
    ) {
      return true;
    }

    if (this.#globalBounds) {
      const resetBounds = await this.#getXResetBounds();
      return (
        this.#globalBounds.min !== resetBounds.min || this.#globalBounds.max !== resetBounds.max
      );
    }

    return false;
  }

  /**
   * Get the xBounds if we cleared the interaction and global bounds (i.e) reset
   * back to the config or dataset bounds
   */
  async #getXResetBounds(): Promise<Partial<Bounds1D>> {
    if (
      this.#datasetsBuilder instanceof TimestampDatasetsBuilder &&
      this.#xAxisVal === "partialTimestamp"
    ) {
      const fullRange = await this.#datasetsBuilder.getXRange();
      if (fullRange) {
        const { min, max } = fullRange;

        if (max - min > 0) {
          return {
            min:
              this.#followRange != undefined &&
              this.#followRange > 0 &&
              this.#currentSeconds != undefined
                ? this.#currentSeconds - this.#followRange
                : min,
            max: this.#currentSeconds ?? max,
          };
        }
      }
    }

    const currentSecondsIfFollowMode =
      this.#isTimeseriesPlot && this.#followRange != undefined && this.#currentSeconds != undefined
        ? this.#currentSeconds
        : undefined;
    const xMax = currentSecondsIfFollowMode ?? this.#configBounds.x.max ?? this.#datasetRange?.max;

    const xMinIfFollowMode =
      this.#isTimeseriesPlot && this.#followRange != undefined && xMax != undefined
        ? xMax - this.#followRange
        : undefined;
    const xMin = xMinIfFollowMode ?? this.#configBounds.x.min ?? this.#datasetRange?.min;

    return { min: xMin, max: xMax };
  }

  async #getXBounds(): Promise<Partial<Bounds1D>> {
    // Interaction, synced global bounds override the config and data source bounds in precedence
    const resetBounds = this.#getXResetBounds();
    return {
      min: this.#interactionBounds?.x?.min ?? this.#globalBounds?.min ?? (await resetBounds).min,
      max: this.#interactionBounds?.x?.max ?? this.#globalBounds?.max ?? (await resetBounds).max,
    };
  }

  async #dispatchRender(): Promise<void> {
    if (this.isDestroyed()) {
      return;
    }
    this.#updateAction.xBounds = await this.#getXBounds();

    if (this.#shouldResetY) {
      const yMin = this.#interactionBounds?.y?.min ?? this.#configBounds.y.min;
      const yMax = this.#interactionBounds?.y?.max ?? this.#configBounds.y.max;
      this.#updateAction.yBounds = { min: yMin, max: yMax };
      this.#shouldResetY = false;
    }

    if (this.#shouldResetY1) {
      if (this.#hasSecondaryYAxis) {
        const y1Min = this.#interactionBounds?.y1?.min ?? this.#configBounds.y1.min;
        const y1Max = this.#interactionBounds?.y1?.max ?? this.#configBounds.y1.max;
        this.#updateAction.y1Bounds = { min: y1Min, max: y1Max };
      }
      this.#shouldResetY1 = false;
    }

    const interactionEvents = this.#updateAction.interactionEvents;
    const haveInteractionEvents = (interactionEvents?.length ?? 0) > 0;
    const shouldEmitProgrammaticXBounds = this.#pendingEmitTimeseriesBounds;
    this.#pendingEmitTimeseriesBounds = false;
    const previousScales = this.#latestScales;

    const action = this.#updateAction;
    this.#updateAction = {
      type: "update",
    };

    const scales = await this.#renderer.update(action);
    if (this.isDestroyed()) {
      return;
    }

    if (scales) {
      this.#latestScales = scales;
      this.emit("xScaleChanged", scales.x);
      this.emit("scalesChanged", scales);
    }

    let xBoundsChangedByInteraction = false;
    if (haveInteractionEvents && scales) {
      const allNoXWheels =
        interactionEvents?.every(
          (event) =>
            event.type === "wheel" &&
            event.lockAspectRatio !== true &&
            !(this.#aspectRatioMode === "equal" && event.yAxisTarget !== "y1") &&
            (event.zoomMode === "y" || event.yAxisTarget === "y1"),
        ) ?? false;
      const allNoPrimaryYWheels =
        interactionEvents?.every(
          (event) =>
            event.type === "wheel" &&
            event.lockAspectRatio !== true &&
            !(this.#aspectRatioMode === "equal" && event.yAxisTarget !== "y1") &&
            (event.zoomMode === "x" || event.yAxisTarget === "y1"),
        ) ?? false;
      const allNoSecondaryYWheels =
        interactionEvents?.every(
          (event) =>
            event.type === "wheel" &&
            (event.zoomMode === "x" || event.yAxisTarget === "y" || event.yAxisTarget === "none"),
        ) ?? false;

      const xChanged =
        !allNoXWheels &&
        (previousScales?.x.min !== scales.x.min || previousScales.x.max !== scales.x.max);
      const yChanged =
        !allNoPrimaryYWheels &&
        (previousScales?.y.min !== scales.y.min || previousScales.y.max !== scales.y.max);
      const y1Changed =
        scales.y1 != undefined &&
        !allNoSecondaryYWheels &&
        (previousScales?.y1?.min !== scales.y1.min || previousScales.y1.max !== scales.y1.max);
      const lockEqualAxes =
        this.#aspectRatioMode === "equal" &&
        (xChanged || yChanged) &&
        !allNoXWheels &&
        !allNoPrimaryYWheels;
      const shouldLockX = xChanged || lockEqualAxes;
      const shouldLockY = yChanged || lockEqualAxes;

      if (shouldLockX || shouldLockY || y1Changed) {
        this.#interactionBounds = {
          ...this.#interactionBounds,
          ...(shouldLockX ? { x: { min: scales.x.min, max: scales.x.max } } : undefined),
          ...(shouldLockY ? { y: { min: scales.y.min, max: scales.y.max } } : undefined),
          ...(y1Changed && scales.y1 != undefined
            ? { y1: { min: scales.y1.min, max: scales.y1.max } }
            : undefined),
        };
      }
      xBoundsChangedByInteraction = xChanged;
    }

    if (xBoundsChangedByInteraction && scales) {
      this.emit("timeseriesBounds", { min: scales.x.min, max: scales.x.max });
    } else if (shouldEmitProgrammaticXBounds) {
      const nextX = scales?.x ?? this.#interactionBounds?.x;
      if (nextX) {
        this.emit("timeseriesBounds", { min: nextX.min, max: nextX.max });
      }
    }

    this.emit("viewportChange", await this.#canReset());
    this.#queueDispatchDatasets();
  }

  async #dispatchHighlight(): Promise<void> {
    if (this.isDestroyed()) {
      return;
    }
    await this.#renderer.update({
      type: "update",
      highlightedSeries: { configIndex: this.#highlightedSeriesIndex },
    });
  }

  async #dispatchDatasets(): Promise<void> {
    if (this.isDestroyed()) {
      return;
    }
    const requestedX = await this.#getXBounds();
    const equalXY = this.#xAxisVal === "custom" && this.#aspectRatioMode === "equal";
    const renderedX = equalXY ? this.#latestScales?.x : undefined;
    // Equal aspect can reveal more history than the configured or dragged interval.
    // Keep an unbounded edge open so an empty chart cannot clip its first batch of data.
    const queryX =
      renderedX == undefined
        ? requestedX
        : {
            min: requestedX.min == undefined ? undefined : Math.min(requestedX.min, renderedX.min),
            max: requestedX.max == undefined ? undefined : Math.max(requestedX.max, renderedX.max),
          };
    this.#viewport.bounds.x = queryX;
    this.#viewport.bounds.y = this.#interactionBounds?.y ?? this.#configBounds.y;
    this.#viewport.bounds.y1 = this.#hasSecondaryYAxis
      ? (this.#interactionBounds?.y1 ?? this.#configBounds.y1)
      : undefined;
    this.#viewport.timeHighlightWindow =
      this.#xAxisVal === "custom" &&
      this.#syncedTimeBounds != undefined &&
      this.#startTime != undefined
        ? {
            startTime: this.#startTime,
            bounds: this.#syncedTimeBounds,
          }
        : undefined;
    this.#viewport.following =
      this.#isTimeseriesPlot &&
      this.#followRange != undefined &&
      Number.isFinite(this.#followRange) &&
      this.#followRange > 0 &&
      this.#currentSeconds != undefined &&
      Number.isFinite(this.#currentSeconds) &&
      this.#interactionBounds?.x == undefined &&
      this.#globalBounds == undefined;
    this.#viewport.interactive =
      this.#interactionBounds?.x != undefined || this.#globalBounds != undefined;

    const currentValuesEpoch = this.#currentValuesEpoch;
    const currentValuesAt = this.#currentTime;
    const result = await this.#datasetsBuilder.getViewportDatasets(this.#viewport, currentValuesAt);
    if (this.isDestroyed()) {
      return;
    }
    if (
      result.currentValuesByConfigIndex != undefined &&
      currentValuesAt != undefined &&
      currentValuesEpoch === this.#currentValuesEpoch
    ) {
      this.#currentValuesByConfigIndex = Array.from(result.currentValuesByConfigIndex);
      this.emit("currentValuesChanged", this.#currentValuesByConfigIndex);
    }
    if (
      result.datasetRange != undefined &&
      (this.#datasetRange?.min !== result.datasetRange.min ||
        this.#datasetRange.max !== result.datasetRange.max)
    ) {
      this.#datasetRange = result.datasetRange;
      // A worker may evict an old extreme while serving the final silent batch. Refresh the scale
      // from its authoritative range without requiring another Player update.
      this.#queueDispatchRender();
    }
    const scales = await this.#renderer.updateDatasets(
      // Use Array.from to fill in any `undefined` entries with an empty dataset (`map` would not
      // work for sparse arrays)
      Array.from(result.datasetsByConfigIndex, replaceUndefinedWithEmptyDataset),
    );
    if (this.isDestroyed()) {
      return;
    }
    if (scales) {
      this.#latestScales = scales;
    }
    // Auto-ranging Y after new data arrives can widen X again, even while paused.
    if (
      equalXY &&
      scales &&
      ((queryX.min != undefined && scales.x.min < queryX.min) ||
        (queryX.max != undefined && scales.x.max > queryX.max))
    ) {
      this.#queueDispatchDatasets();
    }
    this.emit("xScaleChanged", scales?.x);
    this.emit("scalesChanged", scales);
    this.emit("pathsWithMismatchedDataLengthsChanged", [...result.pathsWithMismatchedDataLengths]);
  }

  async #dispatchBlocks(
    startTime: Immutable<Time>,
    blocks: Immutable<(MessageBlock | undefined)[]>,
  ): Promise<void> {
    if (!this.#datasetsBuilder.handleBlocks) {
      return;
    }

    await this.#datasetsBuilder.handleBlocks(startTime, blocks, async () => {
      this.#queueDispatchDatasets();
      // When blocks are fully loaded and a user splits the panel, we are able to process all of the
      // blocks synchronously. However this creates a poor UX experience for large datasets by
      // showing nothing on the plot for many seconds while the postMessage prepares a massive send.
      // This send also hangs the main thread.
      //
      // Instead of doing this all synchronously and stalling main thread, we artificially break up
      // block loading to periodically dispatch the loaded data and render it. This avoids stalling
      // the main thread and provides visual feedabck to the user that data is loading on the plot.
      //
      // await Promise.resolve() does not work as it does not yield enough to the main thread to
      // dispatch and render.
      await delay(0);

      // Bail processing if the coordinator has been destroyed or if our input blocks have changed
      // This lets us start processing new input blocks instead of continuing to work on stale
      // blocks.
      return this.isDestroyed() || this.#latestBlocks !== blocks;
    });
  }
}
