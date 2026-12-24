// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { createSegmentationMaskOverlay } from "../imageSource";
import { createSegmentationSession } from "../runtime";
import { createSegmentationHost } from "../segmentationHost";
import { applySegmentationPatch, frameInstanceKey } from "../service";
import {
  createMaskOverlayControls,
  createMaskOverlaySource,
  installMaskOverlaySource,
} from "./overlaySource";
import { DEFAULT_MOCK_MASK_PROFILE, synthesizeMockMask } from "../testing/mockMasks";
import { createMockSegmentationRuntime } from "../testing/mockRuntime";
import { createSeedDocument } from "../testing/mockService";

describe("mask overlay source", () => {
  let host = createSegmentationHost();
  const overlaySource = () => createMaskOverlaySource({ session: host.session });
  beforeEach(() => {
    host = createSegmentationHost();
  });
  afterEach(() => {
    host.dispose();
  });

  it("shades by class position even when the sibling is off camera and restores a singleton's color", () => {
    const document = createSeedDocument();
    const frame = document.frames.find((item) => item.videoId === "video-side")!;
    const topic = document.videos.find((item) => item.id === frame.videoId)!.topic!;
    const sibling = document.instances.find((item) => item.id === "instance-side")!;
    sibling.classId = "class-2";
    document.annotations[frameInstanceKey(frame.id, sibling.id)] = {
      frameId: frame.id,
      instanceId: sibling.id,
      kind: "mask",
      mask: synthesizeMockMask(DEFAULT_MOCK_MASK_PROFILE, 0, 0, 0, 1280, 720),
    };
    const runtime = createMockSegmentationRuntime(document);
    runtime.store.setState({ document });
    host.session.setState({ previewRuntime: runtime, open: false });
    const source = overlaySource();
    const color = () =>
      source
        .frame(topic, frame.logTimeNs)!
        .style.colors[0]!.map((channel) => Math.round(channel * 255));
    expect(color()).toEqual([130, 94, 49]);
    runtime.store.setState({
      document: {
        ...document,
        instances: document.instances.filter((item) => item.id !== "instance-2"),
      },
    });
    expect(color()).toEqual([237, 170, 89]);
    runtime.dispose();
  });

  it("binds masks to exact topic + log time, keeps geometry ids across style changes", async () => {
    const document = createSeedDocument();
    const frame = document.frames.find((item) => item.videoId === "video-side")!;
    const video = document.videos.find((item) => item.id === "video-side")!;
    const mask = synthesizeMockMask(DEFAULT_MOCK_MASK_PROFILE, 0, 0, 0, 1280, 720);
    document.annotations[frameInstanceKey(frame.id, "instance-side")] = {
      frameId: frame.id,
      instanceId: "instance-side",
      kind: "mask",
      mask,
    };
    const runtime = createMockSegmentationRuntime(document);
    runtime.store.setState({ document });
    host.session.setState({ previewRuntime: runtime, open: false });
    const source = overlaySource();
    const topic = video.topic!;
    const shown = source.frame(topic, frame.logTimeNs);
    expect(shown?.geometry).toMatchObject({
      width: 1280,
      height: 720,
      instanceIds: ["instance-side"],
      counts: [mask.counts],
    });
    expect(shown?.style.visible).toEqual([true]);
    // One nanosecond off is a different frame: nothing, never a neighbour.
    expect(source.frame(topic, (BigInt(frame.logTimeNs) + 1n).toString())).toBeUndefined();

    host.session.setState({ runtime, open: true });
    runtime.store.setState({ viewMode: "instance", focus: undefined });
    const hidden = source.frame(topic, frame.logTimeNs);
    expect(hidden?.geometry.id).toBe(shown?.geometry.id);
    expect(hidden?.style.visible).toEqual([false]);
    runtime.store.setState({ viewMode: "all", focus: { type: "instance", id: "instance-side" } });
    expect(source.frame(topic, frame.logTimeNs)?.style.selected).toEqual([true]);
    const activePanel = createMaskOverlayControls();
    const otherPanel = createMaskOverlayControls();
    activePanel.setState({ opacity: 0.2, peekOriginal: true });
    const active = source.frame(topic, frame.logTimeNs, activePanel.getState());
    const other = source.frame(topic, frame.logTimeNs, otherPanel.getState());
    expect(active?.style).toMatchObject({ opacity: 0.2, visible: [false] });
    expect(other?.style).toMatchObject({ opacity: 0.5, visible: [true] });
    expect(active?.geometry).toBe(other?.geometry);

    // Playback registers frames every frame: a new frame list must keep built planes (same id)...
    const id = source.frame(topic, frame.logTimeNs)!.geometry.id;
    const extra = { ...frame, id: "extra", logTimeNs: (BigInt(frame.logTimeNs) + 7n).toString() };
    runtime.store.setState({ document: { ...document, frames: [...document.frames, extra] } });
    expect(source.frame(topic, frame.logTimeNs)?.geometry.id).toBe(id);
    // ...while changed counts always get a new one, so a stale plane is never drawn.
    const moved = synthesizeMockMask(DEFAULT_MOCK_MASK_PROFILE, 0, 0, 5, 1280, 720);
    const key = frameInstanceKey(frame.id, "instance-side");
    const current = runtime.store.getState().document!;
    runtime.store.setState({
      document: {
        ...current,
        frames: [...current.frames],
        annotations: {
          ...current.annotations,
          [key]: { ...current.annotations[key]!, kind: "mask", mask: moved },
        },
      },
    });
    expect(moved.counts).not.toBe(mask.counts);
    expect(source.frame(topic, frame.logTimeNs)?.geometry.id).not.toBe(id);
    runtime.dispose();
  });

  it("finds frames registered after the first lookup (read-only preview lists them late)", () => {
    const document = createSeedDocument();
    const template = document.frames.find((item) => item.videoId === "video-side")!;
    const topic = document.videos.find((item) => item.id === "video-side")!.topic!;
    const runtime = createMockSegmentationRuntime(document);
    runtime.store.setState({ document });
    host.session.setState({ previewRuntime: runtime, open: false });
    const source = overlaySource();
    const at = (offset: bigint) => ({
      ...template,
      id: `late-${offset}`,
      logTimeNs: (BigInt(template.logTimeNs) + offset).toString(),
    });
    const withMask = (frame: ReturnType<typeof at>) => {
      const current = runtime.store.getState().document!;
      runtime.store.setState({
        document: {
          ...current,
          annotations: {
            ...current.annotations,
            [frameInstanceKey(frame.id, "instance-side")]: {
              frameId: frame.id,
              instanceId: "instance-side",
              kind: "mask",
              mask: synthesizeMockMask(DEFAULT_MOCK_MASK_PROFILE, 0, 0, 0, 1280, 720),
            },
          },
        },
      });
    };
    for (const offset of [11n, 22n]) {
      const frame = at(offset);
      expect(source.frame(topic, frame.logTimeNs)).toBeUndefined();
      // The runtime grows its frame list in place; the lookup must still see the new frame.
      runtime.registerSource({ videos: [], frames: [frame] });
      withMask(frame);
      expect(source.frame(topic, frame.logTimeNs)?.geometry.instanceIds).toEqual(["instance-side"]);
    }
    runtime.dispose();
  });

  it("prefetches a time window ahead, bounded by a minimum and maximum frame count", () => {
    const seed = createSeedDocument();
    const template = seed.frames.find((item) => item.videoId === "video-side")!;
    const topic = seed.videos.find((item) => item.id === "video-side")!.topic!;
    const base = 1_000_000_000_000n;
    const step = 33_333_333n;
    const frames = Array.from({ length: 40 }, (_, i) => ({
      ...template,
      id: `f${i}`,
      logTimeNs: (base + BigInt(i) * step).toString(),
    }));
    const annotations = { ...seed.annotations };
    for (const item of frames) {
      annotations[frameInstanceKey(item.id, "instance-side")] = {
        frameId: item.id,
        instanceId: "instance-side",
        kind: "mask",
        mask: synthesizeMockMask(DEFAULT_MOCK_MASK_PROFILE, 0, 0, 0, 1280, 720),
      };
    }
    const document = {
      ...seed,
      frames: [...seed.frames.filter((item) => item.videoId !== "video-side"), ...frames],
      annotations,
    };
    const runtime = createMockSegmentationRuntime(document);
    runtime.store.setState({ document });
    host.session.setState({ previewRuntime: runtime, open: false });
    const source = overlaySource();
    const at = frames[0]!.logTimeNs;
    const times = (horizonNs: bigint, minFrames = 8, maxFrames = 24) =>
      source.upcoming(topic, at, { minFrames, maxFrames, horizonNs }).map((item) => item.logTimeNs);
    // Rendering keeps up: the next few frames.
    expect(times(0n)).toEqual(frames.slice(1, 9).map((item) => item.logTimeNs));
    // Rendering skips frames: every frame within the horizon (0.3 s = 9 frames at 30 Hz).
    expect(times(300_000_000n)).toHaveLength(9);
    // Never more than the cap, whatever the horizon.
    expect(times(5_000_000_000n)).toHaveLength(24);
    // Between two registered frames, start at the next later one.
    expect(
      source
        .upcoming(topic, (BigInt(at) + 1n).toString(), {
          minFrames: 2,
          maxFrames: 2,
          horizonNs: 0n,
        })
        .map((item) => item.logTimeNs),
    ).toEqual([frames[1]!.logTimeNs, frames[2]!.logTimeNs]);
    runtime.dispose();
  });

  it("rebuilds only the frames a new document changed, and the same geometry as a fresh source", () => {
    const seed = createSeedDocument();
    const template = seed.frames.find((item) => item.videoId === "video-side")!;
    const topic = seed.videos.find((item) => item.id === "video-side")!.topic!;
    const frames = Array.from({ length: 30 }, (_, i) => ({
      ...template,
      id: `f${i}`,
      logTimeNs: (1_000_000_000_000n + BigInt(i) * 33_333_333n).toString(),
    }));
    const maskAt = (shift: number) => ({
      kind: "mask" as const,
      mask: synthesizeMockMask(DEFAULT_MOCK_MASK_PROFILE, 0, 0, shift, 1280, 720),
    });
    const annotations = { ...seed.annotations };
    for (const item of frames) {
      annotations[frameInstanceKey(item.id, "instance-side")] = {
        frameId: item.id,
        instanceId: "instance-side",
        ...maskAt(0),
      };
    }
    const document = {
      ...seed,
      frames: [...seed.frames.filter((item) => item.videoId !== "video-side"), ...frames],
      annotations,
    };
    const runtime = createMockSegmentationRuntime(document);
    runtime.store.setState({ document });
    host.session.setState({ previewRuntime: runtime, open: false });
    const source = createMaskOverlaySource({ session: host.session });
    const range = { minFrames: 24, maxFrames: 24, horizonNs: 0n };
    const at = frames[0]!.logTimeNs;
    const before = source.upcoming(topic, at, range);
    expect(before).toHaveLength(24);
    const built = source.stats.framesBuilt;

    // A propagated result: one new observation on one frame, a new document.
    const changed = frameInstanceKey("f5", "instance-side");
    const replace = (key: string, value: (typeof annotations)[string] | undefined) => {
      const current = runtime.store.getState().document!;
      const next = { ...current.annotations };
      if (value) {
        next[key] = value;
      } else {
        delete next[key];
      }
      runtime.store.setState({ document: { ...current, annotations: next } });
    };
    replace(changed, { frameId: "f5", instanceId: "instance-side", ...maskAt(5) });
    const after = source.upcoming(topic, at, range);
    expect(source.stats.framesBuilt).toBe(built + 1);
    after.forEach((geometry, slot) => {
      if (geometry.logTimeNs === frames[5]!.logTimeNs) {
        expect(geometry.id).not.toBe(before[slot]!.id);
      } else {
        expect(geometry).toBe(before[slot]);
      }
    });

    // A cleared observation drops that frame's geometry.
    replace(frameInstanceKey("f6", "instance-side"), undefined);
    const cleared = source.upcoming(topic, at, range);
    expect(source.stats.framesBuilt).toBe(built + 2);
    expect(cleared.map((item) => item.logTimeNs)).not.toContain(frames[6]!.logTimeNs);

    // A new instance changes the keys of every frame: all are rebuilt.
    const current = runtime.store.getState().document!;
    runtime.store.setState({
      document: {
        ...current,
        instances: [...current.instances, { id: "added", classId: "class-1", name: "added" }],
      },
    });
    source.upcoming(topic, at, range);
    expect(source.stats.framesBuilt).toBe(built + 2 + 24);

    // Whatever was reused equals what a source that never saw the older documents builds.
    const strip = ({ id: _id, ...rest }: (typeof before)[number]) => rest;
    const fresh = createMaskOverlaySource({ session: host.session });
    expect(source.upcoming(topic, at, range).map(strip)).toEqual(
      fresh.upcoming(topic, at, range).map(strip),
    );
    runtime.dispose();
  });

  it("keeps built geometry when the next window's frames are registered", () => {
    const seed = createSeedDocument();
    const template = seed.frames.find((item) => item.videoId === "video-side")!;
    const topic = seed.videos.find((item) => item.id === "video-side")!.topic!;
    const frameAt = (i: number) => ({
      ...template,
      id: `w${i}`,
      index: i,
      timestampSec: i / 1000,
      logTimeNs: (BigInt(template.logTimeNs) + BigInt(i) * 33_333_333n).toString(),
    });
    const frames = Array.from({ length: 30 }, (_, i) => frameAt(i));
    const annotations = { ...seed.annotations };
    for (const item of frames) {
      annotations[frameInstanceKey(item.id, "instance-side")] = {
        frameId: item.id,
        instanceId: "instance-side",
        kind: "mask",
        mask: synthesizeMockMask(DEFAULT_MOCK_MASK_PROFILE, 0, 0, 0, 1280, 720),
      };
    }
    const document = {
      ...seed,
      frames: [...seed.frames.filter((item) => item.videoId !== "video-side"), ...frames],
      annotations,
    };
    const runtime = createMockSegmentationRuntime(document);
    runtime.store.setState({ document });
    host.session.setState({ previewRuntime: runtime, open: false });
    const source = overlaySource();
    const range = { minFrames: 24, maxFrames: 24, horizonNs: 0n };
    expect(source.upcoming(topic, frames[0]!.logTimeNs, range)).toHaveLength(24);
    const built = source.stats.framesBuilt;
    // Playback lists the next window: a new frame table, the same observations.
    runtime.registerSource({
      videos: [],
      frames: Array.from({ length: 30 }, (_, i) => frameAt(30 + i)),
    });
    expect(source.upcoming(topic, frames[0]!.logTimeNs, range)).toHaveLength(24);
    expect(source.stats.framesBuilt).toBe(built);
    expect(source.frame(topic, frameAt(31).logTimeNs)).toBeUndefined();
    runtime.dispose();
  });

  it("answers a whole-topic scan again without visiting frames while other topics change", () => {
    const seed = createSeedDocument();
    const side = seed.videos.find((item) => item.id === "video-side")!;
    const other = seed.videos.find((item) => item.id !== "video-side" && item.topic != undefined)!;
    const sideFrames = seed.frames.filter((item) => item.videoId === side.id);
    const otherFrame = seed.frames.find((item) => item.videoId === other.id)!;
    const runtime = createMockSegmentationRuntime(seed);
    runtime.store.setState({ document: seed });
    host.session.setState({ previewRuntime: runtime, open: false });
    const source = createMaskOverlaySource({ session: host.session });
    const everything = { minFrames: 1_000_000, maxFrames: 1_000_000, horizonNs: 0n };
    const first = source.upcoming(side.topic!, "-1", everything);
    const built = source.stats.framesBuilt;
    expect(built).toBeGreaterThan(0);
    const write = (frameId: string) => {
      const current = runtime.store.getState().document!;
      runtime.store.setState({
        document: applySegmentationPatch(current, {
          annotations: {
            [frameInstanceKey(frameId, "instance-side")]: {
              frameId,
              instanceId: "instance-side",
              kind: "mask",
              mask: synthesizeMockMask(DEFAULT_MOCK_MASK_PROFILE, 0, 0, 3, 1280, 720),
            },
          },
        }),
      });
    };
    // A result on another camera: the side camera's answer stands, nothing is rebuilt.
    write(otherFrame.id);
    expect(source.upcoming(side.topic!, "-1", everything)).toBe(first);
    expect(source.stats.framesBuilt).toBe(built);
    // A result on this camera rebuilds that one frame only.
    write(sideFrames[1]!.id);
    const next = source.upcoming(side.topic!, "-1", everything);
    expect(source.stats.framesBuilt).toBe(built + 1);
    expect(next.map((item) => item.logTimeNs)).toContain(sideFrames[1]!.logTimeNs);
    runtime.dispose();
  });

  it("preserves geometry id when a frame is evicted and later reloaded with identical masks", () => {
    const seed = createSeedDocument();
    const side = seed.videos.find((item) => item.id === "video-side")!;
    const frame = seed.frames.find((item) => item.videoId === side.id)!;
    const key = frameInstanceKey(frame.id, "instance-side");
    const observation = {
      frameId: frame.id,
      instanceId: "instance-side",
      kind: "mask" as const,
      mask: synthesizeMockMask(DEFAULT_MOCK_MASK_PROFILE, 0, 0, 3, 1280, 720),
    };
    const withMask = applySegmentationPatch(seed, { annotations: { [key]: observation } });
    const withoutMask = applySegmentationPatch(withMask, { annotations: { [key]: undefined } });
    const reloaded = applySegmentationPatch(withoutMask, { annotations: { [key]: observation } });
    const runtime = createMockSegmentationRuntime(seed);
    runtime.store.setState({ document: withMask });
    host.session.setState({ previewRuntime: runtime, open: false });
    const source = createMaskOverlaySource({ session: host.session });

    const before = source.frame(side.topic!, frame.logTimeNs);
    expect(before).toBeDefined();
    runtime.store.setState({ document: withoutMask });
    expect(source.frame(side.topic!, frame.logTimeNs)).toBeUndefined();
    runtime.store.setState({ document: reloaded });
    const after = source.frame(side.topic!, frame.logTimeNs);
    expect(after?.geometry.id).toBe(before!.geometry.id);
    runtime.dispose();
  });
});

describe("installed mask overlay source", () => {
  it("is published on the host's overlay, per host, and withdrawn on dispose", () => {
    const first = createSegmentationHost();
    const second = createSegmentationHost();
    expect(first.maskOverlay.get()).toBeDefined();
    expect(second.maskOverlay.get()).toBeDefined();
    expect(first.maskOverlay.get()).not.toBe(second.maskOverlay.get());
    const changed = jest.fn();
    first.maskOverlay.subscribe(changed);
    first.session.setState({ open: true });
    expect(changed).toHaveBeenCalled();
    first.dispose();
    expect(first.maskOverlay.get()).toBeUndefined();
    expect(second.maskOverlay.get()).toBeDefined();
    second.dispose();
  });

  it("expects masks on a camera once the service has seen masks there, and says so", () => {
    const session = createSegmentationSession();
    const overlay = createSegmentationMaskOverlay();
    const uninstall = installMaskOverlaySource({ session, overlay });
    const annotated = new Set<string>();
    const timelineListeners = new Set<() => void>();
    const runtime = createMockSegmentationRuntime(createSeedDocument(), undefined, (service) => {
      Object.assign(service, {
        expectsMasks: (topic: string) => annotated.has(topic),
        subscribeTimeline: (listener: () => void) => {
          timelineListeners.add(listener);
          return () => {
            timelineListeners.delete(listener);
          };
        },
      });
    });
    // The runtime itself follows the service's timeline notifications too.
    const runtimeListeners = timelineListeners.size;
    session.setState({ previewRuntime: runtime, open: false });
    expect(timelineListeners.size).toBe(runtimeListeners + 1);
    const source = overlay.get()!;
    expect(source.expects?.("/cam/front")).toBe(false);
    const changed = jest.fn();
    overlay.subscribe(changed);
    annotated.add("/cam/front");
    for (const listener of timelineListeners) {
      listener();
    }
    // Panels re-read the overlay and see the camera now expects masks.
    expect(changed).toHaveBeenCalled();
    expect(source.expects?.("/cam/front")).toBe(true);
    expect(source.expects?.("/cam/side")).toBe(false);
    uninstall();
    expect(timelineListeners.size).toBe(runtimeListeners);
    runtime.dispose();
  });

  it("stops watching the session once uninstalled", () => {
    const session = createSegmentationSession();
    const overlay = createSegmentationMaskOverlay();
    const uninstall = installMaskOverlaySource({ session, overlay });
    const changed = jest.fn();
    overlay.subscribe(changed);
    uninstall();
    changed.mockClear();
    session.setState({ open: true });
    expect(changed).not.toHaveBeenCalled();
  });
});
