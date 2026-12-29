// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as _ from "lodash-es";
import { createContext } from "react";
import { createStore } from "zustand/vanilla";

import { toNanoSec } from "@foxglove/rostime";
import type { PlayerState, PlayerStateActiveData } from "@foxglove/studio-base/players/types";
import { RollingNumberRing } from "@foxglove/studio-base/services/videoSync/CircularQueue";

import { VideoDiagnostics, type Interval } from "./videoDiagnostics";

type PreviewEntry = { owner: object; range: Interval };
type Seek = NonNullable<PlayerStateActiveData["acceptedSeek"]>;
const SEEK_TIMEOUT_MS = 10000;
const ROLLING_METRIC_LIMIT = 256;
const GROUP_STALL_THRESHOLD_MS = 250;

export type PlaybackDegradedReason = "decode_throughput" | "camera_stalled";

export type PanelStats = {
  topic: string;
  panelId: string;
  active: boolean;
  status:
    "idle" | "decoding" | "lookback" | "displayed" | "failed" | "waiting" | "stale" | "recovering";
  displayedFrame?: { time: bigint; owner: object };
  decodeMs?: number;
  decodeMsFromSubmit?: number;
  skewSamplesMs: number[];
  maxSkewMs: number;
  staleSourceCount: number;
  bufferUnderrunCount: number;
  droppedNonPresentedCount: number;
  isCatchingUp?: boolean;
  lagMs?: number;
  lastSuccessSequence?: number;
  lastAttemptSequence?: number;
  samples: number[];
  successes: number;
  cancelled: number;
  timeouts: number;
  pending?: { seek: Seek; expected?: bigint; media?: bigint };
};

export type SyncPanelMetricsSnapshot = Readonly<{
  panelId: string;
  topic: string;
  status: PanelStats["status"];
  decodeMsFromSubmit: number | undefined;
  skewP50Ms: number | undefined;
  skewP95Ms: number | undefined;
  skewP99Ms: number | undefined;
  skewMaxMs: number;
  staleSourceCount: number;
  bufferUnderrunCount: number;
  droppedNonPresentedCount: number;
  isCatchingUp?: boolean;
  lagMs?: number;
}>;

export type PlaybackSyncMetricsSnapshot = Readonly<{
  syncPipelineEnabled: boolean;
  targetSpeed: number | undefined;
  actualSpeed: number | undefined;
  effectiveSpeed: number | undefined;
  degradedReason: PlaybackDegradedReason | undefined;
  syncCommitCount: number;
  commitGapP95Ms: number | undefined;
  commitGapMaxMs: number | undefined;
  groupStallOver250msCount: number;
  groupStallOver250msTotalMs: number;
  maxGroupStallMs: number;
  bufferUnderrunCount: number;
  staleSourceCount: number;
  missingBeforeFirstCount: number;
  decoderRecoveringCount: number;
  causalViolationCount: number;
  barrierTimeoutDrops: number;
  liveVideoFramesCurrent: number;
  liveVideoFramesMax: number;
  totalChunksSubmitted: number;
  totalFramesDecoded: number;
  gopCacheHits: number;
  gopCacheMisses: number;
  decodedFrameCacheHits: number;
  mediaTimeSpreadP95Ms: number | undefined;
  mediaTimeSpreadMaxMs: number | undefined;
  cameraSkewP50Ms: number | undefined;
  cameraSkewP95Ms: number | undefined;
  cameraSkewP99Ms: number | undefined;
  cameraSkewMaxMs: number;
  panels: readonly SyncPanelMetricsSnapshot[];
}>;

export function percentile(values: readonly number[], p: number): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index];
}

const WINDOW_METRICS_HOOK_KEY = "__HONEYBEE_PLAYBACK_METRICS__";

declare global {
  interface Window {
    [WINDOW_METRICS_HOOK_KEY]?: () => PlaybackSyncMetricsSnapshot;
  }
}

export class PlaybackDiagnostics extends VideoDiagnostics {
  public readonly id = _.uniqueId("playback-diagnostics-");
  public readonly panels = new Map<string, PanelStats>();
  public readonly preview = createStore<{ hovered?: PreviewEntry; focused?: PreviewEntry }>(
    () => ({}),
  );
  public start = 0n;
  #currentTime?: bigint;
  public actualSpeed?: number;
  public targetSpeed?: number;
  public effectiveSpeed?: number;
  public degradedReason?: PlaybackDegradedReason;
  public syncPipelineEnabled = false;
  public syncCommitCount = 0;
  public groupStallOver250msCount = 0;
  public groupStallOver250msTotalMs = 0;
  public maxGroupStallMs = 0;
  public bufferUnderrunCount = 0;
  public staleSourceCount = 0;
  public missingBeforeFirstCount = 0;
  public decoderRecoveringCount = 0;
  public causalViolationCount = 0;
  public barrierTimeoutDrops = 0;
  public liveVideoFramesCurrent = 0;
  public liveVideoFramesMax = 0;
  public totalChunksSubmitted = 0;
  public totalFramesDecoded = 0;
  public gopCacheHits = 0;
  public gopCacheMisses = 0;
  public decodedFrameCacheHits = 0;
  public mbps?: number;
  public buffering = false;
  readonly #commitGapMsSamples = new RollingNumberRing(ROLLING_METRIC_LIMIT);
  readonly #mediaTimeSpreadMsSamples = new RollingNumberRing(ROLLING_METRIC_LIMIT);
  readonly #allCameraSkewSamplesMs = new RollingNumberRing(ROLLING_METRIC_LIMIT);
  readonly #panelSkewWriteIdx = new WeakMap<PanelStats, number>();
  #allCameraSkewMaxMs = 0;
  #lastSyncCommitAtMs?: number;
  #sample?: { now: number; time: bigint; bytes: number; seekTime: number; playing: boolean };
  #seek?: Seek;
  #backfilling?: Seek;
  public latestSeekSequence(): number | undefined {
    return this.#seek?.sequence;
  }
  #lastMessages?: PlayerStateActiveData["messages"];
  #bytes = 0;
  public panel(panelId: string, topic: string): PanelStats {
    const key = panelId + "/" + topic;
    let panel = this.panels.get(key);
    if (!panel) {
      panel = {
        panelId,
        topic,
        active: false,
        status: "idle",
        skewSamplesMs: [],
        maxSkewMs: 0,
        staleSourceCount: 0,
        bufferUnderrunCount: 0,
        droppedNonPresentedCount: 0,
        samples: [],
        successes: 0,
        cancelled: 0,
        timeouts: 0,
      };
      this.panels.set(key, panel);
    }
    return panel;
  }

  public bind(panelId: string, topic: string): () => void {
    this.topic(topic);
    const panel = this.panel(panelId, topic);
    panel.active = true;
    // The topic list can arrive after an initial seek is accepted. A panel which
    // subscribes before backfill completes can still display its target frame.
    if (this.#backfilling && panel.lastAttemptSequence !== this.#backfilling.sequence) {
      panel.pending = { seek: this.#backfilling };
      panel.lastAttemptSequence = this.#backfilling.sequence;
    }
    return () => {
      this.expire(panel);
      panel.active = false;
      panel.status = "idle";
      panel.displayedFrame = undefined;
      if (panel.pending) {
        panel.cancelled++;
        panel.pending = undefined;
      }
    };
  }

  public update(state: PlayerState, now = performance.now()): void {
    const data = state.activeData;
    this.#backfilling =
      data?.acceptedSeek?.backfillPending === true ? data.acceptedSeek : undefined;
    this.buffering = state.presence === "BUFFERING";
    if (!data) {
      return;
    }
    const time = toNanoSec(data.currentTime);
    this.#currentTime = time;
    this.start = toNanoSec(data.startTime);
    this.targetSpeed = data.speed;
    if (data.messages !== this.#lastMessages) {
      for (const message of data.messages) {
        this.#bytes += message.sizeInBytes;
      }
      this.#lastMessages = data.messages;
    }
    const seek = data.acceptedSeek;
    const newSeek = seek != undefined && this.#seek?.sequence !== seek.sequence;
    const sample = this.#sample;
    const continuous =
      sample != undefined &&
      !newSeek &&
      sample.seekTime === data.lastSeekTime &&
      sample.playing === data.isPlaying;
    if (!continuous || now - sample.now >= 500) {
      this.actualSpeed = continuous
        ? Number(time - sample.time) / 1e6 / (now - sample.now)
        : undefined;
      this.mbps = continuous
        ? ((this.#bytes - sample.bytes) * 0.008) / (now - sample.now)
        : undefined;
      this.#sample = {
        now,
        time,
        bytes: this.#bytes,
        seekTime: data.lastSeekTime,
        playing: data.isPlaying,
      };
    }
    if (newSeek) {
      const skipped = Math.max(0, seek.sequence - (this.#seek?.sequence ?? 0) - 1);
      for (const panel of this.panels.values()) {
        if (panel.active) {
          this.expire(panel, seek.started);
          panel.cancelled += skipped + (panel.pending ? 1 : 0);
          panel.pending = { seek };
          panel.lastAttemptSequence = seek.sequence;
        }
      }
      this.#seek = seek;
    }
  }

  public expire(panel: PanelStats, now = performance.now()): void {
    if (panel.pending && now - panel.pending.seek.started >= SEEK_TIMEOUT_MS) {
      panel.timeouts++;
      panel.pending = undefined;
    }
  }

  public expectFrame(
    panelId: string,
    topic: string,
    clock: bigint,
    frame: bigint,
    media: bigint | undefined,
  ): void {
    const panel = this.panel(panelId, topic);
    const pending = panel.pending;
    if (pending && clock === toNanoSec(pending.seek.target) && frame <= clock) {
      pending.expected = frame;
      pending.media = media;
    }
  }

  public frameLagMs(panel: PanelStats): number | undefined {
    return this.#currentTime != undefined && panel.displayedFrame != undefined
      ? Number(this.#currentTime - panel.displayedFrame.time) / 1e6
      : undefined;
  }

  public recordSyncCommit(args: {
    nowMs?: number;
    effectiveSpeed: number;
    degradedReason?: PlaybackDegradedReason;
    mediaTimeSpreadMs?: number;
    panelSkews?: readonly {
      panelId: string;
      topic: string;
      skewMs: number;
      causalViolation?: boolean;
      staleSource?: boolean;
      missingBeforeFirst?: boolean;
      recovering?: boolean;
      isCatchingUp?: boolean;
      lagMs?: number;
    }[];
  }): void {
    const nowMs = args.nowMs ?? performance.now();
    this.syncCommitCount++;
    this.effectiveSpeed = args.effectiveSpeed;
    this.degradedReason = args.degradedReason;
    if (this.#lastSyncCommitAtMs != undefined && nowMs >= this.#lastSyncCommitAtMs) {
      this.#commitGapMsSamples.push(Math.max(0, nowMs - this.#lastSyncCommitAtMs));
    }
    this.#lastSyncCommitAtMs = nowMs;

    if (args.mediaTimeSpreadMs != undefined) {
      this.#mediaTimeSpreadMsSamples.push(Math.max(0, args.mediaTimeSpreadMs));
    }

    for (const entry of args.panelSkews ?? []) {
      const panel = this.panel(entry.panelId, entry.topic);
      panel.isCatchingUp = entry.isCatchingUp === true ? true : undefined;
      panel.lagMs = entry.lagMs;
      if (entry.causalViolation === true) {
        this.causalViolationCount++;
      }
      if (entry.staleSource === true) {
        this.staleSourceCount++;
        panel.staleSourceCount++;
        panel.status = "stale";
      }
      if (entry.missingBeforeFirst === true) {
        this.missingBeforeFirstCount++;
      }
      if (entry.recovering === true) {
        this.decoderRecoveringCount++;
        panel.status = "recovering";
      }
      if (Number.isFinite(entry.skewMs)) {
        const clamped = Math.max(0, entry.skewMs);
        if (panel.skewSamplesMs.length < ROLLING_METRIC_LIMIT) {
          panel.skewSamplesMs.push(clamped);
        } else {
          const idx = this.#panelSkewWriteIdx.get(panel) ?? 0;
          panel.skewSamplesMs[idx] = clamped;
          this.#panelSkewWriteIdx.set(panel, (idx + 1) % ROLLING_METRIC_LIMIT);
        }
        if (clamped > panel.maxSkewMs) {
          panel.maxSkewMs = clamped;
        }
        this.#allCameraSkewSamplesMs.push(clamped);
        if (clamped > this.#allCameraSkewMaxMs) {
          this.#allCameraSkewMaxMs = clamped;
        }
      }
    }
  }

  public resetSyncCommitClock(): void {
    this.#lastSyncCommitAtMs = undefined;
  }

  public recordGroupStall(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      return;
    }
    if (durationMs > this.maxGroupStallMs) {
      this.maxGroupStallMs = durationMs;
    }
    if (durationMs >= GROUP_STALL_THRESHOLD_MS) {
      this.groupStallOver250msCount++;
      this.groupStallOver250msTotalMs += durationMs;
    }
  }

  public recordBufferUnderrun(topic?: string): void {
    this.bufferUnderrunCount++;
    if (topic != undefined) {
      for (const panel of this.panels.values()) {
        if (panel.active && panel.topic === topic) {
          panel.bufferUnderrunCount++;
        }
      }
    }
  }

  public recordDecodeFromSubmit(topic: string, decodeMs: number, droppedNonPresented = 0): void {
    for (const panel of this.panels.values()) {
      if (panel.active && panel.topic === topic) {
        if (Number.isFinite(decodeMs) && decodeMs >= 0) {
          panel.decodeMsFromSubmit = decodeMs;
          panel.decodeMs = decodeMs;
        }
        if (droppedNonPresented > 0) {
          panel.droppedNonPresentedCount += droppedNonPresented;
        }
      }
    }
  }

  public recordBarrierTimeoutDrop(): void {
    this.barrierTimeoutDrops++;
  }

  public updateLiveVideoFrames(currentCount: number): void {
    const safe = Math.max(0, Math.trunc(currentCount));
    this.liveVideoFramesCurrent = safe;
    if (safe > this.liveVideoFramesMax) {
      this.liveVideoFramesMax = safe;
    }
  }

  public recordChunksSubmitted(count: number): void {
    if (count > 0) {
      this.totalChunksSubmitted += count;
    }
  }

  public recordFramesDecoded(count: number): void {
    if (count > 0) {
      this.totalFramesDecoded += count;
    }
  }

  public recordGopCacheLookup(outcome: "hit" | "miss"): void {
    if (outcome === "hit") {
      this.gopCacheHits++;
    } else {
      this.gopCacheMisses++;
    }
  }

  public recordDecodedFrameCacheHit(count = 1): void {
    if (count > 0) {
      this.decodedFrameCacheHits += count;
    }
  }

  public getSyncMetricsSnapshot(): PlaybackSyncMetricsSnapshot {
    const panels: SyncPanelMetricsSnapshot[] = [];
    for (const panel of this.panels.values()) {
      if (!panel.active) {
        continue;
      }
      panels.push({
        panelId: panel.panelId,
        topic: panel.topic,
        status: panel.status,
        decodeMsFromSubmit: panel.decodeMsFromSubmit,
        skewP50Ms: percentile(panel.skewSamplesMs, 0.5),
        skewP95Ms: percentile(panel.skewSamplesMs, 0.95),
        skewP99Ms: percentile(panel.skewSamplesMs, 0.99),
        skewMaxMs: panel.maxSkewMs,
        staleSourceCount: panel.staleSourceCount,
        bufferUnderrunCount: panel.bufferUnderrunCount,
        droppedNonPresentedCount: panel.droppedNonPresentedCount,
        isCatchingUp: panel.isCatchingUp,
        lagMs: panel.lagMs,
      });
    }
    return {
      syncPipelineEnabled: this.syncPipelineEnabled,
      targetSpeed: this.targetSpeed,
      actualSpeed: this.actualSpeed,
      effectiveSpeed: this.effectiveSpeed,
      degradedReason: this.degradedReason,
      syncCommitCount: this.syncCommitCount,
      commitGapP95Ms: this.#commitGapMsSamples.percentile(0.95),
      commitGapMaxMs: this.#commitGapMsSamples.max(),
      groupStallOver250msCount: this.groupStallOver250msCount,
      groupStallOver250msTotalMs: this.groupStallOver250msTotalMs,
      maxGroupStallMs: this.maxGroupStallMs,
      bufferUnderrunCount: this.bufferUnderrunCount,
      staleSourceCount: this.staleSourceCount,
      missingBeforeFirstCount: this.missingBeforeFirstCount,
      decoderRecoveringCount: this.decoderRecoveringCount,
      causalViolationCount: this.causalViolationCount,
      barrierTimeoutDrops: this.barrierTimeoutDrops,
      liveVideoFramesCurrent: this.liveVideoFramesCurrent,
      liveVideoFramesMax: this.liveVideoFramesMax,
      totalChunksSubmitted: this.totalChunksSubmitted,
      totalFramesDecoded: this.totalFramesDecoded,
      gopCacheHits: this.gopCacheHits,
      gopCacheMisses: this.gopCacheMisses,
      decodedFrameCacheHits: this.decodedFrameCacheHits,
      mediaTimeSpreadP95Ms: this.#mediaTimeSpreadMsSamples.percentile(0.95),
      mediaTimeSpreadMaxMs: this.#mediaTimeSpreadMsSamples.max(),
      cameraSkewP50Ms: this.#allCameraSkewSamplesMs.percentile(0.5),
      cameraSkewP95Ms: this.#allCameraSkewSamplesMs.percentile(0.95),
      cameraSkewP99Ms: this.#allCameraSkewSamplesMs.percentile(0.99),
      cameraSkewMaxMs: this.#allCameraSkewMaxMs,
      panels,
    };
  }

  public installWindowMetricsHook(): () => void {
    if (typeof window === "undefined") {
      return () => {};
    }
    const getter = () => this.getSyncMetricsSnapshot();
    window[WINDOW_METRICS_HOOK_KEY] = getter;
    return () => {
      if (window[WINDOW_METRICS_HOOK_KEY] === getter) {
        delete window[WINDOW_METRICS_HOOK_KEY];
      }
    };
  }

  public displayed(
    panelId: string,
    topic: string,
    frame: bigint,
    media: bigint | undefined,
    owner: object,
    now = performance.now(),
  ): void {
    const panel = this.panel(panelId, topic);
    panel.status = "displayed";
    panel.displayedFrame = { time: frame, owner };
    this.expire(panel, now);
    const pending = panel.pending;
    if (pending?.expected === frame && pending.media === media) {
      panel.lastSuccessSequence = pending.seek.sequence;
      panel.successes++;
      panel.samples.push(now - pending.seek.started);
      if (panel.samples.length > 256) {
        panel.samples.shift();
      }
      panel.pending = undefined;
    }
  }
}

export type PanelDiagnostics = { session: PlaybackDiagnostics; panelId: string };
export const PlaybackDiagnosticsContext = createContext<PlaybackDiagnostics | undefined>(undefined);
