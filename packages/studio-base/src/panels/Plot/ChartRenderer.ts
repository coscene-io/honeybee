// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  Chart,
  ChartDataset,
  ChartOptions,
  Color,
  ScriptableContext,
  ScriptableLineSegmentContext,
  Ticks,
} from "chart.js";
import { AnnotationOptions } from "chartjs-plugin-annotation";
import EventEmitter from "eventemitter3";

import { Zoom as ZoomPlugin } from "@foxglove/chartjs-plugin-zoom";
import { unwrap } from "@foxglove/den/monads";
import { Immutable } from "@foxglove/studio";
import type { ScatterPoint } from "@foxglove/studio-base/components/Chart/types";
import { Bounds1D } from "@foxglove/studio-base/types/Bounds";
import { maybeCast } from "@foxglove/studio-base/util/maybeCast";

import { PackedDatasetData, unpackPackedDatasetData } from "./PackedDataset";
import type { PlotAspectRatioMode, PlotYAxisID } from "./config";
import { OriginalValue } from "./datum";
import {
  computeEqualAspectBounds,
  computeEqualAspectPanBounds,
  computeEqualAspectWheelZoomBounds,
  computeScaleWheelZoomBounds,
  pixelToXValue,
  pixelToYValue,
  resolveWheelZoomFactor,
  WheelZoomYAxisTarget,
} from "./plotInteraction";

// Define fontMonospace locally to avoid importing @foxglove/theme which includes React dependencies
// that cannot be loaded in a Worker context
const fontMonospace = "'IBM Plex Mono'";

export type ZoomMode = "x" | "y" | "xy";

export type Scale = {
  min: number;
  max: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
};

export type ChartArea = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};

export type ChartScales = {
  x: Scale;
  y: Scale;
  /** Secondary (right) Y-axis scale when dual Y-axis is active. */
  y1?: Scale;
  chartArea: ChartArea;
};

type BaseInteractionEvent = {
  cancelable: boolean;
  deltaY: number;
  deltaX: number;

  boundingClientRect: DOMRect;
};

type MouseBase = BaseInteractionEvent & {
  clientX: number;
  clientY: number;
};

type WheelInteractionEvent = {
  type: "wheel";
  zoomMode?: ZoomMode;
  /** Target Y-axis scale(s) for wheel zoom (`"none" | "y" | "y1" | "both"`). */
  yAxisTarget?: WheelZoomYAxisTarget;
  /** When true, zoom X and primary Y uniformly around the cursor preserving 1:1 ratio. */
  lockAspectRatio?: boolean;
} & BaseInteractionEvent &
  MouseBase;
type PanStartInteractionEvent = { type: "panstart" } & BaseInteractionEvent & {
    center: { x: number; y: number };
  };
type PanMoveInteractionEvent = { type: "panmove" } & BaseInteractionEvent;
type PanEndInteractionEvent = { type: "panend" } & BaseInteractionEvent;

export type InteractionEvent =
  | WheelInteractionEvent
  | PanStartInteractionEvent
  | PanMoveInteractionEvent
  | PanEndInteractionEvent;

export type Datum = ScatterPoint & { value?: OriginalValue; inWindow?: boolean };
export type Dataset = ChartDataset<"scatter", Datum[]> & {
  /** Exact-sized transferable representation used by timestamp datasets. */
  packedData?: PackedDatasetData;
};

type ChartType = Chart<"scatter", Datum[]>;

export type HoverElement = {
  data: Datum;
  configIndex: number;
  /** Euclidean pixel distance from the queried cursor coordinate to this element. */
  distancePx?: number;
  /** Y-axis scale this hit dataset belongs to. */
  yAxisID?: PlotYAxisID;
};

export type Size = { width: number; height: number };

export type UpdateAction = {
  type: "update";
  size?: { width: number; height: number };
  showXAxisLabels?: boolean;
  showYAxisLabels?: boolean;
  /** Whether the secondary (right) Y-axis scale (`y1`) should be enabled on the chart. */
  hasSecondaryYAxis?: boolean;
  showY1AxisLabels?: boolean;
  xBounds?: Partial<Bounds1D>;
  yBounds?: Partial<Bounds1D>;
  y1Bounds?: Partial<Bounds1D>;
  zoomMode?: ZoomMode;
  /** XY aspect ratio lock mode (`"independent"` or `"equal"`). */
  aspectRatioMode?: PlotAspectRatioMode;
  referenceLines?: { color: string; value: number; yAxisID?: PlotYAxisID }[];
  interactionEvents?: InteractionEvent[];
  /** Series config index to highlight on canvas, or `{ configIndex: undefined }` to clear. */
  highlightedSeries?: { configIndex: number | undefined };
};

type DatasetBaseStyle = {
  borderWidth: ChartDataset<"scatter", Datum[]>["borderWidth"];
  pointRadius: ChartDataset<"scatter", Datum[]>["pointRadius"];
  borderColor: ChartDataset<"scatter", Datum[]>["borderColor"];
  pointBackgroundColor: ChartDataset<"scatter", Datum[]>["pointBackgroundColor"];
  pointBorderColor: ChartDataset<"scatter", Datum[]>["pointBorderColor"];
  segment: ChartDataset<"scatter", Datum[]>["segment"];
  order: ChartDataset<"scatter", Datum[]>["order"];
  inWindowMask: Uint8Array | undefined;
};

const DIMMED_SERIES_ALPHA = 0.25;
const OUT_OF_WINDOW_ALPHA = 0.2;
const HIGHLIGHT_BORDER_WIDTH_BOOST = 1.5;
const HIGHLIGHT_POINT_RADIUS_BOOST = 1.5;

function dimColor(color: unknown, alphaFactor: number): unknown {
  if (typeof color !== "string") {
    return color;
  }
  const trimmed = color.trim();
  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return `rgba(${r}, ${g}, ${b}, ${alphaFactor})`;
      }
    } else if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b) && !Number.isNaN(a)) {
        return `rgba(${r}, ${g}, ${b}, ${+(a * alphaFactor).toFixed(3)})`;
      }
    }
    return color;
  }

  const rgbMatch =
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(trimmed);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    const a = rgbMatch[4] != undefined ? Number(rgbMatch[4]) : 1;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
      return `rgba(${r}, ${g}, ${b}, ${+(a * alphaFactor).toFixed(3)})`;
    }
  }
  return color;
}

const fixedNumberFormat = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function addEventListener(emitter: EventEmitter) {
  return (eventName: string, fn?: () => void) => {
    const existing = emitter.listeners(eventName);
    if (!fn || existing.includes(fn)) {
      return;
    }

    emitter.on(eventName, fn);
  };
}

function removeEventListener(emitter: EventEmitter) {
  return (eventName: string, fn?: () => void) => {
    if (fn) {
      emitter.off(eventName, fn);
    }
  };
}

// allows us to override the chart.ctx instance field which zoom plugin uses for adding event listeners
type MutableContext<T> = Omit<Chart, "ctx"> & { ctx: T };

type PanEvent = {
  deltaX: number;
  deltaY: number;
};

type PanStartEvent = PanEvent & {
  center: { x: number; y: number };
  target: {
    getBoundingClientRect(): DOMRect;
  };
};

type ZoomableChart = Chart & {
  $zoom: {
    _options?: {
      zoom?: {
        mode?: ZoomMode;
      };
    };
    panStartHandler(event: PanStartEvent): void;
    panHandler(event: PanEvent): void;
    panEndHandler(): void;
  };
};

export class ChartRenderer {
  #chartInstance: ChartType;
  #fakeNodeEvents = new EventEmitter();
  #fakeDocumentEvents = new EventEmitter();
  #gridColor: string;
  #tickColor: string;
  #zoomMode: ZoomMode = "x";
  #hasSecondaryYAxis = false;
  #showY1AxisLabels = true;
  #aspectRatioMode: PlotAspectRatioMode = "independent";
  #requestedXBounds: Partial<Bounds1D> = {};
  #requestedYBounds: Partial<Bounds1D> = {};
  #equalPanState?: { lastDeltaX: number; lastDeltaY: number };
  #referenceLines: Immutable<{ color: string; value: number; yAxisID?: PlotYAxisID }[]> = [];
  #highlightedConfigIndex: number | undefined;
  #datasetBaseStyles: DatasetBaseStyle[] = [];

  public constructor(args: {
    canvas: OffscreenCanvas;
    devicePixelRatio: number;
    gridColor: string;
    tickColor: string;
  }) {
    this.#gridColor = args.gridColor;
    this.#tickColor = args.tickColor;
    const fakeNode = {
      addEventListener: addEventListener(this.#fakeNodeEvents),
      removeEventListener: removeEventListener(this.#fakeNodeEvents),
      ownerDocument: {
        addEventListener: addEventListener(this.#fakeDocumentEvents),
        removeEventListener: removeEventListener(this.#fakeDocumentEvents),
      },
    };

    const origZoomStart = ZoomPlugin.start?.bind(ZoomPlugin);
    ZoomPlugin.start = (chartInstance: MutableContext<unknown>, startArgs, pluginOptions) => {
      // swap the canvas with our fake dom node canvas to support zoom plugin addEventListener
      const ctx = chartInstance.ctx;
      chartInstance.ctx = {
        canvas: fakeNode,
      };
      const res = origZoomStart?.(chartInstance as Chart, startArgs, pluginOptions);
      chartInstance.ctx = ctx;
      return res;
    };

    const fullOptions: ChartOptions<"scatter"> = {
      maintainAspectRatio: false,
      animation: false,
      // Disable splines, they seem to cause weird rendering artifacts:
      elements: { line: { tension: 0 } },
      interaction: {
        intersect: false,
        mode: "x",
      },
      devicePixelRatio: args.devicePixelRatio,
      font: { family: fontMonospace, size: 10 },
      // we force responsive off since we manually trigger width/height updates on the chart
      // responsive mode does not work properly with offscreen canvases and retina device pixel ratios
      // it results in a run-away canvas that keeps doubling in size!
      responsive: false,
      scales: {
        x: {
          type: "linear",
          display: true,
          grid: { color: args.gridColor },
          ticks: {
            font: {
              family: fontMonospace,
              size: 10,
            },
            color: args.tickColor,
            maxRotation: 0,
          },
        },
        y: {
          type: "linear",
          display: true,
          grid: { color: args.gridColor },
          ticks: {
            font: {
              family: fontMonospace,
              size: 10,
            },
            color: args.tickColor,
            padding: 0,
            precision: 3,
          },
        },
      },
      plugins: {
        decimation: {
          enabled: false,
        },
        tooltip: {
          enabled: false, // Disable native tooltips since we use custom ones.
        },
        zoom: {
          zoom: {
            enabled: true,
            mode: "x",
            sensitivity: 3,
            speed: 0.1,
          },
          pan: {
            mode: "xy",
            enabled: true,
            speed: 20,
            threshold: 10,
          },
        },
      },
    };

    // ChartJS supports offscreen canvas however the type definitions do not so we need to cast and
    // fool the constructor.
    //
    // https://www.chartjs.org/docs/latest/general/performance.html#parallel-rendering-with-web-workers-chromium-only
    const canvas = args.canvas as unknown as HTMLCanvasElement;
    const chartInstance = new Chart<"scatter", Datum[]>(canvas, {
      type: "scatter",
      data: {
        datasets: [],
      },
      options: fullOptions,
      plugins: [ZoomPlugin],
    });

    ZoomPlugin.start = origZoomStart;
    this.#chartInstance = chartInstance;
  }

  public update(action: Immutable<UpdateAction>): ChartScales | undefined {
    let layoutOrBoundsChanged = false;

    if (action.size) {
      this.#chartInstance.canvas.width = action.size.width;
      this.#chartInstance.canvas.height = action.size.height;
      this.#chartInstance.resize();
      layoutOrBoundsChanged = true;
    }

    let referenceLinesNeedSync = false;
    if (action.hasSecondaryYAxis != undefined) {
      const scales = this.#chartInstance.options.scales;
      if (this.#hasSecondaryYAxis !== action.hasSecondaryYAxis) {
        layoutOrBoundsChanged = true;
        referenceLinesNeedSync = true;
      }
      this.#hasSecondaryYAxis = action.hasSecondaryYAxis;
      if (scales) {
        if (this.#hasSecondaryYAxis) {
          this.#ensureY1ScaleOptions();
        } else {
          delete scales.y1;
        }
      }
    }

    if (action.showY1AxisLabels != undefined) {
      this.#showY1AxisLabels = action.showY1AxisLabels;
      const ticksOptions = this.#chartInstance.options.scales?.y1?.ticks;
      if (ticksOptions) {
        ticksOptions.display = action.showY1AxisLabels;
      }
    }

    const aspectRatioChanged =
      action.aspectRatioMode != undefined && action.aspectRatioMode !== this.#aspectRatioMode;
    if (action.aspectRatioMode != undefined) {
      this.#aspectRatioMode = action.aspectRatioMode;
      if (this.#aspectRatioMode === "independent") {
        this.#equalPanState = undefined;
      }
    }

    if (action.yBounds) {
      this.#requestedYBounds = {
        min: action.yBounds.min,
        max: action.yBounds.max,
      };
      const scaleOption = this.#chartInstance.options.scales?.y;
      if (scaleOption && scaleOption.min !== action.yBounds.min) {
        scaleOption.min = action.yBounds.min;
        layoutOrBoundsChanged = true;
      }
      if (scaleOption && scaleOption.max !== action.yBounds.max) {
        scaleOption.max = action.yBounds.max;
        layoutOrBoundsChanged = true;
      }
    } else if (aspectRatioChanged && this.#aspectRatioMode === "independent") {
      const scaleOption = this.#chartInstance.options.scales?.y;
      if (scaleOption) {
        scaleOption.min = this.#requestedYBounds.min;
        scaleOption.max = this.#requestedYBounds.max;
        layoutOrBoundsChanged = true;
      }
    }

    if (action.y1Bounds && this.#hasSecondaryYAxis) {
      const scaleOption = this.#chartInstance.options.scales?.y1;
      if (scaleOption && scaleOption.min !== action.y1Bounds.min) {
        scaleOption.min = action.y1Bounds.min;
        layoutOrBoundsChanged = true;
      }
      if (scaleOption && scaleOption.max !== action.y1Bounds.max) {
        scaleOption.max = action.y1Bounds.max;
        layoutOrBoundsChanged = true;
      }
    }

    if (action.xBounds) {
      this.#requestedXBounds = {
        min: action.xBounds.min,
        max: action.xBounds.max,
      };
      const scaleOption = this.#chartInstance.options.scales?.x;
      if (scaleOption && scaleOption.min !== action.xBounds.min) {
        scaleOption.min = action.xBounds.min;
        layoutOrBoundsChanged = true;
      }

      if (scaleOption && scaleOption.max !== action.xBounds.max) {
        scaleOption.max = action.xBounds.max;
        layoutOrBoundsChanged = true;
      }

      // Adjust the `ticks` of the chart options to ensure the first/last x labels remain a
      // constant width. See https://github.com/foxglove/studio/issues/2926
      if (scaleOption?.ticks) {
        scaleOption.ticks.callback = function (value, index, ticks) {
          // use a fixed formatter for the first/last ticks
          if (index === 0 || index === ticks.length - 1) {
            return fixedNumberFormat.format(value as number);
          }
          // otherwise use chart.js's default formatter
          return Ticks.formatters.numeric.apply(this, [value as number, index, ticks]);
        };
      }
    } else if (aspectRatioChanged && this.#aspectRatioMode === "independent") {
      const scaleOption = this.#chartInstance.options.scales?.x;
      if (scaleOption) {
        scaleOption.min = this.#requestedXBounds.min;
        scaleOption.max = this.#requestedXBounds.max;
        layoutOrBoundsChanged = true;
      }
    }

    if (action.showYAxisLabels != undefined) {
      const ticksOptions = this.#chartInstance.options.scales?.y?.ticks;
      if (ticksOptions) {
        ticksOptions.display = action.showYAxisLabels;
      }
    }

    if (action.showXAxisLabels != undefined) {
      const ticksOptions = this.#chartInstance.options.scales?.x?.ticks;
      if (ticksOptions) {
        ticksOptions.display = action.showXAxisLabels;
      }
    }

    if (action.zoomMode) {
      this.#zoomMode = action.zoomMode;
      this.#setPluginZoomMode(action.zoomMode);
    }

    if (action.referenceLines) {
      this.#referenceLines = action.referenceLines;
      referenceLinesNeedSync = true;
    }

    if (referenceLinesNeedSync) {
      const annotation = this.#chartInstance.options.plugins?.annotation;
      if (annotation) {
        const newAnnotations: AnnotationOptions[] = [];
        for (const config of this.#referenceLines) {
          if (config.yAxisID === "y1" && !this.#hasSecondaryYAxis) {
            continue;
          }
          newAnnotations.push({
            type: "line",
            display: true,
            drawTime: "beforeDatasetsDraw",
            scaleID: config.yAxisID === "y1" ? "y1" : "y",
            borderColor: config.color,
            borderDash: [5, 5],
            borderWidth: 1,
            value: config.value,
          });
        }
        annotation.annotations = newAnnotations;
      } else if (action.referenceLines) {
        return;
      }
    }

    if (action.highlightedSeries != undefined) {
      this.#highlightedConfigIndex = action.highlightedSeries.configIndex;
      this.#applyHighlightStyles();
    }

    if (action.interactionEvents && action.interactionEvents.length > 0) {
      if (layoutOrBoundsChanged || aspectRatioChanged) {
        if (this.#aspectRatioMode === "equal") {
          this.#renderWithEqualAspectRatio();
        } else {
          this.#chartInstance.update("none");
        }
      }

      const prevXScaleOption = this.#chartInstance.options.scales?.x;
      const prevYScaleOption = this.#chartInstance.options.scales?.y;
      const prevXMin = prevXScaleOption?.min;
      const prevXMax = prevXScaleOption?.max;
      const prevYMin = prevYScaleOption?.min;
      const prevYMax = prevYScaleOption?.max;

      for (const event of action.interactionEvents) {
        this.#applyInteractionEvent(event);
      }

      const nextXScaleOption = this.#chartInstance.options.scales?.x;
      const nextYScaleOption = this.#chartInstance.options.scales?.y;
      const xOptionChanged =
        nextXScaleOption != undefined &&
        (nextXScaleOption.min !== prevXMin || nextXScaleOption.max !== prevXMax);
      const yOptionChanged =
        nextYScaleOption != undefined &&
        (nextYScaleOption.min !== prevYMin || nextYScaleOption.max !== prevYMax);
      const lockOrthogonalEqualAxis =
        this.#aspectRatioMode === "equal" && (xOptionChanged || yOptionChanged);
      if (nextXScaleOption && (xOptionChanged || lockOrthogonalEqualAxis)) {
        this.#requestedXBounds = {
          min: typeof nextXScaleOption.min === "number" ? nextXScaleOption.min : undefined,
          max: typeof nextXScaleOption.max === "number" ? nextXScaleOption.max : undefined,
        };
      }
      if (nextYScaleOption && (yOptionChanged || lockOrthogonalEqualAxis)) {
        this.#requestedYBounds = {
          min: typeof nextYScaleOption.min === "number" ? nextYScaleOption.min : undefined,
          max: typeof nextYScaleOption.max === "number" ? nextYScaleOption.max : undefined,
        };
      }
    }

    // NOTE: "none" disables animations - this is important for chart performance because we update
    // the entire data set which does not preserve history for the chart animations
    if (this.#aspectRatioMode === "equal") {
      this.#renderWithEqualAspectRatio();
    } else {
      this.#chartInstance.update("none");
    }

    return this.#getScales();
  }

  public getElementsAtPixel(pixel: { x: number; y: number }): HoverElement[] {
    const x = pixel.x;
    const y = pixel.y;

    const ev = {
      native: true,
      x,
      y,
    };

    // ev is cast to any because the typings for getElementsAtEventForMode are wrong
    // ev is specified as a dom Event - but the implementation does not require it for the basic platform
    const elements = this.#chartInstance.getElementsAtEventForMode(
      ev as unknown as Event,
      this.#chartInstance.options.interaction?.mode ?? "intersect",
      this.#chartInstance.options.interaction ?? {},
      false,
    );

    const out: HoverElement[] = [];

    // sort elements by proximity to the cursor so the closer items are earlier in the list
    elements.sort((a, b) => {
      const dxA = pixel.x - a.element.x;
      const dyA = pixel.y - a.element.y;
      const dxB = pixel.x - b.element.x;
      const dyB = pixel.y - b.element.y;
      const distSquaredA = dxA * dxA + dyA * dyA;
      const distSquaredB = dxB * dxB + dyB * dyB;
      return distSquaredA - distSquaredB;
    });

    for (const element of elements) {
      const dataset = this.#chartInstance.data.datasets[element.datasetIndex];
      const data = dataset?.data[element.index];
      if (data == undefined || typeof data === "number") {
        continue;
      }

      const dx = pixel.x - element.element.x;
      const dy = pixel.y - element.element.y;
      out.push({
        data,
        configIndex: element.datasetIndex,
        distancePx: Math.hypot(dx, dy),
        yAxisID: dataset?.yAxisID === "y1" ? "y1" : "y",
      });
    }

    return out;
  }

  public updateDatasets(datasets: Dataset[]): ChartScales | undefined {
    const inWindowMasks: (Uint8Array | undefined)[] = [];
    const unpackedDatasets = datasets.map((dataset) => {
      if (!dataset.packedData) {
        const hasInlineMask =
          Array.isArray(dataset.data) &&
          dataset.data.some((datum) => typeof datum === "object" && datum.inWindow != undefined);
        inWindowMasks.push(
          hasInlineMask
            ? Uint8Array.from(dataset.data, (datum) =>
                typeof datum === "object" && datum.inWindow === false ? 0 : 1,
              )
            : undefined,
        );
        return { ...dataset };
      }
      const { packedData, ...chartDataset } = dataset;
      inWindowMasks.push(packedData.inWindow);
      return {
        ...chartDataset,
        data: unpackPackedDatasetData(packedData),
      };
    });

    this.#datasetBaseStyles = unpackedDatasets.map((dataset, idx) => ({
      borderWidth: dataset.borderWidth,
      pointRadius: dataset.pointRadius,
      borderColor: dataset.borderColor,
      pointBackgroundColor: dataset.pointBackgroundColor,
      pointBorderColor: dataset.pointBorderColor,
      segment: dataset.segment,
      order: dataset.order,
      inWindowMask: inWindowMasks[idx],
    }));

    if (this.#hasSecondaryYAxis) {
      this.#ensureY1ScaleOptions();
    } else if (this.#chartInstance.options.scales?.y1) {
      delete this.#chartInstance.options.scales.y1;
    }

    this.#chartInstance.data.datasets = unpackedDatasets;
    this.#applyHighlightStyles();

    // While the chartjs API doesn't indicate update should be called after resize, in practice
    // we've found that performing a resize after an update sometimes results in a blank chart.
    //
    // NOTE: "none" disables animations - this is important for chart performance because we update
    // the entire data set which does not preserve history for the chart animations
    if (this.#aspectRatioMode === "equal") {
      this.#renderWithEqualAspectRatio();
    } else {
      this.#chartInstance.update("none");
    }
    return this.#getScales();
  }

  #createY1ScaleOptions(): NonNullable<ChartOptions<"scatter">["scales"]>["y1"] {
    return {
      type: "linear",
      display: true,
      position: "right",
      grid: {
        drawOnChartArea: false,
        color: this.#gridColor,
      },
      ticks: {
        display: this.#showY1AxisLabels,
        font: {
          family: fontMonospace,
          size: 10,
        },
        color: this.#tickColor,
        padding: 0,
        precision: 3,
      },
    };
  }

  #ensureY1ScaleOptions(): void {
    const scales = this.#chartInstance.options.scales;
    if (!scales) {
      return;
    }
    const existing = scales.y1;
    const nextY1 = this.#createY1ScaleOptions();
    if (nextY1) {
      if (typeof existing?.min === "number") {
        nextY1.min = existing.min;
      }
      if (typeof existing?.max === "number") {
        nextY1.max = existing.max;
      }
    }
    scales.y1 = nextY1;
  }

  #setScaleBounds(scaleId: "x" | "y" | "y1", bounds: Partial<Bounds1D>): void {
    const scaleOption = this.#chartInstance.options.scales?.[scaleId];
    if (scaleOption) {
      scaleOption.min = bounds.min;
      scaleOption.max = bounds.max;
    }
  }

  #applyHighlightStyles(): void {
    const datasets = this.#chartInstance.data.datasets;
    const highlighted = this.#highlightedConfigIndex;
    const hasValidHighlight =
      highlighted != undefined &&
      highlighted >= 0 &&
      highlighted < datasets.length &&
      (datasets[highlighted]?.data.length ?? 0) > 0;

    for (let idx = 0; idx < datasets.length; idx++) {
      const dataset = datasets[idx];
      const base = this.#datasetBaseStyles[idx];
      if (!dataset || !base) {
        continue;
      }

      let seriesBorderColor: DatasetBaseStyle["borderColor"];
      let seriesPointBackgroundColor: DatasetBaseStyle["pointBackgroundColor"];
      let seriesPointBorderColor: DatasetBaseStyle["pointBorderColor"];

      if (!hasValidHighlight) {
        dataset.borderWidth = base.borderWidth;
        dataset.pointRadius = base.pointRadius;
        seriesBorderColor = base.borderColor;
        seriesPointBackgroundColor = base.pointBackgroundColor;
        seriesPointBorderColor = base.pointBorderColor;
        dataset.order = base.order;
      } else if (idx === highlighted) {
        dataset.borderWidth =
          typeof base.borderWidth === "number"
            ? base.borderWidth + HIGHLIGHT_BORDER_WIDTH_BOOST
            : base.borderWidth;
        dataset.pointRadius =
          typeof base.pointRadius === "number" && base.pointRadius > 0
            ? base.pointRadius + HIGHLIGHT_POINT_RADIUS_BOOST
            : base.pointRadius;
        seriesBorderColor = base.borderColor;
        seriesPointBackgroundColor = base.pointBackgroundColor;
        seriesPointBorderColor = base.pointBorderColor;
        dataset.order = -1;
      } else {
        dataset.borderWidth = base.borderWidth;
        dataset.pointRadius = base.pointRadius;
        seriesBorderColor = dimColor(
          base.borderColor,
          DIMMED_SERIES_ALPHA,
        ) as DatasetBaseStyle["borderColor"];
        seriesPointBackgroundColor = dimColor(
          base.pointBackgroundColor,
          DIMMED_SERIES_ALPHA,
        ) as DatasetBaseStyle["pointBackgroundColor"];
        seriesPointBorderColor = dimColor(
          base.pointBorderColor,
          DIMMED_SERIES_ALPHA,
        ) as DatasetBaseStyle["pointBorderColor"];
        dataset.order = base.order ?? 0;
      }

      const mask = base.inWindowMask;
      if (!mask) {
        dataset.borderColor = seriesBorderColor;
        dataset.pointBackgroundColor = seriesPointBackgroundColor;
        dataset.pointBorderColor = seriesPointBorderColor;
        dataset.segment = base.segment;
        continue;
      }

      const fadedBorderColor = dimColor(seriesBorderColor, OUT_OF_WINDOW_ALPHA) as Color;
      const fadedPointBackgroundColor = dimColor(
        seriesPointBackgroundColor,
        OUT_OF_WINDOW_ALPHA,
      ) as Color;
      const fadedPointBorderColor = dimColor(seriesPointBorderColor, OUT_OF_WINDOW_ALPHA) as Color;
      const activeBorderColor = seriesBorderColor as Color;
      const activePointBackgroundColor = seriesPointBackgroundColor as Color;
      const activePointBorderColor = seriesPointBorderColor as Color;

      dataset.borderColor = seriesBorderColor;
      const segmentBorderColor = (ctx: ScriptableLineSegmentContext) =>
        mask[ctx.p0DataIndex] !== 0 && mask[ctx.p1DataIndex] !== 0
          ? activeBorderColor
          : fadedBorderColor;
      dataset.segment =
        typeof base.segment === "object"
          ? {
              ...base.segment,
              borderColor: segmentBorderColor,
            }
          : {
              borderColor: segmentBorderColor,
            };
      dataset.pointBackgroundColor = (ctx: ScriptableContext<"line">) =>
        mask[ctx.dataIndex] !== 0 ? activePointBackgroundColor : fadedPointBackgroundColor;
      dataset.pointBorderColor = (ctx: ScriptableContext<"line">) =>
        mask[ctx.dataIndex] !== 0 ? activePointBorderColor : fadedPointBorderColor;
    }
  }

  #renderWithEqualAspectRatio(): void {
    if (!this.#chartInstance.options.scales?.x || !this.#chartInstance.options.scales.y) {
      this.#chartInstance.update("none");
      return;
    }

    // Start from the un-equalized requested bounds (auto-range, config, or user interaction) so
    // repeated resizes or dataset updates never compound prior aspect expansions.
    this.#setScaleBounds("x", this.#requestedXBounds);
    this.#setScaleBounds("y", this.#requestedYBounds);
    this.#chartInstance.update("none");

    const xScale = this.#chartInstance.scales.x;
    const yScale = this.#chartInstance.scales.y;
    const chartArea = this.#chartInstance.chartArea;
    if (!xScale || !yScale) {
      return;
    }

    const baseX: Bounds1D = { min: xScale.min, max: xScale.max };
    const baseY: Bounds1D = { min: yScale.min, max: yScale.max };
    let lastWidth = chartArea.right - chartArea.left;
    let lastHeight = chartArea.bottom - chartArea.top;
    const seenAreas = new Set<string>([`${lastWidth}x${lastHeight}`]);
    let previousState:
      { x: Bounds1D; y: Bounds1D; chartWidth: number; chartHeight: number } | undefined;

    // Converge if tick-label width changes nudge chartArea; always compute from the same base
    // bounds so repeated passes never compound.
    for (let attempt = 0; attempt < 4; attempt++) {
      const equalized = computeEqualAspectBounds({
        x: baseX,
        y: baseY,
        chartWidth: lastWidth,
        chartHeight: lastHeight,
      });
      if (!equalized) {
        return;
      }

      const currentXOpt = this.#chartInstance.options.scales.x;
      const currentYOpt = this.#chartInstance.options.scales.y;
      if (
        currentXOpt.min === equalized.x.min &&
        currentXOpt.max === equalized.x.max &&
        currentYOpt.min === equalized.y.min &&
        currentYOpt.max === equalized.y.max
      ) {
        return;
      }

      this.#setScaleBounds("x", equalized.x);
      this.#setScaleBounds("y", equalized.y);
      this.#chartInstance.update("none");

      const nextArea = this.#chartInstance.chartArea;
      const nextWidth = nextArea.right - nextArea.left;
      const nextHeight = nextArea.bottom - nextArea.top;
      if (Math.abs(nextWidth - lastWidth) < 1e-6 && Math.abs(nextHeight - lastHeight) < 1e-6) {
        return;
      }

      const areaKey = `${nextWidth}x${nextHeight}`;
      if (seenAreas.has(areaKey)) {
        // Discrete tick-label widths can 2-cycle when one axis crosses a formatting boundary.
        // Break the cycle by expanding the narrower-density axis on the wider-chartArea state
        // (keeping the other axis's ticks unchanged) so baseX/baseY remain contained at exact 1:1.
        const currentState = {
          x: equalized.x,
          y: equalized.y,
          chartWidth: nextWidth,
          chartHeight: nextHeight,
        };
        const anchor =
          previousState && previousState.chartWidth >= currentState.chartWidth
            ? previousState
            : currentState;
        const settled = computeEqualAspectBounds({
          x: anchor.x,
          y: anchor.y,
          chartWidth: anchor.chartWidth,
          chartHeight: anchor.chartHeight,
        });
        if (settled) {
          this.#setScaleBounds("x", settled.x);
          this.#setScaleBounds("y", settled.y);
          this.#chartInstance.update("none");
        }
        return;
      }

      seenAreas.add(areaKey);
      previousState = {
        x: equalized.x,
        y: equalized.y,
        chartWidth: nextWidth,
        chartHeight: nextHeight,
      };
      lastWidth = nextWidth;
      lastHeight = nextHeight;
    }
  }

  #setPluginZoomMode(mode: ZoomMode): void {
    unwrap(this.#chartInstance.options.plugins?.zoom?.zoom).mode = mode;
    // eslint-disable-next-line no-underscore-dangle
    const pluginZoomOptions = maybeCast<ZoomableChart>(this.#chartInstance)?.$zoom._options?.zoom;
    if (pluginZoomOptions) {
      pluginZoomOptions.mode = mode;
    }
  }

  #getScales(): ChartScales | undefined {
    const xScale = this.#chartInstance.scales.x;
    const yScale = this.#chartInstance.scales.y;
    if (!xScale || !yScale) {
      return undefined;
    }

    const y1Scale = this.#hasSecondaryYAxis ? this.#chartInstance.scales.y1 : undefined;
    const chartArea = this.#chartInstance.chartArea;
    return {
      x: {
        min: xScale.min,
        max: xScale.max,
        left: xScale.left,
        right: xScale.right,
        top: xScale.top,
        bottom: xScale.bottom,
      },
      y: {
        min: yScale.min,
        max: yScale.max,
        left: yScale.left,
        right: yScale.right,
        top: yScale.top,
        bottom: yScale.bottom,
      },
      ...(y1Scale
        ? {
            y1: {
              min: y1Scale.min,
              max: y1Scale.max,
              left: y1Scale.left,
              right: y1Scale.right,
              top: y1Scale.top,
              bottom: y1Scale.bottom,
            },
          }
        : undefined),
      chartArea: {
        left: chartArea.left,
        right: chartArea.right,
        top: chartArea.top,
        bottom: chartArea.bottom,
      },
    };
  }

  #applySingleYScaleWheelZoom(scaleId: PlotYAxisID, canvasY: number, zoomFactor: number): boolean {
    const scale = this.#chartInstance.scales[scaleId];
    const scaleOption = this.#chartInstance.options.scales?.[scaleId];
    if (!scale || !scaleOption) {
      return false;
    }
    const focalValue = pixelToYValue(scale, canvasY);
    if (focalValue == undefined) {
      return false;
    }
    const nextBounds = computeScaleWheelZoomBounds({
      bounds: { min: scale.min, max: scale.max },
      focalValue,
      zoomFactor,
    });
    if (!nextBounds) {
      return false;
    }
    scaleOption.min = nextBounds.min;
    scaleOption.max = nextBounds.max;
    return true;
  }

  #applyEqualAspectPanDelta(deltaPixelX: number, deltaPixelY: number): void {
    if (deltaPixelX === 0 && deltaPixelY === 0) {
      return;
    }
    const xScale = this.#chartInstance.scales.x;
    const yScale = this.#chartInstance.scales.y;
    const xScaleOption = this.#chartInstance.options.scales?.x;
    const yScaleOption = this.#chartInstance.options.scales?.y;
    const chartArea = this.#chartInstance.chartArea;
    if (!xScale || !yScale || !xScaleOption || !yScaleOption) {
      return;
    }

    const chartWidth = chartArea.right - chartArea.left;
    const chartHeight = chartArea.bottom - chartArea.top;
    const panned = computeEqualAspectPanBounds({
      x: { min: xScale.min, max: xScale.max },
      y: { min: yScale.min, max: yScale.max },
      deltaPixelX,
      deltaPixelY,
      chartWidth,
      chartHeight,
    });
    if (!panned) {
      return;
    }
    xScaleOption.min = panned.x.min;
    xScaleOption.max = panned.x.max;
    yScaleOption.min = panned.y.min;
    yScaleOption.max = panned.y.max;

    if (this.#hasSecondaryYAxis && deltaPixelY !== 0 && chartHeight > 0) {
      const y1Scale = this.#chartInstance.scales.y1;
      const y1ScaleOption = this.#chartInstance.options.scales?.y1;
      if (y1Scale && y1ScaleOption) {
        const y1Span = y1Scale.max - y1Scale.min;
        const deltaY1 = (deltaPixelY / chartHeight) * y1Span;
        if (Number.isFinite(deltaY1)) {
          y1ScaleOption.min = y1Scale.min + deltaY1;
          y1ScaleOption.max = y1Scale.max + deltaY1;
        }
      }
    }

    this.#chartInstance.update("none");
  }

  #applyInteractionEvent(event: Immutable<InteractionEvent>): void {
    const { type, boundingClientRect, ...rest } = event;
    switch (type) {
      case "wheel": {
        const { zoomMode, yAxisTarget, lockAspectRatio, ...wheelRest } = rest as Omit<
          WheelInteractionEvent,
          "type" | "boundingClientRect"
        >;
        const canvasX = event.clientX - boundingClientRect.left;
        const canvasY = event.clientY - boundingClientRect.top;
        const zoomFactor = resolveWheelZoomFactor({ deltaY: event.deltaY });

        if (
          lockAspectRatio === true ||
          (this.#aspectRatioMode === "equal" && yAxisTarget !== "y1")
        ) {
          const xScale = this.#chartInstance.scales.x;
          const yScale = this.#chartInstance.scales.y;
          const xScaleOption = this.#chartInstance.options.scales?.x;
          const yScaleOption = this.#chartInstance.options.scales?.y;
          const chartArea = this.#chartInstance.chartArea;
          if (xScale && yScale && xScaleOption && yScaleOption) {
            const chartWidth = chartArea.right - chartArea.left;
            const chartHeight = chartArea.bottom - chartArea.top;
            const focalX = pixelToXValue(xScale, canvasX);
            const focalY = pixelToYValue(yScale, canvasY);
            if (focalX != undefined && focalY != undefined) {
              const zoomed = computeEqualAspectWheelZoomBounds({
                x: { min: xScale.min, max: xScale.max },
                y: { min: yScale.min, max: yScale.max },
                focalX,
                focalY,
                zoomFactor,
                chartWidth,
                chartHeight,
              });
              if (zoomed) {
                xScaleOption.min = zoomed.x.min;
                xScaleOption.max = zoomed.x.max;
                yScaleOption.min = zoomed.y.min;
                yScaleOption.max = zoomed.y.max;
                if (this.#hasSecondaryYAxis && yAxisTarget === "both") {
                  this.#applySingleYScaleWheelZoom("y1", canvasY, zoomFactor);
                }
                this.#chartInstance.update("none");
              }
            }
          }
          break;
        }

        if (
          yAxisTarget === "y1" ||
          (yAxisTarget === "y" && zoomMode === "y" && this.#hasSecondaryYAxis)
        ) {
          if (this.#applySingleYScaleWheelZoom(yAxisTarget, canvasY, zoomFactor)) {
            this.#chartInstance.update("none");
          }
          break;
        }

        if (zoomMode != undefined) {
          this.#setPluginZoomMode(zoomMode);
        }
        try {
          this.#fakeNodeEvents.emit("wheel", {
            ...wheelRest,
            target: {
              getBoundingClientRect() {
                return boundingClientRect;
              },
            },
          });
        } finally {
          if (zoomMode != undefined) {
            this.#setPluginZoomMode(this.#zoomMode);
          }
        }
        break;
      }
      case "panstart":
        if (this.#aspectRatioMode === "equal") {
          this.#equalPanState = { lastDeltaX: event.deltaX, lastDeltaY: event.deltaY };
          this.#applyEqualAspectPanDelta(event.deltaX, event.deltaY);
          break;
        }
        maybeCast<ZoomableChart>(this.#chartInstance)?.$zoom.panStartHandler({
          center: event.center,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          target: {
            getBoundingClientRect() {
              return boundingClientRect;
            },
          },
        });
        break;
      case "panmove":
        if (this.#aspectRatioMode === "equal") {
          const prev = this.#equalPanState ?? { lastDeltaX: 0, lastDeltaY: 0 };
          const deltaX = event.deltaX - prev.lastDeltaX;
          const deltaY = event.deltaY - prev.lastDeltaY;
          this.#equalPanState = { lastDeltaX: event.deltaX, lastDeltaY: event.deltaY };
          this.#applyEqualAspectPanDelta(deltaX, deltaY);
          break;
        }
        maybeCast<ZoomableChart>(this.#chartInstance)?.$zoom.panHandler(event);
        break;
      case "panend":
        if (this.#aspectRatioMode === "equal") {
          this.#equalPanState = undefined;
          break;
        }
        maybeCast<ZoomableChart>(this.#chartInstance)?.$zoom.panEndHandler();
        break;
    }
  }
}
