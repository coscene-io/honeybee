// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import { FileSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/file_pb";
import type { File as FileResource } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/file_pb";
import { ListFilesResponseSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/services/file_pb";
import { McapWriter } from "@mcap/core";

import { TempBuffer } from "@foxglove/mcap-support";

import {
  DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES,
  MCAP_TAIL_BYTES,
  isDirectMiniMcapEnabled,
  isMiniMcapFilename,
  isPlayableTimelineFile,
  parseIndexedMcapTail,
  probeDirectMiniMcapUrl,
  resolveDirectMiniMcapTarget,
  type DirectMiniMcapConsoleApi,
} from "./createDirectMiniMcapPlayer";

async function buildRealIndexedMcapBytes(): Promise<Uint8Array> {
  const buffer = new TempBuffer();
  const writer = new McapWriter({ writable: buffer, useChunks: true, useSummaryOffsets: true });
  await writer.start({ library: "test", profile: "ros2" });
  const schemaId = await writer.registerSchema({
    name: "std_msgs/msg/String",
    encoding: "ros2msg",
    data: new TextEncoder().encode("string data\n"),
  });
  const channelId = await writer.registerChannel({
    schemaId,
    topic: "/chatter",
    messageEncoding: "cdr",
    metadata: new Map(),
  });
  await writer.addMessage({
    channelId,
    sequence: 1,
    logTime: 1_700_000_000_000_000_000n,
    publishTime: 1_700_000_000_000_000_000n,
    data: new Uint8Array([0, 1, 2, 3]),
  });
  await writer.end();
  return buffer.get();
}

function buildUnindexedMcapTailBytes(): Uint8Array {
  const tail = new Uint8Array(MCAP_TAIL_BYTES);
  const view = new DataView(tail.buffer);
  tail[0] = 0x02; // Footer opcode
  view.setBigUint64(1, 20n, true); // Footer length
  view.setBigUint64(9, 0n, true); // summaryStart = 0 (unindexed)
  view.setBigUint64(17, 0n, true); // summaryOffsetStart = 0
  view.setUint32(25, 0, true); // summaryCrc
  tail.set([0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a], 29);
  return tail;
}

function makeFile(args: {
  name: string;
  filename: string;
  size: bigint;
  sha256?: string;
}): FileResource {
  return create(FileSchema, {
    name: args.name,
    filename: args.filename,
    size: args.size,
    sha256: args.sha256 ?? "abc123",
  });
}

function createRangeSupportingFetch(bytes: Uint8Array, totalSize = bytes.byteLength): typeof fetch {
  return jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const rangeHeader = headers.get("range");
    if (rangeHeader != undefined) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      if (!match) {
        return { status: 400, ok: false, headers: new Headers() } as Response;
      }
      const tailSlice = bytes.slice(bytes.byteLength - MCAP_TAIL_BYTES);
      return {
        status: 206,
        ok: true,
        headers: new Headers({
          "accept-ranges": "bytes",
          "content-length": String(tailSlice.byteLength),
        }),
        arrayBuffer: async () =>
          tailSlice.buffer.slice(tailSlice.byteOffset, tailSlice.byteOffset + tailSlice.byteLength),
      } as Response;
    }

    return {
      status: 200,
      ok: true,
      headers: new Headers({
        "accept-ranges": "bytes",
        "content-length": String(totalSize),
      }),
    } as Response;
  });
}

describe("createDirectMiniMcapPlayer helpers", () => {
  it("resolves enablement with URL param overriding app config", () => {
    expect(isDirectMiniMcapEnabled({ configEnabled: false })).toBe(false);
    expect(isDirectMiniMcapEnabled({ configEnabled: true })).toBe(true);
    expect(isDirectMiniMcapEnabled({ params: { directMiniMcap: "1" }, configEnabled: false })).toBe(
      true,
    );
    expect(
      isDirectMiniMcapEnabled({ params: { directMiniMcap: "true" }, configEnabled: false }),
    ).toBe(true);
    expect(isDirectMiniMcapEnabled({ params: { directMiniMcap: "0" }, configEnabled: true })).toBe(
      false,
    );
    expect(
      isDirectMiniMcapEnabled({ params: { directMiniMcap: "false" }, configEnabled: true }),
    ).toBe(false);
  });

  it("identifies mini.mcap and playable timeline files accurately", () => {
    expect(isMiniMcapFilename("mini.mcap")).toBe(true);
    expect(isMiniMcapFilename("session.mini.mcap")).toBe(true);
    expect(isMiniMcapFilename("nested/dir/process.MINI.MCAP")).toBe(true);
    expect(isMiniMcapFilename("session.mcap")).toBe(false);
    expect(isMiniMcapFilename("mymini.mcap")).toBe(false);
    expect(isMiniMcapFilename("session.mini.mcap.bak")).toBe(false);
    expect(isMiniMcapFilename("dir/")).toBe(false);

    expect(isPlayableTimelineFile("session.mcap")).toBe(true);
    expect(isPlayableTimelineFile("session.mini.mcap")).toBe(true);
    expect(isPlayableTimelineFile("drive.bag")).toBe(true);
    expect(isPlayableTimelineFile("robot.log")).toBe(true);
    expect(isPlayableTimelineFile("metadata.json")).toBe(false);
    expect(isPlayableTimelineFile("thumbnail.jpg")).toBe(false);
    expect(isPlayableTimelineFile("sub/")).toBe(false);
  });

  it("parses real indexed MCAP tails and rejects unindexed or corrupt tails", async () => {
    const indexedMcap = await buildRealIndexedMcapBytes();
    const indexedTail = indexedMcap.slice(indexedMcap.byteLength - MCAP_TAIL_BYTES);
    expect(parseIndexedMcapTail(indexedTail)).toEqual({ valid: true, indexed: true });

    const unindexedTail = buildUnindexedMcapTailBytes();
    expect(parseIndexedMcapTail(unindexedTail)).toMatchObject({ valid: true, indexed: false });

    const badMagic = new Uint8Array(indexedTail);
    badMagic[badMagic.byteLength - 1] = 0x00;
    expect(parseIndexedMcapTail(badMagic)).toMatchObject({ valid: false, indexed: false });
  });
});

describe("probeDirectMiniMcapUrl", () => {
  it("succeeds for an indexed MCAP supporting Accept-Ranges and HTTP 206", async () => {
    const mcapBytes = await buildRealIndexedMcapBytes();
    const fetchFn = createRangeSupportingFetch(mcapBytes);

    const result = await probeDirectMiniMcapUrl({
      url: "https://storage.example.com/session.mini.mcap?sig=ok",
      maxFileSizeBytes: DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES,
      fetchFn,
    });

    expect(result).toEqual({ ok: true, sizeBytes: mcapBytes.byteLength });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("rejects when Accept-Ranges: bytes is not exposed", async () => {
    const fetchFn = jest.fn().mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers({ "content-length": "1024" }),
    }) as unknown as typeof fetch;

    const result = await probeDirectMiniMcapUrl({
      url: "https://storage.example.com/session.mini.mcap?sig=nocors",
      maxFileSizeBytes: DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES,
      fetchFn,
    });

    expect(result).toMatchObject({ ok: false, reason: "probe-failed" });
  });

  it("rejects when Content-Length exceeds maxFileSizeBytes", async () => {
    const fetchFn = jest.fn().mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers({
        "accept-ranges": "bytes",
        "content-length": String(DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES + 1),
      }),
    }) as unknown as typeof fetch;

    const result = await probeDirectMiniMcapUrl({
      url: "https://storage.example.com/huge.mini.mcap?sig=ok",
      maxFileSizeBytes: DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES,
      fetchFn,
    });

    expect(result).toMatchObject({ ok: false, reason: "file-size-exceeded" });
  });

  it("cancels body and rejects when Range request returns HTTP 200 instead of 206", async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        headers: new Headers({
          "accept-ranges": "bytes",
          "content-length": "4096",
        }),
      })
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        headers: new Headers({ "content-length": "4096" }),
        body: { cancel },
      }) as unknown as typeof fetch;

    const result = await probeDirectMiniMcapUrl({
      url: "https://storage.example.com/no-range.mini.mcap?sig=ok",
      maxFileSizeBytes: DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES,
      fetchFn,
    });

    expect(result).toMatchObject({ ok: false, reason: "probe-failed" });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects unindexed MCAP files so McapIterableSource does not download the whole file", async () => {
    const unindexedTail = buildUnindexedMcapTailBytes();
    const fetchFn = createRangeSupportingFetch(unindexedTail, 1024 * 1024);

    const result = await probeDirectMiniMcapUrl({
      url: "https://storage.example.com/unindexed.mini.mcap?sig=ok",
      maxFileSizeBytes: DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES,
      fetchFn,
    });

    expect(result).toMatchObject({ ok: false, reason: "probe-failed" });
  });
});

describe("resolveDirectMiniMcapTarget", () => {
  const recordName = "warehouses/w1/projects/p1/records/r1";
  const miniFileName = `${recordName}/files/session.mini.mcap`;
  const preSignedUrl = "https://storage.example.com/session.mini.mcap?X-Signature=test";

  function makeConsoleApi(
    overrides: Partial<DirectMiniMcapConsoleApi> = {},
  ): DirectMiniMcapConsoleApi {
    return {
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            makeFile({ name: miniFileName, filename: "session.mini.mcap", size: 4096n }),
            makeFile({
              name: `${recordName}/files/metadata.json`,
              filename: "metadata.json",
              size: 128n,
            }),
          ],
          nextPageToken: "",
          totalSize: 2n,
        }),
      ),
      getFile: jest
        .fn()
        .mockResolvedValue(
          makeFile({ name: miniFileName, filename: "session.mini.mcap", size: 4096n }),
        ),
      generateFileDownloadUrl: jest.fn().mockResolvedValue({ preSignedUrl }),
      ...overrides,
    };
  }

  it("resolves a single mini.mcap in a record (ignoring non-playable sidecar files)", async () => {
    const mcapBytes = await buildRealIndexedMcapBytes();
    const fetchFn = createRangeSupportingFetch(mcapBytes);
    const consoleApi = makeConsoleApi();

    const resolution = await resolveDirectMiniMcapTarget({
      consoleApi,
      externalInitConfig: { files: [{ recordName }], recordId: "r1", projectId: "p1" },
      enabled: true,
      fetchFn,
    });

    expect(resolution).toEqual({
      status: "ready",
      target: {
        fileName: miniFileName,
        displayName: "session.mini.mcap",
        sizeBytes: mcapBytes.byteLength,
        preSignedUrl,
      },
    });
    expect(consoleApi.listFiles).toHaveBeenCalledWith({
      parent: recordName,
      pageSize: 1000,
      filter: 'recursive="true"',
      currentPage: 0,
    });
  });

  it("resolves an explicit single mini.mcap entry via getFile without listing the record", async () => {
    const mcapBytes = await buildRealIndexedMcapBytes();
    const fetchFn = createRangeSupportingFetch(mcapBytes);
    const consoleApi = makeConsoleApi();

    const resolution = await resolveDirectMiniMcapTarget({
      consoleApi,
      externalInitConfig: {
        files: [{ filename: miniFileName }],
        targetFileName: miniFileName,
      },
      enabled: true,
      fetchFn,
    });

    expect(resolution).toMatchObject({
      status: "ready",
      target: { fileName: miniFileName, preSignedUrl },
    });
    expect(consoleApi.getFile).toHaveBeenCalledWith({ name: miniFileName });
    expect(consoleApi.listFiles).not.toHaveBeenCalled();
  });

  it("falls back when profile=raw is requested", async () => {
    const consoleApi = makeConsoleApi();

    const resolution = await resolveDirectMiniMcapTarget({
      consoleApi,
      params: { profile: "raw" },
      externalInitConfig: { files: [{ recordName }] },
      enabled: true,
    });

    expect(resolution).toEqual({ status: "fallback", reason: "raw-profile-requested" });
    expect(consoleApi.listFiles).not.toHaveBeenCalled();
  });

  it("falls back for shadow/jobRun mode or multi-file playback", async () => {
    const consoleApi = makeConsoleApi();

    expect(
      await resolveDirectMiniMcapTarget({
        consoleApi,
        externalInitConfig: {
          jobRunsId: "jr1",
          files: [
            { jobRunsName: "warehouses/w1/projects/p1/workflowRuns/wf1/jobRuns/jr1", recordName },
          ],
        },
        enabled: true,
      }),
    ).toMatchObject({ status: "fallback", reason: "unsupported-playback-mode" });

    expect(
      await resolveDirectMiniMcapTarget({
        consoleApi,
        externalInitConfig: {
          files: [{ filename: miniFileName }, { filename: `${recordName}/files/b.mini.mcap` }],
        },
        enabled: true,
      }),
    ).toMatchObject({ status: "fallback", reason: "unsupported-playback-mode" });
  });

  it("falls back when a record has both raw .mcap and .mini.mcap", async () => {
    const consoleApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            makeFile({
              name: `${recordName}/files/session.mcap`,
              filename: "session.mcap",
              size: 8192n,
            }),
            makeFile({ name: miniFileName, filename: "session.mini.mcap", size: 4096n }),
          ],
          nextPageToken: "",
          totalSize: 2n,
        }),
      ),
    });

    const resolution = await resolveDirectMiniMcapTarget({
      consoleApi,
      externalInitConfig: { files: [{ recordName }] },
      enabled: true,
    });

    expect(resolution).toMatchObject({ status: "fallback", reason: "multiple-playable-files" });
    expect(consoleApi.generateFileDownloadUrl).not.toHaveBeenCalled();
  });

  it("falls back when a record has multiple .mini.mcap files or only raw .mcap", async () => {
    const multiMiniApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            makeFile({
              name: `${recordName}/files/a.mini.mcap`,
              filename: "a.mini.mcap",
              size: 1024n,
            }),
            makeFile({
              name: `${recordName}/files/b.mini.mcap`,
              filename: "b.mini.mcap",
              size: 1024n,
            }),
          ],
          nextPageToken: "",
          totalSize: 2n,
        }),
      ),
    });

    expect(
      await resolveDirectMiniMcapTarget({
        consoleApi: multiMiniApi,
        externalInitConfig: { files: [{ recordName }] },
        enabled: true,
      }),
    ).toMatchObject({ status: "fallback", reason: "multiple-playable-files" });

    const rawOnlyApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            makeFile({ name: `${recordName}/files/raw.mcap`, filename: "raw.mcap", size: 1024n }),
          ],
          nextPageToken: "",
          totalSize: 1n,
        }),
      ),
    });

    expect(
      await resolveDirectMiniMcapTarget({
        consoleApi: rawOnlyApi,
        externalInitConfig: { files: [{ recordName }] },
        enabled: true,
      }),
    ).toMatchObject({ status: "fallback", reason: "no-mini-mcap" });
  });

  it("falls back when file listing is paginated/truncated", async () => {
    const consoleApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [makeFile({ name: miniFileName, filename: "session.mini.mcap", size: 4096n })],
          nextPageToken: "page-2",
          totalSize: 1500n,
        }),
      ),
    });

    const resolution = await resolveDirectMiniMcapTarget({
      consoleApi,
      externalInitConfig: { files: [{ recordName }] },
      enabled: true,
    });

    expect(resolution).toMatchObject({ status: "fallback", reason: "record-files-truncated" });
  });

  it("falls back before signing when metadata size exceeds threshold", async () => {
    const consoleApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            makeFile({
              name: miniFileName,
              filename: "session.mini.mcap",
              size: BigInt(DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES + 1),
            }),
          ],
          nextPageToken: "",
          totalSize: 1n,
        }),
      ),
    });

    const resolution = await resolveDirectMiniMcapTarget({
      consoleApi,
      externalInitConfig: { files: [{ recordName }] },
      enabled: true,
    });

    expect(resolution).toMatchObject({ status: "fallback", reason: "file-size-exceeded" });
    expect(consoleApi.generateFileDownloadUrl).not.toHaveBeenCalled();
  });

  it("falls back cleanly when generateFileDownloadUrl fails", async () => {
    const consoleApi = makeConsoleApi({
      generateFileDownloadUrl: jest.fn().mockRejectedValue(new Error("PermissionDenied")),
    });

    const resolution = await resolveDirectMiniMcapTarget({
      consoleApi,
      externalInitConfig: { files: [{ recordName }] },
      enabled: true,
    });

    expect(resolution).toMatchObject({ status: "fallback", reason: "presign-failed" });
  });
});
