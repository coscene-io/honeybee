// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type {
  SegmentationPanelBridge,
  SegmentationRendererSources,
} from "@foxglove/studio-base/segmentation/imageSource";

/**
 * The bridge for a renderer that has just replaced another and has not drawn a picture yet. Until
 * it does, it keeps what it publishes and the frames it draws to itself, so the editor never reads
 * an empty renderer. On its first picture it publishes its sources, calls `onReady` once (the
 * panel then removes the picture it kept from the renderer before), and from then on behaves as
 * `bridge`.
 */
export function createStagedSegmentationBridge(
  bridge: SegmentationPanelBridge,
  onReady: () => void,
): SegmentationPanelBridge & { ready: () => boolean } {
  let ready = false;
  /** The latest sources this renderer offered, and how to withdraw them once published. */
  let offered: { sources: SegmentationRendererSources; withdraw?: () => void } | undefined;
  const forward = (entry: { sources: SegmentationRendererSources; withdraw?: () => void }) => {
    entry.withdraw = bridge.publish(entry.sources);
  };
  return {
    ...bridge,
    ready: () => ready,
    publish(sources) {
      const entry: { sources: SegmentationRendererSources; withdraw?: () => void } = { sources };
      offered = entry;
      if (ready) {
        forward(entry);
      }
      return () => {
        entry.withdraw?.();
        entry.withdraw = undefined;
        if (offered === entry) {
          offered = undefined;
        }
      };
    },
    notifyFrame() {
      if (!ready) {
        // A frame without a picture (still waiting for an image) does not make it ready.
        if (offered?.sources.imageMetadata() == undefined) {
          return;
        }
        ready = true;
        forward(offered);
        onReady();
      } else if (offered != undefined && bridge.sources() == undefined) {
        // The renderer it replaced withdrew its sources after these were published; that
        // withdrawal took these too. Offer them again.
        forward(offered);
      }
      bridge.notifyFrame();
    },
  };
}
