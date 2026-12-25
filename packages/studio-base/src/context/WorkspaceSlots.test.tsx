/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/
import { act, render, renderHook } from "@testing-library/react";

import {
  WorkspaceSlotsProvider,
  createWorkspaceSlotsStore,
  registerWorkspaceSlot,
  useWorkspaceSlot,
  useWorkspaceSlotEntries,
  useWorkspaceSlotValues,
} from "./WorkspaceSlots";

/** A slot value; any slot behaves alike. */
const value = (): void => {};

describe("WorkspaceSlots", () => {
  it("reads every slot as empty, and registers nothing, outside a provider", () => {
    const { result } = renderHook(() => {
      useWorkspaceSlot("pauseOnScrub", "a", value);
      return useWorkspaceSlotValues("pauseOnScrub");
    });
    expect(result.current).toEqual([]);
  });

  it("keeps each provider's registrations apart", () => {
    const first = createWorkspaceSlotsStore();
    const second = createWorkspaceSlotsStore();
    registerWorkspaceSlot(first, "pauseOnScrub", "a", value);
    const read = (store: typeof first) =>
      renderHook(() => useWorkspaceSlotEntries("pauseOnScrub"), {
        wrapper: ({ children }) => (
          <WorkspaceSlotsProvider store={store}>{children}</WorkspaceSlotsProvider>
        ),
      }).result.current;
    expect(read(first)).toEqual([["a", value]]);
    expect(read(second)).toEqual([]);
  });

  it("registers while a component is mounted and removes the entry on unmount", () => {
    const store = createWorkspaceSlotsStore();
    function Feature(): React.JSX.Element {
      useWorkspaceSlot("pauseOnScrub", "feature", value);
      return <div />;
    }
    const view = render(
      <WorkspaceSlotsProvider store={store}>
        <Feature />
      </WorkspaceSlotsProvider>,
    );
    expect(Object.keys(store.getState().pauseOnScrub)).toEqual(["feature"]);
    act(() => {
      view.unmount();
    });
    expect(store.getState().pauseOnScrub).toEqual({});
  });

  it("rejects integer-like ids, which would not read back in registration order", () => {
    const store = createWorkspaceSlotsStore();
    registerWorkspaceSlot(store, "pauseOnScrub", "b", value);
    registerWorkspaceSlot(store, "pauseOnScrub", "a", value);
    expect(Object.keys(store.getState().pauseOnScrub)).toEqual(["b", "a"]);
    expect(() => registerWorkspaceSlot(store, "pauseOnScrub", "10", value)).toThrow(
      /must not be an integer/,
    );
    expect(Object.keys(store.getState().pauseOnScrub)).toEqual(["b", "a"]);
  });

  it("creates a store of its own when none is passed", () => {
    const { result } = renderHook(
      () => {
        useWorkspaceSlot("pauseOnScrub", "a", value);
        return useWorkspaceSlotEntries("pauseOnScrub");
      },
      { wrapper: ({ children }) => <WorkspaceSlotsProvider>{children}</WorkspaceSlotsProvider> },
    );
    expect(result.current).toEqual([["a", value]]);
  });
});
