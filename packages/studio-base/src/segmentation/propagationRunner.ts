// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as _ from "lodash-es";
import { v4 as uuidv4 } from "uuid";

import { SegmentationError, segmentationText, segmentationErrorText } from "./errors";
import { maskObservation, maskOf, polygonObservation, polygonsOf } from "./maskGeometry";
import {
  applySegmentationPatches,
  cloneSegmentation,
  frameInstanceKey,
  propagationTargets,
  resolvePropagationSeeds,
  validatePropagationCapabilities,
} from "./service";
import type { StoreInternals } from "./storeInternals";
import type {
  FrameInstance,
  PropagationContext,
  SegmentationStore,
  StagedOperation,
} from "./types";

/** Propagated results are written to the store at most this often (the rest wait, batched). */
export const PUBLISH_INTERVAL_MS = 300;

/**
 * How long a run may wait for the server's `ready` or its first result before it fails. The
 * server sends nothing at all while it prepares the media and the model: on dev that took 10–39 s
 * per run (2026-12-25), so 120 s leaves three times the slowest seen, while a run that is queued
 * or stuck no longer shows "preparing" forever. Once ready or a result has arrived, the run is no
 * longer timed: a long range streams for minutes.
 */
export const PROPAGATION_PREPARATION_TIMEOUT_MS = 120_000;

/**
 * Propagation runs for the store: streams inferred frames into staging (one undo step per run)
 * in batches, while the current frame stays on the seed, and stops on request or when the
 * context changes.
 */
export function createPropagationRunner(shared: StoreInternals): Pick<
  SegmentationStore,
  "startPropagation" | "stopPropagation"
> & {
  /** After the store is disposed: cancel a running run on the server, abort its stream. */
  dispose: () => void;
} {
  const { service, get, set, isDisposed, assertEditable, document } = shared;
  let propagationController: AbortController | undefined;
  type PropagationSession = {
    context: PropagationContext;
    controller: AbortController;
    iteratorDone: boolean;
    stopRequested: boolean;
    cancelPending: boolean;
    /** The server neither got ready nor sent a result in time; the run fails, it is not a STOP. */
    timedOut: boolean;
    /** Writes the results received so far; they are kept when the run stops. */
    publish?: () => void;
  };
  let propagationSession: PropagationSession | undefined;
  function acknowledgeStop(session: PropagationSession): void {
    session.cancelPending = false;
    if (
      isDisposed() ||
      propagationSession !== session ||
      propagationController !== session.controller
    ) {
      return;
    }
    set({
      propagation: {
        ...get().propagation,
        status: "cancelled",
        cancellationPending: false,
        error: undefined,
      },
      error: undefined,
    });
  }
  function requestStop(session: PropagationSession): void {
    if (
      session.cancelPending ||
      isDisposed() ||
      propagationSession !== session ||
      !["running", "stopping"].includes(get().propagation.status)
    ) {
      return;
    }
    session.stopRequested = true;
    session.cancelPending = true;
    // What arrived before STOP stays, as it would have had each result been written at once.
    session.publish?.();
    session.controller.abort();
    set({
      propagation: {
        ...get().propagation,
        status: "stopping",
        cancellationPending: true,
        error: undefined,
      },
      error: undefined,
    });
    if (!service.cancelPropagation) {
      if (session.iteratorDone) {
        acknowledgeStop(session);
      }
      return;
    }
    void Promise.resolve()
      .then(async () => await service.cancelPropagation!(cloneSegmentation(session.context)))
      .then((ack) => {
        const acknowledgementStatus: unknown = ack.status;
        if (ack.requestId !== session.context.requestId || acknowledgementStatus !== "cancelled") {
          throw new SegmentationError("errorCancelAckMismatch");
        }
        acknowledgeStop(session);
      })
      .catch((error: unknown) => {
        session.cancelPending = false;
        if (
          !isDisposed() &&
          propagationSession === session &&
          propagationController === session.controller
        ) {
          set({
            propagation: {
              ...get().propagation,
              status: "stopping",
              cancellationPending: false,
              error: segmentationErrorText(error),
            },
            error: segmentationErrorText(error),
          });
        }
      });
  }
  return {
    async startPropagation(request, options) {
      assertEditable();
      if (get().propagationCapabilitiesLoading === true) {
        throw new SegmentationError("errorCapabilitiesPending");
      }
      if (get().propagationCapabilitiesError != undefined) {
        throw new SegmentationError("errorCapabilitiesUnavailable", {
          error: get().propagationCapabilitiesError!,
        });
      }
      validatePropagationCapabilities(request, get().propagationCapabilities);
      const initial = document();
      const source = initial.annotations[frameInstanceKey(request.fromFrameId, request.instanceId)];
      const sourceFrame = initial.frames.find((frame) => frame.id === request.fromFrameId);
      if (!sourceFrame || (!request.seeds && !source)) {
        throw new SegmentationError("errorSourceAnnotationNotLoaded");
      }
      // Forward or backward from the seed, in the order results arrive.
      const targets = propagationTargets(initial.frames, sourceFrame, request.endTimeNs);
      const seeds = resolvePropagationSeeds(request, source);
      for (const seed of seeds) {
        const annotation =
          initial.annotations[frameInstanceKey(request.fromFrameId, seed.instanceId)];
        if (
          !initial.instances.some((instance) => instance.id === seed.instanceId) ||
          (seed.kind === "mask"
            ? maskOf(annotation)?.counts !== seed.mask.counts
            : // The same polygon id can hold edited points: compare the geometry, not only ids.
              seed.polygons.some(
                (polygon) =>
                  !polygonsOf(annotation).some(
                    (item) => item.id === polygon.id && _.isEqual(item.points, polygon.points),
                  ),
              ))
        ) {
          throw new SegmentationError("errorSeedMismatch");
        }
      }
      if (seeds.length > 1 && service.supportsMultiInstanceSeeds !== true) {
        throw new SegmentationError("errorMultiInstanceSeedsUnsupported");
      }
      const instanceIds = seeds.map((seed) => seed.instanceId);
      const epoch = shared.documentEpoch();
      const context = Object.freeze({
        requestId: uuidv4(),
        recordId: initial.record.id,
        videoId: sourceFrame.videoId,
        instanceId: seeds[0]!.instanceId,
        instanceIds,
        seedSnapshotId: uuidv4(),
        fromFrameId: sourceFrame.id,
        generation: epoch,
      });
      const snapshot = cloneSegmentation({
        ...request,
        context,
        seeds,
        instanceId: seeds[0]!.instanceId,
      });
      const targetIds = new Set(targets.map((frame) => frame.id));
      const received = new Set<string>();
      const receivedFrames = new Map<string, Set<string>>();
      const controller = new AbortController();
      propagationController = controller;
      const session: PropagationSession = {
        context,
        controller,
        iteratorDone: false,
        stopRequested: false,
        cancelPending: false,
        timedOut: false,
      };
      propagationSession = session;
      const currentContext = () => {
        const current = get();
        return (
          !isDisposed() &&
          !controller.signal.aborted &&
          propagationController === controller &&
          // A save acknowledged mid-run (submit, then propagate) is not a context change.
          shared.documentEpoch() === epoch &&
          current.document?.record.id === context.recordId &&
          current.document.frames.some(
            (frame) => frame.id === current.currentFrameId && frame.videoId === context.videoId,
          )
        );
      };
      /** Writes go to the store only while the run's record context is the same. */
      const canWrite = () =>
        !isDisposed() &&
        propagationController === controller &&
        shared.documentEpoch() === epoch &&
        get().document?.record.id === context.recordId;
      // Accepted results wait here and are published together, once per time slice: a store
      // write republishes the document, and every subscriber (tree, canvases, mask layers)
      // works out its view again. One write per result made the UI the bottleneck of a run.
      let pending: StagedOperation[] = [];
      let publishedAt = performance.now();
      let publishTimer: ReturnType<typeof setTimeout> | undefined;
      const publish = () => {
        if (publishTimer != undefined) {
          clearTimeout(publishTimer);
          publishTimer = undefined;
        }
        publishedAt = performance.now();
        if (pending.length === 0 || !canWrite()) {
          return;
        }
        const operations = pending;
        pending = [];
        // The current document already includes every surviving queued/staged operation.
        // Rebase, complete window reads and undo still rebuild from the authoritative base.
        const next = applySegmentationPatches(
          document(),
          operations.map((operation) => operation.patch),
        );
        // Publish the accepted results atomically: a subscriber may synchronously STOP or
        // change context. Nothing from these results may be written after that callback.
        shared.clearRedo();
        set({
          canRedo: false,
          stagedOperations: [...get().stagedOperations, ...operations],
          document: next,
          ...shared.prunedRefs(next),
          propagation: { ...get().propagation, processedFrames: receivedFrames.size },
          error: undefined,
        });
      };
      session.publish = publish;
      /** A slow stream still shows its results within one slice. */
      const schedulePublish = () => {
        publishTimer ??= setTimeout(() => {
          publishTimer = undefined;
          if (currentContext()) {
            publish();
          }
        }, PUBLISH_INTERVAL_MS);
      };
      set({
        propagation: {
          status: "running",
          processedFrames: 0,
          startedAt: Date.now(),
          ...(options?.segment ? { segment: { ...options.segment } } : {}),
        },
        editing: false,
        drawing: undefined,
        error: undefined,
      });
      const detachContext = shared.subscribe(() => {
        if (!currentContext() && !session.stopRequested) {
          requestStop(session);
        }
      });
      let chunkStarted = performance.now();
      let chunkResults = 0;
      // Until the server is ready or sends a result, the run is timed (see the constant).
      let preparationTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
        preparationTimer = undefined;
        if (isDisposed() || propagationSession !== session || controller.signal.aborted) {
          return;
        }
        // Not a STOP: the context subscription must not turn the abort into "stopping".
        session.timedOut = true;
        session.stopRequested = true;
        controller.abort();
        // Show it now: the aborted stream ends on its own time.
        failTimedOut();
        // Free the server's slot where the service can be told; aborting the stream is the rest.
        if (service.cancelPropagation) {
          session.cancelPending = true;
          void service.cancelPropagation(cloneSegmentation(context)).catch(() => undefined);
        }
      }, PROPAGATION_PREPARATION_TIMEOUT_MS);
      const prepared = () => {
        if (preparationTimer != undefined) {
          clearTimeout(preparationTimer);
          preparationTimer = undefined;
        }
      };
      /** A run that timed out fails with the reason, whatever the aborted stream did after. */
      const failTimedOut = () => {
        if (isDisposed() || propagationController !== controller) {
          return;
        }
        const reason = segmentationText("errorPropagationPreparationTimeout", {
          seconds: Math.round(PROPAGATION_PREPARATION_TIMEOUT_MS / 1000),
        });
        const failure = segmentationText(
          get().propagation.processedFrames > 0
            ? "errorPropagationRequestFailed"
            : "errorPropagationNoFrames",
          { requestId: context.requestId, error: reason },
        );
        set({
          propagation: {
            ...get().propagation,
            status: "failed",
            cancellationPending: false,
            error: failure,
            failure: { requestId: context.requestId, reason },
          },
          error: failure,
        });
      };
      try {
        for await (const result of service.propagate(snapshot, controller.signal, {
          onReady: prepared,
        })) {
          prepared();
          // Async iterators can stay entirely in microtasks. Give STOP and rendering a turn,
          // including during a flood of rejected results, then revalidate before any write.
          if (currentContext() && (++chunkResults >= 8 || performance.now() - chunkStarted >= 4)) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 0);
            });
            chunkStarted = performance.now();
            chunkResults = 0;
          }
          if (!currentContext()) {
            if (!session.stopRequested) {
              requestStop(session);
            }
            break;
          }
          if (
            !targetIds.has(result.frameId) ||
            !instanceIds.includes(result.instanceId) ||
            (service.supportsPropagationContext === true && !result.context) ||
            (result.context && !_.isEqual(result.context, context)) ||
            received.has(frameInstanceKey(result.frameId, result.instanceId))
          ) {
            continue;
          }
          // An empty result clears the instance on that frame: the object left the view.
          const annotation: FrameInstance | undefined =
            result.kind === "mask"
              ? maskObservation(result.frameId, result.instanceId, cloneSegmentation(result.mask))
              : result.kind === "polygons"
                ? polygonObservation(
                    result.frameId,
                    result.instanceId,
                    cloneSegmentation(result.polygons),
                  )
                : undefined;
          const key = frameInstanceKey(result.frameId, result.instanceId);
          // Keep a full inference replacement before the target's old geometry is loaded.
          // A delta against an unloaded frame would retain hidden old components on re-read.
          // One run is one undo step, however many frames it filled.
          pending.push({
            id: uuidv4(),
            labelKey: "opLabelPropagateFrame",
            groupId: context.requestId,
            patch: { annotations: { [key]: annotation } },
          });
          received.add(key);
          const instances = receivedFrames.get(result.frameId) ?? new Set<string>();
          instances.add(result.instanceId);
          receivedFrames.set(result.frameId, instances);
          if (performance.now() - publishedAt >= PUBLISH_INTERVAL_MS) {
            publish();
            if (!currentContext()) {
              if (!session.stopRequested) {
                requestStop(session);
              }
              break;
            }
          } else {
            schedulePublish();
          }
        }
        // Results received before the run ended, was stopped or its frame was left are kept.
        publish();
        if (session.timedOut) {
          failTimedOut();
        } else if (!isDisposed() && propagationController === controller) {
          if (!currentContext()) {
            if (!session.stopRequested) {
              requestStop(session);
            }
          }
          if (!controller.signal.aborted) {
            set({
              propagation: {
                ...get().propagation,
                status: "completed",
              },
            });
          }
          if (!controller.signal.aborted && get().currentFrameId) {
            get().setCurrentFrame(get().currentFrameId!);
          }
        }
      } catch (error) {
        // What arrived before the failure stays staged, under the failure notice.
        publish();
        if (session.timedOut) {
          failTimedOut();
        } else if (
          !isDisposed() &&
          propagationController === controller &&
          !controller.signal.aborted
        ) {
          const failure = segmentationText(
            get().propagation.processedFrames > 0
              ? "errorPropagationRequestFailed"
              : "errorPropagationNoFrames",
            {
              requestId: context.requestId,
              error: segmentationErrorText(error),
            },
          );
          set({
            propagation: {
              ...get().propagation,
              status: "failed",
              error: failure,
              failure: { requestId: context.requestId, reason: segmentationErrorText(error) },
            },
            error: failure,
          });
        }
      } finally {
        prepared();
        publish();
        detachContext();
        session.iteratorDone = true;
        if (session.stopRequested && !session.timedOut && !service.cancelPropagation) {
          acknowledgeStop(session);
        }
      }
    },
    stopPropagation() {
      if (propagationSession) {
        requestStop(propagationSession);
      }
    },
    dispose() {
      // The server keeps inferring a run nobody will read; tell it to stop (best effort).
      const session = propagationSession;
      if (
        session &&
        !session.cancelPending &&
        ["running", "stopping"].includes(get().propagation.status) &&
        service.cancelPropagation
      ) {
        session.cancelPending = true;
        void service.cancelPropagation(cloneSegmentation(session.context)).catch(() => undefined);
      }
      propagationController?.abort();
    },
  };
}
