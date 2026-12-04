// src/aipay-config.ts — console-managed AIPAY credentials (Batch 4, P0).
//
// Architecture — entry-point env injection: every AIPAY credential lives in
// ONE `admin_settings` row (`key = 'aipay.credentials'`), AES-256-GCM
// encrypted under a key derived from EMAIL_ENC_KEY, and is injected into the
// Worker env at the two entry points (default.fetch and the two scheduled
// branches). The ~60 existing `env.AIPAY_*` read sites are untouched.
//
// Resolution: a console-saved value (D1) WINS, the deployment secret
// (wrangler secret / env) is the fallback; clearing the row falls back
// automatically on the next injection.
//
// Fail-closed:
//   - without EMAIL_ENC_KEY nothing stored in D1 is ever used (the read
//     reports the row as unusable and the write paths refuse with the
//     reason) — decryption would be pointless or, worse, silent garbage;
//   - a damaged ciphertext (bad GCM tag / malformed JSON) reads as "no
//     saved value" with a console warning — never a 500;
//   - any read error falls back to env (warn + `blocked`), never a throw.
//
// The write path is the console's standing redline: origin + canWrite are
// gated by the caller (src/admin.ts), then request-id claim + the write-only
// view `admin_setting_save` (its INSTEAD OF INSERT trigger writes the audit
// row and the value in one statement) in ONE `db.batch`, then a read-back
// verification, then the 303 notice. The trigger forces the ciphertext into
// the audit's `after_json` (the value is the only thing the view stores) —
// it is ciphertext, never plaintext; the field-name list travels with it, so
// the audit records WHAT was saved and WHEN, never the value itself.
//
// Verification is fail-closed and non-optional: every API Key the form
// fills is pulled through getAipayMerchantProfile BEFORE anything is
// written; one failure aborts the whole save with no write and no claim.
// The key travels in the Authorization header only — never in a URL, never
// in an error message.

import { getAipayMerchantProfile, safeBase } from './aipay.ts';
import { requestReserved, reserveRequestStatement } from './admin-audit.ts';
import type { Db, SqlParam } from './db.ts';

// ---------------------------------------------------------------------------
// The row and its field vocabulary
// ---------------------------------------------------------------------------

/** The single `admin_settings` key holding every console-saved credential. */
export const AIPAY_CREDENTIALS_SETTING = 'aipay.credentials';

/** Canonical field order — stable storage, stable audit rendering. */
export const AIPAY_CREDENTIAL_FIELDS = [
  'apiKey',
  'charityKey',
  'promoKey',
  'webhookSecret',
  'charityWebhookSecret',
  'promoWebhookSecret',
  'baseUrl',
] as const;
export type AipayCredentialField = (typeof AIPAY_CREDENTIAL_FIELDS)[number];
export type AipayCredentials = Partial<Record<AipayCredentialField, string>>;

/** The env binding each credential field overrides. */
export type AipayEnvKey =
  | 'AIPAY_API_KEY'
  | 'AIPAY_CHARITY_API_KEY'
  | 'AIPAY_PROMO_API_KEY'
  | 'AIPAY_WEBHOOK_SECRET'
  | 'AIPAY_CHARITY_WEBHOOK_SECRET'
  | 'AIPAY_PROMO_WEBHOOK_SECRET'
  | 'AIPAY_BASE_URL';

export interface AipayFieldMeta {
  field: AipayCredentialField;
  /** The form input name of the field. */
  name: string;
  /** The Chinese label shown to the operator. */
  label: string;
  envKey: AipayEnvKey;
  /** Where to obtain the value, and what it is for — never a value. */
  hint: string;
}

/** The seven fields, in canonical order: the single source for the form,
 * the presence table and the write parser. */
export const AIPAY_FIELD_META: readonly AipayFieldMeta[] = [
  {
    field: 'apiKey', name: 'api_key', label: '主商户 API Key', envKey: 'AIPAY_API_KEY',
    hint: 'AIPAY 商户后台 → API Keys；Pro 订阅、广告下单与每日对账都用它。AIPAY 侧无需商户 ID：商户档案（店名、收款地址）由 Key 自动带出。',
  },
  {
    field: 'charityKey', name: 'charity_api_key', label: '公益商户 API Key', envKey: 'AIPAY_CHARITY_API_KEY',
    hint: 'AIPAY 商户后台 → API Keys（公益商户）；火把 Torch Boost 订单收款。',
  },
  {
    field: 'promoKey', name: 'promo_api_key', label: '推广商户 API Key', envKey: 'AIPAY_PROMO_API_KEY',
    hint: 'AIPAY 商户后台 → API Keys（推广商户）；站长推广订单收款。',
  },
  {
    field: 'webhookSecret', name: 'webhook_secret', label: '主商户 Webhook 密钥', envKey: 'AIPAY_WEBHOOK_SECRET',
    hint: 'AIPAY 商户后台 → Webhook 密钥（主商户）。必须与 AIPAY 侧完全一致，否则回调验签失败、付款不会自动确认；漏单由每日对账（AIPAY_RECONCILE_ENABLED）兜底补发。',
  },
  {
    field: 'charityWebhookSecret', name: 'charity_webhook_secret', label: '公益商户 Webhook 密钥', envKey: 'AIPAY_CHARITY_WEBHOOK_SECRET',
    hint: 'AIPAY 商户后台 → Webhook 密钥（公益商户）。不一致的后果同上（验签失败 → 对账兜底）。',
  },
  {
    field: 'promoWebhookSecret', name: 'promo_webhook_secret', label: '推广商户 Webhook 密钥', envKey: 'AIPAY_PROMO_WEBHOOK_SECRET',
    hint: 'AIPAY 商户后台 → Webhook 密钥（推广商户）。不一致的后果同上（验签失败 → 对账兜底）。',
  },
  {
    field: 'baseUrl', name: 'base_url', label: 'AIPAY 基址', envKey: 'AIPAY_BASE_URL',
    hint: 'AIPAY API 基址；白名单只允许 https://api.aipay.im（防止 API Key 被发往其他主机），留空即用默认值。',
  },
];

const FIELD_LABEL = new Map<AipayCredentialField, string>(AIPAY_FIELD_META.map(meta => [meta.field, meta.label]));
const KNOWN_FIELDS = new Set<string>(AIPAY_CREDENTIAL_FIELDS);

/** The bindings a credential can override (all optional). */
export interface AipayCredentialEnv {
  AIPAY_API_KEY?: string;
  AIPAY_CHARITY_API_KEY?: string;
  AIPAY_PROMO_API_KEY?: string;
  AIPAY_WEBHOOK_SECRET?: string;
  AIPAY_CHARITY_WEBHOOK_SECRET?: string;
  AIPAY_PROMO_WEBHOOK_SECRET?: string;
  AIPAY_BASE_URL?: string;
}

/** Everything the credential subsystem reads from the env. */
export interface AipayConfigEnv extends AipayCredentialEnv {
  EMAIL_ENC_KEY?: string;
}

// ---------------------------------------------------------------------------
// Crypto — AES-256-GCM, key derived from EMAIL_ENC_KEY
// ---------------------------------------------------------------------------

const TEXT = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const IV_BYTES = 12;
/** HKDF-free, deliberately simple: sha256 of a versioned label + the secret.
 * The label makes the derivation domain-separated from email.ts (which uses
 * its own HKDF infos), so rotating either secret can never collide. */
const KEY_DERIVE_LABEL = 'aipay-credentials-v1:';
/** Isolate-local cache of the decrypted row: one D1 read per minute per
 * isolate instead of one per request. */
const CACHE_TTL_MS = 60_000;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

async function deriveCredentialKey(encKey: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', TEXT.encode(KEY_DERIVE_LABEL + encKey));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** base64(iv || ciphertext) — the IV rides with the ciphertext (not secret). */
async function encryptCredentials(fields: AipayCredentials, encKey: string): Promise<string> {
  const key = await deriveCredentialKey(encKey);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, TEXT.encode(JSON.stringify(fields))),
  );
  const combined = new Uint8Array(IV_BYTES + ciphertext.length);
  combined.set(iv, 0);
  combined.set(ciphertext, IV_BYTES);
  return bytesToBase64(combined);
}

/** Throws on a bad tag, a short blob or a malformed payload — the caller
 * maps every failure to `decrypt_failed` (never a 500). */
async function decryptCredentials(encB64: string, encKey: string): Promise<AipayCredentials> {
  const key = await deriveCredentialKey(encKey);
  const combined = base64ToBytes(encB64);
  if (combined.length <= IV_BYTES) throw new Error('cipher text is too short');
  const iv = combined.subarray(0, IV_BYTES);
  const ciphertext = combined.subarray(IV_BYTES);
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  const parsed: unknown = JSON.parse(TEXT_DECODER.decode(plaintext));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('payload is not an object');
  const source = parsed as Record<string, unknown>;
  const out: AipayCredentials = {};
  for (const field of AIPAY_CREDENTIAL_FIELDS) {
    const value = source[field];
    if (typeof value === 'string' && value.trim()) out[field] = value;
  }
  if (Object.keys(out).length === 0) throw new Error('payload has no known fields');
  return out;
}

// ---------------------------------------------------------------------------
// Reading — the row, its cache, and the fail-closed states
// ---------------------------------------------------------------------------

export type AipayCredentialsStatus =
  /** The row decrypted: the console-saved fields (D1 wins at injection). */
  | { state: 'saved'; fields: AipayCredentials }
  /** No row, or a row that saves nothing usable. */
  | { state: 'empty' }
  /** The row cannot be used; the reason is surfaced to the operator. */
  | { state: 'blocked'; reason: 'enc_key_missing' | 'decrypt_failed' | 'read_failed' };

interface CacheEntry {
  encKey: string;
  expiresAt: number;
  status: AipayCredentialsStatus;
}

let cache: CacheEntry | null = null;
/** Invalidation generation (P2-1): a read that STARTED before an
 * invalidation must not write its (already stale) result back into the
 * cache — see readAipayCredentials. Cross-isolate propagation window ≈ the
 * 60 s TTL; a clear here is configuration management, not urgent revocation
 * (urgent revocation = rotate the key on the AIPAY side), so no
 * cross-isolate invalidation mechanism exists — deliberately. */
let cacheGeneration = 0;
/** One console warning per reason per isolate — a broken row must be visible
 * in the logs without flooding them on every request. */
const warned = new Set<string>();

/** Drop the isolate-local cache (after a write, and between tests). */
export function invalidateAipayConfigCache(): void {
  cacheGeneration += 1;
  cache = null;
  warned.clear();
}

function warnOnce(reason: string, message: string): void {
  if (warned.has(reason)) return;
  warned.add(reason);
  console.warn(message);
}

/** Full decrypt path over one stored `value_json`: never throws; every
 * failure maps to a fail-closed status with a console warning. */
async function parseStoredAsync(valueJson: unknown, encKey: string): Promise<AipayCredentialsStatus> {
  if (valueJson === undefined || valueJson === null) return { state: 'empty' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(valueJson));
  } catch {
    warnOnce('decrypt_failed', 'aipay credentials: stored value is not JSON — treated as unset, falling back to deployment secrets');
    return { state: 'blocked', reason: 'decrypt_failed' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warnOnce('decrypt_failed', 'aipay credentials: stored value has an unexpected shape — treated as unset, falling back to deployment secrets');
    return { state: 'blocked', reason: 'decrypt_failed' };
  }
  const stored = parsed as { fields?: unknown; enc?: unknown };
  // The clear marker is judged on the RAW row shape only: {"fields":[]} with
  // no enc key at all — exactly what clearAipayCredentials writes. A row the
  // KNOWN_FIELDS filter empties ({"fields":["unknown"]}) or one whose enc is
  // present but unusable ({"fields":[],"enc":123}) contradicts itself and
  // reads as UNREADABLE (P1-a), never as "empty": a partial save over
  // "empty" would overwrite the row and discard a surviving ciphertext.
  if (Array.isArray(stored.fields) && stored.fields.length === 0 && !('enc' in stored)) {
    return { state: 'empty' };
  }
  const catalog = Array.isArray(stored.fields)
    ? stored.fields.filter((name): name is AipayCredentialField =>
      typeof name === 'string' && KNOWN_FIELDS.has(name))
    : null;
  const enc = typeof stored.enc === 'string' && stored.enc !== '' ? stored.enc : null;
  if (enc === null) {
    // Not the clear marker and no usable ciphertext: an enc of the wrong
    // type, a catalog naming fields with no ciphertext, or no catalog at
    // all — all read as unreadable (P1-a), never as "empty".
    warnOnce('decrypt_failed', catalog === null
      ? 'aipay credentials: stored value has an unexpected shape — treated as unset, falling back to deployment secrets'
      : 'aipay credentials: ciphertext missing — treated as unset, falling back to deployment secrets');
    return { state: 'blocked', reason: 'decrypt_failed' };
  }
  // Ciphertext present: the field catalog must exist and name something. A
  // row whose catalog was lost (or emptied) while the ciphertext survived
  // reads as UNREADABLE, never as empty (P1-a) — a partial save over "empty"
  // would overwrite the row with a single field and drop the ciphertext of
  // every other credential it still held.
  if (catalog === null || catalog.length === 0) {
    warnOnce('decrypt_failed', 'aipay credentials: field catalog missing or empty while ciphertext is present — treated as unset, falling back to deployment secrets');
    return { state: 'blocked', reason: 'decrypt_failed' };
  }
  try {
    const fields = await decryptCredentials(enc, encKey);
    return { state: 'saved', fields };
  } catch {
    warnOnce('decrypt_failed', 'aipay credentials: decryption failed (bad tag or damaged ciphertext) — treated as unset, falling back to deployment secrets');
    return { state: 'blocked', reason: 'decrypt_failed' };
  }
}

export interface AipayReadOptions {
  /** Skip the cache lookup (still refreshes it). The write path reads fresh
   * so a save can never merge against a stale sibling-isolate value. */
  fresh?: boolean;
}

/**
 * The console-saved credentials. Fail-closed by design: a missing
 * EMAIL_ENC_KEY, a damaged ciphertext or a failed read all come back as
 * `blocked` with a console warning — the caller falls back to env and no
 * request ever fails because of this row.
 */
export async function readAipayCredentials(
  db: Db,
  env: AipayConfigEnv,
  options: AipayReadOptions = {},
): Promise<AipayCredentialsStatus> {
  const encKey = env.EMAIL_ENC_KEY?.trim();
  if (!encKey) {
    warnOnce('enc_key_missing', 'aipay credentials: EMAIL_ENC_KEY is not configured — console-saved credentials are ignored (fail-closed), using deployment secrets only');
    return { state: 'blocked', reason: 'enc_key_missing' };
  }
  if (!options.fresh && cache && cache.encKey === encKey && Date.now() < cache.expiresAt) {
    return cache.status;
  }
  // Capture the generation BEFORE the read: an invalidation landing while
  // this read is in flight must discard its result (P2-1).
  const gen = cacheGeneration;
  let valueJson: unknown;
  try {
    const row = await db
      .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
      .get<{ value_json: unknown }>(AIPAY_CREDENTIALS_SETTING);
    valueJson = row?.value_json;
  } catch {
    // Fixed text only (P1-3): an exception message can carry row data or
    // D1 internals into the logs.
    warnOnce('read_failed', 'aipay credentials: settings read failed — using deployment secrets only');
    return { state: 'blocked', reason: 'read_failed' };
  }
  const status = await parseStoredAsync(valueJson, encKey);
  if (gen === cacheGeneration) {
    cache = { encKey, expiresAt: Date.now() + CACHE_TTL_MS, status };
  }
  return status;
}

/**
 * The saved FIELD NAMES only — no decryption, no EMAIL_ENC_KEY needed.
 * Presence is what the config pages render; the values never leave the row.
 */
export async function readAipayCredentialFields(db: Db): Promise<AipayCredentialField[]> {
  try {
    const row = await db
      .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
      .get<{ value_json: unknown }>(AIPAY_CREDENTIALS_SETTING);
    if (!row) return [];
    const parsed: unknown = JSON.parse(String(row.value_json));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const fields = (parsed as { fields?: unknown }).fields;
    if (!Array.isArray(fields)) return [];
    return fields.filter((name): name is AipayCredentialField =>
      typeof name === 'string' && KNOWN_FIELDS.has(name));
  } catch {
    // Fixed text only (P1-3): no exception content in the logs.
    console.warn('aipay credentials: field list unreadable');
    return [];
  }
}

/** Marks the pre-injection env carried by every object `withAipayConfig`
 * returns: the console pages must report the DEPLOYMENT bindings' presence,
 * never the D1-injected values this request runs with (P1-c). Non-enumerable
 * so `{...env}` spreads never copy it — each enhanced object re-attaches the
 * ORIGINAL env explicitly. */
const DEPLOYMENT_ENV = Symbol('afr.deploymentEnv');

/** The original (pre-injection) env: the deployment object when `env` is an
 * enhanced one from a chained `withAipayConfig`, `env` itself otherwise. */
export function deploymentEnvOf<E extends object>(env: E): E {
  const original = (env as Record<symbol, unknown>)[DEPLOYMENT_ENV];
  return original !== undefined && original !== null ? (original as E) : env;
}

/** Overlay one parsed credential snapshot onto the DEPLOYMENT bindings —
 * no database read; the caller owns the snapshot. The base is always the
 * deployment truth, so a chained call's absent fields fall back to the
 * deployment value, never to a stale injected one. */
export function aipayEnvFrom<E extends AipayConfigEnv>(deployment: E, status: AipayCredentialsStatus): E {
  if (status.state !== 'saved') return deployment;
  const fields = status.fields;
  const enhanced = {
    ...deployment,
    AIPAY_API_KEY: fields.apiKey ?? deployment.AIPAY_API_KEY,
    AIPAY_CHARITY_API_KEY: fields.charityKey ?? deployment.AIPAY_CHARITY_API_KEY,
    AIPAY_PROMO_API_KEY: fields.promoKey ?? deployment.AIPAY_PROMO_API_KEY,
    AIPAY_WEBHOOK_SECRET: fields.webhookSecret ?? deployment.AIPAY_WEBHOOK_SECRET,
    AIPAY_CHARITY_WEBHOOK_SECRET: fields.charityWebhookSecret ?? deployment.AIPAY_CHARITY_WEBHOOK_SECRET,
    AIPAY_PROMO_WEBHOOK_SECRET: fields.promoWebhookSecret ?? deployment.AIPAY_PROMO_WEBHOOK_SECRET,
    AIPAY_BASE_URL: fields.baseUrl ?? deployment.AIPAY_BASE_URL,
  } as E;
  // Spread copies enumerable own props only, so the marker is attached to
  // the new object explicitly: the config pages read the deployment
  // bindings through it, never the injected D1 values (P1-c).
  Object.defineProperty(enhanced, DEPLOYMENT_ENV, { value: deploymentEnvOf(deployment), enumerable: false });
  return enhanced;
}

/**
 * The env the rest of the Worker runs with: D1 first, deployment secret as
 * the fallback. Never throws — this sits in the hot path of every fetch.
 * On a blocked/empty snapshot (or a failed read) the DEPLOYMENT env is
 * returned, never the incoming `env`: a chained call must not keep stale
 * injected values when the row has since gone bad (P1 verify/1 fix).
 */
export async function withAipayConfig<E extends AipayConfigEnv>(db: Db, env: E): Promise<E> {
  // Resolve the deployment truth BEFORE building the enhanced object — a
  // chained call must keep resolving to the ORIGINAL env (P1-c).
  const deployment = deploymentEnvOf(env);
  try {
    return aipayEnvFrom(deployment, await readAipayCredentials(db, env));
  } catch {
    // Belt and braces: injection must never fail a request. Fixed text only
    // (P1-3): the error itself may carry row data. Return the deployment
    // truth, not `env` — a chained stale key must not survive a failed read.
    console.warn('aipay credentials: injection failed — using deployment secrets only');
    return deployment;
  }
}

// ---------------------------------------------------------------------------
// Writing — verification first, then claim + view insert in one batch
// ---------------------------------------------------------------------------

export interface AipayWriteOutcome {
  result: 'applied' | 'replayed' | 'conflict';
  /** The credential fields that changed (save) or were removed (clear). */
  changed: string[];
  /** A short Chinese reason, set when the result is `conflict`. */
  error?: string;
}

function conflict(error: string): AipayWriteOutcome {
  return { result: 'conflict', changed: [], error };
}

function isReplayViolation(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  return /UNIQUE constraint failed|append-only/i.test(message);
}

/** The optimistic-lock token (P0): the whole stored `value_json`, `null`
 * when no row exists — SQLite's `IS` compares those NULLs correctly. */
async function readSettingsVersion(db: Db): Promise<string | null> {
  const row = await db
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get<{ value_json: unknown }>(AIPAY_CREDENTIALS_SETTING);
  const raw = row?.value_json ?? null;
  return raw === null || raw === undefined ? null : String(raw);
}

/** Returned when a concurrent clear/rotation invalidated this save's merge
 * base — decided by re-reading state, never by matching error messages. */
const CONCURRENT_CHANGE = '配置刚被其他操作修改，请刷新页面后重试。';

/** One credential as the form sends it: empty means "do not modify". */
function validateField(field: AipayCredentialField, raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const label = FIELD_LABEL.get(field) ?? field;
  const value = raw.trim();
  if (field === 'baseUrl') {
    if (value.length > 200) return { ok: false, error: `${label}最长 200 字符。` };
    try {
      // The same allowlist aipay.ts enforces at call time: storing anything
      // else would break every AIPAY request (and could ship keys elsewhere).
      return { ok: true, value: safeBase(value) };
    } catch {
      return { ok: false, error: `${label}不合法：只允许 https://api.aipay.im（密钥外送白名单）。` };
    }
  }
  if (value.length > 512) return { ok: false, error: `${label}最长 512 字符。` };
  if (/\s/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) {
    return { ok: false, error: `${label}不能包含空白或控制字符。` };
  }
  return { ok: true, value };
}

/** `null` when the answer did not arrive in time (same bound as admin-aipay). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    promise,
    new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), ms);
      (timer as unknown as { unref?: () => void }).unref?.();
    }),
  ]);
}

const PROFILE_TIMEOUT_MS = 8000;
const KEY_SLOTS: { field: 'apiKey' | 'charityKey' | 'promoKey'; label: string }[] = [
  { field: 'apiKey', label: '主商户' },
  { field: 'charityKey', label: '公益商户' },
  { field: 'promoKey', label: '推广商户' },
];

/**
 * Pull the merchant profile of every API Key the form FILLED (new values
 * only — an unchanged key keeps its last verification). All filled keys are
 * checked in parallel inside one overall bound; the first failure aborts the
 * save before anything is written. Returns a Chinese reason or null.
 */
async function verifyFilledKeys(
  effective: AipayConfigEnv,
  filled: AipayCredentials,
  baseUrl: string | undefined,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const results = await Promise.all(KEY_SLOTS.map(async (slot) => {
    const candidate = filled[slot.field];
    if (!candidate) return null;
    const profile = await withTimeout(getAipayMerchantProfile({
      ...effective,
      AIPAY_API_KEY: candidate,
      AIPAY_BASE_URL: baseUrl ?? effective.AIPAY_BASE_URL,
    }, fetchImpl), PROFILE_TIMEOUT_MS);
    return profile
      ? null
      : `「${slot.label}」API Key 校验失败：AIPAY 拒绝了该密钥或服务不可达，未保存任何值。`;
  }));
  return results.find(message => message !== null) ?? null;
}

/** Read the row back and compare every field — the write's own receipt. */
async function readBackMatches(db: Db, encKey: string, expected: AipayCredentials | null): Promise<boolean> {
  try {
    const row = await db
      .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
      .get<{ value_json: unknown }>(AIPAY_CREDENTIALS_SETTING);
    const status = await parseStoredAsync(row?.value_json, encKey);
    if (expected === null) return status.state === 'empty';
    if (status.state !== 'saved') return false;
    for (const field of AIPAY_CREDENTIAL_FIELDS) {
      if ((status.fields[field] ?? null) !== (expected[field] ?? null)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface AipaySaveInput {
  requestId: string;
  subject: string;
  env: AipayConfigEnv;
  /** The parsed admin form: `api_key`, `charity_api_key`, `promo_api_key`,
   * `webhook_secret`, `charity_webhook_secret`, `promo_webhook_secret`,
   * `base_url`. Empty / missing = do not modify that field. */
  form: { get(name: string): string | null };
  fetchImpl?: typeof fetch;
}

/**
 * Save the credentials the form FILLED.
 *
 * Order is the redline: validate → merge (blank keeps the stored value) →
 * verify every newly filled API Key against AIPAY (nothing written on
 * failure) → claim the request id + write through the audited view in one
 * version-guarded batch (a concurrent clear/rotation rolls the whole batch
 * back, claim included → conflict) → read back → invalidate the isolate
 * cache. Audit carries field names and ciphertext only; no value is ever
 * echoed, logged or rendered.
 */
export async function saveAipayCredentials(db: Db, input: AipaySaveInput): Promise<AipayWriteOutcome> {
  const requestId = input.requestId.trim();
  const subject = input.subject.trim();
  if (!requestId || !subject) return conflict('缺少请求标识或操作人。');

  const encKey = input.env.EMAIL_ENC_KEY?.trim();
  if (!encKey) {
    return conflict('EMAIL_ENC_KEY 未配置：后台保存被拒绝（fail-closed）。请先配置部署机密 EMAIL_ENC_KEY 再保存。');
  }

  const filled: AipayCredentials = {};
  for (const meta of AIPAY_FIELD_META) {
    const raw = input.form.get(meta.name);
    if (raw === null) continue;
    if (!raw.trim()) continue; // blank = do not modify
    const checked = validateField(meta.field, raw);
    if (!checked.ok) return conflict(checked.error);
    filled[meta.field] = checked.value;
  }
  if (Object.keys(filled).length === 0) {
    return conflict('没有可保存的字段：所有输入都留空（留空 = 不修改），请至少填写一项。');
  }

  // Fresh read (P0/P1-1): a save must never merge against a stale isolate
  // cache. ONE read yields both the merge base and the optimistic-lock
  // version, so the guard below describes exactly the row this save merges
  // from; a read failure returns before anything is parsed.
  let originalVersion: string | null = null;
  let stored: AipayCredentialsStatus = { state: 'empty' };
  try {
    const row = await db
      .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
      .get<{ value_json: unknown }>(AIPAY_CREDENTIALS_SETTING);
    const raw = row?.value_json ?? null;
    originalVersion = raw === null || raw === undefined ? null : String(raw);
    stored = await parseStoredAsync(originalVersion, encKey);
  } catch {
    warnOnce('read_failed', 'aipay credentials: settings read failed — using deployment secrets only');
    return conflict('设置表暂时读取失败，请稍后重试。');
  }
  if (stored.state === 'blocked') {
    // parseStoredAsync only ever reports decrypt_failed here (no encryption
    // key is impossible — checked above; a failed read returned already).
    // The row exists but cannot be read: saving over it would silently
    // discard whatever those fields held — the recovery path is an explicit
    // clear, then a fresh save (P1-1). A row that is not even valid JSON
    // cannot be cleared through the view either (the admin_setting_save
    // trigger json_extract()s the OLD value and aborts the batch), so it
    // gets the honest operations path instead of a "clear first" that
    // cannot work (P1-b) — fixed text, never the row's content.
    try {
      JSON.parse(originalVersion ?? 'null');
    } catch {
      return conflict('后台存储已损坏（该行不是有效的 JSON），无法通过界面恢复——需要运维在 D1 控制台修正或删除 aipay.credentials 行后重试。');
    }
    return conflict('后台保存的凭证无法解密（加密密钥可能已更换），请先执行清除再重新保存。');
  }
  const current: AipayCredentials = stored.state === 'saved' ? stored.fields : {};

  const merged: AipayCredentials = {};
  for (const field of AIPAY_CREDENTIAL_FIELDS) {
    const value = filled[field] ?? current[field];
    if (value !== undefined) merged[field] = value;
  }

  // Verification BEFORE the claim: a failed check must leave no trace.
  // P2: build the verification env from THIS save's own pre-read snapshot
  // (`stored`), never through withAipayConfig's 60 s cache — another
  // isolate's clear can leave the cache holding a base URL the row no
  // longer has, and a save written against it would fall back at runtime to
  // an off-allowlist deployment base. The pre-read is already the merge
  // base, so this stays one read; merged.baseUrl (filled ?? stored) wins
  // over the deployment fallback exactly as post-save runtime does.
  const effective = aipayEnvFrom(deploymentEnvOf(input.env), stored);
  const failure = await verifyFilledKeys(effective, filled, merged.baseUrl, input.fetchImpl ?? fetch);
  if (failure) return conflict(failure);

  if (await requestReserved(db, requestId)) return { result: 'replayed', changed: [] };

  const changed = AIPAY_CREDENTIAL_FIELDS.filter(field =>
    (merged[field] ?? null) !== (current[field] ?? null));

  // ONE batch shape for both branches (P0): the request-id claim, then the
  // optimistic-lock guard as its OWN statement. A no-change save used to be
  // claim-only with its version re-read OUTSIDE the batch: a clear landing
  // between that re-read and the batch made it report "applied" over a row
  // that was already cleared. The guard makes the stale version fall through
  // to json_extract on invalid JSON → the statement throws → the WHOLE batch
  // (the request-id claim included) rolls back atomically. `IS` compares the
  // NULL version (no row) correctly; every field of this save shares the ONE
  // pre-read version.
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'settings.update', subject }),
    {
      sql: `SELECT CASE WHEN (SELECT value_json FROM admin_settings WHERE key = ?) IS ?
            THEN 1 ELSE json_extract('not-json', '$.version-guard') END`,
      params: [AIPAY_CREDENTIALS_SETTING, originalVersion],
    },
  ];
  if (changed.length > 0) {
    const ordered: AipayCredentials = {};
    for (const field of AIPAY_CREDENTIAL_FIELDS) {
      if (merged[field] !== undefined) ordered[field] = merged[field];
    }
    const enc = await encryptCredentials(ordered, encKey);
    writes.push({
      sql: `INSERT INTO admin_setting_save (request_id, subject, key, value_json, fingerprint)
            VALUES (?, ?, ?, ?, NULL)`,
      params: [requestId, subject, AIPAY_CREDENTIALS_SETTING, JSON.stringify({ fields: Object.keys(ordered), enc })],
    });
  }

  try {
    await db.batch(writes);
  } catch (error) {
    if (isReplayViolation(error) && (await requestReserved(db, requestId))) {
      return { result: 'replayed', changed: [] };
    }
    // Version-guard rollback (claim included, P0): decide by STATE, never
    // by the error message — the row moved under this save → conflict;
    // anything else keeps the original failure.
    if (!(await requestReserved(db, requestId))) {
      let latest: string | null | undefined;
      try {
        latest = await readSettingsVersion(db);
      } catch {
        latest = undefined; // cannot compare → rethrow below
      }
      if (latest !== undefined && latest !== originalVersion) return conflict(CONCURRENT_CHANGE);
    }
    throw error;
  }
  invalidateAipayConfigCache();

  if (changed.length > 0 && !(await readBackMatches(db, encKey, merged))) {
    return conflict('保存已提交，但读回校验未通过：请刷新配置页核对字段，必要时重新保存。');
  }
  return { result: 'applied', changed };
}

/**
 * Drop the console-saved row (write `{"fields":[]}` through the view) so
 * every binding falls back to the deployment secrets. Same redlines as the
 * save: its own request id, its own audit row, read-back verified.
 *
 * This is configuration management, not urgent revocation: an isolate that
 * already read the row keeps serving it for up to ~60 s (the cache TTL) —
 * to take a key out of circulation immediately, rotate it on the AIPAY side.
 */
export async function clearAipayCredentials(db: Db, input: {
  requestId: string;
  subject: string;
  env: AipayConfigEnv;
}): Promise<AipayWriteOutcome> {
  const requestId = input.requestId.trim();
  const subject = input.subject.trim();
  if (!requestId || !subject) return conflict('缺少请求标识或操作人。');
  if (!input.env.EMAIL_ENC_KEY?.trim()) {
    return conflict('EMAIL_ENC_KEY 未配置：后台清除被拒绝（fail-closed）。');
  }

  // P1-b: a row that is not valid JSON cannot be cleared through the view —
  // the admin_setting_save trigger json_extract()s the OLD value in its
  // audit SELECT, so the batch would abort and roll back with no
  // operator-visible reason. Report it honestly instead (fixed text, never
  // the row's content): recovery needs the D1 console.
  let existing: string | null;
  try {
    existing = await readSettingsVersion(db);
  } catch {
    return conflict('设置表暂时读取失败，请稍后重试。');
  }
  if (existing !== null) {
    try {
      JSON.parse(existing);
    } catch {
      return conflict('后台存储已损坏（该行不是有效的 JSON），无法通过界面清除——需要运维在 D1 控制台修正或删除 aipay.credentials 行后重试。');
    }
  }

  const stored = await readAipayCredentials(db, input.env, { fresh: true });
  if (stored.state === 'blocked' && stored.reason !== 'decrypt_failed') {
    // enc_key_missing is impossible here (checked above); a failed read means
    // the state is unknown — refuse rather than blind-write.
    return conflict('设置表暂时读取失败，请稍后重试。');
  }

  if (await requestReserved(db, requestId)) return { result: 'replayed', changed: [] };

  const cleared = stored.state === 'saved' ? Object.keys(stored.fields) : [];
  // ALWAYS write the empty view row and ALWAYS read it back (P2-2): over an
  // already-empty row (a harmless audit receipt) and over a decrypt_failed
  // one (where this INSERT is the operator's recovery path — an unreadable
  // ciphertext becomes a readable, empty state).
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'settings.update', subject }),
    {
      sql: `INSERT INTO admin_setting_save (request_id, subject, key, value_json, fingerprint)
            VALUES (?, ?, ?, ?, NULL)`,
      params: [requestId, subject, AIPAY_CREDENTIALS_SETTING, JSON.stringify({ fields: [] })],
    },
  ];

  try {
    await db.batch(writes);
  } catch (error) {
    if (isReplayViolation(error) && (await requestReserved(db, requestId))) {
      return { result: 'replayed', changed: [] };
    }
    throw error;
  }
  invalidateAipayConfigCache();

  if (!(await readBackMatches(db, input.env.EMAIL_ENC_KEY.trim(), null))) {
    return conflict('清除已提交，但读回校验未通过：请刷新配置页核对。');
  }
  return { result: 'applied', changed: cleared };
}
