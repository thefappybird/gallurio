"use client";

import dynamic from "next/dynamic";
import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ChevronDownIcon, Loader2Icon } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { countryName } from "@/lib/discover/countries";
import { cn } from "@/lib/utils";

// Every flag is an inline SVG, so the list only downloads once the filter is used.
const loadList = () => import("./country-filter-list");
const CountryFilterList = dynamic(() => loadList().then((m) => m.CountryFilterList), {
  ssr: false,
  loading: () => (
    <div className="grid h-40 place-items-center">
      <Loader2Icon aria-hidden="true" className="size-5 animate-spin text-muted-foreground motion-reduce:animate-none" />
    </div>
  ),
});

type Props = {
  /** Selected ISO 3166-1 alpha-2 codes; empty means every country. */
  selected: string[];
  onChange: (next: string[]) => void;
};

/** Searchable multi-select country filter for the public directory. */
export function CountryFilter({ selected, onChange }: Props) {
  const t = useTranslations("marketing.discover.country");
  const locale = useLocale();
  const [open, setOpen] = useState(false);

  const summary =
    selected.length === 0
      ? t("all")
      : selected.length === 1
        ? countryName(selected[0], locale)
        : t("selected", { count: selected.length });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        onPointerEnter={() => void loadList()}
        onFocus={() => void loadList()}
        aria-label={`${t("label")}: ${summary}`}
        className={cn(
          "flex h-10 w-full shrink-0 cursor-pointer items-center justify-between gap-2 rounded-[var(--radius)] border border-border bg-card px-3 text-sm outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring sm:w-48",
          selected.length > 0 && "border-foreground",
        )}
      >
        <span className="truncate">{summary}</span>
        <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-(--anchor-width) min-w-64 p-0">
        <CountryFilterList selected={selected} onChange={onChange} />
      </PopoverContent>
    </Popover>
  );
}
