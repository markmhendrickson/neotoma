import { Link } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FieldValue } from "@/components/shared/field_value";
import { snapshotFieldDisplayLabel } from "@/lib/snapshot_display";
import { formatDateTime } from "@/lib/utils";
import type { FieldDefinition, Observation } from "@/types/api";

type ChangedField = {
  field: string;
  current: unknown;
  previous?: unknown;
  hasPrevious: boolean;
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

function uniqueBest(
  observations: Observation[],
  score: (observation: Observation) => number,
): Observation | undefined {
  if (!observations.length || observations.some((observation) => !Number.isFinite(score(observation)))) {
    return undefined;
  }
  const maximum = Math.max(...observations.map(score));
  const best = observations.filter((observation) => score(observation) === maximum);
  return best.length === 1 ? best[0] : undefined;
}

function effectiveArray(observations: Observation[], field: string): unknown[] | undefined {
  if (
    !observations.length ||
    observations.some(
      (observation) =>
        typeof observation.source_priority !== "number" ||
        !Array.isArray(observation.fields[field]) ||
        isCorrection(observation),
    )
  ) return undefined;
  const topPriority = Math.max(...observations.map((observation) => observation.source_priority!));
  const values = new Set<unknown>();
  for (const observation of observations.filter((item) => item.source_priority === topPriority).sort(recency)) {
    for (const value of observation.fields[field] as unknown[]) values.add(value);
  }
  return [...values];
}

function earlierValue(
  field: string,
  current: unknown,
  winner: Observation,
  observations: Observation[],
  policy: MergePolicy | undefined,
  fieldDefinition: FieldDefinition | undefined,
): { found: boolean; value?: unknown } {
  const strategy = policy?.strategy ?? "last_write";
  const ordered = [...observations].sort(recency);
  const winnerTime = winner.observed_at;
  if (
    !winnerTime ||
    fieldDefinition?.converters ||
    (ordered.length > 2 && ordered.some((observation) => observation.source_priority === undefined)) ||
    ordered.some((observation, index) => index > 0 && observation.observed_at === ordered[index - 1]?.observed_at)
  ) return { found: false };
  const earlier = ordered.filter((observation) => (observation.observed_at ?? "") < winnerTime);
  if (!earlier.length) return { found: false };

  if (strategy === "merge_array") {
    const effective = effectiveArray(ordered, field);
    const previous = effectiveArray(earlier, field);
    if (
      effective && previous &&
      JSON.stringify(effective) === JSON.stringify(current) &&
      JSON.stringify(previous) !== JSON.stringify(current)
    ) return { found: true, value: previous };
    return { found: false };
  }
  if (strategy === "merge_array_by_key") return { found: false };
  if (JSON.stringify(winner.fields[field]) !== JSON.stringify(current)) return { found: false };

  let previous: Observation | undefined;
  const priorCandidates = candidates(earlier);
  if (strategy === "highest_priority") {
    previous = uniqueBest(priorCandidates, (observation) => observation.source_priority ?? Number.NaN);
  } else if (strategy === "most_specific") {
    previous = uniqueBest(priorCandidates, (observation) => observation.specificity_score ?? 0);
  } else if (strategy === "last_write") {
    previous = [...priorCandidates].sort(recency)[0];
  }
  if (
    !previous ||
    previous.fields[field] === null ||
    previous.fields[field] === undefined ||
    JSON.stringify(previous.fields[field]) === JSON.stringify(current)
  ) return { found: false };
  return { found: true, value: previous.fields[field] };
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
    const winner = ordered.find((observation) => contributorIds.includes(observation.id));
    if (!winner || !Object.prototype.hasOwnProperty.call(winner.fields ?? {}, field)) return [];
    const current = snapshot[field];
    const relevant = ordered.filter(
      (observation) =>
        Object.prototype.hasOwnProperty.call(observation.fields ?? {}, field) &&
        observation.fields[field] !== undefined,
    );
    const previous: { found: boolean; value?: unknown } = contributorIds.every((id) => relevant.some((observation) => observation.id === id))
      ? earlierValue(field, current, winner, relevant, mergePolicies[field], fieldDefinitions[field])
      : { found: false };
    return [{ field, current, previous: previous.value, hasPrevious: previous.found, observation: winner }];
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
        {rows.map(({ field, current, previous, hasPrevious, observation }) => (
          <div key={field} className="rounded-md border bg-muted/20 px-3 py-2">
            <h3 className="mb-1.5 text-sm font-medium">{snapshotFieldDisplayLabel(field, entityType)}</h3>
            <div className="grid gap-x-4 gap-y-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.3fr)]">
              <div><span className="text-xs text-muted-foreground">Current</span><FieldValue value={current} /></div>
              <div>{hasPrevious ? <><span className="text-xs text-muted-foreground">Earlier</span><FieldValue value={previous} /></> : <span className="text-xs text-muted-foreground">Earlier value cannot be verified from this record</span>}</div>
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
