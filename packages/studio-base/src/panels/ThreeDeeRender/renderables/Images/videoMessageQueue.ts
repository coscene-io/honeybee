// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { Time } from "@foxglove/rostime";
import type { MessageEvent } from "@foxglove/studio";

import { CompressedVideo } from "./ImageTypes";
import { isVideoKeyframe } from "./decodeImage";
import type { VideoFrameInfo } from "./videoGopCache";
import { PartialMessage } from "../../SceneExtension";

export type CompressedVideoMessageEvent = MessageEvent<
  PartialMessage<CompressedVideo> | VideoFrameInfo["frame"]
>;

export type RecordCompressedVideoKeyframe = (topic: string, receiveTime: Time) => void;

export type CompressedVideoKeyframeLookup<
  T extends CompressedVideoMessageEvent = CompressedVideoMessageEvent,
> = (messageEvent: T) => { isKeyframe: boolean } | undefined;

function resolveIsKeyframe<T extends CompressedVideoMessageEvent>(
  messageEvent: T,
  getFrameInfo?: CompressedVideoKeyframeLookup<T>,
): boolean {
  const preParsed = getFrameInfo?.(messageEvent);
  if (preParsed != undefined) {
    return preParsed.isKeyframe;
  }
  const data = messageEvent.message.data;
  return isVideoKeyframe({
    format: messageEvent.message.format,
    data: data instanceof Uint8Array || Array.isArray(data) ? data : undefined,
  });
}

/**
 * Compressed video frames depend on previous frames. Keep the newest decodable GOP instead of
 * keeping only the last message. If a newer keyframe arrives, older frames on the same topic can be
 * discarded because the keyframe starts a new decodable segment.
 *
 * Scans backwards per topic and stops inspecting a topic once its newest keyframe is found.
 */
export function filterCompressedVideoQueue<
  T extends CompressedVideoMessageEvent = CompressedVideoMessageEvent,
>(queue: T[], getFrameInfo?: CompressedVideoKeyframeLookup<T>): T[] {
  if (queue.length === 0) {
    return [];
  }

  const foundKeyframeTopics = new Set<string>();
  const keep = new Uint8Array(queue.length);

  for (let i = queue.length - 1; i >= 0; i--) {
    const messageEvent = queue[i]!;
    if (foundKeyframeTopics.has(messageEvent.topic)) {
      continue;
    }
    keep[i] = 1;
    if (resolveIsKeyframe(messageEvent, getFrameInfo)) {
      foundKeyframeTopics.add(messageEvent.topic);
    }
  }

  return queue.filter((_, index) => keep[index] === 1);
}

export function recordKeyframesAndFilterCompressedVideoQueue<
  T extends CompressedVideoMessageEvent = CompressedVideoMessageEvent,
>(
  queue: T[],
  recordKeyframe: RecordCompressedVideoKeyframe,
  getFrameInfo?: CompressedVideoKeyframeLookup<T>,
): T[] {
  return filterCompressedVideoQueueWithKeyframes(queue, recordKeyframe, getFrameInfo);
}

function filterCompressedVideoQueueWithKeyframes<T extends CompressedVideoMessageEvent>(
  queue: T[],
  recordKeyframe?: RecordCompressedVideoKeyframe,
  getFrameInfo?: CompressedVideoKeyframeLookup<T>,
): T[] {
  const selectedMessages = new Set<T>();
  const messagesByTopic = new Map<string, { messageEvent: T; isKeyframe: boolean }[]>();

  for (const messageEvent of queue) {
    const isKeyframe = resolveIsKeyframe(messageEvent, getFrameInfo);
    if (isKeyframe) {
      recordKeyframe?.(messageEvent.topic, messageEvent.receiveTime);
    }

    const topicMessages = messagesByTopic.get(messageEvent.topic);
    if (topicMessages) {
      topicMessages.push({ messageEvent, isKeyframe });
    } else {
      messagesByTopic.set(messageEvent.topic, [{ messageEvent, isKeyframe }]);
    }
  }

  for (const topicMessages of messagesByTopic.values()) {
    const lastKeyframeIndex = findLastIndex(topicMessages, (message) => message.isKeyframe);

    const selectedTopicMessages =
      lastKeyframeIndex >= 0 ? topicMessages.slice(lastKeyframeIndex) : topicMessages;
    for (const { messageEvent } of selectedTopicMessages) {
      selectedMessages.add(messageEvent);
    }
  }

  return queue.filter((messageEvent) => selectedMessages.has(messageEvent));
}

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i]!)) {
      return i;
    }
  }
  return -1;
}
