// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import {
  DEFAULT_BROTLI_QUALITY,
  DEFAULT_GZIP_LEVEL,
  DEFAULT_MIN_BYTES,
  EXCLUDED_FILENAMES,
  precompressAssets,
} from "../web/precompressAssets";

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

describe("precompressAssets", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "honeybee-precompress-"));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("precompresses hashed bundles and skips mutable files outside the Caddy route", async () => {
    const jsPayload = Buffer.from(
      `export const message = ${JSON.stringify("coScene visualization bundle ".repeat(200))};\n`,
    );
    const cssPayload = Buffer.from(
      ".studio-panel { display: flex; flex-direction: column; }\n".repeat(40),
    );
    // Synthetic WASM header + repeated structured payload representing compressible bytecode.
    const wasmPayload = Buffer.concat([
      Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
      Buffer.from("wasm-section-payload-".repeat(120)),
    ]);
    const svgPayload = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg">${'<path d="M0 0 L10 10 Z"/>'.repeat(50)}</svg>`,
    );
    const htmlPayload = Buffer.from(
      `<!doctype html><html><body>${"<div>coScene</div>".repeat(40)}</body></html>`,
    );
    const mapPayload = Buffer.from(
      JSON.stringify({
        version: 3,
        sources: Array.from({ length: 40 }, (_, i) => `src/f${i}.ts`),
      }) ?? "",
    );
    const jsonPayload = Buffer.from(
      JSON.stringify({
        items: Array.from({ length: 50 }, (_, i) => ({ id: i, name: "topic" })),
      }) ?? "",
    );

    const nestedDir = path.join(tempDir, "nested");
    await fs.mkdir(nestedDir, { recursive: true });

    const files = new Map<string, Buffer>([
      [path.join(tempDir, "main.0123456789abcdef.js"), jsPayload],
      [path.join(tempDir, "styles.0123456789abcdef.css"), cssPayload],
      [path.join(tempDir, "a1b2c3d4e5f67890.wasm"), wasmPayload],
      [path.join(nestedDir, "main.0123456789abcdef.js.map"), mapPayload],
    ]);
    const mutable = new Map<string, Buffer>([
      [path.join(tempDir, "keenon.svg"), svgPayload],
      [path.join(tempDir, "index.html"), htmlPayload],
      [path.join(nestedDir, "manifest.json"), jsonPayload],
      [path.join(tempDir, "app.js"), jsPayload],
    ]);

    for (const [filePath, payload] of [...files, ...mutable]) {
      await fs.writeFile(filePath, payload);
    }

    const summary = await precompressAssets(tempDir);

    for (const filePath of mutable.keys()) {
      expect(await exists(`${filePath}.br`)).toBe(false);
      expect(await exists(`${filePath}.gz`)).toBe(false);
    }
    expect(summary.processedFiles).toBe(files.size);
    expect(summary.brFiles).toBe(files.size);
    expect(summary.gzFiles).toBe(files.size);
    expect(summary.brBytes).toBeLessThan(summary.originalBytes);
    expect(summary.gzBytes).toBeLessThan(summary.originalBytes);
    expect(summary.brBytes).toBeLessThan(summary.gzBytes);

    for (const [filePath, payload] of files) {
      // Original file remains untouched (required by Caddy file_server).
      expect(await fs.readFile(filePath)).toEqual(payload);

      const brBytes = await fs.readFile(`${filePath}.br`);
      const gzBytes = await fs.readFile(`${filePath}.gz`);
      expect(brBytes.length).toBeLessThan(payload.length);
      expect(gzBytes.length).toBeLessThan(payload.length);
      expect(zlib.brotliDecompressSync(brBytes)).toEqual(payload);
      expect(zlib.gunzipSync(gzBytes)).toEqual(payload);
    }
  });

  it("excludes cos-config.js and removes any stale cos-config.js sidecars", async () => {
    const cosConfigPath = path.join(tempDir, "cos-config.js");
    const staleBrPath = `${cosConfigPath}.br`;
    const staleGzPath = `${cosConfigPath}.gz`;

    await fs.writeFile(
      cosConfigPath,
      `window.cosConfig = Object.assign({}, window.cosConfig, ${JSON.stringify({
        endpoint: "https://example.invalid",
        padding: "x".repeat(1024),
      })});\n`,
    );
    await fs.writeFile(staleBrPath, Buffer.from("stale-br"));
    await fs.writeFile(staleGzPath, Buffer.from("stale-gz"));

    const summary = await precompressAssets(tempDir);

    expect(EXCLUDED_FILENAMES.has("cos-config.js")).toBe(true);
    expect(summary.processedFiles).toBe(0);
    expect(summary.brFiles).toBe(0);
    expect(summary.gzFiles).toBe(0);
    expect(await exists(cosConfigPath)).toBe(true);
    expect(await exists(staleBrPath)).toBe(false);
    expect(await exists(staleGzPath)).toBe(false);
  });

  it("skips small files, non-compressible extensions, and incompressible payloads", async () => {
    const versionJsonPath = path.join(tempDir, "_version.json");
    const pngPath = path.join(tempDir, "preview.png");
    const randomJsPath = path.join(tempDir, "random.0123456789abcdef.js");

    await fs.writeFile(versionJsonPath, '{"commit":"abc","tag":"v1"}\n');
    await fs.writeFile(pngPath, Buffer.alloc(2048, 0x42));
    // High-entropy random bytes do not shrink under gzip/brotli.
    await fs.writeFile(randomJsPath, crypto.randomBytes(2048));

    const summary = await precompressAssets(tempDir);

    expect(DEFAULT_MIN_BYTES).toBeGreaterThan(0);
    expect(DEFAULT_BROTLI_QUALITY).toBeGreaterThanOrEqual(6);
    expect(DEFAULT_GZIP_LEVEL).toBe(zlib.constants.Z_BEST_COMPRESSION);

    // _version.json (< minBytes) and preview.png (non-compressible) are skipped.
    // random.js is scanned & attempted, but produces neither .br nor .gz since neither shrinks it.
    expect(summary.processedFiles).toBe(1);
    expect(summary.brFiles).toBe(0);
    expect(summary.gzFiles).toBe(0);
    expect(await exists(`${versionJsonPath}.br`)).toBe(false);
    expect(await exists(`${versionJsonPath}.gz`)).toBe(false);
    expect(await exists(`${pngPath}.br`)).toBe(false);
    expect(await exists(`${pngPath}.gz`)).toBe(false);
    expect(await exists(`${randomJsPath}.br`)).toBe(false);
    expect(await exists(`${randomJsPath}.gz`)).toBe(false);
  });

  it("removes stale variants when a rebuilt bundle drops below the size threshold", async () => {
    const file = path.join(tempDir, "bundle.0123456789abcdef.js");
    await fs.writeFile(file, "export const example = 42;".repeat(200));
    await precompressAssets(tempDir);
    expect(await exists(`${file}.br`)).toBe(true);
    expect(await exists(`${file}.gz`)).toBe(true);

    await fs.writeFile(file, "42;");
    await precompressAssets(tempDir);
    expect(await exists(`${file}.br`)).toBe(false);
    expect(await exists(`${file}.gz`)).toBe(false);
  });

  it("runs directly via node CLI as invoked by the Dockerfile", async () => {
    const bundlePath = path.join(tempDir, "app.0123456789abcdef.js");
    const cosConfigPath = path.join(tempDir, "cos-config.js");
    const content = `console.debug(${JSON.stringify("honeybee ".repeat(300))});\n`;
    await fs.writeFile(bundlePath, content);
    await fs.writeFile(cosConfigPath, content);

    const scriptPath = path.resolve(__dirname, "../web/precompressAssets.ts");
    const stdout = execFileSync(
      process.execPath,
      ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", scriptPath, tempDir],
      {
        encoding: "utf8",
      },
    );

    expect(stdout).toContain("Precompressed 1 assets");
    expect(await exists(`${bundlePath}.br`)).toBe(true);
    expect(await exists(`${bundlePath}.gz`)).toBe(true);
    expect(await exists(`${cosConfigPath}.br`)).toBe(false);
    expect(await exists(`${cosConfigPath}.gz`)).toBe(false);

    // Re-running on an already precompressed directory must not double-compress sidecars.
    const secondSummary = await precompressAssets(tempDir);
    expect(secondSummary.processedFiles).toBe(1);
    expect(await exists(`${bundlePath}.br.gz`)).toBe(false);
    expect(await exists(`${bundlePath}.gz.br`)).toBe(false);
  });
});

describe("web/Caddyfile compression and caching configuration", () => {
  let caddyfile: string;

  beforeAll(async () => {
    caddyfile = await fs.readFile(path.resolve(__dirname, "../web/Caddyfile"), "utf8");
  });

  it("rewrites missing assets to the revalidated SPA entry before matching immutable files", () => {
    expect(caddyfile).toContain("route {");
    const rewrite = caddyfile.indexOf("try_files {path} /index.html");
    expect(rewrite).toBeGreaterThan(-1);
    expect(caddyfile.indexOf('header Cache-Control "no-cache"')).toBeGreaterThan(rewrite);
    expect(
      caddyfile.indexOf('header @hashedAssets Cache-Control "public, max-age=31536000, immutable"'),
    ).toBeGreaterThan(rewrite);
    expect(caddyfile).toContain("header @hashedAssets ?Vary Accept-Encoding");
    expect(caddyfile).toContain("file_server @hashedAssets {");
    expect(caddyfile).toContain("precompressed br gzip");
  });

  it("only marks hashed assets immutable", () => {
    const regexMatch = /@hashedAssets\s+path_regexp\s+(\S+)/.exec(caddyfile);
    const pattern = regexMatch?.[1];
    expect(pattern).toBeDefined();
    const hashedRegex = new RegExp(pattern!);

    // Content-hashed rspack bundles, workers, source maps, and asset/resource files match:
    for (const shouldMatch of [
      "/main.0123456789abcdef0123.js",
      "/9358.a1b2c3d4e5f67890.js",
      "/ts.worker.a1b2c3d4e5f67890.js",
      "/main.0123456789abcdef0123.js.map",
      "/a1b2c3d4e5f67890abcd.wasm",
      "/assets/a1b2c3d4e5f67890abcd.wasm",
      "/styles.a1b2c3d4e5f67890.css",
    ]) {
      expect(hashedRegex.test(shouldMatch)).toBe(true);
    }

    // Mutable or unhashed files MUST NOT receive `immutable`:
    for (const shouldNotMatch of [
      "/index.html",
      "/cos-config.js",
      "/_version.json",
      "/sw.js",
      "/main.js",
      "/logo-light.svg",
      "/keenon.svg",
      "/supor.ico",
    ]) {
      expect(hashedRegex.test(shouldNotMatch)).toBe(false);
    }
  });
});
