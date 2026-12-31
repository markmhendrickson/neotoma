/**
 * Site analytics: Umami only. Page views fire on SPA navigations via MainApp.
 * Outbound `<a href>` clicks are tracked via delegated listeners from
 * `installOutboundLinkTracking()` (main.tsx).
 *
 * Umami (no in-repo defaults): `import.meta.env.DEV` uses
 * VITE_UMAMI_WEBSITE_ID_DEV and optional VITE_UMAMI_URL_DEV; production
 * bundles use VITE_UMAMI_WEBSITE_ID and VITE_UMAMI_URL. Dev falls back to
 * VITE_UMAMI_URL only when VITE_UMAMI_URL_DEV is unset.
 */

import { SITEMAP_PATHS } from "@/site/seo_metadata";
import {
  canonicalUmamiBaseUrl,
  explicitUmamiPayload,
  safeOutboundDestination,
  safePublicPath,
  validUmamiWebsiteId,
  type SiteEventName,
} from "./site_analytics_contract";
export { safeOutboundDestination } from "./site_analytics_contract";

declare global {
  interface Window {
    umami?: {
      track(
        arg?:
          | string
          | Record<string, unknown>
          | ((props: Record<string, unknown>) => Record<string, unknown>),
        data?: Record<string, unknown>
      ): void;
    };
  }
}

const UMAMI_SCRIPT_MARKER = "data-neotoma-umami";

const umamiPending: Array<() => void> = [];

function trimViteEnv(name: string): string | undefined {
  const raw = import.meta.env[name] as string | undefined;
  const t = raw?.trim();
  return t || undefined;
}

/** Website ID for the current bundle: dev server vs production build (CI/deploy always production). */
function umamiWebsiteIdForMode(): string | undefined {
  if (import.meta.env.DEV) {
    return trimViteEnv("VITE_UMAMI_WEBSITE_ID_DEV");
  }
  return trimViteEnv("VITE_UMAMI_WEBSITE_ID");
}

/** Script origin for the current mode; dev may override with VITE_UMAMI_URL_DEV. */
function umamiBaseUrlForMode(): string | undefined {
  if (import.meta.env.DEV) {
    return trimViteEnv("VITE_UMAMI_URL_DEV") ?? trimViteEnv("VITE_UMAMI_URL");
  }
  return trimViteEnv("VITE_UMAMI_URL");
}

function isUmamiConfigured(): boolean {
  return (
    validUmamiWebsiteId(umamiWebsiteIdForMode()) &&
    Boolean(canonicalUmamiBaseUrl(umamiBaseUrlForMode()))
  );
}

function runWhenUmamiReady(fn: () => void): void {
  if (typeof window === "undefined") return;
  if (window.umami?.track) {
    fn();
    return;
  }
  umamiPending.push(fn);
}

function flushUmamiQueue(): void {
  while (umamiPending.length > 0 && window.umami?.track) {
    const fn = umamiPending.shift();
    fn?.();
  }
}

/** Loads Umami tracker from {origin}/script.js when mode-specific env URL and website ID are set. */
export function initUmami(): void {
  if (!isUmamiConfigured() || typeof window === "undefined") return;
  if (document.querySelector(`script[${UMAMI_SCRIPT_MARKER}]`)) return;

  const websiteId = umamiWebsiteIdForMode()!;
  const base = canonicalUmamiBaseUrl(umamiBaseUrlForMode())!;

  const script = document.createElement("script");
  script.defer = true;
  script.src = `${base}/script.js`;
  script.setAttribute("data-website-id", websiteId);
  script.setAttribute("data-auto-track", "false");
  script.setAttribute(UMAMI_SCRIPT_MARKER, "1");
  script.onload = () => flushUmamiQueue();
  document.head.appendChild(script);
}

/** Initialize site analytics when Umami env vars are configured. */
export function initSiteAnalytics(): void {
  initUmami();
}

function isAnyAnalyticsBackendConfigured(): boolean {
  return isUmamiConfigured();
}

/** Umami's named-event API adds browser URL, title and referrer; the object API sends only these fields. */
export function safeUmamiPayload(
  website: string,
  path: string,
  name?: SiteEventName,
  data?: Record<string, string>
): Record<string, unknown> {
  return explicitUmamiPayload(website, path, PUBLIC_ANALYTICS_PATHS, name, data);
}

function trackSafe(name?: SiteEventName, data?: Record<string, string>, path?: string): void {
  const website = umamiWebsiteIdForMode();
  if (!website || !isUmamiConfigured()) return;
  const pagePath = path ?? (typeof window !== "undefined" ? window.location.pathname : "/");
  const payload = safeUmamiPayload(website, pagePath, name, data);
  runWhenUmamiReady(() => window.umami!.track(payload));
  flushUmamiQueue();
}

function rawHrefFromAnchor(anchor: HTMLAnchorElement): string | null {
  const href = anchor.getAttribute("href");
  if (!href) return null;
  const t = href.trim();
  if (!t || t.toLowerCase().startsWith("javascript:")) return null;
  return t;
}

function anchorOutboundResolvedUrl(raw: string, loc: Location): string | null {
  try {
    const url = new URL(raw, loc.href);
    const proto = url.protocol.toLowerCase();
    if (proto === "mailto:" || proto === "tel:" || proto === "sms:") {
      return url.href;
    }
    if (proto !== "http:" && proto !== "https:") return null;
    const sameHost = url.hostname === loc.hostname && url.port === loc.port;
    if (sameHost) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Bound analytics paths to authored public routes; arbitrary URL segments may contain private data. */
export function safeAnalyticsPagePath(rawPath: string): string {
  return safePublicPath(rawPath, PUBLIC_ANALYTICS_PATHS);
}

const PUBLIC_ANALYTICS_PATHS = new Set([
  ...SITEMAP_PATHS,
  ...["/", "/install", "/evaluate", "/compare", "/ateles", "/docs", "/meet", "/privacy", "/terms"],
]);

let lastPageViewPath: string | null = null;

/** Send one pageview per SPA path transition, including StrictMode effect replay. */
export function sendPageView(path: string): void {
  if (!isUmamiConfigured()) return;
  const publicPath = safeAnalyticsPagePath(path);
  if (publicPath === lastPageViewPath) return;
  lastPageViewPath = publicPath;
  trackSafe(undefined, undefined, publicPath);
}

// ---------------------------------------------------------------------------
// Typed event helpers
// ---------------------------------------------------------------------------

export type CtaName =
  | "install"
  | "hero_evaluate"
  | "hero_evaluate_scroll_banner"
  | "hero_install"
  | "view_guarantees"
  | "view_architecture"
  | "view_docs"
  | "view_repo"
  | "crm_install_neotoma"
  | "crm_install_neotoma_bottom"
  | "compliance_install_neotoma"
  | "compliance_install_neotoma_bottom"
  | "contracts_install_neotoma"
  | "contracts_install_neotoma_bottom"
  | "diligence_install_neotoma"
  | "diligence_install_neotoma_bottom"
  | "portfolio_install_neotoma"
  | "portfolio_install_neotoma_bottom"
  | "cases_install_neotoma"
  | "cases_install_neotoma_bottom"
  | "financial_ops_install_neotoma"
  | "financial_ops_install_neotoma_bottom"
  | "procurement_install_neotoma"
  | "procurement_install_neotoma_bottom"
  | "agent_auth_install_neotoma"
  | "agent_auth_install_neotoma_bottom"
  | "healthcare_install_neotoma"
  | "healthcare_install_neotoma_bottom"
  | "govtech_install_neotoma"
  | "govtech_install_neotoma_bottom"
  | "customer_ops_install_neotoma"
  | "customer_ops_install_neotoma_bottom"
  | "logistics_install_neotoma"
  | "logistics_install_neotoma_bottom"
  | "personal_data_install_neotoma"
  | "personal_data_install_neotoma_bottom"
  | "crypto_engineering_install_neotoma"
  | "crypto_engineering_install_neotoma_bottom"
  | "crypto_engineering_case_study_install"
  | "crm_case_study_install"
  | "compliance_case_study_install"
  | "contracts_case_study_install"
  | "diligence_case_study_install"
  | "financial_ops_case_study_install"
  | "customer_ops_case_study_install"
  | "portfolio_case_study_install"
  | "cases_case_study_install"
  | "procurement_case_study_install"
  | "agent_auth_case_study_install"
  | "healthcare_case_study_install"
  | "govtech_case_study_install"
  | "logistics_case_study_install"
  | "personal_data_case_study_install"
  | "header_evaluate"
  | "header_install"
  | "header_docs"
  | "footer_install"
  | "docs_evaluate_getting_started"
  | "docs_install_getting_started"
  | "docs_install_reference"
  | "evaluate_copy_prompt"
  | "evaluate_prompt_install"
  | "founder_office_hours"
  | "meet_with_creator_banner"
  | "meet_page_notion_interview"
  | "demo_inspector_github"
  | "section_evaluate"
  | "skill_detail_copy_use_prompt";

/** Track a CTA button/link click with the CTA name and current page. */
export function sendCtaClick(ctaName: CtaName, pagePath?: string): void {
  const page_path = safeAnalyticsPagePath(
    pagePath ?? (typeof window !== "undefined" ? window.location.pathname : "/")
  );
  trackSafe("cta_click", { cta_name: ctaName, page_path }, page_path);
}

/** Track an outbound handoff, never the full destination or link text. */
export function sendOutboundClick(url: string): void {
  const page_path = safeAnalyticsPagePath(
    typeof window !== "undefined" ? window.location.pathname : "/"
  );
  trackSafe("outbound_click", { destination: safeOutboundDestination(url), page_path }, page_path);
}

let outboundLinkTrackingInstalled = false;

/**
 * Delegates outbound link tracking for all native `<a href>` navigations (including mailto/tel and
 * middle-click). Skips when no analytics env is set. Opt out per link: `data-analytics-no-outbound`.
 */
export function installOutboundLinkTracking(): void {
  if (typeof document === "undefined") return;
  if (!isAnyAnalyticsBackendConfigured()) return;
  if (outboundLinkTrackingInstalled) return;
  outboundLinkTrackingInstalled = true;

  const onPointerActivation = (ev: MouseEvent) => {
    if (ev.button !== 0 && ev.button !== 1) return;
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest("a[href]");
    if (!(anchor instanceof HTMLAnchorElement)) return;
    if (anchor.hasAttribute("data-analytics-no-outbound")) return;
    const raw = rawHrefFromAnchor(anchor);
    if (!raw) return;
    const resolved = anchorOutboundResolvedUrl(raw, window.location);
    if (!resolved) return;
    sendOutboundClick(resolved);
  };

  document.addEventListener("click", onPointerActivation, true);
  document.addEventListener("auxclick", onPointerActivation, true);
}

/** Track documentation navigation clicks (header nav dropdown, docs index). */
export function sendDocsNavClick(destination: string, source?: string): void {
  const page_path = safeAnalyticsPagePath(
    typeof window !== "undefined" ? window.location.pathname : "/"
  );
  const src = source === "header_nav" ? source : "other";
  trackSafe(
    "docs_nav_click",
    { destination: safeAnalyticsPagePath(destination), source: src, page_path },
    page_path
  );
}

// ---------------------------------------------------------------------------
// Inline /evaluate and /install navigation (beyond primary CTAs and header/footer)
// ---------------------------------------------------------------------------

export type ProductNavTarget = "evaluate" | "install";

/** Stable `nav_source` values for `product_nav_click`. */
export const PRODUCT_NAV_SOURCES = {
  installPageEvaluateCta: "install_page_evaluate_cta",
  installPageInlineEvaluate: "install_page_inline_evaluate",
  installPageDockerHash: "install_page_docker_hash",
  evaluatePageBodyInstall: "evaluate_page_body_install",
  neotomaWithClaudeSetupEvaluate: "neotoma_with_claude_setup_evaluate",
  neotomaWithClaudeTailEvaluate: "neotoma_with_claude_tail_evaluate",
  neotomaWithClaudeTailInstall: "neotoma_with_claude_tail_install",
  neotomaWithCursorTailEvaluate: "neotoma_with_cursor_tail_evaluate",
  neotomaWithCursorTailInstall: "neotoma_with_cursor_tail_install",
  neotomaWithClaudeCodeTailEvaluate: "neotoma_with_claude_code_tail_evaluate",
  neotomaWithClaudeCodeTailInstall: "neotoma_with_claude_code_tail_install",
  neotomaWithClaudeAgentSdkTailEvaluate: "neotoma_with_claude_agent_sdk_tail_evaluate",
  neotomaWithClaudeAgentSdkTailInstall: "neotoma_with_claude_agent_sdk_tail_install",
  neotomaWithCodexTailEvaluate: "neotoma_with_codex_tail_evaluate",
  neotomaWithCodexTailInstall: "neotoma_with_codex_tail_install",
  neotomaWithChatgptTailEvaluate: "neotoma_with_chatgpt_tail_evaluate",
  neotomaWithChatgptTailInstall: "neotoma_with_chatgpt_tail_install",
  neotomaWithOpenclawTailEvaluate: "neotoma_with_openclaw_tail_evaluate",
  neotomaWithOpenclawTailInstall: "neotoma_with_openclaw_tail_install",
  claudeConnectRemoteMcpInstall: "claude_connect_remote_mcp_install",
  codexConnectRemoteOauthInstall: "codex_connect_remote_oauth_install",
  openclawConnectRemoteHttpInstall: "openclaw_connect_remote_http_install",
  chatgptConnectCustomGptInstall: "chatgpt_connect_custom_gpt_install",
  chatgptConnectRemoteMcpInstall: "chatgpt_connect_remote_mcp_install",
  claudeConnectDesktopFooterInstall: "claude_connect_desktop_footer_install",
  codexConnectLocalStdioFooterInstall: "codex_connect_local_stdio_footer_install",
  openclawConnectLocalStdioFooterInstall: "openclaw_connect_local_stdio_footer_install",
  comparisonPageInstall: "comparison_page_install",
  useCasesIndexInstall: "use_cases_index_install",
  zeroSetupOnboardingInstall: "zero_setup_onboarding_install",
  faqInstallGuide: "faq_install_guide",
  memoryGuaranteesInstall: "memory_guarantees_install",
  entityTypeGuideInstall: "entity_type_guide_install",
  icpDetailInstall: "icp_detail_install",
  developerWalkthroughInstall: "developer_walkthrough_install",
  architectureDockerInstall: "architecture_docker_install",
} as const;

export type ProductNavSource = (typeof PRODUCT_NAV_SOURCES)[keyof typeof PRODUCT_NAV_SOURCES];

/** Secondary product path clicks (body copy, integration tails, connect footers). Event: `product_nav_click`. */
export function sendProductNavClick(
  target: ProductNavTarget,
  source: ProductNavSource,
  pagePath?: string
): void {
  const page_path = safeAnalyticsPagePath(
    pagePath ?? (typeof window !== "undefined" ? window.location.pathname : "/")
  );
  trackSafe("product_nav_click", { nav_target: target, nav_source: source, page_path }, page_path);
}

// ---------------------------------------------------------------------------
// Funnel events (Umami goals: same event name + filter on custom properties)
// ---------------------------------------------------------------------------

/**
 * Where the evaluate prompt was copied from - one Umami event
 * `funnel_evaluate_prompt_copy`; segment by this.
 * Joint “any evaluate prompt copy”: count the event; for the two marketing paths use `home` vs `evaluate_page`.
 */
export type EvaluatePromptCopySurface = "home" | "evaluate_page" | "integration_doc";

/**
 * Evaluate prompt copy (home #evaluate section vs /evaluate page).
 * Joint conversion: count all `funnel_evaluate_prompt_copy`. Per-path: filter `copy_surface`.
 */
export function sendFunnelEvaluatePromptCopy(surface: EvaluatePromptCopySurface): void {
  const page_path = safeAnalyticsPagePath(
    typeof window !== "undefined" ? window.location.pathname : "/"
  );
  trackSafe(
    "funnel_evaluate_prompt_copy",
    {
      funnel: "evaluate_prompt",
      copy_surface: surface,
      page_path,
    },
    page_path
  );
}

/** Which install page code block was copied - filter `funnel_install_prompt_copy` in Umami by this. */
export type InstallPromptCopyBlock =
  | "agent_assisted"
  | "manual_commands"
  | "post_install_commands"
  | "stdio_mcp"
  | "docker_agent_prompt"
  | "docker_build"
  | "docker_run"
  | "docker_init"
  | "docker_mcp"
  | "docker_cli_example"
  | "doc_neotoma_with_cursor"
  | "doc_neotoma_with_claude_code"
  | "doc_claude_connect_desktop"
  | "doc_codex_connect_local_stdio"
  | "doc_openclaw_connect_local_stdio";

/** Install page prompt/command copy. Filter by `install_block` in Umami. */
export function sendFunnelInstallPromptCopy(block: InstallPromptCopyBlock): void {
  const page_path = safeAnalyticsPagePath(
    typeof window !== "undefined" ? window.location.pathname : "/"
  );
  trackSafe(
    "funnel_install_prompt_copy",
    {
      funnel: "install_prompt",
      install_block: block,
      page_path,
    },
    page_path
  );
}

/** Which permissions pre-flight snippet the user copied. */
export type PreflightHarness = "claude-code" | "cursor" | "codex";

/**
 * Permissions pre-flight copy. Each harness snippet is tracked separately so
 * we can see which harnesses benefit most from the pre-flight surface.
 */
export function sendFunnelPreflightCopy(harness: PreflightHarness): void {
  const page_path = safeAnalyticsPagePath(
    typeof window !== "undefined" ? window.location.pathname : "/"
  );
  trackSafe(
    "funnel_preflight_copy",
    {
      funnel: "install_prompt",
      preflight_harness: harness,
      page_path,
    },
    page_path
  );
}
