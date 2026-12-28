// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers #private to WeakMap lookups; TS private compiles to direct V8 IC slots on the 60Hz/16x video hot path. */

import type { PlaybackDegradedReason } from "@foxglove/studio-base/services/playbackDiagnostics";

const CADENCE_STEPS_MS = [1000 / 60, 1000 / 30, 50] as const;
const BASE_MAX_MEDIA_STEP_MS = 250;
const ABSOLUTE_MAX_MEDIA_STEP_MS = 1200;
const MIN_LOOKAHEAD_MEDIA_MS = 150;
const BASE_MAX_LOOKAHEAD_MEDIA_MS = 1500;
const ABSOLUTE_MAX_LOOKAHEAD_MEDIA_MS = 6000;
const EWMA_ALPHA_DOWN = 0.25;
const EWMA_ALPHA_UP = 0.14;
const RECOVERY_HYSTERESIS_MS = 300;
const CADENCE_RECOVERY_HYSTERESIS_MS = 1000;

export function computeEffectiveMaxSkewMs(
  baseMaxSkewMs: number,
  messageFrequencyHz: number | undefined,
): number {
  const base = Number.isFinite(baseMaxSkewMs) ? Math.max(1, baseMaxSkewMs) : 100;
  if (
    messageFrequencyHz != undefined &&
    Number.isFinite(messageFrequencyHz) &&
    messageFrequencyHz > 0
  ) {
    const adaptiveFloor = Math.min(1000, 2.5 * (1000 / messageFrequencyHz));
    return Math.max(base, adaptiveFloor);
  }
  return base;
}

export type SchedulerTickObservation = {
  minReadySlots: number;
  minThroughputRatio: number | undefined;
  commitWallMs: number;
  hadGroupHold: boolean;
  nowMs: number;
};

/**
 * Coordinates planned presentation timestamps [T_1 .. T_K], presentation cadence widening,
 * and smooth group-wide asymmetric EWMA speed adaptation under sustained hardware overload.
 */
export class PresentationScheduler {
  private targetSpeed = 1.0;
  private effectiveSpeed = 1.0;
  private degradedReason: PlaybackDegradedReason | undefined;
  private cadenceIndex = 0;
  private healthyBufferSinceMs: number | undefined;
  private fastCommitSinceMs: number | undefined;
  private readonly lookaheadWallMs: number;
  private lookaheadSlots: number;

  public constructor(options: { lookaheadWallMs?: number; lookaheadSlots?: number } = {}) {
    this.lookaheadWallMs = options.lookaheadWallMs ?? 250;
    this.lookaheadSlots = Math.max(1, Math.min(6, Math.trunc(options.lookaheadSlots ?? 3)));
  }

  public getTargetSpeed(): number {
    return this.targetSpeed;
  }

  public getEffectiveSpeed(): number {
    return this.effectiveSpeed;
  }

  public getDegradedReason(): PlaybackDegradedReason | undefined {
    return this.degradedReason;
  }

  public getTargetCommitIntervalMs(): number {
    return CADENCE_STEPS_MS[this.cadenceIndex]!;
  }

  public getLookaheadSlots(): number {
    return this.lookaheadSlots;
  }

  public setLookaheadSlots(slots: number): void {
    if (!Number.isFinite(slots)) {
      return;
    }
    this.lookaheadSlots = Math.max(1, Math.min(6, Math.trunc(slots)));
  }

  public setTargetSpeed(speed: number): void {
    const safeSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1.0;
    this.targetSpeed = safeSpeed;
    this.effectiveSpeed = safeSpeed;
    this.degradedReason = undefined;
    this.healthyBufferSinceMs = undefined;
    this.fastCommitSinceMs = undefined;
    // Start high-speed playback at 60Hz cadence (fast machines stay 60Hz; constrained machines widen smoothly).
    this.cadenceIndex = 0;
  }

  public resetAdaptation(): void {
    this.effectiveSpeed = this.targetSpeed;
    this.degradedReason = undefined;
    this.healthyBufferSinceMs = undefined;
    this.fastCommitSinceMs = undefined;
    this.cadenceIndex = 0;
  }

  /**
   * Compute media step per presentation commit.
   * Dynamically scales the ceiling with speed so 8x/10x/16x playback is never artificially capped
   * at 7.5x/5.0x when presentation cadence widens to 30Hz/20Hz.
   */
  public computeMediaStepMs(speedOverride?: number): number {
    const speed = speedOverride ?? this.effectiveSpeed;
    const maxStepMs = Math.max(
      BASE_MAX_MEDIA_STEP_MS,
      Math.min(ABSOLUTE_MAX_MEDIA_STEP_MS, Math.ceil(Math.max(speed, this.targetSpeed) * 75)),
    );
    const raw = this.getTargetCommitIntervalMs() * speed;
    return Math.min(maxStepMs, raw);
  }

  /**
   * Compute lookahead media horizon W_media, scaling cleanly for high speeds (up to 6s at 16x)
   * so pre-decode dead-GOP pruning can see upcoming keyframes across multiple GOPs.
   */
  public computeLookaheadMediaMs(): number {
    const maxHorizonMs = Math.max(
      BASE_MAX_LOOKAHEAD_MEDIA_MS,
      Math.min(ABSOLUTE_MAX_LOOKAHEAD_MEDIA_MS, Math.ceil(this.effectiveSpeed * 350)),
    );
    const raw = this.lookaheadWallMs * this.effectiveSpeed;
    return Math.max(MIN_LOOKAHEAD_MEDIA_MS, Math.min(maxHorizonMs, raw));
  }

  /**
   * Generate the upcoming `K` planned presentation target timestamps [T_1, T_2, ..., T_K]
   * starting at `firstTargetNs` and clamped to `untilTimeNs`.
   */
  public planTargets(
    firstTargetNs: bigint,
    untilTimeNs: bigint,
    slotCount = this.lookaheadSlots,
  ): bigint[] {
    const clampedFirst = firstTargetNs <= untilTimeNs ? firstTargetNs : untilTimeNs;
    const targets: bigint[] = [clampedFirst];
    const stepNs = BigInt(Math.max(1, Math.round(this.computeMediaStepMs() * 1e6)));
    let cursor = clampedFirst;
    for (let i = 1; i < slotCount; i++) {
      if (cursor >= untilTimeNs) {
        break;
      }
      const next = cursor + stepNs;
      cursor = next <= untilTimeNs ? next : untilTimeNs;
      targets.push(cursor);
    }
    return targets;
  }

  /**
   * Stage 1: widen presentation cadence (16.7 -> 33.3 -> 50ms) to cut GPU upload/React load while preserving speed.
   * Stage 2: smoothly slow group effectiveSpeed via asymmetric EWMA when sustained decode throughput < targetSpeed.
   */
  public observeTick(obs: SchedulerTickObservation): void {
    const { minReadySlots, minThroughputRatio, commitWallMs, hadGroupHold, nowMs } = obs;

    // Fill-ratio-aware readiness threshold:
    // - lookaheadSlots >= 3 (1-4 cams) -> >= 2 ready future slots
    // - lookaheadSlots == 2 (5-12 cams) -> >= 1 ready future slot (eliminates 5+ cam recovery deadlock!)
    // - lookaheadSlots == 1 (13+ cams) -> >= 1 ready future slot (eliminates 13+ cam impossible >= 2!)
    const healthySlotThreshold = Math.min(2, Math.max(1, this.lookaheadSlots - 1));

    // Stage 1: Cadence widening at high speed when commit wall time exceeds budget.
    const currentInterval = this.getTargetCommitIntervalMs();
    if (
      this.targetSpeed > 1 &&
      commitWallMs > currentInterval * 1.25 &&
      (minThroughputRatio == undefined || minThroughputRatio >= this.targetSpeed * 0.85)
    ) {
      if (this.cadenceIndex < CADENCE_STEPS_MS.length - 1) {
        this.cadenceIndex++;
      }
      this.fastCommitSinceMs = undefined;
    } else if (
      this.cadenceIndex > 0 &&
      commitWallMs < 14 &&
      !hadGroupHold &&
      minReadySlots >= healthySlotThreshold
    ) {
      this.fastCommitSinceMs ??= nowMs;
      if (nowMs - this.fastCommitSinceMs >= CADENCE_RECOVERY_HYSTERESIS_MS) {
        this.cadenceIndex--;
        this.fastCommitSinceMs = nowMs;
      }
    } else {
      this.fastCommitSinceMs = undefined;
    }

    // Stage 2: Asymmetric EWMA speed adaptation.
    // The estimated decode rate includes time spent delivering worker callbacks. A thin
    // lookahead queue alone does not mean the current presentation missed its deadline.
    if (minReadySlots < healthySlotThreshold || hadGroupHold) {
      this.healthyBufferSinceMs = undefined;
    }

    const minSpeedFloor = Math.min(0.25, this.targetSpeed);
    if (
      hadGroupHold &&
      minThroughputRatio != undefined &&
      Number.isFinite(minThroughputRatio) &&
      minThroughputRatio > 0
    ) {
      const sustainable = Math.max(minSpeedFloor, Math.min(this.targetSpeed, minThroughputRatio));
      if (sustainable < this.effectiveSpeed) {
        this.effectiveSpeed =
          this.effectiveSpeed * (1 - EWMA_ALPHA_DOWN) + sustainable * EWMA_ALPHA_DOWN;
        this.effectiveSpeed = Math.max(
          minSpeedFloor,
          Math.min(this.targetSpeed, this.effectiveSpeed),
        );
      }
      this.degradedReason =
        this.effectiveSpeed < this.targetSpeed * 0.92 ? "decode_throughput" : undefined;
      return;
    }

    if (
      minReadySlots >= healthySlotThreshold &&
      !hadGroupHold &&
      this.effectiveSpeed < this.targetSpeed
    ) {
      this.healthyBufferSinceMs ??= nowMs;
      if (nowMs - this.healthyBufferSinceMs >= RECOVERY_HYSTERESIS_MS) {
        const cap =
          minThroughputRatio != undefined && Number.isFinite(minThroughputRatio)
            ? Math.min(this.targetSpeed, Math.max(minSpeedFloor, minThroughputRatio))
            : this.targetSpeed;
        const targetUp = Math.min(this.targetSpeed, cap);
        if (targetUp > this.effectiveSpeed) {
          this.effectiveSpeed =
            this.effectiveSpeed * (1 - EWMA_ALPHA_UP) + targetUp * EWMA_ALPHA_UP;
        }
        if (this.effectiveSpeed >= this.targetSpeed * 0.97) {
          this.effectiveSpeed = this.targetSpeed;
          this.degradedReason = undefined;
        }
      }
    } else if (this.effectiveSpeed >= this.targetSpeed * 0.97) {
      this.degradedReason = undefined;
    }
  }
}
