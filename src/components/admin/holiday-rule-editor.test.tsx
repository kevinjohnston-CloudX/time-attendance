// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/actions/holiday-rule.actions", () => ({ createHolidayRule: vi.fn(), updateHolidayRule: vi.fn(), deleteHolidayRule: vi.fn() }));
vi.mock("@/components/layout/navigation-progress", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

// The editor page reads the window size; jsdom has no matchMedia.
window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as never;

import { HolidayRuleEditor } from "./holiday-rule-editor";

const LABEL = "Holiday hours count toward weekly overtime";
const sent = () => (document.querySelector('input[type="hidden"][name="countTowardOt"]') as HTMLInputElement).value;
const rule = (countTowardOt: boolean) => ({ id: "r1", name: "NJ Hourly", isActive: true, countTowardOt, workingPremium: 100, payBucket: "HOLIDAY", _count: { employees: 3 }, assignedHolidays: [] }) as never;

describe("Holiday hours and overtime (ticket 84159)", () => {
  afterEach(cleanup);

  it("starts off on a new rule", () => {
    render(<HolidayRuleEditor rule={null} payCodes={[]} />);
    expect((screen.getByLabelText(LABEL) as HTMLInputElement).checked).toBe(false);
    expect(sent()).toBe("false");
  });

  it("shows a rule's own setting and sends what is ticked", () => {
    render(<HolidayRuleEditor rule={rule(false)} payCodes={[]} />);
    const box = screen.getByLabelText(LABEL) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    expect(sent()).toBe("true");
    cleanup();
    render(<HolidayRuleEditor rule={rule(true)} payCodes={[]} />);
    expect((screen.getByLabelText(LABEL) as HTMLInputElement).checked).toBe(true);
    expect(sent()).toBe("true");
  });

  it("sends the setting once", () => {
    render(<HolidayRuleEditor rule={rule(false)} payCodes={[]} />);
    expect(document.querySelectorAll('input[name="countTowardOt"]').length).toBe(1);
  });
});
