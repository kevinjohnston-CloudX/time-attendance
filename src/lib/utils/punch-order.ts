/**
 * The order punches happened in, for everything that pairs a clock in with its
 * clock out.
 *
 * <p>By time, and at the same moment, a clock out before a clock in: one block
 * of time ends where the next begins. Add time puts a second pay code's hours
 * right where the first code's end, so its clock in shares a minute with the
 * clock out before it. Sorted by time alone, which of the two came first was
 * left to the database. On Marcos Castaneda's timecard (11/22, ticket 82210)
 * it gave the clock in first: 3.03 Regular HR Retro and 0.69 OT Retro were
 * counted as 3.03 and 3.72 Regular HR Retro (6.75), and the timecard hid the
 * OT Retro entry, so it could not be deleted.
 *
 * <p>Pure, safe in the browser.
 */

type Ordered = { punchType: string };

/** 1 for a clock in, which at the same moment goes after whatever ends. */
const opens = (p: Ordered) => (p.punchType === "CLOCK_IN" ? 1 : 0);

/** Compares punches by the time `at` gives, a clock out first at the same moment. */
export function punchOrder<T extends Ordered>(at: (p: T) => number): (a: T, b: T) => number {
  return (a, b) => at(a) - at(b) || opens(a) - opens(b);
}

/** By the time the timecard pays (roundedTime), a clock out first at the same moment. */
export const byRoundedTime = punchOrder((p: Ordered & { roundedTime: Date | string }) => new Date(p.roundedTime).getTime());

/** By the time punched (punchTime), a clock out first at the same moment. */
export const byPunchTime = punchOrder((p: Ordered & { punchTime: Date | string }) => new Date(p.punchTime).getTime());
