// Qobuz's state file has no play/pause flag, so infer it from how the saved
// position moves between writes (about every 10.4 s while playing).
export type Position = { value: number; timestamp: number } // both in ms

export type PlaybackState = "playing" | "paused"

const FULL_INTERVAL_MS = 9500
const STALE_MS = 12000

export const initialState = (position: Position, now: number): PlaybackState =>
  now - position.timestamp < STALE_MS ? "playing" : "paused"

// State after a new write. A seek keeps the previous state.
export const stateAfterWrite = (
  previous: Position,
  next: Position,
  state: PlaybackState,
): { state: PlaybackState; seeked: boolean } => {
  const moved = next.value - previous.value
  const passed = next.timestamp - previous.timestamp
  if (moved < -250 || moved > passed + 1000) return { state, seeked: true }
  if (moved < 250) return { state: "playing", seeked: false } // resume
  const early = passed < FULL_INTERVAL_MS && state === "playing"
  return { state: early ? "paused" : "playing", seeked: false }
}

export const isStale = (position: Position, now: number): boolean =>
  now - position.timestamp > STALE_MS
