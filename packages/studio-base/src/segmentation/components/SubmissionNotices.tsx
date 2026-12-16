// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useSnackbar } from "notistack";
import { useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

import { useSegmentationHost, useSegmentationSession } from "../segmentationHostContext";

const IN_FLIGHT_KEY = "segmentation-submit-in-flight";

/**
 * Feedback on background submissions. A batch leaves staging the moment it is submitted, so
 * nothing else tells the user when the save actually lands or fails, or that a reload meanwhile
 * loses it: the browser's before-unload prompt cannot say why it asks.
 */
export function SubmissionNotices(): ReactNull {
  const { t } = useTranslation("segmentation");
  const { enqueueSnackbar, closeSnackbar } = useSnackbar();
  const host = useSegmentationHost();

  // Batches keep saving after the session ends, so follow the runtime, not the open session.
  const runtime = useSegmentationSession((state) => state.runtime);
  useEffect(() => {
    if (!runtime) {
      return;
    }
    return runtime.store.subscribe((state, previous) => {
      if (state.submissionQueue === previous.submissionQueue) {
        return;
      }
      const before = new Map(previous.submissionQueue.map((batch) => [batch.id, batch.status]));
      for (const batch of state.submissionQueue) {
        if (before.get(batch.id) !== "submitting") {
          continue;
        }
        if (batch.status === "succeeded") {
          enqueueSnackbar(t("submitSucceededToast", { count: batch.operations.length }), {
            variant: "success",
            key: `segmentation-submit-${batch.id}`,
          });
        } else if (batch.status === "failed") {
          // The error itself shows on the canvas and in the queue; this says what to do next.
          enqueueSnackbar(t("submitFailedToast", { count: batch.operations.length }), {
            variant: "error",
            key: `segmentation-submit-${batch.id}`,
          });
        }
      }
    });
  }, [enqueueSnackbar, runtime, t]);

  // The before-unload guard stays the backstop; this says what a reload now would cost.
  const inFlight = useSyncExternalStore(
    host.registry.subscribe,
    host.registry.hasSubmissionsInFlight,
  );
  useEffect(() => {
    if (!inFlight) {
      return;
    }
    enqueueSnackbar(t("submitInFlightWarning"), {
      variant: "warning",
      key: IN_FLIGHT_KEY,
      persist: true,
    });
    return () => {
      closeSnackbar(IN_FLIGHT_KEY);
    };
  }, [closeSnackbar, enqueueSnackbar, inFlight, t]);

  return ReactNull;
}
