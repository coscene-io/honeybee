// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { parseSpatialReference, type SpatialReference } from "./components/MomentReferencePicker";
import { segmentationErrorText } from "./errors";
import type { SegmentationRuntime } from "./runtime";
import type { SegmentationHost } from "./segmentationHostContext";
import type { SegmentationStore, StagedOperation } from "./types";

/**
 * - `submitted`: on the server, and not deleted locally.
 * - `unsubmitted`: shown in the editor, but staged, queued, being saved or in a failed batch.
 * - `missing`: not in the editor: discarded, undone or deleted.
 */
export type ReferenceStatus = "submitted" | "unsubmitted" | "missing";

export function referenceStatus(
  { targetType, targetId }: SpatialReference,
  { document, persistedTargets }: Pick<SegmentationStore, "document" | "persistedTargets">,
): ReferenceStatus {
  const has = (targets: Pick<NonNullable<typeof document>, "classes" | "instances"> | undefined) =>
    (targetType === "class" ? targets?.classes : targets?.instances)?.some(
      (item) => item.id === targetId,
    ) === true;
  return !has(document) ? "missing" : has(persistedTargets) ? "submitted" : "unsubmitted";
}

export type UnsubmittedReference = { runtime: SegmentationRuntime; reference: SpatialReference };

/** What stands in the way of saving a moment with these metadata values. */
export type MomentReferenceIssues = {
  /** Can be saved once their target is submitted. */
  unsubmitted: UnsubmittedReference[];
  /** Point at nothing, whatever is submitted. */
  missing: string[];
};

/**
 * Checks the references a moment is about to gain. Values it already has are left alone: a target
 * deleted since must not make the moment impossible to edit. Nor is a reference to a recording that
 * is not loaded, unless it was inserted here before its target was submitted.
 */
export function momentReferenceIssues(
  host: Pick<SegmentationHost, "registry" | "session">,
  values: readonly string[],
  previousValues: readonly string[],
): MomentReferenceIssues {
  const { runtime: active, previewRuntime, unsubmittedReferences } = host.session.getState();
  const runtimes = [active, previewRuntime, ...host.registry.runtimes()];
  const issues: MomentReferenceIssues = { unsubmitted: [], missing: [] };
  for (const value of new Set(values)) {
    const reference = previousValues.includes(value) ? undefined : parseSpatialReference(value);
    if (!reference) {
      continue;
    }
    const runtime = runtimes.find(
      (item) => item?.store.getState().document?.record.id === reference.recordId,
    );
    if (!runtime) {
      if (unsubmittedReferences?.has(value) === true) {
        issues.missing.push(value);
      }
      continue;
    }
    const status = referenceStatus(reference, runtime.store.getState());
    if (status === "missing") {
      issues.missing.push(value);
    } else if (status === "unsubmitted") {
      issues.unsubmitted.push({ runtime, reference });
    }
  }
  return issues;
}

/**
 * Submits what the references need, through the submission queue, and waits for the outcome. A
 * failed batch holds every later one, so it is retried first. Throws with the reason unless the
 * server has every target in the end.
 */
export async function submitReferences(
  references: readonly UnsubmittedReference[],
  incompleteMessage: string,
): Promise<void> {
  const byRuntime = new Map<SegmentationRuntime, SpatialReference[]>();
  for (const { runtime, reference } of references) {
    byRuntime.set(runtime, [...(byRuntime.get(runtime) ?? []), reference]);
  }
  for (const [{ store }, targets] of byRuntime) {
    const creates = ({ patch }: StagedOperation) =>
      targets.some(
        ({ targetType, targetId }) =>
          (targetType === "class" ? patch.classes : patch.instances)?.[targetId] != undefined,
      );
    const failed = store.getState().submissionQueue.find((batch) => batch.status === "failed");
    try {
      if (failed) {
        store.getState().retrySubmission(failed.id);
      }
      if (store.getState().stagedOperations.some(creates)) {
        store.getState().submit();
      }
    } catch (error) {
      throw new Error(segmentationErrorText(error), { cause: error });
    }
    await store.getState().waitForSubmissions();
    const state = store.getState();
    if (targets.some((reference) => referenceStatus(reference, state) !== "submitted")) {
      const batch = state.submissionQueue.find((item) => item.status === "failed");
      throw new Error(batch?.error ?? incompleteMessage);
    }
  }
}
