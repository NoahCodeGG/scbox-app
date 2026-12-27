import { useEffect, useMemo, useRef, useState } from "react";
import type { BuildOrder, BuildStep } from "../types/build";
import type { GameSnapshot } from "../types/sc2";
import { cancelAll, speak } from "../lib/speech";
import { spokenText } from "../lib/sayVoice";
import {
  dueStepIndices,
  initialSpokenSet,
  nextStepIndex,
  previewSpokenSet,
  RESTART_BACKSTEP_SEC,
  scheduleKey,
} from "../lib/schedule";

/** UI state surfaced by the build-order voice hook. */
export interface BuildOrderVoiceState {
  /** Next upcoming (not-yet-spoken) step, or null when finished/idle. */
  nextStep: BuildStep | null;
  /** Count of steps already spoken (or suppressed) this game. */
  spokenCount: number;
  /** Readonly view of the spoken-step indices. */
  spoken: ReadonlySet<number>;
  /** Last cue triggered by the clock, never by seeding a new schedule. */
  lastTriggered: BuildStep | null;
}

/**
 * Voice knobs from user settings. `leadTimeSecOverride` (when not null) replaces
 * each build's own `leadTimeSec` for scheduling and the countdown; `voiceEnabled`
 * gates audio; `voiceRate` is passed to the Web Speech utterance.
 */
export interface VoiceOptions {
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
 * The build order to schedule against, with the user's lead-time override
 * applied when set. Returns the original order untouched when the override is
 * null (use each build's own `leadTimeSec`).
 */
export function effectiveOrder(
  order: BuildOrder,
  leadTimeSecOverride: number | null,
): BuildOrder {
  if (leadTimeSecOverride === null) return order;
  return { ...order, leadTimeSec: leadTimeSecOverride };
}

/**
 * Drives announce-ahead voice cues for one build order against the live game
 * clock. Owns spoken-index state immutably, suppresses a late-connect backlog,
 * and cancels/resets speech on game end or replay.
 *
 * `currentTime` is the interpolated in-game clock (see useInterpolatedClock);
 * cues are scheduled off it so they fire within ~100ms of `time - leadTimeSec`
 * rather than up to ~1s late. A new poll can arrive on the same render as a
 * build change, so never seed behind the latest game poll.
 */
export function useBuildOrderVoice(
  snapshot: GameSnapshot,
  order: BuildOrder,
  currentTime: number,
  options: VoiceOptions,
): BuildOrderVoiceState {
  const { filename, voiceEnabled, voiceRate, leadTimeSecOverride } = options;
  // The order whose `leadTimeSec` reflects the user's override (or the build's
  // own value when null). Memoized so the effect's dependency is stable across
  // renders that don't change the order or the override.
  const scheduledOrder = useMemo(
    () => effectiveOrder(order, leadTimeSecOverride),
    [order, leadTimeSecOverride],
  );

  const key = useMemo(() => scheduleKey(order, filename), [order, filename]);
  const [spoken, setSpoken] = useState<ReadonlySet<number>>(() => new Set());
  const [lastTriggered, setLastTriggered] = useState<BuildStep | null>(null);
  const activeRef = useRef<string | null>(null);
  // Commit each guard before speaking, including under StrictMode. A build's
  // indices are meaningful only within its own schedule and the current match.
  const spokenGuardRef = useRef(new Map<string, ReadonlySet<number>>());
  // Last in-game clock seen while live. A large backwards jump means a new
  // match started without ever leaving the live state (see RESTART_BACKSTEP_SEC).
  const lastTimeRef = useRef(0);

  useEffect(() => {
    const live = isLiveGame(snapshot);

    if (!live) {
      // Game end / replay / idle: reset and silence for a clean next game.
      if (activeRef.current !== null) {
        activeRef.current = null;
        spokenGuardRef.current.clear();
        cancelAll();
        setSpoken(new Set());
        setLastTriggered(null);
      }
      lastTimeRef.current = 0;
      return;
    }

    // New match while staying live: the in-game clock jumped backwards well past
    // any interpolation jitter, so reset and re-seed from scratch.
    const time = Math.max(currentTime, snapshot.display_time);
    const restarted = time < lastTimeRef.current - RESTART_BACKSTEP_SEC;
    lastTimeRef.current = time;

    if (activeRef.current !== key || restarted) {
      const switching = activeRef.current !== null && !restarted;
      // BuildPanel mounts both hooks, even when linear voice is disabled.
      // Cancel their shared queue once before either can enqueue a new cue.
      if (activeRef.current !== null) cancelAll();
      if (restarted) spokenGuardRef.current.clear();
      // Only a genuine start at zero may announce the opener. On a switch
      // resume strictly after now, even if the clock is paused at zero.
      const seeded = switching
        ? initialSpokenSet(scheduledOrder, time, spokenGuardRef.current.get(key))
        : previewSpokenSet(scheduledOrder, time);
      activeRef.current = key;
      spokenGuardRef.current.set(key, seeded);
      setSpoken(seeded);
      setLastTriggered(null);
      return;
    }

    const guard = spokenGuardRef.current.get(key) ?? spoken;
    const toSpeak = dueStepIndices(scheduledOrder, time, guard);
    if (toSpeak.length === 0) return;

    const next = new Set([...guard, ...toSpeak]);
    spokenGuardRef.current.set(key, next);
    setSpoken(next);
    setLastTriggered(scheduledOrder.steps[toSpeak[toSpeak.length - 1]]);
    for (const i of toSpeak) {
      // Voice off: still advance the spoken set (so the next-step display and
      // countdown progress), just skip the audio.
      if (voiceEnabled) speak(spokenText(scheduledOrder.steps[i]), voiceRate);
    }
  }, [snapshot, key, scheduledOrder, spoken, currentTime, voiceEnabled, voiceRate]);

  // Cancel any in-flight speech if the component unmounts entirely.
  useEffect(() => () => cancelAll(), []);

  const nextIndex = nextStepIndex(scheduledOrder, spoken);
  return {
    nextStep: nextIndex === null ? null : scheduledOrder.steps[nextIndex],
    spokenCount: spoken.size,
    spoken,
    lastTriggered,
  };
}
