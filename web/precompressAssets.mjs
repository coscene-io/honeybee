// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { createReadStream, createWriteStream } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { constants, createBrotliCompress, createGzip } from "node:zlib";

// Only Rspack content-addressed code. Mutable runtime config and SPA HTML never get sidecars.
const directory = process.argv[2];
if (!directory) {
  throw new Error("Expected the directory containing the web build");
}
for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !/(?:^|\.)[0-9a-f]{16,}\.(?:js|mjs|css|wasm)$/.test(entry.name)) {
    continue;
  }
  const path = join(entry.parentPath, entry.name);
  const { size } = await stat(path);
  if (size < 1024) {
    continue;
  }
  for (const encoding of ["br", "gz"]) {
    const sidecar = `${path}.${encoding}`;
    const compressor =
      encoding === "br"
        ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
        : createGzip({ level: 6 });
    await pipeline(createReadStream(path), compressor, createWriteStream(sidecar));
    if ((await stat(sidecar)).size >= size) {
      await unlink(sidecar);
    }
  }
}
