// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { compare, Time, toNanoSec } from "@foxglove/rostime";
import { IteratorResult } from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";

// k-way merge across N async iterators of IteratorResult, ordered by `logTime`.
//
// - "message-event" results sort by msgEvent.receiveTime.
// - "stamp" results sort by stamp.
// - "problem" results have no time; they are emitted before the next message
//   from the same iterator.
// - Tie-break on simultaneous timestamps is by stable iterator index.
//
// When `options.maxShardStallMs` is positive and N > 1, performs a bounded-grace
// non-blocking merge so a slow/throttled shard cannot head-of-line block healthy
// shards while preserving strict monotonic non-decreasing timestamps across the
// merged output stream.
//
// On AbortSignal, all iterators are explicitly returned/closed and the
// generator finishes.

const EXHAUSTED = Symbol("exhausted");
const MICROTASK_SPIN_LIMIT = 4;
const MAX_IN_PLACE_SKIP_BURST = 512;

type IteratorEntry<T> = {
  index: number;
  iterator: AsyncIterator<Readonly<IteratorResult<T>>>;
  // Buffered next result. undefined = no value loaded yet, EXHAUSTED = done.
  buffered: Readonly<IteratorResult<T>> | typeof EXHAUSTED | undefined;
  pending?: Promise<void>;
  pendingSinceMs?: number;
  error?: Error | DOMException;
  lastYieldedNs?: bigint;
  stalled: boolean;
  stalledFromNs?: bigint;
  stalledToNs?: bigint;
  stalledAtMs?: number;
};

export type ShardBehindResolution<T> =
  | { action: "replace"; iterator: AsyncIterator<Readonly<IteratorResult<T>>> }
  | { action: "exhaust" };

export type MergeShardsOptions<T> = {
  /**
   * Maximum wall-clock milliseconds to wait on a pending shard iterator while at least one other
   * shard already has a ready message buffered. When unset or `<= 0` (the default), `mergeShards`
   * performs a strict blocking k-way merge.
   */
  maxShardStallMs?: number;
  /**
   * Optional inclusive stream start timestamp (ns) used as the lower bound when a shard stalls
   * before yielding its first message, ensuring pre-healthy-message gaps are marked omitted.
   */
  startTimeNs?: bigint;
  /**
   * Called when a shard resolves with a timestamp strictly behind the already-yielded frontier.
   * - Return `{ action: "replace", iterator }` to fast-forward the lagging shard directly to a
   *   future position (e.g. via MCAP chunk index) without downloading obsolete intermediate chunks.
   * - Return `{ action: "exhaust" }` to mark the lagging shard finished for this streaming pass.
   * - Return `undefined` to skip stale messages in-place on the current iterator.
   */
  onShardBehind?: (args: {
    shardIndex: number;
    resolvedTime: Time;
    frontierTime: Time;
    stallDurationMs: number;
  }) => ShardBehindResolution<T> | undefined;
  /**
   * Called whenever healthy shard messages are yielded while a stalled shard is bypassed or when
   * a lagging shard skips past stale timestamps, enabling downstream caches to track incomplete
   * ranges and serve exact data on pause/rewind/backfill.
   */
  onShardOmittedRange?: (args: { shardIndex: number; startNs: bigint; endNs: bigint }) => void;
  /**
   * Optional predicate returning `true` when a stalled shard has no data after `frontierTime`
   * so the merge can exit cleanly once all healthy shards finish without waiting on an obsolete
   * in-flight read.
   */
  isShardExhaustedPast?: (shardIndex: number, frontierTime: Time) => boolean;
  /**
   * Optional hook invoked before closing/abandoning a shard iterator (e.g. on exhaustion or
   * fast-forward replacement) so the owner can abort that shard's per-iterator `AbortController`
   * and cancel any in-flight HTTP fetch immediately.
   */
  onAbortShard?: (shardIndex: number) => void;
};

function timeOf<T>(result: IteratorResult<T>): Time | undefined {
  if (result.type === "message-event") {
    return result.msgEvent.receiveTime;
  }
  if (result.type === "stamp") {
    return result.stamp;
  }
  return undefined;
}

function isSignalAborted(abortSignal?: AbortSignal): boolean {
  return abortSignal?.aborted === true;
}

function asError(error: unknown): Error | DOMException {
  if (error instanceof Error || error instanceof DOMException) {
    return error;
  }
  return new Error(typeof error === "string" ? error : "Shard iterator failed");
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" &&
      error != undefined &&
      "name" in error &&
      error.name === "AbortError")
  );
}

async function* mergeShardsStrict<T>(
  iterators: AsyncIterator<Readonly<IteratorResult<T>>>[],
  abortSignal?: AbortSignal,
): AsyncIterableIterator<Readonly<IteratorResult<T>>> {
  const entries: IteratorEntry<T>[] = iterators.map((iterator, index) => ({
    index,
    iterator,
    buffered: undefined,
    stalled: false,
  }));

  const advance = async (entry: IteratorEntry<T>): Promise<void> => {
    let next: Awaited<ReturnType<AsyncIterator<Readonly<IteratorResult<T>>>["next"]>>;
    try {
      next = await entry.iterator.next();
    } catch (error) {
      if (isSignalAborted(abortSignal) && isAbortError(error)) {
        entry.buffered = EXHAUSTED;
        return;
      }
      throw error;
    }
    if (next.done === true) {
      entry.buffered = EXHAUSTED;
      return;
    }
    // Always queue problem results immediately — they get yielded out-of-band.
    entry.buffered = next.value;
  };

  try {
    // Prime all shard iterators in parallel so multi-camera seeks pay max(RTT) instead of sum(RTT).
    if (isSignalAborted(abortSignal)) {
      return;
    }
    await Promise.all(
      entries.map(async (entry) => {
        await advance(entry);
      }),
    );

    for (;;) {
      if (isSignalAborted(abortSignal)) {
        return;
      }

      // Drain any buffered "problem" results first — they have no logTime.
      let drainedProblem = false;
      for (const entry of entries) {
        if (
          entry.buffered != undefined &&
          entry.buffered !== EXHAUSTED &&
          entry.buffered.type === "problem"
        ) {
          yield entry.buffered;
          await advance(entry);
          drainedProblem = true;
        }
      }
      if (drainedProblem) {
        continue;
      }

      // Find the entry with the smallest logTime.
      let bestIdx = -1;
      let bestTime: Time | undefined;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (e?.buffered == undefined || e.buffered === EXHAUSTED) {
          continue;
        }
        const t = timeOf(e.buffered);
        if (t == undefined) {
          // shouldn't happen — problems drained above
          continue;
        }
        if (bestTime == undefined || compare(t, bestTime) < 0) {
          bestIdx = i;
          bestTime = t;
        }
      }
      if (bestIdx === -1) {
        return; // all iterators exhausted
      }
      const winner = entries[bestIdx]!;
      const value = winner.buffered!;
      if (value === EXHAUSTED) {
        return;
      }
      yield value;
      await advance(winner);
    }
  } finally {
    // Ensure all shard iterators are closed in parallel.
    await Promise.allSettled(entries.map(async (entry) => await entry.iterator.return?.()));
  }
}

export async function* mergeShards<T>(
  iterators: AsyncIterator<Readonly<IteratorResult<T>>>[],
  abortSignal?: AbortSignal,
  options?: MergeShardsOptions<T>,
): AsyncIterableIterator<Readonly<IteratorResult<T>>> {
  if (iterators.length === 0) {
    return;
  }

  const maxShardStallMs = options?.maxShardStallMs;
  if (
    maxShardStallMs == undefined ||
    !Number.isFinite(maxShardStallMs) ||
    maxShardStallMs <= 0 ||
    iterators.length <= 1
  ) {
    yield* mergeShardsStrict(iterators, abortSignal);
    return;
  }

  const entries: IteratorEntry<T>[] = iterators.map((iterator, index) => ({
    index,
    iterator,
    buffered: undefined,
    stalled: false,
  }));
  const oldIteratorsToClose: AsyncIterator<Readonly<IteratorResult<T>>>[] = [];

  let notifySettled: (() => void) | undefined;
  const signalSettled = () => {
    const fn = notifySettled;
    notifySettled = undefined;
    fn?.();
  };

  const startAdvance = (entry: IteratorEntry<T>): void => {
    if (entry.buffered === EXHAUSTED || entry.pending != undefined) {
      return;
    }
    const iter = entry.iterator;
    entry.pendingSinceMs = Date.now();
    const pendingPromise = iter
      .next()
      .then(
        (next) => {
          if (entry.iterator !== iter || entry.buffered === EXHAUSTED) {
            return;
          }
          entry.pending = undefined;
          entry.pendingSinceMs = undefined;
          entry.buffered = next.done === true ? EXHAUSTED : next.value;
        },
        (error: unknown) => {
          if (entry.iterator !== iter || entry.buffered === EXHAUSTED) {
            return;
          }
          entry.pending = undefined;
          entry.pendingSinceMs = undefined;
          if (isSignalAborted(abortSignal) && isAbortError(error)) {
            entry.buffered = EXHAUSTED;
            return;
          }
          entry.error = asError(error);
        },
      )
      .finally(() => {
        signalSettled();
      });
    entry.pending = pendingPromise;
  };

  const waitForResolutionOrTimeout = async (timeoutMs: number | undefined): Promise<void> => {
    if (isSignalAborted(abortSignal)) {
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        if (notifySettled === finish) {
          notifySettled = undefined;
        }
        if (timer != undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (abortSignal != undefined && onAbort != undefined) {
          abortSignal.removeEventListener("abort", onAbort);
          onAbort = undefined;
        }
        resolve();
      };

      notifySettled = finish;
      if (timeoutMs != undefined) {
        timer = setTimeout(finish, Math.max(0, timeoutMs));
      }
      if (abortSignal != undefined) {
        onAbort = finish;
        if (abortSignal.aborted) {
          finish();
          return;
        }
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }
    });
  };

  const closeIteratorInBackground = (iter: AsyncIterator<Readonly<IteratorResult<T>>>) => {
    oldIteratorsToClose.push(iter);
    void Promise.resolve()
      .then(async () => await iter.return?.())
      .catch(() => {});
  };

  const flushStalledRange = (entry: IteratorEntry<T>, endNs: bigint | undefined) => {
    if (entry.stalledFromNs != undefined && endNs != undefined && endNs >= entry.stalledFromNs) {
      options?.onShardOmittedRange?.({
        shardIndex: entry.index,
        startNs: entry.stalledFromNs,
        endNs,
      });
    }
    entry.stalledFromNs = undefined;
    entry.stalledToNs = undefined;
  };

  const computeStallStartNs = (entry: IteratorEntry<T>, fallbackNs: bigint): bigint => {
    const candidate =
      entry.lastYieldedNs != undefined
        ? entry.lastYieldedNs + 1n
        : (options?.startTimeNs ?? fallbackNs);
    return candidate <= fallbackNs ? candidate : fallbackNs;
  };

  let lastYieldedTime: Time | undefined;
  let lastYieldedTimeNs: bigint | undefined;
  let consecutiveInPlaceSkips = 0;

  try {
    if (isSignalAborted(abortSignal)) {
      return;
    }

    // Kick off all shard iterators in parallel WITHOUT blocking on a single slow shard during
    // priming: the main loop applies the bounded `maxShardStallMs` grace window uniformly.
    for (const entry of entries) {
      startAdvance(entry);
    }

    for (;;) {
      if (isSignalAborted(abortSignal)) {
        return;
      }

      // Propagate any non-abort shard error immediately.
      for (const entry of entries) {
        if (entry.error != undefined) {
          throw entry.error;
        }
      }

      // Drain any buffered "problem" results first — they have no logTime.
      let drainedProblem = false;
      for (const entry of entries) {
        if (
          entry.buffered != undefined &&
          entry.buffered !== EXHAUSTED &&
          entry.buffered.type === "problem"
        ) {
          const problemResult = entry.buffered;
          entry.buffered = undefined;
          yield problemResult;
          if (isSignalAborted(abortSignal)) {
            return;
          }
          startAdvance(entry);
          drainedProblem = true;
        }
      }
      if (drainedProblem) {
        continue;
      }

      // Reconcile recovered stalled entries and guarantee strict monotonic non-decreasing output.
      let reconciledBehind = false;
      const inPlaceSkippedEntries: IteratorEntry<T>[] = [];
      for (const entry of entries) {
        if (entry.buffered === EXHAUSTED) {
          if (entry.stalled) {
            flushStalledRange(entry, entry.stalledToNs ?? lastYieldedTimeNs);
            entry.stalled = false;
            entry.stalledAtMs = undefined;
          }
          continue;
        }
        if (entry.buffered == undefined) {
          continue;
        }

        const t = timeOf(entry.buffered);
        if (t != undefined && lastYieldedTime != undefined && compare(t, lastYieldedTime) < 0) {
          const resolvedNs = toNanoSec(t);
          const frontierNs = lastYieldedTimeNs!;
          const stallFloorNs = computeStallStartNs(entry, resolvedNs);
          const omittedStartNs =
            entry.stalledFromNs != undefined && entry.stalledFromNs < stallFloorNs
              ? entry.stalledFromNs
              : stallFloorNs;
          options?.onShardOmittedRange?.({
            shardIndex: entry.index,
            startNs: omittedStartNs,
            endNs: frontierNs,
          });

          const stallDurationMs =
            entry.stalledAtMs != undefined ? Math.max(0, Date.now() - entry.stalledAtMs) : 0;
          const resolution = options?.onShardBehind?.({
            shardIndex: entry.index,
            resolvedTime: t,
            frontierTime: lastYieldedTime,
            stallDurationMs,
          });

          if (resolution?.action === "exhaust") {
            options?.onAbortShard?.(entry.index);
            closeIteratorInBackground(entry.iterator);
            entry.buffered = EXHAUSTED;
            entry.stalled = false;
            entry.stalledFromNs = undefined;
            entry.stalledToNs = undefined;
            entry.stalledAtMs = undefined;
          } else if (resolution?.action === "replace") {
            closeIteratorInBackground(entry.iterator);
            entry.iterator = resolution.iterator;
            entry.buffered = undefined;
            // Stay marked stalled while fetching the catch-up chunk so healthy shards never pause.
            entry.stalled = true;
            entry.stalledFromNs = omittedStartNs;
            entry.stalledToNs = frontierNs;
            entry.stalledAtMs = Date.now();
            startAdvance(entry);
          } else {
            // In-chunk RAM skip: drop the stale message and advance the existing iterator.
            entry.buffered = undefined;
            entry.stalledFromNs = omittedStartNs;
            entry.stalledToNs = frontierNs;
            startAdvance(entry);
            inPlaceSkippedEntries.push(entry);
          }
          reconciledBehind = true;
          continue;
        }

        if (t != undefined && entry.stalled) {
          const recoveredNs = toNanoSec(t);
          const omitEndNs =
            entry.stalledToNs != undefined && entry.stalledToNs < recoveredNs
              ? entry.stalledToNs
              : recoveredNs - 1n;
          flushStalledRange(entry, omitEndNs);
          entry.stalled = false;
          entry.stalledAtMs = undefined;
        }
      }
      if (inPlaceSkippedEntries.length > 0 && consecutiveInPlaceSkips < MAX_IN_PLACE_SKIP_BURST) {
        consecutiveInPlaceSkips++;
        // Spin a few microtasks so synchronously-resolving in-RAM chunk messages catch up to
        // `frontierTime` in one turn instead of lock-stepping 1 skipped message per healthy yield.
        for (let spin = 0; spin < MICROTASK_SPIN_LIMIT; spin++) {
          await Promise.resolve();
          if (isSignalAborted(abortSignal)) {
            return;
          }
          let anyStillPending = false;
          for (const skipped of inPlaceSkippedEntries) {
            if (skipped.pending != undefined) {
              anyStillPending = true;
              break;
            }
          }
          if (!anyStillPending) {
            break;
          }
        }
      }
      if (reconciledBehind) {
        continue;
      }

      // Find the earliest ready entry and classify any still-pending entries.
      let bestIdx = -1;
      let bestTime: Time | undefined;
      let hasActivePending = false;
      let hasStalledPending = false;

      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        if (e.buffered === EXHAUSTED) {
          continue;
        }
        if (e.buffered != undefined) {
          const t = timeOf(e.buffered);
          if (t == undefined) {
            continue;
          }
          if (bestTime == undefined || compare(t, bestTime) < 0) {
            bestIdx = i;
            bestTime = t;
          }
        } else if (e.pending != undefined) {
          if (e.stalled) {
            hasStalledPending = true;
          } else {
            hasActivePending = true;
          }
        }
      }

      // Case 1: No ready entries across any shard.
      if (bestIdx === -1) {
        if (!hasActivePending && !hasStalledPending) {
          return;
        }
        if (
          !hasActivePending &&
          hasStalledPending &&
          lastYieldedTime != undefined &&
          options?.isShardExhaustedPast != undefined
        ) {
          let remainingPending = false;
          for (const e of entries) {
            if (e.buffered === EXHAUSTED) {
              continue;
            }
            if (e.stalled && e.pending != undefined) {
              if (options.isShardExhaustedPast(e.index, lastYieldedTime)) {
                flushStalledRange(e, e.stalledToNs ?? lastYieldedTimeNs);
                options.onAbortShard?.(e.index);
                closeIteratorInBackground(e.iterator);
                e.buffered = EXHAUSTED;
                e.pending = undefined;
                e.pendingSinceMs = undefined;
                e.stalled = false;
                e.stalledAtMs = undefined;
              } else {
                remainingPending = true;
              }
            }
          }
          if (!remainingPending) {
            return;
          }
        }
        await waitForResolutionOrTimeout(undefined);
        continue;
      }

      // Case 2: At least one shard is ready AND at least one non-stalled shard is still pending.
      if (hasActivePending) {
        // Spin a few microtasks first so in-RAM MCAP chunks resolve without setTimeout churn.
        let anyErroredInSpin = false;
        for (let spin = 0; spin < MICROTASK_SPIN_LIMIT; spin++) {
          await Promise.resolve();
          if (isSignalAborted(abortSignal)) {
            return;
          }
          let stillActivePending = false;
          for (const e of entries) {
            if (e.error != undefined) {
              anyErroredInSpin = true;
              break;
            }
            if (!e.stalled && e.buffered == undefined && e.pending != undefined) {
              stillActivePending = true;
            }
          }
          if (anyErroredInSpin || !stillActivePending) {
            break;
          }
        }
        if (anyErroredInSpin) {
          continue;
        }
        let stillWaiting = false;
        for (const e of entries) {
          if (!e.stalled && e.buffered == undefined && e.pending != undefined) {
            stillWaiting = true;
            break;
          }
        }
        if (!stillWaiting) {
          continue;
        }

        const now = Date.now();
        let minRemainingMs: number | undefined;
        for (const e of entries) {
          if (e.stalled || e.buffered != undefined || e.pending == undefined) {
            continue;
          }
          const elapsedMs = now - (e.pendingSinceMs ?? now);
          if (elapsedMs >= maxShardStallMs) {
            e.stalled = true;
            e.stalledAtMs = e.pendingSinceMs ?? now;
          } else {
            const remainingMs = maxShardStallMs - elapsedMs;
            if (minRemainingMs == undefined || remainingMs < minRemainingMs) {
              minRemainingMs = remainingMs;
            }
          }
        }

        if (minRemainingMs != undefined) {
          await waitForResolutionOrTimeout(minRemainingMs);
          continue;
        }
        // All previously active pending shards exceeded maxShardStallMs and flipped to stalled;
        // fall through immediately to yield the best ready message with zero extra wait.
      }

      // Case 3: Yield the minimum-timestamp ready message from healthy shards immediately.
      consecutiveInPlaceSkips = 0;
      const winner = entries[bestIdx]!;
      const value = winner.buffered!;
      if (value === EXHAUSTED) {
        return;
      }
      const winTime = bestTime;
      const winTimeNs = winTime != undefined ? toNanoSec(winTime) : undefined;
      if (winTime != undefined && winTimeNs != undefined) {
        lastYieldedTime = winTime;
        lastYieldedTimeNs = winTimeNs;
        winner.lastYieldedNs = winTimeNs;
        for (const e of entries) {
          if (e.stalled && e.pending != undefined) {
            e.stalledFromNs ??= computeStallStartNs(e, winTimeNs);
            e.stalledToNs = winTimeNs;
            options?.onShardOmittedRange?.({
              shardIndex: e.index,
              startNs: e.stalledFromNs,
              endNs: winTimeNs,
            });
          }
        }
      }

      winner.buffered = undefined;
      yield value;
      if (isSignalAborted(abortSignal)) {
        return;
      }
      startAdvance(winner);
    }
  } finally {
    if (lastYieldedTimeNs != undefined) {
      for (const entry of entries) {
        if (entry.stalled && entry.stalledFromNs != undefined) {
          flushStalledRange(entry, entry.stalledToNs ?? lastYieldedTimeNs);
        }
      }
    }
    const idleIterators: AsyncIterator<Readonly<IteratorResult<T>>>[] = [];
    for (const entry of entries) {
      options?.onAbortShard?.(entry.index);
      if (entry.pending != undefined) {
        // JS async generators serialize `.return()` behind any pending `.next()`; kick off
        // best-effort closure in the background so an already-stalled shard without AbortSignal
        // support cannot hang generator shutdown.
        closeIteratorInBackground(entry.iterator);
      } else if (!oldIteratorsToClose.includes(entry.iterator)) {
        idleIterators.push(entry.iterator);
      }
    }
    await Promise.allSettled(idleIterators.map(async (iter) => await iter.return?.()));
  }
}
