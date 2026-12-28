// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { McapIndexedReader, McapTypes } from "@mcap/core";

import Logger from "@foxglove/log";
import { loadDecompressHandlers } from "@foxglove/mcap-support";
import { compare, fromNanoSec, toNanoSec } from "@foxglove/rostime";
import { Immutable, MessageEvent } from "@foxglove/studio";
import { COMPRESSED_VIDEO_DATATYPES } from "@foxglove/studio-base/panels/ThreeDeeRender/foxglove";
import {
  GetBackfillMessagesArgs,
  Initalization,
  IterableSourceInitializeArgs,
  IteratorResult,
  ISerializedIterableSource,
  MessageIteratorArgs,
  TopicWithDecodingInfo,
} from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import { McapIndexedIterableSource } from "@foxglove/studio-base/players/IterablePlayer/Mcap/McapIndexedIterableSource";
import { PlayerProblem, TopicStats } from "@foxglove/studio-base/players/types";
import { RosDatatypes } from "@foxglove/studio-base/types/RosDatatypes";

import { CoalescingRemoteReadable, ExactByteRange } from "./CoalescingRemoteReadable";
import { Manifest, parseManifest, ShardEntry } from "./manifest";
import { mergeShards } from "./mergeShards";
import { selectActiveShards } from "./profileSelection";

const log = Logger.getLogger(__filename);

type ShardChild = {
  shard: ShardEntry;
  readable: CoalescingRemoteReadable;
  source: McapIndexedIterableSource;
  init: Initalization;
};

type PendingShardOpen = {
  abortController: AbortController;
  waiters: number;
  settled: boolean;
  promise: Promise<ShardChild>;
};

// Returns the set of topic names a shard will yield. For tail shards we know
// the full set only after opening (the manifest carries `topics[]` but we
// trust the open if available). For topic-kind shards, the manifest's
// `topic` field is authoritative — exactly one stream per shard.
function manifestTopicSet(shard: ShardEntry): Set<string> {
  if (shard.kind === "topic" && shard.topic != undefined) {
    return new Set([shard.topic]);
  }
  return new Set(shard.topics.map((t) => t.name));
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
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

function abortError(): DOMException {
  return new DOMException("signal is aborted without reason", "AbortError");
}

function collectMessageIndexRanges(
  chunkIndexes: readonly McapTypes.TypedMcapRecords["ChunkIndex"][] | undefined,
): ExactByteRange[] {
  if (!Array.isArray(chunkIndexes)) {
    return [];
  }
  const ranges: ExactByteRange[] = [];
  for (const chunk of chunkIndexes) {
    const messageIndexLength: bigint = chunk.messageIndexLength;
    const messageIndexOffsets: ReadonlyMap<number, bigint> = chunk.messageIndexOffsets;
    if (messageIndexLength <= 0n || messageIndexOffsets.size === 0) {
      continue;
    }
    let minOffset: bigint | undefined;
    for (const offset of messageIndexOffsets.values()) {
      if (minOffset == undefined || offset < minOffset) {
        minOffset = offset;
      }
    }
    if (minOffset != undefined) {
      ranges.push({
        start: minOffset,
        end: minOffset + messageIndexLength,
      });
    }
  }
  return ranges;
}

// Keep initial Range reads small so McapIndexedReader.Initialize only fetches
// header, footer, and summary — never a multi-MB body before playback begins.
const INIT_READ_AHEAD_BYTES = 4 * 1024;
// Total shared Range LRU cache budget across active shard readers (192 MiB total, bounded per shard
// to [16 MiB, 64 MiB]) so nearby seeks, step-backs, and multi-topic backfills hit RAM.
const TOTAL_SHARD_LRU_CACHE_BYTES = 192 * 1024 * 1024;
const MIN_PER_SHARD_LRU_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_PER_SHARD_LRU_CACHE_BYTES = 64 * 1024 * 1024;

// Pick a read-ahead window for a shard. Two regimes:
//   1. Small shards (sizeBytes ≤ WHOLE_FILE_THRESHOLD): fetch the entire
//      shard in one HTTP request. Avoids the chunking overhead for tiny
//      files where streaming bytes-by-time-window doesn't pay off.
//   2. Larger shards: fetch ~READ_AHEAD_SECONDS of playback per request,
//      computed from the shard's average bitrate (sizeBytes / duration).
const READ_AHEAD_SECONDS = 30;
const READ_AHEAD_MIN_BYTES = 1 * 1024 * 1024; // 1 MiB
const READ_AHEAD_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB
const WHOLE_FILE_THRESHOLD_BYTES = 8 * 1024 * 1024; // 8 MiB

function readAheadBytesForShard(shard: ShardEntry): number {
  if (shard.sizeBytes > 0 && shard.sizeBytes <= WHOLE_FILE_THRESHOLD_BYTES) {
    return shard.sizeBytes;
  }
  let startNs: bigint;
  let endNs: bigint;
  try {
    startNs = BigInt(shard.timeRange.startNs);
    endNs = BigInt(shard.timeRange.endNs);
  } catch {
    return READ_AHEAD_MIN_BYTES;
  }
  const durationNs = endNs - startNs;
  if (durationNs <= 0n || shard.sizeBytes <= 0) {
    return READ_AHEAD_MIN_BYTES;
  }
  const durationSec = Number(durationNs) / 1e9;
  const avgBytesPerSec = shard.sizeBytes / durationSec;
  const target = Math.round(avgBytesPerSec * READ_AHEAD_SECONDS);
  return Math.max(READ_AHEAD_MIN_BYTES, Math.min(READ_AHEAD_MAX_BYTES, target));
}

// Pruning correctness depends on two invariants that manifest parsing does not enforce
// (parseManifest only checks that startNs/endNs are strings):
//   1. The range is a well-formed, ordered pair of decimal nanosecond strings. BigInt() alone is
//      not a sufficient check — it throws on "NaN" but silently coerces "" and whitespace to 0n,
//      which would make a shard look like [0, 0] and prune it while it still holds data.
//   2. The range is expressed in the same time domain the child iterator filters on: MCAP
//      logTime, which McapIndexedIterableSource surfaces as receiveTime. A manifest written in
//      publish/header time could declare a range that excludes messages the iterator would yield.
// A range that fails (1) must not prune; (2) is a contract on the manifest producer that cannot
// be checked here without opening the shard.
const DECIMAL_NS = /^\d+$/;

function shardTimeRangeNs(shard: ShardEntry): { startNs: bigint; endNs: bigint } | undefined {
  const { startNs, endNs } = shard.timeRange;
  if (!DECIMAL_NS.test(startNs) || !DECIMAL_NS.test(endNs)) {
    return undefined;
  }
  const start = BigInt(startNs);
  const end = BigInt(endNs);
  if (start > end) {
    return undefined;
  }
  return { startNs: start, endNs: end };
}

function shardOverlapsTimeRange(
  shard: ShardEntry,
  requestStartNs: bigint,
  requestEndNs: bigint,
): boolean {
  const range = shardTimeRangeNs(shard);
  if (range == undefined) {
    // An uncomparable range must not cause data to be skipped: read the shard instead.
    return true;
  }
  return range.startNs <= requestEndNs && range.endNs >= requestStartNs;
}

function shardCanContainBackfill(shard: ShardEntry, targetNs: bigint): boolean {
  const range = shardTimeRangeNs(shard);
  if (range == undefined) {
    return true;
  }
  return range.startNs <= targetNs;
}

export class ShardManifestIterableSource implements ISerializedIterableSource {
  public readonly sourceType = "serialized";

  #manifestUrl: string;
  #preferredProfile: string | undefined;

  #manifest?: Manifest;
  #activeShards: ShardEntry[] = [];
  #decompressHandlers?: McapTypes.DecompressHandlers;

  // Pending lazy open cache so concurrent ensureOpen() calls for the same shard share
  // a single open, while canceling all waiters cleanly aborts an unfinished lazy open without
  // caching it. Completed children persist in #openChildren across seeks and iterators.
  #openPromises = new Map<string, PendingShardOpen>();
  #openChildren = new Map<string, ShardChild>();
  #terminateAbortController = new AbortController();

  public constructor(args: { manifestUrl: string; preferredProfile?: string }) {
    this.#manifestUrl = args.manifestUrl;
    this.#preferredProfile = args.preferredProfile;
  }

  public async initialize(): Promise<Initalization> {
    log.info(`fetching manifest: ${this.#manifestUrl}`);
    const resp = await fetch(this.#manifestUrl);
    if (!resp.ok) {
      throw new Error(
        `manifest fetch failed: ${resp.status} ${resp.statusText} for ${this.#manifestUrl}`,
      );
    }
    const json = (await resp.json()) as unknown;
    const manifest = parseManifest(json);
    this.#manifest = manifest;

    const active = selectActiveShards(manifest, this.#preferredProfile);
    this.#activeShards = active.shards;
    log.info(
      `manifest: ${manifest.shards.length} shards total; ${
        active.shards.length
      } active for profile=${this.#preferredProfile ?? "<default>"}`,
    );
    for (const [topic, profile] of active.selectedProfileByTopic) {
      log.info(`  topic ${topic} -> profile ${profile}`);
    }

    // ZSTD/LZ4 chunks are the default in our shards; without these handlers
    // McapIndexedReader throws "Unsupported compression zstd" on the first
    // compressed chunk it tries to read.
    this.#decompressHandlers = await loadDecompressHandlers();

    // Pick the eager set: tail shards always (they carry every non-heavy
    // topic schema in one place), plus one schema-discovery shard per
    // distinct schemaName among the non-tail active shards. Other non-tail
    // shards stay closed until their topic is actually subscribed.
    const eager: ShardEntry[] = [];
    const seenSchemas = new Set<string>();
    for (const shard of active.shards) {
      if (shard.kind === "tail") {
        eager.push(shard);
      } else {
        const schemaKey = shard.schema ?? "<unknown>";
        if (!seenSchemas.has(schemaKey)) {
          seenSchemas.add(schemaKey);
          eager.push(shard);
        }
      }
    }
    log.info(
      `opening ${eager.length} of ${active.shards.length} shards eagerly (tail + 1 per schema family); rest are lazy`,
    );

    await Promise.all(eager.map(async (shard) => await this.#ensureOpen(shard)));

    // Build the union of topic info / datatypes from the eagerly-opened
    // children. For non-eagerly-opened video shards, synthesize topic
    // entries using the schema info from a sibling we already opened.
    const topicsByName = new Map<string, TopicWithDecodingInfo>();
    const topicStats = new Map<string, TopicStats>();
    const datatypes: RosDatatypes = new Map();
    const problems: PlayerProblem[] = [];
    const publishersByTopic = new Map<string, Set<string>>();

    for (const child of this.#openChildren.values()) {
      const ci = child.init;
      for (const topic of ci.topics) {
        if (!topicsByName.has(topic.name)) {
          topicsByName.set(topic.name, topic);
        }
      }
      for (const [topic, stats] of ci.topicStats) {
        const existing = topicStats.get(topic);
        if (!existing) {
          topicStats.set(topic, stats);
        } else {
          existing.numMessages += stats.numMessages;
        }
      }
      for (const [name, dt] of ci.datatypes) {
        if (!datatypes.has(name)) {
          datatypes.set(name, dt);
        }
      }
      for (const [topic, set] of ci.publishersByTopic) {
        let dst = publishersByTopic.get(topic);
        if (!dst) {
          dst = new Set();
          publishersByTopic.set(topic, dst);
        }
        for (const v of set) {
          dst.add(v);
        }
      }
      for (const p of ci.problems) {
        problems.push(p);
      }
    }

    // Synthesize topic entries for the remaining (lazy) shards using the
    // schema info we discovered from the eager schema-source shard. Each
    // lazy shard yields exactly one topic; we copy messageEncoding +
    // schemaEncoding + schemaData from the topic info we already have for
    // its schemaName, so the player pipeline can build the deserializer
    // without needing to open the shard yet.
    const topicInfoBySchema = new Map<string, TopicWithDecodingInfo>();
    for (const t of topicsByName.values()) {
      if (t.schemaName != undefined && !topicInfoBySchema.has(t.schemaName)) {
        topicInfoBySchema.set(t.schemaName, t);
      }
    }

    for (const shard of active.shards) {
      if (this.#openChildren.has(shard.id)) {
        continue;
      }
      const topicName = shard.topic;
      const schemaName = shard.schema;
      if (topicName == undefined || schemaName == undefined) {
        continue;
      }
      if (topicsByName.has(topicName)) {
        continue;
      }

      const template = topicInfoBySchema.get(schemaName);
      if (!template) {
        // We have no schema bytes for this schemaName — this shouldn't
        // happen for video shards (we open one per schema family eagerly)
        // but could happen if the manifest references a schema we never
        // saw. The shard's topic stays out of the catalog; the player
        // won't list it.
        problems.push({
          severity: "warn",
          message: `Topic ${topicName} (schema ${schemaName}) has no eagerly-discovered schema; topic skipped from init catalog (shard will open on subscription).`,
        });
        continue;
      }
      topicsByName.set(topicName, {
        ...template,
        name: topicName,
      });
      if (shard.messageCount != undefined) {
        topicStats.set(topicName, { numMessages: shard.messageCount });
      }
    }

    // Time range from the manifest's sourceFiles[]. This avoids depending on
    // every shard being open at init (the lazy ones aren't).
    let startNs: bigint | undefined;
    let endNs: bigint | undefined;
    for (const sf of manifest.sourceFiles) {
      const s = BigInt(sf.timeRange.startNs);
      const e = BigInt(sf.timeRange.endNs);
      if (startNs == undefined || s < startNs) {
        startNs = s;
      }
      if (endNs == undefined || e > endNs) {
        endNs = e;
      }
    }
    const start = startNs != undefined ? fromNanoSec(startNs) : { sec: 0, nsec: 0 };
    const end = endNs != undefined ? fromNanoSec(endNs) : { sec: 0, nsec: 0 };

    const topics = Array.from(topicsByName.values());
    // Inspect all manifest shards (not just active profile-filtered shards) so excluded profile
    // groups or shards with unparseable schemas still match full-record metadata semantics.
    const hasCompressedVideoTopic =
      topics.some(
        (topic) =>
          topic.schemaName != undefined && COMPRESSED_VIDEO_DATATYPES.has(topic.schemaName),
      ) ||
      manifest.shards.some(
        (shard) =>
          (shard.schema != undefined && COMPRESSED_VIDEO_DATATYPES.has(shard.schema)) ||
          shard.topics.some((topic) => COMPRESSED_VIDEO_DATATYPES.has(topic.schema)),
      );

    return {
      start,
      end,
      topics,
      datatypes,
      profile: undefined,
      name: this.#manifest.sourceFiles.map((s) => s.name).join(", "),
      problems,
      publishersByTopic,
      topicStats,
      hasCompressedVideoTopic,
    };
  }

  #perShardCacheBytes(): number {
    const activeCount = Math.max(1, this.#activeShards.length);
    return Math.min(
      MAX_PER_SHARD_LRU_CACHE_BYTES,
      Math.max(
        MIN_PER_SHARD_LRU_CACHE_BYTES,
        Math.floor(TOTAL_SHARD_LRU_CACHE_BYTES / activeCount),
      ),
    );
  }

  // Open a single persistent shard reader. Initial open uses `openAbortSignal` temporarily so
  // cancelling a lazy open aborts the header/footer/summary fetch without binding the reader's
  // lifetime to a single iterator or backfill call.
  async #openShardSource(shard: ShardEntry, openAbortSignal?: AbortSignal): Promise<ShardChild> {
    const handlers = this.#decompressHandlers;
    if (!handlers) {
      throw new Error("decompressHandlers not loaded; initialize() must run first");
    }
    const url = new URL(shard.filename, this.#manifestUrl).toString();
    const readAhead = readAheadBytesForShard(shard);
    const cacheBytes = this.#perShardCacheBytes();
    log.info(
      `opening shard ${shard.id} (${shard.filename}, read-ahead ${(readAhead / 1024 / 1024).toFixed(
        1,
      )} MiB, lru ${(cacheBytes / 1024 / 1024).toFixed(0)} MiB)`,
    );
    const initReadAhead = Math.min(INIT_READ_AHEAD_BYTES, Math.max(0, shard.sizeBytes));
    const readable = new CoalescingRemoteReadable(
      url,
      initReadAhead,
      shard.sizeBytes,
      this.#terminateAbortController.signal,
      { maxCachedBytes: cacheBytes },
    );
    const maybeReadable = readable as Partial<CoalescingRemoteReadable>;
    if (openAbortSignal != undefined) {
      maybeReadable.setTemporaryAbortSignal?.(openAbortSignal);
    }
    try {
      await readable.open();
      const reader = await McapIndexedReader.Initialize({
        readable,
        decompressHandlers: handlers,
      });
      maybeReadable.setTemporaryAbortSignal?.(undefined);
      maybeReadable.setExactReadRanges?.(collectMessageIndexRanges(reader.chunkIndexes));
      maybeReadable.setReadAheadBytes?.(readAhead);
      const source = new McapIndexedIterableSource(reader, {
        exactBackfillReads: true,
        exactBoundedRangeReads: true,
      });
      const init = await source.initialize();
      return { shard, readable, source, init };
    } catch (error) {
      maybeReadable.setTemporaryAbortSignal?.(undefined);
      maybeReadable.clearCache?.();
      throw error;
    }
  }

  async #ensureOpen(shard: ShardEntry, abortSignal?: AbortSignal): Promise<ShardChild> {
    if (isAborted(abortSignal)) {
      throw abortError();
    }
    const cached = this.#openChildren.get(shard.id);
    if (cached) {
      return cached;
    }

    let pending = this.#openPromises.get(shard.id);
    if (!pending) {
      const abortController = new AbortController();
      const entry: PendingShardOpen = {
        abortController,
        waiters: 0,
        settled: false,
        promise: Promise.resolve(undefined as unknown as ShardChild),
      };
      entry.promise = (async () => {
        try {
          const child = await this.#openShardSource(shard, abortController.signal);
          if (abortController.signal.aborted || this.#terminateAbortController.signal.aborted) {
            (child.readable as Partial<CoalescingRemoteReadable>).clearCache?.();
            throw abortError();
          }
          this.#openChildren.set(shard.id, child);
          return child;
        } finally {
          entry.settled = true;
          if (this.#openPromises.get(shard.id) === entry) {
            this.#openPromises.delete(shard.id);
          }
        }
      })();
      // Avoid unhandled rejection noise if all waiters abort before the underlying promise settles.
      entry.promise.catch(() => {});
      this.#openPromises.set(shard.id, entry);
      pending = entry;
    }

    if (abortSignal == undefined) {
      pending.waiters++;
      try {
        return await pending.promise;
      } finally {
        pending.waiters--;
      }
    }

    pending.waiters++;
    let released = false;
    const releaseWaiter = () => {
      if (released) {
        return;
      }
      released = true;
      pending.waiters--;
      if (
        pending.waiters === 0 &&
        !pending.settled &&
        this.#openPromises.get(shard.id) === pending
      ) {
        this.#openPromises.delete(shard.id);
        pending.abortController.abort();
      }
    };

    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<ShardChild>((resolve, reject) => {
        onAbort = () => {
          releaseWaiter();
          reject(abortError());
        };
        if (abortSignal.aborted) {
          onAbort();
          return;
        }
        abortSignal.addEventListener("abort", onAbort, { once: true });
        pending.promise.then(resolve, reject);
      });
    } finally {
      if (onAbort != undefined) {
        abortSignal.removeEventListener("abort", onAbort);
      }
      releaseWaiter();
    }
  }

  public async terminate(): Promise<void> {
    this.#terminateAbortController.abort();
    for (const pending of this.#openPromises.values()) {
      pending.abortController.abort();
    }
    this.#openPromises.clear();
    for (const child of this.#openChildren.values()) {
      (child.readable as Partial<CoalescingRemoteReadable>).clearCache?.();
    }
    this.#openChildren.clear();
  }

  public async *messageIterator(
    args: Immutable<MessageIteratorArgs>,
  ): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
    if (this.#activeShards.length === 0) {
      return;
    }

    const requestedTopics = new Map(args.topics);
    if (requestedTopics.size === 0) {
      return;
    }

    const requestTimeRange =
      args.start != undefined && args.end != undefined
        ? { startNs: toNanoSec(args.start), endNs: toNanoSec(args.end) }
        : undefined;

    // Open any shards whose topic set overlaps the request, in parallel.
    const matchingShards = this.#activeShards.filter((shard) => {
      // Iterator bounds are optional. Without a complete closed range, conservatively retain every
      // topic-matching shard instead of converting `undefined` or incorrectly pruning data.
      if (
        requestTimeRange != undefined &&
        !shardOverlapsTimeRange(shard, requestTimeRange.startNs, requestTimeRange.endNs)
      ) {
        return false;
      }
      const shardTopics = manifestTopicSet(shard);
      for (const t of requestedTopics.keys()) {
        if (shardTopics.has(t)) {
          return true;
        }
      }
      return false;
    });
    if (matchingShards.length === 0) {
      return;
    }

    const shardsToOpen: Array<{ shard: ShardEntry; topics: MessageIteratorArgs["topics"] }> = [];
    for (const shard of matchingShards) {
      if (isAborted(args.abortSignal)) {
        return;
      }

      // Re-narrow against the shard's actual topic set (post-open) — for
      // tail this can differ from the manifest's `topics[]` if the shard
      // was written by a future tool.
      const cachedChild = this.#openChildren.get(shard.id);
      const childTopicNames =
        cachedChild != undefined
          ? new Set(cachedChild.init.topics.map((t) => t.name))
          : manifestTopicSet(shard);
      const childSelection = new Map<string, unknown>();
      for (const [topic, value] of requestedTopics) {
        if (childTopicNames.has(topic)) {
          childSelection.set(topic, value);
        }
      }
      if (childSelection.size === 0) {
        continue;
      }
      shardsToOpen.push({
        shard,
        topics: childSelection as MessageIteratorArgs["topics"],
      });
    }

    if (shardsToOpen.length === 0 || isAborted(args.abortSignal)) {
      return;
    }

    let children: Array<{ child: ShardChild; topics: MessageIteratorArgs["topics"] }>;
    try {
      // Reuse persistent #openChildren across seeks/iterators; per-read abortSignal is threaded
      // through McapIndexedIterableSource -> CoalescingRemoteReadable.read(..., { abortSignal }).
      children = await Promise.all(
        shardsToOpen.map(async ({ shard, topics }) => {
          const child = await this.#ensureOpen(shard, args.abortSignal);
          // Re-narrow against the opened child's actual topic catalog in case it differs from manifest.
          const actualTopics = new Set(child.init.topics.map((t) => t.name));
          const narrowed = new Map<string, unknown>();
          for (const [topic, value] of topics) {
            if (actualTopics.has(topic)) {
              narrowed.set(topic, value);
            }
          }
          return {
            child,
            topics: narrowed as MessageIteratorArgs["topics"],
          };
        }),
      );
    } catch (error) {
      if (isAborted(args.abortSignal) && isAbortError(error)) {
        return;
      }
      throw error;
    }

    if (isAborted(args.abortSignal)) {
      return;
    }

    const iterators: AsyncIterator<Readonly<IteratorResult<Uint8Array>>>[] = [];
    for (const { child, topics } of children) {
      if (topics.size === 0) {
        continue;
      }
      const childArgs: MessageIteratorArgs = {
        ...args,
        topics,
      };
      iterators.push(
        child.source.messageIterator(childArgs)[Symbol.asyncIterator]() as AsyncIterator<
          Readonly<IteratorResult<Uint8Array>>
        >,
      );
    }

    if (iterators.length === 0) {
      return;
    }
    yield* mergeShards<Uint8Array>(iterators, args.abortSignal);
  }

  public async getBackfillMessages(
    args: Immutable<GetBackfillMessagesArgs>,
  ): Promise<MessageEvent<Uint8Array>[]> {
    if (this.#activeShards.length === 0) {
      return [];
    }

    const requestedTopics = new Map(args.topics);
    if (requestedTopics.size === 0) {
      return [];
    }

    const targetNs = toNanoSec(args.time);
    const matchingShards = this.#activeShards.filter((shard) => {
      if (!shardCanContainBackfill(shard, targetNs)) {
        return false;
      }
      const shardTopics = manifestTopicSet(shard);
      for (const t of requestedTopics.keys()) {
        if (shardTopics.has(t)) {
          return true;
        }
      }
      return false;
    });
    if (matchingShards.length === 0) {
      return [];
    }

    if (isAborted(args.abortSignal)) {
      return [];
    }

    let children: ShardChild[];
    try {
      children = await Promise.all(
        matchingShards.map(async (shard) => await this.#ensureOpen(shard, args.abortSignal)),
      );
    } catch (error) {
      if (isAborted(args.abortSignal) && isAbortError(error)) {
        return [];
      }
      throw error;
    }

    if (isAborted(args.abortSignal)) {
      return [];
    }

    const perShardRequests: Array<{
      child: ShardChild;
      topics: GetBackfillMessagesArgs["topics"];
    }> = [];
    for (const child of children) {
      const childTopicNames = new Set(child.init.topics.map((t) => t.name));
      const childSelection = new Map<string, unknown>();
      for (const [topic, value] of requestedTopics) {
        if (childTopicNames.has(topic)) {
          childSelection.set(topic, value);
        }
      }
      if (childSelection.size > 0) {
        perShardRequests.push({
          child,
          topics: childSelection as GetBackfillMessagesArgs["topics"],
        });
      }
    }

    if (perShardRequests.length === 0) {
      return [];
    }

    let shardResults: MessageEvent<Uint8Array>[][];
    try {
      shardResults = await Promise.all(
        perShardRequests.map(
          async ({ child, topics }) =>
            await child.source.getBackfillMessages({
              ...args,
              topics,
            }),
        ),
      );
    } catch (error) {
      if (isAborted(args.abortSignal) && isAbortError(error)) {
        return [];
      }
      throw error;
    }

    if (isAborted(args.abortSignal)) {
      return [];
    }

    const out: MessageEvent<Uint8Array>[] = [];
    for (const childMsgs of shardResults) {
      for (const m of childMsgs) {
        out.push(m);
      }
    }
    out.sort((a, b) => compare(a.receiveTime, b.receiveTime));
    return out;
  }
}

// Worker entry point — used by the data source factory.
export function initialize(args: IterableSourceInitializeArgs): ShardManifestIterableSource {
  const url = args.params?.["url"] ?? args.url;
  if (!url) {
    throw new Error("ShardManifestIterableSource requires `url` param (manifest URL)");
  }
  const preferredProfile = args.params?.["profile"];
  return new ShardManifestIterableSource({ manifestUrl: url, preferredProfile });
}
