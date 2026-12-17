// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Alert, Button } from "@mui/material";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";
import { useStore } from "zustand";

import { segmentationErrorText } from "../errors";
import type { MaskOverlayControls } from "../imageSource";
import type { LiveSegmentationService } from "../liveService";
import type { SegmentationRuntime, DecodedSegmentationFrame } from "../runtime";
import { useSegmentationHost, useSegmentationSession } from "../segmentationHostContext";
import { ResetViewButton, type NavigationLock } from "./SegmentationCanvas/ResetViewButton";
import { SegmentationCanvas } from "./SegmentationCanvas/SegmentationCanvas";
import { WorkflowControls } from "./WorkflowControls";
import { WORKBENCH_CONTAINER } from "./floatingLayout";

const useStyles = makeStyles()((theme) => ({
  // An overlay on the Image panel: the panel owns the pixels, so nothing here is opaque.
  root: {
    position: "relative",
    height: "100%",
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    color: theme.palette.text.primary,
    // The reset view button places itself by this root's width.
    containerType: "inline-size",
    containerName: WORKBENCH_CONTAINER,
  },
  focused: { boxShadow: `inset 0 0 0 2px ${theme.palette.primary.main}` },
  // The notices column ignores the pointer so the canvas stays usable around it.
  notices: {
    position: "absolute",
    inset: theme.spacing("auto", 1, 4.5),
    zIndex: 20,
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-end",
    gap: theme.spacing(1),
    maxHeight: `calc(100% - ${theme.spacing(8)})`,
    overflowY: "auto",
    pointerEvents: "none",
  },
  notice: { pointerEvents: "auto", maxWidth: 480 },
  lockable: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    border: 0,
    margin: 0,
    padding: 0,
  },
  body: { position: "relative", flex: 1, display: "flex", minHeight: 0 },
  editor: {
    flex: 1,
    display: "flex",
    flexDirection: "column",
    minWidth: 0,
    minHeight: 0,
    overflow: "hidden",
  },
  canvas: {
    position: "relative",
    flex: 1,
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    "& > *": { flex: 1 },
  },
}));

/** One Image panel's canvas over the shared session. Playback, STOP and submit live outside. */
export type SegmentationWorkbenchProps = {
  runtime: SegmentationRuntime;
  imageUrl?: string;
  sourceReady?: boolean;
  decodedFrame?: DecodedSegmentationFrame;
  /** Frame drawn by this canvas. Other open canvases keep their own frames. */
  frameId?: string;
  /** False when another canvas holds the edit. Omitted means this is the only canvas. */
  focused?: boolean;
  onClaimFocus?: () => void;
  maskOverlayControls?: MaskOverlayControls;
};

export function SegmentationWorkbench({
  runtime,
  imageUrl,
  sourceReady = true,
  decodedFrame,
  frameId,
  focused,
  onClaimFocus,
  maskOverlayControls,
}: SegmentationWorkbenchProps): React.JSX.Element {
  const { classes, cx } = useStyles();
  const { t } = useTranslation("segmentation");
  const { store } = runtime;
  const viewportRef = useRef<HTMLDivElement>(ReactNull);
  const rootRef = useRef<HTMLDivElement>(ReactNull);
  const propagationStatus = useStore(store, (state) => state.propagation.status);
  const currentFrameId = useStore(store, (state) => state.currentFrameId);
  const loading = useStore(store, (state) => state.loading);
  const storeError = useStore(store, (state) => state.error);
  const frameWindowError = useStore(store, (state) => state.frameWindowError);
  // The submit menu in the app bar opens the queue side panel.
  const host = useSegmentationHost();
  const workflow = useSegmentationSession((session) => session.workflow);
  const [initializationError, setInitializationError] = useState<string>();
  // A camera whose timeline failed shows no presence on frames that are not loaded yet; say so.
  const timeline = runtime.service as Partial<LiveSegmentationService>;
  const subscribeTimeline = useCallback(
    (onChange: () => void) =>
      timeline.subscribeTimeline?.(onChange) ??
      (() => {
        // No timeline: nothing to unsubscribe.
      }),
    [timeline],
  );
  const timelineWarning = useSyncExternalStore(subscribeTimeline, () =>
    timeline.timelineWarning?.(),
  );
  const [dismissedTimelineWarning, setDismissedTimelineWarning] = useState<string>();
  const locked = ["running", "stopping"].includes(propagationStatus);
  const shownFrameId = frameId ?? currentFrameId;
  const frameReady = useStore(
    store,
    (state) => sourceReady && shownFrameId != undefined && state.isFrameReady(shownFrameId),
  );
  // Only the canvas holding the edit reports errors; the others share the same store.
  const active = focused !== false;
  const generalError =
    (storeError !== frameWindowError?.message ? storeError : undefined) ?? initializationError;
  const queueShown = workflow.open && active;
  // One answer for the canvas and the reset view button: why the view cannot move now.
  const navigationLock: NavigationLock | undefined = locked
    ? "propagating"
    : !frameReady || loading
      ? "loading"
      : undefined;
  useEffect(() => {
    void runtime.initialize().catch((error: unknown) => {
      setInitializationError(segmentationErrorText(error));
    });
  }, [runtime]);
  useEffect(() => {
    if (!workflow.open || workflow.target == undefined) {
      return;
    }
    const target = workflow.target;
    const handle = requestAnimationFrame(() => {
      rootRef.current?.querySelector(`#${target}`)?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
    });
    return () => {
      cancelAnimationFrame(handle);
    };
  }, [workflow.open, workflow.target, workflow.nonce]);
  return (
    <div
      ref={rootRef}
      className={cx(classes.root, { [classes.focused]: focused === true })}
      data-canvas-focused={focused === true}
      data-testid="semantic-segmentation-workbench"
    >
      <div className={classes.notices} data-testid="workbench-notices">
        {frameWindowError && active && (
          <Alert
            severity="error"
            variant="filled"
            className={classes.notice}
            action={
              <Button
                color="inherit"
                size="small"
                disabled={loading || locked}
                onClick={() => {
                  void store
                    .getState()
                    .retryCurrentFrameWindow()
                    .catch((error: unknown) => {
                      setInitializationError(segmentationErrorText(error));
                    });
                }}
              >
                {t("retryFrameWindow")}
              </Button>
            }
          >
            {t("frameWindowFailed", { error: frameWindowError.message })}
          </Alert>
        )}
        {timelineWarning != undefined && timelineWarning !== dismissedTimelineWarning && active && (
          <Alert
            severity="warning"
            variant="filled"
            className={classes.notice}
            data-testid="timeline-warning"
            onClose={() => {
              setDismissedTimelineWarning(timelineWarning);
            }}
            slotProps={{ closeButton: { "aria-label": t("closeNotice"), title: t("closeNotice") } }}
          >
            {t("timelineWarning", { error: timelineWarning })}
          </Alert>
        )}
        {generalError && active && (
          <Alert
            severity="error"
            variant="filled"
            className={classes.notice}
            onClose={() => {
              store.getState().clearError();
              setInitializationError(undefined);
            }}
            slotProps={{ closeButton: { "aria-label": t("closeError"), title: t("closeError") } }}
          >
            {generalError}
          </Alert>
        )}
      </div>
      <fieldset className={classes.lockable} disabled={locked} {...(locked ? { inert: true } : {})}>
        <div className={classes.body}>
          <main className={classes.editor}>
            <div className={classes.canvas}>
              <SegmentationCanvas
                store={store}
                viewportRef={viewportRef}
                imageUrl={imageUrl}
                decodedFrame={decodedFrame}
                disabled={navigationLock != undefined}
                frameId={frameId}
                onClaimFocus={onClaimFocus}
                maskOverlayControls={maskOverlayControls}
                active={active}
              />
            </div>
          </main>
          <WorkflowControls
            store={store}
            // One queue for the session: only the canvas holding the edit shows it.
            hidden={!queueShown}
            onClose={() => {
              host.session.setState((session) => ({
                workflow: { ...session.workflow, open: false },
              }));
            }}
          />
        </div>
      </fieldset>
      {/* Here, not in the canvas: the workbench knows why the view is locked and when the queue
          panel takes this corner. The canvas fills this root, so it lines up with its toolbox. */}
      {decodedFrame?.viewModified === true && decodedFrame.viewControls && (
        <ResetViewButton
          lock={navigationLock}
          beside={queueShown ? "queue" : "toolbox"}
          onReset={() => {
            // The canvas's Fit holds the same guard.
            if (navigationLock == undefined) {
              decodedFrame.viewControls?.reset();
            }
          }}
        />
      )}
    </div>
  );
}
