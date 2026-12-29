// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import assert from "assert";
import * as _ from "lodash-es";
import { v4 as uuidv4 } from "uuid";

import { debouncePromise } from "@foxglove/den/async";
import { filterMap } from "@foxglove/den/collection";
import Log from "@foxglove/log";
import {
  Time,
  add,
  clampTime,
  compare,
  fromMillis,
  fromNanoSec,
  toNanoSec,
  toRFC3339String,
} from "@foxglove/rostime";
import { Immutable, MessageEvent, Metadata, ParameterValue } from "@foxglove/studio";
import { getReadAheadDurationDefaultTime } from "@foxglove/studio-base/constants/appSettingsDefaults";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import { DeserializedSourceWrapper } from "@foxglove/studio-base/players/IterablePlayer/DeserializedSourceWrapper";
import { freezeMetadata } from "@foxglove/studio-base/players/IterablePlayer/freezeMetadata";
import NoopMetricsCollector from "@foxglove/studio-base/players/NoopMetricsCollector";
import PlayerProblemManager from "@foxglove/studio-base/players/PlayerProblemManager";
import {
  AdvertiseOptions,
  PlaybackSpeed,
  Player,
  PlayerCapabilities,
  PlayerMetricsCollectorInterface,
  PlayerPresence,
  PlayerProblem,
  PlayerState,
  PlayerStateActiveData,
  Progress,
  PublishPayload,
  SubscribeMessageRangeArgs,
  SubscribePayload,
  Topic,
  TopicSelection,
  TopicStats,
} from "@foxglove/studio-base/players/types";
import { CircularQueue } from "@foxglove/studio-base/services/videoSync/CircularQueue";
import {
  LOOKBACK_RANGE_READ_TIMEOUT_MS,
  readWithSeekTimeout,
} from "@foxglove/studio-base/services/videoSync/seekRead";
import type {
  MultiTopicRangeReaderFn,
  PlaybackSyncBridge,
} from "@foxglove/studio-base/services/videoSync/types";
import { RosDatatypes } from "@foxglove/studio-base/types/RosDatatypes";
import delay from "@foxglove/studio-base/util/delay";

import { BlockLoader, getDefaultBlockLoaderCacheSizeBytes } from "./BlockLoader";
import { BufferedIterableSource } from "./BufferedIterableSource";
import { DeserializingIterableSource } from "./DeserializingIterableSource";
import {
  IDeserializedIterableSource,
  IIterableSource,
  ISerializedIterableSource,
  IteratorResult,
} from "./IIterableSource";

const log = Log.getLogger(__filename);

// Unified real-byte playback cache budget (80 MiB ~= 32s of 5x1080p video) applied to BOTH
// serialized and deserialized sources so HybridDirectMiniMcap never falls through to 600 MiB.
export const DEFAULT_PLAYBACK_CACHE_SIZE_BYTES = 80 * 1024 * 1024;

// Amount to wait until panels have had the chance to subscribe to topics before
// we start playback
const START_DELAY_MS = 100;

// A full snapshot can include large non-video messages. Give it more time than a GOP read.
const SYNC_SEEK_SNAPSHOT_TIMEOUT_MS = 15_000;

// Messages are laid out in blocks with a fixed number of milliseconds.
const MIN_MEM_CACHE_BLOCK_SIZE_NS = 0.1e9;

// Original comment from webviz:
// Preloading algorithms slow when there are too many blocks.
// Adaptive block sizing is simpler than using a tree structure for immutable updates but
// less flexible, so we may want to move away from a single-level block structure in the future.
const MAX_BLOCKS = 100;

const MESSAGE_RANGE_BATCH_SIZE = 512;

const MEMORY_INFO_BUFFERED_MSGS = "Buffered messages";

// Throttle progress/memoryInfo emissions during active playback to <=4 Hz so
// ProgressPlot and the zero-React MessagePipeline fast path stay reference-stable.
const PLAYBACK_PROGRESS_UPDATE_INTERVAL_MS = 250;

// Lookback horizons used to verify complete non-video backfill from the in-memory cache
// during instant local seeks/steps (tried widest-first so contiguous cached windows always match).
const INSTANT_SEEK_CACHE_LOOKBACKS_NS: readonly bigint[] = [
  10_000_000_000n,
  2_000_000_000n,
  500_000_000n,
  100_000_000n,
];

// Max forward step delta eligible for the RAM-cached warm intra-GOP forward step fast path.
const WARM_FORWARD_STEP_MAX_DELTA_NS = 2_000_000_000n;

// Forward neighborhood window checked after a paused cold seek to decide whether to warm
// the bounded paused read-ahead cache so subsequent +1 steps and resume hit main-thread RAM.
const PAUSED_AHEAD_WARM_CHECK_TIME: Time = { sec: 1, nsec: 0 };

// Tolerance (ms) when aligning cadence-widened playback ticks to display vsync.
const VSYNC_CADENCE_TOLERANCE_MS = 2;

const EMPTY_ARRAY = Object.freeze([]);

type ExtendedPlaybackSyncBridge = PlaybackSyncBridge & {
  getEpoch?: () => number;
  tryInstantSeek?: (targetTime: Time) => boolean;
  tryWarmForwardStep?: (
    targetTime: Time,
    deltaVideoMessages: readonly MessageEvent<CompressedVideo>[],
  ) => boolean;
  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  setPausedMode?: (paused: boolean) => void;
  flushExactPausedFrame?: () => Promise<void>;
};

type ExtendedBufferedIterableSource = BufferedIterableSource & {
  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  setPausedPrefetchMode?: (paused: boolean) => void;
};

type IterablePlayerOptions = {
  metricsCollector?: PlayerMetricsCollectorInterface;

  source: IDeserializedIterableSource | ISerializedIterableSource;

  // Optional player name
  name?: string;

  // Optional set of key/values to store with url handling
  urlParams?: Record<string, string>;

  // Source identifier used in constructing state urls.
  sourceId: string;

  isSampleDataSource?: boolean;

  // Set to _false_ to disable preloading. (default: true)
  enablePreload?: boolean;

  // Max. time that messages will be buffered ahead for smoother playback. (default: 10sec)
  readAheadDuration?: Time;

  enablePlaybackSpillCache?: boolean;
};

type IterablePlayerState =
  | "preinit"
  | "initialize"
  | "start-play"
  | "idle"
  | "seek-backfill"
  | "play"
  | "reset-playback-iterator";

type ActiveMessageRange = {
  cancel: () => void | Promise<void>;
};

/**
 * IterablePlayer implements the Player interface for IIterableSource instances.
 *
 * The iterable player reads messages from an IIterableSource. The player is implemented as a state
 * machine. Each state runs until it finishes. A request to change state is handled by each state
 * detecting that there is another state waiting and cooperatively ending itself.
 */
export class IterablePlayer implements Player {
  #urlParams?: Record<string, string>;
  #name?: string;
  #nextState?: IterablePlayerState;
  #state: IterablePlayerState = "preinit";
  #runningState: boolean = false;

  #repeatEnabled: boolean = false;
  #isPlaying: boolean = false;
  #listener?: (playerState: PlayerState) => Promise<void>;
  #speed: PlaybackSpeed = 1.0;
  #start?: Time;
  #end?: Time;
  #enablePreload = true;

  // next read start time indicates where to start reading for the next tick
  // after a tick read, it is set to 1nsec past the end of the read operation (preparing for the next tick)
  #lastTickMillis?: number;
  // This is the "lastSeekTime" emitted in the playerState. This indicates the emit is due to a seek.
  #lastSeekEmitTime: number = Date.now();

  #providerTopics: Topic[] = [];
  #hasCompressedVideoTopic?: boolean;
  #providerTopicStats = new Map<string, TopicStats>();
  #providerDatatypes: RosDatatypes = new Map();

  #capabilities: string[] = [PlayerCapabilities.setSpeed, PlayerCapabilities.playbackControl];
  #profile: string | undefined;
  #metricsCollector: PlayerMetricsCollectorInterface;
  #subscriptions: SubscribePayload[] = [];
  #allTopics: TopicSelection = new Map();
  #preloadTopics: TopicSelection = new Map();

  #progress: Progress = {};
  #id: string = uuidv4();
  #messages: Immutable<MessageEvent[]> = [];
  #receivedBytes: number = 0;
  #hasError = false;
  #lastRangeMillis?: number;
  #pendingPlaybackResults:
    { results: readonly Readonly<IteratorResult>[]; index: number } | undefined;
  #lastStamp?: Time;
  #publishedTopics = new Map<string, Set<string>>();
  #seekTarget?: Time;
  #presence = PlayerPresence.INITIALIZING;
  #seekStartTime?: number;
  #acceptedSeek?: PlayerStateActiveData["acceptedSeek"];

  // To keep reference equality for downstream user memoization cache the currentTime provided in the last activeData update
  // See additional comments below where _currentTime is set
  #currentTime?: Time;

  #problemManager = new PlayerProblemManager();

  // Unbuffered source, used as input source for buffered source and block loader.
  #iterableSource: IDeserializedIterableSource | ISerializedIterableSource;

  // Buffered source used for playback.
  #bufferedSource: IIterableSource & { sourceType: "serialized" | "deserialized" };

  // Independent deserialized source used only for panel-owned message range reads.
  #messageRangeSource?: IDeserializedIterableSource;
  #activeMessageRanges = new Set<ActiveMessageRange>();

  // Buffering source implementation. We store a reference to it here so we can access buffer information such as loaded ranges & memory size.
  #bufferImpl: BufferedIterableSource;

  // Some states register an abort controller to signal they should abort
  #abort?: AbortController;

  // The iterator for reading messages during playback
  #playbackIterator?: AsyncIterator<Readonly<IteratorResult>>;
  #playbackIteratorTopics?: TopicSelection;
  #playbackIteratorAbort?: AbortController;

  #blockLoader?: BlockLoader;
  #blockLoadingProcess?: Promise<void>;

  #queueEmitState: ReturnType<typeof debouncePromise>;

  readonly #sourceId: string;
  #urlState?: PlayerState["urlState"];

  #metadata: readonly Metadata[] = Object.freeze([]);

  #untilTime?: Time;

  // Synchronized multi-camera lookahead bridge & decoupled read-ahead queue
  #syncBridge?: ExtendedPlaybackSyncBridge;
  #syncEpoch = 0;
  #presentationCommitId?: number;
  #lookaheadQueue = new CircularQueue<MessageEvent>(64);
  #lookaheadBytes = 0;
  #sourceWatermarkNs?: bigint;
  #sourceExhausted = false;
  #tickAbort?: AbortController;
  #hasCompletedInitialBackfill = false;
  #lastBackfillTopics?: TopicSelection;
  #latestNonVideoByTopic = new Map<string, MessageEvent>();
  #latestNonVideoValidAtTime?: Time;
  #latestNonVideoTopics?: TopicSelection;
  #latestNonVideoExcludedTopics = new Set<string>();
  #currentTimeFromUnsettledSeekAck = false;
  #iteratorNeedsReposition = false;
  #pendingCompleteTopicState = false;
  #localSeekGeneration = 0;
  #lastProgressUpdateMs = 0;
  #visibilityChangeHandler?: () => void;

  /** Promise that settles after all player resources have finished closing. */
  public readonly isClosed: Promise<void>;
  #resolveIsClosed: () => void = () => {};
  #rejectIsClosed: (error: unknown) => void = () => {};
  #closePromise: Promise<void> | undefined;

  public constructor(options: IterablePlayerOptions) {
    const {
      metricsCollector,
      urlParams,
      source,
      name,
      enablePreload,
      sourceId,
      readAheadDuration = getReadAheadDurationDefaultTime(),
      enablePlaybackSpillCache = false,
    } = options;

    this.#iterableSource = source;
    this.#metricsCollector = metricsCollector ?? new NoopMetricsCollector();
    const spillCache = enablePlaybackSpillCache
      ? {
          sourceId,
          metricSink: (
            event: string,
            data: Readonly<Record<string, string | number | boolean | undefined>>,
          ) => this.#metricsCollector.recordMessageCacheMetric?.(event, data),
        }
      : undefined;
    if (source.sourceType === "deserialized") {
      const slicingSource = new DeserializedSourceWrapper(source);
      this.#bufferImpl = new BufferedIterableSource(slicingSource, {
        readAheadDuration,
        maxCacheSizeBytes: DEFAULT_PLAYBACK_CACHE_SIZE_BYTES,
        spillCache,
      });
    } else {
      const deserializingSource = new DeserializingIterableSource(source);
      this.#bufferImpl = new BufferedIterableSource(deserializingSource, {
        readAheadDuration,
        maxCacheSizeBytes: DEFAULT_PLAYBACK_CACHE_SIZE_BYTES,
        spillCache,
      });
    }
    this.#bufferedSource = this.#bufferImpl;

    if (typeof document !== "undefined") {
      this.#visibilityChangeHandler = () => {
        this.#bufferImpl.setBackgroundMode(document.hidden ? "background" : "foreground");
      };
      document.addEventListener("visibilitychange", this.#visibilityChangeHandler);
      if (document.hidden) {
        this.#bufferImpl.setBackgroundMode("background");
      }
    }

    this.#name = name;
    this.#urlParams = urlParams;
    this.#metricsCollector.playerConstructed();
    this.#enablePreload = enablePreload ?? true;
    this.#sourceId = sourceId;

    this.isClosed = new Promise((resolveClose, rejectClose) => {
      this.#resolveIsClosed = resolveClose;
      this.#rejectIsClosed = rejectClose;
    });

    // Wrap emitStateImpl in a debouncePromise for our states to call. Since we can emit from states
    // or from block loading updates we use debouncePromise to guard against concurrent emits.
    this.#queueEmitState = debouncePromise(this.#emitStateImpl.bind(this));
  }

  #getUrlState(): PlayerState["urlState"] {
    const nextUrlState: PlayerState["urlState"] = {
      sourceId: this.#sourceId,
      parameters: this.#urlParams,
    };

    if (!this.#urlState || !_.isEqual(this.#urlState, nextUrlState)) {
      this.#urlState = nextUrlState;
    }
    return this.#urlState;
  }

  public setListener(listener: (playerState: PlayerState) => Promise<void>): void {
    if (this.#listener) {
      throw new Error("Cannot setListener again");
    }
    this.#listener = listener;
    this.#setState("initialize");
  }

  /**
   * Add, update, or clear a keyed problem from an external/source controller (e.g. recoverable
   * hybrid fallback warnings from either streaming or backfill).
   */
  public setProblem(id: string, problem: PlayerProblem | undefined): void {
    if (this.#closePromise != undefined) {
      return;
    }
    if (problem == undefined) {
      if (this.#problemManager.removeProblem(id)) {
        this.#queueEmitState();
      }
      return;
    }
    this.#problemManager.addProblem(id, problem);
    this.#queueEmitState();
  }

  public setPlaybackSyncBridge(bridge?: PlaybackSyncBridge): boolean {
    if (this.#syncBridge === bridge) {
      return bridge != undefined;
    }
    this.#syncBridge?.setMultiTopicRangeReader?.(undefined);
    this.#syncBridge = bridge;
    this.#presentationCommitId = undefined;
    this.#latestNonVideoValidAtTime = undefined;
    this.#clearLookaheadBuffer();
    if (bridge != undefined) {
      bridge.setMultiTopicRangeReader?.(this.#multiTopicRangeReader);
      this.#syncEpoch = bridge.onDiscontinuity(
        "reset-iterator",
        this.#currentTime != undefined ? toNanoSec(this.#currentTime) : undefined,
      );
      this.#syncBridge?.setPausedMode?.(!this.#isPlaying);
      bridge.onPlaybackStateChange({ isPlaying: this.#isPlaying, speed: this.#speed });
      return true;
    }
    return false;
  }

  #notifyPausedModes(mode: "paused" | "playing"): void {
    const paused = mode === "paused";
    const extBuffer: ExtendedBufferedIterableSource = this.#bufferImpl;
    extBuffer.setPausedPrefetchMode(paused);
    this.#syncBridge?.setPausedMode?.(paused);
  }

  #updateProgressFromBuffer({
    force,
    includeMemoryInfo,
  }: {
    force: boolean;
    includeMemoryInfo: boolean;
  }): void {
    const now = Date.now();
    if (
      !force &&
      this.#progress.fullyLoadedFractionRanges != undefined &&
      now - this.#lastProgressUpdateMs < PLAYBACK_PROGRESS_UPDATE_INTERVAL_MS
    ) {
      return;
    }
    this.#lastProgressUpdateMs = now;

    const nextRanges = this.#bufferImpl.loadedRanges();
    const prevRanges = this.#progress.fullyLoadedFractionRanges;

    const rangesEqual =
      prevRanges === nextRanges ||
      (prevRanges?.length === nextRanges.length &&
        prevRanges.every(
          (range, idx) =>
            range.start === nextRanges[idx]!.start && range.end === nextRanges[idx]!.end,
        ));

    if (!includeMemoryInfo) {
      if (rangesEqual) {
        return;
      }
      this.#progress = {
        ...this.#progress,
        fullyLoadedFractionRanges: nextRanges,
        messageCache: this.#progress.messageCache,
      };
      return;
    }

    const nextCacheSize = this.#bufferImpl.getCacheSize();
    const prevCacheSize = this.#progress.memoryInfo?.[MEMORY_INFO_BUFFERED_MSGS];

    if (rangesEqual && prevCacheSize === nextCacheSize) {
      return;
    }

    this.#progress = {
      fullyLoadedFractionRanges: rangesEqual ? prevRanges : nextRanges,
      messageCache: this.#progress.messageCache,
      memoryInfo:
        prevCacheSize === nextCacheSize
          ? this.#progress.memoryInfo
          : {
              ...this.#progress.memoryInfo,
              [MEMORY_INFO_BUFFERED_MSGS]: nextCacheSize,
            },
    };
  }

  #recordNonVideoSnapshot(
    atTime: Time,
    messages: readonly MessageEvent[],
    managedTopics: ReadonlySet<string>,
  ): void {
    this.#latestNonVideoByTopic.clear();
    for (const msg of messages) {
      if (!managedTopics.has(msg.topic)) {
        this.#latestNonVideoByTopic.set(msg.topic, msg);
      }
    }
    this.#latestNonVideoExcludedTopics = new Set(managedTopics);
    this.#latestNonVideoValidAtTime = atTime;
    this.#latestNonVideoTopics = this.#allTopics;
  }

  #advanceNonVideoSnapshot(
    atTime: Time,
    messages: readonly MessageEvent[],
    managedTopics: ReadonlySet<string>,
  ): void {
    if (
      this.#latestNonVideoValidAtTime == undefined ||
      this.#latestNonVideoTopics !== this.#allTopics ||
      compare(atTime, this.#latestNonVideoValidAtTime) < 0
    ) {
      return;
    }
    if (managedTopics.size !== this.#latestNonVideoExcludedTopics.size) {
      this.#latestNonVideoValidAtTime = undefined;
      return;
    }
    for (const topic of managedTopics) {
      if (!this.#latestNonVideoExcludedTopics.has(topic)) {
        this.#latestNonVideoValidAtTime = undefined;
        return;
      }
    }
    for (const msg of messages) {
      if (!managedTopics.has(msg.topic)) {
        this.#latestNonVideoByTopic.set(msg.topic, msg);
      }
    }
    this.#latestNonVideoValidAtTime = atTime;
  }

  #readCachedBackfill(topics: ReadonlySet<string>, targetTime: Time): MessageEvent[] | undefined {
    if (topics.size === 0) {
      return [];
    }
    if (!this.#start) {
      return undefined;
    }

    let excludedOverlap = false;
    for (const topic of topics) {
      if (this.#latestNonVideoExcludedTopics.has(topic)) {
        excludedOverlap = true;
        break;
      }
    }
    const validAt =
      this.#latestNonVideoTopics === this.#allTopics && !excludedOverlap
        ? this.#latestNonVideoValidAtTime
        : undefined;

    // Fast path 1 (forward step from a known exact snapshot): reading strictly (validAt, targetTime]
    // from RAM and overlaying onto #latestNonVideoByTopic is provably exact even across earlier gaps
    // and even with static/latched topics such as /camera_info or /tf_static.
    if (validAt != undefined && compare(targetTime, validAt) > 0) {
      const forwardRange = this.#bufferImpl.readCachedRange({
        topics,
        start: add(validAt, { sec: 0, nsec: 1 }),
        end: targetTime,
      });
      if (forwardRange.complete) {
        const merged = new Map<string, MessageEvent>();
        for (const topic of topics) {
          const prev = this.#latestNonVideoByTopic.get(topic);
          if (prev != undefined) {
            merged.set(topic, prev);
          }
        }
        for (const msg of forwardRange.messages) {
          merged.set(msg.topic, msg);
        }
        return Array.from(merged.values()).sort((a, b) => compare(a.receiveTime, b.receiveTime));
      }
    }

    // Fast path 2 (backward step or random warm seek): probe progressively narrower lookback windows
    // so a gap earlier in the recording never blocks a hit inside the warm local window.
    const startNs = toNanoSec(this.#start);
    const targetNs = toNanoSec(targetTime);
    const triedWindowStarts = new Set<bigint>();

    for (const lookbackNs of INSTANT_SEEK_CACHE_LOOKBACKS_NS) {
      const windowStartNs = targetNs - lookbackNs > startNs ? targetNs - lookbackNs : startNs;
      if (triedWindowStarts.has(windowStartNs)) {
        continue;
      }
      triedWindowStarts.add(windowStartNs);
      const windowStart = windowStartNs === startNs ? this.#start : fromNanoSec(windowStartNs);

      const cached = this.#bufferImpl.readCachedRange({
        topics,
        start: windowStart,
        end: targetTime,
      });
      if (!cached.complete) {
        continue;
      }

      const latestByTopic = new Map<string, MessageEvent>();
      for (const msg of cached.messages) {
        latestByTopic.set(msg.topic, msg);
      }

      // Complete from recording start OR every requested topic observed in [windowStart, targetTime]:
      // provably exact latest snapshot with zero missing latched topics.
      if (windowStartNs === startNs || latestByTopic.size === topics.size) {
        return Array.from(latestByTopic.values()).sort((a, b) =>
          compare(a.receiveTime, b.receiveTime),
        );
      }

      // For a backward seek from a known exact snapshot at validAt >= targetTime, any missing topic
      // whose latest message <= validAt was ALREADY <= targetTime (or absent) is provably unchanged.
      if (validAt != undefined && compare(targetTime, validAt) <= 0) {
        let allSatisfied = true;
        for (const topic of topics) {
          if (latestByTopic.has(topic)) {
            continue;
          }
          const prev = this.#latestNonVideoByTopic.get(topic);
          if (prev == undefined) {
            continue;
          }
          if (compare(prev.receiveTime, targetTime) <= 0) {
            latestByTopic.set(topic, prev);
          } else {
            allSatisfied = false;
            break;
          }
        }
        if (allSatisfied) {
          return Array.from(latestByTopic.values()).sort((a, b) =>
            compare(a.receiveTime, b.receiveTime),
          );
        }
      }
    }

    return undefined;
  }

  #commitLocalSeek(
    targetTime: Time,
    nonVideoBackfill: MessageEvent[],
    syncBridge: ExtendedPlaybackSyncBridge,
  ): void {
    // Instant/warm local hit: commit exact frame(s) and non-video messages in 1 synchronous step
    // WITHOUT destroying #playbackIterator, calling stopProducer(), or running worker getBackfillMessages.
    this.#localSeekGeneration++;
    this.#pendingPlaybackResults = undefined;
    this.#clearLookaheadBuffer();
    this.#lastStamp = undefined;
    this.#lastTickMillis = undefined;
    this.#lastRangeMillis = undefined;
    this.#untilTime = undefined;
    this.#presentationCommitId = undefined;
    this.#currentTime = targetTime;
    this.#currentTimeFromUnsettledSeekAck = false;
    this.#messages = nonVideoBackfill;
    this.#recordNonVideoSnapshot(targetTime, nonVideoBackfill, syncBridge.getManagedVideoTopics());
    // Enforce strict monotonicity so consecutive same-millisecond local seeks still trigger didSeek.
    const now = Date.now();
    this.#lastSeekEmitTime = now > this.#lastSeekEmitTime ? now : this.#lastSeekEmitTime + 1;
    this.#presence = PlayerPresence.PRESENT;
    this.#iteratorNeedsReposition = true;
    this.#pendingCompleteTopicState = false;
    if (syncBridge.getEpoch != undefined) {
      this.#syncEpoch = syncBridge.getEpoch();
    }

    if (this.#seekStartTime != undefined) {
      this.#metricsCollector.recordSeekLatency(Date.now() - this.#seekStartTime, {
        topicCount: this.#allTopics.size,
        messageCount: nonVideoBackfill.length,
      });
      this.#seekStartTime = undefined;
    }
    this.#seekTarget = undefined;
    this.#queueEmitState();

    // If playing (e.g. tight Moment loop wrap inside cached window), abort both any active wait
    // AND any blocked iterator read so #statePlay repositions inline immediately on the next loop turn.
    if (this.#isPlaying) {
      this.#tickAbort?.abort();
      this.#tickAbort = undefined;
      this.#abortPlaybackIterator();
    }
  }

  #tryInstantLocalSeek(targetTime: Time): boolean {
    if (
      !this.#start ||
      !this.#end ||
      !this.#hasCompletedInitialBackfill ||
      this.#lastBackfillTopics !== this.#allTopics ||
      this.#problemManager.hasProblem("seek-snapshot-timeout")
    ) {
      return false;
    }

    const syncBridge = this.#syncBridge;
    if (syncBridge?.isActive() !== true || syncBridge.tryInstantSeek == undefined) {
      return false;
    }

    const managedTopics = syncBridge.getManagedVideoTopics();
    const nonVideoTopics = new Set<string>();
    for (const topic of this.#allTopics.keys()) {
      if (!managedTopics.has(topic)) {
        nonVideoTopics.add(topic);
      }
    }

    // Verify cached non-video backfill BEFORE committing video so we never leave panels out of sync
    // when a non-video topic requires an async worker backfill fallback.
    const nonVideoBackfill = this.#readCachedBackfill(nonVideoTopics, targetTime);
    if (nonVideoBackfill == undefined) {
      return false;
    }

    if (!syncBridge.tryInstantSeek(targetTime)) {
      return false;
    }

    this.#commitLocalSeek(targetTime, nonVideoBackfill, syncBridge);
    return true;
  }

  /**
   * RAM-cached warm intra-GOP forward step fast path:
   * When paused and stepping forward within <= 2s after tryInstantSeek missed DecodedFrameCache,
   * read compressed video delta frames strictly in (currentTime, targetTime] directly from
   * BufferedIterableSource's main-thread RAM cache and feed them to SyncPresentationCoordinator
   * without a worker getBackfillMessages RPC, iterator teardown, or GOP replay.
   */
  #tryWarmForwardStep(targetTime: Time): boolean {
    if (
      this.#isPlaying ||
      !this.#start ||
      !this.#end ||
      !this.#currentTime ||
      this.#currentTimeFromUnsettledSeekAck ||
      !this.#hasCompletedInitialBackfill ||
      this.#lastBackfillTopics !== this.#allTopics ||
      this.#problemManager.hasProblem("seek-snapshot-timeout")
    ) {
      return false;
    }

    const prevTime = this.#currentTime;
    const prevNs = toNanoSec(prevTime);
    const targetNs = toNanoSec(targetTime);
    if (targetNs <= prevNs || targetNs - prevNs > WARM_FORWARD_STEP_MAX_DELTA_NS) {
      return false;
    }

    const syncBridge = this.#syncBridge;
    if (syncBridge?.isActive() !== true || syncBridge.tryWarmForwardStep == undefined) {
      return false;
    }

    const managedTopics = syncBridge.getManagedVideoTopics();
    if (managedTopics.size === 0) {
      return false;
    }

    const nonVideoTopics = new Set<string>();
    for (const topic of this.#allTopics.keys()) {
      if (!managedTopics.has(topic)) {
        nonVideoTopics.add(topic);
      }
    }

    // Verify cached non-video backfill BEFORE submitting video delta frames so panels stay
    // atomically synchronized if a non-video topic requires an async worker backfill fallback.
    const nonVideoBackfill = this.#readCachedBackfill(nonVideoTopics, targetTime);
    if (nonVideoBackfill == undefined) {
      return false;
    }

    const deltaStart = add(prevTime, { sec: 0, nsec: 1 });
    const cachedVideoDelta = this.#bufferImpl.readCachedRange({
      topics: managedTopics,
      start: deltaStart,
      end: targetTime,
    });
    if (!cachedVideoDelta.complete) {
      return false;
    }

    const deltaVideoMessages = cachedVideoDelta.messages as MessageEvent<CompressedVideo>[];
    if (!syncBridge.tryWarmForwardStep(targetTime, deltaVideoMessages)) {
      return false;
    }

    this.#commitLocalSeek(targetTime, nonVideoBackfill, syncBridge);
    return true;
  }

  /**
   * Synchronously pre-seed lookahead + push compressed video frames straight from main-thread RAM
   * when resuming playback after a paused seek/step, so decode workers start at t=0ms instead of
   * waiting behind iterator teardown and producer startup.
   */
  #preseedLookaheadFromCache(syncBridge: ExtendedPlaybackSyncBridge): Time | undefined {
    if (
      !this.#currentTime ||
      !this.#start ||
      !this.#end ||
      this.#allTopics.size === 0 ||
      this.#pendingCompleteTopicState
    ) {
      return undefined;
    }

    const preseedStart =
      compare(this.#currentTime, this.#start) === 0
        ? this.#start
        : add(this.#currentTime, { sec: 0, nsec: 1 });
    const upperBound = this.#untilTime ?? this.#end;
    const upperBoundNs = toNanoSec(upperBound);
    const startNs = toNanoSec(preseedStart);
    if (startNs >= upperBoundNs) {
      return undefined;
    }

    const lookaheadCfg = syncBridge.getLookaheadConfig();
    const rawHorizonNs =
      toNanoSec(this.#currentTime) +
      BigInt(Math.max(150, Math.round(lookaheadCfg.maxWallAheadMs)) * 1_000_000);
    // Keep preseedEnd strictly < upperBound so the subsequent iterator start (preseedEnd + 1ns)
    // stays within [start, end] and never duplicates any pre-seeded message.
    const maxPreseedEndNs = upperBoundNs - 1n;
    const preseedEndNs = rawHorizonNs <= maxPreseedEndNs ? rawHorizonNs : maxPreseedEndNs;
    if (preseedEndNs < startNs) {
      return undefined;
    }

    const preseedEnd = fromNanoSec(preseedEndNs);
    const cached = this.#bufferImpl.readCachedRange({
      topics: new Set(this.#allTopics.keys()),
      start: preseedStart,
      end: preseedEnd,
    });
    if (!cached.complete || cached.messages.length === 0) {
      return undefined;
    }
    if (cached.messages.length > lookaheadCfg.maxLookaheadMsgs) {
      return undefined;
    }
    let totalBytes = 0;
    const managedTopics = syncBridge.getManagedVideoTopics();
    const videoMessages: MessageEvent<CompressedVideo>[] = [];
    for (const msg of cached.messages) {
      totalBytes += msg.sizeInBytes;
      if (totalBytes > lookaheadCfg.maxLookaheadBytes) {
        return undefined;
      }
      if (managedTopics.has(msg.topic)) {
        videoMessages.push(msg as MessageEvent<CompressedVideo>);
      }
    }

    this.#clearLookaheadBuffer();
    this.#sourceWatermarkNs = preseedEndNs;
    syncBridge.pushLookaheadMessages({
      epoch: this.#syncEpoch,
      videoMessages,
      sourceWatermarkNs: preseedEndNs,
      sourceExhausted: false,
    });
    this.#lookaheadQueue.pushMany(cached.messages);
    this.#lookaheadBytes = totalBytes;
    return add(preseedEnd, { sec: 0, nsec: 1 });
  }

  #activeCoalescedRangeCount = 0;
  #wakeSeekCoalescedWait?: () => void;

  readonly #multiTopicRangeReader: MultiTopicRangeReaderFn = async (args) => {
    if (this.#closePromise != undefined || args.topics.length === 0) {
      return undefined;
    }
    if (args.abortSignal.aborted) {
      return undefined;
    }
    const topicSet = new Set(args.topics);
    // Cache-first fast path: <0.1ms synchronous hit when CachingIterableSource already covers [start, end].
    const cached = this.#bufferImpl.readCachedRange({
      topics: topicSet,
      start: args.start,
      end: args.end,
    });
    if (cached.complete) {
      return cached.messages;
    }

    const source = this.#messageRangeSource;
    if (source == undefined) {
      return undefined;
    }

    const topicSelection: TopicSelection = new Map();
    for (const topic of topicSet) {
      topicSelection.set(topic, { topic });
    }

    let iterator: AsyncIterableIterator<Readonly<IteratorResult>> | undefined;
    let iteratorReturnPromise: Promise<void> | undefined;
    const returnIterator = async (): Promise<void> => {
      if (iteratorReturnPromise != undefined) {
        await iteratorReturnPromise;
        return;
      }
      const currentIterator = iterator;
      if (currentIterator?.return == undefined) {
        return;
      }
      iteratorReturnPromise = Promise.resolve()
        .then(async () => {
          await currentIterator.return?.();
        })
        .catch((err: unknown) => {
          log.warn(`Failed to close coalesced range iterator: ${String(err)}`);
        });
      await iteratorReturnPromise;
    };

    const rangeAbort = new AbortController();
    const release = () => {
      args.abortSignal.removeEventListener("abort", cancel);
      if (this.#activeMessageRanges.delete(activeRange)) {
        this.#activeCoalescedRangeCount--;
        if (this.#activeCoalescedRangeCount === 0) {
          this.#wakeSeekCoalescedWait?.();
        }
      }
    };
    const cancel = () => {
      rangeAbort.abort();
      // An async generator queues return() behind any pending next(). Neither
      // forward prefetch nor close should wait for a source that ignores abort.
      release();
      void returnIterator();
    };
    const activeRange: ActiveMessageRange = { cancel };
    this.#activeMessageRanges.add(activeRange);
    this.#activeCoalescedRangeCount++;
    args.abortSignal.addEventListener("abort", cancel, { once: true });

    const isRangeAborted = () => rangeAbort.signal.aborted;

    const out: MessageEvent[] = [];
    try {
      iterator = source.messageIterator({
        topics: topicSelection,
        start: args.start,
        end: args.end,
        consumptionType: "full",
        abortSignal: rangeAbort.signal,
      });
      for (;;) {
        if (isRangeAborted()) {
          return undefined;
        }
        const next = await iterator.next();
        if (next.done === true) {
          break;
        }
        if (isRangeAborted()) {
          return undefined;
        }
        const result = next.value;
        if (result.type === "message-event" && topicSet.has(result.msgEvent.topic)) {
          if (
            compare(result.msgEvent.receiveTime, args.start) >= 0 &&
            compare(result.msgEvent.receiveTime, args.end) <= 0
          ) {
            out.push(result.msgEvent);
          }
        }
      }
      return isRangeAborted() ? undefined : out;
    } catch (err) {
      if (!isRangeAborted()) {
        log.warn(`Coalesced multi-topic range read failed: ${String(err)}`);
      }
      return undefined;
    } finally {
      await returnIterator();
      release();
    }
  };

  public startPlayback(): void {
    this.#startPlayImpl();
  }

  public playUntil(time: Time): void {
    this.#startPlayImpl({ untilTime: time });
  }

  #startPlayImpl(opt?: { untilTime: Time }): void {
    if (this.#isPlaying || this.#untilTime != undefined || !this.#start || !this.#end) {
      return;
    }

    if (opt?.untilTime) {
      if (this.#currentTime && compare(opt.untilTime, this.#currentTime) <= 0) {
        throw new Error("Invariant: playUntil time must be after the current time");
      }
      this.#untilTime = clampTime(opt.untilTime, this.#start, this.#end);
    }

    this.#metricsCollector.play(this.#speed);
    this.#isPlaying = true;
    this.#wakeSeekCoalescedWait?.();
    this.#notifyPausedModes("playing");
    this.#syncBridge?.onPlaybackStateChange({ isPlaying: true, speed: this.#speed });

    // A resume can arrive before the paused tick finishes. Replace its pending idle transition
    // so entering idle does not overwrite this request to continue playing.
    if (this.#nextState === "idle" || (this.#state === "idle" && this.#nextState == undefined)) {
      this.#setState("play");
      // On plain pause -> resume (iterator still warm and already streaming), push any
      // already-buffered frames into decode workers synchronously at t=0ms before #stateIdle unwinds.
      if (
        this.#syncBridge?.isActive() === true &&
        !this.#iteratorNeedsReposition &&
        this.#sourceWatermarkNs != undefined
      ) {
        this.#topUpSynchronizedLookahead(this.#syncBridge);
      }
    } else {
      this.#queueEmitState(); // update isPlaying state to UI
    }
  }

  #notifySyncPaused(): void {
    this.#syncBridge?.onPlaybackStateChange({
      isPlaying: false,
      speed: this.#speed,
      pausedAtTimeNs: this.#currentTime == undefined ? undefined : toNanoSec(this.#currentTime),
    });
  }

  public pausePlayback(): void {
    if (!this.#isPlaying) {
      return;
    }
    this.#metricsCollector.pause();
    // Abort any active synchronized Group Hold / presentation wait immediately (<16ms reaction).
    this.#tickAbort?.abort();
    this.#tickAbort = undefined;
    // clear out last tick millis so we don't read a huge chunk when we unpause
    this.#lastTickMillis = undefined;
    this.#isPlaying = false;
    this.#untilTime = undefined;
    this.#lastRangeMillis = undefined;
    this.#notifyPausedModes("paused");
    this.#notifySyncPaused();
    void this.#syncBridge?.flushExactPausedFrame?.().catch((err: unknown) => {
      log.warn(`flushExactPausedFrame failed: ${String(err)}`);
    });
    if (this.#state === "play") {
      this.#setState("idle");
    } else {
      this.#queueEmitState(); // update isPlaying state to UI
    }
  }

  public setPlaybackSpeed(speed: PlaybackSpeed): void {
    this.#lastRangeMillis = undefined;
    this.#speed = speed;
    this.#bufferImpl.setPlaybackSpeed(speed);
    this.#metricsCollector.setSpeed(speed);
    this.#syncBridge?.onSpeedChange(speed);

    // Queue event state update to update speed in player state to UI
    this.#queueEmitState();
  }

  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  public enableRepeatPlayback(enable: boolean): void {
    this.#repeatEnabled = enable;

    this.#queueEmitState();
  }

  public seekPlayback(time: Time): void {
    // Wait to perform seek until initialization is complete
    if (this.#state === "preinit" || this.#state === "initialize") {
      log.debug(`Deferring seek, state=${this.#state}`);
      this.#acceptSeek(this.#start && this.#end ? clampTime(time, this.#start, this.#end) : time);
      return;
    }

    if (!this.#start || !this.#end) {
      throw new Error("invariant: initialized but no start/end set");
    }

    // Limit seek to within the valid range
    const targetTime = clampTime(time, this.#start, this.#end);

    // We are already seeking to this time, no need to reset seeking
    if (this.#seekTarget && compare(this.#seekTarget, targetTime) === 0) {
      log.debug(`Ignoring seek, already seeking to this time`);
      return;
    }

    // We are already at this time, no need to reset seeking
    if (
      this.#currentTime &&
      compare(this.#currentTime, targetTime) === 0 &&
      !this.#problemManager.hasProblem("seek-snapshot-timeout")
    ) {
      log.debug(`Ignoring seek, already at this time`);
      return;
    }

    this.#metricsCollector.seek(targetTime);
    this.#acceptSeek(targetTime);
    this.#untilTime = undefined;
    this.#lastTickMillis = undefined;
    this.#lastRangeMillis = undefined;
    this.#lastStamp = undefined;

    if (
      (this.#state === "idle" || this.#state === "play") &&
      (this.#nextState == undefined || this.#nextState === "idle" || this.#nextState === "play") &&
      (this.#tryInstantLocalSeek(targetTime) || this.#tryWarmForwardStep(targetTime))
    ) {
      return;
    }

    this.#setState("seek-backfill");
  }

  #acceptSeek(target: Time): void {
    this.#acceptedSeek = {
      sequence: (this.#acceptedSeek?.sequence ?? 0) + 1,
      started: performance.now(),
      target,
    };
    this.#seekTarget = target;
    this.#seekStartTime = Date.now();
  }

  public setSubscriptions(newSubscriptions: SubscribePayload[]): void {
    log.debug("set subscriptions", newSubscriptions);
    this.#subscriptions = newSubscriptions;

    const allTopics: TopicSelection = new Map(
      this.#subscriptions.map((subscription) => [subscription.topic, subscription]),
    );
    const preloadTopics = new Map(
      filterMap(this.#subscriptions, (sub) =>
        sub.preloadType === "full" ? [sub.topic, sub] : undefined,
      ),
    );

    // If there are no changes to topics there's no reason to perform a "seek" to trigger loading
    if (_.isEqual(allTopics, this.#allTopics) && _.isEqual(preloadTopics, this.#preloadTopics)) {
      return;
    }

    this.#allTopics = allTopics;
    this.#preloadTopics = preloadTopics;
    this.#blockLoader?.setTopics(this.#preloadTopics);

    // If the player is playing, the playing state will detect any subscription changes and adjust
    // iterators accordingly. However if we are idle or already seeking then we need to manually
    // trigger the backfill.
    if (
      this.#state === "idle" ||
      this.#state === "seek-backfill" ||
      this.#state === "play" ||
      this.#state === "start-play"
    ) {
      if (!this.#isPlaying && this.#currentTime) {
        this.#seekTarget ??= this.#currentTime;
        this.#untilTime = undefined;
        this.#lastTickMillis = undefined;
        this.#lastRangeMillis = undefined;

        // Trigger a seek backfill to load any missing messages and reset the forward iterator
        this.#setState("seek-backfill");
      }
    }
  }

  public subscribeMessageRange(args: SubscribeMessageRangeArgs): (() => void) | undefined {
    const source = this.#messageRangeSource;
    if (source == undefined || this.#closePromise != undefined) {
      return undefined;
    }

    // Cache-first fast path: serve contiguous already-loaded ranges synchronously from memory.
    if (args.timeRange != undefined && args.payload?.fields == undefined) {
      const cached = this.#bufferImpl.readCachedRange({
        topics: new Set([args.topic]),
        start: args.timeRange.start,
        end: args.timeRange.end,
      });
      if (cached.complete) {
        let cancelled = false;
        const isCancelled = () => cancelled;
        const cachedIterator = (async function* (): AsyncIterableIterator<readonly MessageEvent[]> {
          if (isCancelled() || cached.messages.length === 0) {
            return;
          }
          for (let i = 0; i < cached.messages.length; i += MESSAGE_RANGE_BATCH_SIZE) {
            if (isCancelled()) {
              return;
            }
            yield cached.messages.slice(i, i + MESSAGE_RANGE_BATCH_SIZE);
          }
        })();
        try {
          void Promise.resolve(args.onNewRangeIterator(cachedIterator)).catch((err: unknown) => {
            log.warn(`Cached message range subscription failed: ${String(err)}`);
          });
        } catch (err) {
          log.warn(`Cached message range subscription failed: ${String(err)}`);
        }
        return () => {
          cancelled = true;
        };
      }
    }

    const abortController = new AbortController();
    let iterator: AsyncIterableIterator<Readonly<IteratorResult>> | undefined;
    let iteratorReturnPromise: Promise<void> | undefined;
    let cancelPromise: Promise<void> | undefined;

    const returnIterator = async (): Promise<void> => {
      if (iteratorReturnPromise != undefined) {
        await iteratorReturnPromise;
        return;
      }

      const currentIterator = iterator;
      if (currentIterator?.return == undefined) {
        return;
      }

      iteratorReturnPromise = Promise.resolve()
        .then(async () => {
          await currentIterator.return?.();
        })
        .catch((err: unknown) => {
          log.warn(`Failed to close message range iterator: ${String(err)}`);
        });
      await iteratorReturnPromise;
    };

    const releaseRange = async (): Promise<void> => {
      try {
        await returnIterator();
      } finally {
        this.#activeMessageRanges.delete(activeRange);
      }
    };
    const activeRange: ActiveMessageRange = {
      cancel: async () => {
        abortController.abort();
        cancelPromise ??= releaseRange();
        await cancelPromise;
      },
    };
    this.#activeMessageRanges.add(activeRange);
    const isAborted = () => abortController.signal.aborted;

    const rangeIterator = (async function* (): AsyncIterableIterator<readonly MessageEvent[]> {
      if (isAborted()) {
        return;
      }

      let messages: MessageEvent[] = [];
      const subscription: SubscribePayload =
        args.payload?.fields == undefined
          ? { topic: args.topic }
          : { topic: args.topic, fields: args.payload.fields };
      try {
        iterator = source.messageIterator({
          topics: new Map([[args.topic, subscription]]),
          start: args.timeRange?.start,
          end: args.timeRange?.end,
          consumptionType: "full",
          abortSignal: abortController.signal,
        });
        for (;;) {
          const next = await iterator.next();
          if (next.done === true) {
            break;
          }
          const result = next.value;
          if (isAborted()) {
            continue;
          }
          if (result.type === "message-event" && result.msgEvent.topic === args.topic) {
            messages.push(result.msgEvent);
            if (messages.length >= MESSAGE_RANGE_BATCH_SIZE) {
              yield messages;
              messages = [];
            }
          }
        }

        if (!isAborted() && messages.length > 0) {
          yield messages;
        }
      } finally {
        await releaseRange();
      }
    })();

    const handleCallbackError = (err: unknown) => {
      log.warn(`Message range subscription failed: ${String(err)}`);
      void activeRange.cancel();
    };
    try {
      void Promise.resolve(args.onNewRangeIterator(rangeIterator)).catch(handleCallbackError);
    } catch (err) {
      handleCallbackError(err);
    }

    return () => {
      void activeRange.cancel();
    };
  }

  public setPublishers(_publishers: AdvertiseOptions[]): void {
    // no-op
  }

  public setParameter(_key: string, _value: ParameterValue): void {
    throw new Error("Parameter editing is not supported by this data source");
  }

  public publish(_payload: PublishPayload): void {
    throw new Error("Publishing is not supported by this data source");
  }

  public async callService(): Promise<unknown> {
    throw new Error("Service calls are not supported by this data source");
  }

  // Returning the stored promise directly preserves identity across concurrent callers.
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  public close(): Promise<void> {
    if (this.#closePromise != undefined) {
      return this.#closePromise;
    }

    this.#closePromise = this.isClosed;
    this.#nextState = undefined;
    this.#abort?.abort();
    this.#abort = undefined;
    this.#abortPlaybackIterator();
    void this.#closeImpl().then(this.#resolveIsClosed, this.#rejectIsClosed);
    return this.#closePromise;
  }

  public setGlobalVariables(): void {
    // no-op
  }

  public getMetadata(): ReadonlyArray<Readonly<Metadata>> {
    return this.#metadata;
  }

  /** Request the state to switch to newState */
  #setState(newState: IterablePlayerState) {
    if (this.#closePromise != undefined) {
      return;
    }
    log.debug(`Set next state: ${newState}`);
    this.#nextState = newState;
    this.#wakeSeekCoalescedWait?.();
    this.#abort?.abort();
    this.#abort = undefined;
    this.#tickAbort?.abort();
    this.#tickAbort = undefined;
    if (newState !== "idle" && newState !== "play") {
      this.#pendingPlaybackResults = undefined;
      this.#clearLookaheadBuffer();
      this.#abortPlaybackIterator();
    }
    void this.#runState();
  }

  #abortPlaybackIterator(): void {
    this.#playbackIteratorAbort?.abort();
    this.#playbackIteratorAbort = undefined;
  }

  /**
   * Run the requested state while there is a state to run.
   *
   * Ensures that only one state is running at a time.
   * */
  async #runState() {
    if (this.#runningState) {
      return;
    }

    this.#runningState = true;
    try {
      while (this.#nextState) {
        const state = (this.#state = this.#nextState);
        this.#nextState = undefined;

        log.debug(`Start state: ${state}`);

        // If we are going into a state other than play or idle we throw away the playback iterator
        // since we will need to make a new one.
        if (state !== "idle" && state !== "play" && this.#playbackIterator) {
          log.debug("Ending playback iterator because next state is not IDLE or PLAY");
          this.#abortPlaybackIterator();
          await this.#playbackIterator.return?.();
          await this.#bufferImpl.stopProducer();
          this.#playbackIterator = undefined;
          this.#playbackIteratorTopics = undefined;
        }

        switch (state) {
          case "preinit":
            this.#queueEmitState();
            break;
          case "initialize":
            await this.#stateInitialize();
            break;
          case "start-play":
            await this.#stateStartPlay();
            break;
          case "idle":
            await this.#stateIdle();
            break;
          case "seek-backfill":
            // We allow aborting requests when moving on to the next state
            await this.#stateSeekBackfill();
            break;
          case "play":
            await this.#statePlay();
            break;
          case "reset-playback-iterator":
            await this.#stateResetPlaybackIterator();
        }

        log.debug(`Done state ${state}`);
      }
    } catch (err) {
      if (this.#closePromise != undefined) {
        return;
      }
      log.error(err);
      this.#setError((err as Error).message, err);
      this.#queueEmitState();
    } finally {
      this.#runningState = false;
      if (this.#nextState != undefined) {
        void this.#runState();
      }
    }
  }

  #setError(message: string, error?: Error): void {
    this.#hasError = true;
    this.#problemManager.addProblem("global-error", {
      severity: "error",
      message,
      error,
    });
    this.#isPlaying = false;
  }

  // Initialize the source and player members
  async #stateInitialize(): Promise<void> {
    // emit state indicating start of initialization
    this.#queueEmitState();

    try {
      const initResult = await this.#bufferedSource.initialize();
      if (this.#closePromise != undefined) {
        return;
      }
      const {
        start,
        end,
        topics,
        profile,
        topicStats,
        problems,
        metadata,
        publishersByTopic,
        datatypes,
        name,
        hasCompressedVideoTopic,
      } = initResult;

      // Prior to initialization, the seekTarget may have been set to an out-of-bounds value
      // This brings the value in bounds
      if (this.#seekTarget) {
        this.#seekTarget = clampTime(this.#seekTarget, start, end);
        if (this.#acceptedSeek) {
          this.#acceptedSeek = { ...this.#acceptedSeek, target: this.#seekTarget };
        }
      }

      this.#metadata = metadata ?? [];

      // This freezing has to be done here, in the main thread.
      // If it is done inside the web worker, it will be serialized and deserialized
      // and will lose the frozen attributes.
      freezeMetadata(this.#metadata);

      this.#profile = profile;
      this.#start = start;
      this.#currentTime = this.#seekTarget ?? start;
      this.#end = end;
      this.#publishedTopics = publishersByTopic;
      this.#providerDatatypes = datatypes;
      this.#name = name ?? this.#name;

      // Studio does not like duplicate topics or topics with different datatypes
      // Check for duplicates or for mismatched datatypes
      const uniqueTopics = new Map<string, Topic>();
      for (const topic of topics) {
        const existingTopic = uniqueTopics.get(topic.name);
        if (existingTopic) {
          problems.push({
            severity: "warn",
            message: `Inconsistent datatype for topic: ${topic.name}`,
            tip: `Topic ${topic.name} has messages with multiple datatypes: ${existingTopic.schemaName}, ${topic.schemaName}. This may result in errors during visualization.`,
          });
          continue;
        }

        uniqueTopics.set(topic.name, topic);
      }

      this.#providerTopics = Array.from(uniqueTopics.values());
      this.#hasCompressedVideoTopic = hasCompressedVideoTopic;
      this.#providerTopicStats = topicStats;

      let idx = 0;
      for (const problem of problems) {
        this.#problemManager.addProblem(`init-problem-${idx}`, problem);
        idx += 1;
      }

      if (this.#enablePreload) {
        // --- setup block loader which loads messages for _full_ subscriptions in the "background"
        try {
          let blockLoaderSource: IDeserializedIterableSource;
          if (this.#iterableSource.sourceType === "deserialized") {
            // Wrap the source with DeserializedSourceWrapper to support field slicing
            blockLoaderSource = new DeserializedSourceWrapper(this.#iterableSource);
          } else {
            blockLoaderSource = new DeserializingIterableSource(this.#iterableSource);
            // We must not call initialize() here, as the #iterableSource was already initialized above.
            blockLoaderSource.initializeDeserializers?.(initResult);
          }

          this.#blockLoader = new BlockLoader({
            cacheSizeBytes: getDefaultBlockLoaderCacheSizeBytes(),
            source: blockLoaderSource,
            start: this.#start,
            end: this.#end,
            maxBlocks: MAX_BLOCKS,
            minBlockDurationNs: MIN_MEM_CACHE_BLOCK_SIZE_NS,
            problemManager: this.#problemManager,
          });
        } catch (err) {
          log.error(err);

          const startStr = toRFC3339String(this.#start);
          const endStr = toRFC3339String(this.#end);

          this.#problemManager.addProblem("block-loader", {
            severity: "warn",
            message: "Failed to initialize message preloading",
            tip: `The start (${startStr}) and end (${endStr}) of your data is too far apart.`,
            error: err,
          });
        }
      }

      if (this.#iterableSource.sourceType === "deserialized") {
        this.#messageRangeSource = new DeserializedSourceWrapper(this.#iterableSource);
      } else {
        const messageRangeSource = new DeserializingIterableSource(this.#iterableSource);
        // Do not call initialize(); the underlying source was initialized via #bufferedSource above.
        messageRangeSource.initializeDeserializers(initResult);
        this.#messageRangeSource = messageRangeSource;
      }

      this.#presence = PlayerPresence.PRESENT;
      this.#notifyPausedModes(this.#isPlaying ? "playing" : "paused");
    } catch (error) {
      if (this.#closePromise != undefined) {
        return;
      }
      this.#setError(`Error initializing: ${error.message}`, error);
    }
    this.#queueEmitState();

    if (!this.#hasError && this.#start) {
      // Wait a bit until panels have had the chance to subscribe to topics before we start
      // playback.
      await delay(START_DELAY_MS);
      // close() can run while the delay is pending.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (this.#closePromise != undefined) {
        return;
      }

      this.#blockLoader?.setTopics(this.#preloadTopics);

      // Block loadings is constantly running and tries to keep the preloaded messages in memory
      this.#blockLoadingProcess = this.#startBlockLoading().catch((err: unknown) => {
        this.#setError((err as Error).message, err as Error);
      });

      this.#setState("start-play");
    }
  }

  // in general, getStreams req will not return not in target time`s topic, (like map, map only in first frame)
  // so we need need full param to notify the backend help us find last message in target time`s topic
  async #resetPlaybackIterator(
    fetchCompleteTopicState?: "complete" | "incremental",
    opt?: {
      startOverride?: Time;
      preserveLookahead?: boolean;
      skipMacrotaskYield?: boolean;
    },
  ) {
    if (!this.#currentTime) {
      throw new Error("Invariant: Tried to reset playback iterator with no current time.");
    }

    if (!this.#start) {
      throw new Error("Invariant: Tried to reset playback iterator with no start time.");
    }

    // When resetting the iterator to the start of the source, we must not add 1 ns otherwise we
    // might skip messages whose timestamp is equal to the source start time.
    const next =
      opt?.startOverride ??
      (compare(this.#currentTime, this.#start) === 0
        ? this.#start
        : add(this.#currentTime, { sec: 0, nsec: 1 }));
    const startLocalSeekGen = this.#localSeekGeneration;

    log.debug("Ending previous iterator");
    this.#pendingPlaybackResults = undefined;
    if (opt?.preserveLookahead !== true) {
      this.#clearLookaheadBuffer();
    }
    this.#lastStamp = undefined;
    this.#abortPlaybackIterator();
    await this.#playbackIterator?.return?.();

    // set the playIterator to the seek time
    await this.#bufferImpl.stopProducer();

    if (
      this.#localSeekGeneration !== startLocalSeekGen ||
      this.#closePromise != undefined ||
      this.#nextState != undefined
    ) {
      // Clear any pre-seeded lookahead owned by this interrupted reposition so pause()/close()
      // never leaks stale lookahead queue or watermark state.
      if (opt?.preserveLookahead === true && this.#localSeekGeneration === startLocalSeekGen) {
        this.#clearLookaheadBuffer();
      }
      return;
    }

    log.debug("Initializing forward iterator from", next);
    const playbackIteratorAbort = new AbortController();
    this.#playbackIteratorAbort = playbackIteratorAbort;
    this.#playbackIteratorTopics = this.#allTopics;
    this.#lastBackfillTopics = this.#allTopics;
    this.#playbackIterator = this.#bufferedSource.messageIterator({
      topics: this.#playbackIteratorTopics,
      start: next,
      consumptionType: "partial",
      fetchCompleteTopicState,
      abortSignal: playbackIteratorAbort.signal,
    });
    this.#iteratorNeedsReposition = false;

    if (opt?.skipMacrotaskYield === true) {
      return;
    }

    // Yield to the macrotask queue so that all pending microtasks from the new
    // producer's initial cache population in CachingIterableSource settle before
    // we return. Without this, the async generator chain (BufferedIterableSource →
    // CachingIterableSource → source) may still have pending microtasks that emit
    // "loadedRangesChange" events. If those fire after #stateIdle registers its
    // rangeChangeHandler, they cause unexpected state emissions.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  async #stateResetPlaybackIterator() {
    if (!this.#currentTime) {
      throw new Error("Invariant: Tried to reset playback iterator with no current time.");
    }

    if (!this.#start) {
      throw new Error("Invariant: Tried to reset playback iterator with no start time.");
    }

    if (this.#syncBridge != undefined) {
      this.#syncEpoch = this.#syncBridge.onDiscontinuity(
        "reset-iterator",
        toNanoSec(this.#currentTime),
      );
    }
    await this.#resetPlaybackIterator("complete");
    // Only transition if no external action has set a nextState during resetPlaybackIterator.
    if (!this.#nextState) {
      this.#setState(this.#isPlaying ? "play" : "idle");
    }
  }

  // Load the opening snapshot at the recording start unless the caller requested a seek.
  // Moving ahead here could put the forward iterator past the first video keyframe.
  async #stateStartPlay() {
    if (!this.#start || !this.#end) {
      throw new Error("Invariant: start and end must be set");
    }
    this.#seekTarget ??= this.#start;
    this.#setState("seek-backfill");
  }

  // Process a seek request. The seek is performed by requesting a getBackfillMessages from the source.
  // This provides the last message on all subscribed topics.
  async #stateSeekBackfill() {
    if (!this.#start || !this.#end) {
      throw new Error("invariant: stateSeekBackfill prior to initialization");
    }

    if (!this.#seekTarget) {
      return;
    }

    // Ensure the seek time is always within the data source bounds
    const startTime = this.#start;
    const targetTime = clampTime(this.#seekTarget, startTime, this.#end);
    const targetTimeNs = toNanoSec(targetTime);

    this.#localSeekGeneration++;
    this.#pendingPlaybackResults = undefined;
    this.#clearLookaheadBuffer();
    this.#presentationCommitId = undefined;

    if (this.#tryInstantLocalSeek(targetTime) || this.#tryWarmForwardStep(targetTime)) {
      if (!this.#nextState) {
        this.#setState(this.#isPlaying ? "play" : "idle");
      }
      return;
    }

    if (this.#syncBridge != undefined) {
      this.#syncEpoch = this.#syncBridge.onDiscontinuity("seek", targetTimeNs);
    }

    // If the backfill does not complete within 100 milliseconds, we emit with no messages to
    // indicate buffering. This provides feedback to the user that we've acknowledged their seek
    // request but haven't loaded the data.
    //
    // Note: we explicitly avoid setting _lastSeekEmitTime so panels do not reset visualizations
    const seekAckTimeout = setTimeout(() => {
      this.#presence = PlayerPresence.BUFFERING;
      this.#messages = [];
      this.#currentTime = targetTime;
      this.#currentTimeFromUnsettledSeekAck = true;
      this.#queueEmitState();
    }, 100);

    try {
      this.#abort = new AbortController();
      const abortSignal = this.#abort.signal;
      const readSnapshot = async (signal: AbortSignal) =>
        await this.#bufferedSource.getBackfillMessages({
          topics: this.#allTopics,
          time: targetTime,
          abortSignal: signal,
        });
      const snapshot =
        this.#syncBridge?.isActive() === true
          ? await readWithSeekTimeout(readSnapshot, abortSignal, SYNC_SEEK_SNAPSHOT_TIMEOUT_MS)
          : await readSnapshot(abortSignal);
      clearTimeout(seekAckTimeout);
      const seekAborted = () => abortSignal.aborted;
      if (this.#nextState || seekAborted() || snapshot === "cancelled") {
        return;
      }

      // A stalled snapshot also holds all seek locks. Recover video from the
      // lookback and request complete topic state on the first forward read.
      const snapshotTimedOut = snapshot === "timeout";
      let needsCompleteState = snapshotTimedOut;
      if (snapshotTimedOut) {
        this.#problemManager.addProblem("seek-snapshot-timeout", {
          severity: "warn",
          message: "Seek snapshot timed out. Seek again to retry missing topics.",
        });
      } else {
        this.#problemManager.removeProblem("seek-snapshot-timeout");
      }
      const messages = snapshotTimedOut ? [] : snapshot;
      this.#messages = messages;
      this.#currentTime = targetTime;
      this.#currentTimeFromUnsettledSeekAck = false;
      this.#lastSeekEmitTime = Date.now();
      this.#presence = PlayerPresence.PRESENT;
      if (snapshotTimedOut) {
        this.#latestNonVideoValidAtTime = undefined;
      } else {
        this.#recordNonVideoSnapshot(
          targetTime,
          messages,
          this.#syncBridge?.getManagedVideoTopics() ?? new Set(),
        );
      }

      if (this.#seekStartTime != undefined) {
        this.#metricsCollector.recordSeekLatency(Date.now() - this.#seekStartTime, {
          topicCount: this.#allTopics.size,
          messageCount: messages.length,
        });
        this.#seekStartTime = undefined;
      }

      if (this.#syncBridge != undefined) {
        const managedTopics = this.#syncBridge.getManagedVideoTopics();
        const videoBackfill =
          managedTopics.size > 0
            ? (messages.filter((msg) =>
                managedTopics.has(msg.topic),
              ) as MessageEvent<CompressedVideo>[])
            : [];
        this.#syncBridge.onSeekBackfill(this.#syncEpoch, targetTimeNs, videoBackfill);
      }

      this.#queueEmitState();

      // Give cold lookbacks first access to the source, but never block forward
      // prefetch for longer than one attempt, even across consecutive windows.
      const isPaused = () => !this.#isPlaying;
      // A forward iterator cannot recover one-off messages before the seek. Retry only
      // unmanaged topics while video lookback runs, before any newer messages can arrive.
      const missing = snapshotTimedOut ? new Map(this.#allTopics) : undefined;
      if (missing) {
        for (const topic of this.#syncBridge?.getManagedVideoTopics() ?? []) {
          missing.delete(topic);
        }
      }
      // Passing a subscription subset to the buffered source would reset the full topic cache.
      const rangeSource = this.#messageRangeSource;
      if (missing && missing.size > 0 && rangeSource) {
        const recovered = await readWithSeekTimeout(
          async (signal) =>
            await rangeSource.getBackfillMessages({
              topics: missing,
              time: targetTime,
              abortSignal: signal,
            }),
          abortSignal,
          LOOKBACK_RANGE_READ_TIMEOUT_MS,
        ).catch((error: unknown) => {
          log.warn(`Seek snapshot retry failed: ${String(error)}`);
          return undefined;
        });
        if (!seekAborted() && Array.isArray(recovered)) {
          // A complete forward read would deliver the same static messages a second time.
          needsCompleteState = false;
          // Video lookback updates the renderer, not ordinary subscribers to the same topic.
          // Keep same-time seek retry available until a full snapshot succeeds.
          this.#messages = recovered;
          this.#queueEmitState();
        }
      } else if (isPaused() && this.#syncBridge?.isActive() === true) {
        await Promise.resolve();
        await Promise.resolve();
        if (this.#activeCoalescedRangeCount > 0 && isPaused() && !seekAborted()) {
          await new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              this.#wakeSeekCoalescedWait = undefined;
              abortSignal.removeEventListener("abort", finish);
              resolve();
            };
            const timer = setTimeout(finish, LOOKBACK_RANGE_READ_TIMEOUT_MS);
            this.#wakeSeekCoalescedWait = finish;
            abortSignal.addEventListener("abort", finish, { once: true });
          });
        }
      }
      if (seekAborted()) {
        return;
      }

      const aheadStart =
        compare(targetTime, this.#end) < 0 ? add(targetTime, { sec: 0, nsec: 1 }) : targetTime;
      const aheadEnd = clampTime(
        add(targetTime, PAUSED_AHEAD_WARM_CHECK_TIME),
        startTime,
        this.#end,
      );
      const isAheadNeighborhoodCached =
        this.#allTopics.size === 0 ||
        compare(targetTime, this.#end) >= 0 ||
        this.#bufferImpl.readCachedRange({
          topics: new Set(this.#allTopics.keys()),
          start: aheadStart,
          end: aheadEnd,
        }).complete;
      const skipPausedIteratorRestart =
        !this.#isPlaying &&
        this.#hasCompletedInitialBackfill &&
        this.#lastBackfillTopics === this.#allTopics &&
        isAheadNeighborhoodCached;
      this.#hasCompletedInitialBackfill = true;
      this.#lastBackfillTopics = this.#allTopics;

      if (skipPausedIteratorRestart) {
        // Neighborhood ahead is already warm in main-thread RAM; avoid redundant iterator churn
        // while paused. #statePlay repositions inline once playback resumes.
        this.#iteratorNeedsReposition = true;
        this.#pendingCompleteTopicState = needsCompleteState;
      } else {
        this.#pendingCompleteTopicState = false;
        await this.#resetPlaybackIterator(needsCompleteState ? "complete" : undefined);
      }
      // Only transition to idle/play if no external action (e.g. setSubscriptions,
      // seekPlayback) has set a nextState during resetPlaybackIterator's async work.
      // The await above yields control, so #nextState may have been set externally.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition, @typescript-eslint/strict-boolean-expressions
      if (!this.#nextState) {
        this.#setState(this.#isPlaying ? "play" : "idle");
      }
    } catch (err) {
      if (this.#nextState && err.name === "AbortError") {
        log.debug("Aborted backfill");
      } else {
        throw err;
      }
    } finally {
      // Unless the next state is a seek backfill, we clear the seek target since we have finished seeking
      if (this.#nextState !== "seek-backfill") {
        this.#seekTarget = undefined;
      }
      clearTimeout(seekAckTimeout);
      this.#abort = undefined;
    }
  }

  /** Emit the player state to the registered listener */
  async #emitStateImpl() {
    if (this.#closePromise != undefined || !this.#listener) {
      return;
    }

    if (this.#hasError) {
      await this.#listener({
        name: this.#name,
        presence: PlayerPresence.ERROR,
        progress: {},
        capabilities: this.#capabilities,
        profile: this.#profile,
        playerId: this.#id,
        activeData: undefined,
        problems: this.#problemManager.problems(),
        urlState: this.#getUrlState(),
      });
      return;
    }

    const messages = this.#messages;
    const presentationCommitId = this.#presentationCommitId;

    // After we emit the messages we clear the outgoing message array so we do not emit the messages again
    // Use a stable EMPTY_ARRAY so we don't keep emitting a new messages reference as if messages have changed
    this.#messages = EMPTY_ARRAY;
    this.#presentationCommitId = undefined;

    let activeData: PlayerStateActiveData | undefined;
    if (this.#start && this.#end && this.#currentTime) {
      activeData = {
        messages,
        totalBytesReceived: this.#receivedBytes,
        currentTime: this.#currentTime,
        startTime: this.#start,
        endTime: this.#end,
        isPlaying: this.#isPlaying,
        repeatEnabled: this.#repeatEnabled,
        speed: this.#speed,
        lastSeekTime: this.#lastSeekEmitTime,
        acceptedSeek:
          this.#acceptedSeek && this.#seekStartTime != undefined
            ? { ...this.#acceptedSeek, backfillPending: true }
            : this.#acceptedSeek,
        presentationCommitId,
        topics: this.#providerTopics,
        hasCompressedVideoTopic: this.#hasCompressedVideoTopic,
        topicStats: this.#providerTopicStats,
        datatypes: this.#providerDatatypes,
        publishedTopics: this.#publishedTopics,
      };
    }

    const data: PlayerState = {
      name: this.#name,
      presence: this.#presence,
      progress: this.#progress,
      capabilities: this.#capabilities,
      profile: this.#profile,
      playerId: this.#id,
      problems: this.#problemManager.problems(),
      activeData,
      urlState: this.#getUrlState(),
    };

    await this.#listener(data);
  }

  /**
   * Run one tick loop by reading from the message iterator a "tick" worth of messages.
   * */
  async #tick(): Promise<void> {
    if (!this.#isPlaying) {
      return;
    }
    if (!this.#start || !this.#end) {
      throw new Error("Invariant: start & end should be set before tick()");
    }

    if (this.#syncBridge?.isActive() === true) {
      await this.#tickSynchronized(this.#syncBridge);
      return;
    }

    // If sync pipeline just deactivated while lookahead messages were buffered, fold them back
    // into pendingPlaybackResults so zero messages are lost on live feature-flag toggle.
    if (this.#lookaheadQueue.size() > 0) {
      const preserved: IteratorResult[] = [];
      for (const msgEvent of this.#lookaheadQueue) {
        preserved.push({
          type: "message-event",
          msgEvent,
        });
      }
      const existing = this.#pendingPlaybackResults;
      if (existing != undefined) {
        preserved.push(...existing.results.slice(existing.index));
      }
      this.#pendingPlaybackResults = { results: preserved, index: 0 };
      this.#clearLookaheadBuffer();
    }

    const tickLocalSeekGen = this.#localSeekGeneration;
    // compute how long of a time range we want to read by taking into account
    // the time since our last read and how fast we're currently playing back
    const tickTime = performance.now();
    const durationMillis =
      this.#lastTickMillis != undefined && this.#lastTickMillis !== 0
        ? tickTime - this.#lastTickMillis
        : 20;
    this.#lastTickMillis = tickTime;

    // Read at most 300ms worth of messages, otherwise things can get out of control if rendering
    // is very slow. Also, smooth over the range that we request, so that a single slow frame won't
    // cause the next frame to also be unnecessarily slow by increasing the frame size.
    let rangeMillis = Math.min(durationMillis * this.#speed, 300);
    if (this.#lastRangeMillis != undefined) {
      rangeMillis = this.#lastRangeMillis * 0.9 + rangeMillis * 0.1;
    }
    this.#lastRangeMillis = rangeMillis;

    if (!this.#currentTime) {
      throw new Error("Invariant: Tried to play with no current time.");
    }

    // The end time when we want to stop reading messages and emit state for the tick
    // The end time is inclusive.
    const targetTime = add(this.#currentTime, fromMillis(rangeMillis));
    const end: Time = clampTime(targetTime, this.#start, this.#untilTime ?? this.#end);

    const msgEvents: MessageEvent[] = [];
    const pendingResults = this.#pendingPlaybackResults?.results ?? [];
    let pendingIndex = this.#pendingPlaybackResults?.index ?? 0;
    this.#pendingPlaybackResults = undefined;
    let nextResult: Readonly<IteratorResult> | undefined;

    let stallStartTime: number | undefined;
    const tickTimeout = setTimeout(() => {
      if (!this.#isPlaybackTickCurrent() || this.#localSeekGeneration !== tickLocalSeekGen) {
        return;
      }
      this.#presence = PlayerPresence.BUFFERING;
      stallStartTime = Date.now();
      this.#queueEmitState();
    }, 500);

    try {
      // Read from the iterator through the end of the tick time
      for (;;) {
        // Replay an interrupted tick before using the source's watermark or reading more data.
        if (pendingIndex === pendingResults.length && this.#lastStamp != undefined) {
          if (compare(this.#lastStamp, end) >= 0) {
            break;
          }
          this.#lastStamp = undefined;
        }
        if (!this.#playbackIterator) {
          throw new Error("Invariant. this._playbackIterator is undefined.");
        }

        const fromPending = pendingIndex < pendingResults.length;
        const result = fromPending
          ? { done: false as const, value: pendingResults[pendingIndex++]! }
          : await this.#playbackIterator.next();
        if (result.done === true) {
          break;
        }
        const iterResult = result.value;
        if (!this.#isPlaybackTickCurrent()) {
          if (fromPending) {
            pendingIndex--;
          } else {
            nextResult = iterResult;
          }
          break;
        }

        if (iterResult.type === "problem") {
          this.#problemManager.addProblem(`connid-${iterResult.connectionId}`, iterResult.problem);
          continue;
        }

        if (iterResult.type === "stamp" && compare(iterResult.stamp, end) >= 0) {
          this.#lastStamp = iterResult.stamp;
          break;
        }

        if (iterResult.type === "message-event") {
          // The message is past the tick end time, we need to save it for next tick
          if (compare(iterResult.msgEvent.receiveTime, end) > 0) {
            if (fromPending) {
              pendingIndex--;
            } else {
              nextResult = iterResult;
            }
            break;
          }

          msgEvents.push(iterResult.msgEvent);
        }
      }
    } finally {
      clearTimeout(tickTimeout);
      if (stallStartTime != undefined) {
        this.#metricsCollector.recordStallDuration(Date.now() - stallStartTime);
      }
    }

    // Set the presence back to PRESENT since we are no longer buffering
    this.#presence = PlayerPresence.PRESENT;

    const remainingResults =
      nextResult != undefined
        ? { results: [nextResult], index: 0 }
        : pendingIndex < pendingResults.length
          ? { results: pendingResults, index: pendingIndex }
          : undefined;

    // A pending UI/progress update can start another render as the previous promise settles.
    // Wait for that render too so this batch is emitted immediately, while playback is still current.
    while (this.#isPlaybackTickCurrent() && this.#queueEmitState.currentPromise != undefined) {
      await this.#queueEmitState.currentPromise;
    }
    if (!this.#isPlaybackTickCurrent() || this.#localSeekGeneration !== tickLocalSeekGen) {
      if (
        this.#localSeekGeneration === tickLocalSeekGen &&
        this.#closePromise == undefined &&
        !this.#hasError &&
        (this.#nextState == undefined || this.#nextState === "idle" || this.#nextState === "play")
      ) {
        // Pausing retains the iterator. Preserve every consumed message so H264 reference frames
        // reach all panels in order on resume, without emitting a nonempty stopped tick.
        this.#pendingPlaybackResults = {
          results: [
            ...msgEvents.map((msgEvent): IteratorResult => ({ type: "message-event", msgEvent })),
            ...(remainingResults?.results.slice(remainingResults.index) ?? []),
          ],
          index: 0,
        };
      }
      return;
    }

    this.#pendingPlaybackResults = remainingResults;
    this.#currentTime = end;
    this.#messages = msgEvents;
    this.#advanceNonVideoSnapshot(
      end,
      msgEvents,
      this.#syncBridge?.getManagedVideoTopics() ?? new Set(),
    );
    this.#queueEmitState();

    // This tick has reached the end of the untilTime so we go back to pause
    if (this.#untilTime && compare(this.#currentTime, this.#untilTime) >= 0) {
      this.pausePlayback();
    }
  }

  #clearLookaheadBuffer(): void {
    this.#lookaheadQueue.clear();
    this.#lookaheadBytes = 0;
    this.#sourceWatermarkNs = undefined;
    this.#sourceExhausted = false;
  }

  /**
   * Synchronously top up the synchronized lookahead queue and feed video chunks to syncBridge
   * up to `currentTime + lookaheadCfg.maxWallAheadMs`, overlapping tick N+1 lookahead ingestion
   * while tick N awaits rAF settlement.
   */
  #topUpSynchronizedLookahead(syncBridge: PlaybackSyncBridge): void {
    const isPlayingOrEnteringPlay =
      this.#isPlaying &&
      (this.#nextState == undefined || this.#nextState === "play") &&
      this.#closePromise == undefined &&
      !this.#hasError;
    if (
      !this.#currentTime ||
      !this.#end ||
      this.#playbackIterator == undefined ||
      this.#iteratorNeedsReposition ||
      this.#sourceExhausted ||
      this.#pendingPlaybackResults != undefined ||
      !isPlayingOrEnteringPlay
    ) {
      return;
    }

    const lookaheadCfg = syncBridge.getLookaheadConfig();
    const currentNs = toNanoSec(this.#currentTime);
    const upperBoundNs = toNanoSec(this.#untilTime ?? this.#end);
    const rawHorizonNs =
      currentNs + BigInt(Math.max(1, Math.round(lookaheadCfg.maxWallAheadMs * 1e6)));
    const decodeHorizonNs = rawHorizonNs <= upperBoundNs ? rawHorizonNs : upperBoundNs;
    const decodeHorizonTime = fromNanoSec(decodeHorizonNs);
    const managedTopics = syncBridge.getManagedVideoTopics();

    const batchAll: MessageEvent[] = [];
    const batchVideo: MessageEvent<CompressedVideo>[] = [];
    let batchBytes = 0;
    let batchWatermarkNs = this.#sourceWatermarkNs;
    let batchExhausted = false;
    const updateBatchWatermark = (ns: bigint) => {
      if (batchWatermarkNs == undefined || ns > batchWatermarkNs) {
        batchWatermarkNs = ns;
      }
    };

    while (
      (batchWatermarkNs == undefined || batchWatermarkNs <= decodeHorizonNs) &&
      this.#lookaheadQueue.size() + batchAll.length < lookaheadCfg.maxLookaheadMsgs &&
      this.#lookaheadBytes + batchBytes < lookaheadCfg.maxLookaheadBytes &&
      this.#bufferImpl.hasBufferedResult()
    ) {
      const remainingMsgs =
        lookaheadCfg.maxLookaheadMsgs - (this.#lookaheadQueue.size() + batchAll.length);
      const remainingBytes = lookaheadCfg.maxLookaheadBytes - (this.#lookaheadBytes + batchBytes);
      const batch = this.#bufferImpl.drainBatch(
        decodeHorizonTime,
        Math.min(512, remainingMsgs),
        remainingBytes,
      );
      if (batch.length === 0) {
        updateBatchWatermark(decodeHorizonNs + 1n);
        break;
      }
      for (const iterResult of batch) {
        if (iterResult.type === "problem") {
          this.#problemManager.addProblem(`connid-${iterResult.connectionId}`, iterResult.problem);
          continue;
        }
        if (iterResult.type === "stamp") {
          updateBatchWatermark(toNanoSec(iterResult.stamp));
          this.#lastStamp = iterResult.stamp;
          continue;
        }
        const msgEvent = iterResult.msgEvent;
        updateBatchWatermark(toNanoSec(msgEvent.receiveTime));
        batchAll.push(msgEvent);
        batchBytes += msgEvent.sizeInBytes;
        if (managedTopics.has(msgEvent.topic)) {
          batchVideo.push(msgEvent as MessageEvent<CompressedVideo>);
        }
      }
    }

    if (this.#bufferImpl.isProducerDone() && !this.#bufferImpl.hasBufferedResult()) {
      batchExhausted = true;
      updateBatchWatermark(toNanoSec(this.#end));
    }

    if (batchAll.length === 0 && !batchExhausted) {
      return;
    }

    if (batchExhausted) {
      this.#sourceExhausted = true;
    }
    if (
      batchWatermarkNs != undefined &&
      (this.#sourceWatermarkNs == undefined || batchWatermarkNs > this.#sourceWatermarkNs)
    ) {
      this.#sourceWatermarkNs = batchWatermarkNs;
    }
    syncBridge.pushLookaheadMessages({
      epoch: this.#syncEpoch,
      videoMessages: batchVideo,
      sourceWatermarkNs: this.#sourceWatermarkNs ?? currentNs,
      sourceExhausted: this.#sourceExhausted,
    });
    if (batchAll.length > 0) {
      this.#lookaheadQueue.pushMany(batchAll);
      this.#lookaheadBytes += batchBytes;
    }
  }

  /**
   * Synchronized multi-camera lookahead tick:
   * - Phase 1 (blocking strictly <= T_next): guarantees all messages needed for the current tick.
   * - Phase 2 (opportunistic non-blocking (T_next..T_decode]): drains only already-buffered results
   *   via BufferedIterableSource.hasBufferedResult() (never awaiting network past T_next), plus
   *   opportunistic dataAvailable top-up while awaiting preparePresentation.
   * - Awaits SyncPresentationCoordinator.preparePresentation() BEFORE advancing #currentTime and
   *   emitting PlayerState so playhead, non-video panels, and all video panels commit atomically.
   */
  async #tickSynchronized(syncBridge: PlaybackSyncBridge): Promise<void> {
    if (!this.#start || !this.#end || !this.#currentTime) {
      throw new Error(
        "Invariant: start, end & currentTime should be set before tickSynchronized()",
      );
    }

    const lookaheadCfg = syncBridge.getLookaheadConfig();
    const tickStartMs = performance.now();
    const elapsedWallMs =
      this.#lastTickMillis != undefined && this.#lastTickMillis !== 0
        ? tickStartMs - this.#lastTickMillis
        : Math.max(16, lookaheadCfg.targetCommitIntervalMs);

    const fromTimeNs = toNanoSec(this.#currentTime);
    const upperBound = this.#untilTime ?? this.#end;
    const upperBoundNs = toNanoSec(upperBound);
    // Snap strictly to the coordinator's planned target schedule [T_1 .. T_K] so wall-clock jitter
    // never lands on an intermediate P-frame whose output was discarded in the worker.
    const plannedEndNs = syncBridge.planNextTarget({
      fromTimeNs,
      untilTimeNs: upperBoundNs,
      elapsedWallMs,
      targetSpeed: this.#speed,
    });
    const end: Time = clampTime(fromNanoSec(plannedEndNs), this.#start, upperBound);
    const endNs = toNanoSec(end);
    const decodeHorizonNs = (() => {
      const raw = endNs + BigInt(Math.max(1, Math.round(lookaheadCfg.maxWallAheadMs * 1e6)));
      return raw <= upperBoundNs ? raw : upperBoundNs;
    })();

    const tickIterator = this.#playbackIterator;
    const tickEpoch = this.#syncEpoch;
    const tickLocalSeekGen = this.#localSeekGeneration;
    const managedTopics = syncBridge.getManagedVideoTopics();

    const canPreserveForResume = (): boolean =>
      this.#closePromise == undefined &&
      !this.#hasError &&
      this.#playbackIterator === tickIterator &&
      this.#syncEpoch === tickEpoch &&
      this.#localSeekGeneration === tickLocalSeekGen &&
      (this.#nextState == undefined || this.#nextState === "idle" || this.#nextState === "play");

    const isStillSameTick = (): boolean =>
      this.#isPlaybackTickCurrent() &&
      this.#playbackIterator === tickIterator &&
      this.#syncEpoch === tickEpoch &&
      this.#localSeekGeneration === tickLocalSeekGen;

    // Drain any pre-buffered lookahead messages with receiveTime <= end (already pushed to syncBridge).
    const lookaheadMsgEvents: MessageEvent[] = [];
    while (this.#lookaheadQueue.size() > 0) {
      const front = this.#lookaheadQueue.peek()!;
      if (compare(front.receiveTime, end) > 0) {
        break;
      }
      this.#lookaheadQueue.shift();
      lookaheadMsgEvents.push(front);
      this.#lookaheadBytes = Math.max(0, this.#lookaheadBytes - front.sizeInBytes);
    }

    const freshPhase1MsgEvents: MessageEvent[] = [];
    let freshPhase1Overhang: MessageEvent | undefined;
    let abortedPhase1Result: Readonly<IteratorResult> | undefined;
    const newlyReadVideoMsgs: MessageEvent<CompressedVideo>[] = [];

    const pendingResults = this.#pendingPlaybackResults?.results ?? [];
    let pendingIndex = this.#pendingPlaybackResults?.index ?? 0;
    this.#pendingPlaybackResults = undefined;

    let phase1WatermarkNs = this.#sourceWatermarkNs;
    const updatePhase1Watermark = (ns: bigint) => {
      if (phase1WatermarkNs == undefined || ns > phase1WatermarkNs) {
        phase1WatermarkNs = ns;
      }
    };

    const commitWatermark = (ns: bigint | undefined) => {
      if (
        ns != undefined &&
        (this.#sourceWatermarkNs == undefined || ns > this.#sourceWatermarkNs)
      ) {
        this.#sourceWatermarkNs = ns;
      }
    };

    const prependPendingResults = (items: readonly Readonly<IteratorResult>[]) => {
      if (items.length === 0) {
        return;
      }
      const existing = this.#pendingPlaybackResults;
      const tail = existing != undefined ? existing.results.slice(existing.index) : [];
      this.#pendingPlaybackResults = {
        results: [...items, ...tail],
        index: 0,
      };
    };

    // Phase 1: Blocking read strictly <= end (if lookahead doesn't already cover `end`).
    let stallStartTime: number | undefined;
    const tickTimeout = setTimeout(() => {
      if (!isStillSameTick()) {
        return;
      }
      this.#presence = PlayerPresence.BUFFERING;
      stallStartTime = Date.now();
      this.#queueEmitState();
    }, 500);

    let phase1Exhausted = false;
    try {
      while (
        isStillSameTick() &&
        this.#lookaheadQueue.size() === 0 &&
        (pendingIndex < pendingResults.length ||
          (!this.#sourceExhausted &&
            (phase1WatermarkNs == undefined || phase1WatermarkNs <= endNs)))
      ) {
        if (pendingIndex === pendingResults.length && this.#lastStamp != undefined) {
          updatePhase1Watermark(toNanoSec(this.#lastStamp));
          if (compare(this.#lastStamp, end) >= 0) {
            break;
          }
          this.#lastStamp = undefined;
        }
        if (tickIterator == undefined) {
          throw new Error("Invariant. this.#playbackIterator is undefined.");
        }

        const fromPending = pendingIndex < pendingResults.length;
        if (!fromPending && this.#bufferImpl.hasBufferedResult()) {
          // Fast synchronous batch drain when BufferedIterableSource already has cached messages <= end.
          const batch = this.#bufferImpl.drainBatch(end, 512);
          if (batch.length > 0) {
            let hitStampEnd = false;
            for (const iterResult of batch) {
              if (iterResult.type === "problem") {
                this.#problemManager.addProblem(
                  `connid-${iterResult.connectionId}`,
                  iterResult.problem,
                );
                continue;
              }
              if (iterResult.type === "stamp") {
                const stampNs = toNanoSec(iterResult.stamp);
                updatePhase1Watermark(stampNs);
                if (compare(iterResult.stamp, end) >= 0) {
                  this.#lastStamp = iterResult.stamp;
                  hitStampEnd = true;
                  break;
                }
                continue;
              }
              const msgEvent = iterResult.msgEvent;
              updatePhase1Watermark(toNanoSec(msgEvent.receiveTime));
              if (managedTopics.has(msgEvent.topic)) {
                newlyReadVideoMsgs.push(msgEvent as MessageEvent<CompressedVideo>);
              }
              freshPhase1MsgEvents.push(msgEvent);
            }
            if (hitStampEnd) {
              break;
            }
            continue;
          }
        }

        const result = fromPending
          ? { done: false as const, value: pendingResults[pendingIndex++]! }
          : await tickIterator.next();

        if (result.done === true) {
          if (isStillSameTick()) {
            phase1Exhausted = true;
            updatePhase1Watermark(toNanoSec(this.#end));
          }
          break;
        }

        const iterResult = result.value;
        if (!isStillSameTick()) {
          if (fromPending) {
            pendingIndex--;
          } else {
            abortedPhase1Result = iterResult;
          }
          break;
        }

        if (iterResult.type === "problem") {
          this.#problemManager.addProblem(`connid-${iterResult.connectionId}`, iterResult.problem);
          continue;
        }

        if (iterResult.type === "stamp") {
          const stampNs = toNanoSec(iterResult.stamp);
          updatePhase1Watermark(stampNs);
          if (compare(iterResult.stamp, end) >= 0) {
            this.#lastStamp = iterResult.stamp;
            break;
          }
          continue;
        }

        const msgEvent = iterResult.msgEvent;
        updatePhase1Watermark(toNanoSec(msgEvent.receiveTime));
        if (managedTopics.has(msgEvent.topic)) {
          newlyReadVideoMsgs.push(msgEvent as MessageEvent<CompressedVideo>);
        }
        if (compare(msgEvent.receiveTime, end) > 0) {
          freshPhase1Overhang = msgEvent;
          break;
        }
        freshPhase1MsgEvents.push(msgEvent);
      }
    } finally {
      clearTimeout(tickTimeout);
      if (stallStartTime != undefined) {
        this.#metricsCollector.recordStallDuration(Date.now() - stallStartTime);
      }
    }

    const remainingPending =
      pendingIndex < pendingResults.length ? pendingResults.slice(pendingIndex) : [];

    // If aborted during Phase 1 before pushing to syncBridge, keep #lookaheadQueue strictly for
    // already-pushed messages and route unpushed Phase-1 reads back into #pendingPlaybackResults!
    if (!isStillSameTick()) {
      if (canPreserveForResume()) {
        if (lookaheadMsgEvents.length > 0) {
          for (const msg of lookaheadMsgEvents) {
            this.#lookaheadBytes += msg.sizeInBytes;
          }
          this.#lookaheadQueue.unshiftMany(lookaheadMsgEvents);
        }
        const unpushed: IteratorResult[] = [
          ...freshPhase1MsgEvents.map((msgEvent): IteratorResult => ({
            type: "message-event",
            msgEvent,
          })),
          ...(freshPhase1Overhang != undefined
            ? [{ type: "message-event" as const, msgEvent: freshPhase1Overhang }]
            : []),
          ...(abortedPhase1Result != undefined ? [abortedPhase1Result] : []),
          ...remainingPending,
        ];
        prependPendingResults(unpushed);
      }
      return;
    }

    if (remainingPending.length > 0) {
      prependPendingResults(remainingPending);
    }

    // Push Phase 1 newly-read video messages to syncBridge BEFORE placing overhang in #lookaheadQueue.
    // Commit #sourceWatermarkNs / #sourceExhausted ONLY once pushLookaheadMessages is guaranteed.
    if (
      phase1Exhausted ||
      (this.#bufferImpl.isProducerDone() &&
        !this.#bufferImpl.hasBufferedResult() &&
        remainingPending.length === 0)
    ) {
      this.#sourceExhausted = true;
      updatePhase1Watermark(toNanoSec(this.#end));
    }
    commitWatermark(phase1WatermarkNs);
    syncBridge.pushLookaheadMessages({
      epoch: tickEpoch,
      videoMessages: newlyReadVideoMsgs,
      sourceWatermarkNs: this.#sourceWatermarkNs ?? endNs,
      sourceExhausted: this.#sourceExhausted,
    });
    if (freshPhase1Overhang != undefined) {
      this.#lookaheadQueue.push(freshPhase1Overhang);
      this.#lookaheadBytes += freshPhase1Overhang.sizeInBytes;
    }

    const msgEvents: MessageEvent[] =
      lookaheadMsgEvents.length === 0
        ? freshPhase1MsgEvents
        : freshPhase1MsgEvents.length === 0
          ? lookaheadMsgEvents
          : [...lookaheadMsgEvents, ...freshPhase1MsgEvents];

    // Phase 2: Serialized, cancellable opportunistic non-blocking drain of (end..decodeHorizonNs]
    // Drains #pendingPlaybackResults FIRST (preserving strict chronological order across pause/resume),
    // then synchronously batch-drains already-buffered items from BufferedIterableSource.
    let drainStopped = false;
    let activeDrain: Promise<void> | undefined;
    const isDrainActive = (): boolean => !drainStopped && isStillSameTick();
    const decodeHorizonTime = fromNanoSec(decodeHorizonNs);

    const runOpportunisticDrain = async (): Promise<void> => {
      const batchAll: MessageEvent[] = [];
      const batchVideo: MessageEvent<CompressedVideo>[] = [];
      let batchBytes = 0;
      let batchWatermarkNs = this.#sourceWatermarkNs;
      let batchExhausted = false;
      const updateBatchWatermark = (ns: bigint) => {
        if (batchWatermarkNs == undefined || ns > batchWatermarkNs) {
          batchWatermarkNs = ns;
        }
      };

      const consumeIterResult = (iterResult: Readonly<IteratorResult>): void => {
        if (iterResult.type === "problem") {
          this.#problemManager.addProblem(`connid-${iterResult.connectionId}`, iterResult.problem);
          return;
        }
        if (iterResult.type === "stamp") {
          updateBatchWatermark(toNanoSec(iterResult.stamp));
          this.#lastStamp = iterResult.stamp;
          return;
        }
        const msgEvent = iterResult.msgEvent;
        updateBatchWatermark(toNanoSec(msgEvent.receiveTime));
        batchAll.push(msgEvent);
        batchBytes += msgEvent.sizeInBytes;
        if (managedTopics.has(msgEvent.topic)) {
          batchVideo.push(msgEvent as MessageEvent<CompressedVideo>);
        }
      };

      // Step 2a (Codex #11 fix): Always drain retained #pendingPlaybackResults BEFORE reading newer
      // buffered results from BufferedIterableSource / tickIterator so order is never inverted.
      while (
        isDrainActive() &&
        this.#pendingPlaybackResults != undefined &&
        (batchWatermarkNs == undefined || batchWatermarkNs <= decodeHorizonNs) &&
        this.#lookaheadQueue.size() + batchAll.length < lookaheadCfg.maxLookaheadMsgs &&
        this.#lookaheadBytes + batchBytes < lookaheadCfg.maxLookaheadBytes
      ) {
        const pending = this.#pendingPlaybackResults;
        if (pending.index >= pending.results.length) {
          this.#pendingPlaybackResults = undefined;
          break;
        }
        const item = pending.results[pending.index]!;
        if (
          item.type === "message-event" &&
          toNanoSec(item.msgEvent.receiveTime) > decodeHorizonNs
        ) {
          break;
        }
        pending.index++;
        if (pending.index >= pending.results.length) {
          this.#pendingPlaybackResults = undefined;
        }
        consumeIterResult(item);
      }

      // Step 2b: Synchronous batch drain from BufferedIterableSource (0 async generator hops).
      while (
        isDrainActive() &&
        !this.#sourceExhausted &&
        this.#pendingPlaybackResults == undefined &&
        tickIterator != undefined &&
        (batchWatermarkNs == undefined || batchWatermarkNs <= decodeHorizonNs) &&
        this.#lookaheadQueue.size() + batchAll.length < lookaheadCfg.maxLookaheadMsgs &&
        this.#lookaheadBytes + batchBytes < lookaheadCfg.maxLookaheadBytes &&
        this.#bufferImpl.hasBufferedResult()
      ) {
        const remainingMsgs =
          lookaheadCfg.maxLookaheadMsgs - (this.#lookaheadQueue.size() + batchAll.length);
        const remainingBytes = lookaheadCfg.maxLookaheadBytes - (this.#lookaheadBytes + batchBytes);
        const batch = this.#bufferImpl.drainBatch(
          decodeHorizonTime,
          Math.min(512, remainingMsgs),
          remainingBytes,
        );
        if (batch.length === 0) {
          // Next buffered item is strictly > decodeHorizonNs -> horizon reached without over-reading!
          updateBatchWatermark(decodeHorizonNs + 1n);
          break;
        }
        for (const iterResult of batch) {
          consumeIterResult(iterResult);
        }
      }

      if (
        isDrainActive() &&
        !this.#sourceExhausted &&
        this.#pendingPlaybackResults == undefined &&
        this.#bufferImpl.isProducerDone() &&
        !this.#bufferImpl.hasBufferedResult()
      ) {
        batchExhausted = true;
        updateBatchWatermark(toNanoSec(this.#end!));
      }

      if (batchAll.length === 0 && !batchExhausted) {
        return;
      }

      if (isStillSameTick()) {
        if (batchExhausted) {
          this.#sourceExhausted = true;
        }
        commitWatermark(batchWatermarkNs);
        syncBridge.pushLookaheadMessages({
          epoch: tickEpoch,
          videoMessages: batchVideo,
          sourceWatermarkNs: this.#sourceWatermarkNs ?? endNs,
          sourceExhausted: this.#sourceExhausted,
        });
        if (batchAll.length > 0) {
          this.#lookaheadQueue.pushMany(batchAll);
          this.#lookaheadBytes += batchBytes;
        }
      } else if (batchAll.length > 0 && canPreserveForResume()) {
        // Tick aborted right before pushing batchVideo -> route back to #pendingPlaybackResults so
        // video messages are NOT lost from syncBridge on resume!
        prependPendingResults(
          batchAll.map((msgEvent): IteratorResult => ({ type: "message-event", msgEvent })),
        );
      }
    };

    const startOpportunisticDrain = async (): Promise<void> => {
      if (drainStopped || activeDrain != undefined || !isStillSameTick()) {
        await activeDrain;
        return;
      }
      const promise = runOpportunisticDrain().finally(() => {
        if (activeDrain === promise) {
          activeDrain = undefined;
        }
      });
      activeDrain = promise;
      await promise;
    };

    await startOpportunisticDrain();

    const preserveAlreadyPushedOnAbort = () => {
      if (msgEvents.length > 0 && canPreserveForResume()) {
        for (const msg of msgEvents) {
          this.#lookaheadBytes += msg.sizeInBytes;
        }
        this.#lookaheadQueue.unshiftMany(msgEvents);
      }
    };

    // Overlap lookahead ingestion with BOTH the previous commit's rAF settlement wait and
    // preparePresentation so newly-arriving chunks keep decode workers fed without stalling.
    const onDataAvailable = () => {
      void startOpportunisticDrain();
    };
    this.#bufferImpl.on("dataAvailable", onDataAvailable);

    let tickAbort: AbortController | undefined;
    let renderWaitMs = 0;
    let presentationResult:
      | { action: "commit"; commitId: number; targetTimeNs: bigint; effectiveSpeed: number }
      | { action: "aborted" } = { action: "aborted" };
    try {
      // Preparing a new presentation supersedes the previous commit. Let the listener
      // finish drawing that group first; lookahead continues topping up via onDataAvailable.
      const renderWaitStartedMs = performance.now();
      while (isStillSameTick() && this.#queueEmitState.currentPromise != undefined) {
        await this.#queueEmitState.currentPromise;
      }
      renderWaitMs = performance.now() - renderWaitStartedMs;
      if (!isStillSameTick()) {
        preserveAlreadyPushedOnAbort();
        return;
      }

      tickAbort = new AbortController();
      this.#tickAbort = tickAbort;
      presentationResult = await syncBridge.preparePresentation({
        epoch: tickEpoch,
        fromTimeNs,
        proposedTargetTimeNs: endNs,
        untilTimeNs: upperBoundNs,
        targetSpeed: this.#speed,
        signal: tickAbort.signal,
        onBufferingChange: ({ buffering }) => {
          if (!isStillSameTick()) {
            return;
          }
          const nextPresence = buffering ? PlayerPresence.BUFFERING : PlayerPresence.PRESENT;
          if (this.#presence !== nextPresence) {
            this.#presence = nextPresence;
            this.#queueEmitState();
          }
        },
      });
    } finally {
      this.#bufferImpl.off("dataAvailable", onDataAvailable);
      drainStopped = true;
      await activeDrain;
      if (tickAbort != undefined && this.#tickAbort === tickAbort) {
        this.#tickAbort = undefined;
      }
    }

    if (presentationResult.action === "aborted" || !isStillSameTick()) {
      preserveAlreadyPushedOnAbort();
      return;
    }

    while (isStillSameTick() && this.#queueEmitState.currentPromise != undefined) {
      await this.#queueEmitState.currentPromise;
    }
    if (!isStillSameTick()) {
      preserveAlreadyPushedOnAbort();
      return;
    }

    // Rendering belongs to elapsed playback time. Cap only the other preparation work
    // so a long source or decoder hold does not accumulate catch-up debt.
    this.#lastTickMillis = Math.max(
      tickStartMs,
      performance.now() - renderWaitMs - lookaheadCfg.targetCommitIntervalMs,
    );
    this.#presence = PlayerPresence.PRESENT;
    this.#currentTime = fromNanoSec(presentationResult.targetTimeNs);
    this.#messages = msgEvents;
    // msgEvents only contains messages <= endNs; require strict equality so a commit past endNs
    // never marks #latestNonVideoValidAtTime ahead of skipped non-video messages.
    if (presentationResult.targetTimeNs === endNs) {
      this.#advanceNonVideoSnapshot(this.#currentTime, msgEvents, managedTopics);
    } else {
      this.#latestNonVideoValidAtTime = undefined;
    }
    this.#presentationCommitId =
      presentationResult.commitId > 0 ? presentationResult.commitId : undefined;
    this.#queueEmitState();

    if (this.#untilTime && compare(this.#currentTime, this.#untilTime) >= 0) {
      this.pausePlayback();
      return;
    }

    // Immediately feed lookahead for tick N+1 while tick N awaits rAF settlement.
    this.#topUpSynchronizedLookahead(syncBridge);
  }

  #isPlaybackTickCurrent(): boolean {
    return (
      this.#isPlaying &&
      this.#nextState == undefined &&
      this.#closePromise == undefined &&
      !this.#hasError
    );
  }

  async #stateIdle() {
    assert(this.#abort == undefined, "Invariant: some other abort controller exists");

    if (this.#isPlaying) {
      this.#isPlaying = false;
      this.#notifySyncPaused();
    }
    this.#notifyPausedModes("paused");
    this.#presence = PlayerPresence.PRESENT;

    // set the latest value of the loaded ranges for the next emit state
    this.#updateProgressFromBuffer({ force: true, includeMemoryInfo: false });

    const abort = (this.#abort = new AbortController());
    const aborted = new Promise((resolve) => {
      abort.signal.addEventListener("abort", resolve);
    });

    const rangeChangeHandler = () => {
      const prevProgress = this.#progress;
      this.#updateProgressFromBuffer({ force: true, includeMemoryInfo: true });
      if (this.#progress !== prevProgress) {
        this.#queueEmitState();
      }
    };

    // While idle, the buffered source might still be loading and we still want to update downstream
    // with the new ranges we've buffered. This event will update progress and queue state emits
    this.#bufferImpl.on("loadedRangesChange", rangeChangeHandler);

    this.#queueEmitState();
    await aborted;
    this.#bufferImpl.off("loadedRangesChange", rangeChangeHandler);
  }

  // Repeating is a continuation of the playing state/we should already be playing
  #repeatPlayback(): void {
    if (!this.#isPlaying) {
      return;
    }
    if (this.#start) {
      this.#syncBridge?.onDiscontinuity("repeat", toNanoSec(this.#start));
      this.seekPlayback(this.#start);
    }
  }

  async #statePlay() {
    this.#presence = PlayerPresence.PRESENT;

    if (!this.#currentTime) {
      throw new Error("Invariant: currentTime not set before statePlay");
    }
    if (!this.#start || !this.#end) {
      throw new Error("Invariant: start & end should be set before statePlay");
    }

    // Track the identity of allTopics, if this changes we need to reset our iterator to
    // get new messages for new topics
    const allTopics = this.#allTopics;
    // A rapid resume can replace the playing state before its subscription-change check runs.
    // Compare against the active iterator's topics (or #lastBackfillTopics when a paused seek
    // deferred iterator creation) before replaying any retained results.
    const effectiveIteratorTopics =
      this.#playbackIterator != undefined ? this.#playbackIteratorTopics : this.#lastBackfillTopics;
    if (effectiveIteratorTopics !== allTopics) {
      this.#setState("reset-playback-iterator");
      return;
    }

    try {
      while (this.#isPlaying && !this.#hasError && !this.#nextState) {
        // Lazily reposition #playbackIterator once playback starts (or after a playing instant local
        // seek / Moment loop wrap) without emitting an extra intermediate state.
        // Only emit onDiscontinuity("reset-iterator") in the defensive missing-iterator fallback;
        // when #iteratorNeedsReposition is true, syncBridge was already aligned via #tryInstantLocalSeek
        // or #stateSeekBackfill, so resetting decoders would cancel unflushed commits and re-decode GOPs.
        if (this.#iteratorNeedsReposition || this.#playbackIterator == undefined) {
          const wasLazyReposition = this.#iteratorNeedsReposition;
          if (!wasLazyReposition && this.#syncBridge != undefined) {
            this.#syncEpoch = this.#syncBridge.onDiscontinuity(
              "reset-iterator",
              toNanoSec(this.#currentTime),
            );
          }
          const fetchComplete = this.#pendingCompleteTopicState ? "complete" : undefined;
          const preseedStartOverride =
            this.#syncBridge?.isActive() === true && fetchComplete == undefined
              ? this.#preseedLookaheadFromCache(this.#syncBridge)
              : undefined;
          this.#pendingCompleteTopicState = false;
          await this.#resetPlaybackIterator(fetchComplete, {
            startOverride: preseedStartOverride,
            preserveLookahead: preseedStartOverride != undefined,
            skipMacrotaskYield: true,
          });
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition, @typescript-eslint/strict-boolean-expressions
          if (!this.#isPlaying || this.#hasError || this.#nextState) {
            return;
          }
        }

        const timeToEnd = compare(this.#currentTime, this.#end);
        if (this.#repeatEnabled && timeToEnd === 0) {
          // Playback has ended and we should repeat
          this.#repeatPlayback();
          return;
        } else if (timeToEnd >= 0) {
          // Playback has ended. Reset internal trackers for maintaining the playback speed.
          this.#lastTickMillis = undefined;
          this.#lastRangeMillis = undefined;
          this.#lastStamp = undefined;
          this.#setState("idle");
          return;
        }

        const start = Date.now();

        await this.#tick();
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition, @typescript-eslint/strict-boolean-expressions
        if (this.#nextState) {
          return;
        }
        // If a playing instant local seek (e.g. Moment loop wrap) interrupted the tick,
        // reposition the forward iterator immediately without sleeping in #waitNextTick.
        if (this.#iteratorNeedsReposition) {
          continue;
        }

        // Update loaded ranges at most <=4 Hz while playing so progress references stay stable
        // and the zero-React MessagePipeline fast path is preserved.
        this.#updateProgressFromBuffer({ force: false, includeMemoryInfo: true });

        // If subscriptions changed, update to the new subscriptions
        if (this.#allTopics !== allTopics) {
          // The replacement iterator will repeat any results retained from the old subscriptions.
          this.#pendingPlaybackResults = undefined;

          // Bail playback and reset the playback iterator when topics have changed so we can load
          // the new topics
          this.#setState("reset-playback-iterator");
          return;
        }

        // Respect PresentationScheduler cadence widening (16.7 -> 33.3 -> 50ms) when sync pipeline is active.
        const minLoopMs =
          this.#syncBridge?.isActive() === true
            ? Math.max(16, Math.round(this.#syncBridge.getLookaheadConfig().targetCommitIntervalMs))
            : 16;
        await this.#waitNextTick(minLoopMs, start);
      }
    } catch (err) {
      this.#setError((err as Error).message, err);
      this.#queueEmitState();
    }
  }

  /**
   * Align playback ticks to display vsync (requestAnimationFrame) so ticks stay strictly in phase
   * with SyncPresentationCoordinator.flushCommit(), falling back to setTimeout when the tab is
   * hidden or in non-browser environments. Overlaps lookahead ingestion for tick N+1 during the wait.
   */
  async #waitNextTick(minLoopMs: number, startMs: number): Promise<void> {
    if (!this.#isPlaybackTickCurrent()) {
      return;
    }
    const elapsed = Date.now() - startMs;
    if (elapsed >= minLoopMs - VSYNC_CADENCE_TOLERANCE_MS) {
      return;
    }

    const canUseRaf =
      typeof requestAnimationFrame === "function" &&
      typeof cancelAnimationFrame === "function" &&
      (typeof document === "undefined" || !document.hidden);

    const onDataAvailable = () => {
      if (this.#syncBridge?.isActive() === true && this.#isPlaybackTickCurrent()) {
        this.#topUpSynchronizedLookahead(this.#syncBridge);
      }
    };
    const attachLookaheadOverlap = this.#syncBridge?.isActive() === true;
    if (attachLookaheadOverlap) {
      this.#bufferImpl.on("dataAvailable", onDataAvailable);
      onDataAvailable();
    }

    try {
      if (!canUseRaf) {
        await this.#delayAbortable(minLoopMs - elapsed);
        return;
      }

      const controller = new AbortController();
      this.#tickAbort = controller;
      await new Promise<void>((resolve) => {
        let rafId: number | undefined;
        let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
        let settled = false;

        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          if (rafId != undefined) {
            cancelAnimationFrame(rafId);
            rafId = undefined;
          }
          if (fallbackTimer != undefined) {
            clearTimeout(fallbackTimer);
            fallbackTimer = undefined;
          }
          controller.signal.removeEventListener("abort", finish);
          if (typeof document !== "undefined") {
            document.removeEventListener("visibilitychange", onVisibilityChange);
          }
          if (this.#tickAbort === controller) {
            this.#tickAbort = undefined;
          }
          resolve();
        };

        const onVisibilityChange = () => {
          if (typeof document !== "undefined" && document.hidden && rafId != undefined) {
            cancelAnimationFrame(rafId);
            rafId = undefined;
            if (fallbackTimer != undefined) {
              clearTimeout(fallbackTimer);
            }
            const remaining = Math.max(0, minLoopMs - (Date.now() - startMs));
            fallbackTimer = setTimeout(finish, remaining);
          }
        };

        // Gate vsync completion strictly on wall-clock elapsed time so 120Hz/144Hz displays never
        // double-pace 60Hz or widened 30Hz/20Hz cadences; fall back to frame cap only if Date.now()
        // is completely frozen (e.g. mocked constant clock in unit tests).
        const frozenClockCapFrames = Math.max(1, Math.ceil((minLoopMs - elapsed) / 16));
        let frozenClockFrames = 0;

        const onRaf = () => {
          rafId = undefined;
          if (settled) {
            return;
          }
          const nowMs = Date.now();
          if (nowMs - startMs >= minLoopMs - VSYNC_CADENCE_TOLERANCE_MS) {
            finish();
            return;
          }
          if (nowMs === startMs) {
            frozenClockFrames++;
            if (frozenClockFrames >= frozenClockCapFrames) {
              finish();
              return;
            }
          }
          rafId = requestAnimationFrame(onRaf);
        };

        // Bounded safety timeout so rAF throttling in occluded-but-visible windows never stalls playback.
        fallbackTimer = setTimeout(finish, Math.max(minLoopMs - elapsed + 34, 64));
        controller.signal.addEventListener("abort", finish, { once: true });
        if (typeof document !== "undefined") {
          document.addEventListener("visibilitychange", onVisibilityChange);
        }
        rafId = requestAnimationFrame(onRaf);
      });
    } finally {
      if (attachLookaheadOverlap) {
        this.#bufferImpl.off("dataAvailable", onDataAvailable);
      }
    }
  }

  async #delayAbortable(ms: number): Promise<void> {
    if (ms <= 0 || !this.#isPlaybackTickCurrent()) {
      return;
    }
    const controller = new AbortController();
    this.#tickAbort = controller;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        controller.signal.removeEventListener("abort", onAbort);
        if (this.#tickAbort === controller) {
          this.#tickAbort = undefined;
        }
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        if (this.#tickAbort === controller) {
          this.#tickAbort = undefined;
        }
        resolve();
      };
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async #closeImpl(): Promise<void> {
    this.#isPlaying = false;
    if (typeof document !== "undefined" && this.#visibilityChangeHandler != undefined) {
      document.removeEventListener("visibilitychange", this.#visibilityChangeHandler);
      this.#visibilityChangeHandler = undefined;
    }
    this.#pendingPlaybackResults = undefined;
    this.#clearLookaheadBuffer();
    this.#tickAbort?.abort();
    this.#tickAbort = undefined;
    this.#syncBridge?.setMultiTopicRangeReader?.(undefined);
    this.#syncBridge?.onDiscontinuity("close");
    this.#abortPlaybackIterator();

    let closeError: unknown;
    const attempt = async (operation: () => Promise<unknown>): Promise<void> => {
      try {
        await operation();
      } catch (error) {
        closeError ??= error;
      }
    };

    // The block loader and playback iterator may still be reading the source. Stop them in order
    // before clearing the cache and terminating the underlying source.
    await attempt(async () => {
      await Promise.all(
        Array.from(this.#activeMessageRanges, async (range) => {
          await range.cancel();
        }),
      );
    });
    await attempt(async () => {
      await this.#blockLoader?.stopLoading();
    });
    await attempt(async () => {
      await this.#blockLoadingProcess;
    });

    const playbackIterator = this.#playbackIterator;
    this.#playbackIterator = undefined;
    this.#playbackIteratorTopics = undefined;
    await attempt(async () => {
      await playbackIterator?.return?.();
    });
    await attempt(async () => {
      await this.#bufferImpl.terminate();
    });
    await attempt(async () => {
      await this.#iterableSource.terminate?.();
    });

    if (closeError != undefined) {
      throw closeError instanceof Error ? closeError : new Error("IterablePlayer close failed");
    }
  }

  async #startBlockLoading() {
    await this.#blockLoader?.startLoading({
      progress: async (progress) => {
        this.#progress = {
          fullyLoadedFractionRanges: this.#progress.fullyLoadedFractionRanges,
          messageCache: progress.messageCache,
          memoryInfo: {
            ...this.#progress.memoryInfo,
            ...progress.memoryInfo,
          },
        };
        // If we are in playback, we will let playback queue state updates
        if (this.#state === "play") {
          return;
        }

        this.#queueEmitState();
      },
    });
  }

  public reOpen(): void {}
}
