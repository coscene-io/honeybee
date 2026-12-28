// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as _ from "lodash-es";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { StoreApi } from "zustand";
import { useStore } from "zustand";
import { useStoreWithEqualityFn } from "zustand/traditional";

import { useGuaranteedContext } from "@foxglove/hooks";
import type { Time } from "@foxglove/rostime";
import type { Immutable } from "@foxglove/studio";
import { AppSetting } from "@foxglove/studio-base/AppSetting";
import { SYNC_PLAYBACK_PIPELINE_ENABLED_DEFAULT } from "@foxglove/studio-base/constants/appSettingsDefaults";
import AppConfigurationContext from "@foxglove/studio-base/context/AppConfigurationContext";
import type { LayoutState } from "@foxglove/studio-base/context/CurrentLayoutContext";
import CurrentLayoutContext from "@foxglove/studio-base/context/CurrentLayoutContext";
import { usePlaybackInteractionState } from "@foxglove/studio-base/context/PlaybackInteractionStateContext";
import { useS3FileService } from "@foxglove/studio-base/context/S3FileServiceContext";
import { useUrdfStorage } from "@foxglove/studio-base/context/UrdfStorageContext";
import type { GlobalVariables } from "@foxglove/studio-base/hooks/useGlobalVariables";
import type { Player, PlayerState, SubscribePayload } from "@foxglove/studio-base/players/types";
import { PlaybackDiagnosticsContext } from "@foxglove/studio-base/services/playbackDiagnostics";
import {
  SyncPresentationContext,
  type SyncCoordinatorConfig,
} from "@foxglove/studio-base/services/videoSync";

import MessageOrderTracker from "./MessageOrderTracker";
import type { FramePromise } from "./pauseFrameForPromise";
import { pauseFrameForPromises } from "./pauseFrameForPromise";
import type { MessagePipelineInternalState } from "./store";
import { createMessagePipelineStore, defaultPlayerState, dropUnsubscribedMessages } from "./store";
import type { MessagePipelineContext } from "./types";

export type { MessagePipelineContext };
export { selectPresentedTime } from "./types";

const EMPTY_GLOBAL_VARIABLES: GlobalVariables = Object.freeze({});
const SELECTOR_UNSET = Symbol("MessagePipelineSelectorUnset");

// exported only for MockMessagePipelineProvider
export const ContextInternal = createContext<StoreApi<MessagePipelineInternalState> | undefined>(
  undefined,
);

/**
 * useMessagePipelineGetter returns a function to access the current message pipeline context.
 * Commonly used in places where you want to access a value from the latest pipeline in a useCallback hook
 * but don't want the callback dependencies invalidated on ever change.
 *
 * @returns a function to return the current MessagePipelineContext
 */
export function useMessagePipelineGetter(): () => MessagePipelineContext {
  const store = useGuaranteedContext(ContextInternal);
  return useCallback(() => store.getState().public, [store]);
}

export function useMessagePipeline<T>(selector: (arg0: MessagePipelineContext) => T): T {
  const store = useGuaranteedContext(ContextInternal);
  const lastValueRef = useRef<T | typeof SELECTOR_UNSET>(SELECTOR_UNSET);
  const wrappedSelector = useCallback(
    (state: MessagePipelineInternalState): T => {
      const next = selector(state.public);
      const tracker = state.reactTickTracker;
      if (
        tracker?.inPlayerStateUpdate === true &&
        lastValueRef.current !== SELECTOR_UNSET &&
        !Object.is(lastValueRef.current, next)
      ) {
        tracker.reactConsumerChanged = true;
      }
      lastValueRef.current = next;
      return next;
    },
    [selector],
  );
  return useStoreWithEqualityFn(store, wrappedSelector);
}

function readPresentedTime(state: MessagePipelineInternalState): Time | undefined {
  const storePresented = state.presentedTimeStore?.getState().presentedTime;
  return (
    storePresented ?? state.public.presentedTime ?? state.public.playerState.activeData?.currentTime
  );
}

/**
 * Subscribe reactively to the visible presented playback clock.
 * Reads from the dedicated `presentedTimeStore` when present, seamlessly falling back
 * to `activeData.currentTime` (including in MockMessagePipelineProvider tests).
 */
export function usePresentedTime(): Time | undefined {
  const store = useGuaranteedContext(ContextInternal);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const unsubMain = store.subscribe(onStoreChange);
      const unsubPresented = store.getState().presentedTimeStore?.subscribe(onStoreChange);
      return () => {
        unsubPresented?.();
        unsubMain();
      };
    },
    [store],
  );
  const getSnapshot = useCallback(() => readPresentedTime(store.getState()), [store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Imperative getter for the latest visible presented playback clock without subscribing
 * a React component to per-frame updates.
 */
export function usePresentedTimeGetter(): () => Time | undefined {
  const store = useGuaranteedContext(ContextInternal);
  return useCallback(() => readPresentedTime(store.getState()), [store]);
}

/**
 * Imperative subscription to the visible presented playback clock. Notifies the listener
 * whenever the effective presented time reference changes, with zero React re-renders.
 */
export function usePresentedTimeSubscribe(): (fn: (time: Time | undefined) => void) => () => void {
  const store = useGuaranteedContext(ContextInternal);

  return useCallback(
    (fn: (time: Time | undefined) => void) => {
      let lastTime = readPresentedTime(store.getState());
      const notifyIfChanged = () => {
        const nextTime = readPresentedTime(store.getState());
        if (
          nextTime !== lastTime &&
          !(nextTime?.sec === lastTime?.sec && nextTime?.nsec === lastTime?.nsec)
        ) {
          lastTime = nextTime;
          fn(nextTime);
        }
      };
      const unsubMain = store.subscribe(notifyIfChanged);
      const unsubPresented = store.getState().presentedTimeStore?.subscribe(notifyIfChanged);
      return () => {
        unsubPresented?.();
        unsubMain();
      };
    },
    [store],
  );
}

export function useMessagePipelineSubscribe(): (
  fn: (state: MessagePipelineContext) => void,
) => () => void {
  const store = useGuaranteedContext(ContextInternal);

  return useCallback(
    (fn: (state: MessagePipelineContext) => void) => {
      return store.subscribe((state) => {
        fn(state.public);
      });
    },
    [store],
  );
}

type ProviderProps = {
  children: React.ReactNode;

  // Represents either the lack of a player, a player that is currently being constructed, or a
  // valid player. MessagePipelineProvider is not responsible for building players, but it is
  // responsible for providing player state information downstream in a context -- so this
  // information is passed in and merged with other player state.
  player?: Player;
};

const selectDiagnostics = (state: MessagePipelineInternalState) => state.diagnostics;
const selectSyncCoordinator = (state: MessagePipelineInternalState) => state.syncCoordinator;
const selectRenderDone = (state: MessagePipelineInternalState) => state.renderDone;
const selectSubscriptions = (state: MessagePipelineInternalState) => state.public.subscriptions;
const selectAcquireKeyframeSearchLock = (store: { acquireKeyframeSearchLock: () => () => void }) =>
  store.acquireKeyframeSearchLock;

/**
 * Zero-DOM leaf component that invokes `renderDone` after sibling `{children}` have committed
 * their layout effects. Isolating `selectRenderDone` here prevents `MessagePipelineProvider`
 * itself from re-rendering on player ticks.
 */
const MessagePipelineRenderDone = memo(function MessagePipelineRenderDone({
  store,
}: {
  store: StoreApi<MessagePipelineInternalState>;
}): ReactNull {
  const renderDone = useStore(store, selectRenderDone);
  useLayoutEffect(() => {
    renderDone?.();
  }, [renderDone]);
  return ReactNull;
});

function readSyncConfig(
  appConfiguration: React.ContextType<typeof AppConfigurationContext>,
): Partial<SyncCoordinatorConfig> {
  const rawEnabled = appConfiguration?.get(AppSetting.SYNC_PLAYBACK_PIPELINE_ENABLED);
  const enabled =
    typeof rawEnabled === "boolean" ? rawEnabled : SYNC_PLAYBACK_PIPELINE_ENABLED_DEFAULT;
  const rawHwAccel = appConfiguration?.get(AppSetting.VIDEO_H264_HARDWARE_ACCELERATION);
  const h264HardwareAcceleration: HardwareAcceleration | undefined =
    rawHwAccel === "prefer-hardware" ||
    rawHwAccel === "prefer-software" ||
    rawHwAccel === "no-preference"
      ? rawHwAccel
      : undefined;
  return {
    enabled,
    h264HardwareAcceleration,
  };
}

export function MessagePipelineProvider({ children, player }: ProviderProps): React.ReactElement {
  const promisesToWaitForRef = useRef<FramePromise[]>([]);

  const urdfStorage = useUrdfStorage();

  const s3FileService = useS3FileService();

  const appConfiguration = useContext(AppConfigurationContext);
  const appConfigRef = useRef(appConfiguration);
  appConfigRef.current = appConfiguration;

  const acquireKeyframeSearchLock = usePlaybackInteractionState(selectAcquireKeyframeSearchLock);
  const acquireKeyframeSearchLockRef = useRef(acquireKeyframeSearchLock);
  acquireKeyframeSearchLockRef.current = acquireKeyframeSearchLock;

  // We make a new store when the player changes. This throws away any state from the previous store
  // and re-creates the pipeline functions and references. We make a new store to avoid holding onto
  // any state from the previous store.
  //
  // Note: This throws away any publishers, subscribers, etc that panels may have registered. We
  // are ok with this behavior because the <Workspace> re-mounts all panels when a player changes.
  // The re-mounted panels will re-initialize and setup new publishers and subscribers.
  const store = useMemo(
    () =>
      createMessagePipelineStore({
        promisesToWaitForRef,
        initialPlayer: player,
        urdfStorage,
        s3FileService,
        getSyncConfig: () => readSyncConfig(appConfigRef.current),
        acquireKeyframeSearchLock: () => acquireKeyframeSearchLockRef.current(),
      }),
    [player, urdfStorage, s3FileService],
  );
  const diagnostics = useStore(store, selectDiagnostics);
  const syncCoordinator = useStore(store, selectSyncCoordinator);
  const subscriptions = useStore(store, selectSubscriptions);

  useEffect(() => {
    return diagnostics.installWindowMetricsHook();
  }, [diagnostics]);

  useEffect(() => {
    const syncPresentedTimeWithActiveState = () => {
      const state = store.getState();
      if (state.syncCoordinator?.isActive() !== true) {
        if (state.presentedTimeStore?.getState().presentedTime != undefined) {
          state.presentedTimeStore.setState({ presentedTime: undefined });
        }
      }
    };
    syncCoordinator?.updateConfig(readSyncConfig(appConfiguration));
    syncPresentedTimeWithActiveState();
    if (appConfiguration == undefined) {
      return;
    }
    const handleSettingChange = () => {
      store.getState().syncCoordinator?.updateConfig(readSyncConfig(appConfiguration));
      syncPresentedTimeWithActiveState();
    };
    appConfiguration.addChangeListener(
      AppSetting.SYNC_PLAYBACK_PIPELINE_ENABLED,
      handleSettingChange,
    );
    appConfiguration.addChangeListener(
      AppSetting.VIDEO_H264_HARDWARE_ACCELERATION,
      handleSettingChange,
    );
    return () => {
      appConfiguration.removeChangeListener(
        AppSetting.SYNC_PLAYBACK_PIPELINE_ENABLED,
        handleSettingChange,
      );
      appConfiguration.removeChangeListener(
        AppSetting.VIDEO_H264_HARDWARE_ACCELERATION,
        handleSettingChange,
      );
    };
  }, [appConfiguration, store, syncCoordinator]);

  // Debounce the subscription updates for players. This batches multiple subscribe calls
  // into one update for the player which avoids fetching data that will be immediately discarded.
  //
  // The delay of 0ms is intentional as we only want to give one timeout cycle to batch updates
  const debouncedPlayerSetSubscriptions = useMemo(() => {
    let playerTopics: string[] = [];
    return _.debounce((subs: Immutable<SubscribePayload[]>) => {
      dropUnsubscribedMessages(store.getState(), playerTopics);
      playerTopics = subs.map(({ topic }) => topic);
      player?.setSubscriptions(subs);
    });
  }, [player, store]);

  // when unmounting or changing the debounce function cancel any pending debounce
  useEffect(() => {
    return () => {
      debouncedPlayerSetSubscriptions.cancel();
    };
  }, [debouncedPlayerSetSubscriptions]);

  useEffect(() => {
    debouncedPlayerSetSubscriptions(subscriptions);
  }, [debouncedPlayerSetSubscriptions, subscriptions]);

  const msPerFrameRef = useRef<number>(16);
  msPerFrameRef.current = 1000 / 60;

  // To avoid re-rendering the MessagePipelineProvider and all children when global variables change
  // we register a listener directly on the context to track updates to global variables.
  //
  // We don't need to re-render because there's no react state update in our component that needs
  // to render with this update.
  const currentLayoutContext = useContext(CurrentLayoutContext);

  useEffect(() => {
    // Track the last global variables we've received in the layout selector so we can avoid setting
    // the variables on a player unless they have changed because we don't want to tell a player about
    // new variables when there aren't any and make it potentially do work.
    let lastGlobalVariablesInstance: GlobalVariables | undefined =
      currentLayoutContext?.actions.getCurrentLayoutState().selectedLayout?.data?.globalVariables ??
      EMPTY_GLOBAL_VARIABLES;

    player?.setGlobalVariables(lastGlobalVariablesInstance);

    const onLayoutStateUpdate = (state: LayoutState) => {
      const globalVariables = state.selectedLayout?.data?.globalVariables ?? EMPTY_GLOBAL_VARIABLES;
      if (globalVariables !== lastGlobalVariablesInstance) {
        lastGlobalVariablesInstance = globalVariables;
        player?.setGlobalVariables(globalVariables);
      }
    };

    currentLayoutContext?.addLayoutStateListener(onLayoutStateUpdate);
    return () => {
      currentLayoutContext?.removeLayoutStateListener(onLayoutStateUpdate);
    };
  }, [currentLayoutContext, player]);

  useEffect(() => {
    const dispatch = store.getState().dispatch;
    if (!player) {
      // When there is no player, set the player state to the default to go back to a state where we
      // indicate the player is not present.
      dispatch({
        type: "update-player-state",
        playerState: defaultPlayerState(),
        renderDone: undefined,
      });
      return;
    }

    const coordinator = store.getState().syncCoordinator;
    if (coordinator != undefined) {
      const attached = player.setPlaybackSyncBridge?.(coordinator) === true;
      coordinator.setAttachedToPlayer(attached ? "attached" : "detached");
      if (!coordinator.isActive()) {
        store.getState().presentedTimeStore?.setState({ presentedTime: undefined });
      }
    }

    const { listener, cleanupListener } = createPlayerListener({
      msPerFrameRef,
      promisesToWaitForRef,
      store,
    });
    player.setListener(listener);
    return () => {
      cleanupListener();
      player.setPlaybackSyncBridge?.(undefined);
      store.getState().syncCoordinator?.dispose();
      store.getState().presentedTimeStore?.setState({ presentedTime: undefined });
      void player.close();
      dispatch({
        type: "update-player-state",
        playerState: defaultPlayerState(),
        renderDone: undefined,
      });
    };
  }, [player, store]);

  return (
    <PlaybackDiagnosticsContext.Provider value={diagnostics}>
      <SyncPresentationContext.Provider value={syncCoordinator}>
        <ContextInternal.Provider value={store}>
          {children}
          <MessagePipelineRenderDone store={store} />
        </ContextInternal.Provider>
      </SyncPresentationContext.Provider>
    </PlaybackDiagnosticsContext.Provider>
  );
}

/**
 * The creation of the player listener is extracted as a separate function to prevent memory leaks.
 * When multiple closures are created inside of an outer function, V8 allocates one "context" object
 * to be shared by all the inner closures, holding the shared variables they access. As long as any
 * of the inner closures are still alive, the context and **all** the shared variables stay alive.
 *
 * In the case of MessagePipelineProvider, when the `listener` closure was created directly inside
 * the useEffect above, it would end up retaining a shared context that also retained the player
 * `state` variable returned by `usePlayerState()`, even though the listener closure didn't actually
 * use it. In particular, each time a new player was created in the useEffect, this caused it to
 * retain the old player's state (via the listener closure), creating a "linked list" effect that
 * caused the last state produced by each player (and therefore also its preloaded message blocks)
 * to be retained indefinitely as new data sources were swapped in.
 *
 * To avoid this problem, we extract the closure creation into a module-level function where it
 * won't see variables from outer scopes that are potentially retained in the shared context due to
 * their use in other closures.
 *
 * This type of leak is discussed at:
 * - https://bugs.chromium.org/p/chromium/issues/detail?id=315190
 * - http://point.davidglasser.net/2013/06/27/surprising-javascript-memory-leak.html
 * - https://stackoverflow.com/questions/53985411/understanding-javascript-closure-variable-capture-in-v8
 */
function createPlayerListener(args: {
  msPerFrameRef: React.RefObject<number>;
  promisesToWaitForRef: React.RefObject<FramePromise[]>;
  store: StoreApi<MessagePipelineInternalState>;
}): {
  listener: (state: PlayerState) => Promise<void>;
  cleanupListener: () => void;
} {
  // console.log("create player listener");
  const { msPerFrameRef, promisesToWaitForRef, store } = args;
  const updateState = store.getState().dispatch;
  let messageOrderTracker = new MessageOrderTracker(store.getState().diagnostics);
  let closed = false;
  let prevPlayerId: string | undefined;
  let resolveFn: undefined | (() => void);
  const listener = async (listenerPlayerState: PlayerState) => {
    if (closed) {
      return;
    }

    if (resolveFn) {
      throw new Error("New playerState was emitted before last playerState was rendered.");
    }

    if (prevPlayerId != undefined && listenerPlayerState.playerId !== prevPlayerId) {
      messageOrderTracker.dispose();
      store.getState().reset();
      messageOrderTracker = new MessageOrderTracker(store.getState().diagnostics);
    }
    prevPlayerId = listenerPlayerState.playerId;

    // check for any out-of-order or out-of-sync messages
    store.getState().diagnostics.update(listenerPlayerState);
    const problems = messageOrderTracker.update(listenerPlayerState);

    const promise = new Promise<void>((resolve) => {
      resolveFn = () => {
        resolveFn = undefined;
        resolve();
      };
    });

    // Track when we start the state update. This will pair when layout effect calls renderDone.
    const start = Date.now();
    const presentationCommitId = listenerPlayerState.activeData?.presentationCommitId;

    // Render done is invoked by a layout effect once the component has rendered.
    // After the component renders, we kick off an animation frame to give panels one
    // animation frame to invoke pause.
    let called = false;
    function renderDone() {
      if (called) {
        return;
      }
      called = true;

      const finishFrame = async () => {
        if (closed) {
          return;
        }

        const waitTasks: Promise<unknown>[] = [];
        const promisesToWaitFor = promisesToWaitForRef.current;
        if (promisesToWaitFor.length > 0) {
          promisesToWaitForRef.current = [];
          waitTasks.push(pauseFrameForPromises(promisesToWaitFor));
        }

        // Await synchronized imperative rAF commit settlement before resolving listener(),
        // so IterablePlayer never cancels an unflushed imperative commit on the next tick.
        const coordinator = store.getState().syncCoordinator;
        if (
          presentationCommitId != undefined &&
          presentationCommitId > 0 &&
          coordinator != undefined
        ) {
          waitTasks.push(coordinator.awaitCommitSettled(presentationCommitId));
        }

        if (waitTasks.length > 0) {
          await Promise.all(waitTasks);
        }

        if (!resolveFn) {
          return;
        }
        resolveFn();
      };

      // When synchronized playback is active, SyncPresentationCoordinator drives presentation
      // directly on rAF; adding a redundant 16.7ms setTimeout sleep here would serialize ticks
      // behind two frame timers. Flush pending pauseFrame promises immediately on a microtask.
      if (store.getState().syncCoordinator?.isActive() === true) {
        queueMicrotask(() => {
          void finishFrame();
        });
        return;
      }

      // Compute how much time remains before this frame is done
      const delta = Date.now() - start;
      const frameTime = Math.max(0, msPerFrameRef.current - delta);

      // Panels have the remaining frame time to invoke pause
      setTimeout(() => {
        void finishFrame();
      }, frameTime);
    }

    // Notify SyncPresentationCoordinator synchronously before dispatching PlayerState so
    // panels can claim their pre-decoded slots without polluting @foxglove/studio RenderState.
    const coordinator = store.getState().syncCoordinator;
    coordinator?.onPlayerStateDispatched(presentationCommitId);

    const nextPlayerState =
      problems.length > 0
        ? {
            ...listenerPlayerState,
            problems: problems.concat(listenerPlayerState.problems ?? []),
          }
        : listenerPlayerState;

    const hasRetainedParticipants =
      (
        coordinator as { hasRetainedParticipants?: () => boolean } | undefined
      )?.hasRetainedParticipants?.() === true;
    const canAttemptZeroReactFastPath =
      coordinator?.isActive() === true &&
      !hasRetainedParticipants &&
      presentationCommitId != undefined &&
      presentationCommitId > 0;

    if (canAttemptZeroReactFastPath) {
      const tracker = store.getState().reactTickTracker;
      if (tracker != undefined) {
        tracker.reactConsumerChanged = false;
        tracker.inPlayerStateUpdate = true;
      }
      try {
        updateState({
          type: "update-player-state",
          playerState: nextPlayerState,
          renderDone: undefined,
        });
      } finally {
        if (tracker != undefined) {
          tracker.inPlayerStateUpdate = false;
        }
      }

      if (tracker?.reactConsumerChanged === true) {
        // At least one React useMessagePipeline consumer observed a changed slice on this tick
        // (e.g. PanelExtensionAdapter, RawMessages, ProgressPlot, or playback state toggle).
        // Route renderDone through <MessagePipelineRenderDone /> so its useLayoutEffect runs
        // strictly after that React commit completes.
        store.setState({ renderDone });
      } else {
        // Zero React consumers changed and all video participants are imperative:
        // bypass React commit & useLayoutEffect entirely (0 React commits/s, 0 frame-boundary lag).
        renderDone();
      }
    } else {
      updateState({
        type: "update-player-state",
        playerState: nextPlayerState,
        renderDone,
      });
    }

    await promise;
  };
  return {
    listener,
    cleanupListener() {
      closed = true;
      messageOrderTracker.dispose();
      resolveFn = undefined;
    },
  };
}
