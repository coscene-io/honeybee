// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { HardwareDecoderBroker } from "./HardwareDecoderBroker";

describe("HardwareDecoderBroker", () => {
  it("enforces HW cap and assigns software fallback once saturated", () => {
    const broker = new HardwareDecoderBroker({ defaultHwCap: 2 });

    expect(broker.acquireHint("/cam0", "h264", "visible")).toBe("prefer-hardware");
    expect(broker.acquireHint("/cam1", "h264", "visible")).toBe("prefer-hardware");
    // 3rd visible camera exceeds cap=2 -> falls back to software
    expect(broker.acquireHint("/cam2", "h264", "visible")).toBe("prefer-software");
    expect(broker.getStats()).toEqual({ hwActive: 2, hwCap: 2, swActive: 1 });

    // Releasing a HW topic frees a slot for /cam2
    broker.beginClose("/cam0")();
    expect(broker.acquireHint("/cam2", "h264", "visible")).toBe("prefer-hardware");
    expect(broker.getStats()).toEqual({ hwActive: 2, hwCap: 2, swActive: 0 });
  });

  it("prioritizes hero > visible > thumbnail > hidden and preempts unsubmitted H.264 reservations", () => {
    const broker = new HardwareDecoderBroker({ defaultHwCap: 2 });

    expect(broker.acquireHint("/thumb0", "h264", "thumbnail")).toBe("prefer-hardware");
    expect(broker.acquireHint("/thumb1", "h264", "thumbnail")).toBe("prefer-hardware");
    // Hidden topics never consume HW slots
    expect(broker.acquireHint("/hidden0", "h264", "hidden")).toBe("prefer-software");

    // Hero preempts one thumbnail slot
    expect(broker.acquireHint("/hero", "h264", "hero")).toBe("prefer-hardware");
    expect(broker.getStats()).toEqual({ hwActive: 2, hwCap: 2, swActive: 2 });

    // Transitioning an HW holder to hidden releases its HW slot immediately
    broker.updatePriority("/hero", "hidden");
    expect(broker.getStats()).toEqual({ hwActive: 1, hwCap: 2, swActive: 3 });
  });

  it("does not recycle a closing slot on another worker or a reopened topic until acknowledged", () => {
    const broker = new HardwareDecoderBroker({ defaultHwCap: 1 });
    expect(broker.acquireHint("/cam", "h264", "visible")).toBe("prefer-hardware");
    broker.markSubmitted("/cam");
    const closed = broker.beginClose("/cam");
    expect(broker.acquireHint("/cam", "h264", "hero")).toBe("prefer-software");
    broker.markSubmitted("/cam");
    expect(broker.acquireHint("/other", "h264", "hero")).toBe("prefer-software");
    closed();
    expect(broker.acquireHint("/other", "h264", "hero")).toBe("prefer-hardware");
    expect(broker.acquireHint("/cam", "h264", "hero")).toBe("prefer-software");
  });

  it("honors explicit H.264 userOverride while keeping HEVC on prefer-hardware", () => {
    const broker = new HardwareDecoderBroker({ defaultHwCap: 4 });

    expect(broker.acquireHint("/cam_sw", "h264", "hero", "prefer-software")).toBe(
      "prefer-software",
    );
    expect(broker.acquireHint("/cam_np", "h264", "visible", "no-preference")).toBe("no-preference");
    expect(broker.acquireHint("/cam_hevc", "h265", "visible", "no-preference")).toBe(
      "prefer-hardware",
    );
    expect(broker.getStats()).toEqual({ hwActive: 2, hwCap: 4, swActive: 1 });
  });

  it("decrements hwCap on reportQuotaExceeded and returns appropriate fallback per codec", () => {
    const broker = new HardwareDecoderBroker({ defaultHwCap: 4 });

    expect(broker.acquireHint("/cam0", "h264", "visible")).toBe("prefer-hardware");
    expect(broker.acquireHint("/cam1", "h264", "visible")).toBe("prefer-hardware");
    expect(broker.acquireHint("/hevc0", "h265", "visible")).toBe("prefer-hardware");

    // H.264 quota exceeded -> cap drops to min(4-1, 3-1) = 2, topic downgraded to prefer-software
    expect(broker.reportQuotaExceeded("/cam1")).toBe("prefer-software");
    expect(broker.getStats()).toEqual({ hwActive: 2, hwCap: 2, swActive: 1 });
    // Subsequent re-acquire remembers quota downgrade
    expect(broker.acquireHint("/cam1", "h264", "hero")).toBe("prefer-software");

    // HEVC quota exceeded -> falls back to no-preference (omit prefer-hardware)
    expect(broker.reportQuotaExceeded("/hevc0")).toBe("no-preference");
    expect(broker.getStats()).toEqual({ hwActive: 1, hwCap: 1, swActive: 2 });
  });

  it("dynamically promotes a software-fallback H.264 track back to hardware when a HW slot is released", () => {
    const broker = new HardwareDecoderBroker({ defaultHwCap: 1 });
    const gen0 = broker.getHwSlotReleaseGeneration();

    expect(broker.acquireHint("/cam0", "h264", "visible")).toBe("prefer-hardware");
    broker.markSubmitted("/cam0");
    expect(broker.acquireHint("/cam1", "h264", "visible")).toBe("prefer-software");
    broker.markSubmitted("/cam1");

    // While /cam0 holds the sole HW slot, /cam1 cannot promote.
    expect(broker.tryPromoteToHardware("/cam1")).toBeUndefined();
    expect(broker.getHwSlotReleaseGeneration()).toBe(gen0);

    // Releasing /cam0 bumps release generation and allows /cam1 to promote back to HW!
    broker.beginClose("/cam0")();
    expect(broker.getHwSlotReleaseGeneration()).toBeGreaterThan(gen0);
    expect(broker.tryPromoteToHardware("/cam1")).toBe("prefer-hardware");
    expect(broker.getStats()).toEqual({ hwActive: 1, hwCap: 1, swActive: 0 });
  });

  it("releases live HW lease immediately on Tier-0 hidden panel teardown and handles silent throughput collapse", () => {
    const broker = new HardwareDecoderBroker({ defaultHwCap: 2 });
    expect(broker.acquireHint("/cam0", "h264", "visible")).toBe("prefer-hardware");
    broker.markSubmitted("/cam0");
    expect(broker.acquireHint("/cam1", "h264", "visible")).toBe("prefer-hardware");
    broker.markSubmitted("/cam1");
    expect(broker.acquireHint("/cam2", "h264", "visible")).toBe("prefer-software");
    broker.markSubmitted("/cam2");

    // Tier-0 hidden panel closes its decoder and calls releaseHardwareLease -> bumps generation & lets /cam2 promote!
    const genBefore = broker.getHwSlotReleaseGeneration();
    expect(broker.releaseHardwareLease("/cam0")).toBe(true);
    expect(broker.getHwSlotReleaseGeneration()).toBeGreaterThan(genBefore);
    expect(broker.canPromoteToHardware("/cam2")).toBe(true);
    expect(broker.tryPromoteToHardware("/cam2")).toBe("prefer-hardware");
    broker.markSubmitted("/cam2");
    expect(broker.getStats()).toEqual({ hwActive: 2, hwCap: 2, swActive: 1 });

    // Silent MediaFoundation SW fallback reports throughput collapse -> decrements hwCap and moves lease off HW.
    expect(broker.reportThroughputCollapse("/cam1")).toBe(true);
    expect(broker.getStats()).toEqual({ hwActive: 1, hwCap: 1, swActive: 2 });
    expect(broker.acquireHint("/cam1", "h264", "hero")).toBe("prefer-software");
  });
});
