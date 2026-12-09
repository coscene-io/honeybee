// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Chart, ChartDataset, ChartOptions, Ticks } from "chart.js";
import { AnnotationOptions } from "chartjs-plugin-annotation";
import EventEmitter from "eventemitter3";

import { Zoom as ZoomPlugin } from "@foxglove/chartjs-plugin-zoom";
import { unwrap } from "@foxglove/den/monads";
import { Immutable } from "@foxglove/studio";
import type { ScatterPoint } from "@foxglove/studio-base/components/Chart/types";
import { Bounds1D } from "@foxglove/studio-base/types/Bounds";
import { maybeCast } from "@foxglove/studio-base/util/maybeCast";

import { PackedDatasetData, unpackPackedDatasetData } from "./PackedDataset";
import { OriginalValue } from "./datum";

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
};

export type Size = { width: number; height: number };

export type UpdateAction = {
  type: "update";
  size?: { width: number; height: number };
  showXAxisLabels?: boolean;
  showYAxisLabels?: boolean;
  xBounds?: Partial<Bounds1D>;
  yBounds?: Partial<Bounds1D>;
  zoomMode?: ZoomMode;
  referenceLines?: { color: string; value: number }[];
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
  order: ChartDataset<"scatter", Datum[]>["order"];
};

const DIMMED_SERIES_ALPHA = 0.25;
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
  #zoomMode: ZoomMode = "x";
  #highlightedConfigIndex: number | undefined;
  #datasetBaseStyles: DatasetBaseStyle[] = [];

  public constructor(args: {
    canvas: OffscreenCanvas;
    devicePixelRatio: number;
    gridColor: string;
    tickColor: string;
  }) {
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
    if (action.size) {
      this.#chartInstance.canvas.width = action.size.width;
      this.#chartInstance.canvas.height = action.size.height;
      this.#chartInstance.resize();
    }

    if (action.yBounds) {
      const scaleOption = this.#chartInstance.options.scales?.y;
      if (scaleOption && scaleOption.min !== action.yBounds.min) {
        scaleOption.min = action.yBounds.min;
      }
      if (scaleOption && scaleOption.max !== action.yBounds.max) {
        scaleOption.max = action.yBounds.max;
      }
    }

    if (action.xBounds) {
      const scaleOption = this.#chartInstance.options.scales?.x;
      if (scaleOption && scaleOption.min !== action.xBounds.min) {
        scaleOption.min = action.xBounds.min;
      }

      if (scaleOption && scaleOption.max !== action.xBounds.max) {
        scaleOption.max = action.xBounds.max;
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

    if (action.interactionEvents) {
      for (const event of action.interactionEvents) {
        this.#applyInteractionEvent(event);
      }
    }

    if (action.referenceLines) {
      const annotation = this.#chartInstance.options.plugins?.annotation;
      if (!annotation) {
        return;
      }

      const newAnnotations: AnnotationOptions[] = action.referenceLines.map((config) => {
        return {
          type: "line",
          display: true,
          drawTime: "beforeDatasetsDraw",
          scaleID: "y",
          borderColor: config.color,
          borderDash: [5, 5],
          borderWidth: 1,
          value: config.value,
        };
      });

      annotation.annotations = newAnnotations;
    }

    if (action.highlightedSeries != undefined) {
      this.#highlightedConfigIndex = action.highlightedSeries.configIndex;
      this.#applyHighlightStyles();
    }

    // NOTE: "none" disables animations - this is important for chart performance because we update
    // the entire data set which does not preserve history for the chart animations
    this.#chartInstance.update("none");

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
      const data = this.#chartInstance.data.datasets[element.datasetIndex]?.data[element.index];
      if (data == undefined || typeof data === "number") {
        continue;
      }

      const dx = pixel.x - element.element.x;
      const dy = pixel.y - element.element.y;
      out.push({
        data,
        configIndex: element.datasetIndex,
        distancePx: Math.hypot(dx, dy),
      });
    }

    return out;
  }

  public updateDatasets(datasets: Dataset[]): ChartScales | undefined {
    const unpackedDatasets = datasets.map((dataset) => {
      if (!dataset.packedData) {
        return { ...dataset };
      }
      const { packedData, ...chartDataset } = dataset;
      return {
        ...chartDataset,
        data: unpackPackedDatasetData(packedData),
      };
    });

    this.#datasetBaseStyles = unpackedDatasets.map((dataset) => ({
      borderWidth: dataset.borderWidth,
      pointRadius: dataset.pointRadius,
      borderColor: dataset.borderColor,
      pointBackgroundColor: dataset.pointBackgroundColor,
      pointBorderColor: dataset.pointBorderColor,
      order: dataset.order,
    }));

    this.#chartInstance.data.datasets = unpackedDatasets;
    this.#applyHighlightStyles();

    // While the chartjs API doesn't indicate update should be called after resize, in practice
    // we've found that performing a resize after an update sometimes results in a blank chart.
    //
    // NOTE: "none" disables animations - this is important for chart performance because we update
    // the entire data set which does not preserve history for the chart animations
    this.#chartInstance.update("none");
    return this.#getScales();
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

      if (!hasValidHighlight) {
        dataset.borderWidth = base.borderWidth;
        dataset.pointRadius = base.pointRadius;
        dataset.borderColor = base.borderColor;
        dataset.pointBackgroundColor = base.pointBackgroundColor;
        dataset.pointBorderColor = base.pointBorderColor;
        dataset.order = base.order;
        continue;
      }

      if (idx === highlighted) {
        dataset.borderWidth =
          typeof base.borderWidth === "number"
            ? base.borderWidth + HIGHLIGHT_BORDER_WIDTH_BOOST
            : base.borderWidth;
        dataset.pointRadius =
          typeof base.pointRadius === "number" && base.pointRadius > 0
            ? base.pointRadius + HIGHLIGHT_POINT_RADIUS_BOOST
            : base.pointRadius;
        dataset.borderColor = base.borderColor;
        dataset.pointBackgroundColor = base.pointBackgroundColor;
        dataset.pointBorderColor = base.pointBorderColor;
        dataset.order = -1;
      } else {
        dataset.borderWidth = base.borderWidth;
        dataset.pointRadius = base.pointRadius;
        dataset.borderColor = dimColor(
          base.borderColor,
          DIMMED_SERIES_ALPHA,
        ) as DatasetBaseStyle["borderColor"];
        dataset.pointBackgroundColor = dimColor(
          base.pointBackgroundColor,
          DIMMED_SERIES_ALPHA,
        ) as DatasetBaseStyle["pointBackgroundColor"];
        dataset.pointBorderColor = dimColor(
          base.pointBorderColor,
          DIMMED_SERIES_ALPHA,
        ) as DatasetBaseStyle["pointBorderColor"];
        dataset.order = base.order ?? 0;
      }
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
      chartArea: {
        left: chartArea.left,
        right: chartArea.right,
        top: chartArea.top,
        bottom: chartArea.bottom,
      },
    };
  }

  #applyInteractionEvent(event: Immutable<InteractionEvent>): void {
    const { type, boundingClientRect, ...rest } = event;
    switch (type) {
      case "wheel": {
        const { zoomMode, ...wheelRest } = rest as Omit<
          WheelInteractionEvent,
          "type" | "boundingClientRect"
        >;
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
        maybeCast<ZoomableChart>(this.#chartInstance)?.$zoom.panHandler(event);
        break;
      case "panend":
        maybeCast<ZoomableChart>(this.#chartInstance)?.$zoom.panEndHandler();
        break;
    }
  }
}
