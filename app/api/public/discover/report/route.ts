import "server-only";
import { NextResponse } from "next/server";
import { z } from "zod";
import { gallurioBrand, SUPPORT_EMAIL } from "@/lib/email/brand";
import { renderBrandedEmail } from "@/lib/email/layout";
import { sendEmail } from "@/lib/email/send";
import { getClientIp } from "@/lib/server/getClientIp";
import { rateLimit } from "@/lib/server/rateLimit";

export const runtime = "nodejs";
const schema = z.object({
  title: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254),
  slug: z.string().trim().min(1).max(100).regex(/^[a-z0-9-]+$/),
  reason: z.string().trim().min(1).max(2000),
  company_name: z.literal("").optional(),
});

export async function POST(request: Request) {
  const limit = rateLimit(`discover-report:${getClientIp(request.headers)}`, { limit: 5, windowMs: 600_000 });
  if (!limit.ok) return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  if (Number(request.headers.get("content-length")) > 8192) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  const raw = await request.text().catch(() => "");
  if (raw.length > 8192) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return NextResponse.json({ error: "invalid_request" }, { status: 400 }); }
  const parsed = schema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  const { title, email, slug, reason } = parsed.data;
  const content = renderBrandedEmail({ brand: gallurioBrand(), locale: "en", preheader: "A Discover listing has been reported.", title: "Discover listing report", blocks: [
    { type: "rows", rows: [{ label: "Title", value: title }, { label: "Email", value: email }, { label: "Portfolio", value: slug }] },
    { type: "heading", text: "Reason" }, { type: "p", text: reason },
  ] });
  const result = await sendEmail({ to: SUPPORT_EMAIL, replyTo: email, subject: "Discover listing report", ...content });
  return result.ok && !result.skipped ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "delivery_failed" }, { status: 503 });
}
