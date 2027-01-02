"use client";

import { useId, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { rowDay, suggestRange } from "@/lib/bookings/ics-range";

type Row = Record<string, string>;

/** Shown when a calendar holds more events than one import takes: pick the dates to bring in. */
export function ImportDateRange({
  rows,
  max,
  timeZone,
  onApply,
}: {
  rows: Row[];
  max: number;
  timeZone: string;
  onApply: (rows: Row[]) => void;
}) {
  const t = useTranslations("app.bookings.import.range");
  const id = useId();
  const days = useMemo(() => rows.map((r) => rowDay(r.startAt, timeZone)), [rows, timeZone]);
  const [range, setRange] = useState(() => suggestRange(days, rowDay(new Date().toISOString(), timeZone), max));
  const picked = rows.filter((_, i) => days[i] >= range.from && days[i] <= range.to);
  const fits = picked.length > 0 && picked.length <= max;

  return (
    <div role="group" aria-labelledby={`${id}-title`} className="flex flex-col gap-3 border border-border bg-muted/30 p-3">
      <p id={`${id}-title`} className="text-sm">
        {t("title", { count: rows.length, max })}
      </p>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        {(["from", "to"] as const).map((edge) => (
          <div key={edge} className="flex flex-1 flex-col gap-1">
            <label htmlFor={`${id}-${edge}`} className="text-xs text-muted-foreground">
              {t(edge)}
            </label>
            <Input
              id={`${id}-${edge}`}
              type="date"
              value={range[edge]}
              onChange={(e) => setRange({ ...range, [edge]: e.target.value })}
            />
          </div>
        ))}
        <Button type="button" variant="brand" disabled={!fits} onClick={() => onApply(picked)}>
          {t("apply")}
        </Button>
      </div>
      <p role="status" className={fits ? "text-xs text-muted-foreground" : "text-xs text-destructive"}>
        {picked.length > max ? t("tooMany", { count: picked.length, max }) : t("count", { count: picked.length })}
      </p>
    </div>
  );
}
