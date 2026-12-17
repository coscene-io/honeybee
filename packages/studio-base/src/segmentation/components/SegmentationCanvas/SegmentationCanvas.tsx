// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Stack } from "@mui/material";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { useWorkspaceActions } from "@foxglove/studio-base/context/Workspace/useWorkspaceActions";

import { CanvasContextMenu } from "./CanvasContextMenu";
import { CanvasToolsPanel } from "./CanvasToolsPanel";
import { CanvasViewport } from "./CanvasViewport";
import { MaskConversionDialog } from "./MaskConversionDialog";
import { createCanvasDeriver } from "./canvasDerive";
import { useCanvasState } from "./canvasState";
import type { SegmentationCanvasProps } from "./canvasTypes";
import { useCanvasUi } from "./canvasUi";
import type { CanvasContext } from "./canvasUi";
import { useCanvasActions } from "./useCanvasActions";
import { useCanvasEffects } from "./useCanvasEffects";
import { useSegmentationHost, useSegmentationSession } from "../../segmentationHostContext";
import { segmentationViewportProps } from "../../segmentationInput";

const useStyles = makeStyles()(() => ({
  root: {
    height: "100%",
    minHeight: 0,
    minWidth: 0,
    outline: "none",
    overflow: "hidden",
    position: "relative",
    "& circle:focus": { outline: "none" },
  },
}));

/**
 * The annotation overlay of an image: polygons and their handles, the brush, quick annotation, the
 * view tools and the context menu. State lives in `canvas/canvasUi`, what follows from it in
 * `canvas/canvasDerive`, the handlers in the other `canvas/` modules.
 */
export function SegmentationCanvas(props: SegmentationCanvasProps): React.JSX.Element {
  const { store, disabled = false, active = true } = props;
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const state = useCanvasState(store);
  const ui = useCanvasUi(props.viewportRef);
  const host = useSegmentationHost();
  const openShortcuts = useWorkspaceActions().dialogActions.keyboardShortcuts.open;
  const strokeFrameId = useSegmentationSession((session) => session.strokeFrameId);
  const [derive] = useState(createCanvasDeriver);
  const d = derive({
    state,
    shownFrameId: props.frameId,
    imageUrl: props.imageUrl,
    decodedFrame: props.decodedFrame,
    disabled,
    panTool: ui.panTool,
    selectedVertices: ui.selectedVertices,
    strokeFrameId,
  });
  const c: CanvasContext = {
    store,
    host,
    openShortcuts,
    props: { ...props, disabled, active },
    state,
    ui,
    d,
    t,
  };
  useCanvasEffects(c);
  const actions = useCanvasActions(c);
  const menuTarget = ui.contextMenu?.target;
  const atFit = ui.zoom === 1 && ui.pan.x === 0 && ui.pan.y === 0;
  // Over the Image panel the camera is the panel's: its zoom and pan never reach ui.zoom / ui.pan.
  const nativeView = props.decodedFrame?.viewControls;
  const viewModified = nativeView ? nativeView.hasModifiedView() : !atFit;
  // navigationLocked is disabled || propagating: without `disabled`, propagation holds the view.
  const navigationLockReason = !d.navigationLocked
    ? undefined
    : disabled
      ? t("resetViewLockedLoading")
      : t("resetViewLockedPropagating");
  return (
    <Stack
      ref={ui.root}
      tabIndex={-1}
      aria-label={t("canvasLabel")}
      {...segmentationViewportProps}
      className={classes.root}
      onKeyDown={actions.keyDown}
      onKeyUp={actions.keyUp}
    >
      <CanvasToolsPanel
        open={ui.toolsOpen}
        atFit={atFit}
        screenScale={ui.screenScale}
        width={ui.size.width}
        height={ui.size.height}
        navigationLocked={d.navigationLocked}
        navigationLockReason={navigationLockReason}
        viewModified={viewModified}
        hasFocus={state.focus != undefined}
        panTool={ui.panTool}
        opacity={ui.opacity}
        actions={actions}
      />
      <CanvasViewport c={c} actions={actions} />
      <MaskConversionDialog
        conversion={ui.conversion}
        onClose={actions.closeConversion}
        onConfirm={actions.confirmConversion}
      />
      <CanvasContextMenu
        menu={ui.contextMenu}
        canDeleteVertex={
          !d.locked &&
          state.editing &&
          d.drawing == undefined &&
          (menuTarget?.points.length ?? 0) > 3
        }
        drawing={d.drawing != undefined}
        quickMode={d.quickMode}
        finishDisabled={
          d.locked || (d.quickMode ? !ui.quickResult || ui.quickBusy : ui.draft.length < 3)
        }
        hasFocus={state.focus != undefined}
        actions={actions}
      />
    </Stack>
  );
}
