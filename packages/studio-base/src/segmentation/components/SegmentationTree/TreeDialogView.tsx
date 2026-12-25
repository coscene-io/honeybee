// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  InputLabel,
  MenuItem,
  Select,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import { memo, useId } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import { isImeComposition } from "@foxglove/studio-base/keybindings/chord";

import { DeleteFramesForm, type DeleteFramesDialogProps } from "./DeleteFramesDialog";
import {
  affectedInstancesOf,
  deleteFrameScopeAvailability,
  dialogNodesOf,
  dialogRequiresImage,
  dialogTitleKey,
  mergeTargetsOf,
  moveTargetsOf,
} from "./treeLogic";
import type { ActionAvailability } from "./treeLogic";
import type { DeleteScope, TreeDialog } from "./treeTypes";
import { compactSelection } from "../../editorTree";
import type { SegmentationDocument, SegmentationNodeRef } from "../../types";

const useStyles = makeStyles()((theme) => ({
  dialogField: { marginTop: theme.spacing(1) },
  affectedIds: {
    margin: 0,
    marginBottom: theme.spacing(2),
    wordBreak: "break-word",
    "& dd": { margin: 0, fontFamily: "monospace" },
  },
  scope: { marginTop: theme.spacing(2) },
  scopeReason: { display: "block", marginTop: theme.spacing(0.75) },
}));

type Affected = {
  compact: ReturnType<typeof compactSelection>;
  instances: string[];
};

function AffectedSummary({
  dialog,
  document,
  affected,
}: {
  dialog: TreeDialog;
  document: SegmentationDocument | undefined;
  affected: Affected;
}): React.JSX.Element {
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const { compact, instances } = affected;
  const names = (ids: string[], items: readonly { id: string; name: string }[]) =>
    ids
      .map((id) => items.find((item) => item.id === id)?.name ?? id)
      .join(t("affectedNameSeparator"));
  const item = (label: string, value: string | number) =>
    t("affectedItem", { label, value, interpolation: { escapeValue: false } });
  return (
    <>
      {dialog.type !== "rename" && document && (
        <Typography variant="body2" data-testid="affected-summary">
          {[
            compact.classes.length > 0 &&
              item(t("classes"), names(compact.classes, document.classes)),
            instances.length > 0 && item(t("instances"), names(instances, document.instances)),
            compact.polygons.length > 0 && item(t("polygonsFrame"), compact.polygons.length),
          ]
            .filter(Boolean)
            .join(t("affectedClauseSeparator"))}
        </Typography>
      )}
      {dialog.type !== "rename" && (
        <Box component="details" className={classes.affectedIds}>
          <summary>{t("idDetails")}</summary>
          <Box component="dl">
            <Typography component="dt" variant="caption">
              {t("classScopeIds")}
            </Typography>
            <Typography component="dd" variant="caption" aria-label={t("affectedClassIds")}>
              {compact.classes.join(", ") || "—"}
            </Typography>
            <Typography component="dt" variant="caption">
              {t("affectedInstanceIds")}
            </Typography>
            <Typography component="dd" variant="caption" aria-label={t("affectedInstanceIds")}>
              {instances.join(", ") || "—"}
            </Typography>
            <Typography component="dt" variant="caption">
              {t("selectedPolygonIds")}
            </Typography>
            <Typography component="dd" variant="caption" aria-label={t("affectedPolygonIds")}>
              {compact.polygons.join(", ") || "—"}
            </Typography>
          </Box>
        </Box>
      )}
    </>
  );
}

type FieldsProps = {
  dialog: TreeDialog | undefined;
  document: SegmentationDocument | undefined;
  focus: SegmentationNodeRef | undefined;
  dragged: SegmentationNodeRef | undefined;
  name: string;
  target: string;
  scope: DeleteScope;
  onName: (value: string) => void;
  onTarget: (value: string) => void;
  onScope: (value: DeleteScope) => void;
};

type TargetSelectProps = Pick<
  FieldsProps,
  "document" | "focus" | "dragged" | "target" | "onTarget"
> & { dialog: TreeDialog };

function TargetSelect({
  dialog,
  document,
  focus,
  dragged,
  target,
  onTarget,
}: TargetSelectProps): React.JSX.Element {
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const merge = dialog.type === "merge";
  const label = merge ? t("targetInstance") : t("targetClass");
  return (
    <FormControl fullWidth className={classes.dialogField}>
      <InputLabel id="seg-target-label">{label}</InputLabel>
      <Select
        labelId="seg-target-label"
        label={label}
        value={target}
        onChange={(event) => {
          onTarget(event.target.value);
        }}
      >
        {merge
          ? mergeTargetsOf(document, dialog, dragged, focus).map((instance) => (
              <MenuItem key={instance.id} value={instance.id}>
                {document?.classes.find((category) => category.id === instance.classId)?.name} /{" "}
                {instance.name} ({instance.id})
              </MenuItem>
            ))
          : document != undefined && dialog.type === "move"
            ? moveTargetsOf(document, dialog.node, dragged, focus).map((category) => (
                <MenuItem key={category.id} value={category.id}>
                  {category.name} ({category.id})
                </MenuItem>
              ))
            : []}
      </Select>
    </FormControl>
  );
}

function DialogFields(
  props: FieldsProps & {
    frameScope: ActionAvailability;
    rangeDisabled: boolean;
    onSubmit: () => void;
  },
): React.JSX.Element {
  const { dialog, document, focus, dragged, name, scope, frameScope, onName, onScope, onSubmit } =
    props;
  const { classes } = useStyles();
  const { t } = useTranslation("segmentation");
  const frameReasonId = useId();
  const frameReason =
    frameScope.disabled && frameScope.reasonKey ? t(frameScope.reasonKey) : undefined;
  return (
    <>
      {dialog?.type === "rename" && (
        <TextField
          autoFocus
          fullWidth
          label={dialog.node.type === "instance" ? t("instanceName") : t("className")}
          value={name}
          slotProps={{ htmlInput: { maxLength: 100 } }}
          onChange={(event) => {
            onName(event.target.value);
          }}
          onKeyDown={(event) => {
            // Enter confirms, as in the new-class row; not while an IME is composing.
            if (event.key === "Enter" && !isImeComposition(event.nativeEvent)) {
              event.preventDefault();
              onSubmit();
            }
          }}
          className={classes.dialogField}
        />
      )}
      {(dialog?.type === "merge" || dialog?.type === "move") && (
        <TargetSelect {...props} dialog={dialog} />
      )}
      {dialog?.type === "merge" && (
        <Typography variant="body2" className={classes.dialogField}>
          {t("mergeHint")}
        </Typography>
      )}
      {dialog?.type === "move" && (
        <Typography variant="body2" className={classes.dialogField}>
          {t("moveHint")}
        </Typography>
      )}
      {dialog?.type === "merge" &&
        mergeTargetsOf(document, dialog, dragged, focus).length === 0 && (
          <Typography color="text.secondary">{t("mergeNeedsAnotherInstance")}</Typography>
        )}
      {dialog?.type === "delete-class" && <Typography>{t("deleteClassHint")}</Typography>}
      {dialog?.type === "delete" && (
        <>
          {scope !== "range" && <Typography>{t("deleteSelectionHint")}</Typography>}
          <ToggleButtonGroup
            exclusive
            size="small"
            value={scope}
            onChange={(_event, value: DeleteScope | ReactNull) => {
              if (value) {
                onScope(value);
              }
            }}
            className={classes.scope}
          >
            <ToggleButton
              value="frame"
              disabled={frameScope.disabled}
              aria-describedby={frameReason ? frameReasonId : undefined}
            >
              {t("currentFrame")}
            </ToggleButton>
            <ToggleButton value="all">{t("allFrames")}</ToggleButton>
            {dialog.nodes.every((node) => node.type === "instance") && (
              <ToggleButton value="range" disabled={props.rangeDisabled}>
                {t("nearbyFrames")}
              </ToggleButton>
            )}
          </ToggleButtonGroup>
          {scope !== "range" && frameReason && (
            <Typography
              id={frameReasonId}
              variant="caption"
              color="text.secondary"
              className={classes.scopeReason}
            >
              {frameReason}
            </Typography>
          )}
        </>
      )}
    </>
  );
}

type TreeDialogViewProps = FieldsProps &
  Pick<DeleteFramesDialogProps, "store" | "sourceFrames" | "timelineStateFor"> & {
    currentFrameId: string | undefined;
    error: string | undefined;
    hardLocked: boolean;
    editLocked: boolean;
    onClose: () => void;
    onConfirm: (frameIds?: readonly string[]) => void;
  };

/** The rename, merge, move and delete confirmation dialog. */
export const TreeDialogView = memo(function TreeDialogView(
  props: TreeDialogViewProps,
): React.JSX.Element {
  const {
    dialog,
    document,
    currentFrameId,
    error,
    name,
    target,
    scope,
    hardLocked,
    editLocked,
    onClose,
    onConfirm,
  } = props;
  const { t } = useTranslation("segmentation");
  const compact = document
    ? compactSelection(document, dialogNodesOf(dialog))
    : { classes: [], instances: [], polygons: [] };
  const instances = document
    ? affectedInstancesOf(document, compact).filter(
        (id) => dialog?.type !== "merge" || id !== target,
      )
    : [];
  const frameScope: ActionAvailability =
    dialog?.type === "delete"
      ? deleteFrameScopeAvailability({
          document,
          nodes: dialog.nodes,
          frameId: currentFrameId,
          editLocked,
        })
      : { disabled: false };
  const confirmDisabled =
    hardLocked ||
    (editLocked && dialogRequiresImage(document, dialog, scope)) ||
    (dialog?.type === "delete" && scope === "frame" && frameScope.disabled) ||
    ((dialog?.type === "merge" || dialog?.type === "move") && !target) ||
    (dialog?.type === "rename" && !name.trim());
  const fields = (
    <>
      {error && <Alert severity="error">{error}</Alert>}
      {dialog && (
        <AffectedSummary dialog={dialog} document={document} affected={{ compact, instances }} />
      )}
      <DialogFields
        {...props}
        frameScope={frameScope}
        rangeDisabled={editLocked || !currentFrameId}
        onSubmit={() => {
          if (!confirmDisabled) {
            onConfirm();
          }
        }}
      />
    </>
  );
  return (
    <Dialog open={dialog != undefined} onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>{t(dialogTitleKey(dialog))}</DialogTitle>
      {dialog?.type === "delete" && scope === "range" ? (
        <DeleteFramesForm
          store={props.store}
          sourceFrames={props.sourceFrames}
          timelineStateFor={props.timelineStateFor}
          disabled={confirmDisabled || !currentFrameId}
          selection={{ instanceIds: instances, onConfirm }}
          onClose={onClose}
        >
          {fields}
        </DeleteFramesForm>
      ) : (
        <>
          <DialogContent>{fields}</DialogContent>
          <DialogActions>
            <Button onClick={onClose}>{t("cancel")}</Button>
            <Button
              disabled={confirmDisabled}
              onClick={() => {
                onConfirm();
              }}
            >
              {dialog?.type === "delete" || dialog?.type === "delete-class"
                ? t("delete")
                : t("confirm")}
            </Button>
          </DialogActions>
        </>
      )}
    </Dialog>
  );
});
