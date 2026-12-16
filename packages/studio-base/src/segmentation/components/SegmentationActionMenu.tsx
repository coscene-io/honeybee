// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { ArrowRedo20Regular, ArrowUndo20Regular } from "@fluentui/react-icons";
import { Button, CircularProgress, Divider, MenuItem, MenuList, Popover } from "@mui/material";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import { AppBarIconButton } from "@foxglove/studio-base/components/AppBar/AppBarIconButton";

import {
  canRedoSegmentationEdit,
  canUndoSegmentationEdit,
  redoSegmentationEdit,
  undoSegmentationEdit,
} from "../editHistory";
import { openWorkflowPanel, type SegmentationRuntime } from "../runtime";
import { useSegmentationHost, useSegmentationSession } from "../segmentationHostContext";
import { submissionProgress } from "../submissionQueue";
import { useEndAnnotationControl } from "./EndAnnotationConfirm";
import { SubmissionControls } from "./WorkflowControls";

const useStyles = makeStyles()((theme) => ({
  paper: {
    marginTop: theme.spacing(0.5),
    width: 300,
    maxWidth: "calc(100vw - 24px)",
  },
  content: { padding: theme.spacing(1.5, 1.5, 1) },
  submit: { whiteSpace: "nowrap", gap: theme.spacing(0.75) },
  submitClean: {
    borderColor: theme.palette.divider,
    color: theme.palette.text.secondary,
  },
  count: {
    minWidth: 18,
    height: 18,
    padding: theme.spacing(0, 0.5),
    borderRadius: 9,
    backgroundColor: theme.palette.background.paper,
    color: theme.palette.mode === "dark" ? theme.palette.warning.main : theme.palette.warning.dark,
    fontSize: 11,
    fontWeight: 700,
    lineHeight: "18px",
    textAlign: "center",
  },
  countInFlight: { color: theme.palette.primary.main },
  countFailed: { color: theme.palette.error.main },
  danger: { color: theme.palette.error.main },
}));

function ActionButtons({
  runtime,
  sourceReady,
  onEndAnnotation,
}: {
  runtime: SegmentationRuntime;
  sourceReady: boolean;
  onEndAnnotation?: () => void;
}): React.JSX.Element {
  const { classes, cx } = useStyles();
  const { t } = useTranslation("segmentation");
  const { store } = runtime;
  const locked = useStore(store, (state) =>
    ["running", "stopping"].includes(state.propagation.status),
  );
  const frameReady = useStore(
    store,
    (state) =>
      sourceReady && state.currentFrameId != undefined && state.isFrameReady(state.currentFrameId),
  );
  const loading = useStore(store, (state) => state.loading);
  const canUndo = useStore(store, canUndoSegmentationEdit);
  const canRedo = useStore(store, canRedoSegmentationEdit);
  const { staged, inFlight, failed, blocked } = useStore(store, useShallow(submissionProgress));
  const host = useSegmentationHost();
  const fallbackEnd = useEndAnnotationControl();
  const requestEnd = onEndAnnotation ?? fallbackEnd.requestEnd;
  const [submitAnchor, setSubmitAnchor] = useState<HTMLElement>();
  // Saving staged work needs no picture: only undo and redo wait for an editable frame. During
  // playback, or while an image panel waits for its image, submit must stay available.
  const submitBlocked = loading || locked;
  const busy = !frameReady || submitBlocked;
  // Everything the server does not have yet: staged edits and batches not saved. A batch leaves
  // staging the moment it is submitted, so counting staged edits alone reads clean too early.
  const unsaved = staged + inFlight + failed + blocked;
  const dirty = unsaved > 0;
  const submitting = inFlight > 0;
  const color = submitting ? "primary" : failed > 0 ? "error" : dirty ? "warning" : "inherit";
  const hint = submitting
    ? t("submitInFlightHint", { count: inFlight })
    : failed > 0
      ? t("submitFailedHint", { count: failed })
      : dirty
        ? t("submitPendingHint", { count: staged })
        : t("submit");
  const closeSubmit = () => {
    setSubmitAnchor(undefined);
  };
  return (
    <>
      <AppBarIconButton
        title={t("undoAnnotation")}
        aria-label={t("undoAnnotation")}
        disabled={busy || !canUndo}
        onClick={() => {
          undoSegmentationEdit(store, host.session);
        }}
      >
        <ArrowUndo20Regular />
      </AppBarIconButton>
      <AppBarIconButton
        title={t("redoAnnotation")}
        aria-label={t("redoAnnotation")}
        disabled={busy || !canRedo}
        onClick={() => {
          redoSegmentationEdit(store);
        }}
      >
        <ArrowRedo20Regular />
      </AppBarIconButton>
      <Button
        className={cx(classes.submit, !dirty && classes.submitClean)}
        variant={dirty ? "contained" : "outlined"}
        size="small"
        color={color}
        disableElevation
        title={hint}
        aria-busy={submitting}
        aria-haspopup="dialog"
        aria-expanded={submitAnchor != undefined}
        onClick={(event) => {
          setSubmitAnchor(event.currentTarget);
        }}
      >
        {submitting && <CircularProgress size={12} color="inherit" />}
        {submitting ? t("submitting") : t("submit")}
        {dirty && (
          <span
            className={cx(
              classes.count,
              submitting && classes.countInFlight,
              !submitting && failed > 0 && classes.countFailed,
            )}
            aria-label={
              unsaved === staged
                ? t("stagedCount", { count: staged })
                : t("unsavedCount", { count: unsaved })
            }
          >
            {unsaved}
          </span>
        )}
      </Button>
      <Popover
        open={submitAnchor != undefined}
        anchorEl={submitAnchor}
        onClose={closeSubmit}
        keepMounted
        anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
        transformOrigin={{ vertical: "top", horizontal: "right" }}
        slotProps={{ paper: { className: classes.paper } }}
      >
        <div role="dialog" aria-label={t("submit")}>
          <div className={classes.content}>
            <SubmissionControls
              store={store}
              disabled={submitBlocked}
              menu
              onSubmit={closeSubmit}
            />
          </div>
          <Divider />
          <MenuList dense>
            <MenuItem
              onClick={() => {
                openWorkflowPanel(host.session, "seg-submissions");
                closeSubmit();
              }}
            >
              {t("submissionQueue")}
            </MenuItem>
            <MenuItem
              className={classes.danger}
              disabled={locked}
              onClick={() => {
                closeSubmit();
                requestEnd();
              }}
            >
              {t("endAnnotation")}
            </MenuItem>
          </MenuList>
        </div>
      </Popover>
      {onEndAnnotation == undefined && fallbackEnd.dialog}
    </>
  );
}

/** Undo, redo and submit for the open record session, shown once in the app bar. */
export function SegmentationActionMenu({
  onEndAnnotation,
}: {
  onEndAnnotation?: () => void;
} = {}): React.JSX.Element | undefined {
  const runtime = useSegmentationSession((session) => (session.open ? session.runtime : undefined));
  const sourceReady = useSegmentationSession((session) => session.sourceReady);
  return runtime ? (
    <ActionButtons runtime={runtime} sourceReady={sourceReady} onEndAnnotation={onEndAnnotation} />
  ) : undefined;
}
