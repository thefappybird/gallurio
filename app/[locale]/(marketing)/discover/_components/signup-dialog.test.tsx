import { describe, expect, it } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { SignupDialog } from "./signup-dialog";

describe("Discover account prompt", () => {
  it("offers sign-up and login from the share button", () => {
    renderWithProviders(<SignupDialog />);
    fireEvent.click(screen.getByRole("button", { name: "Share your portfolio" }));
    const dialog = within(screen.getByRole("dialog", { name: "Want to share your own portfolio?" }));
    expect(dialog.getByRole("link", { name: "Sign up" })).toHaveAttribute("href", "/sign-up");
    expect(dialog.getByText("Already have an account?")).toBeInTheDocument();
    expect(dialog.getByRole("link", { name: "Log in" })).toHaveAttribute("href", "/sign-in");
  });
});
