// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/
//
// This file incorporates work covered by the following copyright and
// permission notice:
//
//   Copyright 2019-2021 Cruise LLC
//
//   This source code is licensed under the Apache License, Version 2.0,
//   found at http://www.apache.org/licenses/LICENSE-2.0
//   You may not use this file except in compliance with the License.

import { FileReader, FileStream } from "@foxglove/studio-base/util/CachedFilelike";
import FetchReader from "@foxglove/studio-base/util/FetchReader";
import isDesktopApp from "@foxglove/studio-base/util/isDesktopApp";

const MAX_CLEAN_PROBE_BODY_BYTES = 1024;

type ParsedContentRange = {
  start?: number;
  end?: number;
  total: number;
};

function parseContentRange(header: string | undefined): ParsedContentRange | undefined {
  if (header == undefined) {
    return undefined;
  }
  const trimmed = header.trim();
  const rangeMatch = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(trimmed);
  if (rangeMatch?.[1] != undefined && rangeMatch[2] != undefined && rangeMatch[3] != undefined) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    const total = Number(rangeMatch[3]);
    if (
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      Number.isSafeInteger(total) &&
      start <= end &&
      end < total
    ) {
      return { start, end, total };
    }
    return undefined;
  }

  const unsatisfiedMatch = /^bytes\s+\*\/(\d+)$/i.exec(trimmed);
  if (unsatisfiedMatch?.[1] != undefined) {
    const total = Number(unsatisfiedMatch[1]);
    if (Number.isSafeInteger(total) && total >= 0) {
      return { total };
    }
  }

  return undefined;
}

function parseContentLength(header: string | undefined): number | undefined {
  if (header == undefined) {
    return undefined;
  }
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const size = Number(trimmed);
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}

function getIdentifier(headers: Headers): string | undefined {
  return headers.get("etag") ?? headers.get("last-modified") ?? undefined;
}

function hasByteRangeSupport(headers: Headers): boolean {
  return headers.get("accept-ranges")?.trim().toLowerCase() === "bytes";
}

function cancelResponseBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // Ignore cancellation failures from already-closed or mocked response bodies.
  }
}

// A file reader that reads from a remote HTTP URL, for usage in the browser (not for node.js).
export default class BrowserHttpReader implements FileReader {
  #url: string;

  public constructor(url: string) {
    this.#url = url;
  }

  public async open(signal?: AbortSignal): Promise<{ size: number; identifier?: string }> {
    // Probe file size & range support with a 1-byte Range request first so servers that support
    // HTTP Range requests (e.g. S3/TOS/CDN) return a tiny 206 with Content-Range instead of
    // starting an unranged 200 full-file transfer.
    // "no-store" forces an unconditional remote request.
    const controller = new AbortController();
    const response = await this.#fetchProbe(
      controller,
      signal,
      new Headers({ range: "bytes=0-0" }),
    );

    if (response.status === 206) {
      const contentRange = parseContentRange(response.headers.get("content-range") ?? undefined);
      if (contentRange?.start != undefined && contentRange.end != undefined) {
        if (contentRange.end - contentRange.start + 1 <= MAX_CLEAN_PROBE_BODY_BYTES) {
          cancelResponseBody(response);
        } else {
          controller.abort();
        }
        return {
          size: contentRange.total,
          identifier: getIdentifier(response.headers),
        };
      }

      // Server returned 206 (proving Range support) but Content-Range was omitted or did not
      // include the total size (e.g. CORS did not expose Content-Range). Fall back to an unranged
      // GET + abort probe to read Content-Length.
      const bodyLength = parseContentLength(response.headers.get("content-length") ?? undefined);
      if (bodyLength != undefined && bodyLength > MAX_CLEAN_PROBE_BODY_BYTES) {
        controller.abort();
      } else {
        cancelResponseBody(response);
      }
      return await this.#openWithUnrangedGet({ knownRangeSupport: true, signal });
    }

    if (response.status === 416) {
      cancelResponseBody(response);
      const contentRange = parseContentRange(response.headers.get("content-range") ?? undefined);
      if (contentRange && contentRange.start == undefined && contentRange.total === 0) {
        return {
          size: 0,
          identifier: getIdentifier(response.headers),
        };
      }
      // File may be empty with Content-Range hidden by CORS, or server rejected bytes=0-0.
      return await this.#openWithUnrangedGet({ knownRangeSupport: false, signal });
    }

    controller.abort();

    if (!response.ok) {
      throw new Error(
        `Fetching remote file failed. <${this.#url}> Status code: ${response.status}.`,
      );
    }

    // Server ignored Range and returned 200. If Accept-Ranges: bytes and Content-Length are
    // already exposed, use them without firing a duplicate unranged GET.
    if (hasByteRangeSupport(response.headers)) {
      const size = parseContentLength(response.headers.get("content-length") ?? undefined);
      if (size != undefined) {
        return {
          size,
          identifier: getIdentifier(response.headers),
        };
      }
    }

    // Some servers omit Accept-Ranges when a Range header is present. Fall back to an unranged
    // GET + abort probe so existing servers and CORS configurations do not regress.
    return await this.#openWithUnrangedGet({ knownRangeSupport: false, signal });
  }

  public fetch(offset: number, length: number): FileStream {
    const headers = new Headers({ range: `bytes=${offset}-${offset + (length - 1)}` });
    const reader = new FetchReader(this.#url, { headers }, (response) => {
      // A server can advertise ranges while returning the entire file. At a nonzero offset
      // accepting that body would silently return bytes from the beginning of the file.
      if (response.status !== 206 && offset !== 0) {
        throw new Error(`Remote server ignored byte range starting at ${offset}`);
      }
      const header = response.headers.get("content-range");
      if (response.status === 206 && header != undefined) {
        const parsed = parseContentRange(header);
        // Some servers return a range with an unknown total. The start must still match.
        const actualStart = parsed?.start ?? /^bytes\s+(\d+)-\d+\/\*$/i.exec(header.trim())?.[1];
        if (actualStart == undefined || Number(actualStart) !== offset) {
          throw new Error(`Unexpected Content-Range for offset ${offset}: ${header}`);
        }
      }
    });
    reader.read();
    return reader;
  }

  async #fetchProbe(
    controller: AbortController,
    signal?: AbortSignal,
    headers?: Headers,
  ): Promise<Response> {
    const abort = () => {
      controller.abort();
    };
    if (signal?.aborted === true) {
      abort();
    } else {
      signal?.addEventListener("abort", abort, { once: true });
    }
    try {
      return await fetch(this.#url, {
        signal: controller.signal,
        headers,
        cache: "no-store",
      });
    } catch (error) {
      let errMsg = `Fetching remote file failed. ${error}`;

      if (!isDesktopApp()) {
        errMsg +=
          "\n\nSometimes this is due to a CORS configuration error on the server. Make sure CORS is enabled.";
      }

      throw new Error(errMsg);
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  async #openWithUnrangedGet({
    knownRangeSupport,
    signal,
  }: {
    knownRangeSupport: boolean;
    signal?: AbortSignal;
  }): Promise<{ size: number; identifier?: string }> {
    // Make an unranged GET request and immediately cancel it after headers arrive. This is more
    // robust than HEAD because some servers (e.g. S3 presigned URLs) only permit GET.
    const controller = new AbortController();
    const response = await this.#fetchProbe(controller, signal);
    controller.abort();

    if (!response.ok) {
      throw new Error(
        `Fetching remote file failed. <${this.#url}> Status code: ${response.status}.`,
      );
    }
    if (!knownRangeSupport && !hasByteRangeSupport(response.headers)) {
      let errMsg =
        "Support for HTTP Range requests was not detected on the remote file.\n\nConfirm the resource has an 'Accept-Ranges: bytes' header.";

      if (!isDesktopApp()) {
        errMsg +=
          "\n\nSometimes this is due to a CORS configuration error on the server. Make sure CORS is enabled with Access-Control-Allow-Origin, and that Access-Control-Expose-Headers includes Accept-Ranges.";
      }

      throw new Error(errMsg);
    }
    const size = parseContentLength(response.headers.get("content-length") ?? undefined);
    if (size == undefined) {
      throw new Error(`Remote file is missing file size. <${this.#url}>`);
    }
    return {
      size,
      identifier: getIdentifier(response.headers),
    };
  }
}
