// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import ArrowDownIcon from "@mui/icons-material/ArrowDropDown";
import ArrowRightIcon from "@mui/icons-material/ArrowRight";
import CheckIcon from "@mui/icons-material/Check";
import EditIcon from "@mui/icons-material/Edit";
import ErrorIcon from "@mui/icons-material/Error";
import { Button, Divider, IconButton, TextField, Tooltip, Typography } from "@mui/material";
import { TFunction } from "i18next";
import * as _ from "lodash-es";
import memoizeWeak from "memoize-weak";
import { ChangeEvent, useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import tinycolor from "tinycolor2";
import { keyframes } from "tss-react";
import { makeStyles } from "tss-react/mui";
import { useImmer } from "use-immer";

import { filterMap } from "@foxglove/den/collection";
import {
  Immutable,
  SettingsTreeAction,
  SettingsTreeNode,
  SettingsTreeNodeActionItem,
} from "@foxglove/studio";
import { HighlightedText } from "@foxglove/studio-base/components/HighlightedText";
import Stack from "@foxglove/studio-base/components/Stack";
import { useAppContext } from "@foxglove/studio-base/context/AppContext";

import { FieldEditor } from "./FieldEditor";
import { NodeActionsMenu } from "./NodeActionsMenu";
import { VisibilityToggle } from "./VisibilityToggle";
import { icons } from "./icons";
import { prepareSettingsNodes } from "./utils";

type NodeEditorProps = {
  children?: React.JSX.Element;
  actionHandler: (action: SettingsTreeAction) => void;
  defaultOpen?: boolean;
  open?: boolean;
  filter?: string;
  focusedPath?: readonly string[];
  path: readonly string[];
  settings?: Immutable<SettingsTreeNode>;
};

const NODE_HEADER_MIN_HEIGHT = 35;

const useStyles = makeStyles()((theme) => ({
  actionButton: {
    padding: theme.spacing(0.5),
  },

  editNameField: {
    font: "inherit",
    gridColumn: "span 2",
    width: "100%",

    ".MuiInputBase-input": {
      fontSize: "0.75rem",
      padding: theme.spacing(0.75, 1),
    },
  },

  focusedNode: {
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

  fieldPadding: {
    gridColumn: "span 2",
    height: theme.spacing(0.5),
  },

  iconWrapper: {
    position: "absolute",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    top: "50%",
    left: 0,
    transform: "translate(-97.5%, -50%)",
  },

  nodeHeader: {
    display: "flex",
    gridColumn: "span 2",
    paddingRight: theme.spacing(0.5),
    minHeight: NODE_HEADER_MIN_HEIGHT,

    "@media (pointer: fine)": {
      ".MuiCheckbox-root": {
        visibility: "visible",
      },

      "[data-node-function=edit-label]": {
        visibility: "hidden",
      },

      "[data-node-function=inline-action-hover]": {
        visibility: "hidden",
      },

      "&:hover": {
        backgroundColor: theme.palette.action.hover,

        ".MuiCheckbox-root": {
          visibility: "visible",
        },

        "[data-node-function=edit-label]": {
          visibility: "visible",
        },

        "[data-node-function=inline-action-hover]": {
          visibility: "visible",
        },
      },
    },
  },

  nodeHeaderVisible: {
    "@media (pointer: fine)": {
      ".MuiCheckbox-root": {
        visibility: "hidden",
      },
      "&:hover": {
        ".MuiCheckbox-root": {
          visibility: "visible",
        },
      },
    },
  },

  nodeHeaderToggle: {
    display: "grid",
    alignItems: "center",
    gridTemplateColumns: "auto 1fr auto",
    opacity: 0.6,
    position: "relative",
    userSelect: "none",
    width: "100%",
  },

  toggleButton: {
    background: "none",
    border: 0,
    color: "inherit",
    padding: 0,
    textAlign: "start",
  },

  nodeHeaderToggleHasProperties: {
    cursor: "pointer",
  },

  nodeHeaderToggleVisible: {
    opacity: 1,
  },

  errorTooltip: {
    whiteSpace: "pre-line",
    maxHeight: "15vh",
    overflowY: "auto",
  },

  layout1: {
    flex: "auto",
  },
}));

function ExpansionArrow({ expanded }: { expanded: boolean }): React.JSX.Element {
  const { classes } = useStyles();

  const Component = expanded ? ArrowDownIcon : ArrowRightIcon;
  return (
    <span className={classes.iconWrapper}>
      <Component />
    </span>
  );
}

const makeStablePath = memoizeWeak((path: readonly string[], key: string) => [...path, key]);

type SelectVisibilityFilterValue = "all" | "visible" | "invisible";
const SelectVisibilityFilterOptions: (t: TFunction<"settingsEditor">) => {
  label: string;
  value: SelectVisibilityFilterValue;
}[] = (t) => [
  { label: t("listAll"), value: "all" },
  { label: t("listVisible"), value: "visible" },
  { label: t("listInvisible"), value: "invisible" },
];
function showVisibleFilter(child: Immutable<SettingsTreeNode>): boolean {
  // want to show children with undefined visibility
  return child.visible !== false;
}
function showInvisibleFilter(child: Immutable<SettingsTreeNode>): boolean {
  // want to show children with undefined visibility
  return child.visible !== true;
}
const getSelectVisibilityFilterField = (t: TFunction<"settingsEditor">) =>
  ({
    input: "select",
    label: t("filterList"),
    help: t("filterListHelp"),
    options: SelectVisibilityFilterOptions(t),
  }) as const;

type State = {
  editing: boolean;
  focusedPath: undefined | readonly string[];
  open: boolean;
  visibilityFilter: SelectVisibilityFilterValue;
};

function NodeEditorComponent(props: NodeEditorProps): React.JSX.Element {
  const { actionHandler, defaultOpen = true, open, filter, focusedPath, settings = {} } = props;
  const [state, setState] = useImmer<State>({
    editing: false,
    focusedPath: undefined,
    open: defaultOpen,
    visibilityFilter: "all",
  });
  const { renderSettingsStatusButton } = useAppContext();
  const { t } = useTranslation("settingsEditor");
  const { classes, cx, theme } = useStyles();

  const indent = props.path.length;
  const allowVisibilityToggle = props.settings?.visible != undefined;
  const visible = props.settings?.visible !== false;
  const selectVisibilityFilterEnabled = props.settings?.enableVisibilityFilter === true;

  const isOpen = useMemo(() => {
    if (open != undefined) {
      return open;
    }
    return state.open;
  }, [open, state.open]);

  const setOpen = useCallback(
    // eslint-disable-next-line @coscene-io/no-boolean-parameters
    (openState: boolean) => {
      setState((draft) => {
        draft.open = openState;
      });

      if (open != undefined) {
        actionHandler({
          action: "update",
          payload: {
            path: [...props.path, "expansionState"],
            input: "string",
            value: openState ? "expanded" : "collapsed",
          },
        });
      }
    },
    [actionHandler, open, props.path, setState],
  );

  const selectVisibilityFilter = useCallback(
    (action: SettingsTreeAction) => {
      if (action.action === "update" && action.payload.input === "select") {
        setState((draft) => {
          draft.visibilityFilter = action.payload.value as SelectVisibilityFilterValue;
        });
      }
    },
    [setState],
  );

  const toggleVisibility = useCallback(() => {
    actionHandler({
      action: "update",
      payload: { input: "boolean", path: [...props.path, "visible"], value: !visible },
    });
  }, [actionHandler, props.path, visible]);

  const handleNodeAction = useCallback(
    (actionId: string) => {
      actionHandler({
        action: "perform-node-action",
        payload: { id: actionId, path: props.path },
      });
    },
    [actionHandler, props.path],
  );

  const isFocused = _.isEqual(focusedPath, props.path);

  useEffect(() => {
    const isOnFocusedPath =
      focusedPath != undefined && _.isEqual(props.path, focusedPath.slice(0, props.path.length));

    if (isOnFocusedPath) {
      setOpen(true);
    }

    if (isFocused) {
      rootRef.current?.scrollIntoView();
    }
  }, [focusedPath, isFocused, props.path, setOpen, setState]);

  const { fields, children } = settings;
  const hasChildren = children != undefined && Object.keys(children).length > 0;
  const hasProperties = fields != undefined || hasChildren || props.children != undefined;
  const Toggle = hasProperties && !state.editing ? "button" : "div";

  const rootRef = useRef<HTMLDivElement>(ReactNull);

  const fieldEditors = useMemo(
    () =>
      filterMap(Object.entries(fields ?? {}), ([key, field]) => {
        if (!field) {
          return undefined;
        }
        const fieldPath = makeStablePath(props.path, key);
        return (
          <FieldEditor
            key={key}
            field={field}
            focused={_.isEqual(focusedPath, fieldPath)}
            path={fieldPath}
            actionHandler={actionHandler}
          />
        );
      }),
    [actionHandler, fields, focusedPath, props.path],
  );

  const filterFn = useMemo(() => {
    if (state.visibilityFilter === "visible") {
      return showVisibleFilter;
    }
    if (state.visibilityFilter === "invisible") {
      return showInvisibleFilter;
    }
    return undefined;
  }, [state.visibilityFilter]);

  const preparedChildNodes = useMemo(() => prepareSettingsNodes(children ?? {}), [children]);
  const childNodes = useMemo(
    () =>
      filterMap(preparedChildNodes, ([key, child]) => {
        return !filterFn || filterFn(child) ? (
          <NodeEditor
            actionHandler={actionHandler}
            defaultOpen={child.defaultExpansionState !== "collapsed"}
            open={
              child.expansionState == undefined ? undefined : child.expansionState !== "collapsed"
            }
            filter={filter}
            focusedPath={focusedPath}
            key={key}
            settings={child}
            path={makeStablePath(props.path, key)}
          />
        ) : undefined;
      }),
    [actionHandler, filter, filterFn, focusedPath, preparedChildNodes, props.path],
  );

  const IconComponent = settings.icon ? icons[settings.icon] : undefined;

  const onEditLabel = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      if (settings.renamable === true) {
        actionHandler({
          action: "update",
          payload: { path: [...props.path, "label"], input: "string", value: event.target.value },
        });
      }
    },
    [actionHandler, props.path, settings.renamable],
  );

  const toggleEditing = useCallback(() => {
    setState((draft) => {
      draft.editing = !draft.editing;
    });
  }, [setState]);

  const toggleOpen = useCallback(() => {
    setOpen(!isOpen);
  }, [isOpen, setOpen]);

  const onLabelKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === "Enter" || event.key === "Escape") {
        toggleEditing();
      }
    },
    [toggleEditing],
  );

  const [inlineActions, menuActions] = useMemo(
    () =>
      _.partition(
        settings.actions,
        (action): action is SettingsTreeNodeActionItem =>
          action.type === "action" && (action.display === "inline" || action.display === "hover"),
      ),
    [settings.actions],
  );

  const statusButton = renderSettingsStatusButton
    ? renderSettingsStatusButton(settings)
    : undefined;

  // Determine the item to render in the icon slot
  // If there's an error we render the error dot, otherwise we render the provided IconComponent
  const iconItem = useMemo(() => {
    if (props.settings?.error) {
      return (
        <Tooltip
          arrow
          title={
            <Typography variant="subtitle2" className={classes.errorTooltip}>
              {props.settings.error}
            </Typography>
          }
        >
          <ErrorIcon
            fontSize="small"
            color="error"
            style={{
              marginRight: theme.spacing(0.5),
            }}
          />
        </Tooltip>
      );
    }

    if (IconComponent) {
      return (
        <IconComponent
          fontSize="small"
          color="inherit"
          style={{
            marginRight: theme.spacing(0.5),
            opacity: 0.8,
          }}
        />
      );
    }

    return <></>;
  }, [IconComponent, classes.errorTooltip, props.settings?.error, theme]);

  return (
    <>
      <div
        className={cx(classes.nodeHeader, {
          [classes.focusedNode]: isFocused,
          [classes.nodeHeaderVisible]: visible,
        })}
        ref={rootRef}
      >
        <Toggle
          type={Toggle === "button" ? "button" : undefined}
          aria-expanded={Toggle === "button" ? isOpen : undefined}
          className={cx(classes.nodeHeaderToggle, {
            [classes.toggleButton]: Toggle === "button",
            [classes.nodeHeaderToggleHasProperties]: hasProperties,
            [classes.nodeHeaderToggleVisible]: visible,
          })}
          style={{
            marginLeft: theme.spacing(0.75 + 2 * indent),
          }}
          onClick={toggleOpen}
          data-testid={`settings__nodeHeaderToggle__${props.path.join("-")}`}
        >
          {hasProperties && <ExpansionArrow expanded={isOpen} />}
          {iconItem}
          {state.editing ? (
            <TextField
              className={classes.editNameField}
              autoFocus
              variant="filled"
              onChange={onEditLabel}
              value={settings.label}
              onBlur={toggleEditing}
              onKeyDown={onLabelKeyDown}
              onFocus={(event) => {
                event.target.select();
              }}
              slotProps={{
                input: {
                  endAdornment: (
                    <IconButton
                      className={classes.actionButton}
                      title="Rename"
                      data-node-function="edit-label"
                      color="primary"
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleEditing();
                      }}
                    >
                      <CheckIcon fontSize="small" />
                    </IconButton>
                  ),
                },
              }}
            />
          ) : (
            <Typography
              component="span"
              noWrap={true}
              variant="subtitle2"
              color={visible ? "textPrimary" : "textDisabled"}
              className={classes.layout1}
              style={{
                fontWeight: indent < 2 ? 600 : 400,
              }}
            >
              <HighlightedText text={settings.label ?? t("general")} highlight={filter} />
            </Typography>
          )}
        </Toggle>
        <Stack alignItems="center" direction="row">
          {settings.renamable === true && !state.editing && (
            <IconButton
              className={classes.actionButton}
              title="Rename"
              data-node-function="edit-label"
              color="primary"
              onClick={(event) => {
                event.stopPropagation();
                toggleEditing();
              }}
            >
              <EditIcon fontSize="small" />
            </IconButton>
          )}
          {statusButton ??
            (settings.visible != undefined && (
              <VisibilityToggle
                size="small"
                checked={visible}
                onChange={toggleVisibility}
                style={{ opacity: allowVisibilityToggle ? 1 : 0 }}
                disabled={!allowVisibilityToggle}
              />
            ))}
          {inlineActions.map((action) => {
            const Icon = action.icon ? icons[action.icon] : undefined;
            const handler = () => {
              actionHandler({
                action: "perform-node-action",
                payload: { id: action.id, path: props.path },
              });
            };
            const isHoverAction = action.display === "hover";

            return Icon ? (
              <IconButton
                key={action.id}
                onClick={handler}
                title={action.label}
                className={classes.actionButton}
                data-node-function={isHoverAction ? "inline-action-hover" : undefined}
              >
                <Icon fontSize="small" />
              </IconButton>
            ) : (
              <Button
                key={action.id}
                onClick={handler}
                size="small"
                color="inherit"
                className={classes.actionButton}
                data-node-function={isHoverAction ? "inline-action-hover" : undefined}
              >
                {action.label}
              </Button>
            );
          })}

          {menuActions.length > 0 && (
            <NodeActionsMenu actions={menuActions} onSelectAction={handleNodeAction} />
          )}
        </Stack>
      </div>
      {isOpen && fieldEditors.length > 0 && (
        <>
          <div className={classes.fieldPadding} />
          {fieldEditors}
          <div className={classes.fieldPadding} />
        </>
      )}
      {isOpen && selectVisibilityFilterEnabled && hasChildren && (
        <>
          <Stack paddingBottom={0.5} style={{ gridColumn: "span 2" }} />
          <FieldEditor
            key="visibilityFilter"
            field={{ ...getSelectVisibilityFilterField(t), value: state.visibilityFilter }}
            path={makeStablePath(props.path, "visibilityFilter")}
            actionHandler={selectVisibilityFilter}
          />
        </>
      )}
      {isOpen && childNodes}
      {isOpen && props.children && (
        <div style={{ gridColumn: "span 2", minWidth: 0 }}>{props.children}</div>
      )}
      {indent === 1 && <Divider style={{ gridColumn: "span 2" }} />}
    </>
  );
}

export const NodeEditor = React.memo(NodeEditorComponent);
