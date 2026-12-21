export const DEFAULT_SCOPED_READ_LIFETIME_DAYS = 30;
export const MAX_SCOPED_READ_LIFETIME_DAYS = 90;

export interface ScopedReadScope {
  mode: "read_only_types";
  allowedEntityTypes: string[];
  expiresAt: string;
}

export class ScopedConnectionInvalidError extends Error {
  readonly code = "scoped_connection_invalid";

  constructor() {
    super("Scoped connection is invalid");
    this.name = "ScopedConnectionInvalidError";
  }
}

export interface ScopedColumns {
  access_mode: unknown;
  allowed_entity_types: unknown;
  grant_expires_at: unknown;
  token_digest: unknown;
  grant_id: unknown;
  access_token_expires_at?: unknown;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const ABSOLUTE_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/;
const CANONICAL_GRANT_ID = /^grant_[a-z0-9]+$/;

function expiryTime(value: unknown, maxLifetimeDays: number, now: Date): number {
  const parts = typeof value === "string" ? ABSOLUTE_INSTANT.exec(value) : null;
  if (
    typeof value !== "string" ||
    !parts ||
    !Number.isFinite(Date.parse(value)) ||
    !Number.isFinite(now.getTime()) ||
    !Number.isFinite(maxLifetimeDays) ||
    maxLifetimeDays <= 0 ||
    maxLifetimeDays > MAX_SCOPED_READ_LIFETIME_DAYS
  ) {
    throw new ScopedConnectionInvalidError();
  }
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > lastDay ||
    Number(parts[4]) > 23 ||
    Number(parts[5]) > 59 ||
    Number(parts[6]) > 59 ||
    (parts[7] !== "Z" && (Number(parts[8]) > 23 || Number(parts[9]) > 59))
  ) {
    throw new ScopedConnectionInvalidError();
  }
  const expiry = Date.parse(value);
  if (expiry <= now.getTime() || expiry - now.getTime() > maxLifetimeDays * DAY_MS) {
    throw new ScopedConnectionInvalidError();
  }
  return expiry;
}

export function parseScopedColumns(
  row: ScopedColumns,
  maxLifetimeDays: number,
  now: Date
): ScopedReadScope | null {
  const values = [
    row.access_mode,
    row.allowed_entity_types,
    row.grant_expires_at,
    row.token_digest,
    row.grant_id,
  ];
  if (values.every((value) => value === null)) return null;
  if (values.some((value) => value === null || value === undefined)) {
    throw new ScopedConnectionInvalidError();
  }
  if (row.access_mode !== "read_only_types" || typeof row.allowed_entity_types !== "string") {
    throw new ScopedConnectionInvalidError();
  }
  let types: unknown;
  try {
    types = JSON.parse(row.allowed_entity_types);
  } catch {
    throw new ScopedConnectionInvalidError();
  }
  if (
    !Array.isArray(types) ||
    types.length === 0 ||
    !types.every((type) => typeof type === "string" && type.length > 0) ||
    types.some((type, index) => index > 0 && types[index - 1] >= type) ||
    row.allowed_entity_types !== JSON.stringify(types) ||
    typeof row.token_digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(row.token_digest) ||
    typeof row.grant_id !== "string" ||
    !CANONICAL_GRANT_ID.test(row.grant_id)
  ) {
    throw new ScopedConnectionInvalidError();
  }
  expiryTime(row.grant_expires_at, maxLifetimeDays, now);
  if (row.grant_expires_at !== new Date(row.grant_expires_at as string).toISOString()) {
    throw new ScopedConnectionInvalidError();
  }
  if (row.access_token_expires_at !== row.grant_expires_at) {
    throw new ScopedConnectionInvalidError();
  }
  return {
    mode: "read_only_types",
    allowedEntityTypes: types,
    expiresAt: row.grant_expires_at as string,
  };
}

export function serializeScope(
  types: string[],
  expiresAt: string,
  maxLifetimeDays: number,
  isRegisteredEntityType: (type: string) => boolean,
  now: Date
): Pick<ScopedColumns, "access_mode" | "allowed_entity_types" | "grant_expires_at"> {
  if (
    !Array.isArray(types) ||
    types.length === 0 ||
    types.some((type) => typeof type !== "string" || !type || !isRegisteredEntityType(type))
  ) {
    throw new ScopedConnectionInvalidError();
  }
  const sorted = [...new Set(types)].sort();
  expiryTime(expiresAt, maxLifetimeDays, now);
  return {
    access_mode: "read_only_types",
    allowed_entity_types: JSON.stringify(sorted),
    grant_expires_at: new Date(expiresAt).toISOString(),
  };
}
