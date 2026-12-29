// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as _ from "lodash-es";

import { MutexLocked } from "@foxglove/den/async";
import { Time } from "@foxglove/rostime";
import { Immutable, Metadata, ParameterValue } from "@foxglove/studio";
import { Asset } from "@foxglove/studio-base/components/PanelExtensionAdapter";
import { GlobalVariables } from "@foxglove/studio-base/hooks/useGlobalVariables";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import {
  AdvertiseOptions,
  MessageEvent,
  PlaybackSpeed,
  Player,
  PlayerState,
  PublishPayload,
  SubscribeMessageRangeArgs,
  SubscribePayload,
} from "@foxglove/studio-base/players/types";
import type {
  MultiTopicRangeReaderFn,
  PlaybackSyncBridge,
} from "@foxglove/studio-base/services/videoSync/types";

import { AliasingStateProcessor } from "./AliasingStateProcessor";
import { IStateProcessor } from "./IStateProcessor";
import { NoopStateProcessor } from "./NoopStateProcessor";
import {
  StateFactoryInput,
  StateProcessorFactory,
  TopicAliasFunctions,
} from "./StateProcessorFactory";

export type { TopicAliasFunctions };

/**
 * This is a player that wraps an underlying player and applies aliases to all topic names
 * in data emitted from the player.
 *
 * Aliases that alias input topics to other input topics or that request conflicting
 * aliases from multiple input topics to the same output topic are disallowed and flagged
 * as player problems
 */
export class TopicAliasingPlayer implements Player {
  readonly #player: Player;

  #inputs: Immutable<StateFactoryInput>;
  #aliasedSubscriptions: undefined | SubscribePayload[];
  #subscriptions: SubscribePayload[] = [];

  // True if no aliases are active and we can pass calls directly through to the
  // underlying player.
  #skipAliasing: boolean;

  #stateProcessorFactory: StateProcessorFactory = new StateProcessorFactory();
  #stateProcessor: IStateProcessor = new NoopStateProcessor();

  #lastPlayerState?: PlayerState;

  // We only want to be emitting one state at a time however we also queue emits from global
  // variable updates which can happen at a different time to new state from the wrapped player. The
  // mutex prevents invoking the listener concurrently when aliasing is active; when aliasing is
  // skipped, a lightweight boolean guard avoids per-tick MutexLocked promise allocations.
  #listener?: MutexLocked<(state: PlayerState) => Promise<void>>;
  #rawListener?: (state: PlayerState) => Promise<void>;
  #directEmitting = false;

  public constructor(player: Player) {
    this.#player = player;
    this.#skipAliasing = true;
    this.#inputs = {
      aliasFunctions: [],
      topics: undefined,
      variables: {},
    };
  }

  public getMetadata(): ReadonlyArray<Readonly<Metadata>> {
    return this.#player.getMetadata?.() ?? Object.freeze([]);
  }

  public setListener(listener: (playerState: PlayerState) => Promise<void>): void {
    this.#rawListener = listener;
    this.#listener = new MutexLocked(listener);

    this.#player.setListener(async (state) => {
      await this.#onPlayerState(state);
    });
  }

  public setAliasFunctions(aliasFunctions: Immutable<TopicAliasFunctions>): void {
    this.#inputs = { ...this.#inputs, aliasFunctions };
    this.#skipAliasing = aliasFunctions.length === 0;
  }

  public setPlaybackSyncBridge(bridge?: PlaybackSyncBridge): boolean {
    if (bridge == undefined) {
      this.#player.setPlaybackSyncBridge?.(undefined);
      return false;
    }

    const expandVideoMessages = (
      videoMessages: readonly MessageEvent<CompressedVideo>[],
    ): readonly MessageEvent<CompressedVideo>[] => {
      if (this.#skipAliasing || !(this.#stateProcessor instanceof AliasingStateProcessor)) {
        return videoMessages;
      }
      return this.#stateProcessor.aliasMessages(
        videoMessages,
      ) as readonly MessageEvent<CompressedVideo>[];
    };

    const wrappedBridge: PlaybackSyncBridge = {
      isActive: () => bridge.isActive(),
      getEpoch: bridge.getEpoch?.bind(bridge),
      setPausedMode: bridge.setPausedMode?.bind(bridge),
      flushExactPausedFrame: bridge.flushExactPausedFrame?.bind(bridge),
      tryInstantSeek: bridge.tryInstantSeek?.bind(bridge),
      tryWarmForwardStep: bridge.tryWarmForwardStep
        ? (time, messages) => bridge.tryWarmForwardStep!(time, expandVideoMessages(messages))
        : undefined,
      getManagedVideoTopics: () => {
        const requested = bridge.getManagedVideoTopics();
        if (this.#skipAliasing || !(this.#stateProcessor instanceof AliasingStateProcessor)) {
          return requested;
        }
        const sourceTopics = new Set<string>();
        for (const topic of requested) {
          for (const sourceTopic of this.#stateProcessor.getSourceTopicsForAlias(topic)) {
            sourceTopics.add(sourceTopic);
          }
        }
        return sourceTopics;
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
              if (this.#skipAliasing || !(this.#stateProcessor instanceof AliasingStateProcessor)) {
                return await reader(args);
              }
              if (args.topics.length === 0) {
                return [];
              }
              const sourceTopics = new Set<string>();
              const sourceToRequested = new Map<string, string[]>();
              const seenRequested = new Set<string>();
              for (const requestedTopic of args.topics) {
                if (seenRequested.has(requestedTopic)) {
                  continue;
                }
                seenRequested.add(requestedTopic);
                for (const sourceTopic of this.#stateProcessor.getSourceTopicsForAlias(
                  requestedTopic,
                )) {
                  sourceTopics.add(sourceTopic);
                  let targets = sourceToRequested.get(sourceTopic);
                  if (targets == undefined) {
                    targets = [];
                    sourceToRequested.set(sourceTopic, targets);
                  }
                  targets.push(requestedTopic);
                }
              }
              if (sourceTopics.size === 0) {
                return [];
              }
              const sourceMessages = await reader({
                ...args,
                topics: Array.from(sourceTopics),
              });
              if (sourceMessages == undefined) {
                return undefined;
              }
              const expanded: MessageEvent[] = [];
              for (const msg of sourceMessages) {
                const targets = sourceToRequested.get(msg.topic);
                if (targets == undefined || targets.length === 0) {
                  continue;
                }
                for (const targetTopic of targets) {
                  expanded.push(targetTopic === msg.topic ? msg : { ...msg, topic: targetTopic });
                }
              }
              return expanded;
            };
            bridge.setMultiTopicRangeReader?.(wrappedReader);
          }
        : undefined,
      onDiscontinuity: (reason, targetTimeNs) => bridge.onDiscontinuity(reason, targetTimeNs),
      onSeekBackfill: (epoch, targetTimeNs, videoMessages) => {
        bridge.onSeekBackfill(epoch, targetTimeNs, expandVideoMessages(videoMessages));
      },
      onSpeedChange: (speed) => bridge.onSpeedChange(speed),
      onPlaybackStateChange: (state) => {
        bridge.onPlaybackStateChange(state);
      },
      planNextTarget: (args) => bridge.planNextTarget(args),
      pushLookaheadMessages: (args) => {
        bridge.pushLookaheadMessages({
          ...args,
          videoMessages: expandVideoMessages(args.videoMessages),
        });
      },
      preparePresentation: async (args) => await bridge.preparePresentation(args),
    };
    return this.#player.setPlaybackSyncBridge?.(wrappedBridge) === true;
  }

  public async close(): Promise<void> {
    await this.#player.close();
  }

  public setSubscriptions(subscriptions: SubscribePayload[]): void {
    this.#subscriptions = subscriptions;
    if (this.#skipAliasing) {
      this.#aliasedSubscriptions = subscriptions;
      this.#player.setSubscriptions(subscriptions);
      return;
    }
    this.#aliasedSubscriptions = this.#stateProcessor.aliasSubscriptions(subscriptions);
    this.#player.setSubscriptions(this.#aliasedSubscriptions);
  }

  public subscribeMessageRange(args: SubscribeMessageRangeArgs): (() => void) | undefined {
    const subscribeMessageRange = this.#player.subscribeMessageRange;
    if (subscribeMessageRange == undefined) {
      return undefined;
    }
    if (this.#skipAliasing) {
      return subscribeMessageRange.call(this.#player, args);
    }

    const aliasedSubscription = this.#stateProcessor.aliasSubscriptions([{ topic: args.topic }])[0];
    const sourceTopic = aliasedSubscription?.topic ?? args.topic;
    return subscribeMessageRange.call(this.#player, {
      ...args,
      topic: sourceTopic,
      onNewRangeIterator: async (iterator) => {
        await args.onNewRangeIterator(aliasRangeIterator(iterator, sourceTopic, args.topic));
      },
    });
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

  public startPlayback?(): void {
    this.#player.startPlayback?.();
  }

  public pausePlayback?(): void {
    this.#player.pausePlayback?.();
  }

  public seekPlayback?(time: Time): void {
    this.#player.seekPlayback?.(time);
  }

  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  public enableRepeatPlayback(enable: boolean): void {
    this.#player.enableRepeatPlayback?.(enable);
  }

  public playUntil?(time: Time): void {
    if (this.#player.playUntil) {
      this.#player.playUntil(time);
      return;
    }
    this.#player.seekPlayback?.(time);
  }

  public setPlaybackSpeed?(speedFraction: PlaybackSpeed): void {
    this.#player.setPlaybackSpeed?.(speedFraction);
  }

  public setGlobalVariables(globalVariables: GlobalVariables): void {
    this.#player.setGlobalVariables(globalVariables);

    // Set this before the lastPlayerstate skip below so we have global variables when
    // a player state is provided later.
    this.#inputs = { ...this.#inputs, variables: globalVariables };

    // We can skip re-processing if we don't have any alias functions setup or we have not
    // had any player state provided yet. The player state handler onPlayerState will handle alias
    // function processing when it is called.
    if (
      this.#skipAliasing ||
      this.#lastPlayerState == undefined ||
      this.#inputs.topics == undefined
    ) {
      return;
    }

    const stateProcessor = this.#stateProcessorFactory.buildStateProcessor(this.#inputs);

    // If we have a new state processor, it means something about the aliases has changed and we
    // need to re-process the existing player state
    const shouldReprocess = stateProcessor !== this.#stateProcessor;
    this.#stateProcessor = stateProcessor;

    // If we have a new processor we might also have new subscriptions for downstream
    if (shouldReprocess) {
      this.#resetSubscriptions();
    }

    // Re-process the last player state if the processor has changed since we might have new downstream topics
    // for panels to subscribe or get new re-mapped messages.
    //
    // Skip this if we are playing and allow the next player state update to handle this to avoid
    // these emits interfering with player state updates. It does assume the player is emitting
    // state relatively quickly when playing so the new aliases are injected. If this assumption
    // changes this bail might need revisiting.
    if (shouldReprocess && this.#lastPlayerState.activeData?.isPlaying === false) {
      void this.#onPlayerState(this.#lastPlayerState);
    }
  }

  public async fetchAsset(uri: string, etag?: string): Promise<Asset> {
    if (this.#player.fetchAsset) {
      return await this.#player.fetchAsset(uri, etag);
    }
    throw Error("Player does not support fetching assets");
  }

  async #onPlayerState(playerState: PlayerState) {
    // True zero-cost pass-through when no alias functions are active: avoid MutexLocked promise
    // allocations per tick while preserving non-reentrant emit semantics.
    if (
      this.#skipAliasing &&
      this.#rawListener != undefined &&
      this.#listener?.isLocked() !== true
    ) {
      if (this.#directEmitting) {
        return;
      }
      this.#directEmitting = true;
      try {
        await this.#rawListener(playerState);
      } finally {
        this.#directEmitting = false;
      }
      return;
    }

    // If we are already emitting a player state, avoid emitting another one
    // This is a guard against global variable emits
    if (this.#directEmitting || this.#listener?.isLocked() === true) {
      return;
    }

    return await this.#listener?.runExclusive(async (listener) => {
      if (this.#skipAliasing) {
        await listener(playerState);
        return;
      }

      // The player topics have changed so we need to re-build the aliases because player topics
      // are an input to the alias functions.
      if (playerState.activeData?.topics !== this.#inputs.topics) {
        this.#inputs = { ...this.#inputs, topics: playerState.activeData?.topics };
        const stateProcessor = this.#stateProcessorFactory.buildStateProcessor(this.#inputs);

        // if the state processor is changed, then we might need to re-process subscriptions since
        // we might now be able to produce new subscriptions
        if (this.#stateProcessor !== stateProcessor) {
          this.#stateProcessor = stateProcessor;
          this.#resetSubscriptions();
        }
      }

      // remember the last player state so we can re-use it when global variables are set
      this.#lastPlayerState = playerState;

      // Process the player state using the latest aliases
      const newState = this.#stateProcessor.process(playerState, this.#subscriptions);
      await listener(newState);
    });
  }

  /**
   * Re-calculate the subscriptions using the latest state processor. If the subscriptions have
   * changed then call setSubscriptions on the wrapped player.
   */
  #resetSubscriptions() {
    const aliasedSubscriptions = this.#stateProcessor.aliasSubscriptions(this.#subscriptions);
    if (!_.isEqual(this.#aliasedSubscriptions, aliasedSubscriptions)) {
      this.#aliasedSubscriptions = aliasedSubscriptions;
      this.#player.setSubscriptions(aliasedSubscriptions);
    }
  }

  public reOpen(): void {
    this.#player.reOpen();
  }
}

async function* aliasRangeIterator(
  iterator: AsyncIterable<readonly MessageEvent[]>,
  sourceTopic: string,
  requestedTopic: string,
): AsyncIterableIterator<readonly MessageEvent[]> {
  for await (const batch of iterator) {
    yield batch.map((messageEvent) =>
      messageEvent.topic === sourceTopic
        ? { ...messageEvent, topic: requestedTopic }
        : messageEvent,
    );
  }
}
