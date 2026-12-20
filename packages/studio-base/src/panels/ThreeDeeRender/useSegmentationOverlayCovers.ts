// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useCallback, useSyncExternalStore } from "react";

import type { SegmentationPanelBridge } from "@foxglove/studio-base/segmentation/imageSource";

const unsubscribeNothing = () => {};

/**
 * Renderer side: true while the annotation overlay covers this panel. The panel then leaves its
 * own floating view buttons out; they would sit under the overlay, visible but unclickable. Lives
 * with the panels and imports only the bridge's types, so they do not load the editor.
 */
export function useSegmentationOverlayCovers(bridge: SegmentationPanelBridge | undefined): boolean {
  const subscribe = useCallback(
    (listener: () => void) => bridge?.subscribeOverlayCovers(listener) ?? unsubscribeNothing,
    [bridge],
  );
  return useSyncExternalStore(subscribe, () => bridge?.overlayCovers() ?? false);
}
