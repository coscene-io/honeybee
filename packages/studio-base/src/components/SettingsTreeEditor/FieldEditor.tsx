// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import CancelIcon from "@mui/icons-material/Cancel";
import ErrorIcon from "@mui/icons-material/Error";
import {
  Autocomplete,
  MenuItem,
  MenuList,
  Select,
  Slider,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from "@mui/material";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import tinycolor from "tinycolor2";
import { keyframes } from "tss-react";
import { makeStyles } from "tss-react/mui";
import { v4 as uuid } from "uuid";

import { Immutable, SettingsTreeAction, SettingsTreeField } from "@foxglove/studio";
import MessagePathInput from "@foxglove/studio-base/components/MessagePathSyntax/MessagePathInput";
import CommonResourceSelecter from "@foxglove/studio-base/components/SettingsTreeEditor/inputs/CommonResourceSelecter";
import Stack from "@foxglove/studio-base/components/Stack";
import { useAppContext } from "@foxglove/studio-base/context/AppContext";

import { ColorGradientInput, ColorPickerInput, NumberInput, Vec2Input, Vec3Input } from "./inputs";

/** Used to allow both undefined and empty string in select inputs. */
const UNDEFINED_SENTINEL_VALUE = uuid();
/** Used to avoid MUI errors when an invalid option is selected */
const INVALID_SENTINEL_VALUE = uuid();

const useStyles = makeStyles<void, "error">()((theme, _params, classes) => ({
  autocomplete: {
    ".MuiInputBase-root.MuiInputBase-sizeSmall": {
      paddingInline: 0,
      paddingBlock: theme.spacing(0.3125),
    },
  },

  clearIndicator: {
    marginRight: theme.spacing(-0.25),
    opacity: theme.palette.action.disabledOpacity,

    ":hover": {
      background: "transparent",
      opacity: 1,
    },
  },

  error: {},

  fieldLabel: {
    color: theme.palette.text.secondary,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },

  fieldWrapper: {
    minWidth: theme.spacing(14),
    marginRight: theme.spacing(0.5),
    [`&.${classes.error} .MuiInputBase-root, .MuiInputBase-root.${classes.error}`]: {
      outline: `1px ${theme.palette.error.main} solid`,
      outlineOffset: -1,
    },
  },

  focusedField: {
    animation: `
      ${keyframes`
      from {
        background-color: ${tinycolor(theme.palette.primary.main).setAlpha(0.3).toRgbString()};
      }
      to {
        background-color: transparent;
      }`}
      0.5s ease-in-out
    `,
  },

  multiLabelWrapper: {
    display: "grid",
    gridTemplateColumns: "1fr auto",
    columnGap: theme.spacing(0.5),
    height: "100%",
    width: "100%",
    alignItems: "center",
    textAlign: "end",
  },

  styledToggleButtonGroup: {
    backgroundColor: theme.palette.action.hover,
    gap: theme.spacing(0.25),
    overflowX: "auto",

    "& .MuiToggleButtonGroup-grouped": {
      margin: theme.spacing(0.55),
      borderRadius: theme.shape.borderRadius,
      paddingTop: 0,
      paddingBottom: 0,
      borderColor: "transparent !important",
      lineHeight: 1.75,

      "&.Mui-selected": {
        background: theme.palette.background.paper,
        borderColor: "transparent",

        "&:hover": {
          borderColor: theme.palette.action.active,
        },
      },
      "&:not(:first-of-type)": {
        borderRadius: theme.shape.borderRadius,
      },
      "&:first-of-type": {
        borderRadius: theme.shape.borderRadius,
      },
    },
  },

  layout1: {
    color: theme.palette.text.secondary,
    flex: "auto",
  },

  layout2: {
    color: theme.palette.text.secondary,
    flex: "auto",
  },

  layout3: {
    color: theme.palette.text.secondary,
    flex: "auto",
  },

  layout4: {
    color: theme.palette.text.secondary,
    flex: "auto",
  },
}));

function FieldInput({
  actionHandler,
  field,
  path,
}: {
  actionHandler: (action: SettingsTreeAction) => void;
  field: Immutable<SettingsTreeField>;
  path: readonly string[];
}): React.JSX.Element {
  const { classes, cx } = useStyles();
  const { t } = useTranslation("settings");

  switch (field.input) {
    case "autocomplete":
      return (
        <Autocomplete
          className={classes.autocomplete}
          size="small"
          freeSolo={true}
          value={field.value}
          disabled={field.disabled}
          readOnly={field.readonly}
          renderOption={(props, option, { selected }) => (
            <MenuItem selected={selected} {...props}>
              {option}
            </MenuItem>
          )}
          clearIcon={<CancelIcon fontSize="small" />}
          renderInput={(params) => (
            <TextField {...params} variant="filled" size="small" placeholder={field.placeholder} />
          )}
          onInputChange={(_event, value, reason) => {
            if (reason === "input") {
              actionHandler({ action: "update", payload: { path, input: "autocomplete", value } });
            }
          }}
          onChange={(_event, value) => {
            actionHandler({
              action: "update",
              payload: { path, input: "autocomplete", value: value ?? undefined },
            });
          }}
          options={field.items}
          slots={{
            listbox: (props) => <MenuList {...props} dense />,
          }}
          slotProps={{
            clearIndicator: {
              size: "small",
              className: classes.clearIndicator,
            },
            listbox: {},
          }}
        />
      );
    case "number":
      return (
        <NumberInput
          size="small"
          variant="filled"
          value={field.value}
          disabled={field.disabled}
          readOnly={field.readonly}
          placeholder={field.placeholder}
          fullWidth
          max={field.max}
          min={field.min}
          precision={field.precision}
          step={field.step}
          onChange={(value) => {
            actionHandler({ action: "update", payload: { path, input: "number", value } });
          }}
        />
      );
    case "slider":
      return (
        <Slider
          aria-label={field.label}
          value={field.value ?? field.min ?? 0}
          min={field.min}
          max={field.max}
          step={field.step}
          disabled={field.disabled === true || field.readonly === true}
          size="small"
          onChange={(_event, value) => {
            if (typeof value === "number" && field.readonly !== true) {
              actionHandler({ action: "update", payload: { path, input: "slider", value } });
            }
          }}
        />
      );
    case "toggle":
      return (
        <ToggleButtonGroup
          className={classes.styledToggleButtonGroup}
          fullWidth
          value={field.value ?? UNDEFINED_SENTINEL_VALUE}
          exclusive
          disabled={field.disabled}
          size="small"
          onChange={(_event, value) => {
            if (value != undefined && field.readonly !== true) {
              actionHandler({
                action: "update",
                payload: {
                  path,
                  input: "toggle",
                  value: value === UNDEFINED_SENTINEL_VALUE ? undefined : value,
                },
              });
            }
          }}
        >
          {field.options.map((opt) => (
            <ToggleButton
              key={(typeof opt === "object" ? opt.value : opt) ?? UNDEFINED_SENTINEL_VALUE}
              value={(typeof opt === "object" ? opt.value : opt) ?? UNDEFINED_SENTINEL_VALUE}
            >
              {typeof opt === "object" ? opt.label : opt}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
      );
    case "string":
      return (
        <TextField
          variant="filled"
          size="small"
          fullWidth
          disabled={field.disabled}
          value={field.value ?? ""}
          placeholder={field.placeholder}
          onChange={(event) => {
            actionHandler({
              action: "update",
              payload: { path, input: "string", value: event.target.value },
            });
          }}
          slotProps={{
            input: {
              readOnly: field.readonly,
            },
          }}
        />
      );
    case "boolean":
      return (
        <Tooltip
          arrow
          placement="right"
          title={field.help && <Typography variant="subtitle2">{field.help}</Typography>}
        >
          <ToggleButtonGroup
            className={classes.styledToggleButtonGroup}
            fullWidth
            value={field.value ?? UNDEFINED_SENTINEL_VALUE}
            exclusive
            disabled={field.disabled}
            size="small"
            onChange={(_event, value) => {
              if (value != undefined && field.readonly !== true) {
                actionHandler({
                  action: "update",
                  payload: { path, input: "boolean", value },
                });
              }
            }}
          >
            <ToggleButton value={false}>{t("off")}</ToggleButton>
            <ToggleButton value={true}>{t("on")}</ToggleButton>
          </ToggleButtonGroup>
        </Tooltip>
      );
    case "rgb":
      return (
        <ColorPickerInput
          alphaType="none"
          disabled={field.disabled}
          readOnly={field.readonly}
          placeholder={field.placeholder}
          value={field.value?.toString()}
          onChange={(value) => {
            actionHandler({
              action: "update",
              payload: { path, input: "rgb", value },
            });
          }}
          hideClearButton={field.hideClearButton}
        />
      );
    case "rgba":
      return (
        <ColorPickerInput
          alphaType="alpha"
          disabled={field.disabled}
          readOnly={field.readonly}
          placeholder={field.placeholder}
          value={field.value?.toString()}
          onChange={(value) => {
            actionHandler({
              action: "update",
              payload: { path, input: "rgba", value },
            });
          }}
        />
      );
    case "messagepath":
      return (
        <MessagePathInput
          variant="filled"
          path={field.value ?? ""}
          disabled={field.disabled}
          readOnly={field.readonly}
          supportsMessagePathFunctions={
            field.supportsMessagePathFunctions ?? field.supportsMathModifiers
          }
          supportsTimeSeriesMessagePathFunctions={field.supportsTimeSeriesMessagePathFunctions}
          onChange={(value) => {
            actionHandler({
              action: "update",
              payload: { path, input: "messagepath", value },
            });
          }}
          validTypes={field.validTypes}
        />
      );
    case "select": {
      const selectedOptionIndex = // use findIndex instead of find to avoid confusing TypeScript with union of arrays
        field.options.findIndex((option) => option.value === field.value);
      const selectedOption = field.options[selectedOptionIndex];

      const isEmpty = field.options.length === 0;
      let selectValue = field.value;
      if (selectedOption == undefined) {
        selectValue = INVALID_SENTINEL_VALUE;
      } else {
        // We can't pass value={undefined} or we get a React error "A component is changing an
        // uncontrolled input to be controlled" when changing the value to be non-undefined.
        selectValue ??= UNDEFINED_SENTINEL_VALUE;
      }

      const hasError = !selectedOption && (!isEmpty || field.value != undefined);
      const selectElement = (
        <Select
          className={cx({ [classes.error]: hasError })}
          size="small"
          displayEmpty
          fullWidth
          disabled={field.disabled}
          readOnly={field.readonly}
          variant="filled"
          value={selectValue}
          renderValue={(_value) => {
            // Use field.value rather than the passed-in value so we can render the value even when
            // it was not present in the list of options.
            const value = field.value;
            for (const option of field.options) {
              if (option.value === value) {
                return option.label.trim();
              }
            }
            return value;
          }}
          onChange={(event) => {
            actionHandler({
              action: "update",
              payload: {
                path,
                input: "select",
                value:
                  event.target.value === UNDEFINED_SENTINEL_VALUE
                    ? undefined
                    : (event.target.value as undefined | string | string[]),
              },
            });
          }}
          MenuProps={{
            slotProps: {
              list: {
                dense: true,
              },
              paper: {
                style: {
                  maxHeight: 240,
                  overflow: "auto",
                },
              },
            },
          }}
        >
          {field.options.map(({ label, value = UNDEFINED_SENTINEL_VALUE, disabled }) => (
            <MenuItem key={value} value={value} disabled={disabled}>
              {label}
            </MenuItem>
          ))}
          {isEmpty && <MenuItem disabled>No options</MenuItem>}
          {!selectedOption && (
            <MenuItem style={{ display: "none" }} value={INVALID_SENTINEL_VALUE} />
          )}
        </Select>
      );

      return field.help ? (
        <Tooltip
          arrow
          placement="right"
          title={<Typography variant="subtitle2">{field.help}</Typography>}
        >
          <div>{selectElement}</div>
        </Tooltip>
      ) : (
        selectElement
      );
    }

    case "multipleSelect": {
      const isEmpty = field.options.length === 0;
      let selectValue = field.value;
      // We can't pass value={undefined} or we get a React error "A component is changing an
      // uncontrolled input to be controlled" when changing the value to be non-undefined.
      selectValue ??= [];

      return (
        <Select
          size="small"
          displayEmpty
          fullWidth
          disabled={field.disabled}
          readOnly={field.readonly}
          variant="filled"
          value={selectValue}
          multiple
          onChange={(event) => {
            actionHandler({
              action: "update",
              payload: {
                path,
                input: "multipleSelect",
                value:
                  event.target.value === UNDEFINED_SENTINEL_VALUE
                    ? undefined
                    : (event.target.value as undefined | string | string[]),
              },
            });
          }}
          // Select + multiple is not supported placeholder
          // so we need to use renderValue to show the placeholder
          renderValue={(selected) => {
            if (selected.length === 0) {
              return <Typography style={{ color: "#999" }}>{field.placeholder ?? ""}</Typography>;
            }
            return Array.isArray(selected) ? selected.join(", ") : selected;
          }}
          MenuProps={{
            slotProps: {
              list: {
                dense: true,
              },
              paper: {
                style: {
                  maxHeight: 240,
                  overflow: "auto",
                },
              },
            },
          }}
        >
          {field.options.map(({ label, value, disabled }) => (
            <MenuItem key={value} value={value} disabled={disabled}>
              {label}
            </MenuItem>
          ))}
          {isEmpty && <MenuItem disabled>No options</MenuItem>}
        </Select>
      );
    }

    case "gradient":
      return (
        <ColorGradientInput
          colors={field.value}
          disabled={field.disabled}
          readOnly={field.readonly}
          onChange={(value) => {
            actionHandler({ action: "update", payload: { path, input: "gradient", value } });
          }}
        />
      );
    case "vec3":
      return (
        <Vec3Input
          step={field.step}
          placeholder={field.placeholder}
          value={field.value}
          precision={field.precision}
          disabled={field.disabled}
          readOnly={field.readonly}
          min={field.min}
          max={field.max}
          onChange={(value) => {
            actionHandler({ action: "update", payload: { path, input: "vec3", value } });
          }}
        />
      );
    case "vec2":
      return (
        <Vec2Input
          step={field.step}
          value={field.value}
          placeholder={field.placeholder}
          precision={field.precision}
          disabled={field.disabled}
          readOnly={field.readonly}
          min={field.min}
          max={field.max}
          onChange={(value) => {
            actionHandler({ action: "update", payload: { path, input: "vec2", value } });
          }}
        />
      );
    case "commonResourceSelector":
      return (
        <CommonResourceSelecter
          value={field.value}
          onChange={(value) => {
            actionHandler({
              action: "update",
              payload: { path, input: "commonResourceSelector", value },
            });
          }}
        />
      );
  }

  return <></>;
}

function FieldLabel({ field }: { field: Immutable<SettingsTreeField> }): React.JSX.Element {
  const { classes } = useStyles();

  if (field.input === "vec2") {
    const labels = field.labels ?? ["X", "Y"];
    return (
      <>
        <div className={classes.multiLabelWrapper}>
          <Typography title={field.label} variant="subtitle2" noWrap className={classes.layout1}>
            {field.label}
          </Typography>
          {labels.map((label, index) => (
            <Typography
              key={label}
              title={field.label}
              variant="subtitle2"
              noWrap
              style={{ gridColumn: index === 0 ? "span 1" : "2 / span 1" }}
              className={classes.layout2}
            >
              {label}
            </Typography>
          ))}
        </div>
      </>
    );
  } else if (field.input === "vec3") {
    const labels = field.labels ?? ["X", "Y", "Z"];
    return (
      <>
        <div className={classes.multiLabelWrapper}>
          <Typography title={field.label} variant="subtitle2" noWrap className={classes.layout3}>
            {field.label}
          </Typography>
          {labels.map((label, index) => (
            <Typography
              key={label}
              title={field.label}
              variant="subtitle2"
              noWrap
              style={{ gridColumn: index === 0 ? "span 1" : "2 / span 1" }}
              className={classes.layout4}
            >
              {label}
            </Typography>
          ))}
        </div>
      </>
    );
  } else {
    return (
      <>
        <Typography
          className={classes.fieldLabel}
          title={field.help ?? field.label}
          variant="subtitle2"
        >
          {field.label}
        </Typography>
      </>
    );
  }
}

function FieldEditorComponent({
  actionHandler,
  field,
  focused = false,
  path,
}: {
  actionHandler: (action: SettingsTreeAction) => void;
  field: Immutable<SettingsTreeField>;
  focused?: boolean;
  path: readonly string[];
}): React.JSX.Element {
  const indent = Math.min(path.length, 4);
  const paddingLeft = 0.75 + 2 * (indent - 1);
  const { classes, cx } = useStyles();
  const fieldWrapperRef = useRef<HTMLDivElement>(ReactNull);

  useEffect(() => {
    if (focused && typeof fieldWrapperRef.current?.scrollIntoView === "function") {
      fieldWrapperRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [focused]);

  const { renderSettingsStatusButton } = useAppContext();

  const statusButton = renderSettingsStatusButton ? renderSettingsStatusButton(field) : undefined;

  return (
    <>
      <Stack
        direction="row"
        alignItems="center"
        justifyContent="flex-end"
        gap={0.5}
        paddingLeft={paddingLeft}
        fullHeight
        className={cx({ [classes.focusedField]: focused })}
      >
        {statusButton}
        {field.error && (
          <Tooltip
            arrow
            placement="top"
            title={<Typography variant="subtitle2">{field.error}</Typography>}
          >
            <ErrorIcon color="error" fontSize="small" />
          </Tooltip>
        )}
        <FieldLabel field={field} />
      </Stack>
      <div
        ref={fieldWrapperRef}
        className={cx(classes.fieldWrapper, {
          [classes.error]: field.error != undefined,
          [classes.focusedField]: focused,
        })}
      >
        <FieldInput actionHandler={actionHandler} field={field} path={path} />
      </div>
      <Stack paddingBottom={0.25} style={{ gridColumn: "span 2" }} />
    </>
  );
}

export const FieldEditor = React.memo(FieldEditorComponent);
