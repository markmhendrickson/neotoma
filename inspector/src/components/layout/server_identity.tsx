import { getApiUrl } from "@/api/client";
import { useServerInfo } from "@/hooks/use_infra";
import type { ServerMode } from "@/types/api";

function instanceLabel(mode: ServerMode | undefined): string {
  switch (mode) {
    case "hosted_sandbox":
      return "Public sandbox";
    case "local_sandbox":
      return "Demo";
    case "local":
    case "production":
      return "Private instance";
    case "refuse":
    case undefined:
      return "Instance type unavailable";
  }
}

function serverHost(apiUrl: string): string {
  if (!apiUrl) return "Unknown server";
  try {
    const origin = typeof window === "undefined" ? "http://localhost" : window.location.origin;
    return new URL(apiUrl, origin).host;
  } catch {
    return "Unknown server";
  }
}

/** Uses only public server metadata and the browser's configured API target. */
export function ServerIdentity() {
  const serverInfo = useServerInfo();
  const host = serverHost(getApiUrl());
  const mode = serverInfo.isFetching || serverInfo.isError ? undefined : serverInfo.data?.server_mode;

  return (
    <div
      role="status"
      aria-label={`Server: ${host}, ${instanceLabel(mode)}`}
      className="flex min-w-0 max-w-48 shrink items-center gap-1 text-xs text-muted-foreground"
    >
      <span className="truncate font-mono" title={host}>
        {host}
      </span>
      <span aria-hidden="true">·</span>
      <span className="shrink-0 font-medium">{instanceLabel(mode)}</span>
    </div>
  );
}
