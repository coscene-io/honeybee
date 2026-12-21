// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { LazilyInitialized } from "@foxglove/den/async";
import { LayoutID } from "@foxglove/studio-base/context/CurrentLayoutContext";
import {
  ILayoutStorage,
  ILayoutStorageCache,
  Layout,
  LayoutHistory,
} from "@foxglove/studio-base/services/CoSceneILayoutStorage";

/**
 * A view of ILayoutCache which only calls the underlying list() once per namespace, and implements
 * all operations on the cached data in memory as well as writing through to the underlying storage.
 *
 * For this to be useful, we must assume nothing else is accessing the same underlying storage.
 */
export default class CoSceneWriteThroughLayoutCache implements ILayoutStorageCache {
  #cacheByNamespace = new Map<string, LazilyInitialized<Map<string, Layout>>>();

  public constructor(private storage: ILayoutStorage) {}

  #getOrCreateCache(namespace: string, parents: string[]): LazilyInitialized<Map<string, Layout>> {
    let cache = this.#cacheByNamespace.get(namespace);
    if (!cache) {
      cache = new LazilyInitialized(async () => {
        try {
          const layouts = await Promise.all(
            parents.map(async (parent) => await this.storage.listByParent(namespace, parent)),
          );
          return new Map(layouts.flat().map((layout) => [layout.id, layout]));
        } catch (error) {
          if (this.#cacheByNamespace.get(namespace) === cache) {
            this.#cacheByNamespace.delete(namespace);
          }
          throw error;
        }
      });
      this.#cacheByNamespace.set(namespace, cache);
    }
    return cache;
  }

  public async importLayouts(params: {
    fromNamespace: string;
    toNamespace: string;
  }): Promise<void> {
    await this.storage.importLayouts(params);
  }

  public async migrateUnnamespacedLayouts(namespace: string): Promise<void> {
    await this.storage.migrateUnnamespacedLayouts?.(namespace);
  }

  public async list(namespace: string, parents: string[]): Promise<readonly Layout[]> {
    return Array.from((await this.#getOrCreateCache(namespace, parents).get()).values());
  }

  public async listByParent(namespace: string, parents: string[]): Promise<readonly Layout[]> {
    return Array.from((await this.#getOrCreateCache(namespace, parents).get()).values());
  }

  public async get(
    namespace: string,
    parents: string[],
    id: LayoutID,
  ): Promise<Layout | undefined> {
    return (await this.#getOrCreateCache(namespace, parents).get()).get(id);
  }

  public async put(namespace: string, parents: string[], layout: Layout): Promise<Layout> {
    const result = await this.storage.put(namespace, layout);
    (await this.#getOrCreateCache(namespace, parents).get()).set(result.id, result);
    return result;
  }

  public async delete(namespace: string, parents: string[], id: LayoutID): Promise<void> {
    await this.storage.delete(namespace, id);
    (await this.#getOrCreateCache(namespace, parents).get()).delete(id);
  }

  public async getHistory(namespace: string, parent: string): Promise<Layout | undefined> {
    return await this.storage.getHistory(namespace, parent);
  }

  public async putHistory(namespace: string, history: LayoutHistory): Promise<LayoutHistory> {
    return await this.storage.putHistory(namespace, history);
  }
}
