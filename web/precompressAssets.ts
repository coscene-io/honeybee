// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

// Pre-compresses built static web assets into `.br` and `.gz` sidecar files
// for Caddy's `file_server { precompressed br gzip }`.
//
// Intended to run directly with Node 26 (native type stripping, zero third-party
// dependencies): `node web/precompressAssets.ts <directory>`.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

/** File extensions eligible for `.br` and `.gz` precompression. */
export const COMPRESSIBLE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".js",
  ".mjs",
  ".css",
  ".wasm",
  ".svg",
  ".json",
  ".html",
  ".map",
  ".ico",
  ".xml",
  ".txt",
]);

/** Binary compressible extensions that should use Brotli's generic mode instead of text mode. */
const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([".wasm", ".ico"]);

/**
 * Filenames that MUST NOT have precompressed sidecars.
 * A deployment can override `cos-config.js` at container startup;
 * a build-time `.br` or `.gz` sidecar would cause Caddy to serve stale build-time config.
 */
export const EXCLUDED_FILENAMES: ReadonlySet<string> = new Set(["cos-config.js"]);

export const DEFAULT_MIN_BYTES = 256;
export const DEFAULT_BROTLI_QUALITY = 9;
export const DEFAULT_GZIP_LEVEL = zlib.constants.Z_BEST_COMPRESSION;

export type PrecompressOptions = {
  /** Skip files smaller than this many bytes. Defaults to {@link DEFAULT_MIN_BYTES}. */
  minBytes?: number;
  /** Brotli quality level (0-11). Defaults to {@link DEFAULT_BROTLI_QUALITY}. */
  brotliQuality?: number;
  /** Gzip compression level (1-9). Defaults to {@link DEFAULT_GZIP_LEVEL}. */
  gzipLevel?: number;
  /** Maximum number of files compressed concurrently. */
  concurrency?: number;
};

export type PrecompressSummary = {
  scannedFiles: number;
  processedFiles: number;
  skippedFiles: number;
  brFiles: number;
  gzFiles: number;
  originalBytes: number;
  brBytes: number;
  gzBytes: number;
};

type FileOutcome = {
  processed: boolean;
  originalBytes: number;
  brWritten: boolean;
  brBytes: number;
  gzWritten: boolean;
  gzBytes: number;
};

async function collectFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await collectFiles(fullPath);
      files.push(...nested);
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }

  return files;
}

async function processFile(
  filePath: string,
  minBytes: number,
  brotliQuality: number,
  gzipLevel: number,
): Promise<FileOutcome> {
  const baseName = path.basename(filePath);
  if (EXCLUDED_FILENAMES.has(baseName)) {
    // Remove any stale sidecars so runtime-generated files are never shadowed.
    await Promise.all([
      fs.rm(`${filePath}.br`, { force: true }),
      fs.rm(`${filePath}.gz`, { force: true }),
    ]);
    return {
      processed: false,
      originalBytes: 0,
      brWritten: false,
      brBytes: 0,
      gzWritten: false,
      gzBytes: 0,
    };
  }

  const ext = path.extname(baseName).toLowerCase();
  if (!COMPRESSIBLE_EXTENSIONS.has(ext)) {
    return {
      processed: false,
      originalBytes: 0,
      brWritten: false,
      brBytes: 0,
      gzWritten: false,
      gzBytes: 0,
    };
  }

  const stat = await fs.stat(filePath);
  if (stat.size < minBytes) {
    return {
      processed: false,
      originalBytes: 0,
      brWritten: false,
      brBytes: 0,
      gzWritten: false,
      gzBytes: 0,
    };
  }

  const source = await fs.readFile(filePath);
  const brotliMode = BINARY_EXTENSIONS.has(ext)
    ? zlib.constants.BROTLI_MODE_GENERIC
    : zlib.constants.BROTLI_MODE_TEXT;

  const [brBuffer, gzBuffer] = await Promise.all([
    brotliCompressAsync(source, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: brotliQuality,
        [zlib.constants.BROTLI_PARAM_MODE]: brotliMode,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: source.length,
      },
    }),
    gzipAsync(source, { level: gzipLevel }),
  ]);

  const writes: Promise<void>[] = [];
  let brWritten = false;
  let brBytes = 0;
  let gzWritten = false;
  let gzBytes = 0;

  if (brBuffer.length < source.length) {
    writes.push(fs.writeFile(`${filePath}.br`, brBuffer));
    brWritten = true;
    brBytes = brBuffer.length;
  } else {
    writes.push(fs.rm(`${filePath}.br`, { force: true }));
  }

  if (gzBuffer.length < source.length) {
    writes.push(fs.writeFile(`${filePath}.gz`, gzBuffer));
    gzWritten = true;
    gzBytes = gzBuffer.length;
  } else {
    writes.push(fs.rm(`${filePath}.gz`, { force: true }));
  }

  await Promise.all(writes);

  return {
    processed: true,
    originalBytes: source.length,
    brWritten,
    brBytes,
    gzWritten,
    gzBytes,
  };
}

/**
 * Recursively pre-compresses eligible static assets in `rootDir` into `.br` and `.gz` sidecars.
 */
export async function precompressAssets(
  rootDir: string,
  options: PrecompressOptions = {},
): Promise<PrecompressSummary> {
  const minBytes = options.minBytes ?? DEFAULT_MIN_BYTES;
  const brotliQuality = options.brotliQuality ?? DEFAULT_BROTLI_QUALITY;
  const gzipLevel = options.gzipLevel ?? DEFAULT_GZIP_LEVEL;
  const defaultConcurrency = Math.max(1, Math.min(os.availableParallelism(), 4));
  const concurrency = Math.max(1, options.concurrency ?? defaultConcurrency);

  const rootStat = await fs.stat(rootDir);
  if (!rootStat.isDirectory()) {
    throw new Error(`Expected directory path for precompression: ${rootDir}`);
  }

  const allFiles = await collectFiles(rootDir);
  const summary: PrecompressSummary = {
    scannedFiles: allFiles.length,
    processedFiles: 0,
    skippedFiles: 0,
    brFiles: 0,
    gzFiles: 0,
    originalBytes: 0,
    brBytes: 0,
    gzBytes: 0,
  };

  let cursor = 0;
  const workerCount = Math.min(concurrency, Math.max(1, allFiles.length));

  const runWorker = async (): Promise<void> => {
    while (cursor < allFiles.length) {
      const index = cursor;
      cursor += 1;
      const filePath = allFiles[index];
      if (filePath == undefined) {
        continue;
      }

      const outcome = await processFile(filePath, minBytes, brotliQuality, gzipLevel);
      if (outcome.processed) {
        summary.processedFiles += 1;
        summary.originalBytes += outcome.originalBytes;
        if (outcome.brWritten) {
          summary.brFiles += 1;
          summary.brBytes += outcome.brBytes;
        }
        if (outcome.gzWritten) {
          summary.gzFiles += 1;
          summary.gzBytes += outcome.gzBytes;
        }
      } else {
        summary.skippedFiles += 1;
      }
    }
  };

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      await runWorker();
    }),
  );
  return summary;
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function runCli(): Promise<void> {
  const targetDir = process.argv[2];
  if (targetDir == undefined || targetDir.length === 0) {
    throw new Error("Usage: node web/precompressAssets.ts <directory>");
  }

  const resolvedDir = path.resolve(targetDir);
  const startMs = Date.now();
  const summary = await precompressAssets(resolvedDir);
  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);

  process.stdout.write(
    `Precompressed ${summary.processedFiles} assets in ${resolvedDir} (${elapsedSec}s): ` +
      `raw ${formatMiB(summary.originalBytes)}, ` +
      `br ${formatMiB(summary.brBytes)} (${summary.brFiles} files), ` +
      `gz ${formatMiB(summary.gzBytes)} (${summary.gzFiles} files), ` +
      `skipped ${summary.skippedFiles}.\n`,
  );
}

const invokedScript = process.argv[1];
if (invokedScript != undefined && path.basename(invokedScript) === "precompressAssets.ts") {
  runCli().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
