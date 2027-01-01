import { notFound } from "next/navigation";
import { getMessages, setRequestLocale } from "next-intl/server";
import { getAppTranslations } from "@/lib/vocabulary/appTranslations";
import type { Metadata } from "next";
import {
  Building2,
  Palette,
  Globe,
  Wrench,
  CreditCard,
  UserIcon,
} from "lucide-react";
import { requireOrg } from "@/lib/auth/requireOrg";
import { getAuthUser } from "@/lib/auth/session";
import { getAuthMethods } from "@/lib/auth/authMethods";
import { resolveVocabularyPreset } from "@/lib/vocabulary/resolve";
import { getUserTimeFormat } from "@/lib/utils/get-user-time-format";
import { connectDB } from "@/lib/db/mongoose";
import { User, type PlanTier } from "@/lib/db/models";
import { resolveActiveDraftId } from "@/lib/page-builder/activeDraft";
import {
  normalizeSettingsSeoFields,
  hasPendingSettingsSeoChanges,
} from "@/lib/portfolio/publicPageSeoFields";
import { SettingsUserProfile } from "../_components/settings-user-profile";
import { WorkspaceBusinessForm } from "../workspace/_business-form";
import { CustomizePanel } from "../customize/_panel";
import { PublicPageSettingsForm } from "../public-page/_form";
import { DevPlanPanel } from "../dev-plan/_panel";
import { BillingPanel } from "../billing/_panel";
import { getDisplayPricing } from "@/lib/pricing/localPricing";
import { currencyChangeLockedUntil } from "@/lib/pricing/currencyRestatement";
import { AccountPanel } from "../account/_panel";
import { portfolioSiteIconUrl } from "@/lib/storage/portfolioAssetUrls";
import { portfolioBaseDomain } from "@/lib/portfolio/publicUrl";
import type {
  UpdateWorkspaceBusinessInput,
  PublicPageSettingsInput,
  SupportedCountry,
  SupportedCurrency,
} from "@/lib/validators/workspace";

const OWNER_ONLY_SLUGS = new Set([
  "workspace",
  "public-page",
  "billing",
  "dev-plan",
]);
const IS_DEV = process.env.NODE_ENV !== "production";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getAppTranslations("app.sidebar");
  return { title: t("settings") };
}

export default async function SettingsCatchallPage({
  params,
}: {
  params: Promise<{ locale: string; catchall?: string[] }>;
}) {
  const { locale, catchall } = await params;
  setRequestLocale(locale);

  const [{ role, workspace, userId }, authUser, initialTimeFormat] =
    await Promise.all([requireOrg(), getAuthUser(), getUserTimeFormat()]);

  const slug = catchall?.[0] ?? null;
  if (slug && OWNER_ONLY_SLUGS.has(slug) && role !== "owner") {
    notFound();
  }

  await connectDB();

  // Independent reads: MFA state, auth methods, active draft, tab labels and
  // pricing (billing panel is preloaded client-side, so it is always needed).
  const [userDoc, { hasOAuth }, draftId, t, proPricing, messages] = await Promise.all([
    User.findOne({ workosUserId: userId }).lean(),
    getAuthMethods(userId),
    resolveActiveDraftId(workspace._id),
    getAppTranslations("app.settings.tabs"),
    getDisplayPricing(),
    getMessages(),
  ]);
  const mfaEnabled = userDoc?.mfaEnabled ?? false;

  const businessDefaults: UpdateWorkspaceBusinessInput = {
    name: workspace.name,
    slug: workspace.slug,
    businessType:
      workspace.businessType as UpdateWorkspaceBusinessInput["businessType"],
    businessTypeOther: workspace.businessTypeOther ?? "",
    country: (workspace.country ?? "PH") as SupportedCountry,
    currency: workspace.currency as SupportedCurrency,
    timezone: workspace.timezone ?? "Asia/Manila",
    contactEmail: workspace.contact?.email ?? "",
    contactAddress: workspace.contact?.address ?? "",
    contactAddressLat: workspace.contact?.addressLat ?? null,
    contactAddressLng: workspace.contact?.addressLng ?? null,
    logoUrl: workspace.logoUrl ?? "",
    logoAssetId: workspace.logoAssetId ?? "",
  };
  const currencyLockedUntil =
    currencyChangeLockedUntil(workspace.currencyChangedAt ?? null)?.toISOString() ?? null;

  const settingsDraftFields = normalizeSettingsSeoFields(
    workspace.publicPage?.settingsDraft ?? workspace.publicPage
  );
  const publishedFields = normalizeSettingsSeoFields(workspace.publicPage);
  const initialHasPendingChanges =
    hasPendingSettingsSeoChanges(settingsDraftFields, publishedFields);

  const publicPageDefaults: PublicPageSettingsInput = {
    seoTitle: settingsDraftFields.seoTitle,
    seoDescription: settingsDraftFields.seoDescription,
    // Default inquiry routing to the owner's own email until they set another.
    // This field alone stays live-immediate (see updatePublicPageSettingsAction).
    inquiryRecipientEmail:
      workspace.publicPage?.inquiryRecipientEmail || authUser?.email || "",
    siteIconUrl: portfolioSiteIconUrl(
      workspace.publicPage?.settingsDraft?.siteIcon ?? workspace.publicPage?.siteIcon
    ),
    siteIconAssetId: settingsDraftFields.siteIconAssetId,
    seo: {
      keywords: settingsDraftFields.seo.keywords,
      ogImageUrl: settingsDraftFields.seo.ogImageUrl,
      ogImageAssetId: settingsDraftFields.seo.ogImageAssetId,
      galleryDescription: settingsDraftFields.seo.galleryDescription,
      noindex: settingsDraftFields.seo.noindex,
    },
    discoverListed: workspace.discover?.listed ?? true,
  };

  // Published-side snapshot in the same shape, so the frontend can recompute
  // pending-state client-side after a Save without a full reload.
  const publishedDefaults: PublicPageSettingsInput = {
    seoTitle: publishedFields.seoTitle,
    seoDescription: publishedFields.seoDescription,
    inquiryRecipientEmail:
      workspace.publicPage?.inquiryRecipientEmail || authUser?.email || "",
    siteIconUrl: portfolioSiteIconUrl(workspace.publicPage?.siteIcon),
    siteIconAssetId: publishedFields.siteIconAssetId,
    seo: {
      keywords: publishedFields.seo.keywords,
      ogImageUrl: publishedFields.seo.ogImageUrl,
      ogImageAssetId: publishedFields.seo.ogImageAssetId,
      galleryDescription: publishedFields.seo.galleryDescription,
      noindex: publishedFields.seo.noindex,
    },
  };

  const portfolioDomain = portfolioBaseDomain();

  // Active slug: null means base /settings -> render account tab
  const activeSlug = slug;

  return (
    <SettingsUserProfile
      role={role}
      activeSlug={activeSlug ?? "account"}
      workspaceName={workspace.name}
      pages={[
        {
          slug: "account",
          label: t("account"),
          icon: <UserIcon className="size-4" />,
          body: (
            <AccountPanel
              name={authUser?.name ?? ""}
              email={authUser?.email ?? ""}
              avatarUrl={userDoc?.avatarUrl ?? authUser?.avatarUrl ?? null}
              avatarAssetId={userDoc?.avatarAssetId ?? null}
              hasOAuth={hasOAuth}
              mfaEnabled={mfaEnabled}
            />
          ),
        },
        {
          slug: "customize",
          label: t("customize"),
          icon: <Palette className="size-4" />,
          body: (
            <CustomizePanel
              initialTimeFormat={initialTimeFormat}
              role={role}
              vocabularyPreset={workspace.vocabularyPreset ?? null}
              businessPreset={resolveVocabularyPreset({
                businessType: workspace.businessType,
              })}
              menuTemplates={messages.app.sidebar}
            />
          ),
        },
        {
          slug: "workspace",
          label: t("workspace"),
          icon: <Building2 className="size-4" />,
          ownerOnly: true,
          body: (
            <WorkspaceBusinessForm
              defaults={businessDefaults}
              locale={locale}
              currencyLockedUntil={currencyLockedUntil}
              portfolioDomain={portfolioDomain}
            />
          ),
        },
        {
          slug: "public-page",
          label: t("publicPage"),
          icon: <Globe className="size-4" />,
          ownerOnly: true,
          body: (
            <PublicPageSettingsForm
              slug={workspace.slug}
              publishedAt={workspace.publicPage?.publishedAt ?? null}
              defaults={publicPageDefaults}
              locale={locale}
              targetDraftId={String(draftId)}
              initialHasPendingChanges={initialHasPendingChanges}
              publishedDefaults={publishedDefaults}
              workspaceName={workspace.name}
              businessType={workspace.businessType}
              savedListed={workspace.discover?.listed === true}
            />
          ),
        },
        {
          slug: "billing",
          label: t("billing"),
          icon: <CreditCard className="size-4" />,
          ownerOnly: true,
          body: (
            <BillingPanel
              currentPlan={workspace.plan as PlanTier}
              lsSubscriptionStatus={
                (workspace.lsSubscriptionStatus as
                  | "active"
                  | "canceled"
                  | "past_due"
                  | "paused"
                  | "trialing"
                  | null) ?? null
              }
              lsCurrentPeriodEnd={workspace.lsCurrentPeriodEnd ?? null}
              workspaceId={String(workspace._id)}
              customerEmail={authUser?.email ?? ""}
              proPricing={proPricing}
              betaEnabled={process.env.BETA_TESTER_ENABLED === "true"}
            />
          ),
        },
        ...(IS_DEV
          ? ([
              {
                slug: "dev-plan",
                label: t("devPlan"),
                icon: <Wrench className="size-4" />,
                ownerOnly: true,
                body: (
                  <DevPlanPanel
                    currentPlan={workspace.plan as PlanTier}
                  />
                ),
              },
            ] as const)
          : []),
      ]}
    />
  );
}
