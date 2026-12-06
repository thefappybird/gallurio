import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { portfolioPublicUrl } from "@/lib/portfolio/publicUrl";
import type { DiscoverDetail } from "@/lib/db/queries/discover";
import { DiscoverDialog } from "./discover-dialog";

const image = (n: number) => ({ url: `https://img.test/${n}.jpg`, width: 1600, height: 1000, alt: `Photo ${n}` });

const detail: DiscoverDetail = {
  slug: "marlowe-vale",
  name: "Marlowe & Vale",
  category: "photographer",
  country: "PH",
  pitch: "Unhurried wedding photography.",
  cover: { url: "https://img.test/cover.jpg", width: 400, height: 500 },
  brand: { bg: "#1f3a34", fg: "#f1efe6", accent: "#e0b873", headingFont: "fraunces" },
  images: [image(1), image(2), image(3)],
};

afterEach(() => vi.unstubAllGlobals());

describe("DiscoverDialog", () => {
  it("switches between creator information and metadata for the current image", () => {
    const withMetadata = { ...detail, images: [
      { ...image(1), metadata: { title: "Sunrise", caption: "Early light", date: "", location: "Dubai", client: "", tags: [], meta: [] } },
      { ...image(2), metadata: { title: "Evening", caption: "", date: "", location: "", client: "", tags: [], meta: [] } },
    ] };
    renderWithProviders(<DiscoverDialog detail={withMetadata} open onOpenChange={() => {}} />);
    expect(screen.getByText("Unhurried wedding photography.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Image" }));
    expect(screen.getByText("Sunrise")).toBeInTheDocument();
    expect(screen.getByText("Sunrise").compareDocumentPosition(screen.getByText("Early light")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("Dubai")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(screen.getByText("Evening")).toBeInTheDocument();
    expect(screen.queryByText("Sunrise")).not.toBeInTheDocument();
  });
  it("submits the selected listing and report details and shows confirmation", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    renderWithProviders(<DiscoverDialog detail={detail} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Report this listing" }));
    const report = within(screen.getByRole("dialog", { name: "Report a listing" }));
    fireEvent.change(report.getByLabelText("Title"), { target: { value: "Concern" } });
    fireEvent.change(report.getByLabelText("Your email"), { target: { value: "visitor@example.com" } });
    fireEvent.change(report.getByLabelText("Reason"), { target: { value: "Details" } });
    fireEvent.click(report.getByRole("button", { name: "Send report" }));
    await waitFor(() => expect(report.getByRole("status")).toHaveTextContent("Your report has been sent."));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ slug: detail.slug, title: "Concern", email: "visitor@example.com", reason: "Details" });
  });
  it("advances on ArrowRight in LTR", () => {
    renderWithProviders(<DiscoverDialog detail={detail} open onOpenChange={() => {}} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Next image" }), { key: "ArrowRight" });
    expect(screen.getByText("2 / 3")).toBeInTheDocument();
  });

  it("goes back on ArrowRight in RTL", () => {
    renderWithProviders(
      <div dir="rtl">
        <DiscoverDialog detail={detail} open onOpenChange={() => {}} />
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(screen.getByText("2 / 3")).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("button", { name: "Next image" }), { key: "ArrowRight" });
    expect(screen.getByText("1 / 3")).toBeInTheDocument();
  });

  it("hides thumbnails, arrows and counter for a single image but shows them for several", () => {
    const single = { ...detail, images: [image(1)] };
    const { rerender } = renderWithProviders(<DiscoverDialog detail={single} open onOpenChange={() => {}} />);
    expect(screen.queryByRole("button", { name: /Show image/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Next image" })).toBeNull();
    expect(screen.queryByText("1 / 1")).toBeNull();

    rerender(<DiscoverDialog detail={detail} open onOpenChange={() => {}} />);
    expect(screen.getAllByRole("button", { name: /Show image/ })).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Next image" })).toBeInTheDocument();
    expect(screen.getByText("1 / 3")).toBeInTheDocument();
  });

  it("links Visit portfolio to the public portfolio URL in a new tab", () => {
    renderWithProviders(<DiscoverDialog detail={detail} open onOpenChange={() => {}} />);

    const visit = screen.getByRole("link", { name: /Visit portfolio/ });
    expect(visit).toHaveAttribute("href", portfolioPublicUrl("marlowe-vale"));
    expect(visit).toHaveAttribute("target", "_blank");
    expect(visit.getAttribute("rel")).toContain("noopener");
  });
});
