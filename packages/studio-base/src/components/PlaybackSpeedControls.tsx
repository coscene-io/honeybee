// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import ArrowDropDownIcon from "@mui/icons-material/ArrowDropDown";
import CheckIcon from "@mui/icons-material/Check";
import { Button, Menu, MenuItem, Tooltip } from "@mui/material";
import { debounce } from "@mui/material/utils";
import { useCallback, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { useMessagePipeline } from "@foxglove/studio-base/components/MessagePipeline";
import {
  SHORTCUTS,
  ShortcutHint,
} from "@foxglove/studio-base/components/PlaybackControls/keyboardShortcuts";
import { inputOwnerProps } from "@foxglove/studio-base/components/inputOwnership";
import {
  formatPlaybackSpeed,
  PLAYBACK_SPEED_OPTIONS,
} from "@foxglove/studio-base/components/playbackSpeed";
import {
  WorkspaceContextStore,
  useWorkspaceStore,
} from "@foxglove/studio-base/context/Workspace/WorkspaceContext";
import { useWorkspaceActions } from "@foxglove/studio-base/context/Workspace/useWorkspaceActions";

const selectPlaybackSpeed = (store: WorkspaceContextStore) => store.playbackControls.speed;
const OPTION_HEIGHT_PX = 32;
const MENU_HEIGHT_PX = OPTION_HEIGHT_PX * 7;
const VIEWPORT_MARGIN_PX = 8;

type MenuPlacement = {
  anchorEl: HTMLElement;
  openAbove: boolean;
  maxHeight: number;
};

function getMenuPlacement(anchorEl: HTMLElement): MenuPlacement {
  const { ownerDocument } = anchorEl;
  const viewportHeight =
    ownerDocument.defaultView?.innerHeight ?? ownerDocument.documentElement.clientHeight;
  const rect = anchorEl.getBoundingClientRect();
  const below = viewportHeight - rect.bottom - VIEWPORT_MARGIN_PX;
  const above = rect.top - VIEWPORT_MARGIN_PX;
  // Prefer below. If neither side fits all seven rows, use the larger side and scroll.
  const openAbove = below < MENU_HEIGHT_PX && above > below;
  return { anchorEl, openAbove, maxHeight: Math.max(0, Math.floor(openAbove ? above : below)) };
}

const useStyles = makeStyles()((theme) => ({
  button: {
    padding: theme.spacing(0.625, 0.5),
    backgroundColor: "transparent",
    minWidth: "auto",
    fontSize: 12,
    fontVariantNumeric: "tabular-nums",
    fontWeight: 500,

    ":hover": {
      backgroundColor: theme.palette.action.hover,
    },
  },
  menuPaper: {
    height: MENU_HEIGHT_PX,
    minWidth: 104,
    overflowY: "auto",
    overscrollBehavior: "contain",
  },
  option: {
    height: OPTION_HEIGHT_PX,
    justifyContent: "space-between",
    gap: theme.spacing(1),
    fontVariantNumeric: "tabular-nums",
  },
}));

function PlaybackSpeedControls(props: { disabled?: boolean }): React.JSX.Element {
  const { classes } = useStyles();
  const menuId = useId();
  const [menu, setMenu] = useState<MenuPlacement>();
  const anchorEl = menu?.anchorEl;
  const open = menu != undefined;
  const speed = useWorkspaceStore(selectPlaybackSpeed);
  const setPlaybackSpeed = useMessagePipeline(useCallback((state) => state.setPlaybackSpeed, []));
  const { t } = useTranslation("general");
  const label = t("playbackSpeed");
  const {
    playbackControlActions: { setSpeed },
  } = useWorkspaceActions();

  useEffect(() => {
    if (setPlaybackSpeed) {
      setPlaybackSpeed(speed);
    }
  }, [speed, setPlaybackSpeed]);

  useEffect(() => {
    if (!anchorEl) {
      return;
    }
    const view = anchorEl.ownerDocument.defaultView;
    // The timeline adjusts its height on the next frame after a window resize.
    const reposition = debounce(() => {
      setMenu(getMenuPlacement(anchorEl));
    });
    view?.addEventListener("resize", reposition);
    return () => {
      view?.removeEventListener("resize", reposition);
      reposition.clear();
    };
  }, [anchorEl]);

  const handleClose = () => {
    setMenu(undefined);
  };

  return (
    <>
      <Tooltip describeChild title={<ShortcutHint label={label} keys={SHORTCUTS.playbackSpeed} />}>
        <Button
          className={classes.button}
          id="playback-speed-button"
          aria-label={`${label} ${formatPlaybackSpeed(speed)}`}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          onClick={(event) => {
            setMenu(getMenuPlacement(event.currentTarget));
          }}
          data-testid="PlaybackSpeedControls-Dropdown"
          disabled={props.disabled}
          variant="text"
          color="inherit"
        >
          {formatPlaybackSpeed(speed)}
          <ArrowDropDownIcon fontSize="small" />
        </Button>
      </Tooltip>
      {/* Unmount on close so even a quick reopen starts on the selected speed. */}
      {open && (
        <Menu
          data-tourid="playback-speed-controls"
          open
          anchorEl={anchorEl}
          onClose={handleClose}
          marginThreshold={VIEWPORT_MARGIN_PX}
          anchorOrigin={{ vertical: menu.openAbove ? "top" : "bottom", horizontal: "center" }}
          transformOrigin={{ vertical: menu.openAbove ? "bottom" : "top", horizontal: "center" }}
          slotProps={{
            paper: { className: classes.menuPaper, style: { maxHeight: menu.maxHeight } },
            transition: {
              onEntering: (paper) => {
                // Focus alone can leave an already visible option at the edge of the menu.
                const index = PLAYBACK_SPEED_OPTIONS.indexOf(speed);
                const optionCenter = (index + 0.5) * OPTION_HEIGHT_PX;
                paper.scrollTop = optionCenter - paper.clientHeight / 2;
              },
            },
            list: {
              id: menuId,
              "aria-label": label,
              ...inputOwnerProps(),
              dense: true,
              disablePadding: true,
              disableListWrap: true,
            },
          }}
        >
          {PLAYBACK_SPEED_OPTIONS.map((option) => (
            <MenuItem
              key={option}
              className={classes.option}
              role="menuitemradio"
              selected={speed === option}
              disabled={props.disabled}
              onClick={() => {
                setSpeed(option);
                handleClose();
              }}
            >
              {formatPlaybackSpeed(option)}
              {speed === option && <CheckIcon fontSize="small" color="primary" />}
            </MenuItem>
          ))}
        </Menu>
      )}
    </>
  );
}

export default React.memo(PlaybackSpeedControls);
