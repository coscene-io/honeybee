// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Time } from "@foxglove/rostime";
import { IteratorResult } from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";

import { mergeShards } from "./mergeShards";

function msg(t: Time, topic = "/x"): IteratorResult<Uint8Array> {
  return {
    type: "message-event",
    msgEvent: {
      topic,
      receiveTime: t,
      publishTime: t,
      message: new Uint8Array([0]),
      sizeInBytes: 1,
      schemaName: "X",
    },
  };
}

async function* fromArray(values: IteratorResult<Uint8Array>[]) {
  for (const v of values) {
    yield v;
  }
}

async function collect(
  iter: AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>>,
): Promise<IteratorResult<Uint8Array>[]> {
  const out: IteratorResult<Uint8Array>[] = [];
  for await (const v of iter) {
    out.push(v);
  }
  return out;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const t = (sec: number, nsec = 0): Time => ({ sec, nsec });

describe("mergeShards", () => {
  it("merges three sorted iterators in time order", async () => {
    const a = fromArray([msg(t(1)), msg(t(4)), msg(t(7))]);
    const b = fromArray([msg(t(2)), msg(t(5)), msg(t(8))]);
    const c = fromArray([msg(t(3)), msg(t(6)), msg(t(9))]);
    const out = await collect(mergeShards([a, b, c]));
    const times = out
      .filter(
        (r): r is IteratorResult<Uint8Array> & { type: "message-event" } =>
          r.type === "message-event",
      )
      .map((r) => r.msgEvent.receiveTime.sec);
    expect(times).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("returns identical sequence for a single iterator", async () => {
    const a = fromArray([msg(t(1)), msg(t(2)), msg(t(3))]);
    const out = await collect(mergeShards([a]));
    expect(out.map((r) => (r.type === "message-event" ? r.msgEvent.receiveTime.sec : 0))).toEqual([
      1, 2, 3,
    ]);
  });

  it("returns empty for zero iterators without throwing", async () => {
    const out = await collect(mergeShards([]));
    expect(out).toEqual([]);
  });

  it("breaks ties with stable iterator-index ordering", async () => {
    const a = fromArray([msg(t(1), "/a"), msg(t(2), "/a")]);
    const b = fromArray([msg(t(1), "/b"), msg(t(2), "/b")]);
    const out = await collect(mergeShards([a, b]));
    const tags = out
      .filter(
        (r): r is IteratorResult<Uint8Array> & { type: "message-event" } =>
          r.type === "message-event",
      )
      .map((r) => r.msgEvent.topic);
    // Tie at sec=1 → iterator a wins (lower index); same at sec=2.
    expect(tags).toEqual(["/a", "/b", "/a", "/b"]);
  });

  it("drains remaining iterators after one finishes early", async () => {
    const a = fromArray([msg(t(1))]);
    const b = fromArray([msg(t(2)), msg(t(3)), msg(t(4))]);
    const out = await collect(mergeShards([a, b]));
    const times = out
      .filter(
        (r): r is IteratorResult<Uint8Array> & { type: "message-event" } =>
          r.type === "message-event",
      )
      .map((r) => r.msgEvent.receiveTime.sec);
    expect(times).toEqual([1, 2, 3, 4]);
  });

  it("yields problem results out-of-band before time-based ordering", async () => {
    async function* withProblem() {
      yield {
        type: "problem" as const,
        connectionId: 0,
        problem: { severity: "error" as const, message: "boom" },
      };
      yield msg(t(5));
    }
    const a = withProblem();
    const b = fromArray([msg(t(2))]);
    const out = await collect(mergeShards([a, b]));
    expect(out[0]?.type).toBe("problem");
  });

  it("propagates an iterator's thrown error", async () => {
    async function* faulty(): AsyncIterableIterator<IteratorResult<Uint8Array>> {
      yield msg(t(1));
      throw new Error("iterator failure");
    }
    const a = faulty();
    const b = fromArray([msg(t(2)), msg(t(3))]);
    await expect(collect(mergeShards([a, b]))).rejects.toThrow("iterator failure");
  });

  it("stops consuming when AbortSignal fires", async () => {
    const ctrl = new AbortController();
    async function* infinite(): AsyncIterableIterator<IteratorResult<Uint8Array>> {
      let n = 0;
      for (;;) {
        yield msg(t(n++));
        await Promise.resolve();
      }
    }
    const merged = mergeShards([infinite()], ctrl.signal);
    const out: IteratorResult<Uint8Array>[] = [];
    for await (const v of merged) {
      out.push(v);
      if (out.length >= 3) {
        ctrl.abort();
        break;
      }
    }
    expect(out.length).toBe(3);
  });

  it("finishes without throwing when a pending shard next rejects after abort", async () => {
    const ctrl = new AbortController();
    const blockedNext = deferred<void>();
    const iterator: AsyncIterator<Readonly<IteratorResult<Uint8Array>>> = {
      async next() {
        await blockedNext.promise;
        throw new DOMException("signal is aborted without reason", "AbortError");
      },
      async return() {
        return { done: true, value: undefined };
      },
    };
    const merged = mergeShards([iterator], ctrl.signal);
    const next = merged.next();

    ctrl.abort();
    blockedNext.resolve();

    await expect(next).resolves.toEqual({ done: true, value: undefined });
  });

  it("primes all shard iterators in parallel on initial pull", async () => {
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    const gateC = deferred<void>();
    let primedCount = 0;

    async function* gatedIter(gate: Promise<void>, sec: number) {
      primedCount++;
      await gate;
      yield msg(t(sec));
    }

    const merged = mergeShards([
      gatedIter(gateA.promise, 3),
      gatedIter(gateB.promise, 1),
      gatedIter(gateC.promise, 2),
    ]);

    const firstNext = merged.next();
    await Promise.resolve();
    // All 3 iterators must have started priming concurrently before any resolved.
    expect(primedCount).toBe(3);

    gateA.resolve();
    gateB.resolve();
    gateC.resolve();

    const first = await firstNext;
    expect(first.done).toBe(false);
    expect(first.value?.type === "message-event" && first.value.msgEvent.receiveTime.sec).toBe(1);
    const rest = await collect(merged);
    expect(rest.map((r) => (r.type === "message-event" ? r.msgEvent.receiveTime.sec : -1))).toEqual(
      [2, 3],
    );
  });

  it("isolates 4 healthy shards with 0 stalls while shard 5 blocks 500ms/call and preserves strict monotonicity", async () => {
    const healthyCount = 4;
    const healthyIters = Array.from({ length: healthyCount }, (_, idx) =>
      fromArray(Array.from({ length: 10 }, (_unused, sec) => msg(t(sec), `/cam${idx}`))),
    );

    const slowGate = deferred<void>();
    let slowClosed = false;
    async function* slowShard(): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
      try {
        yield msg(t(0), "/cam4");
        await slowGate.promise;
        yield msg(t(1), "/cam4");
      } finally {
        slowClosed = true;
      }
    }

    const omitted: Array<{ shardIndex: number; startNs: bigint; endNs: bigint }> = [];
    const ctrl = new AbortController();
    const merged = mergeShards([...healthyIters, slowShard()], ctrl.signal, {
      maxShardStallMs: 25,
      onShardOmittedRange: (range) => {
        omitted.push(range);
      },
      isShardExhaustedPast: (shardIndex, frontierTime) => shardIndex === 4 && frontierTime.sec >= 9,
    });

    const t0 = Date.now();
    const out = await collect(merged);
    const elapsedMs = Date.now() - t0;

    // Healthy shards must finish well before a 500ms stall on shard 5.
    expect(elapsedMs).toBeLessThan(300);

    const events = out.filter(
      (r): r is IteratorResult<Uint8Array> & { type: "message-event" } =>
        r.type === "message-event",
    );
    // All 40 healthy messages + shard 5's initial t=0 message must arrive.
    expect(events.filter((e) => e.msgEvent.topic !== "/cam4")).toHaveLength(40);
    expect(events.filter((e) => e.msgEvent.topic === "/cam4")).toHaveLength(1);

    // Output timestamps must be strictly non-decreasing.
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.msgEvent.receiveTime.sec).toBeGreaterThanOrEqual(
        events[i - 1]!.msgEvent.receiveTime.sec,
      );
    }

    // Shard 4's omitted interval [1s .. 9s] must have been recorded.
    expect(omitted.some((r) => r.shardIndex === 4 && r.endNs >= 9_000_000_000n)).toBe(true);

    slowGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(slowClosed).toBe(true);
  });

  it("fast-forwards a lagging shard via onShardBehind and seamlessly re-admits future frames", async () => {
    const healthyGate = deferred<void>();
    async function* healthyShard(): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
      yield msg(t(0), "/cam0");
      yield msg(t(1), "/cam0");
      yield msg(t(2), "/cam0");
      yield msg(t(3), "/cam0");
      // Pause healthy shard briefly so slow shard's catch-up chunk can land ahead of frontier!
      await healthyGate.promise;
      yield msg(t(6), "/cam0");
      yield msg(t(7), "/cam0");
    }

    const slowGate = deferred<void>();
    async function* slowInitial(): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
      yield msg(t(0), "/cam4");
      await slowGate.promise;
      yield msg(t(1), "/cam4"); // arrives behind frontier (t=3)!
    }

    let reopenCalls = 0;
    const merged = mergeShards([healthyShard(), slowInitial()], undefined, {
      maxShardStallMs: 25,
      onShardBehind: ({ shardIndex, resolvedTime, frontierTime }) => {
        reopenCalls++;
        expect(shardIndex).toBe(1);
        expect(resolvedTime.sec).toBe(1);
        expect(frontierTime.sec).toBe(3);
        // Fast-forward slow shard ahead of frontier to t=5, t=6.
        return {
          action: "replace",
          iterator: fromArray([msg(t(5), "/cam4"), msg(t(6), "/cam4")]),
        };
      },
    });

    const received: Array<{ topic: string; sec: number }> = [];
    for (let i = 0; i < 5; i++) {
      const next = await merged.next();
      expect(next.done).toBe(false);
      if (next.value?.type === "message-event") {
        received.push({
          topic: next.value.msgEvent.topic,
          sec: next.value.msgEvent.receiveTime.sec,
        });
      }
    }
    // Received t=0 (/cam0, /cam4) + t=1,2,3 (/cam0) while /cam4 was stalled.
    expect(received).toEqual([
      { topic: "/cam0", sec: 0 },
      { topic: "/cam4", sec: 0 },
      { topic: "/cam0", sec: 1 },
      { topic: "/cam0", sec: 2 },
      { topic: "/cam0", sec: 3 },
    ]);

    // Unblock slow shard first so it triggers onShardBehind and catches up to t=5 BEFORE healthy
    // shard advances to t=6.
    slowGate.resolve();
    const firstCatchup = await merged.next();
    expect(firstCatchup.done).toBe(false);
    expect(
      firstCatchup.value?.type === "message-event"
        ? {
            topic: firstCatchup.value.msgEvent.topic,
            sec: firstCatchup.value.msgEvent.receiveTime.sec,
          }
        : undefined,
    ).toEqual({ topic: "/cam4", sec: 5 });

    // Now unblock healthy shard (t=6, 7); both shards merge in strict monotonic order again!
    healthyGate.resolve();
    const tail = await collect(merged);
    const tailEvents = tail
      .filter(
        (r): r is IteratorResult<Uint8Array> & { type: "message-event" } =>
          r.type === "message-event",
      )
      .map((e) => ({ topic: e.msgEvent.topic, sec: e.msgEvent.receiveTime.sec }));

    expect(reopenCalls).toBe(1);
    expect(tailEvents).toEqual([
      { topic: "/cam0", sec: 6 },
      { topic: "/cam4", sec: 6 },
      { topic: "/cam0", sec: 7 },
    ]);
  });

  it("covers pre-winTimeNs stall gaps from startTimeNs and from lastYieldedNs + 1ns", async () => {
    // Case A: request starts at 0s, healthy shard starts at 0.5s, slow shard stalls before yielding.
    const slowGateA = deferred<void>();
    async function* slowA(): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
      await slowGateA.promise;
      yield msg(t(0, 100_000_000), "/slow");
    }
    const omittedA: Array<{ shardIndex: number; startNs: bigint; endNs: bigint }> = [];
    const mergedA = mergeShards(
      [fromArray([msg(t(0, 500_000_000), "/fast"), msg(t(5, 0), "/fast")]), slowA()],
      undefined,
      {
        maxShardStallMs: 20,
        startTimeNs: 0n,
        onShardOmittedRange: (r) => omittedA.push(r),
        isShardExhaustedPast: (idx, frontier) => idx === 1 && frontier.sec >= 5,
      },
    );
    await collect(mergedA);
    expect(omittedA.some((r) => r.shardIndex === 1 && r.startNs === 0n)).toBe(true);
    slowGateA.resolve();

    // Case B: slow shard yields 1.0s then stalls while healthy shard's next message is 1.5s.
    const slowGateB = deferred<void>();
    async function* slowB(): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
      yield msg(t(1, 0), "/slow");
      await slowGateB.promise;
      yield msg(t(1, 200_000_000), "/slow");
    }
    const omittedB: Array<{ shardIndex: number; startNs: bigint; endNs: bigint }> = [];
    const mergedB = mergeShards(
      [fromArray([msg(t(1, 0), "/fast"), msg(t(1, 500_000_000), "/fast")]), slowB()],
      undefined,
      {
        maxShardStallMs: 20,
        startTimeNs: 0n,
        onShardOmittedRange: (r) => omittedB.push(r),
        isShardExhaustedPast: (idx, frontier) =>
          idx === 1 && frontier.sec === 1 && frontier.nsec >= 500_000_000,
      },
    );
    await collect(mergedB);
    // Must cover [1.000000001s .. 1.5s] so backfill at 1.4s hits source instead of stale 1.0s!
    expect(
      omittedB.some(
        (r) => r.shardIndex === 1 && r.startNs === 1_000_000_001n && r.endNs >= 1_500_000_000n,
      ),
    ).toBe(true);
    slowGateB.resolve();
  });

  it("catches up in-chunk RAM skips in one turn without lock-stepping behind healthy yields", async () => {
    const healthyGate = deferred<void>();
    async function* healthyShard(): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
      for (let sec = 0; sec <= 5; sec++) {
        yield msg(t(sec), "/cam0");
      }
      await healthyGate.promise;
      yield msg(t(6), "/cam0");
      yield msg(t(7), "/cam0");
    }

    const slowGate = deferred<void>();
    async function* slowInRamChunk(): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
      yield msg(t(0), "/cam4");
      await slowGate.promise;
      // Entire chunk [1..6] is now in RAM and resolves synchronously on next().
      for (let sec = 1; sec <= 6; sec++) {
        yield msg(t(sec), "/cam4");
      }
    }

    const merged = mergeShards([healthyShard(), slowInRamChunk()], undefined, {
      maxShardStallMs: 20,
      // Returning undefined requests in-place RAM skip on the existing iterator.
      onShardBehind: () => undefined,
    });

    // Drain t=0 (/cam0, /cam4) and t=1..5 (/cam0) while /cam4 is stalled.
    for (let i = 0; i < 7; i++) {
      await merged.next();
    }

    // Unblock both shards simultaneously: /cam4 must skip 1..4 in RAM in a single turn and yield
    // t=5 BEFORE /cam0 advances to t=6 and t=7!
    slowGate.resolve();
    healthyGate.resolve();

    const rest = await collect(merged);
    const restEvents = rest
      .filter(
        (r): r is IteratorResult<Uint8Array> & { type: "message-event" } =>
          r.type === "message-event",
      )
      .map((e) => ({ topic: e.msgEvent.topic, sec: e.msgEvent.receiveTime.sec }));

    expect(restEvents).toEqual([
      { topic: "/cam4", sec: 5 },
      { topic: "/cam0", sec: 6 },
      { topic: "/cam4", sec: 6 },
      { topic: "/cam0", sec: 7 },
    ]);
  });
});
