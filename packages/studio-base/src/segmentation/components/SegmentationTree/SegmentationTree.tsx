// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Alert, Box, Stack, Typography } from "@mui/material";
import { useState, useSyncExternalStore } from "react";
import { makeStyles } from "tss-react/mui";
import type { StoreApi } from "zustand";

import { useStableCallback } from "@foxglove/studio-base/hooks/useStableCallback";

import { ClassCreationRow } from "./ClassCreationRow";
import { DeleteFramesDialog } from "./DeleteFramesDialog";
import { TreeContextMenu } from "./TreeContextMenu";
import { TreeDialogView } from "./TreeDialogView";
import { TreeList } from "./TreeList";
import { TreeToolbar } from "./TreeToolbar";
import { flatTreeRows } from "./flatTreeRows";
import { confirmDialog } from "./treeCommands";
import { contextMenuAvailability, toolbarActionAvailability } from "./treeLogic";
import { isPinned } from "./treePins";
import { forwardCanvasShortcut } from "./treeShortcuts";
import { useMenuActions, useRowActions, useToolbarActions } from "./useTreeActions";
import { useClassCreation, useTreeDialog, useTreeDrag } from "./useTreeDialog";
import { useInteractionReset, useStripPreload } from "./useTreeIndex";
import { useTreeShell } from "./useTreeShell";
import type { LiveSegmentationService } from "../../liveService";
import type { SegmentationStore } from "../../types";

const useStyles = makeStyles()((theme) => ({
  root: {
    height: "100%",
    minWidth: 250,
    overflow: "hidden",
    padding: theme.spacing(1),
    display: "flex",
    flexDirection: "column",
    gap: theme.spacing(0.5),
  },
  tree: { display: "flex", flexDirection: "column", overflow: "hidden", flex: 1, minHeight: 80 },
}));

export type SegmentationTreeProps = {
  store: StoreApi<SegmentationStore>;
  /** Turns the whole tree off, navigation included. */
  disabled?: boolean;
  /**
   * Holds back frame-dependent edits (drawing, canvas editing, current-frame geometry changes)
   * while the edited camera is waiting for its image. Navigation, exiting edit mode, and
   * record-wide metadata actions (focus, rename, move class, delete all frames) stay available.
   */
  editLocked?: boolean;
  onPointerActivate?: () => void;
  /** Source of the record-wide annotation timeline, when the backend has one. */
  timelineSource?: TimelineSource;
};

export type TimelineSource = Pick<LiveSegmentationService, "recordTimeline" | "subscribeTimeline"> &
  Partial<Pick<LiveSegmentationService, "timelineStateFor">>;

const noTimeline = () => undefined;
const noTimelineSubscription = () => () => {};

export function SegmentationTree({
  store,
  disabled = false,
  editLocked = false,
  onPointerActivate,
  timelineSource,
}: SegmentationTreeProps): React.JSX.Element {
  const { classes } = useStyles();
  const shell = useTreeShell({ store, disabled, editLocked });
  const {
    env,
    hintId,
    collapsed,
    setCollapsed,
    pins,
    togglePinned,
    setSelecting,
    error,
    setError,
  } = shell;
  const { state, document, selection, selecting, hardLocked, locked, t } = env;
  const dlg = useTreeDialog(env);
  const [deleteFramesOpen, setDeleteFramesOpen] = useState(false);
  const drag = useTreeDrag();
  const creation = useClassCreation(env);
  useInteractionReset(store, state.interactionResetVersion, () => {
    setSelecting(false);
    setDeleteFramesOpen(false);
    dlg.reset();
    creation.reset();
    setError(undefined);
    drag.reset();
  });
  useStripPreload({ document, overview: shell.overview, treeFrameIds: shell.treeFrameIds });

  const deps = {
    env,
    dlg,
    drag,
    creation,
    setCollapsed,
    togglePinned,
    setSelecting,
    onPointerActivate,
  };
  const rowActions = useRowActions(deps);
  const toolbarActions = useToolbarActions(deps);
  const menuActions = useMenuActions(deps);
  // Whether a camera strip has anything to show depends on what the frame loaders have read.
  useSyncExternalStore(env.host.sourceFrames.subscribe, env.host.sourceFrames.version);
  const timeline = useSyncExternalStore(
    timelineSource?.subscribeTimeline ?? noTimelineSubscription,
    timelineSource?.recordTimeline ?? noTimeline,
  );
  const rows = flatTreeRows({
    document,
    timeline,
    sourceFrames: env.host.sourceFrames,
    index: shell.index,
    t,
    treeFrameIds: shell.treeFrameIds,
    cameraOrder: shell.cameraOrder,
    overview: shell.overview,
    collapsed,
    pins,
    currentFrameId: state.currentFrameId,
    drawing: state.drawing != undefined,
    disabled,
    hardLocked,
    editLocked: env.editLocked,
    selection,
    focus: state.focus,
    selecting,
    dragSource: drag.dragSource,
    dropTarget: drag.dropTarget,
    hintId,
    actions: rowActions,
  });
  const confirm = useStableCallback((frameIds?: readonly string[]) => {
    confirmDialog(env, dlg, frameIds);
  });
  const closeDialog = useStableCallback(() => {
    dlg.setDialog(undefined);
  });
  const openDeleteFrames = useStableCallback(() => {
    setDeleteFramesOpen(true);
  });
  const closeDeleteFrames = useStableCallback(() => {
    setDeleteFramesOpen(false);
  });
  const dismissError = useStableCallback(() => {
    setError(undefined);
  });
  const toolbarAvailability = toolbarActionAvailability({
    document,
    selection,
    hasFocus: state.focus != undefined,
    editing: state.editing,
    creating: creation.creating,
    supportsInstanceMerge: state.supportsInstanceMerge,
    hardLocked,
    editLocked: env.editLocked,
    currentFrameId: state.currentFrameId,
  });
  const menuAvailability = dlg.menu
    ? contextMenuAvailability({
        document,
        node: dlg.menu.node,
        focus: state.focus,
        currentFrameId: state.currentFrameId,
        supportsInstanceMerge: state.supportsInstanceMerge,
        editLocked: env.editLocked,
      })
    : undefined;

  return (
    <Stack spacing={1} className={classes.root} onKeyDown={forwardCanvasShortcut}>
      <TreeToolbar
        instanceCount={document?.instances.length ?? 0}
        viewMode={state.viewMode}
        hasFocus={state.focus != undefined}
        editing={state.editing}
        selecting={selecting}
        disabled={disabled}
        hardLocked={hardLocked}
        availability={toolbarAvailability}
        hintId={hintId}
        actions={toolbarActions}
        onDeleteFrames={openDeleteFrames}
      />
      {drag.dropMessage && (
        <Typography role="status" variant="caption">
          {drag.dropMessage}
        </Typography>
      )}
      {error && !dlg.dialog && (
        <Alert severity="error" onClose={dismissError}>
          {error}
        </Alert>
      )}
      <Box role="tree" aria-label={t("treeLabel")} className={classes.tree}>
        {!document ? (
          <Typography color="text.secondary">
            {state.loading ? t("loadingAnnotations") : t("noAnnotationRecordAvailable")}
          </Typography>
        ) : document.classes.length === 0 ? (
          <Typography color="text.secondary">{t("noClasses")}</Typography>
        ) : (
          <TreeList rows={rows} />
        )}
        {creation.creating && (
          <ClassCreationRow
            name={creation.newName}
            error={creation.creationError}
            locked={locked}
            cancelDisabled={hardLocked}
            onName={(value) => {
              creation.setNewName(value);
              creation.setCreationError(undefined);
            }}
            onConfirm={creation.create}
            onCancel={creation.cancel}
          />
        )}
      </Box>
      <TreeContextMenu
        menu={dlg.menu}
        availability={menuAvailability}
        pinned={
          dlg.menu
            ? isPinned(
                pins,
                dlg.menu.node.type === "class" ? "class" : "instance",
                dlg.menu.node.id,
              )
            : false
        }
        actions={menuActions}
      />
      <TreeDialogView
        store={store}
        sourceFrames={env.host.sourceFrames}
        timelineStateFor={timelineSource?.timelineStateFor}
        dialog={dlg.dialog}
        document={document}
        currentFrameId={state.currentFrameId}
        focus={state.focus}
        dragged={dlg.dialogDragSource.current}
        error={error}
        name={dlg.name}
        target={dlg.target}
        scope={dlg.scope}
        hardLocked={hardLocked}
        editLocked={env.editLocked}
        onName={dlg.setName}
        onTarget={dlg.setTarget}
        onScope={dlg.setScope}
        onClose={closeDialog}
        onConfirm={confirm}
      />
      <DeleteFramesDialog
        store={store}
        sourceFrames={env.host.sourceFrames}
        open={deleteFramesOpen}
        disabled={hardLocked}
        timelineStateFor={timelineSource?.timelineStateFor}
        onClose={closeDeleteFrames}
      />
    </Stack>
  );
}
