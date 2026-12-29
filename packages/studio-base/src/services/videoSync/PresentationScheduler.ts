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
/** Minimum compressed-only lookahead horizon at >= 2x so Tier-1b sees upcoming GOP keyframes (0 extra GPU surfaces!). */
const HIGH_SPEED_MIN_PRUNING_HORIZON_MS = 1_500;
const HIGH_SPEED_DEFAULT_PRUNING_HORIZON_MS = 2_000;
const BASE_MAX_LOOKAHEAD_MEDIA_MS = 2_000;
const ABSOLUTE_MAX_LOOKAHEAD_MEDIA_MS = 6_000;
const MAX_VIRTUAL_PRUNING_TARGETS = 32;
const EWMA_ALPHA_DOWN = 0.25;
const EWMA_ALPHA_DOWN_HEAVY = 0.4;
const HEAVY_HOLD_WALL_MS = 100;
const EWMA_ALPHA_UP = 0.14;
const RECOVERY_HYSTERESIS_MS = 300;
const CADENCE_RECOVERY_HYSTERESIS_MS = 1000;
const MULTI_CAM_30HZ_MIN_TRACKS = 3;
const MULTI_CAM_30HZ_MIN_SPEED = 3;
/** Laptops/desktops with <= 8 logical cores start multi-cam >= 3x playback at 30Hz (50% less blit/IPC load). */
const LOW_SPEC_MAX_CORES = 8;
/** High-core machines (> 8 cores) stay at 60Hz until commit wall load exceeds 8ms, then adapt reactively. */
const MULTI_CAM_REACTIVE_30HZ_COMMIT_WALL_MS = 8;
const MULTI_CAM_REACTIVE_60HZ_RECOVER_WALL_MS = 5;

function detectHardwareConcurrency(explicit?: number): number {
  if (explicit != undefined && Number.isFinite(explicit) && explicit > 0) {
    return Math.trunc(explicit);
  }
  if (
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number" &&
    Number.isFinite(navigator.hardwareConcurrency) &&
    navigator.hardwareConcurrency > 0
  ) {
    return Math.trunc(navigator.hardwareConcurrency);
  }
  return 4;
}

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
  /**
   * True when group-wide decode saturation is detected across multiple visible cameras
   * (e.g. >= 2 cameras stalling or majority below targetSpeed on low-spec 4-core/SW-decode PCs).
   * Guides smooth EWMA `effectiveSpeed` reduction while keeping all cameras strictly synchronized!
   */
  groupDecodeSaturated?: boolean;
  nowMs: number;
};

/**
 * Coordinates planned presentation timestamps [T_1 .. T_K], compressed-only virtual pruning
 * targets across a 1.5–2.0s lookahead horizon, multi-cam high-speed 30Hz presentation cadence,
 * and smooth group-wide asymmetric EWMA speed adaptation under sustained hardware overload.
 */
export class PresentationScheduler {
  private targetSpeed = 1.0;
  private effectiveSpeed = 1.0;
  private degradedReason: PlaybackDegradedReason | undefined;
  private cadenceIndex = 0;
  private visibleTrackCount = 1;
  private readonly hardwareConcurrency: number;
  private healthyBufferSinceMs: number | undefined;
  private fastCommitSinceMs: number | undefined;
  private readonly lookaheadWallMs: number;
  private lookaheadSlots: number;

  public constructor(
    options: {
      lookaheadWallMs?: number;
      lookaheadSlots?: number;
      visibleTrackCount?: number;
      hardwareConcurrency?: number;
    } = {},
  ) {
    this.lookaheadWallMs = options.lookaheadWallMs ?? 250;
    this.lookaheadSlots = Math.max(1, Math.min(6, Math.trunc(options.lookaheadSlots ?? 3)));
    this.visibleTrackCount = Math.max(1, Math.trunc(options.visibleTrackCount ?? 1));
    this.hardwareConcurrency = detectHardwareConcurrency(options.hardwareConcurrency);
    this.cadenceIndex = this.getMinCadenceIndex();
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

  public getVisibleTrackCount(): number {
    return this.visibleTrackCount;
  }

  public setVisibleTrackCount(count: number): void {
    if (!Number.isFinite(count)) {
      return;
    }
    this.visibleTrackCount = Math.max(1, Math.trunc(count));
    const minCadence = this.getMinCadenceIndex();
    if (this.cadenceIndex < minCadence) {
      this.cadenceIndex = minCadence;
      this.fastCommitSinceMs = undefined;
    }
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
    // Start multi-cam high-speed playback (>= 3 visible cams @ >= 3x) at 30Hz (33.3ms),
    // immediately cutting D3D11/Canvas2D blits & MessagePort traffic by 50% while keeping 1-2 cams or 1x-2x at 60Hz!
    this.cadenceIndex = this.getMinCadenceIndex();
  }

  public resetAdaptation(): void {
    this.effectiveSpeed = this.targetSpeed;
    this.degradedReason = undefined;
    this.healthyBufferSinceMs = undefined;
    this.fastCommitSinceMs = undefined;
    this.cadenceIndex = this.getMinCadenceIndex();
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
   * Compute compressed-only lookahead media horizon W_media.
   * At >= 2x speed, guarantees a >= 1.5–2.0s compressed lookahead horizon (0 extra VideoFrame
   * surfaces!) so Tier-1b dead-GOP-tail pruning sees upcoming keyframes across full 1s–2s GOPs!
   */
  public computeLookaheadMediaMs(): number {
    const maxHorizonMs = Math.max(
      BASE_MAX_LOOKAHEAD_MEDIA_MS,
      Math.min(ABSOLUTE_MAX_LOOKAHEAD_MEDIA_MS, Math.ceil(this.effectiveSpeed * 400)),
    );
    const raw = this.lookaheadWallMs * this.effectiveSpeed;
    const highSpeedFloor =
      this.targetSpeed >= 2
        ? Math.min(
            HIGH_SPEED_DEFAULT_PRUNING_HORIZON_MS,
            Math.max(HIGH_SPEED_MIN_PRUNING_HORIZON_MS, Math.ceil(this.effectiveSpeed * 400)),
          )
        : MIN_LOOKAHEAD_MEDIA_MS;
    return Math.max(highSpeedFloor, Math.min(maxHorizonMs, raw));
  }

  /**
   * Generate the upcoming `K` planned presentation target timestamps [T_1, T_2, ..., T_K]
   * starting at `firstTargetNs` and clamped to `untilTimeNs` (bounded by `DecodedSlotRing` slots).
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
   * Project compressed-only virtual target timestamps across a 1.5–2.0s pruning horizon
   * (decoupled from `DecodedSlotRing` `maxSlots = 2` -> ZERO extra GPU surfaces!).
   * Always begins with the exact `plannedTargets` prefix so Tier-1b dead-GOP-tail pruning
   * aligns 100% with upcoming presentation timestamps.
   */
  public planVirtualPruningTargets(
    plannedTargets: readonly bigint[],
    untilTimeNs: bigint,
    horizonMs?: number,
  ): bigint[] {
    if (plannedTargets.length === 0) {
      return [];
    }
    const targets = [...plannedTargets];
    const firstTargetNs = targets[0]!;
    const effectiveHorizonMs =
      horizonMs ??
      Math.max(
        this.targetSpeed >= 2 ? HIGH_SPEED_MIN_PRUNING_HORIZON_MS : 500,
        Math.min(HIGH_SPEED_DEFAULT_PRUNING_HORIZON_MS, this.computeLookaheadMediaMs()),
      );
    const horizonEndRaw = firstTargetNs + BigInt(Math.max(1, Math.round(effectiveHorizonMs * 1e6)));
    const horizonEndNs = horizonEndRaw <= untilTimeNs ? horizonEndRaw : untilTimeNs;
    const stepNs = BigInt(Math.max(1, Math.round(this.computeMediaStepMs() * 1e6)));

    let cursor = targets[targets.length - 1]!;
    while (cursor < horizonEndNs && targets.length < MAX_VIRTUAL_PRUNING_TARGETS) {
      const next = cursor + stepNs;
      cursor = next <= horizonEndNs ? next : horizonEndNs;
      targets.push(cursor);
    }
    return targets;
  }

  /**
   * Stage 1: widen presentation cadence (60Hz -> 30Hz -> 20Hz) to cut GPU blits and maximize
   * Tier-1b dead-GOP-tail pruning while preserving fluid motion.
   * Stage 2: smoothly glide group `effectiveSpeed` via asymmetric EWMA when sustained group-wide
   * decode throughput < targetSpeed so ALL cameras & timeline stay strictly synchronized with
   * fluid non-keyframe motion and 0 stalls!
   */
  public observeTick(obs: SchedulerTickObservation): void {
    const {
      minReadySlots,
      minThroughputRatio,
      commitWallMs,
      hadGroupHold,
      groupDecodeSaturated = false,
      nowMs,
    } = obs;

    const minCadenceIndex = this.getMinCadenceIndex();
    if (this.cadenceIndex < minCadenceIndex) {
      this.cadenceIndex = minCadenceIndex;
    }

    // Fill-ratio-aware readiness threshold:
    // - lookaheadSlots >= 3 (1-3 cams) -> >= 2 ready future slots
    // - lookaheadSlots == 2 (4-8 cams) -> >= 1 ready future slot (eliminates 4+ cam recovery deadlock!)
    // - lookaheadSlots == 1 (9+ cams) -> >= 1 ready future slot
    const healthySlotThreshold = Math.min(2, Math.max(1, this.lookaheadSlots - 1));

    // Stage 1: Cadence widening at high speed.
    // - On commit wall pressure (blit/render bottleneck), widen 60Hz -> 30Hz -> 20Hz.
    // - On group decode pressure while at 60Hz, widen 60Hz -> 30Hz immediately (50% fewer blits + tail pruning).
    // - While at 30Hz under decode pressure, prefer smooth EWMA effectiveSpeed at 30fps (fluid >= 24fps!)
    //   and only widen 30Hz -> 20Hz if effectiveSpeed is already severely compressed (< 0.5 * targetSpeed)
    //   or commitWallMs itself exceeds budget.
    const currentInterval = this.getTargetCommitIntervalMs();
    const isMultiCamHighSpeed =
      this.visibleTrackCount >= MULTI_CAM_30HZ_MIN_TRACKS &&
      this.targetSpeed >= MULTI_CAM_30HZ_MIN_SPEED;
    const blitOverBudget =
      this.targetSpeed > 1 &&
      commitWallMs > currentInterval * 1.25 &&
      (minThroughputRatio == undefined || minThroughputRatio >= this.targetSpeed * 0.85);
    const reactiveMultiCam30Hz =
      this.cadenceIndex === 0 &&
      isMultiCamHighSpeed &&
      commitWallMs > MULTI_CAM_REACTIVE_30HZ_COMMIT_WALL_MS;
    const decodeNeedsWiderCadence =
      this.targetSpeed > 1 &&
      (hadGroupHold || groupDecodeSaturated) &&
      (this.cadenceIndex === 0 ||
        (this.cadenceIndex === 1 && this.effectiveSpeed < this.targetSpeed * 0.5));
    const cadenceRecoverThresholdMs =
      this.cadenceIndex === 1 && minCadenceIndex === 0 && isMultiCamHighSpeed
        ? MULTI_CAM_REACTIVE_60HZ_RECOVER_WALL_MS
        : 14;

    if (blitOverBudget || reactiveMultiCam30Hz || decodeNeedsWiderCadence) {
      if (this.cadenceIndex < CADENCE_STEPS_MS.length - 1) {
        this.cadenceIndex++;
      }
      this.fastCommitSinceMs = undefined;
    } else if (
      this.cadenceIndex > minCadenceIndex &&
      commitWallMs < cadenceRecoverThresholdMs &&
      !hadGroupHold &&
      !groupDecodeSaturated &&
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

    // Stage 2: Smooth group-wide asymmetric EWMA speed adaptation.
    if (minReadySlots < healthySlotThreshold || hadGroupHold || groupDecodeSaturated) {
      this.healthyBufferSinceMs = undefined;
    }

    const minSpeedFloor = Math.min(0.25, this.targetSpeed);
    const hasMeasuredThroughput =
      minThroughputRatio != undefined &&
      Number.isFinite(minThroughputRatio) &&
      minThroughputRatio > 0;

    if (hadGroupHold || groupDecodeSaturated) {
      const sustainable = hasMeasuredThroughput
        ? Math.max(minSpeedFloor, Math.min(this.targetSpeed, minThroughputRatio))
        : undefined;
      if (sustainable != undefined && sustainable < this.effectiveSpeed) {
        const alphaDown =
          hadGroupHold && commitWallMs > HEAVY_HOLD_WALL_MS
            ? EWMA_ALPHA_DOWN_HEAVY
            : EWMA_ALPHA_DOWN;
        this.effectiveSpeed = this.effectiveSpeed * (1 - alphaDown) + sustainable * alphaDown;
        this.effectiveSpeed = Math.max(
          minSpeedFloor,
          Math.min(this.targetSpeed, this.effectiveSpeed),
        );
      } else if (
        groupDecodeSaturated &&
        this.targetSpeed > 1 &&
        (hadGroupHold || !hasMeasuredThroughput || minThroughputRatio < this.effectiveSpeed)
      ) {
        // Group-wide stall before throughput samples warm up (or bursty ratio slightly above
        // effectiveSpeed during an actual group hold): gently ease down 10% per saturated tick so
        // cameras stay smoothly synced without stalling — never cut speed when healthy with no hold!
        this.effectiveSpeed = Math.max(minSpeedFloor, this.effectiveSpeed * 0.9);
      }
      this.degradedReason =
        this.effectiveSpeed < this.targetSpeed * 0.92 ? "decode_throughput" : undefined;
      return;
    }

    if (minReadySlots >= healthySlotThreshold && this.effectiveSpeed < this.targetSpeed) {
      this.healthyBufferSinceMs ??= nowMs;
      if (nowMs - this.healthyBufferSinceMs >= RECOVERY_HYSTERESIS_MS) {
        const cap = hasMeasuredThroughput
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

  private getMinCadenceIndex(): number {
    return this.hardwareConcurrency <= LOW_SPEC_MAX_CORES &&
      this.visibleTrackCount >= MULTI_CAM_30HZ_MIN_TRACKS &&
      this.targetSpeed >= MULTI_CAM_30HZ_MIN_SPEED
      ? 1
      : 0;
  }
}
