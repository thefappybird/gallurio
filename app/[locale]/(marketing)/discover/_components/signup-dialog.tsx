"use client";

import { useTranslations } from "next-intl";
import { ArrowUpRight, ImageIcon, Sparkles } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Link } from "@/lib/i18n/navigation";
import { cn } from "@/lib/utils";

export function SignupDialog({ label }: { label?: string }) {
  const t = useTranslations("marketing.discover.signup");
  return (
    <Dialog>
      <DialogTrigger render={<Button variant="brand" />}>{label ?? t("button")}</DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] gap-0 overflow-y-auto border-t-4 border-brand p-0 sm:max-w-lg">
        <div className="relative overflow-hidden px-6 pt-8 pb-7 text-start sm:px-8 sm:pt-9">
          <div aria-hidden="true" className="mb-6 flex items-center gap-2 text-brand">
            <span className="grid size-9 place-items-center rounded-[var(--radius)] bg-brand text-brand-foreground"><Sparkles className="size-4" /></span>
            <span className="h-px w-10 bg-brand/50" />
            <span className="text-xs font-bold tracking-[0.18em] uppercase">Gallurio</span>
          </div>
          <div className="relative grid items-center gap-5 min-[420px]:grid-cols-[minmax(0,1fr)_8rem]">
            <div>
              <DialogTitle className="text-balance text-2xl leading-tight font-bold tracking-tight sm:text-3xl">{t("title")}</DialogTitle>
              <DialogDescription className="mt-3 text-base leading-7">{t("body")}</DialogDescription>
            </div>
            <div aria-hidden="true" className="hidden rotate-3 border border-border bg-card p-2 ring-1 ring-foreground/10 min-[420px]:block rtl:-rotate-3">
              <div className="flex items-center gap-1.5 border-b border-border pb-2"><span className="size-2 rounded-full bg-brand" /><span className="h-1 w-10 bg-foreground/30" /></div>
              <div className="mt-2 grid grid-cols-2 gap-1.5">
                <div className="col-span-2 grid h-14 place-items-center bg-muted text-muted-foreground"><ImageIcon className="size-5" /></div>
                <div className="h-9 bg-brand/25" /><div className="h-9 bg-muted" />
              </div>
              <div className="mt-2 h-1 w-2/3 bg-foreground/25" /><div className="mt-1.5 h-1 w-1/2 bg-foreground/10" />
            </div>
          </div>
        </div>
        <div className="grid gap-4 border-t border-border bg-muted/40 px-6 py-5 sm:px-8">
          <Link href="/sign-up" className={cn(buttonVariants({ variant: "brand" }), "h-11 w-full gap-2 font-semibold")}>{t("action")}<ArrowUpRight aria-hidden="true" className="size-4 rtl:-scale-x-100" /></Link>
          <div className="grid gap-2 text-center text-sm text-muted-foreground">
            <span>{t("existingAccount")}</span>
            <Link href="/sign-in" className={cn(buttonVariants({ variant: "outline" }), "h-11 w-full text-foreground")}>{t("login")}</Link>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
