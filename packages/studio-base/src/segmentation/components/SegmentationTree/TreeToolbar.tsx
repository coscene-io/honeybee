// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Box, Button, ToggleButton, ToggleButtonGroup, Tooltip, Typography } from "@mui/material";
import type { MouseEvent } from "react";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { useCommandShortcut } from "@foxglove/studio-base/keybindings/KeybindingsContext";

import type { ActionAvailability, ToolbarAvailability } from "./treeLogic";
import type { SegmentationStore } from "../../types";

const useStyles = makeStyles()((theme) => ({
  header: {
    display: "flex",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: theme.spacing(1),
  },
  headerCount: {
    color: theme.palette.text.secondary,
    fontSize: 12,
    whiteSpace: "nowrap",
  },
  viewModes: {
    width: "100%",
    display: "flex",
    gap: theme.spacing(0.75),
    "& .MuiToggleButton-root": {
      flex: 1,
      minHeight: 0,
      height: 26,
      margin: 0,
      padding: theme.spacing(0, 1),
      border: 0,
      borderRadius: "4px !important",
      backgroundColor: theme.palette.action.hover,
      fontSize: 12,
      textTransform: "none",
      fontWeight: 500,
      color: theme.palette.text.secondary,
      "&.Mui-selected": {
        backgroundColor: theme.palette.primary.main,
        color: theme.palette.primary.contrastText,
        "&:hover": { backgroundColor: theme.palette.primary.dark },
      },
    },
  },
  toolRow: {
    display: "grid",
    gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
    gap: theme.spacing(0.75),
    "& .MuiButton-root": {
      textTransform: "none",
      width: "100%",
      minWidth: 0,
      minHeight: 0,
      height: 26,
      padding: theme.spacing(0, 0.5),
      fontSize: 12,
      borderColor: theme.palette.divider,
      color: theme.palette.text.secondary,
    },
  },
  gridTooltipAnchor: {
    display: "flex",
    minWidth: 0,
  },
  inlineTooltipAnchor: {
    display: "inline-flex",
  },
  secondaryTools: {
    display: "flex",
    flexWrap: "wrap",
    gap: theme.spacing(0.75),
    "& .MuiButton-root": { minHeight: 0, height: 24, fontSize: 12 },
  },
}));

export type TreeToolbarActions = {
  setViewMode: (mode: SegmentationStore["viewMode"]) => void;
  beginCreation: () => void;
  openMerge: () => void;
  openDelete: () => void;
  toggleSelecting: () => void;
  toggleEditing: (event: MouseEvent<HTMLElement>) => void;
  clearFocus: () => void;
};

type TreeToolbarProps = {
  instanceCount: number;
  viewMode: SegmentationStore["viewMode"];
  hasFocus: boolean;
  editing: boolean;
  selecting: boolean;
  disabled: boolean;
  hardLocked: boolean;
  availability: ToolbarAvailability;
  hintId: string;
  actions: TreeToolbarActions;
  /** Opens the delete-frames dialog (annotations of a span of frames). */
  onDeleteFrames: () => void;
};

/** Header, display modes and the tree-wide action buttons. */
export const TreeToolbar = memo(function TreeToolbar(props: TreeToolbarProps): React.JSX.Element {
  const { instanceCount, viewMode, hasFocus, editing, selecting, disabled, hardLocked } = props;
  const { availability, hintId, actions, onDeleteFrames } = props;
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const original = useCommandShortcut("segmentation.view.toggleOriginal").join(" / ");
  const eraser = useCommandShortcut("segmentation.brush.erase").join(" / ");
  const reasonOf = (item: ActionAvailability): string =>
    item.disabled && item.reasonKey ? t(item.reasonKey) : "";
  return (
    <>
      <Box className={classes.header}>
        <Typography variant="subtitle1">{t("instances")}</Typography>
        <Typography className={classes.headerCount} component="span">
          {t("instanceCount", { instanceCount })}
        </Typography>
      </Box>
      <ToggleButtonGroup
        exclusive
        size="small"
        className={classes.viewModes}
        value={viewMode}
        aria-label={t("annotationDisplay")}
        onChange={(_event, value: SegmentationStore["viewMode"] | ReactNull) => {
          if (value && !disabled) {
            actions.setViewMode(value);
          }
        }}
        disabled={disabled}
      >
        <ToggleButton
          value="original"
          title={original ? `${t("toggleOriginal")} (${original})` : t("toggleOriginal")}
        >
          {t("original")}
        </ToggleButton>
        <ToggleButton
          value="instance"
          disabled={!hasFocus}
          aria-describedby={!hasFocus ? hintId : undefined}
        >
          {t("instance")}
        </ToggleButton>
        <ToggleButton value="all">{t("all")}</ToggleButton>
      </ToggleButtonGroup>
      {!hasFocus && (
        <Typography id={hintId} variant="caption" color="text.secondary">
          {t("instanceViewNeedsSelection")}
        </Typography>
      )}
      {!editing && !disabled && viewMode !== "original" && (
        <Typography variant="caption" color="text.secondary">
          {[t("maskEditHint"), eraser && t("maskEraseHint", { keys: eraser })]
            .filter(Boolean)
            .join(" ")}
        </Typography>
      )}
      <Box className={classes.toolRow}>
        <Tooltip title={reasonOf(availability.newAction)}>
          <span className={classes.gridTooltipAnchor}>
            <Button
              size="small"
              variant="outlined"
              disabled={availability.newAction.disabled}
              onClick={actions.beginCreation}
            >
              {t("new")}
            </Button>
          </span>
        </Tooltip>
        <Tooltip title={reasonOf(availability.mergeAction)}>
          <span className={classes.gridTooltipAnchor}>
            <Button
              size="small"
              variant="outlined"
              disabled={availability.mergeAction.disabled}
              onClick={actions.openMerge}
            >
              {t("merge")}
            </Button>
          </span>
        </Tooltip>
        <Tooltip title={reasonOf(availability.deleteAction)}>
          <span className={classes.gridTooltipAnchor}>
            <Button
              size="small"
              variant="outlined"
              disabled={availability.deleteAction.disabled}
              onClick={actions.openDelete}
            >
              {t("delete")}
            </Button>
          </span>
        </Tooltip>
        <Button
          size="small"
          variant="outlined"
          disabled={hardLocked}
          aria-pressed={selecting}
          onClick={actions.toggleSelecting}
        >
          {t("select")}
        </Button>
      </Box>
      <Box className={classes.secondaryTools}>
        <Tooltip title={reasonOf(availability.editAction)}>
          <span className={classes.inlineTooltipAnchor}>
            <Button
              size="small"
              variant={editing ? "contained" : "text"}
              disabled={availability.editAction.disabled}
              aria-pressed={editing}
              onClick={actions.toggleEditing}
            >
              {editing ? t("doneEditing") : t("edit")}
            </Button>
          </span>
        </Tooltip>
        <Tooltip title={reasonOf(availability.deleteFramesAction)}>
          <span className={classes.inlineTooltipAnchor}>
            <Button
              size="small"
              disabled={availability.deleteFramesAction.disabled}
              onClick={onDeleteFrames}
            >
              {t("deleteFrames")}
            </Button>
          </span>
        </Tooltip>
        {hasFocus && (
          <Button size="small" disabled={hardLocked} onClick={actions.clearFocus}>
            {t("clearFocus")}
          </Button>
        )}
      </Box>
    </>
  );
});
