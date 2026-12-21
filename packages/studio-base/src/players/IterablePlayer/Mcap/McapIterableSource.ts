// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { McapIndexedReader, McapTypes } from "@mcap/core";

import Log from "@foxglove/log";
import { loadDecompressHandlers } from "@foxglove/mcap-support";
import { MessageEvent } from "@foxglove/studio-base/players/types";

import { BlobReadable } from "./BlobReadable";
import { McapIndexedIterableSource } from "./McapIndexedIterableSource";
import { McapUnindexedIterableSource } from "./McapUnindexedIterableSource";
import { RemoteFileReadable, RemoteRangeReadError } from "./RemoteFileReadable";
import {
  GetBackfillMessagesArgs,
  ISerializedIterableSource,
  Initalization,
  IteratorResult,
  MessageIteratorArgs,
} from "../IIterableSource";

const log = Log.getLogger(__filename);

type McapSource = { type: "file"; file: Blob } | { type: "url"; url: string };

/**
 * Create a McapIndexedReader if it will be possible to do an indexed read. If the file is not
 * indexed or is empty, returns undefined.
 */
async function tryCreateIndexedReader(
  readable: McapTypes.IReadable,
  options?: { isTerminated?: () => boolean },
) {
  const decompressHandlers = await loadDecompressHandlers();
  if (options?.isTerminated?.() === true) {
    return undefined;
  }
  try {
    const reader = await McapIndexedReader.Initialize({ readable, decompressHandlers });

    if (reader.chunkIndexes.length === 0 || reader.channelsById.size === 0) {
      return undefined;
    }
    return reader;
  } catch (err) {
    if (err instanceof RemoteRangeReadError) {
      throw err;
    }
    if (options?.isTerminated?.() !== true) {
      log.error(err);
    }
    return undefined;
  }
}

const TERMINATED_ERROR_MESSAGE = "McapIterableSource has been terminated";

export class McapIterableSource implements ISerializedIterableSource {
  #source: McapSource;
  #sourceImpl: ISerializedIterableSource | undefined;
  #remoteReadable: RemoteFileReadable | undefined;
  #unindexedAbortController: AbortController | undefined;
  #terminated = false;

  public constructor(source: McapSource) {
    this.#source = source;
  }

  public readonly sourceType = "serialized";

  public async initialize(): Promise<Initalization> {
    this.#throwIfTerminated();
    const source = this.#source;

    switch (source.type) {
      case "file": {
        // Ensure the file is readable before proceeding (will throw in the event of a permission
        // error). Workaround for the fact that `file.stream().getReader()` returns a generic
        // "network error" in the event of a permission error.
        await source.file.slice(0, 1).arrayBuffer();
        this.#throwIfTerminated();

        const readable = new BlobReadable(source.file);
        const reader = await tryCreateIndexedReader(readable, {
          isTerminated: () => this.#terminated,
        });
        this.#throwIfTerminated();
        if (reader) {
          this.#sourceImpl = new McapIndexedIterableSource(reader);
        } else {
          this.#sourceImpl = new McapUnindexedIterableSource({
            size: source.file.size,
            stream: source.file.stream(),
          });
        }
        break;
      }
      case "url": {
        this.#remoteReadable?.dispose();
        const readable = new RemoteFileReadable(source.url);
        this.#remoteReadable = readable;
        try {
          await readable.open();
          this.#throwIfTerminated();
          const reader = await tryCreateIndexedReader(readable, {
            isTerminated: () => this.#terminated,
          });
          this.#throwIfTerminated();
          if (reader) {
            this.#sourceImpl = new McapIndexedIterableSource(reader);
          } else {
            readable.dispose();
            if (this.#remoteReadable === readable) {
              this.#remoteReadable = undefined;
            }
            const abortController = new AbortController();
            this.#unindexedAbortController = abortController;
            const response = await fetch(source.url, { signal: abortController.signal });
            this.#throwIfTerminated();
            if (!response.ok) {
              throw new Error(`Unable to stream remote MCAP file (HTTP ${response.status})`);
            }
            if (!response.body) {
              throw new Error(`Unable to stream remote file. <${source.url}>`);
            }
            const size = response.headers.get("content-length");
            if (size == undefined) {
              throw new Error(`Remote file is missing Content-Length header. <${source.url}>`);
            }

            this.#sourceImpl = new McapUnindexedIterableSource({
              size: parseInt(size),
              stream: response.body,
            });
          }
        } catch (err) {
          if (this.#remoteReadable === readable) {
            readable.dispose();
            this.#remoteReadable = undefined;
          }
          this.#unindexedAbortController?.abort();
          this.#unindexedAbortController = undefined;
          throw err;
        }
        break;
      }
    }

    try {
      const initResult = await this.#sourceImpl.initialize();
      this.#throwIfTerminated();
      return initResult;
    } catch (error) {
      this.#remoteReadable?.dispose();
      this.#remoteReadable = undefined;
      this.#unindexedAbortController?.abort();
      throw error;
    } finally {
      this.#unindexedAbortController = undefined;
    }
  }

  public messageIterator(
    opt: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult<Uint8Array>>> {
    if (!this.#sourceImpl) {
      throw new Error("Invariant: uninitialized");
    }

    return this.#sourceImpl.messageIterator(opt);
  }

  public async getBackfillMessages(
    args: GetBackfillMessagesArgs,
  ): Promise<MessageEvent<Uint8Array>[]> {
    if (!this.#sourceImpl) {
      throw new Error("Invariant: uninitialized");
    }

    return await this.#sourceImpl.getBackfillMessages(args);
  }

  public async terminate(): Promise<void> {
    this.#terminated = true;
    this.#remoteReadable?.dispose();
    this.#remoteReadable = undefined;
    this.#unindexedAbortController?.abort();
    this.#unindexedAbortController = undefined;
    const sourceImpl = this.#sourceImpl;
    this.#sourceImpl = undefined;
    await sourceImpl?.terminate?.();
  }

  #throwIfTerminated(): void {
    if (this.#terminated) {
      throw new Error(TERMINATED_ERROR_MESSAGE);
    }
  }
}
