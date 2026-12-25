/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { fromNanoSec } from "@foxglove/rostime";
import type { MessageEvent } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import type {
  StreamVideoChunkInput,
  SubmitStreamChunksArgs,
  WorkerStreamOutMessage,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/WorkerImageDecoder";
import { PlaybackDiagnostics } from "@foxglove/studio-base/services/playbackDiagnostics";

import { DecodedSlotRing } from "./DecodedSlotRing";
import { PresentationScheduler, computeEffectiveMaxSkewMs } from "./PresentationScheduler";
import { SyncPresentationCoordinator } from "./SyncPresentationCoordinator";
import {
  LiveVideoFrameTracker,
  type StreamVideoDecoderAdapter,
  type TopicPresentationSlot,
} from "./types";

const MS = 1_000_000n;

class FakeVideoFrame {
  public readonly timestamp: number;
  public readonly displayWidth = 640;
  public readonly displayHeight = 360;
  public closed = false;
  public closeCount = 0;

  public constructor(timestampUs: number) {
    this.timestamp = timestampUs;
  }

  public clone(): VideoFrame {
    if (this.closed) {
      throw new Error("Cannot clone a closed FakeVideoFrame");
    }
    return new FakeVideoFrame(this.timestamp) as unknown as VideoFrame;
  }

  public close(): void {
    this.closeCount++;
    this.closed = true;
  }
}

function makeH264Event(
  topic: string,
  receiveMs: number,
  kind: "key" | "delta" = "delta",
  publishMs = receiveMs,
): MessageEvent<CompressedVideo> {
  // Valid Annex-B start code + IDR (0x65) or non-IDR P-slice (0x41).
  const nalByte = kind === "key" ? 0x65 : 0x41;
  return {
    topic,
    schemaName: "foxglove.CompressedVideo",
    receiveTime: fromNanoSec(BigInt(Math.round(receiveMs * 1e6))),
    sizeInBytes: 1024,
    message: {
      timestamp: fromNanoSec(BigInt(Math.round(publishMs * 1e6))),
      frame_id: topic,
      format: "h264",
      data: new Uint8Array([0, 0, 0, 1, nalByte, 0x88, 0x84]),
    },
  };
}

class MockStreamDecoder implements StreamVideoDecoderAdapter {
  public port: MessagePort | undefined;
  public readonly submittedBatches: SubmitStreamChunksArgs[] = [];
  public readonly resetEpochs: number[] = [];
  public readonly recreateEpochs: number[] = [];
  public terminated = false;

  /** When true, chunks are queued in `heldChunks` until manually released via `flushHeld()`. */
  public holdOutput = false;
  /** Optional simulated decode wall duration per chunk (added via advanceNow callback). */
  public decodeDelayMs = 0;
  public readonly heldChunks: Array<{ epoch: number; chunk: StreamVideoChunkInput }> = [];
  readonly #now: () => number;

  public constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  public async initStreamPort(port: MessagePort): Promise<void> {
    this.port = port;
  }

  public async submitStreamChunks(args: SubmitStreamChunksArgs): Promise<void> {
    this.submittedBatches.push(args);
    for (const chunk of args.chunks) {
      if (this.holdOutput) {
        this.heldChunks.push({ epoch: args.epoch, chunk });
      } else {
        this.emitChunkComplete(args.epoch, chunk);
      }
    }
  }

  public flushHeld(maxCount = Number.POSITIVE_INFINITY): void {
    let flushed = 0;
    while (this.heldChunks.length > 0 && flushed < maxCount) {
      const next = this.heldChunks.shift()!;
      this.emitChunkComplete(next.epoch, next.chunk);
      flushed++;
    }
  }

  public emitChunkComplete(epoch: number, chunk: StreamVideoChunkInput): void {
    const nowMs = this.#now();
    if (chunk.retainOutput) {
      const frame = new FakeVideoFrame(
        Number(chunk.receiveTimeNs / 1000n),
      ) as unknown as VideoFrame;
      this.send({
        type: "decoded-frame",
        epoch,
        frameSeq: chunk.frameSeq,
        receiveTimeNs: chunk.receiveTimeNs,
        originalTimestampNs: chunk.receiveTimeNs,
        frame,
        submittedAtMs: Math.max(0, nowMs - this.decodeDelayMs),
        decodedAtMs: nowMs,
        decodeQueueSize: this.heldChunks.length,
      });
    } else {
      // Non-presented P-frame decoded for reference chain & closed immediately in worker.
      this.send({
        type: "progress",
        epoch,
        lastCompletedFrameSeq: chunk.frameSeq,
        decodeQueueSize: this.heldChunks.length,
      });
    }
  }

  public send(msg: WorkerStreamOutMessage): void {
    this.port?.postMessage(msg);
  }

  public async resetStream(epoch: number): Promise<void> {
    this.resetEpochs.push(epoch);
    this.heldChunks.length = 0;
  }

  public async recreateDecoder(epoch: number): Promise<void> {
    this.recreateEpochs.push(epoch);
    this.heldChunks.length = 0;
  }

  public terminate(): void {
    this.terminated = true;
    this.heldChunks.length = 0;
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function closeSlotIfNeeded(slot: TopicPresentationSlot | undefined): void {
  if (
    slot != undefined &&
    (slot.status === "ready" || slot.status === "stale_source") &&
    slot.frame != undefined
  ) {
    slot.frame.close();
    slot.onFrameClosed?.();
  }
}

describe("videoSync pipeline", () => {
  describe("DecodedSlotRing", () => {
    it("enforces bounded capacity, single-owner transfers, clones, and zero leaks", () => {
      const tracker = new LiveVideoFrameTracker();
      const ring = new DecodedSlotRing(3, tracker);

      const frames: FakeVideoFrame[] = [];
      for (let i = 1; i <= 4; i++) {
        const vf = new FakeVideoFrame(i * 33_000);
        frames.push(vf);
        tracker.acquired();
        ring.insert({
          epoch: 1,
          frameSeq: i,
          receiveTimeNs: BigInt(i * 33) * MS,
          originalTimestampNs: BigInt(i * 33) * MS,
          frame: vf as unknown as VideoFrame,
          event: makeH264Event("/cam0", i * 33, i === 1 ? "key" : "delta"),
          submittedAtMs: 0,
          decodedAtMs: 1,
        });
      }

      // Ring clamped at 3 slots; oldest frame (seq=1) evicted and closed!
      expect(ring.getSize()).toBe(3);
      expect(frames[0]!.closed).toBe(true);
      expect(tracker.getCurrent()).toBe(3);
      expect(tracker.getMax()).toBe(4);

      // Multi-consumer checkout clones without removing, then single-consumer transfers out.
      const cloned = ring.checkout(3, "clone")!;
      expect(tracker.getCurrent()).toBe(4);
      const transferred = ring.checkout(3, "transfer")!;
      expect(ring.hasFrameSeq(3)).toBe(false);
      expect(tracker.getCurrent()).toBe(4);

      cloned.frame.close();
      cloned.onFrameClosed();
      // Idempotent double-call must not underflow tracker.
      cloned.onFrameClosed();
      expect(tracker.getCurrent()).toBe(3);

      transferred.frame.close();
      transferred.onFrameClosed();
      expect(tracker.getCurrent()).toBe(2);

      ring.clear();
      expect(tracker.getCurrent()).toBe(0);
    });
  });

  describe("PresentationScheduler", () => {
    it("accounts for fractional wall-clock steps at 5x", () => {
      const coordinator = new SyncPresentationCoordinator();
      let cursor = 0n;
      for (let i = 0; i < 100; i++) {
        cursor = coordinator.planNextTarget({
          fromTimeNs: cursor,
          untilTimeNs: 20_000n * MS,
          elapsedWallMs: 18,
          targetSpeed: 5,
        });
      }
      expect(Math.abs(Number(cursor / MS) - 9000)).toBeLessThan(84);
      coordinator.dispose();
    });

    it.each([0.01, 0.02, 0.05, 0.1, 0.2])("preserves %sx at the normal commit cadence", (speed) => {
      const scheduler = new PresentationScheduler();
      scheduler.setTargetSpeed(speed);
      expect(scheduler.computeMediaStepMs() / scheduler.getTargetCommitIntervalMs()).toBeCloseTo(
        speed,
      );
    });
    it("keeps the requested speed when all current frames meet their target", () => {
      const scheduler = new PresentationScheduler();
      scheduler.setTargetSpeed(5);
      // The main thread can deliver completions late even when the current group is ready.
      for (let i = 0; i < 20; i++) {
        scheduler.observeTick({
          minReadySlots: i % 3,
          minThroughputRatio: 3,
          commitWallMs: 0,
          hadGroupHold: false,
          nowMs: i * 25,
        });
      }
      expect(scheduler.getEffectiveSpeed()).toBe(5);
      expect(scheduler.getDegradedReason()).toBeUndefined();
    });

    it("computes adaptive effectiveMaxSkewMs and smoothly adapts 5x overload without oscillation", () => {
      expect(computeEffectiveMaxSkewMs(100, 30)).toBe(100);
      expect(computeEffectiveMaxSkewMs(100, 10)).toBe(250);
      expect(computeEffectiveMaxSkewMs(100, 1)).toBe(1000);

      const scheduler = new PresentationScheduler({ lookaheadSlots: 3, lookaheadWallMs: 250 });
      scheduler.setTargetSpeed(5);
      expect(scheduler.getEffectiveSpeed()).toBe(5);
      expect(scheduler.getTargetCommitIntervalMs()).toBeCloseTo(1000 / 60, 2);

      // Stage 1: heavy commit wall time widens cadence 16.7 -> 33.3 -> 50ms.
      scheduler.observeTick({
        minReadySlots: 3,
        minThroughputRatio: 5.5,
        commitWallMs: 28,
        hadGroupHold: false,
        nowMs: 100,
      });
      expect(scheduler.getTargetCommitIntervalMs()).toBeCloseTo(1000 / 30, 2);
      scheduler.observeTick({
        minReadySlots: 3,
        minThroughputRatio: 5.5,
        commitWallMs: 48,
        hadGroupHold: false,
        nowMs: 150,
      });
      expect(scheduler.getTargetCommitIntervalMs()).toBe(50);

      // Stage 2: sustained 3.0x decode hardware cap -> monotonic smooth convergence to ~3.0x.
      const speeds: number[] = [];
      for (let i = 0; i < 12; i++) {
        scheduler.observeTick({
          minReadySlots: 1,
          minThroughputRatio: 3.0,
          commitWallMs: 10,
          hadGroupHold: true,
          nowMs: 200 + i * 50,
        });
        speeds.push(scheduler.getEffectiveSpeed());
      }
      for (let i = 1; i < speeds.length; i++) {
        expect(speeds[i]!).toBeLessThanOrEqual(speeds[i - 1]! + 1e-6);
      }
      expect(scheduler.getEffectiveSpeed()).toBeGreaterThanOrEqual(2.95);
      expect(scheduler.getEffectiveSpeed()).toBeLessThanOrEqual(3.2);
      expect(scheduler.getDegradedReason()).toBe("decode_throughput");

      // Recovery with 500ms hysteresis once healthy throughput returns.
      scheduler.observeTick({
        minReadySlots: 3,
        minThroughputRatio: 6.0,
        commitWallMs: 8,
        hadGroupHold: false,
        nowMs: 1000,
      });
      const speedAtStartOfHysteresis = scheduler.getEffectiveSpeed();
      scheduler.observeTick({
        minReadySlots: 3,
        minThroughputRatio: 6.0,
        commitWallMs: 8,
        hadGroupHold: false,
        nowMs: 1200,
      });
      expect(scheduler.getEffectiveSpeed()).toBe(speedAtStartOfHysteresis);

      for (let t = 1600; t <= 4000; t += 100) {
        scheduler.observeTick({
          minReadySlots: 3,
          minThroughputRatio: 6.0,
          commitWallMs: 8,
          hadGroupHold: false,
          nowMs: t,
        });
      }
      expect(scheduler.getEffectiveSpeed()).toBeGreaterThan(4.5);
    });
  });

  describe("Scenario 1: 0-exact-match 5-camera offsets + 152ms gap + 10Hz 6th camera", () => {
    it("enforces causal receiveTime <= T, adaptive maxSkew, mark_stale vs clear_on_stale, and no_frame_before_t", async () => {
      let nowMs = 1000;
      const diagnostics = new PlaybackDiagnostics();
      const decoders: MockStreamDecoder[] = [];
      const coordinator = new SyncPresentationCoordinator({
        diagnostics,
        now: () => nowMs,
        decoderFactory: () => {
          const dec = new MockStreamDecoder(() => nowMs);
          decoders.push(dec);
          return dec;
        },
        config: {
          enabled: true,
          baseMaxSkewMs: 100,
          skewPolicy: "mark_stale",
          lookaheadSlots: 3,
        },
      });
      coordinator.setAttachedToPlayer("attached");

      const topics = ["/cam0", "/cam1", "/cam2", "/cam3", "/cam4", "/cam_10hz", "/cam_late"];
      topics.forEach((topic, idx) => {
        diagnostics.bind(`p${idx}`, topic);
        coordinator.registerParticipant(`p${idx}`, topic);
      });
      await flushMicrotasks();

      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);
      const offsets = [0, 7, 14, 21, 29];
      const videoMessages: MessageEvent<CompressedVideo>[] = [];

      // 5x 30Hz cameras with staggered offsets (0 exact matches across all 5),
      // with /cam3 having a 152ms gap after t=121ms (next frame at t=273ms).
      for (let k = 0; k < 10; k++) {
        const baseMs = k * 33;
        for (let c = 0; c < 5; c++) {
          const tMs = baseMs + offsets[c]!;
          if (c === 3 && tMs > 121 && tMs < 273) {
            continue;
          }
          videoMessages.push(makeH264Event(`/cam${c}`, tMs, k === 0 ? "key" : "delta"));
        }
      }
      // 6th camera at 10Hz (every 100ms): adaptive maxSkew = max(100, 2.5*100) = 250ms.
      for (let tMs = 5; tMs <= 350; tMs += 100) {
        videoMessages.push(makeH264Event("/cam_10hz", tMs, tMs === 5 ? "key" : "delta"));
      }
      // 7th camera starts late at t=300ms -> should be no_frame_before_t before 300ms.
      videoMessages.push(makeH264Event("/cam_late", 300, "key"));

      videoMessages.sort((a, b) => a.receiveTime.nsec - b.receiveTime.nsec);
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages,
        sourceWatermarkNs: 350n * MS,
        sourceExhausted: false,
      });

      // Commit at T = 260ms:
      // - /cam0..2,4: latest <= 260ms, skew <= 33ms -> ready
      // - /cam3: latest <= 260ms is 121ms -> skew = 139ms > 100ms -> stale_source (NOT relabeled to 260ms!)
      // - /cam_10hz: latest <= 260ms is 205ms -> skew = 55ms <= 250ms -> ready
      // - /cam_late: first frame is 300ms -> no_frame_before_t
      const abortController = new AbortController();
      const res = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 260n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: abortController.signal,
      });
      expect(res.action).toBe("commit");
      if (res.action !== "commit") {
        return;
      }

      const slotCam0 = coordinator.claimCommitSlot(res.commitId, "p0", "/cam0")!;
      expect(slotCam0.status).toBe("ready");
      if (slotCam0.status === "ready") {
        expect(slotCam0.receiveTimeNs).toBeLessThanOrEqual(260n * MS);
        expect(slotCam0.skewMs).toBeLessThanOrEqual(35);
      }

      const slotCam3 = coordinator.claimCommitSlot(res.commitId, "p3", "/cam3")!;
      expect(slotCam3.status).toBe("stale_source");
      if (slotCam3.status === "stale_source") {
        expect(slotCam3.receiveTimeNs).toBe(120n * MS); // TRUE timestamp, never faked to 260ms!
        expect(slotCam3.skewMs).toBeCloseTo(140, 1);
        expect(slotCam3.clearDisplay).toBe(false);
        expect(slotCam3.frame).toBeDefined();
      }

      const slot10Hz = coordinator.claimCommitSlot(res.commitId, "p5", "/cam_10hz")!;
      expect(slot10Hz.status).toBe("ready");
      if (slot10Hz.status === "ready") {
        expect(slot10Hz.receiveTimeNs).toBe(205n * MS);
      }

      const slotLate = coordinator.claimCommitSlot(res.commitId, "p6", "/cam_late")!;
      expect(slotLate.status).toBe("no_frame_before_t");

      // Release claimed frames cleanly.
      for (const [idx, topic] of topics.entries()) {
        const s =
          idx === 0
            ? slotCam0
            : idx === 3
              ? slotCam3
              : idx === 5
                ? slot10Hz
                : idx === 6
                  ? slotLate
                  : coordinator.claimCommitSlot(res.commitId, `p${idx}`, topic);
        closeSlotIfNeeded(s);
      }

      // Now test clear_on_stale policy at T = 270ms (cam3 still at 121ms -> skew 149ms > 100ms).
      coordinator.updateConfig({ skewPolicy: "clear_on_stale" });
      nowMs += 16;
      const res2 = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 260n * MS,
        proposedTargetTimeNs: 270n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: abortController.signal,
      });
      expect(res2.action).toBe("commit");
      if (res2.action === "commit") {
        const cam3Cleared = coordinator.claimCommitSlot(res2.commitId, "p3", "/cam3")!;
        expect(cam3Cleared.status).toBe("stale_source");
        if (cam3Cleared.status === "stale_source") {
          expect(cam3Cleared.clearDisplay).toBe(true);
          expect(cam3Cleared.frame).toBeUndefined();
        }
        // Clean up other slots
        for (const [idx, topic] of topics.entries()) {
          if (idx !== 3) {
            closeSlotIfNeeded(coordinator.claimCommitSlot(res2.commitId, `p${idx}`, topic));
          }
        }
      }

      const snapshot = diagnostics.getSyncMetricsSnapshot();
      expect(snapshot.causalViolationCount).toBe(0);
      expect(snapshot.staleSourceCount).toBeGreaterThanOrEqual(2);
      expect(snapshot.missingBeforeFirstCount).toBeGreaterThanOrEqual(1);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });
  });

  describe("Scenario 2: Single-worker stall, Group Hold, <16ms abort, non-destructive reuse, hang isolation, & codec-reclaimed", () => {
    it("holds group honestly on stall, notifies buffering >=250ms, reuses output with 0 resets, and aborts instantaneously on pause", async () => {
      let nowMs = 1000;
      const diagnostics = new PlaybackDiagnostics();
      const decodersByIdx: MockStreamDecoder[] = [];
      const coordinator = new SyncPresentationCoordinator({
        diagnostics,
        now: () => nowMs,
        decoderFactory: () => {
          const dec = new MockStreamDecoder(() => nowMs);
          decodersByIdx.push(dec);
          return dec;
        },
        config: {
          enabled: true,
          groupHoldNoticeMs: 250,
          hardDecoderHangMs: 2500,
          stallPolicy: "hold_group",
        },
      });
      coordinator.setAttachedToPlayer("attached");

      coordinator.registerParticipant("p0", "/cam0");
      coordinator.registerParticipant("p1", "/cam1");
      await flushMicrotasks();

      const dec0 = decodersByIdx[0]!;
      const dec1 = decodersByIdx[1]!;
      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);

      // Push 3 frames per camera: cam0 decodes immediately, cam1 stalls on frame 2.
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makeH264Event("/cam0", 0, "key"), makeH264Event("/cam1", 0, "key")],
        sourceWatermarkNs: 10n * MS,
        sourceExhausted: false,
      });

      const firstCommit = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 10n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(firstCommit.action).toBe("commit");
      if (firstCommit.action === "commit") {
        closeSlotIfNeeded(coordinator.claimCommitSlot(firstCommit.commitId, "p0", "/cam0"));
        closeSlotIfNeeded(coordinator.claimCommitSlot(firstCommit.commitId, "p1", "/cam1"));
      }

      // Now stall dec1 (simulating 750ms single-worker stall).
      dec1.holdOutput = true;
      const resetCountBeforeStall = dec1.resetEpochs.length;
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makeH264Event("/cam0", 33, "delta"), makeH264Event("/cam1", 33, "delta")],
        sourceWatermarkNs: 50n * MS,
        sourceExhausted: false,
      });

      const bufferingEvents: Array<{ buffering: boolean; topic?: string }> = [];
      let settled = false;
      const holdPromise = coordinator
        .preparePresentation({
          epoch,
          fromTimeNs: 10n * MS,
          proposedTargetTimeNs: 40n * MS,
          untilTimeNs: 500n * MS,
          targetSpeed: 1,
          signal: new AbortController().signal,
          onBufferingChange: ({ buffering, laggingTopic }) => {
            bufferingEvents.push({ buffering, topic: laggingTopic });
          },
        })
        .then((r) => {
          settled = true;
          return r;
        });

      await flushMicrotasks();
      expect(settled).toBe(false);

      // Advance clock past 250ms Group Hold notice threshold -> buffering notice fires!
      nowMs += 300;
      await new Promise((r) => setTimeout(r, 270));
      expect(settled).toBe(false);
      expect(bufferingEvents).toEqual([{ buffering: true, topic: "/cam1" }]);
      // Non-destructive: NO resetStream called during soft stall!
      expect(dec1.resetEpochs.length).toBe(resetCountBeforeStall);

      // Release stalled worker output after 750ms -> Group Hold releases and reuses output!
      nowMs += 450;
      dec1.holdOutput = false;
      dec1.flushHeld();

      const stallResult = await holdPromise;
      expect(stallResult.action).toBe("commit");
      expect(dec1.resetEpochs.length).toBe(resetCountBeforeStall);
      expect(bufferingEvents).toEqual([
        { buffering: true, topic: "/cam1" },
        { buffering: false, topic: undefined },
      ]);
      if (stallResult.action === "commit") {
        closeSlotIfNeeded(coordinator.claimCommitSlot(stallResult.commitId, "p0", "/cam0"));
        closeSlotIfNeeded(coordinator.claimCommitSlot(stallResult.commitId, "p1", "/cam1"));
      }
      expect(diagnostics.groupStallOver250msCount).toBe(1);
      expect(diagnostics.bufferUnderrunCount).toBe(1);

      // Now verify instant abort (<16ms) when Pause cancels signal during Group Hold.
      dec1.holdOutput = true;
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makeH264Event("/cam0", 66, "delta"), makeH264Event("/cam1", 66, "delta")],
        sourceWatermarkNs: 80n * MS,
        sourceExhausted: false,
      });
      const pauseAbort = new AbortController();
      const abortableHold = coordinator.preparePresentation({
        epoch,
        fromTimeNs: 40n * MS,
        proposedTargetTimeNs: 70n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: pauseAbort.signal,
      });
      await flushMicrotasks();
      const t0 = performance.now();
      pauseAbort.abort();
      const abortedRes = await abortableHold;
      const abortElapsedMs = performance.now() - t0;
      expect(abortedRes).toEqual({ action: "aborted" });
      expect(abortElapsedMs).toBeLessThan(16);

      // Verify hard decoder hang (>= 2500ms) isolates ONLY /cam1 via recreateDecoder without freezing /cam0!
      nowMs += 2600;
      const hangCommit = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 40n * MS,
        proposedTargetTimeNs: 70n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(hangCommit.action).toBe("commit");
      expect(dec1.recreateEpochs.length).toBeGreaterThanOrEqual(1);
      expect(dec0.recreateEpochs.length).toBe(0);
      expect(console.warn).toHaveBeenCalled();
      (console.warn as jest.Mock).mockClear();
      if (hangCommit.action === "commit") {
        const cam0Slot = coordinator.claimCommitSlot(hangCommit.commitId, "p0", "/cam0")!;
        const cam1Slot = coordinator.claimCommitSlot(hangCommit.commitId, "p1", "/cam1")!;
        expect(cam0Slot.status).toBe("ready");
        expect(cam1Slot.status).toBe("decoder_recovering");
        closeSlotIfNeeded(cam0Slot);
        closeSlotIfNeeded(cam1Slot);
      }

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("only replays a corrupt source frame once even when replay assigns new sequence numbers", async () => {
      const decoder = new MockStreamDecoder();
      const coordinator = new SyncPresentationCoordinator({ decoderFactory: () => decoder });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p", "/cam");
      await flushMicrotasks();
      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makeH264Event("/cam", 0, "key")],
        sourceWatermarkNs: 1n,
        sourceExhausted: false,
      });
      await flushMicrotasks();
      const fail = async () => {
        const batch = decoder.submittedBatches.at(-1)!;
        decoder.send({
          type: "decoder-error",
          epoch: batch.epoch,
          frameSeq: batch.chunks[0]!.frameSeq,
          message: "invalid keyframe",
        });
        await flushMicrotasks(16);
      };
      try {
        await fail();
        const replayCount = decoder.submittedBatches.length;
        expect(replayCount).toBe(2);
        await fail();
        expect(decoder.submittedBatches).toHaveLength(replayCount);
      } finally {
        coordinator.dispose();
        (console.warn as jest.Mock).mockClear();
      }
    });

    it("automatically recovers from QuotaExceededError (codec-reclaimed) via warm GOP cache", async () => {
      const nowMs = 1000;
      let decoder!: MockStreamDecoder;
      const coordinator = new SyncPresentationCoordinator({
        now: () => nowMs,
        decoderFactory: () => {
          decoder = new MockStreamDecoder(() => nowMs);
          return decoder;
        },
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0");
      await flushMicrotasks();

      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makeH264Event("/cam0", 0, "key"), makeH264Event("/cam0", 33, "delta")],
        sourceWatermarkNs: 50n * MS,
        sourceExhausted: false,
      });
      const r1 = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 40n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(r1.action).toBe("commit");
      if (r1.action === "commit") {
        closeSlotIfNeeded(coordinator.claimCommitSlot(r1.commitId, "p0", "/cam0"));
      }

      // Inject QuotaExceededError (codec-reclaimed) from worker!
      const currentWorkerEpoch = decoder.submittedBatches.at(-1)!.epoch;
      const lastSeq = decoder.submittedBatches.at(-1)!.chunks.at(-1)!.frameSeq;
      decoder.send({
        type: "codec-reclaimed",
        epoch: currentWorkerEpoch,
        frameSeq: lastSeq,
        message: "QuotaExceededError: decoder reclaimed by OS",
      });
      await flushMicrotasks(16);

      // Track recreated decoder and automatically replayed warm GOP from VideoGopCache!
      expect(decoder.recreateEpochs.length).toBe(1);
      expect(console.warn).toHaveBeenCalled();
      (console.warn as jest.Mock).mockClear();
      const replayBatch = decoder.submittedBatches.at(-1)!;
      expect(replayBatch.epoch).toBe(decoder.recreateEpochs[0]);
      expect(replayBatch.chunks[0]!.frameInfo?.type).toBe("key");

      // Next frame decodes cleanly after recovery.
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makeH264Event("/cam0", 66, "delta")],
        sourceWatermarkNs: 80n * MS,
        sourceExhausted: false,
      });
      const r2 = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 40n * MS,
        proposedTargetTimeNs: 70n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(r2.action).toBe("commit");
      if (r2.action === "commit") {
        const slot = coordinator.claimCommitSlot(r2.commitId, "p0", "/cam0")!;
        expect(slot.status).toBe("ready");
        closeSlotIfNeeded(slot);
      }

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });
  });

  describe("Scenario 3: 5x high-speed playback keeps full H.264 reference chain while dropping non-presented P-frames in worker", () => {
    it("decodes every I+P chunk in order, marks intermediate P-frames retainOutput=false, and adapts effectiveSpeed under 3x load", async () => {
      let nowMs = 1000;
      let decoder!: MockStreamDecoder;
      const coordinator = new SyncPresentationCoordinator({
        now: () => nowMs,
        decoderFactory: () => {
          decoder = new MockStreamDecoder(() => nowMs);
          decoder.decodeDelayMs = 11; // 33ms media / 11ms busy = 3.0x cap
          return decoder;
        },
        config: {
          enabled: true,
          lookaheadSlots: 3,
          lookaheadWallMs: 250,
        },
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0");
      await flushMicrotasks();

      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);
      coordinator.onSpeedChange(5);

      // Push 15 consecutive 30Hz frames (0..462ms): 1 keyframe + 14 P-frames.
      const stream: MessageEvent<CompressedVideo>[] = [];
      for (let i = 0; i < 15; i++) {
        stream.push(makeH264Event("/cam0", i * 33, i === 0 ? "key" : "delta"));
      }
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: stream,
        sourceWatermarkNs: 500n * MS,
        sourceExhausted: false,
      });

      // Step at 5x (83.3ms media step per 16.7ms tick) -> planned targets [83, 166, 250ms].
      nowMs += 11;
      const res = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 83n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 5,
        signal: new AbortController().signal,
      });
      expect(res.action).toBe("commit");

      const allSubmitted = decoder.submittedBatches.flatMap((b) => b.chunks);
      // Every single I+P frame up to planned frontier was fed in strict chronological order (NO I-frame-only!).
      const submittedMs = allSubmitted.map((c) => Number(c.receiveTimeNs / MS));
      expect(submittedMs.slice(0, 8)).toEqual([0, 33, 66, 99, 132, 165, 198, 231]);
      expect(allSubmitted[0]!.frameInfo?.type).toBe("key");
      expect(allSubmitted[1]!.frameInfo?.type).toBe("delta");

      // Intermediate P-frames strictly between planned targets MUST have retainOutput=false (closed in worker)!
      const droppedInWorker = allSubmitted.filter((c) => !c.retainOutput);
      const retainedForDisplay = allSubmitted.filter((c) => c.retainOutput);
      expect(droppedInWorker.length).toBeGreaterThanOrEqual(3);
      expect(retainedForDisplay.length).toBeGreaterThanOrEqual(2);

      // Bound check: live VideoFrames per track never exceeds lookaheadSlots + 1 (<= 4).
      expect(coordinator.getLiveVideoFramesMax()).toBeLessThanOrEqual(4);

      if (res.action === "commit") {
        closeSlotIfNeeded(coordinator.claimCommitSlot(res.commitId, "p0", "/cam0"));
      }
      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });
  });

  describe("Scenario 4: Commit barrier, multi-panel clone, seek-while-playing, regression, hidden-tab fallback, & feature flag", () => {
    async function prepareAt(coordinator: SyncPresentationCoordinator, ms: number) {
      const result = await coordinator.preparePresentation({
        epoch: coordinator.getEpoch(),
        fromTimeNs: 0n,
        proposedTargetTimeNs: BigInt(ms) * MS,
        untilTimeNs: 1000n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      if (result.action !== "commit") {
        throw new Error("Expected video group");
      }
      return result.commitId;
    }

    it("continues from the previous keyframe after resetting a subscription between frames", async () => {
      const decoder = new MockStreamDecoder();
      const coordinator = new SyncPresentationCoordinator({ decoderFactory: () => decoder });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p", "/cam");
      await flushMicrotasks();
      coordinator.pushLookaheadMessages({
        epoch: coordinator.getEpoch(),
        videoMessages: [makeH264Event("/cam", 0, "key"), makeH264Event("/cam", 33)],
        sourceWatermarkNs: 50n * MS,
        sourceExhausted: false,
      });
      const epoch = coordinator.onDiscontinuity("reset-iterator", 50n * MS);
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makeH264Event("/cam", 66)],
        sourceWatermarkNs: 90n * MS,
        sourceExhausted: true,
      });
      const id = await prepareAt(coordinator, 80);
      const slot = coordinator.claimCommitSlot(id, "p", "/cam");
      expect(slot).toMatchObject({
        status: "ready",
        receiveTimeNs: 66n * MS,
        frame: expect.anything(),
      });
      closeSlotIfNeeded(slot);
      coordinator.dispose();
    });

    it("replays an undispatched frame on resume even when the source has no newer frame", async () => {
      const coordinator = new SyncPresentationCoordinator({
        decoderFactory: () => new MockStreamDecoder(),
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p", "/cam");
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      await flushMicrotasks();
      coordinator.pushLookaheadMessages({
        epoch: coordinator.getEpoch(),
        videoMessages: [makeH264Event("/cam", 0, "key")],
        sourceWatermarkNs: 90n * MS,
        sourceExhausted: true,
      });
      const abandoned = await prepareAt(coordinator, 10);
      coordinator.onPlaybackStateChange({ isPlaying: false, speed: 1, pausedAtTimeNs: 0n });
      expect(coordinator.isCommitCancelled(abandoned)).toBe(true);
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const id = await prepareAt(coordinator, 60);
      // A stop at the accepted playhead may reach the bridge before the panel listener.
      coordinator.onPlaybackStateChange({ isPlaying: false, speed: 1, pausedAtTimeNs: 60n * MS });
      coordinator.onPlayerStateDispatched(id);
      expect(coordinator.getPendingCommitIdForPanel("p")).toBe(id);
      const slot = coordinator.claimCommitSlot(id, "p", "/cam");
      expect(slot).toMatchObject({
        status: "ready",
        receiveTimeNs: 0n,
        frame: expect.anything(),
        unchanged: false,
      });
      closeSlotIfNeeded(slot);
      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it.each(["stay paused", "resume"])(
      "checks a silent paused decoder only while its seek is pending (%s)",
      async (action) => {
        const healthy = new MockStreamDecoder();
        const silent = new MockStreamDecoder();
        silent.holdOutput = true;
        const decoders = [healthy, silent];
        const coordinator = new SyncPresentationCoordinator({
          decoderFactory: () => decoders.shift()!,
          config: { hardDecoderHangMs: 30 },
        });
        coordinator.setAttachedToPlayer("attached");
        const frames: string[] = [];
        for (const topic of ["/healthy", "/silent"]) {
          coordinator.registerParticipant(topic, topic, {
            onDirectCommit: ({ commitId }) => {
              const slot = coordinator.claimCommitSlot(commitId, topic, topic);
              if (slot?.status === "ready" && slot.frame != undefined) {
                frames.push(topic);
              }
              closeSlotIfNeeded(slot);
              void coordinator.awaitCommitRender(commitId, topic, () => {});
            },
          });
        }
        await flushMicrotasks();
        const epoch = coordinator.onDiscontinuity("seek", 15n * MS);
        coordinator.onSeekBackfill(epoch, 15n * MS, [
          makeH264Event("/healthy", 10, "key"),
          makeH264Event("/silent", 10, "key"),
        ]);
        await flushMicrotasks();
        expect(frames).toEqual([]);
        if (action === "resume") {
          coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
        }
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(silent.recreateEpochs).toHaveLength(action === "resume" ? 0 : 1);
        expect(frames).toEqual(action === "resume" ? [] : ["/healthy"]);
        if (action !== "resume") {
          expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("hard decoder hang"));
          (console.warn as jest.Mock).mockClear();
          silent.holdOutput = false;
          silent.flushHeld();
          await flushMicrotasks();
          expect(frames).toEqual(["/healthy", "/silent"]);
        }
        coordinator.dispose();
      },
    );

    it("delivers the displayed camera to a second panel opened while paused", async () => {
      const decoder = new MockStreamDecoder();
      const coordinator = new SyncPresentationCoordinator({ decoderFactory: () => decoder });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("first", "/cam");
      await flushMicrotasks();
      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makeH264Event("/cam", 0, "key")],
        sourceWatermarkNs: 10n * MS,
        sourceExhausted: false,
      });
      const first = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 10n * MS,
        untilTimeNs: 20n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(first.action).toBe("commit");
      if (first.action !== "commit") {
        throw new Error("missing initial commit");
      }
      closeSlotIfNeeded(coordinator.claimCommitSlot(first.commitId, "first", "/cam"));
      const received = jest.fn();
      coordinator.registerParticipant("second", "/cam", {
        onDirectCommit: ({ commitId }) => {
          const frame = coordinator.claimCommitSlot(commitId, "second", "/cam");
          received(frame?.status === "ready" && frame.frame != undefined);
          closeSlotIfNeeded(frame);
        },
      });
      await flushMicrotasks(32);
      expect(received).toHaveBeenCalledWith(true);
      coordinator.dispose();
    });

    it("shares 1 worker across 2 panels, flushes atomically in 1 rAF, prunes dropouts, and cleans unclaimed frames on 50ms timeout", async () => {
      const nowMs = 1000;
      const createdDecoders: MockStreamDecoder[] = [];
      const rafCallbacks: Array<() => void> = [];
      let nextRafId = 1;

      const presented = jest.fn();
      const diagnostics = new PlaybackDiagnostics();
      const coordinator = new SyncPresentationCoordinator({
        diagnostics,
        onPresented: presented,
        now: () => nowMs,
        decoderFactory: () => {
          const dec = new MockStreamDecoder(() => nowMs);
          createdDecoders.push(dec);
          return dec;
        },
        scheduleRaf: (cb) => {
          rafCallbacks.push(cb);
          return nextRafId++;
        },
        cancelRaf: () => {},
        isDocumentHidden: () => false,
        config: {
          commitStageBarrierTimeoutMs: 50,
        },
      });
      coordinator.setAttachedToPlayer("attached");

      // Two panels share the SAME topic /cam0 -> only ONE TopicVideoTrack / worker created!
      coordinator.registerParticipant("p1", "/cam0");
      coordinator.registerParticipant("p2", "/cam0");
      await flushMicrotasks();
      expect(createdDecoders.length).toBe(1);

      const epoch = coordinator.onDiscontinuity("reset-iterator", 0n);
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makeH264Event("/cam0", 0, "key")],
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

      coordinator.onPlayerStateDispatched(res.commitId);
      expect(coordinator.getPendingCommitIdForPanel("p1")).toBe(res.commitId);
      expect(coordinator.getPendingCommitIdForPanel("p2")).toBe(res.commitId);

      // Both panels claim independent VideoFrames (sharing the same decoded surface).
      const s1 = coordinator.claimCommitSlot(res.commitId, "p1", "/cam0")!;
      const s2 = coordinator.claimCommitSlot(res.commitId, "p2", "/cam0")!;
      expect(s1.status).toBe("ready");
      expect(s2.status).toBe("ready");
      if (s1.status === "ready" && s2.status === "ready") {
        expect(s1.frame).toBeDefined();
        expect(s2.frame).toBeDefined();
        expect(s1.frame).not.toBe(s2.frame);
      }

      const drawOrder: string[] = [];
      const p1Done = coordinator.awaitCommitRender(res.commitId, "p1", () => drawOrder.push("p1"));
      // Only 1 of 2 panels staged -> rAF not scheduled yet!
      expect(rafCallbacks.length).toBe(0);
      expect(coordinator.isCommitActive(res.commitId)).toBe(true);

      const p2Done = coordinator.awaitCommitRender(res.commitId, "p2", () => drawOrder.push("p2"));
      // Both staged -> ONE shared rAF scheduled!
      expect(rafCallbacks.length).toBe(1);
      expect(drawOrder).toEqual([]);
      expect(presented).not.toHaveBeenCalled();

      // Fire the single shared rAF -> both panels draw synchronously back-to-back!
      rafCallbacks.shift()!();
      await Promise.all([p1Done, p2Done]);
      expect(drawOrder).toEqual(["p1", "p2"]);
      expect(presented).toHaveBeenCalledWith(10n * MS);
      expect(coordinator.isCommitSettled(res.commitId)).toBe(true);
      expect(coordinator.getPendingCommitIdForPanel("p1")).toBeUndefined();

      closeSlotIfNeeded(s1);
      closeSlotIfNeeded(s2);

      // Test 50ms barrier timeout when p2 never stages: the entire commit is cancelled and neither panel draws.
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makeH264Event("/cam0", 33, "delta")],
        sourceWatermarkNs: 50n * MS,
        sourceExhausted: false,
      });
      const res2 = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 10n * MS,
        proposedTargetTimeNs: 40n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(res2.action).toBe("commit");
      if (res2.action === "commit") {
        coordinator.onPlayerStateDispatched(res2.commitId);
        const p1Slot = coordinator.claimCommitSlot(res2.commitId, "p1", "/cam0")!;
        // p2 intentionally does NOT claim or stage!
        let p1Drawn = false;
        const waitP1 = coordinator.awaitCommitRender(res2.commitId, "p1", () => {
          p1Drawn = true;
        });
        await new Promise((r) => setTimeout(r, 70));
        // Flush scheduled rAF triggered by barrier timeout
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()!();
        }
        await waitP1;
        expect(p1Drawn).toBe(false);
        expect(presented).toHaveBeenCalledTimes(1);
        expect(coordinator.isCommitCancelled(res2.commitId)).toBe(true);
        expect(diagnostics.barrierTimeoutDrops).toBe(1);
        closeSlotIfNeeded(p1Slot);
      }

      // Unregistering p1 keeps track alive for p2; unregistering p2 disposes worker & frees all frames.
      coordinator.unregisterParticipant("p1", "/cam0");
      expect(createdDecoders[0]!.terminated).toBe(false);
      coordinator.unregisterParticipant("p2", "/cam0");
      expect(createdDecoders[0]!.terminated).toBe(true);
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);

      coordinator.dispose();
    });

    it("handles seek-while-playing (postSeekPendingChunks), paused-seek direct commit, timestamp regression, and hidden-tab fallback", async () => {
      const nowMs = 1000;
      let decoder!: MockStreamDecoder;
      let lockAcquireCount = 0;
      let lockReleaseCount = 0;
      const directCommits: number[] = [];

      const coordinator = new SyncPresentationCoordinator({
        now: () => nowMs,
        decoderFactory: () => {
          decoder = new MockStreamDecoder(() => nowMs);
          return decoder;
        },
        acquireKeyframeSearchLock: () => {
          lockAcquireCount++;
          return () => {
            lockReleaseCount++;
          };
        },
        isDocumentHidden: () => true,
        config: {
          hiddenTabCommitFallbackMs: 10,
        },
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0", {
        onDirectCommit: ({ commitId }) => {
          directCommits.push(commitId);
          const slot = coordinator.claimCommitSlot(commitId, "p0", "/cam0");
          closeSlotIfNeeded(slot);
          void coordinator.awaitCommitRender(commitId, "p0", () => {});
        },
      });
      await flushMicrotasks();

      // Paused seek with keyframe in backfill -> fires direct commit + releases seek lock!
      const seekEpoch = coordinator.onDiscontinuity("seek", 100n * MS);
      expect(lockAcquireCount).toBe(1);
      coordinator.onSeekBackfill(seekEpoch, 100n * MS, [
        makeH264Event("/cam0", 66, "key"),
        makeH264Event("/cam0", 99, "delta"),
      ]);
      await flushMicrotasks(16);
      expect(lockReleaseCount).toBe(1);
      expect(directCommits.length).toBe(1);

      // Wait for hidden-tab 10ms fallback flush to settle commit.
      await new Promise((r) => setTimeout(r, 25));
      expect(coordinator.isCommitSettled(directCommits[0]!)).toBe(true);

      // Seek-while-playing: push post-seek chunks while SEEK_RECOVERING is still active -> buffered & flushed!
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
      const seekEpoch2 = coordinator.onDiscontinuity("seek", 200n * MS);
      // Chunks > 200ms arrive BEFORE onSeekBackfill finishes!
      coordinator.pushLookaheadMessages({
        epoch: seekEpoch2,
        videoMessages: [makeH264Event("/cam0", 233, "delta")],
        sourceWatermarkNs: 250n * MS,
        sourceExhausted: false,
      });
      coordinator.onSeekBackfill(seekEpoch2, 200n * MS, [
        makeH264Event("/cam0", 166, "key"),
        makeH264Event("/cam0", 199, "delta"),
      ]);
      await flushMicrotasks(16);

      const postSeekRes = await coordinator.preparePresentation({
        epoch: seekEpoch2,
        fromTimeNs: 200n * MS,
        proposedTargetTimeNs: 240n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(postSeekRes.action).toBe("commit");
      if (postSeekRes.action === "commit") {
        const slot = coordinator.claimCommitSlot(postSeekRes.commitId, "p0", "/cam0")!;
        expect(slot.status).toBe("ready");
        if (slot.status === "ready") {
          expect(slot.receiveTimeNs).toBe(233n * MS);
        }
        closeSlotIfNeeded(slot);
      }

      // Publish-timestamp regression resets decoder cleanly and recovers on next keyframe.
      const resetsBefore = decoder.resetEpochs.length;
      coordinator.pushLookaheadMessages({
        epoch: seekEpoch2,
        videoMessages: [
          makeH264Event("/cam0", 266, "delta", 50), // publishTime 50ms < 233ms -> regression!
          makeH264Event("/cam0", 300, "key", 300),
        ],
        sourceWatermarkNs: 320n * MS,
        sourceExhausted: false,
      });
      expect(decoder.resetEpochs).toHaveLength(resetsBefore);
      const before = await prepareAt(coordinator, 250);
      const prior = coordinator.claimCommitSlot(before, "p0", "/cam0");
      expect(prior).toMatchObject({ status: "ready", receiveTimeNs: 233n * MS });
      closeSlotIfNeeded(prior);
      const after = await prepareAt(coordinator, 310);
      const restarted = coordinator.claimCommitSlot(after, "p0", "/cam0");
      expect(restarted).toMatchObject({
        status: "ready",
        receiveTimeNs: 300n * MS,
        frame: expect.anything(),
      });
      closeSlotIfNeeded(restarted);
      expect(decoder.resetEpochs.length).toBeGreaterThan(resetsBefore);

      // Feature flag off & excluded UserScript topics disable managed ownership cleanly.
      coordinator.setExcludedTopics(["/script_video"]);
      expect(coordinator.isTopicManaged("/script_video")).toBe(false);
      expect(coordinator.isTopicManaged("/cam0")).toBe(true);
      coordinator.updateConfig({ enabled: false });
      expect(coordinator.isTopicManaged("/cam0")).toBe(false);
      expect(coordinator.isActive()).toBe(false);

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("initializes late-created tracks with current coordinator epoch and recreates tracks on live re-enable / un-exclude (Bug 2)", async () => {
      const nowMs = 1000;
      const decoders: MockStreamDecoder[] = [];
      const coordinator = new SyncPresentationCoordinator({
        now: () => nowMs,
        decoderFactory: () => {
          const d = new MockStreamDecoder(() => nowMs);
          decoders.push(d);
          return d;
        },
      });
      coordinator.setAttachedToPlayer("attached");

      // Discontinuity bumps coordinator epoch BEFORE any participant registers (common on initial seek)!
      const epoch1 = coordinator.onDiscontinuity("seek", 100n * MS);
      expect(epoch1).toBeGreaterThanOrEqual(1);

      coordinator.registerParticipant("p0", "/cam0");
      await flushMicrotasks();

      // Push lookahead at epoch1 — track MUST NOT drop messages due to stale #coordinatorEpoch === 0!
      coordinator.pushLookaheadMessages({
        epoch: epoch1,
        videoMessages: [
          makeH264Event("/cam0", 66, "key"),
          makeH264Event("/cam0", 99, "delta"),
          makeH264Event("/cam0", 133, "delta"),
        ],
        sourceWatermarkNs: 150n * MS,
        sourceExhausted: false,
      });
      await flushMicrotasks(12);

      const res1 = await coordinator.preparePresentation({
        epoch: epoch1,
        fromTimeNs: 100n * MS,
        proposedTargetTimeNs: 133n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(res1.action).toBe("commit");
      if (res1.action === "commit") {
        const slot = coordinator.claimCommitSlot(res1.commitId, "p0", "/cam0")!;
        expect(slot.status).toBe("ready");
        if (slot.status === "ready") {
          expect(slot.receiveTimeNs).toBe(133n * MS);
        }
        closeSlotIfNeeded(slot);
      }

      // Live disable -> re-enable recreates track at current epoch and keeps decoding!
      coordinator.updateConfig({ enabled: false });
      expect(coordinator.isTopicManaged("/cam0")).toBe(false);
      coordinator.updateConfig({ enabled: true });
      expect(coordinator.isTopicManaged("/cam0")).toBe(true);
      await flushMicrotasks();

      coordinator.pushLookaheadMessages({
        epoch: epoch1,
        videoMessages: [makeH264Event("/cam0", 200, "key"), makeH264Event("/cam0", 233, "delta")],
        sourceWatermarkNs: 250n * MS,
        sourceExhausted: false,
      });
      await flushMicrotasks(12);

      const res2 = await coordinator.preparePresentation({
        epoch: epoch1,
        fromTimeNs: 200n * MS,
        proposedTargetTimeNs: 233n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(res2.action).toBe("commit");
      if (res2.action === "commit") {
        const slot = coordinator.claimCommitSlot(res2.commitId, "p0", "/cam0")!;
        expect(slot.status).toBe("ready");
        if (slot.status === "ready") {
          expect(slot.receiveTimeNs).toBe(233n * MS);
        }
        closeSlotIfNeeded(slot);
      }

      // Live exclude -> un-exclude also recreates track cleanly at current epoch!
      coordinator.setExcludedTopics(["/cam0"]);
      expect(coordinator.isTopicManaged("/cam0")).toBe(false);
      coordinator.setExcludedTopics([]);
      expect(coordinator.isTopicManaged("/cam0")).toBe(true);
      await flushMicrotasks();

      coordinator.pushLookaheadMessages({
        epoch: epoch1,
        videoMessages: [makeH264Event("/cam0", 300, "key")],
        sourceWatermarkNs: 320n * MS,
        sourceExhausted: false,
      });
      await flushMicrotasks(12);
      const res3 = await coordinator.preparePresentation({
        epoch: epoch1,
        fromTimeNs: 300n * MS,
        proposedTargetTimeNs: 300n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(res3.action).toBe("commit");
      if (res3.action === "commit") {
        const slot = coordinator.claimCommitSlot(res3.commitId, "p0", "/cam0")!;
        expect(slot.status).toBe("ready");
        closeSlotIfNeeded(slot);
      }

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("snaps 5x ticks to planned targets via planNextTarget without GOP replay storms under wall-clock jitter (Bug 3)", async () => {
      let nowMs = 1000;
      let decoder!: MockStreamDecoder;
      const coordinator = new SyncPresentationCoordinator({
        now: () => nowMs,
        decoderFactory: () => {
          decoder = new MockStreamDecoder(() => nowMs);
          return decoder;
        },
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0");
      await flushMicrotasks();

      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 5 });
      const epoch = coordinator.getEpoch();
      const untilTimeNs = 1500n * MS;

      // Feed 30fps H.264 stream (0..1500ms, keyframe every 500ms).
      const stream: MessageEvent<CompressedVideo>[] = [];
      for (let t = 0; t <= 1500; t += 33) {
        stream.push(makeH264Event("/cam0", t, t % 495 === 0 ? "key" : "delta"));
      }
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: stream,
        sourceWatermarkNs: untilTimeNs,
        sourceExhausted: true,
      });
      await flushMicrotasks(16);

      // Simulate 8 consecutive 5x ticks with realistic jittery elapsedWallMs values!
      const jitterMs = [12, 28, 19, 45, 15, 22, 17, 25];
      let fromTimeNs = 0n;
      for (const elapsedWallMs of jitterMs) {
        nowMs += elapsedWallMs;
        const proposedTargetTimeNs = coordinator.planNextTarget({
          fromTimeNs,
          untilTimeNs,
          elapsedWallMs,
          targetSpeed: 5,
        });
        const res = await coordinator.preparePresentation({
          epoch,
          fromTimeNs,
          proposedTargetTimeNs,
          untilTimeNs,
          targetSpeed: 5,
          signal: new AbortController().signal,
        });
        expect(res.action).toBe("commit");
        if (res.action === "commit") {
          const slot = coordinator.claimCommitSlot(res.commitId, "p0", "/cam0")!;
          expect(slot.status).toBe("ready");
          closeSlotIfNeeded(slot);
          fromTimeNs = res.targetTimeNs;
        }
      }

      // ZERO decoder resets / ZERO GOP replay storms across all jittery 5x ticks!
      expect(decoder.resetEpochs).toHaveLength(0);
      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("preserves and re-queues future lookahead frames chronologically after warm GOP replay on speed-down (Bug 4)", async () => {
      const nowMs = 1000;
      let decoder!: MockStreamDecoder;
      const coordinator = new SyncPresentationCoordinator({
        now: () => nowMs,
        decoderFactory: () => {
          decoder = new MockStreamDecoder(() => nowMs);
          return decoder;
        },
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0");
      await flushMicrotasks();

      // Start at 5x and establish 5x planned targets [0, ~83, ~167] FIRST via tick 0, THEN feed
      // future frames [33, 66, 99, 132, 165, 198] so 33ms is genuinely submitted with
      // retainOutput=false while 99..198ms are already ingested into #knownFrames!
      coordinator.onPlaybackStateChange({ isPlaying: true, speed: 5 });
      const epoch = coordinator.getEpoch();
      const untilTimeNs = 500n * MS;
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [makeH264Event("/cam0", 0, "key")],
        sourceWatermarkNs: 10n * MS,
        sourceExhausted: false,
      });
      await flushMicrotasks(12);

      // Tick 0 at 5x commits 0ms and sets plannedTargets = [83.5ms, 167ms, 250.5ms] on tracks.
      const firstTick = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 0n,
        untilTimeNs,
        targetSpeed: 5,
        signal: new AbortController().signal,
      });
      expect(firstTick.action).toBe("commit");
      if (firstTick.action === "commit") {
        closeSlotIfNeeded(coordinator.claimCommitSlot(firstTick.commitId, "p0", "/cam0"));
      }
      await flushMicrotasks(12);

      // Now push lookahead frames while 5x plannedTargets = [83.5ms, 167ms, 250.5ms]:
      // 33ms is NOT the latest frame <= 83.5ms (66ms is!) -> 33ms is submitted with retainOutput=false!
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [
          makeH264Event("/cam0", 33, "delta"),
          makeH264Event("/cam0", 66, "delta"),
          makeH264Event("/cam0", 99, "delta"),
          makeH264Event("/cam0", 132, "delta"),
          makeH264Event("/cam0", 165, "delta"),
          makeH264Event("/cam0", 198, "delta"),
        ],
        sourceWatermarkNs: 220n * MS,
        sourceExhausted: false,
      });
      await flushMicrotasks(16);

      // Step down to 1x and target 33ms (which was previously non-retained during 5x lookahead!).
      coordinator.onSpeedChange(1);
      const replayTick = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 33n * MS,
        untilTimeNs,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(replayTick.action).toBe("commit");
      if (replayTick.action === "commit") {
        const slot = coordinator.claimCommitSlot(replayTick.commitId, "p0", "/cam0")!;
        expect(slot.status).toBe("ready");
        if (slot.status === "ready") {
          expect(slot.receiveTimeNs).toBe(33n * MS);
        }
        closeSlotIfNeeded(slot);
      }
      expect(decoder.resetEpochs.length).toBeGreaterThanOrEqual(1);

      // Now advance through ALL subsequent future frames (66, 99, 132, 165, 198) WITHOUT re-pushing them!
      // Bug 4 previously corrupted #knownFrames order & stranded these frames so playback deadlocked.
      for (const nextMs of [66, 99, 132, 165, 198]) {
        const res = await coordinator.preparePresentation({
          epoch,
          fromTimeNs: BigInt(nextMs - 33) * MS,
          proposedTargetTimeNs: BigInt(nextMs) * MS,
          untilTimeNs,
          targetSpeed: 1,
          signal: new AbortController().signal,
        });
        expect(res.action).toBe("commit");
        if (res.action === "commit") {
          const slot = coordinator.claimCommitSlot(res.commitId, "p0", "/cam0")!;
          expect(slot.status).toBe("ready");
          if (slot.status === "ready") {
            expect(slot.receiveTimeNs).toBe(BigInt(nextMs) * MS);
          }
          closeSlotIfNeeded(slot);
        }
      }

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("cancels pending commits without invoking render callbacks on seek, disable, or dispose (Bug 7)", async () => {
      const nowMs = 1000;
      const rafCallbacks: Array<() => void> = [];
      const coordinator = new SyncPresentationCoordinator({
        now: () => nowMs,
        decoderFactory: () => new MockStreamDecoder(() => nowMs),
        scheduleRaf: (cb) => {
          rafCallbacks.push(cb);
          return rafCallbacks.length;
        },
        cancelRaf: () => {},
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0");
      coordinator.registerParticipant("p1", "/cam0");
      await flushMicrotasks();

      const epoch0 = coordinator.getEpoch();
      coordinator.pushLookaheadMessages({
        epoch: epoch0,
        videoMessages: [makeH264Event("/cam0", 0, "key")],
        sourceWatermarkNs: 50n * MS,
        sourceExhausted: false,
      });
      await flushMicrotasks(12);

      // Build commit, stage p0 (p1 remains unclaimed & unstaged), then seek BEFORE rAF fires!
      const res = await coordinator.preparePresentation({
        epoch: epoch0,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 0n,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(res.action).toBe("commit");
      if (res.action !== "commit") {
        throw new Error("expected commit");
      }

      const p0Slot = coordinator.claimCommitSlot(res.commitId, "p0", "/cam0");
      const renderFn = jest.fn();
      const waitPromise = coordinator.awaitCommitRender(res.commitId, "p0", renderFn);

      // Discontinuity cancels pending commit BEFORE rAF executes!
      coordinator.onDiscontinuity("seek", 200n * MS);
      await waitPromise;

      expect(coordinator.isCommitCancelled(res.commitId)).toBe(true);
      expect(renderFn).not.toHaveBeenCalled();

      // Any late call to awaitCommitRender for the cancelled commit must ALSO skip renderFn!
      const lateRenderFn = jest.fn();
      await coordinator.awaitCommitRender(res.commitId, "p1", lateRenderFn);
      expect(lateRenderFn).not.toHaveBeenCalled();

      // Unclaimed p1 frame was deterministically closed; closing p0's claimed slot brings live count to 0!
      closeSlotIfNeeded(p0Slot);
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);

      // Also verify updateConfig({ enabled: false }) cancels pending commits without rendering.
      const epoch1 = coordinator.getEpoch();
      coordinator.onSeekBackfill(epoch1, 200n * MS, [makeH264Event("/cam0", 200, "key")]);
      await flushMicrotasks(12);
      const res2 = await coordinator.preparePresentation({
        epoch: epoch1,
        fromTimeNs: 200n * MS,
        proposedTargetTimeNs: 200n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(res2.action).toBe("commit");
      if (res2.action === "commit") {
        const renderFn2 = jest.fn();
        const wait2 = coordinator.awaitCommitRender(res2.commitId, "p0", renderFn2);
        coordinator.updateConfig({ enabled: false });
        await wait2;
        expect(coordinator.isCommitCancelled(res2.commitId)).toBe(true);
        expect(renderFn2).not.toHaveBeenCalled();
      }

      coordinator.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    });

    it("computes mediaTimeSpreadMs from mediaTimeNs excluding cleared stale slots and counts only strictly-future upcoming slots (Bug 9)", async () => {
      const nowMs = 1000;
      const diagnostics = new PlaybackDiagnostics();
      const coordinator = new SyncPresentationCoordinator({
        now: () => nowMs,
        diagnostics,
        decoderFactory: () => new MockStreamDecoder(() => nowMs),
        config: {
          baseMaxSkewMs: 50,
          skewPolicy: "clear_on_stale",
        },
      });
      coordinator.setAttachedToPlayer("attached");
      coordinator.registerParticipant("p0", "/cam0");
      coordinator.registerParticipant("p1", "/cam1");
      coordinator.registerParticipant("p2", "/cam2");
      await flushMicrotasks();

      const epoch = coordinator.getEpoch();
      // /cam0: receiveTime=100ms, mediaTime=100ms
      // /cam1: receiveTime=100ms, mediaTime=55ms  (receiveTime spread = 0ms, mediaTime spread = 45ms!)
      // /cam2: receiveTime=0ms,   mediaTime=0ms   (stale: skew=100ms > 50ms -> clearDisplay=true -> excluded!)
      coordinator.pushLookaheadMessages({
        epoch,
        videoMessages: [
          makeH264Event("/cam0", 100, "key", 100),
          makeH264Event("/cam1", 100, "key", 55),
          makeH264Event("/cam2", 0, "key", 0),
        ],
        sourceWatermarkNs: 120n * MS,
        sourceExhausted: false,
      });
      await flushMicrotasks(12);

      const res = await coordinator.preparePresentation({
        epoch,
        fromTimeNs: 100n * MS,
        proposedTargetTimeNs: 100n * MS,
        untilTimeNs: 500n * MS,
        targetSpeed: 1,
        signal: new AbortController().signal,
      });
      expect(res.action).toBe("commit");
      if (res.action === "commit") {
        const s0 = coordinator.claimCommitSlot(res.commitId, "p0", "/cam0")!;
        const s1 = coordinator.claimCommitSlot(res.commitId, "p1", "/cam1")!;
        const s2 = coordinator.claimCommitSlot(res.commitId, "p2", "/cam2")!;
        expect(s0.status).toBe("ready");
        expect(s1.status).toBe("ready");
        expect(s2.status).toBe("stale_source");
        if (s2.status === "stale_source") {
          expect(s2.clearDisplay).toBe(true);
        }
        closeSlotIfNeeded(s0);
        closeSlotIfNeeded(s1);
        closeSlotIfNeeded(s2);
      }

      // mediaTimeSpreadMs MUST reflect mediaTimeNs spread (45ms), NOT receiveTimeNs spread (0ms)
      // and NOT include the cleared stale /cam2 slot (which would have inflated it to 100ms)!
      const syncMetrics = diagnostics.getSyncMetricsSnapshot();
      expect(syncMetrics.mediaTimeSpreadMaxMs).toBeCloseTo(45, 1);
      expect(syncMetrics.mediaTimeSpreadP95Ms).toBeCloseTo(45, 1);

      // Verify upcomingTargets excludes already-committed targetTimeNs:
      // 1) Widen cadence from 16.7ms -> 33.3ms via a 30ms slow commit at 5x.
      // 2) Run fast commits (<14ms) over >500ms with ONLY T_0 + 1 future slot decoded (T_1).
      //    If T_0 were falsely counted as an upcoming slot, minReadySlots would be 2 and cadence
      //    would recover to 16.7ms; with Bug 9 fixed, minReadySlots is 1 (< 2) so cadence stays 33.3ms!
      // 3) Once 2 genuinely-future slots (T_1 + T_2) are decoded over >500ms, cadence recovers to 16.7ms!
      let now2 = 1000;
      let decoder2!: MockStreamDecoder;
      const coordinator2 = new SyncPresentationCoordinator({
        now: () => now2,
        decoderFactory: () => {
          decoder2 = new MockStreamDecoder(() => now2);
          return decoder2;
        },
      });
      coordinator2.setAttachedToPlayer("attached");
      coordinator2.registerParticipant("p0", "/cam0");
      await flushMicrotasks();
      coordinator2.onPlaybackStateChange({ isPlaying: true, speed: 5 });
      const ep2 = coordinator2.getEpoch();

      // Step 1: Hold frame 0 for 30ms wall time so commitWallMs=30 > 16.67*1.25 widens cadence to 33.3ms!
      decoder2.holdOutput = true;
      coordinator2.pushLookaheadMessages({
        epoch: ep2,
        videoMessages: [makeH264Event("/cam0", 0, "key")],
        sourceWatermarkNs: 10n * MS,
        sourceExhausted: false,
      });
      await flushMicrotasks(8);
      const slowTickPromise = coordinator2.preparePresentation({
        epoch: ep2,
        fromTimeNs: 0n,
        proposedTargetTimeNs: 0n,
        untilTimeNs: 5000n * MS,
        targetSpeed: 5,
        signal: new AbortController().signal,
      });
      await flushMicrotasks(8);
      now2 += 30;
      decoder2.holdOutput = false;
      decoder2.flushHeld();
      const slowTick = await slowTickPromise;
      expect(slowTick.action).toBe("commit");
      if (slowTick.action === "commit") {
        closeSlotIfNeeded(coordinator2.claimCommitSlot(slowTick.commitId, "p0", "/cam0"));
      }
      expect(coordinator2.getLookaheadConfig().targetCommitIntervalMs).toBeGreaterThan(30);

      // Step 2: Run 2 fast commits separated by 1100ms (> CADENCE_RECOVERY_HYSTERESIS_MS = 1000ms),
      // feeding a monotonic stream whose sourceWatermarkNs covers T_0 and T_1 ONLY (strictly < T_2).
      // Cadence recovery requires minReadySlots >= 2 strictly > T_0!
      const widenedStepMs = Math.ceil(coordinator2.getLookaheadConfig().targetCommitIntervalMs * 5);
      let pushedUpToMs = 0;
      const pushMonotonicUpTo = (horizonMs: number) => {
        const batch: MessageEvent<CompressedVideo>[] = [];
        while (pushedUpToMs + 33 <= horizonMs) {
          pushedUpToMs += 33;
          batch.push(makeH264Event("/cam0", pushedUpToMs, "key"));
        }
        coordinator2.pushLookaheadMessages({
          epoch: ep2,
          videoMessages: batch,
          sourceWatermarkNs: BigInt(horizonMs) * MS,
          sourceExhausted: false,
        });
      };

      let cursor2Ns = 0n;
      for (const wallDelta of [100, 1100]) {
        now2 += wallDelta;
        const nextTargetNs = coordinator2.planNextTarget({
          fromTimeNs: cursor2Ns,
          untilTimeNs: 5000n * MS,
          elapsedWallMs: 34,
          targetSpeed: 5,
        });
        const targetMs = Math.ceil(Number(nextTargetNs) / 1e6);
        // Advance watermark to cover T_0 and T_1 ONLY (strictly < T_2!).
        pushMonotonicUpTo(targetMs + widenedStepMs + 10);
        await flushMicrotasks(12);
        const fastTick = await coordinator2.preparePresentation({
          epoch: ep2,
          fromTimeNs: cursor2Ns,
          proposedTargetTimeNs: nextTargetNs,
          untilTimeNs: 5000n * MS,
          targetSpeed: 5,
          signal: new AbortController().signal,
        });
        expect(fastTick.action).toBe("commit");
        if (fastTick.action === "commit") {
          closeSlotIfNeeded(coordinator2.claimCommitSlot(fastTick.commitId, "p0", "/cam0"));
          cursor2Ns = fastTick.targetTimeNs;
        }
      }
      // Still 33.3ms because only 1 strictly-future slot existed (targetTimeNs was NOT double-counted)!
      expect(coordinator2.getLookaheadConfig().targetCommitIntervalMs).toBeGreaterThan(30);

      // Step 3: Now feed monotonic lookahead covering 2 strictly-future slots (T_1 and T_2) over >1000ms
      // -> cadence recovers cleanly back to 16.7ms!
      for (const wallDelta of [100, 1100]) {
        now2 += wallDelta;
        const nextTargetNs = coordinator2.planNextTarget({
          fromTimeNs: cursor2Ns,
          untilTimeNs: 5000n * MS,
          elapsedWallMs: 34,
          targetSpeed: 5,
        });
        const targetMs = Math.ceil(Number(nextTargetNs) / 1e6);
        pushMonotonicUpTo(targetMs + widenedStepMs * 2 + 20);
        await flushMicrotasks(12);
        const fastTick = await coordinator2.preparePresentation({
          epoch: ep2,
          fromTimeNs: cursor2Ns,
          proposedTargetTimeNs: nextTargetNs,
          untilTimeNs: 5000n * MS,
          targetSpeed: 5,
          signal: new AbortController().signal,
        });
        expect(fastTick.action).toBe("commit");
        if (fastTick.action === "commit") {
          closeSlotIfNeeded(coordinator2.claimCommitSlot(fastTick.commitId, "p0", "/cam0"));
          cursor2Ns = fastTick.targetTimeNs;
        }
      }
      expect(coordinator2.getLookaheadConfig().targetCommitIntervalMs).toBeLessThan(20);

      coordinator.dispose();
      coordinator2.dispose();
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
      expect(coordinator2.getLiveVideoFramesCurrent()).toBe(0);
    });
  });
});

describe("SyncPresentationCoordinator playback start time & renderer handoff", () => {
  it("hands off the paused picture when a second seek read finishes after the first painted", async () => {
    jest.useFakeTimers({ doNotFake: ["queueMicrotask", "setImmediate"] });
    const coordinator = new SyncPresentationCoordinator({
      decoderFactory: () => new MockStreamDecoder(),
      scheduleRaf: (callback) => window.setTimeout(callback, 16),
      cancelRaf: clearTimeout,
    });
    try {
      coordinator.setAttachedToPlayer("attached");
      const topic = "/camera";
      const reads = jest.fn(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        return [makeH264Event(topic, 80, "key"), makeH264Event(topic, 100)];
      });
      coordinator.setMultiTopicRangeReader(reads);
      // The segmentation adapter mounts between the initial seek and its backfill. Both
      // start a read in the same epoch. The later read finds the track already streaming.
      const epoch = coordinator.onDiscontinuity("seek", 100n * MS);
      coordinator.registerParticipant("fast", topic, { mode: "imperative" });
      await jest.advanceTimersByTimeAsync(30);
      coordinator.onSeekBackfill(epoch, 100n * MS, []);
      await jest.advanceTimersByTimeAsync(120);
      expect(reads).toHaveBeenCalledTimes(2);
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(1);

      coordinator.registerParticipant("holder", topic, { mode: "imperative", handoff: "hold" });
      coordinator.unregisterParticipant("fast", topic);
      const collect = (panelId: string, slots: TopicPresentationSlot[]) => {
        return ({ commitId }: { commitId: number }) => {
          const slot = coordinator.claimCommitSlot(commitId, panelId, topic);
          if (slot != undefined) {
            slots.push(slot);
            closeSlotIfNeeded(slot);
          }
          void coordinator.awaitCommitRender(commitId, panelId, () => {});
        };
      };
      // A normal panel on the same topic must keep the original decoder status.
      const ordinary: TopicPresentationSlot[] = [];
      coordinator.registerParticipant("ordinary", topic, {
        onDirectCommit: collect("ordinary", ordinary),
      });
      await jest.advanceTimersByTimeAsync(20);

      const received: TopicPresentationSlot[] = [];
      let ready = false;
      coordinator.registerParticipant("replacement", topic, {
        handoff: { ready: () => ready },
        onDirectCommit: collect("replacement", received),
      });
      await jest.advanceTimersByTimeAsync(20);
      // Even if the renderer missed its first draw, the paused retry must work too.
      await jest.advanceTimersByTimeAsync(2480);
      coordinator.retryPausedTopic(topic);
      await jest.advanceTimersByTimeAsync(20);
      expect(ordinary.map((slot) => slot.status)).toEqual([
        "waiting_keyframe",
        "waiting_keyframe",
        "waiting_keyframe",
      ]);
      expect(received).toHaveLength(2);
      for (const slot of received) {
        expect(slot).toMatchObject({
          status: "ready",
          receiveTimeNs: 100n * MS,
          frame: { closeCount: 1 },
        });
      }
      ready = true;
      coordinator.unregisterParticipant("holder", topic);
      coordinator.retryPausedTopic(topic);
      await jest.advanceTimersByTimeAsync(15_000);
      expect(received).toHaveLength(2);
      expect(reads).toHaveBeenCalledTimes(2);
      expect(coordinator.getLiveVideoFramesCurrent()).toBe(1);
    } finally {
      coordinator.dispose();
      jest.useRealTimers();
    }
    expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
  });

  it("does not replace a real seek waiting for a sibling panel with a paused retry", async () => {
    const rafs: Array<() => void> = [];
    const coordinator = new SyncPresentationCoordinator({
      scheduleRaf: (callback) => rafs.push(callback),
      cancelRaf: () => {},
      decoderFactory: () => new MockStreamDecoder(),
    });
    coordinator.setAttachedToPlayer("attached");
    const onDirectCommit = jest.fn();
    coordinator.registerParticipant("3d", "/other", { onDirectCommit });
    coordinator.registerParticipant("camera", "/camera", { mode: "imperative" });
    const epoch = coordinator.onDiscontinuity("seek", 100n * MS);
    coordinator.onSeekBackfill(epoch, 100n * MS, [
      makeH264Event("/camera", 100, "key"),
      makeH264Event("/other", 100, "key"),
    ]);
    await flushMicrotasks(10);
    const commitId = coordinator.getPendingCommitIdForPanel("3d")!;
    expect(commitId).toBeDefined();
    expect(onDirectCommit).toHaveBeenCalledWith(expect.objectContaining({ requiresDidSeek: true }));
    coordinator.registerParticipant("holder", "/camera", { mode: "imperative", handoff: "hold" });
    coordinator.registerParticipant("replacement", "/camera", {
      handoff: { ready: () => false },
      onDirectCommit: jest.fn(),
    });
    coordinator.retryPausedTopic("/camera");
    await flushMicrotasks(16);
    expect(coordinator.isCommitActive(commitId)).toBe(true);
    expect(onDirectCommit).toHaveBeenCalledTimes(1);

    // The real seek presents first. A receiver that missed its slots gets the frame afterwards.
    closeSlotIfNeeded(coordinator.claimCommitSlot(commitId, "3d", "/other"));
    const rendered = coordinator.awaitCommitRender(commitId, "3d", () => {});
    rafs.shift()!();
    await rendered;
    await flushMicrotasks();
    const handoffId = coordinator.getPendingCommitIdForPanel("replacement")!;
    expect(handoffId).toBeGreaterThan(commitId);
    const slot = coordinator.claimCommitSlot(handoffId, "replacement", "/camera");
    expect(slot).toMatchObject({ status: "ready", receiveTimeNs: 100n * MS, unchanged: false });
    closeSlotIfNeeded(slot);
    coordinator.dispose();
    expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
  });

  it("drops a queued handoff when a real seek starts in the same turn", async () => {
    const rafs: Array<() => void> = [];
    const coordinator = new SyncPresentationCoordinator({
      scheduleRaf: (callback) => rafs.push(callback),
      cancelRaf: () => {},
      decoderFactory: () => new MockStreamDecoder(),
    });
    coordinator.setAttachedToPlayer("attached");
    coordinator.registerParticipant("fast", "/camera", { mode: "imperative" });
    const initial = coordinator.onDiscontinuity("seek", 100n * MS);
    coordinator.onSeekBackfill(initial, 100n * MS, [makeH264Event("/camera", 100, "key")]);
    await flushMicrotasks(12);
    rafs.shift()!();
    expect(coordinator.getLiveVideoFramesCurrent()).toBe(1);

    const onDirectCommit = jest.fn();
    coordinator.registerParticipant("replacement", "/camera", {
      handoff: { ready: () => false },
      onDirectCommit,
    });
    const next = coordinator.onDiscontinuity("seek", 50n * MS);
    await flushMicrotasks();
    expect(onDirectCommit).not.toHaveBeenCalled();
    expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
    coordinator.onSeekBackfill(next, 50n * MS, [makeH264Event("/camera", 50, "key")]);
    await flushMicrotasks(12);
    expect(onDirectCommit).toHaveBeenCalledTimes(1);
    expect(onDirectCommit).toHaveBeenCalledWith(
      expect.objectContaining({ requiresDidSeek: true, targetTimeNs: 50n * MS }),
    );
    const id = coordinator.getPendingCommitIdForPanel("replacement")!;
    const slot = coordinator.claimCommitSlot(id, "replacement", "/camera");
    expect(slot).toMatchObject({ status: "ready", receiveTimeNs: 50n * MS });
    closeSlotIfNeeded(slot);
    coordinator.dispose();
    expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
  });

  it("records when playback starts via injected clock and forgets it on pause/detach/dispose", () => {
    let clock = 1000;
    const coordinator = new SyncPresentationCoordinator({ now: () => clock });
    expect(coordinator.getPlaybackStartedAtMs()).toBeUndefined();
    coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
    expect(coordinator.getPlaybackStartedAtMs()).toBe(1000);
    // A speed change while playing is not a new start.
    clock = 2500;
    coordinator.onPlaybackStateChange({ isPlaying: true, speed: 4 });
    expect(coordinator.getPlaybackStartedAtMs()).toBe(1000);
    coordinator.onPlaybackStateChange({ isPlaying: false, speed: 4, pausedAtTimeNs: 0n });
    expect(coordinator.getPlaybackStartedAtMs()).toBeUndefined();
    clock = 3000;
    coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
    expect(coordinator.getPlaybackStartedAtMs()).toBe(3000);
    coordinator.setAttachedToPlayer("detached");
    expect(coordinator.getPlaybackStartedAtMs()).toBeUndefined();
    clock = 4000;
    coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
    expect(coordinator.getPlaybackStartedAtMs()).toBe(4000);
    coordinator.dispose();
    expect(coordinator.getPlaybackStartedAtMs()).toBeUndefined();
  });

  it("delivers paused frames to two retained panels on the same topic and recovers via retryPausedTopic without disturbing siblings", async () => {
    const clock = 0;
    const rafQueue: Array<() => void> = [];
    const decoders = new Map<string, MockStreamDecoder>();
    const coordinator = new SyncPresentationCoordinator({
      now: () => clock,
      scheduleRaf: (cb) => rafQueue.push(cb),
      cancelRaf: () => {},
      decoderFactory: () => {
        const d = new MockStreamDecoder(() => clock);
        decoders.set(`d${decoders.size}`, d);
        return d;
      },
    });
    coordinator.setAttachedToPlayer("attached");

    const flushRafs = () => {
      while (rafQueue.length > 0) {
        const cb = rafQueue.shift()!;
        cb();
      }
    };

    const siblingImperative = jest.fn();
    coordinator.registerParticipant("fast-cam0", "/cam0", {
      mode: "imperative",
      onImperativeCommit: () => {},
    });
    coordinator.registerParticipant("fast-cam1", "/cam1", {
      mode: "imperative",
      onImperativeCommit: siblingImperative,
    });

    const ep = coordinator.onDiscontinuity("seek", 100n * MS);
    coordinator.onSeekBackfill(ep, 100n * MS, [
      makeH264Event("/cam0", 100, "key"),
      makeH264Event("/cam1", 100, "key"),
    ]);
    await flushMicrotasks(10);
    flushRafs();
    siblingImperative.mockClear();

    // The stand-in must not trigger its own commit. Both receivers join the same paused commit.
    coordinator.registerParticipant("fast-cam0\u0000renderer-handoff", "/cam0", {
      mode: "imperative",
      handoff: "hold",
      onImperativeCommit: () => {},
    });
    coordinator.unregisterParticipant("fast-cam0", "/cam0");

    const receivedA: TopicPresentationSlot[] = [];
    const receivedB: TopicPresentationSlot[] = [];
    const onDirect = (panelId: string, out: TopicPresentationSlot[]) => {
      return (meta: { commitId: number }) => {
        const slot = coordinator.claimCommitSlot(meta.commitId, panelId, "/cam0");
        if (slot != undefined) {
          out.push(slot);
          closeSlotIfNeeded(slot);
        }
        void coordinator.awaitCommitRender(meta.commitId, panelId, () => {});
      };
    };

    coordinator.registerParticipant("3d-A", "/cam0", {
      handoff: { ready: () => false },
      onDirectCommit: onDirect("3d-A", receivedA),
    });
    // Register a second retained panel on the same topic before the initial didSeek.
    coordinator.registerParticipant("3d-B", "/cam0", {
      handoff: { ready: () => receivedB.length > 0 },
      onDirectCommit: onDirect("3d-B", receivedB),
    });
    expect(receivedA).toHaveLength(0);
    expect(receivedB).toHaveLength(0);
    expect(rafQueue).toHaveLength(0);
    await flushMicrotasks();
    expect(rafQueue).toHaveLength(1);
    flushRafs();

    expect(receivedA.some((s) => s.status === "ready" && s.frame != undefined)).toBe(true);
    expect(receivedB.some((s) => s.status === "ready" && s.frame != undefined)).toBe(true);

    // retryPausedTopic re-delivers /cam0 on demand without triggering sibling discontinuities.
    receivedA.length = 0;
    expect(coordinator.retryPausedTopic("/cam0")).toBe(true);
    flushRafs();
    expect(receivedA.some((s) => s.status === "ready" && s.frame != undefined)).toBe(true);
    expect(receivedB.filter((s) => s.status === "ready" && s.frame != undefined)).toHaveLength(1);
    for (const [payload] of siblingImperative.mock.calls) {
      expect(payload.slots.get("/cam1")).toMatchObject({ unchanged: true, frame: undefined });
    }
    expect(coordinator.retryPausedTopic("/missing")).toBe(false);
    expect(coordinator.getLiveVideoFramesCurrent()).toBe(2);
    coordinator.onPlaybackStateChange({ isPlaying: true, speed: 1 });
    expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);

    coordinator.unregisterParticipant("fast-cam0\u0000renderer-handoff", "/cam0");
    coordinator.dispose();
    expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
  });

  it("handles imperative-to-retained handoff during 4x playback and repeat discontinuity with zero frame leaks", async () => {
    let clock = 0;
    const rafQueue: Array<() => void> = [];
    const coordinator = new SyncPresentationCoordinator({
      now: () => clock,
      scheduleRaf: (cb) => rafQueue.push(cb),
      cancelRaf: () => {},
      decoderFactory: () => new MockStreamDecoder(() => clock),
    });
    coordinator.setAttachedToPlayer("attached");
    const flushRafs = () => {
      while (rafQueue.length > 0) {
        const cb = rafQueue.shift()!;
        cb();
      }
    };

    coordinator.registerParticipant("fast-cam0", "/cam0", {
      mode: "imperative",
      onImperativeCommit: () => {},
    });
    coordinator.onPlaybackStateChange({ isPlaying: true, speed: 4 });
    let ep = coordinator.onDiscontinuity("seek", 0n);
    coordinator.onSeekBackfill(ep, 0n, [makeH264Event("/cam0", 0, "key")]);
    await flushMicrotasks(8);

    // Push lookahead at 4x and hand off to retained 3D panel mid-playback via stand-in.
    coordinator.pushLookaheadMessages({
      epoch: ep,
      videoMessages: [
        makeH264Event("/cam0", 33, "delta"),
        makeH264Event("/cam0", 66, "delta"),
        makeH264Event("/cam0", 100, "delta"),
      ],
      sourceWatermarkNs: 200n * MS,
      sourceExhausted: false,
    });
    await flushMicrotasks(8);

    coordinator.registerParticipant("fast-cam0\u0000renderer-handoff", "/cam0", {
      mode: "imperative",
      handoff: "hold",
      onImperativeCommit: () => {},
    });
    coordinator.unregisterParticipant("fast-cam0", "/cam0");
    coordinator.registerParticipant("3d-cam0", "/cam0", {
      handoff: { ready: () => false },
      onDirectCommit: () => {},
    });

    clock = 25;
    const tick = await coordinator.preparePresentation({
      epoch: ep,
      fromTimeNs: 0n,
      proposedTargetTimeNs: 100n * MS,
      untilTimeNs: 500n * MS,
      targetSpeed: 4,
      signal: new AbortController().signal,
    });
    expect(tick.action).toBe("commit");
    if (tick.action === "commit") {
      coordinator.onPlayerStateDispatched(tick.commitId);
      const slot = coordinator.claimCommitSlot(tick.commitId, "3d-cam0", "/cam0");
      expect(slot?.status).toBe("ready");
      closeSlotIfNeeded(slot);
      void coordinator.awaitCommitRender(tick.commitId, "3d-cam0", () => {});
      flushRafs();
    }
    coordinator.unregisterParticipant("fast-cam0\u0000renderer-handoff", "/cam0");

    // Repeat discontinuity resets cleanly without leaking frames.
    ep = coordinator.onDiscontinuity("repeat", 0n);
    coordinator.pushLookaheadMessages({
      epoch: ep,
      videoMessages: [makeH264Event("/cam0", 0, "key")],
      sourceWatermarkNs: 100n * MS,
      sourceExhausted: false,
    });
    await flushMicrotasks(8);
    const repeatTick = await coordinator.preparePresentation({
      epoch: ep,
      fromTimeNs: 0n,
      proposedTargetTimeNs: 0n,
      untilTimeNs: 500n * MS,
      targetSpeed: 4,
      signal: new AbortController().signal,
    });
    expect(repeatTick.action).toBe("commit");
    if (repeatTick.action === "commit") {
      coordinator.onPlayerStateDispatched(repeatTick.commitId);
      closeSlotIfNeeded(coordinator.claimCommitSlot(repeatTick.commitId, "3d-cam0", "/cam0"));
      void coordinator.awaitCommitRender(repeatTick.commitId, "3d-cam0", () => {});
      flushRafs();
    }

    coordinator.dispose();
    expect(coordinator.getLiveVideoFramesCurrent()).toBe(0);
  });
});
