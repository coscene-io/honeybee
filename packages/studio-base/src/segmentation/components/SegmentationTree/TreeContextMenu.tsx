// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Menu, MenuItem, Stack, Typography } from "@mui/material";
import { memo, useId } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import type { ActionAvailability, ContextMenuAvailability } from "./treeLogic";
import type { TreeMenu } from "./treeTypes";

const useStyles = makeStyles()((theme) => ({
  itemContent: {
    alignItems: "flex-start",
    gap: theme.spacing(0.25),
  },
  reason: {
    lineHeight: 1.2,
  },
}));

export type TreeMenuActions = {
  close: () => void;
  focus: (menu: TreeMenu) => void;
  rename: (menu: TreeMenu) => void;
  merge: (menu: TreeMenu) => void;
  move: (menu: TreeMenu) => void;
  togglePin: (menu: TreeMenu) => void;
  drawAnother: (menu: TreeMenu) => void;
  deleteNode: (menu: TreeMenu, scope: "frame" | "all") => void;
  deleteClass: (menu: TreeMenu) => void;
};

type TreeContextMenuProps = {
  menu: TreeMenu | undefined;
  availability: ContextMenuAvailability | undefined;
  /** Whether the menu's node is pinned. */
  pinned: boolean;
  actions: TreeMenuActions;
};

/** Per-node actions: focus, rename, merge, move, pin, draw another polygon, delete. */
export const TreeContextMenu = memo(function TreeContextMenu({
  menu,
  availability,
  pinned,
  actions,
}: TreeContextMenuProps): React.JSX.Element {
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const menuId = useId();
  const type = menu?.node.type;
  const focusLabel =
    availability?.isFocused === true
      ? t("clearFocus")
      : type === "class"
        ? t("focusClass")
        : type === "instance"
          ? t("focusInstance")
          : t("focusPolygon");
  const renderItem = (
    key: string,
    label: string,
    onClick: () => void,
    itemAvailability?: ActionAvailability,
  ): React.JSX.Element => {
    const disabled = itemAvailability?.disabled === true;
    const reason =
      disabled && itemAvailability.reasonKey ? t(itemAvailability.reasonKey) : undefined;
    const reasonId = reason ? `${menuId}-${key}` : undefined;
    return (
      <MenuItem
        key={key}
        disabled={disabled}
        aria-label={reason ? label : undefined}
        aria-describedby={reasonId}
        onClick={onClick}
      >
        {reason ? (
          <Stack className={classes.itemContent}>
            <span>{label}</span>
            <Typography
              id={reasonId}
              variant="caption"
              color="text.secondary"
              className={classes.reason}
            >
              {reason}
            </Typography>
          </Stack>
        ) : (
          label
        )}
      </MenuItem>
    );
  };
  return (
    <Menu
      open={menu != undefined}
      onClose={actions.close}
      anchorReference="anchorPosition"
      anchorPosition={menu ? { top: menu.y, left: menu.x } : undefined}
    >
      {renderItem("focus", focusLabel, () => {
        if (menu) {
          actions.focus(menu);
        }
      })}
      {menu &&
        type !== "polygon" &&
        renderItem("rename", type === "class" ? t("renameClass") : t("renameInstance"), () => {
          actions.rename(menu);
        })}
      {menu &&
        availability?.showMerge === true &&
        renderItem(
          "merge",
          t("mergeIntoInstanceMenu"),
          () => {
            actions.merge(menu);
          },
          availability.merge,
        )}
      {type !== "polygon" &&
        renderItem(
          "move",
          t("moveClassMenu"),
          () => {
            if (menu) {
              actions.move(menu);
            }
          },
          availability?.move,
        )}
      {menu &&
        type !== "polygon" &&
        renderItem("pin", pinned ? t("unpinNode") : t("pinNode"), () => {
          actions.togglePin(menu);
        })}
      {menu &&
        type === "polygon" &&
        renderItem(
          "draw-another",
          t("drawAnotherPolygon"),
          () => {
            actions.drawAnother(menu);
          },
          availability?.drawAnother,
        )}
      {menu && type === "instance"
        ? [
            renderItem(
              "delete-current-frame",
              t("deleteInstanceCurrentFrame"),
              () => {
                actions.deleteNode(menu, "frame");
              },
              availability?.deleteCurrentFrame,
            ),
            renderItem(
              "delete-all-frames",
              t("deleteInstanceAllFrames"),
              () => {
                actions.deleteNode(menu, "all");
              },
              availability?.deleteAllFrames,
            ),
          ]
        : renderItem(
            "delete-node",
            type === "class" ? t("deleteAllInstances") : t("deletePolygon"),
            () => {
              if (menu) {
                actions.deleteNode(menu, "all");
              }
            },
            type === "class" ? availability?.deleteAllInstances : availability?.deletePolygon,
          )}
      {menu &&
        type === "class" &&
        renderItem(
          "delete-class",
          t("deleteClassAllInstances"),
          () => {
            actions.deleteClass(menu);
          },
          availability?.deleteClass,
        )}
    </Menu>
  );
});
