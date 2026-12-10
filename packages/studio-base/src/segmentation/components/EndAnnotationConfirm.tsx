// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  Typography,
} from "@mui/material";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";

import { endSegmentationSession, openWorkflowPanel, type SegmentationRuntime } from "../runtime";
import { useSegmentationHost, useSegmentationSession } from "../segmentationHostContext";

function EndAnnotationConfirmDialog({
  runtime,
  onClose,
}: {
  runtime: SegmentationRuntime;
  onClose: () => void;
}): React.JSX.Element {
  const { t } = useTranslation("segmentation");
  const host = useSegmentationHost();
  const { store } = runtime;
  const sourceReady = useSegmentationSession((state) => state.sourceReady);
  const hasDraft = useSegmentationSession((state) => state.draftHistory != undefined);
  const staged = useStore(store, (state) => state.stagedOperations.length);
  const failed = useStore(
    store,
    (state) => state.submissionQueue.filter((batch) => batch.status === "failed").length,
  );
  const loading = useStore(store, (state) => state.loading);
  const locked = useStore(store, (state) =>
    ["running", "stopping"].includes(state.propagation.status),
  );
  const frameReady = useStore(
    store,
    (state) =>
      sourceReady && state.currentFrameId != undefined && state.isFrameReady(state.currentFrameId),
  );
  const busy = !frameReady || loading || locked;

  // Close automatically if everything became clean while the dialog was open.
  useEffect(() => {
    if (staged === 0 && !hasDraft && failed === 0) {
      onClose();
    }
  }, [failed, hasDraft, onClose, staged]);

  const handleSubmitAndEnd = () => {
    const state = store.getState();
    if (
      host.session.getState().runtime !== runtime ||
      state.loading ||
      ["running", "stopping"].includes(state.propagation.status)
    ) {
      return;
    }
    if (state.stagedOperations.length > 0) {
      state.submit();
    }
    onClose();
    endSegmentationSession(host.session);
  };

  const handleDiscardAndEnd = () => {
    const state = store.getState();
    if (
      host.session.getState().runtime !== runtime ||
      ["running", "stopping"].includes(state.propagation.status)
    ) {
      return;
    }
    if (state.stagedOperations.length > 0 || state.drawing != undefined) {
      state.revertStaging();
    }
    if (host.session.getState().draftHistory != undefined) {
      host.session.setState({ draftHistory: undefined });
    }
    onClose();
    endSegmentationSession(host.session);
  };

  const handleOpenQueue = () => {
    onClose();
    openWorkflowPanel(host.session, "seg-submissions");
  };

  const handleEndAnyway = () => {
    onClose();
    endSegmentationSession(host.session);
  };

  const hasDiscardable = staged > 0 || hasDraft;

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>{t("endAnnotationUnsavedTitle")}</DialogTitle>
      <DialogContent>
        <Stack spacing={1}>
          {staged > 0 && (
            <Typography variant="body2">
              {t("endAnnotationStagedCount", { count: staged })}
            </Typography>
          )}
          {hasDraft && (
            <Typography variant="body2" color={staged > 0 ? "text.secondary" : "text.primary"}>
              {staged > 0 ? t("endAnnotationDraftNotSubmitted") : t("endAnnotationDraftHint")}
            </Typography>
          )}
          {failed > 0 && (
            <Typography variant="body2" color="error">
              {t("endAnnotationFailedCount", { count: failed })}
            </Typography>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button color="inherit" onClick={onClose}>
          {t("continueAnnotating")}
        </Button>
        {hasDiscardable && (
          <Button color="error" disabled={locked} onClick={handleDiscardAndEnd}>
            {t("discardAndEnd")}
          </Button>
        )}
        {staged > 0 && (
          <Button
            variant="contained"
            color="warning"
            disableElevation
            disabled={busy}
            onClick={handleSubmitAndEnd}
          >
            {t("submitAndEnd", { count: staged })}
          </Button>
        )}
        {!hasDiscardable && failed > 0 && (
          <>
            <Button color="error" disabled={locked} onClick={handleEndAnyway}>
              {t("endWithoutSubmitting")}
            </Button>
            <Button variant="contained" color="primary" disableElevation onClick={handleOpenQueue}>
              {t("openSubmissionQueue")}
            </Button>
          </>
        )}
      </DialogActions>
    </Dialog>
  );
}

/**
 * Ends the open annotation session immediately when clean, or asks the user to submit or discard
 * unsaved work before leaving.
 */
export function useEndAnnotationControl(): {
  requestEnd: () => void;
  dialog: React.JSX.Element | undefined;
} {
  const host = useSegmentationHost();
  const open = useSegmentationSession((state) => state.open);
  const runtime = useSegmentationSession((state) => (state.open ? state.runtime : undefined));
  const [confirmOpen, setConfirmOpen] = useState(false);

  useEffect(() => {
    if (!open || !runtime) {
      setConfirmOpen(false);
    }
  }, [open, runtime]);

  const close = useCallback(() => {
    setConfirmOpen(false);
  }, []);

  const requestEnd = useCallback(() => {
    const session = host.session.getState();
    if (!session.open) {
      return;
    }
    const currentRuntime = session.runtime;
    const state = currentRuntime?.store.getState();
    if (state != undefined && ["running", "stopping"].includes(state.propagation.status)) {
      return;
    }
    const staged = state?.stagedOperations.length ?? 0;
    const hasDraft = session.draftHistory != undefined;
    const failed = state?.submissionQueue.filter((batch) => batch.status === "failed").length ?? 0;
    if (staged === 0 && !hasDraft && failed === 0) {
      endSegmentationSession(host.session);
      return;
    }
    setConfirmOpen(true);
  }, [host]);

  const dialog =
    confirmOpen && open && runtime ? (
      <EndAnnotationConfirmDialog runtime={runtime} onClose={close} />
    ) : undefined;

  return { requestEnd, dialog };
}
