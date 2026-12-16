// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useSnackbar } from "notistack";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { v4 as uuidv4 } from "uuid";

import { useSegmentationHost } from "../segmentationHostContext";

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

  // Failure notices on screen, by batch. Every notice has its own key: the app's provider drops a
  // notice whose key is still showing, and a retry keeps its batch id.
  const failureKeys = useRef(new Map<string, string>());
  // Batches keep saving after the session ends or moves to another recording, so follow every
  // runtime the registry holds, not the session's current one.
  useEffect(
    () =>
      host.registry.subscribeStores((runtime, state, previous) => {
        if (state.submissionQueue === previous.submissionQueue) {
          return;
        }
        const current = new Map(state.submissionQueue.map((batch) => [batch.id, batch]));
        for (const before of previous.submissionQueue) {
          const batch = current.get(before.id);
          if (before.status === "failed" && batch?.status !== "failed") {
            // Retried or discarded: the notice no longer says what is true.
            const key = failureKeys.current.get(before.id);
            failureKeys.current.delete(before.id);
            if (key != undefined) {
              closeSnackbar(key);
            }
          }
          if (before.status !== "submitting" || !batch) {
            continue;
          }
          const count = batch.operations.length;
          if (batch.status === "succeeded") {
            enqueueSnackbar(t("submitSucceededToast", { count }), {
              variant: "success",
              key: `segmentation-submit-${uuidv4()}`,
            });
          } else if (batch.status === "failed") {
            const key = `segmentation-submit-${uuidv4()}`;
            failureKeys.current.set(batch.id, key);
            // The error itself shows on the canvas and in the queue; this says what to do next.
            // Another recording's queue is not on screen, so its notice says where to find it.
            const here = host.session.getState().runtime === runtime;
            const frames = batch.frameProgress;
            enqueueSnackbar(
              frames && frames.saved > 0
                ? t(here ? "submitPartlySavedToast" : "submitPartlySavedElsewhereToast", frames)
                : t(here ? "submitFailedToast" : "submitFailedElsewhereToast", { count }),
              { variant: "error", key },
            );
          }
        }
      }),
    [closeSnackbar, enqueueSnackbar, host, t],
  );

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
