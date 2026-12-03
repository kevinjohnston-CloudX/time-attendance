/**
 * The day someone's leave took effect (Employee.onLeaveSince), as a save
 * changes it (12/02). It follows the status as the termination date does:
 *
 * <ul>
 *   <li>put on leave: the date given, or today at their site;</li>
 *   <li>the date alone changed while on leave: that date;</li>
 *   <li>back at work, or made inactive: cleared;</li>
 *   <li>already on leave from before the date was kept (none): none, until
 *       HR gives one.</li>
 * </ul>
 *
 * <p>Undefined: no change. Days as yyyy-MM-dd. Leave accruals stop from it
 * (accrual-engine onLeaveAt).
 */
export function nextOnLeaveSince(p: {
  /** As the save leaves them. */
  willBeActive: boolean;
  willBeOnLeave: boolean;
  /** As they were. */
  wasActive: boolean;
  wasOnLeave: boolean;
  currentDay: string | null;
  /** From the form: undefined when not sent, null when blank. */
  input: string | null | undefined;
  /** Today at their site. */
  today: string;
}): string | null | undefined {
  const onLeave = p.willBeActive && p.willBeOnLeave;
  let next: string | null | undefined = undefined;
  if (!onLeave) {
    if (p.currentDay) next = null;
  } else if (p.input !== undefined) {
    next = p.input ?? (p.currentDay || p.today);
  } else if (!(p.wasActive && p.wasOnLeave)) {
    next = p.today;
  }
  return next !== undefined && next === p.currentDay ? undefined : next;
}
