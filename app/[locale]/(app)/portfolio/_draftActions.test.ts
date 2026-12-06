import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";

const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }));
vi.mock("@/lib/db/mongoose", () => ({ connectDB: async () => undefined }));
// Passthrough stub — this suite tests publish plumbing, not reconcile correctness (reconcile has its own tests).
vi.mock("@/lib/page-builder/reconcile", () => ({
  reconcileGalleryImages: async (_wsId: string, data: unknown) => data,
  reconcileFeaturedCollections: async (_wsId: string, data: unknown) => data,
}));
vi.mock("@/lib/storage/cloudflareImages", () => ({
  deleteImage: vi.fn().mockResolvedValue(undefined),
  verifyImageOwnership: vi.fn().mockResolvedValue(true),
  updateImageMetadata: vi.fn().mockResolvedValue(undefined),
  imageDeliveryUrl: (id: string) => `https://imagedelivery.net/hash/${id}/public`,
  // Mirror the real constant — the demo-import path passes it to
  // verifyImageOwnership to demand the asset be a DEMO upload, not a tenant's.
  DEMO_UPLOAD_SUBFOLDER: "portfolio-maker-demo",
}));

let mockCtx: {
  userId: string;
  role: "owner" | "staff";
  workspace: { _id: Types.ObjectId; slug: string; plan: "free" | "pro" | "beta" };
};
vi.mock("@/lib/auth/requireOrg", () => ({
  requireOrg: async () => ({
    userId: mockCtx.userId,
    clerkOrgId: "org_test",
    role: mockCtx.role,
    workspace: mockCtx.workspace,
  }),
}));

import { startInMemoryMongo, stopInMemoryMongo, clearCollections } from "@/test-utils/mongo";
import { deleteImage, verifyImageOwnership, updateImageMetadata } from "@/lib/storage/cloudflareImages";
import { PortfolioDraft, Workspace, GalleryItem } from "@/lib/db/models";
import { DEFAULT_BRAND_KIT } from "@/lib/page-builder/types";
import { getTemplate } from "@/lib/page-builder/templates";
import {
  createDraftAction,
  updateDraftAction,
  refreshCollectionReferencesAction,
  deleteDraftAction,
  listDraftsAction,
  getDraftAction,
  seedTemplateAction,
  publishDraftAction,
  importDemoPortfolioAction,
} from "./_draftActions";

const snapshot = {
  templateId: "minimal",
  data: { home: { content: [], root: {} }, gallery: { content: [], root: {} } },
  brandKit: DEFAULT_BRAND_KIT,
  contact: {},
  header: {},
  collectionsPopup: {},
  formLocale: "",
};

function setWorkspace(plan: "free" | "pro" | "beta" = "free") {
  mockCtx = {
    userId: "user_owner",
    role: "owner",
    workspace: { _id: new Types.ObjectId(), slug: "studio-aurora", plan },
  };
}

beforeAll(async () => {
  await startInMemoryMongo();
  await PortfolioDraft.createIndexes();
});
afterAll(async () => {
  await stopInMemoryMongo();
});
beforeEach(async () => {
  await clearCollections();
  revalidatePath.mockClear();
  vi.mocked(deleteImage).mockClear();
  vi.mocked(verifyImageOwnership).mockClear();
  vi.mocked(updateImageMetadata).mockClear();
  setWorkspace();
});

describe("refreshCollectionReferencesAction", () => {
  it("accepts both current canvas zones and returns their reconciled snapshots", async () => {
    const result = await refreshCollectionReferencesAction({ data: snapshot.data });
    expect(result).toEqual({ ok: true, data: snapshot.data });
  });

  it("rejects a partial canvas snapshot", async () => {
    const result = await refreshCollectionReferencesAction({ data: { home: snapshot.data.home, gallery: null } });
    expect(result).toEqual({ error: "invalid_data" });
  });
});

describe("createDraftAction", () => {
  it("creates a draft and returns a summary", async () => {
    const res = await createDraftAction({ name: "My Draft", ...snapshot });
    expect("ok" in res && res.ok).toBe(true);
    const count = await PortfolioDraft.countDocuments({ workspaceId: mockCtx.workspace._id });
    expect(count).toBe(1);
  });

  it("rejects an empty name with name_required", async () => {
    const res = await createDraftAction({ name: "  ", ...snapshot });
    expect(res).toEqual({ error: "name_required" });
  });

  it("rejects a duplicate name with name_taken", async () => {
    await createDraftAction({ name: "Dupe", ...snapshot });
    const res = await createDraftAction({ name: "Dupe", ...snapshot });
    expect(res).toEqual({ error: "name_taken" });
  });

  it("enforces the free-plan cap of 5", async () => {
    for (let i = 0; i < 5; i++) {
      const r = await createDraftAction({ name: `D${i}`, ...snapshot });
      expect("ok" in r).toBe(true);
    }
    const res = await createDraftAction({ name: "D6", ...snapshot });
    expect(res).toEqual({ error: "draft_limit_reached:5" });
  });

  it("lets pro create past 15 (unlimited)", async () => {
    setWorkspace("pro");
    for (let i = 0; i < 16; i++) {
      const r = await createDraftAction({ name: `P${i}`, ...snapshot });
      expect("ok" in r).toBe(true);
    }
  });

  it("blocks staff (owner_only)", async () => {
    mockCtx.role = "staff";
    const res = await createDraftAction({ name: "X", ...snapshot });
    expect(res).toEqual({ error: "owner_only" });
  });
});

describe("updateDraftAction", () => {
  it("updates by id and keeps the same name (no false name_taken)", async () => {
    const created = await createDraftAction({ name: "Keep", ...snapshot });
    if (!("ok" in created)) throw new Error("setup failed");
    const res = await updateDraftAction({ id: created.draft.id, name: "Keep", ...snapshot });
    expect("ok" in res && res.ok).toBe(true);
  });

  it("rejects renaming onto another draft's name (name_taken)", async () => {
    await createDraftAction({ name: "Taken", ...snapshot });
    const b = await createDraftAction({ name: "B", ...snapshot });
    if (!("ok" in b)) throw new Error("setup failed");
    const res = await updateDraftAction({ id: b.draft.id, name: "Taken", ...snapshot });
    expect(res).toEqual({ error: "name_taken" });
  });

  it("cannot update another workspace's draft (tenant isolation)", async () => {
    const otherWs = new Types.ObjectId();
    const foreign = await PortfolioDraft.create({ workspaceId: otherWs, name: "Foreign", ...snapshot });
    const res = await updateDraftAction({ id: String(foreign._id), name: "Hijacked", ...snapshot });
    expect(res).toEqual({ error: "draft_not_found" });
    const still = await PortfolioDraft.findById(foreign._id).lean();
    expect(still!.name).toBe("Foreign");
  });
});

describe("deleteDraftAction", () => {
  it("deletes only within the workspace", async () => {
    await createDraftAction({ name: "Keep", ...snapshot });
    const created = await createDraftAction({ name: "Bye", ...snapshot });
    if (!("ok" in created)) throw new Error("setup failed");
    const res = await deleteDraftAction(created.draft.id);
    expect(res).toEqual({ ok: true });
    expect(await PortfolioDraft.countDocuments({ workspaceId: mockCtx.workspace._id })).toBe(1);
  });

  it("does not delete the last draft in the workspace", async () => {
    const created = await createDraftAction({ name: "Only", ...snapshot });
    if (!("ok" in created)) throw new Error("setup failed");
    const res = await deleteDraftAction(created.draft.id);
    expect(res).toEqual({ error: "last_draft" });
    expect(await PortfolioDraft.countDocuments({ workspaceId: mockCtx.workspace._id })).toBe(1);
  });

  it("cannot delete another workspace's draft (tenant isolation)", async () => {
    const otherWs = new Types.ObjectId();
    const foreign = await PortfolioDraft.create({ workspaceId: otherWs, name: "Foreign", ...snapshot });
    const res = await deleteDraftAction(String(foreign._id));
    expect(res).toEqual({ ok: true });
    expect(await PortfolioDraft.findById(foreign._id).lean()).not.toBeNull();
  });
});

describe("listDraftsAction / getDraftAction", () => {
  it("lists summaries newest-first and loads a full draft", async () => {
    await createDraftAction({ name: "First", ...snapshot });
    const second = await createDraftAction({ name: "Second", ...snapshot });
    if (!("ok" in second)) throw new Error("setup failed");

    const list = await listDraftsAction();
    expect(list.map((d) => d.name)).toEqual(["Second", "First"]);

    const full = await getDraftAction(second.draft.id);
    expect("ok" in full && full.ok).toBe(true);
    if ("ok" in full) expect(full.draft.brandKit).toBeTruthy();
  });
});

describe("publishDraftAction", () => {
  it("copies the draft into publicPage and stamps publishedAt", async () => {
    await Workspace.create({
      _id: mockCtx.workspace._id,
      slug: "studio-aurora",
      name: "Studio Aurora",
      ownerUserId: "user_owner",
      clerkOrgId: `org_${Math.round(Math.random() * 1e9)}`,
      currency: "PHP",
      plan: "free",
      publicPage: { data: { home: null, gallery: null }, latestVersion: 0 },
    });
    const created = await createDraftAction({
      name: "Live",
      ...snapshot,
      data: { home: { content: [{ type: "HeroPreset", props: { id: "h" } }], root: {} }, gallery: { content: [], root: {} } },
    });
    if (!("ok" in created)) throw new Error("setup failed");

    const res = await publishDraftAction(created.draft.id);
    expect(res).toEqual({ ok: true });

    const ws = await Workspace.findById(mockCtx.workspace._id).lean();
    expect(ws!.publicPage!.publishedAt).toBeInstanceOf(Date);
    expect(ws!.publicPage!.lastPublishedAt).toBeInstanceOf(Date);
    expect((ws!.publicPage!.data!.home as { content: unknown[] }).content.length).toBe(1);
  });

  it("rejects a draft from another workspace (tenant isolation)", async () => {
    const foreign = await PortfolioDraft.create({ workspaceId: new Types.ObjectId(), name: "F", ...snapshot });
    const res = await publishDraftAction(String(foreign._id));
    expect(res).toEqual({ error: "draft_not_found" });
  });

  it("overlays workspace settingsDraft seo/media fields onto publicPage during publish", async () => {
    await Workspace.create({
      _id: mockCtx.workspace._id,
      slug: "studio-aurora",
      name: "Studio Aurora",
      ownerUserId: "user_owner",
      clerkOrgId: `org_${Math.round(Math.random() * 1e9)}`,
      currency: "PHP",
      plan: "free",
      publicPage: {
        data: { home: null, gallery: null },
        latestVersion: 0,
        settingsDraft: {
          seoTitle: "Settings Draft Title",
          seoDescription: "Settings draft description.",
          siteIcon: { url: "https://imagedelivery.net/h/settings-icon/public", assetId: "settings-icon-1" },
          seo: {
            keywords: ["settings", "override"],
            ogImageUrl: "https://imagedelivery.net/h/settings-og/public",
            ogImageAssetId: "settings-og-1",
            galleryDescription: "Settings gallery copy",
            noindex: false,
          },
        },
      },
    });
    const draft = await PortfolioDraft.create({
      workspaceId: mockCtx.workspace._id,
      name: "SEO Draft",
      ...snapshot,
      seoTitle: "Draft Title Should Be Overridden",
      seoDescription: "Draft description should be overridden.",
      siteIcon: { url: "https://imagedelivery.net/h/icon/public", assetId: "icon-1" },
      seo: {
        ogImageUrl: "https://imagedelivery.net/h/og/public",
        ogImageAssetId: "og-1",
        galleryDescription: "Our gallery",
        noindex: true,
        keywords: ["wedding", "bali"],
      },
    });

    const res = await publishDraftAction(String(draft._id));
    expect(res).toEqual({ ok: true });

      const ws = await Workspace.findById(mockCtx.workspace._id).lean();
    expect(ws!.publicPage!.seoTitle).toBe("Settings Draft Title");
    expect(ws!.publicPage!.seoDescription).toBe("Settings draft description.");
    expect(ws!.publicPage!.siteIcon?.url).toBe("https://imagedelivery.net/h/settings-icon/public");
    expect(ws!.publicPage!.siteIcon?.assetId).toBe("settings-icon-1");
    expect(ws!.publicPage!.seo?.ogImageUrl).toBe("https://imagedelivery.net/h/settings-og/public");
    expect(ws!.publicPage!.seo?.ogImageAssetId).toBe("settings-og-1");
    expect(ws!.publicPage!.seo?.galleryDescription).toBe("Settings gallery copy");
    expect(ws!.publicPage!.seo?.noindex).toBe(false);
    expect(ws!.publicPage!.seo?.keywords).toEqual(["settings", "override"]);
  });

  it("deletes the superseded live OG image when publish promotes a different one", async () => {
    await Workspace.create({
      _id: mockCtx.workspace._id,
      slug: "studio-aurora",
      name: "Studio Aurora",
      ownerUserId: "user_owner",
      clerkOrgId: `org_${Math.round(Math.random() * 1e9)}`,
      currency: "PHP",
      plan: "free",
      publicPage: {
        data: { home: null, gallery: null },
        latestVersion: 0,
        seo: { ogImageAssetId: "live-og-1" },
        settingsDraft: {
          seo: { ogImageUrl: "https://imagedelivery.net/h/new-og/public", ogImageAssetId: "new-og-1" },
        },
      },
    });
    const draft = await PortfolioDraft.create({
      workspaceId: mockCtx.workspace._id,
      name: "OG Draft",
      ...snapshot,
    });

    const res = await publishDraftAction(String(draft._id));
    expect(res).toEqual({ ok: true });
    expect(vi.mocked(deleteImage)).toHaveBeenCalledWith("live-og-1");
  });

  it("deletes the superseded live site icon when publish promotes a different one", async () => {
    await Workspace.create({
      _id: mockCtx.workspace._id,
      slug: "studio-aurora",
      name: "Studio Aurora",
      ownerUserId: "user_owner",
      clerkOrgId: `org_${Math.round(Math.random() * 1e9)}`,
      currency: "PHP",
      plan: "free",
      publicPage: {
        data: { home: null, gallery: null },
        latestVersion: 0,
        siteIcon: { assetId: "live-icon-1" },
        settingsDraft: {
          siteIcon: { url: "https://imagedelivery.net/h/new-icon/public", assetId: "new-icon-1" },
        },
      },
    });
    const draft = await PortfolioDraft.create({
      workspaceId: mockCtx.workspace._id,
      name: "Icon Draft",
      ...snapshot,
    });

    const res = await publishDraftAction(String(draft._id));
    expect(res).toEqual({ ok: true });
    expect(vi.mocked(deleteImage)).toHaveBeenCalledWith("live-icon-1");
  });

  it("no longer promotes settingsDraft.logo into publicPage.header (write path removed)", async () => {
    await Workspace.create({
      _id: mockCtx.workspace._id,
      slug: "studio-aurora",
      name: "Studio Aurora",
      ownerUserId: "user_owner",
      clerkOrgId: `org_${Math.round(Math.random() * 1e9)}`,
      currency: "PHP",
      plan: "free",
      publicPage: {
        data: { home: null, gallery: null },
        latestVersion: 0,
        settingsDraft: {
          logo: { url: "https://imagedelivery.net/h/settings-logo/public", assetId: "settings-logo-1" },
        },
      },
    });
    const draft = await PortfolioDraft.create({
      workspaceId: mockCtx.workspace._id,
      name: "Logo Draft",
      ...snapshot,
      header: { logoUrl: "https://imagedelivery.net/h/draft-logo/public", logoAssetId: "draft-logo-1" },
    });

    const res = await publishDraftAction(String(draft._id));
    expect(res).toEqual({ ok: true });

    const ws = await Workspace.findById(mockCtx.workspace._id).lean();
    // publicPage.header is deprecated/read-only now — publish must leave it untouched.
    expect(ws!.publicPage!.header?.logoAssetId ?? "").toBe("");
    expect(vi.mocked(deleteImage)).not.toHaveBeenCalled();
  });

  it("normalizes a displaced Navigation block back to index 0 in both zones before writing", async () => {
    await Workspace.create({
      _id: mockCtx.workspace._id,
      slug: "studio-aurora",
      name: "Studio Aurora",
      ownerUserId: "user_owner",
      clerkOrgId: `org_${Math.round(Math.random() * 1e9)}`,
      currency: "PHP",
      plan: "free",
      publicPage: { data: { home: null, gallery: null }, latestVersion: 0 },
    });
    const draft = await PortfolioDraft.create({
      workspaceId: mockCtx.workspace._id,
      name: "Displaced Nav Draft",
      ...snapshot,
      data: {
        home: {
          content: [
            { type: "HeroPreset", props: { id: "h" } },
            { type: "Navigation", props: { id: "n", _chrome: "nav" } },
          ],
          root: {},
        },
        gallery: {
          content: [{ type: "Navigation", props: { id: "n2", _chrome: "nav" } }],
          root: {},
        },
      },
    });

    const res = await publishDraftAction(String(draft._id));
    expect(res).toEqual({ ok: true });

    const ws = await Workspace.findById(mockCtx.workspace._id).lean();
    const home = ws!.publicPage!.data!.home as { content: { type: string; props: { id: string } }[] };
    expect(home.content[0].type).toBe("Navigation");
    expect(home.content[0].props.id).toBe("n");
  });

  it("publishes a zone with no Navigation block at all rather than blocking (logged, not silent)", async () => {
    await Workspace.create({
      _id: mockCtx.workspace._id,
      slug: "studio-aurora",
      name: "Studio Aurora",
      ownerUserId: "user_owner",
      clerkOrgId: `org_${Math.round(Math.random() * 1e9)}`,
      currency: "PHP",
      plan: "free",
      publicPage: { data: { home: null, gallery: null }, latestVersion: 0 },
    });
    const draft = await PortfolioDraft.create({
      workspaceId: mockCtx.workspace._id,
      name: "No Nav Draft",
      ...snapshot,
      data: {
        home: { content: [{ type: "HeroPreset", props: { id: "h" } }], root: {} },
        gallery: { content: [], root: {} },
      },
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await publishDraftAction(String(draft._id));
    expect(res).toEqual({ ok: true });

    const ws = await Workspace.findById(mockCtx.workspace._id).lean();
    const home = ws!.publicPage!.data!.home as { content: unknown[] };
    expect(home.content).toEqual([
      {
        type: "PageBody",
        props: { id: "page-body", content: [{ type: "HeroPreset", props: { id: "h" } }] },
      },
    ]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("no Navigation block"),
      expect.any(String)
    );
    warnSpy.mockRestore();
  });
});

describe("publishDraftAction discover listing", () => {
  async function seedWorkspace(extra: Record<string, unknown> = {}) {
    await Workspace.create({
      _id: mockCtx.workspace._id,
      slug: "studio-aurora",
      name: "Studio Aurora",
      ownerUserId: "user_owner",
      clerkOrgId: `org_${Math.round(Math.random() * 1e9)}`,
      currency: "PHP",
      plan: "free",
      publicPage: { data: { home: null, gallery: null }, latestVersion: 0 },
      ...extra,
    });
  }
  async function seedDraft(home: unknown = { content: [], root: {} }) {
    return PortfolioDraft.create({
      workspaceId: mockCtx.workspace._id,
      name: "D",
      ...snapshot,
      data: { home, gallery: { content: [], root: {} } },
    });
  }

  it("publish with { listed: true } sets listed and listedAt together with publishedAt", async () => {
    await seedWorkspace();
    const draft = await seedDraft();

    const res = await publishDraftAction(String(draft._id), { listed: true });
    expect(res).toEqual({ ok: true });

    const ws = await Workspace.findById(mockCtx.workspace._id).lean();
    expect(ws!.discover?.listed).toBe(true);
    expect(ws!.discover?.listedAt).toBeInstanceOf(Date);
    expect(ws!.discover?.listedAt).toEqual(ws!.publicPage?.publishedAt);
  });

  it("publish without opts leaves discover.listed untouched", async () => {
    await seedWorkspace({ discover: { listed: false } });
    const draft = await seedDraft();

    const res = await publishDraftAction(String(draft._id));
    expect(res).toEqual({ ok: true });

    const ws = await Workspace.findById(mockCtx.workspace._id).lean();
    expect(ws!.discover?.listed).toBe(false);
    expect(ws!.discover?.listedAt).toBeNull();
  });

  it("publish without opts sets listedAt when already listed but never dated", async () => {
    await seedWorkspace({ discover: { listed: true } });
    const draft = await seedDraft();

    const res = await publishDraftAction(String(draft._id));
    expect(res).toEqual({ ok: true });

    const ws = await Workspace.findById(mockCtx.workspace._id).lean();
    expect(ws!.discover?.listed).toBe(true);
    expect(ws!.discover?.listedAt).toEqual(ws!.publicPage?.publishedAt);
  });

  it("publish writes cover fields from the first Home image, dimensions from its GalleryItem", async () => {
    await seedWorkspace();
    const coverItem = await GalleryItem.create({
      workspaceId: mockCtx.workspace._id,
      assetId: "cover-1",
      url: "https://imagedelivery.net/hash/cover-1/public",
      width: 4000,
      height: 3000,
    });
    // Same assetId under another workspace must not leak its dimensions.
    await GalleryItem.create({
      workspaceId: new Types.ObjectId(),
      assetId: "cover-1",
      url: "https://imagedelivery.net/hash/cover-1/public",
      width: 1,
      height: 1,
    });
    const draft = await seedDraft({
      content: [{ type: "GalleryGrid", props: { id: "g", images: [{ id: String(coverItem._id), publicId: "cover-1" }] } }],
      root: {},
    });

    const res = await publishDraftAction(String(draft._id));
    expect(res).toEqual({ ok: true });

    const ws = await Workspace.findById(mockCtx.workspace._id).lean();
    expect(ws!.discover?.coverAssetId).toBe("cover-1");
    expect(ws!.discover?.coverUrl).toBe("https://imagedelivery.net/hash/cover-1/public");
    expect(ws!.discover?.coverWidth).toBe(4000);
    expect(ws!.discover?.coverHeight).toBe(3000);
  });

  it("does not publish a foreign asset as a Discover cover", async () => {
    await seedWorkspace();
    await GalleryItem.create({ workspaceId: new Types.ObjectId(), assetId: "foreign", url: "https://imagedelivery.net/hash/foreign/public" });
    const draft = await seedDraft({ content: [{ type: "PageBody", props: { id: "body", backgroundImages: [{ publicId: "foreign" }] } }], root: {} });
    expect(await publishDraftAction(String(draft._id))).toEqual({ ok: true });
    const ws = await Workspace.findById(mockCtx.workspace._id).lean();
    expect(ws!.discover?.coverAssetId).toBe("");
    expect(ws!.discover?.coverUrl).toBe("");
  });

  it("publish with no Home image clears the cover fields", async () => {
    await seedWorkspace({
      discover: {
        coverUrl: "https://imagedelivery.net/hash/old/public",
        coverAssetId: "old",
        coverWidth: 800,
        coverHeight: 600,
      },
    });
    const draft = await seedDraft();

    const res = await publishDraftAction(String(draft._id));
    expect(res).toEqual({ ok: true });

    const ws = await Workspace.findById(mockCtx.workspace._id).lean();
    expect(ws!.discover?.coverUrl).toBe("");
    expect(ws!.discover?.coverAssetId).toBe("");
    expect(ws!.discover?.coverWidth).toBeNull();
    expect(ws!.discover?.coverHeight).toBeNull();
  });

  it("publish rejects malformed opts with invalid_input", async () => {
    await seedWorkspace();
    const draft = await seedDraft();

    const res = await publishDraftAction(String(draft._id), { listed: "yes" });
    expect(res).toEqual({ error: "invalid_input" });
  });
});

describe("importDemoPortfolioAction", () => {
  // Demo sessions are crypto.randomUUID() (lib/page-builder/demoSession.ts).
  const DEMO_SESSION = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
  const demoInput = {
    demoSessionId: DEMO_SESSION,
    draft: snapshot,
    images: [{ publicId: "demo-img-1", width: 800, height: 600 }],
  };

  it("re-parents a verified demo asset, creates a GalleryItem, and lands a new named draft", async () => {
    const res = await importDemoPortfolioAction(demoInput);
    expect("ok" in res && res.ok).toBe(true);
    if (!("ok" in res)) throw new Error("expected ok");
    expect(res.draft.name).toBe("Demo portfolio");
    expect(res.failedAssetIds).toEqual([]);

    expect(vi.mocked(verifyImageOwnership)).toHaveBeenCalledWith(
      "demo-img-1",
      DEMO_SESSION,
      "portfolio-maker-demo"
    );
    expect(vi.mocked(updateImageMetadata)).toHaveBeenCalledWith("demo-img-1", {
      workspaceId: String(mockCtx.workspace._id),
      subfolder: "gallery",
    });

    const item = await GalleryItem.findOne({ workspaceId: mockCtx.workspace._id, assetId: "demo-img-1" }).lean();
    expect(item).not.toBeNull();
    expect(item!.width).toBe(800);
  });

  // The demoSessionId is client-supplied and is compared against the asset's
  // Cloudflare `workspaceId` metadata. If any string were accepted, a caller
  // could pass a VICTIM WORKSPACE's ObjectId plus a publicId harvested from
  // that workspace's public portfolio, pass the ownership check, and have the
  // asset re-parented into their own workspace. Constraining the shape to a
  // UUID makes a 24-hex ObjectId unrepresentable.
  it("rejects a demoSessionId shaped like a workspace id, before any Cloudflare call", async () => {
    const res = await importDemoPortfolioAction({
      ...demoInput,
      demoSessionId: String(mockCtx.workspace._id),
    });

    expect(res).toEqual({ error: "invalid_data" });
    expect(vi.mocked(verifyImageOwnership)).not.toHaveBeenCalled();
    expect(vi.mocked(updateImageMetadata)).not.toHaveBeenCalled();
  });

  it("refuses to adopt an asset that does not belong to the claimed demo session (tenancy attack), but still lands the page", async () => {
    vi.mocked(verifyImageOwnership).mockResolvedValueOnce(false);

    const res = await importDemoPortfolioAction(demoInput);
    expect("ok" in res && res.ok).toBe(true);
    if (!("ok" in res)) throw new Error("expected ok");
    expect(res.failedAssetIds).toEqual(["demo-img-1"]);

    expect(vi.mocked(updateImageMetadata)).not.toHaveBeenCalled();
    const item = await GalleryItem.findOne({ workspaceId: mockCtx.workspace._id, assetId: "demo-img-1" }).lean();
    expect(item).toBeNull();
  });

  it("is idempotent: retrying the same claim does not duplicate the GalleryItem row", async () => {
    await importDemoPortfolioAction(demoInput);
    await importDemoPortfolioAction({ ...demoInput, draft: { ...snapshot } });

    const items = await GalleryItem.find({ workspaceId: mockCtx.workspace._id, assetId: "demo-img-1" }).lean();
    expect(items).toHaveLength(1);
  });

  it("blocks staff (owner_only)", async () => {
    mockCtx.role = "staff";
    const res = await importDemoPortfolioAction(demoInput);
    expect(res).toEqual({ error: "owner_only" });
  });

  it("never persists a client-supplied url — the stored URL is always derived from the verified publicId", async () => {
    const hostileInput = {
      ...demoInput,
      images: [
        {
          publicId: "demo-img-1",
          url: "javascript:alert(1)//https://evil.example/x",
          width: 800,
          height: 600,
        },
      ],
    };

    const res = await importDemoPortfolioAction(hostileInput);
    expect("ok" in res && res.ok).toBe(true);

    const item = await GalleryItem.findOne({ workspaceId: mockCtx.workspace._id, assetId: "demo-img-1" }).lean();
    expect(item!.url).toBe("https://imagedelivery.net/hash/demo-img-1/public");
  });

  it("auto-dedupes the draft name when 'Demo portfolio' already exists", async () => {
    await createDraftAction({ name: "Demo portfolio", ...snapshot });
    const res = await importDemoPortfolioAction(demoInput);
    expect("ok" in res && res.ok).toBe(true);
    if ("ok" in res) expect(res.draft.name).toBe("Demo portfolio (2)");
  });

  it("is idempotent on the draft: retrying the same demoSessionId returns the same draft instead of a second one", async () => {
    const first = await importDemoPortfolioAction(demoInput);
    const second = await importDemoPortfolioAction(demoInput);
    if (!("ok" in first) || !("ok" in second)) throw new Error("expected ok");

    expect(second.draft.id).toBe(first.draft.id);
    await expect(PortfolioDraft.countDocuments({ workspaceId: mockCtx.workspace._id })).resolves.toBe(1);
  });

  it("treats a demoSessionId collision on create as a concurrent win, not a name collision", async () => {
    // Simulates a race: a concurrent request already landed a draft for this
    // demoSessionId (under a different auto-deduped name) between this call's
    // idempotency lookup and its create attempt.
    const winner = await PortfolioDraft.create({
      workspaceId: mockCtx.workspace._id,
      name: "Demo portfolio (already imported)",
      demoSessionId: DEMO_SESSION,
      ...snapshot,
    });
    vi.spyOn(PortfolioDraft, "findOne").mockImplementationOnce(() => null as unknown as ReturnType<typeof PortfolioDraft.findOne>);

    const res = await importDemoPortfolioAction(demoInput);
    if (!("ok" in res)) throw new Error("expected ok, got " + JSON.stringify(res));

    expect(res.draft.id).toBe(String(winner._id));
  });
});

describe("DB errors are caught and surfaced as typed results", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("refreshCollectionReferencesAction -> refresh_collection_references_failed", async () => {
    const reconcileModule = await import("@/lib/page-builder/reconcile");
    const spy = vi
      .spyOn(reconcileModule, "reconcileFeaturedCollections")
      .mockRejectedValueOnce(new Error("boom"));
    const res = await refreshCollectionReferencesAction({ data: snapshot.data });
    expect(res).toEqual({ error: "refresh_collection_references_failed" });
    expect(errSpy).toHaveBeenCalledWith(
      "[portfolio-draft-actions] refreshCollectionReferencesAction",
      expect.any(Error)
    );
    spy.mockRestore();
  });

  it("deleteDraftAction -> delete_draft_failed", async () => {
    const created = await createDraftAction({ name: "ToDelete", ...snapshot });
    if (!("ok" in created)) throw new Error("setup failed");
    const spy = vi.spyOn(PortfolioDraft, "countDocuments").mockRejectedValueOnce(new Error("boom"));
    const res = await deleteDraftAction(created.draft.id);
    expect(res).toEqual({ error: "delete_draft_failed" });
    expect(errSpy).toHaveBeenCalledWith("[portfolio-draft-actions] deleteDraftAction", expect.any(Error));
    spy.mockRestore();
  });

  it("listDraftsAction -> [] on DB failure", async () => {
    const spy = vi.spyOn(PortfolioDraft, "find").mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const res = await listDraftsAction();
    expect(res).toEqual([]);
    expect(errSpy).toHaveBeenCalledWith("[portfolio-draft-actions] listDraftsAction", expect.any(Error));
    spy.mockRestore();
  });

  it("getDraftAction -> get_draft_failed", async () => {
    const mongooseDbModule = await import("@/lib/db/mongoose");
    const spy = vi.spyOn(mongooseDbModule, "connectDB").mockRejectedValueOnce(new Error("boom"));
    const res = await getDraftAction("507f1f77bcf86cd799439011");
    expect(res).toEqual({ error: "get_draft_failed" });
    expect(errSpy).toHaveBeenCalledWith("[portfolio-draft-actions] getDraftAction", expect.any(Error));
    spy.mockRestore();
  });

  it("seedTemplateAction -> seed_template_failed", async () => {
    const tpl = getTemplate("minimal");
    if (!tpl) throw new Error("setup failed");
    const spy = vi.spyOn(tpl, "seedData").mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const res = await seedTemplateAction("minimal");
    expect(res).toEqual({ error: "seed_template_failed" });
    expect(errSpy).toHaveBeenCalledWith("[portfolio-draft-actions] seedTemplateAction", expect.any(Error));
    spy.mockRestore();
  });

  it("publishDraftAction -> publish_draft_failed", async () => {
    const mongooseDbModule = await import("@/lib/db/mongoose");
    const spy = vi.spyOn(mongooseDbModule, "connectDB").mockRejectedValueOnce(new Error("boom"));
    const res = await publishDraftAction("507f1f77bcf86cd799439011");
    expect(res).toEqual({ error: "publish_draft_failed" });
    expect(errSpy).toHaveBeenCalledWith("[portfolio-draft-actions] publishDraftAction", expect.any(Error));
    spy.mockRestore();
  });
});
