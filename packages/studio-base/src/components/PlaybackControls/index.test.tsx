/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useContext, useEffect } from "react";

import type { Time } from "@foxglove/rostime";
import { ContextInternal } from "@foxglove/studio-base/components/MessagePipeline";
import MockMessagePipelineProvider from "@foxglove/studio-base/components/MessagePipeline/MockMessagePipelineProvider";
import AppConfigurationContext from "@foxglove/studio-base/context/AppConfigurationContext";
import CoSceneConsoleApiContext from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import { usePlaybackInteractionState } from "@foxglove/studio-base/context/PlaybackInteractionStateContext";
import { useWorkspaceStore } from "@foxglove/studio-base/context/Workspace/WorkspaceContext";
import {
  WorkspaceSlotsProvider,
  createWorkspaceSlotsStore,
  registerWorkspaceSlot,
  type PlaybackStepOverride,
} from "@foxglove/studio-base/context/WorkspaceSlots";
import { PlayerPresence, type RealtimeHistoryState } from "@foxglove/studio-base/players/types";
import CoreDataProvider from "@foxglove/studio-base/providers/CoreDataProvider";
import PlaybackInteractionStateProvider from "@foxglove/studio-base/providers/PlaybackInteractionStateProvider";
import WorkspaceContextProvider from "@foxglove/studio-base/providers/WorkspaceContextProvider";
import ThemeProvider from "@foxglove/studio-base/theme/ThemeProvider";
import { makeMockAppConfiguration } from "@foxglove/studio-base/util/makeMockAppConfiguration";

import PlaybackControls, { RealtimeVizPlaybackControls } from ".";

jest.mock("./PlaybackTimeDisplay", () => ({
  __esModule: true,
  default: function MockPlaybackTimeDisplay({ onSeek }: { onSeek: (seekTo: Time) => void }) {
    return (
      <button
        data-testid="playback-time-display"
        onClick={() => {
          onSeek({ sec: 3, nsec: 0 });
        }}
      >
        time
      </button>
    );
  },
}));
jest.mock("./Scrubber", () => ({
  __esModule: true,
  default: function MockScrubber({
    onSeek,
    playback,
    playbackOptions,
    seekStep,
    speed,
    time,
    sourceInfo,
  }: React.ComponentProps<typeof import("./Scrubber").default>) {
    return (
      <>
        <div>
          {playback}
          {playbackOptions}
          {seekStep}
          {speed}
          {time?.({ compact: false })}
          {sourceInfo}
        </div>
        <button
          data-testid="scrubber"
          onClick={() => {
            onSeek({ sec: 2, nsec: 0 });
          }}
        >
          scrubber
        </button>
      </>
    );
  },
}));
jest.mock("./SeekStepControls", () => ({
  __esModule: true,
  default: function MockSeekStepControls() {
    return <div data-testid="seek-step-controls" />;
  },
  MIN_SEEK_STEP_MS: 1,
  MAX_SEEK_STEP_MS: 60 * 60 * 1000,
}));

function SpeedObserver(): React.JSX.Element {
  const speed = useWorkspaceStore((store) => store.playbackControls.speed);
  return <div data-testid="playback-speed">{speed}</div>;
}

function TimelineHeightObserver(): React.JSX.Element {
  const timelineHeight = useWorkspaceStore((store) => store.playbackControls.timelineHeight);
  return <div data-testid="timeline-height">{timelineHeight}</div>;
}

function KeyframeSearchLock({ active = true }: { active?: boolean }): ReactNull {
  const acquireKeyframeSearchLock = usePlaybackInteractionState(
    (store) => store.acquireKeyframeSearchLock,
  );

  useEffect(() => {
    if (!active) {
      return;
    }
    return acquireKeyframeSearchLock({ isPlaying: false });
  }, [acquireKeyframeSearchLock, active]);

  return ReactNull;
}

let slots = createWorkspaceSlotsStore();

function Wrapper({
  children,
  presence,
  realtimeHistory,
  timelineHeight = 200,
}: React.PropsWithChildren<{
  presence?: PlayerPresence;
  realtimeHistory?: RealtimeHistoryState;
  timelineHeight?: number;
}>): React.JSX.Element {
  return (
    <ThemeProvider isDark>
      <AppConfigurationContext.Provider value={makeMockAppConfiguration()}>
        <CoSceneConsoleApiContext.Provider
          value={
            {
              createEvent: {
                permission: () => false,
              },
            } as never
          }
        >
          <CoreDataProvider>
            <WorkspaceContextProvider
              disablePersistence
              initialState={{ playbackControls: { repeat: false, speed: 1, timelineHeight } }}
            >
              <WorkspaceSlotsProvider store={slots}>
                <PlaybackInteractionStateProvider>
                  <MockMessagePipelineProvider
                    presence={presence}
                    realtimeHistory={realtimeHistory}
                  >
                    {children}
                    <SpeedObserver />
                    <TimelineHeightObserver />
                  </MockMessagePipelineProvider>
                </PlaybackInteractionStateProvider>
              </WorkspaceSlotsProvider>
            </WorkspaceContextProvider>
          </CoreDataProvider>
        </CoSceneConsoleApiContext.Provider>
      </AppConfigurationContext.Provider>
    </ThemeProvider>
  );
}

describe("<PlaybackControls />", () => {
  beforeEach(() => {
    slots = createWorkspaceSlotsStore();
  });

  it("leaves Space to the focused group button while retaining the global playback shortcut", () => {
    const play = jest.fn();
    const toggle = jest.fn();
    render(
      <Wrapper>
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={play}
          pause={jest.fn()}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
        <div data-moment-track-controls>
          <button onClick={toggle}>Toggle group</button>
        </div>
      </Wrapper>,
    );
    const button = screen.getByRole("button", { name: "Toggle group" });
    const key = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: " ",
      code: "Space",
    });
    fireEvent(button, key);
    expect(key.defaultPrevented).toBe(false);
    expect(play).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(toggle).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: " ", code: "Space" });
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("adjusts playback speed with keyboard shortcuts", () => {
    render(
      <Wrapper>
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={jest.fn()}
          pause={jest.fn()}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );

    expect(screen.getByTestId("playback-speed").textContent).toBe("1");

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          code: "Equal",
          key: "+",
          shiftKey: true,
        }),
      );
    });

    expect(screen.getByTestId("playback-speed").textContent).toBe("1.5");

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          code: "Minus",
          key: "-",
        }),
      );
    });

    expect(screen.getByTestId("playback-speed").textContent).toBe("1");
  });

  it("ignores playback speed shortcuts when ctrl or cmd is pressed", () => {
    render(
      <Wrapper>
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={jest.fn()}
          pause={jest.fn()}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          code: "Equal",
          ctrlKey: true,
          key: "=",
        }),
      );
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          code: "Equal",
          key: "=",
          metaKey: true,
        }),
      );
    });

    expect(screen.getByTestId("playback-speed").textContent).toBe("1");
  });

  it("keeps play controls enabled and lets spacebar preempt keyframe search immediately", () => {
    const play = jest.fn();
    const seek = jest.fn();
    const startTime = { sec: 0, nsec: 0 };
    const endTime = { sec: 1, nsec: 0 };
    const { container } = render(
      <Wrapper>
        <KeyframeSearchLock />
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({ startTime, endTime, currentTime: endTime })}
          play={play}
          pause={jest.fn()}
          seek={seek}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );
    jest.mocked(console.warn).mockClear();

    expect(container.querySelector<HTMLButtonElement>("#play-pause-button")?.disabled).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Jump to start" }).disabled).toBe(
      false,
    );

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, code: "Space", key: " " }),
      );
      document.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, code: "Space", key: " ", repeat: true }),
      );
    });

    expect(seek).toHaveBeenCalledWith(startTime);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("ignores repeated Spacebar keydown events", () => {
    const play = jest.fn();
    const pause = jest.fn();
    const { rerender } = render(
      <Wrapper>
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={play}
          pause={pause}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, code: "Space", key: " ", repeat: true }),
      );
    });
    expect(play).not.toHaveBeenCalled();

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, code: "Space", key: " " }),
      );
      document.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, code: "Space", key: " ", repeat: true }),
      );
    });
    expect(play).toHaveBeenCalledTimes(1);

    rerender(
      <Wrapper>
        <PlaybackControls
          isPlaying
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={play}
          pause={pause}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, code: "Space", key: " ", repeat: true }),
      );
    });
    expect(pause).not.toHaveBeenCalled();
  });

  it("disables controls and ignores Spacebar play/pause when player presence is ERROR", () => {
    const play = jest.fn();
    const pause = jest.fn();
    const { container } = render(
      <Wrapper presence={PlayerPresence.ERROR}>
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={play}
          pause={pause}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );

    expect(container.querySelector<HTMLButtonElement>("#play-pause-button")?.disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Jump to start" }).disabled).toBe(
      true,
    );

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, code: "Space", key: " " }),
      );
    });
    expect(play).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
  });

  it("does not own playback pause while keyframe search is active", () => {
    const pause = jest.fn();

    render(
      <Wrapper>
        <KeyframeSearchLock />
        <PlaybackControls
          isPlaying
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={jest.fn()}
          pause={pause}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );
    jest.mocked(console.warn).mockClear();

    expect(pause).not.toHaveBeenCalled();
  });

  it("does not own playback resume after keyframe search ends", () => {
    const play = jest.fn();
    const pause = jest.fn();
    const renderControls = ({ active, isPlaying }: { active: boolean; isPlaying: boolean }) => (
      <Wrapper>
        <KeyframeSearchLock active={active} />
        <PlaybackControls
          isPlaying={isPlaying}
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={play}
          pause={pause}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>
    );

    const { rerender } = render(renderControls({ active: true, isPlaying: true }));
    jest.mocked(console.warn).mockClear();

    expect(pause).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();

    rerender(renderControls({ active: true, isPlaying: false }));
    jest.mocked(console.warn).mockClear();
    expect(play).not.toHaveBeenCalled();

    rerender(renderControls({ active: false, isPlaying: false }));
    jest.mocked(console.warn).mockClear();
    expect(play).not.toHaveBeenCalled();
  });

  it("allows seek and speed keyboard shortcuts to preempt keyframe search", () => {
    const seek = jest.fn();
    render(
      <Wrapper>
        <KeyframeSearchLock />
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({
            startTime: { sec: 0, nsec: 0 },
            endTime: { sec: 10, nsec: 0 },
            currentTime: { sec: 1, nsec: 0 },
          })}
          play={jest.fn()}
          pause={jest.fn()}
          seek={seek}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );
    jest.mocked(console.warn).mockClear();

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          code: "ArrowRight",
          key: "ArrowRight",
        }),
      );
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          code: "ArrowLeft",
          key: "ArrowLeft",
        }),
      );
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          code: "Equal",
          key: "+",
          shiftKey: true,
        }),
      );
      document.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, code: "Home", key: "Home" }),
      );
    });

    expect(seek.mock.calls).toEqual([
      [{ sec: 1, nsec: 100_000_000 }],
      [{ sec: 1, nsec: 0 }],
      [{ sec: 0, nsec: 0 }],
    ]);
    expect(screen.getByTestId("playback-speed").textContent).toBe("1.5");
  });

  it("lets the annotation session pause before seeking on the scrubber", () => {
    const order: string[] = [];
    for (const id of ["annotation", "other"]) {
      registerWorkspaceSlot(slots, "pauseOnScrub", id, () => {
        order.push(id);
      });
    }
    render(
      <Wrapper>
        <PlaybackControls
          isPlaying
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={jest.fn()}
          pause={() => {
            order.push("pause");
          }}
          seek={() => {
            order.push("seek");
          }}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );
    fireEvent.click(screen.getByTestId("scrubber"));
    expect(order).toEqual(["annotation", "other", "pause", "seek"]);
  });

  it("allows child seek callbacks to preempt active keyframe search", () => {
    const seek = jest.fn();
    render(
      <Wrapper>
        <KeyframeSearchLock />
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({
            startTime: { sec: 0, nsec: 0 },
            endTime: { sec: 10, nsec: 0 },
            currentTime: { sec: 1, nsec: 0 },
          })}
          play={jest.fn()}
          pause={jest.fn()}
          seek={seek}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );
    jest.mocked(console.warn).mockClear();

    fireEvent.click(screen.getByTestId("scrubber"));
    fireEvent.click(screen.getByTestId("playback-time-display"));

    expect(seek).toHaveBeenCalledTimes(2);
  });

  it("resizes the timeline and stores the height in the workspace", () => {
    render(
      <Wrapper>
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={jest.fn()}
          pause={jest.fn()}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );

    expect(screen.getByTestId("playback-controls").style.height).toBe("200px");
    expect(screen.getByTestId("timeline-height").textContent).toBe("200");

    act(() => {
      fireEvent(
        screen.getByTestId("playback-controls-resize-handle"),
        new MouseEvent("pointerdown", { bubbles: true, clientY: 200 }),
      );
    });
    act(() => {
      fireEvent(window, new MouseEvent("pointermove", { bubbles: true, clientY: 150 }));
      fireEvent(window, new MouseEvent("pointerup", { bubbles: true }));
    });

    expect(screen.getByTestId("playback-controls").style.height).toBe("250px");
    expect(screen.getByTestId("timeline-height").textContent).toBe("250");
  });
  it.each([500, 1000])("caps pointer resizing at 80%% of a %ipx viewport", (viewportHeight) => {
    jest.replaceProperty(window, "innerHeight", viewportHeight);
    render(
      <Wrapper>
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={jest.fn()}
          pause={jest.fn()}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );

    const root = screen.getByTestId("playback-controls");
    const handle = screen.getByTestId("playback-controls-resize-handle");

    expect(root.style.height).toBe("200px");

    act(() => {
      handle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientY: 200 }));
      window.dispatchEvent(new MouseEvent("pointermove", { clientY: -1000 }));
      window.dispatchEvent(new MouseEvent("pointerup", { clientY: -1000 }));
    });
    expect(root.style.height).toBe(`${viewportHeight * 0.8}px`);
    expect(handle.getAttribute("aria-valuemax")).toBe(`${viewportHeight * 0.8}`);
    expect(getComputedStyle(root).maxHeight).toBe("80vh");

    act(() => {
      handle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientY: 40 }));
      window.dispatchEvent(new MouseEvent("pointermove", { clientY: 2000 }));
      window.dispatchEvent(new MouseEvent("pointerup", { clientY: 2000 }));
    });
    expect(root.style.height).toBe("126px");
  });

  it("caps keyboard resizing at the viewport limit", () => {
    jest.replaceProperty(window, "innerHeight", 1000);
    render(
      <Wrapper timelineHeight={795}>
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={jest.fn()}
          pause={jest.fn()}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );

    const root = screen.getByTestId("playback-controls");
    const handle = screen.getByRole("separator", { name: "Timeline height" });
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(root.style.height).toBe("800px");
    expect(handle.getAttribute("aria-valuenow")).toBe("800");
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(root.style.height).toBe("790px");
  });

  it("reclamps saved height and immediately follows the pointer after the viewport shrinks", async () => {
    jest.replaceProperty(window, "innerHeight", 500);
    render(
      <Wrapper timelineHeight={780}>
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={jest.fn()}
          pause={jest.fn()}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );

    const root = screen.getByTestId("playback-controls");
    const handle = screen.getByRole("separator", { name: "Timeline height" });
    expect(root.style.height).toBe("400px");

    jest.replaceProperty(window, "innerHeight", 1000);
    fireEvent(window, new Event("resize"));
    await waitFor(() => {
      expect(root.style.height).toBe("780px");
    });

    act(() => {
      handle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientY: 200 }));
    });
    jest.replaceProperty(window, "innerHeight", 500);
    fireEvent(window, new Event("resize"));
    await waitFor(() => {
      expect(root.style.height).toBe("400px");
      expect(handle.getAttribute("aria-valuemax")).toBe("400");
      expect(handle.getAttribute("aria-valuenow")).toBe("400");
    });
    act(() => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientY: 210 }));
    });
    expect(root.style.height).toBe("390px");

    act(() => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientY: 220 }));
      window.dispatchEvent(new MouseEvent("pointermove", { clientY: 230 }));
      window.dispatchEvent(new MouseEvent("pointerup", { clientY: 230 }));
    });
    expect(root.style.height).toBe("370px");
    expect(handle.getAttribute("aria-valuenow")).toBe("370");
  });

  it("follows the visible saved height when the viewport grows during a drag", async () => {
    jest.replaceProperty(window, "innerHeight", 500);
    render(
      <Wrapper timelineHeight={780}>
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={jest.fn()}
          pause={jest.fn()}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );

    const root = screen.getByTestId("playback-controls");
    const handle = screen.getByRole("separator", { name: "Timeline height" });
    expect(root.style.height).toBe("400px");
    act(() => {
      handle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientY: 200 }));
    });

    jest.replaceProperty(window, "innerHeight", 1000);
    fireEvent(window, new Event("resize"));
    await waitFor(() => {
      expect(root.style.height).toBe("780px");
      expect(handle.getAttribute("aria-valuemax")).toBe("800");
    });
    act(() => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientY: 210 }));
      window.dispatchEvent(new MouseEvent("pointerup", { clientY: 210 }));
    });
    expect(root.style.height).toBe("770px");
  });

  it("keeps the viewport cap even when it is below the usual minimum height", () => {
    jest.replaceProperty(window, "innerHeight", 150);
    render(
      <Wrapper>
        <PlaybackControls
          isPlaying={false}
          repeatEnabled={false}
          getTimeInfo={() => ({})}
          play={jest.fn()}
          pause={jest.fn()}
          seek={jest.fn()}
          enableRepeatPlayback={jest.fn()}
        />
      </Wrapper>,
    );

    const root = screen.getByTestId("playback-controls");
    const handle = screen.getByRole("separator", { name: "Timeline height" });
    expect(root.style.height).toBe("120px");
    expect(getComputedStyle(root).minHeight).toBe("min(126px, 80vh)");
    expect(handle.getAttribute("aria-valuemin")).toBe("120");
    expect(handle.getAttribute("aria-valuemax")).toBe("120");
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(root.style.height).toBe("120px");
  });
});

describe("<RealtimeVizPlaybackControls />", () => {
  it("shows the preparing prompt before the current player reports cache state", async () => {
    render(
      <Wrapper>
        <RealtimeVizPlaybackControls />
      </Wrapper>,
    );

    const button = screen.getByRole<HTMLButtonElement>("button", {
      name: "Switch to playback mode",
    });
    fireEvent.mouseOver(button.parentElement!);

    expect(
      await screen.findByText("Playback will be available after the first message is cached."),
    ).toBeTruthy();
  });

  it("disables replay when the current player did not create a cache", () => {
    render(
      <Wrapper realtimeHistory={{ status: "disabled", retentionWindowMs: 0 }}>
        <RealtimeVizPlaybackControls />
      </Wrapper>,
    );

    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Switch to playback mode" }).disabled,
    ).toBe(true);
  });

  it("enables replay only after the current player has cached data", () => {
    render(
      <Wrapper realtimeHistory={{ status: "ready", retentionWindowMs: 30_000 }}>
        <RealtimeVizPlaybackControls />
      </Wrapper>,
    );

    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Switch to playback mode" }).disabled,
    ).toBe(false);
  });

  describe("back / forward steps", () => {
    const at = { sec: 1, nsec: 0 };
    function renderStepControls(subscriber?: React.ReactNode) {
      const seek = jest.fn();
      const playUntil = jest.fn();
      render(
        <Wrapper>
          {subscriber}
          <PlaybackControls
            isPlaying={false}
            repeatEnabled={false}
            getTimeInfo={() => ({
              startTime: { sec: 0, nsec: 0 },
              endTime: { sec: 10, nsec: 0 },
              currentTime: at,
            })}
            play={jest.fn()}
            pause={jest.fn()}
            seek={seek}
            playUntil={playUntil}
            enableRepeatPlayback={jest.fn()}
          />
        </Wrapper>,
      );
      return { seek, playUntil };
    }
    const pressHome = (target: EventTarget, modifiers: Partial<KeyboardEventInit> = {}) => {
      act(() => {
        target.dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            code: "Home",
            key: "Home",
            ...modifiers,
          }),
        );
      });
    };
    const press = (key: "ArrowLeft" | "ArrowRight", modifiers: Partial<KeyboardEventInit> = {}) => {
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { bubbles: true, code: key, key, ...modifiers }),
        );
      });
    };

    it.each([0, 1, 8])(
      "steps mixed layouts from player time %is while the canvas shows 1s",
      (sec) => {
        let pipeline: React.ContextType<typeof ContextInternal>;
        function Probe(): ReactNull {
          const store = useContext(ContextInternal);
          useEffect(() => {
            pipeline = store;
          }, [store]);
          return ReactNull;
        }
        const { seek, playUntil } = renderStepControls(<Probe />);
        act(() => {
          pipeline!.setState(({ public: ctx }) => ({
            public: {
              ...ctx,
              playerState: {
                ...ctx.playerState,
                activeData: { ...ctx.playerState.activeData!, currentTime: { sec, nsec: 0 } },
              },
              sortedTopics: [
                { name: "/cam", schemaName: "foxglove.CompressedVideo" },
                { name: "/tf", schemaName: "tf2_msgs/TFMessage" },
              ],
              subscriptions: [{ topic: "/cam" }, { topic: "/tf" }],
            },
          }));
        });
        press("ArrowRight");
        expect(playUntil).toHaveBeenCalledWith({ sec, nsec: 100_000_000 });
        expect(seek).not.toHaveBeenCalled();
      },
    );

    it("routes both forward and backward steps through exact seek with Alt large, Shift small, and rapid accumulation", () => {
      const { seek, playUntil } = renderStepControls();
      press("ArrowRight");
      expect(seek).toHaveBeenLastCalledWith({ sec: 1, nsec: 100_000_000 });
      press("ArrowRight", { altKey: true });
      expect(seek).toHaveBeenLastCalledWith({ sec: 1, nsec: 600_000_000 });
      press("ArrowRight", { shiftKey: true });
      expect(seek).toHaveBeenLastCalledWith({ sec: 1, nsec: 610_000_000 });
      press("ArrowLeft");
      expect(seek).toHaveBeenLastCalledWith({ sec: 1, nsec: 510_000_000 });
      expect(seek).toHaveBeenCalledTimes(4);
      expect(playUntil).not.toHaveBeenCalled();
    });

    it("accumulates rapid consecutive ArrowRight and ArrowLeft keypresses without dropping inputs", () => {
      const { seek, playUntil } = renderStepControls();
      press("ArrowRight");
      press("ArrowRight");
      press("ArrowRight");
      press("ArrowLeft");
      expect(seek.mock.calls).toEqual([
        [{ sec: 1, nsec: 100_000_000 }],
        [{ sec: 1, nsec: 200_000_000 }],
        [{ sec: 1, nsec: 300_000_000 }],
        [{ sec: 1, nsec: 200_000_000 }],
      ]);
      expect(playUntil).not.toHaveBeenCalled();
    });

    it("keeps accumulating rapid steps when lastSeekTime increments before presentedTimeStore paints", () => {
      let pipelineStore: React.ContextType<typeof ContextInternal>;
      let lastSeekSeq = 1;

      function Probe(): ReactNull {
        const store = useContext(ContextInternal);
        useEffect(() => {
          pipelineStore = store;
        }, [store]);
        return ReactNull;
      }

      const seek = jest.fn((target: Time) => {
        // Simulate synchronous instant seek updating lastSeekTime & activeData.currentTime
        // BEFORE rAF paints presentedTimeStore (which still reports 1.0s).
        const dispatch = pipelineStore!.getState().dispatch as unknown as (action: {
          type: "set-mock-props";
          mockProps: Record<string, unknown>;
        }) => void;
        dispatch({
          type: "set-mock-props",
          mockProps: {
            playerId: "p1",
            startTime: { sec: 0, nsec: 0 },
            endTime: { sec: 10, nsec: 0 },
            currentTime: target,
            activeData: { lastSeekTime: ++lastSeekSeq },
          },
        });
      });

      render(
        <Wrapper>
          <Probe />
          <PlaybackControls
            isPlaying={false}
            repeatEnabled={false}
            getTimeInfo={() => ({
              startTime: { sec: 0, nsec: 0 },
              endTime: { sec: 10, nsec: 0 },
              // presentedTimeStore has not painted the new frame yet: still at 1.0s!
              currentTime: { sec: 1, nsec: 0 },
            })}
            play={jest.fn()}
            pause={jest.fn()}
            seek={seek}
            enableRepeatPlayback={jest.fn()}
          />
        </Wrapper>,
      );

      // First step increments lastSeekTime synchronously; second step also triggers an async
      // backfill increment on the store before the third keypress arrives.
      press("ArrowRight");
      press("ArrowRight");
      act(() => {
        const dispatch = pipelineStore!.getState().dispatch as unknown as (action: {
          type: "set-mock-props";
          mockProps: Record<string, unknown>;
        }) => void;
        dispatch({
          type: "set-mock-props",
          mockProps: {
            playerId: "p1",
            startTime: { sec: 0, nsec: 0 },
            endTime: { sec: 10, nsec: 0 },
            currentTime: { sec: 1, nsec: 200_000_000 },
            activeData: { lastSeekTime: ++lastSeekSeq },
          },
        });
      });
      press("ArrowRight");

      expect(seek.mock.calls).toEqual([
        [{ sec: 1, nsec: 100_000_000 }],
        [{ sec: 1, nsec: 200_000_000 }],
        [{ sec: 1, nsec: 300_000_000 }],
      ]);

      // Switching playerId invalidates the pending step anchor.
      act(() => {
        const dispatch = pipelineStore!.getState().dispatch as unknown as (action: {
          type: "set-mock-props";
          mockProps: Record<string, unknown>;
        }) => void;
        dispatch({
          type: "set-mock-props",
          mockProps: {
            playerId: "p2",
            startTime: { sec: 0, nsec: 0 },
            endTime: { sec: 10, nsec: 0 },
            currentTime: { sec: 1, nsec: 0 },
            activeData: { lastSeekTime: 1 },
          },
        });
      });
      press("ArrowRight");
      expect(seek).toHaveBeenLastCalledWith({ sec: 1, nsec: 100_000_000 });
    });

    it("jumps to the recording start with the button and the Home key", () => {
      const { seek } = renderStepControls();
      fireEvent.click(screen.getByRole("button", { name: "Jump to start" }));
      expect(seek).toHaveBeenLastCalledWith({ sec: 0, nsec: 0 });
      seek.mockClear();
      pressHome(document);
      expect(seek).toHaveBeenLastCalledWith({ sec: 0, nsec: 0 });
    });

    it("still jumps to the start on Home inside a tree, which has no Home of its own", () => {
      const { seek } = renderStepControls();
      const tree = document.createElement("div");
      tree.setAttribute("role", "tree");
      const item = document.createElement("button");
      tree.appendChild(item);
      document.body.appendChild(tree);
      pressHome(item);
      tree.remove();
      expect(seek).toHaveBeenLastCalledWith({ sec: 0, nsec: 0 });
    });

    it("leaves Home to modifiers, menus, lists, dialogs and handlers that took it", () => {
      const { seek } = renderStepControls();
      for (const modifiers of [
        { ctrlKey: true },
        { metaKey: true },
        { altKey: true },
        { shiftKey: true },
      ]) {
        pressHome(document, modifiers);
      }
      for (const role of ["menu", "listbox", "tablist", "grid", "dialog"]) {
        const owner = document.createElement("div");
        owner.setAttribute("role", role);
        const item = document.createElement("button");
        owner.appendChild(item);
        document.body.appendChild(owner);
        pressHome(item);
        owner.remove();
      }
      const prevent = (event: Event) => {
        event.preventDefault();
      };
      document.body.addEventListener("keydown", prevent);
      pressHome(document.body);
      document.body.removeEventListener("keydown", prevent);
      expect(seek).not.toHaveBeenCalled();
    });

    it("ignores a deferred frame-step seek after the user seeks elsewhere", () => {
      const step = jest.fn<
        ReturnType<PlaybackStepOverride["step"]>,
        Parameters<PlaybackStepOverride["step"]>
      >((_direction, modifiers) =>
        modifiers?.altKey === true
          ? { handled: false, modifiers: { altKey: false, shiftKey: false } }
          : { handled: true },
      );
      const unregister = registerWorkspaceSlot(slots, "playbackStep", "test", {
        backwardLabel: "Previous camera frame",
        forwardLabel: "Next camera frame",
        step,
      });
      try {
        const { seek } = renderStepControls();
        press("ArrowRight");
        const [, , seekTo, , isCurrent] = step.mock.calls[0]!;
        expect(isCurrent()).toBe(true);
        press("ArrowLeft", { altKey: true });
        expect(isCurrent()).toBe(false);
        expect(seek).toHaveBeenCalledTimes(1);
        seekTo(2_000_000_000n);
        expect(seek).toHaveBeenCalledTimes(1);
      } finally {
        act(() => {
          unregister();
        });
      }
    });

    it("hands steps to a registered override, which seeks to its exact target", () => {
      const step = jest.fn<
        ReturnType<PlaybackStepOverride["step"]>,
        Parameters<PlaybackStepOverride["step"]>
      >((_direction, modifiers, seekTo) => {
        if (modifiers?.altKey === true) {
          // Alt keeps the player's time step at its default length.
          return { handled: false, modifiers: { altKey: false, shiftKey: modifiers.shiftKey } };
        }
        seekTo(2_000_000_000n);
        return { handled: true };
      });
      let unregister = () => {};
      act(() => {
        unregister = registerWorkspaceSlot(slots, "playbackStep", "test", {
          backwardLabel: "Previous camera frame",
          forwardLabel: "Next camera frame",
          step,
        });
      });
      try {
        const { seek, playUntil } = renderStepControls();
        expect(screen.getByRole("button", { name: "Next camera frame" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Previous camera frame" })).toBeTruthy();

        press("ArrowRight", { shiftKey: true });
        expect(step).toHaveBeenLastCalledWith(
          1,
          expect.objectContaining({ shiftKey: true }),
          expect.any(Function),
          1_000_000_000n,
          expect.any(Function),
        );
        expect(seek).toHaveBeenLastCalledWith({ sec: 2, nsec: 0 });
        expect(playUntil).not.toHaveBeenCalled();

        press("ArrowRight", { altKey: true });
        expect(seek).toHaveBeenLastCalledWith({ sec: 1, nsec: 100_000_000 });
        press("ArrowRight", { altKey: true, shiftKey: true });
        expect(seek).toHaveBeenLastCalledWith({ sec: 1, nsec: 110_000_000 });
        expect(playUntil).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Previous camera frame" }));
        expect(step).toHaveBeenLastCalledWith(
          -1,
          undefined,
          expect.any(Function),
          1_000_000_000n,
          expect.any(Function),
        );
      } finally {
        act(() => {
          unregister();
        });
      }
    });
  });
});
