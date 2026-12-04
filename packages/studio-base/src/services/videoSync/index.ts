// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

export {
  DecodedSlotRing,
  MAX_DECODED_SLOTS_PER_TRACK,
  MIN_DECODED_SLOTS_PER_TRACK,
  type CheckedOutFrame,
  type DecodedSlotEntry,
} from "./DecodedSlotRing";
export {
  PresentationScheduler,
  computeEffectiveMaxSkewMs,
  type SchedulerTickObservation,
} from "./PresentationScheduler";
export {
  SyncPresentationContext,
  SyncPresentationCoordinator,
  type DirectCommitMeta,
  type ParticipantRegistrationOptions,
  type SyncPresentationCoordinatorOptions,
} from "./SyncPresentationCoordinator";
export {
  TopicVideoTrack,
  type TopicVideoTrackOptions,
  type TrackTargetEvaluation,
} from "./TopicVideoTrack";
export {
  DEFAULT_SYNC_COORDINATOR_CONFIG,
  LiveVideoFrameTracker,
  closeVideoFrameSafe,
  type AcquireKeyframeSearchLockFn,
  type DiscontinuityReason,
  type LookaheadConfig,
  type PlaybackSyncBridge,
  type SkewPolicy,
  type StallPolicy,
  type StreamVideoDecoderAdapter,
  type StreamVideoDecoderFactory,
  type SubscribeMessageRangeFn,
  type SyncCoordinatorConfig,
  type TopicPresentationSlot,
  type TrackRuntimeState,
} from "./types";
