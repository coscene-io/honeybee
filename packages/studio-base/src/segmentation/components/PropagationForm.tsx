// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  Alert,
  Button,
  Checkbox,
  Divider,
  MenuItem,
  Select,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";
import { useStore } from "zustand";
import type { StoreApi } from "zustand";

import { segmentationErrorText } from "../errors";
import { instanceStyles } from "../overlayColors";
import { armPropagationAutoplay } from "../propagationAutoplay";
import {
  MAX_PROPAGATION_RANGE,
  estimatedRangeFrames,
  loadPropagationRange,
  measuredCameraFps,
  parsePropagationRange,
  propagationRangeFrames,
  type PropagationRange,
  type PropagationRangeUnit,
} from "../propagationRange";
import type { CanvasPropagationScope } from "../propagationSeeds";
import { useSegmentationHost } from "../segmentationHostContext";
import type { PropagationRequest, SegmentationStore } from "../types";

/**
 * How far one click propagates: a preset, or a custom number of seconds or frames. The API needs
 * an end time (there is no open-ended stream) and the backend loads the whole range into memory,
 * so the range is bounded (`MAX_PROPAGATION_RANGE`); STOP ends it early and keeps every frame
 * received so far.
 */
export const PROPAGATION_RANGES_SEC = [2, 3, 5, 10, 20] as const;
const DEFAULT_RANGE_SEC = 10;
/** What the custom field shows when its unit is picked: a unit change never reuses a number. */
const DEFAULT_CUSTOM_RANGE = {
  seconds: String(DEFAULT_RANGE_SEC),
  frames: "300",
} as const satisfies Record<PropagationRangeUnit, string>;
const CUSTOM_RANGE = "custom";
type RangeChoice = number | typeof CUSTOM_RANGE;
const RANGE_UNITS: readonly PropagationRangeUnit[] = ["seconds", "frames"];
const RANGE_UNIT_KEYS = {
  seconds: "rangeUnitSeconds",
  frames: "rangeUnitFrames",
} as const satisfies Record<PropagationRangeUnit, string>;

export type PropagationDirection = "forward" | "backward" | "both";
const DIRECTION_KEYS = {
  forward: "directionForward",
  backward: "directionBackward",
  both: "directionBoth",
} as const satisfies Record<PropagationDirection, string>;
const DIRECTIONS = Object.keys(DIRECTION_KEYS) as PropagationDirection[];

const STATUS_KEYS = {
  running: "propagationRunning",
  stopping: "propagationStopping",
  completed: "propagationCompleted",
  cancelled: "propagationCancelled",
  failed: "propagationFailed",
} as const;

const useStyles = makeStyles()((theme) => ({
  root: { display: "flex", flexDirection: "column", gap: theme.spacing(1.5) },
  alert: { paddingTop: 0, paddingBottom: 0 },
  header: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 },
  fieldLabel: {
    display: "block",
    marginBottom: theme.spacing(0.5),
    color: theme.palette.text.secondary,
    fontWeight: 600,
  },
  instances: {
    maxHeight: 176,
    overflowY: "auto",
    border: `1px solid ${theme.palette.divider}`,
    borderRadius: theme.shape.borderRadius,
    paddingBottom: theme.spacing(0.25),
  },
  /** Select-all row: stays at the top while the list scrolls. */
  selectAll: {
    position: "sticky",
    top: 0,
    zIndex: 1,
    backgroundColor: theme.palette.background.paper,
    backgroundImage: `linear-gradient(${theme.palette.action.hover}, ${theme.palette.action.hover})`,
    borderBottom: `1px solid ${theme.palette.divider}`,
    "&:hover": {
      backgroundImage: `linear-gradient(${theme.palette.action.selected}, ${theme.palette.action.selected})`,
    },
  },
  hint: { display: "block", marginTop: theme.spacing(0.5) },
  instance: {
    display: "flex",
    alignItems: "center",
    gap: theme.spacing(0.75),
    minHeight: 30,
    padding: theme.spacing(0, 1, 0, 0.25),
    cursor: "pointer",
    "&:hover": { backgroundColor: theme.palette.action.hover },
  },
  checkbox: { padding: theme.spacing(0.5) },
  dot: { width: 10, height: 10, flexShrink: 0, borderRadius: 2 },
  instanceName: { flex: 1, minWidth: 0 },
  toggle: {
    textTransform: "none",
    padding: theme.spacing(0.25, 1),
    fontSize: theme.typography.body2.fontSize,
  },
  ranges: {
    "& > button": {
      whiteSpace: "nowrap",
      paddingInline: theme.spacing(0.5),
      flex: "1 0 auto",
      width: "auto",
    },
  },
  customRange: {
    display: "flex",
    alignItems: "flex-start",
    gap: theme.spacing(1),
    marginTop: theme.spacing(1),
  },
  customValue: { flex: 1 },
  customUnit: { minWidth: theme.spacing(11) },
}));

/**
 * One-click propagation for one canvas: the checked seeded instances on the canvas's current
 * frame go forward, backward or both from that frame for the chosen range, starting at once. "Both" runs forward, then backward, unless the user stopped forward; a failed side does not cancel the other.
 */
export function PropagationForm({
  store,
  scope,
  sourceReady = true,
  onStarted,
}: {
  store: StoreApi<SegmentationStore>;
  scope: CanvasPropagationScope | undefined;
  sourceReady?: boolean;
  /** Called once the run starts: progress and STOP then live in the global lock bar. */
  onStarted?: () => void;
}): React.JSX.Element {
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const host = useSegmentationHost();
  // Narrow subscriptions: the form stays open while frames stream in.
  const document = useStore(store, (state) => state.document);
  const interactionResetVersion = useStore(store, (state) => state.interactionResetVersion);
  const capabilities = useStore(store, (state) => state.propagationCapabilities);
  const capabilitiesError = useStore(store, (state) => state.propagationCapabilitiesError);
  const capabilitiesLoading = useStore(store, (state) => state.propagationCapabilitiesLoading);
  const selection = useStore(store, (state) => state.selection);
  const propagationStatus = useStore(store, (state) => state.propagation.status);
  const processedFrames = useStore(store, (state) => state.propagation.processedFrames);
  const [rangeChoice, setRangeChoice] = useState<RangeChoice>(DEFAULT_RANGE_SEC);
  const [customText, setCustomText] = useState<string>(DEFAULT_CUSTOM_RANGE.seconds);
  const [customUnit, setCustomUnit] = useState<PropagationRangeUnit>("seconds");
  const [model, setModel] = useState("sam2.1-motion");
  const [direction, setDirection] = useState<PropagationDirection>("forward");
  /** Instances the user checked; undefined follows the default (tree selection, else all). */
  const [checked, setChecked] = useState<string[] | undefined>();
  const [localError, setLocalError] = useState<string>();
  const [busy, setBusy] = useState<"idle" | "preparing" | "starting">("idle");
  const preparation = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      preparation.current?.abort();
    },
    [store, scope?.frameId],
  );
  useEffect(() => {
    setLocalError(undefined);
  }, [store, document?.record.id, interactionResetVersion]);
  // Another frame or canvas has other seeds: return to the default choice.
  useEffect(() => {
    setChecked(undefined);
  }, [scope?.frameId]);
  const frame = document?.frames.find((item) => item.id === scope?.frameId);
  const allowedModels = capabilities?.models ?? [model];
  const supportedParameters =
    allowedModels.includes(model) && !capabilitiesError && capabilitiesLoading !== true;
  useEffect(() => {
    if (!capabilities) {
      return;
    }
    if (!capabilities.models.includes(model) && capabilities.models[0]) {
      setModel(capabilities.models[0]);
    }
  }, [capabilities, model]);
  const allSeeds = scope?.seeds ?? [];
  const treeSelected = new Set(
    selection.filter((node) => node.type === "instance").map((node) => node.id),
  );
  const defaultChoice = allSeeds.some((seed) => treeSelected.has(seed.instanceId))
    ? allSeeds.filter((seed) => treeSelected.has(seed.instanceId)).map((seed) => seed.instanceId)
    : allSeeds.map((seed) => seed.instanceId);
  const chosen = new Set(checked ?? defaultChoice);
  const seeds = allSeeds.filter((seed) => chosen.has(seed.instanceId));
  const firstSeed = seeds[0];
  const hasSeed = seeds.length > 0;
  const styles = document && instanceStyles(document);
  const instanceLabel = (id: string) => {
    const instance = document?.instances.find((item) => item.id === id);
    const category = document?.classes.find((item) => item.id === instance?.classId);
    return {
      color: styles?.get(id)?.color ?? "transparent",
      className: category?.name,
      name: instance?.name ?? id,
    };
  };
  const toggleInstance = (id: string, change: "check" | "uncheck") => {
    const next = new Set(chosen);
    if (change === "check") {
      next.add(id);
    } else {
      next.delete(id);
    }
    setChecked(allSeeds.map((item) => item.instanceId).filter((item) => next.has(item)));
  };
  const polygonCount = seeds.reduce(
    (count, seed) => count + (seed.kind === "polygons" ? seed.polygons.length : 0),
    0,
  );
  const maskCount = seeds.filter((seed) => seed.kind === "mask").length;
  const allChosen = allSeeds.length > 0 && seeds.length === allSeeds.length;
  /** Everything checked clears all; none or some checks all, keeping what the user picked. */
  const toggleAll = () => {
    setChecked(allChosen ? [] : allSeeds.map((seed) => seed.instanceId));
  };
  const seedSummary = [
    t("seedInstances", { count: seeds.length }),
    ...(polygonCount > 0 ? [t("seedPolygons", { count: polygonCount })] : []),
    ...(maskCount > 0 ? [t("seedMasks", { count: maskCount })] : []),
  ].join(" · ");
  const running = ["running", "stopping"].includes(propagationStatus);
  const customRange =
    rangeChoice === CUSTOM_RANGE ? parsePropagationRange(customText, customUnit) : undefined;
  const range: PropagationRange | undefined =
    rangeChoice !== CUSTOM_RANGE
      ? { unit: "seconds", value: rangeChoice }
      : customRange && "range" in customRange
        ? customRange.range
        : undefined;
  const rangeError = customRange && "error" in customRange ? customRange.error : undefined;
  /** Seconds become frames on the seed's camera, at most `MAX_PROPAGATION_RANGE.frames` a side. */
  const listedFps = document?.videos.find((video) => video.id === frame?.videoId)?.fps;
  const documentFrames = document?.frames;
  // Live documents do not know the frame rate: measure it on the frames listed so far.
  const fps = useMemo(
    () =>
      listedFps != undefined && listedFps > 0
        ? listedFps
        : documentFrames && frame
          ? measuredCameraFps(documentFrames, frame.videoId)
          : undefined,
    [documentFrames, frame, listedFps],
  );
  const estimatedFrames =
    range?.unit === "seconds" ? estimatedRangeFrames(range.value, fps) : undefined;

  const start = () => {
    if (!frame || !firstSeed || !range || preparation.current != undefined) {
      return;
    }
    const requestLifetime = new AbortController();
    const isCancelled = () => requestLifetime.signal.aborted;
    preparation.current = requestLifetime;
    const session = host.session.getState();
    const unsubscribe = host.session.subscribe((live) => {
      if (live.open !== session.open || live.runtime !== session.runtime) {
        requestLifetime.abort();
      }
    });
    setLocalError(undefined);
    setBusy("preparing");
    /** Once the first run starts the popover closes, and this form with it. */
    let launched = false;
    void (async () => {
      // The document lists only the frames read so far: read the whole range first, so every
      // propagated frame has a local frame to land on.
      const seedNs = BigInt(frame.logTimeNs);
      const sides: ("forward" | "backward")[] =
        direction === "both" ? ["forward", "backward"] : [direction];
      await loadPropagationRange(host.sourceFrames.get(frame.videoId), seedNs, sides, range);
      if (isCancelled()) {
        return;
      }
      // The end of each run: the last frame forward, the earliest frame backward.
      const frames = store.getState().document?.frames ?? [];
      const runs = sides.flatMap((side) => {
        const targets = propagationRangeFrames(frames, frame, side, range);
        const end = side === "forward" ? targets.at(-1) : targets[0];
        return end ? [{ side, endTimeNs: end.logTimeNs }] : [];
      });
      if (runs.length === 0) {
        throw new Error(
          direction === "backward"
            ? t("noFramesBefore")
            : direction === "forward"
              ? t("noFramesAfter")
              : t("noFramesAround"),
        );
      }
      setBusy("starting");
      // The player stays on the seed while the runs go; afterwards it plays the propagated range
      // once, from its earliest frame to its latest, and stops there, unless the user took the
      // clock meanwhile.
      const ends = runs.map((run) => BigInt(run.endTimeNs));
      const autoplay = armPropagationAutoplay(host.session, {
        startNs: ends.reduce((earliest, end) => (end < earliest ? end : earliest), seedNs),
        endNs: ends.reduce((latest, end) => (end > latest ? end : latest), seedNs),
      });
      let processedFrames = 0;
      let completed = 0;
      /** Why each failed direction failed: starting the next run clears the store's error. */
      const failures: { side: "forward" | "backward"; requestId: string; reason: string }[] = [];
      /** A run that did not start at all (refused before it ran): the runner wrote no error. */
      let refused = false;
      for (const [index, run] of runs.entries()) {
        // Only a direction that ended on its own leads to the next: a failed one does not cancel
        // the other side (e.g. only one side crosses into another source file), but a STOP does,
        // also while its acknowledgement is pending or failed ("stopping"). Received frames stay
        // as drafts.
        if (isCancelled()) {
          break;
        }
        const request: PropagationRequest = {
          instanceId: firstSeed.instanceId,
          fromFrameId: frame.id,
          endTimeNs: run.endTimeNs,
          model,
          seeds,
        };
        const running = store.getState().startPropagation(request, {
          segment: { index: index + 1, count: runs.length, direction: run.side },
        });
        if (index === 0) {
          // The popover can close after launch while a second direction is still scheduled.
          preparation.current = undefined;
          launched = true;
          onStarted?.();
        }
        try {
          await running;
        } catch (error) {
          // Refused before it ran (e.g. the seed changed): no request went out and the store's
          // state is still the previous run's. The popover has closed, so the reason goes to the
          // store's notice with the other direction's, not to this form.
          refused = true;
          failures.push({ side: run.side, requestId: "", reason: segmentationErrorText(error) });
          continue;
        }
        const { propagation } = store.getState();
        processedFrames += propagation.processedFrames;
        if (propagation.status === "completed") {
          completed++;
        } else if (propagation.status === "failed") {
          failures.push({
            side: run.side,
            requestId: propagation.failure?.requestId ?? "",
            reason: propagation.failure?.reason ?? propagation.error ?? "",
          });
        } else {
          // Stopped by the user (or the context changed): the other direction does not start.
          break;
        }
      }
      if (failures.length > 0 && runs.length === 1 && refused && !isCancelled()) {
        store.setState({ error: failures[0]!.reason });
      } else if (failures.length > 0 && runs.length > 1 && !isCancelled()) {
        // One notice for the request: each failed direction's reason, then what happened to the
        // received frames once. The runner reported only the last run, and starting a run clears
        // the store's error, so the form writes it (as SegmentationImageEntry does for its state).
        store.setState({
          error: t(
            failures.length === runs.length
              ? processedFrames > 0
                ? "propagationAllDirectionsFailed"
                : "propagationAllDirectionsEmpty"
              : processedFrames > 0
                ? "propagationDirectionsFailed"
                : "propagationDirectionsEmpty",
            {
              failures: failures
                .map((failure) =>
                  t(
                    failure.requestId === ""
                      ? "propagationDirectionRefused"
                      : "propagationDirectionFailed",
                    {
                      direction: t(DIRECTION_KEYS[failure.side]),
                      requestId: failure.requestId,
                      reason: failure.reason,
                    },
                  ),
                )
                .join(" "),
            },
          ),
        });
      }
      autoplay.finish(!isCancelled() && completed === runs.length ? "completed" : "ended");
    })()
      .catch((error: unknown) => {
        if (isCancelled()) {
          return;
        }
        if (launched) {
          // The form is gone: the store's notice is what the user still sees.
          store.setState({ error: segmentationErrorText(error) });
        } else {
          setLocalError(segmentationErrorText(error));
        }
      })
      .finally(() => {
        unsubscribe();
        if (preparation.current === requestLifetime) {
          preparation.current = undefined;
        }
        setBusy("idle");
      });
  };

  return (
    <section className={classes.root} aria-label={t("propagationParameters")}>
      <div className={classes.header}>
        <Typography variant="subtitle2" component="h2">
          {t("instancePropagation")}
        </Typography>
        {frame && (
          <Typography variant="caption" color="text.secondary" aria-label={t("effectiveRange")}>
            {t("sourceFrameDirection", {
              frame: frame.index + 1,
              direction: t(DIRECTION_KEYS[direction]),
            })}
          </Typography>
        )}
      </div>
      {localError && (
        <Alert severity="error" variant="outlined" className={classes.alert}>
          {localError}
        </Alert>
      )}
      {capabilitiesLoading === true && (
        <Typography variant="caption" color="text.secondary" role="status">
          {t("loadingCapabilities")}
        </Typography>
      )}
      {capabilitiesError && (
        <Alert
          severity="warning"
          variant="outlined"
          className={classes.alert}
          action={
            <Button
              size="small"
              color="inherit"
              disabled={capabilitiesLoading}
              onClick={() => {
                void store.getState().refreshPropagationCapabilities();
              }}
            >
              {t("retryCapabilities")}
            </Button>
          }
        >
          {t("capabilitiesFailed", { error: capabilitiesError })}
        </Alert>
      )}

      <div>
        <div className={classes.header}>
          <Typography variant="caption" className={classes.fieldLabel}>
            {t("instances")}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {allSeeds.length === 0 ? t("noSeedsOnFrame") : hasSeed ? seedSummary : ""}
          </Typography>
        </div>
        {allSeeds.length > 0 && (
          <div className={classes.instances} role="group" aria-label={t("propagationInstances")}>
            {allSeeds.length > 1 && (
              <label className={`${classes.instance} ${classes.selectAll}`}>
                <Checkbox
                  size="small"
                  className={classes.checkbox}
                  checked={allChosen}
                  indeterminate={hasSeed && !allChosen}
                  slotProps={{ input: { "aria-label": t("selectAllInstances") } }}
                  onChange={toggleAll}
                />
                <Typography variant="body2" className={classes.instanceName}>
                  {t("selectAll")}
                </Typography>
                <Typography variant="caption" color="text.secondary" noWrap>
                  {seeds.length} / {allSeeds.length}
                </Typography>
              </label>
            )}
            {allSeeds.map((seed) => {
              const label = instanceLabel(seed.instanceId);
              return (
                <label key={seed.instanceId} className={classes.instance}>
                  <Checkbox
                    size="small"
                    className={classes.checkbox}
                    checked={chosen.has(seed.instanceId)}
                    onChange={(event) => {
                      toggleInstance(seed.instanceId, event.target.checked ? "check" : "uncheck");
                    }}
                  />
                  <span className={classes.dot} style={{ backgroundColor: label.color }} />
                  <Typography variant="body2" noWrap className={classes.instanceName}>
                    {label.className != undefined && (
                      <Typography component="span" variant="body2" color="text.secondary">
                        {label.className}{" "}
                      </Typography>
                    )}
                    {label.name}
                  </Typography>
                  <Typography variant="caption" color="text.secondary" noWrap>
                    {seed.kind === "mask"
                      ? t("geometryMask")
                      : t("seedPolygons", { count: seed.polygons.length })}
                  </Typography>
                </label>
              );
            })}
          </div>
        )}
        {allSeeds.length > 0 && !hasSeed && (
          <Typography variant="caption" color="warning.main" className={classes.hint} role="status">
            {t("selectAtLeastOne")}
          </Typography>
        )}
      </div>

      <div>
        <Typography variant="caption" className={classes.fieldLabel}>
          {t("direction")}
        </Typography>
        <ToggleButtonGroup
          exclusive
          fullWidth
          size="small"
          color="primary"
          value={direction}
          role="radiogroup"
          aria-label={t("propagationDirection")}
          onChange={(_event, value: PropagationDirection | ReactNull) => {
            if (value) {
              setDirection(value);
            }
          }}
        >
          {DIRECTIONS.map((value) => (
            <ToggleButton
              key={value}
              value={value}
              role="radio"
              aria-checked={direction === value}
              className={classes.toggle}
            >
              {t(DIRECTION_KEYS[value])}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
      </div>

      <div>
        <Typography variant="caption" className={classes.fieldLabel}>
          {t("range")}
        </Typography>
        <ToggleButtonGroup
          exclusive
          fullWidth
          size="small"
          color="primary"
          className={classes.ranges}
          value={rangeChoice}
          role="radiogroup"
          aria-label={t("propagationRange")}
          onChange={(_event, value: RangeChoice | ReactNull) => {
            if (value != undefined) {
              setRangeChoice(value);
            }
          }}
        >
          {PROPAGATION_RANGES_SEC.map((value) => (
            <ToggleButton
              key={value}
              value={value}
              role="radio"
              aria-checked={rangeChoice === value}
              className={classes.toggle}
            >
              {t("seconds", { count: value })}
            </ToggleButton>
          ))}
          <ToggleButton
            value={CUSTOM_RANGE}
            role="radio"
            aria-checked={rangeChoice === CUSTOM_RANGE}
            className={classes.toggle}
          >
            {t("rangeCustom")}
          </ToggleButton>
        </ToggleButtonGroup>
        {rangeChoice === CUSTOM_RANGE && (
          <div className={classes.customRange}>
            <TextField
              size="small"
              className={classes.customValue}
              value={customText}
              error={rangeError != undefined}
              helperText={
                rangeError != undefined
                  ? t(rangeError, {
                      max: MAX_PROPAGATION_RANGE[customUnit],
                      unit: t(RANGE_UNIT_KEYS[customUnit]),
                    })
                  : t("rangeCustomHint", {
                      max: MAX_PROPAGATION_RANGE[customUnit],
                      unit: t(RANGE_UNIT_KEYS[customUnit]),
                    })
              }
              slotProps={{
                htmlInput: {
                  "aria-label": t("rangeCustomValue"),
                  inputMode: customUnit === "frames" ? "numeric" : "decimal",
                },
              }}
              onChange={(event) => {
                setCustomText(event.target.value);
              }}
            />
            <Select
              size="small"
              className={classes.customUnit}
              value={customUnit}
              inputProps={{ "aria-label": t("rangeCustomUnit") }}
              onChange={(event) => {
                const unit = event.target.value;
                if (unit !== customUnit) {
                  setCustomUnit(unit);
                  setCustomText(DEFAULT_CUSTOM_RANGE[unit]);
                }
              }}
            >
              {RANGE_UNITS.map((unit) => (
                <MenuItem key={unit} value={unit}>
                  {t(RANGE_UNIT_KEYS[unit])}
                </MenuItem>
              ))}
            </Select>
          </div>
        )}
      </div>

      {allowedModels.length > 1 && (
        <div>
          <Typography variant="caption" className={classes.fieldLabel}>
            {t("model")}
          </Typography>
          <Select
            size="small"
            fullWidth
            value={model}
            inputProps={{ "aria-label": t("propagationModel") }}
            onChange={(event) => {
              setModel(event.target.value);
            }}
          >
            {allowedModels.map((value) => (
              <MenuItem key={value} value={value}>
                {value}
              </MenuItem>
            ))}
          </Select>
        </div>
      )}

      <Divider />
      <Button
        variant="contained"
        fullWidth
        disabled={
          !sourceReady || !hasSeed || !range || !supportedParameters || busy !== "idle" || running
        }
        onClick={start}
      >
        {busy === "preparing" ? t("readingFrames") : t("startPropagation")}
      </Button>
      {range && (
        <Typography variant="caption" color="text.secondary">
          {t(range.unit === "frames" ? "propagationHintFrames" : "propagationHint", {
            direction: t(DIRECTION_KEYS[direction]),
            count: range.value,
          })}
        </Typography>
      )}
      {estimatedFrames != undefined && (
        <Typography
          variant="caption"
          color={estimatedFrames > MAX_PROPAGATION_RANGE.frames ? "warning.main" : "text.secondary"}
        >
          {estimatedFrames > MAX_PROPAGATION_RANGE.frames
            ? t("rangeFramesCapped", {
                fps: Math.round(fps!),
                estimate: estimatedFrames,
                max: MAX_PROPAGATION_RANGE.frames,
              })
            : t("rangeFramesEstimate", { fps: Math.round(fps!), count: estimatedFrames })}
        </Typography>
      )}
      {propagationStatus !== "idle" && (
        <Typography variant="caption" color="text.secondary" aria-live="polite">
          {t("propagationProgress", {
            status: t(STATUS_KEYS[propagationStatus]),
            count: processedFrames,
          })}
        </Typography>
      )}
    </section>
  );
}
