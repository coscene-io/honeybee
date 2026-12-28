// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import { FileSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/file_pb";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import toast from "react-hot-toast";
import { useTranslation } from "react-i18next";
import { useAsyncFn, useLatest } from "react-use";
import { v4 as uuidv4 } from "uuid";

import { scaleValue as scale } from "@foxglove/den/math";
import { useGuaranteedContext } from "@foxglove/hooks";
import Logger from "@foxglove/log";
import {
  compare,
  subtract,
  Time,
  toSec,
  fromNanoSec,
  add,
  isTimeInRangeInclusive,
} from "@foxglove/rostime";
import { deleteEventWithFile } from "@foxglove/studio-base/components/Events/deleteEventWithFile";
import { useVisibleEvents } from "@foxglove/studio-base/components/Events/useVisibleEvents";
import KeyListener from "@foxglove/studio-base/components/KeyListener";
import {
  MessagePipelineContext,
  useMessagePipeline,
  useMessagePipelineGetter,
  useMessagePipelineSubscribe,
  usePresentedTimeGetter,
  usePresentedTimeSubscribe,
} from "@foxglove/studio-base/components/MessagePipeline";
import { getSnappedEventMark } from "@foxglove/studio-base/components/PlaybackControls/eventSnap";
import { timelineDurationSeconds } from "@foxglove/studio-base/components/PlaybackControls/eventTimeContainment";
import { buildEventTimeUpdate } from "@foxglove/studio-base/components/PlaybackControls/eventTimeEdit";
import { getEventTimeIndex } from "@foxglove/studio-base/components/PlaybackControls/eventTimeIndex";
import {
  getMomentTracks,
  isMomentTrackCollapsed,
  isMomentTrackHidden,
  EMPTY_TRACK_VIEW,
  type MomentTrack,
} from "@foxglove/studio-base/components/PlaybackControls/momentTracks";
import { isTimelineKeyboardEvent } from "@foxglove/studio-base/components/PlaybackControls/timelineKeyboardFocus";
import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import {
  CoScenePlaylistStore,
  usePlaylist,
} from "@foxglove/studio-base/context/CoScenePlaylistContext";
import { CoreDataStore, useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import {
  EventsStore,
  TimelinePositionedEvent,
  TimelinePositionedEventMark,
  useEvents,
} from "@foxglove/studio-base/context/EventsContext";
import {
  TimelineInteractionStateContext,
  TimelineInteractionStateStore,
  useHoverValue,
  useTimelineInteractionState,
} from "@foxglove/studio-base/context/TimelineInteractionStateContext";
import {
  useWorkspaceStore,
  type WorkspaceContextStore,
} from "@foxglove/studio-base/context/Workspace/WorkspaceContext";
import { useConfirm } from "@foxglove/studio-base/hooks/useConfirm";
import { PlayerPresence } from "@foxglove/studio-base/players/types";
import CoSceneConsoleApi, {
  SingleFileGetEventsRequest,
  EventList,
} from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import {
  stringToColor,
  BinaryOperator,
  CosQuery,
  SerializeOption,
} from "@foxglove/studio-base/util/coscene";
import { QueryFields } from "@foxglove/studio-base/util/queries";
import { durationToNanoSeconds } from "@foxglove/studio-base/util/time";

import { getEventQueryBound } from "./eventQueryTime";

const log = Logger.getLogger(__filename);

async function positionEvents(
  events: EventList,
  startTime: Time,
  endTime: Time,
  api: CoSceneConsoleApi,
): Promise<TimelinePositionedEvent[]> {
  const startSecs = toSec(startTime);
  const endSecs = toSec(endTime);

  const fullEvents = await Promise.all(
    events.map(async (eventInfo) => {
      const event = eventInfo.event;
      if (!event.triggerTime) {
        throw new Error("Event does not have a trigger time");
      }

      const eventStartTime = fromNanoSec(
        event.triggerTime.seconds * BigInt(1e9) + BigInt(event.triggerTime.nanos),
      );

      const eventEndTime = add(eventStartTime, fromNanoSec(durationToNanoSeconds(event.duration)));

      const startTimeInSeconds = toSec(eventStartTime);
      const endTimeInSeconds = toSec(eventEndTime);

      const startPosition = scale(startTimeInSeconds, startSecs, endSecs, 0, 1);
      const endPosition = scale(endTimeInSeconds, startSecs, endSecs, 0, 1);

      let imgUrl;
      const imgFileName = event.files[0];

      if (imgFileName != undefined) {
        const imgFile = create(FileSchema, {
          name: imgFileName,
        });

        const res = await api.generateFileDownloadUrl({ file: imgFile });

        imgUrl = res.preSignedUrl;
      }

      return {
        event,
        startTime: eventStartTime,
        endTime: eventEndTime,
        endPosition,
        startPosition,
        time: startTimeInSeconds,
        secondsSinceStart: timelineDurationSeconds(startTime, eventStartTime),
        color: stringToColor(event.record),
        imgUrl,
        recordDisplayName: eventInfo.recordDisplayName,
        projectDisplayName: eventInfo.projectDisplayName,
      };
    }),
  );

  return fullEvents.sort((a, b) => a.startPosition - b.startPosition);
}

export function positionEventMark({
  currentTime,
  startTime,
  endTime,
}: {
  currentTime: Time;
  startTime: Time;
  endTime: Time;
}): TimelinePositionedEventMark {
  const uuid = uuidv4();

  const startSecs = toSec(startTime);
  const endSecs = toSec(endTime);

  const currentTimeInSeconds = toSec(currentTime);

  const currentTimePosition = scale(currentTimeInSeconds, startSecs, endSecs, 0, 1);

  return {
    time: currentTime,
    position: currentTimePosition,
    key: uuid,
  };
}

const selectEventFetchCount = (store: EventsStore) => store.eventFetchCount;
const selectSetEvents = (store: EventsStore) => store.setEvents;
const selectSetEventsAtHoverValue = (store: TimelineInteractionStateStore) =>
  store.setEventsAtHoverValue;
const selectStartTime = (ctx: MessagePipelineContext) => ctx.playerState.activeData?.startTime;
const selectEndTime = (ctx: MessagePipelineContext) => ctx.playerState.activeData?.endTime;
const selectBagFiles = (state: CoScenePlaylistStore) => state.bagFiles;
const selectEventMarks = (store: EventsStore) => store.eventMarks;
const selectSetEventMarks = (store: EventsStore) => store.setEventMarks;
const selectPause = (ctx: MessagePipelineContext) => ctx.pausePlayback;
const selectSeek = (ctx: MessagePipelineContext) => ctx.seekPlayback;
const selectLoopedEvent = (store: TimelineInteractionStateStore) => store.loopedEvent;
const selectSetLoopedEvent = (store: TimelineInteractionStateStore) => store.setLoopedEvent;
const selectExternalInitConfig = (state: CoreDataStore) => state.externalInitConfig;
const selectSetCustomFieldSchema = (store: EventsStore) => store.setCustomFieldSchema;
const selectSelectedEventId = (store: EventsStore) => store.selectedEventId;
const selectSelectEvent = (store: EventsStore) => store.selectEvent;
const selectRefreshEvents = (store: EventsStore) => store.refreshEvents;
const selectEnableList = (store: CoreDataStore) => store.getEnableList();
const selectProject = (store: CoreDataStore) => store.project;
const selectRecord = (store: CoreDataStore) => store.record;
const selectRollingEditEnabled = (store: WorkspaceContextStore) =>
  store.playbackControls.rollingEditEnabled;

function ActiveLoopedEventPlaybackSync({
  loopedEvent,
}: {
  loopedEvent: NonNullable<ReturnType<typeof selectLoopedEvent>>;
}): ReactNull {
  const timelineInteractionStore = useGuaranteedContext(TimelineInteractionStateContext);
  const getMessagePipeline = useMessagePipelineGetter();
  const subscribeMessagePipeline = useMessagePipelineSubscribe();
  const getPresentedTime = usePresentedTimeGetter();
  const subscribePresentedTime = usePresentedTimeSubscribe();
  const setLoopedEvent = useTimelineInteractionState(selectSetLoopedEvent);
  const previousSeekTimeRef = useRef<number | undefined>(
    getMessagePipeline().playerState.activeData?.lastSeekTime,
  );
  const pendingLoopSeekRef = useRef(false);

  useEffect(() => {
    pendingLoopSeekRef.current = false;
    let exited = false;

    const handleSyncCheck = (ctx: MessagePipelineContext, source: "pipeline" | "presented") => {
      // Guard against stale closures firing synchronously during a Moment A -> B switch before React
      // unmounts the previous ActiveLoopedEventPlaybackSync instance.
      if (exited || timelineInteractionStore.getState().loopedEvent !== loopedEvent) {
        return;
      }
      // A slow seek can acknowledge its target before lastSeekTime changes.
      // Wait for completion so a manual seek is not mistaken for playback overshoot.
      if (ctx.playerState.presence === PlayerPresence.BUFFERING) {
        return;
      }

      const activeData = ctx.playerState.activeData;
      const lastSeekTime = activeData?.lastSeekTime;
      let hasSeeked = false;
      if (source === "pipeline") {
        hasSeeked = previousSeekTimeRef.current !== lastSeekTime;
        previousSeekTimeRef.current = lastSeekTime;
      }

      const presentedTime = getPresentedTime();
      const seek = ctx.seekPlayback;
      if (seek == undefined) {
        return;
      }

      if (hasSeeked) {
        const seekDestination = activeData?.currentTime ?? presentedTime;
        if (seekDestination == undefined) {
          return;
        }
        if (!isTimeInRangeInclusive(seekDestination, loopedEvent.startTime, loopedEvent.endTime)) {
          exited = true;
          pendingLoopSeekRef.current = false;
          setLoopedEvent(undefined);
          return;
        }
        // Only clear pendingLoopSeekRef once the displayed presentedTime itself lands inside
        // the Moment, preventing duplicate wrap seeks before rAF paints the seeked frame.
        if (
          presentedTime != undefined &&
          isTimeInRangeInclusive(presentedTime, loopedEvent.startTime, loopedEvent.endTime)
        ) {
          pendingLoopSeekRef.current = false;
        }
        return;
      }

      if (presentedTime == undefined) {
        return;
      }

      if (isTimeInRangeInclusive(presentedTime, loopedEvent.startTime, loopedEvent.endTime)) {
        pendingLoopSeekRef.current = false;
        return;
      }

      // If an accepted seek into the Moment is already in flight (e.g. immediately after
      // clicking Loop Play from outside the Moment), wait for it to land without cancelling.
      const acceptedSeek = activeData?.acceptedSeek;
      if (
        acceptedSeek?.backfillPending === true &&
        isTimeInRangeInclusive(acceptedSeek.target, loopedEvent.startTime, loopedEvent.endTime)
      ) {
        pendingLoopSeekRef.current = true;
        return;
      }

      // Playback can overshoot the boundary at high speed; wrap to start without duplicating.
      if (!pendingLoopSeekRef.current) {
        pendingLoopSeekRef.current = true;
        seek(loopedEvent.startTime);
      }
    };

    handleSyncCheck(getMessagePipeline(), "pipeline");
    const unsubPipeline = subscribeMessagePipeline((ctx) => {
      handleSyncCheck(ctx, "pipeline");
    });
    const unsubPresented = subscribePresentedTime(() => {
      handleSyncCheck(getMessagePipeline(), "presented");
    });
    return () => {
      exited = true;
      unsubPresented();
      unsubPipeline();
    };
  }, [
    getMessagePipeline,
    getPresentedTime,
    loopedEvent,
    setLoopedEvent,
    subscribeMessagePipeline,
    subscribePresentedTime,
    timelineInteractionStore,
  ]);

  return ReactNull;
}

function LoopedEventPlaybackSync(): React.JSX.Element | ReactNull {
  const loopedEvent = useTimelineInteractionState(selectLoopedEvent);
  if (loopedEvent == undefined) {
    return ReactNull;
  }
  return <ActiveLoopedEventPlaybackSync loopedEvent={loopedEvent} />;
}

/**
 * Syncs events from server and syncs hovered event with hovered time.
 */
export function EventsSyncAdapter(): React.JSX.Element {
  const consoleApi = useConsoleApi();
  const getPresentedTime = usePresentedTimeGetter();
  const setEvents = useEvents(selectSetEvents);
  const setEventsAtHoverValue = useTimelineInteractionState(selectSetEventsAtHoverValue);
  const eventMarks = useEvents(selectEventMarks);
  const setEventMarks = useEvents(selectSetEventMarks);
  const [hoverComponentId] = useState<string>(() => uuidv4());
  const hoverValue = useHoverValue({ componentId: hoverComponentId, isPlaybackSeconds: true });
  const startTime = useMessagePipeline(selectStartTime);
  const endTime = useMessagePipeline(selectEndTime);
  const eventFetchCount = useEvents(selectEventFetchCount);
  const bagFiles = usePlaylist(selectBagFiles);
  const pause = useMessagePipeline(selectPause);
  const seek = useMessagePipeline(selectSeek);
  const rollingEditEnabled = useWorkspaceStore(selectRollingEditEnabled);
  const setCustomFieldSchema = useEvents(selectSetCustomFieldSchema);
  const selectedEventId = useEvents(selectSelectedEventId);
  const selectEvent = useEvents(selectSelectEvent);
  const refreshEvents = useEvents(selectRefreshEvents);
  const confirm = useConfirm();
  const { t } = useTranslation("event");

  const externalInitConfig = useCoreData(selectExternalInitConfig);
  const enableList = useCoreData(selectEnableList);
  const project = useCoreData(selectProject);
  const record = useCoreData(selectRecord);
  const schema = useEvents((store) => store.customFieldSchema);
  const schemaProjectName = useEvents((store) => store.customFieldSchemaProjectName);
  const visibleEvents = useVisibleEvents();
  const trackScope = schemaProjectName ?? project.value?.name ?? "";
  const trackView = useWorkspaceStore(
    (store) => store.playbackControls.momentTimeline?.views[trackScope] ?? EMPTY_TRACK_VIEW,
  );
  const navigationEvents = useMemo(() => {
    const names = new Set<string>();
    const visit = (track: MomentTrack) => {
      if (isMomentTrackCollapsed(track, trackView)) {
        return;
      }
      if (!isMomentTrackHidden(track, trackView)) {
        track.events.forEach((entry) => names.add(entry.event.name));
      }
      track.children.forEach(visit);
    };
    getMomentTracks(visibleEvents, schema, schemaProjectName).forEach(visit);
    return visibleEvents.filter((entry) => names.has(entry.event.name));
  }, [visibleEvents, schema, schemaProjectName, trackView]);

  // Mirror Scrubber.tsx: editing/deleting moments requires the feature enabled, the matching
  // permission, and a non-archived project and record.
  const canWriteEvents = useMemo(
    () =>
      enableList.event === "ENABLE" &&
      consoleApi.updateEvent.permission() &&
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

  useEffect(() => {
    let active = true;
    let requestVersion = 0;
    setCustomFieldSchema(undefined);
    if (externalInitConfig?.warehouseId && externalInitConfig.projectId) {
      const projectName = `warehouses/${externalInitConfig.warehouseId}/projects/${externalInitConfig.projectId}`;
      const refreshSchema = () => {
        const version = ++requestVersion;
        void consoleApi
          .getMomentCustomFieldSchema(projectName)
          .then((nextSchema) => {
            if (active && version === requestVersion) {
              setCustomFieldSchema(nextSchema, projectName);
            }
          })
          .catch((error: unknown) => {
            log.error(error);
          });
      };
      refreshSchema();

      // A tab return may fire both visibilitychange and focus. Refresh once per return,
      // keeping the current rules visible while the new project snapshot is loading.
      let foreground = document.visibilityState === "visible" && document.hasFocus();
      const onForegroundChange = () => {
        const nextForeground = document.visibilityState === "visible" && document.hasFocus();
        if (nextForeground && !foreground) {
          refreshSchema();
        }
        foreground = nextForeground;
      };
      window.addEventListener("focus", onForegroundChange);
      window.addEventListener("blur", onForegroundChange);
      document.addEventListener("visibilitychange", onForegroundChange);
      return () => {
        active = false;
        window.removeEventListener("focus", onForegroundChange);
        window.removeEventListener("blur", onForegroundChange);
        document.removeEventListener("visibilitychange", onForegroundChange);
      };
    }
    return () => {
      active = false;
    };
  }, [
    consoleApi,
    externalInitConfig?.warehouseId,
    externalInitConfig?.projectId,
    setCustomFieldSchema,
  ]);

  const timeRange = useMemo(() => {
    if (!startTime || !endTime) {
      return undefined;
    }

    return timelineDurationSeconds(startTime, endTime);
  }, [endTime, startTime]);

  // Sync events with console API.
  const [_events, syncEvents] = useAsyncFn(async () => {
    // Compare start and end time to avoid a redundant fetch as the
    // datasource bootstraps through the state where they are not
    // completely determined.

    if (!bagFiles.loading && bagFiles.value && bagFiles.value.length > 0) {
      const getEventsRequest: SingleFileGetEventsRequest[] = [];

      bagFiles.value.forEach((bagFile) => {
        if (!bagFile.startTime || !bagFile.endTime) {
          return;
        }

        const fileSource = bagFile.name;
        const currentBagStartTime = getEventQueryBound(bagFile.startTime, "lower");
        const currentBagEndTime = getEventQueryBound(bagFile.endTime, "upper");

        if (bagFile.fileType === "GHOST_RESULT_FILE") {
          const projectName = fileSource.split("/workflowRuns/")[0];
          const jubRunName = fileSource.split("/outputs/")[0];
          const filter = `record.job_run="${jubRunName}"`;

          if (projectName == undefined) {
            throw new Error("wrong source name");
          }

          getEventsRequest.push({
            projectName,
            filter,
            startTime: currentBagStartTime,
            endTime: currentBagEndTime,
            projectDisplayName: bagFile.projectDisplayName ?? "",
            recordDisplayName: bagFile.recordDisplayName ?? "",
          });
        } else {
          const projectName = fileSource.split("/records/")[0];
          const recordId = fileSource.split("/files/")[0]?.split("/").pop();
          const defaultFilter = CosQuery.Companion.empty();

          if (projectName == undefined) {
            throw new Error("wrong source name");
          }

          if (recordId == undefined) {
            throw new Error("wrong recordId");
          }

          defaultFilter.setField(QueryFields.RECORD_DOT_ID, [BinaryOperator.EQ], [recordId]);
          defaultFilter.setField(QueryFields.RECORD_JOB_RUN, [BinaryOperator.EQ], ["null"]);
          getEventsRequest.push({
            projectName,
            filter: defaultFilter.toQueryString(new SerializeOption(false)),
            startTime: currentBagStartTime,
            endTime: currentBagEndTime,
            projectDisplayName: bagFile.projectDisplayName ?? "",
            recordDisplayName: bagFile.recordDisplayName ?? "",
          });
        }
      });

      if (startTime && endTime) {
        try {
          const eventList = await consoleApi.getEvents({ fileList: getEventsRequest });
          setEvents({
            loading: false,
            value: await positionEvents(eventList, startTime, endTime, consoleApi),
          });
        } catch (error) {
          log.error(error);
          setEvents({ loading: false, error });
        }
      }
    }
    // Don't listen to bagFiles.value, because if generating media, it will cause infinite re-render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bagFiles.loading, startTime, endTime, consoleApi, setEvents]);

  useEffect(() => {
    syncEvents().catch((error: unknown) => {
      log.error(error);
    });
  }, [syncEvents, eventFetchCount]);

  // Sync hovered value and hovered events.
  useEffect(() => {
    if (hoverValue && startTime && endTime && timeRange != undefined && timeRange > 0) {
      const index = getEventTimeIndex(navigationEvents, startTime);
      const hoveredEvents =
        hoverValue.absoluteSeconds != undefined
          ? index.atAbsoluteTime(hoverValue.absoluteSeconds, endTime)
          : index.atRelativeTime(hoverValue.value, timeRange);
      setEventsAtHoverValue(hoveredEvents);
    } else {
      setEventsAtHoverValue([]);
    }
  }, [hoverValue, setEventsAtHoverValue, startTime, endTime, timeRange, navigationEvents]);

  const startTimeRef = useLatest(startTime);
  const endTimeRef = useLatest(endTime);
  const eventMarksRef = useLatest(eventMarks);
  const pauseRef = useLatest(pause);
  const selectedEventIdRef = useLatest(selectedEventId);
  const eventsRef = useLatest(navigationEvents);
  const seekRef = useLatest(seek);

  const handleDigit1 = useCallback(
    (e: KeyboardEvent) => {
      const current = getPresentedTime();
      const start = startTimeRef.current;
      const end = endTimeRef.current;
      const marks = eventMarksRef.current;

      if (!e.altKey || !current || !start || !end || marks.length >= 2) {
        return;
      }

      // Pause playback when the second marker is added
      if (marks.length === 1) {
        pauseRef.current?.();
      }

      const mark = positionEventMark({ currentTime: current, startTime: start, endTime: end });
      const nextMark = rollingEditEnabled
        ? getSnappedEventMark({
            mark,
            events: eventsRef.current,
            direction: marks.length === 0 ? "earlier" : "later",
          })
        : mark;
      const nextMarks = [...marks, nextMark].sort((a, b) => compare(a.time, b.time));

      setEventMarks(nextMarks);
    },
    [
      endTimeRef,
      eventMarksRef,
      eventsRef,
      getPresentedTime,
      pauseRef,
      rollingEditEnabled,
      setEventMarks,
      startTimeRef,
    ],
  );

  const getSelectedEvent = useCallback((): TimelinePositionedEvent | undefined => {
    const id = selectedEventIdRef.current;
    if (id == undefined) {
      return undefined;
    }
    return eventsRef.current.find((e) => e.event.name === id);
  }, [eventsRef, selectedEventIdRef]);

  // ↑ / ↓ : select the previous / next moment (events are sorted by start) and seek to it.
  const selectAdjacentEvent = useCallback(
    (direction: 1 | -1) => {
      const list = eventsRef.current;
      if (list.length === 0) {
        return;
      }
      const currentId = selectedEventIdRef.current;
      const currentIndex =
        currentId == undefined ? -1 : list.findIndex((e) => e.event.name === currentId);

      const nextIndex =
        currentIndex === -1
          ? direction === 1
            ? 0
            : list.length - 1
          : Math.min(Math.max(currentIndex + direction, 0), list.length - 1);

      const next = list[nextIndex];
      if (next == undefined) {
        return;
      }
      selectEvent(next.event.name);
      seekRef.current?.(next.startTime);
    },
    [eventsRef, seekRef, selectEvent, selectedEventIdRef],
  );

  // I / O : set the selected moment's start / end edge to the current playhead.
  const setSelectedEventEdgeToPlayhead = useCallback(
    (edge: "start" | "end") => {
      if (!canWriteEvents) {
        return;
      }
      const event = getSelectedEvent();
      const current = getPresentedTime();
      const start = startTimeRef.current;
      if (event == undefined || current == undefined || start == undefined) {
        return;
      }

      const playheadSec = toSec(subtract(current, start));
      const eventStartSec = event.secondsSinceStart;
      const eventEndSec = event.secondsSinceStart + toSec(subtract(event.endTime, event.startTime));

      const nextStartSec = edge === "start" ? Math.min(playheadSec, eventEndSec) : eventStartSec;
      const nextEndSec = edge === "end" ? Math.max(playheadSec, eventStartSec) : eventEndSec;
      if (nextEndSec <= nextStartSec) {
        return;
      }

      void (async () => {
        try {
          await consoleApi.updateEvent(
            buildEventTimeUpdate({
              sourceEvent: event.event,
              startTime: event.startTime,
              startTimeOffsetSec: nextStartSec - event.secondsSinceStart,
              durationSec: nextEndSec - nextStartSec,
            }),
          );
        } catch (error) {
          log.error(error);
        } finally {
          refreshEvents();
        }
      })();
    },
    [canWriteEvents, consoleApi, getPresentedTime, getSelectedEvent, refreshEvents, startTimeRef],
  );

  // Delete / Backspace : delete the selected moment after a confirmation.
  const deleteSelectedEvent = useCallback(() => {
    if (!canDeleteEvents) {
      return;
    }
    const event = getSelectedEvent();
    if (event == undefined) {
      return;
    }
    void (async () => {
      const response = await confirm({
        title: t("deleteConfirmTitle"),
        prompt: t("deleteConfirmPrompt"),
        ok: t("delete"),
        cancel: t("cancel"),
        variant: "danger",
      });
      if (response !== "ok") {
        return;
      }
      try {
        await deleteEventWithFile({ consoleApi, event });
        selectEvent(undefined);
        toast.success(t("momentDeleted"));
      } catch (error) {
        log.error(error);
        toast.error(t("errorDeletingEvent"));
      } finally {
        refreshEvents();
      }
    })();
  }, [canDeleteEvents, confirm, consoleApi, getSelectedEvent, refreshEvents, selectEvent, t]);

  // The moment-editing shortcuts only respond when focus is on the timeline scrubber, so they
  // don't fire globally and clash with other panels (e.g. the Table / Raw Message panels' own
  // arrow-key navigation). Returning false lets the event fall through to those panels.
  // Letters are keyed by `event.key` ("i"/"o") rather than `event.code` so modifier combos like
  // Shift+I don't trigger them (matches the Plot panel's v/b convention).
  const hasPlainModifier = useCallback(
    (e: KeyboardEvent) => e.ctrlKey || e.metaKey || e.altKey || e.shiftKey,
    [],
  );

  const keyDownHandlers = useMemo(
    () => ({
      Digit1: handleDigit1,
      ArrowUp: (e: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(e) || hasPlainModifier(e)) {
          return false;
        }
        selectAdjacentEvent(-1);
        return true;
      },
      ArrowDown: (e: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(e) || hasPlainModifier(e)) {
          return false;
        }
        selectAdjacentEvent(1);
        return true;
      },
      Enter: (e: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(e) || hasPlainModifier(e)) {
          return false;
        }
        const event = getSelectedEvent();
        if (event == undefined) {
          return false;
        }
        seekRef.current?.(event.startTime);
        return true;
      },
      i: (e: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(e) || hasPlainModifier(e)) {
          return false;
        }
        setSelectedEventEdgeToPlayhead("start");
        return true;
      },
      o: (e: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(e) || hasPlainModifier(e)) {
          return false;
        }
        setSelectedEventEdgeToPlayhead("end");
        return true;
      },
      Delete: (e: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(e)) {
          return false;
        }
        deleteSelectedEvent();
        return true;
      },
      Backspace: (e: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(e)) {
          return false;
        }
        deleteSelectedEvent();
        return true;
      },
    }),
    [
      deleteSelectedEvent,
      getSelectedEvent,
      handleDigit1,
      hasPlainModifier,
      seekRef,
      selectAdjacentEvent,
      setSelectedEventEdgeToPlayhead,
    ],
  );

  return (
    <>
      <LoopedEventPlaybackSync />
      <KeyListener global keyDownHandlers={keyDownHandlers} />
    </>
  );
}
