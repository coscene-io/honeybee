// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import PlayCircleOutlineIcon from "@mui/icons-material/PlayCircleOutlined";
import { Popover, Tooltip } from "@mui/material";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";

import ToolbarIconButton from "@foxglove/studio-base/components/PanelToolbar/ToolbarIconButton";

import { buildCanvasPropagationScope } from "../propagationSeeds";
import type { SegmentationRuntime, SegmentationSurface } from "../runtime";
import { useSegmentationHost, useSegmentationSession } from "../segmentationHostContext";
import { PropagationForm } from "./PropagationForm";

/**
 * Propagation for one image panel. The service takes every instance of one canvas in a single
 * request and cannot cross canvases, so the form is scoped to this canvas's current frame.
 */
export function SegmentationPropagateButton({
  panelId,
}: {
  panelId: string;
}): React.JSX.Element | undefined {
  const session = useSegmentationSession((state) => state);
  const surface = session.surfaces[panelId];
  return session.open && session.runtime && surface ? (
    <CanvasPropagate
      runtime={session.runtime}
      panelId={panelId}
      surface={surface}
      focused={session.panelId === panelId}
    />
  ) : undefined;
}

/** The annotation viewport laid over the image panel with this id. */
function focusPanelViewport(panelId: string): void {
  const overlay = Array.from(
    globalThis.document.querySelectorAll<HTMLElement>(
      '[data-testid="segmentation-native-overlay"]',
    ),
  ).find((element) => element.dataset.panelId === panelId);
  overlay
    ?.querySelector<HTMLElement>('[data-testid="segmentation-viewport"]')
    ?.focus({ preventScroll: true });
}

function CanvasPropagate({
  runtime,
  panelId,
  surface,
  focused,
}: {
  runtime: SegmentationRuntime;
  panelId: string;
  surface: SegmentationSurface;
  focused: boolean;
}): React.JSX.Element {
  const { t } = useTranslation("segmentation");
  const host = useSegmentationHost();
  const [anchor, setAnchor] = useState<HTMLElement>();
  const document = useStore(runtime.store, (state) => state.document);
  const locked = useStore(runtime.store, (state) =>
    ["running", "stopping"].includes(state.propagation.status),
  );
  const drawing = useStore(runtime.store, (state) => state.drawing != undefined);
  const strokeInProgress = useSegmentationSession((state) => state.strokeFrameId != undefined);
  const frameReady = useStore(
    runtime.store,
    (state) =>
      surface.sourceReady &&
      surface.frameId != undefined &&
      !state.loading &&
      state.isFrameReady(surface.frameId),
  );
  const scope = useMemo(
    () => buildCanvasPropagationScope(document, surface.frameId),
    [document, surface.frameId],
  );
  const reason = locked
    ? t("propagationBusy")
    : !focused && (drawing || strokeInProgress)
      ? t("finishDrawingBeforeSwitch")
      : !frameReady
        ? t("frameLoading")
        : !scope || scope.seeds.length === 0
          ? t("noSeedsOnFrame")
          : undefined;
  const open = anchor != undefined;
  return (
    <>
      <Tooltip title={reason ?? t("propagate")}>
        <span>
          <ToolbarIconButton
            title={undefined}
            aria-label={t("propagate")}
            aria-haspopup="dialog"
            aria-expanded={open}
            disabled={reason != undefined && !(locked && open)}
            onClick={(event) => {
              const target = event.currentTarget;
              const session = host.session.getState();
              const state = runtime.store.getState();
              if (session.panelId !== panelId && surface.frameId != undefined) {
                if (state.drawing != undefined || session.strokeFrameId != undefined) {
                  return;
                }
                host.session.setState({ panelId });
                state.setCurrentFrame(surface.frameId);
              }
              setAnchor(target);
            }}
          >
            <PlayCircleOutlineIcon />
          </ToolbarIconButton>
        </span>
      </Tooltip>
      <Popover
        open={open}
        anchorEl={anchor}
        // Focus goes back to the canvas this button belongs to, so brush keys keep working.
        disableRestoreFocus
        slotProps={{
          paper: { sx: { width: 320, maxWidth: "calc(100vw - 24px)", p: 2 } },
          transition: {
            onExited: () => {
              focusPanelViewport(panelId);
            },
          },
        }}
        onClose={() => {
          setAnchor(undefined);
        }}
        anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
        transformOrigin={{ vertical: "top", horizontal: "right" }}
      >
        <div role="dialog" aria-label={t("propagate")}>
          <PropagationForm
            store={runtime.store}
            scope={scope}
            sourceReady={surface.sourceReady}
            onStarted={() => {
              setAnchor(undefined);
            }}
          />
        </div>
      </Popover>
    </>
  );
}
