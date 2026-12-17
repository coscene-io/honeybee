// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  TextField,
  Typography,
} from "@mui/material";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";
import type { StoreApi } from "zustand";
import { useStore } from "zustand";

import { MAX_DELETE_FRAMES_SIDE, framesAroundCurrent } from "./deleteFramesLogic";
import { frameAnnotationKeys } from "../../deleteSelection";
import { segmentationErrorText } from "../../errors";
import type { SourceFrameLoaders } from "../../sourceFrames";
import type { SegmentationStore } from "../../types";

const useStyles = makeStyles()((theme) => ({
  fields: { display: "flex", gap: theme.spacing(1.5), margin: theme.spacing(1.5, 0) },
}));

const DEFAULT_AFTER = 10;

/** `value` as a whole number between 0 and the per-side limit; empty input counts as 0. */
function countOf(value: string): number {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) ? Math.min(MAX_DELETE_FRAMES_SIDE, Math.max(0, parsed)) : 0;
}

type DeleteFramesDialogProps = {
  store: StoreApi<SegmentationStore>;
  sourceFrames: SourceFrameLoaders;
  open: boolean;
  /** Propagation is running or the tree is turned off: nothing may be staged. */
  disabled: boolean;
  onClose: () => void;
};

/**
 * Deletes every instance's annotation on the current frame and a number of frames before and
 * after it, on the camera being edited. It stages one operation, so Ctrl+Z restores them all and
 * nothing is saved before the user submits.
 */
export function DeleteFramesDialog({
  store,
  sourceFrames,
  open,
  disabled,
  onClose,
}: DeleteFramesDialogProps): React.JSX.Element {
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const document = useStore(store, (state) => state.document);
  const currentFrameId = useStore(store, (state) => state.currentFrameId);
  const [before, setBefore] = useState("0");
  const [after, setAfter] = useState(String(DEFAULT_AFTER));
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string>();
  const beforeCount = countOf(before);
  const afterCount = countOf(after);
  const current = document?.frames.find((frame) => frame.id === currentFrameId);
  const videoId = current?.videoId;
  const currentNs = current?.logTimeNs;

  // The document lists only the frames read so far: read the wanted span so every one is counted.
  useEffect(() => {
    if (!open || videoId == undefined || currentNs == undefined) {
      return;
    }
    const loader = sourceFrames.get(videoId);
    if (!loader) {
      return;
    }
    let cancelled = false;
    setReading(true);
    void Promise.all([
      loader.ensurePreceding(BigInt(currentNs), beforeCount),
      loader.ensureFollowing(BigInt(currentNs), afterCount),
    ])
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(segmentationErrorText(err));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setReading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, sourceFrames, videoId, currentNs, beforeCount, afterCount]);

  const frames = document
    ? framesAroundCurrent(document, currentFrameId, beforeCount, afterCount)
    : [];
  const annotationCount = document
    ? frameAnnotationKeys(document, new Set(frames.map((frame) => frame.id))).length
    : 0;
  const close = () => {
    setError(undefined);
    onClose();
  };
  const confirm = () => {
    try {
      store.getState().deleteFrameAnnotations(frames.map((frame) => frame.id));
      close();
    } catch (err) {
      setError(segmentationErrorText(err));
    }
  };
  const field = (
    label: string,
    value: string,
    onChange: (next: string) => void,
  ): React.JSX.Element => (
    <TextField
      size="small"
      type="number"
      label={label}
      value={value}
      onChange={(event) => {
        onChange(event.target.value);
      }}
      slotProps={{ htmlInput: { min: 0, max: MAX_DELETE_FRAMES_SIDE, step: 1 } }}
      fullWidth
    />
  );
  return (
    <Dialog open={open} onClose={close} fullWidth maxWidth="xs">
      <DialogTitle>{t("deleteFramesTitle")}</DialogTitle>
      <DialogContent>
        {error && <Alert severity="error">{error}</Alert>}
        <Typography variant="body2">{t("deleteFramesHint")}</Typography>
        <div className={classes.fields}>
          {field(t("deleteFramesBefore"), before, setBefore)}
          {field(t("deleteFramesAfter"), after, setAfter)}
        </div>
        <Typography variant="body2" color="text.secondary" role="status">
          {reading
            ? t("deleteFramesReading")
            : t("deleteFramesSummary", { frames: frames.length, count: annotationCount })}
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={close}>{t("cancel")}</Button>
        <Button
          color="error"
          disabled={disabled || reading || annotationCount === 0}
          onClick={confirm}
        >
          {t("delete")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
