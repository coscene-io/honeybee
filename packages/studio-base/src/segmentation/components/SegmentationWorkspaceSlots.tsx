// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useSnackbar } from "notistack";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useStore, type StoreApi } from "zustand";
import { useShallow } from "zustand/react/shallow";

import {
  useWorkspaceSlot,
  type LeftSidebarSlotItem,
  type MomentValueRenderer,
  type PlaybackStepOverride,
  type ShortcutColumn,
} from "@foxglove/studio-base/context/WorkspaceSlots";
import { useKeybindingContribution } from "@foxglove/studio-base/keybindings/KeybindingsContext";
import { getBrowserSession } from "@foxglove/studio-base/util/browserSession";

import { useBodyBrushKeys } from "../bodyBrushKeys";
import { segmentationPlaybackStep, useSegmentationStepLabel } from "../cameraFrames";
import { useSegmentationEnabled } from "../featureFlag";
import { SEGMENTATION_KEYBINDINGS } from "../keybindings";
import { cancelPropagationReplay } from "../propagationAutoplay";
import { useSegmentationHost, useSegmentationSession } from "../segmentationHostContext";
import { takeProfileSwitchNotice } from "../segmentationProfile";
import { getSegmentationShortcuts } from "../shortcuts";
import type { SegmentationStore } from "../types";
import {
  ActiveMomentReference,
  selectMomentReferenceRuntime,
  SpatialReferenceValue,
} from "./ActiveMomentReference";
import { GlobalPropagationLock } from "./GlobalPropagationLock";
import { resolveSpatialReference } from "./MomentReferencePicker";
import { MomentReferenceSaveDialog } from "./MomentReferenceSaveDialog";
import { SegmentationAppBarControls } from "./SegmentationAppBarControls";
import { SegmentationSidebar } from "./SegmentationSidebar";
import { SubmissionNotices } from "./SubmissionNotices";

const SLOT_ID = "segmentation";

const renderMomentValue: MomentValueRenderer = ({ value, highlight }) =>
  value.startsWith("spatial://") ? (
    <SpatialReferenceValue value={value} highlight={highlight} />
  ) : undefined;

function MomentReferenceSearchLabels({ store }: { store: StoreApi<SegmentationStore> }): ReactNull {
  const { t } = useTranslation("segmentation");
  const targets = useStore(
    store,
    useShallow(({ document }) =>
      document
        ? { record: document.record, classes: document.classes, instances: document.instances }
        : undefined,
    ),
  );
  const labelForValue = useCallback(
    (value: string) => resolveSpatialReference(value, targets, t),
    [targets, t],
  );
  useWorkspaceSlot("momentValueSearchLabels", SLOT_ID, labelForValue);
  return ReactNull;
}

/**
 * The slot registrations of the segmentation editor (app bar entry, "Space" tab, camera step
 * override, shortcut column) and the propagation lock. Loaded on demand by
 * `SegmentationWorkspaceExtension` once the rollout flag is on.
 */
export function SegmentationWorkspaceSlots(): React.JSX.Element {
  const { t } = useTranslation("segmentation");
  const host = useSegmentationHost();
  const annotating = useSegmentationSession((state) => state.open);
  useBodyBrushKeys({ active: annotating });
  useKeybindingContribution(SLOT_ID, SEGMENTATION_KEYBINDINGS);
  const referenceRuntime = useSegmentationSession(selectMomentReferenceRuntime);
  // Annotations are read and saved only through the AnnotationService: a cloud record is needed.
  const annotatable = useSegmentationEnabled();

  const sidebarItem = useMemo<LeftSidebarSlotItem | undefined>(
    () =>
      annotatable
        ? { key: "space", item: { title: t("spaceSidebar"), component: SegmentationSidebar } }
        : undefined,
    [annotatable, t],
  );
  useWorkspaceSlot("leftSidebarItems", SLOT_ID, sidebarItem);
  useWorkspaceSlot("appBarItems", SLOT_ID, SegmentationAppBarControls);
  useWorkspaceSlot("momentValueRenderers", SLOT_ID, renderMomentValue);
  useWorkspaceSlot("momentValueAdornments", SLOT_ID, ActiveMomentReference);

  const cancelReplay = useCallback(() => {
    cancelPropagationReplay(host.session);
  }, [host]);
  useWorkspaceSlot("pauseOnScrub", SLOT_ID, annotating ? cancelReplay : undefined);

  const stepCamera = useSegmentationStepLabel();
  const playbackStep = useMemo<PlaybackStepOverride | undefined>(
    () =>
      stepCamera == undefined
        ? undefined
        : {
            backwardLabel: t("seekBackwardCamera", { camera: stepCamera }),
            forwardLabel: t("seekForwardCamera", { camera: stepCamera }),
            step: (direction, modifiers, seek, clockNs, isPlaybackCurrent) =>
              segmentationPlaybackStep(
                host,
                direction,
                modifiers,
                seek,
                clockNs,
                isPlaybackCurrent,
              ),
          },
    [host, stepCamera, t],
  );
  useWorkspaceSlot("playbackStep", SLOT_ID, playbackStep);

  const shortcutColumn = useMemo<ShortcutColumn | undefined>(() => {
    if (!annotating) {
      return undefined;
    }
    const { sections } = getSegmentationShortcuts(navigator.userAgent, {
      drag: t("shortcutDrag"),
      click: t("shortcutClick"),
      numpadOne: t("shortcutNumpadOne"),
    });
    return {
      title: t("shortcutColumnTitle"),
      sections: sections.map((section) => ({
        title: t(section.titleKey),
        rows: section.rows.map((row) => ({ label: t(row.labelKey), keys: row.keys })),
      })),
    };
  }, [annotating, t]);
  useWorkspaceSlot("shortcutColumns", SLOT_ID, shortcutColumn);

  // Annotation is fixed to one transcode quality and switches the page to it: say so once the page
  // is back.
  const { enqueueSnackbar } = useSnackbar();
  useEffect(() => {
    const notice = takeProfileSwitchNotice();
    if (notice) {
      enqueueSnackbar(
        t(notice.exact ? "annotationProfileSwitched" : "annotationProfileNearest", {
          height: notice.height,
        }),
        {
          variant: "info",
        },
      );
    }
  }, [enqueueSnackbar, t]);

  // First time an open editing session produces a staged change, remind the user that edits stay
  // local until submitted from the top bar. Shown once per session so it never spams.
  const activeRuntime = useSegmentationSession((state) => (state.open ? state.runtime : undefined));
  const remindedRuntimeRef = useRef<object | undefined>(undefined);
  useEffect(() => {
    if (!activeRuntime) {
      remindedRuntimeRef.current = undefined;
      return;
    }
    return activeRuntime.store.subscribe((state, previous) => {
      if (
        remindedRuntimeRef.current !== activeRuntime &&
        previous.stagedOperations.length === 0 &&
        state.stagedOperations.length > 0
      ) {
        remindedRuntimeRef.current = activeRuntime;
        enqueueSnackbar(t("stagedChangesToast"), {
          variant: "info",
          key: "segmentation-staged-reminder",
        });
      }
    });
  }, [activeRuntime, enqueueSnackbar, t]);

  // Staged edits, batches not saved yet (queued, submitting or failed), running propagation and
  // unfinished drawing drafts live only in memory: ask before the page goes away with them.
  // `SubmissionNotices` says in the app why, since the browser prompt cannot.
  const unsaved = useSyncExternalStore(host.registry.subscribe, host.registry.hasUnsavedWork);
  const hasDraft = useSegmentationSession((state) => state.open && state.draftHistory != undefined);
  const hasUnsaved = unsaved || hasDraft;
  useEffect(() => {
    // Electron has no browser recovery flow; preventing unload there can block window close.
    if (!hasUnsaved || getBrowserSession() == undefined) {
      return;
    }
    const confirmLeave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- Required by older supported browsers.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", confirmLeave);
    return () => {
      window.removeEventListener("beforeunload", confirmLeave);
    };
  }, [hasUnsaved]);

  return (
    <>
      {referenceRuntime && <MomentReferenceSearchLabels store={referenceRuntime.store} />}
      <GlobalPropagationLock />
      <SubmissionNotices />
      <MomentReferenceSaveDialog slotId={SLOT_ID} />
    </>
  );
}
