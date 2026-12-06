import { collectBlocks } from "@/lib/page-builder/blockTree";
import type { PuckData } from "@/lib/page-builder/types";

// Only inspect props rendered by these blocks. Old and arbitrary props can
// survive in saved Puck data even though the public renderer ignores them.
export function renderedImageKeys(type: string): readonly string[] {
  if (["GalleryGrid", "GalleryMasonry", "GalleryCarousel"].includes(type)) return ["images"];
  if (["PageBody", "Container", "Columns", "FeaturedWork", "HeroPreset", "AboutPreset", "ServicesPreset", "CtaPreset", "ContactPreset", "GalleryGridPreset", "GalleryMasonryPreset", "FeaturedWorkPreset"].includes(type)) return ["backgroundImages"];
  return [];
}

/**
 * First image ref in render order of the published home tree: blocks in
 * `collectBlocks` order (parent before its nested slots), and within a block
 * `backgroundImages` before `images`. Entries without a non-empty string
 * `publicId` are skipped.
 */
export function firstHomeImage(home: PuckData | null): { publicId: string } | null {
  if (!home) return null;
  for (const block of collectBlocks(home)) {
    for (const key of renderedImageKeys(block.type)) {
      const list = block.props[key];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const publicId = (entry as { publicId?: unknown } | null)?.publicId;
        if (typeof publicId === "string" && publicId !== "") return { publicId };
      }
    }
  }
  return null;
}
