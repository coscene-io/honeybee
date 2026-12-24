// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Button, Tooltip, Fade, Typography, buttonClasses, useTheme } from "@mui/material";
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
import Stack from "@foxglove/studio-base/components/Stack";
import TimeBasedChartTooltipContent, {
  TimeBasedChartTooltipData,
} from "@foxglove/studio-base/components/TimeBasedChart/TimeBasedChartTooltipContent";
import {
  TimelineInteractionStateStore,
  useClearHoverValue,
  useSetHoverValue,
  useTimelineInteractionState,
} from "@foxglove/studio-base/context/TimelineInteractionStateContext";
import { usePlaybackTimeFormat } from "@foxglove/studio-base/hooks";
import useGlobalVariables from "@foxglove/studio-base/hooks/useGlobalVariables";
import { useCommandHandlers } from "@foxglove/studio-base/keybindings/KeybindingsContext";
import { VerticalBars } from "@foxglove/studio-base/panels/Plot/VerticalBars";
import { Bounds1D } from "@foxglove/studio-base/types/Bounds";
import { SaveConfig } from "@foxglove/studio-base/types/panels";
import { PANEL_TITLE_CONFIG_KEY } from "@foxglove/studio-base/util/layout";
import { getLineColor } from "@foxglove/studio-base/util/plotColors";

import { OffscreenCanvasRenderer } from "./OffscreenCanvasRenderer";
import { PlotCoordinator } from "./PlotCoordinator";
import { PlotLegend } from "./PlotLegend";
import { CurrentCustomDatasetsBuilder } from "./builders/CurrentCustomDatasetsBuilder";
import { CustomDatasetsBuilder } from "./builders/CustomDatasetsBuilder";
import { IDatasetsBuilder } from "./builders/IDatasetsBuilder";
import { IndexDatasetsBuilder } from "./builders/IndexDatasetsBuilder";
import { TimestampDatasetsBuilder } from "./builders/TimestampDatasetsBuilder";
import { normalizePlotXAxisVal, PlotConfig } from "./config";
import { downloadCSV, guardCsvDataChunkSource } from "./csv";
import {
  planPlotSubscriptions,
  PlotRangeSubscriptionManager,
  PlotTopicSubscriptionPlan,
} from "./rangeSubscriptions";
import { DEFAULT_PATH, usePlotPanelSettings } from "./settings";

export const defaultSidebarDimension = 240;

const useStyles = makeStyles()((theme) => ({
  tooltip: {
    maxWidth: "none",
  },

  resetZoomButton: {
    pointerEvents: "none",
    position: "absolute",
    display: "flex",
    justifyContent: "flex-end",
    paddingInline: theme.spacing(1),
    right: 0,
    left: 0,
    bottom: 0,
    width: "100%",
    paddingBottom: theme.spacing(4),

    [`.${buttonClasses.root}`]: {
      pointerEvents: "auto",
    },
  },

  canvasDiv: {
    width: "100%",
    height: "100%",
    overflow: "hidden",
    cursor: "crosshair",
    outline: "none",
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

  const { setMessagePathDropConfig } = usePanelContext();
  const draggingRef = useRef(false);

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

  const onClickPath = useCallback((index: number) => {
    setFocusedPath(["paths", String(index)]);
  }, []);

  const getMessagePipelineState = useMessagePipelineGetter();
  const onClick = useCallback(
    (event: React.MouseEvent<HTMLElement>): void => {
      // If we started a drag we should not register a seek
      if (draggingRef.current) {
        return;
      }

      // Only timestamp plots support click-to-seek
      if (xAxisMode !== "timestamp" || !coordinator) {
        return;
      }

      const {
        seekPlayback,
        playerState: { activeData: { startTime: start } = {} },
      } = getMessagePipelineState();

      if (!seekPlayback || !start) {
        return;
      }

      const rect = event.currentTarget.getBoundingClientRect();
      const mouseX = event.clientX - rect.left;

      const seekSeconds = coordinator.getXValueAtPixel(mouseX);
      // Avoid normalizing a negative time if the clicked point had x < 0.
      if (seekSeconds >= 0) {
        seekPlayback(addTimes(start, fromSec(seekSeconds)));
      }
    },
    [coordinator, getMessagePipelineState, xAxisMode],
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

  const { globalVariables } = useGlobalVariables();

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

  const onWheel = useCallback(
    (event: React.WheelEvent<HTMLElement>) => {
      if (!coordinator) {
        return;
      }

      const boundingRect = event.currentTarget.getBoundingClientRect();
      coordinator.addInteractionEvent({
        type: "wheel",
        cancelable: false,
        deltaY: event.deltaY,
        deltaX: event.deltaX,
        clientX: event.clientX,
        clientY: event.clientY,
        boundingClientRect: boundingRect.toJSON(),
      });
    },
    [coordinator],
  );

  const mousePresentRef = useRef(false);

  const buildTooltip = useMemo(() => {
    return debouncePromise(async (args: ElementAtPixelArgs) => {
      const elements = await renderer?.getElementsAtPixel({
        x: args.canvasX,
        y: args.canvasY,
      });

      if (!isMounted()) {
        return;
      }

      // Looking up a tooltip is an async operation so the mouse might leave the component while
      // that is happening and we need to avoid showing a tooltip.
      if (!elements || elements.length === 0 || !mousePresentRef.current) {
        setActiveTooltip(undefined);
        return;
      }

      // Format the hovered playback timestamp using the global display mode
      let playbackTimeString: string | undefined = undefined;
      if (xAxisMode === "timestamp" && coordinator) {
        const {
          playerState: { activeData: { startTime: start } = {} },
        } = getMessagePipelineState();

        if (start) {
          const seconds = coordinator.getXValueAtPixel(args.canvasX);
          if (seconds >= 0) {
            const absoluteTime = addTimes(start, fromSec(seconds));
            playbackTimeString = formatTime(absoluteTime);
          }
        }
      }

      const tooltipItems: TimeBasedChartTooltipData[] = [];

      for (const element of elements) {
        const value = element.data.value ?? element.data.y;
        const tooltipValue = typeof value === "object" && isTime(value) ? toSec(value) : value;

        tooltipItems.push({
          configIndex: element.configIndex,
          value: tooltipValue,
          timeLabel: playbackTimeString,
        });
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
  }, [renderer, isMounted, xAxisMode, coordinator, getMessagePipelineState, formatTime]);

  // Extract the bounding client rect from currentTarget before calling the debounced function
  // because react re-uses the SyntheticEvent objects.
  const onMouseMove = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      mousePresentRef.current = true;
      const boundingRect = event.currentTarget.getBoundingClientRect();
      buildTooltip({
        clientX: event.clientX,
        clientY: event.clientY,
        canvasX: event.clientX - boundingRect.left,
        canvasY: event.clientY - boundingRect.top,
      });

      if (!coordinator) {
        return;
      }

      const rect = event.currentTarget.getBoundingClientRect();
      const mouseX = event.clientX - rect.left;
      const seconds = coordinator.getXValueAtPixel(mouseX);

      setHoverValue({
        componentId: subscriberId,
        value: seconds,
        type: xAxisMode === "timestamp" ? "PLAYBACK_SECONDS" : "OTHER",
      });
    },
    [buildTooltip, coordinator, setHoverValue, subscriberId, xAxisMode],
  );

  const onMouseOut = useCallback(() => {
    mousePresentRef.current = false;
    setActiveTooltip(undefined);
    clearHoverValue(subscriberId);
  }, [clearHoverValue, subscriberId]);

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

  const numSeries = config.paths.length;
  const tooltipContent = useMemo(() => {
    return activeTooltip ? (
      <TimeBasedChartTooltipContent
        content={activeTooltip.data}
        multiDataset={numSeries > 1}
        colorsByConfigIndex={colorsByDatasetIndex}
        labelsByConfigIndex={labelsByDatasetIndex}
      />
    ) : undefined;
  }, [activeTooltip, colorsByDatasetIndex, labelsByDatasetIndex, numSeries]);

  // panning
  useEffect(() => {
    if (!canvasDiv || !coordinator) {
      return;
    }

    const hammerManager = new Hammer.Manager(canvasDiv);
    const threshold = 10;
    hammerManager.add(new Hammer.Pan({ threshold }));

    hammerManager.on("panstart", (event) => {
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
      hammerManager.destroy();
    };
  }, [canvasDiv, coordinator]);

  const rangePlanningInputs = useDeepMemo({
    paths: series.map(({ enabled, timestampMethod, value }) => ({
      enabled,
      timestampMethod,
      value,
    })),
    globalVariables,
    xAxisMode,
    xAxisPath:
      xAxisPath == undefined
        ? undefined
        : {
            enabled: (xAxisPath as { enabled?: boolean }).enabled ?? true,
            value: xAxisPath.value,
          },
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

  useEffect(() => {
    if (globalBounds?.sourceId === subscriberId || !shouldSync) {
      return;
    }

    coordinator?.setGlobalBounds(globalBounds);
  }, [coordinator, globalBounds, shouldSync, subscriberId]);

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
    coordinator.on("viewportChange", setCanReset);
    return () => {
      coordinator.off("timeseriesBounds", onTimeseriesBounds);
      coordinator.off("viewportChange", setCanReset);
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

  // Hold V to zoom only the Y axis, B to zoom both; with focus in this Plot (click it), so B does
  // not also switch every Plot's zoom while the annotation brush is in use.
  const rootRef = useRef<HTMLDivElement>(ReactNull);
  // If both keys are held, releasing one restores the mode of the other.
  const zoomKeys = useRef(new Set<"y" | "xy">());
  const holdZoom = (mode: "y" | "xy") => ({
    run: () => {
      zoomKeys.current.add(mode);
      coordinator?.setZoomMode(mode);
    },
    up: () => {
      zoomKeys.current.delete(mode);
      coordinator?.setZoomMode([...zoomKeys.current].at(-1) ?? "x");
    },
  });
  useCommandHandlers(
    {
      "plot.zoomY": holdZoom("y"),
      "plot.zoomXY": holdZoom("xy"),
    },
    { scope: () => rootRef.current ?? undefined },
  );

  return (
    <Stack
      ref={rootRef}
      flex="auto"
      alignItems="center"
      justifyContent="center"
      overflow="hidden"
      position="relative"
    >
      <PanelToolbar />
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
          />
        )}
        <Tooltip
          arrow={false}
          classes={{ tooltip: classes.tooltip }}
          open={tooltipContent != undefined}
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
              ref={setCanvasDiv}
              // Clicking the plot focuses it, for its keys (V / B).
              tabIndex={-1}
              onWheel={onWheel}
              onMouseMove={onMouseMove}
              onMouseOut={onMouseOut}
              onClick={onClick}
              onDoubleClick={onResetView}
            />
            <VerticalBars
              coordinator={coordinator}
              hoverComponentId={subscriberId}
              xAxisIsPlaybackTime={xAxisMode === "timestamp"}
            />
          </div>
        </Tooltip>
        {canReset && (
          <div className={classes.resetZoomButton}>
            <Button
              variant="contained"
              color="inherit"
              title="(shortcut: double-click)"
              onClick={onResetView}
            >
              {t("resetView")}
            </Button>
          </div>
        )}
        <PanelContextMenu getItems={getPanelContextMenuItems} />
      </Stack>
    </Stack>
  );
}
