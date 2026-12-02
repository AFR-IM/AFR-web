// src/admin-rescan.ts — the operator's "trigger a rescan" board of the
// administrator console (SSOT item 18 domain A; coverage audit P1-9).
//
// Before this module a rescan was reachable only through GitHub Actions
// (targeted-scan / scan.yml queue) or the public owner-side endpoint
// (`POST /api/v1/rescan`, four rate-limit tiers). The console now enqueues
// domains itself, through the write-only view `admin_queue_enqueue`: one row
// per domain, `source = 'on_demand'`, `status = 'queued'`, `priority = 0` —
// exactly the shape the daily/queue drain of scan.yml already picks up from
// `GET /api/v1/queue` and completes via `POST /api/v1/queue/:domain/done`.
//
// Limits: at most 20 domains per request, registered domains only, and no
// re-enqueue of a domain that is already queued or was enqueued within the
// last 30 minutes (the same window the public rescan/search-scan tiers use).
// The dispatch of scan.yml happens in the route (admin.ts) after this call
// succeeds; a missing token only means the row waits for the next drain.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { renderAuditTable, requestReserved, reserveRequestStatement } from './admin-audit.ts';
import type { AdminAuditEntryView } from './admin-audit.ts';
import {
  adminAlert,
  adminField,
  adminForm,
  adminNav,
  adminPanel,
  adminSubNav,
  adminTable,
} from './admin-ui.ts';
import {
  isReplayViolation,
  landedCount,
  normalizeRequestId,
  normalizeSubject,
} from './admin-content.ts';
import type { Db, SqlParam } from './db.ts';
import { registrableDomain } from './domain.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** Domains one admin request may enqueue — same ceiling as targeted-scan. */
export const RESCAN_BATCH_LIMIT = 20;
/** Per-domain cooldown, mirroring SCAN_DOMAIN_WINDOW_MS (30 minutes). */
export const RESCAN_COOLDOWN_MS = 30 * 60 * 1000;
/** Enqueue audit rows kept on the page. */
const RESCAN_AUDIT_LIMIT = 20;

/** Split a comma/newline separated box into canonical registered domains. */
export function parseRescanDomains(raw: string): { domains: string[] } | { error: string } {
  const parts = String(raw ?? '')
    .split(/[\s,;]+/)
    .map(part => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return { error: '请填写至少一个域名（逗号或换行分隔）。' };
  if (parts.length > RESCAN_BATCH_LIMIT) {
    return { error: `一次最多 ${RESCAN_BATCH_LIMIT} 个域名，本次填写了 ${parts.length} 个。` };
  }
  const domains: string[] = [];
  const bad: string[] = [];
  for (const part of parts) {
    const domain = registrableDomain(part);
    if (!domain) {
      if (bad.length < 5) bad.push(part.slice(0, 80));
      continue;
    }
    if (!domains.includes(domain)) domains.push(domain);
  }
  if (bad.length > 0) {
    return { error: `域名不合法（只接受注册域，如 example.com）：${bad.join('、')}` };
  }
  if (domains.length === 0) return { error: '没有可入队的域名。' };
  if (domains.length > RESCAN_BATCH_LIMIT) {
    return { error: `一次最多 ${RESCAN_BATCH_LIMIT} 个去重后的域名。` };
  }
  return { domains };
}

export interface RescanEnqueueResult {
  result: 'applied' | 'replayed' | 'conflict';
  enqueued: string[];
  /** Domains refused by the cooldown / already-queued guard. */
  blocked: string[];
}

/**
 * Enqueue a batch of domains for the on-demand queue, one audit row per
 * domain (action `rescan.enqueue`, target `domain:<d>`), with the request id
 * reserved in the same `db.batch`.
 *
 * The cooldown and the already-queued guard are pre-checked here so the
 * operator gets a precise refusal instead of a silent partial; the trigger
 * enforces both again inside the transaction (a race therefore lands as a
 * partial batch that this function reports from the audit rows it produced).
 */
export async function enqueueAdminRescan(
  db: Db,
  input: { requestId: string; subject: string; domains: string[] },
): Promise<RescanEnqueueResult> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const empty: RescanEnqueueResult = { result: 'conflict', enqueued: [], blocked: [] };
  if (!requestId || !subject) return empty;
  if (!Array.isArray(input.domains) || input.domains.length === 0 || input.domains.length > RESCAN_BATCH_LIMIT) {
    return empty;
  }
  const domains: string[] = [];
  for (const raw of input.domains) {
    const domain = typeof raw === 'string' ? registrableDomain(raw) : null;
    if (!domain) return empty;
    if (!domains.includes(domain)) domains.push(domain);
  }
  if (domains.length === 0 || domains.length > RESCAN_BATCH_LIMIT) return empty;

  if (await requestReserved(db, requestId)) return { result: 'replayed', enqueued: [], blocked: [] };

  const cutoff = new Date(Date.now() - RESCAN_COOLDOWN_MS).toISOString();
  const blocked: string[] = [];
  for (const domain of domains) {
    const row = await db
      .prepare(
        `SELECT 1 AS seen FROM submissions
         WHERE domain = ?
           AND (status IN ('queued', 'pending', 'scanning') OR created_at >= ?)
         LIMIT 1`,
      )
      .get<{ seen: number }>(domain, cutoff);
    if (row) blocked.push(domain);
  }
  if (blocked.length > 0) return { result: 'conflict', enqueued: [], blocked };

  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'rescan.enqueue', subject }),
    ...domains.map(domain => ({
      sql: 'INSERT INTO admin_queue_enqueue (request_id, subject, domain) VALUES (?, ?, ?)',
      params: [requestId, subject, domain],
    })),
  ];
  try {
    await db.batch(writes);
  } catch (error) {
    if (isReplayViolation(error) && (await requestReserved(db, requestId))) {
      return { result: 'replayed', enqueued: [], blocked: [] };
    }
    throw error;
  }

  const rows = await db
    .prepare(`SELECT target FROM admin_audit WHERE request_id = ? AND action = 'rescan.enqueue'`)
    .all<{ target: string }>(requestId);
  const enqueued = rows.map(row => row.target.replace(/^domain:/, ''));
  if (enqueued.length === 0) return { result: 'conflict', enqueued: [], blocked: domains };
  return { result: 'applied', enqueued, blocked: domains.filter(domain => !enqueued.includes(domain)) };
}

/** The recent enqueue audit rows, for the board. */
export async function readRescanAudit(db: Db): Promise<AdminAuditEntryView[]> {
  const rows = await db
    .prepare(`SELECT id, request_id, action, subject, target, before_json, after_json, created_at
              FROM admin_audit WHERE action = 'rescan.enqueue' ORDER BY id DESC LIMIT ?`)
    .all<{
      id: number; request_id: string; action: string; subject: string; target: string;
      before_json: string | null; after_json: string | null; created_at: string;
    }>(RESCAN_AUDIT_LIMIT);
  return rows.map(({ before_json, after_json, ...row }) => ({
    ...row,
    before: before_json === null ? null : JSON.parse(before_json),
    after: after_json === null ? null : JSON.parse(after_json),
  }));
}

/** The body of `/admin/rescan`. */
export function renderRescanBoard(recent: AdminAuditEntryView[], notice?: HtmlEscapedString): HtmlEscapedString {
  const fields = h`${adminField(
    `域名（单个或多个，逗号/换行分隔，最多 ${RESCAN_BATCH_LIMIT} 个注册域）`,
    h`<textarea name="domains" rows="5" required
        placeholder="example.com&#10;example.org, example.net"></textarea>`,
  )}
  <p class="muted">入队后由 scan.yml 的队列排空扫描（与公开提交、站主重扫同一队列）；同域 30 分钟内不重复入队，一次最多 ${RESCAN_BATCH_LIMIT} 个域名。</p>`;
  return h`${adminNav('/admin/')}${adminSubNav('/admin/rescan')}
    ${notice ?? ''}
    ${adminPanel('触发重扫', adminForm('/admin/rescan', crypto.randomUUID(), fields, '入队并派发扫描'))}
    ${adminPanel('入队审计（最近 20 条）', renderAuditTable(recent, '共享审计轨迹中 action = rescan.enqueue 的最近记录。'))}`;
}

/** The result page body: what was queued, and whether the drain was asked to run now. */
export function renderRescanResult(
  enqueued: string[],
  blocked: string[],
  dispatch: 'ok' | 'deferred',
): HtmlEscapedString {
  const queued = adminTable(
    ['域名'],
    enqueued.map(domain => h`<tr><th scope="row">${domain}</th></tr>`),
    `已入队 ${enqueued.length} 个域名（source = on_demand，status = queued）。`,
  );
  const blockedTable = blocked.length
    ? adminTable(['域名', '原因'], blocked.map(domain =>
        h`<tr><th scope="row">${domain}</th><td>30 分钟内已入队，或已在队列中</td></tr>`))
    : '';
  const dispatchNotice = dispatch === 'ok'
    ? adminAlert('ok', '已即时派发 scan.yml（mode=queue），队列排空运行会立刻扫描这些域名。')
    : adminAlert('warn', '未即时派发（缺少 GITHUB_DISPATCH_TOKEN 或派发失败）：这些域名将于下次队列排空时扫描（每日 02:00 UTC 或手动 queue 运行）。');
  return h`${adminNav('/admin/')}${adminSubNav('/admin/rescan')}
    ${adminAlert('ok', '重扫已入队。')}
    ${queued}
    ${blocked.length ? adminPanel('未入队', blockedTable) : ''}
    ${dispatchNotice}
    <p><a href="/admin/rescan">返回触发重扫</a></p>`;
}
