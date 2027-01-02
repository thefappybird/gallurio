import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import type { DiscoverCard, DiscoverDetail } from "@/lib/db/queries/discover";

vi.mock("next-intl/server", () => ({
  setRequestLocale: vi.fn(),
  getTranslations: vi.fn(async (arg?: string | { locale?: string; namespace?: string }) => {
    const namespace = typeof arg === "string" ? arg : arg?.namespace;
    return (key: string) => `${namespace}:${key}`;
  }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/discover",
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "cf-connecting-ip": "192.0.2.1" }) }));
const rateLimit = vi.fn();
vi.mock("@/lib/server/rateLimit", () => ({ rateLimit: (...args: unknown[]) => rateLimit(...args) }));

const listDiscoverPortfolios = vi.fn();
const getDiscoverPortfolio = vi.fn();
vi.mock("@/lib/db/queries/discover", () => ({
  listDiscoverPortfolios: (...args: unknown[]) => listDiscoverPortfolios(...args),
  getDiscoverPortfolio: (...args: unknown[]) => getDiscoverPortfolio(...args),
}));

import DiscoverPage from "./page";

const card: DiscoverCard = {
  slug: "alpha",
  name: "Alpha Studio",
  category: "photographer",
  country: "PH",
  pitch: "",
  cover: { url: "https://img.test/alpha.jpg", width: 400, height: 500 },
  brand: { bg: "#1f3a34", fg: "#f1efe6", accent: "#e0b873", headingFont: "fraunces" },
};

const render = async (searchParams: Record<string, string>) =>
  renderWithProviders(
    await DiscoverPage({ params: Promise.resolve({ locale: "en" }), searchParams: Promise.resolve(searchParams) }),
  );

beforeEach(() => {
  rateLimit.mockReset().mockReturnValue({ ok: true });
  listDiscoverPortfolios.mockReset().mockResolvedValue({ items: [card], nextCursor: null });
  getDiscoverPortfolio.mockReset();
});

describe("Discover page", () => {
  it("limits page reads using the same IP bucket as the public API", async () => {
    rateLimit.mockReturnValue({ ok: false });
    await render({ p: "alpha" });
    expect(rateLimit).toHaveBeenCalledWith("discover:192.0.2.1", { limit: 120, windowMs: 60_000 });
    expect(listDiscoverPortfolios).not.toHaveBeenCalled();
    expect(getDiscoverPortfolio).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("does not query an invalid or oversized detail slug", async () => {
    await render({ p: "a".repeat(101) });
    expect(getDiscoverPortfolio).not.toHaveBeenCalled();
  });
  it("opens the account prompt from the get started callout", async () => {
    await render({});
    fireEvent.click(screen.getByRole("button", { name: "marketing.discover:cta.button" }));
    const dialog = within(screen.getByRole("dialog", { name: "Want to share your own portfolio?" }));
    expect(dialog.getByRole("link", { name: "Sign up" })).toHaveAttribute("href", "/sign-up");
    expect(dialog.getByText("Already have an account?")).toBeInTheDocument();
    expect(dialog.getByRole("link", { name: "Log in" })).toHaveAttribute("href", "/sign-in");
  });
  it("reads the country filter from the URL, ignoring unknown codes", async () => {
    await render({ country: "PH,zz,sg" });
    expect(listDiscoverPortfolios).toHaveBeenCalledWith({ category: undefined, countries: ["PH", "SG"], q: "" });
    expect(screen.getByRole("button", { name: "Filter by country: 2 countries" })).toBeInTheDocument();
  });
  it("renders the grid and no dialog for an unknown ?p=", async () => {
    getDiscoverPortfolio.mockResolvedValue(null);
    const { container } = await render({ p: "unknown" });

    expect(getDiscoverPortfolio).toHaveBeenCalledWith("unknown");
    expect(screen.getByRole("link", { name: /Alpha Studio/ })).toBeInTheDocument();
    expect(container.querySelector("dialog[open]")).toBeNull();
  });

  it("opens the dialog for a known ?p=", async () => {
    const detail: DiscoverDetail = { ...card, images: [] };
    getDiscoverPortfolio.mockResolvedValue(detail);
    const { container } = await render({ p: "alpha" });

    expect(container.querySelector("dialog[open]")).not.toBeNull();
  });
});
