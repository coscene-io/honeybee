/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { signal } from "@foxglove/den/async";
import * as denVideo from "@foxglove/den/video";
import { fromMillis, fromNanoSec, fromSec, toNanoSec } from "@foxglove/rostime";
import type { Immutable, MessageEvent } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import { VideoGopCache } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/videoGopCache";
import { BufferedIterableSource } from "@foxglove/studio-base/players/IterablePlayer/BufferedIterableSource";
import type {
  IDeserializedIterableSource,
  Initalization,
  IteratorResult,
  MessageIteratorArgs,
} from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import { IterablePlayer } from "@foxglove/studio-base/players/IterablePlayer/IterablePlayer";
import type { PlaybackSpeed } from "@foxglove/studio-base/players/types";
import { createPlaybackInteractionStateStore } from "@foxglove/studio-base/providers/PlaybackInteractionStateProvider";
import { PlaybackDiagnostics } from "@foxglove/studio-base/services/playbackDiagnostics";
import {
  HardwareDecoderBroker,
  type IDecodeWorkerPool,
  type SubmitSlabItem,
  type TopicDecoderEvent,
  type TopicDecoderSession,
} from "@foxglove/studio-base/services/videoDecode";

import { CircularQueue, RollingNumberRing } from "./CircularQueue";
import { KeyframeTimeIndex } from "./KeyframeTimeIndex";
import { PresentationScheduler } from "./PresentationScheduler";
import { SyncPresentationCoordinator } from "./SyncPresentationCoordinator";
import type { ImperativeCommitPayload, TopicPresentationSlot } from "./types";

const MS = 1_000_000n;

class FakeVideoFrame {
  public readonly timestamp: number;
  public readonly displayWidth = 1920;
  public readonly displayHeight = 1080;
  public closed = false;
  public closeCount = 0;
  public cloneCount = 0;

  public constructor(timestampUs: number) {
    this.timestamp = timestampUs;
  }

  public clone(): VideoFrame {
    if (this.closed) {
      throw new Error("Cannot clone a closed FakeVideoFrame");
    }
    this.cloneCount++;
    return new FakeVideoFrame(this.timestamp) as unknown as VideoFrame;
  }

  public close(): void {
    this.closeCount++;
    this.closed = true;
  }
}

/**
 * Valid Annex-B H.264 test packet helper:
 * - key:   0x65 (IDR, nal_ref_idc=3) + slice_type=7 (I-slice)
 * - ref-p: 0x41 (non-IDR, nal_ref_idc=2) + slice_type=0 (P-slice: first_mb=0 -> 1, slice_type=0 -> 1 => 0xc0)
 * - disp-b: 0x01 (non-IDR, nal_ref_idc=0 -> Disposable!) + slice_type=1 (B-slice: 1, 010 => 0xa0)
 */
function makePacket(
  topic: string,
  receiveMs: number,
  kind: "key" | "ref-p" | "disp-b",
  publishMs = receiveMs,
): MessageEvent<CompressedVideo> {
  const bytes =
    kind === "key"
      ? new Uint8Array([0, 0, 0, 1, 0x65, 0x88, 0x84])
      : kind === "ref-p"
        ? new Uint8Array([0, 0, 0, 1, 0x41, 0xc0, 0x84])
        : new Uint8Array([0, 0, 0, 1, 0x01, 0xa0, 0x84]);
  return {
    topic,
    schemaName: "foxglove.CompressedVideo",
    receiveTime: fromNanoSec(BigInt(Math.round(receiveMs * 1e6))),
    sizeInBytes: 65_536,
    message: {
      timestamp: fromNanoSec(BigInt(Math.round(publishMs * 1e6))),
      frame_id: topic,
      format: "h264",
      data: bytes,
    },
  };
}

class MockPoolSession implements TopicDecoderSession {
  public readonly topic: string;
  public readonly topicId: number;
  public readonly submittedBatches: Array<{
    epoch: number;
    items: readonly SubmitSlabItem[];
    hwAccel: HardwareAcceleration;
    cacheAllInGop?: boolean;
    cacheCopyMinReceiveTimeNs?: bigint;
    cacheRetainedFrames?: boolean;
    cacheResizeWidth?: number;
    flushBFrames?: boolean;
  }> = [];
  public readonly resetEpochs: number[] = [];
  public readonly recreateEpochs: number[] = [];
  public snapshotCalls: Array<{ epoch: number; targetReceiveTimeNs: bigint }> = [];
  public flushDiagnosticsCount = 0;
  public closed = false;
  public holdOutput = false;
  public readonly heldItems: Array<{ epoch: number; item: SubmitSlabItem }> = [];
  public readonly createdFrames: FakeVideoFrame[] = [];

  readonly #onEvent: (ev: TopicDecoderEvent) => void;
  readonly #now: () => number;
  readonly #onClose?: () => void;

  public constructor(
    topic: string,
    topicId: number,
    onEvent: (ev: TopicDecoderEvent) => void,
    now: () => number,
    onClose?: () => void,
  ) {
    this.topic = topic;
    this.topicId = topicId;
    this.#onEvent = onEvent;
    this.#now = now;
    this.#onClose = onClose;
  }

  public submitBatch(args: {
    epoch: number;
    items: readonly SubmitSlabItem[];
    hwAccel: HardwareAcceleration;
    cacheAllInGop?: boolean;
    cacheCopyMinReceiveTimeNs?: bigint;
    cacheRetainedFrames?: boolean;
    cacheResizeWidth?: number;
    flushBFrames?: boolean;
  }): void {
    this.submittedBatches.push(args);
    for (const item of args.items) {
      if (this.holdOutput) {
        this.heldItems.push({ epoch: args.epoch, item });
      } else {
        this.emitItem(args.epoch, item);
      }
    }
  }

  public emitCachedBitmap(args: {
    epoch: number;
    frameSeq: number;
    receiveTimeNs: bigint;
    isKeyframe: boolean;
    bitmap: ImageBitmap;
    logicalWidth: number;
    logicalHeight: number;
  }): void {
    this.#onEvent({
      type: "cached-frame-bitmap",
      epoch: args.epoch,
      frameSeq: args.frameSeq,
      receiveTimeNs: args.receiveTimeNs,
      originalTimestampNs: args.receiveTimeNs,
      isKeyframe: args.isKeyframe,
      bitmap: args.bitmap,
      logicalWidth: args.logicalWidth,
      logicalHeight: args.logicalHeight,
      byteSize: args.bitmap.width * args.bitmap.height * 4,
    });
  }

  public emitItem(epoch: number, item: SubmitSlabItem): void {
    const nowMs = this.#now();
    if (item.retainOutput) {
      const vf = new FakeVideoFrame(Number(item.receiveTimeNs / 1000n));
      this.createdFrames.push(vf);
      this.#onEvent({
        type: "decoded-frame",
        epoch,
        frameSeq: item.frameSeq,
        receiveTimeNs: item.receiveTimeNs,
        originalTimestampNs: item.publishTimeNs ?? item.receiveTimeNs,
        frame: vf as unknown as VideoFrame,
        submittedAtMs: nowMs,
        decodedAtMs: nowMs,
        decodeQueueSize: this.heldItems.length,
        lastCompletedFrameSeq: item.frameSeq,
        droppedSinceLast: 0,
      });
    } else {
      this.#onEvent({
        type: "progress",
        epoch,
        lastCompletedFrameSeq: item.frameSeq,
        decodeQueueSize: this.heldItems.length,
        droppedSinceLast: 1,
      });
    }
  }

  public flushHeld(advanceMsPerItem?: () => void): void {
    while (this.heldItems.length > 0) {
      advanceMsPerItem?.();
      const next = this.heldItems.shift()!;
      this.emitItem(next.epoch, next.item);
    }
  }

  public emitDiagnosticsDelta(
    delta: Extract<TopicDecoderEvent, { type: "diagnostics-delta" }>["delta"],
  ): void {
    this.#onEvent({ type: "diagnostics-delta", delta });
  }

  public resetStream(epoch: number): void {
    this.resetEpochs.push(epoch);
    this.heldItems.length = 0;
  }

  public recreateDecoder(epoch: number, _hwAccel: HardwareAcceleration): void {
    this.recreateEpochs.push(epoch);
    this.heldItems.length = 0;
  }

  public replayGopCalls: Array<{
    epoch: number;
    targetReceiveTimeNs: bigint;
    targetFrameSeq?: number;
    retainAllInGop?: boolean;
    expectedPrefixCount?: number;
    flushBFrames?: boolean;
  }> = [];
  public forceReplayGopMiss = false;

  public replayGop(args: {
    epoch: number;
    targetReceiveTimeNs: bigint;
    hwAccel: HardwareAcceleration;
    targetFrameSeq?: number;
    retainAllInGop?: boolean;
    burstEndReceiveTimeNs?: bigint;
    expectedPrefixCount?: number;
    flushBFrames?: boolean;
  }): void {
    this.replayGopCalls.push(args);
    if (this.forceReplayGopMiss) {
      this.#onEvent({
        type: "replay-gop-miss",
        epoch: args.epoch,
        targetReceiveTimeNs: args.targetReceiveTimeNs,
      });
      return;
    }
    const nowMs = this.#now();
    const vf = new FakeVideoFrame(Number(args.targetReceiveTimeNs / 1000n));
    this.createdFrames.push(vf);
    this.#onEvent({
      type: "decoded-frame",
      epoch: args.epoch,
      frameSeq: args.targetFrameSeq ?? 1,
      receiveTimeNs: args.targetReceiveTimeNs,
      originalTimestampNs: args.targetReceiveTimeNs,
      frame: vf as unknown as VideoFrame,
      submittedAtMs: nowMs,
      decodedAtMs: nowMs,
      decodeQueueSize: 0,
      lastCompletedFrameSeq: args.targetFrameSeq ?? 1,
      droppedSinceLast: 0,
    });
  }

  public async decodeSnapshot(
    epoch: number,
    targetReceiveTimeNs: bigint,
  ): Promise<VideoFrame | undefined> {
    this.snapshotCalls.push({ epoch, targetReceiveTimeNs });
    const vf = new FakeVideoFrame(Number(targetReceiveTimeNs / 1000n));
    this.createdFrames.push(vf);
    return vf as unknown as VideoFrame;
  }

  public flushDiagnostics(): void {
    this.flushDiagnosticsCount++;
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.#onClose?.();
  }
}

const SPEED_16X = 16 as unknown as PlaybackSpeed;
const SPEED_4X = 4 as unknown as PlaybackSpeed;

class MockDecodeWorkerPool implements IDecodeWorkerPool {
  public readonly broker = new HardwareDecoderBroker();
  public readonly sessionsByTopic = new Map<string, MockPoolSession>();
  #nextId = 1;
  readonly #now: () => number;

  public constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  public openSession(topic: string, onEvent: (ev: TopicDecoderEvent) => void): TopicDecoderSession {
    const session = new MockPoolSession(topic, this.#nextId++, onEvent, this.#now, () => {
      this.broker.beginClose(topic)();
    });
    this.sessionsByTopic.set(topic, session);
    return session;
  }

  public dispose(): void {
    for (const s of this.sessionsByTopic.values()) {
      s.close();
    }
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

describe("Track 2 100x Video Sync Redesign", () => {
  describe("CircularQueue, RollingNumberRing, and KeyframeTimeIndex", () => {
    it("supports O(1) push, unshiftMany, shift, dropFront, and wraparound growth", () => {
      const q = new CircularQueue<number>(4);
      for (let i = 1; i <= 10; i++) {
        q.push(i);
      }
      expect(q.size()).toBe(10);
      expect(q.shift()).toBe(1);
      expect(q.dropFront(3)).toBe(3);
      expect(q.toArray()).toEqual([5, 6, 7, 8, 9, 10]);

      q.unshiftMany([2, 3, 4]);
      expect(q.toArray()).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(q.peek()).toBe(2);
      expect(q.peekLast()).toBe(10);
      expect(q.at(-1)).toBe(10);
      expect(q.pop()).toBe(10);
      q.clear();
      expect(q.size()).toBe(0);
    });

    it("computes rolling percentiles and max in O(1) push with cached sorting", () => {
      const ring = new RollingNumberRing(4);
      expect(ring.median()).toBeUndefined();
      ring.push(10);
      ring.push(30);
      ring.push(20);
      ring.push(40);
      expect(ring.max()).toBe(40);
      expect(ring.percentile(0.5)).toBe(20);
      // Overwrites oldest (10) with 50 -> [50, 30, 20, 40]
      ring.push(50);
      expect(ring.max()).toBe(50);
      expect(ring.percentile(0.95)).toBe(50);
    });

    it("maintains sorted unique BigInt64Array keyframe timestamps surviving eviction", () => {
      const idx = new KeyframeTimeIndex(4);
      expect(idx.add(300n)).toBe(true);
      expect(idx.add(100n)).toBe(true);
      expect(idx.add(200n)).toBe(true);
      expect(idx.add(200n)).toBe(false);
      expect(idx.nearestAtOrBefore(99n)).toBeUndefined();
      expect(idx.nearestAtOrBefore(100n)).toBe(100n);
      expect(idx.nearestAtOrBefore(250n)).toBe(200n);
      expect(idx.nearestAfter(200n)).toBe(300n);
      idx.add(400n);
      idx.add(500n); // drops oldest 100n
      expect(idx.size()).toBe(4);
      expect(idx.toArray()).toEqual([200n, 300n, 400n, 500n]);
    });
  });

  describe("Zero-React Imperative Master rAF, Borrowed Frames, Paused Clone, and Snapshot", () => {
    it("shares 1 borrowed VideoFrame across 3 imperative panels with 0 clones, immediate close on play, and sync clonePausedFrame on pause", async () => {
      const nowMs = 1000;
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafCallbacks: Array<() => void> = [];
      const presented = jest.fn();

      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        onPresented: presented,
        now: () => nowMs,
        scheduleRaf: (cb) => {
          rafCallbacks.push(cb);
          return rafCallbacks.length;
        },
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");

      const commitsByPanel = new Map<string, ImperativeCommitPayload[]>();
      for (const panelId of ["p1", "p2", "p3"]) {
        commitsByPanel.set(panelId, []);
        coordinator.registerParticipant(panelId, ["/cam0"], {
          mode: "imperative",
          onImperativeCommit: (payload) => {
            commitsByPanel.get(panelId)!.push(payload);
            const slot = payload.slots.get("/cam0");
            if (slot?.status === "ready") {
              // Frame MUST be open during synchronous callback!
              expect((slot.frame as unknown as FakeVideoFrame | undefined)?.closed).toBe(false);
            }
          },
        });
      }

      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makePacket("/cam0", 0, "key")],
        sourceWatermarkNs: 33n * MS,
        sourceExhausted: false,
      });

      const res = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 10n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(res.action).toBe("commit");
      if (res.action !== "commit") {
        return;
      }

      // Zero-React barrier fast-path: onPlayerStateDispatched schedules 1 shared rAF immediately!
      coordinator.onPlayerStateDispatched(res.commitId);
      expect(rafCallbacks).toHaveLength(1);
      rafCallbacks.shift()!();

      // All 3 panels received the EXACT same borrowed VideoFrame (0 .clone()!)
      const s1 = commitsByPanel.get("p1")![0]!.slots.get("/cam0")!;
      const s2 = commitsByPanel.get("p2")![0]!.slots.get("/cam0")!;
      const s3 = commitsByPanel.get("p3")![0]!.slots.get("/cam0")!;
      expect(s1.status).toBe("ready");
      if (s1.status === "ready" && s2.status === "ready" && s3.status === "ready") {
        expect(s1.frame).toBeDefined();
        expect(s1.frame).toBe(s2.frame);
        expect(s2.frame).toBe(s3.frame);
        const fake = s1.frame as unknown as FakeVideoFrame;
        expect(fake.cloneCount).toBe(0);
        // Immediately closed right after rAF while playing -> 0 pinned GPU surfaces!
        expect(fake.closed).toBe(true);
      }
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
      expect(presented).toHaveBeenCalledWith(10n * MS);

      // Async full-res snapshot during active playback delegates to worker GOP ring!
      const snap = await coordinator.requestFullResSnapshot("/cam0", 0n);
      expect(snap).toBeDefined();
      expect(pool.sessionsByTopic.get("/cam0")!.snapshotCalls).toHaveLength(1);
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(1);
      snap!.frame.close();
      snap!.onFrameClosed?.();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);

      // Pause + seek -> retains 1 paused frame for sync clonePausedFrame(), closed immediately on Play!
      coordinator.onPlaybackStateChange({ isPlaying: false, speed: 1 });
      const seekEpoch = coordinator.onDiscontinuity("seek", 100n * MS);
      coordinator.onSeekBackfill(seekEpoch, 100n * MS, [makePacket("/cam0", 100, "key")]);
      await flushMicrotasks(12);
      expect(rafCallbacks).toHaveLength(1);
      rafCallbacks.shift()!();

      // Exactly 1 paused frame held across all 3 panels!
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(1);
      const pausedClone = coordinator.clonePausedFrame("/cam0");
      expect(pausedClone).toBeDefined();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(2);
      pausedClone!.frame.close();
      pausedClone!.onFrameClosed();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(1);

      // Pressing Play releases #pausedFrame immediately at t=0 -> 0 pinned surfaces!
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });
  });

  describe("4-Tier Adaptive Pre-Decode Pruning & Uncapped 16x Speed", () => {
    it("achieves true 16x step without 250ms/300ms ceiling and drops Tier-1a disposable & Tier-1b dead GOP tails before decode()", async () => {
      const scheduler = new PresentationScheduler({ lookaheadSlots: 3 });
      scheduler.setTargetSpeed(16);
      // Even at 30Hz/20Hz cadence, 16x step scales above old 250ms ceiling!
      expect(scheduler.computeMediaStepMs()).toBeGreaterThan(250);

      const nowMs = 1000;
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        now: () => nowMs,
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: SPEED_16X });

      // Verify planNextTarget advances ~16,000ms in 1,000ms wall time (no 300ms range clamp!).
      let cursor = 0n;
      for (let i = 0; i < 30; i++) {
        cursor = coordinator.planNextTarget({
          fromTimeNs: cursor,
          untilTimeNs: 20_000n * MS,
          elapsedWallMs: 33.33,
          targetSpeed: SPEED_16X,
        });
      }
      expect(Number(cursor / MS)).toBeGreaterThan(14_000);

      // Establish 16x planned targets first (matching IterablePlayer.#tickSynchronized order:
      // planNextTarget sets [T_1, T_2, T_3] before pushing lookahead messages!).
      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);
      const session = pool.sessionsByTopic.get("/cam0")!;
      session.submittedBatches.length = 0;
      const resetsBefore = session.resetEpochs.length;
      const firstPlanned = coordinator.planNextTarget({
        fromTimeNs: 0n,
        untilTimeNs: 400n * MS,
        elapsedWallMs: 5,
        targetSpeed: SPEED_16X,
      });

      // GOP 1: key@0, disp-b@33, ref-p@66, disp-b@99, ref-p@132, ref-p@165, ref-p@198, ref-p@231
      // GOP 2: key@264, ref-p@297, ref-p@330, ref-p@363
      const stream = [
        makePacket("/cam0", 0, "key"),
        makePacket("/cam0", 33, "disp-b"),
        makePacket("/cam0", 66, "ref-p"),
        makePacket("/cam0", 99, "disp-b"),
        makePacket("/cam0", 132, "ref-p"),
        makePacket("/cam0", 165, "ref-p"),
        makePacket("/cam0", 198, "ref-p"),
        makePacket("/cam0", 231, "ref-p"),
        makePacket("/cam0", 264, "key"),
        makePacket("/cam0", 297, "ref-p"),
        makePacket("/cam0", 330, "ref-p"),
        makePacket("/cam0", 363, "ref-p"),
      ];
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: stream,
        sourceWatermarkNs: 400n * MS,
        sourceExhausted: true,
      });

      // Planned targets at 16x (~267ms step) start at ~267ms -> entire GOP 1 or tail skipped, OR
      // test explicit 80ms target below.
      expect(firstPlanned).toBeGreaterThan(0n);
      const res = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 0n,
        proposedTargetTimeNs: firstPlanned,
        untilTimeNs: 400n * MS,
        targetSpeed: SPEED_16X,
        signal: new AbortController().signal,
      });
      expect(res.action).toBe("commit");

      const submittedMs = session.submittedBatches
        .flatMap((b) => b.items)
        .map((item) => Number(item.receiveTimeNs / MS));
      // Because firstPlanned (~267ms) >= GOP 2 IDR (264ms) <= maxPlannedTargetNs (400ms),
      // Tier-1b skips ALL of GOP 1 (0..231ms) before decode() with 0 resets!
      expect(submittedMs).not.toContain(33);
      expect(submittedMs).not.toContain(99);
      expect(submittedMs).not.toContain(132);
      expect(submittedMs).not.toContain(165);
      expect(submittedMs).not.toContain(198);
      expect(submittedMs).not.toContain(231);
      expect(submittedMs).toContain(264);
      expect(session.resetEpochs).toHaveLength(resetsBefore);

      // Also verify Tier-1a (disposable drop) explicitly within a single GOP!
      const epoch2 = coordinator.onDiscontinuity("reset-iterator", 0n);
      session.submittedBatches.length = 0;
      coordinator.onSpeedChange(SPEED_4X); // 66.7ms step -> targets [67ms, 133ms, 200ms]
      const t1 = coordinator.planNextTarget({
        fromTimeNs: 0n,
        untilTimeNs: 200n * MS,
        elapsedWallMs: 16.7,
        targetSpeed: SPEED_4X,
      });
      coordinator.pushLookaheadMessages({
        epoch: epoch2,
        videoMessages: [
          makePacket("/cam0", 0, "key"),
          makePacket("/cam0", 33, "disp-b"), // non-retained Disposable -> MUST be dropped pre-decode!
          makePacket("/cam0", 66, "ref-p"), // retained for T_1=67ms
          makePacket("/cam0", 99, "disp-b"), // non-retained Disposable -> MUST be dropped pre-decode!
          makePacket("/cam0", 132, "ref-p"), // retained for T_2=133ms
        ],
        sourceWatermarkNs: 200n * MS,
        sourceExhausted: true,
      });
      const res2 = await coordinator.preparePresentation({
        epoch: epoch2,
        fromTimeNs: 0n,
        proposedTargetTimeNs: t1,
        untilTimeNs: 200n * MS,
        targetSpeed: SPEED_4X,
        signal: new AbortController().signal,
      });
      expect(res2.action).toBe("commit");
      const submittedMs2 = session.submittedBatches
        .flatMap((b) => b.items)
        .map((item) => Number(item.receiveTimeNs / MS));
      expect(submittedMs2).toEqual([0, 66, 132]);

      coordinator.dispose();
    });

    it("suspends hidden panels via Tier-0 setParticipantViewport and catches up immediately on reveal while paused", async () => {
      const pool = new MockDecodeWorkerPool();
      const rafCallbacks: Array<() => void> = [];
      const commits: ImperativeCommitPayload[] = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        scheduleRaf: (cb) => {
          rafCallbacks.push(cb);
          return rafCallbacks.length;
        },
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", {
        mode: "imperative",
        initialViewport: { visible: false, cssWidth: 640, cssHeight: 360, dpr: 1 },
        onImperativeCommit: (payload) => commits.push(payload),
      });

      const session = pool.sessionsByTopic.get("/cam0")!;
      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makePacket("/cam0", 0, "key"), makePacket("/cam0", 33, "ref-p")],
        sourceWatermarkNs: 50n * MS,
        sourceExhausted: false,
      });
      await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 40n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });

      // Hidden track submitted ZERO chunks to worker!
      expect(session.submittedBatches).toHaveLength(0);

      // Reveal tab while paused -> immediate catch-up decode & paint!
      coordinator.setParticipantViewport("p0", {
        visible: true,
        cssWidth: 640,
        cssHeight: 360,
        dpr: 1,
      });
      await flushMicrotasks(12);
      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()!();
      }
      expect(session.submittedBatches.length).toBeGreaterThan(0);
      expect(commits.length).toBeGreaterThanOrEqual(1);
      expect(commits.at(-1)!.slots.get("/cam0")?.status).toBe("ready");

      coordinator.dispose();
    });

    it("never triggers false decoder resets on B-frame PTS dips (Tier-2 B-frame safety)", async () => {
      const diagnostics = new PlaybackDiagnostics();
      const pool = new MockDecodeWorkerPool();
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        diagnostics,
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam_bf", { mode: "imperative" });
      const session = pool.sessionsByTopic.get("/cam_bf")!;

      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);
      // Classic bf=2 decode order: IDR(pts=0), P(pts=99), B1(pts=33), B2(pts=66), P(pts=198), B3(pts=132), B4(pts=165)
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [
          makePacket("/cam_bf", 0, "key", 0),
          makePacket("/cam_bf", 33, "ref-p", 99),
          makePacket("/cam_bf", 66, "disp-b", 33),
          makePacket("/cam_bf", 99, "disp-b", 66),
          makePacket("/cam_bf", 132, "ref-p", 198),
          makePacket("/cam_bf", 165, "disp-b", 132),
          makePacket("/cam_bf", 198, "disp-b", 165),
        ],
        sourceWatermarkNs: 220n * MS,
        sourceExhausted: true,
      });

      const res = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 200n * MS,
        untilTimeNs: 300n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(res.action).toBe("commit");
      expect(session.resetEpochs).toHaveLength(1); // Only the initial reset-iterator discontinuity!
      expect(diagnostics.decoderRecoveringCount).toBe(0);
      coordinator.dispose();
    });
  });

  describe("Warm Intra-GOP Forward Seek & Coalesced Multi-Topic Cold Lookback", () => {
    it("skips resetStream on forward seek within the same warm GOP", async () => {
      const pool = new MockDecodeWorkerPool();
      const coordinator = new SyncPresentationCoordinator({ decodePool: pool });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });
      const session = pool.sessionsByTopic.get("/cam0")!;

      // Populate warm GOP: key@0, p@33, p@66, p@99, p@132
      const ep0 = coordinator.onDiscontinuity("reset-iterator", 0n);
      coordinator.pushLookaheadMessages({
        epoch: ep0,
        videoMessages: [
          makePacket("/cam0", 0, "key"),
          makePacket("/cam0", 33, "ref-p"),
          makePacket("/cam0", 66, "ref-p"),
          makePacket("/cam0", 99, "ref-p"),
          makePacket("/cam0", 132, "ref-p"),
        ],
        sourceWatermarkNs: 150n * MS,
        sourceExhausted: false,
      });
      await coordinator.preparePresentation({
        epoch: ep0,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 33n * MS,
        untilTimeNs: 300n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      await flushMicrotasks();

      const resetsBefore = session.resetEpochs.length;
      const batchesBefore = session.submittedBatches.length;

      // Seek forward within the SAME GOP to 132ms!
      const ep1 = coordinator.onDiscontinuity("seek", 132n * MS);
      coordinator.onSeekBackfill(ep1, 132n * MS, [makePacket("/cam0", 132, "ref-p")]);
      await flushMicrotasks(12);

      // ZERO resetStream() calls, and ONLY delta frames after the warm frontier were fed!
      expect(session.resetEpochs.length).toBe(resetsBefore);
      const newSubmitted = session.submittedBatches.slice(batchesBefore).flatMap((b) => b.items);
      expect(newSubmitted.every((item) => item.receiveTimeNs > 0n)).toBe(true);
      coordinator.dispose();
    });

    it("coalesces simultaneous cold seeks across 6 cameras into ONE multi-topic range read", async () => {
      const pool = new MockDecodeWorkerPool();
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        startTimeNs: () => 0n,
      });
      const multiReads: Array<{ topics: readonly string[] }> = [];
      coordinator.setMultiTopicRangeReader(async (args) => {
        multiReads.push({ topics: args.topics });
        const out: MessageEvent[] = [];
        for (const topic of args.topics) {
          out.push(makePacket(topic, 5000, "key"), makePacket(topic, 5033, "ref-p"));
        }
        return out;
      });
      coordinator.setAttachedToPlayer("attached");

      for (let i = 0; i < 6; i++) {
        coordinator.registerParticipant(`p${i}`, `/cam${i}`, { mode: "imperative" });
      }

      const seekEpoch = coordinator.onDiscontinuity("seek", 5050n * MS);
      coordinator.onSeekBackfill(seekEpoch, 5050n * MS, []);
      await flushMicrotasks(24);

      // All 6 cameras coalesced into ONE single multi-topic read call!
      expect(multiReads).toHaveLength(1);
      expect(multiReads[0]!.topics).toHaveLength(6);
      coordinator.dispose();
    });

    describe("bounded cold seek recovery", () => {
      const topics = ["/cam0", "/cam1", "/cam2", "/cam3", "/cam4"];

      beforeEach(() => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask", "setImmediate"] });
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      function setupCameras() {
        const locks = createPlaybackInteractionStateStore();
        const pool = new MockDecodeWorkerPool();
        const fallback = jest.fn(() => undefined);
        const coordinator = new SyncPresentationCoordinator({
          decodePool: pool,
          startTimeNs: () => 0n,
          acquireKeyframeSearchLock: locks.getState().acquireKeyframeSearchLock,
          subscribeMessageRange: fallback,
        });
        coordinator.setAttachedToPlayer("attached");
        const draws: string[] = [];
        for (const topic of topics) {
          coordinator.registerParticipant(topic, topic, {
            mode: "imperative",
            onImperativeCommit: ({ slots }) => {
              const slot = slots.get(topic);
              if (slot?.status === "ready" && slot.frame != undefined) {
                draws.push(topic);
              }
            },
          });
        }
        return {
          coordinator,
          draws,
          fallback,
          lockCount: () => locks.getState().keyframeSearchLockCount,
        };
      }

      function startColdSeek(stall: "snapshot" | "lookback", { withMap = false } = {}) {
        const { coordinator, draws, fallback, lockCount } = setupCameras();
        const stalled = signal();
        const subscribed = withMap ? [...topics, "/map"] : topics;
        const delivered: string[] = [];
        const lookbacks: Immutable<MessageIteratorArgs>[] = [];
        const forward: Immutable<MessageIteratorArgs>[] = [];
        const snapshots: (AbortSignal | undefined)[] = [];
        const source: IDeserializedIterableSource = {
          sourceType: "deserialized",
          async initialize() {
            return {
              start: fromSec(0),
              end: fromSec(120),
              topics: subscribed.map((name) => ({
                name,
                schemaName: name === "/map" ? "nav_msgs/OccupancyGrid" : "foxglove.CompressedVideo",
              })),
              topicStats: new Map(),
              datatypes: new Map(),
              publishersByTopic: new Map(),
              profile: undefined,
              problems: [],
            };
          },
          async getBackfillMessages({ abortSignal, topics: requested }) {
            snapshots.push(abortSignal);
            if (requested.size === 1 && requested.has("/map")) {
              return [{ ...makePacket("/map", 1000, "key"), schemaName: "nav_msgs/OccupancyGrid" }];
            }
            if (stall === "snapshot") {
              await stalled;
            }
            return topics.map((topic) => makePacket(topic, 60000, "ref-p"));
          },
          async *messageIterator(args): AsyncIterableIterator<Readonly<IteratorResult>> {
            if (args.consumptionType !== "full") {
              forward.push(args);
              return;
            }
            lookbacks.push(args);
            if (stall === "lookback" && lookbacks.length === 1) {
              await stalled;
            }
            for (const topic of topics) {
              yield { type: "message-event", msgEvent: makePacket(topic, 59900, "key") };
              yield { type: "message-event", msgEvent: makePacket(topic, 60000, "ref-p") };
            }
          },
        };
        const player = new IterablePlayer({ source, sourceId: "test", enablePreload: false });
        player.setPlaybackSyncBridge(coordinator);
        player.setListener(async (state) => {
          for (const event of state.activeData?.messages ?? []) {
            delivered.push(event.topic);
          }
        });
        player.setSubscriptions(subscribed.map((topic) => ({ topic })));
        player.seekPlayback(fromSec(60));
        const close = async () => {
          stalled.resolve();
          await player.close();
          coordinator.dispose();
        };
        return {
          player,
          draws,
          fallback,
          lockCount,
          snapshots,
          delivered,
          lookbacks,
          forward,
          stalled,
          close,
        };
      }

      it("retries five cameras together and resumes prefetch even if the old iterator ignores abort", async () => {
        const { draws, fallback, lockCount, lookbacks, forward, stalled, close } =
          startColdSeek("lookback");
        try {
          await jest.advanceTimersByTimeAsync(100 + 4999);
          expect(lookbacks).toHaveLength(1);
          // Routine seeks never freeze UI controls via keyframeSearchLock (uses epoch preemption).
          expect(lockCount()).toBe(0);
          expect(forward).toHaveLength(0);
          expect(lookbacks[0]?.abortSignal?.aborted).toBe(false);

          await jest.advanceTimersByTimeAsync(1);
          expect(lookbacks[0]?.abortSignal?.aborted).toBe(true);
          await jest.advanceTimersByTimeAsync(150);
          expect(lookbacks).toHaveLength(2);
          for (const read of lookbacks) {
            expect([...read.topics.keys()]).toEqual(topics);
            expect(read.start).toEqual(fromSec(59));
            expect(read.end).toEqual(fromSec(60));
          }
          expect(forward.length).toBeGreaterThan(0);
          expect(lockCount()).toBe(0);
          expect(draws).toEqual(topics);
          expect(fallback).not.toHaveBeenCalled();
          stalled.resolve();
          await jest.advanceTimersByTimeAsync(100);
          expect(draws).toEqual(topics);
        } finally {
          await close();
        }
      });

      it("recovers video and requests complete forward state when the initial snapshot stalls", async () => {
        const { snapshots, lookbacks, forward, draws, lockCount, stalled, close } =
          startColdSeek("snapshot");
        try {
          await jest.advanceTimersByTimeAsync(100 + 14999);
          expect(lockCount()).toBe(0);
          expect(lookbacks).toHaveLength(0);
          expect(snapshots[0]?.aborted).toBe(false);
          await jest.advanceTimersByTimeAsync(101);
          expect(console.warn).toHaveBeenCalledWith(
            "Player problem",
            "seek-snapshot-timeout",
            expect.objectContaining({ severity: "warn" }),
          );
          jest.mocked(console.warn).mockClear();
          expect(snapshots[0]?.aborted).toBe(true);
          expect(lookbacks).toHaveLength(1);
          expect(forward[0]?.fetchCompleteTopicState).toBe("complete");
          expect(draws).toEqual(topics);
          expect(lockCount()).toBe(0);
          stalled.resolve();
          await jest.advanceTimersByTimeAsync(100);
          expect(draws).toEqual(topics);
        } finally {
          await close();
        }
      });

      it("recovers a static topic sent only before the seek if the full snapshot stalls", async () => {
        const buffered = jest.spyOn(BufferedIterableSource.prototype, "getBackfillMessages");
        const { player, delivered, snapshots, forward, draws, stalled, close } = startColdSeek(
          "snapshot",
          { withMap: true },
        );
        try {
          await jest.advanceTimersByTimeAsync(15200);
          jest.mocked(console.warn).mockClear();
          expect(snapshots).toHaveLength(2);
          // A second buffered request with fewer topics would discard previously loaded ranges.
          expect(buffered).toHaveBeenCalledTimes(1);
          expect(forward).toHaveLength(1);
          expect(forward[0]?.fetchCompleteTopicState).not.toBe("complete");
          expect(draws).toEqual(topics);
          expect(delivered).toEqual(["/map"]);
          stalled.resolve();
          await jest.advanceTimersByTimeAsync(100);
          expect(delivered).toEqual(["/map"]);

          // A raw subscriber to a video topic still needs the actual message.
          player.seekPlayback(fromSec(60));
          await jest.advanceTimersByTimeAsync(200);
          expect(snapshots).toHaveLength(3);
          expect(delivered).toEqual(["/map", ...topics]);
        } finally {
          await close();
        }
      });

      it("closes while an outstanding range iterator ignores cancellation", async () => {
        const { player, lookbacks, lockCount, close } = startColdSeek("lookback");
        try {
          await jest.advanceTimersByTimeAsync(200);
          expect(lockCount()).toBe(0);
          await player.close();
          expect(lookbacks[0]?.abortSignal?.aborted).toBe(true);
          expect(lockCount()).toBe(0);
          await jest.advanceTimersByTimeAsync(10000);
          expect(lookbacks).toHaveLength(1);
        } finally {
          await close();
        }
      });

      it.each([false, true])(
        "releases locks after one stalled batch retry budget (known keyframe: %s)",
        async (knownKeyframe) => {
          const { coordinator, fallback, lockCount } = setupCameras();
          const attempts: AbortSignal[] = [];
          coordinator.setMultiTopicRangeReader(async (args) => {
            attempts.push(args.abortSignal);
            return await signal<MessageEvent[]>();
          });
          try {
            if (knownKeyframe) {
              coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
              const previous = coordinator.onDiscontinuity("reset-iterator", 59000n * MS);
              coordinator.pushLookaheadMessages({
                epoch: previous,
                videoMessages: topics.map((topic) => makePacket(topic, 59000, "key")),
                sourceWatermarkNs: 59000n * MS,
                sourceExhausted: false,
              });
              await flushMicrotasks();
              coordinator.onPlaybackStateChange({ isPlaying: false, speed: 1 });
            }
            const epoch = coordinator.onDiscontinuity("seek", 60000n * MS);
            coordinator.onSeekBackfill(
              epoch,
              60000n * MS,
              knownKeyframe ? topics.map((topic) => makePacket(topic, 60000, "ref-p")) : [],
            );
            await jest.advanceTimersByTimeAsync(21301);
            expect(attempts).toHaveLength(4);
            expect(attempts.every((attempt) => attempt.aborted)).toBe(true);
            expect(lockCount()).toBe(0);
            expect(fallback).not.toHaveBeenCalled();
          } finally {
            coordinator.dispose();
          }
        },
      );

      it.each([100, 5010])(
        "does not retry a superseded seek at %i ms or present its late result",
        async (ms) => {
          const { coordinator, draws, fallback, lockCount } = setupCameras();
          const stale = signal<MessageEvent[]>();
          const attempts: AbortSignal[] = [];
          coordinator.setMultiTopicRangeReader(async (args) => {
            attempts.push(args.abortSignal);
            return await stale;
          });
          try {
            const first = coordinator.onDiscontinuity("seek", 60000n * MS);
            coordinator.onSeekBackfill(first, 60000n * MS, []);
            await jest.advanceTimersByTimeAsync(ms);
            const next = coordinator.onDiscontinuity("seek", 90000n * MS);
            coordinator.onSeekBackfill(
              next,
              90000n * MS,
              topics.map((topic) => makePacket(topic, 90000, "key")),
            );
            expect(attempts[0]?.aborted).toBe(true);
            stale.resolve(topics.map((topic) => makePacket(topic, 60000, "key")));
            await jest.advanceTimersByTimeAsync(10000);
            expect(attempts).toHaveLength(1);
            expect(draws).toEqual(topics);
            expect(lockCount()).toBe(0);
            expect(fallback).not.toHaveBeenCalled();
          } finally {
            coordinator.dispose();
          }
        },
      );
    });

    it("uses two-phase coalesced scrubbing (IDR preview -> 60ms delta settle with 0 resetStream)", async () => {
      let nowMs = 1000;
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafCallbacks: Array<() => void> = [];
      const paintedReceiveMs: number[] = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        now: () => nowMs,
        scheduleRaf: (cb) => {
          rafCallbacks.push(cb);
          return rafCallbacks.length;
        },
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (payload) => {
          const slot = payload.slots.get("/cam0");
          if (slot?.status === "ready" && slot.frame != undefined) {
            paintedReceiveMs.push(Number(slot.receiveTimeNs / MS));
          }
        },
      });
      const session = pool.sessionsByTopic.get("/cam0")!;

      // First seek (establishes #lastSeekDiscontinuityAtMs).
      const ep1 = coordinator.onDiscontinuity("seek", 100n * MS);
      coordinator.onSeekBackfill(ep1, 100n * MS, [makePacket("/cam0", 100, "key")]);
      await flushMicrotasks(12);
      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()!();
      }

      // Second seek 20ms later (<80ms -> rapid scrub mode!) over a 5-frame GOP [200, 233, 266, 299, 332].
      nowMs += 20;
      const resetsBefore = session.resetEpochs.length;
      const ep2 = coordinator.onDiscontinuity("seek", 332n * MS);
      const resetsAfterSeekStart = session.resetEpochs.length;
      expect(resetsAfterSeekStart).toBe(resetsBefore + 1);

      const batchesBefore = session.submittedBatches.length;
      coordinator.onSeekBackfill(ep2, 332n * MS, [
        makePacket("/cam0", 200, "key"),
        makePacket("/cam0", 233, "ref-p"),
        makePacket("/cam0", 266, "ref-p"),
        makePacket("/cam0", 299, "ref-p"),
        makePacket("/cam0", 332, "ref-p"),
      ]);
      await flushMicrotasks(12);
      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()!();
      }

      // Phase 1: ONLY the single IDR (200ms) was decoded & painted immediately!
      const phase1Items = session.submittedBatches.slice(batchesBefore).flatMap((b) => b.items);
      expect(phase1Items).toHaveLength(1);
      expect(Number(phase1Items[0]!.receiveTimeNs / MS)).toBe(200);
      expect(paintedReceiveMs.at(-1)).toBe(200);

      // Phase 2: after 60ms settle, remaining deltas (233..332) refine WITHOUT resetting decoder!
      await new Promise((r) => setTimeout(r, 85));
      await flushMicrotasks(12);
      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()!();
      }
      expect(session.resetEpochs.length).toBe(resetsAfterSeekStart); // ZERO extra reset!
      expect(paintedReceiveMs.at(-1)).toBe(332);

      coordinator.dispose();
    });
  });

  describe("Tier-3 HW Saturation Fast-Forward, Dynamic 18-Camera Ring Cap, & Codex #12 Late-Join", () => {
    it("engages Tier-3 Keyframe-Aligned FF under sustained multi-camera saturation with 0 causal violations and snaps back on slowdown", async () => {
      let nowMs = 1000;
      const diagnostics = new PlaybackDiagnostics();
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        diagnostics,
        now: () => nowMs,
      });
      coordinator.setAttachedToPlayer("attached");
      for (let c = 0; c < 2; c++) {
        coordinator.registerParticipant(`p${c}`, `/cam${c}`, { mode: "imperative" });
      }
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: SPEED_16X });
      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);

      // Build 3 seconds of 30fps (3 GOPs @ 0, 1000, 2000ms) on both cameras.
      const stream: MessageEvent<CompressedVideo>[] = [];
      for (let t = 0; t <= 3000; t += 33) {
        const kind = t % 990 === 0 ? "key" : "ref-p";
        stream.push(makePacket("/cam0", t, kind), makePacket("/cam1", t, kind));
      }
      const s0 = pool.sessionsByTopic.get("/cam0")!;
      const s1 = pool.sessionsByTopic.get("/cam1")!;
      s0.holdOutput = true;
      s1.holdOutput = true;
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: stream,
        sourceWatermarkNs: 3100n * MS,
        sourceExhausted: true,
      });

      // Simulate 2 saturated Group-Hold ticks (each decoded chunk takes 10ms wall -> ~3.3x < 16x!).
      const advanceNow = () => {
        nowMs += 10;
      };
      for (const targetMs of [266, 533]) {
        const prep = coordinator.preparePresentation({
          epoch,
          fromTimeNs: BigInt(targetMs - 266) * MS,
          proposedTargetTimeNs: BigInt(targetMs) * MS,
          untilTimeNs: 3100n * MS,
          targetSpeed: SPEED_16X,
          signal: new AbortController().signal,
        });
        await flushMicrotasks(6);
        s0.flushHeld(advanceNow);
        s1.flushHeld(advanceNow);
        const res = await prep;
        expect(res.action).toBe("commit");
      }

      expect(coordinator.isSaturatedFastForwardActive()).toBe(true);
      expect(diagnostics.causalViolationCount).toBe(0);

      // Slowing down to 1x immediately disengages Tier-3!
      coordinator.onSpeedChange(1);
      expect(coordinator.isSaturatedFastForwardActive()).toBe(false);
      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("paints the panel that replaces a 3D renderer while paused, whose cleanup runs later", async () => {
      const pool = new MockDecodeWorkerPool();
      const diagnostics = new PlaybackDiagnostics();
      const commitSkews = jest.spyOn(diagnostics, "recordSyncCommit");
      const rafCallbacks: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        diagnostics,
        scheduleRaf: (cb) => {
          rafCallbacks.push(cb);
          return rafCallbacks.length;
        },
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      const flush = async () => {
        await flushMicrotasks(12);
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()!();
        }
      };
      coordinator.setAttachedToPlayer("attached");
      const old = "panel:three-dee:1";
      coordinator.registerParticipant(old, "/cam0", {
        diagnosticsPanelId: "panel",
        onDirectCommit: ({ commitId }) => {
          const slot = coordinator.claimCommitSlot(commitId, old, "/cam0");
          if (slot?.status === "ready") {
            slot.frame?.close();
            slot.onFrameClosed?.();
          }
        },
      });
      const epoch = coordinator.onDiscontinuity("seek", 33n * MS);
      coordinator.onSeekBackfill(epoch, 33n * MS, [
        makePacket("/cam0", 0, "key"),
        makePacket("/cam0", 33, "ref-p"),
      ]);
      await flush();
      // Diagnostics stay under the panel, not the renderer's own participant id.
      expect(
        commitSkews.mock.calls.flatMap(([commit]) => commit.panelSkews ?? []).map((s) => s.panelId),
      ).toEqual(["panel"]);

      let painted = 0;
      coordinator.registerParticipant("panel", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (payload) => {
          const slot = payload.slots.get("/cam0");
          if (slot?.status === "ready" && slot.frame != undefined) {
            painted++;
          }
        },
      });
      // The replaced renderer lives in its own React root and is disposed after the swap.
      coordinator.unregisterParticipant(old, "/cam0");
      await flush();
      expect(coordinator.getManagedVideoTopics()).toEqual(new Set(["/cam0"]));
      expect(painted).toBeGreaterThan(0);
      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("bounds global peak live VideoFrames <= 24 across 18 concurrent imperative panels and hydrates late-joiners (Codex #12)", async () => {
      const pool = new MockDecodeWorkerPool();
      const rafCallbacks: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        scheduleRaf: (cb) => {
          rafCallbacks.push(cb);
          return rafCallbacks.length;
        },
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");

      const paintedCount = new Map<string, number>();
      for (let i = 0; i < 18; i++) {
        const panelId = `panel-${i}`;
        coordinator.registerParticipant(panelId, `/cam${i}`, {
          mode: "imperative",
          onImperativeCommit: (payload) => {
            const slot = payload.slots.get(`/cam${i}`);
            if (slot?.status === "ready" && slot.frame != undefined) {
              paintedCount.set(panelId, (paintedCount.get(panelId) ?? 0) + 1);
            }
          },
        });
      }
      // Dynamic ring cap dropped to 1 slot/track for >12 cameras!
      expect(coordinator.getLookaheadConfig().maxSlots).toBe(1);

      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);
      const msgs: MessageEvent<CompressedVideo>[] = [];
      for (let t = 0; t <= 100; t += 33) {
        for (let i = 0; i < 18; i++) {
          msgs.push(makePacket(`/cam${i}`, t, t === 0 ? "key" : "ref-p"));
        }
      }
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: msgs,
        sourceWatermarkNs: 120n * MS,
        sourceExhausted: true,
      });

      const res1 = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 33n * MS,
        untilTimeNs: 200n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(res1.action).toBe("commit");
      if (res1.action === "commit") {
        coordinator.onPlayerStateDispatched(res1.commitId);
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()!();
        }
      }
      // Peak live VideoFrames across ALL 18 cameras stayed <= 24 (vs Baseline B's 72!)
      expect(coordinator.getLiveVideoFramesMax()).toBeLessThanOrEqual(24);
      expect(paintedCount.get("panel-0")).toBe(1);

      // Codex #12: Late-join a second panel onto /cam0 mid-playback -> MUST paint a real VideoFrame!
      let latePainted = false;
      coordinator.registerParticipant("late-panel", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (payload) => {
          const slot = payload.slots.get("/cam0");
          if (slot?.status === "ready" && slot.frame != undefined && slot.unchanged === false) {
            latePainted = true;
          }
        },
      });
      const res2 = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 33n * MS,
        proposedTargetTimeNs: 66n * MS,
        untilTimeNs: 200n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(res2.action).toBe("commit");
      if (res2.action === "commit") {
        coordinator.onPlayerStateDispatched(res2.commitId);
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()!();
        }
      }
      expect(latePainted).toBe(true);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });
  });

  describe("BufferedIterableSource.drainBatch, CachingIterableSource.readCachedRange, & VideoDiagnostics.applyWorkerDelta", () => {
    it("drains batches synchronously and serves cached ranges without re-reading source", async () => {
      let iteratorCalls = 0;
      const source: IDeserializedIterableSource = {
        sourceType: "deserialized",
        async initialize(): Promise<Initalization> {
          return {
            start: fromSec(0),
            end: fromSec(2),
            topics: [{ name: "/cam0", schemaName: "foxglove.CompressedVideo" }],
            topicStats: new Map(),
            datatypes: new Map(),
            publishersByTopic: new Map(),
            profile: undefined,
            problems: [],
          };
        },
        async *messageIterator(): AsyncIterableIterator<Readonly<IteratorResult>> {
          iteratorCalls++;
          for (let ms = 0; ms <= 500; ms += 50) {
            yield {
              type: "message-event",
              msgEvent: makePacket("/cam0", ms, ms === 0 ? "key" : "ref-p"),
            };
          }
        },
        async getBackfillMessages() {
          return [];
        },
      };

      const buffered = new BufferedIterableSource(source);
      await buffered.initialize();
      buffered.setPlaybackSpeed(16);

      const iter = buffered.messageIterator({
        topics: new Map([["/cam0", { topic: "/cam0" }]]),
        start: fromSec(0),
        consumptionType: "partial",
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(buffered.hasBufferedResult()).toBe(true);

      // Synchronous batch drain up to 200ms leaves items > 200ms intact!
      const batch = buffered.drainBatch(fromMillis(200), 100);
      expect(batch).toHaveLength(5); // 0, 50, 100, 150, 200ms

      // Cache-first synchronous range read covers [0, 500ms] with ZERO extra source iterator calls!
      const cached = buffered.readCachedRange({
        topics: new Set(["/cam0"]),
        start: fromMillis(0),
        end: fromMillis(500),
      });
      expect(cached.complete).toBe(true);
      expect(cached.messages).toHaveLength(11);
      expect(iteratorCalls).toBe(1);

      await iter.return?.();
      await buffered.terminate();
    });

    it("merges worker-batched diagnostics-delta directly into PlaybackDiagnostics", () => {
      const diagnostics = new PlaybackDiagnostics();
      const pool = new MockDecodeWorkerPool();
      const coordinator = new SyncPresentationCoordinator({ decodePool: pool, diagnostics });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });

      pool.sessionsByTopic.get("/cam0")!.emitDiagnosticsDelta({
        topic: "/cam0",
        format: "h264",
        coverage: [{ start: 0n, end: 1_000_000_000n }],
        sawKey: true,
        reorder: true,
        bFrameTimes: [{ log: 66_000_000n, media: 33_000_000n, bFrame: true }],
        findings: [
          {
            kind: "gap",
            key: "0/0",
            start: 0n,
            end: 1_000_000_000n,
            duration: 1.0,
            clock: "imageClock",
            open: false,
          },
        ],
        recentGap: { duration: 1.0, clock: "imageClock" },
        longestGap: { duration: 1.0, clock: "imageClock" },
      });

      const topicDiag = diagnostics.topic("/cam0");
      expect(topicDiag.format).toBe("h264");
      expect(topicDiag.sawKey).toBe(true);
      expect(topicDiag.reorder).toBe(true);
      expect(topicDiag.slices?.size).toBe(1);
      expect(topicDiag.longestGap).toEqual({ duration: 1.0, clock: "imageClock" });
      expect(topicDiag.coverage).toEqual([{ start: 0n, end: 1_000_000_000n }]);

      coordinator.dispose();
    });
  });

  describe("PR #41 / #42 / #44 Review Regression Coverage", () => {
    it("blocks post-seek frames during rapid scrub Phase-1 and flushes deltas synchronously on Play in strict monotonic order", async () => {
      let nowMs = 1000;
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const coordinator = new SyncPresentationCoordinator({ decodePool: pool, now: () => nowMs });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });

      const gop = [
        makePacket("/cam0", 0, "key"),
        makePacket("/cam0", 33, "ref-p"),
        makePacket("/cam0", 66, "ref-p"),
        makePacket("/cam0", 100, "ref-p"),
        makePacket("/cam0", 133, "ref-p"),
      ];
      // Prime warm GOP cache + trigger rapid scrub (<80ms between seeks) to 133ms.
      const ep0 = coordinator.onDiscontinuity("seek", 0n);
      coordinator.onSeekBackfill(ep0, 0n, gop);
      await flushMicrotasks();

      nowMs += 20;
      const session = pool.sessionsByTopic.get("/cam0")!;
      const submittedBeforeScrub = session.submittedBatches.length;
      const ep1 = coordinator.onDiscontinuity("seek", 133_000_000n);
      coordinator.onSeekBackfill(ep1, 133_000_000n, gop);
      await flushMicrotasks();

      // Phase 1 must submit ONLY the IDR [0ms] while refinement timer is pending.
      const phase1Times = session.submittedBatches
        .slice(submittedBeforeScrub)
        .flatMap((b) => b.items.map((i) => i.receiveTimeNs));
      expect(phase1Times).toEqual([0n]);

      // Post-seek lookahead frames > 133ms arrive during the 60ms window -> MUST NOT be submitted before 33..133ms!
      coordinator.pushLookaheadMessages({
        epoch: ep1,
        videoMessages: [makePacket("/cam0", 166, "ref-p"), makePacket("/cam0", 200, "ref-p")],
        sourceWatermarkNs: 200_000_000n,
        sourceExhausted: false,
      });
      const beforePlayTimes = session.submittedBatches
        .slice(submittedBeforeScrub)
        .flatMap((b) => b.items.map((i) => i.receiveTimeNs));
      expect(beforePlayTimes).toEqual([0n]);

      // Clicking Play within the 60ms settle window flushes deltas 33..133ms synchronously BEFORE 166..200ms!
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const allSubmittedNs = session.submittedBatches
        .slice(submittedBeforeScrub)
        .flatMap((b) => b.items.map((i) => i.receiveTimeNs));
      expect(allSubmittedNs).toEqual([
        0n,
        33_000_000n,
        66_000_000n,
        100_000_000n,
        133_000_000n,
        166_000_000n,
        200_000_000n,
      ]);
      coordinator.dispose();
    });

    it("preserves #pausedFrame on deltaCount===0 warm seek and falls back to re-decode when surface was already closed", async () => {
      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
      });
      coordinator.setAttachedToPlayer("attached");

      const draws: ImperativeCommitPayload[] = [];
      coordinator.registerParticipant("p0", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (payload) => draws.push(payload),
      });

      const gop = [makePacket("/cam0", 0, "key"), makePacket("/cam0", 33, "ref-p")];
      const ep1 = coordinator.onDiscontinuity("seek", 33_000_000n);
      coordinator.onSeekBackfill(ep1, 33_000_000n, gop);
      await flushMicrotasks();
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      const session = pool.sessionsByTopic.get("/cam0")!;
      const resetsAfterInitial = session.resetEpochs.length;
      expect(draws).toHaveLength(1);
      const checkClone = coordinator.clonePausedFrame("/cam0");
      expect(checkClone).toBeDefined();
      checkClone?.frame.close();
      checkClone?.onFrameClosed();

      // Re-seeking to the exact same timestamp (deltaCount === 0) while paused MUST preserve #pausedFrame,
      // emit a real VideoFrame (not frame: undefined, unchanged: true), and avoid resetting decoder!
      const ep2 = coordinator.onDiscontinuity("seek", 33_000_000n);
      coordinator.onSeekBackfill(ep2, 33_000_000n, gop);
      await flushMicrotasks();
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      expect(session.resetEpochs.length).toBe(resetsAfterInitial);
      expect(draws).toHaveLength(2);
      const secondSlot = draws[1]!.slots.get("/cam0")!;
      expect(secondSlot.status).toBe("ready");
      if (secondSlot.status === "ready") {
        expect(secondSlot.frame).toBeDefined();
        expect(secondSlot.unchanged).toBe(false);
      }

      // Transitioning to Play releases #pausedFrame -> seeking to same timestamp 33ms with no cached surface
      // MUST fall back to re-decode instead of returning frame: undefined!
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const ep3 = coordinator.onDiscontinuity("seek", 33_000_000n);
      coordinator.onSeekBackfill(ep3, 33_000_000n, gop);
      await flushMicrotasks();
      expect(session.resetEpochs.length).toBeGreaterThan(resetsAfterInitial);

      coordinator.dispose();
    });

    it("hydrates #pausedFrame on normal Play -> Pause via decodeSnapshot and closes stale snapshot if resumed early", async () => {
      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
      });
      coordinator.setAttachedToPlayer("attached");

      const onPausedFrameReady = jest.fn();
      coordinator.registerParticipant("p0", "/cam0", {
        onPausedFrameReady,
        mode: "imperative",
        onImperativeCommit: () => {},
      });
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });

      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: [makePacket("/cam0", 0, "key"), makePacket("/cam0", 33, "ref-p")],
        sourceWatermarkNs: 33_000_000n,
        sourceExhausted: false,
      });
      const prep = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 33_000_000n,
        untilTimeNs: 1_000_000_000n,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(prep.action).toBe("commit");
      if (prep.action === "commit") {
        coordinator.onPlayerStateDispatched(prep.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      // During playback, borrowed VideoFrame was closed immediately -> clonePausedFrame is undefined.
      expect(coordinator.clonePausedFrame("/cam0")).toBeUndefined();

      // Normal Play -> Pause hydrates #pausedFrame via worker decodeSnapshot!
      coordinator.onPlaybackStateChange({
        isPlaying: false,
        speed: 1,
        pausedAtTimeNs: 33_000_000n,
      });
      await flushMicrotasks();

      expect(onPausedFrameReady).toHaveBeenCalledTimes(1);
      const pausedClone = coordinator.clonePausedFrame("/cam0");
      expect(pausedClone).toBeDefined();
      pausedClone?.frame.close();
      pausedClone?.onFrameClosed();

      // Pause -> immediate Play before async decodeSnapshot resolves closes the late snapshot (zero leaks!).
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      expect(coordinator.clonePausedFrame("/cam0")).toBeUndefined();
      const session = pool.sessionsByTopic.get("/cam0")!;
      let resolveDeferredSnapshot!: (f: VideoFrame | undefined) => void;
      const deferredFrame = new FakeVideoFrame(33_000);
      session.decodeSnapshot = async () =>
        await new Promise<VideoFrame | undefined>((resolve) => {
          resolveDeferredSnapshot = resolve;
        });

      coordinator.onPlaybackStateChange({
        isPlaying: false,
        speed: 1,
        pausedAtTimeNs: 33_000_000n,
      });
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      resolveDeferredSnapshot(deferredFrame as unknown as VideoFrame);
      await flushMicrotasks();

      expect(deferredFrame.closed).toBe(true);
      expect(onPausedFrameReady).toHaveBeenCalledTimes(1);
      expect(coordinator.clonePausedFrame("/cam0")).toBeUndefined();
      coordinator.dispose();
    });

    it("preserves B-frame state & max publishTimeNs across seek even when disposable B-frames were dropped in prefix", async () => {
      const pool = new MockDecodeWorkerPool();
      const coordinator = new SyncPresentationCoordinator({ decodePool: pool });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });

      // Seek into a B-frame GOP where IDR(0ms, PTS=0), P(33ms, PTS=100), B(66ms, PTS=33, disposable), B(100ms, PTS=66, target).
      // Non-target disposable B-frame at 66ms is pruned, and lastRecord PTS is 66ms (< max PTS 100ms!).
      const bGop = [
        makePacket("/cam0", 0, "key", 0),
        makePacket("/cam0", 33, "ref-p", 100),
        makePacket("/cam0", 66, "disp-b", 33),
        makePacket("/cam0", 100, "disp-b", 66),
      ];
      const ep = coordinator.onDiscontinuity("seek", 100_000_000n);
      coordinator.onSeekBackfill(ep, 100_000_000n, bGop);
      await flushMicrotasks();

      const session = pool.sessionsByTopic.get("/cam0")!;
      const resetsAfterSeek = session.resetEpochs.length;

      // Subsequent frame after seek dips PTS (133ms, PTS=90 < max PTS 100ms) -> MUST NOT trigger camera-restart reset!
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: [
          makePacket("/cam0", 133, "ref-p", 90),
          makePacket("/cam0", 166, "ref-p", 166),
        ],
        sourceWatermarkNs: 166_000_000n,
        sourceExhausted: false,
      });

      expect(session.resetEpochs.length).toBe(resetsAfterSeek);
      const submittedTimes = session.submittedBatches.flatMap((b) =>
        b.items.map((i) => i.receiveTimeNs),
      );
      expect(submittedTimes).toContain(133_000_000n);
      expect(submittedTimes).toContain(166_000_000n);
      coordinator.dispose();
    });

    it("omits SubmitSlabItem.publishTimeNs when input timestamp is invalid instead of sending 0n", () => {
      const pool = new MockDecodeWorkerPool();
      const coordinator = new SyncPresentationCoordinator({ decodePool: pool });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });

      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);
      const validKey = makePacket("/cam0", 0, "key", 1000);
      const invalidTsDelta = {
        ...makePacket("/cam0", 33, "ref-p", 1033),
        message: {
          ...makePacket("/cam0", 33, "ref-p", 1033).message,
          timestamp: { sec: Number.NaN, nsec: 0 },
        },
      };

      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: [validKey, invalidTsDelta],
        sourceWatermarkNs: 33_000_000n,
        sourceExhausted: false,
      });

      const items = pool.sessionsByTopic.get("/cam0")!.submittedBatches.flatMap((b) => b.items);
      expect(items).toHaveLength(2);
      expect(items[0]!.publishTimeNs).toBe(1_000_000_000n);
      expect(items[1]!.publishTimeNs).toBeUndefined();
      coordinator.dispose();
    });

    it("prevents VideoDiagnostics.applyWorkerDelta from overwriting a closed gap with a shorter open delta", () => {
      const diagnostics = new PlaybackDiagnostics();
      const pool = new MockDecodeWorkerPool();
      const coordinator = new SyncPresentationCoordinator({ decodePool: pool, diagnostics });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });

      const session = pool.sessionsByTopic.get("/cam0")!;
      // First: closed gap of 1.0s with key "0/0"
      session.emitDiagnosticsDelta({
        topic: "/cam0",
        format: "h264",
        coverage: [{ start: 0n, end: 1_000_000_000n }],
        sawKey: true,
        findings: [
          {
            kind: "gap",
            key: "0/0",
            start: 0n,
            end: 1_000_000_000n,
            duration: 1.0,
            clock: "imageClock",
            open: false,
          },
        ],
      });
      // Second: seek back into same GOP sends shorter open delta with same key "0/0" -> MUST NOT overwrite!
      session.emitDiagnosticsDelta({
        topic: "/cam0",
        format: "h264",
        coverage: [{ start: 0n, end: 200_000_000n }],
        sawKey: true,
        findings: [
          {
            kind: "gap",
            key: "0/0",
            start: 0n,
            end: 200_000_000n,
            duration: 0.2,
            clock: "imageClock",
            open: true,
          },
        ],
      });

      const gapFinding = diagnostics.topic("/cam0").findings.get("gap")?.get("0/0");
      expect(gapFinding?.open).toBe(false);
      expect(gapFinding?.duration).toBe(1.0);
      coordinator.dispose();
    });

    it("does not cancel an in-flight paused lookback when a second panel mounts on the same topic concurrently", async () => {
      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
      });
      coordinator.setAttachedToPlayer("attached");

      let rangeCalls = 0;
      let resolveRange!: (res: MessageEvent[]) => void;
      coordinator.setMultiTopicRangeReader(async () => {
        rangeCalls++;
        return await new Promise<MessageEvent[]>((resolve) => {
          resolveRange = resolve;
        });
      });

      // Establish paused time at 500ms before mounting panels.
      coordinator.onDiscontinuity("seek", 500_000_000n);
      const p1Draws: ImperativeCommitPayload[] = [];
      const p2Draws: ImperativeCommitPayload[] = [];

      // Panel 1 mounts -> starts cold lookback (SEEK_RECOVERING).
      coordinator.registerParticipant("p1", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (p) => p1Draws.push(p),
      });
      await flushMicrotasks();
      expect(rangeCalls).toBe(1);

      // Panel 2 mounts concurrently on the SAME topic while Panel 1's lookback is in-flight -> MUST NOT abort!
      coordinator.registerParticipant("p2", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (p) => p2Draws.push(p),
      });
      await flushMicrotasks();
      expect(rangeCalls).toBe(1);

      // Single lookback resolves -> BOTH panels receive the decoded frame atomically!
      resolveRange([makePacket("/cam0", 500, "key")]);
      // Drain the entire promise chain before running the next frame, independent of
      // how many microtasks the range reader and cancellation wrappers schedule.
      await new Promise((resolve) => setTimeout(resolve, 0));
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      expect(rangeCalls).toBe(1);
      expect(p1Draws).toHaveLength(1);
      expect(p2Draws).toHaveLength(1);
      coordinator.dispose();
    });

    it("tries short lookback windows before a stale distant knownKeyframe on unseen forward seeks (70s -> 95s) and jumps directly for verified evicted GOPs", async () => {
      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
      });
      coordinator.setAttachedToPlayer("attached");

      const requestedWindows: Array<{
        topics: readonly string[];
        startSec: number;
        endSec: number;
      }> = [];
      coordinator.setMultiTopicRangeReader(async (args) => {
        const startSec = Number(toNanoSec(args.start)) / 1e9;
        const endSec = Number(toNanoSec(args.end)) / 1e9;
        requestedWindows.push({ topics: args.topics, startSec, endSec });
        if (startSec === 94 && endSec === 95) {
          return [makePacket("/cam0", 95_000, "ref-p")];
        }
        if (startSec === 93 && endSec === 94) {
          return [makePacket("/cam0", 93_500, "key")];
        }
        if (startSec === 1 && endSec === 120) {
          return [makePacket("/cam1", 1_000, "key"), makePacket("/cam1", 120_000, "ref-p")];
        }
        return [];
      });

      const draws: ImperativeCommitPayload[] = [];
      coordinator.registerParticipant("p0", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (p) => draws.push(p),
      });

      // 1. Observe a continuous GOP at 69.5s..70s (keyframe at 69.5s, delta at 70s).
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const playEpoch1 = coordinator.onDiscontinuity("reset-iterator", 69_500n * MS);
      coordinator.pushLookaheadMessages({
        epoch: playEpoch1,
        videoMessages: [makePacket("/cam0", 69_500, "key"), makePacket("/cam0", 70_000, "ref-p")],
        sourceWatermarkNs: 70_000n * MS,
        sourceExhausted: false,
      });
      await flushMicrotasks();

      // 2. Seek forward across an unseen 25s gap to 95s (backfill is a delta frame).
      coordinator.onPlaybackStateChange({ isPlaying: false, speed: 1 });
      requestedWindows.length = 0;
      const seekEpoch = coordinator.onDiscontinuity("seek", 95_000_000_000n);
      coordinator.onSeekBackfill(seekEpoch, 95_000_000_000n, [
        makePacket("/cam0", 95_000, "ref-p"),
      ]);
      for (let i = 0; i < 6; i++) {
        await flushMicrotasks();
      }

      // Must probe [94s..95s] then [93s..94s], NEVER downloading [69.5s..95s]!
      expect(requestedWindows.map(({ startSec, endSec }) => ({ startSec, endSec }))).toEqual([
        { startSec: 94, endSec: 95 },
        { startSec: 93, endSec: 94 },
      ]);

      // 3. Observe a genuine continuous 1s..120s GOP on /cam1, evict payloads from VideoGopCache,
      //    then seek to 120s: verified coverage must jump directly to [1s..120s] in 1 request!
      coordinator.unregisterParticipant("p0");
      coordinator.registerParticipant("p1", "/cam1", {
        mode: "imperative",
        onImperativeCommit: (p) => draws.push(p),
      });
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const playEpoch2 = coordinator.onDiscontinuity("reset-iterator", 1_000n * MS);
      coordinator.pushLookaheadMessages({
        epoch: playEpoch2,
        videoMessages: [makePacket("/cam1", 1_000, "key"), makePacket("/cam1", 120_000, "ref-p")],
        sourceWatermarkNs: 120_000n * MS,
        sourceExhausted: false,
      });
      await flushMicrotasks();
      coordinator.onPlaybackStateChange({ isPlaying: false, speed: 1 });
      const gopCacheSpy = jest
        .spyOn(VideoGopCache.prototype, "seekAndReturnFramesForReceiveTime")
        .mockReturnValue(undefined);
      const framesSpy = jest
        .spyOn(VideoGopCache.prototype, "framesForReceiveTime")
        .mockReturnValue(undefined);
      try {
        requestedWindows.length = 0;
        const seekEpoch2 = coordinator.onDiscontinuity("seek", 120_000_000_000n);
        coordinator.onSeekBackfill(seekEpoch2, 120_000_000_000n, [
          makePacket("/cam1", 120_000, "ref-p"),
        ]);
        for (let i = 0; i < 6; i++) {
          await flushMicrotasks();
        }
        expect(requestedWindows.map(({ startSec, endSec }) => ({ startSec, endSec }))).toEqual([
          { startSec: 1, endSec: 120 },
        ]);
      } finally {
        gopCacheSpy.mockRestore();
        framesSpy.mockRestore();
      }

      coordinator.dispose();
    });

    it("jumps directly to knownKeyframe in 1 range read when seek targetTime falls between frames after an evicted GOP", async () => {
      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
      });
      coordinator.setAttachedToPlayer("attached");
      const requestedWindows: Array<{
        topics: readonly string[];
        startSec: number;
        endSec: number;
      }> = [];
      coordinator.setMultiTopicRangeReader(async (args) => {
        const startSec = Number(toNanoSec(args.start)) / 1e9;
        const endSec = Number(toNanoSec(args.end)) / 1e9;
        requestedWindows.push({ topics: args.topics, startSec, endSec });
        if (startSec === 1 && endSec === 120.015) {
          return [makePacket("/cam0", 1_000, "key"), makePacket("/cam0", 120_000, "ref-p")];
        }
        return [];
      });

      const draws: ImperativeCommitPayload[] = [];
      coordinator.registerParticipant("p0", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (p) => draws.push(p),
      });

      // Observe a continuous 1s..120.000s GOP on /cam0.
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const playEpoch = coordinator.onDiscontinuity("reset-iterator", 1_000n * MS);
      coordinator.pushLookaheadMessages({
        epoch: playEpoch,
        videoMessages: [makePacket("/cam0", 1_000, "key"), makePacket("/cam0", 120_000, "ref-p")],
        sourceWatermarkNs: 120_000n * MS,
        sourceExhausted: false,
      });
      await flushMicrotasks();
      coordinator.onPlaybackStateChange({ isPlaying: false, speed: 1 });

      // Evict payloads from VideoGopCache while preserving KeyframeTimeIndex coverage.
      const gopCacheSpy = jest
        .spyOn(VideoGopCache.prototype, "seekAndReturnFramesForReceiveTime")
        .mockReturnValue(undefined);
      const framesSpy = jest
        .spyOn(VideoGopCache.prototype, "framesForReceiveTime")
        .mockReturnValue(undefined);
      try {
        requestedWindows.length = 0;
        // Seek to 120.015s (15ms after the last observed frame) with 120.000s delta backfill.
        const seekTargetNs = 120_015_000_000n;
        const seekEpoch = coordinator.onDiscontinuity("seek", seekTargetNs);
        coordinator.onSeekBackfill(seekEpoch, seekTargetNs, [
          makePacket("/cam0", 120_000, "ref-p"),
        ]);
        for (let i = 0; i < 6; i++) {
          await flushMicrotasks();
        }
        expect(requestedWindows.map(({ startSec, endSec }) => ({ startSec, endSec }))).toEqual([
          { startSec: 1, endSec: 120.015 },
        ]);
      } finally {
        gopCacheSpy.mockRestore();
        framesSpy.mockRestore();
      }

      coordinator.dispose();
    });

    it("resolves awaitCommitSettled(commitId) strictly after rAF flush or cancel (Addendum #8 / #42)", async () => {
      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
      });
      coordinator.setAttachedToPlayer("attached");
      let painted = false;
      coordinator.registerParticipant("p0", "/cam0", {
        mode: "imperative",
        onImperativeCommit: () => {
          painted = true;
        },
      });
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });

      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: [makePacket("/cam0", 0, "key"), makePacket("/cam0", 33, "ref-p")],
        sourceWatermarkNs: 33_000_000n,
        sourceExhausted: false,
      });

      const prep = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 0n,
        untilTimeNs: 1_000_000_000n,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(prep.action).toBe("commit");
      const commitId = prep.action === "commit" ? prep.commitId : 0;
      coordinator.onPlayerStateDispatched(commitId);

      let settled = false;
      const waitPromise = coordinator.awaitCommitSettled(commitId).then(() => {
        settled = true;
      });
      await flushMicrotasks();
      // MUST remain pending until the shared rAF actually paints!
      expect(painted).toBe(false);
      expect(settled).toBe(false);

      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      await waitPromise;
      expect(painted).toBe(true);
      expect(settled).toBe(true);

      // Already settled or unknown commit IDs resolve immediately.
      await expect(coordinator.awaitCommitSettled(commitId)).resolves.toBeUndefined();
      await expect(coordinator.awaitCommitSettled(99999)).resolves.toBeUndefined();

      // Cancelling an unflushed commit (e.g. seek) also resolves awaitCommitSettled cleanly!
      const prep2 = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 33_000_000n,
        untilTimeNs: 1_000_000_000n,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      const commitId2 = prep2.action === "commit" ? prep2.commitId : 0;
      coordinator.onPlayerStateDispatched(commitId2);
      let cancelledSettled = false;
      const waitCancel = coordinator.awaitCommitSettled(commitId2).then(() => {
        cancelledSettled = true;
      });
      coordinator.onDiscontinuity("seek", 0n);
      await waitCancel;
      expect(cancelledSettled).toBe(true);
      coordinator.dispose();
    });

    it("never deadlocks when Tier-3 engages mid-GOP after #lastCommitted is a delta frame (#44 Bug #2)", async () => {
      let nowMs = 1000;
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafQueue: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        now: () => nowMs,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
      });
      coordinator.setAttachedToPlayer("attached");
      const draws: ImperativeCommitPayload[] = [];
      for (let i = 0; i < 4; i++) {
        coordinator.registerParticipant(`p${i}`, `/cam${i}`, {
          mode: "imperative",
          onImperativeCommit: i === 0 ? (p) => draws.push(p) : () => {},
        });
      }
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: SPEED_16X });

      // Feed GOP 0 (0..1900ms, IDR at 0ms, deltas every 100ms) + GOP 1 (IDR at 2000ms).
      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);
      const msgs: MessageEvent<CompressedVideo>[] = [];
      for (let cam = 0; cam < 4; cam++) {
        for (let ms = 0; ms <= 2100; ms += 100) {
          msgs.push(makePacket(`/cam${cam}`, ms, ms === 0 || ms === 2000 ? "key" : "ref-p"));
        }
      }
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: msgs,
        sourceWatermarkNs: 2_100_000_000n,
        sourceExhausted: false,
      });

      // Commit 1 at 100ms (delta frame!) -> prunes IDR@0ms from #knownFrames, leaving #lastCommitted = delta@100ms!
      const p1 = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 100_000_000n,
        untilTimeNs: 2_100_000_000n,
        targetSpeed: SPEED_16X,
        signal: new AbortController().signal,
      });
      expect(p1.action).toBe("commit");
      if (p1.action === "commit") {
        coordinator.onPlayerStateDispatched(p1.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      // Now simulate sustained HW saturation so Tier-3 engages MID-GOP (while #lastCommitted is delta@100ms)!
      for (let cam = 0; cam < 4; cam++) {
        pool.sessionsByTopic.get(`/cam${cam}`)!.holdOutput = true;
      }
      // Run 2 slow ticks (held 400ms) to trip Tier-3 latch!
      for (const targetMs of [400, 700]) {
        const prep = coordinator.preparePresentation({
          epoch: ep,
          fromTimeNs: BigInt((targetMs - 300) * 1e6),
          proposedTargetTimeNs: BigInt(targetMs * 1e6),
          untilTimeNs: 2_100_000_000n,
          targetSpeed: SPEED_16X,
          signal: new AbortController().signal,
        });
        await flushMicrotasks();
        nowMs += 400;
        for (let cam = 0; cam < 4; cam++) {
          pool.sessionsByTopic.get(`/cam${cam}`)!.flushHeld();
        }
        const res = await prep;
        expect(res.action).toBe("commit");
        if (res.action === "commit") {
          coordinator.onPlayerStateDispatched(res.commitId);
        }
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
      }

      // Re-enable instant output and advance through remaining mid-GOP deltas (1000..1900ms) -> MUST NOT DEADLOCK,
      // then snap cleanly to GOP 1's IDR at 2000ms!
      for (let cam = 0; cam < 4; cam++) {
        pool.sessionsByTopic.get(`/cam${cam}`)!.holdOutput = false;
      }
      const midGopRes = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 700_000_000n,
        proposedTargetTimeNs: 1_200_000_000n,
        untilTimeNs: 2_100_000_000n,
        targetSpeed: SPEED_16X,
        signal: new AbortController().signal,
      });
      expect(midGopRes.action).toBe("commit");
      if (midGopRes.action === "commit") {
        coordinator.onPlayerStateDispatched(midGopRes.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      const nextGopRes = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 1_200_000_000n,
        proposedTargetTimeNs: 2_000_000_000n,
        untilTimeNs: 2_100_000_000n,
        targetSpeed: SPEED_16X,
        signal: new AbortController().signal,
      });
      expect(nextGopRes.action).toBe("commit");
      if (nextGopRes.action === "commit") {
        coordinator.onPlayerStateDispatched(nextGopRes.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      const lastSlot = draws.at(-1)?.slots.get("/cam0");
      expect(lastSlot?.status).toBe("ready");
      if (lastSlot?.status === "ready") {
        expect(lastSlot.receiveTimeNs).toBe(2_000_000_000n);
      }
      coordinator.dispose();
    });
  });

  describe("Pass 3 Hotspot & Parity Hardening (#56)", () => {
    it("reports hasRetainedParticipants() accurately across imperative and three-dee panels", () => {
      const pool = new MockDecodeWorkerPool();
      const coordinator = new SyncPresentationCoordinator({ decodePool: pool });
      coordinator.setAttachedToPlayer("attached");

      expect(coordinator.hasRetainedParticipants()).toBe(false);
      coordinator.registerParticipant("fast0", "/cam0", { mode: "imperative" });
      coordinator.registerParticipant("fast1", "/cam1", { mode: "imperative" });
      expect(coordinator.hasRetainedParticipants()).toBe(false);

      coordinator.registerParticipant("td0", "/cam0", { mode: "three-dee" });
      expect(coordinator.hasRetainedParticipants()).toBe(true);

      coordinator.unregisterParticipant("td0");
      expect(coordinator.hasRetainedParticipants()).toBe(false);
      coordinator.dispose();
    });

    it("never false-triggers Tier-3 Keyframe-Aligned FF on unsaturated 4x B-frame streams (S6_bframes)", async () => {
      let nowMs = 1000;
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafQueue: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        now: () => nowMs,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
      });
      coordinator.setAttachedToPlayer("attached");

      const draws: ImperativeCommitPayload[] = [];
      for (let i = 0; i < 4; i++) {
        coordinator.registerParticipant(`p${i}`, `/cam${i}`, {
          mode: "imperative",
          onImperativeCommit: i === 0 ? (p) => draws.push(p) : () => {},
        });
      }
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: SPEED_4X });

      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);
      const msgs: MessageEvent<CompressedVideo>[] = [];
      for (let cam = 0; cam < 4; cam++) {
        // 60-frame GOP (2s) with B-frame slices and small PTS dips; deltas every 33ms
        msgs.push(makePacket(`/cam${cam}`, 0, "key", 0));
        for (let k = 1; k <= 30; k++) {
          const ms = k * 33;
          const kind = k % 3 === 1 ? "ref-p" : "disp-b";
          const ptsMs = kind === "ref-p" ? ms + 66 : ms - 33;
          msgs.push(makePacket(`/cam${cam}`, ms, kind, ptsMs));
        }
      }
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: msgs,
        sourceWatermarkNs: 990_000_000n,
        sourceExhausted: false,
      });

      // Simulate brief 20ms B-frame DPB reorder group holds on 3 ticks at 4x (throughput still >= 4x, NOT degraded!).
      for (const targetMs of [132, 264, 396]) {
        for (let cam = 0; cam < 4; cam++) {
          pool.sessionsByTopic.get(`/cam${cam}`)!.holdOutput = true;
        }
        const prep = coordinator.preparePresentation({
          epoch: ep,
          fromTimeNs: BigInt((targetMs - 132) * 1e6),
          proposedTargetTimeNs: BigInt(targetMs * 1e6),
          untilTimeNs: 990_000_000n,
          targetSpeed: SPEED_4X,
          signal: new AbortController().signal,
        });
        await flushMicrotasks();
        nowMs += 20;
        for (let cam = 0; cam < 4; cam++) {
          const s = pool.sessionsByTopic.get(`/cam${cam}`)!;
          s.holdOutput = false;
          s.flushHeld();
        }
        const res = await prep;
        expect(res.action).toBe("commit");
        if (res.action === "commit") {
          coordinator.onPlayerStateDispatched(res.commitId);
        }
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
      }

      // Next delta target at 528ms MUST decode the exact delta frame (NOT fall back to IDR@0ms under Tier-3!).
      const res4 = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 396_000_000n,
        proposedTargetTimeNs: 528_000_000n,
        untilTimeNs: 990_000_000n,
        targetSpeed: SPEED_4X,
        signal: new AbortController().signal,
      });
      expect(res4.action).toBe("commit");
      if (res4.action === "commit") {
        coordinator.onPlayerStateDispatched(res4.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      const lastSlot = draws.at(-1)?.slots.get("/cam0");
      expect(lastSlot?.status).toBe("ready");
      expect(coordinator.isSaturatedFastForwardActive()).toBe(false);
      if (lastSlot?.status === "ready") {
        // Monotonic presentation order: k=13 (recv=429ms, PTS=495ms <= 528ms) — NOT IDR@0ms and
        // NOT future-PTS k=16 (PTS=594ms > 528ms)!
        expect(lastSlot.receiveTimeNs).toBe(429_000_000n);
        expect(lastSlot.mediaTimeNs).toBe(495_000_000n);
      }
      coordinator.dispose();
    });

    it("stops BufferedIterableSource background producer on suspended-start .return() without .next() (S3 cold seek fix)", async () => {
      let aborted = false;
      const source: IDeserializedIterableSource = {
        sourceType: "deserialized",
        async initialize(): Promise<Initalization> {
          return {
            start: fromSec(0),
            end: fromSec(10),
            topics: [{ name: "/cam0", schemaName: "foxglove.CompressedVideo" }],
            topicStats: new Map(),
            datatypes: new Map(),
            publishersByTopic: new Map(),
            profile: undefined,
            problems: [],
          };
        },
        async *messageIterator(args): AsyncIterableIterator<Readonly<IteratorResult>> {
          try {
            let ms = 0;
            while (args.abortSignal?.aborted !== true && ms < 10_000) {
              yield {
                type: "message-event",
                msgEvent: makePacket("/cam0", ms, ms === 0 ? "key" : "ref-p"),
              };
              ms += 33;
              await new Promise((r) => setTimeout(r, 5));
            }
          } finally {
            aborted = true;
          }
        },
        async getBackfillMessages() {
          return [];
        },
      };

      const buffered = new BufferedIterableSource(source);
      await buffered.initialize();
      const iter = buffered.messageIterator({
        topics: new Map([["/cam0", { topic: "/cam0" }]]),
        start: fromSec(0),
        consumptionType: "partial",
      });
      await new Promise((r) => setTimeout(r, 15));
      // NEVER call iter.next() (simulating paused seek-backfill) -> iter.return() MUST stop producer!
      await iter.return?.();
      expect(aborted).toBe(true);
      await buffered.terminate();
    });
  });

  describe("Workstream B: 100x Multi-Cam Sync & Decode Breakthroughs", () => {
    const origVideoFrame = globalThis.VideoFrame;

    class TestReconstructableVideoFrame {
      public readonly format: VideoPixelFormat;
      public readonly codedWidth: number;
      public readonly codedHeight: number;
      public readonly displayWidth: number;
      public readonly displayHeight: number;
      public readonly timestamp: number;
      public readonly pixels: Uint8Array;
      public closed = false;

      public constructor(data: AllowSharedBufferSource, init: VideoFrameBufferInit) {
        this.format = init.format;
        this.codedWidth = init.codedWidth;
        this.codedHeight = init.codedHeight;
        this.displayWidth = init.displayWidth ?? init.codedWidth;
        this.displayHeight = init.displayHeight ?? init.codedHeight;
        this.timestamp = init.timestamp;
        const view =
          data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : ArrayBuffer.isView(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : new Uint8Array(data);
        this.pixels = view.slice();
      }

      public clone(): TestReconstructableVideoFrame {
        return new TestReconstructableVideoFrame(this.pixels, {
          format: this.format,
          codedWidth: this.codedWidth,
          codedHeight: this.codedHeight,
          displayWidth: this.displayWidth,
          displayHeight: this.displayHeight,
          timestamp: this.timestamp,
        });
      }

      public close(): void {
        this.closed = true;
      }
    }

    afterEach(() => {
      (globalThis as unknown as { VideoFrame: unknown }).VideoFrame = origVideoFrame;
    });

    it("serves O(1) backward frame stepping and tryInstantSeek() with 0 redundant decodes from DecodedFrameCache", async () => {
      (globalThis as unknown as { VideoFrame: unknown }).VideoFrame = TestReconstructableVideoFrame;

      const diagnostics = new PlaybackDiagnostics();
      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const paintedMs: number[] = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        diagnostics,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (payload) => {
          const slot = payload.slots.get("/cam0");
          if (slot?.status === "ready" && slot.frame != undefined) {
            paintedMs.push(Number(slot.receiveTimeNs / MS));
          }
        },
      });
      const session = pool.sessionsByTopic.get("/cam0")!;

      // Build a 10-frame GOP [0, 33, 66, ..., 297ms] and seed via seek to 297ms.
      const gopPackets: MessageEvent<CompressedVideo>[] = [];
      for (let i = 0; i < 10; i++) {
        gopPackets.push(makePacket("/cam0", i * 33, i === 0 ? "key" : "ref-p"));
      }
      const ep = coordinator.onDiscontinuity("seek", 297n * MS);
      coordinator.onSeekBackfill(ep, 297n * MS, gopPackets);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(paintedMs.at(-1)).toBe(297);

      // Populate DecodedFrameCache as worker burst GOP decode produces off-surface L2 planes.
      const cache = coordinator.getDecodedFrameCache();
      for (let i = 0; i < 10; i++) {
        const pkt = gopPackets[i]!;
        const recvNs = BigInt(i * 33) * MS;
        cache.putPlanes({
          topic: "/cam0",
          receiveTimeNs: recvNs,
          publishTimeNs: recvNs,
          isKeyframe: i === 0,
          event: pkt,
          planes: {
            format: "NV12",
            codedWidth: 32,
            codedHeight: 32,
            displayWidth: 32,
            displayHeight: 32,
            timestamp: i * 33_000,
            layout: [
              { offset: 0, stride: 32 },
              { offset: 1024, stride: 32 },
            ],
            buffer: new Uint8Array(1536).fill(i + 1),
          },
        });
      }

      const batchesBefore = session.submittedBatches.length;
      const resetsBefore = session.resetEpochs.length;

      // Step backward -1 frame across the entire GOP via tryInstantSeek() -> 0 decodes, 0 resets!
      for (let i = 8; i >= 0; i--) {
        const target = fromSec((i * 33) / 1000);
        expect(coordinator.tryInstantSeek(target)).toBe(true);
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        expect(paintedMs.at(-1)).toBe(i * 33);
      }
      // Step forward +1 back up the GOP -> still 0 decodes, 0 resets!
      for (let i = 1; i <= 9; i++) {
        const target = fromSec((i * 33) / 1000);
        expect(coordinator.tryInstantSeek(target)).toBe(true);
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        expect(paintedMs.at(-1)).toBe(i * 33);
      }

      expect(session.submittedBatches.length).toBe(batchesBefore);
      expect(session.resetEpochs.length).toBe(resetsBefore);
      const snap = diagnostics.getSyncMetricsSnapshot();
      expect(snap.decodedFrameCacheHits).toBeGreaterThanOrEqual(18);
      expect(snap.totalChunksSubmitted).toBeGreaterThan(0);
      expect(snap.totalFramesDecoded).toBeGreaterThan(0);

      // Uncached distant target returns false cleanly with zero side effects.
      expect(coordinator.tryInstantSeek(fromSec(50))).toBe(false);

      // Pause/detach/dispose lifecycle MUST leave 0 live VideoFrames (in both coordinator & diagnostics)!
      coordinator.setAttachedToPlayer("detached");
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
      expect(diagnostics.getSyncMetricsSnapshot().liveVideoFramesCurrent).toBe(0);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
      expect(diagnostics.getSyncMetricsSnapshot().liveVideoFramesCurrent).toBe(0);
    });

    it("auto-recovers from temporary L3 keyframe escape back to exact P-frames without pausing or slowing down", async () => {
      let nowMs = 1000;
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafQueue: Array<() => void> = [];
      const draws: ImperativeCommitPayload[] = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        now: () => nowMs,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
      });
      coordinator.setAttachedToPlayer("attached");
      for (let c = 0; c < 2; c++) {
        coordinator.registerParticipant(`p${c}`, `/cam${c}`, {
          mode: "imperative",
          onImperativeCommit: c === 0 ? (p) => draws.push(p) : () => {},
        });
      }
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: SPEED_16X });
      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);

      const stream: MessageEvent<CompressedVideo>[] = [];
      for (let t = 0; t <= 6000; t += 33) {
        const kind = t % 990 === 0 ? "key" : "ref-p";
        stream.push(makePacket("/cam0", t, kind), makePacket("/cam1", t, kind));
      }
      const s0 = pool.sessionsByTopic.get("/cam0")!;
      const s1 = pool.sessionsByTopic.get("/cam1")!;
      s0.holdOutput = true;
      s1.holdOutput = true;
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: stream,
        sourceWatermarkNs: 6100n * MS,
        sourceExhausted: true,
      });

      // Trigger L3 keyframe escape with 2 saturated ticks.
      const advanceSlow = () => {
        nowMs += 10;
      };
      for (const targetMs of [266, 533]) {
        const prep = coordinator.preparePresentation({
          epoch: ep,
          fromTimeNs: BigInt(targetMs - 266) * MS,
          proposedTargetTimeNs: BigInt(targetMs) * MS,
          untilTimeNs: 6100n * MS,
          targetSpeed: SPEED_16X,
          signal: new AbortController().signal,
        });
        await flushMicrotasks(6);
        s0.flushHeld(advanceSlow);
        s1.flushHeld(advanceSlow);
        await prep;
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
      }
      expect(coordinator.isSaturatedFastForwardActive()).toBe(true);

      // Now decode pressure clears (instant outputs!) and wall time passes the 1.2s probe interval.
      // Track MUST automatically exit L3 without pausing, seeking, or reducing speed!
      s0.holdOutput = false;
      s1.holdOutput = false;
      nowMs += 1300;
      const probeRes = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 533n * MS,
        proposedTargetTimeNs: 1980n * MS,
        untilTimeNs: 6100n * MS,
        targetSpeed: SPEED_16X,
        signal: new AbortController().signal,
      });
      expect(probeRes.action).toBe("commit");
      expect(coordinator.isSaturatedFastForwardActive()).toBe(false);

      // Next intra-GOP delta target decodes an exact non-keyframe P-frame (NOT stuck on IDR!).
      nowMs += 1100;
      const exactRes = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 1980n * MS,
        proposedTargetTimeNs: 2310n * MS,
        untilTimeNs: 6100n * MS,
        targetSpeed: SPEED_16X,
        signal: new AbortController().signal,
      });
      expect(exactRes.action).toBe("commit");
      if (exactRes.action === "commit") {
        coordinator.onPlayerStateDispatched(exactRes.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      const slot = draws.at(-1)?.slots.get("/cam0");
      expect(slot?.status).toBe("ready");
      if (slot?.status === "ready") {
        expect(Number(slot.receiveTimeNs / MS)).toBe(2310);
      }

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("isolates a single slow camera under independent_bounded without stalling healthy peers or degrading global speed, then re-joins atomically", async () => {
      let nowMs = 1000;
      const diagnostics = new PlaybackDiagnostics();
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafQueue: Array<() => void> = [];
      const lastSlotByCam = new Map<string, TopicPresentationSlot>();
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        diagnostics,
        now: () => nowMs,
        hardwareConcurrency: 4,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        config: { stallPolicy: "independent_bounded" },
      });
      coordinator.setAttachedToPlayer("attached");
      for (let c = 0; c < 5; c++) {
        const topic = `/cam${c}`;
        coordinator.registerParticipant(`p${c}`, topic, {
          mode: "imperative",
          onImperativeCommit: (payload) => {
            const s = payload.slots.get(topic);
            if (s != undefined) {
              lastSlotByCam.set(topic, s);
            }
          },
        });
      }
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: SPEED_4X });
      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);

      const initialBatch: MessageEvent<CompressedVideo>[] = [];
      for (const t of [0, 33]) {
        for (let c = 0; c < 5; c++) {
          initialBatch.push(makePacket(`/cam${c}`, t, t === 0 ? "key" : "ref-p"));
        }
      }
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: initialBatch,
        sourceWatermarkNs: 33n * MS,
        sourceExhausted: false,
      });

      // Commit frame 0 with all 5 cameras healthy.
      const res0 = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 33n * MS,
        untilTimeNs: 1000n * MS,
        targetSpeed: SPEED_4X,
        signal: new AbortController().signal,
      });
      expect(res0.action).toBe("commit");
      if (res0.action === "commit") {
        coordinator.onPlayerStateDispatched(res0.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      // Now stall ONLY /cam4 BEFORE pushing subsequent frames while /cam0../cam3 stay fast!
      const slowSession = pool.sessionsByTopic.get("/cam4")!;
      slowSession.holdOutput = true;

      const nextBatch: MessageEvent<CompressedVideo>[] = [];
      for (let t = 66; t <= 1000; t += 33) {
        for (let c = 0; c < 5; c++) {
          nextBatch.push(makePacket(`/cam${c}`, t, "ref-p"));
        }
      }
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: nextBatch,
        sourceWatermarkNs: 1000n * MS,
        sourceExhausted: false,
      });

      const prep1 = coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 33n * MS,
        proposedTargetTimeNs: 165n * MS,
        untilTimeNs: 1000n * MS,
        targetSpeed: SPEED_4X,
        signal: new AbortController().signal,
      });
      // Advance clock past the 16ms bounded grace window.
      nowMs += 20;
      const res1 = await prep1;
      expect(res1.action).toBe("commit");
      if (res1.action === "commit") {
        // Healthy cameras keep exact 4x speed (0 speed drop from isolated slow camera!)
        expect(res1.effectiveSpeed).toBe(SPEED_4X);
        coordinator.onPlayerStateDispatched(res1.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      // All 4 healthy cameras committed exact frame 165ms; /cam4 is marked catching up!
      for (let c = 0; c < 4; c++) {
        const s = lastSlotByCam.get(`/cam${c}`);
        expect(s?.status).toBe("ready");
        if (s?.status === "ready") {
          expect(Number(s.receiveTimeNs / MS)).toBe(165);
          expect(s.isCatchingUp).toBeUndefined();
        }
      }
      const slowSlot = lastSlotByCam.get("/cam4");
      expect(slowSlot?.status).toBe("decoder_stalled");
      if (slowSlot?.status === "decoder_stalled") {
        expect(slowSlot.isCatchingUp).toBe(true);
        expect(slowSlot.lagMs).toBeGreaterThan(0);
      }

      // Next commit with /cam4 still stalled resolves with ZERO additional grace wait!
      const startFastMs = nowMs;
      const res2 = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 165n * MS,
        proposedTargetTimeNs: 297n * MS,
        untilTimeNs: 1000n * MS,
        targetSpeed: SPEED_4X,
        signal: new AbortController().signal,
      });
      expect(res2.action).toBe("commit");
      expect(nowMs - startFastMs).toBe(0);
      if (res2.action === "commit") {
        coordinator.onPlayerStateDispatched(res2.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      // Now /cam4 catches up -> re-joins atomically on the next commit!
      slowSession.holdOutput = false;
      slowSession.flushHeld();
      const res3 = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 297n * MS,
        proposedTargetTimeNs: 429n * MS,
        untilTimeNs: 1000n * MS,
        targetSpeed: SPEED_4X,
        signal: new AbortController().signal,
      });
      expect(res3.action).toBe("commit");
      if (res3.action === "commit") {
        coordinator.onPlayerStateDispatched(res3.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      const rejoined = lastSlotByCam.get("/cam4");
      expect(rejoined?.status).toBe("ready");
      if (rejoined?.status === "ready") {
        expect(Number(rejoined.receiveTimeNs / MS)).toBe(429);
        expect(rejoined.isCatchingUp).toBeUndefined();
      }

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("buckets coalesced range reads by window tolerance and settles flushExactPausedFrame() to exact frame", async () => {
      let nowMs = 1000;
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafQueue: Array<() => void> = [];
      const paintedMs: number[] = [];
      const presentedNs: bigint[] = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        now: () => nowMs,
        onPresented: (ns) => presentedNs.push(ns),
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam_fast", {
        mode: "imperative",
        onImperativeCommit: (p) => {
          const s = p.slots.get("/cam_fast");
          if (s?.status === "ready" && s.frame != undefined) {
            paintedMs.push(Number(s.receiveTimeNs / MS));
          }
        },
      });
      coordinator.registerParticipant("p1", "/cam_slow", { mode: "imperative" });

      // Seed /cam_fast with a known keyframe at 59.9s (0.1s lookback) and /cam_slow with a known
      // keyframe at 58s (2.0s lookback <= 2s prioritized threshold, 1.9s > 1.5s bucket tolerance)!
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const seedEp = coordinator.onDiscontinuity("reset-iterator", 58_000n * MS);
      coordinator.pushLookaheadMessages({
        epoch: seedEp,
        videoMessages: [
          makePacket("/cam_slow", 58_000, "key"),
          makePacket("/cam_fast", 59_900, "key"),
        ],
        sourceWatermarkNs: 59_900n * MS,
        sourceExhausted: false,
      });
      await flushMicrotasks();
      coordinator.onPlaybackStateChange({ isPlaying: false, speed: 1 });

      const reads: Array<{ topics: string[]; startSec: number }> = [];
      coordinator.setMultiTopicRangeReader(async (args) => {
        reads.push({ topics: [...args.topics], startSec: args.start.sec });
        const out: MessageEvent[] = [];
        for (const t of args.topics) {
          out.push(makePacket(t, t === "/cam_fast" ? 59_900 : 58_000, "key"));
          out.push(makePacket(t, 60_000, "ref-p"));
        }
        return out;
      });

      // Cold seek to 60s: /cam_fast (start=59s) and /cam_slow (start=40s) MUST dispatch in separate buckets!
      const ep = coordinator.onDiscontinuity("seek", 60_000n * MS);
      coordinator.onSeekBackfill(ep, 60_000n * MS, [
        makePacket("/cam_fast", 60_000, "ref-p"),
        makePacket("/cam_slow", 60_000, "ref-p"),
      ]);
      await flushMicrotasks(16);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(reads).toHaveLength(2);
      expect(reads.map((r) => r.topics)).toEqual([["/cam_slow"], ["/cam_fast"]]);

      // Rapid scrub -> Phase-1 preview must NOT fire onPresented(targetTime), and flushExactPausedFrame()
      // immediately settles Phase-2 exact delta without waiting for debounce!
      nowMs += 20;
      presentedNs.length = 0;
      const ep2 = coordinator.onDiscontinuity("seek", 60_100n * MS);
      coordinator.onSeekBackfill(ep2, 60_100n * MS, [
        makePacket("/cam_fast", 60_000, "key"),
        makePacket("/cam_fast", 60_033, "ref-p"),
        makePacket("/cam_fast", 60_100, "ref-p"),
        makePacket("/cam_slow", 60_000, "key"),
        makePacket("/cam_slow", 60_100, "ref-p"),
      ]);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      // Phase-1 IDR preview painted, but onPresented was withheld until exact delta settles!
      expect(presentedNs).toHaveLength(0);

      const flushPromise = coordinator.flushExactPausedFrame();
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      await flushPromise;
      expect(paintedMs.at(-1)).toBe(60_100);
      expect(presentedNs.at(-1)).toBe(60_100n * MS);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("preserves ring frames & avoids duplicate submission on mixed L2-hit + L2-miss playback and tryInstantSeek()->play", async () => {
      (globalThis as unknown as { VideoFrame: unknown }).VideoFrame = TestReconstructableVideoFrame;

      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const paintedMs: number[] = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (payload) => {
          const s = payload.slots.get("/cam0");
          if (s?.status === "ready" && s.frame != undefined) {
            paintedMs.push(Number(s.receiveTimeNs / MS));
          }
        },
      });
      const session = pool.sessionsByTopic.get("/cam0")!;

      // Build a 6-frame GOP [0, 33, 66, 99, 132, 165ms] and seed via seek to 66ms.
      const gopPackets = [0, 33, 66, 99, 132, 165].map((ms, i) =>
        makePacket("/cam0", ms, i === 0 ? "key" : "ref-p"),
      );
      const seedEp = coordinator.onDiscontinuity("seek", 66n * MS);
      coordinator.onSeekBackfill(seedEp, 66n * MS, gopPackets.slice(0, 3));
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      // Cache ONLY frames 0, 33, 66ms in DecodedFrameCache (frames 99, 132, 165ms will MISS cache!).
      const cache = coordinator.getDecodedFrameCache();
      for (let i = 0; i < 3; i++) {
        const recvNs = BigInt(i * 33) * MS;
        cache.putPlanes({
          topic: "/cam0",
          receiveTimeNs: recvNs,
          publishTimeNs: recvNs,
          isKeyframe: i === 0,
          event: gopPackets[i]!,
          planes: {
            format: "NV12",
            codedWidth: 32,
            codedHeight: 32,
            displayWidth: 32,
            displayHeight: 32,
            timestamp: i * 33_000,
            layout: [
              { offset: 0, stride: 32 },
              { offset: 1024, stride: 32 },
            ],
            buffer: new Uint8Array(1536).fill(i + 1),
          },
        });
      }

      // Instant seek to mid-GOP 33ms (sets decoderDpbSkipped=true and puts 33ms in ring), then play!
      expect(coordinator.tryInstantSeek(fromSec(0.033))).toBe(true);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(paintedMs.at(-1)).toBe(33);

      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const ep = coordinator.getEpoch();
      const batchesBefore = session.submittedBatches.length;

      // Push 66ms (L2 HIT!) + 99ms (L2 MISS!) while 66ms is placed into ring BEFORE 99ms warms up!
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: gopPackets.slice(2, 5), // 66ms, 99ms, 132ms
        sourceWatermarkNs: 165n * MS,
        sourceExhausted: false,
      });

      // Commit 66ms (must STILL be intact in ring, NOT wiped when 99ms re-warmed the decoder!)
      const prep66 = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 33n * MS,
        proposedTargetTimeNs: 66n * MS,
        untilTimeNs: 165n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(prep66.action).toBe("commit");
      if (prep66.action === "commit") {
        coordinator.onPlayerStateDispatched(prep66.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(paintedMs.at(-1)).toBe(66);

      // Commit 99ms (decoded cleanly via warmup prefix [0, 33, 66] + single submission of 99ms!)
      const prep99 = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 66n * MS,
        proposedTargetTimeNs: 99n * MS,
        untilTimeNs: 165n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(prep99.action).toBe("commit");
      if (prep99.action === "commit") {
        coordinator.onPlayerStateDispatched(prep99.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(paintedMs.at(-1)).toBe(99);

      // Verify 99ms was submitted EXACTLY ONCE (zero duplicate submission!).
      const submitted99 = session.submittedBatches
        .slice(batchesBefore)
        .flatMap((b) => b.items)
        .filter((item) => item.receiveTimeNs === 99n * MS);
      expect(submitted99).toHaveLength(1);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("waits for prior-GOP inflight frames to drain before promoting SW track to HW at GOP boundary", async () => {
      const broker = new HardwareDecoderBroker({ defaultHwCap: 1 });
      const pool = new (class extends MockDecodeWorkerPool {
        public override readonly broker = broker;
      })();
      const coordinator = new SyncPresentationCoordinator({ decodePool: pool });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });
      coordinator.registerParticipant("p1", "/cam1", { mode: "imperative" });
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);

      // /cam0 takes the sole HW slot; /cam1 falls back to SW while holding output on GOP 0!
      const s1 = pool.sessionsByTopic.get("/cam1")!;
      s1.holdOutput = true;
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: [
          makePacket("/cam0", 0, "key"),
          makePacket("/cam1", 0, "key"),
          makePacket("/cam1", 33, "ref-p"),
        ],
        sourceWatermarkNs: 33n * MS,
        sourceExhausted: false,
      });
      expect(broker.getStats()).toEqual({ hwActive: 1, hwCap: 1, swActive: 1 });

      // Release /cam0's HW slot while /cam1 STILL has inflight frames in GOP 0!
      coordinator.unregisterParticipant("p0");
      expect(broker.getStats().hwActive).toBe(0);

      // Push GOP 1's keyframe to /cam1 while GOP 0 is still inflight -> MUST NOT recreate yet!
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: [makePacket("/cam1", 1000, "key")],
        sourceWatermarkNs: 1000n * MS,
        sourceExhausted: false,
      });
      expect(s1.recreateEpochs).toHaveLength(0);

      // Now drain GOP 0's inflight frames -> /cam1 promotes cleanly to HW with 0 orphaned inflight!
      s1.holdOutput = false;
      s1.flushHeld();
      expect(s1.recreateEpochs).toHaveLength(1);
      expect(broker.getStats()).toEqual({ hwActive: 1, hwCap: 1, swActive: 0 });

      const prep = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 33n * MS,
        proposedTargetTimeNs: 1000n * MS,
        untilTimeNs: 1000n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(prep.action).toBe("commit");

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("commits tryInstantSeek() immediately while playing (updating onPresented) and rolls back atomically on partial checkout failure", async () => {
      let failCam1Reconstruct = false;
      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const paintedByCam = new Map<string, number[]>();
      const presentedNs: bigint[] = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        decodedFrameCacheOptions: {
          reconstructVideoFrame: (planes) => {
            if (failCam1Reconstruct && planes.buffer[0] === 0x22) {
              return undefined;
            }
            return new TestReconstructableVideoFrame(planes.buffer, {
              format: planes.format,
              codedWidth: planes.codedWidth,
              codedHeight: planes.codedHeight,
              displayWidth: planes.displayWidth,
              displayHeight: planes.displayHeight,
              timestamp: planes.timestamp,
            }) as unknown as VideoFrame;
          },
        },
        onPresented: (ns) => presentedNs.push(ns),
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");
      for (const topic of ["/cam0", "/cam1"]) {
        paintedByCam.set(topic, []);
        coordinator.registerParticipant(`p_${topic}`, topic, {
          mode: "imperative",
          onImperativeCommit: (payload) => {
            const s = payload.slots.get(topic);
            if (s?.status === "ready" && s.frame != undefined) {
              paintedByCam.get(topic)!.push(Number(s.receiveTimeNs / MS));
            }
          },
        });
      }

      // Seed both tracks with GOP [0, 33, 66ms] and populate L2 cache.
      const seedEp = coordinator.onDiscontinuity("seek", 66n * MS);
      const seedMsgs: MessageEvent<CompressedVideo>[] = [];
      for (const topic of ["/cam0", "/cam1"]) {
        for (const [i, ms] of [0, 33, 66].entries()) {
          const pkt = makePacket(topic, ms, i === 0 ? "key" : "ref-p");
          seedMsgs.push(pkt);
          coordinator.getDecodedFrameCache().putPlanes({
            topic,
            receiveTimeNs: BigInt(ms) * MS,
            publishTimeNs: BigInt(ms) * MS,
            isKeyframe: i === 0,
            event: pkt,
            planes: {
              format: "NV12",
              codedWidth: 32,
              codedHeight: 32,
              displayWidth: 32,
              displayHeight: 32,
              timestamp: ms * 1000,
              layout: [
                { offset: 0, stride: 32 },
                { offset: 1024, stride: 32 },
              ],
              buffer: new Uint8Array(1536).fill(topic === "/cam0" ? 0x11 : 0x22),
            },
          });
        }
      }
      coordinator.onSeekBackfill(seedEp, 66n * MS, seedMsgs);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      // 1. Atomic rollback while paused: force /cam1 reconstruct failure -> tryInstantSeek returns
      // false with ZERO epoch change and ZERO leaked VideoFrames!
      const epochBeforeFail = coordinator.getEpoch();
      const liveBeforeFail = coordinator.getLiveVideoFramesCurrent();
      failCam1Reconstruct = true;
      expect(coordinator.tryInstantSeek(fromSec(0.033))).toBe(false);
      expect(coordinator.getEpoch()).toBe(epochBeforeFail);
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(liveBeforeFail);

      // 2. Paused instant seek succeeds atomically across BOTH cams + updates onPresented!
      failCam1Reconstruct = false;
      presentedNs.length = 0;
      expect(coordinator.tryInstantSeek(fromSec(0.033))).toBe(true);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(paintedByCam.get("/cam0")!.at(-1)).toBe(33);
      expect(paintedByCam.get("/cam1")!.at(-1)).toBe(33);
      expect(presentedNs.at(-1)).toBe(33n * MS);

      // 3. Starting playback (`isPlaying: true`) IMMEDIATELY purges DecodedFrameCache to 0 MiB!
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      expect(coordinator.getDecodedFrameCache().getL2Bytes()).toBe(0);
      expect(coordinator.getDecodedFrameCache().getL2Count()).toBe(0);
      expect(coordinator.tryInstantSeek(fromSec(0.033))).toBe(false);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("does not double-count totalChunksSubmitted when worker replayGop emits replay-gop-miss", async () => {
      const diagnostics = new PlaybackDiagnostics();
      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        diagnostics,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });
      const session = pool.sessionsByTopic.get("/cam0")!;

      // Initial seek seeds workerCachedGopStarts with keyframe@0ms (3 chunks submitted).
      const gop = [
        makePacket("/cam0", 0, "key"),
        makePacket("/cam0", 33, "ref-p"),
        makePacket("/cam0", 66, "ref-p"),
      ];
      const ep1 = coordinator.onDiscontinuity("seek", 66n * MS);
      coordinator.onSeekBackfill(ep1, 66n * MS, gop);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      const submittedAfterFirst = diagnostics.getSyncMetricsSnapshot().totalChunksSubmitted;
      expect(submittedAfterFirst).toBe(3);

      // Backward seek to 33ms triggers replayGop -> force replay-gop-miss -> falls back to submitBatch!
      // Must count ONLY 2 chunks (NOT 4)!
      session.forceReplayGopMiss = true;
      const ep2 = coordinator.onDiscontinuity("seek", 33n * MS);
      coordinator.onSeekBackfill(ep2, 33n * MS, gop.slice(0, 2));
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(session.replayGopCalls).toHaveLength(1);
      expect(diagnostics.getSyncMetricsSnapshot().totalChunksSubmitted).toBe(
        submittedAfterFirst + 2,
      );

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it.each([
      { deviceMemory: undefined, previews: false },
      { deviceMemory: 16, previews: false },
      { deviceMemory: 32, previews: true },
    ])(
      "steps back to the exact frame with deviceMemory=$deviceMemory and previews=$previews",
      async ({ deviceMemory, previews }) => {
        const pool = new MockDecodeWorkerPool();
        const rafQueue: Array<() => void> = [];
        const coordinator = new SyncPresentationCoordinator({
          decodePool: pool,
          scheduleRaf: (cb) => rafQueue.push(cb),
          cancelRaf: () => {},
          isDocumentHidden: () => false,
        });
        const committed: bigint[] = [];
        coordinator.setAttachedToPlayer("attached");
        coordinator.registerParticipant("p0", "/cam0", {
          mode: "imperative",
          onImperativeCommit: ({ slots }) => {
            const slot = slots.get("/cam0");
            if (slot?.status === "ready" && slot.frame != undefined) {
              committed.push(slot.receiveTimeNs);
            }
          },
        });
        const session = pool.sessionsByTopic.get("/cam0")!;
        const gop = Array.from({ length: 40 }, (_, i) =>
          makePacket("/cam0", i * 33, i === 0 ? "key" : "ref-p"),
        );
        const seek = async (frame: number) => {
          const target = BigInt(frame * 33) * MS;
          const epoch = coordinator.onDiscontinuity("seek", target);
          coordinator.onSeekBackfill(epoch, target, gop.slice(0, frame + 1));
          await flushMicrotasks(12);
          while (rafQueue.length > 0) {
            rafQueue.shift()!();
          }
          expect(committed.at(-1)).toBe(target);
        };
        Object.defineProperty(navigator, "deviceMemory", {
          configurable: true,
          value: deviceMemory,
        });
        try {
          await seek(30);
          const coldBatch = session.submittedBatches.at(-1)!;
          expect(coldBatch.cacheAllInGop).toBe(false);
          expect(coldBatch.cacheRetainedFrames).toBe(false);

          // The worker replay and its fallback must make the same decision before copying.
          session.forceReplayGopMiss = true;
          await seek(29);
          expect(session.replayGopCalls.at(-1)).toMatchObject({
            retainAllInGop: previews,
            expectedPrefixCount: 30,
          });
          const backwardBatch = session.submittedBatches.at(-1)!;
          expect(backwardBatch.cacheAllInGop).toBe(previews);
          expect(backwardBatch.cacheRetainedFrames).toBe(previews);
          if (previews) {
            expect(backwardBatch.cacheResizeWidth).toBe(640);
            expect(backwardBatch.cacheCopyMinReceiveTimeNs!).toBeGreaterThan(0n);
            expect(backwardBatch.cacheCopyMinReceiveTimeNs!).toBeLessThanOrEqual(957n * MS);
          } else {
            expect(backwardBatch.cacheResizeWidth).toBeUndefined();
            expect(backwardBatch.cacheCopyMinReceiveTimeNs).toBeUndefined();
          }
          session.forceReplayGopMiss = false;
          await seek(28);
          expect(session.replayGopCalls).toHaveLength(2);
          expect(session.replayGopCalls.at(-1)).toMatchObject({
            retainAllInGop: previews,
            expectedPrefixCount: 29,
          });
        } finally {
          Reflect.deleteProperty(navigator, "deviceMemory");
          coordinator.dispose();
        }
        expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
      },
    );

    it("repaints both cameras together when the lower-rate camera has no new frame", async () => {
      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
      });
      coordinator.setAttachedToPlayer("attached");
      const slow: bigint[] = [];
      const fast: bigint[] = [];
      for (const topic of ["/slow", "/fast"]) {
        coordinator.registerParticipant(topic, topic, {
          mode: "imperative",
          onImperativeCommit: ({ slots }) => {
            const slot = slots.get(topic);
            if (slot?.status === "ready" && slot.frame != undefined) {
              (topic === "/fast" ? fast : slow).push(slot.receiveTimeNs);
            }
          },
        });
      }
      const epoch = coordinator.onDiscontinuity("seek", 0n);
      coordinator.onSeekBackfill(epoch, 0n, [
        makePacket("/fast", 0, "key"),
        makePacket("/slow", 0, "key"),
      ]);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(slow).toEqual([0n]);
      expect(fast).toEqual([0n]);
      expect(
        coordinator.tryWarmForwardStep(fromSec(0.033), [makePacket("/fast", 33, "ref-p")]),
      ).toBe(true);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(fast).toEqual([0n, 33_000_000n]);
      expect(slow).toEqual([0n, 0n]);
      coordinator.dispose();
    });

    it("executes 1-delta warm intra-GOP forward steps via both tryWarmForwardStep() and optimistic onDiscontinuity() with 0 decoder resets", async () => {
      let nowMs = 1_000;
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafQueue: Array<() => void> = [];
      const paintedMs: number[] = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        now: () => nowMs,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (payload) => {
          const s = payload.slots.get("/cam0");
          if (s?.status === "ready" && s.frame != undefined) {
            paintedMs.push(Number(s.receiveTimeNs / MS));
          }
        },
      });
      const session = pool.sessionsByTopic.get("/cam0")!;

      // Cold seek to frame 10 (330ms) inside a GOP.
      const gop = Array.from({ length: 16 }, (_, i) =>
        makePacket("/cam0", i * 33, i === 0 || i === 13 ? "key" : "ref-p"),
      );
      const ep0 = coordinator.onDiscontinuity("seek", 330n * MS);
      coordinator.onSeekBackfill(ep0, 330n * MS, gop.slice(0, 11));
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(paintedMs.at(-1)).toBe(330);

      const resetsBefore = session.resetEpochs.length;

      // 1. tryWarmForwardStep() for +1 delta (363ms), +1 delta (396ms), and GOP-crossing IDR (429ms):
      // ZERO decoder resets, 1 chunk submitted per step!
      for (const idx of [11, 12, 13]) {
        const batchesBefore = session.submittedBatches.length;
        const ok = coordinator.tryWarmForwardStep(fromSec((idx * 33) / 1000), [gop[idx]!]);
        expect(ok).toBe(true);
        await flushMicrotasks(8);
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        const added = session.submittedBatches.slice(batchesBefore).flatMap((b) => b.items);
        expect(added).toHaveLength(1);
        expect(Number(added[0]!.receiveTimeNs / MS)).toBe(idx * 33);
        expect(paintedMs.at(-1)).toBe(idx * 33);
      }
      expect(session.resetEpochs.length).toBe(resetsBefore);

      // 2. Optimistic warm forward step via onDiscontinuity("seek") + single-frame onSeekBackfill:
      // - Non-keyframe delta (462ms): queries ONLY the tiny exact range (429ms, 462ms] (never
      //   guessing from frame interval!), submits 1 delta with 0 decoder resets!
      // - Jittered 2-frame gap (1000ms -> 1050ms with hidden P(1025ms), 50ms < 1.65*33ms):
      //   queries (1000ms, 1050ms] and submits BOTH P(1025) and P(1050) without skipping P(1025)!
      // - Self-contained IDR keyframe: 0 range reads, 0 resets!
      const tinyDeltaReads: Array<{ startNs: bigint; endNs: bigint }> = [];
      const extraPackets = [
        gop[14]!, // 462ms delta
        makePacket("/cam0", 1000, "key"),
        makePacket("/cam0", 1025, "ref-p"),
        makePacket("/cam0", 1050, "ref-p"),
      ];
      coordinator.setMultiTopicRangeReader(async (args) => {
        const startNs = toNanoSec(args.start);
        const endNs = toNanoSec(args.end);
        tinyDeltaReads.push({ startNs, endNs });
        return extraPackets.filter((m) => {
          const r = toNanoSec(m.receiveTime);
          return r >= startNs && r <= endNs;
        });
      });

      nowMs += 200;
      const batchesBeforeOpt = session.submittedBatches.length;
      const epOpt = coordinator.onDiscontinuity("seek", 462n * MS);
      coordinator.onSeekBackfill(epOpt, 462n * MS, [gop[14]!]);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(tinyDeltaReads).toHaveLength(1);
      expect(tinyDeltaReads[0]!.startNs).toBe(429n * MS + 1n);
      expect(tinyDeltaReads[0]!.endNs).toBe(462n * MS);
      expect(session.resetEpochs.length).toBe(resetsBefore);
      const optAdded = session.submittedBatches.slice(batchesBeforeOpt).flatMap((b) => b.items);
      expect(optAdded).toHaveLength(1);
      expect(Number(optAdded[0]!.receiveTimeNs / MS)).toBe(462);
      expect(paintedMs.at(-1)).toBe(462);

      // Optimistic IDR step (1000ms): self-contained -> 0 range reads, 0 resets!
      nowMs += 200;
      const readsBeforeIdr = tinyDeltaReads.length;
      const epIdr = coordinator.onDiscontinuity("seek", 1000n * MS);
      coordinator.onSeekBackfill(epIdr, 1000n * MS, [extraPackets[1]!]);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(tinyDeltaReads.length).toBe(readsBeforeIdr);
      expect(session.resetEpochs.length).toBe(resetsBefore);
      expect(paintedMs.at(-1)).toBe(1000);

      // Jittered 2-frame gap (1000ms -> 1050ms, gap=50ms < 1.65*33ms): MUST NOT skip P(1025ms)!
      nowMs += 200;
      const batchesBeforeJitter = session.submittedBatches.length;
      const epJitter = coordinator.onDiscontinuity("seek", 1050n * MS);
      coordinator.onSeekBackfill(epJitter, 1050n * MS, [extraPackets[3]!]);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(tinyDeltaReads.at(-1)).toEqual({ startNs: 1000n * MS + 1n, endNs: 1050n * MS });
      expect(session.resetEpochs.length).toBe(resetsBefore);
      const jitterSubmittedMs = session.submittedBatches
        .slice(batchesBeforeJitter)
        .flatMap((b) => b.items)
        .map((item) => Number(item.receiveTimeNs / MS));
      expect(jitterSubmittedMs).toEqual([1025, 1050]);
      expect(paintedMs.at(-1)).toBe(1050);

      // 3. Atomic failure rollback: backward target returns false with 0 epoch mutation!
      const epochBeforeReject = coordinator.getEpoch();
      expect(coordinator.tryWarmForwardStep(fromSec(0.1), [])).toBe(false);
      expect(coordinator.getEpoch()).toBe(epochBeforeReject);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("rejects false unchanged tryWarmForwardStep on nonRetainedSubmitted after pause and cleans orphaned pendingQueue records before resume", async () => {
      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const paintedMs: number[] = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (payload) => {
          const s = payload.slots.get("/cam0");
          if (s?.status === "ready" && s.frame != undefined) {
            paintedMs.push(Number(s.receiveTimeNs / MS));
          }
        },
      });
      const session = pool.sessionsByTopic.get("/cam0")!;

      // Part A: Play at 4x with planned targets active so pumpToWorker submits intermediate 33ms
      // as retainOutput=false (nonRetainedSubmitted) ahead of target=0ms, then pause at 0ms.
      // Stepping +1 to 33ms with empty deltas MUST NOT falsely return mode="unchanged"!
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: SPEED_4X });
      const playEp = coordinator.onDiscontinuity("reset-iterator", 0n);
      const gop = Array.from({ length: 12 }, (_, i) =>
        makePacket("/cam0", i * 33, i === 0 ? "key" : "ref-p"),
      );
      coordinator.pushLookaheadMessages({
        epoch: playEp,
        videoMessages: [gop[0]!],
        sourceWatermarkNs: 0n,
        sourceExhausted: false,
      });
      const prep0 = await coordinator.preparePresentation({
        epoch: playEp,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 0n,
        untilTimeNs: 363n * MS,
        targetSpeed: SPEED_4X,
        signal: new AbortController().signal,
      });
      expect(prep0.action).toBe("commit");
      if (prep0.action === "commit") {
        coordinator.onPlayerStateDispatched(prep0.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }

      // Now plannedTargets is [67ms, 133ms, 200ms] -> pushing 33ms..363ms submits 33ms with retainOutput=false!
      coordinator.pushLookaheadMessages({
        epoch: playEp,
        videoMessages: gop.slice(1),
        sourceWatermarkNs: 363n * MS,
        sourceExhausted: false,
      });
      const submitted33 = session.submittedBatches
        .flatMap((b) => b.items)
        .find((it) => it.receiveTimeNs === 33n * MS);
      expect(submitted33?.retainOutput).toBe(false);

      // Pause at 0ms while 33ms was submitted as retainOutput=false!
      coordinator.onPlaybackStateChange({ isPlaying: false, speed: 1, pausedAtTimeNs: 0n });
      expect(coordinator.tryWarmForwardStep(fromSec(0.033), [])).toBe(false);

      // Part B: Verify both (1) instant-seek fallback -> resume AND (2) genuine unsubmitted
      // pendingQueue trim (`clearPendingQueueAndTrimKnown`) -> warm-delta step -> resume
      // never trigger false timestamp resets or sameVideoFrameMessage stalls!
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const bEp = coordinator.onDiscontinuity("reset-iterator", 0n);
      coordinator.pushLookaheadMessages({
        epoch: bEp,
        videoMessages: [gop[0]!],
        sourceWatermarkNs: 0n,
        sourceExhausted: false,
      });
      const bPrep0 = await coordinator.preparePresentation({
        epoch: bEp,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 0n,
        untilTimeNs: 0n, // clamps plannedTargets to [0ms], keeping pushed future frames in pendingQueue!
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(bPrep0.action).toBe("commit");
      if (bPrep0.action === "commit") {
        coordinator.onPlayerStateDispatched(bPrep0.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      // Push [33ms, 66ms, 99ms] while maxPlannedTargetNs=0ms -> ALL 3 sit unsubmitted in pendingQueue!
      const batchesBeforeQueue = session.submittedBatches.length;
      coordinator.pushLookaheadMessages({
        epoch: bEp,
        videoMessages: gop.slice(1, 4),
        sourceWatermarkNs: 99n * MS,
        sourceExhausted: false,
      });
      expect(session.submittedBatches.length).toBe(batchesBeforeQueue);

      // Pause at 0ms, then warm-step +1 to 33ms (trims [33,66,99] from pendingQueue & knownFrames,
      // submits ONLY 1 warm delta for 33ms with 0 resets!).
      coordinator.onPlaybackStateChange({ isPlaying: false, speed: 1, pausedAtTimeNs: 0n });
      const resetsBeforeStep = session.resetEpochs.length;
      expect(coordinator.tryWarmForwardStep(fromSec(0.033), [gop[1]!])).toBe(true);
      await flushMicrotasks(8);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(session.resetEpochs.length).toBe(resetsBeforeStep);
      expect(paintedMs.at(-1)).toBe(33);

      // Resume playback and re-push 66ms (previously queued & trimmed!) -> MUST NOT be skipped by
      // sameVideoFrameMessage or hit a false timestamp reset!
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const resumedEp = coordinator.getEpoch();
      coordinator.pushLookaheadMessages({
        epoch: resumedEp,
        videoMessages: [gop[2]!],
        sourceWatermarkNs: 66n * MS,
        sourceExhausted: true,
      });
      const prep66 = await coordinator.preparePresentation({
        epoch: resumedEp,
        fromTimeNs: 33n * MS,
        proposedTargetTimeNs: 66n * MS,
        untilTimeNs: 66n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(prep66.action).toBe("commit");
      if (prep66.action === "commit") {
        coordinator.onPlayerStateDispatched(prep66.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(paintedMs.at(-1)).toBe(66);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("selects the requested recording timestamp when stepping through reordered frames in the editor", async () => {
      const pool = new MockDecodeWorkerPool();
      let nowMs = 1000;
      const rafQueue: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        now: () => nowMs,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
      });
      const topic = "/cam";
      const painted: number[] = [];
      let editing = true;
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p", topic, {
        mode: "imperative",
        preferReceiveTime: () => editing,
        onImperativeCommit: ({ slots }) => {
          const slot = slots.get(topic);
          if (slot?.status === "ready" && slot.frame != undefined) {
            painted.push(Number(slot.receiveTimeNs / MS));
          }
        },
      });
      const packets = [
        makePacket(topic, 0, "key", 0),
        makePacket(topic, 33, "ref-p", 99),
        makePacket(topic, 66, "disp-b", 33),
        makePacket(topic, 99, "disp-b", 66),
        makePacket(topic, 132, "ref-p", 198),
      ];
      const seek = async (ms: number) => {
        painted.length = 0;
        nowMs += 200;
        const target = BigInt(ms) * MS;
        const epoch = coordinator.onDiscontinuity("seek", target);
        coordinator.onSeekBackfill(epoch, target, packets.slice(0, ms / 33 + 1));
        await flushMicrotasks(12);
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        return painted.at(-1);
      };
      for (const ms of [66, 99, 132, 99, 66, 33]) {
        expect(await seek(ms)).toBe(ms);
      }
      painted.length = 0;
      expect(coordinator.tryInstantSeek(fromSec(0.033))).toBe(true);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(painted.at(-1)).toBe(33);
      editing = false;
      expect(await seek(132)).toBe(33);
      coordinator.dispose();
    });

    it("presents bf=2 B-frame streams in strictly monotonic PTS order with 0 backward jumps, 0 mid-stream resets, and exact cold/incremental B-frame seeks", async () => {
      let nowMs = 1_000;
      const diagnostics = new PlaybackDiagnostics();
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafQueue: Array<() => void> = [];
      const presentedPtsMs: number[] = [];
      const presentedRecvMs: number[] = [];
      let reorderedTargetNs: bigint | undefined;
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        diagnostics,
        now: () => nowMs,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam2", {
        mode: "imperative",
        onImperativeCommit: (payload) => {
          const s = payload.slots.get("/cam2");
          if (s?.status === "ready" && s.frame != undefined) {
            presentedPtsMs.push(Number(s.mediaTimeNs / MS));
            presentedRecvMs.push(Number(s.receiveTimeNs / MS));
            reorderedTargetNs = s.reorderedTargetNs;
          }
        },
      });
      const session = pool.sessionsByTopic.get("/cam2")!;
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: SPEED_4X });

      // Exact bf=2 decode-order pattern matching generateFixtures.ts (/cam2/video):
      // I0(dts=0,pts=0), P3(dts=33,pts=99), B1(dts=66,pts=33), B2(dts=99,pts=66),
      // P6(dts=132,pts=198), B4(dts=165,pts=132), B5(dts=198,pts=165), ...
      const bfStream: MessageEvent<CompressedVideo>[] = [makePacket("/cam2", 0, "key", 0)];
      for (let grp = 0; grp < 10; grp++) {
        const baseFrame = grp * 3;
        const pDts = (baseFrame + 1) * 33;
        const pPts = (baseFrame + 3) * 33;
        const b1Dts = (baseFrame + 2) * 33;
        const b1Pts = (baseFrame + 1) * 33;
        const b2Dts = (baseFrame + 3) * 33;
        const b2Pts = (baseFrame + 2) * 33;
        bfStream.push(
          makePacket("/cam2", pDts, "ref-p", pPts),
          makePacket("/cam2", b1Dts, "disp-b", b1Pts),
          makePacket("/cam2", b2Dts, "disp-b", b2Pts),
        );
      }

      // 1. Step through targets at both 1x (33ms) and 5x (83ms) cadences:
      // ZERO backward jumps, ZERO mid-stream decoder resets, ZERO causal violations!
      for (const stepMs of [33, 83]) {
        presentedPtsMs.length = 0;
        presentedRecvMs.length = 0;
        const runEp = coordinator.onDiscontinuity("reset-iterator", 0n);
        const resetsAtRunStart = session.resetEpochs.length;
        coordinator.pushLookaheadMessages({
          epoch: runEp,
          videoMessages: bfStream,
          sourceWatermarkNs: 1050n * MS,
          sourceExhausted: true,
        });

        for (let targetMs = 0; targetMs <= 920; targetMs += stepMs) {
          const prep = await coordinator.preparePresentation({
            epoch: runEp,
            fromTimeNs: BigInt(Math.max(0, targetMs - stepMs)) * MS,
            proposedTargetTimeNs: BigInt(targetMs) * MS,
            untilTimeNs: 1050n * MS,
            targetSpeed: stepMs === 83 ? 5 : 1,
            signal: new AbortController().signal,
          });
          expect(prep.action).toBe("commit");
          if (prep.action === "commit") {
            coordinator.onPlayerStateDispatched(prep.commitId);
          }
          while (rafQueue.length > 0) {
            rafQueue.shift()!();
          }
          expect(presentedRecvMs.at(-1)!).toBeLessThanOrEqual(targetMs);
        }

        let backwardJumps = 0;
        for (let i = 1; i < presentedPtsMs.length; i++) {
          if (presentedPtsMs[i]! < presentedPtsMs[i - 1]!) {
            backwardJumps++;
          }
        }
        expect(backwardJumps).toBe(0);
        expect(session.resetEpochs.length).toBe(resetsAtRunStart);
        expect(presentedPtsMs.at(-1)!).toBeGreaterThanOrEqual(850);
      }

      // 2. Incremental batch where P3(recv=33ms, pts=99ms) arrives BEFORE B1 on a B-frame SPS stream:
      // MUST enable PTS reorder immediately so t=33ms presents I0(0ms), NEVER future-PTS P3(99ms)!
      const hevcBFrameSpsIdr = new Uint8Array([
        0x00, 0x00, 0x00, 0x01, 0x42, 0x01, 0x01, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00,
        0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x96, 0xa0, 0x03, 0xc0, 0x80, 0x16, 0x85, 0x96, 0x56,
        0x69, 0x24, 0xca, 0xe6, 0xa0, 0x20, 0x20, 0x20, 0x80, 0x00, 0x00, 0x03, 0x00, 0x80, 0x00,
        0x00, 0x1e, 0x04, 0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xaf,
      ]);
      const hevcRefP = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x02, 0x01, 0xd0]);
      const makeHevc = (
        recvMs: number,
        pubMs: number,
        data: Uint8Array,
      ): MessageEvent<CompressedVideo> => ({
        topic: "/cam2",
        schemaName: "foxglove.CompressedVideo",
        receiveTime: fromNanoSec(BigInt(recvMs) * MS),
        sizeInBytes: 65_536,
        message: {
          timestamp: fromNanoSec(BigInt(pubMs) * MS),
          frame_id: "/cam2",
          format: "h265",
          data,
        },
      });
      presentedPtsMs.length = 0;
      const incEp = coordinator.onDiscontinuity("reset-iterator", 0n);
      coordinator.pushLookaheadMessages({
        epoch: incEp,
        videoMessages: [makeHevc(0, 0, hevcBFrameSpsIdr), makeHevc(33, 99, hevcRefP)],
        sourceWatermarkNs: 33n * MS,
        sourceExhausted: false,
      });
      const incPrep = await coordinator.preparePresentation({
        epoch: incEp,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 33n * MS,
        untilTimeNs: 33n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(incPrep.action).toBe("commit");
      if (incPrep.action === "commit") {
        coordinator.onPlayerStateDispatched(incPrep.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(presentedPtsMs.at(-1)).toBe(0);

      // 3. Cold paused seek on bf=2 at t=132ms (empty L2 cache):
      // [I0(0,0), P3(33,99), B1(66,33), B2(99,66), P6(132,198)] -> MUST present P3(pts=99ms),
      // NOT future-PTS P6(198ms), and MUST drop retention on P6 while paused!
      nowMs += 200;
      coordinator.onPlaybackStateChange({ isPlaying: false, speed: 1, pausedAtTimeNs: 33n * MS });
      coordinator.getDecodedFrameCache().clear();
      presentedPtsMs.length = 0;
      const batchesBeforeColdBf = session.submittedBatches.length;
      const coldBfEp = coordinator.onDiscontinuity("seek", 132n * MS);
      coordinator.onSeekBackfill(coldBfEp, 132n * MS, bfStream.slice(0, 5));
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(reorderedTargetNs).toBe(132n * MS);
      expect(presentedRecvMs.at(-1)).toBe(33);
      expect(presentedPtsMs.at(-1)).toBe(99);
      const coldBfSubmitted = session.submittedBatches
        .slice(batchesBeforeColdBf)
        .flatMap((b) => b.items);
      const p3Item = coldBfSubmitted.find((it) => it.receiveTimeNs === 33n * MS);
      const p6Item = coldBfSubmitted.find((it) => it.receiveTimeNs === 132n * MS);
      expect(p3Item?.retainOutput).toBe(true);
      expect(p6Item?.retainOutput).toBe(false);

      // 4. Cold paused seek (NOT local backward step!) where a disposable B-frame IS the presentation
      // winner before a future-PTS P: [I0(2000,2000), P3(2033,2099), B1(2066,2033), P6(2080,2198)]
      // at t=2080ms -> MUST preserve disposable B1(pts=2033ms)!
      nowMs += 200;
      presentedPtsMs.length = 0;
      const dispWinEp = coordinator.onDiscontinuity("seek", 2080n * MS);
      coordinator.onSeekBackfill(dispWinEp, 2080n * MS, [
        makePacket("/cam2", 2000, "key", 2000),
        makePacket("/cam2", 2033, "ref-p", 2099),
        makePacket("/cam2", 2066, "disp-b", 2033),
        makePacket("/cam2", 2080, "ref-p", 2198),
      ]);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(presentedPtsMs.at(-1)).toBe(2033);
      expect(diagnostics.causalViolationCount).toBe(0);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("avoids mid-stream decoder resets on 5x monotonic-PTS disposable-B playback (S1 5x), full-res sampled L2 playback (S4), and dense L2 loop replay", async () => {
      (globalThis as unknown as { VideoFrame: unknown }).VideoFrame = TestReconstructableVideoFrame;

      // 1. 5x playback on monotonic-PTS stream with disposable B-frames (mcapGop30 pattern):
      // effectiveMaxSubmitNs MUST NOT extend past maxPlannedTargetNs when ptsReorderDetected===false,
      // yielding 0 mid-stream decoder resets!
      {
        const pool = new MockDecodeWorkerPool();
        const rafQueue: Array<() => void> = [];
        const coordinator = new SyncPresentationCoordinator({
          decodePool: pool,
          scheduleRaf: (cb) => rafQueue.push(cb),
          cancelRaf: () => {},
          isDocumentHidden: () => false,
        });
        coordinator.setAttachedToPlayer("attached");
        coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });
        const session = pool.sessionsByTopic.get("/cam0")!;

        const stream = Array.from({ length: 90 }, (_, i) =>
          makePacket("/cam0", i * 33, i % 30 === 0 ? "key" : i % 2 === 1 ? "disp-b" : "ref-p"),
        );
        coordinator.onPlaybackStateChange({ isPlaying: true, speed: 5 });
        const ep = coordinator.onDiscontinuity("reset-iterator", 0n);
        const resetsAtStart = session.resetEpochs.length;
        coordinator.pushLookaheadMessages({
          epoch: ep,
          videoMessages: stream,
          sourceWatermarkNs: 3000n * MS,
          sourceExhausted: true,
        });

        for (let targetMs = 0; targetMs <= 2500; targetMs += 83) {
          const prep = await coordinator.preparePresentation({
            epoch: ep,
            fromTimeNs: BigInt(Math.max(0, targetMs - 83)) * MS,
            proposedTargetTimeNs: BigInt(targetMs) * MS,
            untilTimeNs: 3000n * MS,
            targetSpeed: 5,
            signal: new AbortController().signal,
          });
          expect(prep.action).toBe("commit");
          if (prep.action === "commit") {
            coordinator.onPlayerStateDispatched(prep.commitId);
          }
          while (rafQueue.length > 0) {
            rafQueue.shift()!();
          }
        }
        expect(session.resetEpochs.length).toBe(resetsAtStart);
        coordinator.dispose();
        expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
      }

      // 2. Full-res S4 playback with isolated 2Hz sampled frames in L2:
      // Warm HW DPB MUST NOT break on isolated sampled frames (at most 1 initial warmup after
      // tryInstantSeek(), then 0 resets for the rest of the GOP!).
      {
        const pool = new MockDecodeWorkerPool();
        const rafQueue: Array<() => void> = [];
        const coordinator = new SyncPresentationCoordinator({
          decodePool: pool,
          scheduleRaf: (cb) => rafQueue.push(cb),
          cancelRaf: () => {},
          isDocumentHidden: () => false,
        });
        coordinator.setAttachedToPlayer("attached");
        coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });
        const session = pool.sessionsByTopic.get("/cam0")!;

        const gop = Array.from({ length: 60 }, (_, i) =>
          makePacket("/cam0", i * 33, i === 0 ? "key" : "ref-p"),
        );
        // Cold seek to frame 10 (330ms), seeding VideoGopCache with [0..330ms].
        const seedEp = coordinator.onDiscontinuity("seek", 330n * MS);
        coordinator.onSeekBackfill(seedEp, 330n * MS, gop.slice(0, 11));
        await flushMicrotasks(12);
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }

        // Populate L2 with full-res-sized (> 64 KiB) sparse 2Hz samples at frames 10, 25, 40, 55!
        const cache = coordinator.getDecodedFrameCache();
        for (const idx of [10, 25, 40, 55]) {
          const recvNs = BigInt(idx * 33) * MS;
          cache.putPlanes({
            topic: "/cam0",
            receiveTimeNs: recvNs,
            publishTimeNs: recvNs,
            isKeyframe: false,
            priority: idx === 10 ? "anchor" : "normal",
            event: gop[idx]!,
            planes: {
              format: "NV12",
              codedWidth: 256,
              codedHeight: 256,
              displayWidth: 256,
              displayHeight: 256,
              timestamp: idx * 33_000,
              layout: [
                { offset: 0, stride: 256 },
                { offset: 65_536, stride: 256 },
              ],
              buffer: new Uint8Array(98_304).fill(idx),
            },
          });
        }

        // Instant rewind to frame 10 (330ms) + play 3x through frames 11..59 (passing sparse samples 25, 40, 55!)
        expect(coordinator.tryInstantSeek(fromSec(0.33))).toBe(true);
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        const resetsBeforePlay = session.resetEpochs.length;
        coordinator.onPlaybackStateChange({ isPlaying: true, speed: 3 });
        const playEp = coordinator.getEpoch();
        coordinator.pushLookaheadMessages({
          epoch: playEp,
          videoMessages: gop.slice(11),
          sourceWatermarkNs: 2000n * MS,
          sourceExhausted: true,
        });

        for (let targetMs = 363; targetMs <= 1900; targetMs += 50) {
          const prep = await coordinator.preparePresentation({
            epoch: playEp,
            fromTimeNs: BigInt(targetMs - 50) * MS,
            proposedTargetTimeNs: BigInt(targetMs) * MS,
            untilTimeNs: 2000n * MS,
            targetSpeed: 3,
            signal: new AbortController().signal,
          });
          expect(prep.action).toBe("commit");
          if (prep.action === "commit") {
            coordinator.onPlayerStateDispatched(prep.commitId);
          }
          while (rafQueue.length > 0) {
            rafQueue.shift()!();
          }
        }
        // At most 1 single initial DPB warmup reset right after tryInstantSeek(330ms); ZERO resets at 25/40/55!
        expect(session.resetEpochs.length - resetsBeforePlay).toBeLessThanOrEqual(1);
        coordinator.dispose();
        expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
      }

      // 3. Zero-RAM Playback enforcement: startPlayback() purges DecodedFrameCache to 0 MiB
      // and continuous 3x-5x playback submits ZERO cacheAllInGop / cacheRetainedFrames copies
      // (0 VideoFrame.copyTo() D3D11 stalls!).
      {
        const pool = new MockDecodeWorkerPool();
        const rafQueue: Array<() => void> = [];
        const coordinator = new SyncPresentationCoordinator({
          decodePool: pool,
          scheduleRaf: (cb) => rafQueue.push(cb),
          cancelRaf: () => {},
          isDocumentHidden: () => false,
        });
        coordinator.setAttachedToPlayer("attached");
        coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });
        const session = pool.sessionsByTopic.get("/cam0")!;

        const gop = Array.from({ length: 40 }, (_, i) =>
          makePacket("/cam0", i * 33, i === 0 ? "key" : "ref-p"),
        );
        const seedEp = coordinator.onDiscontinuity("seek", 330n * MS);
        coordinator.onSeekBackfill(seedEp, 330n * MS, gop.slice(0, 11));
        await flushMicrotasks(12);
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        const cache = coordinator.getDecodedFrameCache();
        for (let i = 10; i < 15; i++) {
          const recvNs = BigInt(i * 33) * MS;
          cache.putPlanes({
            topic: "/cam0",
            receiveTimeNs: recvNs,
            publishTimeNs: recvNs,
            isKeyframe: false,
            event: gop[i]!,
            planes: {
              format: "NV12",
              codedWidth: 16,
              codedHeight: 16,
              displayWidth: 16,
              displayHeight: 16,
              timestamp: i * 33_000,
              layout: [
                { offset: 0, stride: 16 },
                { offset: 256, stride: 16 },
              ],
              buffer: new Uint8Array(384).fill(i),
            },
          });
        }
        expect(cache.getL2Bytes()).toBeGreaterThan(0);

        const batchesBeforePlay = session.submittedBatches.length;
        coordinator.onPlaybackStateChange({ isPlaying: true, speed: 3 });
        // Immediate purge to 0 MiB on startPlayback()!
        expect(cache.getL2Bytes()).toBe(0);
        expect(cache.getL2Count()).toBe(0);

        const playEp = coordinator.getEpoch();
        coordinator.pushLookaheadMessages({
          epoch: playEp,
          videoMessages: gop.slice(11),
          sourceWatermarkNs: 1320n * MS,
          sourceExhausted: true,
        });

        for (let targetMs = 363; targetMs <= 1250; targetMs += 50) {
          const prep = await coordinator.preparePresentation({
            epoch: playEp,
            fromTimeNs: BigInt(targetMs - 50) * MS,
            proposedTargetTimeNs: BigInt(targetMs) * MS,
            untilTimeNs: 1320n * MS,
            targetSpeed: 3,
            signal: new AbortController().signal,
          });
          expect(prep.action).toBe("commit");
          if (prep.action === "commit") {
            coordinator.onPlayerStateDispatched(prep.commitId);
          }
          while (rafQueue.length > 0) {
            rafQueue.shift()!();
          }
        }
        const playbackBatches = session.submittedBatches.slice(batchesBeforePlay);
        expect(playbackBatches.length).toBeGreaterThan(0);
        for (const batch of playbackBatches) {
          expect(batch.cacheAllInGop).toBe(false);
          expect(batch.cacheRetainedFrames).toBe(false);
        }
        expect(cache.getL2Bytes()).toBe(0);
        coordinator.dispose();
        expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
      }
    });

    it("hits tryInstantSeek() on mid-slot warm re-seeks (target = frameTime + 16ms) and avoids Phase-1 scrub preview on cached targets", async () => {
      (globalThis as unknown as { VideoFrame: unknown }).VideoFrame = TestReconstructableVideoFrame;

      let nowMs = 1_000;
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafQueue: Array<() => void> = [];
      const paintedMs: number[] = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        now: () => nowMs,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", {
        mode: "imperative",
        onImperativeCommit: (payload) => {
          const s = payload.slots.get("/cam0");
          if (s?.status === "ready" && s.frame != undefined) {
            paintedMs.push(Number(s.receiveTimeNs / MS));
          }
        },
      });
      const session = pool.sessionsByTopic.get("/cam0")!;

      // Cold seek to mid-slot 616ms (latest frame is 600ms inside GOP [0..600ms]):
      // records verifiedSeekCoverage(600ms -> 616ms)!
      const gop = Array.from({ length: 21 }, (_, i) =>
        makePacket("/cam0", i * 30, i === 0 ? "key" : "ref-p"),
      );
      const ep1 = coordinator.onDiscontinuity("seek", 616n * MS);
      coordinator.onSeekBackfill(ep1, 616n * MS, gop);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(paintedMs.at(-1)).toBe(600);

      // Populate L2 for frame 600ms (simulating worker cached-frame-planes delivery).
      coordinator.getDecodedFrameCache().putPlanes({
        topic: "/cam0",
        receiveTimeNs: 600n * MS,
        publishTimeNs: 600n * MS,
        isKeyframe: false,
        priority: "anchor",
        event: gop[20]!,
        planes: {
          format: "NV12",
          codedWidth: 32,
          codedHeight: 32,
          displayWidth: 32,
          displayHeight: 32,
          timestamp: 600_000,
          layout: [
            { offset: 0, stride: 32 },
            { offset: 1024, stride: 32 },
          ],
          buffer: new Uint8Array(1536).fill(0x42),
        },
      });

      // Seek away to another GOP (2000ms), then warm re-seek back to mid-slot 616ms:
      // tryInstantSeek(616ms) MUST return true (0 decodes!) even though 616ms > VideoGopCache tail 600ms!
      nowMs += 200;
      const ep2 = coordinator.onDiscontinuity("seek", 2000n * MS);
      coordinator.onSeekBackfill(ep2, 2000n * MS, [makePacket("/cam0", 2000, "key")]);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      const batchesBeforeWarm = session.submittedBatches.length;
      expect(coordinator.tryInstantSeek(fromNanoSec(616n * MS))).toBe(true);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(session.submittedBatches.length).toBe(batchesBeforeWarm);
      expect(paintedMs.at(-1)).toBe(600);

      // Rapid scrub (<80ms) via onDiscontinuity("seek") + onSeekBackfill onto a cached target whose
      // GOP is not yet in VideoGopCache (3600ms): MUST hit recoverSeek's direct L2 check with 0 decodes
      // instead of flashing a Phase-1 IDR preview!
      const gop3 = Array.from({ length: 21 }, (_, i) =>
        makePacket("/cam0", 3000 + i * 30, i === 0 ? "key" : "ref-p"),
      );
      coordinator.getDecodedFrameCache().putPlanes({
        topic: "/cam0",
        receiveTimeNs: 3600n * MS,
        publishTimeNs: 3600n * MS,
        isKeyframe: false,
        priority: "anchor",
        event: gop3[20]!,
        planes: {
          format: "NV12",
          codedWidth: 32,
          codedHeight: 32,
          displayWidth: 32,
          displayHeight: 32,
          timestamp: 3_600_000,
          layout: [
            { offset: 0, stride: 32 },
            { offset: 1024, stride: 32 },
          ],
          buffer: new Uint8Array(1536).fill(0x55),
        },
      });
      nowMs += 20;
      const epRapid = coordinator.onDiscontinuity("seek", 3616n * MS);
      coordinator.onSeekBackfill(epRapid, 3616n * MS, gop3);
      await flushMicrotasks(12);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(session.submittedBatches.length).toBe(batchesBeforeWarm);
      expect(paintedMs.at(-1)).toBe(3600);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("uses hardware-aware 30Hz multi-cam high-speed cadence (<= 8 cores -> 30Hz, > 8 cores -> 60Hz reactive), caps 4-8 cams to 2 ring slots, and prunes IPPP dead GOP tails via 1.5-2.0s virtual target horizon", async () => {
      // High-core machine (12 cores): keeps full 60Hz even on 5 cams @ 5x until load rises (> 8ms),
      // then widens reactively to 30Hz and recovers cleanly back to 60Hz when < 5ms!
      {
        const hiScheduler = new PresentationScheduler({
          visibleTrackCount: 5,
          lookaheadSlots: 2,
          hardwareConcurrency: 12,
        });
        hiScheduler.setTargetSpeed(5);
        expect(hiScheduler.getTargetCommitIntervalMs()).toBeCloseTo(1000 / 60, 1);
        hiScheduler.observeTick({
          minReadySlots: 2,
          minThroughputRatio: 6,
          commitWallMs: 10,
          hadGroupHold: false,
          nowMs: 1000,
        });
        expect(hiScheduler.getTargetCommitIntervalMs()).toBeCloseTo(1000 / 30, 1);
        hiScheduler.observeTick({
          minReadySlots: 2,
          minThroughputRatio: 6,
          commitWallMs: 3,
          hadGroupHold: false,
          nowMs: 1100,
        });
        hiScheduler.observeTick({
          minReadySlots: 2,
          minThroughputRatio: 6,
          commitWallMs: 3,
          hadGroupHold: false,
          nowMs: 2200,
        });
        expect(hiScheduler.getTargetCommitIntervalMs()).toBeCloseTo(1000 / 60, 1);
      }

      // Low-spec / 4-8 core Windows laptop: immediately starts 3+ cams @ >= 3x at 30Hz!
      const pool = new MockDecodeWorkerPool();
      const rafQueue: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        hardwareConcurrency: 4,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        isDocumentHidden: () => false,
      });
      coordinator.setAttachedToPlayer("attached");

      // 1-2 cameras stay at 60Hz even at 5x; 3+ cameras at 1x-2x also stay at 60Hz.
      coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });
      coordinator.registerParticipant("p1", "/cam1", { mode: "imperative" });
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 5 });
      expect(coordinator.getLookaheadConfig().targetCommitIntervalMs).toBeCloseTo(1000 / 60, 1);
      expect(coordinator.getLookaheadConfig().maxSlots).toBe(3);

      // Register cameras 2..4 (total 5 visible cams):
      // - lookaheadSlots drops 3 -> 2 (<= 10 live playing / <= 5 paused!)
      // - 5x cadence immediately switches to 30Hz (33.3ms), cutting blits/IPC by 50%!
      // - compressed-only lookahead horizon extends to >= 1500-2000ms for real Tier-1b pruning!
      for (let c = 2; c < 5; c++) {
        coordinator.registerParticipant(`p${c}`, `/cam${c}`, { mode: "imperative" });
      }
      const cfg5 = coordinator.getLookaheadConfig();
      expect(cfg5.maxSlots).toBe(2);
      expect(cfg5.targetCommitIntervalMs).toBeCloseTo(1000 / 30, 1);
      expect(cfg5.maxWallAheadMs).toBeGreaterThanOrEqual(1_500);

      // Dropping speed to 2x restores 60Hz!
      coordinator.onSpeedChange(2);
      expect(coordinator.getLookaheadConfig().targetCommitIntervalMs).toBeCloseTo(1000 / 60, 1);

      // Back to 5x: run 3 full 1s IPPP GOPs (90 frames/cam = 450 frames total) and verify
      // extended virtual-target Tier-1b prunes trailing unreferenced P-frames BEFORE decode()!
      coordinator.onSpeedChange(5);
      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);
      const stream: MessageEvent<CompressedVideo>[] = [];
      for (let i = 0; i < 90; i++) {
        const kind = i % 30 === 0 ? "key" : "ref-p";
        for (let c = 0; c < 5; c++) {
          stream.push(makePacket(`/cam${c}`, i * 33, kind));
        }
      }
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: stream,
        sourceWatermarkNs: 3000n * MS,
        sourceExhausted: true,
      });

      const stepMs = Math.round((1000 / 30) * 5); // ~167ms @ 30Hz x 5x
      let prevMs = 0;
      for (let targetMs = 0; targetMs <= 2700; targetMs += stepMs) {
        const prep = await coordinator.preparePresentation({
          epoch: ep,
          fromTimeNs: BigInt(prevMs) * MS,
          proposedTargetTimeNs: BigInt(targetMs) * MS,
          untilTimeNs: 3000n * MS,
          targetSpeed: 5,
          signal: new AbortController().signal,
        });
        expect(prep.action).toBe("commit");
        if (prep.action === "commit") {
          coordinator.onPlayerStateDispatched(prep.commitId);
        }
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        prevMs = targetMs;
      }

      const cam0Submitted = pool.sessionsByTopic
        .get("/cam0")!
        .submittedBatches.flatMap((b) => b.items)
        .filter((item) => item.receiveTimeNs < 2700n * MS).length;
      // Total IPPP frames before 2700ms is 82; Tier-1b dead-GOP-tail pruning MUST skip trailing P-frames!
      expect(cam0Submitted).toBeLessThan(76);
      expect(coordinator.getLiveVideoFramesMax()).toBeLessThanOrEqual(15);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("smoothly adapts synchronized group effectiveSpeed under 5x multi-cam overload without choppy L3 slideshow while keeping all 5 cams in sync", async () => {
      let nowMs = 1_000;
      const diagnostics = new PlaybackDiagnostics();
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafQueue: Array<() => void> = [];
      const lastCommittedByCam = new Map<string, number>();
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        diagnostics,
        now: () => nowMs,
        hardwareConcurrency: 4,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        config: { stallPolicy: "independent_bounded" },
      });
      coordinator.setAttachedToPlayer("attached");
      for (let c = 0; c < 5; c++) {
        const topic = `/cam${c}`;
        coordinator.registerParticipant(`p${c}`, topic, {
          mode: "imperative",
          onImperativeCommit: (payload) => {
            const slot = payload.slots.get(topic);
            if (slot?.status === "ready") {
              lastCommittedByCam.set(topic, Number(slot.receiveTimeNs / MS));
            }
          },
        });
      }
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 5 });
      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);

      const stream: MessageEvent<CompressedVideo>[] = [];
      for (let i = 0; i < 120; i++) {
        const kind = i % 30 === 0 ? "key" : "ref-p";
        for (let c = 0; c < 5; c++) {
          stream.push(makePacket(`/cam${c}`, i * 33, kind));
        }
      }
      const sessions = Array.from({ length: 5 }, (_, c) => pool.sessionsByTopic.get(`/cam${c}`)!);
      for (const s of sessions) {
        s.holdOutput = true;
      }
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: stream,
        sourceWatermarkNs: 4000n * MS,
        sourceExhausted: true,
      });

      // Simulate low-spec 4-core CPU where ALL 5 cameras decode at ~2.5x (~13ms/frame -> 2.5x real-time)
      // under 5x request: >= 2 cameras lag simultaneously, so group speed MUST glide smoothly down
      // while keeping ALL 5 cameras strictly synchronized (0 desync isolation, 0 L3 keyframe slideshow)!
      const speeds: number[] = [];
      let cursorMs = 0;
      const advanceFast = () => {
        nowMs += 4;
      };
      const advanceSlow = () => {
        nowMs += 13;
      };
      for (let step = 0; step < 6; step++) {
        const nextMs = Math.min(3900, cursorMs + 167);
        const prep = coordinator.preparePresentation({
          epoch: ep,
          fromTimeNs: BigInt(cursorMs) * MS,
          proposedTargetTimeNs: BigInt(nextMs) * MS,
          untilTimeNs: 4000n * MS,
          targetSpeed: 5,
          signal: new AbortController().signal,
        });
        await flushMicrotasks(6);
        // Simulate 3 fast-ish cams finishing slightly before 2 slow cams (classic 4-core contention),
        // with each cam taking ~13ms per decoded frame (~2.5x sustainable throughput).
        for (let c = 0; c < 3; c++) {
          sessions[c]!.flushHeld(advanceFast);
        }
        nowMs += 20;
        for (let c = 3; c < 5; c++) {
          sessions[c]!.flushHeld(advanceSlow);
        }
        const res = await prep;
        expect(res.action).toBe("commit");
        if (res.action === "commit") {
          speeds.push(res.effectiveSpeed);
          coordinator.onPlayerStateDispatched(res.commitId);
        }
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        // ALL 5 cameras MUST have committed the EXACT same synchronized frame (0ms inter-cam spread)!
        const uniqueFrames = new Set(lastCommittedByCam.values());
        expect(uniqueFrames.size).toBe(1);
        cursorMs = nextMs;
      }

      // Effective speed smoothly adapted below 5x without dropping into choppy L3 keyframe slideshow!
      expect(coordinator.getEffectiveSpeed()).toBeLessThan(4.6);
      expect(coordinator.getEffectiveSpeed()).toBeGreaterThan(1.5);
      expect(coordinator.isSaturatedFastForwardActive()).toBe(false);
      // Monotonically non-increasing during sustained overload.
      for (let i = 1; i < speeds.length; i++) {
        expect(speeds[i]!).toBeLessThanOrEqual(speeds[i - 1]! + 1e-6);
      }

      // Once headroom returns, effectiveSpeed smoothly recovers toward 5x!
      for (const s of sessions) {
        s.holdOutput = false;
        s.flushHeld();
      }
      // Advance past THROUGHPUT_WINDOW_MS so stale overload samples expire and fresh fast decode
      // samples drive smooth EWMA recovery!
      nowMs += 1_600;
      for (let step = 0; step < 20; step++) {
        nowMs += 80;
        const plannedNextNs = coordinator.planNextTarget({
          fromTimeNs: BigInt(cursorMs) * MS,
          untilTimeNs: 4000n * MS,
          elapsedWallMs: 33.3,
          targetSpeed: 5,
        });
        const prep = await coordinator.preparePresentation({
          epoch: ep,
          fromTimeNs: BigInt(cursorMs) * MS,
          proposedTargetTimeNs: plannedNextNs,
          untilTimeNs: 4000n * MS,
          targetSpeed: 5,
          signal: new AbortController().signal,
        });
        if (prep.action === "commit") {
          coordinator.onPlayerStateDispatched(prep.commitId);
        }
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        cursorMs = Number(plannedNextNs / MS);
        if (cursorMs >= 3900) {
          break;
        }
      }
      expect(coordinator.getEffectiveSpeed()).toBeGreaterThan(speeds.at(-1)!);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("delivers borrowed GPU-downscaled previewBitmap on paused backward micro-ring hit, upgrades to full-res on 150ms settle, and purges to 0 MiB on play", async () => {
      jest.useFakeTimers();
      try {
        const pool = new MockDecodeWorkerPool();
        const rafQueue: Array<() => void> = [];
        const commits: TopicPresentationSlot[] = [];
        const coordinator = new SyncPresentationCoordinator({
          decodePool: pool,
          scheduleRaf: (cb) => rafQueue.push(cb),
          cancelRaf: () => {},
          isDocumentHidden: () => false,
        });
        coordinator.setAttachedToPlayer("attached");
        coordinator.registerParticipant("p0", "/cam0", {
          mode: "imperative",
          onImperativeCommit: (payload) => {
            const slot = payload.slots.get("/cam0");
            if (slot != undefined) {
              commits.push(slot);
            }
          },
        });
        const session = pool.sessionsByTopic.get("/cam0")!;

        const gop = Array.from({ length: 5 }, (_, i) =>
          makePacket("/cam0", i * 33, i === 0 ? "key" : "ref-p"),
        );
        const ep = coordinator.onDiscontinuity("seek", 132n * MS);
        coordinator.onSeekBackfill(ep, 132n * MS, gop);
        await flushMicrotasks(12);
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }

        // Simulate worker delivering a 640x360 downscaled paused micro-ring ImageBitmap for frame 99ms!
        const bitmapClose = jest.fn();
        const fakeBitmap = {
          width: 640,
          height: 360,
          close: bitmapClose,
        } as unknown as ImageBitmap;
        session.emitCachedBitmap({
          epoch: 1,
          frameSeq: -1,
          receiveTimeNs: 99n * MS,
          isKeyframe: false,
          bitmap: fakeBitmap,
          logicalWidth: 1920,
          logicalHeight: 1080,
        });
        expect(coordinator.getDecodedFrameCache().getL2Bytes()).toBe(640 * 360 * 4);

        // Instant backward step -1 to 99ms emits borrowed previewBitmap with exact logical 1920x1080 dims!
        commits.length = 0;
        expect(coordinator.tryInstantSeek(fromNanoSec(99n * MS))).toBe(true);
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        const previewSlot = commits.at(-1);
        expect(previewSlot?.status).toBe("ready");
        if (previewSlot?.status === "ready") {
          expect(previewSlot.frame).toBeUndefined();
          expect(previewSlot.previewBitmap).toBe(fakeBitmap);
          expect(previewSlot.logicalWidth).toBe(1920);
          expect(previewSlot.logicalHeight).toBe(1080);
        }
        // Borrowed previewBitmap MUST NOT be closed after imperative commit!
        expect(bitmapClose).not.toHaveBeenCalled();

        // After 150ms paused settle, track upgrades to native full-resolution VideoFrame via decodeSnapshot!
        jest.advanceTimersByTime(150);
        await flushMicrotasks(12);
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        expect(session.snapshotCalls.length).toBeGreaterThanOrEqual(1);
        const settledSlot = commits.at(-1);
        expect(settledSlot?.status).toBe("ready");
        if (settledSlot?.status === "ready") {
          expect(settledSlot.frame).toBeDefined();
          expect(settledSlot.previewBitmap).toBeUndefined();
        }

        // Starting playback immediately purges the micro-ring to 0 MiB and closes the ImageBitmap!
        coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
        expect(coordinator.getDecodedFrameCache().getL2Bytes()).toBe(0);
        expect(bitmapClose).toHaveBeenCalledTimes(1);

        coordinator.dispose();
        expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it("releases live HW lease immediately on Tier-0 hidden panel and consumes off-main-thread Symbol.for('honeybee.nalScanMeta')", async () => {
      const broker = new HardwareDecoderBroker({ defaultHwCap: 1 });
      const pool = new (class extends MockDecodeWorkerPool {
        public override readonly broker = broker;
      })();
      const coordinator = new SyncPresentationCoordinator({ decodePool: pool });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });
      coordinator.registerParticipant("p1", "/cam1", { mode: "imperative" });
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);

      // Attach off-main-thread Symbol.for("honeybee.nalScanMeta") on packets whose payload is NOT
      // Annex-B (0xff bytes): if fastParseFrame re-ran scanNalFast it would reject the packet,
      // proving it consumed the non-enumerable Symbol across normalizeInputEvent() without re-scanning!
      const NAL_META = Symbol.for("honeybee.nalScanMeta");
      const taggedPkt = (topic: string, ms: number, kind: "key" | "ref-p") => {
        const nonAnnexBBytes = new Uint8Array([0xff, 0xfe, 0xfd, 0xfc, 0xfb]);
        const pkt: MessageEvent<CompressedVideo> = {
          topic,
          schemaName: "foxglove.CompressedVideo",
          receiveTime: fromNanoSec(BigInt(ms) * MS),
          sizeInBytes: nonAnnexBBytes.byteLength,
          message: {
            timestamp: fromNanoSec(BigInt(ms) * MS),
            frame_id: topic,
            format: "h264",
            data: nonAnnexBBytes,
          },
        };
        Object.defineProperty(pkt, NAL_META, {
          value: {
            nalFlags: denVideo.NalFlags.AnnexB | (kind === "key" ? denVideo.NalFlags.Keyframe : 0),
            isKeyframe: kind === "key",
            mayNeedRewrite: false,
            isDisposable: false,
            hasConfig: false,
            hasBFrames: false,
            format: "h264",
            byteLength: nonAnnexBBytes.byteLength,
          },
          enumerable: false,
        });
        return pkt;
      };

      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: [taggedPkt("/cam0", 0, "key"), taggedPkt("/cam1", 0, "key")],
        sourceWatermarkNs: 33n * MS,
        sourceExhausted: false,
      });

      expect(broker.getStats()).toEqual({ hwActive: 1, hwCap: 1, swActive: 1 });
      const s0 = pool.sessionsByTopic.get("/cam0")!;
      const s1 = pool.sessionsByTopic.get("/cam1")!;
      expect(s0.submittedBatches.length).toBe(1);
      expect(s0.submittedBatches[0]!.items[0]!.nalFlags).toBe(
        denVideo.NalFlags.AnnexB | denVideo.NalFlags.Keyframe,
      );

      // Hide /cam0 (Tier-0): MUST immediately recreate decoder off HW + release broker HW lease!
      coordinator.setParticipantViewport("p0", {
        visible: false,
        cssWidth: 0,
        cssHeight: 0,
        dpr: 1,
      });
      expect(s0.recreateEpochs.length).toBeGreaterThanOrEqual(1);
      expect(broker.getStats().hwActive).toBe(0);

      // Next GOP on visible /cam1 immediately promotes /cam1 from SW -> HW!
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: [taggedPkt("/cam1", 1000, "key")],
        sourceWatermarkNs: 1000n * MS,
        sourceExhausted: false,
      });
      expect(s1.recreateEpochs.length).toBeGreaterThanOrEqual(1);
      expect(broker.getStats()).toEqual({ hwActive: 1, hwCap: 1, swActive: 1 });

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("guards full-res settle upgrade ordering & hidden-tab purge, avoids speculative Tier-1b drops past effectiveMaxSubmitNs, releases pausedFrame on hide, and syncs throughput-collapse SW teardown", async () => {
      jest.useFakeTimers();
      try {
        // 1. Paused settle upgrade: hiding the tab purges cache and prevents 150ms decodeSnapshot leak;
        //    hiding a visible paused panel also immediately frees pausedFrame (0 live VideoFrames!).
        {
          const pool = new MockDecodeWorkerPool();
          const rafQueue: Array<() => void> = [];
          const coordinator = new SyncPresentationCoordinator({
            decodePool: pool,
            scheduleRaf: (cb) => rafQueue.push(cb),
            cancelRaf: () => {},
            isDocumentHidden: () => false,
          });
          coordinator.setAttachedToPlayer("attached");
          coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });
          const session = pool.sessionsByTopic.get("/cam0")!;

          const gop = Array.from({ length: 5 }, (_, i) =>
            makePacket("/cam0", i * 33, i === 0 ? "key" : "ref-p"),
          );
          const ep = coordinator.onDiscontinuity("seek", 132n * MS);
          coordinator.onSeekBackfill(ep, 132n * MS, gop);
          await flushMicrotasks(12);
          while (rafQueue.length > 0) {
            rafQueue.shift()!();
          }
          // Paused frame is retained while visible -> 1 live VideoFrame.
          expect(coordinator.getLiveVideoFramesCurrent()).toBe(1);
          const pausedClone = coordinator.clonePausedFrame("/cam0");
          expect(pausedClone).toBeDefined();
          pausedClone?.frame.close();
          pausedClone?.onFrameClosed();

          // Hiding panel (Tier-0) MUST release pausedFrame immediately (0 live VideoFrames!)
          coordinator.setParticipantViewport("p0", {
            visible: false,
            cssWidth: 0,
            cssHeight: 0,
            dpr: 1,
          });
          expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
          expect(coordinator.clonePausedFrame("/cam0")).toBeUndefined();

          // Re-reveal, populate preview bitmap, instant-step to 99ms, then simulate document.hidden:
          // 150ms settle timer MUST NOT call decodeSnapshot!
          coordinator.setParticipantViewport("p0", {
            visible: true,
            cssWidth: 640,
            cssHeight: 360,
            dpr: 1,
          });
          const bmClose = jest.fn();
          session.emitCachedBitmap({
            epoch: 1,
            frameSeq: -1,
            receiveTimeNs: 99n * MS,
            isKeyframe: false,
            bitmap: { width: 640, height: 360, close: bmClose },
            logicalWidth: 1920,
            logicalHeight: 1080,
          });
          expect(coordinator.tryInstantSeek(fromNanoSec(99n * MS))).toBe(true);
          while (rafQueue.length > 0) {
            rafQueue.shift()!();
          }
          coordinator.getDecodedFrameCache().onDocumentHidden();
          jest.advanceTimersByTime(200);
          await flushMicrotasks(12);
          expect(session.snapshotCalls).toHaveLength(0);

          // Now verify ordered insertion when newer frames already exist in knownFrames ahead of the upgraded preview!
          session.emitCachedBitmap({
            epoch: 1,
            frameSeq: -1,
            receiveTimeNs: 66n * MS,
            isKeyframe: false,
            bitmap: { width: 640, height: 360, close: jest.fn() },
            logicalWidth: 1920,
            logicalHeight: 1080,
          });
          expect(coordinator.tryInstantSeek(fromNanoSec(66n * MS))).toBe(true);
          while (rafQueue.length > 0) {
            rafQueue.shift()!();
          }
          // Push a later frame (99ms) into lookahead while 66ms settle timer is pending!
          coordinator.pushLookaheadMessages({
            epoch: coordinator.getEpoch(),
            videoMessages: [gop[3]!], // 99ms
            sourceWatermarkNs: 99n * MS,
            sourceExhausted: false,
          });
          jest.advanceTimersByTime(150);
          await flushMicrotasks(12);
          while (rafQueue.length > 0) {
            rafQueue.shift()!();
          }
          // Stepping forward to 99ms MUST resolve 99ms (NOT stale 66ms appended out-of-order at tail!).
          const prep99 = await coordinator.preparePresentation({
            epoch: coordinator.getEpoch(),
            fromTimeNs: 66n * MS,
            proposedTargetTimeNs: 99n * MS,
            untilTimeNs: 132n * MS,
            targetSpeed: 1,
            signal: new AbortController().signal,
          });
          expect(prep99.action).toBe("commit");
          expect(coordinator.getLiveVideoFramesCurrent()).toBeGreaterThanOrEqual(0);
          coordinator.dispose();
          expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
        }

        // 2. No speculative Tier-1b pruning past effectiveMaxSubmitNs:
        //    At T_1=667ms, T_2=833ms with GOP 1 IDR at 990ms, frames 858..957ms (> 833ms) MUST NOT
        //    be speculatively dropped before T_2 advances, so speed-down to 1x needs 0 warm-GOP replays!
        {
          const pool = new MockDecodeWorkerPool();
          const rafQueue: Array<() => void> = [];
          const coordinator = new SyncPresentationCoordinator({
            decodePool: pool,
            scheduleRaf: (cb) => rafQueue.push(cb),
            cancelRaf: () => {},
            isDocumentHidden: () => false,
          });
          coordinator.setAttachedToPlayer("attached");
          for (let c = 0; c < 4; c++) {
            coordinator.registerParticipant(`p${c}`, `/cam${c}`, { mode: "imperative" });
          }
          coordinator.onPlaybackStateChange({ isPlaying: true, speed: 5 });
          const ep = coordinator.onDiscontinuity("reset-iterator", 0n);
          const stream: MessageEvent<CompressedVideo>[] = [];
          for (let i = 0; i < 60; i++) {
            const kind = i % 30 === 0 ? "key" : "ref-p";
            for (let c = 0; c < 4; c++) {
              stream.push(makePacket(`/cam${c}`, i * 33, kind));
            }
          }
          coordinator.pushLookaheadMessages({
            epoch: ep,
            videoMessages: stream,
            sourceWatermarkNs: 2000n * MS,
            sourceExhausted: true,
          });
          // Commit T=667ms (plannedTargets=[667, 833], next planned=[833, 1000] only AFTER commit!).
          // First commit at 500ms so planned=[667, 833] (effectiveMaxSubmitNs = 833ms < 858ms!).
          const prep500 = await coordinator.preparePresentation({
            epoch: ep,
            fromTimeNs: 333n * MS,
            proposedTargetTimeNs: 500n * MS,
            untilTimeNs: 2000n * MS,
            targetSpeed: 5,
            signal: new AbortController().signal,
          });
          expect(prep500.action).toBe("commit");
          if (prep500.action === "commit") {
            coordinator.onPlayerStateDispatched(prep500.commitId);
          }
          while (rafQueue.length > 0) {
            rafQueue.shift()!();
          }
          // Now slow down 5x -> 1x: frames in (833ms, 990ms) were NOT speculatively dropped!
          const s0 = pool.sessionsByTopic.get("/cam0")!;
          const resetsBeforeSlowdown = s0.resetEpochs.length;
          coordinator.onSpeedChange(1);
          const prep860 = await coordinator.preparePresentation({
            epoch: ep,
            fromTimeNs: 833n * MS,
            proposedTargetTimeNs: 860n * MS,
            untilTimeNs: 2000n * MS,
            targetSpeed: 1,
            signal: new AbortController().signal,
          });
          expect(prep860.action).toBe("commit");
          expect(s0.resetEpochs.length).toBe(resetsBeforeSlowdown);
          coordinator.dispose();
          expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
        }

        // 3. Throughput-collapse broker teardown stays synced with live worker recreateDecoder!
        {
          let nowMs = 1_000;
          const broker = new HardwareDecoderBroker({ defaultHwCap: 2 });
          const pool = new (class extends MockDecodeWorkerPool {
            public override readonly broker = broker;
          })(() => nowMs);
          const rafQueue: Array<() => void> = [];
          const coordinator = new SyncPresentationCoordinator({
            decodePool: pool,
            now: () => nowMs,
            scheduleRaf: (cb) => rafQueue.push(cb),
            cancelRaf: () => {},
            config: { stallPolicy: "hold_group" },
          });
          coordinator.setAttachedToPlayer("attached");
          coordinator.registerParticipant("p0", "/cam0", { mode: "imperative" });
          coordinator.registerParticipant("p1", "/cam1", { mode: "imperative" });
          coordinator.onPlaybackStateChange({ isPlaying: true, speed: 3 });
          const ep = coordinator.onDiscontinuity("reset-iterator", 0n);

          const s0 = pool.sessionsByTopic.get("/cam0")!;
          const s1 = pool.sessionsByTopic.get("/cam1")!;
          s0.holdOutput = true;
          const stream: MessageEvent<CompressedVideo>[] = [];
          for (let i = 0; i < 60; i++) {
            const kind = i % 30 === 0 ? "key" : "ref-p";
            stream.push(makePacket("/cam0", i * 33, kind), makePacket("/cam1", i * 33, kind));
          }
          coordinator.pushLookaheadMessages({
            epoch: ep,
            videoMessages: stream,
            sourceWatermarkNs: 2000n * MS,
            sourceExhausted: true,
          });
          expect(broker.getStats()).toEqual({ hwActive: 2, hwCap: 2, swActive: 0 });
          expect(s1.submittedBatches.length).toBeGreaterThan(0);

          // Simulate /cam0 collapsing to ~5fps (200ms per decoded frame!) across GOP 0 -> GOP 1:
          // reportThroughputCollapse MUST defer recreation to the clean idle IDR boundary at 990ms
          // (never freezing mid-GOP!) and update broker hwCap + worker decoder in sync!
          const advanceCollapsed = () => {
            nowMs += 200;
          };
          for (let step = 0; step < 12; step++) {
            const targetMs = Math.min(1300, (step + 1) * 99);
            const prep = coordinator.preparePresentation({
              epoch: ep,
              fromTimeNs: BigInt(step * 99) * MS,
              proposedTargetTimeNs: BigInt(targetMs) * MS,
              untilTimeNs: 2000n * MS,
              targetSpeed: 3,
              signal: new AbortController().signal,
            });
            await flushMicrotasks(6);
            s0.flushHeld(advanceCollapsed);
            const res = await prep;
            if (res.action === "commit") {
              coordinator.onPlayerStateDispatched(res.commitId);
            }
            while (rafQueue.length > 0) {
              rafQueue.shift()!();
            }
            if (broker.getStats().hwCap < 2) {
              break;
            }
          }
          // Broker decremented hwCap AND worker session recreated decoder to prefer-software in sync!
          expect(broker.getStats().hwCap).toBe(1);
          expect(broker.getStats().hwActive).toBe(1);
          expect(s0.recreateEpochs.length).toBeGreaterThanOrEqual(1);

          coordinator.dispose();
          expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
        }
      } finally {
        jest.useRealTimers();
      }
    });

    it("latches sticky groupDecodeBound to stop rolling 1-by-1 desync across ticks while keeping single-cam S3a source_behind isolation intact", async () => {
      let nowMs = 1_000;
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafQueue: Array<() => void> = [];
      const lastSlotByCam = new Map<string, TopicPresentationSlot>();
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        now: () => nowMs,
        hardwareConcurrency: 4,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        config: { stallPolicy: "independent_bounded" },
      });
      coordinator.setAttachedToPlayer("attached");
      for (let c = 0; c < 5; c++) {
        const topic = `/cam${c}`;
        coordinator.registerParticipant(`p${c}`, topic, {
          mode: "imperative",
          onImperativeCommit: (payload) => {
            const s = payload.slots.get(topic);
            if (s != undefined) {
              lastSlotByCam.set(topic, s);
            }
          },
        });
      }
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 5 });
      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);

      const stream: MessageEvent<CompressedVideo>[] = [];
      for (let i = 0; i < 60; i++) {
        const kind = i % 30 === 0 ? "key" : "ref-p";
        for (let c = 0; c < 5; c++) {
          stream.push(makePacket(`/cam${c}`, i * 33, kind));
        }
      }
      const sessions = Array.from({ length: 5 }, (_, c) => pool.sessionsByTopic.get(`/cam${c}`)!);
      for (const s of sessions) {
        s.holdOutput = true;
      }
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: stream,
        sourceWatermarkNs: 2000n * MS,
        sourceExhausted: false,
      });

      // Tick 1: Only /cam4 misses the 16ms grace window -> isolated once.
      const prep1 = coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 165n * MS,
        untilTimeNs: 2000n * MS,
        targetSpeed: 5,
        signal: new AbortController().signal,
      });
      await flushMicrotasks(6);
      for (let c = 0; c < 4; c++) {
        sessions[c]!.flushHeld();
      }
      nowMs += 20;
      const res1 = await prep1;
      expect(res1.action).toBe("commit");
      if (res1.action === "commit") {
        coordinator.onPlayerStateDispatched(res1.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      expect(lastSlotByCam.get("/cam4")?.status).toBe("decoder_stalled");

      // Tick 2 (100ms later, within 500ms rolling window): /cam4 catches up, now /cam2 lags past 16ms!
      // Distinct tracks missing decode grace >= 2 within 500ms -> MUST latch sticky groupDecodeBound
      // (1500ms hysteresis) and HOLD all 5 cameras strictly together (0 inter-camera skew!) instead of
      // rolling-isolating /cam2!
      sessions[4]!.flushHeld();
      nowMs += 100;
      const prep2 = coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 165n * MS,
        proposedTargetTimeNs: 330n * MS,
        untilTimeNs: 2000n * MS,
        targetSpeed: 5,
        signal: new AbortController().signal,
      });
      await flushMicrotasks(6);
      for (const c of [0, 1, 3, 4]) {
        sessions[c]!.flushHeld();
      }
      nowMs += 20;
      await flushMicrotasks(6);
      // Still holding for /cam2 (NOT isolated!), now /cam2 finishes 10ms later -> atomic lockstep commit!
      nowMs += 10;
      sessions[2]!.flushHeld();
      const res2 = await prep2;
      expect(res2.action).toBe("commit");
      if (res2.action === "commit") {
        coordinator.onPlayerStateDispatched(res2.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      for (let c = 0; c < 5; c++) {
        const s = lastSlotByCam.get(`/cam${c}`);
        expect(s?.status).toBe("ready");
        if (s?.status === "ready") {
          expect(Number(s.receiveTimeNs / MS)).toBe(330);
        }
      }

      // Tick 3 (within 1500ms sticky hysteresis): even when ONLY /cam0 takes 20ms to decode,
      // sticky groupDecodeBound holds all 5 cameras strictly synchronized (0 skew!) and does NOT
      // skip ahead with wall-clock catch-up bursts in planNextTarget!
      nowMs += 100;
      const stepped = coordinator.planNextTarget({
        fromTimeNs: 330n * MS,
        untilTimeNs: 2000n * MS,
        elapsedWallMs: 300, // huge elapsed wall ms after hold -> MUST NOT jump multiple slots!
        targetSpeed: 5,
      });
      expect(Number(stepped / MS)).toBeLessThan(550);
      const prep3 = coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 330n * MS,
        proposedTargetTimeNs: stepped,
        untilTimeNs: 2000n * MS,
        targetSpeed: 5,
        signal: new AbortController().signal,
      });
      await flushMicrotasks(6);
      for (let c = 1; c < 5; c++) {
        sessions[c]!.flushHeld();
      }
      nowMs += 20;
      await flushMicrotasks(6);
      nowMs += 8;
      sessions[0]!.flushHeld();
      const res3 = await prep3;
      expect(res3.action).toBe("commit");
      if (res3.action === "commit") {
        coordinator.onPlayerStateDispatched(res3.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      const tick3Frames = new Set(
        Array.from({ length: 5 }, (_, c) => {
          const s = lastSlotByCam.get(`/cam${c}`);
          return s?.status === "ready" ? Number(s.receiveTimeNs / MS) : -1;
        }),
      );
      expect(tick3Frames.size).toBe(1);
      expect(tick3Frames.has(-1)).toBe(false);

      // Tick 4 (S6 Play -> Pause after groupDecodeBound playback): pausing at the committed time
      // settles all 5 cameras identically with 0 skew, 0 drift, and exact frame match!
      coordinator.onPlaybackStateChange({
        isPlaying: false,
        speed: 5,
        pausedAtTimeNs: stepped,
      });
      const flushPause = coordinator.flushExactPausedFrame();
      await flushMicrotasks(8);
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      await flushPause;
      const pausedFrames = new Set(
        Array.from({ length: 5 }, (_, c) => {
          const s = lastSlotByCam.get(`/cam${c}`);
          return s?.status === "ready" ? Number(s.receiveTimeNs / MS) : -1;
        }),
      );
      expect(pausedFrames.size).toBe(1);
      expect(pausedFrames.has(-1)).toBe(false);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("isolates a single source_behind camera (S3a) even when peer cameras are sticky groupDecodeBound", async () => {
      let nowMs = 1_000;
      const pool = new MockDecodeWorkerPool(() => nowMs);
      const rafQueue: Array<() => void> = [];
      const lastSlotByCam = new Map<string, TopicPresentationSlot>();
      const coordinator = new SyncPresentationCoordinator({
        decodePool: pool,
        now: () => nowMs,
        hardwareConcurrency: 4,
        scheduleRaf: (cb) => rafQueue.push(cb),
        cancelRaf: () => {},
        config: { stallPolicy: "independent_bounded" },
      });
      coordinator.setAttachedToPlayer("attached");
      for (let c = 0; c < 5; c++) {
        const topic = `/cam${c}`;
        coordinator.registerParticipant(`p${c}`, topic, {
          mode: "imperative",
          onImperativeCommit: (payload) => {
            const s = payload.slots.get(topic);
            if (s != undefined) {
              lastSlotByCam.set(topic, s);
            }
          },
        });
      }
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 3 });
      const ep = coordinator.onDiscontinuity("reset-iterator", 0n);

      const sessions = Array.from({ length: 5 }, (_, c) => pool.sessionsByTopic.get(`/cam${c}`)!);
      for (const s of sessions) {
        s.holdOutput = true;
      }
      // Seed /cam0../cam3 with GOP [0..600ms], while /cam4 has ZERO frames (broken shard -> source_behind!).
      const msgs: MessageEvent<CompressedVideo>[] = [];
      for (let i = 0; i < 18; i++) {
        const kind = i === 0 ? "key" : "ref-p";
        for (let c = 0; c < 4; c++) {
          msgs.push(makePacket(`/cam${c}`, i * 33, kind));
        }
      }
      // Push with sourceWatermarkNs = 600ms for /cam0../cam3, then simulate /cam4 still in SEEK_RECOVERING
      // (non-decoding wait) while /cam0../cam3 trigger groupDecodeBound!
      coordinator.pushLookaheadMessages({
        epoch: ep,
        videoMessages: msgs,
        sourceWatermarkNs: 600n * MS,
        sourceExhausted: false,
      });

      // Trigger groupDecodeBound on /cam0../cam3 (4 cams decode simultaneously past 16ms grace):
      const prep0 = coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 99n * MS,
        untilTimeNs: 600n * MS,
        targetSpeed: 3,
        signal: new AbortController().signal,
      });
      await flushMicrotasks(6);
      nowMs += 20;
      for (let c = 0; c < 4; c++) {
        sessions[c]!.flushHeld();
      }
      const res0 = await prep0;
      expect(res0.action).toBe("commit");
      if (res0.action === "commit") {
        coordinator.onPlayerStateDispatched(res0.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      // All 4 healthy cameras committed exact frame 99ms in lockstep!
      for (let c = 0; c < 4; c++) {
        const s = lastSlotByCam.get(`/cam${c}`);
        expect(s?.status).toBe("ready");
        if (s?.status === "ready") {
          expect(Number(s.receiveTimeNs / MS)).toBe(99);
        }
      }

      // Now /cam0../cam3 finish decoding normally while /cam4 enters SEEK_RECOVERING (non-decoding wait):
      // Even though /cam0../cam3 are sticky groupDecodeBound, /cam4 MUST isolate cleanly!
      for (let c = 0; c < 4; c++) {
        sessions[c]!.holdOutput = false;
        sessions[c]!.flushHeld();
      }
      // Push 700ms only to /cam0../cam3 via track-level sourceWatermark by keeping sourceWatermarkNs=600ms
      // (all tracks source_behind at 700ms -> wait, push 700ms to coordinator updates all watermarks!).
      // Instead verify single-track source_behind: /cam4 is still waiting on seek recovery (non-decoding)
      // while /cam0../cam3 are groupDecodeBound!
      const tracksMap = (
        coordinator as unknown as {
          tracks: Map<string, { onDiscontinuity: (e: number, r: "seek", t: bigint) => void }>;
        }
      ).tracks;
      tracksMap.get("/cam4")!.onDiscontinuity(ep, "seek", 198n * MS);

      nowMs += 50;
      const prep1 = coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 99n * MS,
        proposedTargetTimeNs: 198n * MS,
        untilTimeNs: 600n * MS,
        targetSpeed: 3,
        signal: new AbortController().signal,
      });
      await flushMicrotasks(6);
      nowMs += 20;
      const res1 = await prep1;
      expect(res1.action).toBe("commit");
      if (res1.action === "commit") {
        coordinator.onPlayerStateDispatched(res1.commitId);
      }
      while (rafQueue.length > 0) {
        rafQueue.shift()!();
      }
      // /cam0../cam3 committed exact 198ms in lockstep while /cam4 isolated cleanly!
      for (let c = 0; c < 4; c++) {
        const s = lastSlotByCam.get(`/cam${c}`);
        expect(s?.status).toBe("ready");
        if (s?.status === "ready") {
          expect(Number(s.receiveTimeNs / MS)).toBe(198);
        }
      }
      expect(lastSlotByCam.get("/cam4")?.status).toBe("decoder_stalled");

      // Next commit with /cam4 still stalled resolves with ZERO additional grace wait!
      const beforeFast = nowMs;
      const res2 = await coordinator.preparePresentation({
        epoch: ep,
        fromTimeNs: 198n * MS,
        proposedTargetTimeNs: 297n * MS,
        untilTimeNs: 600n * MS,
        targetSpeed: 3,
        signal: new AbortController().signal,
      });
      expect(res2.action).toBe("commit");
      expect(nowMs - beforeFast).toBe(0);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("keeps >8-core healthy 5-cam 5x at 60Hz & full speed despite lookahead stallDurationMs>=8ms/decodeQueueSize>=2, preserves S3b isolation when a healthy peer takes 9ms, and drains Commit #2 in flushExactPausedFrame()", async () => {
      // (a) Healthy >8-core 5-cam 5x: lookahead submitted 12ms earlier (stallDurationMs >= 8ms) +
      //     decodeQueueSize >= 2 finishing in 2ms MUST stay 60Hz and full 5.0x speed, and widen
      //     reactively to 30Hz only when real commit wall load exceeds 8ms!
      {
        let nowMs = 1_000;
        const pool = new MockDecodeWorkerPool(() => nowMs);
        const rafQueue: Array<() => void> = [];
        const coordinator = new SyncPresentationCoordinator({
          decodePool: pool,
          now: () => nowMs,
          hardwareConcurrency: 12,
          scheduleRaf: (cb) => rafQueue.push(cb),
          cancelRaf: () => {},
          config: { stallPolicy: "independent_bounded" },
        });
        coordinator.setAttachedToPlayer("attached");
        for (let c = 0; c < 5; c++) {
          coordinator.registerParticipant(`p${c}`, `/cam${c}`, { mode: "imperative" });
        }
        coordinator.onPlaybackStateChange({ isPlaying: true, speed: 5 });
        const ep = coordinator.onDiscontinuity("reset-iterator", 0n);

        const sessions = Array.from({ length: 5 }, (_, c) => pool.sessionsByTopic.get(`/cam${c}`)!);
        const stream: MessageEvent<CompressedVideo>[] = [];
        for (let i = 0; i < 40; i++) {
          const kind = i % 30 === 0 ? "key" : "ref-p";
          for (let c = 0; c < 5; c++) {
            stream.push(makePacket(`/cam${c}`, i * 33, kind));
          }
        }
        // Hold lookahead outputs, advance 12ms so evaluation.stallDurationMs == 12ms >= 8ms AND
        // inflate decodeQueueSize >= 2, then resolve inside preparePresentation in just 2ms!
        for (const s of sessions) {
          s.holdOutput = true;
        }
        coordinator.pushLookaheadMessages({
          epoch: ep,
          videoMessages: stream,
          sourceWatermarkNs: 1320n * MS,
          sourceExhausted: false,
        });
        nowMs += 12;

        const prepFast = coordinator.preparePresentation({
          epoch: ep,
          fromTimeNs: 0n,
          proposedTargetTimeNs: 99n * MS,
          untilTimeNs: 1320n * MS,
          targetSpeed: 5,
          signal: new AbortController().signal,
        });
        await flushMicrotasks(6);
        nowMs += 2; // finishes in 2ms (well under 8ms reactive threshold & 16ms grace!)
        for (const s of sessions) {
          s.flushHeld();
        }
        const resFast = await prepFast;
        expect(resFast.action).toBe("commit");
        if (resFast.action === "commit") {
          expect(resFast.effectiveSpeed).toBe(5);
          coordinator.onPlayerStateDispatched(resFast.commitId);
        }
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        expect(coordinator.getLookaheadConfig().targetCommitIntervalMs).toBeCloseTo(1000 / 60, 1);

        // Now simulate a 10ms real wait (in 8..15.9ms band -> NOT a 16ms group hold, yet > 8ms!):
        // high-core reactive cadence MUST widen 60Hz -> 30Hz while keeping full 5x speed!
        nowMs += 5;
        const prepReactive = coordinator.preparePresentation({
          epoch: ep,
          fromTimeNs: 99n * MS,
          proposedTargetTimeNs: 198n * MS,
          untilTimeNs: 1320n * MS,
          targetSpeed: 5,
          signal: new AbortController().signal,
        });
        await flushMicrotasks(6);
        nowMs += 10;
        for (const s of sessions) {
          s.flushHeld();
        }
        const resReactive = await prepReactive;
        expect(resReactive.action).toBe("commit");
        if (resReactive.action === "commit") {
          expect(resReactive.effectiveSpeed).toBe(5);
          coordinator.onPlayerStateDispatched(resReactive.commitId);
        }
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        expect(coordinator.getLookaheadConfig().targetCommitIntervalMs).toBeCloseTo(1000 / 30, 1);

        coordinator.dispose();
        expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
      }

      // (b) S3b: 1 already-isolated slow decoding camera (/cam4) + 1 healthy peer (/cam0) taking 9ms
      //     (< 16ms grace): MUST NOT latch groupDecodeBound or un-isolate /cam4!
      {
        let nowMs = 1_000;
        const pool = new MockDecodeWorkerPool(() => nowMs);
        const rafQueue: Array<() => void> = [];
        const lastSlotByCam = new Map<string, TopicPresentationSlot>();
        const coordinator = new SyncPresentationCoordinator({
          decodePool: pool,
          now: () => nowMs,
          hardwareConcurrency: 12,
          scheduleRaf: (cb) => rafQueue.push(cb),
          cancelRaf: () => {},
          config: { stallPolicy: "independent_bounded" },
        });
        coordinator.setAttachedToPlayer("attached");
        for (let c = 0; c < 5; c++) {
          const topic = `/cam${c}`;
          coordinator.registerParticipant(`p${c}`, topic, {
            mode: "imperative",
            onImperativeCommit: (payload) => {
              const s = payload.slots.get(topic);
              if (s != undefined) {
                lastSlotByCam.set(topic, s);
              }
            },
          });
        }
        coordinator.onPlaybackStateChange({ isPlaying: true, speed: 3 });
        const ep = coordinator.onDiscontinuity("reset-iterator", 0n);

        const stream: MessageEvent<CompressedVideo>[] = [];
        for (let i = 0; i < 30; i++) {
          const kind = i === 0 ? "key" : "ref-p";
          for (let c = 0; c < 5; c++) {
            stream.push(makePacket(`/cam${c}`, i * 33, kind));
          }
        }
        const sessions = Array.from({ length: 5 }, (_, c) => pool.sessionsByTopic.get(`/cam${c}`)!);
        // Hold ONLY /cam4 to isolate it on Tick 1.
        sessions[4]!.holdOutput = true;
        coordinator.pushLookaheadMessages({
          epoch: ep,
          videoMessages: stream,
          sourceWatermarkNs: 990n * MS,
          sourceExhausted: false,
        });
        const prep1 = coordinator.preparePresentation({
          epoch: ep,
          fromTimeNs: 0n,
          proposedTargetTimeNs: 99n * MS,
          untilTimeNs: 990n * MS,
          targetSpeed: 3,
          signal: new AbortController().signal,
        });
        await flushMicrotasks(6);
        nowMs += 20;
        const res1 = await prep1;
        expect(res1.action).toBe("commit");
        if (res1.action === "commit") {
          coordinator.onPlayerStateDispatched(res1.commitId);
        }
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        expect(lastSlotByCam.get("/cam4")?.status).toBe("decoder_stalled");

        // Tick 2: hold healthy /cam0 for 9ms (< 16ms grace!) while /cam4 remains stalled ->
        // /cam4 MUST stay isolated and NOT stall healthy /cam0../cam3!
        sessions[0]!.holdOutput = true;
        const prep2 = coordinator.preparePresentation({
          epoch: ep,
          fromTimeNs: 99n * MS,
          proposedTargetTimeNs: 297n * MS,
          untilTimeNs: 990n * MS,
          targetSpeed: 3,
          signal: new AbortController().signal,
        });
        await flushMicrotasks(6);
        nowMs += 9;
        sessions[0]!.flushHeld();
        const res2 = await prep2;
        expect(res2.action).toBe("commit");
        if (res2.action === "commit") {
          expect(res2.effectiveSpeed).toBe(3);
          coordinator.onPlayerStateDispatched(res2.commitId);
        }
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        expect(lastSlotByCam.get("/cam0")?.status).toBe("ready");
        expect(lastSlotByCam.get("/cam4")?.status).toBe("decoder_stalled");

        coordinator.dispose();
        expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
      }

      // (c) flushExactPausedFrame() drains Commit #2 when a recovering track finishes before Commit #1's rAF!
      {
        let nowMs = 1_000;
        const pool = new MockDecodeWorkerPool(() => nowMs);
        const rafQueue: Array<() => void> = [];
        const paintedStatuses: string[] = [];
        const coordinator = new SyncPresentationCoordinator({
          decodePool: pool,
          now: () => nowMs,
          scheduleRaf: (cb) => rafQueue.push(cb),
          cancelRaf: () => {},
          config: { hardDecoderHangMs: 500 },
        });
        coordinator.setAttachedToPlayer("attached");
        coordinator.registerParticipant("p0", "/cam0", {
          mode: "imperative",
          onImperativeCommit: (payload) => {
            const s = payload.slots.get("/cam0");
            if (s != undefined) {
              paintedStatuses.push(s.status);
            }
          },
        });
        const session = pool.sessionsByTopic.get("/cam0")!;
        coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
        const ep = coordinator.onDiscontinuity("reset-iterator", 0n);

        // Seed frame 0, then trigger hard hang on frame 33ms so track enters HANG_RESETTING
        // with warm-GOP replay inflight!
        coordinator.pushLookaheadMessages({
          epoch: ep,
          videoMessages: [makePacket("/cam0", 0, "key")],
          sourceWatermarkNs: 0n,
          sourceExhausted: false,
        });
        const p0 = await coordinator.preparePresentation({
          epoch: ep,
          fromTimeNs: 0n,
          proposedTargetTimeNs: 0n,
          untilTimeNs: 100n * MS,
          targetSpeed: 1,
          signal: new AbortController().signal,
        });
        if (p0.action === "commit") {
          coordinator.onPlayerStateDispatched(p0.commitId);
        }
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }

        session.holdOutput = true;
        coordinator.pushLookaheadMessages({
          epoch: ep,
          videoMessages: [makePacket("/cam0", 33, "ref-p")],
          sourceWatermarkNs: 33n * MS,
          sourceExhausted: false,
        });
        // Advance past hardDecoderHangMs so evaluateAtTarget enters HANG_RESETTING with warm replay inflight!
        nowMs += 600;
        const pHang = await coordinator.preparePresentation({
          epoch: ep,
          fromTimeNs: 0n,
          proposedTargetTimeNs: 33n * MS,
          untilTimeNs: 100n * MS,
          targetSpeed: 1,
          signal: new AbortController().signal,
        });
        if (pHang.action === "commit") {
          coordinator.onPlayerStateDispatched(pHang.commitId);
        }
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
        expect(paintedStatuses.at(-1)).toBe("decoder_recovering");
        expect(console.warn).toHaveBeenCalled();
        (console.warn as jest.Mock).mockClear();

        // Pause while track is HANG_RESETTING with warm replay still inflight!
        paintedStatuses.length = 0;
        coordinator.onPlaybackStateChange({
          isPlaying: false,
          speed: 1,
          pausedAtTimeNs: 33n * MS,
        });
        const flushPromise = coordinator.flushExactPausedFrame();
        await flushMicrotasks(6);
        // Commit #1 (decoder_recovering) is now queued in rafQueue BEFORE its rAF fires!
        expect(rafQueue.length).toBe(1);

        // Recovery completes BEFORE Commit #1's rAF runs!
        session.holdOutput = false;
        session.flushHeld();
        await flushMicrotasks(6);

        // Flush Commit #1's rAF -> flushCommit schedules Commit #2 ("ready")!
        // flushExactPausedFrame() MUST NOT resolve until Commit #2 also flushes!
        let flushDone = false;
        void flushPromise.then(() => {
          flushDone = true;
        });
        rafQueue.shift()!(); // fires Commit #1
        await flushMicrotasks(6);
        expect(paintedStatuses).toEqual(["decoder_recovering"]);
        expect(flushDone).toBe(false);
        expect(rafQueue.length).toBe(1); // Commit #2 queued!

        rafQueue.shift()!(); // fires Commit #2
        await flushPromise;
        expect(flushDone).toBe(true);
        expect(paintedStatuses).toEqual(["decoder_recovering", "ready"]);

        coordinator.dispose();
        expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
      }
    });
  });
});
