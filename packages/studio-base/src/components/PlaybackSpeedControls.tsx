// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import ArrowDropDownIcon from "@mui/icons-material/ArrowDropDown";
import CheckIcon from "@mui/icons-material/Check";
import { Button, Menu, MenuItem, Tooltip } from "@mui/material";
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
const VISIBLE_OPTIONS = 7;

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
    height: OPTION_HEIGHT_PX * VISIBLE_OPTIONS,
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
  const [anchorEl, setAnchorEl] = useState<undefined | HTMLElement>(undefined);
  const open = anchorEl != undefined;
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

  const handleClose = () => {
    setAnchorEl(undefined);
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
            setAnchorEl(event.currentTarget);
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
          anchorOrigin={{ vertical: "top", horizontal: "center" }}
          transformOrigin={{ vertical: "bottom", horizontal: "center" }}
          slotProps={{
            paper: { className: classes.menuPaper },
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
