// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useEffect } from "react";
import { makeStyles } from "tss-react/mui";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import { PANEL_TOOLBAR_MIN_HEIGHT } from "@foxglove/studio-base/components/PanelToolbar";

import { SegmentationWorkbench } from "./SegmentationWorkbench";
import type { MaskOverlayControls } from "../imageSource";
import type { DecodedSegmentationFrame, SegmentationRuntime } from "../runtime";
import { useSegmentationHost } from "../segmentationHostContext";

const useStyles = makeStyles()({
  // Over the Image panel, below its toolbar.
  overlay: { position: "absolute", inset: `${PANEL_TOOLBAR_MIN_HEIGHT}px 0 0`, zIndex: 5 },
});

function ActiveWorkbench({
  runtime,
  imageUrl,
  sourceReady,
  panelId,
  decodedFrame,
  frameId,
  focused,
  onClaimFocus,
  maskOverlayControls,
  coverPanel,
}: {
  runtime: SegmentationRuntime;
  imageUrl?: string;
  sourceReady: boolean;
  panelId: string;
  decodedFrame?: DecodedSegmentationFrame;
  frameId?: string;
  focused: boolean;
  onClaimFocus: () => void;
  maskOverlayControls?: MaskOverlayControls;
  coverPanel?: () => () => void;
}): React.JSX.Element {
  const { classes } = useStyles();
  // Mounted means laid over the panel: the panel leaves out the view buttons drawn here instead.
  useEffect(() => coverPanel?.(), [coverPanel]);
  const loading = useStore(runtime.store, (state) => state.loading);
  const document = useStore(runtime.store, (state) => state.document);
  const frame = document?.frames.find((item) => item.id === frameId);
  const topic = document?.videos.find((item) => item.id === frame?.videoId)?.topic;
  return (
    <div
      className={classes.overlay}
      data-testid="segmentation-native-overlay"
      data-panel-id={panelId}
      data-log-time-ns={frame?.logTimeNs}
      data-topic={topic}
      data-source-ready={sourceReady && !loading}
    >
      <SegmentationWorkbench
        runtime={runtime}
        imageUrl={sourceReady ? imageUrl : undefined}
        sourceReady={sourceReady && !loading}
        decodedFrame={decodedFrame}
        frameId={frameId}
        focused={focused}
        onClaimFocus={onClaimFocus}
        maskOverlayControls={maskOverlayControls}
      />
    </div>
  );
}

/** Lives inside the existing Image Panel, so the panel's own maximize and real timeline stay authoritative. */
export function SegmentationPanelOverlay({
  panelId,
  maskOverlayControls,
  coverPanel,
}: {
  panelId: string;
  maskOverlayControls?: MaskOverlayControls;
  /** The panel bridge's `coverPanel`, held while this overlay is mounted. */
  coverPanel?: () => () => void;
}): React.JSX.Element | undefined {
  // Only the fields read here: a whole-store subscription re-rendered every panel's workspace for
  // any panel's surface change.
  const host = useSegmentationHost();
  const session = useStore(
    host.session,
    useShallow((state) => ({
      open: state.open,
      runtime: state.runtime,
      surface: state.surfaces[panelId],
      focused: state.panelId === panelId,
    })),
  );
  const { surface, focused } = session;
  if (!session.open || !session.runtime || surface?.imageUrl == undefined) {
    return undefined;
  }
  return (
    <ActiveWorkbench
      runtime={session.runtime}
      imageUrl={surface.imageUrl}
      sourceReady={surface.sourceReady}
      panelId={panelId}
      decodedFrame={surface.decodedFrame}
      frameId={surface.frameId}
      focused={focused}
      maskOverlayControls={maskOverlayControls}
      coverPanel={coverPanel}
      onClaimFocus={() => {
        const live = host.session.getState();
        const ready = live.surfaces[panelId]?.sourceReady ?? false;
        if (live.panelId !== panelId || live.sourceReady !== ready) {
          host.session.setState({ panelId, sourceReady: ready });
        }
      }}
    />
  );
}
