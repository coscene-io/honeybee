// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { toNanoSec, type Time } from "@foxglove/rostime";
import type {
  SegmentationMaskGeometry,
  SegmentationMaskOverlay,
  SegmentationMaskStyle,
} from "@foxglove/studio-base/segmentation/imageSource";
import type { MaskPlanes } from "@foxglove/studio-base/segmentation/maskOverlay/maskPlanes";
import type { SharedMaskPlanes } from "@foxglove/studio-base/segmentation/maskOverlay/sharedMaskPlanes";

import { FastImageMaskSampler, type FastImageMaskSource } from "./FastImageMaskSampler";

const EXACT: Time = { sec: 100, nsec: 500 };

const geometry: SegmentationMaskGeometry = {
  id: 7,
  topic: "/camera",
  logTimeNs: toNanoSec(EXACT).toString(),
  width: 8,
  height: 4,
  instanceIds: ["a"],
  counts: ["unused"],
};

const style: SegmentationMaskStyle = {
  colors: [[0.2, 0.4, 0.6]],
  visible: [true, false],
  selected: [false, true],
  opacity: 0.35,
};

const planes: MaskPlanes = {
  width: 8,
  height: 4,
  slots: 2,
  format: "R8UI",
  planes: [new Uint8Array(32)],
  areas: [1, 0],
  buildMs: 1,
};

type Cache = {
  addConsumer: jest.Mock;
  updateConsumer: jest.Mock;
  onReady: jest.Mock;
  get: jest.Mock;
  error: jest.Mock;
  request: jest.Mock;
  framesAhead: jest.Mock;
  remove: jest.Mock;
};

function harness(options: {
  expects?: boolean;
  frames?: ReadonlyMap<string, SegmentationMaskGeometry>;
  built?: MaskPlanes;
  limit?: number;
  upcoming?: SegmentationMaskGeometry[];
}): {
  sampler: FastImageMaskSampler;
  frame: jest.Mock;
  cache: Cache;
  onChange: jest.Mock;
  overlayUnsub: jest.Mock;
  fireOverlay: () => void;
} {
  const frame = jest.fn(
    (_topic: string, logTimeNs: string, _controls?: { opacity: number; peekOriginal: boolean }) => {
      const hit = options.frames?.get(logTimeNs);
      return hit ? { geometry: hit, style } : undefined;
    },
  );
  const remove = jest.fn();
  const cache: Cache = {
    addConsumer: jest.fn(() => remove),
    updateConsumer: jest.fn(),
    onReady: jest.fn(() => () => {}),
    get: jest.fn(() => options.built),
    error: jest.fn(() => undefined),
    request: jest.fn(),
    framesAhead: jest.fn(() => options.upcoming?.length ?? 0),
    remove,
  };
  let overlayListener: (() => void) | undefined;
  const overlayUnsub = jest.fn();
  const overlay: SegmentationMaskOverlay = {
    get: () => ({
      expects: () => options.expects === true,
      frame,
      upcoming: () => options.upcoming ?? [],
    }),
    set: () => {},
    invalidate: () => {},
    subscribe: (listener) => {
      overlayListener = listener;
      return overlayUnsub;
    },
  };
  const source: FastImageMaskSource = {
    topic: () => "/camera",
    overlay,
    controls: {
      getState: () => ({ opacity: 0.2, peekOriginal: true }),
      subscribe: () => () => {},
      setState: () => {},
    } as unknown as FastImageMaskSource["controls"],
    planes: { get: () => cache } as unknown as SharedMaskPlanes,
    maxTextureSize: () => options.limit ?? Number.POSITIVE_INFINITY,
  };
  const onChange = jest.fn();
  const sampler = new FastImageMaskSampler(source, onChange);
  return {
    sampler,
    frame,
    cache,
    onChange,
    overlayUnsub,
    fireOverlay: () => overlayListener?.(),
  };
}

describe("FastImageMaskSampler", () => {
  const frames = new Map<string, SegmentationMaskGeometry>([[geometry.logTimeNs, geometry]]);

  it("resolves only the exact receive time and passes the panel controls", () => {
    const { sampler, frame, cache } = harness({ expects: true, frames, built: planes });
    const draw = sampler.resolve(EXACT);
    expect(frame).toHaveBeenCalledWith("/camera", geometry.logTimeNs, {
      opacity: 0.2,
      peekOriginal: true,
    });
    expect(draw).toEqual(
      expect.objectContaining({
        geometryId: 7,
        width: 8,
        height: 4,
        format: "R8UI",
        visLo: 1,
        selLo: 2,
        selHi: 0,
        opacity: 0.35,
      }),
    );
    expect(draw?.colors[0]).toBeCloseTo(0.2);
    expect(draw?.colors[1]).toBeCloseTo(0.4);
    expect(draw?.colors[2]).toBeCloseTo(0.6);
    expect(cache.updateConsumer).toHaveBeenCalledWith(sampler, { active: true, displayed: 7 });

    frame.mockClear();
    cache.get.mockClear();
    expect(sampler.resolve({ sec: 100, nsec: 501 })).toBeUndefined();
    expect(frame).toHaveBeenCalledWith("/camera", toNanoSec({ sec: 100, nsec: 501 }).toString(), {
      opacity: 0.2,
      peekOriginal: true,
    });
    expect(frame).not.toHaveBeenCalledWith("/camera", geometry.logTimeNs, expect.anything());
    expect(cache.get).not.toHaveBeenCalled();
    sampler.dispose();
  });

  it("draws nothing when the planes are not ready or the mask exceeds the texture limit", () => {
    const missing = harness({ expects: true, frames, built: undefined });
    expect(missing.sampler.resolve(EXACT)).toBeUndefined();
    expect(missing.cache.get).toHaveBeenCalledWith(geometry);
    missing.sampler.dispose();

    const huge = harness({ expects: true, frames, built: planes, limit: 4 });
    expect(huge.sampler.resolve(EXACT)).toBeUndefined();
    expect(huge.cache.get).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("exceeds MAX_TEXTURE_SIZE 4"),
    );
    (console.warn as jest.Mock).mockClear();
    huge.sampler.dispose();
  });

  it("wants the compositor only when this camera expects or already has a mask", () => {
    const expecting = harness({ expects: true });
    expect(expecting.sampler.wantsCompositor()).toBe(true);
    expecting.sampler.dispose();

    const loaded = harness({ frames: new Map([["0", geometry]]) });
    expect(loaded.sampler.wantsCompositor()).toBe(true);
    loaded.sampler.dispose();

    const ahead = harness({ upcoming: [geometry] });
    expect(ahead.sampler.wantsCompositor()).toBe(true);
    ahead.sampler.dispose();

    const empty = harness({});
    expect(empty.sampler.wantsCompositor()).toBe(false);
    empty.sampler.dispose();
  });

  it("releases the cache consumer and ignores later updates", () => {
    const { sampler, cache, onChange, overlayUnsub, fireOverlay } = harness({
      expects: true,
      frames,
      built: planes,
    });
    sampler.dispose();
    expect(overlayUnsub).toHaveBeenCalledTimes(1);
    expect(cache.remove).toHaveBeenCalledTimes(1);
    expect(cache.updateConsumer).toHaveBeenCalledWith(sampler, { active: false });
    onChange.mockClear();
    fireOverlay();
    expect(onChange).not.toHaveBeenCalled();
  });
});
