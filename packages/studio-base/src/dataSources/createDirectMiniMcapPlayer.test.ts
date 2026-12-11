// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import { FileSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/file_pb";
import type { File as FileResource } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/resources/file_pb";
import {
  GenerateFileDownloadUrlResponseSchema,
  ListFilesResponseSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/services/file_pb";

import {
  DEFAULT_DIRECT_MINI_MCAP_MAX_BYTES,
  MCAP_TAIL_BYTES,
  isDirectMiniMcapEnabled,
  isMiniMcapFilename,
  isPairedRawAndMiniMcap,
  isPlayableTimelineFile,
  isRawMcapFilename,
  presignDirectMiniMcapCandidates,
  resolveDirectMiniMcapCandidates,
  type DirectMiniMcapConsoleApi,
  type DirectMiniMcapResolution,
} from "./createDirectMiniMcapPlayer";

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

async function resolveAndPresign(
  args: Parameters<typeof resolveDirectMiniMcapCandidates>[0],
): Promise<DirectMiniMcapResolution> {
  const candidates = await resolveDirectMiniMcapCandidates(args);
  if (candidates.status === "fallback") {
    return candidates;
  }
  return await presignDirectMiniMcapCandidates({
    consoleApi: args.consoleApi,
    candidates: candidates.candidates,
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

  it("identifies mini.mcap, raw .mcap, paired files, and playable timeline files accurately", () => {
    expect(isMiniMcapFilename("mini.mcap")).toBe(true);
    expect(isMiniMcapFilename("session.mini.mcap")).toBe(true);
    expect(isMiniMcapFilename("HY-CJ-260721-10-P2-27-VBR-crf-23-full.mini.mcap")).toBe(true);
    expect(isMiniMcapFilename("nested/dir/process.MINI.MCAP")).toBe(true);
    expect(isMiniMcapFilename("session.mcap")).toBe(false);
    expect(isMiniMcapFilename("mymini.mcap")).toBe(false);
    expect(isMiniMcapFilename("session.mini.mcap.bak")).toBe(false);
    expect(isMiniMcapFilename("dir/")).toBe(false);

    expect(isRawMcapFilename("HY-CJ-260721-10-P2-27.mcap")).toBe(true);
    expect(isRawMcapFilename("nested/session.MCAP")).toBe(true);
    expect(isRawMcapFilename("session.mini.mcap")).toBe(false);
    expect(isRawMcapFilename("mini.mcap")).toBe(false);
    expect(isRawMcapFilename("dir/")).toBe(false);

    expect(
      isPairedRawAndMiniMcap(
        "HY-CJ-260721-10-P2-27.mcap",
        "HY-CJ-260721-10-P2-27-VBR-crf-23-full.mini.mcap",
      ),
    ).toBe(true);
    expect(isPairedRawAndMiniMcap("session.mcap", "session.mini.mcap")).toBe(true);
    expect(isPairedRawAndMiniMcap("sub/drive.MCAP", "sub/drive-VBR-crf-23-full.MINI.MCAP")).toBe(
      true,
    );
    expect(isPairedRawAndMiniMcap("session.mcap", "session2.mini.mcap")).toBe(false);
    expect(isPairedRawAndMiniMcap("session.mcap", "other-VBR.mini.mcap")).toBe(false);
    expect(isPairedRawAndMiniMcap("session.mcap", "mini.mcap")).toBe(false);
    expect(isPairedRawAndMiniMcap("session.mcap", "session-.mini.mcap")).toBe(false);
    expect(isPairedRawAndMiniMcap("a/session.mcap", "b/session.mini.mcap")).toBe(false);

    expect(isPlayableTimelineFile("session.mcap")).toBe(true);
    expect(isPlayableTimelineFile("session.mini.mcap")).toBe(true);
    expect(isPlayableTimelineFile("drive.bag")).toBe(true);
    expect(isPlayableTimelineFile("robot.log")).toBe(true);
    expect(isPlayableTimelineFile("metadata.yaml")).toBe(false);
    expect(isPlayableTimelineFile("metadata.json")).toBe(false);
    expect(isPlayableTimelineFile("thumbnail.jpg")).toBe(false);
    expect(isPlayableTimelineFile("autolabel/")).toBe(false);
    expect(isPlayableTimelineFile("autolabel/result.json")).toBe(false);
  });
});

describe("resolveDirectMiniMcapCandidates and presignDirectMiniMcapCandidates", () => {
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
      generateFileDownloadUrl: jest
        .fn()
        .mockResolvedValue(create(GenerateFileDownloadUrlResponseSchema, { preSignedUrl })),
      ...overrides,
    };
  }

  it("resolves a single mini.mcap in a record (ignoring non-playable sidecar files)", async () => {
    const consoleApi = makeConsoleApi();

    const resolution = await resolveAndPresign({
      consoleApi,
      externalInitConfig: { files: [{ recordName }], recordId: "r1", projectId: "p1" },
      enabled: true,
    });

    expect(resolution).toEqual({
      status: "ready",
      target: {
        fileName: miniFileName,
        displayName: "session.mini.mcap",
        sizeBytes: 4096,
        preSignedUrl,
        pairedRawFile: undefined,
      },
    });
    expect(consoleApi.listFiles).toHaveBeenCalledWith({
      parent: recordName,
      pageSize: 1000,
      filter: 'recursive="true"',
      currentPage: 0,
    });
  });

  it("resolves paired <stem>.mcap + <stem>-VBR-crf-23-full.mini.mcap alongside metadata.yaml and autolabel/", async () => {
    const rawName = `${recordName}/files/HY-CJ-260721-10-P2-27.mcap`;
    const pairedMiniName = `${recordName}/files/HY-CJ-260721-10-P2-27-VBR-crf-23-full.mini.mcap`;
    const rawUrl = "https://storage.example.com/HY-CJ-260721-10-P2-27.mcap?sig=raw";
    const miniUrl =
      "https://storage.example.com/HY-CJ-260721-10-P2-27-VBR-crf-23-full.mini.mcap?sig=mini";

    const consoleApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            makeFile({
              name: rawName,
              filename: "HY-CJ-260721-10-P2-27.mcap",
              // 701.64 MB — paired raw file is NOT capped by the 500 MiB mini limit
              size: 735_721_472n,
            }),
            makeFile({
              name: pairedMiniName,
              filename: "HY-CJ-260721-10-P2-27-VBR-crf-23-full.mini.mcap",
              size: 51_380_224n,
            }),
            makeFile({
              name: `${recordName}/files/metadata.yaml`,
              filename: "metadata.yaml",
              size: 2099n,
            }),
            makeFile({
              name: `${recordName}/files/autolabel/`,
              filename: "autolabel/",
              size: 0n,
            }),
            makeFile({
              name: `${recordName}/files/autolabel/labels.json`,
              filename: "autolabel/labels.json",
              size: 512n,
            }),
          ],
          nextPageToken: "",
          totalSize: 5n,
        }),
      ),
      generateFileDownloadUrl: jest.fn(async ({ file }) =>
        create(GenerateFileDownloadUrlResponseSchema, {
          preSignedUrl: file?.name === rawName ? rawUrl : miniUrl,
        }),
      ),
    });

    const resolution = await resolveAndPresign({
      consoleApi,
      externalInitConfig: { files: [{ recordName }] },
      enabled: true,
    });

    expect(resolution).toEqual({
      status: "ready",
      target: {
        fileName: pairedMiniName,
        displayName: "HY-CJ-260721-10-P2-27-VBR-crf-23-full.mini.mcap",
        sizeBytes: 51_380_224,
        preSignedUrl: miniUrl,
        pairedRawFile: {
          fileName: rawName,
          displayName: "HY-CJ-260721-10-P2-27.mcap",
          sizeBytes: 735_721_472,
          preSignedUrl: rawUrl,
        },
      },
    });
    expect(consoleApi.generateFileDownloadUrl).toHaveBeenCalledTimes(2);
  });

  it("fails closed when paired raw presigning fails or raw metadata size is invalid", async () => {
    const rawName = `${recordName}/files/session.mcap`;
    const presignFailApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            makeFile({ name: rawName, filename: "session.mcap", size: 8192n }),
            makeFile({ name: miniFileName, filename: "session.mini.mcap", size: 4096n }),
          ],
          nextPageToken: "",
          totalSize: 2n,
        }),
      ),
      generateFileDownloadUrl: jest.fn(async ({ file }) => {
        if (file?.name === rawName) {
          throw new Error("Raw file presign denied");
        }
        return create(GenerateFileDownloadUrlResponseSchema, { preSignedUrl });
      }),
    });

    expect(
      await resolveAndPresign({
        consoleApi: presignFailApi,
        externalInitConfig: { files: [{ recordName }] },
        enabled: true,
      }),
    ).toMatchObject({ status: "fallback", reason: "presign-failed" });

    const invalidRawSizeApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            makeFile({ name: rawName, filename: "session.mcap", size: 0n }),
            makeFile({ name: miniFileName, filename: "session.mini.mcap", size: 4096n }),
          ],
          nextPageToken: "",
          totalSize: 2n,
        }),
      ),
    });

    expect(
      await resolveAndPresign({
        consoleApi: invalidRawSizeApi,
        externalInitConfig: { files: [{ recordName }] },
        enabled: true,
      }),
    ).toMatchObject({ status: "fallback", reason: "invalid-file-size" });
    expect(invalidRawSizeApi.generateFileDownloadUrl).not.toHaveBeenCalled();
  });

  it("resolves an explicit single mini.mcap entry via getFile without listing the record", async () => {
    const consoleApi = makeConsoleApi();

    const resolution = await resolveAndPresign({
      consoleApi,
      externalInitConfig: {
        files: [{ filename: miniFileName }],
        targetFileName: miniFileName,
      },
      enabled: true,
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

    const resolution = await resolveAndPresign({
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
      await resolveAndPresign({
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
      await resolveAndPresign({
        consoleApi,
        externalInitConfig: {
          files: [{ filename: miniFileName }, { filename: `${recordName}/files/b.mini.mcap` }],
        },
        enabled: true,
      }),
    ).toMatchObject({ status: "fallback", reason: "unsupported-playback-mode" });
  });

  it("falls back when a record has unpaired .mcap + .mini.mcap, multiple .mcap, or multiple .mini.mcap", async () => {
    const unpairedApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            makeFile({
              name: `${recordName}/files/drive-a.mcap`,
              filename: "drive-a.mcap",
              size: 8192n,
            }),
            makeFile({
              name: `${recordName}/files/drive-b.mini.mcap`,
              filename: "drive-b.mini.mcap",
              size: 4096n,
            }),
          ],
          nextPageToken: "",
          totalSize: 2n,
        }),
      ),
    });

    expect(
      await resolveAndPresign({
        consoleApi: unpairedApi,
        externalInitConfig: { files: [{ recordName }] },
        enabled: true,
      }),
    ).toMatchObject({ status: "fallback", reason: "multiple-playable-files" });
    expect(unpairedApi.generateFileDownloadUrl).not.toHaveBeenCalled();

    const threeFilesApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            makeFile({
              name: `${recordName}/files/session.mcap`,
              filename: "session.mcap",
              size: 8192n,
            }),
            makeFile({ name: miniFileName, filename: "session.mini.mcap", size: 4096n }),
            makeFile({
              name: `${recordName}/files/extra.mcap`,
              filename: "extra.mcap",
              size: 8192n,
            }),
          ],
          nextPageToken: "",
          totalSize: 3n,
        }),
      ),
    });

    expect(
      await resolveAndPresign({
        consoleApi: threeFilesApi,
        externalInitConfig: { files: [{ recordName }] },
        enabled: true,
      }),
    ).toMatchObject({ status: "fallback", reason: "multiple-playable-files" });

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
      await resolveAndPresign({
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
      await resolveAndPresign({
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

    const resolution = await resolveAndPresign({
      consoleApi,
      externalInitConfig: { files: [{ recordName }] },
      enabled: true,
    });

    expect(resolution).toMatchObject({ status: "fallback", reason: "record-files-truncated" });
  });

  it("falls back before signing when metadata size exceeds threshold or is smaller than MCAP tail", async () => {
    const oversizedApi = makeConsoleApi({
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

    expect(
      await resolveAndPresign({
        consoleApi: oversizedApi,
        externalInitConfig: { files: [{ recordName }] },
        enabled: true,
      }),
    ).toMatchObject({ status: "fallback", reason: "file-size-exceeded" });
    expect(oversizedApi.generateFileDownloadUrl).not.toHaveBeenCalled();

    const tinyApi = makeConsoleApi({
      listFiles: jest.fn().mockResolvedValue(
        create(ListFilesResponseSchema, {
          files: [
            makeFile({
              name: miniFileName,
              filename: "session.mini.mcap",
              size: BigInt(MCAP_TAIL_BYTES - 1),
            }),
          ],
          nextPageToken: "",
          totalSize: 1n,
        }),
      ),
    });

    expect(
      await resolveAndPresign({
        consoleApi: tinyApi,
        externalInitConfig: { files: [{ recordName }] },
        enabled: true,
      }),
    ).toMatchObject({ status: "fallback", reason: "invalid-file-size" });
    expect(tinyApi.generateFileDownloadUrl).not.toHaveBeenCalled();
  });

  it("falls back cleanly when generateFileDownloadUrl fails", async () => {
    const consoleApi = makeConsoleApi({
      generateFileDownloadUrl: jest.fn().mockRejectedValue(new Error("PermissionDenied")),
    });

    const resolution = await resolveAndPresign({
      consoleApi,
      externalInitConfig: { files: [{ recordName }] },
      enabled: true,
    });

    expect(resolution).toMatchObject({ status: "fallback", reason: "presign-failed" });
  });
});
