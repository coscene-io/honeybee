// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as _ from "lodash-es";
import type { RefObject } from "react";
import shallowequal from "shallowequal";
import type { StoreApi } from "zustand";
import { createStore } from "zustand";

import { Condvar } from "@foxglove/den/async";
import Log from "@foxglove/log";
import { fromNanoSec, toNanoSec } from "@foxglove/rostime";
import type { Immutable, MessageEvent } from "@foxglove/studio";
import {
  makeSubscriptionMemoizer,
  mergeSubscriptions,
} from "@foxglove/studio-base/components/MessagePipeline/subscriptions";
import type {
  AdvertiseOptions,
  Player,
  PlayerState,
  SubscribePayload,
} from "@foxglove/studio-base/players/types";
import { PlayerCapabilities, PlayerPresence } from "@foxglove/studio-base/players/types";
import type { IUrdfStorage } from "@foxglove/studio-base/services/IUrdfStorage";
import type { S3FileService } from "@foxglove/studio-base/services/S3FileService";
import { PlaybackDiagnostics } from "@foxglove/studio-base/services/playbackDiagnostics";
import {
  SyncPresentationCoordinator,
  type AcquireKeyframeSearchLockFn,
  type SyncCoordinatorConfig,
} from "@foxglove/studio-base/services/videoSync";
import isDesktopApp from "@foxglove/studio-base/util/isDesktopApp";

import type { FramePromise } from "./pauseFrameForPromise";
import { createPresentedTimeStore, type PresentedTimeStore } from "./presentedTimeStore";
import type { MessagePipelineContext } from "./types";

const log = Log.getLogger(__filename);

export function defaultPlayerState(player?: Player): PlayerState {
  return {
    // when there is a player we default to initializing, to prevent thrashing in the UI when
    // the player is initialized.
    presence: player ? PlayerPresence.INITIALIZING : PlayerPresence.NOT_PRESENT,
    progress: {},
    capabilities: [],
    profile: undefined,
    playerId: "",
    activeData: undefined,
  };
}

export type MessagePipelineInternalState = {
  dispatch: (action: MessagePipelineStateAction) => void;

  /** Reset public and private state back to initial empty values */
  reset: () => void;

  player?: Player;
  diagnostics: PlaybackDiagnostics;
  syncCoordinator?: SyncPresentationCoordinator;
  /**
   * Dedicated vanilla store for the visible presented playback clock. Updated directly by
   * `SyncPresentationCoordinator.onPresented` without mutating `state.public`, avoiding
   * per-frame React re-renders across MessagePipeline subscribers.
   * Optional on the interface so custom test stores omitting it fall back to `activeData.currentTime`.
   */
  presentedTimeStore?: PresentedTimeStore;

  /** used to keep track of whether we need to update public.startPlayback/playUntil/etc. */
  lastCapabilities: string[];
  /** Preserves reference equality of subscriptions to minimize player subscription churn. */
  subscriptionMemoizer: (sub: SubscribePayload) => SubscribePayload;
  subscriptionsById: Map<string, Immutable<SubscribePayload[]>>;
  publishersById: { [key: string]: AdvertiseOptions[] };
  allPublishers: AdvertiseOptions[];
  /**
   * A map of topic name to the IDs that are subscribed to that topic. Incoming messages
   * are bucketed by ID so only the messages a panel subscribed to are sent to it.
   *
   * Note: Even though we avoid storing the same ID twice in the array, we use an array rather than
   * a Set because iterating over array elements is faster than iterating a Set and the "hot" path
   * for dispatching messages needs to iterate over the array of IDs.
   */
  subscriberIdsByTopic: Map<string, string[]>;
  /** This holds the last message emitted by the player on each topic. Attempt to use this before falling back to player backfill.
   */
  lastMessageEventByTopic: Map<string, MessageEvent>;
  /** Function to call when react render has completed with the latest state */
  renderDone?: () => void;
  /**
   * Internal mutable tracker set around synchronous `update-player-state` dispatches so
   * `createPlayerListener` knows whether any mounted React `useMessagePipeline` consumer observed
   * a changed slice on this tick (enabling 0 React commits/s on pure-imperative playback ticks).
   */
  reactTickTracker?: {
    inPlayerStateUpdate: boolean;
    reactConsumerChanged: boolean;
  };

  /** Part of the state that is exposed to consumers via useMessagePipeline */
  public: MessagePipelineContext;
};

type UpdateSubscriberAction = {
  type: "update-subscriber";
  id: string;
  payloads: Immutable<SubscribePayload[]>;
};
type UpdatePlayerStateAction = {
  type: "update-player-state";
  playerState: PlayerState;
  renderDone?: () => void;
};

const EMPTY_MESSAGES_BY_SUBSCRIBER_ID = new Map<string, MessageEvent[]>();

export type MessagePipelineStateAction =
  | UpdateSubscriberAction
  | UpdatePlayerStateAction
  | { type: "set-publishers"; id: string; payloads: AdvertiseOptions[] };

export function createMessagePipelineStore({
  promisesToWaitForRef,
  initialPlayer,
  urdfStorage,
  s3FileService,
  getSyncConfig,
  acquireKeyframeSearchLock,
}: {
  promisesToWaitForRef: RefObject<FramePromise[]>;
  initialPlayer: Player | undefined;
  urdfStorage: IUrdfStorage;
  s3FileService: S3FileService;
  getSyncConfig?: () => Partial<SyncCoordinatorConfig>;
  acquireKeyframeSearchLock?: AcquireKeyframeSearchLockFn;
}): StoreApi<MessagePipelineInternalState> {
  let pendingClose: Promise<void> | undefined;
  let reopenAfterClose = false;

  const presentedTimeStore = createPresentedTimeStore();
  const reactTickTracker = {
    inPlayerStateUpdate: false,
    reactConsumerChanged: false,
  };

  return createStore((set, get) => {
    const createSyncCoordinator = (
      diagnostics: PlaybackDiagnostics,
    ): SyncPresentationCoordinator => {
      const coordinator = new SyncPresentationCoordinator({
        config: getSyncConfig?.(),
        diagnostics,
        onPresented: (timeNs) => {
          const nextTime = fromNanoSec(timeNs);
          const prevTime = presentedTimeStore.getState().presentedTime;
          if (prevTime?.sec === nextTime.sec && prevTime.nsec === nextTime.nsec) {
            return;
          }
          presentedTimeStore.setState({ presentedTime: nextTime });
        },
        startTimeNs: () => {
          const startTime = get().public.playerState.activeData?.startTime;
          return startTime != undefined ? toNanoSec(startTime) : undefined;
        },
        subscribeMessageRange: (args) => get().public.subscribeMessageRange?.(args),
        acquireKeyframeSearchLock,
      });
      // Stay detached until player.setPlaybackSyncBridge(coordinator) confirms an underlying
      // playback player actually attached the bridge (live players wrapped in UserScriptPlayer /
      // TopicAliasingPlayer return false so they fall back to CompressedVideoController).
      coordinator.setAttachedToPlayer("detached");
      return coordinator;
    };

    const initialDiagnostics = new PlaybackDiagnostics();
    const initialSyncCoordinator = createSyncCoordinator(initialDiagnostics);

    return {
      player: initialPlayer,
      diagnostics: initialDiagnostics,
      syncCoordinator: initialSyncCoordinator,
      presentedTimeStore,
      reactTickTracker,
      publishersById: {},
      allPublishers: [],
      subscriptionMemoizer: makeSubscriptionMemoizer(),
      subscriptionsById: new Map(),
      subscriberIdsByTopic: new Map(),
      newTopicsBySubscriberId: new Map(),
      lastMessageEventByTopic: new Map(),
      lastCapabilities: [],

      dispatch(action) {
        const prevActiveData =
          action.type === "update-player-state" ? get().public.playerState.activeData : undefined;
        const prevCurrentTime = prevActiveData?.currentTime;
        const prevLastSeekTime = prevActiveData?.lastSeekTime;
        set((state) => reducer(state, action));
        if (action.type === "update-player-state") {
          const nextState = get();
          const nextActiveData = nextState.public.playerState.activeData;
          const isSyncActive =
            nextState.syncCoordinator?.isActive() === true && nextActiveData != undefined;
          if (!isSyncActive) {
            if (presentedTimeStore.getState().presentedTime != undefined) {
              presentedTimeStore.setState({ presentedTime: undefined });
            }
          } else {
            const didSeek =
              prevLastSeekTime != undefined && nextActiveData.lastSeekTime !== prevLastSeekTime;
            const currentPresented = presentedTimeStore.getState().presentedTime;
            if (didSeek) {
              const nextTime = nextActiveData.currentTime;
              if (
                currentPresented?.sec !== nextTime.sec ||
                currentPresented.nsec !== nextTime.nsec
              ) {
                presentedTimeStore.setState({ presentedTime: nextTime });
              }
            } else if (currentPresented == undefined && prevCurrentTime != undefined) {
              presentedTimeStore.setState({ presentedTime: prevCurrentTime });
            }
          }
        }
      },

      reset() {
        set((prev) => {
          prev.syncCoordinator?.dispose();
          const nextDiagnostics = new PlaybackDiagnostics();
          const nextSyncCoordinator = createSyncCoordinator(nextDiagnostics);
          const attached = prev.player?.setPlaybackSyncBridge?.(nextSyncCoordinator) === true;
          nextSyncCoordinator.setAttachedToPlayer(attached ? "attached" : "detached");
          return {
            ...prev,
            diagnostics: nextDiagnostics,
            syncCoordinator: nextSyncCoordinator,
            presentedTimeStore,
            publishersById: {},
            allPublishers: [],
            subscriptionMemoizer: makeSubscriptionMemoizer(),
            subscriptionsById: new Map(),
            subscriberIdsByTopic: new Map(),
            newTopicsBySubscriberId: new Map(),
            lastMessageEventByTopic: new Map(),
            lastCapabilities: [],
            renderDone: undefined,
            public: {
              ...prev.public,
              playerState: defaultPlayerState(),
              presentedTime: undefined,
              messageEventsBySubscriberId: new Map(),
              subscriptions: [],
              sortedTopics: [],
              datatypes: new Map(),
              startPlayback: undefined,
              // subscribeMessageRange is intentionally preserved: it is a closure over the store's
              // current player (not a bound player method like the playback controls below), and the
              // capabilities reducer never rebinds it. Clearing it here would permanently disable
              // range subscriptions after a player switch.
              playUntil: undefined,
              pausePlayback: undefined,
              setPlaybackSpeed: undefined,
              seekPlayback: undefined,
              enableRepeatPlayback: undefined,
            },
          };
        });
        reactTickTracker.inPlayerStateUpdate = false;
        reactTickTracker.reactConsumerChanged = false;
        if (presentedTimeStore.getState().presentedTime != undefined) {
          presentedTimeStore.setState({ presentedTime: undefined });
        }
      },

      public: {
        playerState: defaultPlayerState(initialPlayer),
        messageEventsBySubscriberId: new Map(),
        subscriptions: [],
        sortedTopics: [],
        datatypes: new Map(),
        setSubscriptions(id, payloads) {
          get().dispatch({ type: "update-subscriber", id, payloads });
        },
        subscribeMessageRange(args) {
          const player = get().player;
          if (player?.subscribeMessageRange == undefined) {
            return undefined;
          }
          return player.subscribeMessageRange(args);
        },
        setPublishers(id, payloads) {
          get().dispatch({ type: "set-publishers", id, payloads });
          get().player?.setPublishers(get().allPublishers);
        },
        setParameter(key, value) {
          get().player?.setParameter(key, value);
        },
        publish(payload) {
          get().player?.publish(payload);
        },
        async callService(service, request) {
          const player = get().player;
          if (!player) {
            throw new Error("callService called when player is not present");
          }
          return await player.callService(service, request);
        },
        async fetchAsset(uri, options) {
          const { protocol } = new URL(uri);
          const { player, lastCapabilities } = get();

          const cachedFetchAsset = async (fileUri: string, opts?: { signal?: AbortSignal }) => {
            if (fileUri.startsWith("s3://")) {
              return await builtinS3Fetch(fileUri, s3FileService, urdfStorage, opts);
            }

            return await builtinFetch(fileUri, urdfStorage, opts);
          };

          if (protocol === "s3:") {
            try {
              return await cachedFetchAsset(uri, options);
            } catch {
              // Do nothing here as one of the fallback methods below might work.
            }
          }

          if (protocol === "package:") {
            // For the desktop app, package:// is registered as a supported schema for builtin _fetch_ calls.
            const canBuiltinFetchPkgUri = isDesktopApp();
            const pkgPath = uri.slice("package://".length);
            const pkgName = pkgPath.split("/")[0];

            if (lastCapabilities.includes(PlayerCapabilities.assets) && player?.fetchAsset) {
              try {
                const etag = await urdfStorage.getEtag(uri);

                // if etag is same as fetchedUrdfFile.etag, return empty file
                const fetchedUrdfFile = await player.fetchAsset(uri, etag);

                if (etag && etag === fetchedUrdfFile.etag) {
                  const cachedFile = await urdfStorage.getFile(uri);
                  return {
                    uri,
                    data: cachedFile ?? new Uint8Array(),
                    mediaType: undefined,
                  };
                }

                if (urdfStorage.checkUriNeedsCache(uri) && fetchedUrdfFile.etag) {
                  await urdfStorage.set(uri, fetchedUrdfFile.etag, fetchedUrdfFile.data);
                }

                return fetchedUrdfFile;
              } catch {
                // Do nothing here as one of the fallback methods below might work.
              }
            }

            if (canBuiltinFetchPkgUri) {
              try {
                return await cachedFetchAsset(uri, options);
              } catch {
                // Do nothing here as the fallback method below might work.
              }
            }

            if (
              pkgName &&
              options?.referenceUrl != undefined &&
              !options.referenceUrl.startsWith("package://") &&
              options.referenceUrl.includes(pkgName)
            ) {
              // As last resort to load the package://<pkgName>/<pkgPath> URL, we resolve the package URL to
              // be relative of the base URL (which contains <pkgName> and is not a package:// URL itself).
              // Example:
              //   base URL: https://example.com/<pkgName>/urdf/robot.urdf
              //   resolved: https://example.com/<pkgName>/<pkgPath>
              const resolvedUrl =
                options.referenceUrl.slice(0, options.referenceUrl.lastIndexOf(pkgName)) + pkgPath;
              return await cachedFetchAsset(resolvedUrl, options);
            }

            throw new Error(`Failed to load asset ${uri}`);
          }

          // Use a regular fetch for all other protocols
          return await cachedFetchAsset(uri, options);
        },
        getMetadata() {
          const player = get().player;
          return player?.getMetadata?.() ?? Object.freeze([]);
        },
        startPlayback: undefined,
        playUntil: undefined,
        pausePlayback: undefined,
        setPlaybackSpeed: undefined,
        seekPlayback: undefined,
        enableRepeatPlayback: undefined,

        pauseFrame(name: string) {
          const condvar = new Condvar();
          promisesToWaitForRef.current.push({ name, promise: condvar.wait() });
          return () => {
            condvar.notifyAll();
          };
        },

        close() {
          reopenAfterClose = false;
          if (pendingClose != undefined) {
            return;
          }

          const state = get();
          const player = state.player;

          if (player) {
            const closePromise = Promise.resolve().then(async () => {
              await player.close();
            });
            pendingClose = closePromise;
            void closePromise
              .catch((error: unknown) => {
                log.error("Error calling player.close():", error);
              })
              .finally(() => {
                if (pendingClose !== closePromise) {
                  return;
                }
                pendingClose = undefined;
                if (reopenAfterClose && get().player === player) {
                  reopenAfterClose = false;
                  try {
                    player.reOpen();
                  } catch (error) {
                    log.error("Error calling player.reOpen():", error);
                  }
                }
              });
          } else {
            log.debug("No player available to close - player may have already been disconnected");
          }
        },

        reOpen() {
          const player = get().player;
          if (player == undefined) {
            return;
          }

          if (pendingClose == undefined) {
            player.reOpen();
            return;
          }

          reopenAfterClose = true;
        },
      },
    };
  });
}

/**
 * Forgets the last message of the topics the player was subscribed to and now is not. Call it when
 * the player receives the current subscriptions, not when a panel unsubscribes. The player only
 * backfills topics that are new to it: a panel replaced by another on the same topic, within one
 * batched update, is no change to the player, so the stored message is all the new panel gets while
 * paused. Once the player has dropped a topic, its stored message goes stale, and subscribing again
 * backfills a current one.
 */
export function dropUnsubscribedMessages(
  state: Pick<MessagePipelineInternalState, "lastMessageEventByTopic" | "subscriberIdsByTopic">,
  previousPlayerTopics: readonly string[],
): void {
  for (const topic of previousPlayerTopics) {
    if (!state.subscriberIdsByTopic.has(topic)) {
      state.lastMessageEventByTopic.delete(topic);
    }
  }
}

/** Update subscriptions. New topics that have already emit messages previously we emit the last message on the topic to the subscriber */
function updateSubscriberAction(
  prevState: MessagePipelineInternalState,
  action: UpdateSubscriberAction,
): MessagePipelineInternalState {
  const previousSubscriptionsById = prevState.subscriptionsById;

  const subscriptionsById = new Map(previousSubscriptionsById);

  if (action.payloads.length === 0) {
    // When a subscription id has no topics we removed it from our map
    subscriptionsById.delete(action.id);
  } else {
    subscriptionsById.set(action.id, action.payloads);
  }

  const subscriberIdsByTopic = new Map<string, string[]>();

  // make a map of topics to subscriber ids
  for (const [id, subs] of subscriptionsById) {
    for (const subscription of subs) {
      const topic = subscription.topic;

      const ids = subscriberIdsByTopic.get(topic) ?? [];
      // If the id is already present in the array for the topic then we should not add it again.
      // If we add it again it will be given frame messages again when bucketing incoming messages
      // by subscriber id.
      if (!ids.includes(id)) {
        ids.push(id);
      }
      subscriberIdsByTopic.set(topic, ids);
    }
  }

  // Record any _new_ topics for this subscriber so that we can emit last messages on these topics
  const newTopicsForId = new Set<string>();

  const prevSubsForId = previousSubscriptionsById.get(action.id);
  const prevTopics = new Set(prevSubsForId?.map((sub) => sub.topic) ?? []);
  for (const { topic: newTopic } of action.payloads) {
    if (!prevTopics.has(newTopic)) {
      newTopicsForId.add(newTopic);
    }
  }

  // A topic that just lost its last subscriber keeps its last message until the player is told
  // (`dropUnsubscribedMessages`): a panel that remounts may subscribe to it again before that.
  const { lastMessageEventByTopic } = prevState;

  // Inject the last message on new topics for this subscriber
  const messagesForSubscriber = [];
  // During the buffering acknowledgement the playhead has moved but the cache still
  // belongs to the previous seek. New subscribers will receive the pending backfill.
  if (prevState.public.playerState.activeData?.acceptedSeek?.backfillPending !== true) {
    for (const topic of newTopicsForId) {
      const msgEvent = lastMessageEventByTopic.get(topic);
      if (msgEvent) {
        messagesForSubscriber.push(msgEvent);
      }
    }
  }

  let newMessagesBySubscriberId;

  if (messagesForSubscriber.length > 0) {
    newMessagesBySubscriberId = new Map<string, readonly MessageEvent[]>(
      prevState.public.messageEventsBySubscriberId,
    );
    // This should update only the panel that subscribed to the new topic
    newMessagesBySubscriberId.set(action.id, messagesForSubscriber);
  }

  const subscriptions = mergeSubscriptions(Array.from(subscriptionsById.values()).flat());

  const newPublicState = {
    ...prevState.public,
    subscriptions,
    messageEventsBySubscriberId:
      newMessagesBySubscriberId ?? prevState.public.messageEventsBySubscriberId,
  };

  return {
    ...prevState,
    subscriptionsById,
    subscriberIdsByTopic,
    public: newPublicState,
  };
}
// Update with a player state.
// Put messages from the player state into messagesBySubscriberId. Any new topic subscribers, receive
// the last message on a topic.
function updatePlayerStateAction(
  prevState: MessagePipelineInternalState,
  action: UpdatePlayerStateAction,
): MessagePipelineInternalState {
  const messages = action.playerState.activeData?.messages;

  // We need a new set of message arrays for each subscriber since downstream users rely
  // on object instance reference checks to determine if there are new messages.
  // Avoid allocating a fresh empty Map on zero-message ticks (0-React fast path).
  let messagesBySubscriberId: Map<string, MessageEvent[]> | undefined;

  const subscriberIdsByTopic = prevState.subscriberIdsByTopic;

  const lastMessageEventByTopic = prevState.lastMessageEventByTopic;

  // A completed seek can have no backfill for this topic. Never hand off a frame
  // from the previous playhead position, even if the only panel remounts immediately.
  const previous = prevState.public.playerState.activeData;
  const active = action.playerState.activeData;
  const didSeek = active?.lastSeekTime !== previous?.lastSeekTime;
  if (active == undefined || didSeek) {
    lastMessageEventByTopic.clear();
  }

  // Put messages into per-subscriber queues
  if (messages && (didSeek || messages !== previous?.messages)) {
    for (const messageEvent of messages) {
      // Save the last message on every topic to send the last message
      // to newly subscribed panels.
      lastMessageEventByTopic.set(messageEvent.topic, messageEvent);

      const ids = subscriberIdsByTopic.get(messageEvent.topic);
      if (!ids) {
        continue;
      }

      messagesBySubscriberId ??= new Map<string, MessageEvent[]>();
      for (const id of ids) {
        const subscriberMessageEvents = messagesBySubscriberId.get(id);
        if (!subscriberMessageEvents) {
          messagesBySubscriberId.set(id, [messageEvent]);
        } else {
          subscriberMessageEvents.push(messageEvent);
        }
      }
    }
  }

  const newPublicState = {
    ...prevState.public,
    playerState: action.playerState,
    messageEventsBySubscriberId: messagesBySubscriberId ?? EMPTY_MESSAGES_BY_SUBSCRIBER_ID,
  };
  const topics = action.playerState.activeData?.topics;
  if (topics !== prevState.public.playerState.activeData?.topics) {
    newPublicState.sortedTopics = topics
      ? [...topics].sort((a, b) => a.name.localeCompare(b.name))
      : [];
  }
  if (
    action.playerState.activeData?.datatypes !== prevState.public.playerState.activeData?.datatypes
  ) {
    newPublicState.datatypes = action.playerState.activeData?.datatypes ?? new Map();
  }

  const capabilities = action.playerState.capabilities;
  const player = prevState.player;
  if (player && !shallowequal(capabilities, prevState.lastCapabilities)) {
    newPublicState.startPlayback = capabilities.includes(PlayerCapabilities.playbackControl)
      ? player.startPlayback?.bind(player)
      : undefined;
    newPublicState.playUntil = capabilities.includes(PlayerCapabilities.playbackControl)
      ? player.playUntil?.bind(player)
      : undefined;
    newPublicState.pausePlayback = capabilities.includes(PlayerCapabilities.playbackControl)
      ? player.pausePlayback?.bind(player)
      : undefined;
    newPublicState.setPlaybackSpeed = capabilities.includes(PlayerCapabilities.setSpeed)
      ? player.setPlaybackSpeed?.bind(player)
      : undefined;
    newPublicState.seekPlayback = capabilities.includes(PlayerCapabilities.playbackControl)
      ? player.seekPlayback?.bind(player)
      : undefined;
    newPublicState.enableRepeatPlayback = capabilities.includes(PlayerCapabilities.playbackControl)
      ? player.enableRepeatPlayback?.bind(player)
      : undefined;
  }

  return {
    ...prevState,
    renderDone: action.renderDone,
    public: newPublicState,
    lastCapabilities: capabilities,
    lastMessageEventByTopic,
  };
}

export function reducer(
  prevState: MessagePipelineInternalState,
  action: MessagePipelineStateAction,
): MessagePipelineInternalState {
  switch (action.type) {
    case "update-player-state":
      return updatePlayerStateAction(prevState, action);
    case "update-subscriber":
      return updateSubscriberAction(prevState, action);

    case "set-publishers": {
      const newPublishersById = { ...prevState.publishersById, [action.id]: action.payloads };

      return {
        ...prevState,
        publishersById: newPublishersById,
        allPublishers: _.flatten(Object.values(newPublishersById)),
      };
    }
  }
}

async function fetchETag(url: string): Promise<string | undefined> {
  const res = await fetch(url, {
    method: "HEAD",
    mode: "cors",
  });
  if (!res.ok) {
    throw new Error(`HEAD ${res.status}`);
  }
  const etag = res.headers.get("etag");
  return etag == undefined || etag.length === 0 ? undefined : etag;
}

async function builtinFetch(
  url: string,
  urdfStorage: IUrdfStorage,
  opts?: { signal?: AbortSignal },
) {
  let fetchedEtag: string | undefined;

  if (url.startsWith("http://") || url.startsWith("https://")) {
    try {
      fetchedEtag = await fetchETag(url);
      const cachedEtag = await urdfStorage.getEtag(url);

      if (cachedEtag && fetchedEtag && fetchedEtag === cachedEtag) {
        const cachedFile = await urdfStorage.getFile(url);
        return {
          uri: url,
          data: cachedFile ?? new Uint8Array(),
          mediaType: undefined,
        };
      }
    } catch {
      // Do nothing here as the fallback method below might work.
    }
  }

  const response = await fetch(url, opts);
  if (!response.ok) {
    const errMsg = response.statusText;
    throw new Error(`Error ${response.status}${errMsg ? ` (${errMsg})` : ``}`);
  }

  const data = new Uint8Array(await response.arrayBuffer());

  if (fetchedEtag) {
    await urdfStorage.set(url, fetchedEtag, data);
  }

  return {
    uri: url,
    data,
    mediaType: response.headers.get("content-type") ?? undefined,
  };
}

/**
 * Parse S3 URL to extract project and file key
 * @param url S3 URL (s3://...)
 * @returns project and fileKey
 */
function parseS3Url(url: string): { project: string; fileKey: string } {
  const pkgPath = url.slice("s3://".length);
  const project = pkgPath.split("/files/")[0] ?? "";
  const fileKey = `project${pkgPath.split("project").pop()}`;
  return { project, fileKey };
}

async function builtinS3Fetch(
  url: string,
  s3FileService: S3FileService,
  urdfStorage: IUrdfStorage,
  opts?: { signal?: AbortSignal },
) {
  const { project, fileKey } = parseS3Url(url);

  // Check cache using headObject
  let fetchedLastModified: string | undefined;
  try {
    const headResponse = await s3FileService.headObject(project, fileKey, opts);
    fetchedLastModified = headResponse.LastModified?.toISOString();

    const cachedEtag = await urdfStorage.getEtag(url);
    if (fetchedLastModified && cachedEtag && fetchedLastModified === cachedEtag) {
      const cachedFile = await urdfStorage.getFile(url);
      return {
        uri: url,
        data: cachedFile ?? new Uint8Array(),
        mediaType: undefined,
      };
    }
  } catch (e) {
    log.warn("Failed to check S3 object head, continuing with fetch", e);
  }

  // Get object
  const result = await s3FileService.getObject(project, fileKey, opts);

  // Cache the fetched file
  if (urdfStorage.checkUriNeedsCache(url) && fetchedLastModified) {
    await urdfStorage.set(url, fetchedLastModified, result.data);
  }

  return {
    uri: url,
    data: result.data,
    mediaType: result.mediaType,
  };
}
