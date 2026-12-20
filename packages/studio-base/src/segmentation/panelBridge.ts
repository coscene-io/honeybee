// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { SegmentationPanelBridge, SegmentationRendererSources } from "./imageSource";
import { SegmentationMaskLayer } from "./maskOverlay/SegmentationMaskLayer";
import { cachedNativeImageView } from "./nativeImageTransform";

/**
 * A bridge for one Image panel (see `SegmentationPanelBridge`). It carries the mask layer and the
 * image projection the renderer runs for the editor, so the Image panel's own code imports none
 * of them.
 */
export function createSegmentationPanelBridge(
  shared: Pick<SegmentationPanelBridge, "maskOverlay" | "maskOverlayControls" | "maskPlanes">,
): SegmentationPanelBridge {
  let current: SegmentationRendererSources | undefined;
  const frameListeners = new Set<() => void>();
  // Overlays covering the panel now; a remount may cover before the previous one uncovers.
  let covering = 0;
  const coverListeners = new Set<() => void>();
  const coverChanged = () => {
    for (const listener of [...coverListeners]) {
      listener();
    }
  };
  return {
    ...shared,
    createMaskLayer: ({ maxTextureSize, onChange, subscribeContextRestored }) =>
      new SegmentationMaskLayer(shared, maxTextureSize, onChange, subscribeContextRestored),
    nativeImageView: cachedNativeImageView,
    publish(sources) {
      current = sources;
      return () => {
        if (current === sources) {
          current = undefined;
        }
      };
    },
    sources: () => current,
    subscribeFrames(listener) {
      frameListeners.add(listener);
      return () => {
        frameListeners.delete(listener);
      };
    },
    notifyFrame() {
      // A listener may subscribe again while it runs; it then waits for the next frame.
      for (const listener of [...frameListeners]) {
        listener();
      }
    },
    coverPanel() {
      covering++;
      if (covering === 1) {
        coverChanged();
      }
      let covered = true;
      return () => {
        if (!covered) {
          return;
        }
        covered = false;
        covering--;
        if (covering === 0) {
          coverChanged();
        }
      };
    },
    overlayCovers: () => covering > 0,
    subscribeOverlayCovers(listener) {
      coverListeners.add(listener);
      return () => {
        coverListeners.delete(listener);
      };
    },
  };
}
