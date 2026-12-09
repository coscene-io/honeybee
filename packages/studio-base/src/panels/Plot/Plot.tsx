// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  ArrowReset20Regular,
  RatioOneToOne20Filled,
  RatioOneToOne20Regular,
  Ruler20Filled,
  Ruler20Regular,
  TextBulletListLtr20Filled,
  TextBulletListLtr20Regular,
  ZoomIn20Filled,
  ZoomIn20Regular,
} from "@fluentui/react-icons";
import { alpha, Fade, Tooltip, Typography, useTheme } from "@mui/material";
import Hammer from "hammerjs";
import * as _ from "lodash-es";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMountedState } from "react-use";
import { makeStyles } from "tss-react/mui";
import { v4 as uuidv4 } from "uuid";

import { debouncePromise } from "@foxglove/den/async";
import { useDeepMemo, useRethrow } from "@foxglove/hooks";
import { parseMessagePath } from "@foxglove/message-path";
import { add as addTimes, fromSec, isTime, toSec } from "@foxglove/rostime";
import { Immutable } from "@foxglove/studio";
import { useDataSourceInfo } from "@foxglove/studio-base/PanelAPI";
import KeyListener from "@foxglove/studio-base/components/KeyListener";
import { fillInGlobalVariablesInPath } from "@foxglove/studio-base/components/MessagePathSyntax/useCachedGetMessagePathDataItems";
import {
  MessagePipelineContext,
  useMessagePipeline,
  useMessagePipelineGetter,
  useMessagePipelineSubscribe,
} from "@foxglove/studio-base/components/MessagePipeline";
import { usePanelContext } from "@foxglove/studio-base/components/PanelContext";
import {
  PanelContextMenu,
  PanelContextMenuItem,
} from "@foxglove/studio-base/components/PanelContextMenu";
import PanelToolbar, {
  PANEL_TOOLBAR_MIN_HEIGHT,
} from "@foxglove/studio-base/components/PanelToolbar";
import ToolbarIconButton from "@foxglove/studio-base/components/PanelToolbar/ToolbarIconButton";
import Stack from "@foxglove/studio-base/components/Stack";
import TimeBasedChartTooltipContent, {
  TimeBasedChartTooltipData,
} from "@foxglove/studio-base/components/TimeBasedChart/TimeBasedChartTooltipContent";
import { useSelectedPanels } from "@foxglove/studio-base/context/CurrentLayoutContext";
import {
  TimelineInteractionStateStore,
  useClearHoverValue,
  useSetHoverValue,
  useTimelineInteractionState,
} from "@foxglove/studio-base/context/TimelineInteractionStateContext";
import { usePlaybackTimeFormat } from "@foxglove/studio-base/hooks";
import useGlobalVariables from "@foxglove/studio-base/hooks/useGlobalVariables";
import { VerticalBars } from "@foxglove/studio-base/panels/Plot/VerticalBars";
import { Bounds1D } from "@foxglove/studio-base/types/Bounds";
import { SaveConfig } from "@foxglove/studio-base/types/panels";
import { PANEL_TITLE_CONFIG_KEY } from "@foxglove/studio-base/util/layout";
import { getLineColor } from "@foxglove/studio-base/util/plotColors";

import type { ZoomMode } from "./ChartRenderer";
import { OffscreenCanvasRenderer } from "./OffscreenCanvasRenderer";
import { PlotCoordinator } from "./PlotCoordinator";
import { PlotLegend } from "./PlotLegend";
import { PlotMeasurementOverlay } from "./PlotMeasurementOverlay";
import { CurrentCustomDatasetsBuilder } from "./builders/CurrentCustomDatasetsBuilder";
import { CustomDatasetsBuilder } from "./builders/CustomDatasetsBuilder";
import { IDatasetsBuilder } from "./builders/IDatasetsBuilder";
import { IndexDatasetsBuilder } from "./builders/IndexDatasetsBuilder";
import { TimestampDatasetsBuilder } from "./builders/TimestampDatasetsBuilder";
import {
  hasActiveSecondaryYAxis,
  isXYPlotXAxisVal,
  normalizePlotXAxisVal,
  PlotConfig,
  resolvePlotAspectRatioMode,
} from "./config";
import { downloadCSV, guardCsvDataChunkSource } from "./csv";
import {
  AxisRegion,
  ChartPoint,
  clampPointToChartArea,
  computeBoxZoomBounds,
  computeBoxZoomRect,
  getAxisRegionAtPoint,
  resolveBoxZoomMode,
  resolveWheelZoomDelta,
  resolveWheelZoomTarget,
} from "./plotInteraction";
import {
  createMeasurementPoint,
  formatLatchedAge,
  formatMeasurementNumber,
  MeasurementPoint,
  nextMeasurementPoints,
  resolveMeasurementPath,
} from "./plotMeasurement";
import {
  planPlotSubscriptions,
  PlotRangeSubscriptionManager,
  PlotTopicSubscriptionPlan,
} from "./rangeSubscriptions";
import { DEFAULT_PATH, usePlotPanelSettings } from "./settings";

const HOVER_HIGHLIGHT_MAX_DISTANCE_PX = 32;
const MEASURE_SNAP_MAX_DISTANCE_PX = 36;

export const defaultSidebarDimension = 240;

let activeHoveredPlotPanelId: string | undefined;

type BoxZoomDragState = {
  pointerId: number;
  start: ChartPoint;
  current: ChartPoint;
  mode: ZoomMode;
};

const useStyles = makeStyles()((theme) => ({
  tooltip: {
    maxWidth: "none",
  },

  toolbarButtonActive: {
    color: theme.palette.primary.main,
    backgroundColor: alpha(theme.palette.primary.main, 0.14),

    "&:hover": {
      backgroundColor: alpha(theme.palette.primary.main, 0.22),
    },
  },

  canvasDiv: { width: "100%", height: "100%", overflow: "hidden", cursor: "crosshair" },

  boxZoomRect: {
    position: "absolute",
    pointerEvents: "none",
    boxSizing: "border-box",
    border: `1px solid ${theme.palette.primary.main}`,
    backgroundColor: alpha(theme.palette.primary.main, 0.16),
    zIndex: 10,
  },

  verticalBarWrapper: {
    width: "100%",
    height: "100%",
    overflow: "hidden",
    position: "relative",
  },

  layout1: {
    color: theme.palette.text.secondary,
  },
}));

type Props = {
  config: PlotConfig;
  saveConfig: SaveConfig<PlotConfig>;
};

type ElementAtPixelArgs = {
  clientX: number;
  clientY: number;
  canvasX: number;
  canvasY: number;
};

const selectGlobalBounds = (store: TimelineInteractionStateStore) => store.globalBounds;
const selectSetGlobalBounds = (store: TimelineInteractionStateStore) => store.setGlobalBounds;

export function Plot(props: Props): React.JSX.Element {
  const { saveConfig, config: layoutConfig } = props;
  const xAxisMode = normalizePlotXAxisVal(layoutConfig.xAxisVal);
  const config = useMemo(
    () =>
      layoutConfig.xAxisVal === xAxisMode ? layoutConfig : { ...layoutConfig, xAxisVal: xAxisMode },
    [layoutConfig, xAxisMode],
  );
  const {
    paths: series,
    showLegend,
    xAxisPath,
    legendDisplay,
    sidebarDimension,
    [PANEL_TITLE_CONFIG_KEY]: customTitle,
  } = config;
  const isXYMode = isXYPlotXAxisVal(xAxisMode);
  const aspectRatioMode = resolvePlotAspectRatioMode(config);
  const hasSecondaryYAxis = hasActiveSecondaryYAxis(series);
  const secondaryYAxisMode = hasSecondaryYAxis ? "enabled" : "disabled";
  const seriesRef = useRef(series);
  seriesRef.current = series;
  const aspectRatioModeRef = useRef(aspectRatioMode);
  aspectRatioModeRef.current = aspectRatioMode;

  useEffect(() => {
    if (layoutConfig.xAxisVal !== "partialTimestamp") {
      return;
    }
    saveConfig((prevConfig) => {
      const normalizedXAxisVal = normalizePlotXAxisVal(prevConfig.xAxisVal);
      return normalizedXAxisVal === prevConfig.xAxisVal
        ? prevConfig
        : { ...prevConfig, xAxisVal: normalizedXAxisVal };
    });
  }, [layoutConfig.xAxisVal, saveConfig]);

  const { playerId, startTime } = useDataSourceInfo();
  const rangeStartTime = useDeepMemo(startTime);

  const { classes } = useStyles();
  const theme = useTheme();
  const { t } = useTranslation(["plot", "general"]);

  const { id: panelId, setMessagePathDropConfig } = usePanelContext();
  const { getSelectedPanelIds } = useSelectedPanels();
  const draggingRef = useRef(false);
  const suppressNextClickRef = useRef(false);
  const legacyZoomModeRef = useRef<ZoomMode>("x");
  const [hoveredAxisRegion, setHoveredAxisRegion] = useState<AxisRegion>("chart");
  const [isBoxZoomActive, setIsBoxZoomActive] = useState(false);
  const isBoxZoomActiveRef = useRef(false);
  isBoxZoomActiveRef.current = isBoxZoomActive;
  const [isMeasureMode, setIsMeasureMode] = useState(false);
  const isMeasureModeRef = useRef(false);
  isMeasureModeRef.current = isMeasureMode;
  const [measurementPoints, setMeasurementPoints] = useState<MeasurementPoint[]>([]);
  const measurementRevision = useRef(0);
  const measurementPointsRef = useRef<MeasurementPoint[]>([]);
  measurementPointsRef.current = measurementPoints;
  const [hoveredChartSeriesIndex, setHoveredChartSeriesIndex] = useState<number | undefined>(
    undefined,
  );
  const [hoveredLegendSeriesIndex, setHoveredLegendSeriesIndex] = useState<number | undefined>(
    undefined,
  );
  const [boxZoomDrag, setBoxZoomDrag] = useState<BoxZoomDragState | undefined>(undefined);
  const boxZoomDragRef = useRef<BoxZoomDragState | undefined>(undefined);
  boxZoomDragRef.current = boxZoomDrag;
  const panRecognizerRef = useRef<PanRecognizer | undefined>(undefined);

  const { globalVariables } = useGlobalVariables();
  const measurementXPath = isXYMode ? xAxisPath?.value : undefined;
  const measurementPaths = useDeepMemo(
    useMemo(
      () => [
        resolveMeasurementPath(measurementXPath ?? "", globalVariables),
        ...series.map((path) => resolveMeasurementPath(path.value, globalVariables)),
      ],
      [globalVariables, measurementXPath, series],
    ),
  );
  useEffect(() => {
    // Both coordinates and stored config indices belong to the paths that were measured.
    measurementRevision.current++;
    setMeasurementPoints((points) => (points.length > 0 ? [] : points));
  }, [measurementPaths, playerId, series, xAxisMode]);

  useEffect(() => {
    return () => {
      if (activeHoveredPlotPanelId === panelId) {
        activeHoveredPlotPanelId = undefined;
      }
    };
  }, [panelId]);

  useEffect(() => {
    setMessagePathDropConfig({
      getDropStatus(paths) {
        if (paths.some((path) => !path.isLeaf)) {
          return { canDrop: false };
        }
        return { canDrop: true, effect: "add" };
      },
      handleDrop(paths) {
        saveConfig((prevConfig) => ({
          ...prevConfig,
          paths: [
            ...prevConfig.paths,
            ...paths.map((path) => ({
              value: path.path,
              enabled: true,
              timestampMethod: "receiveTime" as const,
            })),
          ],
        }));
      },
    });
  }, [saveConfig, setMessagePathDropConfig]);

  const isMounted = useMountedState();
  const [focusedPath, setFocusedPath] = useState<undefined | string[]>(undefined);
  const [subscriberId] = useState(() => uuidv4());
  const [canvasDiv, setCanvasDiv] = useState<HTMLDivElement | ReactNull>(ReactNull);
  const [renderer, setRenderer] = useState<OffscreenCanvasRenderer | undefined>(undefined);
  const [coordinator, setCoordinator] = useState<PlotCoordinator | undefined>(undefined);
  const coordinatorRef = useRef<PlotCoordinator | undefined>(undefined);
  coordinatorRef.current = coordinator;
  const { formatTime, timeFormat } = usePlaybackTimeFormat();

  // When true the user can reset the plot back to the original view
  const [canReset, setCanReset] = useState(false);

  const [activeTooltip, setActiveTooltip] = useState<{
    x: number;
    y: number;
    data: TimeBasedChartTooltipData[];
  }>();

  usePlotPanelSettings(config, saveConfig, focusedPath);

  useEffect(() => {
    if (config.paths.length === 0) {
      saveConfig((prevConfig) => {
        if (prevConfig.paths.length > 0) {
          return prevConfig;
        }
        return {
          ...prevConfig,
          paths: [{ ...DEFAULT_PATH }],
        };
      });
    }
  }, [config.paths.length, saveConfig]);

  const setHoverValue = useSetHoverValue();
  const clearHoverValue = useClearHoverValue();

  const onClickPath = useCallback(
    (index: number, field?: "color") => {
      saveConfig((prevConfig) => {
        const target = prevConfig.paths[index];
        if (target?.expansionState !== "collapsed") {
          return prevConfig;
        }
        const nextPaths = prevConfig.paths.slice();
        nextPaths[index] = { ...target, expansionState: "expanded" };
        return { ...prevConfig, paths: nextPaths };
      });
      setFocusedPath(
        field != undefined ? ["paths", String(index), field] : ["paths", String(index)],
      );
    },
    [saveConfig],
  );

  const getMessagePipelineState = useMessagePipelineGetter();
  const onClick = useCallback(
    (event: React.MouseEvent<HTMLElement>): void => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }

      // If we started a drag or box zoom is active, we should not register a click action
      if (draggingRef.current || isBoxZoomActiveRef.current) {
        return;
      }

      if (!coordinator) {
        return;
      }

      const rect = event.currentTarget.getBoundingClientRect();
      const canvasX = event.clientX - rect.left;
      const canvasY = event.clientY - rect.top;

      if (isMeasureModeRef.current) {
        const scales = coordinator.getLatestScales();
        if (!scales) {
          return;
        }
        const { chartArea } = scales;
        if (
          canvasX < chartArea.left ||
          canvasX > chartArea.right ||
          canvasY < chartArea.top ||
          canvasY > chartArea.bottom
        ) {
          return;
        }

        const activeCoordinator = coordinator;
        const revision = measurementRevision.current;
        void (async () => {
          const elements = await renderer?.getElementsAtPixel(
            { x: canvasX, y: canvasY },
            "nearest",
          );
          if (
            !isMounted() ||
            coordinatorRef.current !== activeCoordinator ||
            measurementRevision.current !== revision ||
            !isMeasureModeRef.current
          ) {
            return;
          }

          const closest = elements?.[0];
          let snapped: MeasurementPoint | undefined;
          if (
            closest != undefined &&
            (closest.distancePx == undefined || closest.distancePx <= MEASURE_SNAP_MAX_DISTANCE_PX)
          ) {
            snapped = createMeasurementPoint(
              {
                x: closest.data.x,
                y: closest.data.y,
                value: closest.data.value ?? closest.data.y,
                configIndex: closest.configIndex,
                yAxisID: closest.yAxisID,
              },
              { paths: seriesRef.current },
            );
          } else {
            const fallback = activeCoordinator.getValueAtPixel({ x: canvasX, y: canvasY });
            if (fallback) {
              snapped = createMeasurementPoint({ x: fallback.x, y: fallback.y });
            }
          }

          if (snapped) {
            setMeasurementPoints((prev) => nextMeasurementPoints(prev, snapped));
          }
        })();
        return;
      }

      // Only timestamp plots support click-to-seek
      if (xAxisMode !== "timestamp") {
        return;
      }

      const {
        seekPlayback,
        playerState: { activeData: { startTime: start } = {} },
      } = getMessagePipelineState();

      if (!seekPlayback || !start) {
        return;
      }

      const seekSeconds = coordinator.getXValueAtPixel(canvasX);
      // Avoid normalizing a negative time if the clicked point had x < 0.
      if (seekSeconds >= 0) {
        seekPlayback(addTimes(start, fromSec(seekSeconds)));
      }
    },
    [coordinator, getMessagePipelineState, isMounted, renderer, xAxisMode],
  );

  const getPanelContextMenuItems = useCallback(() => {
    const items: PanelContextMenuItem[] = [
      {
        type: "item",
        label: "Download plot data as CSV",
        onclick: async () => {
          if (coordinator == undefined || !isMounted()) {
            return;
          }
          await downloadCSV(
            customTitle ?? "plot_data",
            xAxisMode,
            guardCsvDataChunkSource(
              async (callback, maxDatums) =>
                await coordinator.forEachCsvDataChunk(callback, maxDatums),
              isMounted,
            ),
          );
        },
      },
    ];
    return items;
  }, [coordinator, customTitle, isMounted, xAxisMode]);

  const setSubscriptions = useMessagePipeline(
    useCallback(
      ({ setSubscriptions: pipelineSetSubscriptions }: MessagePipelineContext) =>
        pipelineSetSubscriptions,
      [],
    ),
  );
  const subscribeMessageRange = useMessagePipeline(
    useCallback(
      ({ subscribeMessageRange: pipelineSubscribeMessageRange }: MessagePipelineContext) =>
        pipelineSubscribeMessageRange,
      [],
    ),
  );
  const isLivePlayer = useMessagePipeline(
    useCallback(({ seekPlayback }: MessagePipelineContext) => seekPlayback == undefined, []),
  );
  const subscribeMessagePipeline = useMessagePipelineSubscribe();

  useEffect(() => {
    coordinator?.handleConfig(config, theme.palette.mode, globalVariables);
  }, [coordinator, config, globalVariables, theme.palette.mode]);

  // This effect must come after the one above it so the coordinator gets the latest config before
  // the latest player state and can properly initialize if the player state already contains the
  // data for display.
  useEffect(() => {
    if (!coordinator) {
      return;
    }

    const unsub = subscribeMessagePipeline((state) => {
      coordinator.handlePlayerState(state.playerState);
    });

    // Subscribing only gets us _new_ updates, so we feed the latest state into the chart
    coordinator.handlePlayerState(getMessagePipelineState().playerState);
    return unsub;
  }, [coordinator, getMessagePipelineState, subscribeMessagePipeline]);

  // Crash the panel when a worker fails to load or encounters an error
  const handleWorkerError = useRethrow(
    useCallback((_err: Event) => {
      throw new Error(`Error encountered in plot worker`);
    }, []),
  );

  const [datasetsBuilder, setDatasetsBuilder] = useState<IDatasetsBuilder | undefined>(undefined);

  useEffect(() => {
    let builder: IDatasetsBuilder;
    switch (xAxisMode) {
      case "timestamp":
        builder = new TimestampDatasetsBuilder({ handleWorkerError, xAxisMode });
        break;
      case "index":
        builder = new IndexDatasetsBuilder();
        break;
      case "custom":
        builder = new CustomDatasetsBuilder({ handleWorkerError });
        break;
      case "currentCustom":
        builder = new CurrentCustomDatasetsBuilder();
        break;
      default:
        throw new Error(`unsupported mode: ${xAxisMode}`);
    }
    setDatasetsBuilder(builder);
    return () => {
      builder.destroy?.();
    };
  }, [handleWorkerError, xAxisMode]);

  useEffect(() => {
    if (
      datasetsBuilder instanceof CurrentCustomDatasetsBuilder ||
      datasetsBuilder instanceof CustomDatasetsBuilder
    ) {
      if (!xAxisPath?.value) {
        datasetsBuilder.setXPath(undefined);
        return;
      }

      const parsed = parseMessagePath(xAxisPath.value);
      if (!parsed) {
        datasetsBuilder.setXPath(undefined);
        return;
      }

      datasetsBuilder.setXPath(fillInGlobalVariablesInPath(parsed, globalVariables));
    }
  }, [datasetsBuilder, globalVariables, xAxisPath]);

  useEffect(() => {
    if (!canvasDiv) {
      return;
    }

    const clientRect = canvasDiv.getBoundingClientRect();

    const canvas = document.createElement("canvas");
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    // So the canvas does not affect the size of the parent
    canvas.style.position = "absolute";
    canvas.width = clientRect.width;
    canvas.height = clientRect.height;
    canvasDiv.appendChild(canvas);

    const offscreenCanvas = canvas.transferControlToOffscreen();
    const newRenderer = new OffscreenCanvasRenderer(offscreenCanvas, theme, { handleWorkerError });
    setRenderer(newRenderer);

    return () => {
      // Explicitly destroy the renderer to ensure worker cleanup
      newRenderer.destroy();
      canvasDiv.removeChild(canvas);

      // Debug logging to verify cleanup
      if (process.env.NODE_ENV === "development") {
        console.debug("[Plot] Canvas cleanup completed - renderer destroyed and canvas removed");
      }
    };
  }, [canvasDiv, theme, handleWorkerError]);

  useEffect(() => {
    if (!renderer || !canvasDiv || !datasetsBuilder) {
      return;
    }

    const contentRect = canvasDiv.getBoundingClientRect();

    const plotCoordinator = new PlotCoordinator(renderer, datasetsBuilder);

    setCoordinator(plotCoordinator);

    plotCoordinator.setSize({
      width: contentRect.width,
      height: contentRect.height,
    });

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = _.findLast<ResizeObserverEntry>(
        entries,
        (candidate) => candidate.target === canvasDiv,
      );
      if (entry) {
        plotCoordinator.setSize({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        });
      }
    });
    resizeObserver.observe(canvasDiv);

    return () => {
      resizeObserver.disconnect();
      plotCoordinator.destroy();
      // Debug logging to verify cleanup
      if (process.env.NODE_ENV === "development") {
        console.debug("[Plot] Cleanup completed - coordinator and renderer destroyed");
      }
    };
  }, [canvasDiv, datasetsBuilder, renderer]);

  const defaultWheelZoomMode: ZoomMode =
    xAxisMode === "custom" || xAxisMode === "currentCustom" ? "xy" : "x";

  const onWheel = useCallback(
    (event: React.WheelEvent<HTMLElement>) => {
      if (!coordinator) {
        return;
      }

      const effectiveDeltaY = resolveWheelZoomDelta({
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        shiftKey: event.shiftKey,
      });
      if (effectiveDeltaY == undefined) {
        return;
      }

      const boundingRect = event.currentTarget.getBoundingClientRect();
      const resolution = resolveWheelZoomTarget({
        point: {
          x: event.clientX - boundingRect.left,
          y: event.clientY - boundingRect.top,
        },
        scales: coordinator.getLatestScales(),
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        legacyZoomMode: legacyZoomModeRef.current,
        defaultMode: defaultWheelZoomMode,
        secondaryYAxis: secondaryYAxisMode,
        aspectRatioMode,
      });

      coordinator.addInteractionEvent({
        type: "wheel",
        cancelable: false,
        deltaY: effectiveDeltaY,
        deltaX: event.deltaX,
        clientX: event.clientX,
        clientY: event.clientY,
        boundingClientRect: boundingRect.toJSON(),
        zoomMode: resolution.mode,
        yAxisTarget: resolution.yAxisTarget,
        lockAspectRatio: resolution.lockAspectRatio,
      });
    },
    [aspectRatioMode, coordinator, defaultWheelZoomMode, secondaryYAxisMode],
  );

  const mousePresentRef = useRef(false);

  const buildTooltip = useMemo(() => {
    return debouncePromise(async (args: ElementAtPixelArgs) => {
      const scales = coordinator?.getLatestScales();
      const inChartArea =
        scales != undefined &&
        args.canvasX >= scales.chartArea.left &&
        args.canvasX <= scales.chartArea.right &&
        args.canvasY >= scales.chartArea.top &&
        args.canvasY <= scales.chartArea.bottom;
      const hoverX =
        xAxisMode === "timestamp" && coordinator
          ? coordinator.getXValueAtPixel(args.canvasX)
          : undefined;
      const shouldQueryLatched =
        xAxisMode === "timestamp" &&
        inChartArea &&
        coordinator != undefined &&
        hoverX != undefined &&
        Number.isFinite(hoverX);

      const [elements, latchedValues] = await Promise.all([
        renderer?.getElementsAtPixel({
          x: args.canvasX,
          y: args.canvasY,
        }),
        shouldQueryLatched ? coordinator.getLatchedValuesAtX(hoverX) : Promise.resolve([]),
      ]);

      if (!isMounted()) {
        return;
      }

      // Looking up a tooltip is an async operation so the mouse might leave the component while
      // that is happening and we need to avoid showing a tooltip.
      if (!mousePresentRef.current) {
        setHoveredChartSeriesIndex(undefined);
        setActiveTooltip(undefined);
        return;
      }

      const directElements = elements ?? [];
      const closestElement = directElements[0];
      if (
        closestElement != undefined &&
        (closestElement.distancePx == undefined ||
          closestElement.distancePx <= HOVER_HIGHLIGHT_MAX_DISTANCE_PX)
      ) {
        setHoveredChartSeriesIndex(closestElement.configIndex);
      } else {
        setHoveredChartSeriesIndex(undefined);
      }

      if (directElements.length === 0 && latchedValues.length === 0) {
        setActiveTooltip(undefined);
        return;
      }

      // Format the hovered playback timestamp using the global display mode
      let playbackTimeString: string | undefined = undefined;
      if (xAxisMode === "timestamp" && hoverX != undefined) {
        const {
          playerState: { activeData: { startTime: start } = {} },
        } = getMessagePipelineState();

        if (start && hoverX >= 0) {
          const absoluteTime = addTimes(start, fromSec(hoverX));
          playbackTimeString = formatTime(absoluteTime);
        }
      }

      const tooltipItems: TimeBasedChartTooltipData[] = [];
      const hitConfigIndices = new Set<number>();

      for (const element of directElements) {
        const value = element.data.value ?? element.data.y;
        const tooltipValue = typeof value === "object" && isTime(value) ? toSec(value) : value;
        hitConfigIndices.add(element.configIndex);

        tooltipItems.push({
          configIndex: element.configIndex,
          value: tooltipValue,
          timeLabel: playbackTimeString,
        });
      }

      if (hoverX != undefined && Number.isFinite(hoverX)) {
        for (const latched of latchedValues) {
          if (hitConfigIndices.has(latched.configIndex)) {
            continue;
          }
          const tooltipValue =
            typeof latched.value === "object" && isTime(latched.value)
              ? toSec(latched.value)
              : latched.value;
          const ageSeconds = Math.max(0, hoverX - latched.x);
          tooltipItems.push({
            configIndex: latched.configIndex,
            value: tooltipValue,
            timeLabel: playbackTimeString,
            latched: true,
            latchedAgeLabel: t("latchedAgo", { age: formatLatchedAge(ageSeconds) }),
          });
        }
      }

      if (tooltipItems.length === 0) {
        setActiveTooltip(undefined);
        return;
      }

      setActiveTooltip({
        x: args.clientX,
        y: args.clientY,
        data: tooltipItems,
      });
    });
  }, [renderer, isMounted, xAxisMode, coordinator, getMessagePipelineState, formatTime, t]);

  // Extract the bounding client rect from currentTarget before calling the debounced function
  // because react re-uses the SyntheticEvent objects.
  const onMouseMove = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      mousePresentRef.current = true;
      const boundingRect = event.currentTarget.getBoundingClientRect();
      const canvasX = event.clientX - boundingRect.left;
      const canvasY = event.clientY - boundingRect.top;

      if (boxZoomDragRef.current != undefined) {
        return;
      }

      const nextRegion = getAxisRegionAtPoint(
        { x: canvasX, y: canvasY },
        coordinator?.getLatestScales(),
        { secondaryYAxis: secondaryYAxisMode },
      );
      setHoveredAxisRegion((prev) => (prev === nextRegion ? prev : nextRegion));

      buildTooltip({
        clientX: event.clientX,
        clientY: event.clientY,
        canvasX,
        canvasY,
      });

      if (!coordinator) {
        return;
      }

      const seconds = coordinator.getXValueAtPixel(canvasX);

      setHoverValue({
        componentId: subscriberId,
        value: seconds,
        type: xAxisMode === "timestamp" ? "PLAYBACK_SECONDS" : "OTHER",
      });
    },
    [buildTooltip, coordinator, secondaryYAxisMode, setHoverValue, subscriberId, xAxisMode],
  );

  const onMouseOut = useCallback(() => {
    mousePresentRef.current = false;
    setHoveredAxisRegion("chart");
    setHoveredChartSeriesIndex(undefined);
    setActiveTooltip(undefined);
    clearHoverValue(subscriberId);
  }, [clearHoverValue, subscriberId]);

  const cancelBoxZoomDrag = useCallback((options?: { suppressTrailingClick?: boolean }) => {
    if (boxZoomDragRef.current == undefined) {
      return;
    }
    boxZoomDragRef.current = undefined;
    setBoxZoomDrag(undefined);
    draggingRef.current = false;
    if (options?.suppressTrailingClick === true) {
      suppressNextClickRef.current = true;
    }
  }, []);

  const exitBoxZoomMode = useCallback(
    (options?: { suppressTrailingClick?: boolean }) => {
      cancelBoxZoomDrag(options);
      setIsBoxZoomActive(false);
    },
    [cancelBoxZoomDrag],
  );

  const toggleBoxZoom = useCallback(() => {
    setIsBoxZoomActive((prev) => {
      if (prev) {
        cancelBoxZoomDrag();
        return false;
      }
      setIsMeasureMode(false);
      return true;
    });
  }, [cancelBoxZoomDrag]);

  const clearMeasurement = useCallback(() => {
    measurementRevision.current++;
    setMeasurementPoints([]);
    setIsMeasureMode(false);
  }, []);

  const toggleMeasureMode = useCallback(() => {
    setIsMeasureMode((prev) => {
      if (prev) {
        return false;
      }
      exitBoxZoomMode();
      return true;
    });
  }, [exitBoxZoomMode]);

  useEffect(() => {
    const handleWindowBlur = () => {
      cancelBoxZoomDrag();
      legacyZoomModeRef.current = "x";
    };
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [cancelBoxZoomDrag]);

  useEffect(() => {
    cancelBoxZoomDrag();
    setHoveredChartSeriesIndex(undefined);
  }, [cancelBoxZoomDrag, coordinator]);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      suppressNextClickRef.current = false;
      if (!isBoxZoomActiveRef.current || event.button !== 0 || !coordinator) {
        return;
      }
      const scales = coordinator.getLatestScales();
      if (!scales) {
        return;
      }

      const boundingRect = event.currentTarget.getBoundingClientRect();
      const start = clampPointToChartArea(
        {
          x: event.clientX - boundingRect.left,
          y: event.clientY - boundingRect.top,
        },
        scales.chartArea,
      );
      event.currentTarget.setPointerCapture(event.pointerId);
      draggingRef.current = true;
      setHoveredChartSeriesIndex(undefined);
      setActiveTooltip(undefined);
      clearHoverValue(subscriberId);
      setBoxZoomDrag({
        pointerId: event.pointerId,
        start,
        current: start,
        mode: resolveBoxZoomMode({
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          aspectRatioMode: aspectRatioModeRef.current,
        }),
      });
    },
    [clearHoverValue, coordinator, subscriberId],
  );

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      const drag = boxZoomDragRef.current;
      if (drag?.pointerId !== event.pointerId || !coordinator) {
        return;
      }
      const scales = coordinator.getLatestScales();
      if (!scales) {
        return;
      }

      const boundingRect = event.currentTarget.getBoundingClientRect();
      const current = clampPointToChartArea(
        {
          x: event.clientX - boundingRect.left,
          y: event.clientY - boundingRect.top,
        },
        scales.chartArea,
      );
      const mode = resolveBoxZoomMode({
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        aspectRatioMode: aspectRatioModeRef.current,
      });
      setBoxZoomDrag((prev) =>
        prev?.pointerId === event.pointerId ? { ...prev, current, mode } : prev,
      );
    },
    [coordinator],
  );

  const onPointerUp = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      const drag = boxZoomDragRef.current;
      if (drag?.pointerId !== event.pointerId) {
        return;
      }
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }

      const scales = coordinator?.getLatestScales();
      boxZoomDragRef.current = undefined;
      setBoxZoomDrag(undefined);

      if (scales && coordinator) {
        const boundingRect = event.currentTarget.getBoundingClientRect();
        const end = clampPointToChartArea(
          {
            x: event.clientX - boundingRect.left,
            y: event.clientY - boundingRect.top,
          },
          scales.chartArea,
        );
        const currentAspectRatioMode = aspectRatioModeRef.current;
        const mode = resolveBoxZoomMode({
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          aspectRatioMode: currentAspectRatioMode,
        });
        const bounds = computeBoxZoomBounds({
          start: drag.start,
          end,
          scales,
          mode,
          aspectRatioMode: currentAspectRatioMode,
        });
        if (bounds) {
          coordinator.setInteractionBounds(bounds);
          setIsBoxZoomActive(false);
        }
      }

      // Delay clearing draggingRef so the trailing click event does not trigger click-to-seek.
      setTimeout(() => {
        draggingRef.current = false;
      }, 0);
    },
    [coordinator],
  );

  const onPointerCancel = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      const drag = boxZoomDragRef.current;
      if (drag?.pointerId !== event.pointerId) {
        return;
      }
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      cancelBoxZoomDrag();
    },
    [cancelBoxZoomDrag],
  );

  const { colorsByDatasetIndex, labelsByDatasetIndex } = useMemo(() => {
    const labels: Record<string, string> = {};
    const colors: Record<string, string> = {};

    for (let idx = 0; idx < config.paths.length; ++idx) {
      const item = config.paths[idx]!;
      labels[idx] = item.label ?? item.value;
      colors[idx] = getLineColor(item.color, idx);
    }

    return {
      colorsByDatasetIndex: colors,
      labelsByDatasetIndex: labels,
    };
  }, [config.paths]);

  const highlightedSeriesIndex = hoveredLegendSeriesIndex ?? hoveredChartSeriesIndex;

  useEffect(() => {
    coordinator?.setHighlightedSeriesIndex(highlightedSeriesIndex);
  }, [coordinator, highlightedSeriesIndex]);

  const numSeries = config.paths.length;
  const tooltipContent = useMemo(() => {
    return activeTooltip ? (
      <TimeBasedChartTooltipContent
        content={activeTooltip.data}
        multiDataset={numSeries > 1}
        colorsByConfigIndex={colorsByDatasetIndex}
        labelsByConfigIndex={labelsByDatasetIndex}
        highlightedConfigIndex={highlightedSeriesIndex}
      />
    ) : undefined;
  }, [
    activeTooltip,
    colorsByDatasetIndex,
    highlightedSeriesIndex,
    labelsByDatasetIndex,
    numSeries,
  ]);

  // panning
  useEffect(() => {
    if (!canvasDiv || !coordinator) {
      return;
    }

    const hammerManager = new Hammer.Manager(canvasDiv);
    const threshold = 10;
    const panRecognizer = new Hammer.Pan({ threshold, enable: !isBoxZoomActiveRef.current });
    hammerManager.add(panRecognizer);
    panRecognizerRef.current = panRecognizer;

    hammerManager.on("panstart", (event) => {
      if (isBoxZoomActiveRef.current) {
        return;
      }
      draggingRef.current = true;
      const boundingRect = event.target.getBoundingClientRect();
      coordinator.addInteractionEvent({
        type: "panstart",
        cancelable: false,
        deltaY: event.deltaY,
        deltaX: event.deltaX,
        center: {
          x: event.center.x,
          y: event.center.y,
        },
        boundingClientRect: boundingRect.toJSON(),
      });
    });

    hammerManager.on("panmove", (event) => {
      if (isBoxZoomActiveRef.current) {
        return;
      }
      const boundingRect = event.target.getBoundingClientRect();
      coordinator.addInteractionEvent({
        type: "panmove",
        cancelable: false,
        deltaY: event.deltaY,
        deltaX: event.deltaX,
        boundingClientRect: boundingRect.toJSON(),
      });
    });

    hammerManager.on("panend", (event) => {
      if (isBoxZoomActiveRef.current) {
        return;
      }
      const boundingRect = event.target.getBoundingClientRect();
      coordinator.addInteractionEvent({
        type: "panend",
        cancelable: false,
        deltaY: event.deltaY,
        deltaX: event.deltaX,
        boundingClientRect: boundingRect.toJSON(),
      });

      // We need to do this a little bit later so that the onClick handler still sees
      // draggingRef.current===true and can skip the seek.
      setTimeout(() => {
        draggingRef.current = false;
      }, 0);
    });

    return () => {
      panRecognizerRef.current = undefined;
      hammerManager.destroy();
    };
  }, [canvasDiv, coordinator]);

  useEffect(() => {
    panRecognizerRef.current?.set({ enable: !isBoxZoomActive });
  }, [isBoxZoomActive]);

  const rangePlanningInputs = useDeepMemo({
    paths: series.map(({ enabled, timestampMethod, value }) => ({
      enabled,
      timestampMethod,
      value,
    })),
    globalVariables,
    xAxisMode,
    xAxisPath: xAxisPath == undefined ? undefined : { value: xAxisPath.value },
  });
  const subscriptionPlans = useMemo(
    () =>
      planPlotSubscriptions({
        paths: rangePlanningInputs.paths,
        globalVariables: rangePlanningInputs.globalVariables,
        xAxisMode: rangePlanningInputs.xAxisMode,
        xAxisPath: rangePlanningInputs.xAxisPath,
      }),
    [rangePlanningInputs],
  );
  const rangeGenerationRef = useRef(0);
  const historySourceRef = useRef<{
    playerId: string | undefined;
    startSec: number | undefined;
    startNsec: number | undefined;
  }>(undefined);
  const subscriptionPlansRef = useRef(subscriptionPlans);
  const rangeManagerRef = useRef<{ apply: () => void }>(undefined);

  // Replay timestamp and accumulated custom-x plots stream finite history directly into the
  // Dataset worker. Every topic negotiates range support independently so script output and older
  // Players retain full preload. The manager lives for one history source (player, start time,
  // builder); plan changes reconcile against it below instead of restarting every iterator.
  useEffect(() => {
    const generation = ++rangeGenerationRef.current;
    const timestampBuilder =
      datasetsBuilder instanceof TimestampDatasetsBuilder ? datasetsBuilder : undefined;
    const customBuilder =
      datasetsBuilder instanceof CustomDatasetsBuilder ? datasetsBuilder : undefined;
    const rangeBuilder =
      xAxisMode === "timestamp"
        ? timestampBuilder
        : xAxisMode === "custom"
          ? customBuilder
          : undefined;
    const usesRangeHistory = xAxisMode === "timestamp" || xAxisMode === "custom";
    // Reassigned on every applied plan so long-lived iterator callbacks see the current set.
    let customXAxisTopics = new Set<string>();

    const manager = new PlotRangeSubscriptionManager({
      attemptRanges: usesRangeHistory && !isLivePlayer && rangeBuilder != undefined,
      subscribeMessageRange: rangeStartTime == undefined ? undefined : subscribeMessageRange,
      onIteratorStart: async (topic, iteratorGeneration) => {
        const reset = await rangeBuilder?.resetRangeTopic(topic, iteratorGeneration);
        if (reset !== true || rangeGenerationRef.current !== iteratorGeneration) {
          return;
        }
        // Every successful reset cleared worker storage, so the canvas must refresh even when
        // the replacement iterator later yields nothing; otherwise the previous iterator's
        // points would stay on screen. The x range only applies to custom x-axis topics.
        let xRange;
        if (customBuilder != undefined && customXAxisTopics.has(topic)) {
          xRange = await customBuilder.getXRange();
          if (rangeGenerationRef.current !== iteratorGeneration) {
            return;
          }
        }
        coordinatorRef.current?.handleRangeDataUpdated(xRange);
      },
      onRangeBatch: async (topic, batch, batchGeneration) => {
        if (
          rangeBuilder == undefined ||
          rangeStartTime == undefined ||
          rangeGenerationRef.current !== batchGeneration
        ) {
          return;
        }
        const appended = await rangeBuilder.appendRangeMessageBatch(
          topic,
          batch,
          rangeStartTime,
          batchGeneration,
        );
        if (appended && rangeGenerationRef.current === batchGeneration) {
          const xRange =
            customBuilder != undefined && customXAxisTopics.has(topic)
              ? await customBuilder.getXRange()
              : undefined;
          if (rangeGenerationRef.current === batchGeneration) {
            coordinatorRef.current?.handleRangeDataUpdated(xRange);
          }
        }
      },
      onTopicFallback: async ({ generation: failedGeneration, subscriptions, topic }) => {
        if (rangeBuilder == undefined || rangeGenerationRef.current !== failedGeneration) {
          return true;
        }
        const released = await rangeBuilder.releaseRangeTopic(topic, failedGeneration);
        if (rangeGenerationRef.current !== failedGeneration) {
          return true;
        }
        if (!released) {
          return false;
        }
        setSubscriptions(subscriberId, subscriptions);
        // Re-feed cached blocks after releasing range ownership; otherwise a quiet fallback topic
        // stays empty until the Player happens to emit a new state.
        coordinatorRef.current?.handlePlayerState(getMessagePipelineState().playerState);
        coordinatorRef.current?.handleRangeDataUpdated();
        return true;
      },
      onError: (error) => {
        handleWorkerError(
          new ErrorEvent("error", {
            error,
            message: `Failed to load plot range history: ${String(error)}`,
          }),
        );
      },
    });

    let appliedPlans: readonly PlotTopicSubscriptionPlan[] | undefined;
    const apply = () => {
      const plans = subscriptionPlansRef.current;
      if (rangeGenerationRef.current !== generation || plans === appliedPlans) {
        return;
      }
      appliedPlans = plans;
      customXAxisTopics = new Set(
        plans.flatMap((plan) =>
          plan.rangeRequest?.includesXAxis === true ? [plan.rangeRequest.topic] : [],
        ),
      );
      let markHistoryReady!: (value: number) => void;
      const historyReady = new Promise<number>((resolve) => {
        markHistoryReady = resolve;
      });
      const running = manager.update(plans, historyReady);

      if (rangeBuilder != undefined) {
        const currentOnlyTopics = new Set<string>();
        if (usesRangeHistory && isLivePlayer) {
          for (const plan of plans) {
            if (plan.rangeRequest != undefined) {
              currentOnlyTopics.add(plan.rangeRequest.topic);
            }
          }
        }
        const previousSource = historySourceRef.current;
        let resetAll = true;
        if (previousSource != undefined) {
          resetAll =
            previousSource.playerId !== playerId ||
            previousSource.startSec !== rangeStartTime?.sec ||
            previousSource.startNsec !== rangeStartTime?.nsec;
        }
        historySourceRef.current = {
          playerId,
          startSec: rangeStartTime?.sec,
          startNsec: rangeStartTime?.nsec,
        };
        rangeBuilder.setHistoryTopics(running.rangeTopics, currentOnlyTopics, generation, {
          resetAll,
        });
        markHistoryReady(generation);
        // The player-state effect runs before this history-ownership effect. Re-feed its snapshot
        // after a reset so a quiet live source or a block-fallback topic is not left blank until
        // the Player emits again.
        coordinatorRef.current?.handlePlayerState(getMessagePipelineState().playerState);
        coordinatorRef.current?.handleRangeDataUpdated();
      } else {
        markHistoryReady(generation);
      }
      setSubscriptions(subscriberId, running.subscriptions);
    };

    rangeManagerRef.current = { apply };
    apply();

    return () => {
      if (rangeManagerRef.current?.apply === apply) {
        rangeManagerRef.current = undefined;
      }
      if (rangeGenerationRef.current === generation) {
        rangeGenerationRef.current += 1;
      }
      manager.cancel();
    };
  }, [
    datasetsBuilder,
    getMessagePipelineState,
    handleWorkerError,
    isLivePlayer,
    playerId,
    rangeStartTime,
    setSubscriptions,
    subscribeMessageRange,
    subscriberId,
    xAxisMode,
  ]);

  // Series edits, path changes, and global-variable updates reconcile against the running manager:
  // only topics whose extracted history changed restart their range scan; sibling topics keep
  // their loaded history and live iterators.
  useEffect(() => {
    subscriptionPlansRef.current = subscriptionPlans;
    rangeManagerRef.current?.apply();
  }, [subscriptionPlans]);

  // Only unsubscribe on unmount so that when the above subscriber effect dependencies change we
  // don't transition to unsubscribing all to then re-subscribe.
  useEffect(() => {
    return () => {
      setSubscriptions(subscriberId, []);
    };
  }, [subscriberId, setSubscriptions]);

  const globalBounds = useTimelineInteractionState(selectGlobalBounds);
  const setGlobalBounds = useTimelineInteractionState(selectSetGlobalBounds);

  const shouldSync = xAxisMode === "timestamp" && config.isSynced;
  const shouldSyncXYTimeWindow = xAxisMode === "custom" && config.isSynced;

  useEffect(() => {
    if (globalBounds?.sourceId === subscriberId || !shouldSync) {
      return;
    }

    coordinator?.setGlobalBounds(globalBounds);
  }, [coordinator, globalBounds, shouldSync, subscriberId]);

  useEffect(() => {
    if (!coordinator) {
      return;
    }
    if (!shouldSyncXYTimeWindow || globalBounds == undefined) {
      coordinator.setSyncedTimeBounds(undefined);
      return;
    }
    coordinator.setSyncedTimeBounds({ min: globalBounds.min, max: globalBounds.max });
  }, [coordinator, globalBounds, shouldSyncXYTimeWindow]);

  useEffect(() => {
    if (!coordinator) {
      setCanReset(false);
      return;
    }

    coordinator.on("viewportChange", setCanReset);
    return () => {
      coordinator.off("viewportChange", setCanReset);
      setCanReset(false);
    };
  }, [coordinator]);

  useEffect(() => {
    if (!coordinator || !shouldSync) {
      return;
    }

    const onTimeseriesBounds = (newBounds: Immutable<Bounds1D>) => {
      setGlobalBounds({
        min: newBounds.min,
        max: newBounds.max,
        sourceId: subscriberId,
        userInteraction: true,
      });
    };
    coordinator.on("timeseriesBounds", onTimeseriesBounds);
    return () => {
      coordinator.off("timeseriesBounds", onTimeseriesBounds);
    };
  }, [coordinator, setGlobalBounds, shouldSync, subscriberId]);

  const onResetView = useCallback(() => {
    if (!coordinator) {
      return;
    }

    coordinator.resetBounds();

    if (shouldSync) {
      setGlobalBounds(undefined);
    }
  }, [coordinator, setGlobalBounds, shouldSync]);

  const toggleLegend = useCallback(() => {
    saveConfig({ showLegend: !showLegend });
  }, [saveConfig, showLegend]);

  const toggleAspectRatioLock = useCallback(() => {
    saveConfig((prevConfig) => ({
      ...prevConfig,
      aspectRatioMode: resolvePlotAspectRatioMode(prevConfig) === "equal" ? "independent" : "equal",
    }));
  }, [saveConfig]);

  const isShortcutTarget = useCallback(() => {
    if (activeHoveredPlotPanelId != undefined) {
      return activeHoveredPlotPanelId === panelId;
    }
    return getSelectedPanelIds().includes(panelId);
  }, [getSelectedPanelIds, panelId]);

  const hoveredValuesBySeriesIndex = useMemo(() => {
    if (!config.showPlotValuesInLegend) {
      return;
    }

    if (!activeTooltip?.data) {
      return;
    }

    const values = new Array(config.paths.length).fill(undefined);
    for (const item of activeTooltip.data) {
      values[item.configIndex] ??= item.value;
    }

    return values;
  }, [activeTooltip, config.paths.length, config.showPlotValuesInLegend]);

  const { keyDownHandlers, keyUpHandlers } = useMemo(() => {
    const syncDragModifiers = (event: KeyboardEvent) => {
      if (boxZoomDragRef.current != undefined) {
        const nextMode = resolveBoxZoomMode({
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          aspectRatioMode: aspectRatioModeRef.current,
        });
        setBoxZoomDrag((prev) => (prev ? { ...prev, mode: nextMode } : prev));
      }
      return false;
    };

    return {
      keyDownHandlers: {
        KeyZ: (event: KeyboardEvent) => {
          if (
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.shiftKey ||
            !isShortcutTarget()
          ) {
            return false;
          }
          toggleBoxZoom();
          return true;
        },
        KeyM: (event: KeyboardEvent) => {
          if (
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.shiftKey ||
            !isShortcutTarget()
          ) {
            return false;
          }
          toggleMeasureMode();
          return true;
        },
        KeyR: (event: KeyboardEvent) => {
          if (
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.shiftKey ||
            !isShortcutTarget()
          ) {
            return false;
          }
          onResetView();
          return true;
        },
        Escape: () => {
          if (!isShortcutTarget() && boxZoomDragRef.current == undefined) {
            return false;
          }
          if (isBoxZoomActiveRef.current || boxZoomDragRef.current != undefined) {
            exitBoxZoomMode({ suppressTrailingClick: true });
            return true;
          }
          if (isMeasureModeRef.current || measurementPointsRef.current.length > 0) {
            clearMeasurement();
            return true;
          }
          return false;
        },
        KeyV: (event: KeyboardEvent) => {
          if (event.metaKey || event.ctrlKey || event.altKey || !isShortcutTarget()) {
            return false;
          }
          legacyZoomModeRef.current = "y";
          return true;
        },
        KeyB: (event: KeyboardEvent) => {
          if (event.metaKey || event.ctrlKey || event.altKey || !isShortcutTarget()) {
            return false;
          }
          legacyZoomModeRef.current = "xy";
          return true;
        },
        Alt: syncDragModifiers,
        Shift: syncDragModifiers,
      },
      keyUpHandlers: {
        KeyV: () => {
          legacyZoomModeRef.current = "x";
          return false;
        },
        KeyB: () => {
          legacyZoomModeRef.current = "x";
          return false;
        },
        Alt: syncDragModifiers,
        Shift: syncDragModifiers,
      },
    };
  }, [
    clearMeasurement,
    exitBoxZoomMode,
    isShortcutTarget,
    onResetView,
    toggleBoxZoom,
    toggleMeasureMode,
  ]);

  const toolbarIcons = useMemo(
    () => (
      <>
        <ToolbarIconButton
          data-testid="plot-box-zoom-button"
          className={isBoxZoomActive ? classes.toolbarButtonActive : undefined}
          title={isBoxZoomActive ? `${t("cancelZoomTool")} (Esc)` : `${t("zoomTool")} (Z)`}
          aria-label={t("zoomTool")}
          aria-pressed={isBoxZoomActive}
          onClick={toggleBoxZoom}
        >
          {isBoxZoomActive ? <ZoomIn20Filled /> : <ZoomIn20Regular />}
        </ToolbarIconButton>
        <ToolbarIconButton
          data-testid="plot-measure-button"
          className={isMeasureMode ? classes.toolbarButtonActive : undefined}
          title={isMeasureMode ? `${t("exitMeasureTool")} (Esc)` : `${t("measureTool")} (M)`}
          aria-label={t("measureTool")}
          aria-pressed={isMeasureMode}
          onClick={toggleMeasureMode}
        >
          {isMeasureMode ? <Ruler20Filled /> : <Ruler20Regular />}
        </ToolbarIconButton>
        {isXYMode && (
          <ToolbarIconButton
            data-testid="plot-aspect-ratio-button"
            className={aspectRatioMode === "equal" ? classes.toolbarButtonActive : undefined}
            title={aspectRatioMode === "equal" ? t("unlockAspectRatio") : t("lockAspectRatio")}
            aria-label={aspectRatioMode === "equal" ? t("unlockAspectRatio") : t("lockAspectRatio")}
            aria-pressed={aspectRatioMode === "equal"}
            onClick={toggleAspectRatioLock}
          >
            {aspectRatioMode === "equal" ? <RatioOneToOne20Filled /> : <RatioOneToOne20Regular />}
          </ToolbarIconButton>
        )}
        <ToolbarIconButton
          data-testid="plot-reset-view-button"
          title={`${t("resetView")} (R)`}
          aria-label={t("resetView")}
          disabled={!canReset}
          onClick={onResetView}
        >
          <ArrowReset20Regular />
        </ToolbarIconButton>
        {legendDisplay !== "none" && (
          <ToolbarIconButton
            data-testid="plot-legend-toggle-button"
            className={showLegend ? classes.toolbarButtonActive : undefined}
            title={showLegend ? t("hideLegend") : t("showLegend")}
            aria-label={showLegend ? t("hideLegend") : t("showLegend")}
            aria-pressed={showLegend}
            onClick={toggleLegend}
          >
            {showLegend ? <TextBulletListLtr20Filled /> : <TextBulletListLtr20Regular />}
          </ToolbarIconButton>
        )}
      </>
    ),
    [
      aspectRatioMode,
      canReset,
      classes.toolbarButtonActive,
      isBoxZoomActive,
      isMeasureMode,
      isXYMode,
      legendDisplay,
      onResetView,
      showLegend,
      t,
      toggleAspectRatioLock,
      toggleBoxZoom,
      toggleLegend,
      toggleMeasureMode,
    ],
  );

  const canvasCursor = useMemo(() => {
    if (boxZoomDrag != undefined || isMeasureMode) {
      return "crosshair";
    }
    if (isBoxZoomActive) {
      return "zoom-in";
    }
    if (hoveredAxisRegion === "x") {
      return "ew-resize";
    }
    if (hoveredAxisRegion === "y" || hoveredAxisRegion === "y1") {
      return "ns-resize";
    }
    return "crosshair";
  }, [boxZoomDrag, hoveredAxisRegion, isBoxZoomActive, isMeasureMode]);

  const formatMeasurementXValue = useCallback(
    (x: number): string => {
      if (xAxisMode === "timestamp") {
        const {
          playerState: { activeData: { startTime: start } = {} },
        } = getMessagePipelineState();
        if (start && x >= 0) {
          return formatTime(addTimes(start, fromSec(x)));
        }
      }
      return formatMeasurementNumber(x);
    },
    [formatTime, getMessagePipelineState, xAxisMode],
  );

  const onCanvasDoubleClick = useCallback(() => {
    if (isMeasureModeRef.current) {
      return;
    }
    onResetView();
  }, [onResetView]);

  const latestScales = coordinator?.getLatestScales();
  const boxZoomRect = useMemo(() => {
    if (!boxZoomDrag || !latestScales) {
      return undefined;
    }
    return computeBoxZoomRect({
      start: boxZoomDrag.start,
      end: boxZoomDrag.current,
      chartArea: latestScales.chartArea,
      mode: boxZoomDrag.mode,
    });
  }, [boxZoomDrag, latestScales]);

  const handlePanelPointerEnter = useCallback(() => {
    activeHoveredPlotPanelId = panelId;
  }, [panelId]);

  const handlePanelPointerLeave = useCallback(() => {
    if (activeHoveredPlotPanelId === panelId) {
      activeHoveredPlotPanelId = undefined;
    }
  }, [panelId]);

  return (
    <Stack
      flex="auto"
      alignItems="center"
      justifyContent="center"
      overflow="hidden"
      position="relative"
      onPointerEnter={handlePanelPointerEnter}
      onPointerLeave={handlePanelPointerLeave}
    >
      <PanelToolbar additionalIcons={toolbarIcons} />
      {xAxisMode === "timestamp" && timeFormat === "REL" && (
        <Typography variant="caption" className={classes.layout1}>
          {t("general:relativeTimeSeconds")}
        </Typography>
      )}
      <Stack
        direction={legendDisplay === "top" ? "column" : "row"}
        flex="auto"
        fullWidth
        style={{ height: `calc(100% - ${PANEL_TOOLBAR_MIN_HEIGHT}px)` }}
        position="relative"
      >
        {/* Pass stable values here for properties when not showing values so that the legend memoization remains stable. */}
        {legendDisplay !== "none" && (
          <PlotLegend
            coordinator={coordinator}
            legendDisplay={legendDisplay}
            onClickPath={onClickPath}
            paths={series}
            saveConfig={saveConfig}
            showLegend={showLegend}
            sidebarDimension={sidebarDimension}
            showValues={config.showPlotValuesInLegend}
            hoveredValuesBySeriesIndex={hoveredValuesBySeriesIndex}
            highlightedSeriesIndex={highlightedSeriesIndex}
            onHoverSeries={setHoveredLegendSeriesIndex}
          />
        )}
        <Tooltip
          arrow={false}
          classes={{ tooltip: classes.tooltip }}
          open={tooltipContent != undefined && boxZoomDrag == undefined}
          placement="right"
          title={tooltipContent ?? <></>}
          disableInteractive
          followCursor
          slots={{
            transition: Fade,
          }}
          slotProps={{
            transition: { timeout: 0 },
          }}
        >
          <div className={classes.verticalBarWrapper}>
            <div
              className={classes.canvasDiv}
              style={{ cursor: canvasCursor }}
              ref={setCanvasDiv}
              onWheel={onWheel}
              onMouseMove={onMouseMove}
              onMouseOut={onMouseOut}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerCancel}
              onClick={onClick}
              onDoubleClick={onCanvasDoubleClick}
            />
            {boxZoomRect && (
              <div
                data-testid="plot-box-zoom-rect"
                className={classes.boxZoomRect}
                style={{
                  left: boxZoomRect.left,
                  top: boxZoomRect.top,
                  width: boxZoomRect.width,
                  height: boxZoomRect.height,
                }}
              />
            )}
            {measurementPoints.length > 0 && (
              <PlotMeasurementOverlay
                coordinator={coordinator}
                points={measurementPoints}
                xAxisMode={xAxisMode}
                colorsByConfigIndex={colorsByDatasetIndex}
                labelsByConfigIndex={labelsByDatasetIndex}
                formatXValue={formatMeasurementXValue}
                legendDisplay={legendDisplay}
                onClear={clearMeasurement}
              />
            )}
            <VerticalBars
              coordinator={coordinator}
              hoverComponentId={subscriberId}
              xAxisIsPlaybackTime={xAxisMode === "timestamp"}
            />
          </div>
        </Tooltip>
        <PanelContextMenu getItems={getPanelContextMenuItems} />
      </Stack>
      <KeyListener global keyDownHandlers={keyDownHandlers} keyUpHandlers={keyUpHandlers} />
    </Stack>
  );
}
