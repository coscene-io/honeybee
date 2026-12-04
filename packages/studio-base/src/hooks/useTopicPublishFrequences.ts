// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useMemo, useRef } from "react";

import { subtract as subtractTimes, areEqual, fromMillis, Time, toSec } from "@foxglove/rostime";
import { Immutable } from "@foxglove/studio";
import {
  MessagePipelineContext,
  useMessagePipeline,
} from "@foxglove/studio-base/components/MessagePipeline";
import { PlayerCapabilities, TopicStats } from "@foxglove/studio-base/players/types";

const EMPTY_TOPIC_STATS = new Map<string, TopicStats>();
const LIVE_UPDATE_INTERVAL_MS = 1_000;

// Empirically this seems to strike a good balance between stable values
// and reasonably quick reactions to change.
export function smoothTopicFrequency(oldValue: undefined | number, newValue: number): number {
  return 0.7 * (oldValue ?? newValue) + 0.3 * newValue;
}

export function calculateStaticTopicFrequency(
  numMessages: number,
  firstMessageTime: undefined | Time,
  lastMessageTime: undefined | Time,
  duration: Time,
): undefined | number {
  // Message count but no timestamps, use the full connection duration
  if (firstMessageTime == undefined || lastMessageTime == undefined) {
    const durationSec = toSec(duration);
    if (durationSec > 0) {
      return numMessages / durationSec;
    } else {
      return undefined;
    }
  }

  // Not enough messages or time span to calculate a frequency
  if (numMessages < 2 || areEqual(firstMessageTime, lastMessageTime)) {
    return undefined;
  }

  const topicDurationSec = toSec(subtractTimes(lastMessageTime, firstMessageTime));
  if (topicDurationSec > 0) {
    return (numMessages - 1) / topicDurationSec;
  } else {
    return undefined;
  }
}

export function calculateLiveTopicFrequency(
  numMessages: number,
  duration: Time,
): number | undefined {
  const durationSec = toSec(duration);

  return durationSec > 0 ? numMessages / durationSec : undefined;
}

const selectHasCurrentTime = ({ playerState }: MessagePipelineContext) =>
  playerState.activeData?.currentTime != undefined;
const selectStartTime = ({ playerState }: MessagePipelineContext) =>
  playerState.activeData?.startTime;
const selectEndTime = ({ playerState }: MessagePipelineContext) => playerState.activeData?.endTime;
const selectTopicStats = (ctx: MessagePipelineContext) =>
  ctx.playerState.activeData?.topicStats ?? EMPTY_TOPIC_STATS;
const selectPlayerIsStaticSource = (ctx: MessagePipelineContext) =>
  ctx.playerState.capabilities.includes(PlayerCapabilities.playbackControl);
const selectPlayerId = (ctx: MessagePipelineContext) => ctx.playerState.playerId;

export type TopicFrequencyStatSample = {
  time: Time;
  count: number;
  frequency: undefined | number;
};

type FrequenciesByTopic = Record<string, undefined | number>;
const EMPTY_FREQUENCIES: FrequenciesByTopic = {};

/**
 * Computes publish frequencies per topic.
 * - For static playback sources, frequencies are derived once from `topicStats` + duration
 *   without subscribing to `currentTime` (0 re-renders per playback frame).
 * - For live sources, running-average updates are throttled to 1 Hz so consumers avoid
 *   per-frame object churn and deep-equality recomputation.
 */
export function useTopicPublishFrequencies(): Immutable<FrequenciesByTopic> {
  const hasCurrentTime = useMessagePipeline(selectHasCurrentTime);
  const startTime = useMessagePipeline(selectStartTime);
  const endTime = useMessagePipeline(selectEndTime);
  const topicStats = useMessagePipeline(selectTopicStats);
  const playerIsStaticSource = useMessagePipeline(selectPlayerIsStaticSource);
  const playerId = useMessagePipeline(selectPlayerId);
  const duration = useMemo(
    () => (endTime && startTime ? subtractTimes(endTime, startTime) : { sec: 0, nsec: 0 }),
    [endTime, startTime],
  );

  const samplesByTopic = useMemo<Record<string, TopicFrequencyStatSample>>(() => ({}), [playerId]);

  const liveThrottleRef = useRef<{
    playerId: string;
    lastSampleMs: number | undefined;
    result: FrequenciesByTopic;
  }>({
    playerId,
    lastSampleMs: undefined,
    result: EMPTY_FREQUENCIES,
  });

  const frequencies = useMemo(() => {
    if (!hasCurrentTime) {
      return EMPTY_FREQUENCIES;
    }

    if (playerIsStaticSource) {
      const result: FrequenciesByTopic = {};
      for (const [topic, stat] of topicStats) {
        // For a static source we calculate frequency across all messages.
        result[topic] = calculateStaticTopicFrequency(
          stat.numMessages,
          stat.firstMessageTime,
          stat.lastMessageTime,
          duration,
        );
      }
      return result;
    }

    const nowMs = Date.now();
    if (liveThrottleRef.current.playerId !== playerId) {
      liveThrottleRef.current = {
        playerId,
        lastSampleMs: undefined,
        result: EMPTY_FREQUENCIES,
      };
    }

    if (
      liveThrottleRef.current.lastSampleMs != undefined &&
      nowMs - liveThrottleRef.current.lastSampleMs < LIVE_UPDATE_INTERVAL_MS
    ) {
      return liveThrottleRef.current.result;
    }

    const currentTime = fromMillis(nowMs);
    const result: FrequenciesByTopic = {};
    for (const [topic, stat] of topicStats) {
      // For a live source we calculate a running average of frequency.
      const sample = samplesByTopic[topic];
      if (sample == undefined) {
        samplesByTopic[topic] = {
          time: currentTime,
          count: stat.numMessages,
          frequency: undefined,
        };
      } else {
        const messageDelta = stat.numMessages - sample.count;
        if (messageDelta > 0) {
          const timeDelta = subtractTimes(currentTime, sample.time);
          const newFrequency = calculateLiveTopicFrequency(messageDelta, timeDelta);
          if (newFrequency != undefined) {
            const smoothedFrequency = smoothTopicFrequency(sample.frequency, newFrequency);
            sample.frequency = smoothedFrequency;
            sample.count = stat.numMessages;
            sample.time = currentTime;
          }
        }
        result[topic] = sample.frequency;
      }
    }

    liveThrottleRef.current = {
      playerId,
      lastSampleMs: nowMs,
      result,
    };
    return result;
  }, [hasCurrentTime, duration, playerId, playerIsStaticSource, samplesByTopic, topicStats]);

  return frequencies;
}
