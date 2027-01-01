import { createHash, timingSafeEqual } from "node:crypto";

export const DEFAULT_SCOPED_READ_LIFETIME_DAYS = 30;
export const MAX_SCOPED_READ_LIFETIME_DAYS = 90;

export interface ScopedReadScope {
  mode: "read_only_types";
  allowedEntityTypes: string[];
  expiresAt: string;
}

export class ScopedGrantRequestError extends Error {
  constructor(message = "Invalid scoped grant request") {
    super(message);
    this.name = "ScopedGrantRequestError";
  }
}

/** No ordinary connection with this id belongs to the caller. Unknown and foreign ids look alike. */
export class OrdinaryConnectionNotFoundError extends Error {
  constructor() {
    super("Connection not found");
    this.name = "OrdinaryConnectionNotFoundError";
  }
}

export class ScopedGrantNotFoundError extends Error {
  constructor() {
    super("Scoped grant not found");
    this.name = "ScopedGrantNotFoundError";
  }
}

export class ScopedGrantAlreadyRevokedError extends Error {
  constructor() {
    super("Scoped grant is already revoked");
    this.name = "ScopedGrantAlreadyRevokedError";
  }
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

/** True when the value has the canonical shape of an issued scoped read grant identifier. */
export function isCanonicalGrantId(value: unknown): value is string {
  return typeof value === "string" && CANONICAL_GRANT_ID.test(value);
}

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

/**
 * The single validity decision for a stored scoped row that is in use: not revoked, owned, and a
 * complete valid scope within the absolute lifetime cap. Authentication and the grant status lookup both
 * call this, so status can never report `active` for a grant authentication refuses.
 */
export function parseUsableScopedRow(
  row: ScopedColumns & { user_id?: unknown; revoked_at?: unknown },
  now: Date
): ScopedReadScope {
  if (row.revoked_at !== null && row.revoked_at !== undefined) {
    throw new ScopedConnectionInvalidError();
  }
  if (typeof row.user_id !== "string" || row.user_id.length === 0) {
    throw new ScopedConnectionInvalidError();
  }
  const scope = parseScopedColumns(row, MAX_SCOPED_READ_LIFETIME_DAYS, now);
  if (!scope) throw new ScopedConnectionInvalidError();
  return scope;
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

const SCOPED_COLUMN_KEYS = [
  "access_mode",
  "allowed_entity_types",
  "grant_expires_at",
  "token_digest",
  "grant_id",
] as const;

/**
 * A connection row is ordinary only when every scoped column is absent. Any
 * row carrying a scoped value, valid or partial, belongs to the scoped lookup
 * domain and must never authenticate through an ordinary lookup (connection
 * id, access token, refresh token).
 */
export function isOrdinaryConnectionRow(row: Partial<Record<string, unknown>>): boolean {
  return SCOPED_COLUMN_KEYS.every((key) => row[key] === null || row[key] === undefined);
}

/** SHA-256 hex digest of a presented scoped credential. */
export function scopedTokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Constant-time comparison of two hex digests. */
export function digestsMatch(presented: string, stored: unknown): boolean {
  if (typeof stored !== "string" || !/^[a-f0-9]{64}$/.test(stored)) return false;
  if (!/^[a-f0-9]{64}$/.test(presented)) return false;
  return timingSafeEqual(Buffer.from(presented, "hex"), Buffer.from(stored, "hex"));
}

/**
 * Server-side principal for a scoped read connection, resolved on every
 * request. `revoked` is always false on a resolved principal: a revoked row
 * fails authentication instead of producing one.
 */
export interface ScopedReadPrincipal extends ScopedReadScope {
  graphOwner: string;
  grantId: string;
  revoked: false;
  /**
   * Issuance-time safe-field set per allowed type (`scoped_safe_fields`).
   * Fields default to unsafe: a type with no set, or a principal with none,
   * exposes no stored field values to scoped reads.
   */
  scopedSafeFields?: Readonly<Record<string, readonly string[]>>;
}
