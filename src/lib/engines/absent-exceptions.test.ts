// The engine reads calendar days in the process time zone; production runs in UTC.
process.env.TZ = "UTC";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Ex = { id: string; occurredAt: Date; resolvedAt: Date | null; resolvedById: string | null; resolution?: string };

const state = vi.hoisted(() => ({
  exceptions: [] as Ex[],
  created: [] as { occurredAt: Date }[],
  updated: [] as { id: string; resolution: string }[],
  holidays: [] as { date: Date; observedDate: Date | null }[],
  holidayWhere: null as unknown,
}));

vi.mock("@/lib/db", () => ({
  db: {
    workSegment: { findMany: async () => [] },
    exception: {
      // As the database answers the sync's question: open, or resolved by a person.
      findMany: async () => state.exceptions.filter((e) => !e.resolvedAt || e.resolvedById),
      create: async ({ data }: { data: { occurredAt: Date } }) => {
        state.created.push(data);
        return data;
      },
      update: async ({ where, data }: { where: { id: string }; data: { resolution: string } }) => {
        state.updated.push({ id: where.id, resolution: data.resolution });
        return {};
      },
    },
    holiday: {
      findMany: async (args: { where: unknown }) => {
        state.holidayWhere = args.where;
        return state.holidays;
      },
    },
  },
}));

import { siteHolidayDays, syncAbsentExceptions } from "./segment-builder";

const noon = (d: string) => new Date(`${d}T12:00:00.000Z`);
const midnight = (d: string) => new Date(`${d}T00:00:00.000Z`);
const punch = (iso: string) => ({ roundedTime: new Date(iso) }) as never;
const MON_FRI = [1, 2, 3, 4, 5];
// Sun 11/22 to Sat 11/28; he came Monday, Wednesday and Friday.
const WEEK_PUNCHES = [punch("2026-11-23T14:00:00Z"), punch("2026-11-25T14:00:00Z"), punch("2026-11-27T14:00:00Z")];
const sync = (holidays = new Set<string>()) =>
  syncAbsentExceptions("ts", "America/New_York", "2026-11-22", "2026-11-28", WEEK_PUNCHES, MON_FRI, true, holidays);
const createdDays = () => state.created.map((c) => c.occurredAt.toISOString().slice(0, 10)).sort();

beforeEach(() => {
  state.exceptions = [];
  state.created = [];
  state.updated = [];
  state.holidays = [];
  state.holidayWhere = null;
});

describe("Absences on a timecard (ticket 84140)", () => {
  it("flags each scheduled day with no activity", async () => {
    await sync();
    expect(createdDays()).toEqual(["2026-11-24", "2026-11-26"]);
  });

  it("never raises again a day somebody resolved by hand", async () => {
    state.exceptions = [{ id: "a", occurredAt: noon("2026-11-24"), resolvedAt: new Date(), resolvedById: "donovan" }];
    await sync();
    expect(createdDays()).toEqual(["2026-11-26"]);
    expect(state.updated).toEqual([]);
  });

  it("closes a copy raised again after somebody resolved the day", async () => {
    state.exceptions = [
      { id: "first", occurredAt: noon("2026-11-24"), resolvedAt: new Date(), resolvedById: "donovan" },
      { id: "copy", occurredAt: noon("2026-11-24"), resolvedAt: null, resolvedById: null },
    ];
    await sync();
    expect(state.updated).toEqual([{ id: "copy", resolution: "Auto-resolved: this day was already resolved" }]);
    expect(createdDays()).toEqual(["2026-11-26"]);
  });

  it("raises a day again when it was only closed because activity showed up, and the activity went", async () => {
    state.exceptions = [{ id: "auto", occurredAt: noon("2026-11-24"), resolvedAt: new Date(), resolvedById: null }];
    await sync();
    expect(createdDays()).toEqual(["2026-11-24", "2026-11-26"]);
  });

  it("does not flag a holiday the building keeps, and closes one already open", async () => {
    state.exceptions = [{ id: "thanksgiving", occurredAt: noon("2026-11-26"), resolvedAt: null, resolvedById: null }];
    await sync(new Set(["2026-11-26"]));
    expect(createdDays()).toEqual(["2026-11-24"]);
    expect(state.updated).toEqual([{ id: "thanksgiving", resolution: "Auto-resolved: company holiday" }]);
  });

  it("still closes an open absence once the day has activity", async () => {
    state.exceptions = [{ id: "mon", occurredAt: noon("2026-11-23"), resolvedAt: null, resolvedById: null }];
    await sync();
    expect(state.updated).toEqual([{ id: "mon", resolution: "Auto-resolved: activity recorded for this day" }]);
  });
});

describe("A building's holidays", () => {
  it("are the holidays on the rule of someone working there, on the day observed, inside the dates asked", async () => {
    state.holidays = [
      { date: midnight("2026-11-26"), observedDate: null },
      // Observed after the dates asked: not a holiday inside them.
      { date: midnight("2026-11-28"), observedDate: midnight("2026-11-30") },
    ];
    expect([...(await siteHolidayDays("t", "site", "2026-11-22", "2026-11-28"))]).toEqual(["2026-11-26"]);
    expect(state.holidayWhere).toMatchObject({
      tenantId: "t",
      isActive: true,
      holidayRules: { some: { holidayRule: { employees: { some: { siteId: "site", isActive: true } } } } },
    });
  });
});
