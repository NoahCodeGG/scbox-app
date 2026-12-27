import { useEffect, useMemo, useRef } from "react";
import type { BuildOrder, RecurringCue } from "../types/build";
import type { GameSnapshot } from "../types/sc2";
import { cancelAll, speak } from "../lib/speech";
import { spokenTextFor } from "../lib/sayVoice";
import {
  initialRecurringOccurrences,
  lastDueOccurrence,
  nextRecurringTargetTime,
  RESTART_BACKSTEP_SEC,
  scheduleKey,
} from "../lib/schedule";

/** Per-rule UI state surfaced for the discipline-timer row. */
export interface RecurringCueState {
  /** UI text (from `cue.say`). */
  say: string;
  /**
   * Target in-game clock (displayTime, seconds) of the next occurrence, or
   * `null` when there is none (past `endSec`, invalid cue, or not live).
   */
  nextTargetTime: number | null;
}

/**
 * Voice knobs for recurring cues. `voiceEnabled` is the independent recurring
 * voice toggle (`settings.recurringVoiceEnabled`); `voiceRate` reuses the build
 * voice rate; `leadTimeSecOverride` matches build-order scheduling (replaces the
 * build's own `leadTimeSec` when set).
 */
export interface RecurringOptions {
  filename?: string;
  voiceEnabled: boolean;
  voiceRate: number;
  leadTimeSecOverride: number | null;
}

/** A live game we should be guiding: in a real (non-replay) match. */
function isLiveGame(snapshot: GameSnapshot): boolean {
  return snapshot.connected && snapshot.in_game && !snapshot.is_replay;
}

/**
 * Drives recurring discipline cues (e.g. Zerg inject/creep) against the live
 * game clock, in parallel with the linear build order. Each cue fires every
 * `intervalSec` from `startSec` (optionally stopping at `endSec`), reusing the
 * build's announce-ahead (`leadTimeSec`, with the user's override applied).
 *
 * Mirrors useBuildOrderVoice's lifecycle: it gates on live/replay, suppresses a
 * late-connect backlog (occurrences already past on the first live frame are
 * marked spoken, not re-announced), resets on game end/replay, and re-seeds on a
 * fast rematch (a large backwards clock jump). The recurring voice toggle is
 * independent of build voice: when off, no audio fires but `nextTargetTime`
 * countdowns are still returned for the UI.
 *
 * Pure scheduling lives in schedule.ts; this hook only owns side effects and the
 * per-cue "last announced occurrence" refs.
 */
export function useRecurringCues(
  snapshot: GameSnapshot,
  order: BuildOrder,
  currentTime: number,
  options: RecurringOptions,
): RecurringCueState[] {
  const { filename, voiceEnabled, voiceRate, leadTimeSecOverride } = options;

  // The cue list and effective lead time, memoized so the effect's deps are
  // stable across renders that don't change the order or the override.
  const cues = useMemo<RecurringCue[]>(
    () => order.recurring ?? [],
    [order],
  );
  const leadTimeSec = useMemo(
    () => (leadTimeSecOverride === null ? order.leadTimeSec : leadTimeSecOverride),
    [order.leadTimeSec, leadTimeSecOverride],
  );

  const key = useMemo(() => scheduleKey(order, filename), [order, filename]);
  const live = isLiveGame(snapshot);
  const time = Math.max(currentTime, snapshot.display_time);
  // Equal-length lists can encode unrelated rules. Keep occurrence indices
  // scoped to their build, including across a switch through an empty list.
  const announcedRef = useRef(new Map<string, number[]>());
  const activeRef = useRef<string | null>(null);
  const lastTimeRef = useRef(0);

  const restarted = time < lastTimeRef.current - RESTART_BACKSTEP_SEC;
  const previous = restarted ? undefined : announcedRef.current.get(key);
  useEffect(() => {
    if (!live) {
      // Game end / replay / idle: reset and silence for a clean next game.
      if (activeRef.current !== null) {
        activeRef.current = null;
        announcedRef.current.clear();
        if (cues.length > 0) cancelAll();
      }
      lastTimeRef.current = 0;
      return;
    }

    lastTimeRef.current = time;
    if (activeRef.current !== key || restarted) {
      // useBuildOrderVoice owns the shared queue on live build switches.
      if (restarted) {
        announcedRef.current.clear();
        if (cues.length > 0) cancelAll();
      }
      activeRef.current = key;
      const seeded = initialRecurringOccurrences(cues, time, leadTimeSec, previous);
      announcedRef.current.set(key, seeded);
      return;
    }

    // Announce any newly-due occurrences for each cue (one speak per occurrence).
    const progress = announcedRef.current.get(key);
    if (!progress) return;
    cues.forEach((cue, i) => {
      const last = lastDueOccurrence(cue, time, leadTimeSec);
      if (last === null) return;
      const announced = progress[i];
      if (last <= announced) return;
      if (voiceEnabled) {
        const text = spokenTextFor(cue.say, cue.sayAs);
        for (let k = announced + 1; k <= last; k += 1) {
          speak(text, voiceRate);
        }
      }
      progress[i] = last;
    });
  }, [live, key, cues, time, restarted, previous, leadTimeSec, voiceEnabled, voiceRate]);

  // Cancel any in-flight speech if the component unmounts entirely.
  useEffect(() => () => cancelAll(), []);

  return cues.map((cue, i) => ({
    say: cue.say,
    nextTargetTime: live
      ? nextRecurringTargetTime(cue, time, leadTimeSec, previous?.[i])
      : null,
  }));
}
