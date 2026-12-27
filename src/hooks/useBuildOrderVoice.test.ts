// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BuildOrder } from "../types/build";
import type { GameSnapshot } from "../types/sc2";
import { type VoiceOptions, useBuildOrderVoice } from "./useBuildOrderVoice";
import { useInterpolatedClock } from "./useInterpolatedClock";
import { useRecurringCues } from "./useRecurringCues";

const speakMock = vi.fn();
const cancelAllMock = vi.fn();

vi.mock("../lib/speech", () => ({
  speak: (text: string, rate: number) => speakMock(text, rate),
  cancelAll: () => cancelAllMock(),
}));

const ORDER: BuildOrder = {
  matchup: "TvX",
  race: "Terran",
  name: "test",
  leadTimeSec: 4,
  steps: [
    { time: 17, say: "补给站" }, // trigger 13
    { time: 30, say: "兵营" }, // trigger 26
    { time: 40, say: "精炼厂" }, // trigger 36
  ],
};

function liveSnapshot(overrides: Partial<GameSnapshot> = {}): GameSnapshot {
  return {
    connected: true,
    status: "ok",
    in_game: true,
    is_replay: false,
    display_time: 0,
    players: [{ id: 1, name: "P1", type: "user", race: "Terr", result: "Undecided" }],
    ...overrides,
  };
}

const VOICE_ON: VoiceOptions = {
  voiceEnabled: true,
  voiceRate: 1.2,
  leadTimeSecOverride: null,
};

describe("useBuildOrderVoice", () => {
  beforeEach(() => {
    speakMock.mockReset();
    cancelAllMock.mockReset();
  });

  it("seeds the spoken set for a late-connect game, suppressing past steps", () => {
    // First live snapshot at clock 30: steps 0 (t13) and 1 (t26) already passed.
    const { result } = renderHook(() =>
      useBuildOrderVoice(liveSnapshot(), ORDER, 30, VOICE_ON),
    );

    expect(result.current.spokenCount).toBe(2);
    expect(speakMock).not.toHaveBeenCalled();
    expect(result.current.nextStep?.say).toBe("精炼厂");
  });

  it("switches at 00:35 to the new 00:44 cue even if its index was spoken", () => {
    const other: BuildOrder = {
      ...ORDER,
      name: "second",
      leadTimeSec: 0,
      steps: [{ time: 12, say: "过去" }, { time: 44, say: "换线" }],
    };
    const { rerender, result } = renderHook(
      ({ order, time }) => useBuildOrderVoice(liveSnapshot(), order, time, VOICE_ON),
      { initialProps: { order: ORDER, time: 35 } },
    );

    rerender({ order: other, time: 35 });
    expect(result.current.nextStep?.time).toBe(44);
    expect([...result.current.spoken]).toEqual([0]);
    expect(speakMock).not.toHaveBeenCalled();

    rerender({ order: other, time: 44 });
    rerender({ order: other, time: 44 });
    expect(speakMock.mock.calls).toEqual([["换线", 1.2]]);
  });

  it("clears queued steps and recurring speech together on a live switch", async () => {
    const { createSpeechQueue } = await vi.importActual<typeof import("../lib/speech")>(
      "../lib/speech",
    );
    const played: string[] = [];
    const queue = createSpeechQueue({
      now: () => 0,
      speakOne: async ({ text }) => {
        played.push(text);
      },
    });
    speakMock.mockImplementation((text: string, rate: number) =>
      queue.enqueue({ text, rate, enqueuedAt: 0 }),
    );
    cancelAllMock.mockImplementation(queue.clear);
    const first: BuildOrder = {
      ...ORDER,
      recurring: [{ say: "侦查", startSec: 35, intervalSec: 30 }],
    };
    const { rerender, result } = renderHook(
      ({ order, time }) => {
        const snapshot = liveSnapshot({ display_time: time });
        const voice = useBuildOrderVoice(snapshot, order, time, VOICE_ON);
        useRecurringCues(snapshot, order, time, VOICE_ON);
        return voice;
      },
      { initialProps: { order: first, time: 0 } },
    );

    rerender({ order: first, time: 35 });
    expect(speakMock.mock.calls.map(([text]) => text)).toEqual([
      "补给站", "兵营", "侦查",
    ]);
    expect(played).toEqual(["补给站"]); // already in flight, two still pending
    const beforeSwitch = result.current.lastTriggered;
    rerender({ order: { ...ORDER, name: "other", steps: [] }, time: 35 });
    await Promise.resolve();
    expect(played).toEqual(["补给站"]);
    expect(cancelAllMock).toHaveBeenCalledTimes(1);
    expect(beforeSwitch?.say).toBe("兵营");
    expect(result.current.lastTriggered).toBeNull();
  });

  it("uses the first live poll after idle or replay, skipping only expired cues", () => {
    const { rerender, result, unmount } = renderHook(
      (snapshot: GameSnapshot) =>
        useBuildOrderVoice(snapshot, ORDER, useInterpolatedClock(snapshot), VOICE_ON),
      { initialProps: liveSnapshot({ in_game: false }) },
    );

    rerender(liveSnapshot({ display_time: 35 }));
    expect(speakMock).not.toHaveBeenCalled();
    expect(result.current.nextStep?.say).toBe("精炼厂");
    expect(result.current.lastTriggered).toBeNull();
    rerender(liveSnapshot({ is_replay: true, display_time: 38 }));
    rerender(liveSnapshot({ display_time: 35 }));
    expect(result.current.nextStep?.say).toBe("精炼厂");
    rerender(liveSnapshot({ display_time: 36 }));
    expect(speakMock.mock.calls).toEqual([["精炼厂", 1.2]]);
    unmount();
  });

  it("does not treat a reload as a switch or a switch at zero as a new match", () => {
    const opener = { ...ORDER, steps: [{ time: 0, say: "开局" }] };
    const { rerender } = renderHook(
      (filename: string) =>
        useBuildOrderVoice(liveSnapshot(), { ...opener }, 0, { ...VOICE_ON, filename }),
      { initialProps: "a.json" },
    );
    rerender("a.json");
    expect(cancelAllMock).not.toHaveBeenCalled();
    rerender("b.json");
    rerender("a.json");
    expect(cancelAllMock).toHaveBeenCalledTimes(2);
    expect(speakMock.mock.calls).toEqual([["开局", 1.2]]);
  });

  it("does not replay an early announcement after a paused round trip and shorter lead", () => {
    const other: BuildOrder = { ...ORDER, name: "other", steps: [] };
    const { rerender } = renderHook(
      ({ order, time, options }) => useBuildOrderVoice(liveSnapshot(), order, time, options),
      { initialProps: { order: ORDER, time: 35, options: VOICE_ON } },
    );
    rerender({ order: ORDER, time: 36, options: VOICE_ON });
    rerender({ order: other, time: 36, options: VOICE_ON });
    const options = { ...VOICE_ON, leadTimeSecOverride: 0 };
    rerender({ order: ORDER, time: 36, options });
    rerender({ order: ORDER, time: 40, options });
    expect(speakMock.mock.calls).toEqual([["精炼厂", 1.2]]);
  });

  it("speaks a step when it becomes due with voice enabled", () => {
    const { rerender, result } = renderHook(
      ({ time }) => useBuildOrderVoice(liveSnapshot(), ORDER, time, VOICE_ON),
      { initialProps: { time: 0 } }, // seeds empty spoken set
    );

    expect(result.current.spokenCount).toBe(0);

    rerender({ time: 13 }); // step 0 due

    expect(speakMock).toHaveBeenCalledWith("补给站", 1.2);
    expect(result.current.spokenCount).toBe(1);
  });

  it("advances the spoken set without speaking when voice is disabled", () => {
    const voiceOff: VoiceOptions = { ...VOICE_ON, voiceEnabled: false };
    const { rerender, result } = renderHook(
      ({ time }) => useBuildOrderVoice(liveSnapshot(), ORDER, time, voiceOff),
      { initialProps: { time: 0 } },
    );

    rerender({ time: 13 });

    expect(speakMock).not.toHaveBeenCalled();
    expect(result.current.spokenCount).toBe(1);
  });

  it("cancels and resets when the game ends with a decided result", () => {
    const { rerender, result } = renderHook(
      ({ snapshot, time }) => useBuildOrderVoice(snapshot, ORDER, time, VOICE_ON),
      { initialProps: { snapshot: liveSnapshot(), time: 13 } },
    );

    expect(result.current.spokenCount).toBe(1);

    rerender({
      // Backend flips in_game to false once a result is decided (single source
      // of truth); players stay populated on the SC2 end screen.
      snapshot: liveSnapshot({
        in_game: false,
        players: [
          { id: 1, name: "P1", type: "user", race: "Terr", result: "Victory" },
        ],
      }),
      time: 13,
    });

    expect(cancelAllMock).toHaveBeenCalled();
    expect(result.current.spokenCount).toBe(0);
  });

  it("cancels and resets when the snapshot becomes a replay", () => {
    const { rerender } = renderHook(
      ({ snapshot, time }) => useBuildOrderVoice(snapshot, ORDER, time, VOICE_ON),
      { initialProps: { snapshot: liveSnapshot(), time: 13 } },
    );

    cancelAllMock.mockClear();
    rerender({ snapshot: liveSnapshot({ is_replay: true }), time: 13 });

    expect(cancelAllMock).toHaveBeenCalled();
  });

  it("cancels speech on unmount", () => {
    const { unmount } = renderHook(() =>
      useBuildOrderVoice(liveSnapshot(), ORDER, 0, VOICE_ON),
    );

    cancelAllMock.mockClear();
    unmount();

    expect(cancelAllMock).toHaveBeenCalled();
  });

  it("re-seeds from scratch on a fast rematch (clock jumps back while live)", () => {
    // Drive a game forward so several steps land in the spoken set.
    const { rerender, result } = renderHook(
      ({ snapshot, time }) => useBuildOrderVoice(snapshot, ORDER, time, VOICE_ON),
      {
        initialProps: { snapshot: liveSnapshot({ display_time: 0 }), time: 0 },
      },
    );

    rerender({ snapshot: liveSnapshot({ display_time: 40 }), time: 40 });
    expect(result.current.spokenCount).toBe(3); // all steps spoken by t40
    expect(result.current.nextStep).toBeNull();

    cancelAllMock.mockClear();

    // New match WITHOUT ever leaving live: in_game stays true but the in-game
    // clock (and display_time) snap back to ~0 — a fast "play again".
    rerender({ snapshot: liveSnapshot({ display_time: 0 }), time: 0 });

    // Reset + re-seed from scratch: empty spoken set (previewSpokenSet at t<=0),
    // first step is upcoming again, and pending speech was cancelled.
    expect(cancelAllMock).toHaveBeenCalled();
    expect(result.current.spokenCount).toBe(0);
    expect(result.current.nextStep?.say).toBe("补给站");
  });

  it("speaks the time-0 opening step instead of silently suppressing it", () => {
    // ORDER_WITH_OPENER has a time-0 step with the default 4s lead: triggerTime
    // is -4, which initialSpokenSet would mark as already-spoken at t=0 (0 >= -4)
    // and thus skip without audio. previewSpokenSet returns an empty set at t<=0,
    // so the opener is NOT pre-suppressed and instead gets announced normally.
    const ORDER_WITH_OPENER: BuildOrder = {
      ...ORDER,
      steps: [{ time: 0, say: "建造农民" }, ...ORDER.steps],
    };

    const { result } = renderHook(() =>
      useBuildOrderVoice(liveSnapshot({ display_time: 0 }), ORDER_WITH_OPENER, 0, VOICE_ON),
    );

    // The opener was spoken (audio fired), not silently swallowed by seeding.
    expect(speakMock).toHaveBeenCalledWith("建造农民", 1.2);
    expect(result.current.spokenCount).toBe(1);
    expect(result.current.nextStep?.say).toBe("补给站");
  });
});
