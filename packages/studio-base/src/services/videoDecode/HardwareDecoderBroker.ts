// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers #private fields to WeakMap lookups on hot video decode paths; TS private uses direct V8 IC slots. */

import type { DecoderPriority, IHardwareDecoderBroker } from "./types";

const DEFAULT_MACOS_HW_CAP = 12;
const DEFAULT_WINDOWS_HW_CAP = 6;
const DEFAULT_OTHER_HW_CAP = 8;

const PRIORITY_RANK: Record<DecoderPriority, number> = {
  hidden: 0,
  thumbnail: 1,
  visible: 2,
  hero: 3,
};

type TopicLease = {
  topic: string;
  format: "h264" | "h265";
  priority: DecoderPriority;
  userOverride?: HardwareAcceleration;
  assigned: HardwareAcceleration;
  usesHwSlot: boolean;
  quotaDowngraded: boolean;
  submitted: boolean;
};

export type HardwareDecoderBrokerOptions = {
  /** Override platform default HW decoder session cap (defaults to 12 on macOS, 8 on Win/Linux). */
  defaultHwCap?: number;
};

function detectDefaultHwCap(): number {
  if (typeof navigator !== "undefined") {
    const ua = `${navigator.platform} ${navigator.userAgent}`;
    if (/mac|darwin/i.test(ua)) {
      return DEFAULT_MACOS_HW_CAP;
    }
    if (/win/i.test(ua)) {
      return DEFAULT_WINDOWS_HW_CAP;
    }
  }
  return DEFAULT_OTHER_HW_CAP;
}

/**
 * Coordinates hardware vs software WebCodecs `HardwareAcceleration` hints across all active
 * camera topics to prevent GPU driver `QuotaExceededError` / codec-reclamation storms.
 *
 * - Limits H.264 hardware reservations (default 12 macOS, 8 Win/Linux).
 * - Prioritizes `hero > visible > thumbnail > hidden` topics (preempting lower-priority H.264
 *   reservations before submission; running decoders retain their slot until close or reclamation).
 * - Keeps H.265 on `"prefer-hardware"` (falling back to `"no-preference"` only after quota error).
 * - Auto-decrements `hwCap` on `reportQuotaExceeded(topic)` and falls back to `"prefer-software"`
 *   for H.264.
 */
export class HardwareDecoderBroker implements IHardwareDecoderBroker {
  private hwCap: number;
  private closingHw = 0;
  private hwSlotReleaseGen = 0;
  private readonly leases = new Map<string, TopicLease>();

  public constructor(options: HardwareDecoderBrokerOptions = {}) {
    this.hwCap = Math.max(0, Math.trunc(options.defaultHwCap ?? detectDefaultHwCap()));
  }

  public acquireHint(
    topic: string,
    format: "h264" | "h265",
    priority: DecoderPriority,
    userOverride?: HardwareAcceleration,
  ): HardwareAcceleration {
    let lease = this.leases.get(topic);
    if (lease == undefined) {
      lease = {
        topic,
        format,
        priority,
        userOverride,
        assigned: "prefer-software",
        usesHwSlot: false,
        quotaDowngraded: false,
        submitted: false,
      };
      this.leases.set(topic, lease);
    } else {
      // WebCodecs keeps its configuration across delta frames and stream resets. A different
      // hint on a later batch cannot move a running decoder to another backend.
      if (lease.submitted) {
        return lease.assigned;
      }
      if (lease.format !== format) {
        lease.format = format;
        lease.quotaDowngraded = false;
      }
      lease.priority = priority;
      lease.userOverride = userOverride;
    }

    // HEVC always prefers hardware; only falls back to "no-preference" after quota reclamation.
    if (format === "h265") {
      if (lease.quotaDowngraded) {
        lease.usesHwSlot = false;
        lease.assigned = "no-preference";
      } else {
        lease.usesHwSlot = true;
        lease.assigned = "prefer-hardware";
      }
      return lease.assigned;
    }

    // H.264: respect explicit software override, prior quota downgrade, or hidden panels.
    if (userOverride === "prefer-software" || lease.quotaDowngraded || priority === "hidden") {
      lease.usesHwSlot = false;
      lease.assigned = "prefer-software";
      return lease.assigned;
    }

    const desiredHint: HardwareAcceleration = userOverride ?? "prefer-hardware";

    if (lease.usesHwSlot) {
      if (this.countHwActive() <= this.hwCap) {
        lease.assigned = desiredHint;
        return lease.assigned;
      }
      lease.usesHwSlot = false;
    }

    if (this.countHwActive() < this.hwCap) {
      lease.usesHwSlot = true;
      lease.assigned = desiredHint;
      return lease.assigned;
    }

    // At cap: preempt the lowest-priority active H.264 HW holder strictly below this priority.
    const victim = this.findPreemptibleH264Lease(topic, PRIORITY_RANK[priority]);
    if (victim != undefined) {
      victim.usesHwSlot = false;
      victim.assigned = "prefer-software";
      lease.usesHwSlot = true;
      lease.assigned = desiredHint;
      return lease.assigned;
    }

    lease.usesHwSlot = false;
    lease.assigned = "prefer-software";
    return lease.assigned;
  }

  public updatePriority(topic: string, priority: DecoderPriority): void {
    const lease = this.leases.get(topic);
    if (lease == undefined) {
      return;
    }
    lease.priority = priority;
    if (priority === "hidden" && !lease.submitted && lease.format === "h264" && lease.usesHwSlot) {
      lease.usesHwSlot = false;
      lease.assigned = "prefer-software";
      this.hwSlotReleaseGen++;
    }
  }

  public reportQuotaExceeded(topic: string): HardwareAcceleration {
    const hwActiveBefore = this.countHwActive();
    const lease = this.leases.get(topic);

    if (hwActiveBefore > 0) {
      this.hwCap = Math.max(0, Math.min(this.hwCap - 1, hwActiveBefore - 1));
    } else {
      this.hwCap = Math.max(0, this.hwCap - 1);
    }

    if (lease == undefined) {
      return "prefer-software";
    }

    lease.submitted = false; // The worker has already discarded the reclaimed decoder.
    lease.quotaDowngraded = true;
    lease.usesHwSlot = false;
    lease.assigned = lease.format === "h265" ? "no-preference" : "prefer-software";
    return lease.assigned;
  }

  public markSubmitted(topic: string): void {
    const lease = this.leases.get(topic);
    if (lease != undefined) {
      lease.submitted = true;
    }
  }

  public beginClose(topic: string): () => void {
    const lease = this.leases.get(topic);
    this.leases.delete(topic);
    if (lease?.usesHwSlot !== true) {
      return () => {};
    }
    // A new session may reuse the same topic name before the old worker acknowledges close.
    this.closingHw++;
    let completed = false;
    return () => {
      if (completed) {
        return;
      }
      completed = true;
      this.closingHw = Math.max(0, this.closingHw - 1);
      this.hwSlotReleaseGen++;
    };
  }

  /**
   * Release a live H.264 HW lease immediately after the caller has closed/recreated the
   * underlying worker decoder (e.g. Tier-0 hidden/scrolled-out panel), allowing visible
   * software-fallback tracks to promote cleanly to HW at their next GOP boundary.
   */
  public releaseHardwareLease(topic: string): boolean {
    const lease = this.leases.get(topic);
    if (lease?.format !== "h264" || !lease.usesHwSlot) {
      return false;
    }
    lease.usesHwSlot = false;
    lease.submitted = false;
    lease.assigned = "prefer-software";
    this.hwSlotReleaseGen++;
    return true;
  }

  /**
   * Record sustained severe throughput collapse on an HW-leased track (typical of silent
   * Windows MediaFoundation/DXVA software fallback without QuotaExceededError). Decrements
   * `hwCap` (floor 1) and marks the lease off HW so the broker avoids oversubscribing DXVA.
   */
  public reportThroughputCollapse(topic: string): boolean {
    const lease = this.leases.get(topic);
    if (lease?.format !== "h264" || !lease.usesHwSlot) {
      return false;
    }
    const hwActiveBefore = this.countHwActive();
    if (hwActiveBefore > 1) {
      this.hwCap = Math.max(1, Math.min(this.hwCap - 1, hwActiveBefore - 1));
    }
    lease.usesHwSlot = false;
    lease.submitted = false;
    lease.quotaDowngraded = true;
    lease.assigned = "prefer-software";
    this.hwSlotReleaseGen++;
    return true;
  }

  public getHwSlotReleaseGeneration(): number {
    return this.hwSlotReleaseGen;
  }

  public canPromoteToHardware(topic: string): boolean {
    const lease = this.leases.get(topic);
    if (
      lease?.format !== "h264" ||
      lease.usesHwSlot ||
      lease.quotaDowngraded ||
      lease.userOverride === "prefer-software" ||
      lease.priority === "hidden"
    ) {
      return false;
    }
    return this.countHwActive() < this.hwCap;
  }

  public tryPromoteToHardware(topic: string): HardwareAcceleration | undefined {
    if (!this.canPromoteToHardware(topic)) {
      return undefined;
    }
    const lease = this.leases.get(topic)!;
    const desiredHint: HardwareAcceleration = lease.userOverride ?? "prefer-hardware";
    lease.usesHwSlot = true;
    lease.assigned = desiredHint;
    lease.submitted = false;
    return desiredHint;
  }

  public getStats(): { hwActive: number; hwCap: number; swActive: number } {
    let hwActive = this.closingHw;
    let swActive = 0;
    for (const lease of this.leases.values()) {
      if (lease.usesHwSlot) {
        hwActive++;
      } else {
        swActive++;
      }
    }
    return { hwActive, hwCap: this.hwCap, swActive };
  }

  private countHwActive(): number {
    let count = this.closingHw;
    for (const lease of this.leases.values()) {
      if (lease.usesHwSlot) {
        count++;
      }
    }
    return count;
  }

  private findPreemptibleH264Lease(
    excludeTopic: string,
    targetRank: number,
  ): TopicLease | undefined {
    let lowest: TopicLease | undefined;
    let lowestRank = targetRank;
    for (const lease of this.leases.values()) {
      if (
        lease.submitted ||
        lease.topic === excludeTopic ||
        lease.format !== "h264" ||
        !lease.usesHwSlot
      ) {
        continue;
      }
      const rank = PRIORITY_RANK[lease.priority];
      if (rank < lowestRank) {
        lowestRank = rank;
        lowest = lease;
      }
    }
    return lowest;
  }
}
