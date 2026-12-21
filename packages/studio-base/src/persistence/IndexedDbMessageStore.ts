// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as IDB from "idb";
import race from "race-as-promised";

import Log from "@foxglove/log";
import {
  isGreaterThan,
  Time,
  fromMillis,
  fromNanoSec,
  subtract,
  toNanoSec,
} from "@foxglove/rostime";
import type { MessageEvent } from "@foxglove/studio";
import { TopicWithDecodingInfo } from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import type { TopicStats } from "@foxglove/studio-base/players/types";
import { OptionalMessageDefinition, RosDatatypes } from "@foxglove/studio-base/types/RosDatatypes";

import type {
  PersistentMessageCache,
  PersistentMessageCacheAppendOptions,
} from "./PersistentMessageCache";

export const indexedDbMessageCacheApi = {
  openDB: IDB.openDB,
  deleteDB: IDB.deleteDB,
};

const log = Log.getLogger(__filename);

export const LEGACY_MESSAGE_CACHE_DB_NAME = "studio-realtime-cache";
export const LEGACY_REALTIME_MESSAGE_CACHE_V1_DB_NAME = "studio-realtime-history-v1";
export const LEGACY_PLAYBACK_MESSAGE_CACHE_V1_DB_NAME = "studio-playback-spill-v1";
export const REALTIME_MESSAGE_CACHE_DB_NAME = "studio-realtime-history-v2";
export const PLAYBACK_MESSAGE_CACHE_DB_NAME = "studio-playback-spill-v2";
const LEGACY_MESSAGE_CACHE_DB_NAMES = [
  LEGACY_MESSAGE_CACHE_DB_NAME,
  LEGACY_REALTIME_MESSAGE_CACHE_V1_DB_NAME,
  LEGACY_PLAYBACK_MESSAGE_CACHE_V1_DB_NAME,
] as const;
const DB_VERSION = 2;
const STORE = "messages";
const CHUNK_META_STORE = "chunkMeta";
const DATATYPES_STORE = "datatypes";
const SESSIONS_STORE = "sessions";
const TOPICS_STORE = "topics";
const LOADED_RANGES_STORE = "loadedRanges";
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const PLAYBACK_SPILL_TTL_MS = 24 * 60 * 60 * 1000;
const PLAYBACK_SPILL_PRESSURE_STALE_MS = 5 * 60 * 1000;
const DEFAULT_OPEN_TIMEOUT_MS = 5000;
const GIBIBYTE = 1024 * 1024 * 1024;
const MEBIBYTE = 1024 * 1024;
const PLAYBACK_BUDGET_RATIO = 0.1;
const PLAYBACK_BUDGET_MAX_BYTES = 8 * GIBIBYTE;
export const PLAYBACK_BUDGET_FALLBACK_BYTES = 2 * GIBIBYTE;
const PLAYBACK_BUDGET_MIN_BYTES = 256 * MEBIBYTE;
const REALTIME_BUDGET_RATIO = 0.05;
const REALTIME_BUDGET_MAX_BYTES = 2 * GIBIBYTE;
export const REALTIME_BUDGET_FALLBACK_BYTES = 512 * MEBIBYTE;
const STORAGE_PRESSURE_HIGH_WATERMARK = 0.8;
const STORAGE_PRESSURE_LOW_WATERMARK = 0.7;
const STORAGE_PRESSURE_LATCH_KEY = "studio-message-cache-storage-pressure-v1";
const GLOBAL_BUDGET_LOW_WATERMARK = 0.8;
const GLOBAL_BUDGET_CHECK_INTERVAL_MS = 30 * 1000;
const GLOBAL_BUDGET_CHECK_BYTES = 64 * MEBIBYTE;
const STORAGE_ESTIMATE_TIMEOUT_MS = 1_000;
const DATABASE_LIST_TIMEOUT_MS = 1_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_MAINTENANCE_TIMEOUT_MS = 30_000;
const RESET_WRITE_RETRY_TIMEOUT_MS = 30_000;
const RESET_WRITE_RETRY_DELAY_MS = 25;
const MAX_SHUTDOWN_STATUS_RESERVE_MS = 500;
const DEFAULT_APPEND_BATCH_MAX_SIZE = 4096;
const DEFAULT_APPEND_BATCH_MAX_BYTES = 64 * MEBIBYTE;
export const DEFAULT_APPEND_QUEUE_MAX_MESSAGES = 50_000;
export const DEFAULT_APPEND_QUEUE_MAX_BYTES = 128 * MEBIBYTE;
const CHUNK_MAX_MESSAGES = 512;
const CHUNK_MAX_BYTES = 2 * MEBIBYTE;
const CLEANUP_BATCH_MAX_CHUNKS = 256;
const READ_BATCH_MAX_CHUNKS = 32;
// Preserve foreground cleanup yield cadence while deleting up to 256 packed chunks per batch.
const FOREGROUND_PRUNE_MAX_BATCHES = 8;
const MESSAGE_READ_PAGE_MAX_SCANNED_RECORDS = 10_000;
const DEFAULT_STARTUP_MAINTENANCE_DELAY_MS = 10_000;

class StorageEstimateTimeoutError extends Error {}
class ShutdownTimeoutError extends Error {}
class MaintenanceTimeoutError extends Error {}
class SessionResetInProgressError extends Error {}

export type CacheSessionKind = "realtime-viz" | "playback-spill";
export type CacheAccessMode = "reader" | "writer" | "maintenance";

export type MessageCacheMetricData = Readonly<
  Record<string, string | number | boolean | undefined>
>;
export type MessageCacheMetricSink = (event: string, data: MessageCacheMetricData) => void;

export type CacheSessionMetadata = {
  sessionId: string;
  kind: CacheSessionKind;
  createdAt: number;
  lastActiveAt: number;
  sourceId?: string;
  topicFingerprint?: string;
  retentionWindowMs?: number;
  maxBytes?: number;
  status?: "active" | "closed" | "abandoned" | "pending-delete";
  /** Ownership token preventing a stale cleaner from deleting a recreated same-id session. */
  cleanupToken?: string;
  /** Live connection leases; stale entries are reclaimed with the session TTL after a crash. */
  owners?: readonly string[];
  /** Active replay readers; stale entries are reclaimed with the session TTL after a crash. */
  readers?: readonly string[];
  /** Persisted generation used to reject coverage written after another connection pruned data. */
  contentRevision?: number;
  nextSeq: number;
  approximateSizeBytes: number;
  messageCount?: number;
};

export type TopicMetadata = TopicWithDecodingInfo & {
  topicStats?: TopicStats;
};

export type LoadedRange = {
  id: string;
  sessionId: string;
  topicFingerprint: string;
  start: Time;
  end: Time;
  updatedAt: number;
  /** Revision of the session contents covered by this range. Missing values belong to revision 0. */
  contentRevision?: number;
};

export type MessagePageCursor = {
  receiveTime: Time;
  seq: number;
};

export type MessagePage = {
  messages: readonly MessageEvent[];
  /** Cursor after the last record inspected. Present whenever `complete` is false. */
  nextCursor?: MessagePageCursor;
  complete: boolean;
};

type StoredChunkMessage = Omit<MessageEvent, "originalMessageEvent"> & {
  seq: number;
  estimatedCacheBytes: number;
};

type ChunkKey = [sessionId: string, minSec: number, minNsec: number, firstSeq: number];

type StoredMessageChunk = {
  sessionId: string;
  minSec: number;
  minNsec: number;
  maxSec: number;
  maxNsec: number;
  firstSeq: number;
  messages: StoredChunkMessage[];
};

type StoredChunkMeta = {
  sessionId: string;
  minSec: number;
  minNsec: number;
  maxSec: number;
  maxNsec: number;
  firstSeq: number;
  lastSeq: number;
  count: number;
  estimatedBytes: number;
  topics: string[];
  topicMaxTimes: Record<string, [sec: number, nsec: number]>;
};

type LoadedRangeKey = [
  sessionId: string,
  topicFingerprint: string,
  startSec: number,
  startNsec: number,
  id: string,
];

type QueuedMessage = {
  event: MessageEvent;
  estimatedCacheBytes: number;
};

type ActiveTransaction = {
  readonly done: Promise<unknown>;
  readonly mode?: IDBTransactionMode;
  abort(): void;
};

type CleanupBatchResult = { deletedAny: boolean; stillOwner: boolean };

interface MessagesDB extends IDB.DBSchema {
  [STORE]: {
    key: ChunkKey;
    value: StoredMessageChunk;
  };
  [CHUNK_META_STORE]: {
    key: ChunkKey;
    value: StoredChunkMeta;
    indexes: {
      bySessionMaxTime: [sessionId: string, maxSec: number, maxNsec: number];
    };
  };
  [DATATYPES_STORE]: {
    key: string;
    value: {
      sessionId: string;
      datatypes: Record<string, OptionalMessageDefinition>;
      timestamp: number;
    };
  };
  [SESSIONS_STORE]: {
    key: string;
    value: CacheSessionMetadata;
    indexes: {
      byKind: CacheSessionKind;
    };
  };
  [TOPICS_STORE]: {
    key: [sessionId: string, name: string];
    value: {
      sessionId: string;
      name: string;
      schemaName: string | undefined;
      messageEncoding?: string;
      schemaEncoding?: string;
      schemaData?: Uint8Array;
      topicStats?: TopicStats;
      updatedAt: number;
    };
  };
  [LOADED_RANGES_STORE]: {
    key: LoadedRangeKey;
    value: LoadedRange;
  };
}

function sanitizeChunkMessage(
  seq: number,
  event: MessageEvent,
  estimatedCacheBytes: number,
): StoredChunkMessage {
  const { originalMessageEvent: _drop, ...rest } = event;
  return { ...rest, seq, estimatedCacheBytes };
}

function restoreEvent(event: StoredChunkMessage): MessageEvent {
  const { seq: _seq, estimatedCacheBytes: _estimatedCacheBytes, ...rest } = event;
  return rest;
}

function compareSecNsec(secA: number, nsecA: number, secB: number, nsecB: number): number {
  return secA === secB ? nsecA - nsecB : secA - secB;
}

function compareTimeSeq(
  secA: number,
  nsecA: number,
  seqA: number,
  secB: number,
  nsecB: number,
  seqB: number,
): number {
  const timeDiff = compareSecNsec(secA, nsecA, secB, nsecB);
  return timeDiff !== 0 ? timeDiff : seqA - seqB;
}

function chunkKeyOf(item: {
  sessionId: string;
  minSec: number;
  minNsec: number;
  firstSeq: number;
}): ChunkKey {
  return [item.sessionId, item.minSec, item.minNsec, item.firstSeq];
}

function sessionChunkRange(sessionId: string): IDBKeyRange {
  return IDBKeyRange.bound(
    [sessionId, Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER],
    [sessionId, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  );
}

function sessionTopicRange(sessionId: string): IDBKeyRange {
  return IDBKeyRange.bound([sessionId, ""], [sessionId, []], false, true);
}

function sessionLoadedRangeBounds(sessionId: string, topicFingerprint?: string): IDBKeyRange {
  if (topicFingerprint == undefined) {
    return IDBKeyRange.bound(
      [sessionId, "", Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, ""],
      [sessionId, []],
      false,
      true,
    );
  }
  return IDBKeyRange.bound(
    [sessionId, topicFingerprint, Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, ""],
    [sessionId, topicFingerprint, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, []],
    false,
    true,
  );
}

function loadedRangeKeyOf(range: LoadedRange): LoadedRangeKey {
  return [range.sessionId, range.topicFingerprint, range.start.sec, range.start.nsec, range.id];
}

function hasOwnTopicKey(
  record: Record<string, [sec: number, nsec: number]>,
  topic: string,
): boolean {
  return Object.prototype.hasOwnProperty.call(record, topic);
}

function buildChunkPair(
  sessionId: string,
  messages: StoredChunkMessage[],
): { chunk: StoredMessageChunk; meta: StoredChunkMeta } {
  const first = messages[0]!;
  const last = messages[messages.length - 1]!;
  let estimatedBytes = 0;
  const topicMaxTimes: Record<string, [sec: number, nsec: number]> = {};
  const topics: string[] = [];

  for (const msg of messages) {
    estimatedBytes += storedEventSize(msg);
    const topic = msg.topic;
    if (!hasOwnTopicKey(topicMaxTimes, topic)) {
      topics.push(topic);
      Object.defineProperty(topicMaxTimes, topic, {
        value: [msg.receiveTime.sec, msg.receiveTime.nsec],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      const entry = topicMaxTimes[topic]!;
      entry[0] = msg.receiveTime.sec;
      entry[1] = msg.receiveTime.nsec;
    }
  }

  return {
    chunk: {
      sessionId,
      minSec: first.receiveTime.sec,
      minNsec: first.receiveTime.nsec,
      maxSec: last.receiveTime.sec,
      maxNsec: last.receiveTime.nsec,
      firstSeq: first.seq,
      messages,
    },
    meta: {
      sessionId,
      minSec: first.receiveTime.sec,
      minNsec: first.receiveTime.nsec,
      maxSec: last.receiveTime.sec,
      maxNsec: last.receiveTime.nsec,
      firstSeq: first.seq,
      lastSeq: last.seq,
      count: messages.length,
      estimatedBytes,
      topics,
      topicMaxTimes,
    },
  };
}

function packSortedMessagesIntoChunks(
  sessionId: string,
  sortedMessages: StoredChunkMessage[],
): { chunk: StoredMessageChunk; meta: StoredChunkMeta }[] {
  const pairs: { chunk: StoredMessageChunk; meta: StoredChunkMeta }[] = [];
  let currentMessages: StoredChunkMessage[] = [];
  let currentBytes = 0;

  for (const msg of sortedMessages) {
    const msgBytes = storedEventSize(msg);
    if (
      currentMessages.length > 0 &&
      (currentMessages.length >= CHUNK_MAX_MESSAGES || currentBytes + msgBytes > CHUNK_MAX_BYTES)
    ) {
      pairs.push(buildChunkPair(sessionId, currentMessages));
      currentMessages = [];
      currentBytes = 0;
    }
    currentMessages.push(msg);
    currentBytes += msgBytes;
    if (currentMessages.length >= CHUNK_MAX_MESSAGES || currentBytes >= CHUNK_MAX_BYTES) {
      pairs.push(buildChunkPair(sessionId, currentMessages));
      currentMessages = [];
      currentBytes = 0;
    }
  }
  if (currentMessages.length > 0) {
    pairs.push(buildChunkPair(sessionId, currentMessages));
  }
  return pairs;
}

type ChunkStores = typeof STORE | typeof CHUNK_META_STORE | typeof SESSIONS_STORE;
type ChunkTransaction<M extends IDBTransactionMode> = Pick<
  IDB.IDBPTransaction<MessagesDB, ChunkStores[], M>,
  "objectStore"
>;

function eventKey(sessionId: string, event: StoredChunkMessage): ChunkKey {
  return [sessionId, event.receiveTime.sec, event.receiveTime.nsec, event.seq];
}

function lastChunkKey(meta: StoredChunkMeta): ChunkKey {
  return [meta.sessionId, meta.maxSec, meta.maxNsec, meta.lastSeq];
}

// Chunks are disjoint in (receiveTime, seq) order. Only the immediate predecessor can
// straddle the start. Both the lookup and the ensuing scan stay inside this session.
async function chunkRange<M extends IDBTransactionMode>(
  tx: ChunkTransaction<M>,
  lower: ChunkKey,
  upper: ChunkKey,
): Promise<IDBKeyRange> {
  const predecessor = await tx
    .objectStore(CHUNK_META_STORE)
    .openCursor(IDBKeyRange.bound([lower[0]], lower, false, true), "prev");
  const start =
    predecessor && indexedDB.cmp(lastChunkKey(predecessor.value), lower) >= 0
      ? predecessor.key
      : lower;
  return IDBKeyRange.bound(start, upper);
}

async function insertOrderedMessages<
  S extends IDB.StoreNames<MessagesDB>[],
  M extends "readwrite" | "versionchange",
>(
  payloads: IDB.IDBPObjectStore<MessagesDB, S, typeof STORE, M>,
  metadata: IDB.IDBPObjectStore<MessagesDB, S, typeof CHUNK_META_STORE, M>,
  sessionId: string,
  messages: StoredChunkMessage[],
  options: { orderedSuffixOnly?: boolean } = {},
): Promise<void> {
  const lower =
    options.orderedSuffixOnly === true ? eventKey(sessionId, messages[0]!) : [sessionId];
  const write = async (events: StoredChunkMessage[]) => {
    const pairs = packSortedMessagesIntoChunks(sessionId, events);
    await Promise.all(
      pairs.map(async ({ chunk, meta }) => {
        await payloads.put(chunk);
        await metadata.put(meta);
      }),
    );
  };

  // Work backwards from the newest remaining input. A key seek skips any number of
  // untouched chunks between late arrivals. In-order appends need only one seek.
  let remaining = messages.length;
  while (remaining > 0) {
    const last = eventKey(sessionId, messages[remaining - 1]!);
    const cursor = await metadata.openCursor(IDBKeyRange.bound(lower, last), "prev");
    if (!cursor) {
      await write(messages.slice(0, remaining));
      break;
    }
    const { minSec, minNsec, firstSeq, maxSec, maxNsec, lastSeq } = cursor.value;
    let gap = remaining;
    while (gap > 0) {
      const { receiveTime, seq } = messages[gap - 1]!;
      if (compareTimeSeq(receiveTime.sec, receiveTime.nsec, seq, maxSec, maxNsec, lastSeq) <= 0) {
        break;
      }
      gap--;
    }
    if (gap < remaining) {
      await write(messages.slice(gap, remaining));
    }
    let overlap = gap;
    while (overlap > 0) {
      const { receiveTime, seq } = messages[overlap - 1]!;
      if (compareTimeSeq(receiveTime.sec, receiveTime.nsec, seq, minSec, minNsec, firstSeq) < 0) {
        break;
      }
      overlap--;
    }
    if (overlap < gap) {
      const chunk = await payloads.get(cursor.primaryKey);
      if (!chunk) {
        throw new Error("Missing message chunk during ordered insert");
      }
      const merged = chunk.messages.concat(messages.slice(overlap, gap));
      merged.sort((a, b) =>
        compareTimeSeq(
          a.receiveTime.sec,
          a.receiveTime.nsec,
          a.seq,
          b.receiveTime.sec,
          b.receiveTime.nsec,
          b.seq,
        ),
      );
      // The first message keeps its key, so the first put replaces the old chunk.
      await write(merged);
    }
    remaining = overlap;
  }
}

// Earlier builds of the v2 cache allowed overlapping chunks. Normalize them atomically,
// keeping message sequences, sizes, loaded ranges, session revisions and reader leases intact.
async function orderExistingChunks(
  tx: IDB.IDBPTransaction<MessagesDB, IDB.StoreNames<MessagesDB>[], "versionchange">,
): Promise<void> {
  const metadata = tx.objectStore(CHUNK_META_STORE);
  const payloads = tx.objectStore(STORE);
  let next: ChunkKey | undefined;
  for await (const cursor of metadata.iterate(undefined, "prev")) {
    const meta = cursor.value;
    const key = cursor.primaryKey;
    if (next?.[0] === meta.sessionId && indexedDB.cmp(lastChunkKey(meta), next) >= 0) {
      const chunk = await payloads.get(key);
      if (!chunk) {
        throw new Error("Missing message chunk during cache upgrade");
      }
      await Promise.all([cursor.delete(), payloads.delete(key)]);
      // Only the suffix is ordered so far. All replacement keys are >= the current cursor.
      await insertOrderedMessages(payloads, metadata, meta.sessionId, chunk.messages, {
        orderedSuffixOnly: true,
      });
    }
    next = key;
  }
}

function validatedSize(size: number, fieldName: string): number {
  if (!Number.isFinite(size) || size < 0) {
    throw new Error(`${fieldName} must be a finite, non-negative number`);
  }
  return size;
}

function normalizedStoredSize(size: unknown): number {
  return typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : 0;
}

function normalizedContentRevision(revision: unknown): number {
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0
    ? revision
    : 0;
}

function createConnectionOwnerId(): string {
  try {
    return globalThis.crypto.randomUUID();
  } catch {
    return `owner-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

type BrowserLockManager = {
  request<T>(
    name: string,
    options: { mode: "exclusive"; ifAvailable?: boolean },
    callback: (lock: object | undefined) => T | Promise<T>,
  ): Promise<T>;
};

function getBrowserLockManager(): BrowserLockManager | undefined {
  const runtimeNavigator = (globalThis as { navigator?: Navigator }).navigator as
    (Navigator & { locks?: BrowserLockManager }) | undefined;
  return runtimeNavigator?.locks;
}

let inMemoryStoragePressureToken: string | undefined;

function readStoragePressureToken(): string | undefined {
  try {
    const token = localStorage.getItem(STORAGE_PRESSURE_LATCH_KEY) ?? undefined;
    inMemoryStoragePressureToken = token;
    return token;
  } catch {
    return inMemoryStoragePressureToken;
  }
}

function isStoragePressureLatched(): boolean {
  return readStoragePressureToken() != undefined;
}

function writeStoragePressureLatch(): void {
  const token = `pressure-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  inMemoryStoragePressureToken = token;
  try {
    localStorage.setItem(STORAGE_PRESSURE_LATCH_KEY, token);
  } catch {
    // Storage pressure handling must remain fail-open when localStorage is unavailable.
  }
}

async function latchStoragePressure(): Promise<void> {
  const locks = getBrowserLockManager();
  if (locks == undefined) {
    writeStoragePressureLatch();
    return;
  }
  try {
    await locks.request("studio-message-cache-storage-pressure-v1", { mode: "exclusive" }, () => {
      writeStoragePressureLatch();
    });
  } catch {
    // A confirmed high-pressure observation must fail closed even when Web Locks is denied.
    writeStoragePressureLatch();
  }
}

function clearStoragePressureLatchIfUnchangedWithoutLock(
  expectedToken: string | undefined,
): boolean {
  if (readStoragePressureToken() !== expectedToken) {
    return false;
  }
  inMemoryStoragePressureToken = undefined;
  try {
    localStorage.removeItem(STORAGE_PRESSURE_LATCH_KEY);
  } catch {
    // Storage pressure handling must remain fail-open when localStorage is unavailable.
  }
  return true;
}

async function clearStoragePressureLatchIfUnchanged(
  expectedToken: string | undefined,
): Promise<boolean> {
  const locks = getBrowserLockManager();
  if (locks == undefined) {
    return clearStoragePressureLatchIfUnchangedWithoutLock(expectedToken);
  }
  try {
    return await locks.request(
      "studio-message-cache-storage-pressure-v1",
      { mode: "exclusive", ifAvailable: true },
      (lock) =>
        lock == undefined ? false : clearStoragePressureLatchIfUnchangedWithoutLock(expectedToken),
    );
  } catch {
    // Recovery is optional; retain the latch if cross-context arbitration is unavailable.
    return false;
  }
}

const CACHE_MAINTENANCE_LOCK_NAME = "studio-message-cache-maintenance-v1";
const CACHE_MAINTENANCE_LEASE_KEY = "studio-message-cache-maintenance-lease-v1";
const CACHE_MAINTENANCE_LEASE_TTL_MS = 45_000;
const CACHE_MAINTENANCE_LEASE_RENEW_MS = 15_000;
let cacheMaintenanceInProgress = false;

type LocalStorageMaintenanceLease = {
  owner: string;
  expiresAt: number;
};

function getSafeLocalStorage(): Storage | undefined {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage;
  } catch {
    return undefined;
  }
}

function readLocalStorageMaintenanceLease(): LocalStorageMaintenanceLease | undefined {
  const storage = getSafeLocalStorage();
  if (storage == undefined) {
    return undefined;
  }
  const raw = storage.getItem(CACHE_MAINTENANCE_LEASE_KEY);
  if (raw == undefined) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LocalStorageMaintenanceLease>;
    if (
      typeof parsed.owner === "string" &&
      typeof parsed.expiresAt === "number" &&
      Number.isFinite(parsed.expiresAt)
    ) {
      return { owner: parsed.owner, expiresAt: parsed.expiresAt };
    }
  } catch {
    // Ignore malformed lease payloads from corrupted storage.
  }
  return undefined;
}

function serializeMaintenanceLease(lease: LocalStorageMaintenanceLease): string {
  return String(JSON.stringify(lease));
}

function tryAcquireLocalStorageMaintenanceLease(
  ownerId: string,
): "acquired" | "busy" | "unavailable" {
  const storage = getSafeLocalStorage();
  if (storage == undefined) {
    return "unavailable";
  }
  try {
    const now = Date.now();
    const existing = readLocalStorageMaintenanceLease();
    if (existing != undefined && existing.expiresAt > now && existing.owner !== ownerId) {
      return "busy";
    }
    storage.setItem(
      CACHE_MAINTENANCE_LEASE_KEY,
      serializeMaintenanceLease({
        owner: ownerId,
        expiresAt: now + CACHE_MAINTENANCE_LEASE_TTL_MS,
      }),
    );
    const verified = readLocalStorageMaintenanceLease();
    return verified?.owner === ownerId ? "acquired" : "busy";
  } catch {
    return "unavailable";
  }
}

function renewLocalStorageMaintenanceLease(ownerId: string): void {
  const storage = getSafeLocalStorage();
  if (storage == undefined) {
    return;
  }
  try {
    const existing = readLocalStorageMaintenanceLease();
    if (existing?.owner !== ownerId) {
      return;
    }
    storage.setItem(
      CACHE_MAINTENANCE_LEASE_KEY,
      serializeMaintenanceLease({
        owner: ownerId,
        expiresAt: Date.now() + CACHE_MAINTENANCE_LEASE_TTL_MS,
      }),
    );
  } catch {
    // Best-effort lease renewal.
  }
}

function releaseLocalStorageMaintenanceLease(ownerId: string): void {
  const storage = getSafeLocalStorage();
  if (storage == undefined) {
    return;
  }
  try {
    const existing = readLocalStorageMaintenanceLease();
    if (existing?.owner === ownerId) {
      storage.removeItem(CACHE_MAINTENANCE_LEASE_KEY);
    }
  } catch {
    // Best-effort lease release.
  }
}

async function runWithLocalStorageMaintenanceLease<T>(
  operation: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const ownerId = createConnectionOwnerId();
  const status = tryAcquireLocalStorageMaintenanceLease(ownerId);
  if (status === "busy") {
    return { acquired: false };
  }
  if (status === "unavailable") {
    return { acquired: true, value: await operation() };
  }
  const renewTimer = setInterval(() => {
    renewLocalStorageMaintenanceLease(ownerId);
  }, CACHE_MAINTENANCE_LEASE_RENEW_MS);
  try {
    return { acquired: true, value: await operation() };
  } finally {
    clearInterval(renewTimer);
    releaseLocalStorageMaintenanceLease(ownerId);
  }
}

class CacheMaintenanceOperationError extends Error {
  public constructor(public readonly originalError: unknown) {
    super("Cache maintenance operation failed");
  }
}

async function runWithCacheMaintenanceLock<T>(
  operation: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  if (cacheMaintenanceInProgress) {
    return { acquired: false };
  }
  cacheMaintenanceInProgress = true;
  try {
    const locks = getBrowserLockManager();
    if (locks == undefined) {
      return await runWithLocalStorageMaintenanceLease(operation);
    }
    try {
      return await locks.request(
        CACHE_MAINTENANCE_LOCK_NAME,
        { mode: "exclusive", ifAvailable: true },
        async (lock) => {
          if (lock == undefined) {
            return { acquired: false as const };
          }
          try {
            return { acquired: true as const, value: await operation() };
          } catch (error) {
            throw new CacheMaintenanceOperationError(error);
          }
        },
      );
    } catch (error) {
      if (error instanceof CacheMaintenanceOperationError) {
        throw error.originalError;
      }
      // Preserve best-effort maintenance on browsers that expose but deny Web Locks. Fall back to
      // localStorage cross-tab leases, then per-session cleanup tokens and atomic metadata updates.
      return await runWithLocalStorageMaintenanceLease(operation);
    }
  } finally {
    cacheMaintenanceInProgress = false;
  }
}

async function getExistingIndexedDbDatabaseNames(): Promise<Set<string> | undefined> {
  const idb = (
    globalThis as { indexedDB?: IDBFactory & { databases?: () => Promise<IDBDatabaseInfo[]> } }
  ).indexedDB;
  if (typeof idb?.databases !== "function") {
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const databases = await race([
      idb.databases(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Timed out listing IndexedDB databases"));
        }, DATABASE_LIST_TIMEOUT_MS);
      }),
    ]);
    const names = new Set<string>();
    for (const info of databases) {
      if (typeof info.name === "string" && info.name.length > 0) {
        names.add(info.name);
      }
    }
    return names;
  } catch {
    return undefined;
  } finally {
    if (timer != undefined) {
      clearTimeout(timer);
    }
  }
}

async function doesIndexedDbDatabaseExist(dbName: string): Promise<boolean | undefined> {
  const existingNames = await getExistingIndexedDbDatabaseNames();
  return existingNames == undefined ? undefined : existingNames.has(dbName);
}

type IdleSchedulingGlobal = {
  requestIdleCallback?: (callback: IdleRequestCallback, options?: IdleRequestOptions) => number;
  cancelIdleCallback?: (handle: number) => void;
};

function getIdleSchedulingGlobal(): IdleSchedulingGlobal {
  return globalThis;
}

function storedEventSize(event: StoredChunkMessage): number {
  const estimated = event.estimatedCacheBytes;
  if (Number.isFinite(estimated) && estimated >= 0) {
    return estimated;
  }
  return Number.isFinite(event.sizeInBytes) && event.sizeInBytes >= 0 ? event.sizeInBytes : 0;
}

function databaseNameForKind(kind: CacheSessionKind): string {
  return kind === "playback-spill"
    ? PLAYBACK_MESSAGE_CACHE_DB_NAME
    : REALTIME_MESSAGE_CACHE_DB_NAME;
}

function isLoadedRangeCovering(ranges: readonly LoadedRange[], start: Time, end: Time): boolean {
  if (compareTime(start, end) > 0) {
    return true;
  }

  let coveredStart = toNanoSec(start);
  const targetEnd = toNanoSec(end);

  for (const range of ranges) {
    const rangeStart = toNanoSec(range.start);
    const rangeEnd = toNanoSec(range.end);
    if (rangeEnd < coveredStart) {
      continue;
    }
    if (rangeStart > coveredStart) {
      return false;
    }
    if (rangeEnd >= targetEnd) {
      return true;
    }
    coveredStart = rangeEnd + 1n;
  }

  return false;
}

function compareTime(a: Time, b: Time): number {
  return a.sec === b.sec ? a.nsec - b.nsec : a.sec - b.sec;
}

function toError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  if (typeof error === "string") {
    return new Error(error);
  }
  return new Error("Unknown error");
}

interface IndexedDbMessageStoreOptions {
  /** Retention window in milliseconds (default: 30 seconds) */
  retentionWindowMs?: number;
  /** Custom session ID (default: auto-generated) */
  sessionId?: string;
  /** Optional caller cap applied in addition to the adaptive origin budget. */
  maxCacheSize?: number;
  /** Session kind to isolate realtime history from future playback spill cache. */
  kind?: CacheSessionKind;
  sourceId?: string;
  topicFingerprint?: string;
  /** Maximum queued messages before the cache fails closed to avoid incomplete coverage. */
  maxQueuedMessages?: number;
  /** Maximum messages written per IndexedDB transaction. */
  appendBatchMaxSize?: number;
  /** Maximum estimated bytes written per IndexedDB transaction. */
  appendBatchMaxBytes?: number;
  /** Maximum estimated bytes waiting for an IndexedDB transaction. */
  maxQueuedBytes?: number;
  /** Separate timeout for IndexedDB open and post-open initialization. */
  openTimeoutMs?: number;
  /** Deadline for sealing in-flight work before a cache connection is force-closed. */
  shutdownTimeoutMs?: number;
  /** Absolute deadline for a maintenance pass, including every cleanup and budget transaction. */
  maintenanceTimeoutMs?: number;
  /** Reader never mutates session metadata; maintenance opens no current session. */
  accessMode?: CacheAccessMode;
  /** Optional privacy-safe telemetry sink supplied by the owning player. */
  metricSink?: MessageCacheMetricSink;
  /** Reports the first persistence failure, including failures from scheduled background flushes. */
  onWriteFailure?: (error: Error) => void;
  /** Reports the persisted time range after each append batch and its retention/size pruning. */
  onReplayableRangeChange?: (range: { hasRange: boolean }) => void;
}

function createMessageStores(db: IDB.IDBPDatabase<MessagesDB>): void {
  db.createObjectStore(STORE, {
    keyPath: ["sessionId", "minSec", "minNsec", "firstSeq"],
  });
}

function createChunkMetaStore(db: IDB.IDBPDatabase<MessagesDB>): void {
  const store = db.createObjectStore(CHUNK_META_STORE, {
    keyPath: ["sessionId", "minSec", "minNsec", "firstSeq"],
  });
  store.createIndex("bySessionMaxTime", ["sessionId", "maxSec", "maxNsec"]);
}

function createDatatypesStore(db: IDB.IDBPDatabase<MessagesDB>): void {
  db.createObjectStore(DATATYPES_STORE, { keyPath: "sessionId" });
}

function createSessionsStore(db: IDB.IDBPDatabase<MessagesDB>): void {
  const store = db.createObjectStore(SESSIONS_STORE, { keyPath: "sessionId" });
  store.createIndex("byKind", "kind");
}

function createTopicsStore(db: IDB.IDBPDatabase<MessagesDB>): void {
  db.createObjectStore(TOPICS_STORE, { keyPath: ["sessionId", "name"] });
}

function createLoadedRangesStore(db: IDB.IDBPDatabase<MessagesDB>): void {
  db.createObjectStore(LOADED_RANGES_STORE, {
    keyPath: ["sessionId", "topicFingerprint", "start.sec", "start.nsec", "id"],
  });
}

function ensureBaseStores(db: IDB.IDBPDatabase<MessagesDB>): void {
  if (!db.objectStoreNames.contains(STORE)) {
    createMessageStores(db);
  }
  if (!db.objectStoreNames.contains(CHUNK_META_STORE)) {
    createChunkMetaStore(db);
  }
  if (!db.objectStoreNames.contains(DATATYPES_STORE)) {
    createDatatypesStore(db);
  }
  if (!db.objectStoreNames.contains(SESSIONS_STORE)) {
    createSessionsStore(db);
  }
}

export class IndexedDbMessageStore implements PersistentMessageCache {
  #dbPromise: Promise<IDB.IDBPDatabase<MessagesDB>>;
  #dbName: string;
  #retentionWindowMs: number;
  /** Per-session cap, optionally narrowed by the caller. */
  #maxCacheSize: number;
  /** Adaptive total budget shared by every session of this physical database/kind. */
  #globalBudgetBytes: number;
  #configuredMaxCacheSize?: number;
  #kind: CacheSessionKind;
  #sourceId?: string;
  #topicFingerprint?: string;
  #accessMode: CacheAccessMode;
  #metricSink: MessageCacheMetricSink | undefined;
  #onWriteFailure: ((error: Error) => void) | undefined;
  #onReplayableRangeChange: ((range: { hasRange: boolean }) => void) | undefined;
  #postOpenInitializationTimeoutMs: number;
  #currentSessionId: string;
  #ownerId = createConnectionOwnerId();
  #initPromise: Promise<void>;
  #closing = false;
  #closed = false;
  #unavailable = false;
  #writesDisabled = false;
  #originUsageBytes: number | undefined;
  #originQuotaBytes: number | undefined;
  #writeFailure: Error | undefined;
  #contentRevision = 0;
  #lastPruneTime?: number;
  #lastGlobalBudgetCheck?: number;
  #bytesSinceGlobalBudgetCheck = 0;
  #pruneIntervalMs: number = 1 * 1000;
  #messageCount = 0;
  #approximateSizeBytes = 0;
  #appendQueue: QueuedMessage[] = [];
  #appendQueueEstimatedBytes = 0;
  #appendFlushTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  #appendFlushInFlight: Promise<void> | undefined = undefined;
  #activeTransactions = new Set<ActiveTransaction>();
  #resourceClosePromise: Promise<void> | undefined;
  #requestedShutdownStatus: "closed" | "abandoned" | "pending-delete" | undefined;
  #discardQueuedOnShutdown = false;
  #backgroundMaintenanceCancel: (() => void) | undefined;
  #backgroundMaintenancePromise: Promise<boolean> | undefined;
  #budgetEnforcementPromise: Promise<void> | undefined;
  #storageEstimateGeneration = 0;

  #appendBatchMaxSize = DEFAULT_APPEND_BATCH_MAX_SIZE;
  #appendBatchMaxBytes: number;
  #appendBatchMaxDelayMs = 200;
  #maxQueuedMessages: number;
  #maxQueuedBytes: number;
  #shutdownTimeoutMs: number;
  #maintenanceTimeoutMs: number;
  #shutdownDeadlineAt: number | undefined;
  #sessionCreated = false;
  #readerLeaseCreated = false;
  #readerSessionRevision?: number;

  public constructor(options: IndexedDbMessageStoreOptions = {}) {
    const {
      retentionWindowMs = 30 * 1000,
      sessionId = `session-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`,
      maxCacheSize,
      kind = "realtime-viz",
      sourceId,
      topicFingerprint,
      maxQueuedMessages = DEFAULT_APPEND_QUEUE_MAX_MESSAGES,
      appendBatchMaxSize = DEFAULT_APPEND_BATCH_MAX_SIZE,
      appendBatchMaxBytes = DEFAULT_APPEND_BATCH_MAX_BYTES,
      maxQueuedBytes = DEFAULT_APPEND_QUEUE_MAX_BYTES,
      openTimeoutMs = DEFAULT_OPEN_TIMEOUT_MS,
      shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
      maintenanceTimeoutMs = DEFAULT_MAINTENANCE_TIMEOUT_MS,
      accessMode = "writer",
      metricSink,
      onWriteFailure,
      onReplayableRangeChange,
    } = options;

    this.#retentionWindowMs = retentionWindowMs;
    this.#kind = kind;
    this.#dbName = databaseNameForKind(kind);
    this.#configuredMaxCacheSize =
      maxCacheSize == undefined ? undefined : validatedSize(maxCacheSize, "maxCacheSize");
    this.#globalBudgetBytes =
      kind === "playback-spill" ? PLAYBACK_BUDGET_FALLBACK_BYTES : REALTIME_BUDGET_FALLBACK_BYTES;
    this.#maxCacheSize = Math.min(
      this.#configuredMaxCacheSize ?? Number.POSITIVE_INFINITY,
      this.#globalBudgetBytes,
    );
    this.#sourceId = sourceId;
    this.#topicFingerprint = topicFingerprint;
    this.#accessMode = accessMode;
    this.#metricSink = metricSink;
    this.#onWriteFailure = onWriteFailure;
    this.#onReplayableRangeChange = onReplayableRangeChange;
    this.#currentSessionId = sessionId;
    if (!Number.isSafeInteger(maxQueuedMessages) || maxQueuedMessages <= 0) {
      throw new Error("maxQueuedMessages must be a positive safe integer");
    }
    if (!Number.isSafeInteger(appendBatchMaxSize) || appendBatchMaxSize <= 0) {
      throw new Error("appendBatchMaxSize must be a positive safe integer");
    }
    validatedSize(appendBatchMaxBytes, "appendBatchMaxBytes");
    if (appendBatchMaxBytes <= 0) {
      throw new Error("appendBatchMaxBytes must be positive");
    }
    validatedSize(maxQueuedBytes, "maxQueuedBytes");
    if (maxQueuedBytes < appendBatchMaxBytes) {
      throw new Error("maxQueuedBytes must be at least appendBatchMaxBytes");
    }
    if (!Number.isFinite(openTimeoutMs) || openTimeoutMs <= 0) {
      throw new Error("openTimeoutMs must be a finite, positive number");
    }
    if (!Number.isFinite(shutdownTimeoutMs) || shutdownTimeoutMs <= 0) {
      throw new Error("shutdownTimeoutMs must be a finite, positive number");
    }
    if (!Number.isFinite(maintenanceTimeoutMs) || maintenanceTimeoutMs <= 0) {
      throw new Error("maintenanceTimeoutMs must be a finite, positive number");
    }
    this.#maxQueuedMessages = maxQueuedMessages;
    this.#appendBatchMaxSize = appendBatchMaxSize;
    this.#appendBatchMaxBytes = appendBatchMaxBytes;
    this.#maxQueuedBytes = maxQueuedBytes;
    this.#postOpenInitializationTimeoutMs = openTimeoutMs;
    this.#shutdownTimeoutMs = shutdownTimeoutMs;
    this.#maintenanceTimeoutMs = maintenanceTimeoutMs;

    const openStartedAt = performance.now();
    let openStage: "opening" | "blocked" | "upgrading" = "opening";
    const rawDbPromise = indexedDbMessageCacheApi.openDB<MessagesDB>(this.#dbName, DB_VERSION, {
      upgrade: (db, oldVersion, _newVersion, transaction) => {
        openStage = "upgrading";
        this.#reportMetric("upgrade", { status: "started", oldVersion });
        log.info("IndexedDbMessageStore schema upgrade started", {
          dbName: this.#dbName,
          oldVersion,
        });
        ensureBaseStores(db);
        if (!db.objectStoreNames.contains(TOPICS_STORE)) {
          createTopicsStore(db);
        }
        if (!db.objectStoreNames.contains(LOADED_RANGES_STORE)) {
          createLoadedRangesStore(db);
        }
        if (oldVersion === 1) {
          void orderExistingChunks(transaction).catch((error: unknown) => {
            log.error("Failed to order existing message chunks", error);
            try {
              transaction.abort();
            } catch {
              // An IndexedDB request may already have aborted the upgrade.
            }
          });
        }
        void transaction.done.then(
          () => {
            this.#reportMetric("upgrade", {
              status: "succeeded",
              oldVersion,
              durationMs: performance.now() - openStartedAt,
            });
            log.info("IndexedDbMessageStore schema upgrade complete", {
              dbName: this.#dbName,
              oldVersion,
              durationMs: performance.now() - openStartedAt,
            });
          },
          (error: unknown) => {
            this.#reportMetric("upgrade", {
              status: "failed",
              oldVersion,
              durationMs: performance.now() - openStartedAt,
            });
            log.error("IndexedDbMessageStore schema upgrade failed", {
              dbName: this.#dbName,
              oldVersion,
              error,
            });
          },
        );
      },
      blocked: (currentVersion, blockedVersion) => {
        openStage = "blocked";
        this.#reportMetric("blocked", {
          currentVersion,
          blockedVersion: blockedVersion ?? -1,
          durationMs: performance.now() - openStartedAt,
        });
        log.warn(
          "IndexedDbMessageStore initialization blocked by another open database connection",
          {
            dbName: this.#dbName,
            currentVersion,
            blockedVersion,
            durationMs: performance.now() - openStartedAt,
          },
        );
      },
      blocking: (currentVersion, blockedVersion, event) => {
        this.#unavailable = true;
        this.#abortActiveTransactions();
        this.#reportMetric("connection", {
          status: "versionchange",
          currentVersion,
          blockedVersion: blockedVersion ?? -1,
        });
        log.warn("IndexedDbMessageStore is closing for a newer database version", {
          dbName: this.#dbName,
          currentVersion,
          blockedVersion,
        });
        const connection = event.target;
        if (connection != undefined && "close" in connection) {
          (connection as IDBDatabase).close();
        }
      },
      terminated: () => {
        this.#unavailable = true;
        this.#abortActiveTransactions();
        this.#reportMetric("connection", { status: "terminated" });
        log.warn("IndexedDbMessageStore connection terminated unexpectedly", {
          dbName: this.#dbName,
        });
      },
    });
    this.#dbPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        this.#reportMetric("open", {
          status: "timeout",
          stage: openStage,
          durationMs: performance.now() - openStartedAt,
        });
        log.warn("IndexedDbMessageStore availability deadline exceeded", {
          dbName: this.#dbName,
          stage: openStage,
          durationMs: performance.now() - openStartedAt,
        });
        reject(new Error("Timed out opening IndexedDbMessageStore"));
      }, openTimeoutMs);

      void rawDbPromise.then(
        (db) => {
          if (settled) {
            this.#reportMetric("open", {
              status: "late-success",
              durationMs: performance.now() - openStartedAt,
            });
            log.info("IndexedDbMessageStore open completed after availability timeout", {
              dbName: this.#dbName,
              durationMs: performance.now() - openStartedAt,
            });
            db.close();
            return;
          }
          settled = true;
          clearTimeout(timer);
          log.debug("IndexedDbMessageStore opened", {
            dbName: this.#dbName,
            durationMs: performance.now() - openStartedAt,
          });
          this.#reportMetric("open", {
            status: "succeeded",
            durationMs: performance.now() - openStartedAt,
          });
          resolve(db);
        },
        (error: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          this.#reportMetric("open", {
            status: "failed",
            stage: openStage,
            durationMs: performance.now() - openStartedAt,
          });
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });

    this.#initPromise = this.#initialize();
    void this.#initPromise.catch(() => undefined);
  }

  #reportMetric(event: string, data: MessageCacheMetricData): void {
    try {
      this.#metricSink?.(event, { kind: this.#kind, ...data });
    } catch (error) {
      log.debug("Message cache metric sink failed", { event, error });
    }
  }

  async #initialize(): Promise<void> {
    try {
      await this.#dbPromise;
      if (this.#shouldStopInitialization()) {
        log.debug("Skipping IndexedDbMessageStore initialization because store is already closed");
        return;
      }
      let initializationDeadlineAt = performance.now() + this.#postOpenInitializationTimeoutMs;

      if (this.#accessMode === "reader") {
        this.#readerLeaseCreated = await this.#awaitInitializationStage(
          async () => await this.#registerReaderLease(),
          "reader lease",
          initializationDeadlineAt,
        );
        await this.#awaitInitializationStage(
          async () => {
            await this.#loadExistingMessageStats();
          },
          "message statistics",
          initializationDeadlineAt,
        );
        return;
      }

      await this.#awaitInitializationStage(
        async () => {
          await this.#configureStorageBudget({
            allowPressureRecovery: this.#accessMode === "writer",
            estimateTimeoutMs: STORAGE_ESTIMATE_TIMEOUT_MS,
          });
        },
        "storage estimate",
        initializationDeadlineAt,
      );
      this.#lastGlobalBudgetCheck = Date.now();
      if (this.#shouldStopInitialization() || this.#accessMode === "maintenance") {
        return;
      }
      await this.#retryDuringSessionReset(
        async () => {
          await this.#awaitInitializationStage(
            async () => {
              await this.#recordSessionCreation();
            },
            "session creation",
            initializationDeadlineAt,
          );
        },
        "open session",
        () => {
          // Reset contention has its own bounded retry budget. Each database attempt and the
          // remaining initialization stages still have the normal availability deadline.
          initializationDeadlineAt = performance.now() + this.#postOpenInitializationTimeoutMs;
        },
      );
      this.#sessionCreated = true;
      if (this.#shouldStopInitialization()) {
        return;
      }
      await this.#awaitInitializationStage(
        async () => {
          await this.#loadExistingMessageStats();
        },
        "message statistics",
        initializationDeadlineAt,
      );
      await this.#awaitInitializationStage(
        async () => {
          await this.#checkLogicalBudgetAtInitialization();
        },
        "logical cache budget check",
        initializationDeadlineAt,
      );
      log.info("IndexedDbMessageStore initialized", {
        dbName: this.#dbName,
        sessionId: this.#currentSessionId,
        maxCacheSize: this.#maxCacheSize,
        writesDisabled: this.#writesDisabled,
      });
      this.#reportMetric("session", {
        status: "active",
        maxCacheSize: this.#maxCacheSize,
        writesDisabled: this.#writesDisabled,
      });
      this.#scheduleBackgroundMaintenance();
    } catch (error) {
      log.error("Failed to initialize IndexedDbMessageStore:", error);
      // Do not queue another transaction here: the stage that timed out may itself be an IDB
      // transaction that never settles. Closing the connection is synchronous once open and lets
      // init reject at the business deadline; the janitor will classify any leftover active
      // session by age on a later pass.
      this.#closing = true;
      this.#abortActiveTransactions();
      if (this.#sessionCreated) {
        this.#beginShutdown(this.#shutdownStatusReserveMs());
        const dbResult = await this.#settleShutdownOperation(
          this.#dbPromise,
          "database availability after initialization failure",
        );
        if (dbResult.status === "fulfilled") {
          await this.#settleShutdownOperation(
            this.#updateSessionStatus(dbResult.value, "abandoned", { sealSession: true }),
            "session abandonment after initialization failure",
          );
        }
      } else if (this.#readerLeaseCreated) {
        const dbResult = await this.#settleShutdownOperation(
          this.#dbPromise,
          "database availability after reader initialization failure",
        );
        if (dbResult.status === "fulfilled") {
          await this.#settleShutdownOperation(
            this.#releaseReaderLease(dbResult.value),
            "reader lease release after initialization failure",
          );
        }
      }
      this.#unavailable = true;
      this.#closed = true;
      await this.#closeDatabaseConnection();
      if (this.#accessMode === "writer") {
        scheduleMessageCacheJanitor(this.#kind, this.#metricSink);
      }
      throw toError(error);
    }
  }

  #shouldStopInitialization(): boolean {
    return this.#closing || this.#closed || this.#unavailable;
  }

  async #awaitInitializationStage<T>(
    operation: () => Promise<T>,
    stage: string,
    deadlineAt: number,
  ): Promise<T> {
    const startedAt = performance.now();
    const remainingMs = deadlineAt - startedAt;
    if (remainingMs <= 0) {
      this.#reportMetric("open", { status: "timeout", stage, durationMs: 0 });
      throw new Error(`Timed out initializing IndexedDbMessageStore during ${stage}`);
    }
    const promise = operation();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const durationMs = performance.now() - startedAt;
        this.#reportMetric("open", {
          status: "timeout",
          stage,
          durationMs,
        });
        reject(new Error(`Timed out initializing IndexedDbMessageStore during ${stage}`));
      }, remainingMs);
    });
    try {
      return await race([promise, timeout]);
    } finally {
      if (timer != undefined) {
        clearTimeout(timer);
      }
    }
  }

  #scheduleBackgroundMaintenance(): void {
    if (
      this.#closing ||
      this.#closed ||
      this.#unavailable ||
      this.#backgroundMaintenanceCancel != undefined ||
      this.#backgroundMaintenancePromise != undefined
    ) {
      return;
    }

    const run = () => {
      this.#backgroundMaintenanceCancel = undefined;
      if (this.#closing || this.#closed || this.#unavailable) {
        return;
      }
      const maintenance = this.#runBackgroundMaintenance();
      this.#backgroundMaintenancePromise = maintenance;
      void maintenance.finally(() => {
        if (this.#backgroundMaintenancePromise === maintenance) {
          this.#backgroundMaintenancePromise = undefined;
        }
      });
    };

    const { requestIdleCallback, cancelIdleCallback } = getIdleSchedulingGlobal();
    if (requestIdleCallback != undefined && cancelIdleCallback != undefined) {
      const idleCallbackId = requestIdleCallback.call(globalThis, run, { timeout: 5_000 });
      this.#backgroundMaintenanceCancel = () => {
        cancelIdleCallback.call(globalThis, idleCallbackId);
      };
      return;
    }

    // Workers and test environments do not expose requestIdleCallback. Keep maintenance off the
    // startup path there as well, while still guaranteeing an eventual pass.
    const timer = setTimeout(run, 5_000);
    this.#backgroundMaintenanceCancel = () => {
      clearTimeout(timer);
    };
  }

  async #runBackgroundMaintenance(deadlineAt?: number): Promise<boolean> {
    try {
      const result = await runWithCacheMaintenanceLock(async () => {
        await this.#runMaintenanceOperationWithDeadline(
          "background maintenance",
          async () => {
            await this.cleanupOldSessions(
              this.#kind,
              this.#kind === "playback-spill" ? PLAYBACK_SPILL_TTL_MS : THREE_DAYS_MS,
            );
            await this.#enforceGlobalBudgetImpl({ force: true });
          },
          { deadlineAt },
        );
      });
      if (!result.acquired) {
        this.#reportMetric("maintenance", { status: "lock-busy" });
        return false;
      }
      return true;
    } catch (error) {
      log.warn("IndexedDbMessageStore background maintenance failed", {
        dbName: this.#dbName,
        error,
      });
      return false;
    }
  }

  async #runMaintenanceOperationWithDeadline<T>(
    operationName: string,
    operation: () => Promise<T>,
    options: { deadlineAt?: number } = {},
  ): Promise<T> {
    const startedAt = performance.now();
    const timeoutMs = Math.max(
      0,
      (options.deadlineAt ?? startedAt + this.#maintenanceTimeoutMs) - startedAt,
    );
    const operationPromise = Promise.resolve().then(operation);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await race([
        operationPromise,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            const error = new MaintenanceTimeoutError(
              `Timed out waiting for IndexedDbMessageStore ${operationName}`,
            );
            this.#writesDisabled = true;
            this.#unavailable = true;
            this.#storageEstimateGeneration++;
            this.#abortActiveTransactions();
            // Releasing the Web Lock must not depend on the overdue operation settling. Closing
            // the connection aborts compliant IndexedDB requests, while the deadline race lets
            // the lock callback return even if a browser promise remains permanently pending.
            void this.#dbPromise.then(
              (db) => {
                db.close();
              },
              () => undefined,
            );
            this.#reportMetric("maintenance", {
              status: "timeout",
              operation: operationName,
              durationMs: performance.now() - startedAt,
            });
            reject(error);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timeout != undefined) {
        clearTimeout(timeout);
      }
    }
  }

  /**
   * Run the same TTL, pressure, and global-budget pass from an idle maintenance-only store.
   * Returns when another pass should run if pressure is currently protecting a fresh active
   * writer or replay reader that may belong to another tab.
   */
  public async runMaintenance(): Promise<number | undefined> {
    if (this.#accessMode !== "maintenance") {
      throw new Error("runMaintenance requires a maintenance-only IndexedDbMessageStore");
    }
    const deadlineAt = performance.now() + this.#maintenanceTimeoutMs;
    const maintenanceRan = await this.#runBackgroundMaintenance(deadlineAt);
    if (!maintenanceRan) {
      return 1_000;
    }

    return await this.#runMaintenanceOperationWithDeadline(
      "maintenance retry calculation",
      async () => {
        if (this.#shouldAbortMaintenance()) {
          return undefined;
        }
        const db = await this.#dbPromise;
        const tx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readonly"));
        const sessions = await tx.store.index("byKind").getAll(this.#kind);
        await tx.done;
        const totalBytes = sessions.reduce(
          (total, session) => total + normalizedStoredSize(session.approximateSizeBytes),
          0,
        );
        if (!this.#writesDisabled && totalBytes <= this.#globalBudgetBytes) {
          return undefined;
        }

        const staleAfterMs =
          this.#kind === "playback-spill" ? PLAYBACK_SPILL_PRESSURE_STALE_MS : THREE_DAYS_MS;
        const now = Date.now();
        const nextStaleAt = sessions
          .filter(
            (session) =>
              (session.status === "active" || (session.readers?.length ?? 0) > 0) &&
              session.lastActiveAt + staleAfterMs > now,
          )
          .reduce<number | undefined>((earliest, session) => {
            const staleAt = session.lastActiveAt + staleAfterMs;
            return earliest == undefined ? staleAt : Math.min(earliest, staleAt);
          }, undefined);
        return nextStaleAt == undefined ? undefined : Math.max(1_000, nextStaleAt - now + 1_000);
      },
      { deadlineAt },
    );
  }

  async #stopBackgroundMaintenance(): Promise<void> {
    this.#backgroundMaintenanceCancel?.();
    this.#backgroundMaintenanceCancel = undefined;
    try {
      await this.#backgroundMaintenancePromise;
    } catch (error) {
      log.debug("IndexedDbMessageStore maintenance stopped with an error", error);
    }
  }

  async #settleShutdownOperation<T>(
    operation: Promise<T>,
    operationName: string,
    options: { reserveRemainingMs?: number } = {},
  ): Promise<PromiseSettledResult<T>> {
    const timeoutMs = Math.max(
      0,
      (this.#shutdownDeadlineAt == undefined
        ? this.#shutdownTimeoutMs
        : this.#shutdownDeadlineAt - performance.now()) - (options.reserveRemainingMs ?? 0),
    );
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const value = await race([
        operation,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            reject(
              new ShutdownTimeoutError(
                `Timed out waiting for IndexedDbMessageStore ${operationName}`,
              ),
            );
          }, timeoutMs);
        }),
      ]);
      return { status: "fulfilled", value };
    } catch (error) {
      if (error instanceof ShutdownTimeoutError) {
        this.#reportMetric("close", { status: "timeout", operation: operationName });
        log.warn("IndexedDbMessageStore shutdown deadline exceeded", {
          dbName: this.#dbName,
          operation: operationName,
        });
        this.#abortActiveTransactions();
      }
      return { status: "rejected", reason: error };
    } finally {
      if (timeout != undefined) {
        clearTimeout(timeout);
      }
    }
  }

  #beginShutdown(timeoutMs = this.#shutdownTimeoutMs): void {
    this.#shutdownDeadlineAt ??= performance.now() + timeoutMs;
  }

  #shutdownStatusReserveMs(): number {
    return Math.min(MAX_SHUTDOWN_STATUS_RESERVE_MS, this.#shutdownTimeoutMs * 0.8);
  }

  #trackTransaction<T extends ActiveTransaction>(
    transaction: T,
    options: { allowWhileClosing?: boolean; allowReaderMetadataWrite?: boolean } = {},
  ): T {
    if (
      this.#accessMode === "reader" &&
      transaction.mode === "readwrite" &&
      options.allowReaderMetadataWrite !== true
    ) {
      transaction.abort();
      throw new Error("Reader IndexedDbMessageStore cannot start a readwrite transaction");
    }
    if (
      (this.#closing || this.#closed || this.#unavailable) &&
      options.allowWhileClosing !== true
    ) {
      try {
        transaction.abort();
      } catch {
        // The transaction may already have auto-committed between creation and this check.
      }
      throw new Error("IndexedDbMessageStore is closing and cannot start another transaction");
    }

    this.#activeTransactions.add(transaction);
    void transaction.done.then(
      () => {
        this.#activeTransactions.delete(transaction);
      },
      () => {
        this.#activeTransactions.delete(transaction);
      },
    );
    return transaction;
  }

  #abortActiveTransactions(): void {
    for (const transaction of this.#activeTransactions) {
      try {
        transaction.abort();
      } catch (error) {
        log.debug("Failed to abort an overdue IndexedDB transaction", error);
      }
    }
  }

  async #waitForActiveTransactions(): Promise<void> {
    const transactions = Array.from(this.#activeTransactions);
    const results = await Promise.allSettled(
      transactions.map(async (transaction) => await transaction.done),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
      throw failed.reason;
    }
  }

  async #configureStorageBudget({
    allowPressureRecovery = false,
    estimateTimeoutMs,
  }: { allowPressureRecovery?: boolean; estimateTimeoutMs?: number } = {}): Promise<void> {
    const estimateGeneration = ++this.#storageEstimateGeneration;
    const pressureTokenAtStart = readStoragePressureToken();
    this.#originUsageBytes = undefined;
    this.#originQuotaBytes = undefined;
    const ratio = this.#kind === "playback-spill" ? PLAYBACK_BUDGET_RATIO : REALTIME_BUDGET_RATIO;
    const maximum =
      this.#kind === "playback-spill" ? PLAYBACK_BUDGET_MAX_BYTES : REALTIME_BUDGET_MAX_BYTES;

    // Unknown estimates retain the last known budget. The constructor initializes this to the
    // documented fallback, so first-open failures still have a deterministic cap.
    let budget = this.#globalBudgetBytes;
    const runtimeNavigator = (globalThis as { navigator?: Navigator }).navigator;
    const storageManager = runtimeNavigator?.storage as
      { estimate?: () => Promise<StorageEstimate> } | undefined;
    if (storageManager?.estimate != undefined) {
      try {
        const estimateOperation = storageManager.estimate();
        let estimate: StorageEstimate;
        if (estimateTimeoutMs == undefined) {
          estimate = await estimateOperation;
        } else {
          let timeout: ReturnType<typeof setTimeout> | undefined;
          try {
            estimate = await race([
              estimateOperation,
              new Promise<never>((_resolve, reject) => {
                timeout = setTimeout(() => {
                  reject(
                    new StorageEstimateTimeoutError(
                      "Timed out estimating browser storage for the message cache",
                    ),
                  );
                }, estimateTimeoutMs);
              }),
            ]);
          } finally {
            if (timeout != undefined) {
              clearTimeout(timeout);
            }
          }
        }
        if (
          estimateGeneration === this.#storageEstimateGeneration &&
          !this.#closed &&
          !this.#unavailable
        ) {
          const quota = estimate.quota;
          const usage = estimate.usage;
          if (quota != undefined && Number.isFinite(quota) && quota > 0) {
            this.#originQuotaBytes = quota;
            this.#originUsageBytes =
              usage != undefined && Number.isFinite(usage) ? Math.max(0, usage) : undefined;
            budget = Math.min(maximum, quota * ratio);
            const usageRatio =
              usage != undefined && Number.isFinite(usage) ? Math.max(0, usage / quota) : undefined;
            if (usageRatio != undefined && usageRatio >= STORAGE_PRESSURE_HIGH_WATERMARK) {
              await latchStoragePressure();
            } else if (
              allowPressureRecovery &&
              usageRatio != undefined &&
              usageRatio < STORAGE_PRESSURE_LOW_WATERMARK
            ) {
              await clearStoragePressureLatchIfUnchanged(pressureTokenAtStart);
            }
            if (isStoragePressureLatched()) {
              this.#writesDisabled = true;
            }
            log.debug("IndexedDbMessageStore storage estimate", {
              dbName: this.#dbName,
              kind: this.#kind,
              usage,
              quota,
              usageRatio,
              budget,
              writesDisabled: this.#writesDisabled,
            });
            this.#reportMetric("storage", {
              usage,
              quota,
              usageRatio,
              budget,
              writesDisabled: this.#writesDisabled,
            });
          }
        } else {
          log.debug("Ignoring a stale browser storage estimate", {
            dbName: this.#dbName,
            kind: this.#kind,
          });
        }
      } catch (error) {
        if (
          error instanceof StorageEstimateTimeoutError &&
          estimateGeneration === this.#storageEstimateGeneration &&
          !this.#closed &&
          !this.#unavailable
        ) {
          this.#reportMetric("storage", {
            status: "timeout",
            writesDisabled: this.#writesDisabled,
          });
        }
        log.debug("Failed to estimate browser storage; using fallback cache budget", error);
      }
    }

    if (isStoragePressureLatched()) {
      this.#writesDisabled = true;
    }

    if (this.#kind === "playback-spill" && budget < PLAYBACK_BUDGET_MIN_BYTES) {
      this.#writesDisabled = true;
    }
    this.#globalBudgetBytes = Math.max(0, budget);
    this.#maxCacheSize = Math.max(
      0,
      Math.min(this.#configuredMaxCacheSize ?? Number.POSITIVE_INFINITY, this.#globalBudgetBytes),
    );
  }

  async #loadExistingMessageStats(): Promise<void> {
    try {
      if (this.#closed) {
        return;
      }
      const db = await this.#dbPromise;
      const tx = this.#trackTransaction(
        db.transaction([CHUNK_META_STORE, SESSIONS_STORE], "readonly"),
      );
      const chunkMetaStore = tx.objectStore(CHUNK_META_STORE);
      const sessionMetadata = await tx.objectStore(SESSIONS_STORE).get(this.#currentSessionId);
      this.#assertReplaySnapshot(sessionMetadata);
      let count = sessionMetadata?.messageCount;
      if (count == undefined) {
        const metas = await chunkMetaStore.getAll(sessionChunkRange(this.#currentSessionId));
        count = metas.reduce((total, meta) => total + meta.count, 0);
      }
      const approximateSizeBytes = normalizedStoredSize(sessionMetadata?.approximateSizeBytes);
      const contentRevision = normalizedContentRevision(sessionMetadata?.contentRevision);
      await tx.done;

      this.#messageCount = count;
      this.#approximateSizeBytes = approximateSizeBytes;
      this.#contentRevision = Math.max(this.#contentRevision, contentRevision);
      log.debug(`Loaded existing message stats: ${count} messages`);

      if (this.#accessMode === "writer" && sessionMetadata?.messageCount == undefined) {
        await this.#updateSessionMetadata({ messageCount: count, approximateSizeBytes });
      }
    } catch (error) {
      log.debug("Failed to load existing message stats:", error);
      throw error;
    }
  }

  async #checkLogicalBudgetAtInitialization(): Promise<void> {
    if (this.#shouldStopInitialization()) {
      return;
    }
    let totalBytes = 0;
    let sessionCount = 0;
    try {
      const db = await this.#dbPromise;
      const tx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readonly"));
      const sessions = await tx.store.index("byKind").getAll(this.#kind);
      await tx.done;
      if (this.#shouldStopInitialization()) {
        return;
      }
      const readerLeaseCutoff =
        Date.now() -
        (this.#kind === "playback-spill" ? PLAYBACK_SPILL_PRESSURE_STALE_MS : THREE_DAYS_MS);
      for (const session of sessions) {
        if (session.status === "active" || this.#hasFreshReaderLease(session, readerLeaseCutoff)) {
          totalBytes += normalizedStoredSize(session.approximateSizeBytes);
          sessionCount++;
        }
      }
    } catch (error) {
      if (this.#shouldStopInitialization()) {
        return;
      }
      throw error;
    }

    if (totalBytes > this.#globalBudgetBytes) {
      this.#writesDisabled = true;
      this.#reportMetric("budget", {
        status: "over-budget-on-open",
        sessionCount,
        totalBytes,
        maxCacheSize: this.#globalBudgetBytes,
        writesDisabled: true,
      });
      log.warn("Disabling IndexedDbMessageStore writes until startup maintenance reclaims budget", {
        dbName: this.#dbName,
        kind: this.#kind,
        sessionCount,
        totalBytes,
        maxCacheSize: this.#globalBudgetBytes,
      });
    }
  }

  async #retryDuringSessionReset<T>(
    operation: () => Promise<T>,
    name: string,
    onRetry?: () => void,
  ): Promise<T> {
    const deadlineAt = performance.now() + RESET_WRITE_RETRY_TIMEOUT_MS;
    let reportedWait = false;
    for (;;) {
      try {
        return await operation();
      } catch (error) {
        if (!(error instanceof SessionResetInProgressError)) {
          throw error;
        }
        if (this.#closed || this.#unavailable || performance.now() >= deadlineAt) {
          throw new Error(
            `Unable to ${name}: timed out or closed while waiting for the session reset`,
          );
        }
        if (!reportedWait) {
          this.#reportMetric("write", { status: "waiting-for-reset", operation: name });
          reportedWait = true;
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, RESET_WRITE_RETRY_DELAY_MS);
        });
        onRetry?.();
      }
    }
  }

  async #recordSessionCreation(): Promise<void> {
    if (this.#closed) {
      return;
    }
    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readwrite"));
    const store = tx.objectStore(SESSIONS_STORE);

    const now = Date.now();
    const existing = await store.get(this.#currentSessionId);
    if (existing?.status === "pending-delete" || existing?.status === "abandoned") {
      await tx.done;
      throw new Error("IndexedDbMessageStore session is pending cleanup and cannot be reopened");
    }
    if (existing?.cleanupToken != undefined) {
      await tx.done;
      throw new SessionResetInProgressError("IndexedDbMessageStore session is being cleared");
    }
    const metadata: CacheSessionMetadata = {
      sessionId: this.#currentSessionId,
      kind: existing?.kind ?? this.#kind,
      createdAt: existing?.createdAt ?? now,
      lastActiveAt: now,
      sourceId: this.#sourceId ?? existing?.sourceId,
      topicFingerprint: this.#topicFingerprint ?? existing?.topicFingerprint,
      retentionWindowMs: this.#retentionWindowMs,
      maxBytes: this.#maxCacheSize,
      status: "active",
      owners: Array.from(new Set([...(existing?.owners ?? []), this.#ownerId])),
      readers: existing?.readers,
      contentRevision: normalizedContentRevision(
        existing?.contentRevision ?? this.#contentRevision,
      ),
      nextSeq: Math.max(existing?.nextSeq ?? 0, 0),
      approximateSizeBytes: normalizedStoredSize(existing?.approximateSizeBytes),
      messageCount: existing == undefined ? 0 : existing.messageCount,
    };

    this.#approximateSizeBytes = metadata.approximateSizeBytes;
    this.#messageCount = metadata.messageCount ?? 0;
    this.#contentRevision = metadata.contentRevision ?? 0;

    await store.put(metadata);
    await tx.done;
    log.debug(`Recorded session metadata: ${this.#currentSessionId}`);
  }

  async #registerReaderLease(): Promise<boolean> {
    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readwrite"), {
      allowReaderMetadataWrite: true,
    });
    const store = tx.objectStore(SESSIONS_STORE);
    const existing = await store.get(this.#currentSessionId);
    if (existing == undefined) {
      await tx.done;
      return false;
    }
    if (existing.status === "pending-delete" || existing.status === "abandoned") {
      await tx.done;
      throw new Error("IndexedDbMessageStore session is pending cleanup and cannot be replayed");
    }
    if (this.#kind === "realtime-viz" && existing.cleanupToken != undefined) {
      await tx.done;
      throw new Error("IndexedDbMessageStore session is being reset and cannot be replayed");
    }
    await store.put({
      ...existing,
      readers: Array.from(new Set([...(existing.readers ?? []), this.#ownerId])),
      lastActiveAt: Date.now(),
    });
    await tx.done;
    this.#readerSessionRevision = normalizedContentRevision(existing.contentRevision);
    return true;
  }

  #assertReplaySnapshot(session: CacheSessionMetadata | undefined): void {
    // Keep validation synchronous so the transaction stays active for the following reads.
    // Spill readers retain cache-miss semantics; realtime replay requires a stable snapshot.
    if (
      this.#kind !== "realtime-viz" ||
      this.#accessMode !== "reader" ||
      (session == undefined && this.#readerSessionRevision == undefined)
    ) {
      return;
    }
    if (
      session == undefined ||
      this.#readerSessionRevision == undefined ||
      session.cleanupToken != undefined ||
      session.status === "pending-delete" ||
      session.status === "abandoned" ||
      normalizedContentRevision(session.contentRevision) !== this.#readerSessionRevision
    ) {
      throw new Error("Cached realtime session changed or is being reset; reopen replay.");
    }
  }

  #hasFreshReaderLease(session: CacheSessionMetadata, cutoffTime: number): boolean {
    return (session.readers?.length ?? 0) > 0 && session.lastActiveAt > cutoffTime;
  }

  public async cleanupOldSessions(
    kind: CacheSessionKind = this.#kind,
    maxInactiveMs: number = kind === "playback-spill" ? PLAYBACK_SPILL_TTL_MS : THREE_DAYS_MS,
  ): Promise<void> {
    const cutoffTime = Date.now() - maxInactiveMs;
    let candidateCount = 0;
    let succeededCount = 0;
    let failedCount = 0;

    try {
      const db = await this.#dbPromise;
      const sessionsTx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readonly"));
      const sessionsStore = sessionsTx.objectStore(SESSIONS_STORE);
      const allSessions = await sessionsStore.index("byKind").getAll(kind);
      await sessionsTx.done;
      const candidates: CacheSessionMetadata[] = [];

      for (const session of allSessions) {
        if (
          session.status === "pending-delete" ||
          session.status === "abandoned" ||
          (session.sessionId !== this.#currentSessionId &&
            session.lastActiveAt <= cutoffTime &&
            !this.#hasFreshReaderLease(session, cutoffTime))
        ) {
          candidates.push(session);
        }
      }
      candidateCount = candidates.length;

      if (candidates.length === 0) {
        log.debug("No old sessions to clean up");
        this.#reportMetric("cleanup", {
          status: "succeeded",
          candidateCount: 0,
          succeededCount: 0,
          failedCount: 0,
        });
        return;
      }

      const statusPriority = (status: CacheSessionMetadata["status"]): number =>
        status === "pending-delete" ? 0 : status === "abandoned" ? 1 : 2;
      candidates.sort((left, right) => {
        const priorityDifference = statusPriority(left.status) - statusPriority(right.status);
        return priorityDifference !== 0
          ? priorityDifference
          : left.lastActiveAt - right.lastActiveAt;
      });

      log.info(`Cleaning up ${candidates.length} ${kind} reclaimable cache sessions`);
      for (const session of candidates) {
        if (this.#shouldAbortMaintenance()) {
          break;
        }
        try {
          const cleaned = await this.#cleanupSessionData(
            session.sessionId,
            { kind, cutoffTime },
            { abortWhenClosing: true },
          );
          if (cleaned) {
            succeededCount++;
          }
        } catch (error) {
          failedCount++;
          log.error(`Failed to cleanup cache session ${session.sessionId}; continuing`, error);
        }
      }
      this.#reportMetric("cleanup", {
        status: failedCount === 0 ? "succeeded" : "degraded",
        candidateCount,
        succeededCount,
        failedCount,
        interrupted: this.#shouldAbortMaintenance(),
      });
    } catch (error) {
      this.#reportMetric("cleanup", {
        status: "failed",
        candidateCount,
        succeededCount,
        failedCount: failedCount + 1,
      });
      log.error("Failed to cleanup old sessions:", error);
    }
  }

  async #cleanupSessionData(
    sessionId: string,
    staleGuard?: { kind: CacheSessionKind; cutoffTime: number },
    options: { abortWhenClosing?: boolean; keepSession?: boolean } = {},
  ): Promise<boolean> {
    try {
      const db = await this.#dbPromise;
      const cleanupToken = `cleanup-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const sealTx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readwrite"));
      const sessionsStore = sealTx.objectStore(SESSIONS_STORE);
      const sessionMetadata = await sessionsStore.get(sessionId);
      if (sessionMetadata == undefined) {
        await sealTx.done;
        return false;
      }
      if (
        options.keepSession === true &&
        sessionMetadata.status === "active" &&
        sessionMetadata.cleanupToken != undefined
      ) {
        await sealTx.done;
        throw new SessionResetInProgressError("IndexedDbMessageStore session is being cleared");
      }
      if (
        options.keepSession === true &&
        (sessionMetadata.status !== "active" ||
          !(sessionMetadata.owners ?? []).includes(this.#ownerId))
      ) {
        await sealTx.done;
        return false;
      }
      if (staleGuard != undefined) {
        const isTerminal =
          sessionMetadata.status === "pending-delete" || sessionMetadata.status === "abandoned";
        if (
          sessionMetadata.kind !== staleGuard.kind ||
          (!isTerminal &&
            ((sessionMetadata.status === "active" &&
              sessionMetadata.lastActiveAt > staleGuard.cutoffTime) ||
              this.#hasFreshReaderLease(sessionMetadata, staleGuard.cutoffTime)))
        ) {
          await sealTx.done;
          return false;
        }
      }
      // A live timeline reset must not advertise a terminal session to another tab's janitor.
      // Keep the owner lease active while still using bounded transactions and cleanup tokens.
      const cleanupStatus = options.keepSession === true ? "active" : "pending-delete";
      await sessionsStore.put({
        ...sessionMetadata,
        status: cleanupStatus,
        lastActiveAt: options.keepSession === true ? Date.now() : sessionMetadata.lastActiveAt,
        cleanupToken,
      });
      await sealTx.done;

      while (options.abortWhenClosing !== true || !this.#closing) {
        const batchResult = await this.#deleteSessionMessageBatch(
          sessionId,
          cleanupToken,
          cleanupStatus,
        );
        if (!batchResult.stillOwner) {
          return false;
        }
        if (!batchResult.deletedAny) {
          break;
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
      }

      while (options.abortWhenClosing !== true || !this.#closing) {
        const batchResult = await this.#deleteSessionTopicBatch(
          sessionId,
          cleanupToken,
          cleanupStatus,
        );
        if (!batchResult.stillOwner) {
          return false;
        }
        if (!batchResult.deletedAny) {
          break;
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
      }

      while (options.abortWhenClosing !== true || !this.#closing) {
        const batchResult = await this.#deleteSessionLoadedRangeBatch(
          sessionId,
          cleanupToken,
          cleanupStatus,
        );
        if (!batchResult.stillOwner) {
          return false;
        }
        if (!batchResult.deletedAny) {
          break;
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
      }

      if (options.abortWhenClosing === true && this.#shouldAbortMaintenance()) {
        return false;
      }

      const metadataTx = this.#trackTransaction(
        db.transaction([DATATYPES_STORE, SESSIONS_STORE], "readwrite"),
      );
      const finalSessionMetadata = await metadataTx.objectStore(SESSIONS_STORE).get(sessionId);
      if (
        finalSessionMetadata?.status !== cleanupStatus ||
        finalSessionMetadata.cleanupToken !== cleanupToken
      ) {
        await metadataTx.done;
        return false;
      }
      await metadataTx.objectStore(DATATYPES_STORE).delete(sessionId);
      if (options.keepSession === true) {
        const contentRevision = normalizedContentRevision(finalSessionMetadata.contentRevision) + 1;
        await metadataTx.objectStore(SESSIONS_STORE).put({
          ...finalSessionMetadata,
          cleanupToken: undefined,
          lastActiveAt: Date.now(),
          messageCount: 0,
          approximateSizeBytes: 0,
          contentRevision,
        });
        await metadataTx.done;
        this.#contentRevision = Math.max(this.#contentRevision, contentRevision);
      } else {
        await metadataTx.objectStore(SESSIONS_STORE).delete(sessionId);
        await metadataTx.done;
      }
      if (sessionId === this.#currentSessionId) {
        this.#messageCount = 0;
        this.#approximateSizeBytes = 0;
      }
      log.debug(`Cleaned up all data for session: ${sessionId}`);
      return true;
    } catch (error) {
      if (error instanceof SessionResetInProgressError) {
        throw error;
      }
      log.error(`Failed to cleanup session data for ${sessionId}:`, error);
      throw error;
    }
  }

  async #deleteSessionMessageBatch(
    sessionId: string,
    cleanupToken: string,
    cleanupStatus: "active" | "pending-delete",
  ): Promise<CleanupBatchResult> {
    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(
      db.transaction([STORE, CHUNK_META_STORE, SESSIONS_STORE], "readwrite"),
    );
    const messageStore = tx.objectStore(STORE);
    const chunkMetaStore = tx.objectStore(CHUNK_META_STORE);
    const sessionsStore = tx.objectStore(SESSIONS_STORE);
    const metadata = await sessionsStore.get(sessionId);
    if (metadata?.status !== cleanupStatus || metadata.cleanupToken !== cleanupToken) {
      await tx.done;
      return { deletedAny: false, stillOwner: false };
    }
    const metas = await chunkMetaStore.getAll(
      sessionChunkRange(sessionId),
      CLEANUP_BATCH_MAX_CHUNKS,
    );
    if (metas.length === 0) {
      await tx.done;
      return { deletedAny: false, stillOwner: true };
    }

    let deletedMessages = 0;
    let deletedBytes = 0;
    for (const meta of metas) {
      deletedMessages += meta.count;
      deletedBytes += meta.estimatedBytes;
    }

    const deleteRange = IDBKeyRange.bound(
      chunkKeyOf(metas[0]!),
      chunkKeyOf(metas[metas.length - 1]!),
    );
    await Promise.all([
      messageStore.delete(deleteRange),
      chunkMetaStore.delete(deleteRange),
      sessionsStore.put({
        ...metadata,
        approximateSizeBytes: Math.max(
          0,
          normalizedStoredSize(metadata.approximateSizeBytes) - deletedBytes,
        ),
        messageCount:
          metadata.messageCount == undefined
            ? undefined
            : Math.max(0, metadata.messageCount - deletedMessages),
      }),
    ]);
    await tx.done;
    return { deletedAny: true, stillOwner: true };
  }

  async #deleteSessionTopicBatch(
    sessionId: string,
    cleanupToken: string,
    cleanupStatus: "active" | "pending-delete",
  ): Promise<CleanupBatchResult> {
    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(db.transaction([TOPICS_STORE, SESSIONS_STORE], "readwrite"));
    const sessionsStore = tx.objectStore(SESSIONS_STORE);
    const metadata = await sessionsStore.get(sessionId);
    if (metadata?.status !== cleanupStatus || metadata.cleanupToken !== cleanupToken) {
      await tx.done;
      return { deletedAny: false, stillOwner: false };
    }

    const topicsStore = tx.objectStore(TOPICS_STORE);
    const range = sessionTopicRange(sessionId);
    const firstKey = await topicsStore.openKeyCursor(range);
    if (firstKey == undefined) {
      await tx.done;
      return { deletedAny: false, stillOwner: true };
    }
    await topicsStore.delete(range);
    await tx.done;
    return { deletedAny: true, stillOwner: true };
  }

  async #deleteSessionLoadedRangeBatch(
    sessionId: string,
    cleanupToken: string,
    cleanupStatus: "active" | "pending-delete",
  ): Promise<CleanupBatchResult> {
    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(
      db.transaction([LOADED_RANGES_STORE, SESSIONS_STORE], "readwrite"),
    );
    const sessionsStore = tx.objectStore(SESSIONS_STORE);
    const metadata = await sessionsStore.get(sessionId);
    if (metadata?.status !== cleanupStatus || metadata.cleanupToken !== cleanupToken) {
      await tx.done;
      return { deletedAny: false, stillOwner: false };
    }

    const rangesStore = tx.objectStore(LOADED_RANGES_STORE);
    const range = sessionLoadedRangeBounds(sessionId);
    const firstKey = await rangesStore.openKeyCursor(range);
    if (firstKey == undefined) {
      await tx.done;
      return { deletedAny: false, stillOwner: true };
    }
    await rangesStore.delete(range);
    await tx.done;
    return { deletedAny: true, stillOwner: true };
  }

  public async init(): Promise<void> {
    await this.#initPromise;
  }

  public getSessionId(): string {
    return this.#currentSessionId;
  }

  public getRetentionWindowMs(): number {
    return this.#retentionWindowMs;
  }

  public setRetentionWindowMs(durationMs: number): void {
    this.#retentionWindowMs = durationMs;
    void this.#updateSessionMetadata({ retentionWindowMs: durationMs }).catch((error: unknown) => {
      log.debug("Failed to update retentionWindowMs metadata:", error);
    });
  }

  public getMaxCacheSize(): number {
    return this.#maxCacheSize;
  }

  /** Whether callers may still persist messages and coverage metadata in this session. */
  public isWritable(): boolean {
    return (
      this.#accessMode === "writer" &&
      !this.#closing &&
      !this.#closed &&
      !this.#unavailable &&
      !this.#writesDisabled &&
      this.#writeFailure == undefined
    );
  }

  /** Changes whenever messages are removed or a write can no longer be trusted as complete. */
  public getContentRevision(): number {
    return this.#contentRevision;
  }

  #assertWritable(operation: string): void {
    if (this.#writeFailure != undefined) {
      throw this.#writeFailure;
    }
    if (!this.isWritable()) {
      throw new Error(`Cannot ${operation}: IndexedDbMessageStore is not writable`);
    }
  }

  #clearAppendQueue(): void {
    this.#appendQueue.length = 0;
    this.#appendQueueEstimatedBytes = 0;
  }

  #recordWriteFailure(error: unknown, operation: string): Error {
    const failure = toError(error);
    if (this.#writeFailure == undefined) {
      this.#writeFailure = failure;
      this.#contentRevision++;
      log.warn("Disabling IndexedDbMessageStore writes after a persistence failure", {
        dbName: this.#dbName,
        operation,
        error: failure,
      });
      this.#reportMetric("write", { status: "failed", operation });
      try {
        this.#onWriteFailure?.(failure);
      } catch (callbackError) {
        log.debug("IndexedDbMessageStore write-failure callback failed", callbackError);
      }
    }
    if (this.#appendFlushTimer != undefined) {
      clearTimeout(this.#appendFlushTimer);
      this.#appendFlushTimer = undefined;
    }
    this.#clearAppendQueue();
    return this.#writeFailure;
  }

  #markContentRemoved(count: number): void {
    if (count > 0) {
      this.#contentRevision++;
    }
  }

  #sessionPruneTargetSize(): number {
    return Math.min(
      this.#maxCacheSize * 0.9,
      this.#globalBudgetBytes * GLOBAL_BUDGET_LOW_WATERMARK,
    );
  }

  async #failAfterPruneError(error: unknown): Promise<never> {
    // Multi-batch pruning can commit some deletions before a later batch fails. Invalidate all
    // playback coverage even when the exact number of committed deletions is unknown.
    this.#contentRevision++;
    try {
      await this.#deleteLoadedRangesAfterPrune();
    } catch (rangeError) {
      log.warn("Failed to invalidate loaded ranges after a pruning error", {
        dbName: this.#dbName,
        error: rangeError,
      });
    }
    throw toError(error);
  }

  public setMaxCacheSize(sizeBytes: number): void {
    const validatedMaxCacheSize = validatedSize(sizeBytes, "maxCacheSize");
    this.#configuredMaxCacheSize = validatedMaxCacheSize;
    this.#maxCacheSize = Math.min(this.#globalBudgetBytes, validatedMaxCacheSize);
    void this.#updateSessionMetadata({ maxBytes: this.#maxCacheSize }).catch((error: unknown) => {
      log.debug("Failed to update maxBytes metadata:", error);
    });
  }

  public async setTopicFingerprint(topicFingerprint: string): Promise<void> {
    await this.#initPromise;
    this.#assertWritable("set the topic fingerprint");
    await this.#updateSessionMetadata({ topicFingerprint });
    this.#topicFingerprint = topicFingerprint;
  }

  public async getSessionMetadata(): Promise<CacheSessionMetadata | undefined> {
    if (this.#closed) {
      return undefined;
    }
    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readonly"));
    const result = await tx.store.get(this.#currentSessionId);
    await tx.done;
    return result;
  }

  public async touchSession(): Promise<boolean> {
    if (
      this.#closed ||
      this.#unavailable ||
      (this.#accessMode === "reader" ? !this.#readerLeaseCreated : !this.isWritable())
    ) {
      return false;
    }
    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readwrite"), {
      allowReaderMetadataWrite: this.#accessMode === "reader",
    });
    const store = tx.objectStore(SESSIONS_STORE);
    const existing = await store.get(this.#currentSessionId);
    if (existing == undefined) {
      await tx.done;
      return false;
    }
    if (
      this.#accessMode === "reader"
        ? !(existing.readers ?? []).includes(this.#ownerId)
        : existing.status !== "active"
    ) {
      await tx.done;
      return false;
    }
    await store.put({ ...existing, lastActiveAt: Date.now() });
    await tx.done;
    return true;
  }

  async #updateSessionMetadata(
    updates: Partial<Omit<CacheSessionMetadata, "sessionId" | "createdAt">>,
  ): Promise<void> {
    if (this.#closed) {
      return;
    }
    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readwrite"));
    const store = tx.objectStore(SESSIONS_STORE);
    const existing = await store.get(this.#currentSessionId);
    if (existing != undefined) {
      await store.put({
        ...existing,
        ...updates,
        lastActiveAt: updates.lastActiveAt ?? Date.now(),
      });
    }
    await tx.done;
  }

  public async append(
    events: readonly MessageEvent[],
    options: PersistentMessageCacheAppendOptions = {},
  ): Promise<void> {
    if (
      options.estimatedSizeBytes != undefined &&
      options.estimatedSizeBytes.length !== events.length
    ) {
      throw new Error("estimatedSizeBytes length must match events length");
    }

    const queuedMessages = events.map((event, index): QueuedMessage => {
      const sizeInBytes = validatedSize(event.sizeInBytes, "MessageEvent.sizeInBytes");
      const suppliedEstimate = options.estimatedSizeBytes?.[index];
      const estimatedCacheBytes =
        suppliedEstimate == undefined
          ? sizeInBytes
          : Math.max(sizeInBytes, validatedSize(suppliedEstimate, `estimatedSizeBytes[${index}]`));
      return { event, estimatedCacheBytes };
    });
    if (queuedMessages.length === 0) {
      return;
    }
    await this.#initPromise;
    this.#assertWritable("append messages");
    const oversizedMessage = queuedMessages.find(
      (queued) => queued.estimatedCacheBytes > this.#appendBatchMaxBytes,
    );
    if (oversizedMessage != undefined) {
      throw this.#recordWriteFailure(
        new Error(
          `A message's ${oversizedMessage.estimatedCacheBytes}-byte cache estimate exceeds the ${this.#appendBatchMaxBytes}-byte append transaction limit`,
        ),
        "queue oversized message",
      );
    }
    const addedEstimatedBytes = queuedMessages.reduce(
      (total, queued) => total + queued.estimatedCacheBytes,
      0,
    );
    this.#appendQueue.push(...queuedMessages);
    this.#appendQueueEstimatedBytes += addedEstimatedBytes;
    const overflowCount = this.#appendQueue.length - this.#maxQueuedMessages;
    if (overflowCount > 0 || this.#appendQueueEstimatedBytes > this.#maxQueuedBytes) {
      throw this.#recordWriteFailure(
        new Error(
          `IndexedDbMessageStore append queue exceeded its ${this.#maxQueuedMessages}-message or ${this.#maxQueuedBytes}-byte limit; refusing incomplete cache writes`,
        ),
        "queue messages",
      );
    }

    this.#scheduleFlush();
  }

  #scheduleFlush(): void {
    const flushImmediately =
      this.#appendQueue.length >= this.#appendBatchMaxSize ||
      this.#appendQueueEstimatedBytes >= this.#appendBatchMaxBytes;
    if (this.#appendFlushTimer != undefined) {
      if (!flushImmediately || this.#appendFlushInFlight != undefined) {
        return;
      }
      clearTimeout(this.#appendFlushTimer);
      this.#appendFlushTimer = undefined;
    }
    if (this.#appendFlushInFlight != undefined) {
      return;
    }
    this.#appendFlushTimer = setTimeout(
      () => {
        this.#appendFlushTimer = undefined;
        this.#appendFlushInFlight = this.#flushQueuedAppends();
        void this.#appendFlushInFlight.then(
          () => {
            this.#appendFlushInFlight = undefined;
            if (this.#appendQueue.length > 0 && !this.#closing && !this.#closed) {
              this.#scheduleFlush();
            }
          },
          (error: unknown) => {
            this.#recordWriteFailure(error, "flush queued messages");
            this.#appendFlushInFlight = undefined;
          },
        );
      },
      flushImmediately ? 0 : this.#appendBatchMaxDelayMs,
    );
  }

  public async flush(): Promise<void> {
    await this.#initPromise;
    if (this.#writeFailure != undefined) {
      throw this.#writeFailure;
    }
    if (this.#appendFlushTimer != undefined) {
      clearTimeout(this.#appendFlushTimer);
      this.#appendFlushTimer = undefined;
    }

    while (this.#appendQueue.length > 0 || this.#appendFlushInFlight != undefined) {
      if (this.#appendFlushInFlight != undefined) {
        try {
          await this.#appendFlushInFlight;
        } catch (error) {
          throw this.#recordWriteFailure(error, "flush queued messages");
        }
        continue;
      }
      this.#appendFlushInFlight = this.#flushQueuedAppends();
      try {
        await this.#appendFlushInFlight;
      } catch (error) {
        throw this.#recordWriteFailure(error, "flush queued messages");
      } finally {
        this.#appendFlushInFlight = undefined;
      }
    }
  }

  async #flushQueuedAppends(): Promise<void> {
    try {
      await this.#flushQueuedAppendsImpl();
    } catch (error) {
      throw this.#recordWriteFailure(error, "flush queued messages");
    }
  }

  async #flushQueuedAppendsImpl(): Promise<void> {
    let batchCount = 0;
    let batchEstimatedBytes = 0;
    for (const queued of this.#appendQueue) {
      if (batchCount >= this.#appendBatchMaxSize) {
        break;
      }
      if (
        batchCount > 0 &&
        batchEstimatedBytes + queued.estimatedCacheBytes > this.#appendBatchMaxBytes
      ) {
        break;
      }
      batchCount += 1;
      batchEstimatedBytes += queued.estimatedCacheBytes;
      if (batchEstimatedBytes >= this.#appendBatchMaxBytes) {
        break;
      }
    }
    const batch = this.#appendQueue.splice(0, batchCount);
    this.#appendQueueEstimatedBytes = Math.max(
      0,
      this.#appendQueueEstimatedBytes - batchEstimatedBytes,
    );
    if (batch.length === 0) {
      return;
    }

    if (this.#writeFailure != undefined) {
      throw this.#writeFailure;
    }
    if (this.#closed || this.#unavailable || this.#writesDisabled) {
      throw new Error("IndexedDbMessageStore became unavailable before queued messages flushed");
    }
    const latestTime = await this.#retryDuringSessionReset(
      async () => await this.#appendBatch(batch),
      "append messages",
    );

    if (!this.#closing) {
      await this.#maybePrune(latestTime);
      await this.#enforceGlobalBudget();
    }
    if (this.#onReplayableRangeChange != undefined && !this.#closing) {
      // Two index cursors per persisted batch, only for callers that need replay readiness.
      // Measure after pruning so a single retained timestamp never enables playback.
      const stats = await this.stats();
      this.#onReplayableRangeChange({
        hasRange:
          stats.count > 0 &&
          stats.earliest != undefined &&
          stats.latest != undefined &&
          isGreaterThan(stats.latest, stats.earliest),
      });
    }
  }

  async #appendBatch(batch: QueuedMessage[]): Promise<Time | undefined> {
    const db = await this.#dbPromise;

    const tx = this.#trackTransaction(
      db.transaction([STORE, CHUNK_META_STORE, SESSIONS_STORE], "readwrite"),
      {
        allowWhileClosing: true,
      },
    );
    let latestTime: Time | undefined;
    let approximateSizeBytesAdded = 0;
    let seq = 0;
    let committedMessageCount = this.#messageCount;
    let committedApproximateSizeBytes = this.#approximateSizeBytes;

    try {
      const sessionsStore = tx.objectStore(SESSIONS_STORE);
      const sessionId = this.#currentSessionId;
      const sessionData = await sessionsStore.get(sessionId);
      if (sessionData?.status !== "active") {
        await tx.done;
        throw new Error("IndexedDbMessageStore session is no longer active");
      }
      if (sessionData.cleanupToken != undefined) {
        await tx.done;
        throw new SessionResetInProgressError("IndexedDbMessageStore session is being cleared");
      }
      // The session row is the allocation authority. Readwrite transactions are serialized across
      // tabs so two writers reopening the same session cannot overwrite equal-timestamp keys.
      seq =
        Number.isSafeInteger(sessionData.nextSeq) && sessionData.nextSeq >= 0
          ? sessionData.nextSeq
          : 0;

      const storedMessages: StoredChunkMessage[] = new Array(batch.length);
      let isSorted = true;
      let prevSec = Number.MIN_SAFE_INTEGER;
      let prevNsec = Number.MIN_SAFE_INTEGER;
      for (let i = 0; i < batch.length; i++) {
        const { event: ev, estimatedCacheBytes } = batch[i]!;
        const { sec, nsec } = ev.receiveTime;
        if (i > 0 && compareSecNsec(sec, nsec, prevSec, prevNsec) < 0) {
          isSorted = false;
        }
        prevSec = sec;
        prevNsec = nsec;
        latestTime =
          latestTime == undefined || isGreaterThan(ev.receiveTime, latestTime)
            ? ev.receiveTime
            : latestTime;
        approximateSizeBytesAdded += estimatedCacheBytes;
        storedMessages[i] = sanitizeChunkMessage(seq++, ev, estimatedCacheBytes);
      }

      if (!isSorted) {
        storedMessages.sort((a, b) =>
          compareTimeSeq(
            a.receiveTime.sec,
            a.receiveTime.nsec,
            a.seq,
            b.receiveTime.sec,
            b.receiveTime.nsec,
            b.seq,
          ),
        );
      }

      await insertOrderedMessages(
        tx.objectStore(STORE),
        tx.objectStore(CHUNK_META_STORE),
        sessionId,
        storedMessages,
      );

      committedMessageCount = Math.max(0, (sessionData.messageCount ?? 0) + batch.length);
      committedApproximateSizeBytes = Math.max(
        0,
        normalizedStoredSize(sessionData.approximateSizeBytes) + approximateSizeBytesAdded,
      );
      await sessionsStore.put({
        ...sessionData,
        lastActiveAt: Date.now(),
        nextSeq: seq,
        messageCount: committedMessageCount,
        approximateSizeBytes: committedApproximateSizeBytes,
      });
      await tx.done;
    } catch (error) {
      if (this.#activeTransactions.has(tx)) {
        try {
          tx.abort();
        } catch {
          // An IndexedDB request may already have aborted the transaction.
        }
      }
      await tx.done.catch(() => undefined);
      throw error;
    }

    this.#messageCount = committedMessageCount;
    this.#approximateSizeBytes = committedApproximateSizeBytes;
    this.#bytesSinceGlobalBudgetCheck += approximateSizeBytesAdded;

    return latestTime;
  }

  async #maybePrune(latestTime: Time | undefined): Promise<void> {
    if (latestTime == undefined || this.#closing || this.#closed || this.#unavailable) {
      return;
    }

    const now = Date.now();
    const shouldPrune =
      this.#lastPruneTime == undefined || now - this.#lastPruneTime >= this.#pruneIntervalMs;
    if (!shouldPrune) {
      return;
    }

    try {
      let totalPrunedCount = 0;

      const retentionWindowMsTime = fromMillis(this.#retentionWindowMs);
      const cutoff = subtract(latestTime, retentionWindowMsTime);
      const timePruneResult = await this.#pruneBeforeTime(this.#currentSessionId, cutoff, {
        maxBatches: FOREGROUND_PRUNE_MAX_BATCHES,
      });
      totalPrunedCount += timePruneResult.count;

      const approximateAfterTimePrune = this.#approximateSizeBytes;
      if (approximateAfterTimePrune > this.#maxCacheSize) {
        const sizePruneResult = await this.#pruneOldestUntilSize(
          this.#currentSessionId,
          this.#sessionPruneTargetSize(),
          { maxBatches: FOREGROUND_PRUNE_MAX_BATCHES },
        );
        totalPrunedCount += sizePruneResult.count;
      }

      const needsMorePruning =
        timePruneResult.hasMore || this.#approximateSizeBytes > this.#maxCacheSize;
      this.#lastPruneTime = needsMorePruning ? undefined : now;

      if (totalPrunedCount > 0) {
        await this.#deleteLoadedRangesAfterPrune();
        log.debug(
          `Pruned ${totalPrunedCount} messages, approximate session size: ${Math.round(
            this.#approximateSizeBytes / 1024 / 1024,
          )}MB (limit: ${Math.round(this.#maxCacheSize / 1024 / 1024)}MB)`,
        );
      }
      if (needsMorePruning) {
        scheduleMessageCacheJanitor(this.#kind, this.#metricSink);
      }
    } catch (error) {
      await this.#failAfterPruneError(error);
    }
  }

  async #enforceGlobalBudget(): Promise<void> {
    const now = Date.now();
    if (
      this.#bytesSinceGlobalBudgetCheck < GLOBAL_BUDGET_CHECK_BYTES &&
      this.#lastGlobalBudgetCheck != undefined &&
      now - this.#lastGlobalBudgetCheck < GLOBAL_BUDGET_CHECK_INTERVAL_MS
    ) {
      return;
    }

    const existing = this.#budgetEnforcementPromise;
    if (existing != undefined) {
      return;
    }
    const enforcement = this.#enforceGlobalBudgetWithLock();
    this.#budgetEnforcementPromise = enforcement;
    try {
      await enforcement;
    } finally {
      if (this.#budgetEnforcementPromise === enforcement) {
        this.#budgetEnforcementPromise = undefined;
      }
    }
  }

  async #enforceGlobalBudgetWithLock(): Promise<void> {
    const result = await runWithCacheMaintenanceLock(async () => {
      await this.#runMaintenanceOperationWithDeadline("global budget enforcement", async () => {
        await this.#enforceGlobalBudgetImpl();
      });
    });
    if (!result.acquired) {
      this.#reportMetric("maintenance", { status: "lock-busy" });
      scheduleMessageCacheJanitor(this.#kind, this.#metricSink, 1_000);
    }
  }

  async #enforceGlobalBudgetImpl({ force = false }: { force?: boolean } = {}): Promise<void> {
    if (this.#shouldAbortMaintenance()) {
      return;
    }
    const now = Date.now();
    if (
      !force &&
      this.#bytesSinceGlobalBudgetCheck < GLOBAL_BUDGET_CHECK_BYTES &&
      this.#lastGlobalBudgetCheck != undefined &&
      now - this.#lastGlobalBudgetCheck < GLOBAL_BUDGET_CHECK_INTERVAL_MS
    ) {
      return;
    }

    this.#lastGlobalBudgetCheck = now;
    this.#bytesSinceGlobalBudgetCheck = 0;
    await this.#configureStorageBudget({
      estimateTimeoutMs: STORAGE_ESTIMATE_TIMEOUT_MS,
    });
    if (this.#shouldAbortMaintenance()) {
      return;
    }

    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readonly"));
    const sessions = await tx.store.index("byKind").getAll(this.#kind);
    await tx.done;

    let totalBytes = sessions.reduce(
      (total, session) => total + normalizedStoredSize(session.approximateSizeBytes),
      0,
    );
    log.debug("IndexedDbMessageStore global budget state", {
      dbName: this.#dbName,
      kind: this.#kind,
      sessionCount: sessions.length,
      totalBytes,
      sessionMaxCacheSize: this.#maxCacheSize,
      globalBudgetBytes: this.#globalBudgetBytes,
      writesDisabled: this.#writesDisabled,
    });
    this.#reportMetric("budget", {
      sessionCount: sessions.length,
      totalBytes,
      maxCacheSize: this.#globalBudgetBytes,
      writesDisabled: this.#writesDisabled,
    });
    let targetBytes = this.#globalBudgetBytes * GLOBAL_BUDGET_LOW_WATERMARK;
    if (
      this.#writesDisabled &&
      this.#originUsageBytes != undefined &&
      this.#originQuotaBytes != undefined
    ) {
      const bytesToLowWatermark = Math.max(
        0,
        this.#originUsageBytes - this.#originQuotaBytes * STORAGE_PRESSURE_LOW_WATERMARK,
      );
      // Under origin pressure, ordinary cache-budget headroom is not enough: reclaim enough
      // disposable cache bytes to move the origin toward the 70% recovery watermark.
      targetBytes = Math.min(targetBytes, Math.max(0, totalBytes - bytesToLowWatermark));
    }
    const staleCutoff =
      now - (this.#kind === "playback-spill" ? PLAYBACK_SPILL_PRESSURE_STALE_MS : THREE_DAYS_MS);
    const reclaimable = sessions
      .filter(
        (session) =>
          session.sessionId !== this.#currentSessionId &&
          !this.#hasFreshReaderLease(session, staleCutoff) &&
          (session.status !== "active" || session.lastActiveAt <= staleCutoff),
      )
      .sort((left, right) => left.lastActiveAt - right.lastActiveAt);

    const requiresReclaim = totalBytes > this.#globalBudgetBytes || this.#writesDisabled;
    if (!requiresReclaim) {
      return;
    }

    for (const session of reclaimable) {
      if (this.#shouldAbortMaintenance()) {
        return;
      }
      try {
        const cleaned = await this.#cleanupSessionData(
          session.sessionId,
          { kind: this.#kind, cutoffTime: staleCutoff },
          { abortWhenClosing: true },
        );
        if (cleaned) {
          totalBytes = Math.max(0, totalBytes - normalizedStoredSize(session.approximateSizeBytes));
        }
      } catch (error) {
        log.warn("Failed to reclaim an IndexedDbMessageStore session", {
          dbName: this.#dbName,
          sessionId: session.sessionId,
          error,
        });
      }
      if (totalBytes <= targetBytes) {
        break;
      }
    }

    if (this.#shouldAbortMaintenance() || totalBytes <= targetBytes) {
      return;
    }

    // Cleanup and appends from another connection may have changed the snapshot. Re-read before
    // pruning the current session so stale totals cannot over-reclaim or overwrite its metadata.
    const refreshedTx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readonly"));
    const refreshedSessions = await refreshedTx.store.index("byKind").getAll(this.#kind);
    await refreshedTx.done;
    totalBytes = refreshedSessions.reduce(
      (total, session) => total + normalizedStoredSize(session.approximateSizeBytes),
      0,
    );
    const currentSession = refreshedSessions.find(
      (session) => session.sessionId === this.#currentSessionId,
    );
    if (totalBytes <= targetBytes) {
      return;
    }
    if (currentSession == undefined) {
      if (totalBytes > this.#globalBudgetBytes) {
        this.#writesDisabled = true;
        log.warn(
          "Disabling IndexedDbMessageStore writes because non-reclaimable sessions exceed budget",
          {
            dbName: this.#dbName,
            totalBytes,
            maxCacheSize: this.#globalBudgetBytes,
          },
        );
      }
      return;
    }
    this.#messageCount = currentSession.messageCount ?? this.#messageCount;
    this.#approximateSizeBytes = normalizedStoredSize(currentSession.approximateSizeBytes);
    const otherSessionBytes = Math.max(0, totalBytes - this.#approximateSizeBytes);
    const currentTargetSize = Math.min(
      this.#maxCacheSize * 0.9,
      Math.max(0, targetBytes - otherSessionBytes),
    );
    const pruned = await this.#pruneOldestUntilSize(
      this.#currentSessionId,
      currentTargetSize,
    ).catch(async (error: unknown) => await this.#failAfterPruneError(error));
    if (pruned.count > 0) {
      await this.#deleteLoadedRangesAfterPrune();
    }

    const finalTx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readonly"));
    const finalSessions = await finalTx.store.index("byKind").getAll(this.#kind);
    await finalTx.done;
    const finalTotalBytes = finalSessions.reduce(
      (total, session) => total + normalizedStoredSize(session.approximateSizeBytes),
      0,
    );
    if (finalTotalBytes > this.#globalBudgetBytes) {
      this.#writesDisabled = true;
      log.warn(
        "Disabling IndexedDbMessageStore writes because non-reclaimable sessions exceed budget",
        {
          dbName: this.#dbName,
          totalBytes: finalTotalBytes,
          maxCacheSize: this.#globalBudgetBytes,
        },
      );
    }
  }

  #shouldAbortMaintenance(): boolean {
    return this.#closing || this.#closed || this.#unavailable;
  }

  async #pruneBeforeTime(
    sessionId: string,
    cutoff: Time,
    options: { maxBatches?: number } = {},
  ): Promise<{ count: number; hasMore: boolean }> {
    let totalCount = 0;
    let completedBatches = 0;
    let hasMore = false;

    while (!this.#closing && completedBatches < (options.maxBatches ?? Number.POSITIVE_INFINITY)) {
      const db = await this.#dbPromise;
      const tx = this.#trackTransaction(
        db.transaction([STORE, CHUNK_META_STORE, SESSIONS_STORE], "readwrite"),
      );
      const messageStore = tx.objectStore(STORE);
      const chunkMetaStore = tx.objectStore(CHUNK_META_STORE);
      const sessionsStore = tx.objectStore(SESSIONS_STORE);
      const session = await sessionsStore.get(sessionId);
      if (session == undefined) {
        await tx.done;
        break;
      }

      const candidateRange = IDBKeyRange.bound(
        [sessionId, Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER],
        [sessionId, cutoff.sec, cutoff.nsec, Number.MAX_SAFE_INTEGER],
      );
      const rawMetas = await chunkMetaStore.getAll(candidateRange, CLEANUP_BATCH_MAX_CHUNKS + 1);
      hasMore = rawMetas.length > CLEANUP_BATCH_MAX_CHUNKS;
      const metas = hasMore ? rawMetas.slice(0, CLEANUP_BATCH_MAX_CHUNKS) : rawMetas;

      const fullDeleteRuns: { start: ChunkKey; end: ChunkKey }[] = [];
      const straddlingMetas: StoredChunkMeta[] = [];
      let batchDeletedCount = 0;
      let batchDeletedBytes = 0;
      let currentRunStart: ChunkKey | undefined;
      let currentRunEnd: ChunkKey | undefined;

      for (const meta of metas) {
        const key = chunkKeyOf(meta);
        if (compareSecNsec(meta.maxSec, meta.maxNsec, cutoff.sec, cutoff.nsec) <= 0) {
          currentRunStart ??= key;
          currentRunEnd = key;
          batchDeletedCount += meta.count;
          batchDeletedBytes += meta.estimatedBytes;
        } else {
          if (currentRunStart != undefined && currentRunEnd != undefined) {
            fullDeleteRuns.push({ start: currentRunStart, end: currentRunEnd });
            currentRunStart = undefined;
            currentRunEnd = undefined;
          }
          straddlingMetas.push(meta);
        }
      }
      if (currentRunStart != undefined && currentRunEnd != undefined) {
        fullDeleteRuns.push({ start: currentRunStart, end: currentRunEnd });
      }

      const straddlingChunks =
        straddlingMetas.length > 0
          ? await Promise.all(
              straddlingMetas.map(async (meta) => await messageStore.get(chunkKeyOf(meta))),
            )
          : [];

      const writeOps: Promise<unknown>[] = [];
      for (const run of fullDeleteRuns) {
        const deleteRange = IDBKeyRange.bound(run.start, run.end);
        writeOps.push(messageStore.delete(deleteRange));
        writeOps.push(chunkMetaStore.delete(deleteRange));
      }

      for (let i = 0; i < straddlingMetas.length; i++) {
        const meta = straddlingMetas[i]!;
        const chunk = straddlingChunks[i];
        const oldKey = chunkKeyOf(meta);
        if (chunk == undefined) {
          writeOps.push(chunkMetaStore.delete(oldKey));
          continue;
        }
        let firstKeptIndex = 0;
        let removedBytes = 0;
        while (
          firstKeptIndex < chunk.messages.length &&
          compareTime(chunk.messages[firstKeptIndex]!.receiveTime, cutoff) <= 0
        ) {
          removedBytes += storedEventSize(chunk.messages[firstKeptIndex]!);
          firstKeptIndex++;
        }
        if (firstKeptIndex === 0) {
          continue;
        }
        batchDeletedCount += firstKeptIndex;
        batchDeletedBytes += removedBytes;
        writeOps.push(messageStore.delete(oldKey));
        writeOps.push(chunkMetaStore.delete(oldKey));
        if (firstKeptIndex < chunk.messages.length) {
          const remaining = chunk.messages.slice(firstKeptIndex);
          const rebuilt = buildChunkPair(sessionId, remaining);
          writeOps.push(messageStore.put(rebuilt.chunk));
          writeOps.push(chunkMetaStore.put(rebuilt.meta));
        }
      }

      const nextMessageCount = Math.max(0, (session.messageCount ?? 0) - batchDeletedCount);
      const nextApproximateSizeBytes = Math.max(
        0,
        normalizedStoredSize(session.approximateSizeBytes) - batchDeletedBytes,
      );
      const nextContentRevision =
        normalizedContentRevision(session.contentRevision) + (batchDeletedCount > 0 ? 1 : 0);
      if (batchDeletedCount > 0) {
        writeOps.push(
          sessionsStore.put({
            ...session,
            messageCount: nextMessageCount,
            approximateSizeBytes: nextApproximateSizeBytes,
            contentRevision: nextContentRevision,
          }),
        );
      }
      await Promise.all(writeOps);
      await tx.done;

      totalCount += batchDeletedCount;
      completedBatches++;
      if (sessionId === this.#currentSessionId) {
        this.#messageCount = nextMessageCount;
        this.#approximateSizeBytes = nextApproximateSizeBytes;
        this.#contentRevision = Math.max(this.#contentRevision, nextContentRevision);
      }
      if (!hasMore || batchDeletedCount === 0) {
        hasMore = false;
        break;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }

    return { count: totalCount, hasMore };
  }

  async #pruneOldestUntilSize(
    sessionId: string,
    targetSize: number,
    options: { maxBatches?: number } = {},
  ): Promise<{ count: number; bytes: number }> {
    let totalDeletedCount = 0;
    let totalDeletedBytes = 0;
    let completedBatches = 0;

    while (!this.#closing && completedBatches < (options.maxBatches ?? Number.POSITIVE_INFINITY)) {
      const db = await this.#dbPromise;
      const tx = this.#trackTransaction(
        db.transaction([STORE, CHUNK_META_STORE, SESSIONS_STORE], "readwrite"),
      );
      const messageStore = tx.objectStore(STORE);
      const chunkMetaStore = tx.objectStore(CHUNK_META_STORE);
      const sessionsStore = tx.objectStore(SESSIONS_STORE);
      const session = await sessionsStore.get(sessionId);
      if (session == undefined) {
        await tx.done;
        break;
      }
      const currentApproximateSize = normalizedStoredSize(session.approximateSizeBytes);
      if (currentApproximateSize <= targetSize) {
        await tx.done;
        if (sessionId === this.#currentSessionId) {
          this.#messageCount = session.messageCount ?? 0;
          this.#approximateSizeBytes = currentApproximateSize;
        }
        break;
      }

      const metas = await chunkMetaStore.getAll(
        sessionChunkRange(sessionId),
        CLEANUP_BATCH_MAX_CHUNKS,
      );
      const bytesToDelete = Math.max(0, currentApproximateSize - targetSize);
      const fullDeleteMetas: StoredChunkMeta[] = [];
      let partialMeta: StoredChunkMeta | undefined;
      let batchDeletedCount = 0;
      let batchDeletedBytes = 0;

      for (const meta of metas) {
        if (batchDeletedBytes >= bytesToDelete) {
          break;
        }
        if (
          targetSize === 0 ||
          meta.count <= 1 ||
          batchDeletedBytes + meta.estimatedBytes <= bytesToDelete
        ) {
          fullDeleteMetas.push(meta);
          batchDeletedCount += meta.count;
          batchDeletedBytes += meta.estimatedBytes;
        } else {
          partialMeta = meta;
          break;
        }
      }

      const writeOps: Promise<unknown>[] = [];
      if (fullDeleteMetas.length > 0) {
        const deleteRange = IDBKeyRange.bound(
          chunkKeyOf(fullDeleteMetas[0]!),
          chunkKeyOf(fullDeleteMetas[fullDeleteMetas.length - 1]!),
        );
        writeOps.push(messageStore.delete(deleteRange));
        writeOps.push(chunkMetaStore.delete(deleteRange));
      }

      if (partialMeta != undefined) {
        const oldKey = chunkKeyOf(partialMeta);
        const chunk = await messageStore.get(oldKey);
        writeOps.push(messageStore.delete(oldKey));
        writeOps.push(chunkMetaStore.delete(oldKey));
        if (chunk != undefined) {
          let dropIdx = 0;
          while (dropIdx < chunk.messages.length && batchDeletedBytes < bytesToDelete) {
            batchDeletedBytes += storedEventSize(chunk.messages[dropIdx]!);
            batchDeletedCount++;
            dropIdx++;
          }
          if (dropIdx < chunk.messages.length) {
            const rebuilt = buildChunkPair(sessionId, chunk.messages.slice(dropIdx));
            writeOps.push(messageStore.put(rebuilt.chunk));
            writeOps.push(chunkMetaStore.put(rebuilt.meta));
          }
        }
      }

      const nextMessageCount =
        metas.length === 0 ? 0 : Math.max(0, (session.messageCount ?? 0) - batchDeletedCount);
      const nextApproximateSizeBytes =
        metas.length === 0 ? 0 : Math.max(0, currentApproximateSize - batchDeletedBytes);
      const nextContentRevision =
        normalizedContentRevision(session.contentRevision) + (batchDeletedCount > 0 ? 1 : 0);
      if (batchDeletedCount > 0 || currentApproximateSize > 0 || (session.messageCount ?? 0) > 0) {
        writeOps.push(
          sessionsStore.put({
            ...session,
            messageCount: nextMessageCount,
            approximateSizeBytes: nextApproximateSizeBytes,
            contentRevision: nextContentRevision,
          }),
        );
      }

      await Promise.all(writeOps);
      await tx.done;

      if (sessionId === this.#currentSessionId) {
        this.#messageCount = nextMessageCount;
        this.#approximateSizeBytes = nextApproximateSizeBytes;
        this.#contentRevision = Math.max(this.#contentRevision, nextContentRevision);
      }

      if (batchDeletedCount === 0) {
        break;
      }

      totalDeletedCount += batchDeletedCount;
      totalDeletedBytes += batchDeletedBytes;
      completedBatches++;
      if (nextApproximateSizeBytes <= targetSize) {
        break;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }

    return { count: totalDeletedCount, bytes: totalDeletedBytes };
  }

  async #deleteLoadedRangesAfterPrune(): Promise<void> {
    if (this.#kind === "playback-spill") {
      await this.deleteLoadedRanges();
    }
  }

  public async getMessages(params: {
    start: Time;
    end: Time;
    topics?: readonly string[];
    limit?: number;
  }): Promise<readonly MessageEvent[]> {
    return (await this.#getMessagesImpl(params)) ?? [];
  }

  /** Reads a range only when its persisted estimate fits the caller's hydration budget. */
  public async getMessagesWithinSize(params: {
    start: Time;
    end: Time;
    topics?: readonly string[];
    maxEstimatedBytes: number;
  }): Promise<readonly MessageEvent[] | undefined> {
    const maxEstimatedBytes = validatedSize(params.maxEstimatedBytes, "maxEstimatedBytes");
    return await this.#getMessagesImpl(params, maxEstimatedBytes, {
      requireActiveSession: true,
    });
  }

  /**
   * Reads a bounded page directly from the primary message key. The cursor includes the append
   * sequence so pagination remains lossless when many messages share the same receive timestamp.
   */
  public async getMessagesPage(params: {
    start: Time;
    end: Time;
    topics?: readonly string[];
    maxEstimatedBytes: number;
    after?: MessagePageCursor;
  }): Promise<MessagePage | undefined> {
    const maxEstimatedBytes = validatedSize(params.maxEstimatedBytes, "maxEstimatedBytes");
    if (
      params.after != undefined &&
      (!Number.isSafeInteger(params.after.seq) || params.after.seq < 0)
    ) {
      throw new Error("after.seq must be a non-negative safe integer");
    }
    if (this.#closed) {
      log.debug("Skipping getMessagesPage - store has been closed");
      return { messages: [], complete: true };
    }

    const sessionId = this.#currentSessionId;
    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(
      db.transaction([STORE, CHUNK_META_STORE, SESSIONS_STORE], "readonly"),
    );
    const session = await tx.objectStore(SESSIONS_STORE).get(sessionId);
    this.#assertReplaySnapshot(session);
    if (session?.status !== "active") {
      await tx.done;
      return undefined;
    }
    if (compareTime(params.start, params.end) > 0) {
      await tx.done;
      return { messages: [], complete: true };
    }

    const { after, start, end } = params;
    const useAfter = after != undefined && compareTime(after.receiveTime, start) >= 0;
    const lowerTime = useAfter ? after.receiveTime : start;
    if (compareTime(lowerTime, end) > 0) {
      await tx.done;
      return { messages: [], complete: true };
    }
    const range = await chunkRange(
      tx,
      [sessionId, lowerTime.sec, lowerTime.nsec, useAfter ? after.seq : -1],
      [sessionId, end.sec, end.nsec, Number.MAX_SAFE_INTEGER],
    );
    const topicSet = params.topics ? new Set(params.topics) : undefined;
    const messages: MessageEvent[] = [];
    let estimatedBytes = 0;
    let scannedRecords = 0;
    let nextCursor: MessagePageCursor | undefined;
    let complete = true;
    // Keep at most one extra chunk resident, even for disordered input or a tiny page.
    scan: for await (const cursor of tx.objectStore(CHUNK_META_STORE).iterate(range)) {
      const meta = cursor.value;
      if (
        topicSet &&
        !meta.topics.some((topic) => topicSet.has(topic)) &&
        compareSecNsec(meta.minSec, meta.minNsec, lowerTime.sec, lowerTime.nsec) > 0 &&
        compareSecNsec(meta.maxSec, meta.maxNsec, end.sec, end.nsec) <= 0 &&
        scannedRecords + meta.count < MESSAGE_READ_PAGE_MAX_SCANNED_RECORDS
      ) {
        scannedRecords += meta.count;
        nextCursor = { receiveTime: { sec: meta.maxSec, nsec: meta.maxNsec }, seq: meta.lastSeq };
        continue;
      }
      const chunk = await tx.objectStore(STORE).get(cursor.primaryKey);
      for (const value of chunk?.messages ?? []) {
        const cmp = compareTime(value.receiveTime, lowerTime);
        if (cmp < 0 || (cmp === 0 && useAfter && value.seq <= after.seq)) {
          continue;
        }
        if (compareTime(value.receiveTime, end) > 0) {
          break scan;
        }
        if (!topicSet || topicSet.has(value.topic)) {
          const bytes = storedEventSize(value);
          if (messages.length > 0 && estimatedBytes + bytes > maxEstimatedBytes) {
            complete = false;
            break scan;
          }
          messages.push(restoreEvent(value));
          estimatedBytes += bytes;
        }
        nextCursor = { receiveTime: value.receiveTime, seq: value.seq };
        if (++scannedRecords >= MESSAGE_READ_PAGE_MAX_SCANNED_RECORDS) {
          complete = false;
          break scan;
        }
      }
    }
    await tx.done;

    if (!complete && nextCursor == undefined) {
      throw new Error("IndexedDbMessageStore pagination failed to advance");
    }
    return {
      messages,
      ...(complete ? {} : { nextCursor }),
      complete,
    };
  }

  async #getMessagesImpl(
    params: {
      start: Time;
      end: Time;
      topics?: readonly string[];
      limit?: number;
    },
    maxEstimatedBytes?: number,
    options: { requireActiveSession?: boolean } = {},
  ): Promise<readonly MessageEvent[] | undefined> {
    if (this.#closed) {
      log.debug("Skipping getMessages - store has been closed");
      return [];
    }

    const { start, end, topics, limit } = params;
    const sessionId = this.#currentSessionId;
    const db = await this.#dbPromise;

    const tx = this.#trackTransaction(
      db.transaction([STORE, CHUNK_META_STORE, SESSIONS_STORE], "readonly"),
    );
    if (options.requireActiveSession === true || this.#accessMode === "reader") {
      const session = await tx.objectStore(SESSIONS_STORE).get(sessionId);
      this.#assertReplaySnapshot(session);
      if (options.requireActiveSession === true && session?.status !== "active") {
        await tx.done;
        return undefined;
      }
    }
    if (compareTime(start, end) > 0 || (limit != undefined && limit <= 0)) {
      await tx.done;
      return [];
    }

    const range = await chunkRange(
      tx,
      [sessionId, start.sec, start.nsec, -1],
      [sessionId, end.sec, end.nsec, Number.MAX_SAFE_INTEGER],
    );
    const messageStore = tx.objectStore(STORE);
    const topicSet = topics ? new Set(topics) : undefined;
    const out: MessageEvent[] = [];
    let estimatedBytes = 0;
    let consumeStatus: "continue" | "limit" | "size-exceeded" = "continue";

    const consumeMessages = (
      chunkMessages: readonly StoredChunkMessage[],
    ): "continue" | "limit" | "size-exceeded" => {
      for (const value of chunkMessages) {
        if (compareTime(value.receiveTime, start) < 0) {
          continue;
        }
        if (compareTime(value.receiveTime, end) > 0) {
          break;
        }
        if (topicSet != undefined && !topicSet.has(value.topic)) {
          continue;
        }
        estimatedBytes += storedEventSize(value);
        if (maxEstimatedBytes != undefined && estimatedBytes > maxEstimatedBytes) {
          return "size-exceeded";
        }
        out.push(restoreEvent(value));
        if (limit != undefined && out.length >= limit) {
          return "limit";
        }
      }
      return "continue";
    };

    const metadata = tx.objectStore(CHUNK_META_STORE);
    if (limit == undefined && maxEstimatedBytes == undefined) {
      if (topicSet == undefined) {
        for (const chunk of await messageStore.getAll(range)) {
          consumeMessages(chunk.messages);
        }
      } else {
        const matching = (await metadata.getAll(range)).filter((meta) =>
          meta.topics.some((topic) => topicSet.has(topic)),
        );
        for (let i = 0; i < matching.length; i += READ_BATCH_MAX_CHUNKS) {
          const chunks = await Promise.all(
            matching
              .slice(i, i + READ_BATCH_MAX_CHUNKS)
              .map(async (meta) => await messageStore.get(chunkKeyOf(meta))),
          );
          for (const chunk of chunks) {
            if (chunk) {
              consumeMessages(chunk.messages);
            }
          }
        }
      }
    } else {
      for await (const cursor of metadata.iterate(range)) {
        const meta = cursor.value;
        if (topicSet && !meta.topics.some((topic) => topicSet.has(topic))) {
          continue;
        }
        if (
          maxEstimatedBytes != undefined &&
          estimatedBytes + meta.estimatedBytes > maxEstimatedBytes &&
          (topicSet == undefined || meta.topics.every((topic) => topicSet.has(topic))) &&
          compareSecNsec(meta.minSec, meta.minNsec, start.sec, start.nsec) >= 0 &&
          compareSecNsec(meta.maxSec, meta.maxNsec, end.sec, end.nsec) <= 0
        ) {
          consumeStatus = "size-exceeded";
          break;
        }
        const chunk = await messageStore.get(cursor.primaryKey);
        if (chunk) {
          consumeStatus = consumeMessages(chunk.messages);
          if (consumeStatus !== "continue") {
            break;
          }
        }
      }
    }
    await tx.done;
    return consumeStatus === "size-exceeded" ? undefined : out;
  }

  public async deleteMessages(params: {
    start: Time;
    end: Time;
    topics?: readonly string[];
  }): Promise<void> {
    if (this.#closed) {
      log.debug("Skipping deleteMessages - store has been closed");
      return;
    }

    const { start, end, topics } = params;
    if (compareTime(start, end) > 0) {
      return;
    }
    const sessionId = this.#currentSessionId;
    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(
      db.transaction([STORE, CHUNK_META_STORE, SESSIONS_STORE], "readwrite"),
    );
    const messageStore = tx.objectStore(STORE);
    const chunkMetaStore = tx.objectStore(CHUNK_META_STORE);
    const range = await chunkRange(
      tx,
      [sessionId, start.sec, start.nsec, -1],
      [sessionId, end.sec, end.nsec, Number.MAX_SAFE_INTEGER],
    );
    const overlappingMetas = await chunkMetaStore.getAll(range);

    const topicSet = topics ? new Set(topics) : undefined;
    const fullDeleteRuns: { start: ChunkKey; end: ChunkKey }[] = [];
    const partialMetas: StoredChunkMeta[] = [];
    let deletedCount = 0;
    let deletedBytes = 0;
    let currentRunStart: ChunkKey | undefined;
    let currentRunEnd: ChunkKey | undefined;

    for (const meta of overlappingMetas) {
      const fullyInsideRange =
        topicSet == undefined &&
        compareSecNsec(meta.minSec, meta.minNsec, start.sec, start.nsec) >= 0 &&
        compareSecNsec(meta.maxSec, meta.maxNsec, end.sec, end.nsec) <= 0;
      if (fullyInsideRange) {
        const key = chunkKeyOf(meta);
        currentRunStart ??= key;
        currentRunEnd = key;
        deletedCount += meta.count;
        deletedBytes += meta.estimatedBytes;
      } else {
        if (currentRunStart != undefined && currentRunEnd != undefined) {
          fullDeleteRuns.push({ start: currentRunStart, end: currentRunEnd });
          currentRunStart = undefined;
          currentRunEnd = undefined;
        }
        if (topicSet == undefined || meta.topics.some((topic) => topicSet.has(topic))) {
          partialMetas.push(meta);
        }
      }
    }
    if (currentRunStart != undefined && currentRunEnd != undefined) {
      fullDeleteRuns.push({ start: currentRunStart, end: currentRunEnd });
    }

    const partialChunks =
      partialMetas.length > 0
        ? await Promise.all(
            partialMetas.map(async (meta) => await messageStore.get(chunkKeyOf(meta))),
          )
        : [];

    const writeOps: Promise<unknown>[] = [];
    for (const run of fullDeleteRuns) {
      const deleteRange = IDBKeyRange.bound(run.start, run.end);
      writeOps.push(messageStore.delete(deleteRange));
      writeOps.push(chunkMetaStore.delete(deleteRange));
    }

    for (let i = 0; i < partialMetas.length; i++) {
      const meta = partialMetas[i]!;
      const chunk = partialChunks[i];
      const oldKey = chunkKeyOf(meta);
      if (chunk == undefined) {
        continue;
      }
      const remaining: StoredChunkMessage[] = [];
      let removedInChunk = 0;
      let removedBytesInChunk = 0;
      for (const msg of chunk.messages) {
        const inTimeRange =
          compareTime(msg.receiveTime, start) >= 0 && compareTime(msg.receiveTime, end) <= 0;
        const matchesTopic = topicSet == undefined || topicSet.has(msg.topic);
        if (inTimeRange && matchesTopic) {
          removedInChunk++;
          removedBytesInChunk += storedEventSize(msg);
        } else {
          remaining.push(msg);
        }
      }
      if (removedInChunk === 0) {
        continue;
      }
      deletedCount += removedInChunk;
      deletedBytes += removedBytesInChunk;
      writeOps.push(messageStore.delete(oldKey));
      writeOps.push(chunkMetaStore.delete(oldKey));
      if (remaining.length > 0) {
        const rebuilt = buildChunkPair(sessionId, remaining);
        writeOps.push(messageStore.put(rebuilt.chunk));
        writeOps.push(chunkMetaStore.put(rebuilt.meta));
      }
    }

    const sessionsStore = tx.objectStore(SESSIONS_STORE);
    const sessionData = await sessionsStore.get(sessionId);
    if (sessionData != undefined && deletedCount > 0) {
      const messageCount = Math.max(0, (sessionData.messageCount ?? 0) - deletedCount);
      const approximateSizeBytes = Math.max(
        0,
        normalizedStoredSize(sessionData.approximateSizeBytes) - deletedBytes,
      );
      const contentRevision = normalizedContentRevision(sessionData.contentRevision) + 1;
      writeOps.push(
        sessionsStore.put({
          ...sessionData,
          lastActiveAt: Date.now(),
          messageCount,
          approximateSizeBytes,
          contentRevision,
        }),
      );
      this.#messageCount = messageCount;
      this.#approximateSizeBytes = approximateSizeBytes;
      this.#contentRevision = Math.max(this.#contentRevision, contentRevision);
    }

    await Promise.all(writeOps);
    await tx.done;
    if (deletedCount > 0) {
      await this.#deleteLoadedRangesAfterPrune();
    }
  }

  public async getBackfillMessages(params: {
    time: Time;
    topics: readonly string[];
    start?: Time;
  }): Promise<readonly MessageEvent[]> {
    if (this.#closed) {
      log.debug("Skipping getBackfillMessages - store has been closed");
      return [];
    }

    const { time, topics, start } = params;
    const sessionId = this.#currentSessionId;
    const db = await this.#dbPromise;

    const tx = this.#trackTransaction(
      db.transaction([STORE, CHUNK_META_STORE, SESSIONS_STORE], "readonly"),
    );
    if (this.#accessMode === "reader") {
      this.#assertReplaySnapshot(await tx.objectStore(SESSIONS_STORE).get(this.#currentSessionId));
    }
    if (topics.length === 0 || (start != undefined && compareTime(start, time) > 0)) {
      await tx.done;
      return [];
    }

    const chunkMetaStore = tx.objectStore(CHUNK_META_STORE);
    const messageStore = tx.objectStore(STORE);
    const candidateMetas = await chunkMetaStore.getAll(
      IDBKeyRange.bound(
        [sessionId, Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER],
        [sessionId, time.sec, time.nsec, Number.MAX_SAFE_INTEGER],
      ),
    );

    const uniqueTopics = Array.from(new Set(topics));
    const perTopicMetas = new Map<string, StoredChunkMeta[]>();
    const chunksToFetchByFirstSeq = new Map<number, StoredChunkMeta>();

    for (const topic of uniqueTopics) {
      let bestBeforeSec = Number.MIN_SAFE_INTEGER;
      let bestBeforeNsec = Number.MIN_SAFE_INTEGER;
      let bestBeforeMetas: StoredChunkMeta[] = [];
      const straddlingMetas: StoredChunkMeta[] = [];

      for (const meta of candidateMetas) {
        if (
          start != undefined &&
          compareSecNsec(meta.maxSec, meta.maxNsec, start.sec, start.nsec) < 0
        ) {
          continue;
        }
        if (!hasOwnTopicKey(meta.topicMaxTimes, topic)) {
          continue;
        }
        const topicMax = meta.topicMaxTimes[topic]!;
        const tSec = topicMax[0];
        const tNsec = topicMax[1];
        if (start != undefined && compareSecNsec(tSec, tNsec, start.sec, start.nsec) < 0) {
          continue;
        }
        if (compareSecNsec(tSec, tNsec, time.sec, time.nsec) <= 0) {
          const cmp = compareSecNsec(tSec, tNsec, bestBeforeSec, bestBeforeNsec);
          if (bestBeforeMetas.length === 0 || cmp > 0) {
            bestBeforeSec = tSec;
            bestBeforeNsec = tNsec;
            bestBeforeMetas = [meta];
          } else if (cmp === 0) {
            bestBeforeMetas.push(meta);
          }
        } else {
          straddlingMetas.push(meta);
        }
      }

      const selected = [...bestBeforeMetas, ...straddlingMetas];
      if (selected.length > 0) {
        perTopicMetas.set(topic, selected);
        for (const meta of selected) {
          chunksToFetchByFirstSeq.set(meta.firstSeq, meta);
        }
      }
    }

    const metasToFetch = Array.from(chunksToFetchByFirstSeq.values());
    const fetchedChunks = await Promise.all(
      metasToFetch.map(async (meta) => await messageStore.get(chunkKeyOf(meta))),
    );
    const chunkByFirstSeq = new Map<number, StoredMessageChunk>();
    for (let i = 0; i < metasToFetch.length; i++) {
      const chunk = fetchedChunks[i];
      if (chunk != undefined) {
        chunkByFirstSeq.set(metasToFetch[i]!.firstSeq, chunk);
      }
    }

    const bestByTopic = new Map<string, MessageEvent>();
    for (const [topic, selectedMetas] of perTopicMetas) {
      let bestMessage: StoredChunkMessage | undefined;
      for (const meta of selectedMetas) {
        const chunk = chunkByFirstSeq.get(meta.firstSeq);
        if (chunk == undefined) {
          continue;
        }
        for (let i = chunk.messages.length - 1; i >= 0; i--) {
          const msg = chunk.messages[i]!;
          if (msg.topic !== topic) {
            continue;
          }
          if (compareTime(msg.receiveTime, time) > 0) {
            continue;
          }
          if (start != undefined && compareTime(msg.receiveTime, start) < 0) {
            break;
          }
          if (
            bestMessage == undefined ||
            compareTimeSeq(
              msg.receiveTime.sec,
              msg.receiveTime.nsec,
              msg.seq,
              bestMessage.receiveTime.sec,
              bestMessage.receiveTime.nsec,
              bestMessage.seq,
            ) > 0
          ) {
            bestMessage = msg;
          }
          // Messages inside a chunk are sorted ascending by (receiveTime, seq), so the first
          // match walking backwards is the latest match in this chunk.
          break;
        }
      }
      if (bestMessage != undefined) {
        bestByTopic.set(topic, restoreEvent(bestMessage));
      }
    }

    await tx.done;

    const results: MessageEvent[] = [];
    for (const topic of topics) {
      const found = bestByTopic.get(topic);
      if (found != undefined) {
        results.push(found);
      }
    }
    return results;
  }

  public async clear(): Promise<void> {
    if (this.#closed) {
      log.debug("Skipping clear - store has been closed");
      return;
    }

    await this.#initPromise;
    this.#assertWritable("clear the session");
    const cleared = await this.#retryDuringSessionReset(
      async () =>
        await this.#cleanupSessionData(this.#currentSessionId, undefined, { keepSession: true }),
      "clear session",
    );
    if (!cleared) {
      throw new Error("IndexedDbMessageStore session changed while clearing its messages");
    }
    this.#clearAppendQueue();
    this.#messageCount = 0;
    this.#approximateSizeBytes = 0;
    log.debug("cleared session: ", { sessionId: this.#currentSessionId });
  }

  public async deleteCurrentSession(): Promise<void> {
    if (this.#closed) {
      log.debug("Skipping deleteCurrentSession - store has been closed");
      return;
    }

    await this.flush();
    const deletedMessageCount = this.#messageCount;
    await this.#cleanupSessionData(this.#currentSessionId);
    this.#markContentRemoved(deletedMessageCount);
    this.#clearAppendQueue();
    this.#messageCount = 0;
    this.#approximateSizeBytes = 0;
    this.#lastPruneTime = undefined;
  }

  // Returning the stored promise directly preserves identity across concurrent callers.
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  public discardAndSeal(status: "pending-delete" | "abandoned"): Promise<void> {
    return this.#requestShutdown(status, { discardQueued: true });
  }

  /** @deprecated Use discardAndSeal(). */
  public async discardAndClose(status: "pending-delete" | "abandoned"): Promise<void> {
    await this.discardAndSeal(status);
  }

  public async clearAll(): Promise<void> {
    if (this.#closed) {
      log.debug("Skipping clearAll - store has been closed");
      return;
    }

    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(
      db.transaction(
        [
          STORE,
          CHUNK_META_STORE,
          DATATYPES_STORE,
          SESSIONS_STORE,
          TOPICS_STORE,
          LOADED_RANGES_STORE,
        ],
        "readwrite",
      ),
    );
    await Promise.all([
      tx.objectStore(STORE).clear(),
      tx.objectStore(CHUNK_META_STORE).clear(),
      tx.objectStore(DATATYPES_STORE).clear(),
      tx.objectStore(SESSIONS_STORE).clear(),
      tx.objectStore(TOPICS_STORE).clear(),
      tx.objectStore(LOADED_RANGES_STORE).clear(),
    ]);
    await tx.done;
    this.#clearAppendQueue();
    this.#messageCount = 0;
    this.#approximateSizeBytes = 0;
    this.#lastPruneTime = undefined;
  }

  public async clearSessionsByKind(kind: CacheSessionKind): Promise<void> {
    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readonly"));
    const sessions = await tx.store.index("byKind").getAll(kind);
    await tx.done;

    for (const session of sessions) {
      await this.#cleanupSessionData(session.sessionId);
    }
  }

  // Returning the stored promise directly preserves identity across concurrent callers.
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  public close(): Promise<void> {
    return this.#requestShutdown("closed", { discardQueued: false });
  }

  public async closeAfter(pendingOperations: readonly Promise<unknown>[]): Promise<void> {
    this.#beginShutdown();
    const pendingResult = await this.#settleShutdownOperation(
      Promise.allSettled(pendingOperations),
      "pending close operations",
      { reserveRemainingMs: this.#shutdownStatusReserveMs() },
    );
    let shutdownError: unknown =
      pendingResult.status === "rejected"
        ? pendingResult.reason
        : pendingResult.value.find((result) => result.status === "rejected")?.reason;

    try {
      await this.#requestShutdown(shutdownError == undefined ? "closed" : "abandoned", {
        discardQueued: shutdownError != undefined,
      });
    } catch (error) {
      shutdownError ??= error;
    }
    if (shutdownError != undefined) {
      throw toError(shutdownError);
    }
  }

  // Returning the stored promise directly preserves identity across concurrent callers.
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  #requestShutdown(
    status: "closed" | "abandoned" | "pending-delete",
    options: { discardQueued: boolean },
  ): Promise<void> {
    const priority = { closed: 0, "pending-delete": 1, abandoned: 2 } as const;
    if (
      this.#requestedShutdownStatus == undefined ||
      priority[status] > priority[this.#requestedShutdownStatus]
    ) {
      this.#requestedShutdownStatus = status;
    }
    this.#discardQueuedOnShutdown ||= options.discardQueued;
    this.#resourceClosePromise ??= this.#shutdownImpl({
      suppressErrors: options.discardQueued,
    });
    return this.#resourceClosePromise;
  }

  async #shutdownImpl(options: { suppressErrors: boolean }): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#beginShutdown();
    this.#closing = true;
    if (this.#discardQueuedOnShutdown) {
      if (this.#appendFlushTimer != undefined) {
        clearTimeout(this.#appendFlushTimer);
        this.#appendFlushTimer = undefined;
      }
      this.#clearAppendQueue();
    }

    const statusReserveMs = this.#shutdownStatusReserveMs();
    const shutdownResult = await this.#settleShutdownOperation(
      Promise.allSettled([
        this.#discardQueuedOnShutdown
          ? (this.#appendFlushInFlight ?? Promise.resolve())
          : this.flush(),
        this.#stopBackgroundMaintenance(),
        this.#waitForActiveTransactions(),
      ]),
      this.#discardQueuedOnShutdown ? "cache sealing" : "cache flush and maintenance",
      { reserveRemainingMs: statusReserveMs },
    );
    this.#shutdownDeadlineAt = Math.max(
      this.#shutdownDeadlineAt ?? 0,
      performance.now() + statusReserveMs,
    );
    let shutdownError: unknown =
      shutdownResult.status === "rejected"
        ? shutdownResult.reason
        : shutdownResult.value.find((result) => result.status === "rejected")?.reason;
    if (shutdownError != undefined) {
      log.warn("Error settling pending cache work on close:", shutdownError);
    }
    this.#clearAppendQueue();

    let effectiveStatus: "closed" | "abandoned" | "pending-delete" = "closed";
    try {
      const dbResult = await this.#settleShutdownOperation(
        this.#dbPromise,
        "database availability for session status",
      );
      if (dbResult.status === "fulfilled" && !this.#unavailable && this.#accessMode === "writer") {
        effectiveStatus =
          shutdownError != undefined || this.#writeFailure != undefined
            ? "abandoned"
            : (this.#requestedShutdownStatus ?? "closed");
        const statusResult = await this.#settleShutdownOperation(
          this.#updateSessionStatus(dbResult.value, effectiveStatus, {
            sealSession: this.#discardQueuedOnShutdown,
          }),
          "session status update",
        );
        if (statusResult.status === "fulfilled") {
          this.#reportMetric("session", { status: effectiveStatus });
        } else {
          shutdownError ??= statusResult.reason;
          if (
            effectiveStatus !== "abandoned" &&
            !(statusResult.reason instanceof ShutdownTimeoutError)
          ) {
            // A non-timeout failure may be transient (for example, transaction creation can
            // throw once while a versionchange settles). Retry once with the safe terminal state.
            const abandonedResult = await this.#settleShutdownOperation(
              this.#updateSessionStatus(dbResult.value, "abandoned", {
                sealSession: this.#discardQueuedOnShutdown,
              }),
              "fallback abandoned session status update",
            );
            if (abandonedResult.status === "fulfilled") {
              effectiveStatus = "abandoned";
              this.#reportMetric("session", { status: effectiveStatus });
            }
          }
        }
      } else if (
        dbResult.status === "fulfilled" &&
        !this.#unavailable &&
        this.#accessMode === "reader" &&
        this.#readerLeaseCreated
      ) {
        const releaseResult = await this.#settleShutdownOperation(
          this.#releaseReaderLease(dbResult.value),
          "reader lease release",
        );
        if (releaseResult.status === "rejected") {
          shutdownError ??= releaseResult.reason;
        }
      } else if (dbResult.status === "rejected") {
        shutdownError ??= dbResult.reason;
      }
    } catch (error) {
      log.debug("Error marking database session closed:", error);
      shutdownError ??= error;
    } finally {
      this.#closed = true;
      await this.#closeDatabaseConnection();
      if (
        this.#accessMode === "writer" &&
        (this.#discardQueuedOnShutdown || effectiveStatus === "abandoned")
      ) {
        scheduleMessageCacheJanitor(this.#kind, this.#metricSink);
      }
    }

    if (shutdownError != undefined && !options.suppressErrors) {
      throw toError(shutdownError);
    }
  }

  async #updateSessionStatus(
    db: IDB.IDBPDatabase<MessagesDB>,
    status: NonNullable<CacheSessionMetadata["status"]>,
    options: { sealSession?: boolean } = {},
  ): Promise<void> {
    const tx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readwrite"), {
      allowWhileClosing: true,
    });
    const store = tx.objectStore(SESSIONS_STORE);
    const existing = await store.get(this.#currentSessionId);
    if (existing != undefined) {
      const owners = (existing.owners ?? []).filter((owner) => owner !== this.#ownerId);
      const now = Date.now();
      if (
        existing.status === "pending-delete" ||
        (existing.status === "abandoned" && options.sealSession !== true)
      ) {
        // A discard or janitor claim is terminal. Another connection closing later must never
        // revive or downgrade it, regardless of whether a cleanup token has been attached yet.
        await store.put({ ...existing, owners, lastActiveAt: now });
      } else if (options.sealSession === true) {
        await store.put({ ...existing, status, owners, lastActiveAt: now });
      } else if (owners.length > 0) {
        // Closing one of several same-session connections only releases its lease. Remaining
        // writers keep the shared session active.
        await store.put({ ...existing, status: "active", owners, lastActiveAt: now });
      } else {
        await store.put({ ...existing, status, owners, lastActiveAt: now });
      }
    }
    await tx.done;
  }

  async #releaseReaderLease(db: IDB.IDBPDatabase<MessagesDB>): Promise<void> {
    const tx = this.#trackTransaction(db.transaction(SESSIONS_STORE, "readwrite"), {
      allowWhileClosing: true,
      allowReaderMetadataWrite: true,
    });
    const store = tx.objectStore(SESSIONS_STORE);
    const existing = await store.get(this.#currentSessionId);
    if (existing != undefined) {
      await store.put({
        ...existing,
        readers: (existing.readers ?? []).filter((reader) => reader !== this.#ownerId),
        lastActiveAt: Date.now(),
      });
    }
    await tx.done;
    this.#readerLeaseCreated = false;
  }

  async #closeDatabaseConnection(): Promise<void> {
    const closeWhenAvailable = this.#dbPromise.then(
      (db) => {
        log.debug("Closing database", {
          dbName: this.#dbName,
          sessionId: this.#currentSessionId,
        });
        db.close();
      },
      (error: unknown) => {
        log.debug("Error closing database:", error);
      },
    );
    const result = await this.#settleShutdownOperation(
      closeWhenAvailable,
      "database connection close",
    );
    if (result.status === "rejected" && !(result.reason instanceof ShutdownTimeoutError)) {
      log.debug("Failed to close database connection:", result.reason);
    }
  }

  public async stats(): Promise<{
    count: number;
    earliest?: Time;
    latest?: Time;
    approximateSizeBytes?: number;
  }> {
    if (this.#closed) {
      log.debug("Skipping stats - store has been closed");
      return { count: 0 };
    }

    const sessionId = this.#currentSessionId;
    const db = await this.#dbPromise;

    const tx = this.#trackTransaction(
      db.transaction([CHUNK_META_STORE, SESSIONS_STORE], "readonly"),
    );
    if (this.#accessMode === "reader") {
      this.#assertReplaySnapshot(await tx.objectStore(SESSIONS_STORE).get(this.#currentSessionId));
    }
    const metaStore = tx.objectStore(CHUNK_META_STORE);
    const minRange = sessionChunkRange(sessionId);
    const maxRange = IDBKeyRange.bound(
      [sessionId, Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER],
      [sessionId, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    );

    // Only the indexed chunk bounds are needed; avoid cloning large message payloads.
    const [firstCursor, lastCursor] = await Promise.all([
      metaStore.openKeyCursor(minRange),
      metaStore.index("bySessionMaxTime").openKeyCursor(maxRange, "prev"),
    ]);
    const earliest: Time | undefined =
      firstCursor != undefined ? { sec: firstCursor.key[1], nsec: firstCursor.key[2] } : undefined;
    const latest: Time | undefined =
      lastCursor != undefined ? { sec: lastCursor.key[1], nsec: lastCursor.key[2] } : undefined;

    await tx.done;

    return {
      count: this.#messageCount,
      earliest,
      latest,
      approximateSizeBytes: this.#approximateSizeBytes,
    };
  }

  public async getWindowStats(): Promise<{
    retentionWindowMs: number;
    messageCount: number;
    windowUtilization: number;
    oldestMessage?: Time;
    newestMessage?: Time;
    cacheSize: {
      approximateSizeBytes: number;
      maxCacheSize: number;
      sizeUtilization: number;
    };
    cacheEfficiency: {
      pruneIntervalMs: number;
      lastPruneTime?: number;
      timeSinceLastPrune?: number;
    };
  }> {
    const stats = await this.stats();

    let windowUtilization = 0;
    if (stats.earliest && stats.latest) {
      const dataSpanMs =
        (stats.latest.sec - stats.earliest.sec) * 1000 +
        (stats.latest.nsec - stats.earliest.nsec) / 1e6;
      windowUtilization = Math.min(100, (dataSpanMs / this.#retentionWindowMs) * 100);
    }

    const now = Date.now();
    const approximateSizeBytes = stats.approximateSizeBytes ?? 0;
    const sizeUtilization =
      this.#maxCacheSize > 0
        ? (approximateSizeBytes / this.#maxCacheSize) * 100
        : approximateSizeBytes > 0
          ? 100
          : 0;

    return {
      retentionWindowMs: this.#retentionWindowMs,
      messageCount: stats.count,
      windowUtilization,
      oldestMessage: stats.earliest,
      newestMessage: stats.latest,
      cacheSize: {
        approximateSizeBytes,
        maxCacheSize: this.#maxCacheSize,
        sizeUtilization: Math.min(100, sizeUtilization),
      },
      cacheEfficiency: {
        pruneIntervalMs: this.#pruneIntervalMs,
        lastPruneTime: this.#lastPruneTime,
        timeSinceLastPrune:
          this.#lastPruneTime != undefined ? now - this.#lastPruneTime : undefined,
      },
    };
  }

  public async forcePrune(): Promise<{
    prunedCount: number;
    newCount: number;
    initialStorageBytes: number;
    finalStorageBytes: number;
  }> {
    const stats = await this.stats();
    const initialStorage = stats.approximateSizeBytes ?? 0;
    const now = Date.now();
    const cutoffDate = new Date(now - this.#retentionWindowMs);
    const cutoff: Time = {
      sec: Math.floor(cutoffDate.getTime() / 1000),
      nsec: (cutoffDate.getTime() % 1000) * 1e6,
    };

    let totalPrunedCount = 0;

    try {
      const timePruneResult = await this.#pruneBeforeTime(this.#currentSessionId, cutoff);
      totalPrunedCount += timePruneResult.count;

      const storageAfterTimePrune = this.#approximateSizeBytes;
      if (storageAfterTimePrune > this.#maxCacheSize) {
        const sizePruneResult = await this.#pruneOldestUntilSize(
          this.#currentSessionId,
          this.#sessionPruneTargetSize(),
        );
        totalPrunedCount += sizePruneResult.count;
      }
    } catch (error) {
      await this.#failAfterPruneError(error);
    }

    this.#lastPruneTime = now;
    if (totalPrunedCount > 0) {
      await this.#deleteLoadedRangesAfterPrune();
    }

    log.info(
      `Force pruned ${totalPrunedCount} messages, approximate storage: ${Math.round(
        initialStorage / 1024 / 1024,
      )}MB -> ${Math.round(this.#approximateSizeBytes / 1024 / 1024)}MB`,
    );

    return {
      prunedCount: totalPrunedCount,
      newCount: this.#messageCount,
      initialStorageBytes: initialStorage,
      finalStorageBytes: this.#approximateSizeBytes,
    };
  }

  public setPruneInterval(intervalMs: number): void {
    this.#pruneIntervalMs = Math.max(1000, intervalMs);
  }

  public async storeDatatypes(datatypes: RosDatatypes): Promise<void> {
    await this.#retryDuringSessionReset(async () => {
      await this.#storeDatatypesOnce(datatypes);
    }, "store datatypes");
  }

  async #storeDatatypesOnce(datatypes: RosDatatypes): Promise<void> {
    await this.#initPromise;
    this.#assertWritable("store datatype metadata");

    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(
      db.transaction([DATATYPES_STORE, SESSIONS_STORE], "readwrite"),
    );
    const sessionStore = tx.objectStore(SESSIONS_STORE);
    const session = await sessionStore.get(this.#currentSessionId);
    if (session?.status !== "active") {
      await tx.done;
      throw new Error("IndexedDbMessageStore session is no longer active");
    }
    if (session.cleanupToken != undefined) {
      await tx.done;
      throw new SessionResetInProgressError("IndexedDbMessageStore session is being cleared");
    }
    const store = tx.objectStore(DATATYPES_STORE);

    const datatypesObj: Record<string, OptionalMessageDefinition> = {};
    for (const [key, value] of datatypes) {
      datatypesObj[key] = value;
    }

    await store.put({
      sessionId: this.#currentSessionId,
      datatypes: datatypesObj,
      timestamp: Date.now(),
    });
    await sessionStore.put({ ...session, lastActiveAt: Date.now() });
    await tx.done;
  }

  public async getDatatypes(): Promise<RosDatatypes | undefined> {
    if (this.#closed) {
      log.debug("Skipping getDatatypes - store has been closed");
      return undefined;
    }

    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(
      db.transaction([DATATYPES_STORE, SESSIONS_STORE], "readonly"),
    );
    if (this.#accessMode === "reader") {
      this.#assertReplaySnapshot(await tx.objectStore(SESSIONS_STORE).get(this.#currentSessionId));
    }
    const result = await tx.objectStore(DATATYPES_STORE).get(this.#currentSessionId);
    await tx.done;

    if (!result) {
      return undefined;
    }

    const datatypes = new Map<string, OptionalMessageDefinition>();
    for (const [key, value] of Object.entries(result.datatypes)) {
      datatypes.set(key, value);
    }

    return datatypes;
  }

  public async storeTopics(
    topics: readonly TopicWithDecodingInfo[],
    topicStats?: Map<string, TopicStats>,
  ): Promise<void> {
    await this.#retryDuringSessionReset(async () => {
      await this.#storeTopicsOnce(topics, topicStats);
    }, "store topics");
  }

  async #storeTopicsOnce(
    topics: readonly TopicWithDecodingInfo[],
    topicStats?: Map<string, TopicStats>,
  ): Promise<void> {
    await this.#initPromise;
    this.#assertWritable("store topic metadata");

    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(db.transaction([TOPICS_STORE, SESSIONS_STORE], "readwrite"));
    const store = tx.objectStore(TOPICS_STORE);
    const sessionStore = tx.objectStore(SESSIONS_STORE);
    const session = await sessionStore.get(this.#currentSessionId);
    if (session?.status !== "active") {
      await tx.done;
      throw new Error("IndexedDbMessageStore session is no longer active");
    }
    if (session.cleanupToken != undefined) {
      await tx.done;
      throw new SessionResetInProgressError("IndexedDbMessageStore session is being cleared");
    }
    const now = Date.now();
    const topicNames = new Set(topics.map((topic) => topic.name));
    const existingKeys = await store.getAllKeys(sessionTopicRange(this.#currentSessionId));

    const writeOps: Promise<unknown>[] = [];
    for (const key of existingKeys) {
      if (!topicNames.has(key[1])) {
        writeOps.push(store.delete(key));
      }
    }

    for (const topic of topics) {
      writeOps.push(
        store.put({
          sessionId: this.#currentSessionId,
          name: topic.name,
          schemaName: topic.schemaName,
          messageEncoding: topic.messageEncoding,
          schemaEncoding: topic.schemaEncoding,
          schemaData: topic.schemaData,
          topicStats: topicStats?.get(topic.name),
          updatedAt: now,
        }),
      );
    }

    writeOps.push(sessionStore.put({ ...session, lastActiveAt: now }));
    await Promise.all(writeOps);
    await tx.done;
  }

  public async getTopics(): Promise<readonly TopicMetadata[]> {
    if (this.#closed) {
      return [];
    }

    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(db.transaction([TOPICS_STORE, SESSIONS_STORE], "readonly"));
    if (this.#accessMode === "reader") {
      this.#assertReplaySnapshot(await tx.objectStore(SESSIONS_STORE).get(this.#currentSessionId));
    }
    const storedTopics = await tx
      .objectStore(TOPICS_STORE)
      .getAll(sessionTopicRange(this.#currentSessionId));
    await tx.done;
    return storedTopics.map((value) => ({
      name: value.name,
      schemaName: value.schemaName,
      messageEncoding: value.messageEncoding,
      schemaEncoding: value.schemaEncoding,
      schemaData: value.schemaData,
      topicStats: value.topicStats,
    }));
  }

  public async putLoadedRange(
    range: Omit<LoadedRange, "id" | "updatedAt">,
    expectedContentRevision?: number,
  ): Promise<boolean> {
    if (range.sessionId !== this.#currentSessionId) {
      throw new Error("Loaded range sessionId must match the current cache session");
    }
    await this.#initPromise;
    this.#assertWritable("store a loaded range");
    if (expectedContentRevision != undefined && expectedContentRevision !== this.#contentRevision) {
      return false;
    }
    const db = await this.#dbPromise;
    this.#assertWritable("store a loaded range");
    if (expectedContentRevision != undefined && expectedContentRevision !== this.#contentRevision) {
      return false;
    }
    // Including the message store serializes this coverage update with pruning transactions. A
    // prune that wins the race will subsequently clear the range, while a later prune waits and
    // clears it after this transaction commits.
    const tx = this.#trackTransaction(
      db.transaction([STORE, LOADED_RANGES_STORE, SESSIONS_STORE], "readwrite"),
    );
    const store = tx.objectStore(LOADED_RANGES_STORE);
    const sessionsStore = tx.objectStore(SESSIONS_STORE);
    const existingSession = await sessionsStore.get(this.#currentSessionId);
    if (existingSession?.status !== "active" || existingSession.cleanupToken != undefined) {
      await tx.done;
      return false;
    }
    const persistedContentRevision = normalizedContentRevision(existingSession.contentRevision);
    this.#contentRevision = Math.max(this.#contentRevision, persistedContentRevision);
    if (
      expectedContentRevision != undefined &&
      expectedContentRevision !== persistedContentRevision
    ) {
      await tx.done;
      return false;
    }
    let startNs = toNanoSec(range.start);
    let endNs = toNanoSec(range.end);
    const obsoleteKeys = new Map<string, LoadedRangeKey>();

    // Find only the immediate predecessor. Existing ranges are normalized, so no earlier range can
    // overlap unless this one does. This avoids rescanning every historical seek range on insert.
    const predecessor = await store.openCursor(
      IDBKeyRange.bound(
        [
          range.sessionId,
          range.topicFingerprint,
          Number.MIN_SAFE_INTEGER,
          Number.MIN_SAFE_INTEGER,
          "",
        ],
        [range.sessionId, range.topicFingerprint, range.start.sec, range.start.nsec, []],
        false,
        true,
      ),
      "prev",
    );
    if (predecessor != undefined) {
      if (
        normalizedContentRevision(predecessor.value.contentRevision) !== persistedContentRevision
      ) {
        obsoleteKeys.set(predecessor.value.id, loadedRangeKeyOf(predecessor.value));
      } else {
        const predecessorStartNs = toNanoSec(predecessor.value.start);
        const predecessorEndNs = toNanoSec(predecessor.value.end);
        if (predecessorEndNs + 1n >= startNs) {
          startNs = startNs < predecessorStartNs ? startNs : predecessorStartNs;
          endNs = endNs > predecessorEndNs ? endNs : predecessorEndNs;
          obsoleteKeys.set(predecessor.value.id, loadedRangeKeyOf(predecessor.value));
        }
      }
    }

    const forwardRange = IDBKeyRange.bound(
      [range.sessionId, range.topicFingerprint, range.start.sec, range.start.nsec, ""],
      [
        range.sessionId,
        range.topicFingerprint,
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
        [],
      ],
      false,
      true,
    );
    for await (const cursor of store.iterate(forwardRange)) {
      const value = cursor.value;
      if (obsoleteKeys.has(value.id)) {
        continue;
      }
      if (normalizedContentRevision(value.contentRevision) !== persistedContentRevision) {
        obsoleteKeys.set(value.id, loadedRangeKeyOf(value));
        continue;
      }
      const valueStartNs = toNanoSec(value.start);
      const valueEndNs = toNanoSec(value.end);
      if (valueStartNs > endNs + 1n) {
        break;
      }
      if (valueEndNs + 1n < startNs) {
        continue;
      }
      startNs = startNs < valueStartNs ? startNs : valueStartNs;
      endNs = endNs > valueEndNs ? endNs : valueEndNs;
      obsoleteKeys.set(value.id, loadedRangeKeyOf(value));
    }

    const writeOps: Promise<unknown>[] = [];
    for (const key of obsoleteKeys.values()) {
      writeOps.push(store.delete(key));
    }

    const mergedRange = {
      ...range,
      start: fromNanoSec(startNs),
      end: fromNanoSec(endNs),
    };
    const id = `${mergedRange.sessionId}:${mergedRange.topicFingerprint}:${mergedRange.start.sec}:${mergedRange.start.nsec}:${mergedRange.end.sec}:${mergedRange.end.nsec}`;
    const now = Date.now();
    writeOps.push(
      store.put({
        ...mergedRange,
        id,
        updatedAt: now,
        contentRevision: persistedContentRevision,
      }),
    );
    writeOps.push(
      sessionsStore.put({
        ...existingSession,
        lastActiveAt: now,
        contentRevision: persistedContentRevision,
      }),
    );
    await Promise.all(writeOps);
    await tx.done;
    if (expectedContentRevision != undefined && expectedContentRevision !== this.#contentRevision) {
      await this.#deleteLoadedRangesAfterPrune();
      return false;
    }
    return true;
  }

  public async getLoadedRanges(topicFingerprint: string): Promise<readonly LoadedRange[]> {
    if (this.#closed) {
      return [];
    }
    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(
      db.transaction([LOADED_RANGES_STORE, SESSIONS_STORE], "readonly"),
    );
    const session = await tx.objectStore(SESSIONS_STORE).get(this.#currentSessionId);
    if (session?.status !== "active") {
      await tx.done;
      return [];
    }
    const persistedContentRevision = normalizedContentRevision(session.contentRevision);
    this.#contentRevision = Math.max(this.#contentRevision, persistedContentRevision);
    const allRanges = await tx
      .objectStore(LOADED_RANGES_STORE)
      .getAll(sessionLoadedRangeBounds(this.#currentSessionId, topicFingerprint));
    await tx.done;
    return allRanges.filter(
      (item) => normalizedContentRevision(item.contentRevision) === persistedContentRevision,
    );
  }

  public async hasLoadedRange(params: {
    topicFingerprint: string;
    start: Time;
    end: Time;
  }): Promise<boolean> {
    const ranges = await this.getLoadedRanges(params.topicFingerprint);
    return isLoadedRangeCovering(ranges, params.start, params.end);
  }

  public async deleteLoadedRanges(topicFingerprint?: string): Promise<void> {
    if (this.#closed) {
      return;
    }

    const db = await this.#dbPromise;
    const tx = this.#trackTransaction(db.transaction(LOADED_RANGES_STORE, "readwrite"));
    await tx.store.delete(sessionLoadedRangeBounds(this.#currentSessionId, topicFingerprint));
    await tx.done;
  }
}

const scheduledJanitors = new Map<
  CacheSessionKind,
  { token: symbol; dueAt: number; cancel: () => void }
>();
let activeJanitorKind: CacheSessionKind | undefined;
const pendingJanitorQueue: CacheSessionKind[] = [];
const queuedJanitorMetricSinks = new Map<CacheSessionKind, MessageCacheMetricSink>();

function scheduleJanitorTimer(callback: () => void, delayMs: number): () => void {
  if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
    const id = window.setTimeout(callback, delayMs);
    return () => {
      if (typeof window !== "undefined" && typeof window.clearTimeout === "function") {
        window.clearTimeout(id);
      }
    };
  }
  const id = setTimeout(callback, delayMs);
  return () => {
    clearTimeout(id);
  };
}

function enqueuePendingJanitorKind(
  kind: CacheSessionKind,
  metricSink?: MessageCacheMetricSink,
): void {
  if (metricSink != undefined) {
    queuedJanitorMetricSinks.set(kind, metricSink);
  }
  if (!pendingJanitorQueue.includes(kind)) {
    pendingJanitorQueue.push(kind);
  }
}

function startNextQueuedJanitor(): void {
  if (activeJanitorKind != undefined) {
    return;
  }
  const nextKind = pendingJanitorQueue.shift();
  if (nextKind == undefined) {
    return;
  }
  const metricSink = queuedJanitorMetricSinks.get(nextKind);
  queuedJanitorMetricSinks.delete(nextKind);
  runJanitorKind(nextKind, metricSink);
}

function runJanitorKind(kind: CacheSessionKind, metricSink?: MessageCacheMetricSink): void {
  if (activeJanitorKind != undefined) {
    enqueuePendingJanitorKind(kind, metricSink);
    return;
  }
  activeJanitorKind = kind;
  void (async () => {
    let janitor: IndexedDbMessageStore | undefined;
    let retryDelayMs: number | undefined;
    try {
      const dbExists = await doesIndexedDbDatabaseExist(databaseNameForKind(kind));
      if (dbExists === false) {
        return;
      }
      janitor = new IndexedDbMessageStore({ kind, accessMode: "maintenance", metricSink });
      await janitor.init();
      retryDelayMs = await janitor.runMaintenance();
    } catch (error) {
      log.warn("Idle IndexedDbMessageStore janitor failed", { kind, error });
    } finally {
      try {
        await janitor?.close();
      } catch (error) {
        log.debug("Failed to close idle IndexedDbMessageStore janitor", { kind, error });
      }
      activeJanitorKind = undefined;
      if (retryDelayMs != undefined && !pendingJanitorQueue.includes(kind)) {
        scheduleMessageCacheJanitor(kind, metricSink, retryDelayMs);
      }
      startNextQueuedJanitor();
    }
  })();
}

function scheduleMessageCacheJanitor(
  kind: CacheSessionKind,
  metricSink?: MessageCacheMetricSink,
  delayMs = 0,
): () => void {
  const { requestIdleCallback, cancelIdleCallback } = getIdleSchedulingGlobal();
  // Node tests and workers have no layout lifecycle to protect. The browser main thread uses a
  // timer fallback when requestIdleCallback is unavailable.
  const canUseTimerFallback =
    typeof window !== "undefined" && typeof window.setTimeout === "function";
  if (requestIdleCallback == undefined && !canUseTimerFallback) {
    return () => undefined;
  }

  if (activeJanitorKind === kind) {
    enqueuePendingJanitorKind(kind, metricSink);
    return () => undefined;
  }

  const normalizedDelayMs = Math.max(0, delayMs);
  const dueAt = Date.now() + normalizedDelayMs;
  const existing = scheduledJanitors.get(kind);
  if (existing != undefined && existing.dueAt <= dueAt) {
    if (metricSink != undefined) {
      queuedJanitorMetricSinks.set(kind, metricSink);
    }
    return () => undefined;
  }
  existing?.cancel();

  const token = Symbol(kind);
  let cancelPending: () => void = () => undefined;
  const cancel = () => {
    if (scheduledJanitors.get(kind)?.token === token) {
      scheduledJanitors.delete(kind);
    }
    cancelPending();
  };
  scheduledJanitors.set(kind, { token, dueAt, cancel });

  const run = () => {
    if (scheduledJanitors.get(kind)?.token !== token) {
      return;
    }
    scheduledJanitors.delete(kind);
    const effectiveSink = queuedJanitorMetricSinks.get(kind) ?? metricSink;
    queuedJanitorMetricSinks.delete(kind);
    runJanitorKind(kind, effectiveSink);
  };

  const requestRunWhenIdle = () => {
    if (scheduledJanitors.get(kind)?.token !== token) {
      return;
    }
    const idleScheduler = getIdleSchedulingGlobal().requestIdleCallback;
    const idleCanceller = getIdleSchedulingGlobal().cancelIdleCallback;
    if (idleScheduler != undefined) {
      const idleId = idleScheduler.call(globalThis, run, { timeout: 5_000 });
      cancelPending = () => {
        idleCanceller?.call(globalThis, idleId);
      };
    } else if (normalizedDelayMs > 0) {
      run();
    } else {
      cancelPending = scheduleJanitorTimer(run, 5_000);
    }
  };

  if (normalizedDelayMs > 0) {
    cancelPending = scheduleJanitorTimer(requestRunWhenIdle, normalizedDelayMs);
  } else if (requestIdleCallback != undefined && cancelIdleCallback != undefined) {
    requestRunWhenIdle();
  } else {
    cancelPending = scheduleJanitorTimer(run, 5_000);
  }

  return cancel;
}

/**
 * Schedule sequential maintenance for both physical cache databases well after initial layout and
 * extension startup. Running databases sequentially avoids cross-kind lock contention and 1s retry
 * storms, and checking `indexedDB.databases()` avoids opening or creating unused databases.
 */
export function scheduleMessageCacheMaintenance(
  metricSink?: MessageCacheMetricSink,
  options: { delayMs?: number } = {},
): () => void {
  const { requestIdleCallback } = getIdleSchedulingGlobal();
  const canUseTimerFallback =
    typeof window !== "undefined" && typeof window.setTimeout === "function";
  if (requestIdleCallback == undefined && !canUseTimerFallback) {
    return () => undefined;
  }

  const delayMs = Math.max(0, options.delayMs ?? DEFAULT_STARTUP_MAINTENANCE_DELAY_MS);
  let cancelled = false;
  let cancelPending: () => void = () => undefined;

  const triggerSequentialPass = () => {
    if (cancelled) {
      return;
    }
    enqueuePendingJanitorKind("playback-spill", metricSink);
    enqueuePendingJanitorKind("realtime-viz", metricSink);
    startNextQueuedJanitor();
  };

  const scheduleIdleOrRun = () => {
    if (cancelled) {
      return;
    }
    const idleScheduler = getIdleSchedulingGlobal().requestIdleCallback;
    const idleCanceller = getIdleSchedulingGlobal().cancelIdleCallback;
    if (idleScheduler != undefined) {
      const idleId = idleScheduler.call(globalThis, triggerSequentialPass, { timeout: 5_000 });
      cancelPending = () => {
        idleCanceller?.call(globalThis, idleId);
      };
    } else {
      triggerSequentialPass();
    }
  };

  if (delayMs > 0) {
    cancelPending = scheduleJanitorTimer(scheduleIdleOrRun, delayMs);
  } else {
    scheduleIdleOrRun();
  }

  return () => {
    cancelled = true;
    cancelPending();
  };
}

export async function clearIndexedDbMessageStoreDatabase(): Promise<void> {
  await Promise.all([
    indexedDbMessageCacheApi.deleteDB(REALTIME_MESSAGE_CACHE_DB_NAME),
    indexedDbMessageCacheApi.deleteDB(PLAYBACK_MESSAGE_CACHE_DB_NAME),
    ...LEGACY_MESSAGE_CACHE_DB_NAMES.map(async (dbName) => {
      await indexedDbMessageCacheApi.deleteDB(dbName);
    }),
  ]);
}

type LegacyDeletionSubscriber = {
  onBlocked?: () => void;
};

type LegacyDeletionTask = {
  phase: "scheduled" | "running" | "settled";
  blocked: boolean;
  subscribers: Set<LegacyDeletionSubscriber>;
  cancelSchedule?: () => void;
};

let legacyDeletionTask: LegacyDeletionTask | undefined;

export function scheduleLegacyMessageCacheDatabaseDeletion(
  options: {
    onBlocked?: () => void;
    delayMs?: number;
  } = {},
): () => void {
  const subscriber: LegacyDeletionSubscriber = { onBlocked: options.onBlocked };
  let task = legacyDeletionTask;
  if (task?.phase === "settled") {
    return () => undefined;
  }
  if (task == undefined) {
    task = {
      phase: "scheduled",
      blocked: false,
      subscribers: new Set(),
    };
    legacyDeletionTask = task;

    const deleteLegacyDatabases = () => {
      if (task?.phase !== "scheduled") {
        return;
      }
      task.phase = "running";
      task.cancelSchedule = undefined;
      void (async () => {
        try {
          const existingNames = await getExistingIndexedDbDatabaseNames();
          const targets =
            existingNames == undefined
              ? LEGACY_MESSAGE_CACHE_DB_NAMES
              : LEGACY_MESSAGE_CACHE_DB_NAMES.filter((name) => existingNames.has(name));
          await Promise.allSettled(
            targets.map(async (dbName) => {
              try {
                await indexedDbMessageCacheApi.deleteDB(dbName, {
                  blocked(currentVersion) {
                    const wasBlocked = task!.blocked;
                    task!.blocked = true;
                    log.warn("Legacy message cache deletion is blocked by another tab", {
                      dbName,
                      currentVersion,
                    });
                    if (!wasBlocked) {
                      for (const currentSubscriber of task!.subscribers) {
                        currentSubscriber.onBlocked?.();
                      }
                    }
                  },
                });
                log.info("Legacy message cache database deleted", { dbName });
              } catch (error) {
                log.warn("Legacy message cache database deletion failed", { dbName, error });
              }
            }),
          );
        } finally {
          task.phase = "settled";
          task.subscribers.clear();
        }
      })();
    };

    const scheduleIdleOrImmediate = () => {
      if (task?.phase !== "scheduled") {
        return;
      }
      const { requestIdleCallback, cancelIdleCallback } = getIdleSchedulingGlobal();
      if (requestIdleCallback != undefined && cancelIdleCallback != undefined) {
        const idleCallbackId = requestIdleCallback.call(globalThis, deleteLegacyDatabases, {
          timeout: 10_000,
        });
        task.cancelSchedule = () => {
          cancelIdleCallback.call(globalThis, idleCallbackId);
        };
      } else {
        deleteLegacyDatabases();
      }
    };

    if (options.delayMs != undefined && options.delayMs > 0) {
      const timeoutId = setTimeout(scheduleIdleOrImmediate, options.delayMs);
      task.cancelSchedule = () => {
        clearTimeout(timeoutId);
      };
    } else {
      const { requestIdleCallback, cancelIdleCallback } = getIdleSchedulingGlobal();
      if (requestIdleCallback != undefined && cancelIdleCallback != undefined) {
        const idleCallbackId = requestIdleCallback.call(globalThis, deleteLegacyDatabases, {
          timeout: 10_000,
        });
        task.cancelSchedule = () => {
          cancelIdleCallback.call(globalThis, idleCallbackId);
        };
      } else {
        const timeoutId = setTimeout(deleteLegacyDatabases, 1_000);
        task.cancelSchedule = () => {
          clearTimeout(timeoutId);
        };
      }
    }
  }

  task.subscribers.add(subscriber);
  if (task.blocked) {
    subscriber.onBlocked?.();
  }

  return () => {
    task.subscribers.delete(subscriber);
    if (task.phase === "scheduled" && task.subscribers.size === 0) {
      task.cancelSchedule?.();
      task.phase = "settled";
      if (legacyDeletionTask === task) {
        legacyDeletionTask = undefined;
      }
    }
  };
}
