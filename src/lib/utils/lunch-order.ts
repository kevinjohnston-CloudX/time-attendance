import { byRoundedTime } from "./punch-order";

/**
 * Lunch punches (Start meal, End meal) that fall while the person is clocked
 * out. A lunch only happens inside a shift: one outside it makes the hours
 * wrong. On Eddie Marin's 11/23 (ticket 84115) the clock out was moved from
 * 4:40 PM to the lunch start at 12:20 PM, the lunch was left after it, and
 * the day was counted as a missed punch.
 *
 * <p>Read by punch type and time, not by the states stored on the punches: a
 * correction keeps the original's states, and a clock out added on the
 * timecard is stored as starting from OUT.
 *
 * <p>Pure, safe in the browser.
 */
type P = { punchType: string; roundedTime: Date | string; stateBefore?: string | null };

export function lunchesOutsideShift(punches: P[]): number {
  const sorted = [...punches].sort(byRoundedTime);
  // A shift carried in from the previous pay period is already open.
  let open = Boolean(sorted[0]?.stateBefore && sorted[0].stateBefore !== "OUT");
  let outside = 0;
  for (const p of sorted) {
    if (p.punchType === "CLOCK_IN") open = true;
    else if (p.punchType === "CLOCK_OUT") open = false;
    else if ((p.punchType === "MEAL_START" || p.punchType === "MEAL_END") && !open) outside++;
  }
  return outside;
}

export const LUNCH_OUTSIDE_SHIFT =
  "This change would leave a lunch outside the shift, which would make the hours wrong. Choose a time after the lunch ends, or change the lunch first.";

/**
 * Refuses a change that puts a lunch outside the shift. A day that already
 * had one can still be fixed: only a change that adds to them is refused.
 */
export function assertNoNewLunchOutsideShift(before: P[], after: P[]): void {
  if (lunchesOutsideShift(after) > lunchesOutsideShift(before)) throw new Error(LUNCH_OUTSIDE_SHIFT);
}
