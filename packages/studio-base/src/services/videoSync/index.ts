// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

export { CircularQueue, RollingNumberRing } from "./CircularQueue";
export {
  DecodedFrameCache,
  DEFAULT_DECODED_CACHE_L1_MAX_BYTES,
  DEFAULT_DECODED_CACHE_L2_MAX_BYTES,
  DEFAULT_PAUSED_IDLE_PURGE_MS,
  MIN_DECODED_CACHE_L2_MAX_BYTES,
  canCopyVideoFrameToPlanes,
  captureVideoFramePlanes,
  computeDecodedFrameCacheL2BudgetBytes,
  reconstructVideoFrameFromPlanes,
  type DecodedFrameCacheCheckout,
  type DecodedFrameCacheEntry,
  type DecodedFrameCacheMetadata,
  type DecodedFrameCacheOptions,
  type DecodedFrameCachePreviewCheckout,
} from "./DecodedFrameCache";
export {
  DecodedSlotRing,
  MAX_DECODED_SLOTS_PER_TRACK,
  MIN_DECODED_SLOTS_PER_TRACK,
  type CheckedOutFrame,
  type DecodedSlotEntry,
} from "./DecodedSlotRing";
export { KeyframeTimeIndex } from "./KeyframeTimeIndex";
export {
  PresentationScheduler,
  computeEffectiveMaxSkewMs,
  type SchedulerTickObservation,
} from "./PresentationScheduler";
export {
  SyncPresentationContext,
  SyncPresentationCoordinator,
  type SyncPresentationCoordinatorOptions,
} from "./SyncPresentationCoordinator";
export {
  TopicVideoTrack,
  type CoalescedRangeRequestFn,
  type TopicVideoTrackOptions,
  type TrackCommitResult,
  type TrackTargetEvaluation,
} from "./TopicVideoTrack";
export {
  DEFAULT_SYNC_COORDINATOR_CONFIG,
  LiveVideoFrameTracker,
  closeVideoFrameSafe,
  type AcquireKeyframeSearchLockFn,
  type DirectCommitMeta,
  type DiscontinuityReason,
  type FullResSnapshotResult,
  type HighSpeedDecodePolicy,
  type ImperativeCommitPayload,
  type LookaheadConfig,
  type MultiTopicRangeReaderFn,
  type ParticipantRegistrationOptions,
  type ParticipantViewportState,
  type PausedFrameCloneResult,
  type PlaybackSyncBridge,
  type PlaybackSyncState,
  type SkewPolicy,
  type StallPolicy,
  type StreamVideoDecoderAdapter,
  type StreamVideoDecoderFactory,
  type SubscribeMessageRangeFn,
  type SyncCoordinatorConfig,
  type TopicPresentationSlot,
  type TrackDegradationLevel,
  type TrackRuntimeState,
} from "./types";
