// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import ArrowDropDownIcon from "@mui/icons-material/ArrowDropDown";
import CheckIcon from "@mui/icons-material/Check";
import WarningIcon from "@mui/icons-material/Warning";
import {
  TextField,
  IconButton,
  Menu,
  MenuItem,
  ListItemIcon,
  ListItemText,
  Tooltip,
  Typography,
  filledInputClasses,
  iconButtonClasses,
  inputBaseClasses,
} from "@mui/material";
import {
  useState,
  useCallback,
  useMemo,
  useEffect,
  useLayoutEffect,
  MouseEvent,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { Time, isTimeInRangeInclusive, subtract } from "@foxglove/rostime";
import Stack from "@foxglove/studio-base/components/Stack";
import { IAppTimeFormat } from "@foxglove/studio-base/hooks/useAppTimeFormat";
import { TimeDisplayMethod } from "@foxglove/studio-base/types/panels";
import {
  format,
  formatTime,
  formatSourceTime,
  getValidatedTimeAndMethodFromString,
} from "@foxglove/studio-base/util/formatTime";
import {
  formatPlaybackDuration,
  formatRelativeTime,
} from "@foxglove/studio-base/util/relativeTime";
import { formatTimeRaw } from "@foxglove/studio-base/util/time";

type PlaybackTimeDisplayMethodProps = {
  compact?: boolean;
  appTimeFormat: IAppTimeFormat;
  currentTime?: Time;
  hasCurrentTime?: boolean;
  getCurrentTime?: () => Time | undefined;
  subscribeCurrentTime?: (listener: (time: Time | undefined) => void) => () => void;
  startTime?: Time;
  endTime?: Time;
  timezone?: string;
  onSeek: (arg0: Time) => void;
  onPause: () => void;
  isPlaying: boolean;
};

type InputError = { kind: "format" } | { kind: "range"; method: TimeDisplayMethod };

function formatFullTimeString(
  time: Time,
  timeFormat: TimeDisplayMethod,
  startTime: Time | undefined,
  timezone: string | undefined,
): string {
  if (timeFormat === "REL") {
    return formatRelativeTime(time, startTime);
  }
  if (timeFormat === "SEC") {
    return formatTimeRaw(time);
  }
  return format(time, timezone);
}

function formatDisplayTimeString({
  time,
  timeFormat,
  compact,
  startTime,
  timezone,
}: {
  time: Time;
  timeFormat: TimeDisplayMethod;
  compact: boolean;
  startTime: Time | undefined;
  timezone: string | undefined;
}): string {
  if (compact && timeFormat === "TOD") {
    return formatTime(time, timezone);
  }
  return formatFullTimeString(time, timeFormat, startTime, timezone);
}

const useStyles = makeStyles<{
  timeDisplayMethod: TimeDisplayMethod;
  compact: boolean;
  relativeTimeWidth: number;
}>()((theme, { timeDisplayMethod, compact, relativeTimeWidth }) => ({
  textField: {
    borderRadius: theme.shape.borderRadius,

    "&.Mui-disabled": {
      [`.${filledInputClasses.root}`]: {
        backgroundColor: "transparent",
      },
    },
    "&:not(.Mui-disabled):hover": {
      backgroundColor: theme.palette.action.hover,

      [`.${iconButtonClasses.root}`]: {
        visibility: "visible",
      },
    },
    [`.${filledInputClasses.root}`]: {
      backgroundColor: "transparent",

      ":hover": {
        backgroundColor: "transparent",
      },
    },
    [`.${inputBaseClasses.input}`]: {
      fontFeatureSettings: `${theme.typography.fontFeatureSettings}, 'zero' !important`,
      fontFamily: theme.typography.fontMonospace,
      fontVariantNumeric: "tabular-nums",
      fontSize: 12,
      minWidth: 0,
      width:
        timeDisplayMethod === "REL"
          ? `${relativeTimeWidth}ch`
          : compact
            ? "12ch"
            : timeDisplayMethod === "TOD"
              ? "32ch"
              : "20ch",
      color:
        timeDisplayMethod === "REL"
          ? theme.palette.mode === "dark"
            ? theme.palette.info.main
            : theme.palette.primary.main
          : undefined,
      paddingBlock: 6,
    },
    [`.${iconButtonClasses.root}`]: {
      borderTopLeftRadius: 0,
      borderBottomLeftRadius: 0,
      borderLeft: `1px solid ${theme.palette.background.paper}`,
      visibility: "visible",
      marginRight: theme.spacing(-1),
    },
  },
  totalDuration: {
    color: theme.palette.text.secondary,
    fontFamily: theme.typography.fontMonospace,
    fontVariantNumeric: "tabular-nums",
    fontSize: 12,
    whiteSpace: "nowrap",
    marginRight: theme.spacing(1),
  },
  textFieldError: {
    outline: `1px solid ${theme.palette.error.main}`,
    outlineOffset: -1,

    [`.${inputBaseClasses.root}`]: {
      color: theme.palette.error.main,
      borderLeftColor: theme.palette.error.main,
      [`& .${inputBaseClasses.input}`]: { color: theme.palette.error.main },
    },
  },
}));

const LazyPlaybackTimeTooltip = React.memo(function LazyPlaybackTimeTooltip({
  currentTimeProp,
  getCurrentTime,
  subscribeCurrentTime,
  timeFormat,
  startTime,
  timezone,
}: {
  currentTimeProp?: Time;
  getCurrentTime: () => Time | undefined;
  subscribeCurrentTime?: (listener: (time: Time | undefined) => void) => () => void;
  timeFormat: TimeDisplayMethod;
  startTime?: Time;
  timezone?: string;
}): React.JSX.Element {
  const [time, setTime] = useState<Time | undefined>(() => currentTimeProp ?? getCurrentTime());

  useEffect(() => {
    setTime(currentTimeProp ?? getCurrentTime());
    if (!subscribeCurrentTime) {
      return undefined;
    }
    return subscribeCurrentTime((nextTime) => {
      setTime(nextTime);
    });
  }, [currentTimeProp, getCurrentTime, subscribeCurrentTime]);

  const resolved = currentTimeProp ?? time ?? getCurrentTime();
  const text = useMemo(() => {
    if (!resolved) {
      return "";
    }
    return timeFormat === "REL"
      ? formatSourceTime(resolved, timezone)
      : formatFullTimeString(resolved, timeFormat, startTime, timezone);
  }, [resolved, startTime, timeFormat, timezone]);

  return <>{text}</>;
});

const PlaybackTimeMethodMenu = React.memo(function PlaybackTimeMethodMenu({
  currentTimeProp,
  timeFormat,
  getCurrentTime,
  subscribeCurrentTime,
  startTime,
  timezone,
  setTimeFormat,
}: {
  currentTimeProp?: Time;
  timeFormat: TimeDisplayMethod;
  getCurrentTime: () => Time | undefined;
  subscribeCurrentTime?: (listener: (time: Time | undefined) => void) => () => void;
  startTime?: Time;
  timezone?: string;
  setTimeFormat: (format: TimeDisplayMethod) => Promise<void>;
}): React.JSX.Element {
  const { t } = useTranslation(["general", "appSettings"]);
  const [anchorEl, setAnchorEl] = useState<undefined | HTMLElement>(undefined);
  const open = Boolean(anchorEl);
  const [previewTime, setPreviewTime] = useState<Time | undefined>(undefined);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    setPreviewTime(currentTimeProp ?? getCurrentTime());
    if (!subscribeCurrentTime) {
      return undefined;
    }
    return subscribeCurrentTime((nextTime) => {
      setPreviewTime(nextTime);
    });
  }, [currentTimeProp, getCurrentTime, open, subscribeCurrentTime]);

  const effectivePreviewTime = open
    ? (currentTimeProp ?? previewTime ?? getCurrentTime())
    : undefined;
  const timeOfDayString = useMemo(
    () => (effectivePreviewTime ? format(effectivePreviewTime, timezone) : undefined),
    [effectivePreviewTime, timezone],
  );
  const timeRawString = useMemo(
    () => (effectivePreviewTime ? formatTimeRaw(effectivePreviewTime) : undefined),
    [effectivePreviewTime],
  );
  const relativeTimeString = useMemo(
    () => (effectivePreviewTime ? formatRelativeTime(effectivePreviewTime, startTime) : undefined),
    [effectivePreviewTime, startTime],
  );

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    setAnchorEl(event.currentTarget);
  };

  const handleClose = () => {
    setAnchorEl(undefined);
  };

  return (
    <>
      <IconButton
        id="playback-time-display-toggle-button"
        aria-label={t("timeDisplayFormat")}
        aria-controls={open ? "playback-time-display-toggle-menu" : undefined}
        aria-haspopup="true"
        aria-expanded={open ? "true" : undefined}
        onClick={handleClick}
        size="small"
      >
        <ArrowDropDownIcon fontSize="small" />
      </IconButton>
      <Menu
        id="playback-time-display-toggle-menu"
        anchorEl={anchorEl}
        open={open}
        onClose={handleClose}
        anchorOrigin={{
          vertical: "top",
          horizontal: "right",
        }}
        transformOrigin={{
          vertical: "bottom",
          horizontal: "right",
        }}
        slotProps={{ list: { dense: true } }}
        data-tourid="playback-time-display"
        aria-labelledby="playback-time-display-toggle-button"
      >
        {[
          { key: "TOD", label: t("appSettings:dateTime"), preview: timeOfDayString },
          { key: "SEC", label: t("appSettings:unixTime"), preview: timeRawString },
          { key: "REL", label: t("appSettings:relativeTime"), preview: relativeTimeString },
        ].map((option) => (
          <MenuItem
            key={option.key}
            selected={timeFormat === option.key}
            onClick={async () => {
              await setTimeFormat(option.key as TimeDisplayMethod);
              handleClose();
            }}
          >
            {timeFormat === option.key && (
              <ListItemIcon>
                <CheckIcon fontSize="small" />
              </ListItemIcon>
            )}
            <ListItemText
              inset={timeFormat !== option.key}
              primary={option.label}
              secondary={option.preview}
              slotProps={{
                primary: {
                  variant: "inherit",
                },
              }}
            />
          </MenuItem>
        ))}
      </Menu>
    </>
  );
});

export function UnconnectedPlaybackTimeDisplay({
  compact = false,
  appTimeFormat,
  currentTime,
  hasCurrentTime: hasCurrentTimeProp,
  getCurrentTime,
  subscribeCurrentTime,
  startTime,
  endTime,
  timezone,
  onSeek,
  onPause,
  isPlaying,
}: PlaybackTimeDisplayMethodProps): React.JSX.Element {
  const { t } = useTranslation(["general", "appSettings"]);
  const inputRef = useRef<HTMLInputElement>(ReactNull);
  const editingRef = useRef(false);
  const originalInputRef = useRef<string | undefined>(undefined);
  const draftTextRef = useRef<string | undefined>(undefined);
  const lastRenderedTextRef = useRef<string | undefined>(undefined);
  const currentTimePropRef = useRef(currentTime);
  currentTimePropRef.current = currentTime;

  const hasCurrentTime = hasCurrentTimeProp ?? currentTime != undefined;
  const getLatestCurrentTime = useCallback(
    () => (getCurrentTime ? getCurrentTime() : currentTimePropRef.current),
    [getCurrentTime],
  );

  const totalDuration = useMemo(
    () =>
      startTime && endTime ? formatPlaybackDuration(subtract(endTime, startTime)) : "--:--:--.---",
    [startTime, endTime],
  );
  const { classes, cx } = useStyles({
    timeDisplayMethod: appTimeFormat.timeFormat,
    compact,
    relativeTimeWidth: Math.max(12, totalDuration.length),
  });
  const [isEditing, setIsEditing] = useState<boolean>(false);
  const [inputError, setInputError] = useState<InputError>();
  const hasError = inputError != undefined;

  const syncInputValueToDisplayTime = useCallback(
    (time?: Time, options?: { force?: boolean }) => {
      const input = inputRef.current;
      if (!input || editingRef.current) {
        return;
      }
      const force = options?.force ?? true;
      const resolvedTime = time ?? getLatestCurrentTime();
      const nextText = resolvedTime
        ? formatDisplayTimeString({
            time: resolvedTime,
            timeFormat: appTimeFormat.timeFormat,
            compact,
            startTime,
            timezone,
          })
        : "";
      if (force || nextText !== lastRenderedTextRef.current) {
        input.value = nextText;
        lastRenderedTextRef.current = nextText;
      }
    },
    [appTimeFormat.timeFormat, compact, getLatestCurrentTime, startTime, timezone],
  );

  let errorMessage: string | undefined;
  if (inputError?.kind === "format") {
    errorMessage = t(
      appTimeFormat.timeFormat === "REL"
        ? "playbackTimeInvalidRelativeFormat"
        : "playbackTimeInvalidAbsoluteFormat",
    );
  } else if (inputError?.kind === "range" && startTime && endTime) {
    if (inputError.method === "REL") {
      errorMessage = t("playbackTimeOutOfRange", {
        start: "0",
        end: formatTimeRaw(subtract(endTime, startTime)),
        format: t("relativeTimeSeconds"),
      });
    } else {
      // Only use date/time when both bounds can be entered at millisecond precision.
      const showDateTime =
        inputError.method === "TOD" &&
        startTime.sec > 0 &&
        startTime.nsec % 1_000_000 === 0 &&
        endTime.nsec % 1_000_000 === 0;
      errorMessage = t("playbackTimeOutOfRange", {
        start: showDateTime ? format(startTime, timezone) : formatTimeRaw(startTime),
        end: showDateTime ? format(endTime, timezone) : formatTimeRaw(endTime),
        format: t(showDateTime ? "appSettings:dateTime" : "appSettings:unixTime"),
      });
    }
  }

  useLayoutEffect(() => {
    if (!editingRef.current) {
      syncInputValueToDisplayTime();
    }
  }, [
    currentTime,
    appTimeFormat.timeFormat,
    compact,
    timezone,
    startTime,
    hasCurrentTime,
    isEditing,
    syncInputValueToDisplayTime,
  ]);

  useEffect(() => {
    if (!subscribeCurrentTime || !hasCurrentTime) {
      return undefined;
    }
    const unsubscribe = subscribeCurrentTime((nextTime) => {
      syncInputValueToDisplayTime(nextTime, { force: false });
    });
    // Close any gap between useLayoutEffect and async useEffect subscription setup.
    syncInputValueToDisplayTime(undefined, { force: false });
    return unsubscribe;
  }, [hasCurrentTime, subscribeCurrentTime, syncInputValueToDisplayTime]);

  useLayoutEffect(() => {
    if (isEditing) {
      // Compact TOD expands on focus; select only after the complete value reaches the DOM.
      inputRef.current?.select();
    }
  }, [isEditing]);

  const commitInput = useCallback(() => {
    if (!editingRef.current) {
      return true;
    }
    const text = draftTextRef.current;
    if (text === originalInputRef.current || !text?.trim()) {
      editingRef.current = false;
      return true;
    }
    if (!startTime || !endTime) {
      return false;
    }
    const parsed = getValidatedTimeAndMethodFromString({
      text,
      timezone,
      timeFormat: appTimeFormat.timeFormat,
      playbackOrigin: startTime,
    });
    if (parsed?.time == undefined) {
      setInputError({ kind: "format" });
      return false;
    }
    if (
      parsed.time === "unrepresentable" ||
      !isTimeInRangeInclusive(parsed.time, startTime, endTime)
    ) {
      setInputError({ kind: "range", method: parsed.method });
      return false;
    }
    editingRef.current = false;
    setInputError(undefined);
    onSeek(parsed.time);
    if (parsed.method !== appTimeFormat.timeFormat) {
      void appTimeFormat.setTimeFormat(parsed.method);
    }
    return true;
  }, [startTime, endTime, timezone, onSeek, appTimeFormat]);

  const onSubmit = useCallback(
    (event: React.SubmitEvent) => {
      event.preventDefault();
      if (commitInput()) {
        setIsEditing(false);
        inputRef.current?.blur();
      }
    },
    [commitInput],
  );

  const syncInputValueToDisplayTimeRef = useRef(syncInputValueToDisplayTime);
  syncInputValueToDisplayTimeRef.current = syncInputValueToDisplayTime;

  useEffect(() => {
    editingRef.current = false;
    setIsEditing(false);
    setInputError(undefined);
    syncInputValueToDisplayTimeRef.current();
  }, [appTimeFormat.timeFormat, startTime?.sec, startTime?.nsec]);

  useEffect(() => {
    if (hasError && isPlaying) {
      editingRef.current = false;
      setIsEditing(false);
      setInputError(undefined);
      syncInputValueToDisplayTimeRef.current();
    }
  }, [hasError, isPlaying]);

  const tooltipTitle = useMemo(() => {
    if (errorMessage != undefined) {
      return errorMessage;
    }
    if (isEditing) {
      return "";
    }
    return (
      <LazyPlaybackTimeTooltip
        currentTimeProp={currentTime}
        getCurrentTime={getLatestCurrentTime}
        subscribeCurrentTime={subscribeCurrentTime}
        timeFormat={appTimeFormat.timeFormat}
        startTime={startTime}
        timezone={timezone}
      />
    );
  }, [
    appTimeFormat.timeFormat,
    currentTime,
    errorMessage,
    getLatestCurrentTime,
    isEditing,
    startTime,
    subscribeCurrentTime,
    timezone,
  ]);

  const initialDisplayText = useMemo(() => {
    if (!hasCurrentTime) {
      return "";
    }
    const latest = getLatestCurrentTime();
    return latest
      ? formatDisplayTimeString({
          time: latest,
          timeFormat: appTimeFormat.timeFormat,
          compact,
          startTime,
          timezone,
        })
      : "";
  }, [
    appTimeFormat.timeFormat,
    compact,
    getLatestCurrentTime,
    hasCurrentTime,
    startTime,
    timezone,
  ]);

  return (
    <Stack direction="row" alignItems="center" flexGrow={0} gap={0.5}>
      {hasCurrentTime ? (
        <form onSubmit={onSubmit} style={{ width: "100%" }}>
          <Tooltip title={tooltipTitle}>
            <TextField
              className={cx(classes.textField, { [classes.textFieldError]: hasError })}
              aria-label="Playback Time Method"
              data-testid="PlaybackTime-text"
              inputRef={inputRef}
              defaultValue={initialDisplayText}
              error={hasError}
              variant="filled"
              size="small"
              onFocus={(event) => {
                const input = inputRef.current;
                if (!input || event.target !== input) {
                  return;
                }
                onPause();
                editingRef.current = true;
                const latest = getLatestCurrentTime();
                const fullText = latest
                  ? formatFullTimeString(latest, appTimeFormat.timeFormat, startTime, timezone)
                  : "";
                originalInputRef.current = fullText;
                draftTextRef.current = fullText;
                input.value = fullText;
                lastRenderedTextRef.current = fullText;
                setIsEditing(true);
              }}
              onBlur={(e) => {
                e.preventDefault();
                commitInput();
                editingRef.current = false;
                setIsEditing(false);
                syncInputValueToDisplayTime();
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  editingRef.current = false;
                  setInputError(undefined);
                  setIsEditing(false);
                  syncInputValueToDisplayTime();
                  inputRef.current?.blur();
                }
              }}
              onChange={(event) => {
                draftTextRef.current = event.target.value;
                setInputError(undefined);
              }}
              slotProps={{
                htmlInput: {
                  "aria-label":
                    appTimeFormat.timeFormat === "REL" ? t("elapsedTime") : t("playbackTime"),
                  "aria-description": errorMessage,
                },
                input: {
                  startAdornment: hasError ? <WarningIcon color="error" /> : undefined,
                  endAdornment: (
                    <>
                      {appTimeFormat.timeFormat === "REL" && (
                        <Typography
                          component="span"
                          className={classes.totalDuration}
                          aria-label={t("totalDuration")}
                          data-testid="playback-total-duration"
                        >
                          / {totalDuration}
                        </Typography>
                      )}
                      <PlaybackTimeMethodMenu
                        currentTimeProp={currentTime}
                        getCurrentTime={getLatestCurrentTime}
                        subscribeCurrentTime={subscribeCurrentTime}
                        startTime={startTime}
                        timezone={timezone}
                        timeFormat={appTimeFormat.timeFormat}
                        setTimeFormat={appTimeFormat.setTimeFormat}
                      />
                    </>
                  ),
                },
              }}
            />
          </Tooltip>
        </form>
      ) : (
        <TextField
          className={cx(classes.textField, "Mui-disabled")}
          disabled
          variant="filled"
          size="small"
          defaultValue={
            appTimeFormat.timeFormat === "REL"
              ? "--:--:--.--- / --:--:--.---"
              : appTimeFormat.timeFormat === "SEC"
                ? "0000000000.000000000"
                : "0000-00-00 00:00:00.000"
          }
          slotProps={{
            input: {
              endAdornment: (
                <IconButton edge="end" size="small" disabled>
                  <ArrowDropDownIcon fontSize="small" />
                </IconButton>
              ),
            },
          }}
        />
      )}
    </Stack>
  );
}
