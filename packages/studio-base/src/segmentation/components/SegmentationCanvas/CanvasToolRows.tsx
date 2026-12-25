// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import DragIndicatorIcon from "@mui/icons-material/DragIndicator";
import { Button, Stack, Tooltip } from "@mui/material";
import { memo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import {
  useCommandShortcut,
  useCommandShortcuts,
} from "@foxglove/studio-base/keybindings/KeybindingsContext";

import { BRUSH_RADIUS_MAX, BRUSH_RADIUS_MIN } from "./canvasMath";
import type { Brush } from "./canvasTypes";
import type { CreationTool } from "../../types";

const useStyles = makeStyles()((theme) => ({
  toolRow: {
    alignSelf: "flex-start",
    alignItems: "center",
    padding: theme.spacing(0.25),
    borderRadius: theme.shape.borderRadius,
    backgroundColor: theme.palette.background.paper,
    border: `1px solid ${theme.palette.divider}`,
    boxShadow: theme.shadows[2],
    "& .MuiButton-root": { textTransform: "none", minWidth: 0 },
  },
  handle: {
    display: "flex",
    cursor: "grab",
    touchAction: "none",
    userSelect: "none",
    color: theme.palette.text.secondary,
    "&:active": { cursor: "grabbing" },
  },
  toolKey: {
    marginLeft: 4,
    opacity: 0.7,
    fontFamily: theme.typography.fontMonospace,
    fontSize: theme.typography.caption.fontSize,
  },
  toolLabel: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    paddingInline: 4,
    fontSize: theme.typography.caption.fontSize,
    "& input": { width: 80, accentColor: theme.palette.primary.main },
  },
}));

export type ToolRowActions = {
  switchTool: (tool: CreationTool) => void;
  setBrushMode: (mode: Brush["mode"]) => void;
  setBrushRadius: (radius: number) => void;
  /** Gives keyboard focus back to the viewport (after a slider drag). */
  refocusViewport: () => void;
  convertToPolygons: () => void;
  convertToMask: () => void;
};

/** The first key bound to a command, as a tool button shows it; nothing when it has none. */
function ToolKey({
  command,
  className,
}: {
  command: string;
  className: string;
}): React.JSX.Element {
  const key = useCommandShortcut(command)[0];
  return <span className={className}>{key}</span>;
}

/** Quick (SAM) / polygon selector while drawing a new shape; quick comes first. */
export const CreationToolRow = memo(function CreationToolRow({
  tool,
  actions,
}: {
  tool: CreationTool;
  actions: Pick<ToolRowActions, "switchTool">;
}): React.JSX.Element {
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  return (
    <Stack
      direction="row"
      spacing={0.5}
      role="radiogroup"
      aria-label={t("creationTool")}
      data-testid="creation-tools"
      className={classes.toolRow}
    >
      {(
        [
          ["quick", t("quickSam"), "segmentation.drawing.quick"],
          ["polygon", t("polygon"), "segmentation.drawing.polygon"],
        ] as const
      ).map(([value, label, command]) => (
        <Button
          key={value}
          size="small"
          role="radio"
          aria-checked={tool === value}
          variant={tool === value ? "contained" : "text"}
          data-creation-tool={value}
          onClick={() => {
            actions.switchTool(value);
          }}
        >
          {label} <ToolKey className={classes.toolKey} command={command} />
        </Button>
      ))}
    </Stack>
  );
});

function BrushControls({
  brush,
  actions,
}: {
  brush: Brush;
  actions: Pick<ToolRowActions, "setBrushMode" | "setBrushRadius" | "refocusViewport">;
}): React.JSX.Element {
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const toggle = useCommandShortcut("segmentation.brush.toggle").join(" / ");
  const sizes = useCommandShortcuts([
    "segmentation.brush.smaller",
    "segmentation.brush.larger",
  ]).join(" / ");
  return (
    <>
      {(
        [
          ["paint", t("brush"), "segmentation.brush.paint"],
          ["erase", t("eraser"), "segmentation.brush.erase"],
        ] as const
      ).map(([mode, label, command]) => (
        <Tooltip
          key={mode}
          describeChild
          title={toggle ? t("brushModeHint", { mode: label, keys: toggle }) : label}
        >
          <Button
            size="small"
            aria-pressed={brush.mode === mode}
            variant={brush.mode === mode ? "contained" : "text"}
            data-brush-mode={mode}
            onClick={() => {
              actions.setBrushMode(mode);
            }}
          >
            {label} <ToolKey className={classes.toolKey} command={command} />
          </Button>
        </Tooltip>
      ))}
      <Tooltip describeChild title={sizes ? t("brushSizeHint", { keys: sizes }) : t("brushSize")}>
        <label className={classes.toolLabel}>
          {t("size")}
          <input
            aria-label={t("brushSize")}
            type="range"
            min={BRUSH_RADIUS_MIN}
            max={BRUSH_RADIUS_MAX}
            value={brush.radius}
            onChange={(event) => {
              actions.setBrushRadius(Number(event.target.value));
            }}
            onPointerUp={actions.refocusViewport}
            onKeyDown={(event) => {
              // Numpad 1 with NumLock off reports End, which would drag the slider to its maximum.
              if (event.code === "Numpad1") {
                event.preventDefault();
              }
            }}
          />
          <span className={classes.toolKey}>{brush.radius}px</span>
        </label>
      </Tooltip>
    </>
  );
}

/** Brush and eraser for masks, and the explicit mask / polygon conversion. */
export const EditToolRow = memo(function EditToolRow({
  position,
  setPosition,
  brushActive,
  brush,
  observationKind,
  actions,
}: {
  position: { x: number; y: number };
  setPosition: (position: { x: number; y: number }) => void;
  brushActive: boolean;
  brush: Brush;
  observationKind: "mask" | "polygons" | undefined;
  actions: ToolRowActions;
}): React.JSX.Element {
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const drag = useRef<{ id: number; x: number; y: number } | undefined>(undefined);
  return (
    <Stack
      direction="row"
      spacing={0.5}
      data-testid="edit-tools"
      className={classes.toolRow}
      style={
        brushActive
          ? {
              transform: `translate(clamp(0px, ${position.x}px, 100cqw - 100%), clamp(0px, ${position.y}px, 100cqh - 100%))`,
              flexShrink: 0,
              overflowX: "auto",
              whiteSpace: "nowrap",
            }
          : undefined
      }
    >
      {brushActive && (
        <span
          className={classes.handle}
          title={t("moveBrushToolbar")}
          onPointerDown={(event) => {
            if (event.button !== 0 || drag.current) {
              return;
            }
            const row = event.currentTarget.parentElement!;
            const bounds = row.getBoundingClientRect();
            const parent = row.parentElement!.getBoundingClientRect();
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = {
              id: event.pointerId,
              x: event.clientX - bounds.left + parent.left,
              y: event.clientY - bounds.top + parent.top,
            };
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (start?.id !== event.pointerId) {
              return;
            }
            setPosition({ x: event.clientX - start.x, y: event.clientY - start.y });
          }}
          onLostPointerCapture={() => {
            drag.current = undefined;
          }}
        >
          <DragIndicatorIcon fontSize="small" />
        </span>
      )}
      {brushActive && <BrushControls brush={brush} actions={actions} />}
      {observationKind === "mask" && (
        <Button size="small" data-tool="convert-to-polygons" onClick={actions.convertToPolygons}>
          {t("convertPolygons")}
        </Button>
      )}
      {observationKind === "polygons" && (
        <Tooltip describeChild title={t("rasterizeHint")}>
          <Button size="small" data-tool="convert-to-mask" onClick={actions.convertToMask}>
            {t("convertMask")}
          </Button>
        </Tooltip>
      )}
    </Stack>
  );
});
