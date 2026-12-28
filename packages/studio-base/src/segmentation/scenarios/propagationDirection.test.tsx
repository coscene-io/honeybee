/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { ThemeProvider } from "@mui/material/styles";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

import { createMuiTheme } from "@foxglove/theme";

import { GlobalPropagationLock } from "../components/GlobalPropagationLock";
import { SegmentationPropagateButton } from "../components/SegmentationPropagateButton";
import { SegmentationError } from "../errors";
import { PROPAGATION_PREPARATION_TIMEOUT_MS } from "../propagationRunner";
import { frameInstanceKey, propagationTargets } from "../service";
import { render, testHost, installSegmentationTestHost } from "../testing/host";
import { createMockSegmentationRuntime } from "../testing/mockRuntime";
import { createSeedDocument, setMockControls } from "../testing/mockService";
import { allowSlowRunner } from "../testing/slowRunner";
import type { SegmentationDocument } from "../types";

allowSlowRunner();

installSegmentationTestHost();

const theme = createMuiTheme("light", "en");
/** Five frames per second in the mock recording: frame-20 has frames on both sides. */
const SEED_FRAME = "frame-20";
const polygon = (id: string, x: number) => ({
  id,
  points: [
    { x, y: 0.2 },
    { x: x + 0.1, y: 0.2 },
    { x: x + 0.05, y: 0.6 },
  ],
});

/** Seeds only instance-1 and instance-2 on the seed frame. */
function seed(document: SegmentationDocument): void {
  for (const key of Object.keys(document.annotations)) {
    if (document.annotations[key]!.frameId === SEED_FRAME) {
      delete document.annotations[key];
    }
  }
  for (const [instanceId, x] of [
    ["instance-1", 0.1],
    ["instance-2", 0.6],
  ] as const) {
    document.annotations[frameInstanceKey(SEED_FRAME, instanceId)] = {
      frameId: SEED_FRAME,
      instanceId,
      kind: "polygons",
      polygons: [polygon(`${instanceId}-P`, x)],
    };
  }
}

async function setup() {
  const document = createSeedDocument();
  seed(document);
  const runtime = createMockSegmentationRuntime(document);
  setMockControls(runtime.service, { delayMs: 0, streamDelayMs: 0 });
  await runtime.initialize();
  act(() => {
    runtime.store.getState().setCurrentFrame(SEED_FRAME);
  });
  // The player the session drives: a seek moves its clock and counts as a seek, and every
  // change is reported to the session's playback subscribers.
  const listeners = new Set<() => void>();
  const player = new Proxy(
    {
      clockNs: BigInt(
        runtime.store.getState().document!.frames.find((f) => f.id === SEED_FRAME)!.logTimeNs,
      ),
      lastSeekTime: 1,
      isPlaying: false,
    },
    {
      set(target, key, value) {
        Reflect.set(target, key, value);
        for (const listener of [...listeners]) {
          listener();
        }
        return true;
      },
    },
  );
  const seek = jest.fn((logTimeNs: bigint) => {
    player.clockNs = logTimeNs;
    player.lastSeekTime++;
  });
  const play = jest.fn(() => {
    player.isPlaying = true;
  });
  const pause = jest.fn(() => {
    player.isPlaying = false;
  });
  testHost().session.setState({
    seek,
    play,
    pause,
    playback: () => ({ ...player }),
    subscribePlayback: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    runtime,
    open: true,
    panelId: "canvas-a",
    sourceReady: true,
    surfaces: { "canvas-a": { frameId: SEED_FRAME, sourceReady: true } },
  });
  render(
    <ThemeProvider theme={theme}>
      <SegmentationPropagateButton panelId="canvas-a" />
    </ThemeProvider>,
  );
  const original = runtime.service.propagate.bind(runtime.service);
  const propagate = jest.spyOn(runtime.service, "propagate");
  fireEvent.click(screen.getByRole("button", { name: "Propagate" }));
  // Exercise the one-second window through the custom range.
  fireEvent.click(screen.getByRole("radio", { name: "Custom" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Custom range" }), {
    target: { value: "1" },
  });
  return { runtime, propagate, original, player, seek, play, pause };
}

async function start(runtime: Awaited<ReturnType<typeof setup>>["runtime"]) {
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Start propagation" })).toHaveProperty(
      "disabled",
      false,
    );
  });
  fireEvent.click(screen.getByRole("button", { name: "Start propagation" }));
  await waitFor(() => {
    expect(runtime.store.getState().propagation.status).toBe("completed");
  });
}

const seedNs = (runtime: Awaited<ReturnType<typeof setup>>["runtime"]) =>
  BigInt(runtime.store.getState().document!.frames.find((f) => f.id === SEED_FRAME)!.logTimeNs);

afterEach(() => {
  cleanup();
  testHost().session.setState({
    runtime: undefined,
    open: false,
    panelId: undefined,
    surfaces: {},
  });
});

describe("propagation direction", () => {
  it("orders backward targets latest first and excludes the seed", () => {
    const frames = createSeedDocument().frames.filter((frame) => frame.videoId === "video-1");
    const source = frames[20]!;
    expect(propagationTargets(frames, source, frames[22]!.logTimeNs).map((f) => f.id)).toEqual([
      "frame-21",
      "frame-22",
    ]);
    expect(propagationTargets(frames, source, frames[18]!.logTimeNs).map((f) => f.id)).toEqual([
      "frame-19",
      "frame-18",
    ]);
    expect(() => propagationTargets(frames, source, source.logTimeNs)).toThrow("differ");
  });

  it("propagates only the checked instances", async () => {
    const { runtime, propagate } = await setup();
    fireEvent.click(screen.getByRole("checkbox", { name: /Object 1/ }));
    await start(runtime);
    expect(propagate).toHaveBeenCalledTimes(1);
    expect(propagate.mock.calls[0]![0].seeds?.map((item) => item.instanceId)).toEqual([
      "instance-1",
    ]);
  });

  it("defaults to the instances selected in the tree", async () => {
    const { runtime, propagate } = await setup();
    act(() => {
      runtime.store.getState().setSelection([{ type: "instance", id: "instance-2" }]);
    });
    const boxes = () =>
      screen
        .getAllByRole("checkbox")
        .map((box) => [(box as HTMLInputElement).checked, box.getAttribute("data-indeterminate")]);
    // The select-all row comes first and shows a partial choice as indeterminate.
    expect(boxes()).toEqual([
      [false, "true"],
      [false, "false"],
      [true, "false"],
    ]);
    await start(runtime);
    expect(propagate.mock.calls[0]![0].seeds?.map((item) => item.instanceId)).toEqual([
      "instance-2",
    ]);
  });

  it("select all checks every instance, then clears them all", async () => {
    const { runtime, propagate } = await setup();
    const all = () =>
      screen.getByRole<HTMLInputElement>("checkbox", { name: "Select all instances" });
    const start = screen.getByRole("button", { name: "Start propagation" });
    fireEvent.click(screen.getByRole("checkbox", { name: /Object 1/ }));
    expect(screen.getByText("1 / 2")).toBeTruthy();
    // Partial: one click checks all, keeping the user's picks.
    fireEvent.click(all());
    expect(all().checked).toBe(true);
    expect(screen.getByText("2 / 2")).toBeTruthy();
    // Everything checked: one click clears all and blocks starting.
    fireEvent.click(all());
    expect(screen.getByText("0 / 2")).toBeTruthy();
    expect(screen.getByText("Select at least one instance")).toBeTruthy();
    expect(start).toHaveProperty("disabled", true);
    fireEvent.click(all());
    await waitFor(() => {
      expect(start).toHaveProperty("disabled", false);
    });
    fireEvent.click(start);
    await waitFor(() => {
      expect(runtime.store.getState().propagation.status).toBe("completed");
    });
    expect(propagate.mock.calls[0]![0].seeds?.map((item) => item.instanceId)).toEqual([
      "instance-1",
      "instance-2",
    ]);
  });

  it("propagates backward onto earlier frames", async () => {
    const { runtime, propagate } = await setup();
    fireEvent.click(screen.getByRole("radio", { name: "Backward" }));
    await start(runtime);
    const request = propagate.mock.calls[0]![0];
    expect(BigInt(request.endTimeNs)).toBeLessThan(seedNs(runtime));
    // Results land on frame-19 … frame-15 (one second before the seed) and nowhere else.
    const written = runtime.store
      .getState()
      .stagedOperations.filter((op) => op.labelKey === "opLabelPropagateFrame")
      .flatMap((op) => Object.keys(op.patch.annotations ?? {}));
    expect(new Set(written)).toEqual(
      new Set(
        [19, 18, 17, 16, 15].flatMap((index) =>
          ["instance-1", "instance-2"].map((id) => frameInstanceKey(`frame-${index}`, id)),
        ),
      ),
    );
    // The timeline stayed on the seed during the run.
    expect(runtime.store.getState().currentFrameId).toBe(SEED_FRAME);
  });

  const logTimeOf = (runtime: Awaited<ReturnType<typeof setup>>["runtime"], frameId: string) =>
    BigInt(runtime.store.getState().document!.frames.find((f) => f.id === frameId)!.logTimeNs);

  it.each([
    ["Forward", SEED_FRAME, "frame-25"],
    ["Backward", "frame-15", SEED_FRAME],
    ["Both ways", "frame-15", "frame-25"],
  ] as const)(
    "plays a completed %s run once over its range and stops on its last frame",
    async (direction, from, to) => {
      const { runtime, seek, play, pause, propagate, player } = await setup();
      fireEvent.click(screen.getByRole("radio", { name: direction }));
      await start(runtime);
      await waitFor(() => {
        expect(play).toHaveBeenCalledTimes(1);
      });
      expect(propagate).toHaveBeenCalledTimes(direction === "Both ways" ? 2 : 1);
      if (from === SEED_FRAME) {
        // Already on the start: the player would ignore the seek.
        expect(seek).not.toHaveBeenCalled();
      } else {
        expect(seek.mock.calls).toEqual([[logTimeOf(runtime, from)]]);
        expect(seek.mock.invocationCallOrder[0]).toBeLessThan(play.mock.invocationCallOrder[0]!);
      }
      // Short of the end the replay keeps playing.
      player.clockNs = logTimeOf(runtime, to) - 1n;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(pause).not.toHaveBeenCalled();
      // A tick past the last frame: pause, and land exactly on it.
      player.clockNs = logTimeOf(runtime, to) + 20_000_000n;
      await waitFor(() => {
        expect(pause).toHaveBeenCalledTimes(1);
      });
      expect(player.isPlaying).toBe(false);
      expect(seek.mock.calls.at(-1)).toEqual([logTimeOf(runtime, to)]);
      expect(pause.mock.invocationCallOrder[0]).toBeLessThan(seek.mock.invocationCallOrder.at(-1)!);
    },
  );

  it.each(["seek", "pause"] as const)(
    "leaves the player to the user after a %s during the replay",
    async (action) => {
      const { runtime, seek, play, pause, player } = await setup();
      await start(runtime);
      await waitFor(() => {
        expect(play).toHaveBeenCalledTimes(1);
      });
      // Let the replay see the player playing before the user acts.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      if (action === "seek") {
        player.lastSeekTime++;
      } else {
        player.isPlaying = false;
      }
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      player.clockNs = logTimeOf(runtime, "frame-25") + 20_000_000n;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(pause).toHaveBeenCalledTimes(action === "seek" ? 1 : 0);
      expect(player.isPlaying).toBe(false);
      expect(seek).not.toHaveBeenCalled();
    },
  );

  it("plays only once its own seek has landed, then stops at the end", async () => {
    const { runtime, seek, play, pause, player } = await setup();
    // The real player reports a seek only once it has read the new position.
    let land: (() => void) | undefined;
    seek.mockImplementation((logTimeNs: bigint) => {
      land = () => {
        player.clockNs = logTimeNs;
        player.lastSeekTime++;
      };
    });
    fireEvent.click(screen.getByRole("radio", { name: "Backward" }));
    await start(runtime);
    await waitFor(() => {
      expect(seek).toHaveBeenCalledTimes(1);
    });
    expect(play).not.toHaveBeenCalled();
    act(() => {
      land!();
    });
    expect(play).toHaveBeenCalledTimes(1);
    act(() => {
      player.clockNs = seedNs(runtime) + 20_000_000n;
    });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(seek.mock.calls.at(-1)).toEqual([seedNs(runtime)]);
  });

  it("only shows the start of the result when the player cannot pause", async () => {
    const { runtime, seek, play } = await setup();
    act(() => {
      testHost().session.setState({ pause: undefined });
    });
    fireEvent.click(screen.getByRole("radio", { name: "Backward" }));
    await start(runtime);
    await waitFor(() => {
      expect(seek).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(seek.mock.calls).toEqual([[logTimeOf(runtime, "frame-15")]]);
    expect(play).not.toHaveBeenCalled();
  });

  it.each(["seek", "play"] as const)(
    "does not take the player back after the user's %s during the run",
    async (action) => {
      const { runtime, seek, play, propagate, original, player } = await setup();
      propagate.mockImplementation(async function* (request, signal) {
        if (action === "seek") {
          player.clockNs += 1_000_000n;
          player.lastSeekTime++;
        } else {
          player.isPlaying = true;
        }
        yield* original(request, signal);
      });
      await start(runtime);
      // Give a late autoplay every chance to show up.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(seek).not.toHaveBeenCalled();
      expect(play).not.toHaveBeenCalled();
    },
  );

  it("does not play a stopped run", async () => {
    const { runtime, seek, play, propagate, original } = await setup();
    propagate.mockImplementation(async function* (request, signal) {
      runtime.store.getState().stopPropagation();
      yield* original(request, signal);
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start propagation" })).toHaveProperty(
        "disabled",
        false,
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Start propagation" }));
    await waitFor(() => {
      expect(runtime.store.getState().propagation.status).toBe("cancelled");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(seek).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });

  /** Picks the custom range and types it in the given unit. */
  function customRange(value: string, unit: "Seconds" | "Frames" = "Seconds") {
    fireEvent.click(screen.getByRole("radio", { name: "Custom" }));
    if (unit === "Frames") {
      fireEvent.mouseDown(screen.getByRole("combobox", { name: "Range unit" }));
      fireEvent.click(screen.getByRole("option", { name: "frames" }));
    }
    fireEvent.change(screen.getByRole("textbox", { name: "Custom range" }), {
      target: { value },
    });
  }

  it.each([
    ["Forward", "3", "Frames", "frame-23"],
    ["Backward", "3", "Frames", "frame-17"],
    ["Forward", "0.4", "Seconds", "frame-22"],
    ["Backward", "0.4", "Seconds", "frame-18"],
  ] as const)("propagates %s over a custom range of %s %s", async (direction, value, unit, end) => {
    const { runtime, propagate } = await setup();
    fireEvent.click(screen.getByRole("radio", { name: direction }));
    customRange(value, unit);
    await start(runtime);
    expect(propagate).toHaveBeenCalledTimes(1);
    expect(BigInt(propagate.mock.calls[0]![0].endTimeNs)).toBe(logTimeOf(runtime, end));
  });

  it("runs each side of a both-ways custom frame range over that many frames", async () => {
    const { runtime, propagate } = await setup();
    fireEvent.click(screen.getByRole("radio", { name: "Both ways" }));
    customRange("2", "Frames");
    await start(runtime);
    await waitFor(() => {
      expect(propagate).toHaveBeenCalledTimes(2);
    });
    expect(propagate.mock.calls.map((call) => BigInt(call[0].endTimeNs))).toEqual([
      logTimeOf(runtime, "frame-22"),
      logTimeOf(runtime, "frame-18"),
    ]);
  });

  it.each([
    ["abc", "Seconds", "Enter seconds greater than 0, with at most 3 decimals"],
    ["0", "Seconds", "Enter seconds greater than 0, with at most 3 decimals"],
    ["1.2345", "Seconds", "Enter seconds greater than 0, with at most 3 decimals"],
    ["61", "Seconds", "Too large: at most 60 seconds per direction"],
    ["1.5", "Frames", "Enter a whole number of frames greater than 0"],
    ["1801", "Frames", "Too large: at most 1800 frames per direction"],
  ] as const)("rejects a custom range of %s %s", async (value, unit, message) => {
    await setup();
    customRange(value, unit);
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start propagation" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("shows how many frames a range of seconds covers, and the cap on a fast camera", async () => {
    const { runtime } = await setup();
    // The mock camera runs at 5 fps; the setup picked 1 s.
    expect(screen.getByText("At about 5 fps: about 5 frames per direction")).toBeTruthy();
    act(() => {
      const document = runtime.store.getState().document!;
      runtime.store.setState({
        document: { ...document, videos: document.videos.map((video) => ({ ...video, fps: 120 })) },
      });
    });
    fireEvent.click(screen.getByRole("radio", { name: "20 s" }));
    expect(
      screen.getByText(
        "At about 120 fps this is about 2400 frames, over the limit of 1800 frames per direction: each direction propagates only the 1800 frames nearest the seed.",
      ),
    ).toBeTruthy();
  });

  it("starts a unit change from that unit's default instead of reusing the number", async () => {
    await setup();
    customRange("7");
    fireEvent.mouseDown(screen.getByRole("combobox", { name: "Range unit" }));
    fireEvent.click(screen.getByRole("option", { name: "frames" }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Custom range" }).value).toBe(
      "300",
    );
  });

  it("runs backward after a failed forward side and keeps both outcomes", async () => {
    const { runtime, propagate, original, play } = await setup();
    propagate.mockImplementation(async function* (request, signal) {
      if (BigInt(request.endTimeNs) > seedNs(runtime)) {
        throw new SegmentationError("errorPropagationMultipleSourceFiles");
      }
      yield* original(request, signal);
    });
    fireEvent.click(screen.getByRole("radio", { name: "Both ways" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start propagation" })).toHaveProperty(
        "disabled",
        false,
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Start propagation" }));
    await waitFor(() => {
      expect(propagate).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(runtime.store.getState().propagation.status).toBe("completed");
    });
    // The backward side landed on frame-19 … frame-15.
    const written = runtime.store
      .getState()
      .stagedOperations.filter((op) => op.labelKey === "opLabelPropagateFrame")
      .flatMap((op) => Object.keys(op.patch.annotations ?? {}));
    expect(new Set(written)).toEqual(
      new Set(
        [19, 18, 17, 16, 15].flatMap((index) =>
          ["instance-1", "instance-2"].map((id) => frameInstanceKey(`frame-${index}`, id)),
        ),
      ),
    );
    // The forward failure is still reported, in words the user can act on.
    await waitFor(() => {
      expect(runtime.store.getState().error).toMatch(
        /^Propagation failed in part\. \[Forward, request [\w-]+\] This recording is made of several files/,
      );
    });
    expect(runtime.store.getState().error).toContain("local drafts");
    // A partial result is not replayed.
    expect(play).not.toHaveBeenCalled();
  });

  it("names both failed directions without claiming any drafts when neither returned frames", async () => {
    const { runtime, propagate } = await setup();
    propagate.mockImplementation(async function* (request) {
      yield* [];
      throw new SegmentationError(
        BigInt(request.endTimeNs) > seedNs(runtime)
          ? "errorPropagationMultipleSourceFiles"
          : "errorPropagationEndEqualsSeed",
      );
    });
    fireEvent.click(screen.getByRole("radio", { name: "Both ways" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start propagation" })).toHaveProperty(
        "disabled",
        false,
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Start propagation" }));
    await waitFor(() => {
      expect(propagate).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(runtime.store.getState().error).toContain("[Backward, request");
    });
    const error = runtime.store.getState().error!;
    // Both failed: not "in part". Each direction names its own request, for tracing it.
    expect(error).toMatch(/^Propagation failed in both directions\. /);
    const requestIds = [...error.matchAll(/request ([\w-]+)\]/g)].map((match) => match[1]);
    expect(requestIds).toHaveLength(2);
    expect(new Set(requestIds).size).toBe(2);
    expect(error).toMatch(/\[Forward, request [\w-]+\] This recording is made of several files/);
    expect(error).toMatch(/\[Backward, request [\w-]+\] End time must differ from the seed frame/);
    expect(error).toContain("No frames were received");
    expect(error).not.toContain("local drafts");
  });

  it.each([
    ["acknowledged at once", {}, "cancelled"],
    ["acknowledged late", { cancelDelayMs: 300 }, "cancelled"],
    ["not acknowledged", { failCancelNext: true }, "stopping"],
  ] as const)(
    "does not run backward after the user stopped forward, the stop %s",
    async (_case, controls, settled) => {
      const { runtime, propagate, original } = await setup();
      setMockControls(runtime.service, controls);
      const startPropagation = jest.spyOn(runtime.store.getState(), "startPropagation");
      propagate.mockImplementation(async function* (request, signal) {
        runtime.store.getState().stopPropagation();
        yield* original(request, signal);
      });
      fireEvent.click(screen.getByRole("radio", { name: "Both ways" }));
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Start propagation" })).toHaveProperty(
          "disabled",
          false,
        );
      });
      fireEvent.click(screen.getByRole("button", { name: "Start propagation" }));
      await waitFor(() => {
        expect(runtime.store.getState().propagation.status).toBe(settled);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
      });
      // Not even tried: while the stop is pending the store would refuse it with an error.
      expect(startPropagation).toHaveBeenCalledTimes(1);
      expect(propagate).toHaveBeenCalledTimes(1);
      expect(runtime.store.getState().propagation.status).toBe(settled);
    },
  );

  it("both directions run forward, then backward", async () => {
    const { runtime, propagate } = await setup();
    fireEvent.click(screen.getByRole("radio", { name: "Both ways" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start propagation" })).toHaveProperty(
        "disabled",
        false,
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Start propagation" }));
    await waitFor(() => {
      expect(propagate).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(runtime.store.getState().propagation.status).toBe("completed");
    });
    const [forward, backward] = propagate.mock.calls.map(
      (call) => BigInt(call[0].endTimeNs) - seedNs(runtime),
    );
    expect(forward).toBeGreaterThan(0n);
    expect(backward).toBeLessThan(0n);
  });
  /** Lets the closing popover and the form's last updates settle inside act. */
  async function settle(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
  }

  async function startBothWays(runtime: Awaited<ReturnType<typeof setup>>["runtime"]) {
    fireEvent.click(screen.getByRole("radio", { name: "Both ways" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start propagation" })).toHaveProperty(
        "disabled",
        false,
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Start propagation" }));
    // Await inside waitFor (act): the form's launch updates state right after the click.
    await waitFor(() => {
      expect(runtime.store.getState().propagation.status).not.toBe("idle");
    });
  }

  it("names the run and the time waited in the lock while a side is being prepared", async () => {
    const { runtime, propagate, original } = await setup();
    render(<GlobalPropagationLock />);
    let releaseBackward = () => {};
    const backwardHeld = new Promise<void>((resolve) => {
      releaseBackward = resolve;
    });
    propagate.mockImplementation(async function* (request, signal) {
      if (BigInt(request.endTimeNs) < seedNs(runtime)) {
        await backwardHeld;
      }
      yield* original(request, signal);
    });
    await startBothWays(runtime);
    // The lock closes between the runs: read the one showing now.
    const lockText = () =>
      screen.getByRole("dialog", { name: "Live propagation lock" }).textContent;
    await waitFor(() => {
      expect(lockText()).toContain("Run 2 of 2: Backward");
    });
    expect(lockText()).toContain("15–40 seconds");
    expect(lockText()).toMatch(/Waited \d+ s/);
    act(() => {
      releaseBackward();
    });
    await waitFor(() => {
      expect(runtime.store.getState().propagation.status).toBe("completed");
    });
    await settle();
  });

  it("counts the seconds waited from the run's start", () => {
    const runtime = createMockSegmentationRuntime(createSeedDocument());
    testHost().session.setState({ runtime, open: true });
    jest.useFakeTimers({ now: 1_000_000 });
    try {
      runtime.store.setState({
        propagation: {
          status: "running",
          processedFrames: 0,
          startedAt: 1_000_000 - 42_000,
          segment: { index: 1, count: 2, direction: "forward" },
        },
      });
      act(() => {
        render(<GlobalPropagationLock />);
      });
      const lock = screen.getByRole("dialog", { name: "Live propagation lock" });
      expect(lock.textContent).toContain("Waited 42 s");
      expect(lock.textContent).toContain("Run 1 of 2: Forward");
      act(() => {
        jest.advanceTimersByTime(3000);
      });
      expect(lock.textContent).toContain("Waited 45 s");
      // A single-direction request names no run.
      act(() => {
        runtime.store.setState({
          propagation: { status: "running", processedFrames: 0, startedAt: Date.now() },
        });
      });
      expect(lock.textContent).not.toContain("Run ");
      expect(lock.textContent).toContain("Waited 0 s");
      // Unlock inside act, so the stop button's focus ripple settles on the fake clock.
      act(() => {
        runtime.store.setState({ propagation: { status: "completed", processedFrames: 0 } });
        jest.advanceTimersByTime(1000);
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it("reports a backward side refused at start once the popover has closed", async () => {
    const { runtime } = await setup();
    const store = runtime.store;
    const realStart = store.getState().startPropagation;
    let calls = 0;
    act(() => {
      store.setState({
        startPropagation: async (request, options) => {
          calls++;
          if (calls === 2) {
            throw new SegmentationError("errorSeedMismatch");
          }
          await realStart(request, options);
        },
      });
    });
    await startBothWays(runtime);
    await waitFor(() => {
      expect(store.getState().error).toMatch(
        /^Propagation failed in part\. \[Backward, not sent\] /,
      );
    });
    // The popover closed when forward started; the reason is in the store, not a gone form.
    expect(screen.queryByRole("button", { name: "Start propagation" })).toBeNull();
    expect(calls).toBe(2);
    await settle();
  });

  it("reports a single run refused at start, after the popover closed", async () => {
    const { runtime, propagate } = await setup();
    act(() => {
      runtime.store.setState({
        startPropagation: async () => {
          throw new SegmentationError("errorSeedMismatch");
        },
      });
    });
    fireEvent.click(screen.getByRole("radio", { name: "Forward" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start propagation" })).toHaveProperty(
        "disabled",
        false,
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Start propagation" }));
    await waitFor(() => {
      expect(runtime.store.getState().error).toBeDefined();
    });
    expect(runtime.store.getState().error).toBe(
      "Selected seed does not belong to the source frame and instance",
    );
    expect(propagate).not.toHaveBeenCalled();
    await settle();
  });

  it("runs backward after forward timed out in preparation and reports the timeout", async () => {
    const { runtime, propagate, original } = await setup();
    propagate.mockImplementation(async function* (request, signal) {
      if (BigInt(request.endTimeNs) > seedNs(runtime)) {
        // Forward: the server never answers.
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }
      yield* original(request, signal);
    });
    // Fake from before the start, so the run's timeout is on the fake clock.
    jest.useFakeTimers();
    try {
      await startBothWays(runtime);
      await waitFor(() => {
        expect(propagate).toHaveBeenCalledTimes(1);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(PROPAGATION_PREPARATION_TIMEOUT_MS + 1000);
      });
    } finally {
      jest.useRealTimers();
    }
    await waitFor(() => {
      expect(propagate).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(runtime.store.getState().error).toMatch(
        /^Propagation failed in part\. \[Forward, request [\w-]+\] the service did not start returning results within 120 seconds/,
      );
    });
    expect(runtime.store.getState().propagation.status).toBe("completed");
    await settle();
  });
});
