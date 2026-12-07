import { dateFormat } from "@/lib/utils/date-format";

/**
 * What Add time says when the times typed run into a punch the timecard
 * already has. It names that punch, its time and its day, and says what to
 * do, because "overlaps with existing punches" left HR guessing which one
 * (ticket 84115: Jennifer could not tell that Eddie's 12:54 PM meal end was
 * in the way). The refusal itself is unchanged.
 *
 * <p>Pure, safe in the browser.
 */
type Existing = { punchType: string; roundedTime: Date | string };

const WORD: Record<string, string> = {
  CLOCK_IN: "clock in",
  CLOCK_OUT: "clock out",
  MEAL_START: "meal start",
  MEAL_END: "meal end",
  BREAK_START: "break start",
  BREAK_END: "break end",
};

function describe(p: Existing, timeZone: string): string {
  const at = new Date(p.roundedTime);
  const time = dateFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(at);
  const day = dateFormat("en-US", { timeZone, month: "short", day: "numeric" }).format(at);
  return `the ${WORD[p.punchType] ?? "punch"} at ${time} on ${day}`;
}

/** The times typed cover a punch already on the timecard. */
export function overlapMessage(existing: Existing, timeZone: string): string {
  return `These times cover ${describe(existing, timeZone)}. Change or delete that punch first, or enter times that don't include it.`;
}

/** A punch typed lands on the same minute as one already on the timecard. */
export function sameTimeMessage(existing: Existing, timeZone: string): string {
  const d = describe(existing, timeZone);
  return `There is already ${d.replace(/^the /, "a ")}. Change that punch instead, or enter another time.`;
}

/** Two of the punches typed in one go land on the same minute. */
export const TYPED_TWICE = "Two of the times you entered are the same. Change one of them.";
