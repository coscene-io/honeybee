/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

import { act, render } from "@testing-library/react";
import { Fragment, StrictMode, useContext, useEffect, useRef } from "react";

import { AppSetting } from "@foxglove/studio-base/AppSetting";
import type { CoreDataStore } from "@foxglove/studio-base/context/CoreDataContext";
import PlayerSelectionContext, {
  DataSourceArgs,
  IDataSourceFactory,
  PlayerSelection,
} from "@foxglove/studio-base/context/PlayerSelectionContext";
import FoxgloveWebSocketDataSourceFactory from "@foxglove/studio-base/dataSources/FoxgloveWebSocketDataSourceFactory";
import { IndexedDbMessageStore } from "@foxglove/studio-base/persistence/IndexedDbMessageStore";
import type { Player } from "@foxglove/studio-base/players/types";
import { BrowserSession, getBrowserSession } from "@foxglove/studio-base/util/browserSession";

import PlayerManager from "./PlayerManager";

const mockSetDataSource = jest.fn((dataSource: CoreDataStore["dataSource"]) => {
  mockStore.dataSource = dataSource;
});
const mockSetPlayerProperty = jest.fn();
const mockStore = {
  record: {},
  project: {},
  jobRun: {},
  dataSource: undefined as CoreDataStore["dataSource"],
  setDataSource: mockSetDataSource,
};
const mockConsoleApi = {
  setType: jest.fn(),
  syncMedia: jest.fn(async () => {}),
  getApiBaseInfoGeneration: jest.fn(() => 0),
};
const mockSetShowtUrlKey = jest.fn(
  async (
    _key: string,
    _options?: {
      isCurrent?: () => boolean;
      onApiBaseInfoCommitted?: (generation: number) => void;
    },
  ) => true,
);
const mockEmpty = {};
const mockRecents = { recents: [], addRecent: jest.fn(() => "recent-id") };
const mockEnqueueSnackbar = jest.fn();

jest.mock("@foxglove/studio-base/util/browserSession", () => ({
  ...jest.requireActual("@foxglove/studio-base/util/browserSession"),
  getBrowserSession: jest.fn(),
}));

jest.mock("@foxglove/studio-base/persistence/IndexedDbMessageStore", () => ({
  IndexedDbMessageStore: jest.fn(() => ({
    discardAndSeal: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
  })),
}));
jest.mock("notistack", () => ({ useSnackbar: () => ({ enqueueSnackbar: mockEnqueueSnackbar }) }));
jest.mock("@foxglove/studio-base/context/AnalyticsContext", () => ({
  useAnalytics: () => mockEmpty,
}));
jest.mock("@foxglove/studio-base/context/CoSceneConsoleApiContext", () => ({
  useConsoleApi: () => mockConsoleApi,
}));
jest.mock("@foxglove/studio-base/context/CoreDataContext", () => ({
  useCoreData: (selector: (state: typeof mockStore) => unknown) => selector(mockStore),
}));
jest.mock("@foxglove/studio-base/context/CurrentLayoutContext", () => ({
  __esModule: true,
  default: jest.requireActual<typeof import("@foxglove/studio-base/context/CurrentLayoutContext")>(
    "@foxglove/studio-base/context/CurrentLayoutContext",
  ).default,
  useCurrentLayoutSelector: () => mockEmpty,
}));
jest.mock("@foxglove/studio-base/context/UrdfStorageContext", () => ({
  useUrdfStorage: () => mockEmpty,
}));
jest.mock("@foxglove/studio-base/context/PerformanceContext", () => ({
  usePerformance: () => mockEmpty,
}));
const mockUserScriptActions = { setTimings: jest.fn() };
jest.mock("@foxglove/studio-base/context/UserScriptStateContext", () => ({
  useUserScriptState: () => mockUserScriptActions,
}));
let mockReadAheadDuration: number | undefined;
jest.mock("@foxglove/studio-base/hooks", () => ({
  useAppConfigurationValue: (key: AppSetting) =>
    key === AppSetting.READ_AHEAD_DURATION ? [mockReadAheadDuration] : [],
}));
jest.mock("@foxglove/studio-base/hooks/useConfirm", () => ({ useConfirm: () => undefined }));
jest.mock("@foxglove/studio-base/hooks/useIndexedDbRecents", () => ({
  __esModule: true,
  default: () => mockRecents,
}));
jest.mock("@foxglove/studio-base/players/AnalyticsMetricsCollector", () => ({
  __esModule: true,
  default: jest.fn(() => ({ setProperty: mockSetPlayerProperty })),
}));
jest.mock("@foxglove/studio-base/players/TopicAliasingPlayer/TopicAliasingPlayer", () => ({
  TopicAliasingPlayer: jest.fn((player: Player) => player),
}));
jest.mock("@foxglove/studio-base/players/UserScriptPlayer", () => ({
  __esModule: true,
  default: jest.fn((player: Player) => player),
}));
jest.mock("@foxglove/studio-base/components/CoreDataSyncAdapter", () => ({
  useSetShowtUrlKey: () => mockSetShowtUrlKey,
}));
jest.mock("@foxglove/studio-base/context/SubscriptionEntitlementContext", () => ({
  useEntitlementWithDialog: () => [undefined, jest.fn()],
}));
jest.mock("@foxglove/studio-base/context/UploadFilesContext", () => ({
  useUploadFiles: () => jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/S3FileServiceContext", () => ({
  useS3FileService: () => mockEmpty,
}));

// Keep the real MessagePipelineProvider: replacement and unmount cleanup are part of this contract.
type AsyncSelection = Omit<PlayerSelection, "selectSource"> & {
  selectSource: (sourceId: string | undefined, args?: DataSourceArgs) => Promise<void>;
};

function makePlayer() {
  return {
    close: jest.fn(async () => {}),
    reOpen: jest.fn(),
    setGlobalVariables: jest.fn(),
    setUserScripts: jest.fn(),
    setAliasFunctions: jest.fn(),
    setListener: jest.fn(),
    setSubscriptions: jest.fn(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function renderManager(
  sources: IDataSourceFactory[],
  options: { strictMode?: boolean; initialSourceId?: string } = {},
) {
  const live = makePlayer();
  const initializeLive = jest.fn(() => live as unknown as Player);
  let selection: AsyncSelection;
  function CaptureSelection() {
    selection = useContext(PlayerSelectionContext) as AsyncSelection;
    const initialized = useRef(false);
    useEffect(() => {
      // Deep links select their initial source once, including across StrictMode effect replay.
      if (!initialized.current && options.initialSourceId != undefined) {
        initialized.current = true;
        void selection.selectSource(options.initialSourceId, { type: "connection" });
      }
    }, []);
    return ReactNull;
  }
  const Wrapper = options.strictMode === true ? StrictMode : Fragment;
  const view = render(
    <Wrapper>
      <PlayerManager
        playerSources={[
          { id: "live", type: "connection", displayName: "Live", initialize: initializeLive },
          ...sources,
        ]}
      >
        <CaptureSelection />
      </PlayerManager>
    </Wrapper>,
  );
  return {
    ...view,
    live,
    initializeLive,
    selection: () => selection,
    openLive: async () => {
      await act(async () => {
        await selection.selectSource("live", { type: "connection", params: { url: "live-url" } });
      });
      return mockStore.dataSource!.sessionId!;
    },
  };
}

describe("PlayerManager source selection", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConsoleApi.getApiBaseInfoGeneration.mockReturnValue(0);
    mockSetShowtUrlKey.mockReset().mockResolvedValue(true);
    mockStore.dataSource = undefined;
    mockReadAheadDuration = undefined;
    localStorage.clear();
    sessionStorage.clear();
    jest.mocked(getBrowserSession).mockReturnValue(undefined);
  });

  it.each([
    [2.5, { sec: 2, nsec: 500_000_000 }],
    [0.5, undefined],
    [Infinity, undefined],
  ] as const)("normalizes the stored read-ahead %p when connecting", async (setting, expected) => {
    mockReadAheadDuration = setting;
    const initialize = jest.fn(() => makePlayer() as unknown as Player);
    const view = renderManager([
      { id: "remote-file", type: "connection", displayName: "Remote file", initialize },
    ]);
    await act(async () => {
      await view
        .selection()
        .selectSource("remote-file", {
          type: "connection",
          params: { url: "https://example.com/test.mcap" },
        });
    });
    expect(initialize).toHaveBeenCalledWith(
      expect.objectContaining({ readAheadDuration: expected }),
    );
  });

  it("closes an online player when another document replaces the session", async () => {
    localStorage.setItem("coScene_org_jwt", "Bearer initial");
    const session = new BrowserSession();
    jest.mocked(getBrowserSession).mockReturnValue(session);
    const view = renderManager([]);
    try {
      await view.openLive();
      await act(async () => {
        localStorage.setItem("coScene_org_jwt", "Bearer replacement");
        session.reconcile();
      });
      expect(view.live.close).toHaveBeenCalledTimes(1);
      expect(session.controller.signal.aborted).toBe(true);
      expect(localStorage.getItem("coScene_org_jwt")).toBe("Bearer replacement");
    } finally {
      view.unmount();
    }
  });

  it("keeps a local file player running while protected APIs require recovery", async () => {
    localStorage.setItem("coScene_org_jwt", "Bearer initial");
    const session = new BrowserSession();
    jest.mocked(getBrowserSession).mockReturnValue(session);
    const player = makePlayer();
    const view = renderManager([
      {
        id: "local",
        type: "file",
        displayName: "Local",
        initialize: () => player as unknown as Player,
      },
    ]);
    try {
      await act(async () => {
        await view
          .selection()
          .selectSource("local", { type: "file", files: [new File([], "local.mcap")] });
        session.setLocalPlayback({ local: true });
        session.rejectCredential("Bearer initial");
      });
      expect(player.close).not.toHaveBeenCalled();
      expect(view.selection().selectedSource?.id).toBe("local");
      expect(session.getStatus()).toBe("recover");
      expect(() => {
        session.assertCurrent();
      }).toThrow("session changed");
    } finally {
      view.unmount();
    }
  });

  it("initializes a source selected once on mount under StrictMode", async () => {
    const player = makePlayer();
    const initialize = jest.fn(() => player as unknown as Player);
    const view = renderManager(
      [{ id: "initial", type: "connection", displayName: "Initial", initialize }],
      { strictMode: true, initialSourceId: "initial" },
    );
    try {
      await act(async () => {});
      expect(initialize).toHaveBeenCalledTimes(1);
      expect(player.setListener).toHaveBeenCalled();
      expect(player.close).not.toHaveBeenCalled();
      expect(mockStore.dataSource?.id).toBe("initial");
      expect(view.selection().selectedSource?.id).toBe("initial");
    } finally {
      view.unmount();
    }
  });

  it("does not initialize a mount-selected source after a real unmount", async () => {
    const initialize = jest.fn(() => makePlayer() as unknown as Player);
    const view = renderManager(
      [{ id: "initial", type: "connection", displayName: "Initial", initialize }],
      { strictMode: true, initialSourceId: "initial" },
    );
    // Unmount before the asynchronous source switch reaches the factory.
    view.unmount();
    mockSetDataSource.mockClear();
    await act(async () => {});
    expect(initialize).not.toHaveBeenCalled();
    expect(mockSetDataSource).not.toHaveBeenCalled();
    expect(mockEnqueueSnackbar).not.toHaveBeenCalled();
  });

  it("waits for the active player to close before initializing a sample", async () => {
    const sample = makePlayer();
    const initialize = jest.fn(() => sample as unknown as Player);
    const view = renderManager([
      { id: "sample", type: "sample", displayName: "Sample", initialize },
    ]);
    const gate = deferred<void>();
    let pending: Promise<void> | undefined;
    try {
      await view.openLive();
      view.live.close.mockImplementation(async () => {
        await gate.promise;
      });
      await act(async () => {
        pending = view.selection().selectSource("sample");
      });
      expect(initialize).not.toHaveBeenCalled();
      await act(async () => {
        gate.resolve();
        await pending;
      });
      expect(view.selection().selectedSource?.id).toBe("sample");
      expect(sample.setListener).toHaveBeenCalled();
    } finally {
      gate.resolve();
      await pending;
      view.unmount();
    }
  });

  it.each(["connection", "file", "sample"] as const)(
    "clears a failed %s replacement and can retry the selected source",
    async (type) => {
      const replacement = makePlayer();
      const initialize = jest.fn<ReturnType<IDataSourceFactory["initialize"]>, []>(
        () => replacement as unknown as Player,
      );
      initialize.mockRejectedValueOnce(new Error("replacement failed"));
      const args: DataSourceArgs | undefined =
        type === "sample"
          ? undefined
          : type === "file"
            ? { type: "file", files: [new File([], "test.mcap")] }
            : { type: "connection", params: { url: "replacement-url" } };
      const view = renderManager([
        { id: "replacement", type, displayName: "Replacement", initialize },
      ]);
      try {
        await view.openLive();
        await act(async () => {
          await view.selection().selectSource("replacement", args);
        });
        expect(view.selection().selectedSource?.id).toBe("replacement");
        expect(view.selection().sourceError).toBeInstanceOf(Error);
        expect(mockStore.dataSource).toBeUndefined();
        expect(mockSetPlayerProperty).toHaveBeenLastCalledWith("player", "replacement", args);
        expect(view.live.close).toHaveBeenCalled();
        expect(view.live.reOpen).not.toHaveBeenCalled();
        expect(mockEnqueueSnackbar).toHaveBeenCalledTimes(1);
        await act(async () => {
          // Sample has no reload args; its normal selection action is the retry.
          if (type === "sample") {
            await view.selection().selectSource("replacement");
          } else {
            await view.selection().reloadCurrentSource();
          }
        });
        expect(replacement.setListener).toHaveBeenCalled();
        expect(view.selection().sourceError).toBeUndefined();
        expect(mockStore.dataSource?.id).toBe("replacement");
      } finally {
        view.unmount();
      }
    },
  );

  it("does not revive an earlier request when the latest valid sample request fails", async () => {
    const earlier = makePlayer();
    const gate = deferred<Player>();
    const view = renderManager([
      {
        id: "earlier",
        type: "connection",
        displayName: "Earlier",
        initialize: async () => await gate.promise,
      },
      {
        id: "sample",
        type: "sample",
        displayName: "Sample",
        initialize: () => {
          throw new Error("sample failed");
        },
      },
    ]);
    let pending: Promise<void> | undefined;
    try {
      await view.openLive();
      await act(async () => {
        pending = view.selection().selectSource("earlier", { type: "connection" });
      });
      await act(async () => {
        await view.selection().selectSource("sample");
      });
      await act(async () => {
        gate.resolve(earlier as unknown as Player);
        await pending;
      });
      expect(view.selection().selectedSource?.id).toBe("sample");
      expect(mockStore.dataSource).toBeUndefined();
      expect(earlier.close).toHaveBeenCalled();
      expect(earlier.setListener).not.toHaveBeenCalled();
      expect(view.live.reOpen).not.toHaveBeenCalled();
      expect(mockEnqueueSnackbar).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve(earlier as unknown as Player);
      await pending;
      view.unmount();
    }
  });

  it.each(["batched", "committed"] as const)(
    "closes an installed player on replacement when updates are %s",
    async (mode) => {
      const interim = makePlayer();
      const sample = makePlayer();
      const view = renderManager([
        {
          id: "interim",
          type: "connection",
          displayName: "Interim",
          initialize: () => interim as unknown as Player,
        },
        {
          id: "sample",
          type: "sample",
          displayName: "Sample",
          initialize: () => sample as unknown as Player,
        },
      ]);
      try {
        await view.openLive();
        if (mode === "committed") {
          await act(async () => {
            await view.selection().selectSource("interim", { type: "connection" });
          });
          expect(interim.setListener).toHaveBeenCalled();
        }
        await act(async () => {
          const selection = view.selection();
          if (mode === "batched") {
            await selection.selectSource("interim", { type: "connection" });
          }
          await selection.selectSource("sample");
        });
        if (mode === "batched") {
          expect(interim.setListener).not.toHaveBeenCalled();
        }
        expect(interim.close).toHaveBeenCalled();
        expect(sample.setListener).toHaveBeenCalled();
        expect(view.selection().selectedSource?.id).toBe("sample");
      } finally {
        view.unmount();
      }
    },
  );

  it.each([
    ["clear", "batched"],
    ["clear", "committed"],
    ["unmount", "batched"],
    ["unmount", "committed"],
  ] as const)("closes an installed player on %s with a %s update", async (action, mode) => {
    const player = makePlayer();
    const view = renderManager([
      {
        id: "source",
        type: "connection",
        displayName: "Source",
        initialize: () => player as unknown as Player,
      },
    ]);
    try {
      if (mode === "committed") {
        await act(async () => {
          await view.selection().selectSource("source", { type: "connection" });
        });
        expect(player.setListener).toHaveBeenCalled();
      }
      await act(async () => {
        const selection = view.selection();
        if (mode === "batched") {
          await selection.selectSource("source", { type: "connection" });
        }
        if (action === "clear") {
          await selection.selectSource(undefined);
        } else {
          view.unmount();
        }
      });
      if (mode === "batched") {
        expect(player.setListener).not.toHaveBeenCalled();
      }
      expect(player.close).toHaveBeenCalled();
      if (action === "clear") {
        expect(mockStore.dataSource).toBeUndefined();
        expect(view.selection().selectedSource).toBeUndefined();
      }
    } finally {
      view.unmount();
    }
  });

  it.each([
    ["clear", "resolve"],
    ["clear", "reject"],
    ["unmount", "resolve"],
    ["unmount", "reject"],
  ] as const)(
    "discards a pending initialization after %s when it will %s",
    async (action, outcome) => {
      const candidate = makePlayer();
      const gate = deferred<Player>();
      const view = renderManager([
        {
          id: "pending",
          type: "connection",
          displayName: "Pending",
          initialize: async () => await gate.promise,
        },
      ]);
      let pending: Promise<void> | undefined;
      try {
        await view.openLive();
        await act(async () => {
          pending = view.selection().selectSource("pending", { type: "connection" });
        });
        await act(async () => {
          if (action === "clear") {
            await view.selection().selectSource(undefined);
          } else {
            view.unmount();
          }
        });
        mockSetDataSource.mockClear();
        await act(async () => {
          if (outcome === "resolve") {
            gate.resolve(candidate as unknown as Player);
          } else {
            gate.reject(new Error("late failure"));
          }
          await pending;
        });
        expect(candidate.setListener).not.toHaveBeenCalled();
        if (outcome === "resolve") {
          expect(candidate.close).toHaveBeenCalled();
        }
        expect(mockSetDataSource).not.toHaveBeenCalled();
        expect(mockEnqueueSnackbar).not.toHaveBeenCalled();
        expect(view.live.reOpen).not.toHaveBeenCalled();
      } finally {
        gate.resolve(candidate as unknown as Player);
        await pending;
        view.unmount();
      }
    },
  );

  it.each(["close", "initialize"] as const)(
    "restores the current live source when its replay fails during %s",
    async (stage) => {
      const initialize = jest.fn(() => {
        throw new Error("replay failed");
      });
      const view = renderManager([
        { id: "replay", type: "persistent-cache", displayName: "Replay", initialize },
      ]);
      try {
        const sessionId = await view.openLive();
        if (stage === "close") {
          view.live.close.mockRejectedValueOnce(new Error("flush failed"));
        }
        await act(async () => {
          await view.selection().selectSource("replay", { type: "persistent-cache" });
        });
        expect(initialize).toHaveBeenCalledTimes(stage === "close" ? 0 : 1);
        expect(view.live.reOpen).toHaveBeenCalled();
        expect(view.selection().selectedSource?.id).toBe("live");
        expect(mockStore.dataSource).toEqual(expect.objectContaining({ id: "live", sessionId }));
        expect(mockEnqueueSnackbar).toHaveBeenCalledTimes(1);
        if (stage === "close") {
          expect(console.warn).toHaveBeenCalledWith(
            "Failed to close current player while switching sources:",
            expect.objectContaining({ message: "flush failed" }),
          );
          jest.mocked(console.warn).mockClear();
        }
        await act(async () => {
          await view.selection().reloadCurrentSource();
        });
        expect(view.initializeLive).toHaveBeenLastCalledWith(
          expect.objectContaining({ params: { url: "live-url" } }),
        );
      } finally {
        view.unmount();
      }
    },
  );

  it("restores the installed live descriptor when replay replaces a pending connection and fails", async () => {
    const candidate = makePlayer();
    const gate = deferred<Player>();
    const view = renderManager([
      {
        id: "pending",
        type: "connection",
        displayName: "Pending",
        initialize: async () => await gate.promise,
      },
      {
        id: "replay",
        type: "persistent-cache",
        displayName: "Replay",
        initialize: () => {
          throw new Error("replay failed");
        },
      },
    ]);
    let pending: Promise<void> | undefined;
    try {
      await view.openLive();
      const installedDataSource = mockStore.dataSource;
      jest.mocked(IndexedDbMessageStore).mockClear();
      await act(async () => {
        pending = view.selection().selectSource("pending", {
          type: "connection",
          params: { url: "pending-url" },
        });
      });
      expect(IndexedDbMessageStore).not.toHaveBeenCalled();
      await act(async () => {
        await view.selection().selectSource("replay", { type: "persistent-cache" });
      });
      expect(mockStore.dataSource).toEqual(installedDataSource);
      expect(view.selection().selectedSource?.id).toBe("live");
      expect(view.live.reOpen).toHaveBeenCalled();
      expect(IndexedDbMessageStore).not.toHaveBeenCalled();
      await act(async () => {
        gate.resolve(candidate as unknown as Player);
        await pending;
      });
      expect(candidate.close).toHaveBeenCalled();
      expect(candidate.setListener).not.toHaveBeenCalled();
      expect(mockStore.dataSource).toEqual(installedDataSource);
      expect(mockEnqueueSnackbar).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve(candidate as unknown as Player);
      await pending;
      view.unmount();
    }
  });

  it("does not reopen the old live source after a failed replay is superseded", async () => {
    const gate = deferred<Player>();
    const replacement = makePlayer();
    const view = renderManager([
      {
        id: "replay",
        type: "persistent-cache",
        displayName: "Replay",
        initialize: async () => await gate.promise,
      },
      {
        id: "replacement",
        type: "sample",
        displayName: "Replacement",
        initialize: () => replacement as unknown as Player,
      },
    ]);
    let replaying: Promise<void> | undefined;
    try {
      await view.openLive();
      await act(async () => {
        replaying = view.selection().selectSource("replay", { type: "persistent-cache" });
      });
      await act(async () => {
        await view.selection().selectSource("replacement");
        gate.reject(new Error("late replay failure"));
        await replaying;
      });
      expect(view.live.reOpen).not.toHaveBeenCalled();
      expect(view.selection().selectedSource?.id).toBe("replacement");
      expect(mockEnqueueSnackbar).not.toHaveBeenCalled();
    } finally {
      gate.resolve(replacement as unknown as Player);
      await replaying;
      view.unmount();
    }
  });

  it("uses the newly installed connection session for replay in the same React batch", async () => {
    const connection = makePlayer();
    const replay = makePlayer();
    const initializeConnection = jest.fn(() => connection as unknown as Player);
    const initializeReplay = jest.fn(() => replay as unknown as Player);
    const view = renderManager([
      { id: "next", type: "connection", displayName: "Next", initialize: initializeConnection },
      {
        id: "replay",
        type: "persistent-cache",
        displayName: "Replay",
        initialize: initializeReplay,
      },
    ]);
    try {
      const oldSessionId = await view.openLive();
      const selection = view.selection();
      await act(async () => {
        await selection.selectSource("next", { type: "connection" });
        await selection.selectSource("replay", { type: "persistent-cache" });
      });
      const nextSessionId = mockStore.dataSource?.sessionId;
      expect(nextSessionId).toBeDefined();
      expect(nextSessionId).not.toBe(oldSessionId);
      expect(initializeConnection).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: nextSessionId }),
      );
      expect(initializeReplay).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: nextSessionId }),
      );
      expect(connection.setListener).not.toHaveBeenCalled();
      expect(connection.close).toHaveBeenCalled();
      expect(replay.setListener).toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it.each(["standalone", "explicit", "empty"] as const)(
    "resolves a %s replay session",
    async (mode) => {
      const replay = makePlayer();
      const initialize = jest.fn(() => replay as unknown as Player);
      const view = renderManager([
        { id: "replay", type: "persistent-cache", displayName: "Replay", initialize },
      ]);
      try {
        const liveSessionId = mode === "standalone" ? undefined : await view.openLive();
        await act(async () => {
          await view.selection().selectSource("replay", {
            type: "persistent-cache",
            params: { sessionId: mode === "empty" ? "" : "explicit-session" },
          });
        });
        expect(initialize).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: mode === "empty" ? liveSessionId : "explicit-session",
          }),
        );
        expect(replay.setListener).toHaveBeenCalled();
      } finally {
        view.unmount();
      }
    },
  );

  it.each<[string, string, DataSourceArgs | undefined]>([
    ["unknown source", "unknown", undefined],
    ["missing arguments", "replay", undefined],
    ["missing file", "file", { type: "file" }],
    ["empty file list", "file", { type: "file", files: [] }],
    ["mismatched arguments", "replay", { type: "connection", params: {} }],
    ["missing websocket URL", "coscene-websocket", { type: "connection", params: {} }],
    ["empty websocket URL", "coscene-websocket", { type: "connection", params: { url: " " } }],
    ["missing platform key", "coscene-data-platform", { type: "connection" }],
  ])("does not cancel a valid pending replay for %s", async (_label, sourceId, args) => {
    const replay = makePlayer();
    const gate = deferred<void>();
    const initialize = jest.fn(() => replay as unknown as Player);
    const view = renderManager([
      new FoxgloveWebSocketDataSourceFactory(),
      { id: "file", type: "file", displayName: "File", initialize: jest.fn() },
      { id: "replay", type: "persistent-cache", displayName: "Replay", initialize },
      {
        id: "coscene-data-platform",
        type: "connection",
        displayName: "Platform",
        initialize: jest.fn(),
      },
    ]);
    let pending: Promise<void> | undefined;
    try {
      const sessionId = await view.openLive();
      view.live.close.mockImplementation(async () => {
        await gate.promise;
      });
      await act(async () => {
        pending = view.selection().selectSource("replay", { type: "persistent-cache" });
      });
      await act(async () => {
        await view.selection().selectSource(sourceId, args);
      });
      expect(mockEnqueueSnackbar).toHaveBeenCalledTimes(1);
      expect(initialize).not.toHaveBeenCalled();
      await act(async () => {
        gate.resolve();
        await pending;
      });
      expect(initialize).toHaveBeenCalledWith(expect.objectContaining({ sessionId }));
      expect(replay.setListener).toHaveBeenCalled();
    } finally {
      gate.resolve();
      await pending;
      view.unmount();
    }
  });

  it("uses a valid file handle when the file list is empty", async () => {
    const file = new File([], "example.mcap");
    const handle = {
      queryPermission: jest.fn(async () => "granted"),
      getFile: jest.fn(async () => file),
    } as unknown as FileSystemFileHandle;
    const player = makePlayer();
    const initialize = jest.fn(() => player as unknown as Player);
    const view = renderManager([{ id: "file", type: "file", displayName: "File", initialize }]);
    try {
      await act(async () => {
        await view.selection().selectSource("file", { type: "file", files: [], handle });
      });
      expect(initialize).toHaveBeenCalledWith(expect.objectContaining({ file }));
      expect(player.setListener).toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it("starts coscene-data-platform syncMedia in the background without blocking source initialization", async () => {
    const syncGate = deferred<void>();
    mockConsoleApi.syncMedia.mockImplementationOnce(async () => {
      await syncGate.promise;
    });
    const player = makePlayer();
    const initialize = jest.fn(() => player as unknown as Player);
    const view = renderManager([
      {
        id: "coscene-data-platform",
        type: "connection",
        displayName: "Platform",
        initialize,
      },
    ]);
    try {
      await act(async () => {
        await view.selection().selectSource("coscene-data-platform", {
          type: "connection",
          params: { key: "record-key" },
        });
      });

      expect(mockConsoleApi.syncMedia).toHaveBeenCalledWith({ key: "record-key", force: true });
      expect(initialize).toHaveBeenCalledTimes(1);
      expect(player.setListener).toHaveBeenCalled();
    } finally {
      syncGate.resolve();
      view.unmount();
    }
  });

  it("exposes sourceError when coscene-data-platform factory returns undefined (e.g. entitlement denied)", async () => {
    const initialize = jest.fn(() => undefined);
    const view = renderManager([
      {
        id: "coscene-data-platform",
        type: "connection",
        displayName: "Platform",
        initialize,
      },
    ]);
    try {
      await act(async () => {
        await view.selection().selectSource("coscene-data-platform", {
          type: "connection",
          params: { key: "record-key" },
        });
      });

      expect(view.selection().selectedSource?.id).toBe("coscene-data-platform");
      expect(view.selection().sourceError?.message).toBe("Unable to initialize connection player");
      expect(mockStore.dataSource).toBeUndefined();
    } finally {
      view.unmount();
    }
  });

  it("aborts syncMedia and player initialization when apiBaseInfoGeneration changes before initialization", async () => {
    let apiGeneration = 1;
    mockConsoleApi.getApiBaseInfoGeneration.mockImplementation(() => apiGeneration);
    mockSetShowtUrlKey.mockImplementationOnce(async (_key, options) => {
      options?.onApiBaseInfoCommitted?.(1);
      // Simulate an independent setApiBaseInfo call superseding generation before syncMedia runs.
      apiGeneration = 2;
      return true;
    });

    const initialize = jest.fn(() => makePlayer() as unknown as Player);
    const view = renderManager([
      {
        id: "coscene-data-platform",
        type: "connection",
        displayName: "Platform",
        initialize,
      },
    ]);
    try {
      await act(async () => {
        await view.selection().selectSource("coscene-data-platform", {
          type: "connection",
          params: { key: "record-key" },
        });
      });

      expect(mockConsoleApi.syncMedia).not.toHaveBeenCalled();
      expect(initialize).not.toHaveBeenCalled();
      expect(mockStore.dataSource).toBeUndefined();
    } finally {
      view.unmount();
    }
  });

  it("closes and discards a newly initialized player if apiBaseInfoGeneration changes during initialize", async () => {
    let apiGeneration = 1;
    mockConsoleApi.getApiBaseInfoGeneration.mockImplementation(() => apiGeneration);
    mockSetShowtUrlKey.mockImplementationOnce(async (_key, options) => {
      options?.onApiBaseInfoCommitted?.(1);
      return true;
    });

    const initGate = deferred<void>();
    const player = makePlayer();
    const initialize = jest.fn(async () => {
      await initGate.promise;
      return player as unknown as Player;
    });
    const view = renderManager([
      {
        id: "coscene-data-platform",
        type: "connection",
        displayName: "Platform",
        initialize,
      },
    ]);
    try {
      let pendingSelection: Promise<void> | undefined;
      await act(async () => {
        pendingSelection = view.selection().selectSource("coscene-data-platform", {
          type: "connection",
          params: { key: "record-key" },
        });
      });

      expect(initialize).toHaveBeenCalledTimes(1);
      // Simulate DataCollection switching project while initialize is awaiting manifest/syncMedia.
      apiGeneration = 2;
      await act(async () => {
        initGate.resolve();
        await pendingSelection;
      });

      expect(player.close).toHaveBeenCalledTimes(1);
      expect(player.setListener).not.toHaveBeenCalled();
      expect(mockStore.dataSource).toBeUndefined();
    } finally {
      initGate.resolve();
      view.unmount();
    }
  });

  it("keeps a newer live player intact when deferred close() of an api-superseded player resolves later", async () => {
    let apiGeneration = 1;
    mockConsoleApi.getApiBaseInfoGeneration.mockImplementation(() => apiGeneration);
    mockSetShowtUrlKey.mockImplementation(async (key, options) => {
      if (key === "record-old") {
        options?.onApiBaseInfoCommitted?.(1);
      } else {
        options?.onApiBaseInfoCommitted?.(apiGeneration);
      }
      return true;
    });

    const oldInitGate = deferred<void>();
    const oldCloseGate = deferred<void>();
    const oldPlayer = makePlayer();
    oldPlayer.close.mockImplementation(async () => {
      await oldCloseGate.promise;
    });
    const newPlayer = makePlayer();

    const initialize = jest.fn(async (args: { params?: Record<string, string | undefined> }) => {
      if (args.params?.key === "record-old") {
        await oldInitGate.promise;
        return oldPlayer as unknown as Player;
      }
      return newPlayer as unknown as Player;
    });

    const view = renderManager([
      {
        id: "coscene-data-platform",
        type: "connection",
        displayName: "Platform",
        initialize,
      },
    ]);
    try {
      let oldSelection: Promise<void> | undefined;
      await act(async () => {
        oldSelection = view.selection().selectSource("coscene-data-platform", {
          type: "connection",
          params: { key: "record-old" },
        });
      });

      expect(initialize).toHaveBeenCalledTimes(1);

      // Supersede apiBaseInfo generation while oldPlayer is initializing, then let initialize return
      // so the old selection enters deferred closePlayerForSourceSwitch(oldPlayer).
      apiGeneration = 2;
      await act(async () => {
        oldInitGate.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(oldPlayer.close).toHaveBeenCalledTimes(1);

      // While oldPlayer.close() is still pending, a newer source selection succeeds.
      await act(async () => {
        await view.selection().selectSource("coscene-data-platform", {
          type: "connection",
          params: { key: "record-new" },
        });
      });
      expect(newPlayer.setListener).toHaveBeenCalledTimes(1);
      expect(mockStore.dataSource?.params?.key).toBe("record-new");
      expect(view.selection().sourceError).toBeUndefined();

      // Now let the discarded oldPlayer.close() finish; it must NOT clobber the newer live player.
      await act(async () => {
        oldCloseGate.resolve();
        await oldSelection;
      });

      expect(newPlayer.close).not.toHaveBeenCalled();
      expect(newPlayer.setListener).toHaveBeenCalledTimes(1);
      expect(mockStore.dataSource?.params?.key).toBe("record-new");
      expect(view.selection().selectedSource?.id).toBe("coscene-data-platform");
      expect(view.selection().sourceError).toBeUndefined();
    } finally {
      oldInitGate.resolve();
      oldCloseGate.resolve();
      view.unmount();
    }
  });
});
