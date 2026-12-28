// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { PROPAGATION_PREPARATION_TIMEOUT_MS } from "../propagationRunner";
import { createSegmentationStore } from "../store";
import { createMockSegmentationService, createSeedDocument } from "../testing/mockService";
import type { FrameInstance, PropagationContext, PropagationRequest } from "../types";

async function fixture() {
  const service = createMockSegmentationService({
    document: createSeedDocument(),
    controls: { delayMs: 0, streamDelayMs: 0 },
  });
  const store = createSegmentationStore(service);
  await store.getState().initialize();
  store.getState().setCurrentFrame("frame-5");
  return { service, store };
}

const request = (): PropagationRequest => ({
  fromFrameId: "frame-5",
  instanceId: "instance-1",
  endTimeNs: "1700000001400000000",
});

function result(frameId: string, context?: PropagationContext): FrameInstance {
  return {
    frameId,
    instanceId: "instance-1",
    kind: "polygons",
    polygons: [
      {
        id: `stream-${frameId}`,
        points: [
          { x: 0.1, y: 0.1 },
          { x: 0.2, y: 0.1 },
          { x: 0.1, y: 0.2 },
        ],
      },
    ],
    ...(context ? { context } : {}),
  };
}

/** Resolves after `ms` of fake time, or rejects when `signal` aborts first, as a fetch would. */
async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    });
  });
}

/** Advances fake time in steps, letting the runner's promise callbacks run in between. */
async function advance(ms: number): Promise<void> {
  const step = 1000;
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    await jest.advanceTimersByTimeAsync(Math.min(step, ms - elapsed));
  }
}

afterEach(() => {
  jest.useRealTimers();
});

describe("propagation preparation timeout", () => {
  it("fails a run that neither gets ready nor sends a frame in time, with the reason", async () => {
    const { service, store } = await fixture();
    jest.useFakeTimers({ now: 1_000_000 });
    let aborted = false;
    service.propagate = async function* (_submitted, signal) {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      // The server sends nothing while it prepares, here for an hour.
      await sleep(3_600_000, signal);
      yield* [];
    };
    const cancel = jest.spyOn(service, "cancelPropagation");
    const run = store.getState().startPropagation(request());
    expect(store.getState().propagation).toMatchObject({ status: "running", startedAt: 1_000_000 });
    await advance(PROPAGATION_PREPARATION_TIMEOUT_MS - 1000);
    // A slow preparation is not cut short.
    expect(store.getState().propagation.status).toBe("running");
    expect(aborted).toBe(false);
    await advance(1000);
    await run;
    expect(aborted).toBe(true);
    // The server is told where the service can be; the run is failed, not cancelled.
    expect(cancel).toHaveBeenCalledTimes(1);
    const { propagation, error } = store.getState();
    expect(propagation.status).toBe("failed");
    expect(propagation.failure?.reason).toBe(
      "the service did not start returning results within 120 seconds (it may be queued or still preparing the video and model), so this run was stopped",
    );
    expect(error).toMatch(/^Propagation request [\w-]+ failed: the service did not start/);
    expect(error).toContain("No frames were received");
    // A late acknowledgement of that cancel does not turn the failure into "cancelled".
    await advance(5000);
    expect(store.getState().propagation.status).toBe("failed");
    store.getState().dispose();
  });

  it("stops timing once the server is ready, however long inference then takes", async () => {
    const { service, store } = await fixture();
    jest.useFakeTimers();
    service.propagate = async function* (submitted, signal, hooks) {
      await sleep(30_000, signal);
      hooks?.onReady?.();
      await sleep(PROPAGATION_PREPARATION_TIMEOUT_MS * 2, signal);
      yield result("frame-6", submitted.context);
    };
    const run = store.getState().startPropagation(request());
    await advance(30_000 + PROPAGATION_PREPARATION_TIMEOUT_MS * 2 + 1000);
    await run;
    expect(store.getState().propagation).toMatchObject({ status: "completed", processedFrames: 1 });
    store.getState().dispose();
  });

  it("stops timing at the first frame of a slow stream", async () => {
    const { service, store } = await fixture();
    jest.useFakeTimers();
    service.propagate = async function* (submitted, signal) {
      await sleep(PROPAGATION_PREPARATION_TIMEOUT_MS - 5000, signal);
      yield result("frame-6", submitted.context);
      await sleep(PROPAGATION_PREPARATION_TIMEOUT_MS, signal);
      yield result("frame-7", submitted.context);
    };
    const run = store.getState().startPropagation(request());
    await advance(PROPAGATION_PREPARATION_TIMEOUT_MS * 2 + 1000);
    await run;
    expect(store.getState().propagation).toMatchObject({ status: "completed", processedFrames: 2 });
    store.getState().dispose();
  });

  it("keeps a STOP during preparation a STOP, and leaves no timer behind", async () => {
    const { service, store } = await fixture();
    jest.useFakeTimers();
    service.propagate = async function* (_submitted, signal) {
      await sleep(3_600_000, signal);
      yield* [];
    };
    const run = store.getState().startPropagation(request());
    await advance(10_000);
    store.getState().stopPropagation();
    await advance(5000);
    await run;
    expect(store.getState().propagation.status).toBe("cancelled");
    await advance(PROPAGATION_PREPARATION_TIMEOUT_MS);
    expect(store.getState().propagation.status).toBe("cancelled");
    expect(store.getState().error).toBeUndefined();
    store.getState().dispose();
  });

  it("records which run of a request it is", async () => {
    const { service, store } = await fixture();
    service.propagate = async function* () {
      yield* [];
    };
    const seen: unknown[] = [];
    const detach = store.subscribe((state) => {
      if (state.propagation.status === "running") {
        seen.push(state.propagation.segment);
      }
    });
    await store
      .getState()
      .startPropagation(request(), { segment: { index: 2, count: 2, direction: "backward" } });
    detach();
    expect(seen[0]).toEqual({ index: 2, count: 2, direction: "backward" });
    store.getState().dispose();
  });
});
