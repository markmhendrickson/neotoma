import { Link } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FieldValue } from "@/components/shared/field_value";
import { snapshotFieldDisplayLabel } from "@/lib/snapshot_display";
import { formatDateTime } from "@/lib/utils";
import type { Observation } from "@/types/api";

type ChangedField = {
  field: string;
  current: unknown;
  previous: unknown;
  observation: Observation;
};

function changedFields(
  snapshot: Record<string, unknown>,
  provenance: Record<string, unknown>,
  observations: Observation[],
): ChangedField[] {
  const ordered = [...observations].sort((a, b) =>
    (b.observed_at ?? "").localeCompare(a.observed_at ?? "") || b.id.localeCompare(a.id),
  );
  return Object.keys(snapshot).sort().flatMap((field) => {
    const winnerId = provenance[field];
    if (typeof winnerId !== "string") return [];
    const winner = ordered.find((observation) => observation.id === winnerId);
    if (!winner || !Object.prototype.hasOwnProperty.call(winner.fields ?? {}, field)) return [];
    const current = snapshot[field];
    const winnerIndex = ordered.indexOf(winner);
    const previous = ordered.slice(winnerIndex + 1).find((observation) =>
      Object.prototype.hasOwnProperty.call(observation.fields ?? {}, field) &&
      JSON.stringify(observation.fields[field]) !== JSON.stringify(current),
    );
    if (!previous) return [];
    return [{ field, current, previous: previous.fields[field], observation: winner }];
  });
}

export function WhatChanged({ snapshot, provenance, observations, entityType }: {
  snapshot: Record<string, unknown>;
  provenance: Record<string, unknown>;
  observations: Observation[];
  entityType?: string;
}) {
  const rows = changedFields(snapshot, provenance, observations);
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
