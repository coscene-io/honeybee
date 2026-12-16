// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Alert } from "@mui/material";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";
import { useStore } from "zustand";
import type { StoreApi } from "zustand";

import { useSegmentationSession } from "../segmentationHostContext";
import type { SegmentationService } from "../service";
import type { SegmentationStore } from "../types";
import { SegmentationTree, type TimelineSource } from "./SegmentationTree/SegmentationTree";

/** Only the live service has a record-wide timeline; mocks and other backends do not. */
function timelineSourceOf(service: SegmentationService): TimelineSource | undefined {
  const live = service as SegmentationService & Partial<TimelineSource>;
  return live.recordTimeline && live.subscribeTimeline ? (live as TimelineSource) : undefined;
}

function BoundTree({
  store,
  sourceReady,
  open,
  timelineSource,
}: {
  store: StoreApi<SegmentationStore>;
  sourceReady: boolean;
  open: boolean;
  timelineSource: TimelineSource | undefined;
}): React.JSX.Element {
  const unavailable = useStore(
    store,
    (state) => state.loading || ["running", "stopping"].includes(state.propagation.status),
  );
  // Waiting for the edited camera's image only holds back frame-dependent edits. Navigation,
  // exiting edit mode, and record-wide metadata actions stay available.
  return (
    <SegmentationTree
      store={store}
      disabled={!open || unavailable}
      editLocked={!sourceReady}
      timelineSource={timelineSource}
    />
  );
}

const useStyles = makeStyles()((theme) => ({
  caption: { padding: theme.spacing(1) },
  empty: { padding: theme.spacing(2) },
  unsavedNotice: {
    margin: theme.spacing(0, 1, 0.5),
    padding: theme.spacing(0.25, 1),
    fontSize: theme.typography.caption.fontSize,
    alignItems: "center",
    "& .MuiAlert-icon": {
      padding: theme.spacing(0.25, 0),
      marginRight: theme.spacing(0.75),
    },
    "& .MuiAlert-message": {
      padding: theme.spacing(0.25, 0),
    },
  },
}));

function UnsavedStagedNotice({
  store,
}: {
  store: StoreApi<SegmentationStore>;
}): React.JSX.Element | undefined {
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const staged = useStore(store, (state) => state.stagedOperations.length);
  if (staged === 0) {
    return undefined;
  }
  return (
    <Alert
      severity="warning"
      role="status"
      className={classes.unsavedNotice}
      data-testid="segmentation-sidebar-unsaved"
    >
      {t("sidebarUnsavedChanges", { count: staged })}
    </Alert>
  );
}

export function SegmentationSidebar(): React.JSX.Element {
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const open = useSegmentationSession((state) => state.open);
  const runtime = useSegmentationSession((state) =>
    state.open ? state.runtime : (state.previewRuntime ?? state.runtime),
  );
  const sourceReady = useSegmentationSession((state) => state.sourceReady);
  return runtime ? (
    <>
      <div className={classes.caption}>{open ? t("sidebarOpen") : t("sidebarPreview")}</div>
      <UnsavedStagedNotice store={runtime.store} />
      <BoundTree
        store={runtime.store}
        sourceReady={sourceReady}
        open={open}
        timelineSource={timelineSourceOf(runtime.service)}
      />
    </>
  ) : (
    <div className={classes.empty}>{t("sidebarEmpty")}</div>
  );
}
