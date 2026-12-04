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
          hadGroupHold: i < 2,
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
    it("shares 1 worker across 2 panels, flushes atomically in 1 rAF, prunes dropouts, and cleans unclaimed frames on 50ms timeout", async () => {
      const nowMs = 1000;
      const createdDecoders: MockStreamDecoder[] = [];
      const rafCallbacks: Array<() => void> = [];
      let nextRafId = 1;

      const diagnostics = new PlaybackDiagnostics();
      const coordinator = new SyncPresentationCoordinator({
        diagnostics,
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

      // Both panels claim independent VideoFrames (cloned for p1, transferred for p2).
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

      // Fire the single shared rAF -> both panels draw synchronously back-to-back!
      rafCallbacks.shift()!();
      await Promise.all([p1Done, p2Done]);
      expect(drawOrder).toEqual(["p1", "p2"]);
      expect(coordinator.isCommitSettled(res.commitId)).toBe(true);
      expect(coordinator.getPendingCommitIdForPanel("p1")).toBeUndefined();

      closeSlotIfNeeded(s1);
      closeSlotIfNeeded(s2);

      // Test 50ms barrier timeout when p2 never stages: p1 flushes and p2's unclaimed frame closes!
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
        expect(p1Drawn).toBe(true);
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
        onDirectCommit: (commitId) => {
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
  });
});
