import { useMe } from "@/hooks/use_infra";
import { ApiHttpError, getApiUrl, isApiUrlConfigured } from "@/api/client";
import { useStats } from "@/hooks/use_stats";
import { EmptyState } from "@/components/shared/empty_state";
import { Button } from "@/components/ui/button";
import { Link } from "react-router-dom";
import { BundledDocsFooter } from "@/components/layout/bundled_docs_footer";
import { PageShell } from "@/components/layout/page_shell";
import { StatTotalsGrid } from "@/components/shared/stat_totals_grid";
import { PinnedDashboardPanel } from "@/components/home/pinned_dashboard_panel";
import { OrientationStrip } from "@/components/home/orientation_strip";
import { SandboxPackPicker } from "@/components/home/sandbox_pack_picker";

/**
 * Operator-focused home — stacked sections in this order:
 *
 *   0. Sandbox pack picker (sandbox modes only). Lets a visitor seed their own
 *      ephemeral workspace; replaces the old server-rendered landing page now
 *      that the Inspector is served at root in sandbox too.
 *   1. At-a-glance stat totals (whenever a configured API is reachable).
 *   2. Orientation strip (visitor modes only: hosted_sandbox / local_sandbox /
 *      refuse). One factual line; hidden for installed operators.
 *   3. Pinned dashboard panel (rendered whenever the API is reachable; shows
 *      an empty-state placeholder when nothing has been pinned yet).
 *
 * Marketing content (hero, state-flow diagram, differentiator strip, outcomes
 * carousel, FAQ preview, quotes strip) was removed in this RC: the inspector
 * is an operator surface for users who have already chosen to run Neotoma, not
 * a marketing site for first-time visitors.
 */
export function SignedOutHome({ server, again }: { server: string; again: boolean }) {
  return (
    <EmptyState
      title={again ? "Sign in again" : "Sign in required"}
      description={`This is a private Neotoma instance. Sign in to view ${server}. Use this server's sign-in method in Settings, or ask its operator for access.`}
      actions={
        <div className="flex flex-wrap items-center justify-center gap-3">
          <Button asChild size="sm">
            <Link to="/settings">Sign in</Link>
          </Button>
          <a href="https://sandbox.neotoma.io">Try the public demo</a>
          <a href="https://neotoma.io/install">Install Neotoma</a>
        </div>
      }
    />
  );
}

export default function HomePage() {
  const me = useMe();
  const stats = useStats();
  const mode = me.data?.sandbox_mode;
  const dataDir = me.data?.storage?.data_dir;
  const apiConfigured = isApiUrlConfigured();
  const showPinnedPanel = apiConfigured;
  const showOperatorStats = apiConfigured;
  const isSandbox = mode === "hosted_sandbox" || mode === "local_sandbox";
  const authError = [me.error, stats.error].find(
    (error): error is ApiHttpError => error instanceof ApiHttpError && error.status === 401
  );
  const signedOut = Boolean(authError);

  return (
    <div className="flex min-h-full flex-col">
      <PageShell>
        <div className="space-y-6">
          {isSandbox ? <SandboxPackPicker /> : null}
          {signedOut ? (
            <SignedOutHome
              server={getApiUrl()}
              again={authError?.message.includes("Sign in again") ?? false}
            />
          ) : showOperatorStats ? (
            <StatTotalsGrid />
          ) : null}
          <OrientationStrip mode={mode} dataDir={dataDir} />
          {showPinnedPanel && !signedOut ? <PinnedDashboardPanel /> : null}
        </div>
      </PageShell>
      <BundledDocsFooter />
    </div>
  );
}
