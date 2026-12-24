// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import FitScreenIcon from "@mui/icons-material/FitScreen";
import ZoomInIcon from "@mui/icons-material/ZoomIn";
import ZoomOutIcon from "@mui/icons-material/ZoomOut";
import { alpha, Slider as MuiSlider, Tooltip } from "@mui/material";
import {
  forwardRef,
  type SetStateAction,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useLatest } from "react-use";
import { makeStyles } from "tss-react/mui";
import { v4 as uuidv4 } from "uuid";

import { add as addTimes, toSec, fromSec, Time } from "@foxglove/rostime";
import { useVisibleEvents } from "@foxglove/studio-base/components/Events/useVisibleEvents";
import HoverableIconButton from "@foxglove/studio-base/components/HoverableIconButton";
import KeyListener from "@foxglove/studio-base/components/KeyListener";
import {
  MessagePipelineContext,
  selectPresentedTime,
  useMessagePipeline,
  usePresentedTimeGetter,
  usePresentedTimeSubscribe,
} from "@foxglove/studio-base/components/MessagePipeline";
import { DiagnosticPreview } from "@foxglove/studio-base/components/PlaybackDiagnostics/DiagnosticPreview";
import Stack from "@foxglove/studio-base/components/Stack";
import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import { CoreDataStore, useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import {
  useEvents,
  type TimelinePositionedEvent,
} from "@foxglove/studio-base/context/EventsContext";
import {
  selectIsKeyframeSearchActive,
  usePlaybackInteractionState,
} from "@foxglove/studio-base/context/PlaybackInteractionStateContext";
import {
  useTimelineInteractionState,
  useClearHoverValue,
  useSetHoverValue,
} from "@foxglove/studio-base/context/TimelineInteractionStateContext";
import {
  type WorkspaceContextStore,
  useWorkspaceStore,
} from "@foxglove/studio-base/context/Workspace/WorkspaceContext";
import { useWorkspaceActions } from "@foxglove/studio-base/context/Workspace/useWorkspaceActions";
import { modLabel } from "@foxglove/studio-base/keybindings/chord";
import { PlayerPresence } from "@foxglove/studio-base/players/types";
import { getDomainConfig } from "@foxglove/studio-base/util/appConfig";

import { BagsOverlay } from "./BagsOverlay";
import { EventsOverlay } from "./EventsOverlay";
import { MomentTrackList } from "./MomentTrackList";
import { PlaybackBarHoverTicks } from "./PlaybackBarHoverTicks";
import { PlaybackControlsTooltipContent } from "./PlaybackControlsTooltipContent";
import { ProgressPlot } from "./ProgressPlot";
import { ShortcutsHelpButton } from "./ShortcutsHelpButton";
import Slider, { type ContextMenuEvent, type HoverOverEvent } from "./Slider";
import { TIMELINE_POSITION_INDICATOR_HANDLE_HEIGHT_PX } from "./TimelinePositionIndicator";
import TimelineScrollbar from "./TimelineScrollbar";
import { TimelineToolbar, type TimelineToolbarProps } from "./TimelineToolbar";
import {
  BAG_OVERLAY_HEIGHT_PX,
  EVENT_LANE_LAYER_TOP_PX,
  getTimelineContentHeight,
  TIMELINE_BAG_OVERLAY_TOP_PX,
} from "./constants";
import { timelineDurationSeconds } from "./eventTimeContainment";
import { CommandShortcutHint, ShortcutHint } from "./keyboardShortcuts";
import {
  DEFAULT_MOMENT_TIMELINE_SETTINGS,
  EMPTY_TRACK_VIEW,
  getMomentTracks,
  layoutMomentTracks,
  type MomentTrackLayout,
  type MomentTrackView,
} from "./momentTracks";
import { isTimelineKeyboardEvent } from "./timelineKeyboardFocus";
import {
  focusTimelineViewport,
  clampTimelineViewport,
  clientXToTime,
  getTimelineViewportZoomPercent,
  isViewportZoomed,
  makeTimelineViewport,
  panViewportBySeconds,
  setTimelineViewportZoomPercentAtTime,
  setViewportVisibleStartSec,
  viewportEquals,
  zoomViewportAtTime,
  type TimelineViewport,
} from "./timelineViewport";
import { useMomentFieldFormat } from "./useMomentFieldFormat";
import { useTimelineHoverDismissal } from "./useTimelineHoverDismissal";
import EventCreateInactiveIcon from "../../assets/event-create-inactive.svg";
import MomentSubtitleActiveIcon from "../../assets/moment-subtitle-active.svg";
import MomentSubtitleInactiveIcon from "../../assets/moment-subtitle-inactive.svg";
import RollingEditActiveIcon from "../../assets/rolling-edit-active.svg";
import RollingEditInactiveIcon from "../../assets/rolling-edit-inactive.svg";

// Synthetic wheel delta applied per Ctrl/Cmd +/- keypress, fed into zoomViewportAtTime.
const ZOOM_KEY_WHEEL_DELTA: number = 300;
const ZOOM_PERCENT_EPSILON = 1e-6;
const TIMELINE_TOOLTIP_OFFSET_PX: number = 8;
const TIMELINE_TOOLTIP_VIEWPORT_PADDING_PX: number = 8;

/** The keybinding commands of the timeline zoom keys, for the registry's shadow mode. */
const TIMELINE_ZOOM_COMMANDS = {
  Equal: "timeline.zoomIn",
  Minus: "timeline.zoomOut",
  KeyZ: "timeline.zoomFit",
};

function isTimelineZoomEnabled(): boolean {
  return true;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) {
    return (min + max) / 2;
  }

  return Math.min(Math.max(value, min), max);
}

const useStyles = makeStyles()((theme) => ({
  root: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minHeight: 0,
    minWidth: 0,
    position: "relative",
    // Focusable so timeline keyboard shortcuts can scope to "focus on the timeline"; the
    // default focus ring around the whole strip would be noisy, so suppress it.
    outline: "none",
  },
  zoomControl: {
    alignItems: "center",
    color: theme.palette.text.secondary,
    display: "flex",
    gap: theme.spacing(0.75),
    width: "100%",
  },
  zoomIcon: {
    color: "currentColor",
    fontSize: 18,
    flex: "0 0 auto",
  },
  zoomSlider: {
    color: theme.palette.text.primary,
    flex: "1 1 auto",
    minWidth: 48,
    paddingBlock: theme.spacing(0.75),

    "& .MuiSlider-rail": {
      opacity: 0.22,
    },
    "& .MuiSlider-thumb": {
      height: 14,
      width: 14,
      borderRadius: 2,
    },
    "& .MuiSlider-track": {
      border: 0,
    },
  },
  timelineViewport: {
    flex: "1 1 auto",
    minHeight: 0,
    overflowX: "hidden",
    overflowY: "auto",
    position: "relative",
  },
  timelineContent: {
    flex: "1 1 0",
    minWidth: 0,
    height: "100%",
    position: "relative",
  },
  timelineRow: { display: "flex", height: "100%", position: "relative" },
  trackColumn: {
    position: "relative",
    flexShrink: 0,
    borderRight: `1px solid ${theme.palette.divider}`,
    backgroundColor: theme.palette.background.paper,
  },
  trackList: { position: "absolute", left: 0, right: 0, top: EVENT_LANE_LAYER_TOP_PX },
  trackResizer: {
    position: "absolute",
    right: -3,
    top: 0,
    bottom: 0,
    width: 6,
    cursor: "col-resize",
    zIndex: 5,
    "&:hover, &:focus-visible": {
      backgroundColor: alpha(theme.palette.primary.main, 0.2),
      outline: "none",
    },
  },
  laneLayer: {
    bottom: 0,
    left: 0,
    pointerEvents: "none",
    position: "absolute",
    right: 0,
    top: EVENT_LANE_LAYER_TOP_PX,
  },
  hoverTickLayer: {
    pointerEvents: "none",
  },
  timelineHoverTooltip: {
    backgroundColor: alpha(theme.palette.grey[700], 0.92),
    backdropFilter: "blur(3px)",
    borderRadius: theme.shape.borderRadius,
    color: theme.palette.common.white,
    filter: "drop-shadow(0 3px 8px rgba(0, 0, 0, 0.24))",
    fontSize: theme.typography.caption.fontSize,
    fontWeight: theme.typography.fontWeightRegular,
    left: 0,
    padding: theme.spacing(0.75, 1),
    pointerEvents: "none",
    position: "fixed",
    top: 0,
    // Timeline hover hints must stay behind the create/edit event popper.
    zIndex: theme.zIndex.modal - 1,
    willChange: "transform",
  },
  timelineHoverTooltipArrow: {
    backgroundColor: alpha(theme.palette.grey[700], 0.92),
    bottom: -4,
    height: 8,
    left: "50%",
    position: "absolute",
    transform: "translateX(-50%) rotate(45deg)",
    width: 8,
  },
}));

const selectPlayerId = (ctx: MessagePipelineContext) => ctx.playerState.playerId;
const selectStartTime = (ctx: MessagePipelineContext) => ctx.playerState.activeData?.startTime;
const selectEndTime = (ctx: MessagePipelineContext) => ctx.playerState.activeData?.endTime;
const selectHasCurrentTime = (ctx: MessagePipelineContext) => selectPresentedTime(ctx) != undefined;
const selectPresence = (ctx: MessagePipelineContext) => ctx.playerState.presence;
const selectEnableList = (store: CoreDataStore) => store.getEnableList();
const selectProject = (store: CoreDataStore) => store.project;
const selectOrganization = (store: CoreDataStore) => store.organization;
const selectExternalInitConfig = (store: CoreDataStore) => store.externalInitConfig;
const selectRecord = (store: CoreDataStore) => store.record;
const selectRollingEditEnabled = (store: WorkspaceContextStore) =>
  store.playbackControls.rollingEditEnabled;
const selectMomentSubtitleEnabled = (store: WorkspaceContextStore) =>
  store.playbackControls.momentSubtitle.enabled;

type Props = Pick<
  TimelineToolbarProps,
  "playback" | "playbackOptions" | "seekStep" | "speed" | "time" | "sourceInfo"
> & {
  onToolbarHeightChange?: (height: number) => void;
  onSeek: (seekTo: Time) => void;
};

export type EventContextMenuRequest = ContextMenuEvent;

type TimelineHoverTooltipInfo = {
  stamp: Time;
  clientX: number;
  clientY: number;
};

export type TimelineHoverTooltipHandle = {
  show: (info: TimelineHoverTooltipInfo) => void;
  hide: () => void;
};

const TimelineHoverTooltip = forwardRef<TimelineHoverTooltipHandle>(
  function TimelineHoverTooltip(_props, ref): React.JSX.Element | ReactNull {
    const { classes } = useStyles();
    const [hoverInfo, setHoverInfo] = useState<TimelineHoverTooltipInfo | undefined>();
    const tooltipRef = useRef<HTMLDivElement | ReactNull>(ReactNull);
    const [tooltipSize, setTooltipSize] = useState({ width: 0, height: 0 });

    useImperativeHandle(
      ref,
      () => ({
        show: setHoverInfo,
        hide: () => {
          setHoverInfo(undefined);
        },
      }),
      [],
    );

    useLayoutEffect(() => {
      if (hoverInfo == undefined) {
        return;
      }

      const tooltip = tooltipRef.current;
      if (tooltip == undefined) {
        return;
      }

      const rect = tooltip.getBoundingClientRect();
      setTooltipSize((oldSize) => {
        return oldSize.width === rect.width && oldSize.height === rect.height
          ? oldSize
          : { width: rect.width, height: rect.height };
      });
    }, [hoverInfo]);

    if (hoverInfo == undefined) {
      return ReactNull;
    }

    if (typeof document === "undefined") {
      return ReactNull;
    }

    const clientX =
      tooltipSize.width > 0
        ? clamp(
            hoverInfo.clientX,
            tooltipSize.width / 2 + TIMELINE_TOOLTIP_VIEWPORT_PADDING_PX,
            window.innerWidth - tooltipSize.width / 2 - TIMELINE_TOOLTIP_VIEWPORT_PADDING_PX,
          )
        : hoverInfo.clientX;
    const clientY =
      tooltipSize.height > 0
        ? clamp(
            hoverInfo.clientY,
            tooltipSize.height + TIMELINE_TOOLTIP_OFFSET_PX + TIMELINE_TOOLTIP_VIEWPORT_PADDING_PX,
            window.innerHeight,
          )
        : hoverInfo.clientY;

    return createPortal(
      <div
        ref={tooltipRef}
        className={classes.timelineHoverTooltip}
        data-testid="timeline-hover-tooltip"
        style={{
          transform: `translate3d(${clientX}px, ${clientY}px, 0) translate(-50%, -100%) translateY(-${TIMELINE_TOOLTIP_OFFSET_PX}px)`,
        }}
      >
        <PlaybackControlsTooltipContent stamp={hoverInfo.stamp} />
        <span className={classes.timelineHoverTooltipArrow} />
      </div>,
      document.body,
    );
  },
);

function dispatchCreateMomentShortcut(): void {
  const event = new KeyboardEvent("keydown", {
    key: "1",
    code: "Digit1",
    keyCode: 49, // '1' keyCode
    which: 49,
    altKey: true, // mock Option (Alt)
    bubbles: true,
    cancelable: true,
  });
  document.dispatchEvent(event);
}

function EventIcon(): React.JSX.Element {
  return (
    <span aria-hidden="true" data-testid="event-create-icon" style={{ display: "inline-flex" }}>
      <EventCreateInactiveIcon focusable="false" viewBox="0 0 16 16" />
    </span>
  );
}

function EventButton({
  disableControls,
  showLabel,
}: {
  disableControls: boolean;
  showLabel?: boolean;
}): React.JSX.Element {
  const { t } = useTranslation("event");
  const label = t("createMomentTips");

  return (
    <HoverableIconButton
      aria-label={label}
      disabled={disableControls}
      size="small"
      title={<CommandShortcutHint label={label} commands={["moments.create"]} />}
      icon={<EventIcon />}
      onClick={dispatchCreateMomentShortcut}
    >
      {showLabel === true && <span style={{ fontSize: 12 }}>{t("createMoment")}</span>}
    </HoverableIconButton>
  );
}

const MemoedEventButton = React.memo(EventButton);

function MomentSubtitleIcon({ active }: { active: boolean }): React.JSX.Element {
  const Icon = active ? MomentSubtitleActiveIcon : MomentSubtitleInactiveIcon;

  return (
    <span
      aria-hidden="true"
      data-testid={active ? "moment-subtitle-icon-active" : "moment-subtitle-icon-inactive"}
      style={{ display: "inline-flex" }}
    >
      <Icon focusable="false" viewBox="0 0 24 24" />
    </span>
  );
}

function MomentSubtitleButton({
  enabled,
  onClick,
  showLabel,
}: {
  showLabel?: boolean;
  enabled: boolean;
  onClick: () => void;
}): React.JSX.Element {
  const { t } = useTranslation("general");
  const label = t(enabled ? "disableMomentSubtitles" : "enableMomentSubtitles");

  return (
    <HoverableIconButton
      aria-label={label}
      color={enabled ? "primary" : "inherit"}
      size="small"
      title={label}
      icon={<MomentSubtitleIcon active={enabled} />}
      aria-pressed={enabled}
      onClick={onClick}
    >
      {showLabel === true && <span style={{ fontSize: 12 }}>{label}</span>}
    </HoverableIconButton>
  );
}

const MemoedMomentSubtitleButton = React.memo(MomentSubtitleButton);

function RollingEditIcon({ active }: { active: boolean }): React.JSX.Element {
  const Icon = active ? RollingEditActiveIcon : RollingEditInactiveIcon;

  return (
    <span
      aria-hidden="true"
      data-testid={active ? "rolling-edit-icon-active" : "rolling-edit-icon-inactive"}
      style={{ display: "inline-flex" }}
    >
      <Icon focusable="false" viewBox="0 0 16 16" />
    </span>
  );
}

export default function Scrubber(props: Props): React.JSX.Element {
  const { onSeek } = props;
  const { classes } = useStyles();
  const { t } = useTranslation("general");
  const consoleApi = useConsoleApi();

  const [hoverComponentId] = useState<string>(() => uuidv4());

  const [cursor, setCursor] = useState("default");
  const [eventContextMenuRequest, setEventContextMenuRequest] = useState<
    EventContextMenuRequest | undefined
  >(undefined);

  const playerId = useMessagePipeline(selectPlayerId);
  const startTime = useMessagePipeline(selectStartTime);
  const endTime = useMessagePipeline(selectEndTime);
  const hasCurrentTime = useMessagePipeline(selectHasCurrentTime);
  const getPresentedTime = usePresentedTimeGetter();
  const subscribePresentedTime = usePresentedTimeSubscribe();
  const presence = useMessagePipeline(selectPresence);
  const enableList = useCoreData(selectEnableList);
  const project = useCoreData(selectProject);
  const organization = useCoreData(selectOrganization);
  const externalInitConfig = useCoreData(selectExternalInitConfig);
  const record = useCoreData(selectRecord);
  const organizationSlug =
    externalInitConfig?.organizationSlug ??
    (organization.loading ? undefined : organization.value?.slug);
  const momentSettingsUrl =
    enableList.event === "ENABLE" &&
    !project.loading &&
    project.value?.slug &&
    !project.value.isArchived &&
    organizationSlug &&
    consoleApi.getMomentCustomFieldSchema.permission() &&
    consoleApi.canConfigureMomentCustomFieldRules()
      ? `https://${getDomainConfig().webDomain}/${encodeURIComponent(organizationSlug)}/${encodeURIComponent(project.value.slug)}/manage/advanced-settings/custom-field/moment-custom-field`
      : undefined;
  const visibleEvents = useVisibleEvents();
  const rollingEditEnabled = useWorkspaceStore(selectRollingEditEnabled);
  const momentSubtitleEnabled = useWorkspaceStore(selectMomentSubtitleEnabled);
  const schema = useEvents((store) => store.customFieldSchema);
  const schemaProjectName = useEvents((store) => store.customFieldSchemaProjectName);
  const trackSettings = useWorkspaceStore(
    (store) => store.playbackControls.momentTimeline ?? DEFAULT_MOMENT_TIMELINE_SETTINGS,
  );
  const {
    playbackControlActions: { setRollingEditEnabled, setMomentSubtitleEnabled, setMomentTimeline },
  } = useWorkspaceActions();

  const setHoverValue = useSetHoverValue();
  const hoverTooltipRef = useRef<TimelineHoverTooltipHandle>(ReactNull);

  const latestStartTime = useLatest(startTime);
  const latestEndTime = useLatest(endTime);

  const isKeyframeSearchActive = usePlaybackInteractionState(selectIsKeyframeSearchActive);
  const loading =
    presence === PlayerPresence.INITIALIZING ||
    presence === PlayerPresence.BUFFERING ||
    isKeyframeSearchActive;
  const disableControls = presence === PlayerPresence.ERROR || isKeyframeSearchActive;

  const defaultViewport = useMemo<TimelineViewport | undefined>(() => {
    if (startTime == undefined || endTime == undefined) {
      return undefined;
    }

    return makeTimelineViewport(0, timelineDurationSeconds(startTime, endTime));
  }, [endTime, startTime]);

  const pendingWheelViewport = useRef<TimelineViewport | undefined>(undefined);
  const wheelFrame = useRef<number | undefined>(undefined);
  const [viewport, setViewportState] = useState<TimelineViewport | undefined>(defaultViewport);
  const [previewTracks, setPreviewTracks] = useState<
    { base: MomentTrackLayout; layout: MomentTrackLayout } | undefined
  >();

  const cancelPendingWheelViewport = useCallback(() => {
    if (wheelFrame.current != undefined) {
      cancelAnimationFrame(wheelFrame.current);
    }
    wheelFrame.current = undefined;
    pendingWheelViewport.current = undefined;
  }, []);

  // A later viewport action supersedes wheel input queued for the next frame.
  const setViewport = useCallback(
    (update: SetStateAction<TimelineViewport | undefined>) => {
      cancelPendingWheelViewport();
      setViewportState(update);
    },
    [cancelPendingWheelViewport],
  );

  useLayoutEffect(() => {
    setViewport(defaultViewport);
  }, [defaultViewport, setViewport]);

  const focusEvent = useCallback(
    (event: Pick<TimelinePositionedEvent, "startTime" | "endTime">) => {
      if (defaultViewport == undefined || startTime == undefined) {
        return;
      }
      setViewport((old) =>
        focusTimelineViewport(
          old ?? defaultViewport,
          timelineDurationSeconds(startTime, event.startTime),
          timelineDurationSeconds(startTime, event.endTime),
        ),
      );
    },
    [defaultViewport, setViewport, startTime],
  );

  const eventToFocus = useTimelineInteractionState((store) => store.eventToFocus);
  const setEventToFocus = useTimelineInteractionState((store) => store.setEventToFocus);
  useEffect(() => {
    if (eventToFocus == undefined || defaultViewport == undefined || startTime == undefined) {
      return;
    }
    if (visibleEvents.some((event) => event.event.name === eventToFocus.event.name)) {
      focusEvent(eventToFocus);
    }
    setEventToFocus(undefined);
  }, [defaultViewport, eventToFocus, focusEvent, setEventToFocus, startTime, visibleEvents]);

  const resolvedViewport = viewport ?? defaultViewport;
  const isZoomed = resolvedViewport != undefined && isViewportZoomed(resolvedViewport);
  const latestViewport = useLatest(resolvedViewport);
  const scrubberRef = useRef<HTMLDivElement | ReactNull>(ReactNull);
  const timelineContentRef = useRef<HTMLDivElement | ReactNull>(ReactNull);
  const sliderLayerRef = useRef<HTMLDivElement | ReactNull>(ReactNull);
  const pendingTimelineHoverRef = useRef<HoverOverEvent | undefined>(undefined);
  const timelineHoverAnimationFrameRef = useRef<number | undefined>(undefined);
  const timelineDragLeftRef = useRef(false);
  const cleanupTimelineDragPointerUpRef = useRef<(() => void) | undefined>(undefined);

  // Keep the playhead visible while zoomed in: when the current time leaves the visible
  // window, page the window so the playhead lands back at its left edge. For forward
  // playback this means the playhead sweeps across the window, and the moment it crosses
  // the right edge the window jumps forward ~one width and the playhead reappears at the
  // start. Subscribed only while zoomed and only fires on currentTime changes, so unzoomed
  // playback triggers zero Scrubber re-renders and panning/zooming while paused is untouched.
  useEffect(() => {
    if (!isZoomed) {
      return undefined;
    }

    return subscribePresentedTime((nextTime) => {
      const currentViewport = latestViewport.current;
      const start = latestStartTime.current;
      if (currentViewport == undefined || start == undefined || nextTime == undefined) {
        return;
      }
      if (!isViewportZoomed(currentViewport)) {
        return;
      }

      const playheadSec = timelineDurationSeconds(start, nextTime);
      if (
        playheadSec >= currentViewport.visibleStartSec &&
        playheadSec <= currentViewport.visibleEndSec
      ) {
        return;
      }

      const visibleDuration = currentViewport.visibleEndSec - currentViewport.visibleStartSec;
      const nextViewport = clampTimelineViewport({
        ...currentViewport,
        visibleStartSec: playheadSec,
        visibleEndSec: playheadSec + visibleDuration,
      });

      setViewport((oldViewport) => {
        const sourceViewport = oldViewport ?? currentViewport;
        return viewportEquals(sourceViewport, nextViewport) ? sourceViewport : nextViewport;
      });
    });
  }, [isZoomed, latestStartTime, latestViewport, setViewport, subscribePresentedTime]);

  const onChange = useCallback(
    (playbackSeconds: number) => {
      if (disableControls || !latestStartTime.current || !latestEndTime.current) {
        return;
      }
      onSeek(addTimes(latestStartTime.current, fromSec(playbackSeconds)));
    },
    [disableControls, onSeek, latestEndTime, latestStartTime],
  );

  const onHoverOver = useCallback(
    ({ playbackSeconds, clientX, clientY }: HoverOverEvent) => {
      if (!latestStartTime.current || !latestEndTime.current) {
        return;
      }
      const timeFromStart = fromSec(playbackSeconds);
      hoverTooltipRef.current?.show({
        stamp: addTimes(latestStartTime.current, timeFromStart),
        clientX,
        clientY,
      });
      setHoverValue({
        componentId: hoverComponentId,
        type: "PLAYBACK_SECONDS",
        value: playbackSeconds,
      });
    },
    [hoverComponentId, latestEndTime, latestStartTime, setHoverValue],
  );

  const handleEventContextMenuHandled = useCallback(() => {
    setEventContextMenuRequest(undefined);
  }, []);

  const onContextMenu = useCallback((event: ContextMenuEvent): void => {
    setEventContextMenuRequest(event);
  }, []);

  const clearHoverValue = useClearHoverValue();

  const cancelPendingTimelineHover = useCallback((): void => {
    if (timelineHoverAnimationFrameRef.current != undefined) {
      cancelAnimationFrame(timelineHoverAnimationFrameRef.current);
      timelineHoverAnimationFrameRef.current = undefined;
    }
    pendingTimelineHoverRef.current = undefined;
  }, []);

  const onHoverOut = useCallback(() => {
    cancelPendingTimelineHover();
    clearHoverValue(hoverComponentId);
    hoverTooltipRef.current?.hide();
  }, [cancelPendingTimelineHover, clearHoverValue, hoverComponentId]);
  useTimelineHoverDismissal(onHoverOut);

  // Clean up the hover value when we are unmounted.
  useEffect(() => onHoverOut, [onHoverOut]);

  const min = useMemo(() => startTime && toSec(startTime), [startTime]);
  const max = useMemo(() => endTime && toSec(endTime), [endTime]);

  const [isDragging, setIsDragging] = useState(false);

  const flushPendingTimelineHover = useCallback((): void => {
    timelineHoverAnimationFrameRef.current = undefined;
    const pendingHover = pendingTimelineHoverRef.current;
    pendingTimelineHoverRef.current = undefined;

    if (pendingHover != undefined) {
      onHoverOver(pendingHover);
    }
  }, [onHoverOver]);

  const scheduleTimelineHover = useCallback(
    (hoverEvent: HoverOverEvent): void => {
      pendingTimelineHoverRef.current = hoverEvent;
      timelineHoverAnimationFrameRef.current ??= requestAnimationFrame(flushPendingTimelineHover);
    },
    [flushPendingTimelineHover],
  );

  useEffect(() => {
    return cancelPendingTimelineHover;
  }, [cancelPendingTimelineHover]);

  const cleanupTimelineDragPointerUp = useCallback((): void => {
    cleanupTimelineDragPointerUpRef.current?.();
    cleanupTimelineDragPointerUpRef.current = undefined;
  }, []);

  const onTimelineContentPointerMoveCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      if (resolvedViewport == undefined || disableControls) {
        return;
      }

      const { currentTarget, target } = event;
      // Events from portalled menus still propagate through their React ancestors.
      if (!(target instanceof Node) || !currentTarget.contains(target)) {
        return;
      }

      const rect = currentTarget.getBoundingClientRect();
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      ) {
        return;
      }

      timelineDragLeftRef.current = false;

      if (sliderLayerRef.current?.contains(target) === true) {
        return;
      }

      scheduleTimelineHover({
        playbackSeconds: clientXToTime(event.clientX, rect, resolvedViewport),
        clientX: event.clientX,
        clientY: rect.y + TIMELINE_POSITION_INDICATOR_HANDLE_HEIGHT_PX / 2,
      });
    },
    [disableControls, resolvedViewport, scheduleTimelineHover],
  );

  const finishTimelinePointerInteraction = useCallback(
    (event?: Pick<PointerEvent, "clientX" | "clientY">): void => {
      const timelineContent = timelineContentRef.current;
      const endedOutsideTimeline =
        event != undefined && timelineContent != undefined
          ? (() => {
              const rect = timelineContent.getBoundingClientRect();
              return (
                event.clientX < rect.left ||
                event.clientX > rect.right ||
                event.clientY < rect.top ||
                event.clientY > rect.bottom
              );
            })()
          : false;

      if (timelineDragLeftRef.current || endedOutsideTimeline) {
        cancelPendingTimelineHover();
        onHoverOut();
      }

      timelineDragLeftRef.current = false;
      cleanupTimelineDragPointerUp();
      setIsDragging(false);
    },
    [cancelPendingTimelineHover, cleanupTimelineDragPointerUp, onHoverOut],
  );

  const beginTimelinePointerInteraction = useCallback((): void => {
    timelineDragLeftRef.current = false;
    cleanupTimelineDragPointerUp();

    const onWindowPointerUp = (event: PointerEvent): void => {
      finishTimelinePointerInteraction(event);
    };
    const cancel = () => {
      finishTimelinePointerInteraction();
    };
    window.addEventListener("pointerup", onWindowPointerUp, { once: true });
    window.addEventListener("pointercancel", cancel, { once: true });
    window.addEventListener("blur", cancel, { once: true });
    cleanupTimelineDragPointerUpRef.current = () => {
      window.removeEventListener("pointerup", onWindowPointerUp);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
    };

    setIsDragging(true);
  }, [cleanupTimelineDragPointerUp, finishTimelinePointerInteraction]);

  useEffect(() => {
    return cleanupTimelineDragPointerUp;
  }, [cleanupTimelineDragPointerUp]);

  const onTimelineContentPointerOut = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      const { currentTarget, target, relatedTarget } = event;
      // React treats a portal as a descendant for pointerleave. Use the DOM boundary here.
      if (
        !(target instanceof Node) ||
        !currentTarget.contains(target) ||
        (relatedTarget instanceof Node && currentTarget.contains(relatedTarget))
      ) {
        return;
      }
      cancelPendingTimelineHover();
      if (!isDragging) {
        onHoverOut();
      } else {
        timelineDragLeftRef.current = true;
      }
    },
    [cancelPendingTimelineHover, isDragging, onHoverOut],
  );

  const onScrubberPointerDownCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) {
        return;
      }
      const scrubber = scrubberRef.current;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("[data-moment-track-controls], [data-timeline-toolbar]")
      ) {
        return;
      }
      if (scrubber == undefined || !(target instanceof Node) || !scrubber.contains(target)) {
        return;
      }

      requestAnimationFrame(() => {
        scrubberRef.current?.focus({ preventScroll: true });
      });

      const timelineContent = timelineContentRef.current;
      if (timelineContent == undefined) {
        return;
      }

      const rect = timelineContent.getBoundingClientRect();
      if (
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      ) {
        beginTimelinePointerInteraction();
      }
    },
    [beginTimelinePointerInteraction],
  );

  useEffect(() => cancelPendingWheelViewport, [cancelPendingWheelViewport]);

  // Attached as a non-passive native listener (see the effect below) rather than via React's
  // `onWheel` prop: React registers wheel listeners as passive, which makes `preventDefault()` a
  // no-op. Without it the browser's own Ctrl+wheel page-zoom fires on Windows/Linux (on macOS
  // Ctrl+wheel isn't a page-zoom gesture, so the bug only shows up off-Mac).
  const onWheel = useCallback(
    (event: WheelEvent): void => {
      const currentViewport = pendingWheelViewport.current ?? latestViewport.current;
      const target = timelineContentRef.current;
      if (currentViewport == undefined || target == undefined) {
        return;
      }
      const rect = target.getBoundingClientRect();
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      ) {
        return;
      }
      let nextViewport: TimelineViewport;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        if (!isTimelineZoomEnabled()) {
          return;
        }
        nextViewport = zoomViewportAtTime(
          currentViewport,
          clientXToTime(event.clientX, rect, currentViewport),
          event.deltaY,
        );
      } else if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        event.preventDefault();
        nextViewport = panViewportBySeconds(
          currentViewport,
          (event.deltaX / Math.max(rect.width, 1)) *
            (currentViewport.visibleEndSec - currentViewport.visibleStartSec),
        );
      } else {
        return;
      }
      pendingWheelViewport.current = nextViewport;
      wheelFrame.current ??= requestAnimationFrame(() => {
        wheelFrame.current = undefined;
        const next = pendingWheelViewport.current;
        pendingWheelViewport.current = undefined;
        if (next != undefined) {
          setViewportState((old) => (old != undefined && viewportEquals(old, next) ? old : next));
        }
      });
    },
    [latestViewport],
  );

  // Register the wheel handler natively with `{ passive: false }` so the `preventDefault()` calls
  // above actually suppress the browser default (Ctrl+wheel page zoom, horizontal trackpad scroll).
  useEffect(() => {
    const target = scrubberRef.current;
    if (target == undefined) {
      return;
    }
    target.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      target.removeEventListener("wheel", onWheel);
    };
  }, [onWheel]);

  const zoomPercent = useMemo(
    () =>
      resolvedViewport != undefined ? getTimelineViewportZoomPercent(resolvedViewport) : undefined,
    [resolvedViewport],
  );

  const getZoomAnchorSec = useCallback((): number | undefined => {
    const start = latestStartTime.current;
    const current = getPresentedTime();
    if (start == undefined || current == undefined) {
      return undefined;
    }

    return timelineDurationSeconds(start, current);
  }, [getPresentedTime, latestStartTime]);

  const disableZoomControls =
    zoomPercent == undefined || !hasCurrentTime || startTime == undefined || endTime == undefined;

  const onZoomSliderChange = useCallback(
    (_event: Event, value: number | number[]): void => {
      const currentViewport = latestViewport.current;
      const zoomAnchorSec = getZoomAnchorSec();
      if (!isTimelineZoomEnabled() || currentViewport == undefined || zoomAnchorSec == undefined) {
        return;
      }

      const nextZoomPercent = Array.isArray(value) ? value[0] : value;
      if (nextZoomPercent == undefined) {
        return;
      }

      setViewport((oldViewport) => {
        const sourceViewport = oldViewport ?? currentViewport;
        const nextViewport = setTimelineViewportZoomPercentAtTime(
          sourceViewport,
          zoomAnchorSec,
          nextZoomPercent,
        );
        return viewportEquals(sourceViewport, nextViewport) ? sourceViewport : nextViewport;
      });
    },
    [getZoomAnchorSec, latestViewport, setViewport],
  );

  // After a mouse drag on the zoom slider, MUI releases focus to <body>, which sits outside the
  // [data-timeline-scrubber] subtree. The timeline zoom shortcuts (Shift+Z, Ctrl/Cmd +/-) gate on
  // focus being inside that subtree, so they'd go dead right after the user tweaks zoom via the
  // slider. Return focus to the scrubber on drag-commit so the shortcuts stay active.
  const restoreScrubberFocus = useCallback((): void => {
    // Only reclaim focus when the slider released it to <body> (the end of a pointer drag).
    // Keyboard slider changes also fire onChangeCommitted but keep focus on the slider thumb;
    // stealing it there would break repeated Arrow/Page/Home/End zoom adjustments.
    if (document.activeElement !== document.body) {
      return;
    }
    scrubberRef.current?.focus({ preventScroll: true });
  }, []);

  // Surface the Ctrl/Cmd + scroll quick-zoom hint on the zoom slider — both on hover and while the
  // user drags the thumb, since dragging is the moment they're most likely wanting a faster way.
  const [zoomSliderHovered, setZoomSliderHovered] = useState(false);
  const [zoomSliderDragging, setZoomSliderDragging] = useState(false);

  const handleZoomSliderChange = useCallback(
    (event: Event, value: number | number[]): void => {
      setZoomSliderDragging(true);
      onZoomSliderChange(event, value);
    },
    [onZoomSliderChange],
  );

  const handleZoomSliderChangeCommitted = useCallback(
    (event: Event | SyntheticEvent): void => {
      setZoomSliderDragging(false);
      if (event.type === "mouseup" || event.type === "touchend") {
        restoreScrubberFocus();
      }
    },
    [restoreScrubberFocus],
  );

  // Keyboard zoom: Ctrl/Cmd +/- zoom in/out (anchored at the playhead), Shift+Z resets to fit.
  const zoomTimelineByKey = useCallback(
    (direction: "in" | "out"): void => {
      setViewport((oldViewport) => {
        const sourceViewport = oldViewport ?? latestViewport.current;
        if (sourceViewport == undefined) {
          return oldViewport;
        }
        const anchorSec =
          getZoomAnchorSec() ?? (sourceViewport.visibleStartSec + sourceViewport.visibleEndSec) / 2;
        const deltaY = direction === "in" ? -ZOOM_KEY_WHEEL_DELTA : ZOOM_KEY_WHEEL_DELTA;
        const nextViewport = zoomViewportAtTime(sourceViewport, anchorSec, deltaY);
        return viewportEquals(sourceViewport, nextViewport) ? sourceViewport : nextViewport;
      });
    },
    [getZoomAnchorSec, latestViewport, setViewport],
  );

  // Reset the timeline zoom back to the full recording range.
  const resetZoom = useCallback((): void => {
    if (defaultViewport == undefined) {
      return;
    }
    setViewport(defaultViewport);
  }, [defaultViewport, setViewport]);

  // Pan the visible window to start at the position requested by the horizontal scrollbar.
  const onScrollbarScroll = useCallback(
    (visibleStartSec: number): void => {
      setViewport((oldViewport) => {
        const sourceViewport = oldViewport ?? latestViewport.current;
        if (sourceViewport == undefined) {
          return oldViewport;
        }
        const nextViewport = setViewportVisibleStartSec(sourceViewport, visibleStartSec);
        return viewportEquals(sourceViewport, nextViewport) ? sourceViewport : nextViewport;
      });
    },
    [latestViewport, setViewport],
  );

  // Zoom shortcuts only respond when focus is on the timeline scrubber, so they don't fire
  // globally (Ctrl/Cmd +/- otherwise also fights the browser's own zoom elsewhere).
  const zoomKeyDownHandlers = useMemo(
    () => ({
      Equal: (e: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(e) || !(e.ctrlKey || e.metaKey)) {
          return false;
        }
        zoomTimelineByKey("in");
        return true;
      },
      Minus: (e: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(e) || !(e.ctrlKey || e.metaKey)) {
          return false;
        }
        zoomTimelineByKey("out");
        return true;
      },
      KeyZ: (e: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(e) || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) {
          return false;
        }
        resetZoom();
        return true;
      },
    }),
    [resetZoom, zoomTimelineByKey],
  );

  const canCreateEvents = useMemo(
    () =>
      enableList.event === "ENABLE" &&
      consoleApi.createEvent.permission() &&
      project.value?.isArchived === false &&
      record.value?.isArchived === false,
    [consoleApi, enableList.event, project.value?.isArchived, record.value?.isArchived],
  );

  const canDeleteEvents = useMemo(
    () =>
      enableList.event === "ENABLE" &&
      consoleApi.deleteEvent.permission() &&
      project.value?.isArchived === false &&
      record.value?.isArchived === false,
    [consoleApi, enableList.event, project.value?.isArchived, record.value?.isArchived],
  );

  const canWriteEvents = useMemo(
    () =>
      enableList.event === "ENABLE" &&
      consoleApi.updateEvent.permission() &&
      project.value?.isArchived === false &&
      record.value?.isArchived === false,
    [consoleApi, enableList.event, project.value?.isArchived, record.value?.isArchived],
  );

  const trackScope = schemaProjectName ?? project.value?.name ?? "";
  const trackView = trackSettings.views[trackScope] ?? EMPTY_TRACK_VIEW;
  const fieldFormat = useMomentFieldFormat(visibleEvents, schema, schemaProjectName);
  const tracks = useMemo(
    () => getMomentTracks(visibleEvents, schema, schemaProjectName, fieldFormat),
    [visibleEvents, schema, schemaProjectName, fieldFormat],
  );
  const trackOptions = useMemo(() => ({ tracks, view: trackView }), [tracks, trackView]);
  const trackLayout = useMemo(
    () =>
      resolvedViewport != undefined
        ? layoutMomentTracks({ ...trackOptions, viewport: resolvedViewport })
        : undefined,
    [resolvedViewport, trackOptions],
  );
  const visibleTrackLayout =
    previewTracks != undefined && previewTracks.base === trackLayout
      ? previewTracks.layout
      : trackLayout;
  const showTracks = resolvedViewport != undefined && enableList.event === "ENABLE";
  const timelineContentHeight = getTimelineContentHeight({
    eventLaneCount: visibleTrackLayout?.laneCount ?? 0,
    showEventLanes: showTracks,
  });
  const setTrackView = useCallback(
    (view: MomentTrackView) => {
      setMomentTimeline((old) => ({ ...old, views: { ...old.views, [trackScope]: view } }));
    },
    [setMomentTimeline, trackScope],
  );
  const handleTrackLayoutChange = useCallback(
    (layout: MomentTrackLayout | undefined) => {
      setPreviewTracks(
        layout != undefined && trackLayout != undefined ? { base: trackLayout, layout } : undefined,
      );
    },
    [trackLayout],
  );
  const trackLabelWidth = Math.min(480, Math.max(160, trackSettings.labelWidth));
  const trackColumnWidth = showTracks ? `min(${trackLabelWidth}px, 45%)` : 0;
  const resizeCleanup = useRef<() => void>(() => {});
  useEffect(
    () => () => {
      resizeCleanup.current();
    },
    [],
  );
  const startTrackResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      resizeCleanup.current();
      const initialX = event.clientX;
      const initialWidth =
        event.currentTarget.parentElement?.getBoundingClientRect().width ?? trackLabelWidth;
      const move = (next: PointerEvent) => {
        setMomentTimeline((old) => ({
          ...old,
          labelWidth: Math.min(480, Math.max(160, initialWidth + next.clientX - initialX)),
        }));
      };
      const finish = () => {
        resizeCleanup.current();
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", finish, { once: true });
      window.addEventListener("pointercancel", finish, { once: true });
      window.addEventListener("blur", finish, { once: true });
      resizeCleanup.current = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        window.removeEventListener("blur", finish);
        resizeCleanup.current = () => {};
      };
    },
    [setMomentTimeline, trackLabelWidth],
  );

  const toggleRollingEdit = useCallback((): void => {
    setRollingEditEnabled((old) => !old);
  }, [setRollingEditEnabled]);

  const toggleMomentSubtitle = useCallback((): void => {
    setMomentSubtitleEnabled((old) => !old);
  }, [setMomentSubtitleEnabled]);

  return (
    <div
      ref={scrubberRef}
      className={classes.root}
      tabIndex={0}
      data-timeline-scrubber="true"
      // Focus the timeline on any pointer interaction so its keyboard shortcuts activate.
      // Deferred to the next frame because the slider's mousedown preventDefault would
      // otherwise cancel the focus; capture phase so a child stopPropagation can't block it.
      onPointerDownCapture={onScrubberPointerDownCapture}
    >
      {isTimelineZoomEnabled() && (
        <KeyListener
          global
          keyDownHandlers={zoomKeyDownHandlers}
          commands={TIMELINE_ZOOM_COMMANDS}
        />
      )}
      <TimelineHoverTooltip ref={hoverTooltipRef} />
      <TimelineToolbar
        onHeightChange={props.onToolbarHeightChange}
        playback={props.playback}
        playbackOptions={props.playbackOptions}
        seekStep={props.seekStep}
        momentSettingsUrl={momentSettingsUrl}
        speed={props.speed}
        time={props.time}
        sourceInfo={props.sourceInfo}
        create={
          canCreateEvents
            ? ({ showLabel }) => (
                <MemoedEventButton disableControls={disableControls} showLabel={showLabel} />
              )
            : undefined
        }
        editing={({ showLabel }) => (
          <>
            {enableList.event === "ENABLE" && (
              <MemoedMomentSubtitleButton
                enabled={momentSubtitleEnabled}
                onClick={toggleMomentSubtitle}
                showLabel={showLabel}
              />
            )}
            {enableList.event === "ENABLE" && canWriteEvents && (
              <HoverableIconButton
                size="small"
                aria-label={t(
                  rollingEditEnabled
                    ? "disableLinkedEventAdjustment"
                    : "enableLinkedEventAdjustment",
                  { ns: "event" },
                )}
                title={t(
                  rollingEditEnabled
                    ? "disableLinkedEventAdjustment"
                    : "enableLinkedEventAdjustment",
                  { ns: "event" },
                )}
                aria-pressed={rollingEditEnabled}
                icon={<RollingEditIcon active={rollingEditEnabled} />}
                onClick={toggleRollingEdit}
              >
                {showLabel && (
                  <span style={{ fontSize: 12 }}>
                    {t(
                      rollingEditEnabled
                        ? "disableLinkedEventAdjustment"
                        : "enableLinkedEventAdjustment",
                      { ns: "event" },
                    )}
                  </span>
                )}
              </HoverableIconButton>
            )}
          </>
        )}
        zoom={
          <div className={classes.zoomControl}>
            <HoverableIconButton
              size="small"
              aria-label={t("zoomOut")}
              title={<CommandShortcutHint label={t("zoomOut")} commands={["timeline.zoomOut"]} />}
              disabled={disableZoomControls || zoomPercent <= ZOOM_PERCENT_EPSILON}
              icon={<ZoomOutIcon className={classes.zoomIcon} />}
              onClick={(event) => {
                zoomTimelineByKey("out");
                if (event.detail > 0) {
                  restoreScrubberFocus();
                }
              }}
            />
            <Tooltip
              // The slider is already labeled "Timeline zoom"; surface the quick-zoom hint as a
              // description so it doesn't override the slider's accessible name.
              describeChild
              open={zoomSliderHovered || zoomSliderDragging}
              title={
                <ShortcutHint
                  label={t("shortcutZoomCursor")}
                  keys={[`${modLabel()} + ${t("mouseWheel")}`]}
                />
              }
            >
              <MuiSlider
                aria-label={t("timelineZoom")}
                className={classes.zoomSlider}
                disabled={disableZoomControls}
                min={0}
                max={100}
                size="small"
                value={zoomPercent ?? 0}
                onChange={handleZoomSliderChange}
                onChangeCommitted={handleZoomSliderChangeCommitted}
                onMouseEnter={() => {
                  setZoomSliderHovered(true);
                }}
                onMouseLeave={() => {
                  setZoomSliderHovered(false);
                }}
              />
            </Tooltip>
            <HoverableIconButton
              size="small"
              aria-label={t("zoomIn")}
              title={<CommandShortcutHint label={t("zoomIn")} commands={["timeline.zoomIn"]} />}
              disabled={disableZoomControls || zoomPercent >= 100 - ZOOM_PERCENT_EPSILON}
              icon={<ZoomInIcon className={classes.zoomIcon} />}
              onClick={(event) => {
                zoomTimelineByKey("in");
                if (event.detail > 0) {
                  restoreScrubberFocus();
                }
              }}
            />
          </div>
        }
        fit={({ showLabel }) => (
          <HoverableIconButton
            size="small"
            title={
              <CommandShortcutHint label={t("shortcutZoomFit")} commands={["timeline.zoomFit"]} />
            }
            aria-label={t("shortcutZoomFit")}
            icon={<FitScreenIcon fontSize="small" />}
            onClick={resetZoom}
          >
            {showLabel && <span style={{ fontSize: 12 }}>{t("shortcutZoomFit")}</span>}
          </HoverableIconButton>
        )}
        help={({ showLabel }) => <ShortcutsHelpButton showLabel={showLabel} />}
      />
      <div className={classes.timelineViewport} data-timeline-scroll-container>
        <div className={classes.timelineRow} style={{ minHeight: timelineContentHeight }}>
          {showTracks && visibleTrackLayout != undefined && (
            <div
              className={classes.trackColumn}
              data-moment-track-controls
              style={{ width: trackColumnWidth }}
            >
              <div className={classes.trackList}>
                <MomentTrackList
                  layout={visibleTrackLayout}
                  view={trackView}
                  onViewChange={setTrackView}
                />
              </div>
              <div
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-label={t("trackListWidth", { ns: "event" })}
                aria-valuemin={160}
                aria-valuemax={480}
                aria-valuenow={trackLabelWidth}
                className={classes.trackResizer}
                data-testid="moment-track-resizer"
                onPointerDown={startTrackResize}
                onKeyDown={(event) => {
                  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                    event.preventDefault();
                    event.stopPropagation();
                    setMomentTimeline((old) => ({
                      ...old,
                      labelWidth: Math.min(
                        480,
                        Math.max(160, old.labelWidth + (event.key === "ArrowLeft" ? -10 : 10)),
                      ),
                    }));
                  }
                }}
              />
            </div>
          )}
          <div
            ref={timelineContentRef}
            id="timeline-content"
            className={classes.timelineContent}
            data-testid="timeline-content"
            style={{ minHeight: timelineContentHeight }}
            onPointerMoveCapture={onTimelineContentPointerMoveCapture}
            onPointerOutCapture={onTimelineContentPointerOut}
            onPointerUp={finishTimelinePointerInteraction}
          >
            {resolvedViewport && startTime && (
              <DiagnosticPreview startTime={startTime} viewport={resolvedViewport} />
            )}
            {resolvedViewport && (
              <Stack
                position="absolute"
                flex="auto"
                fullWidth
                style={{ height: EVENT_LANE_LAYER_TOP_PX, top: 0 }}
              >
                <ProgressPlot loading={loading} viewport={resolvedViewport} />
              </Stack>
            )}
            <Stack ref={sliderLayerRef} fullHeight fullWidth position="absolute" flex={1}>
              {resolvedViewport && (
                <Slider
                  key={playerId}
                  disabled={
                    presence === PlayerPresence.ERROR || min == undefined || max == undefined
                  }
                  seekBlocked={isKeyframeSearchActive}
                  onContextMenu={onContextMenu}
                  onHoverOver={onHoverOver}
                  onHoverOut={onHoverOut}
                  onChange={onChange}
                  cursor={cursor}
                  viewport={resolvedViewport}
                />
              )}
            </Stack>
            {resolvedViewport && (
              <Stack
                data-testid="timeline-file-layer"
                position="absolute"
                fullWidth
                style={{
                  height: BAG_OVERLAY_HEIGHT_PX,
                  top: TIMELINE_BAG_OVERLAY_TOP_PX,
                  pointerEvents: "none",
                }}
              >
                <BagsOverlay viewport={resolvedViewport} />
              </Stack>
            )}
            <div className={classes.laneLayer} data-testid="event-lane-layer">
              {resolvedViewport && enableList.event === "ENABLE" && (
                <EventsOverlay
                  componentId={hoverComponentId}
                  canWriteEvents={canWriteEvents}
                  canDeleteEvents={canDeleteEvents}
                  onFocusEvent={focusEvent}
                  isDragging={isDragging}
                  eventContextMenuRequest={eventContextMenuRequest}
                  onEventContextMenuHandled={handleEventContextMenuHandled}
                  trackLayout={trackLayout}
                  trackOptions={trackOptions}
                  onTrackLayoutChange={handleTrackLayoutChange}
                  onSeek={onChange}
                  rollingEditEnabled={rollingEditEnabled}
                  setCursor={setCursor}
                  viewport={resolvedViewport}
                />
              )}
            </div>
            {resolvedViewport && (
              <Stack
                className={classes.hoverTickLayer}
                data-testid="playback-hover-tick-layer"
                fullHeight
                fullWidth
                position="absolute"
                flex={1}
              >
                <PlaybackBarHoverTicks componentId={hoverComponentId} viewport={resolvedViewport} />
              </Stack>
            )}
          </div>
        </div>
      </div>
      {isZoomed && (
        <div style={{ display: "flex" }}>
          <div style={{ width: trackColumnWidth, flexShrink: 0 }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <TimelineScrollbar
              viewport={resolvedViewport}
              onScroll={onScrollbarScroll}
              disabled={disableControls}
            />
          </div>
        </div>
      )}
    </div>
  );
}
