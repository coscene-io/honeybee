// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/
//
// This file incorporates work covered by the following copyright and
// permission notice:
//
//   Copyright 2018-2021 Cruise LLC
//
//   This source code is licensed under the Apache License, Version 2.0,
//   found at http://www.apache.org/licenses/LICENSE-2.0
//   You may not use this file except in compliance with the License.

import { Mutex } from "async-mutex";
import * as _ from "lodash-es";
import memoizeWeak from "memoize-weak";
import race from "race-as-promised";
import shallowequal from "shallowequal";
import { v4 as uuidv4 } from "uuid";

import { MutexLocked } from "@foxglove/den/async";
import { filterMap } from "@foxglove/den/collection";
import Log from "@foxglove/log";
import { Time, compare } from "@foxglove/rostime";
import { Metadata, ParameterValue, UserScriptUtility } from "@foxglove/studio";
import { Asset } from "@foxglove/studio-base/components/PanelExtensionAdapter";
import {
  IPerformanceRegistry,
  PerformanceMetricID,
} from "@foxglove/studio-base/context/PerformanceContext";
import { GlobalVariables } from "@foxglove/studio-base/hooks/useGlobalVariables";
import { MemoizedLibGenerator } from "@foxglove/studio-base/players/UserScriptPlayer/MemoizedLibGenerator";
import { generateTypesLib } from "@foxglove/studio-base/players/UserScriptPlayer/transformerWorker/generateTypesLib";
import { TransformArgs } from "@foxglove/studio-base/players/UserScriptPlayer/transformerWorker/types";
import {
  Diagnostic,
  ScriptData,
  ScriptRegistration,
  ProcessMessageOutput,
  RegistrationOutput,
  UserScriptLog,
  UserScriptTiming,
} from "@foxglove/studio-base/players/UserScriptPlayer/types";
import { hasTransformerErrors } from "@foxglove/studio-base/players/UserScriptPlayer/utils";
import {
  AdvertiseOptions,
  Player,
  PlayerState,
  PlayerStateActiveData,
  PublishPayload,
  SubscribeMessageRangeArgs,
  SubscribePayload,
  Topic,
  MessageEvent,
  PlayerProblem,
  MessageBlock,
  PlaybackSpeed,
} from "@foxglove/studio-base/players/types";
import { reportError } from "@foxglove/studio-base/reportError";
import type {
  MultiTopicRangeReaderFn,
  PlaybackSyncBridge,
} from "@foxglove/studio-base/services/videoSync/types";
import { RosDatatypes } from "@foxglove/studio-base/types/RosDatatypes";
import { UserScript, UserScripts } from "@foxglove/studio-base/types/panels";
import Rpc from "@foxglove/studio-base/util/Rpc";
import { basicDatatypes } from "@foxglove/studio-base/util/basicDatatypes";

import { DIAGNOSTIC_SEVERITY, SOURCES, ERROR_CODES } from "./constants";
import { remapVirtualSubscriptions, getPreloadTypes } from "./subscriptions";

const log = Log.getLogger(__filename);
const USER_SCRIPT_RANGE_BATCH_SIZE = 100;
const TRANSFORM_WORKER_CLOSE_TIMEOUT_MS = 1_000;

// TypeScript's built-in lib only accepts strings for the scriptURL. However, webpack only
// understands `new URL()` to properly build the worker entry point:
// https://github.com/webpack/webpack/issues/13043
declare let SharedWorker: {
  prototype: SharedWorker;
  new (scriptURL: URL, options?: string | WorkerOptions): SharedWorker;
};

type UserScriptActions = {
  setUserScriptDiagnostics: (scriptId: string, diagnostics: readonly Diagnostic[]) => void;
  addUserScriptLogs: (scriptId: string, logs: readonly UserScriptLog[]) => void;
  setUserScriptRosLib: (rosLib: string) => void;
  setUserScriptTypesLib: (lib: string) => void;
};

type ScriptRegistrationCacheItem = {
  scriptId: string;
  userScript: UserScript;
  lifecycleGeneration: number;
  result: ScriptRegistration;
};

type RuntimeRpc = {
  dispose: () => void;
  lifecycleGeneration: number;
  rpc: Rpc;
};

/** Mutable state protected by a mutex lock */
type ProtectedState = {
  utilities: readonly UserScriptUtility[];
  scriptRegistrationCache: ScriptRegistrationCacheItem[];
  scriptRegistrations: readonly ScriptRegistration[];
  lastPlayerStateActiveData?: PlayerStateActiveData;
  userScripts: UserScripts;

  /**
   * Map of output topics to input topics. To produce an output we need to know the input topics
   * that a script requires. When subscribers subscribe to the output topic, the user script player
   * subscribes to the underlying input topics.
   */
  inputsByOutputTopic: Map<string, readonly string[]>;
};

export default class UserScriptPlayer implements Player {
  #player: Player;
  #perfRegistry?: IPerformanceRegistry;
  // The sidebar samples this map only while its timing tab is visible.
  public readonly timings = new Map<string, UserScriptTiming>();
  #totalTimeMetric?: PerformanceMetricID;

  // Datatypes and topics are derived from scriptRegistrations, but memoized so they only change when needed
  #memoizedScriptDatatypes: readonly RosDatatypes[] = [];
  #memoizedScriptTopics: readonly Topic[] = [];
  #scriptRegistrationsByOutputTopic = new Map<string, ScriptRegistration>();
  #syncBridge?: PlaybackSyncBridge;

  #subscriptions: SubscribePayload[] = [];
  #scriptSubscriptions: Record<string, SubscribePayload> = {};

  // listener for state updates
  #listener?: (arg0: PlayerState) => Promise<void>;

  // Not sure if there is perf issue with unused workers (may just go idle) - requires more research
  #unusedRuntimeWorkers: RuntimeRpc[] = [];
  #runtimeWorkers = new Set<RuntimeRpc>();
  #setUserScriptDiagnostics: (scriptId: string, diagnostics: readonly Diagnostic[]) => void;
  #addUserScriptLogs: (scriptId: string, logs: UserScriptLog[]) => void;
  #transformRpc?: Rpc;
  #transformDispose?: () => void;
  #closePromise: Promise<void> | undefined;
  #lifecyclePromise: Promise<void> | undefined;
  #desiredLifecycleOpen = true;
  #lifecycleOpen = true;
  #lifecycleGeneration = 0;
  #lifecycleClosed = false;
  #globalVariables: GlobalVariables = {};
  #userScriptActions: UserScriptActions;
  #rosLibGenerator: MemoizedLibGenerator;
  #typesLibGenerator: MemoizedLibGenerator;

  // Player state changes when the child player invokes our player state listener
  // we may also emit state changes on internal errors
  #playerState?: PlayerState;

  // The store tracks alerts for individual user scripts
  // a script may set its own alert or clear its alert
  #alertStore = new Map<string, PlayerProblem>();

  // keep track of last message on all topics to recompute output topic messages when user scripts change
  #lastMessageByInputTopic = new Map<string, MessageEvent>();
  #userScriptIdsNeedUpdate = new Set<string>();

  // Zero-cost pass-through tracking when no user scripts are configured or active.
  #hasUserScripts = false;
  #hasActiveScripts = false;
  #passthroughActiveData?: PlayerStateActiveData;
  #passthroughEmitPromise?: Promise<void>;
  #lastPassthroughDatatypesInput?: RosDatatypes;
  #lastPassthroughDatatypesOutput?: RosDatatypes;

  #protectedState = new MutexLocked<ProtectedState>({
    userScripts: {},
    utilities: [],
    scriptRegistrations: [],
    scriptRegistrationCache: [],
    lastPlayerStateActiveData: undefined,
    inputsByOutputTopic: new Map(),
  });

  readonly #emitLock = new Mutex();

  // exposed as a static to allow testing to mock/replace
  public static CreateTransformWorker = (): SharedWorker => {
    return new SharedWorker(new URL("./transformerWorker/index", import.meta.url), {
      // Although we are using SharedWorkers, we do not actually want to share worker instances
      // between tabs. We achieve this by passing in a unique name.
      name: uuidv4(),
    });
  };

  // exposed as a static to allow testing to mock/replace
  public static CreateRuntimeWorker = (): SharedWorker => {
    return new SharedWorker(new URL("./runtimeWorker/index", import.meta.url), {
      // Although we are using SharedWorkers, we do not actually want to share worker instances
      // between tabs. We achieve this by passing in a unique name.
      name: uuidv4(),
    });
  };

  public constructor(
    player: Player,
    userScriptActions: UserScriptActions,
    perfRegistry?: IPerformanceRegistry,
  ) {
    this.#player = player;
    this.#userScriptActions = userScriptActions;
    this.#perfRegistry = perfRegistry;
    const { setUserScriptDiagnostics, addUserScriptLogs } = userScriptActions;

    this.#setUserScriptDiagnostics = (scriptId: string, diagnostics: readonly Diagnostic[]) => {
      setUserScriptDiagnostics(scriptId, diagnostics);
    };
    this.#addUserScriptLogs = (scriptId: string, logs: UserScriptLog[]) => {
      if (logs.length > 0) {
        addUserScriptLogs(scriptId, logs);
      }
    };

    this.#typesLibGenerator = new MemoizedLibGenerator(async (args) => {
      const lib = generateTypesLib({
        topics: args.topics,
        datatypes: new Map([...basicDatatypes, ...args.datatypes]),
      });

      // Do not prettify the types library as it can cause severe performance
      // degradations. This is OK because the generated types library is
      // read-only and should be rarely read by a human. Further, the
      // not-prettified code is not that bad either. It just lacks the
      // appropriate indentations.
      return lib;
    });

    this.#rosLibGenerator = new MemoizedLibGenerator(async (args) => {
      const transformWorker = this.#getTransformWorker();
      return await transformWorker.send("generateRosLib", {
        topics: args.topics,
        // Include basic datatypes along with any custom datatypes.
        // Custom datatypes appear as the second array items to override any basicDatatype items
        datatypes: new Map([...basicDatatypes, ...args.datatypes]),
      });
    });
  }
  public reOpen(): void {
    if (this.#lifecyclePromise == undefined && this.#lifecycleOpen) {
      this.#player.reOpen();
      return;
    }

    this.#desiredLifecycleOpen = true;
    this.#closePromise = undefined;
    void this.#ensureLifecycle().catch((error: unknown) => {
      log.warn("Failed to reopen UserScriptPlayer:", error);
    });
  }

  // Returning the current task preserves identity for repeated lifecycle requests.
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  #ensureLifecycle(): Promise<void> {
    if (this.#lifecyclePromise != undefined) {
      return this.#lifecyclePromise;
    }

    const lifecyclePromise = this.#drainLifecycle();
    this.#lifecyclePromise = lifecyclePromise;
    const clearLifecyclePromise = () => {
      if (this.#lifecyclePromise === lifecyclePromise) {
        this.#lifecyclePromise = undefined;
      }
    };
    void lifecyclePromise.then(clearLifecyclePromise, clearLifecyclePromise);
    return lifecyclePromise;
  }

  async #drainLifecycle(): Promise<void> {
    let lifecycleError: unknown;
    while (this.#lifecycleOpen !== this.#desiredLifecycleOpen) {
      if (!this.#desiredLifecycleOpen) {
        try {
          await this.#closeImpl();
        } catch (error) {
          lifecycleError ??= error;
        } finally {
          this.#lifecycleOpen = false;
        }
        continue;
      }

      this.#beginLifecycle("open");
      try {
        this.#player.reOpen();
        this.#lifecycleOpen = true;
      } catch (error) {
        this.#lifecycleClosed = true;
        lifecycleError ??= error;
        break;
      }
    }

    if (lifecycleError != undefined) {
      throw lifecycleError instanceof Error
        ? lifecycleError
        : new Error("UserScriptPlayer lifecycle transition failed");
    }
  }

  #beginLifecycle(state: "closed" | "open"): number {
    this.#lifecycleGeneration += 1;
    this.#lifecycleClosed = state === "closed";

    // Runtime RPCs can be awaiting untrusted user code while #protectedState is locked. Reject
    // every active and pooled request before close waits for that lock. A new lifecycle must also
    // never reuse a worker whose previous generation was terminated.
    for (const runtimeRpc of this.#runtimeWorkers) {
      runtimeRpc.dispose();
    }
    this.#runtimeWorkers.clear();
    this.#unusedRuntimeWorkers = [];

    return this.#lifecycleGeneration;
  }

  #isCurrentLifecycle(lifecycleGeneration: number): boolean {
    return !this.#lifecycleClosed && lifecycleGeneration === this.#lifecycleGeneration;
  }

  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  public enableRepeatPlayback(enable: boolean): void {
    this.#player.enableRepeatPlayback?.(enable);
  }

  #getTopics = memoizeWeak((topics: readonly Topic[], scriptTopics: readonly Topic[]): Topic[] => [
    ...topics,
    ...scriptTopics,
  ]);

  #getDatatypes = memoizeWeak(
    (datatypes: RosDatatypes, scriptDatatypes: readonly RosDatatypes[]): RosDatatypes => {
      return scriptDatatypes.reduce(
        (allDatatypes, userScriptDatatypes) => new Map([...allDatatypes, ...userScriptDatatypes]),
        new Map([...basicDatatypes, ...datatypes]),
      );
    },
  );

  #lastBlockRequest: {
    input?: {
      blocks: readonly (MessageBlock | undefined)[];
      globalVariables: GlobalVariables;
      scriptRegistrations: readonly ScriptRegistration[];
    };
    result: (MessageBlock | undefined)[];
  } = { result: [] };

  // Processes input messages through scripts to create messages on output topics
  async #getMessages(
    inputMessages: readonly MessageEvent[],
    globalVariables: GlobalVariables,
    scriptRegistrations: readonly ScriptRegistration[],
  ): Promise<readonly MessageEvent[]> {
    // fast-track if there's no input and return empty output
    if (inputMessages.length === 0) {
      return [];
    }

    const identity = <T>(item: T) => item;

    const outputMessages: MessageEvent[] = [];
    for (const message of inputMessages) {
      const messagePromises = [];
      for (const scriptRegistration of scriptRegistrations) {
        if (
          this.#scriptSubscriptions[scriptRegistration.output.name] &&
          scriptRegistration.inputs.includes(message.topic)
        ) {
          const messagePromise = scriptRegistration.processMessage(message, globalVariables);
          messagePromises.push(messagePromise);
        }
      }
      const output = await Promise.all(messagePromises);
      outputMessages.push(...filterMap(output, identity));
    }

    return outputMessages;
  }

  async #getBlocks(
    blocks: readonly (MessageBlock | undefined)[],
    globalVariables: GlobalVariables,
    scriptRegistrations: readonly ScriptRegistration[],
  ): Promise<readonly (MessageBlock | undefined)[]> {
    if (
      shallowequal(this.#lastBlockRequest.input, {
        blocks,
        globalVariables,
        scriptRegistrations,
      })
    ) {
      return this.#lastBlockRequest.result;
    }

    // If no downstream subscriptions want blocks for our output topics we can just pass through
    // the blocks from the underlying player.
    const fullRegistrations = scriptRegistrations.filter(
      (reg) => this.#scriptSubscriptions[reg.output.name]?.preloadType === "full",
    );
    if (fullRegistrations.length === 0) {
      return blocks;
    }

    const allInputTopics = _.uniq(fullRegistrations.flatMap((reg) => reg.inputs));

    const outputBlocks: (MessageBlock | undefined)[] = [];
    for (const block of blocks) {
      if (!block) {
        outputBlocks.push(block);
        continue;
      }

      // Flatten and re-sort block messages so that scripts see them in the same order
      // as the non-block scripts.
      const messagesByTopic = { ...block.messagesByTopic };
      const blockMessages = allInputTopics
        .flatMap((topic) => messagesByTopic[topic] ?? [])
        .sort((a, b) => compare(a.receiveTime, b.receiveTime));
      for (const scriptRegistration of fullRegistrations) {
        const outTopic = scriptRegistration.output.name;
        // Clear out any previously processed messages that were previously in the output topic.
        // otherwise it will contain duplicates.
        if (messagesByTopic[outTopic] != undefined) {
          messagesByTopic[outTopic] = [];
        }

        for (const message of blockMessages) {
          if (scriptRegistration.inputs.includes(message.topic)) {
            const outputMessage = await scriptRegistration.processBlockMessage(
              message,
              globalVariables,
            );
            if (outputMessage) {
              // https://github.com/typescript-eslint/typescript-eslint/issues/6632
              let messages = messagesByTopic[outTopic];
              messages ??= [];
              messages.push(outputMessage);
              messagesByTopic[outTopic] = messages;
            }
          }
        }
      }

      // Note that this size doesn't include the new processed messqges. We may need
      // to recalculate this if it turns out to be important for good cache eviction
      // behavior.
      outputBlocks.push({
        messagesByTopic,
        needTopics: block.needTopics,
        sizeInBytes: block.sizeInBytes,
      });
    }

    this.#lastBlockRequest = {
      input: { blocks, globalVariables, scriptRegistrations },
      result: outputBlocks,
    };

    return outputBlocks;
  }

  public setGlobalVariables(globalVariables: GlobalVariables): void {
    this.#globalVariables = globalVariables;
  }

  public setPlaybackSyncBridge(bridge?: PlaybackSyncBridge): boolean {
    if (bridge == undefined) {
      this.#syncBridge?.setMultiTopicRangeReader?.(undefined);
      this.#syncBridge = undefined;
      this.#player.setPlaybackSyncBridge?.(undefined);
      return false;
    }
    const wrappedBridge: PlaybackSyncBridge = {
      isActive: () => bridge.isActive(),
      getEpoch: bridge.getEpoch?.bind(bridge),
      setPausedMode: bridge.setPausedMode?.bind(bridge),
      flushExactPausedFrame: bridge.flushExactPausedFrame?.bind(bridge),
      tryInstantSeek: bridge.tryInstantSeek?.bind(bridge),
      tryWarmForwardStep: bridge.tryWarmForwardStep?.bind(bridge),
      getManagedVideoTopics: () => {
        const topics = bridge.getManagedVideoTopics();
        if (this.#scriptRegistrationsByOutputTopic.size === 0) {
          return topics;
        }
        const filtered = new Set<string>();
        for (const topic of topics) {
          if (!this.#scriptRegistrationsByOutputTopic.has(topic)) {
            filtered.add(topic);
          }
        }
        return filtered;
      },
      getLookaheadConfig: () => bridge.getLookaheadConfig(),
      setExcludedTopics: bridge.setExcludedTopics
        ? (topics) => bridge.setExcludedTopics?.(topics)
        : undefined,
      setMultiTopicRangeReader: bridge.setMultiTopicRangeReader
        ? (reader) => {
            if (reader == undefined) {
              bridge.setMultiTopicRangeReader?.(undefined);
              return;
            }
            const wrappedReader: MultiTopicRangeReaderFn = async (args) => {
              if (this.#scriptRegistrationsByOutputTopic.size === 0) {
                return await reader(args);
              }
              const filteredTopics: string[] = [];
              for (const topic of args.topics) {
                if (!this.#scriptRegistrationsByOutputTopic.has(topic)) {
                  filteredTopics.push(topic);
                }
              }
              if (filteredTopics.length === 0) {
                return [];
              }
              if (filteredTopics.length === args.topics.length) {
                return await reader(args);
              }
              return await reader({
                ...args,
                topics: filteredTopics,
              });
            };
            bridge.setMultiTopicRangeReader?.(wrappedReader);
          }
        : undefined,
      onDiscontinuity: (reason, targetTimeNs) => bridge.onDiscontinuity(reason, targetTimeNs),
      onSeekBackfill: (epoch, targetTimeNs, videoMessages) => {
        bridge.onSeekBackfill(epoch, targetTimeNs, videoMessages);
      },
      onSpeedChange: (speed) => bridge.onSpeedChange(speed),
      onPlaybackStateChange: (state) => {
        bridge.onPlaybackStateChange(state);
      },
      planNextTarget: (args) => bridge.planNextTarget(args),
      pushLookaheadMessages: (args) => {
        bridge.pushLookaheadMessages(args);
      },
      preparePresentation: async (args) => await bridge.preparePresentation(args),
    };
    const attached = this.#player.setPlaybackSyncBridge?.(wrappedBridge) === true;
    this.#syncBridge = attached ? bridge : undefined;
    if (attached) {
      bridge.setExcludedTopics?.(new Set(this.#scriptRegistrationsByOutputTopic.keys()));
    }
    return attached;
  }

  // Called when userScript state is updated (i.e. scripts are saved)
  public async setUserScripts(
    userScripts: UserScripts,
    utilities: readonly UserScriptUtility[] = [],
  ): Promise<void> {
    if (Object.keys(userScripts).length > 0) {
      // Disengage the pass-through fast path synchronously before acquiring the state lock so
      // concurrent ticks route through the script pipeline cleanly.
      this.#hasUserScripts = true;
    }
    const lifecycleGeneration = this.#lifecycleGeneration;
    const newPlayerState = await this.#protectedState.runExclusive(async (state) => {
      if (this.#passthroughActiveData != undefined) {
        state.lastPlayerStateActiveData = this.#passthroughActiveData;
        this.#passthroughActiveData = undefined;
      }
      const utilitiesChanged =
        state.utilities !== utilities && !_.isEqual(state.utilities, utilities);
      if (utilitiesChanged) {
        state.utilities = utilities;
        state.scriptRegistrationCache = [];
      }
      for (const scriptId of Object.keys(userScripts)) {
        const prevScript = state.userScripts[scriptId];
        const newScript = userScripts[scriptId];
        if (
          utilitiesChanged ||
          (prevScript &&
            newScript &&
            (prevScript.sourceCode !== newScript.sourceCode ||
              prevScript.rotationConvention !== newScript.rotationConvention))
        ) {
          // Reprocess the last input when the script or its dependencies change.
          this.#userScriptIdsNeedUpdate.add(scriptId);
        }
      }
      state.userScripts = userScripts;
      this.#hasUserScripts = Object.keys(userScripts).length > 0;

      // Prune the script registration cache so it doesn't grow forever.
      // We add one to the count so we don't have to recompile scripts if users undo/redo script changes.
      const maxScriptRegistrationCacheCount = Object.keys(userScripts).length + 1;
      state.scriptRegistrationCache.splice(maxScriptRegistrationCacheCount);
      if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
        return undefined;
      }
      // This code causes us to reset workers twice because the seeking resets the workers too
      await this.#resetWorkersUnlocked(state, lifecycleGeneration);
      this.#setSubscriptionsUnlocked(this.#subscriptions, state);

      const playerState = this.#playerState;
      const lastActive = state.lastPlayerStateActiveData;
      // If we have previous player state and are paused, then we re-emit the last active data so
      // any panels that want our output topic get the updated message.
      //
      // Note: Until we learn otherwise, we assume that if a player is playing, it will emit new
      // player state that will output new messages so we don't emit here while playing.
      if (playerState && lastActive?.isPlaying === false) {
        return {
          ...playerState,
          activeData: {
            ...lastActive,
            // We want to avoid re-emitting upstream data source messages into panels to maintain
            // the invariant that the player emits a data-source message into "currentFrame" only once.
            //
            // Using an empty messages array will make user script player only emit the script output
            // messages as a result of the updated script.
            messages: [],
          },
        };
      }

      return undefined;
    });

    if (newPlayerState) {
      await this.#onPlayerState(newPlayerState, lifecycleGeneration);
    }
  }

  // Defines the inputs/outputs and worker interface of a user script.
  async #createScriptRegistration(
    scriptId: string,
    userScript: UserScript,
    state: ProtectedState,
    rosLib: string,
    typesLib: string,
    lifecycleGeneration: number,
  ): Promise<ScriptRegistration> {
    for (const cacheEntry of state.scriptRegistrationCache) {
      if (
        lifecycleGeneration === cacheEntry.lifecycleGeneration &&
        scriptId === cacheEntry.scriptId &&
        _.isEqual(userScript, cacheEntry.userScript)
      ) {
        return cacheEntry.result;
      }
    }
    // Pass all the scripts a set of basic datatypes that we know how to render.
    // These could be overwritten later by bag datatypes, but these datatype definitions should be very stable.
    const { topics = [], datatypes = new Map() } = state.lastPlayerStateActiveData ?? {};
    const scriptDatatypes: RosDatatypes = new Map([...basicDatatypes, ...datatypes]);

    const { name, sourceCode } = userScript;
    const transformMessage: TransformArgs = {
      name,
      sourceCode,
      topics,
      rosLib,
      typesLib,
      datatypes: scriptDatatypes,
      utilities: state.utilities,
      rotationConvention: userScript.rotationConvention,
    };
    const transformWorker = this.#getTransformWorker();
    const compileStart = performance.now();
    const scriptData = await transformWorker.send<ScriptData>("transform", transformMessage);
    const timing: UserScriptTiming = {
      name,
      compileMs: performance.now() - compileStart,
      calls: 0,
      totalMs: 0,
      maxMs: 0,
    };
    const { inputTopics, outputTopic, transpiledCode, projectCode, outputDatatype } = scriptData;

    // alertKey is a unique identifier for each user script so we can manage alerts from
    // a specific script. A script may have a problem that may later clear. Using the key we can add/remove
    // alerts for specific user scripts independently of other user scripts.
    const alertKey = `script-id-${scriptId}`;
    const buildMessageProcessor = (): {
      registration: ScriptRegistration["processMessage"];
      terminate: () => void;
    } => {
      // rpc channel for this processor. Lazily created on each message if an unused
      // channel isn't available.
      let runtimeRpc: RuntimeRpc | undefined;
      let activeRequests = 0;

      const sendRuntime = async <Result>(topic: string, data: unknown): Promise<Result> => {
        const rpc = runtimeRpc?.rpc;
        if (rpc == undefined) {
          throw new Error("User script runtime worker is unavailable");
        }
        activeRequests += 1;
        try {
          return await rpc.send<Result>(topic, data);
        } finally {
          activeRequests -= 1;
        }
      };

      const registration = async (msgEvent: MessageEvent, globalVariables: GlobalVariables) => {
        if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
          return undefined;
        }

        // Register the script within a web worker to be executed.
        if (!runtimeRpc) {
          runtimeRpc = this.#unusedRuntimeWorkers.pop();
          if (
            runtimeRpc != undefined &&
            (runtimeRpc.lifecycleGeneration !== lifecycleGeneration ||
              !this.#runtimeWorkers.has(runtimeRpc))
          ) {
            runtimeRpc.dispose();
            runtimeRpc = undefined;
          }

          // initialize a new worker since no unused one is available
          if (!runtimeRpc) {
            const worker = UserScriptPlayer.CreateRuntimeWorker();

            worker.onerror = (event) => {
              if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
                return;
              }
              log.error(event);

              this.#alertStore.set(alertKey, {
                message: `User script runtime error: ${event.message}`,
                severity: "error",
              });

              // trigger listener updates
              void this.#queueEmitState();
            };

            const port: MessagePort = worker.port;
            port.onmessageerror = (event) => {
              if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
                return;
              }
              log.error(event);

              this.#alertStore.set(alertKey, {
                severity: "error",
                message: `User script runtime error: ${String(event.data)}`,
              });

              void this.#queueEmitState();
            };
            port.start();
            const rpc = new Rpc(port);
            let disposed = false;
            runtimeRpc = {
              lifecycleGeneration,
              rpc,
              dispose: () => {
                if (disposed) {
                  return;
                }
                disposed = true;
                rpc.terminate();
                // MessagePort uses null to remove its event handler.
                // eslint-disable-next-line no-restricted-syntax
                port.onmessage = null;
                port.close();
              },
            };
            this.#runtimeWorkers.add(runtimeRpc);

            rpc.receive("error", (msg) => {
              if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
                return;
              }
              log.error(msg);

              this.#alertStore.set(alertKey, {
                severity: "error",
                message: `User script runtime error: ${msg}`,
              });

              void this.#queueEmitState();
            });
          }

          const { error, userScriptDiagnostics, userScriptLogs } =
            await sendRuntime<RegistrationOutput>("registerScript", {
              projectCode,
              scriptCode: transpiledCode,
            });
          if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
            return undefined;
          }
          if (error != undefined) {
            this.#setUserScriptDiagnostics(scriptId, [
              ...userScriptDiagnostics,
              {
                source: SOURCES.Runtime,
                severity: DIAGNOSTIC_SEVERITY.Error,
                message: error,
                code: ERROR_CODES.RUNTIME,
              },
            ]);
            return;
          }
          this.#addUserScriptLogs(scriptId, userScriptLogs);
        }

        const result = await sendRuntime<ProcessMessageOutput>("processMessage", {
          message: {
            topic: msgEvent.topic,
            receiveTime: msgEvent.receiveTime,
            message: msgEvent.message,
            datatype: msgEvent.schemaName,
          },
          globalVariables,
        });
        if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
          return undefined;
        }

        timing.calls++;
        timing.totalMs += result.elapsedMs;
        timing.maxMs = Math.max(timing.maxMs, result.elapsedMs);

        const allDiagnostics = result.userScriptDiagnostics;
        if (result.error) {
          allDiagnostics.push({
            source: SOURCES.Runtime,
            severity: DIAGNOSTIC_SEVERITY.Error,
            message: result.error,
            code: ERROR_CODES.RUNTIME,
          });
        }

        this.#addUserScriptLogs(scriptId, result.userScriptLogs);

        if (allDiagnostics.length > 0) {
          this.#alertStore.set(alertKey, {
            severity: "error",
            message: `User Script ${scriptData.name} encountered an error.`,
            tip: "Open the User Scripts panel and check the Alerts tab for errors.",
          });

          this.#setUserScriptDiagnostics(scriptId, allDiagnostics);
          return;
        }

        if (!result.message) {
          this.#alertStore.set(alertKey, {
            severity: "warn",
            message: `User Script ${scriptData.name} did not produce a message.`,
            tip: "Check that all code paths in the user script return a message.",
          });
          return;
        }

        // At this point we've received a message successfully from the user script, therefore
        // we clear any previous problem from this script.
        this.#alertStore.delete(alertKey);

        return {
          topic: outputTopic,
          receiveTime: msgEvent.receiveTime,
          message: result.message,
          sizeInBytes: msgEvent.sizeInBytes,
          schemaName: outputDatatype,
        };
      };

      const terminate = () => {
        this.#alertStore.delete(alertKey);

        if (runtimeRpc) {
          if (
            activeRequests === 0 &&
            this.#isCurrentLifecycle(runtimeRpc.lifecycleGeneration) &&
            this.#runtimeWorkers.has(runtimeRpc)
          ) {
            this.#unusedRuntimeWorkers.push(runtimeRpc);
          } else {
            runtimeRpc.dispose();
            this.#runtimeWorkers.delete(runtimeRpc);
          }
          runtimeRpc = undefined;
        }
      };

      return { registration, terminate };
    };

    const messageProcessor = buildMessageProcessor();
    const blockProcessor = buildMessageProcessor();

    const result: ScriptRegistration = {
      timing,
      scriptId,
      scriptData,
      inputs: inputTopics,
      output: { name: outputTopic, schemaName: outputDatatype },
      processMessage: messageProcessor.registration,
      processBlockMessage: blockProcessor.registration,
      terminate: () => {
        messageProcessor.terminate();
        blockProcessor.terminate();
      },
    };
    state.scriptRegistrationCache.push({ scriptId, userScript, lifecycleGeneration, result });
    return result;
  }

  #getTransformWorker(): Rpc {
    if (!this.#transformRpc) {
      const lifecycleGeneration = this.#lifecycleGeneration;
      const worker = UserScriptPlayer.CreateTransformWorker();

      // The errors below persist for the lifetime of the player.
      // They are not cleared because they are irrecoverable.

      worker.onerror = (event) => {
        if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
          return;
        }
        log.error(event);

        this.#alertStore.set("worker-error", {
          severity: "error",
          message: `User Script error: ${event.message}`,
        });

        void this.#queueEmitState();
      };

      const port: MessagePort = worker.port;
      port.onmessageerror = (event) => {
        if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
          return;
        }
        log.error(event);

        this.#alertStore.set("worker-error", {
          severity: "error",
          message: `User Script error: ${String(event.data)}`,
        });

        void this.#queueEmitState();
      };
      port.start();
      const rpc = new Rpc(port);

      rpc.receive("error", (msg) => {
        if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
          return;
        }
        log.error(msg);

        this.#alertStore.set("worker-error", {
          severity: "error",
          message: `User Script error: ${msg}`,
        });

        void this.#queueEmitState();
      });

      this.#transformRpc = rpc;
      let disposed = false;
      this.#transformDispose = () => {
        if (disposed) {
          return;
        }
        disposed = true;
        rpc.terminate();
        // MessagePort uses null to remove its event handler.
        // eslint-disable-next-line no-restricted-syntax
        port.onmessage = null;
        port.close();
      };
    }
    return this.#transformRpc;
  }

  // We need to reset workers in a variety of circumstances:
  // - When a user script is updated, added or deleted
  // - When we seek (in order to reset state)
  // - When a new child player is added
  async #resetWorkersUnlocked(state: ProtectedState, lifecycleGeneration: number): Promise<void> {
    if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
      return;
    }
    if (!state.lastPlayerStateActiveData) {
      return;
    }

    // This early return is an optimization measure so that the
    // `scriptRegistrations` array is not re-defined, which will invalidate
    // downstream caches. (i.e. `this._getTopics`)
    if (state.scriptRegistrations.length === 0 && Object.entries(state.userScripts).length === 0) {
      this.#hasActiveScripts = false;
      this.timings.clear();
      return;
    }

    // teardown and cleanup any existing script registrations
    for (const scriptRegistration of state.scriptRegistrations) {
      scriptRegistration.terminate();
    }
    state.scriptRegistrations = [];
    this.#hasActiveScripts = false;
    this.#scriptRegistrationsByOutputTopic = new Map();
    this.#syncBridge?.setExcludedTopics?.(new Set());

    const rosLib = await this.#getRosLib(state);
    const typesLib = await this.#getTypesLib(state);
    if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
      return;
    }

    const allScriptRegistrations = await Promise.all(
      Object.entries(state.userScripts).map(
        async ([scriptId, userScript]) =>
          await this.#createScriptRegistration(
            scriptId,
            userScript,
            state,
            rosLib,
            typesLib,
            lifecycleGeneration,
          ),
      ),
    );
    if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
      for (const scriptRegistration of allScriptRegistrations) {
        scriptRegistration.terminate();
      }
      return;
    }

    const validScriptRegistrations: ScriptRegistration[] = [];
    const playerTopics = new Set(state.lastPlayerStateActiveData.topics.map((topic) => topic.name));
    const allScriptOutputs = new Set(
      allScriptRegistrations.map(({ scriptData }) => scriptData.outputTopic),
    );

    // Clear the output -> input map and re-populate it again with with all the script registrations
    state.inputsByOutputTopic.clear();

    this.timings.clear();
    for (const scriptRegistration of allScriptRegistrations) {
      this.timings.set(scriptRegistration.scriptId, scriptRegistration.timing);
      const { scriptData, scriptId } = scriptRegistration;

      if (!scriptData.outputTopic) {
        this.#setUserScriptDiagnostics(scriptId, [
          ...scriptData.diagnostics,
          {
            severity: DIAGNOSTIC_SEVERITY.Error,
            message: `Output topic cannot be an empty string.`,
            source: SOURCES.OutputTopicChecker,
            code: ERROR_CODES.OutputTopicChecker.NOT_UNIQUE,
          },
        ]);
        continue;
      }

      // Create diagnostic errors if more than one script outputs to the same topic
      if (state.inputsByOutputTopic.has(scriptData.outputTopic)) {
        this.#setUserScriptDiagnostics(scriptId, [
          ...scriptData.diagnostics,
          {
            severity: DIAGNOSTIC_SEVERITY.Error,
            message: `Output "${scriptData.outputTopic}" must be unique`,
            source: SOURCES.OutputTopicChecker,
            code: ERROR_CODES.OutputTopicChecker.NOT_UNIQUE,
          },
        ]);
        continue;
      }

      // Record the required input topics to service this output topic
      state.inputsByOutputTopic.set(scriptData.outputTopic, scriptData.inputTopics);

      // Create diagnostic errors if script outputs overlap with real topics
      if (playerTopics.has(scriptData.outputTopic)) {
        this.#setUserScriptDiagnostics(scriptId, [
          ...scriptData.diagnostics,
          {
            severity: DIAGNOSTIC_SEVERITY.Error,
            message: `Output topic "${scriptData.outputTopic}" is already present in the data source`,
            source: SOURCES.OutputTopicChecker,
            code: ERROR_CODES.OutputTopicChecker.EXISTING_TOPIC,
          },
        ]);
        continue;
      }

      // Filter out scripts with compilation errors
      if (hasTransformerErrors(scriptData)) {
        this.#setUserScriptDiagnostics(scriptId, scriptData.diagnostics);
        continue;
      }

      // Throw if scripts use other scripts' outputs as inputs. We should never get here because we
      // already prevent outputs from being the same as real topics in the data source, and we
      // already filter out input topics that aren't present in the data source.
      for (const input of scriptData.inputTopics) {
        if (allScriptOutputs.has(input)) {
          throw new Error(`Input "${input}" cannot equal another script's output`);
        }
      }

      validScriptRegistrations.push(scriptRegistration);
    }

    let changedTopicsRequireEmitState = false;
    state.scriptRegistrations = validScriptRegistrations;
    this.#hasActiveScripts = validScriptRegistrations.length > 0;
    this.#scriptRegistrationsByOutputTopic = new Map(
      validScriptRegistrations.map((registration) => [registration.output.name, registration]),
    );
    this.#syncBridge?.setExcludedTopics?.(new Set(this.#scriptRegistrationsByOutputTopic.keys()));
    const scriptTopics = state.scriptRegistrations.map(({ output }) => output);
    if (!_.isEqual(scriptTopics, this.#memoizedScriptTopics)) {
      this.#memoizedScriptTopics = scriptTopics;
      changedTopicsRequireEmitState = true;
    }
    const scriptDatatypes = state.scriptRegistrations.map(
      ({ scriptData: { datatypes } }) => datatypes,
    );
    if (!_.isEqual(scriptDatatypes, this.#memoizedScriptDatatypes)) {
      this.#memoizedScriptDatatypes = scriptDatatypes;
      changedTopicsRequireEmitState = true;
    }

    for (const scriptRegistration of state.scriptRegistrations) {
      this.#setUserScriptDiagnostics(scriptRegistration.scriptId, []);
    }

    // If we have new topics after processing the script registrations we need to emit a new
    // state to let downstream clients subscribe to newly available topics. This is
    // necessary because we won't emit a new state otherwise if there are no other active
    // subscriptions.
    if (changedTopicsRequireEmitState && this.#playerState?.activeData) {
      // Rebuild from upstream metadata; the previous output includes removed script topics.
      const newTopics = this.#getTopics(
        state.lastPlayerStateActiveData.topics,
        this.#memoizedScriptTopics,
      );
      const newDatatypes = this.#getDatatypes(
        state.lastPlayerStateActiveData.datatypes,
        this.#memoizedScriptDatatypes,
      );
      this.#playerState = {
        ...this.#playerState,
        activeData: {
          ...this.#playerState.activeData,
          datatypes: newDatatypes,
          topics: newTopics,
          messages: [], // Metadata-only notification. The playback update supplies the next messages.
        },
      };
      await this.#queueEmitState(lifecycleGeneration);
    }
  }

  async #getRosLib(state: ProtectedState): Promise<string> {
    if (!state.lastPlayerStateActiveData) {
      throw new Error("_getRosLib was called before `_lastPlayerStateActiveData` set");
    }

    const { topics, datatypes } = state.lastPlayerStateActiveData;
    const { didUpdate, lib } = await this.#rosLibGenerator.update({ topics, datatypes });
    if (didUpdate) {
      this.#userScriptActions.setUserScriptRosLib(lib);
    }

    return lib;
  }

  async #getTypesLib(state: ProtectedState): Promise<string> {
    if (!state.lastPlayerStateActiveData) {
      throw new Error("_getTypesLib was called before `_lastPlayerStateActiveData` set");
    }

    const { topics, datatypes } = state.lastPlayerStateActiveData;
    const { didUpdate, lib } = await this.#typesLibGenerator.update({ topics, datatypes });
    if (didUpdate) {
      this.#userScriptActions.setUserScriptTypesLib(lib);
    }

    return lib;
  }

  // invoked when our child player state changes
  async #onPlayerState(
    playerState: PlayerState,
    lifecycleGeneration: number = this.#lifecycleGeneration,
  ) {
    if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
      return;
    }

    // True zero-cost pass-through when no user scripts are configured or active:
    // bypasses #protectedState mutex, #emitLock mutex, per-message `await Promise.all([])`,
    // `.concat().sort()`, and unnecessary progress/messages cloning.
    if (
      !this.#hasUserScripts &&
      !this.#hasActiveScripts &&
      this.#userScriptIdsNeedUpdate.size === 0 &&
      this.#alertStore.size === 0 &&
      !this.#protectedState.isLocked() &&
      !this.#emitLock.isLocked() &&
      this.#passthroughEmitPromise == undefined
    ) {
      const { activeData } = playerState;
      let outState: PlayerState;
      if (!activeData) {
        outState = playerState;
      } else {
        this.#passthroughActiveData = activeData;
        const { messages, datatypes } = activeData;
        for (const msg of messages) {
          this.#lastMessageByInputTopic.set(msg.topic, msg);
        }
        let mergedDatatypes = this.#lastPassthroughDatatypesOutput;
        if (this.#lastPassthroughDatatypesInput !== datatypes || mergedDatatypes == undefined) {
          mergedDatatypes = this.#getDatatypes(datatypes, this.#memoizedScriptDatatypes);
          this.#lastPassthroughDatatypesInput = datatypes;
          this.#lastPassthroughDatatypesOutput = mergedDatatypes;
        }
        outState =
          mergedDatatypes === datatypes
            ? playerState
            : {
                ...playerState,
                activeData: {
                  ...activeData,
                  datatypes: mergedDatatypes,
                },
              };
      }
      this.#playerState = outState;
      const listener = this.#listener;
      if (listener && this.#isCurrentLifecycle(lifecycleGeneration)) {
        const emitPromise = listener(outState);
        this.#passthroughEmitPromise = emitPromise;
        try {
          await emitPromise;
        } finally {
          if (this.#passthroughEmitPromise === emitPromise) {
            this.#passthroughEmitPromise = undefined;
          }
        }
      }
      return;
    }

    try {
      const globalVariables = this.#globalVariables;
      const { activeData } = playerState;
      if (!activeData) {
        if (this.#isCurrentLifecycle(lifecycleGeneration)) {
          this.#playerState = playerState;
        }
        return;
      }

      if (this.#totalTimeMetric == undefined) {
        this.#totalTimeMetric = this.#perfRegistry?.registerMetric({
          name: "User scripts (total)",
          unit: "ms per frame",
        });
      }
      using $timer =
        this.#totalTimeMetric != undefined
          ? this.#perfRegistry?.scopeTimer(this.#totalTimeMetric)
          : undefined;
      void $timer;

      const { messages, topics, datatypes } = activeData;

      // If we do not have active player data from a previous call, then our
      // player just spun up, meaning we should re-run our user scripts in case
      // they have inputs that now exist in the current player context.
      const newPlayerState = await this.#protectedState.runExclusive(async (state) => {
        if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
          return undefined;
        }
        if (this.#passthroughActiveData != undefined) {
          state.lastPlayerStateActiveData = this.#passthroughActiveData;
          this.#passthroughActiveData = undefined;
        }
        if (!state.lastPlayerStateActiveData) {
          state.lastPlayerStateActiveData = activeData;
          await this.#resetWorkersUnlocked(state, lifecycleGeneration);
          if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
            return undefined;
          }
          this.#setSubscriptionsUnlocked(this.#subscriptions, state);
        } else {
          // Reset script state after seeking
          let shouldReset =
            activeData.lastSeekTime !== state.lastPlayerStateActiveData.lastSeekTime;

          // When topics or datatypes change we also need to re-build the scripts so we clear the cache
          if (
            activeData.topics !== state.lastPlayerStateActiveData.topics ||
            activeData.datatypes !== state.lastPlayerStateActiveData.datatypes
          ) {
            shouldReset = true;
            state.scriptRegistrationCache = [];
          }

          state.lastPlayerStateActiveData = activeData;
          if (shouldReset) {
            await this.#resetWorkersUnlocked(state, lifecycleGeneration);
            if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
              return undefined;
            }
          }
        }

        const allDatatypes = this.#getDatatypes(datatypes, this.#memoizedScriptDatatypes);

        /**
         * if scripts have been updated we need to add their previous input messages
         * to our list of messages to be parsed so that subscribers can refresh with
         * the new output topic messages
         */
        const inputTopicsForRecompute = new Set<string>();

        for (const userScriptId of this.#userScriptIdsNeedUpdate) {
          const scriptRegistration = state.scriptRegistrations.find(
            ({ scriptId }) => scriptId === userScriptId,
          );
          if (!scriptRegistration) {
            continue;
          }
          const inputTopics = scriptRegistration.inputs;

          for (const topic of inputTopics) {
            inputTopicsForRecompute.add(topic);
          }
        }

        // remove topics that already have messages in state, because we won't need to take their last message to process
        // this also removes possible duplicate messages to be parsed
        for (const message of messages) {
          inputTopicsForRecompute.delete(message.topic);
        }

        const messagesForRecompute: MessageEvent[] = [];
        for (const topic of inputTopicsForRecompute) {
          const messageForRecompute = this.#lastMessageByInputTopic.get(topic);
          if (messageForRecompute) {
            messagesForRecompute.push(messageForRecompute);
          }
        }

        this.#userScriptIdsNeedUpdate.clear();

        for (const message of messages) {
          this.#lastMessageByInputTopic.set(message.topic, message);
        }

        // Skip per-message async Promise.all([]) and array concat/sort when there are no
        // registered scripts producing output messages.
        let currentFrameMessages: readonly MessageEvent[];
        if (state.scriptRegistrations.length === 0) {
          currentFrameMessages = messages;
        } else {
          // These are new messages generated from input messages
          const computed = await this.#getMessages(
            messages,
            globalVariables,
            state.scriptRegistrations,
          );
          if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
            return undefined;
          }

          // These are messages generated from previously saved messages on input topics
          const recomputed = await this.#getMessages(
            messagesForRecompute,
            globalVariables,
            state.scriptRegistrations,
          );
          if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
            return undefined;
          }

          // The current frame messages are the input messages + recomputed + computed sorted by
          // receive time
          currentFrameMessages =
            computed.length === 0 && recomputed.length === 0
              ? messages
              : messages
                  .concat(recomputed)
                  .concat(computed)
                  .sort((a, b) => compare(a.receiveTime, b.receiveTime));
        }

        let playerProgress = playerState.progress;
        if (playerProgress.messageCache && state.scriptRegistrations.length > 0) {
          const newBlocks = await this.#getBlocks(
            playerProgress.messageCache.blocks,
            globalVariables,
            state.scriptRegistrations,
          );
          if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
            return undefined;
          }

          if (newBlocks !== playerProgress.messageCache.blocks) {
            playerProgress = {
              ...playerProgress,
              messageCache: {
                startTime: playerProgress.messageCache.startTime,
                blocks: newBlocks,
              },
            };
          }
        }

        return {
          ...playerState,
          progress: playerProgress,
          activeData: {
            ...activeData,
            messages: currentFrameMessages,
            topics: this.#getTopics(topics, this.#memoizedScriptTopics),
            datatypes: allDatatypes,
          },
        };
      });

      if (newPlayerState == undefined || !this.#isCurrentLifecycle(lifecycleGeneration)) {
        return;
      }
      this.#playerState = newPlayerState;

      // clear any previous problem we had from making a new player state
      this.#alertStore.delete("player-state-update");
    } catch (e: unknown) {
      if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
        return;
      }
      const err = e as Error;
      this.#alertStore.set("player-state-update", {
        severity: "error",
        message: err.message,
        error: err,
      });

      this.#playerState = playerState;
    } finally {
      await this.#queueEmitState(lifecycleGeneration);
    }
  }

  async #queueEmitState(lifecycleGeneration: number = this.#lifecycleGeneration) {
    if (!this.#isCurrentLifecycle(lifecycleGeneration)) {
      return;
    }
    if (this.#passthroughEmitPromise != undefined) {
      await this.#passthroughEmitPromise.catch(() => {});
    }
    // Wrap in mutex in case the emitState triggered by changed script registrations happens
    // to run at the same time as an emitstate triggered by the underlying player.
    await this.#emitLock.runExclusive(async () => {
      if (!this.#isCurrentLifecycle(lifecycleGeneration) || !this.#playerState) {
        return;
      }

      // only augment child alerts if we have our own alerts
      // if neither child or parent have alerts we do nothing
      let problems = this.#playerState.problems;
      if (this.#alertStore.size > 0) {
        problems = (problems ?? []).concat(Array.from(this.#alertStore.values()));
      }

      const playerState: PlayerState = {
        ...this.#playerState,
        problems,
      };

      if (this.#listener && this.#isCurrentLifecycle(lifecycleGeneration)) {
        await this.#listener(playerState);
      }
    });
  }

  public setListener(listener: (_: PlayerState) => Promise<void>): void {
    this.#listener = listener;

    // Delay _player.setListener until our setListener is called because setListener in some cases
    // triggers initialization logic and remote requests. This is an unfortunate API behavior and
    // naming choice, but it's better for us not to do trigger this logic in the constructor.
    this.#player.setListener(async (state) => {
      const lifecycleGeneration = this.#lifecycleGeneration;
      await this.#onPlayerState(state, lifecycleGeneration);
    });
  }

  public setSubscriptions(subscriptions: SubscribePayload[]): void {
    this.#subscriptions = subscriptions;
    if (!this.#hasUserScripts && !this.#hasActiveScripts && !this.#protectedState.isLocked()) {
      this.#scriptSubscriptions = getPreloadTypes(subscriptions);
      this.#player.setSubscriptions(subscriptions);
      return;
    }
    this.#protectedState
      .runExclusive(async (state) => {
        this.#setSubscriptionsUnlocked(subscriptions, state);
      })
      .catch((err: unknown) => {
        log.error(err);
        reportError(err as Error);
      });
  }

  #setSubscriptionsUnlocked(subscriptions: SubscribePayload[], state: ProtectedState): void {
    this.#scriptSubscriptions = getPreloadTypes(subscriptions);
    this.#player.setSubscriptions(
      remapVirtualSubscriptions(subscriptions, state.inputsByOutputTopic),
    );
  }

  public subscribeMessageRange(args: SubscribeMessageRangeArgs): (() => void) | undefined {
    const scriptRegistration = this.#scriptRegistrationsByOutputTopic.get(args.topic);
    if (scriptRegistration != undefined) {
      if (args.skipUserScripts === true) {
        return undefined;
      }
      return this.#subscribeScriptMessageRange(args, scriptRegistration);
    }
    return this.#player.subscribeMessageRange?.(args);
  }

  #subscribeScriptMessageRange(
    args: SubscribeMessageRangeArgs,
    scriptRegistration: ScriptRegistration,
  ): (() => void) | undefined {
    const subscribeMessageRange = this.#player.subscribeMessageRange;
    const inputTopics = _.uniq(scriptRegistration.inputs);
    if (subscribeMessageRange == undefined || inputTopics.length === 0) {
      return undefined;
    }

    let aborted = false;
    let pendingInputs = inputTopics.length;
    let emitted = false;
    const inputMessagesByTopic = new Map<string, MessageEvent[]>();
    const unsubscribes: (() => void)[] = [];
    const globalVariables = this.#globalVariables;
    const isAborted = () => aborted;

    const maybeEmitOutputRange = () => {
      if (aborted || emitted || pendingInputs !== 0) {
        return;
      }
      emitted = true;
      const inputMessages = inputTopics
        .flatMap((topic) => inputMessagesByTopic.get(topic) ?? [])
        .sort((a, b) => compare(a.receiveTime, b.receiveTime));

      const handleCallbackError = (err: unknown) => {
        log.warn(`User script message range subscription failed: ${String(err)}`);
        aborted = true;
        for (const unsubscribe of unsubscribes) {
          unsubscribe();
        }
      };
      try {
        void Promise.resolve(
          args.onNewRangeIterator(
            this.#scriptMessageRangeIterator(
              inputMessages,
              scriptRegistration,
              globalVariables,
              () => aborted,
            ),
          ),
        ).catch(handleCallbackError);
      } catch (err) {
        handleCallbackError(err);
      }
    };

    const handleInputMessages = (inputTopic: string, inputMessages: MessageEvent[]) => {
      inputMessagesByTopic.set(inputTopic, inputMessages);
      pendingInputs--;
      maybeEmitOutputRange();
    };

    for (const inputTopic of inputTopics) {
      const unsubscribe = this.#subscribeScriptInputRange(
        args,
        inputTopic,
        isAborted,
        handleInputMessages,
      );

      if (unsubscribe == undefined) {
        aborted = true;
        for (const existingUnsubscribe of unsubscribes) {
          existingUnsubscribe();
        }
        return undefined;
      }
      unsubscribes.push(unsubscribe);
    }

    return () => {
      aborted = true;
      for (const unsubscribe of unsubscribes) {
        unsubscribe();
      }
    };
  }

  #subscribeScriptInputRange(
    args: SubscribeMessageRangeArgs,
    inputTopic: string,
    isAborted: () => boolean,
    onInputMessages: (inputTopic: string, inputMessages: MessageEvent[]) => void,
  ): (() => void) | undefined {
    return this.#player.subscribeMessageRange?.({
      topic: inputTopic,
      timeRange: args.timeRange,
      // Script inputs are aggregated before the output iterator is emitted, so they must finish.
      receiveLiveData: false,
      onNewRangeIterator: async (iterator) => {
        const inputMessages: MessageEvent[] = [];
        try {
          for await (const batch of iterator) {
            if (isAborted()) {
              return;
            }
            inputMessages.push(...batch);
          }
        } catch (err: unknown) {
          log.warn(`User script input range subscription failed: ${String(err)}`);
        } finally {
          onInputMessages(inputTopic, inputMessages);
        }
      },
    });
  }

  async *#scriptMessageRangeIterator(
    inputMessages: readonly MessageEvent[],
    scriptRegistration: ScriptRegistration,
    globalVariables: GlobalVariables,
    isAborted: () => boolean,
  ): AsyncIterableIterator<readonly MessageEvent[]> {
    let outputMessages: MessageEvent[] = [];
    for (const messageEvent of inputMessages) {
      if (isAborted()) {
        return;
      }
      const outputMessage = await scriptRegistration.processBlockMessage(
        messageEvent,
        globalVariables,
      );
      if (outputMessage == undefined) {
        continue;
      }
      outputMessages.push(outputMessage);
      if (outputMessages.length >= USER_SCRIPT_RANGE_BATCH_SIZE) {
        yield outputMessages;
        outputMessages = [];
      }
    }

    if (!isAborted() && outputMessages.length > 0) {
      yield outputMessages;
    }
  }

  // Returning the stored promise preserves the underlying Player.close() completion semantics.
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  public close(): Promise<void> {
    this.#desiredLifecycleOpen = false;
    this.#closePromise ??= this.#ensureLifecycle();
    return this.#closePromise;
  }

  async #closeImpl(): Promise<void> {
    const closeGeneration = this.#beginLifecycle("closed");
    this.#playerState = undefined;
    this.#hasActiveScripts = false;
    this.#passthroughActiveData = undefined;
    this.#lastPassthroughDatatypesInput = undefined;
    this.#lastPassthroughDatatypesOutput = undefined;
    const transformRpc = this.#transformRpc;
    const transformDispose = this.#transformDispose;
    const results = await Promise.allSettled([
      this.#protectedState.runExclusive(async (state) => {
        if (!this.#lifecycleClosed || closeGeneration !== this.#lifecycleGeneration) {
          return;
        }
        for (const scriptRegistration of state.scriptRegistrations) {
          scriptRegistration.terminate();
        }
        state.scriptRegistrations = [];
        state.scriptRegistrationCache = [];
        state.lastPlayerStateActiveData = undefined;
        state.inputsByOutputTopic.clear();
        this.#scriptRegistrationsByOutputTopic = new Map();
        this.#syncBridge?.setExcludedTopics?.(new Set());
        this.#memoizedScriptDatatypes = [];
        this.#memoizedScriptTopics = [];
        this.#lastMessageByInputTopic.clear();
        this.#userScriptIdsNeedUpdate.clear();
        this.#lastBlockRequest = { result: [] };
      }),
      Promise.resolve().then(async () => {
        await this.#player.close();
      }),
      Promise.resolve().then(async () => {
        if (transformRpc == undefined) {
          return;
        }

        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await race([
            transformRpc.send("close"),
            new Promise<void>((resolve) => {
              timeout = setTimeout(resolve, TRANSFORM_WORKER_CLOSE_TIMEOUT_MS);
            }),
          ]);
        } finally {
          if (timeout != undefined) {
            clearTimeout(timeout);
          }
          // Reject any request that outlived the close acknowledgement/deadline so it cannot keep
          // this player generation reachable indefinitely.
          transformDispose?.();
        }
      }),
    ]);

    if (this.#transformRpc === transformRpc) {
      // A later reOpen may lazily create a fresh worker; do not retain the closed RPC generation.
      this.#transformRpc = undefined;
      this.#transformDispose = undefined;
    }

    this.timings.clear();
    if (this.#totalTimeMetric != undefined) {
      this.#perfRegistry?.unregisterMetric(this.#totalTimeMetric);
      this.#totalTimeMetric = undefined;
    }

    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed != undefined) {
      throw failed.reason instanceof Error
        ? failed.reason
        : new Error("UserScriptPlayer close failed");
    }
  }

  public getMetadata(): ReadonlyArray<Readonly<Metadata>> {
    return this.#player.getMetadata?.() ?? Object.freeze([]);
  }

  public setPublishers(publishers: AdvertiseOptions[]): void {
    this.#player.setPublishers(publishers);
  }

  public setParameter(key: string, value: ParameterValue): void {
    this.#player.setParameter(key, value);
  }

  public publish(request: PublishPayload): void {
    this.#player.publish(request);
  }

  public async callService(service: string, request: unknown): Promise<unknown> {
    return await this.#player.callService(service, request);
  }

  public async fetchAsset(uri: string): Promise<Asset> {
    if (this.#player.fetchAsset) {
      return await this.#player.fetchAsset(uri);
    }
    throw Error("Player does not support fetching assets");
  }

  public startPlayback(): void {
    this.#player.startPlayback?.();
  }

  public pausePlayback(): void {
    this.#player.pausePlayback?.();
  }

  public playUntil(time: Time): void {
    if (this.#player.playUntil) {
      this.#player.playUntil(time);
      return;
    }
    this.#player.seekPlayback?.(time);
  }

  public setPlaybackSpeed(speed: PlaybackSpeed): void {
    this.#player.setPlaybackSpeed?.(speed);
  }

  public seekPlayback(time: Time): void {
    this.#player.seekPlayback?.(time);
  }
}
