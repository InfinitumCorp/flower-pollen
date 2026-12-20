/**
 * Sensor check-in countdown.
 *
 * A healthy sample resets the countdown to the cycle budget. A miss decrements
 * it. The fault flag is raised once, when the countdown reaches zero — the
 * same edge nasa/HS uses in `HS_AppMon_CheckApp` (Apache-2.0,
 * `fsw/src/hs_app_monitor.c`, commit 99a6c8acdad345e882931bf4082ba85db3cc18d7).
 *
 * The only action taken here is that flag. cFS can reset a processor or
 * restart an app; this port does not. A later healthy sample rearms the
 * countdown so a glitch does not latch the aircraft.
 *
 * Copyright (c) 2023 United States Government as represented by the
 * Administrator of the National Aeronautics and Space Administration.
 * Countdown rule ported under the Apache License, Version 2.0.
 */

export interface MonitorState {
  countdown: number;
  cycleCount: number;
}

export function freshMonitor(cycleCount: number): MonitorState {
  // NaN and fractions would never count down to exactly zero, so the fault would never be raised.
  if (!Number.isInteger(cycleCount) || cycleCount < 1) throw new RangeError('cycle count must be a positive integer');
  return { countdown: cycleCount, cycleCount };
}

/** @returns fault true only on the transition to zero. */
export function checkIn(state: MonitorState, healthy: boolean): { state: MonitorState; fault: boolean } {
  if (healthy) return { state: { countdown: state.cycleCount, cycleCount: state.cycleCount }, fault: false };
  if (state.countdown <= 0) return { state, fault: false };
  const countdown = state.countdown - 1;
  return { state: { countdown, cycleCount: state.cycleCount }, fault: countdown === 0 };
}
