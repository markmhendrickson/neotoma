import { keepPreviousData, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { getApiUrl, isApiUrlConfigured, subscribeApiTarget } from "@/api/client";
import { healthCheck, getServerInfo, getMe, healthCheckSnapshots } from "@/api/endpoints/infra";
import { getSession } from "@/api/endpoints/session";

export function useHealthCheck() {
  return useQuery({
    queryKey: ["health"],
    queryFn: ({ signal }) => healthCheck({ signal }),
    refetchInterval: 60_000,
    enabled: isApiUrlConfigured(),
  });
}

export function useServerInfo() {
  const apiTarget = useSyncExternalStore(subscribeApiTarget, getApiUrl, () => "");
  const query = useQuery({
    queryKey: ["server-info", apiTarget],
    queryFn: ({ signal }) => getServerInfo(apiTarget, { signal }),
    enabled: Boolean(apiTarget.trim()),
  });
  // React Query retains the last successful data after a failed refetch.
  // Hide it so every consumer treats an unverified response as unavailable.
  return { ...query, data: query.isError ? undefined : query.data };
}

export function useMe() {
  return useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => getMe({ signal }),
    retry: false,
    placeholderData: keepPreviousData,
    enabled: isApiUrlConfigured(),
  });
}

export function useSession() {
  return useQuery({
    queryKey: ["session"],
    queryFn: ({ signal }) => getSession({ signal }),
    retry: false,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    enabled: isApiUrlConfigured(),
  });
}

export function useHealthCheckSnapshots() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (autoFix: boolean) => healthCheckSnapshots(autoFix),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["stats"] }),
  });
}
