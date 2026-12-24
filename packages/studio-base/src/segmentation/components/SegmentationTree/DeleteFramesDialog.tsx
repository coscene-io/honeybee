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
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";
import type { StoreApi } from "zustand";
import { useStore } from "zustand";

import {
  MAX_DELETE_FRAMES_SIDE,
  framesAroundCurrent,
  framesToDelete,
  parseFrameCount,
  type DeleteFramesScope,
} from "./deleteFramesLogic";
import { segmentationErrorText } from "../../errors";
import { frameAnnotationKeys, frameOfKey } from "../../frameWindows";
import { useUndoShortcutLabel } from "../../shortcuts";
import type { SourceFrameLoaders } from "../../sourceFrames";
import type { SegmentationStore } from "../../types";

const useStyles = makeStyles()((theme) => ({
  fields: { display: "flex", gap: theme.spacing(1.5), margin: theme.spacing(1.5, 0) },
  scope: { margin: theme.spacing(0, 0, 1.5) },
}));

const DEFAULT_BEFORE = "0";
const DEFAULT_AFTER = "10";
/** Typing waits this long before frames are read, so one number is not many reads. */
const READ_DELAY_MS = 300;

export type DeleteFramesDialogProps = {
  store: StoreApi<SegmentationStore>;
  sourceFrames: SourceFrameLoaders;
  open: boolean;
  /** Propagation is running or the tree is turned off: nothing may be staged. */
  disabled: boolean;
  /**
   * Whether the annotation timelines of these cameras are known. Frames whose geometry is not
   * loaded are counted from them, so deleting while one is still being read or failed to load
   * would miss annotations. Only the cameras of this delete matter. Absent for sources without a
   * timeline.
   */
  timelineStateFor?: (videoIds: readonly string[]) => { pending: boolean; warning?: string };
  onClose: () => void;
};

/**
 * Deletes every instance's annotation on the current frame and a number of frames before and
 * after it, on the current camera or on all cameras. It stages one operation, so undo restores
 * them all and nothing is saved before the user submits.
 */
export function DeleteFramesDialog(props: DeleteFramesDialogProps): React.JSX.Element | ReactNull {
  // Skip subscribing to the store and scanning annotationSummaries while the dialog is closed.
  if (!props.open) {
    return ReactNull;
  }
  return <DeleteFramesDialogContent {...props} />;
}

function DeleteFramesDialogContent(props: DeleteFramesDialogProps): React.JSX.Element {
  const { t } = useTranslation("segmentation");
  return (
    <Dialog open onClose={props.onClose} fullWidth maxWidth="xs">
      <DialogTitle>{t("deleteFramesTitle")}</DialogTitle>
      <DeleteFramesForm {...props} />
    </Dialog>
  );
}

export function DeleteFramesForm({
  store,
  sourceFrames,
  disabled,
  timelineStateFor,
  onClose,
  children,
  selection,
}: Omit<DeleteFramesDialogProps, "open"> & {
  children?: React.ReactNode;
  selection?: { instanceIds: readonly string[]; onConfirm: (frameIds: readonly string[]) => void };
}): React.JSX.Element {
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const undoLabel = useUndoShortcutLabel();
  const document = useStore(store, (state) => state.document);
  const currentFrameId = useStore(store, (state) => state.currentFrameId);
  const [before, setBefore] = useState(DEFAULT_BEFORE);
  const [after, setAfter] = useState(DEFAULT_AFTER);
  const [scope, setScope] = useState<DeleteFramesScope>("camera");
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string>();
  const beforeCount = parseFrameCount(before);
  const afterCount = parseFrameCount(after);
  const valid = beforeCount != undefined && afterCount != undefined;
  const current = document?.frames.find((frame) => frame.id === currentFrameId);
  const videoId = current?.videoId;
  const currentNs = current?.logTimeNs;

  // The document lists only the frames read so far: read the wanted span (and, for all cameras,
  // the same time span of the other cameras) so every frame is listed and counted.
  useEffect(() => {
    if (!valid || videoId == undefined || currentNs == undefined) {
      return;
    }
    let cancelled = false;
    setReading(true);
    setError(undefined);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const loader = sourceFrames.get(videoId);
          await Promise.all([
            loader?.ensurePreceding(BigInt(currentNs), beforeCount),
            loader?.ensureFollowing(BigInt(currentNs), afterCount),
          ]);
          const latest = store.getState().document;
          const own = latest
            ? framesAroundCurrent(latest, store.getState().currentFrameId, beforeCount, afterCount)
            : [];
          const first = own[0];
          const last = own.at(-1);
          if (scope === "all" && first && last) {
            await Promise.all(
              (latest?.videos ?? [])
                .filter((video) => video.id !== videoId)
                .map(async (video) => {
                  await sourceFrames
                    .get(video.id)
                    ?.ensureRange(BigInt(first.logTimeNs), BigInt(last.logTimeNs));
                }),
            );
          }
        } catch (err) {
          if (!cancelled) {
            setError(segmentationErrorText(err));
          }
        } finally {
          if (!cancelled) {
            setReading(false);
          }
        }
      })();
    }, READ_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [valid, sourceFrames, store, videoId, currentNs, beforeCount, afterCount, scope]);

  // A camera is open while its panel's frame loader is registered; closing one changes this.
  const loadersVersion = useSyncExternalStore(sourceFrames.subscribe, sourceFrames.version);
  const span = useMemo(
    () =>
      document && valid
        ? framesToDelete(
            document,
            currentFrameId,
            beforeCount,
            afterCount,
            scope,
            (id) => sourceFrames.get(id) != undefined,
          )
        : { frames: [], cameras: 0 },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadersVersion changes what `get` answers
    [document, valid, currentFrameId, beforeCount, afterCount, scope, sourceFrames, loadersVersion],
  );
  const instanceIds = selection?.instanceIds;
  const keys = useMemo(
    () =>
      document
        ? frameAnnotationKeys(
            document,
            new Set(span.frames.map((frame) => frame.id)),
            instanceIds && new Set(instanceIds),
          )
        : [],
    [document, span, instanceIds],
  );
  const annotationCount = keys.length;
  const frameCount = selection ? new Set(keys.map(frameOfKey)).size : span.frames.length;
  const timeline = timelineStateFor?.([...new Set(span.frames.map((frame) => frame.videoId))]);
  const timelineWarning = timeline?.warning;
  const timelinePending = timeline?.pending === true;
  // Cameras with no image panel have no frame loader: they are not read, counted or deleted.
  const closedCameras =
    scope === "all" && document
      ? document.videos.filter(
          (video) => video.id !== videoId && sourceFrames.get(video.id) == undefined,
        ).length
      : 0;
  const close = () => {
    setError(undefined);
    onClose();
  };
  const confirm = () => {
    try {
      const frameIds = span.frames.map((frame) => frame.id);
      if (selection) {
        selection.onConfirm(frameIds);
        return;
      }
      store.getState().deleteFrameAnnotations(frameIds);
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
      error={parseFrameCount(value) == undefined}
      onChange={(event) => {
        onChange(event.target.value);
      }}
      slotProps={{ htmlInput: { min: 0, max: MAX_DELETE_FRAMES_SIDE, step: 1 } }}
      fullWidth
    />
  );
  const counts = {
    annotations: t("deleteFramesAnnotationCount", { count: annotationCount }),
    frames: t("deleteFramesFrameCount", { count: frameCount }),
    cameras: t("deleteFramesCameraCount", { count: span.cameras }),
  };
  return (
    <>
      <DialogContent>
        {children}
        {error && <Alert severity="error">{error}</Alert>}
        {timelineWarning != undefined && (
          <Alert severity="warning">
            {t("deleteFramesTimelineUnavailable", { error: timelineWarning })}
          </Alert>
        )}
        <Typography variant="body2">
          {t(selection ? "deleteSelectedFramesHint" : "deleteFramesHint", {
            undo: undoLabel,
          })}
        </Typography>
        <div className={classes.fields}>
          {field(t("deleteFramesBefore"), before, setBefore)}
          {field(t("deleteFramesAfter"), after, setAfter)}
        </div>
        {!valid && (
          <Typography variant="caption" color="error" role="alert">
            {t("deleteFramesRangeInvalid", { max: MAX_DELETE_FRAMES_SIDE })}
          </Typography>
        )}
        <ToggleButtonGroup
          exclusive
          size="small"
          value={scope}
          aria-label={t("deleteFramesScope")}
          className={classes.scope}
          onChange={(_event, value: DeleteFramesScope | ReactNull) => {
            if (value) {
              setScope(value);
            }
          }}
        >
          <ToggleButton value="camera">{t("deleteFramesCurrentCamera")}</ToggleButton>
          <ToggleButton value="all">{t("deleteFramesAllCameras")}</ToggleButton>
        </ToggleButtonGroup>
        <Typography variant="body2" color="text.secondary" role="status">
          {!valid
            ? ""
            : reading
              ? t("deleteFramesReading")
              : timelinePending
                ? t("deleteFramesTimelinePending")
                : t(
                    scope === "all" ? "deleteFramesSummaryAll" : "deleteFramesSummaryCamera",
                    counts,
                  )}
        </Typography>
        {closedCameras > 0 && (
          <Typography variant="caption" color="text.secondary" component="p">
            {t("deleteFramesClosedCameras", { count: closedCameras })}
          </Typography>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={close}>{t("cancel")}</Button>
        <Button
          color="error"
          disabled={
            disabled ||
            !valid ||
            reading ||
            error != undefined ||
            timelinePending ||
            timelineWarning != undefined ||
            annotationCount === 0
          }
          onClick={confirm}
        >
          {t("delete")}
        </Button>
      </DialogActions>
    </>
  );
}
