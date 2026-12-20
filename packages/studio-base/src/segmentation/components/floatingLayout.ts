// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { Theme } from "@mui/material";
import type { CSSObject } from "tss-react";

/**
 * Sizes of what floats over an annotation canvas's bottom right: the view tools toggle, the reset
 * view button and the submit queue panel. They place themselves against each other, so they live
 * here together; every value is in CSS px.
 */

/** Inset of the floating controls from the canvas's edges. */
export const FLOATING_EDGE = 12;

/** Gap between two floating controls side by side. */
export const FLOATING_GAP = 8;

/** Side of the square view tools toggle. */
export const FAB_SIZE = 40;

/**
 * Widest the reset view button gets; a longer label is cut with an ellipsis. Fits "Reset view"
 * (about 92 px) and "重置视图" (about 75 px) at the body font with room to spare.
 */
export const RESET_VIEW_MAX_WIDTH = 112;

/**
 * Width of the submit queue side panel; it never exceeds the canvas. The reset view button
 * places itself left of the panel and hides by this value: change them together.
 */
export const QUEUE_PANEL_WIDTH = 340;

/** Container name of the workbench root, which the reset view button's placement queries. */
export const WORKBENCH_CONTAINER = "segmentation-workbench";

/** The paper card look shared by the floating buttons. */
export function floatingSurface(theme: Theme): CSSObject {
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
