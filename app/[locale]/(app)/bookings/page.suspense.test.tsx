import { describe, expect, it, vi } from "vitest";
import { Suspense, isValidElement, type ReactElement } from "react";
import { CalendarSkeleton } from "@/components/app/calendar-skeleton";
import { TableSkeleton } from "@/components/app/table-skeleton";

let mockView = "calendar";
let mockFit: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "gw_table_fit_bookings" && mockFit ? { value: mockFit } : undefined,
  }),
}));
vi.mock("next-intl/server", () => ({ setRequestLocale: vi.fn(), getTranslations: vi.fn() }));
vi.mock("@/lib/view-preferences.server", () => ({
  resolveStoredCollectionView: async () => mockView,
}));
// Data modules are never reached by the page shell (they live in the streamed child).
vi.mock("@/lib/auth/session", () => ({ getAuthUser: async () => ({ email: "owner@example.test" }) }));
vi.mock("@/lib/auth/requireOrg", () => ({ requireOrg: vi.fn() }));
vi.mock("@/lib/auth/bookingTeamScope", () => ({ resolveBookingTeamScope: vi.fn() }));
vi.mock("./_data/team-options", () => ({ getBookingTeamOptions: vi.fn() }));
vi.mock("@/lib/db/mongoose", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/db/models", () => ({ Client: {} }));
vi.mock("./_data/bookings-queries", () => ({ listBookings: vi.fn() }));
vi.mock("./_data/calendar-events", () => ({ loadBookingsCalendarEvents: vi.fn(), parseCalendarDate: vi.fn() }));
vi.mock("./_data/booking-rows", () => ({ bookingRowAmount: vi.fn() }));
vi.mock("@/lib/pricing/workspaceRates", () => ({ getWorkspaceRateMap: vi.fn(), NO_CONVERSION: {} }));
vi.mock("./_data/booking-filters", () => ({ parseBookingsToggleFilters: vi.fn() }));
vi.mock("./_components/bookings-pending-shell", () => ({ BookingsPendingShell: () => null }));
vi.mock("./_components/calendar-booking-manager", () => ({ CalendarBookingManager: () => null }));
vi.mock("./_components/table-booking-manager", () => ({ TableBookingManager: () => null }));
vi.mock("./_components/bookings-page-client", () => ({ BookingsPageClient: () => null }));
vi.mock("./_components/booking-url-modals", () => ({ BookingUrlModals: () => null }));
vi.mock("@/lib/invoices/theme", () => ({
  INVOICE_THEME_PRESETS: { minimal: { main: "#000000", accent: "#ffffff", text: "#ffffff" } },
  INVOICE_THEME_DEFAULT_PRESET: "minimal",
  LEGACY_DEFAULT_INVOICE_THEME: { preset: "custom", main: "#1A1A1A", accent: "#FFFFFF", text: "#FFFFFF" },
  invoiceColorsFromBrandKit: () => ({ main: "#000000", accent: "#ffffff", text: "#ffffff" }),
}));

import BookingsPage from "./page";

async function render(
  view: string,
  searchParams: Record<string, string> = {}
): Promise<ReactElement<{ fallback: ReactElement }>> {
  mockView = view;
  const el = await BookingsPage({
    params: Promise.resolve({ locale: "en" }),
    searchParams: Promise.resolve(searchParams),
  });
  expect(isValidElement(el)).toBe(true);
  return el as ReactElement<{ fallback: ReactElement }>;
}

describe("BookingsPage Suspense structure", () => {
  it("calendar view: keyed Suspense whose fallback is the calendar skeleton", async () => {
    const el = await render("calendar");
    expect(el.type).toBe(Suspense);
    expect(el.key).toBe("calendar");
    const kids = (el.props.fallback.props as { children: unknown[] }).children.flat();
    expect(kids.some((k) => isValidElement(k) && k.type === CalendarSkeleton)).toBe(true);
    expect(kids.some((k) => isValidElement(k) && k.type === TableSkeleton)).toBe(false);
  });

  it("table view: keyed by view, fallback is the table skeleton with DEFAULT_PAGE_SIZE rows", async () => {
    const el = await render("table");
    expect(el.key).toBe("table");
    const kids = (el.props.fallback.props as { children: unknown[] }).children.flat();
    const table = kids.find((k) => isValidElement(k) && k.type === TableSkeleton) as ReactElement<{ rows: number }>;
    expect(table.props.rows).toBe(10);
  });

  it("table view: skeleton rows come from the fit cookie, and ?limit when it is a valid option", async () => {
    mockFit = "14";
    try {
      const fallbackRows = async (sp: Record<string, string>) => {
        const el = await render("table", sp);
        const kids = (el.props.fallback.props as { children: unknown[] }).children.flat();
        return (
          kids.find((k) => isValidElement(k) && k.type === TableSkeleton) as ReactElement<{ rows: number }>
        ).props.rows;
      };
      expect(await fallbackRows({})).toBe(14);
      expect(await fallbackRows({ limit: "30" })).toBe(30);
      expect(await fallbackRows({ limit: "10" })).toBe(14);
    } finally {
      mockFit = undefined;
    }
  });
});
