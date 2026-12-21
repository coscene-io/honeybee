// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as IDB from "idb";

import Log from "@foxglove/log";
import type { LayoutID } from "@foxglove/studio-base/context/CurrentLayoutContext";
import type {
  ILayoutStorage,
  Layout,
  LayoutHistory,
} from "@foxglove/studio-base/services/CoSceneILayoutStorage";
import { migrateLayout } from "@foxglove/studio-base/services/migrateLayout";

const log = Log.getLogger(__filename);

const DATABASE_NAME = "coScene-layouts";
const DATABASE_VERSION = 2;
const OBJECT_STORE_NAME = "layouts";
const HISTORY_STORE_NAME = "history";
const OPEN_TIMEOUT_MS = 5_000;

interface LayoutsDB extends IDB.DBSchema {
  layouts: {
    key: [namespace: string, parent: string, id: LayoutID];
    value: {
      namespace: string;
      layout: Layout;
    };
    indexes: {
      namespace: string;
      namespace_id: [namespace: string, id: LayoutID];
      namespace_parent: [namespace: string, parent: string];
    };
  };
  history: {
    key: [namespace: string, parent: string];
    value: {
      namespace: string;
      history: LayoutHistory;
    };
  };
}

type UpgradeTransaction = IDB.IDBPTransaction<
  LayoutsDB,
  IDB.StoreNames<LayoutsDB>[],
  "versionchange"
>;

async function migrateV1LayoutIds(tx: UpgradeTransaction): Promise<void> {
  const layouts = tx.objectStore(OBJECT_STORE_NAME);
  const history = tx.objectStore(HISTORY_STORE_NAME);
  // V1 stored short remote IDs. Keep drafts and sync state under the resource names used today.
  const replacement = async ([namespace, parent, id]: LayoutsDB["layouts"]["key"]) => {
    if (id.includes("/") || !(parent.startsWith("users/") || parent.startsWith("warehouses/"))) {
      return undefined;
    }
    const fullId = `${parent}/layouts/${id}` as LayoutID;
    // Never overwrite a distinct layout that already uses the full ID.
    return (await layouts.getKey([namespace, parent, fullId])) == undefined ? fullId : undefined;
  };

  // History may be scoped to a project while pointing to a personal layout. Resolve all
  // references using the original index before moving any layouts to their new primary keys.
  for await (const cursor of history.iterate()) {
    const { namespace, history: entry } = cursor.value;
    const key =
      (await layouts.getKey([namespace, entry.parent, entry.id])) ??
      (await layouts.index("namespace_id").getKey([namespace, entry.id]));
    const id = key && (await replacement(key));
    const updated = { ...entry, id: id ?? entry.id };
    if (entry.parent === "local" && (await history.getKey([namespace, ""])) == undefined) {
      await history.add({ namespace, history: { ...updated, parent: "" } });
      await cursor.delete();
    } else if (id != undefined) {
      await cursor.update({ namespace, history: updated });
    }
  }
  for await (const cursor of layouts.iterate()) {
    const id = await replacement(cursor.primaryKey);
    if (id != undefined) {
      const { namespace, layout } = cursor.value;
      await layouts.add({ namespace, layout: { ...layout, id } });
      await cursor.delete();
    }
  }
}

/**
 * Stores layouts in IndexedDB. All layouts are stored in one object store, with the primary key
 * being the tuple of [namespace, parent, id].
 */
export class IdbLayoutStorage implements ILayoutStorage {
  #db: Promise<IDB.IDBPDatabase<LayoutsDB>> | undefined;
  #openGeneration = 0;
  #openTimeoutMs: number;

  public constructor(options: { openTimeoutMs?: number } = {}) {
    this.#openTimeoutMs = options.openTimeoutMs ?? OPEN_TIMEOUT_MS;
  }

  async #getDb(): Promise<IDB.IDBPDatabase<LayoutsDB>> {
    let dbPromise = this.#db;
    if (dbPromise == undefined) {
      dbPromise = this.#openDb(++this.#openGeneration);
      this.#db = dbPromise;
    }

    try {
      return await dbPromise;
    } catch (error) {
      // openDB may fail by returning a rejected promise or by throwing before it returns one.
      // #openDb is async, so both cases surface here as a rejected promise.
      if (this.#db === dbPromise) {
        this.#db = undefined;
      }
      throw error;
    }
  }

  async #openDb(generation: number): Promise<IDB.IDBPDatabase<LayoutsDB>> {
    const startedAt = performance.now();
    let openStage: "opening" | "blocked" | "upgrading" = "opening";
    let openedDb: IDB.IDBPDatabase<LayoutsDB> | undefined;

    const rawOpenPromise = IDB.openDB<LayoutsDB>(DATABASE_NAME, DATABASE_VERSION, {
      upgrade: (db, oldVersion, _version, tx) => {
        openStage = "upgrading";
        const store = db.objectStoreNames.contains(OBJECT_STORE_NAME)
          ? tx.objectStore(OBJECT_STORE_NAME)
          : db.createObjectStore(OBJECT_STORE_NAME, {
              keyPath: ["namespace", "layout.parent", "layout.id"],
            });
        if (!store.indexNames.contains("namespace")) {
          store.createIndex("namespace", "namespace");
        }
        if (!store.indexNames.contains("namespace_id")) {
          store.createIndex("namespace_id", ["namespace", "layout.id"]);
        }
        if (!store.indexNames.contains("namespace_parent")) {
          store.createIndex("namespace_parent", ["namespace", "layout.parent"]);
        }
        if (!db.objectStoreNames.contains(HISTORY_STORE_NAME)) {
          db.createObjectStore(HISTORY_STORE_NAME, { keyPath: ["namespace", "history.parent"] });
        }
        if (oldVersion === 1) {
          void migrateV1LayoutIds(tx).catch((error: unknown) => {
            log.error("Could not migrate layout IDs", error);
            // A failed IDB request may already have aborted the entire upgrade.
            try {
              tx.abort();
            } catch {
              // The original request error is reported by openDB.
            }
          });
        }
      },
      blocked: (currentVersion, blockedVersion) => {
        openStage = "blocked";
        log.warn("Layout database open is blocked by another connection", {
          databaseName: DATABASE_NAME,
          currentVersion,
          blockedVersion,
          durationMs: performance.now() - startedAt,
        });
      },
      blocking: (currentVersion, blockedVersion) => {
        log.warn("Closing layout database for a newer version", {
          databaseName: DATABASE_NAME,
          currentVersion,
          blockedVersion,
        });
        openedDb?.close();
        if (this.#openGeneration === generation) {
          this.#db = undefined;
        }
      },
      terminated: () => {
        log.warn("Layout database connection terminated unexpectedly", {
          databaseName: DATABASE_NAME,
        });
        if (this.#openGeneration === generation) {
          this.#db = undefined;
        }
      },
    });

    const openPromise = new Promise<IDB.IDBPDatabase<LayoutsDB>>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        log.warn("Layout database availability deadline exceeded", {
          databaseName: DATABASE_NAME,
          stage: openStage,
          durationMs: performance.now() - startedAt,
        });
        reject(new Error(`Timed out opening layout database ${DATABASE_NAME}`));
      }, this.#openTimeoutMs);

      void rawOpenPromise.then(
        (db) => {
          openedDb = db;
          if (settled) {
            log.info("Layout database open completed after availability timeout", {
              databaseName: DATABASE_NAME,
              durationMs: performance.now() - startedAt,
            });
            db.close();
            return;
          }

          settled = true;
          clearTimeout(timer);
          log.debug("Layout database opened", {
            databaseName: DATABASE_NAME,
            durationMs: performance.now() - startedAt,
          });
          resolve(db);
        },
        (error: unknown) => {
          if (settled) {
            return;
          }

          settled = true;
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });

    try {
      return await openPromise;
    } catch (error) {
      if (this.#openGeneration === generation) {
        this.#db = undefined;
      }
      throw error;
    }
  }

  public async list(namespace: string): Promise<readonly Layout[]> {
    const results: Layout[] = [];
    const records = await (
      await this.#getDb()
    ).getAllFromIndex(OBJECT_STORE_NAME, "namespace", namespace);
    for (const record of records) {
      try {
        results.push(migrateLayout(record.layout));
      } catch (err) {
        log.error(err);
      }
    }
    return results;
  }

  public async listByParent(namespace: string, parent: string): Promise<readonly Layout[]> {
    const results: Layout[] = [];
    const records = await (
      await this.#getDb()
    ).getAllFromIndex(OBJECT_STORE_NAME, "namespace_parent", [namespace, parent]);
    for (const record of records) {
      try {
        results.push(migrateLayout(record.layout));
      } catch (err) {
        log.error(err);
      }
    }
    return results;
  }

  public async get(namespace: string, id: LayoutID): Promise<Layout | undefined> {
    const record = await (
      await this.#getDb()
    ).getFromIndex(OBJECT_STORE_NAME, "namespace_id", [namespace, id]);
    return record == undefined ? undefined : migrateLayout(record.layout);
  }

  public async put(namespace: string, layout: Layout): Promise<Layout> {
    await (await this.#getDb()).put(OBJECT_STORE_NAME, { namespace, layout });
    return layout;
  }

  public async delete(namespace: string, id: LayoutID): Promise<void> {
    const db = await this.#getDb();
    const record = await db.getFromIndex(OBJECT_STORE_NAME, "namespace_id", [namespace, id]);
    if (record == undefined) {
      return;
    }
    await db.delete(OBJECT_STORE_NAME, [namespace, record.layout.parent, id]);
  }

  public async importLayouts({
    fromNamespace,
    toNamespace,
  }: {
    fromNamespace: string;
    toNamespace: string;
  }): Promise<void> {
    if (fromNamespace === toNamespace) {
      return;
    }
    const tx = (await this.#getDb()).transaction("layouts", "readwrite");
    const store = tx.objectStore("layouts");

    try {
      for await (const cursor of store.index("namespace").iterate(fromNamespace)) {
        if (cursor.value.layout.parent === "") {
          cursor.value.layout.parent = `users/${toNamespace}`;
        }

        const { layout } = cursor.value;
        if ((await store.getKey([toNamespace, layout.parent, layout.id])) != undefined) {
          continue;
        }
        await store.add({ namespace: toNamespace, layout });
        await cursor.delete();
      }
      await tx.done;
    } catch (error) {
      log.error(error);
    }
  }

  public async migrateUnnamespacedLayouts(namespace: string): Promise<void> {
    await this.#migrateFromLocalStorage();

    // At the time IdbLayoutStorage was created, all layouts were already namespaced, so there are
    // no un-namespaced layouts to migrate.
    void namespace;
  }

  /**
   * Prior implementation (LocalStorageLayoutStorage) stored layouts in localStorage under a key
   * prefix. This approach was abandoned due to small capacity constraints on localStorage.
   * https://github.com/foxglove/studio/issues/3100
   */
  async #migrateFromLocalStorage() {
    const legacyLocalStorageKeyPrefix = "studio.layouts";
    const keysToMigrate: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(`${legacyLocalStorageKeyPrefix}.`) === true) {
        keysToMigrate.push(key);
      }
    }

    for (const key of keysToMigrate) {
      const layoutJson = localStorage.getItem(key);
      if (layoutJson == undefined) {
        continue;
      }
      try {
        const layout = migrateLayout(JSON.parse(layoutJson));
        const [_prefix1, _prefix2, namespace, id] = key.split(".");
        if (namespace == undefined || id == undefined || id !== layout.id) {
          log.error(`Failed to migrate ${key} from localStorage`);
          continue;
        }
        // use a separate transaction per item so we can be sure it is safe to delete from localStorage
        await (await this.#getDb()).put("layouts", { namespace, layout });
        localStorage.removeItem(key);
      } catch (err) {
        log.error(err);
      }
    }
  }

  public async getHistory(namespace: string, parent: string): Promise<Layout | undefined> {
    const db = await this.#getDb();
    const record = await db.get(HISTORY_STORE_NAME, [namespace, parent]);
    if (record?.history == undefined) {
      return undefined;
    }

    const layout = await this.get(namespace, record.history.id);
    return layout;
  }

  public async putHistory(namespace: string, history: LayoutHistory): Promise<LayoutHistory> {
    await (await this.#getDb()).put(HISTORY_STORE_NAME, { namespace, history });
    return history;
  }
}
