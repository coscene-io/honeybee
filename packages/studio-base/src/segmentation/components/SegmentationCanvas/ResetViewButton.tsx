// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Button, Tooltip } from "@mui/material";
import type { Theme } from "@mui/material";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { ShortcutHint } from "@foxglove/studio-base/components/PlaybackControls/keyboardShortcuts";

import { SEGMENTATION_SHORTCUTS } from "../../shortcuts";
import { QUEUE_PANEL_WIDTH } from "../WorkflowControls";

/** Side of the square view tools toggle, in px. */
export const FAB_SIZE = 40;

/** Container name of the workbench root, which the button's placement queries. */
export const WORKBENCH_CONTAINER = "segmentation-workbench";

/** Room the button needs beside what holds the corner, in px: its width plus margins. */
const BUTTON_ROOM = 120;

/** The paper card look shared by the floating buttons at the canvas's bottom right. */
export function floatingSurface(theme: Theme): Record<string, unknown> {
  return {
    color: theme.palette.text.primary,
    backgroundColor: theme.palette.background.paper,
    border: `1px solid ${theme.palette.divider}`,
    borderRadius: 8,
    boxShadow: theme.shadows[4],
    // The hover tint is translucent: lay it over the paper, or the card turns see-through.
    "&:hover": {
      backgroundColor: theme.palette.background.paper,
      backgroundImage: `linear-gradient(${theme.palette.action.hover}, ${theme.palette.action.hover})`,
    },
  };
}

const useStyles = makeStyles()((theme) => ({
  place: { position: "absolute", bottom: theme.spacing(1.5), zIndex: 6 },
  // Just left of the view tools toggle, on the same baseline.
  // Too narrow a canvas hides it rather than clip it; Fit in the view tools and F remain.
  besideToolbox: {
    right: `calc(${theme.spacing(1.5)} + ${FAB_SIZE}px + ${theme.spacing(1)})`,
    [`@container ${WORKBENCH_CONTAINER} (max-width: ${FAB_SIZE + 2 * 12 + BUTTON_ROOM}px)`]: {
      display: "none",
    },
  },
  // The queue panel covers the toggle: stay just left of the panel, while there is room.
  besideQueue: {
    right: `calc(min(${QUEUE_PANEL_WIDTH}px, 100%) + ${theme.spacing(1.5)})`,
    [`@container ${WORKBENCH_CONTAINER} (max-width: ${QUEUE_PANEL_WIDTH + BUTTON_ROOM}px)`]: {
      display: "none",
    },
  },
  button: {
    "&&": {
      height: FAB_SIZE,
      paddingInline: theme.spacing(1.5),
      textTransform: "none",
      whiteSpace: "nowrap",
      ...floatingSurface(theme),
      "&.Mui-disabled": { color: theme.palette.text.disabled },
    },
  },
}));

/** Why the view cannot be moved now; undefined when it can. */
export type NavigationLock = "loading" | "propagating";

/**
 * Back to the fitted view of the Image panel under the annotation overlay, shown while that view is
 * zoomed or panned. Named like the panel's own button, which the overlay covers; the view tools'
 * Fit (F) does the same, hence the shortcut in its tooltip.
 */
export function ResetViewButton({
  lock,
  beside,
  onReset,
}: {
  /**
   * Propagation gets no tooltip of its own: the global propagation lock covers the whole app
   * (inert, so nothing under it can open a tooltip) and its bar already says what is running.
   */
  lock: NavigationLock | undefined;
  /** What sits at the canvas's bottom right: the view tools toggle, or the submit queue panel. */
  beside: "toolbox" | "queue";
  onReset: () => void;
}): React.JSX.Element {
  const { classes, cx } = useStyles();
  const { t } = useTranslation("segmentation");
  const title =
    lock === "propagating" ? (
      ""
    ) : lock === "loading" ? (
      t("resetViewLockedLoading")
    ) : (
      <ShortcutHint label={t("resetView")} keys={SEGMENTATION_SHORTCUTS.fit} />
    );
  return (
    <Tooltip placement="top" title={title}>
      {/* A disabled button fires no pointer events; the span keeps the tooltip working. */}
      <span
        className={cx(
          classes.place,
          beside === "queue" ? classes.besideQueue : classes.besideToolbox,
        )}
        data-beside={beside}
      >
        <Button
          className={classes.button}
          disabled={lock != undefined}
          data-tool="reset-view"
          onClick={onReset}
        >
          {t("resetView")}
        </Button>
      </span>
    </Tooltip>
  );
}
