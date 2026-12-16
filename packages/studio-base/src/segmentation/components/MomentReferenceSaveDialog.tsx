// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  Alert,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Typography,
} from "@mui/material";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { makeStyles } from "tss-react/mui";

import {
  useWorkspaceSlot,
  type MomentSaveGuard,
} from "@foxglove/studio-base/context/WorkspaceSlots";

import {
  momentReferenceIssues,
  submitReferences,
  type MomentReferenceIssues,
  type UnsubmittedReference,
} from "../momentReferences";
import { useSegmentationHost } from "../segmentationHostContext";

const useStyles = makeStyles()((theme) => ({
  error: { marginTop: theme.spacing(2), overflowWrap: "anywhere" },
}));

type MomentSaveAnswer = Awaited<ReturnType<MomentSaveGuard>>;
type Request = { issues: MomentReferenceIssues; resolve: (answer: MomentSaveAnswer) => void };

function targetName({ runtime, reference }: UnsubmittedReference): string | undefined {
  const document = runtime.store.getState().document;
  const name = (reference.targetType === "class" ? document?.classes : document?.instances)?.find(
    (item) => item.id === reference.targetId,
  )?.name;
  return name === "" ? undefined : name;
}

/**
 * Keeps a moment from storing a reference whose class or instance the server does not have. Saving
 * such a moment asks to submit the annotations first; the moment is saved only once that succeeded,
 * and its form stays as it is otherwise.
 */
export function MomentReferenceSaveDialog({
  slotId,
}: {
  slotId: string;
}): ReactNull | React.JSX.Element {
  const { t } = useTranslation("segmentation");
  const { classes } = useStyles();
  const host = useSegmentationHost();
  const pending = useRef<Request | undefined>(undefined);
  const [request, setRequest] = useState<Request>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();

  const settle = useCallback((answer: MomentSaveAnswer) => {
    pending.current?.resolve(answer);
    pending.current = undefined;
    setRequest(undefined);
  }, []);

  const guard = useCallback<MomentSaveGuard>(
    async ({ values, previousValues }) => {
      const issues = momentReferenceIssues(host, values, previousValues);
      if (issues.missing.length === 0 && issues.unsubmitted.length === 0) {
        return "save";
      }
      pending.current?.resolve("cancel");
      return await new Promise<MomentSaveAnswer>((resolve) => {
        const next = { issues, resolve };
        pending.current = next;
        setSubmitting(false);
        setError(undefined);
        setRequest(next);
      });
    },
    [host],
  );
  useWorkspaceSlot("momentSaveGuards", slotId, guard);
  useEffect(
    () => () => {
      pending.current?.resolve("cancel");
      pending.current = undefined;
    },
    [],
  );

  if (!request) {
    return ReactNull;
  }
  const { missing, unsubmitted } = request.issues;
  const submitAndSave = async () => {
    setSubmitting(true);
    setError(undefined);
    try {
      await submitReferences(unsubmitted, t("referenceSubmitIncomplete"));
      // Cancelled meanwhile: the annotations stay submitted, the moment is not saved.
      if (pending.current === request) {
        settle("save");
      }
    } catch (cause) {
      if (pending.current === request) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setSubmitting(false);
      }
    }
  };
  const cancel = () => {
    settle("cancel");
  };
  return (
    <Dialog
      open
      onClose={cancel}
      fullWidth
      maxWidth="xs"
      aria-labelledby="moment-reference-save-title"
      onKeyDown={(event) => {
        // Keep the dialog's keyboard actions from reaching the workspace shortcuts.
        if (event.key === "Escape" || event.key === "Enter") {
          event.stopPropagation();
        }
      }}
    >
      <DialogTitle id="moment-reference-save-title">
        {t(missing.length > 0 ? "referenceMissingTitle" : "referenceUnsubmittedTitle")}
      </DialogTitle>
      <DialogContent>
        {missing.length > 0 ? (
          <Typography variant="body2">{t("referenceMissingHint")}</Typography>
        ) : (
          <>
            <Typography variant="body2" gutterBottom>
              {unsubmitted
                .map((item) =>
                  t(
                    item.reference.targetType === "class"
                      ? "referenceClassName"
                      : "referenceInstanceName",
                    {
                      name: targetName(item) ?? t("unnamed"),
                    },
                  ),
                )
                .join(t("referenceSeparator"))}
            </Typography>
            <Typography variant="body2" color="text.secondary">
              {t("referenceUnsubmittedHint")}
            </Typography>
          </>
        )}
        {error != undefined && (
          <Alert severity="error" className={classes.error}>
            {t("referenceSubmitFailed", { error })}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button color="inherit" onClick={cancel}>
          {t(missing.length > 0 ? "referenceBackToMoment" : "cancel")}
        </Button>
        {missing.length === 0 && (
          <Button
            variant="contained"
            disabled={submitting}
            startIcon={submitting ? <CircularProgress size={14} color="inherit" /> : undefined}
            onClick={() => {
              void submitAndSave();
            }}
          >
            {t(submitting ? "submitting" : "submitAndSaveMoment")}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}
