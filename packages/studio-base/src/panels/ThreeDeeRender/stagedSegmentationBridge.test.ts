// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type {
  SegmentationImageMetadata,
  SegmentationPanelBridge,
  SegmentationRendererSources,
} from "@foxglove/studio-base/segmentation/imageSource";

import { createStagedSegmentationBridge } from "./stagedSegmentationBridge";

function fakeBridge() {
  let current: SegmentationRendererSources | undefined;
  const notified = jest.fn();
  const bridge = {
    publish: (sources: SegmentationRendererSources) => {
      current = sources;
      return () => {
        if (current === sources) {
          current = undefined;
        }
      };
    },
    sources: () => current,
    notifyFrame: notified,
  } as unknown as SegmentationPanelBridge;
  return { bridge, notified };
}

function sources(shown: () => boolean): SegmentationRendererSources {
  return {
    imageMetadata: () => (shown() ? ({} as SegmentationImageMetadata) : undefined),
  } as unknown as SegmentationRendererSources;
}

describe("createStagedSegmentationBridge", () => {
  it("keeps the renderer on screen in charge until the staged one draws a picture", () => {
    const { bridge, notified } = fakeBridge();
    const onScreen = sources(() => true);
    bridge.publish(onScreen);
    const onReady = jest.fn();
    const staged = createStagedSegmentationBridge(bridge, onReady);
    let picture = false;
    const mine = sources(() => picture);
    staged.publish(mine);

    // Frames without a picture: still waiting for its first image.
    staged.notifyFrame();
    staged.notifyFrame();
    expect(onReady).not.toHaveBeenCalled();
    expect(staged.ready()).toBe(false);
    expect(bridge.sources()).toBe(onScreen);
    expect(notified).not.toHaveBeenCalled();

    picture = true;
    staged.notifyFrame();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(staged.ready()).toBe(true);
    expect(bridge.sources()).toBe(mine);
    expect(notified).toHaveBeenCalledTimes(1);

    staged.notifyFrame();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(notified).toHaveBeenCalledTimes(2);
  });

  it("offers its sources again when the renderer it replaced withdraws them on unmount", () => {
    const { bridge } = fakeBridge();
    const staged = createStagedSegmentationBridge(bridge, () => {});
    const mine = sources(() => true);
    staged.publish(mine);
    staged.notifyFrame();
    expect(bridge.sources()).toBe(mine);
    // The fast renderer published once more before it unmounted, then withdrew.
    const withdraw = bridge.publish(sources(() => true));
    withdraw();
    expect(bridge.sources()).toBeUndefined();
    staged.notifyFrame();
    expect(bridge.sources()).toBe(mine);
  });

  it("withdraws only what it published", () => {
    const { bridge } = fakeBridge();
    const onScreen = sources(() => true);
    bridge.publish(onScreen);
    const staged = createStagedSegmentationBridge(bridge, () => {});
    const withdraw = staged.publish(sources(() => false));
    withdraw();
    expect(bridge.sources()).toBe(onScreen);

    const mine = sources(() => true);
    const withdrawMine = staged.publish(mine);
    staged.notifyFrame();
    expect(bridge.sources()).toBe(mine);
    withdrawMine();
    expect(bridge.sources()).toBeUndefined();
    // Nothing offered: a later frame publishes nothing.
    staged.notifyFrame();
    expect(bridge.sources()).toBeUndefined();
  });
});
