import { Link } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FieldValue } from "@/components/shared/field_value";
import { absoluteDateTime, humanizeKey } from "@/lib/humanize";
import type { EntitySchema, Observation } from "@/types/api";

export interface FieldChange {
  field: string;
  current: unknown;
  earlier: unknown;
  observedAt: string;
  sourceId: string | null;
}

function isCorrection(observation: Observation): boolean {
  return observation.source_priority === 1000 &&
    observation.specificity_score === 1 &&
    !observation.source_id && !observation.interpretation_id &&
    !observation.observation_source;
}

function scalar(value: unknown): boolean {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

function timestamp(value: string | undefined): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** A bounded, conservative comparison. Unknown ordering or missing history yields no claim. */
export function latestWriteChanges(
  snapshot: Record<string, unknown>,
  schema: EntitySchema,
  observations: Observation[],
): FieldChange[] {
  const fields = schema.schema_definition?.fields;
  if (!fields) return [];
  const changes: FieldChange[] = [];
  for (const [field, definition] of Object.entries(fields)) {
    const policy = schema.reducer_config?.merge_policies?.[field];
    if (policy != null &&
        (typeof policy !== "object" || policy === null ||
          ((policy as { strategy?: unknown }).strategy !== undefined &&
            (policy as { strategy?: unknown }).strategy !== "last_write"))) continue;
    if (definition.converters || !scalar(snapshot[field])) continue;
    const writes = observations.filter((item) =>
      Object.prototype.hasOwnProperty.call(item.fields ?? {}, field));
    if (writes.length < 2 || writes.some((item) =>
      timestamp(item.observed_at) === null || !scalar(item.fields[field]))) continue;
    // Equal observation times can conceal which write actually made a transition.
    const times = writes.map((item) => timestamp(item.observed_at)!);
    if (new Set(times).size !== times.length) continue;
    writes.sort((a, b) => timestamp(a.observed_at)! - timestamp(b.observed_at)!);
    let winner: Observation | null = null;
    let previous: unknown;
    let transition: FieldChange | null = null;
    for (const write of writes) {
      if (winner && isCorrection(winner) && !isCorrection(write)) continue;
      winner = write;
      const current = write.fields[field];
      if (previous !== undefined && !Object.is(previous, current)) {
        transition = {
          field, current, earlier: previous,
          observedAt: write.observed_at!, sourceId: write.source_id ?? null,
        };
      }
      previous = current;
    }
    const snapshotMatches = previous === null
      ? !Object.prototype.hasOwnProperty.call(snapshot, field) || snapshot[field] === null
      : Object.prototype.hasOwnProperty.call(snapshot, field) && Object.is(previous, snapshot[field]);
    if (transition && snapshotMatches) changes.push(transition);
  }
  return changes;
}

export function WhatChanged({ changes, entityId }: { changes: FieldChange[]; entityId: string }) {
  if (changes.length === 0) return null;
  return <Card>
    <CardHeader className="pb-2"><CardTitle className="text-base">What changed</CardTitle></CardHeader>
    <CardContent><dl className="space-y-3 text-sm">{changes.map((change) =>
      <div key={change.field} className="grid gap-1 border-t pt-2 first:border-0 first:pt-0 sm:grid-cols-[minmax(8rem,1fr)_2fr]">
        <dt className="font-medium">{humanizeKey(change.field)}</dt>
        <dd className="min-w-0 space-y-1">
          <div><span className="text-muted-foreground">Current: </span><FieldValue value={change.current} /></div>
          <div><span className="text-muted-foreground">Earlier: </span><FieldValue value={change.earlier} /></div>
          <div className="text-xs text-muted-foreground">
            Changed {absoluteDateTime(change.observedAt)} · {change.sourceId
              ? <Link className="underline" to={`/sources/${encodeURIComponent(change.sourceId)}`}>View source</Link>
              : <Link className="underline" to={`/entities/${encodeURIComponent(entityId)}/history?layer=observations`}>View write</Link>}
          </div>
        </dd>
      </div>)}</dl></CardContent>
  </Card>;
}
