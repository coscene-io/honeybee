// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import AddIcon from "@mui/icons-material/Add";
import CancelIcon from "@mui/icons-material/Cancel";
import ClearAllIcon from "@mui/icons-material/ClearAll";
import RestoreIcon from "@mui/icons-material/Restore";
import SearchIcon from "@mui/icons-material/Search";
import {
  Alert,
  Button,
  Chip,
  IconButton,
  InputAdornment,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { AppSetting } from "@foxglove/studio-base/AppSetting";
import Stack from "@foxglove/studio-base/components/Stack";
import { useAppConfigurationValue } from "@foxglove/studio-base/hooks/useAppConfigurationValue";
import {
  useChordWords,
  useKeybindingRegistry,
  useResolvedKeybindings,
  useTitleTranslation,
} from "@foxglove/studio-base/keybindings/KeybindingsContext";
import {
  chordFromEvent,
  chordId,
  chordMatches,
  currentPlatform,
  formatChord,
  isImeComposition,
  type Chord,
} from "@foxglove/studio-base/keybindings/chord";
import {
  conflictsOf,
  resolveKeybindings,
  type KeybindingRegistry,
  type KeybindingRegistryState,
} from "@foxglove/studio-base/keybindings/registry";
import type {
  CommandDefinition,
  KeybindingOverride,
} from "@foxglove/studio-base/keybindings/types";
import {
  isReservedChord,
  parseUserKeybindings,
  serializeUserKeybindings,
  withCommandChords,
} from "@foxglove/studio-base/keybindings/userKeybindings";

const useStyles = makeStyles()((theme) => ({
  resetAll: {
    flex: "none",
  },
  categoryTitle: {
    color: theme.palette.text.secondary,
    fontWeight: 600,
    letterSpacing: "0.06em",
    textTransform: "uppercase",
  },
  row: {
    alignItems: "center",
    borderBottom: `1px solid ${theme.palette.divider}`,
    display: "grid",
    gap: theme.spacing(1, 2),
    gridTemplateColumns: "minmax(0, 1fr) fit-content(65%)",
    [theme.breakpoints.down("sm")]: { gridTemplateColumns: "minmax(0, 1fr)" },
    paddingBlock: theme.spacing(0.75),
  },
  title: {
    alignItems: "center",
    display: "flex",
    flexWrap: "wrap",
    gap: theme.spacing(1),
  },
  keys: {
    minWidth: 0,
    alignItems: "center",
    display: "flex",
    flexWrap: "wrap",
    gap: theme.spacing(0.5),
    justifyContent: "flex-end",
  },
  key: {
    maxWidth: "100%",
    fontFamily: theme.typography.fontMonospace,
    fontSize: theme.typography.pxToRem(12),
  },
  recording: {
    color: theme.palette.primary.main,
    fontStyle: "italic",
  },
  conflict: {
    color: theme.palette.warning.main,
    gridColumn: "1 / -1",
  },
}));

/** Categories in the order the page lists them; any other category follows. */
const CATEGORY_ORDER = ["segmentation", "playback", "moments", "timeline", "layout", "panels"];

const CATEGORY_TITLE_KEYS = {
  segmentation: "categorySegmentation",
  playback: "categoryPlayback",
  moments: "categoryMoments",
  timeline: "categoryTimeline",
  layout: "categoryLayout",
  panels: "categoryPanels",
} as const;

const noSubscribe = () => () => {};

function useRegistryState(
  registry: KeybindingRegistry | undefined,
): KeybindingRegistryState | undefined {
  return useSyncExternalStore(registry ? registry.store.subscribe : noSubscribe, () =>
    registry?.store.getState(),
  );
}

type Notice = { severity: "error" | "info"; text: string };

/**
 * The keyboard shortcuts tab of the settings: every command with its keys, searchable. The
 * annotation commands can be given other keys, cleared and restored; the others are listed for
 * reference. Changes are the user layer of the keybinding registry, stored in this browser.
 */
export function KeyboardShortcutSettings(): React.JSX.Element {
  const { classes, cx } = useStyles();
  const { t } = useTranslation("keybindings");
  const titleOf = useTitleTranslation();
  const words = useChordWords();
  const registry = useKeybindingRegistry();
  const state = useRegistryState(registry);
  const resolved = useResolvedKeybindings();
  const [stored, setStored] = useAppConfigurationValue<string>(AppSetting.KEYBINDINGS_USER);
  const { overrides, ignored, unsupportedVersion } = useMemo(
    () => parseUserKeybindings(stored),
    [stored],
  );
  const [query, setQuery] = useState("");
  const [recording, setRecording] = useState<string>();
  const [notice, setNotice] = useState<Notice>();

  const label = (chord: Chord) => formatChord(chord, currentPlatform(), words);
  const defaults = useMemo(
    () => (state ? resolveKeybindings({ ...state, user: [] }) : undefined),
    [state],
  );
  const defaultChords = (command: string) =>
    defaults?.bindings.filter((binding) => binding.command.id === command).map((b) => b.chord) ??
    [];
  const chordsOf = (command: string) =>
    resolved.bindings.filter((binding) => binding.command.id === command).map((b) => b.chord);

  const save = (next: readonly KeybindingOverride[]) => {
    void setStored(serializeUserKeybindings(next));
  };
  const setChords = (command: string, chords: readonly Chord[] | undefined) => {
    setNotice(undefined);
    setRecording(undefined);
    save(withCommandChords(overrides, command, chords, defaultChords(command)));
  };

  // While a row records, the next key press is its new key (the registry runs no command for it).
  useEffect(() => {
    if (!registry || recording == undefined || unsupportedVersion === true) {
      return undefined;
    }
    const command = resolved.commands.get(recording);
    if (!command) {
      return undefined;
    }
    const capture = (event: KeyboardEvent) => {
      if (event.repeat || isImeComposition(event)) {
        return;
      }
      if (
        event.key === "Escape" &&
        !event.shiftKey &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey
      ) {
        setRecording(undefined);
        return;
      }
      const chord = chordFromEvent(event);
      if (!chord) {
        return;
      }
      setRecording(undefined);
      if (isReservedChord(chord)) {
        setNotice({ severity: "error", text: t("reservedKey", { key: label(chord) }) });
        return;
      }
      const current = chordsOf(command.id);
      if (current.some((other) => chordMatches(other, event))) {
        setNotice(undefined);
        return;
      }
      const next = withCommandChords(
        overrides,
        command.id,
        [...current, chord],
        defaultChords(command.id),
      );
      const proposed = state ? resolveKeybindings({ ...state, user: next }) : undefined;
      const binding = proposed?.bindings.find(
        (other) => other.command.id === command.id && chordId(other.chord) === chordId(chord),
      );
      const conflicts = proposed && binding ? conflictsOf(proposed.bindings, binding, event) : [];
      const blocking = conflicts.find((conflict) => conflict.kind === "blocking");
      if (blocking) {
        setNotice({
          severity: "error",
          text: t("conflictBlocking", {
            key: label(chord),
            other: titleOf(blocking.other.command.title),
          }),
        });
        return;
      }
      save(next);
      const note = conflicts[0];
      setNotice(
        note
          ? {
              severity: "info",
              text: t(note.kind === "wins" ? "conflictWins" : "conflictLoses", {
                key: label(chord),
                other: titleOf(note.other.command.title),
                command: titleOf(command.title),
              }),
            }
          : undefined,
      );
    };
    registry.capture.current = capture;
    return () => {
      if (registry.capture.current === capture) {
        registry.capture.current = undefined;
      }
    };
  });

  const search = query.trim().toLowerCase();
  const groups = useMemo(() => {
    const visible = [...resolved.commands.values()].filter((command) => command.hidden !== true);
    const matches = (command: CommandDefinition) =>
      search === "" ||
      titleOf(command.title).toLowerCase().includes(search) ||
      resolved.bindings.some(
        (binding) =>
          binding.command.id === command.id &&
          formatChord(binding.chord, currentPlatform(), words).toLowerCase().includes(search),
      );
    const rank = (category: string) => {
      const index = CATEGORY_ORDER.indexOf(category);
      return index === -1 ? CATEGORY_ORDER.length : index;
    };
    const categories = [...new Set(visible.map((command) => command.category))].sort(
      (a, b) => rank(a) - rank(b),
    );
    return categories
      .map((category) => ({
        category,
        commands: visible.filter((command) => command.category === category && matches(command)),
      }))
      .filter((group) => group.commands.length > 0);
  }, [resolved, search, titleOf, words]);
  const categoryTitle = (category: string) => {
    return Object.hasOwn(CATEGORY_TITLE_KEYS, category)
      ? t(CATEGORY_TITLE_KEYS[category as keyof typeof CATEGORY_TITLE_KEYS])
      : category;
  };
  const editableShown = [...resolved.commands.values()].some((c) => c.userEditable === true);

  return (
    <Stack gap={2} paddingBottom={2}>
      <Typography variant="body2" color="text.secondary">
        {t("settingsDescription")}
      </Typography>
      <Stack direction="row" gap={1} alignItems="center">
        <TextField
          size="small"
          fullWidth
          value={query}
          placeholder={t("searchShortcuts")}
          onFocus={() => {
            setRecording(undefined);
          }}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
          slotProps={{
            input: {
              startAdornment: (
                <InputAdornment position="start">
                  <SearchIcon fontSize="small" />
                </InputAdornment>
              ),
            },
            htmlInput: { "aria-label": t("searchShortcuts") },
          }}
        />
        <Button
          size="small"
          color="inherit"
          disabled={overrides.length === 0 && ignored === 0 && unsupportedVersion !== true}
          onClick={() => {
            setNotice(undefined);
            setRecording(undefined);
            save([]);
          }}
          className={classes.resetAll}
        >
          {t("resetAll")}
        </Button>
      </Stack>
      {unsupportedVersion === true && <Alert severity="warning">{t("unsupportedVersion")}</Alert>}
      {ignored > 0 && <Alert severity="warning">{t("ignoredEntries", { count: ignored })}</Alert>}
      {notice && (
        <Alert
          severity={notice.severity}
          onClose={() => {
            setNotice(undefined);
          }}
        >
          {notice.text}
        </Alert>
      )}
      {!editableShown && <Alert severity="info">{t("noEditableShortcuts")}</Alert>}
      {groups.length === 0 && (
        <Typography variant="body2" color="text.secondary">
          {t("noMatches")}
        </Typography>
      )}
      {groups.map(({ category, commands }) => (
        <section key={category} aria-label={categoryTitle(category)}>
          <Typography variant="caption" component="h3" className={classes.categoryTitle}>
            {categoryTitle(category)}
          </Typography>
          {commands.every((command) => command.userEditable !== true) && (
            <Typography variant="caption" component="p" color="text.secondary">
              {t("readOnlyCategory")}
            </Typography>
          )}
          {commands.map((command) => {
            const editable = command.userEditable === true && unsupportedVersion !== true;
            const chords = chordsOf(command.id);
            const modified = editable && overrides.some((entry) => entry.command === command.id);
            const name = titleOf(command.title);
            const conflict = resolved.bindings
              .filter((binding) => binding.command.id === command.id)
              .flatMap((binding) => conflictsOf(resolved.bindings, binding))
              .find((entry) => entry.kind === "blocking");
            return (
              <div key={command.id} className={classes.row} data-command={command.id}>
                <div className={classes.title}>
                  <Typography variant="body2">{name}</Typography>
                  {modified && <Chip size="small" color="primary" label={t("modified")} />}
                </div>
                <div className={classes.keys}>
                  {recording === command.id ? (
                    <Typography variant="body2" className={classes.recording} role="status">
                      {t("pressKeys")}
                    </Typography>
                  ) : chords.length === 0 ? (
                    <Typography variant="body2" color="text.secondary">
                      {t("noShortcuts")}
                    </Typography>
                  ) : (
                    chords.map((chord) => (
                      <Chip
                        key={chordId(chord)}
                        size="small"
                        variant="outlined"
                        className={classes.key}
                        label={label(chord)}
                        onDelete={
                          editable
                            ? () => {
                                setChords(
                                  command.id,
                                  chords.filter((other) => chordId(other) !== chordId(chord)),
                                );
                              }
                            : undefined
                        }
                        deleteIcon={
                          <CancelIcon
                            aria-label={t("removeKey", { key: label(chord) })}
                            aria-hidden={false}
                          />
                        }
                      />
                    ))
                  )}
                  {editable && (
                    <>
                      <Tooltip title={t("addKey")}>
                        <IconButton
                          size="small"
                          aria-label={`${t("addKey")}: ${name}`}
                          aria-pressed={recording === command.id}
                          onBlur={() => {
                            setRecording(undefined);
                          }}
                          onClick={() => {
                            setNotice(undefined);
                            setRecording((current) =>
                              current === command.id ? undefined : command.id,
                            );
                          }}
                        >
                          <AddIcon fontSize="small" />
                        </IconButton>
                      </Tooltip>
                      <Tooltip title={t("clearKeys")}>
                        <span>
                          <IconButton
                            size="small"
                            aria-label={`${t("clearKeys")}: ${name}`}
                            disabled={chords.length === 0}
                            onClick={() => {
                              setChords(command.id, []);
                            }}
                          >
                            <ClearAllIcon fontSize="small" />
                          </IconButton>
                        </span>
                      </Tooltip>
                      <Tooltip title={t("resetCommand")}>
                        <span>
                          <IconButton
                            size="small"
                            aria-label={`${t("resetCommand")}: ${name}`}
                            disabled={!modified}
                            onClick={() => {
                              setChords(command.id, undefined);
                            }}
                          >
                            <RestoreIcon fontSize="small" />
                          </IconButton>
                        </span>
                      </Tooltip>
                    </>
                  )}
                </div>
                {conflict && (
                  <Typography variant="caption" className={cx(classes.conflict)}>
                    {t("conflictMarker", { other: titleOf(conflict.other.command.title) })}
                  </Typography>
                )}
              </div>
            );
          })}
        </section>
      ))}
    </Stack>
  );
}
