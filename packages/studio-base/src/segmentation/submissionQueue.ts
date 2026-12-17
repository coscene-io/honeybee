// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { v4 as uuidv4 } from "uuid";

import { SegmentationError, segmentationErrorText } from "./errors";
import { patchAnnotationKeys } from "./service";
import type { StoreInternals } from "./storeInternals";
import type { SegmentationStore, SubmissionBatch } from "./types";

/** Acknowledged batches listed for feedback. */
const KEPT_SUCCEEDED_BATCHES = 5;

/** Changes the server does not have yet, counted in operations. */
export type SubmissionProgress = {
  /** Staged locally, not submitted. */
  staged: number;
  /** In batches queued or being saved: a page unload now drops them. */
  inFlight: number;
  /** In failed batches, waiting for a retry or a discard. */
  failed: number;
  /** In batches queued behind a failed one: nothing saves them until it is retried or discarded. */
  blocked: number;
};

/** Compare with `shallow` when selecting it from the store: it is a new object each call. */
export function submissionProgress(
  state: Pick<SegmentationStore, "stagedOperations" | "submissionQueue">,
): SubmissionProgress {
  let inFlight = 0;
  let failed = 0;
  let blocked = 0;
  // In queue order: a failed batch holds every batch after it (see `createSubmissionQueue`).
  for (const batch of state.submissionQueue) {
    if (batch.status === "queued" && failed > 0) {
      blocked += batch.operations.length;
    } else if (batch.status === "queued" || batch.status === "submitting") {
      inFlight += batch.operations.length;
    } else if (batch.status === "failed") {
      failed += batch.operations.length;
    }
  }
  return { staged: state.stagedOperations.length, inFlight, failed, blocked };
}

/**
 * The store's submission queue. Batches are saved one at a time, in order. A failed batch holds
 * every batch after it: they may build on it (an instance it creates), and saving them first
 * would write over what it should have saved.
 */
export function createSubmissionQueue(
  context: StoreInternals,
): Pick<
  SegmentationStore,
  "submit" | "waitForSubmissions" | "retrySubmission" | "discardSubmission"
> {
  const { service, get, set, isDisposed, rebuild, assertEditable } = context;
  let pumpPromise: Promise<void> | undefined;
  let reconciliation: Promise<void> | undefined;
  function updateBatch(id: string, changes: Partial<SubmissionBatch>) {
    set({
      submissionQueue: get().submissionQueue.map((batch) =>
        batch.id === id ? { ...batch, ...changes } : batch,
      ),
    });
  }
  /**
   * Batches are sent in order. A failed batch holds every batch after it: they may build on it
   * (an instance it creates), and saving them first would write over what it should have saved.
   */
  function nextBatch(): SubmissionBatch | undefined {
    const batch = get().submissionQueue.find((item) => item.status !== "succeeded");
    return batch?.status === "queued" ? batch : undefined;
  }
  /** Acknowledged batches stay listed for feedback, the most recent few only. */
  function withoutOldSuccesses(queue: SubmissionBatch[]): SubmissionBatch[] {
    let kept = 0;
    return queue
      .reduceRight<SubmissionBatch[]>((result, batch) => {
        if (batch.status !== "succeeded" || ++kept <= KEPT_SUCCEEDED_BATCHES) {
          result.push(batch);
        }
        return result;
      }, [])
      .reverse();
  }
  async function pump() {
    for (;;) {
      const batch = nextBatch();
      if (!batch || isDisposed() || !context.base()) {
        return;
      }
      updateBatch(batch.id, { status: "submitting" });
      try {
        const result = await service.submit(
          {
            id: batch.id,
            message: batch.message,
            operations: batch.operations,
          },
          (frameProgress) => {
            if (!isDisposed()) {
              updateBatch(batch.id, { frameProgress });
            }
          },
        );
        if (isDisposed()) {
          return;
        }
        const before = context.base() ?? result.document;
        context.recordSave(
          batch.operations.flatMap((operation) => patchAnnotationKeys(before, operation.patch)),
        );
        // The service hands over a document of its own; values in it are never changed in place.
        context.setBase(result.document);
        updateBatch(batch.id, { status: "succeeded", error: undefined });
        set({ submissionQueue: withoutOldSuccesses(get().submissionQueue) });
        if (result.warning) {
          set({ error: result.warning });
        }
      } catch (error) {
        if (isDisposed()) {
          return;
        }
        updateBatch(batch.id, { status: "failed", error: segmentationErrorText(error) });
        set({ error: segmentationErrorText(error) });
      }
      rebuild();
    }
  }
  function startPump() {
    if (pumpPromise) {
      return;
    }
    const completion: Promise<void> = Promise.resolve()
      .then(pump)
      .finally(() => {
        if (pumpPromise === completion) {
          pumpPromise = undefined;
          if (!isDisposed() && nextBatch()) {
            startPump();
          }
        }
      });
    pumpPromise = completion;
  }
  return {
    // No message: the queue shows the localized default (`defaultBatchMessage`). Local only.
    submit(commitMessage = "") {
      if (context.inTransaction()) {
        throw new SegmentationError("errorSubmitDuringCommand");
      }
      assertEditable();
      context.clearRedo();
      set({ canRedo: false });
      if (get().stagedOperations.length === 0) {
        return undefined;
      }
      const id = uuidv4();
      set({
        submissionQueue: [
          ...get().submissionQueue,
          {
            id,
            message: commitMessage,
            // Staged operations are immutable, so the queue can take them as they are.
            operations: get().stagedOperations,
            status: "queued",
          },
        ],
        stagedOperations: [],
        editing: false,
        drawing: undefined,
      });
      startPump();
      return id;
    },
    async waitForSubmissions() {
      for (
        let pending = reconciliation ?? pumpPromise;
        pending;
        pending = reconciliation ?? pumpPromise
      ) {
        await pending;
      }
    },
    retrySubmission(id) {
      assertEditable();
      const batch = get().submissionQueue.find((item) => item.id === id);
      if (batch?.status !== "failed") {
        throw new SegmentationError("errorRetryNotFailed");
      }
      if (reconciliation) {
        return;
      }
      updateBatch(id, { status: "queued", error: undefined });
      startPump();
    },
    discardSubmission(id) {
      assertEditable();
      if (get().submissionQueue.find((item) => item.id === id)?.status !== "failed") {
        throw new SegmentationError("errorDiscardNotFailed");
      }
      reconciliation ??= Promise.resolve()
        .then(async () => {
          // Some changes may already have persisted. Keep the failed batch and block retries
          // until reconciliation succeeds so the pre-submit base is never shown as current.
          if (!(await context.reconcileFailedSubmission()) || isDisposed()) {
            return;
          }
          const queue = get().submissionQueue;
          const index = queue.findIndex((item) => item.id === id);
          // The later batches were never sent. Return them to staging ahead of newer edits.
          const unsent = queue.slice(index + 1).flatMap((batch) => batch.operations);
          context.clearRedo();
          set({
            submissionQueue: queue.slice(0, index),
            stagedOperations: [...unsent, ...get().stagedOperations],
            canRedo: false,
            editing: false,
            drawing: undefined,
          });
          rebuild();
        })
        .finally(() => {
          reconciliation = undefined;
        });
    },
  };
}
