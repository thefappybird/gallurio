"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Flag } from "lucide-react";
import { Button } from "@/components/ui/button";

export function ReportDialog({ slug, name }: { slug: string; name: string }) {
  const t = useTranslations("marketing.discover.reportForm");
  const ref = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<"idle" | "sending" | "success" | "error">("idle");
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setStatus("sending");
    try {
      const response = await fetch("/api/public/discover/report", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: form.get("title"), email: form.get("email"), reason: form.get("reason"), company_name: form.get("company_name"), slug }),
      });
      if (!response.ok) throw new Error("report failed");
      setStatus("success");
    } catch { setStatus("error"); }
  }
  const field = "w-full rounded-[var(--radius)] border border-border bg-background px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return <>
    <button type="button" onClick={() => { setStatus("idle"); ref.current?.showModal(); }} className="inline-flex items-center gap-1.5 justify-self-start rounded-[var(--radius)] py-1 text-sm text-muted-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"><Flag aria-hidden className="size-3.5" />{t("open")}</button>
    <dialog ref={ref} aria-labelledby="report-title" className="m-auto max-h-[90dvh] w-[min(30rem,calc(100vw-2rem))] overflow-auto rounded-[var(--radius-surface)] bg-card p-6 text-foreground ring-1 ring-foreground/10 backdrop:bg-foreground/60" onKeyDown={(event) => event.stopPropagation()} onClick={(event) => { if (event.target === event.currentTarget) ref.current?.close(); }}>
      <h2 id="report-title" className="text-xl font-bold">{t("heading")}</h2>
      {status === "success" ? <p role="status" className="mt-4">{t("success")}</p> : <form onSubmit={submit} className="mt-4 grid gap-3">
        <label className="grid gap-1">{t("title")}<input className={field} name="title" required maxLength={120} /></label>
        <label className="grid gap-1">{t("email")}<input className={field} name="email" type="email" required maxLength={254} /></label>
        <label className="grid gap-1">{t("portfolio")}<input className={field} value={name} readOnly /></label>
        <label className="grid gap-1">{t("reason")}<textarea className={field} name="reason" required maxLength={2000} rows={4} /></label>
        <div className="hidden" aria-hidden="true"><label>Company<input name="company_name" tabIndex={-1} autoComplete="off" /></label></div>
        {status === "error" && <p role="alert" className="text-destructive">{t("error")}</p>}
        <Button type="submit" variant="brand" disabled={status === "sending"}>{status === "sending" ? t("sending") : t("submit")}</Button>
      </form>}
      <Button type="button" variant="outline" className="mt-3" onClick={() => ref.current?.close()}>{t("close")}</Button>
    </dialog>
  </>;
}
