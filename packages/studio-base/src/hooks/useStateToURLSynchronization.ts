// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useCallback, useEffect, useRef } from "react";

import type { Time } from "@foxglove/rostime";
import {
  MessagePipelineContext,
  useMessagePipeline,
  useMessagePipelineGetter,
  useMessagePipelineSubscribe,
} from "@foxglove/studio-base/components/MessagePipeline";
import {
  LayoutState,
  useCurrentLayoutSelector,
} from "@foxglove/studio-base/context/CurrentLayoutContext";
import { PlayerCapabilities, PlayerPresence } from "@foxglove/studio-base/players/types";
import { AppURLState, updateAppURLState } from "@foxglove/studio-base/util/appURLState";
import { getBrowserSession } from "@foxglove/studio-base/util/browserSession";

const URL_TIME_SYNC_DEBOUNCE_MS = 500;

const selectCanSeek = (ctx: MessagePipelineContext) =>
  ctx.playerState.capabilities.includes(PlayerCapabilities.playbackControl);
const selectPlayerPresence = (ctx: MessagePipelineContext) => ctx.playerState.presence;
const selectLayoutIdForUrlSync = (layoutState: LayoutState) =>
  layoutState.selectedLayout?.transient === true ? undefined : layoutState.selectedLayout?.id;

function canSyncUrlForCurrentSession(): boolean {
  const session = getBrowserSession();
  return !session || session.preservesPlayback() || session.getStatus() === "current";
}

function updateUrl(newState: AppURLState) {
  const newStateUrl = updateAppURLState(new URL(window.location.href), newState);
  window.history.replaceState(undefined, "", newStateUrl.href);
}

/**
 * Syncs our current player state and time with the URL in the address bar.
 * CoScene do not sync stablePlayerUrlState.parameters
 */
export function useStateToURLSynchronization(): void {
  const canSeek = useMessagePipeline(selectCanSeek);
  const playerPresence = useMessagePipeline(selectPlayerPresence);
  const getMessagePipeline = useMessagePipelineGetter();
  const subscribeMessagePipeline = useMessagePipelineSubscribe();
  const layoutId = useCurrentLayoutSelector(selectLayoutIdForUrlSync);

  const latestRef = useRef({ canSeek, playerPresence, layoutId });
  latestRef.current = { canSeek, playerPresence, layoutId };

  const latestCurrentTimeRef = useRef<Time | undefined>(undefined);
  const lastSyncedTimeRef = useRef<Time | undefined>(undefined);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const maxWaitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const cancelPendingTimeSync = useCallback(() => {
    if (debounceTimerRef.current != undefined) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = undefined;
    }
    if (maxWaitTimerRef.current != undefined) {
      clearTimeout(maxWaitTimerRef.current);
      maxWaitTimerRef.current = undefined;
    }
  }, []);

  const flushTimeToUrl = useCallback(() => {
    cancelPendingTimeSync();
    if (!latestRef.current.canSeek || !canSyncUrlForCurrentSession()) {
      return;
    }
    const timeToSync = latestCurrentTimeRef.current;
    if (timeToSync != undefined && timeToSync !== lastSyncedTimeRef.current) {
      lastSyncedTimeRef.current = timeToSync;
      updateUrl({ time: timeToSync });
    }
  }, [cancelPendingTimeSync]);

  const scheduleTimeSync = useCallback(() => {
    if (debounceTimerRef.current != undefined) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(flushTimeToUrl, URL_TIME_SYNC_DEBOUNCE_MS);
    maxWaitTimerRef.current ??= setTimeout(flushTimeToUrl, URL_TIME_SYNC_DEBOUNCE_MS);
  }, [flushTimeToUrl]);

  useEffect(() => {
    const session = getBrowserSession();
    return session?.subscribe(() => {
      if (session.preservesPlayback() || session.getStatus() === "current") {
        return;
      }
      cancelPendingTimeSync();
      // Capture the exact position before player teardown; do not wait for debounce.
      const currentTime =
        getMessagePipeline().playerState.activeData?.currentTime ?? latestCurrentTimeRef.current;
      if (currentTime != undefined) {
        updateUrl({ time: currentTime });
      }
      const currentLayoutId = latestRef.current.layoutId;
      if (currentLayoutId != undefined) {
        updateUrl({ layoutId: currentLayoutId });
      }
    });
  }, [cancelPendingTimeSync, getMessagePipeline]);

  // Sync layoutId with the url.
  useEffect(() => {
    if (!canSyncUrlForCurrentSession()) {
      return;
    }
    if (layoutId == undefined) {
      return;
    }

    updateUrl({ layoutId });
  }, [layoutId]);

  // Sync current time with the url on player capability / presence transitions.
  useEffect(() => {
    const currentTime = getMessagePipeline().playerState.activeData?.currentTime;
    latestCurrentTimeRef.current = currentTime;
    if (!canSyncUrlForCurrentSession()) {
      cancelPendingTimeSync();
      return;
    }
    if (currentTime == undefined) {
      lastSyncedTimeRef.current = undefined;
    }
    // Keep the launch seek time while authentication and player initialization are pending.
    if (canSeek && currentTime != undefined) {
      if (lastSyncedTimeRef.current == undefined) {
        lastSyncedTimeRef.current = currentTime;
        updateUrl({ time: currentTime });
      }
    } else if (!canSeek) {
      cancelPendingTimeSync();
      lastSyncedTimeRef.current = undefined;
      if (playerPresence === PlayerPresence.PRESENT) {
        updateUrl({ time: undefined });
      }
    } else {
      cancelPendingTimeSync();
    }
  }, [canSeek, cancelPendingTimeSync, getMessagePipeline, playerPresence]);

  // Subscribe directly to pipeline currentTime updates without re-rendering on every tick,
  // preserving the exact 500 ms debounce + maxWait URL update cadence.
  useEffect(() => {
    let lastObservedTime = getMessagePipeline().playerState.activeData?.currentTime;
    latestCurrentTimeRef.current = lastObservedTime;

    const unsubscribe = subscribeMessagePipeline((ctx) => {
      const nextTime = ctx.playerState.activeData?.currentTime;
      if (nextTime === lastObservedTime) {
        return;
      }
      lastObservedTime = nextTime;
      latestCurrentTimeRef.current = nextTime;
      if (!latestRef.current.canSeek || !canSyncUrlForCurrentSession()) {
        return;
      }
      if (nextTime == undefined) {
        lastSyncedTimeRef.current = undefined;
        cancelPendingTimeSync();
        return;
      }
      if (lastSyncedTimeRef.current == undefined) {
        lastSyncedTimeRef.current = nextTime;
        updateUrl({ time: nextTime });
        return;
      }
      scheduleTimeSync();
    });

    if (lastObservedTime == undefined) {
      lastSyncedTimeRef.current = undefined;
    } else if (
      latestRef.current.canSeek &&
      canSyncUrlForCurrentSession() &&
      lastSyncedTimeRef.current == undefined
    ) {
      lastSyncedTimeRef.current = lastObservedTime;
      updateUrl({ time: lastObservedTime });
    }

    return () => {
      unsubscribe();
      cancelPendingTimeSync();
    };
  }, [cancelPendingTimeSync, getMessagePipeline, scheduleTimeSync, subscribeMessagePipeline]);
}
