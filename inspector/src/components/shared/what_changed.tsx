import { Link } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FieldValue } from "@/components/shared/field_value";
import { snapshotFieldDisplayLabel } from "@/lib/snapshot_display";
import { formatDateTime } from "@/lib/utils";
import type { FieldDefinition, Observation } from "@/types/api";

type ChangedField = {
  field: string;
  current: unknown;
  previous: unknown;
  observation: Observation;
};

type MergePolicy = { strategy?: string; key_field?: string };

function recency(a: Observation, b: Observation): number {
  return (b.observed_at ?? "").localeCompare(a.observed_at ?? "") || a.id.localeCompare(b.id);
}

function isCorrection(observation: Observation): boolean {
  return (
    observation.source_priority === 1000 &&
    observation.specificity_score === 1 &&
    !observation.source_id &&
    !observation.interpretation_id &&
    !observation.observation_source
  );
}

function candidates(observations: Observation[]): Observation[] {
  const corrections = observations.filter(isCorrection);
  return corrections.length ? corrections : observations;
}

function effectiveArray(observations: Observation[], field: string): unknown[] | undefined {
  if (
    !observations.length ||
    observations.some(
      (observation) =>
        typeof observation.source_priority !== "number" ||
        !Array.isArray(observation.fields[field]),
    )
  ) return undefined;
  const topPriority = Math.max(...observations.map((observation) => observation.source_priority!));
  const top = observations.filter((item) => item.source_priority === topPriority).sort(recency);
  const correction = top.find(isCorrection);
  const values = new Set<unknown>();
  for (const observation of correction ? [correction] : top) {
    for (const value of observation.fields[field] as unknown[]) values.add(value);
  }
  return [...values];
}

function effectiveValue(
  field: string,
  observations: Observation[],
  policy: MergePolicy | undefined,
): unknown | undefined {
  const strategy = policy?.strategy ?? "last_write";
  if (strategy === "merge_array") return effectiveArray(observations, field);
  if (strategy === "merge_array_by_key") return undefined;
  const selected = candidates(observations);
  let winner: Observation | undefined;
  if (strategy === "highest_priority") {
    if (selected.some((observation) => typeof observation.source_priority !== "number")) return undefined;
    const maximum = Math.max(...selected.map((observation) => observation.source_priority!));
    const top = selected.filter((observation) => observation.source_priority === maximum);
    if (new Set(top.map((observation) => observation.observation_source ?? "")).size !== 1) return undefined;
    winner = top.sort(recency)[0];
  } else if (strategy === "most_specific") {
    const maximum = Math.max(...selected.map((observation) => observation.specificity_score ?? 0));
    const top = selected.filter((observation) => (observation.specificity_score ?? 0) === maximum);
    // The schema's tie breaker and source rank are not available here.
    if (new Set(top.map((observation) => observation.source_priority ?? 0)).size !== 1 ||
        new Set(top.map((observation) => observation.observation_source ?? "")).size !== 1) return undefined;
    winner = top.sort(recency)[0];
  } else if (strategy === "last_write") {
    winner = [...selected].sort(recency)[0];
  }
  return winner?.fields[field];
}

function changedFields(
  snapshot: Record<string, unknown>,
  provenance: Record<string, unknown>,
  observations: Observation[],
  mergePolicies: Record<string, MergePolicy>,
  fieldDefinitions: Record<string, FieldDefinition>,
): ChangedField[] {
  const ordered = [...observations].sort(recency);
  return Object.keys(snapshot).sort().flatMap((field) => {
    const contributorIds = typeof provenance[field] === "string" ? provenance[field].split(",") : [];
    if (!contributorIds.length) return [];
    const current = snapshot[field];
    const relevant = ordered.filter(
      (observation) =>
        Object.prototype.hasOwnProperty.call(observation.fields ?? {}, field) &&
        observation.fields[field] !== undefined,
    );
    if (relevant.length < 2 || fieldDefinitions[field]?.converters ||
        !contributorIds.every((id) => relevant.some((observation) => observation.id === id)) ||
        relevant.some((observation) => !observation.observed_at) ||
        relevant.some((observation, index) => index > 0 && observation.observed_at === relevant[index - 1]?.observed_at)) return [];
    let prior: unknown;
    let hasPrior = false;
    let transition: { previous: unknown; observation: Observation } | undefined;
    for (let index = relevant.length - 1; index >= 0; index--) {
      const observation = relevant[index]!;
      const effective = effectiveValue(field, relevant.slice(index), mergePolicies[field]);
      if (effective === undefined) return [];
      if (hasPrior && JSON.stringify(effective) !== JSON.stringify(prior)) {
        transition = { previous: prior, observation };
      }
      prior = effective;
      hasPrior = true;
    }
    if (!transition || JSON.stringify(prior) !== JSON.stringify(current)) return [];
    return [{ field, current, previous: transition.previous, observation: transition.observation }];
  });
}

export function WhatChanged({ snapshot, provenance, observations, entityType, mergePolicies = {}, fieldDefinitions = {} }: {
  snapshot: Record<string, unknown>;
  provenance: Record<string, unknown>;
  observations: Observation[];
  entityType?: string;
  mergePolicies?: Record<string, MergePolicy>;
  fieldDefinitions?: Record<string, FieldDefinition>;
}) {
  const rows = changedFields(snapshot, provenance, observations, mergePolicies, fieldDefinitions);
  if (rows.length === 0) return null;

  return (
    <Card aria-label="What changed">
      <CardHeader className="pb-2">
        <CardTitle className="text-base">What changed</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {rows.map(({ field, current, previous, observation }) => (
          <div key={field} className="rounded-md border bg-muted/20 px-3 py-2">
            <h3 className="mb-1.5 text-sm font-medium">{snapshotFieldDisplayLabel(field, entityType)}</h3>
            <div className="grid gap-x-4 gap-y-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.3fr)]">
              <div><span className="text-xs text-muted-foreground">Current</span><FieldValue value={current} /></div>
              <div><span className="text-xs text-muted-foreground">Earlier</span><FieldValue value={previous} /></div>
              <div>
                <span className="text-xs text-muted-foreground">Changed {formatDateTime(observation.observed_at)}</span>
                {observation.source_id ? (
                  <div><Link className="text-sm font-medium text-primary underline-offset-4 hover:underline" to={`/sources/${encodeURIComponent(observation.source_id)}`}>
                    {observation.source?.trim() || "View source"}
                  </Link></div>
                ) : <div className="text-sm text-muted-foreground">Source unavailable</div>}
              </div>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
