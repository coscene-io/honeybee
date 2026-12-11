// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";

import decompressLz4 from "@foxglove/wasm-lz4";
import * as zstd from "@foxglove/wasm-zstd";

import { loadDecompressHandlers } from "./decompressHandlers";
import { decompressedChunkBytes } from "./decompressedChunkBytes";

it("reuses a complete allocation and copies slices and shared storage before transfer", () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  expect(decompressedChunkBytes(bytes).buffer).toBe(bytes.buffer);
  for (const source of [
    bytes.subarray(1, 3),
    bytes.subarray(0, 2),
    new Uint8Array(new SharedArrayBuffer(2)),
  ]) {
    const result = decompressedChunkBytes(source);
    expect(result.buffer).not.toBe(source.buffer);
    expect(result.buffer.byteLength).toBe(source.byteLength);
    const transferred = structuredClone(result, { transfer: [result.buffer] });
    expect([...transferred]).toEqual([...source]);
    expect(source.byteLength).toBe(2);
    expect(bytes.byteLength).toBe(4);
  }
});

it.each(["lz4", "zstd"] as const)(
  "preserves %s results across subsequent decodes and worker transfer",
  async (codec) => {
    const handlers = await loadDecompressHandlers();
    const decode = handlers[codec]!;
    const count = 128 * 1024;
    const expected = [new Uint8Array(count).fill(65), new Uint8Array(16 * 1024).fill(66)];
    const encoded =
      codec === "lz4"
        ? ["128k-a.lz4", "16k-b.lz4"].map((file) => readFileSync(join(__dirname, "fixtures", file)))
        : expected.map((frame) => zstd.compress(frame));

    const from = jest.spyOn(Uint8Array, "from");
    let first: Uint8Array;
    try {
      first = decode(encoded[0]!, BigInt(count));
      expect(from).not.toHaveBeenCalledWith(expect.objectContaining({ byteLength: count }));
    } finally {
      from.mockRestore();
    }
    const second = decode(encoded[1]!, BigInt(expected[1]!.length));
    const { port1, port2 } = new MessageChannel();
    try {
      const received = new Promise<Uint8Array>((resolve) => {
        port2.once("message", resolve);
      });
      port1.postMessage(first, [first.buffer as ArrayBuffer]);
      expect(first.byteLength).toBe(0);
      expect(Buffer.compare(await received, expected[0]!)).toBe(0);
    } finally {
      port1.close();
      port2.close();
    }
    expect(Buffer.compare(second, expected[1]!)).toBe(0);
    expect(Buffer.compare(decode(encoded[0]!, BigInt(count)), expected[0]!)).toBe(0);
    // The actual codec releases the WASM allocation and returns a JS buffer.
    const raw =
      codec === "lz4" ? decompressLz4(encoded[0]!, count) : zstd.decompress(encoded[0]!, count);
    expect(raw.byteLength).toBe(raw.buffer.byteLength);
    expect(decompressedChunkBytes(raw).buffer).toBe(raw.buffer);
  },
);
