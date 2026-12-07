import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/email/send", () => ({ sendEmail: vi.fn() }));
vi.mock("@/lib/server/rateLimit", () => ({ rateLimit: vi.fn(() => ({ ok: true })) }));
import { sendEmail } from "@/lib/email/send";
import { POST } from "./route";

const payload = { title: "Misleading listing", email: "visitor@example.com", slug: "example-studio", reason: "The images are misleading.", company_name: "" };
const request = (value: unknown) => new Request("http://localhost/api/public/discover/report", { method: "POST", body: JSON.stringify(value) });

describe("Discover report", () => {
  beforeEach(() => vi.clearAllMocks());
  it("sends the report details to support with a reply address", async () => {
    vi.mocked(sendEmail).mockResolvedValue({ ok: true, id: "test" });
    expect((await POST(request(payload))).status).toBe(200);
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "support@gallurio.com", replyTo: payload.email, text: expect.stringContaining(payload.reason) }));
    const sent = vi.mocked(sendEmail).mock.calls[0][0];
    expect(sent.text).toContain(payload.title);
    expect(sent.text).toContain(payload.slug);
  });
  it("rejects invalid input and honeypot submissions", async () => {
    expect((await POST(request({ ...payload, email: "bad" }))).status).toBe(400);
    expect((await POST(request({ ...payload, company_name: "bot" }))).status).toBe(400);
    expect(sendEmail).not.toHaveBeenCalled();
  });
  it("reports transport failure", async () => {
    vi.mocked(sendEmail).mockResolvedValue({ ok: false, error: "transport_error" });
    expect((await POST(request(payload))).status).toBe(503);
  });
});
