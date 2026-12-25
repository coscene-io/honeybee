// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Typography,
} from "@mui/material";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { useWorkspaceStore } from "@foxglove/studio-base/context/Workspace/WorkspaceContext";
import { useWorkspaceActions } from "@foxglove/studio-base/context/Workspace/useWorkspaceActions";
import {
  useChordWords,
  useResolvedKeybindings,
  useTitleTranslation,
} from "@foxglove/studio-base/keybindings/KeybindingsContext";
import { currentPlatform, formatChord } from "@foxglove/studio-base/keybindings/chord";
import type { HelpSection } from "@foxglove/studio-base/keybindings/types";

import { ShortcutKeys } from "./keyboardShortcuts";

type ShortcutSection = {
  title: string;
  rows: readonly { label: string; keys: readonly string[] }[];
};
type ShortcutColumn = { id: string; title?: string; sections: readonly ShortcutSection[] };

const useStyles = makeStyles()((theme) => ({
  section: {
    marginTop: theme.spacing(2),
    "&:first-of-type": {
      marginTop: 0,
    },
  },
  sectionTitle: {
    color: theme.palette.text.secondary,
    fontWeight: 600,
    marginBottom: theme.spacing(1),
    textTransform: "uppercase",
    letterSpacing: "0.06em",
  },
  row: {
    alignItems: "center",
    display: "flex",
    gap: theme.spacing(2),
    justifyContent: "space-between",
    paddingBlock: theme.spacing(0.5),
  },
  label: {
    color: theme.palette.text.primary,
  },
  columns: {
    display: "grid",
    gap: theme.spacing(3),
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    [theme.breakpoints.down("sm")]: {
      gridTemplateColumns: "1fr",
    },
  },
  columnTitle: {
    fontWeight: 600,
    marginBottom: theme.spacing(1),
  },
}));

/** The help's columns: the registry's help sections, with each row's current keys. */
function useShortcutColumns(): readonly ShortcutColumn[] {
  const { t } = useTranslation();
  const label = useTitleTranslation();
  const words = useChordWords();
  const { help, bindings } = useResolvedKeybindings();
  return useMemo(() => {
    const keysOf = (row: HelpSection["rows"][number]) => [
      ...(row.commands ?? []).flatMap((command) =>
        bindings
          .filter((binding) => binding.command.id === command)
          .filter((binding) => row.chords?.(binding.chord) ?? true)
          .map((binding) => {
            const key = formatChord(binding.chord, currentPlatform(), words);
            return row.gestureSuffix ? `${key} + ${label(row.gestureSuffix)}` : key;
          }),
      ),
      ...(row.gestures?.(t, currentPlatform()) ?? []),
    ];
    const columns: ShortcutColumn[] = [];
    for (const section of help) {
      let column = columns.find((entry) => entry.id === section.column.id);
      if (!column) {
        column = {
          id: section.column.id,
          title: section.column.title ? label(section.column.title) : undefined,
          sections: [],
        };
        columns.push(column);
      }
      const rows = section.rows
        .map((row) => ({ label: label(row.title), keys: keysOf(row) }))
        .filter((row) => row.keys.length > 0);
      if (rows.length > 0) {
        column.sections = [...column.sections, { title: label(section.title), rows }];
      }
    }
    return columns.filter((column) => column.sections.length > 0);
  }, [bindings, help, label, t, words]);
}

/**
 * The one keyboard shortcuts dialog; the Workspace mounts it once and anything opens it with the
 * workspace dialog actions (`dialogActions.keyboardShortcuts.open`). Its rows and keys come from
 * the keybinding registry: a feature adds a column with the help sections it contributes, and a
 * key the user rebinds shows here as bound.
 */
export function KeyboardShortcutsDialog(): React.JSX.Element {
  const { classes } = useStyles();
  const { t } = useTranslation("general");
  const open = useWorkspaceStore((store) => store.dialogs.keyboardShortcuts.open);
  const { dialogActions } = useWorkspaceActions();
  const closeKeyboardShortcuts = dialogActions.keyboardShortcuts.close;
  const columns = useShortcutColumns();

  const renderSections = (list: readonly ShortcutSection[]) =>
    list.map((section) => (
      <div key={section.title} className={classes.section}>
        <Typography variant="caption" component="div" className={classes.sectionTitle}>
          {section.title}
        </Typography>
        {section.rows.map((row) => (
          <div key={row.label} className={classes.row}>
            <Typography variant="body2" className={classes.label}>
              {row.label}
            </Typography>
            <ShortcutKeys keys={row.keys} />
          </div>
        ))}
      </div>
    ));

  return (
    <Dialog
      open={open}
      onClose={closeKeyboardShortcuts}
      maxWidth={columns.length > 1 ? "md" : "xs"}
      fullWidth
    >
      <DialogTitle>{t("keyboardShortcuts")}</DialogTitle>
      <DialogContent>
        <div className={columns.length > 1 ? classes.columns : undefined}>
          {columns.map((column) => (
            <div key={column.id}>
              {column.title != undefined && (
                <Typography variant="subtitle2" className={classes.columnTitle}>
                  {column.title}
                </Typography>
              )}
              {renderSections(column.sections)}
            </div>
          ))}
        </div>
      </DialogContent>
      <DialogActions>
        <Button
          onClick={() => {
            closeKeyboardShortcuts();
            dialogActions.preferences.open("keyboard-shortcuts");
          }}
        >
          {t("customize", { ns: "keybindings" })}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
