// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/actions/admin.actions", () => ({ createSite: vi.fn(), updateSite: vi.fn() }));
vi.mock("@/components/layout/navigation-progress", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

import { SiteDialog, siteLanguages } from "./sites-manager";

const site = {
  id: "s1", tenantId: "t", name: "6002 California", timezone: "America/Los_Angeles", address: null, isActive: true,
  requireGateScan: false, gateScanMode: "OFF", wmsWarehouseId: null, gateAlertsOnSince: null,
  primaryLanguage: "es", additionalLanguages: ["en"], createdAt: new Date(), updatedAt: new Date(),
} as never;

describe("Site languages", () => {
  afterEach(cleanup);

  it("shows the primary and the others, and never offers the primary twice", () => {
    let sent: FormData | null = null;
    render(<SiteDialog site={site} pending={false} error={null} onSubmit={(f) => { sent = f; }} onClose={() => {}} />);
    const primary = screen.getByLabelText(/^Primary language/) as HTMLInputElement;
    expect(primary.value).toBe("Spanish");
    expect(screen.queryByLabelText("Spanish")).toBeNull();
    expect((screen.getByLabelText("English") as HTMLInputElement).checked).toBe(true);

    // Making English the primary, by typing, takes it out of the others.
    fireEvent.focus(primary);
    fireEvent.change(primary, { target: { value: "Eng" } });
    fireEvent.keyDown(primary, { key: "Enter" });
    expect(primary.value).toBe("English");
    expect(screen.queryByLabelText("English")).toBeNull();
    fireEvent.click(screen.getByLabelText("Portuguese"));

    fireEvent.submit(primary.form!);
    expect(siteLanguages(sent!)).toEqual({ primaryLanguage: "en", additionalLanguages: ["pt"] });
  });
});

describe("Employees can request leave (12/02)", () => {
  afterEach(cleanup);

  it("starts as the site has it, and sends the switch with the form", () => {
    let sent: FormData | null = null;
    render(
      <SiteDialog
        site={{ ...(site as object), employeeLeaveRequests: false } as never}
        pending={false}
        error={null}
        onSubmit={(f) => { sent = f; }}
        onClose={() => {}}
      />,
    );
    const toggle = screen.getByRole("switch", { name: "Employees can request leave" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(/HR adds their leave on the timecard/)).toBeTruthy();

    fireEvent.click(toggle);
    fireEvent.submit(toggle.closest("form")!);
    expect(sent!.get("employeeLeaveRequests")).toBe("true");
  });
});
