// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Button, Tooltip } from "@mui/material";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { ShortcutHint } from "@foxglove/studio-base/components/PlaybackControls/keyboardShortcuts";
import { useCommandShortcut } from "@foxglove/studio-base/keybindings/KeybindingsContext";

import {
  FAB_SIZE,
  FLOATING_EDGE,
  FLOATING_GAP,
  QUEUE_PANEL_WIDTH,
  RESET_VIEW_MAX_WIDTH,
  WORKBENCH_CONTAINER,
  floatingSurface,
} from "../floatingLayout";

/** Narrowest canvas with room for the button left of the view tools toggle. */
const ROOM_BESIDE_TOOLBOX =
  FLOATING_EDGE + FAB_SIZE + FLOATING_GAP + RESET_VIEW_MAX_WIDTH + FLOATING_EDGE;
/** Narrowest canvas with room for the button left of the submit queue panel. */
const ROOM_BESIDE_QUEUE = QUEUE_PANEL_WIDTH + FLOATING_GAP + RESET_VIEW_MAX_WIDTH + FLOATING_EDGE;

const useStyles = makeStyles()((theme) => ({
  place: { position: "absolute", bottom: FLOATING_EDGE, zIndex: 6 },
  // Just left of the view tools toggle, on the same baseline.
  // Too narrow a canvas hides it rather than clip it; Fit in the view tools and F remain.
  besideToolbox: {
    right: FLOATING_EDGE + FAB_SIZE + FLOATING_GAP,
    [`@container ${WORKBENCH_CONTAINER} (max-width: ${ROOM_BESIDE_TOOLBOX}px)`]: {
      display: "none",
    },
  },
  // The queue panel covers the toggle: stay just left of the panel, while there is room.
  besideQueue: {
    right: `calc(min(${QUEUE_PANEL_WIDTH}px, 100%) + ${FLOATING_GAP}px)`,
    [`@container ${WORKBENCH_CONTAINER} (max-width: ${ROOM_BESIDE_QUEUE}px)`]: {
      display: "none",
    },
  },
  // A longer translation is cut rather than outgrow the room the placement reserves.
  label: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" },
  button: {
    "&&": {
      height: FAB_SIZE,
      maxWidth: RESET_VIEW_MAX_WIDTH,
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
  const fitKeys = useCommandShortcut("segmentation.view.fit");
  const title =
    lock === "propagating" ? (
      ""
    ) : lock === "loading" ? (
      t("resetViewLockedLoading")
    ) : (
      <ShortcutHint label={t("resetView")} keys={fitKeys} />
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
          <span className={classes.label}>{t("resetView")}</span>
        </Button>
      </span>
    </Tooltip>
  );
}
