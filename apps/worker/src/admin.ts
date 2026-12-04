import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { AdminAccessTemporarilyUnavailable, verifyAdminAccess, type AdminAccessEnv } from './admin-access.ts';
import { adminLoginEnabled, clearAdminSession, issueAdminSession, readAdminCredentials, verifyAdminSession, type AdminLoginEnv } from './admin-login.ts';
import {
  auditCsvRow,
  AUDIT_CSV_HEADERS,
  readAdminAuditExport,
  readAdminAuditPage,
  renderAuditPage,
} from './admin-audit.ts';
import { csvHeaders, toCsv } from './admin-csv.ts';
import {
  OWNER_OPS_CSV_HEADERS,
  ownerOpsCsvRow,
  ownerOpsFilters,
  readOwnerOpsBoard,
  readOwnerOpsExport,
  renderOwnerOpsPage,
} from './admin-owner-ops.ts';
import { readPageParams, adminPager, ADMIN_PAGE_SIZE } from './admin-paging.ts';
import { describeAipaySlots, renderAipayVerificationPage, verifyAipaySlots } from './admin-aipay.ts';
import { renderAipayConfigPage, renderConfigPage } from './admin-config.ts';
import { clearAipayCredentials, deploymentEnvOf, aipayEnvFrom, readAipayCredentialFields, readAipayCredentials, saveAipayCredentials } from './aipay-config.ts';
import type { AipayEnv } from './aipay.ts';
import {
  maskSubmitterNote,
  QUEUE_AUDIT_CSV_HEADERS,
  QUEUE_CSV_HEADERS,
  queueAuditCsvRow,
  queueCsvRow,
  readAdminQueue,
  readQueueExport,
  retryAdminSubmission,
} from './admin-queue.ts';
import { readSiteStatusBoard, renderSiteStatusBoard, setSiteStatus } from './admin-sites.ts';
import {
  enqueueAdminRescan,
  parseRescanDomains,
  readRescanAudit,
  renderRescanBoard,
  renderRescanResult,
} from './admin-rescan.ts';
import { readScoreDeltas, renderScoreDeltas } from './admin-deltas.ts';
import { dispatchScanQueue } from './scan-dispatch.ts';
import { fetchRetirementMap } from './directory-alerts.ts';
import {
  CLAIMS_CSV_HEADERS,
  claimCsvRow,
  closeCorrectionTicket,
  createCorrectionTicket,
  moderateClaims,
  operatorLabel,
  readClaimsExport,
  readContentBoard,
  readSubmissionsExport,
  readTicketsExport,
  reclassifySites,
  rejectSubmission,
  renderContentBoard,
  revokeVerifiedSite,
  setSiteTitle,
  submissionCsvRow,
  SUBMISSIONS_CSV_HEADERS,
  ticketCsvRow,
  TICKETS_CSV_HEADERS,
  unpublishClaim,
} from './admin-content.ts';
import {
  readOwnerBoard,
  readOwnerLifecycle,
  renderOwnerBoard,
  renderOwnerLifecycle,
  revokeOwnerLifecycle,
  setOwnerNotify,
  unbindOwnerEmail,
} from './admin-owners.ts';
import {
  apiKeyCsvRow,
  API_KEYS_CSV_HEADERS,
  issueApiKeyForDomain,
  orderCsvRow,
  ORDERS_CSV_HEADERS,
  readApiKeysExport,
  readCommercialBoard,
  readOrdersExport,
  renderCommercialBoard,
  resolveReviewOrder,
  revokeApiKeyForDomain,
  revokeApiPlanForDomain,
  revokeProForDomain,
} from './admin-commercial.ts';
import { readMonitorBoard, renderMonitorBoard, type McpKvLike } from './admin-monitor.ts';
import { describeMailChannels, readNotifyBoard, renderNotifyBoard, retryNotifyOutbox } from './admin-notify.ts';
import { AD_PRICE_SLOTS, readSalesBoard, renderSalesPanel, writeAdPrices, writeSalesSwitches } from './admin-sales.ts';
import { listScoringReleases, publishScoringRelease, renderScoringBoard } from './admin-scoring.ts';
import { AD_REPORT_CLOSE_PATH, ADS_ADMIN_PATH, closeAdReport, moderateAd, readAdsBoard, renderAdsBoard } from './ads.ts';
import { moderatePromo } from './promo.ts';
import { recordCharityDonation } from './charity.ts';
import {
  parseBeneficiaryForm,
  readSettings,
  readSettingsExport,
  renderSettingsPage,
  SETTINGS_CSV_HEADERS,
  settingsCsvRow,
  writeSettings,
  type Beneficiary,
} from './admin-settings.ts';
import { adminAlert, adminDocument, adminNav, adminPanel, adminSubNav, adminTable } from './admin-ui.ts';
import type { RateLimiter } from './rate-limit.ts';
import type { Db } from './db.ts';

const headers = {
  'Cache-Control': 'no-store',
  'Cloudflare-CDN-Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
  // A no-referrer navigation POST can send Origin: null. Keep same-origin
  // referrers for the native forms without disclosing admin paths cross-site.
  'Referrer-Policy': 'same-origin',
  // The console ships one inline stylesheet; no script, no frame, no
  // third-party resource is allowed at all.
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const retryPath = /^\/admin\/retry\/([1-9]\d{0,15})\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const closeTicketPath = /^\/admin\/content\/tickets\/([1-9]\d{0,15})\/close$/;
const retryable = new Set(['scanned', 'done', 'rejected']);
/** The admin forms are bigger than the login form (a batch of 40 domains). */
const FORM_LIMIT = 64 * 1024;

/** hono's `html` is typed as possibly async; the console never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** The notice codes a successful action can redirect back with. */
const NOTICES: Record<string, string> = {
  claims_applied: '声明审核已提交。',
  claim_unpublished: '已发布声明已撤下，公开读接口立即不再返回。',
  submission_rejected: '提交已拒绝：公开队列接口立即不再返回该域名（审计 action = submission.reject）。',
  verified_revoked: '已撤销 verified：运行时接口立即读到 verified = false（审计 action = site.unverify）。',
  site_title_updated: '标题覆盖已写入（sites.title_override，运行时接口立即生效）。',
  site_title_cleared: '标题覆盖已清除，读回快照标题。',
  owner_unbound: '站主邮箱已解绑，站主需重新完成三重门验证。',
  owner_notify_updated: '通知开关已更新（只改邮件偏好，不动绑定）。',
  owner_lifecycle_revoked: '已撤销：未使用的记录已删除（已使用的记录保留）；审计 action = owner.token.revoke / owner.change.cancel。',
  retried: '该提交已重新入队。',
  site_status_updated: '站点状态已更新，原因已写入审计（action = site.status）。',
  reclassified: '批量重分类已应用。',
  ticket_created: '纠错工单已创建。',
  ticket_closed: '纠错工单已关闭。',
  pro_revoked: 'Pro 期限已撤销。',
  api_revoked: 'Data API 权益已撤销。',
  apikey_revoked: '机器密钥已吊销。',
  ad_moderated: '广告状态已更新。',
  ad_report_closed: '广告举报已处理。',
  promo_moderated: '推广状态已更新。',
  donation_recorded: '捐赠已登记（台账只追加，不可修改）。',
  billing_review_confirmed: '订单已确认入账（状态 confirmed）；权益补发与台账同步已分别执行，个别失败会在每日对账自动重试。',
  billing_review_cancelled: '订单已取消作废（状态 cancelled），不发放权益；AIPAY 付款页已尝试关闭。',
  scoring_published: '评分版本说明已发布。',
  settings_updated: '设置已保存。',
  aipay_config_saved: 'AIPAY 凭证已保存（AES-256-GCM 加密存 D1，D1 优先、部署机密兜底）；隔离缓存最多 1 分钟全网生效。',
  aipay_config_cleared: '后台已保存的 AIPAY 凭证已清除，运行时回退到部署环境配置（Worker secret）。',
  sales_switches_saved: '售卖开关已保存（D1 设置优先，下单闸门立即生效）。',
  ad_prices_saved: '广告价目已保存（只影响之后的新订单，已有订单金额不变）。',
  notify_retried: '通知已重新入队（pending），下一次同步或每日任务的 outbox drain 会投递。',
  replayed: '这个请求已经执行过了，重复提交被忽略。',
};

function page(title: string, body: HtmlEscapedString, status = 200) {
  return new Response(adminDocument(title, body), {
    status, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
  });
}

function loginPage(failed = false, notice = '邮箱或密码错误。', retryAfter?: number) {
  const response = page('管理员登录', h`${failed ? adminAlert('error', notice) : ''}
    <form method="post" action="/admin/login">
      <p><label>邮箱 <input name="email" type="email" autocomplete="username" required maxlength="254"></label></p>
      <p><label>密码 <input name="password" type="password" autocomplete="current-password" required maxlength="64"></label></p>
      <button type="submit">登录</button>
    </form>`, failed ? 401 : 200);
  if (retryAfter !== undefined) response.headers.set('Retry-After', String(retryAfter));
  return response;
}

/** Same precedence as the public API's client IP: first X-Forwarded-For hop,
 * then X-Real-IP. Used only to key the failed-login limiter. */
function adminClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0]?.trim() || 'unknown';
  return request.headers.get('x-real-ip') ?? 'unknown';
}

/** A redirect back to a console page with a notice code. */
function back(path: string, notice: string): Response {
  return new Response(null, { status: 303, headers: { ...headers, Location: `${path}?notice=${notice}` } });
}

/** A CSV download: the console's security headers ride along, and the body is
 * a pure read — no audit row, no request-id claim (coverage audit P2-24). */
function csvDownload(filename: string, columns: string[], rows: unknown[][]): Response {
  return new Response(toCsv(columns, rows), {
    headers: { ...headers, ...csvHeaders(filename) },
  });
}

/** An error page: what went wrong and where to go back. */
function errorPage(title: string, message: string, path: string): Response {
  return page(title, h`${adminAlert('error', message)}<p><a href="${path}">返回</a></p>`, 400);
}

/** Read a urlencoded admin form. Larger than the login form on purpose. */
async function readAdminForm(request: Request): Promise<URLSearchParams | null> {
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
    return null;
  }
  const reader = request.body?.getReader();
  if (!reader) return null;
  const body = new Uint8Array(FORM_LIMIT);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return new URLSearchParams(new TextDecoder().decode(body.subarray(0, length)));
      if (length + value.length > body.length) {
        await reader.cancel();
        return null;
      }
      body.set(value, length);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

/** The request id of an admin form. A missing one means the form is not ours. */
function requestIdOf(form: URLSearchParams): string {
  return (form.get('request_id') ?? '').trim();
}

/**
 * The beneficiaries of the settings form: the edited rows win over the
 * hidden mirror of the stored list (the mirror only exists because the
 * console forbids inline scripts).
 */
function beneficiariesOf(form: URLSearchParams): Beneficiary[] | null {
  const hasRows = Array.from(form.keys()).some(key => key.startsWith('beneficiary_name_'));
  if (hasRows) return parseBeneficiaryForm(form);
  const raw = (form.get('beneficiaries_json') ?? '').trim();
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Beneficiary[]) : null;
  } catch {
    return null;
  }
}

/**
 * The domains of the reclassification form: the ticked preview rows plus
 * the domains the operator typed in.
 */
function domainsOf(form: URLSearchParams): string[] {
  const out = new Set<string>();
  for (const value of form.getAll('domains')) {
    const domain = value.trim();
    if (domain) out.add(domain);
  }
  const typed = (form.get('domains_text') ?? '').split(/[\s,;]+/).map(part => part.trim()).filter(Boolean);
  for (const domain of typed) out.add(domain);
  return [...out];
}

/** A claim id list that is either empty or made of positive integers. */
function claimIdsOf(form: URLSearchParams): number[] | null {
  const raw = form.getAll('claim_ids').map(value => value.trim());
  if (raw.length === 0) return [];
  const ids: number[] = [];
  for (const value of raw) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id < 1) return null;
    ids.push(id);
  }
  return ids;
}

/**
 * Everything `handleAdmin` reads from the bindings: access + self-service
 * login, the two sales switches, and the three AIPAY merchant keys (the main
 * one comes from `AipayEnv`, which the AIPAY board merchants extend). The
 * runtime already passes the full `c.env`; only this signature was narrower.
 */
export type AdminEnv = AdminAccessEnv
  & AdminLoginEnv
  & AipayEnv
  & {
    AIPAY_CHARITY_API_KEY?: string;
    AIPAY_PROMO_API_KEY?: string;
    ADS_SALES_OPEN?: string;
    PAID_SALES_OPEN?: string;
    /** Decrypts stored mailboxes only to mask them for the owners board. */
    EMAIL_ENC_KEY?: string;
    /** Outbound mail channel bindings, read for the console's channel-status
     * block. Only presence and non-secret fields (host, port, sender address)
     * are ever rendered; keys and passwords are never echoed. */
    RESEND_API_KEY?: string;
    EMAIL_FROM?: string;
    SMTP_HOST?: string;
    SMTP_PORT?: string;
    SMTP_SECURITY?: string;
    SMTP_USERNAME?: string;
    SMTP_PASSWORD?: string;
    SMTP_FROM?: string;
    /** Dispatches the scan.yml queue drain after an admin rescan enqueue. */
    GITHUB_DISPATCH_TOKEN?: string;
    /** Turnstile siteverify secret; absent = the human check is fail-open
     * (reported by the /admin/config status page, never echoed). */
    TURNSTILE_SECRET?: string;
    /** Shared token of the queue callback / internal sync / cron report. */
    QUEUE_TOKEN?: string;
    /** Public site base URL (magic links, report links). */
    PUBLIC_SITE_URL?: string;
    /** SMTP reply-to address (optional). */
    SMTP_REPLY_TO?: string;
    /** Webhook secrets of the charity and promo board merchants. */
    AIPAY_CHARITY_WEBHOOK_SECRET?: string;
    AIPAY_PROMO_WEBHOOK_SECRET?: string;
    /** KV binding, read-only: the MCP trace on the monitor board reads the
     * rate limiter's own counters (audit P2-15). Never written here. */
    KV?: McpKvLike;
    /** Public URL of the build-time data-plane snapshot (audit P2-16).
     * Unset → the monitor board reports the block as unavailable and never
     * fetches anything. */
    BUILD_FACTS_URL?: string;
  };

export async function handleAdmin(
  request: Request,
  env: AdminEnv,
  getDb: () => Db,
  loginLimiter?: RateLimiter,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const isBoard = url.pathname === '/admin' || url.pathname === '/admin/';
    const localLogin = adminLoginEnabled(env);
    if (localLogin && url.protocol !== 'https:') {
      return Response.json({ error: 'forbidden' }, { status: 403, headers });
    }
    if (localLogin && request.method === 'POST' && (url.pathname === '/admin/login' || url.pathname === '/admin/logout')) {
      if (request.headers.get('Origin') !== url.origin) {
        return Response.json({ error: 'forbidden' }, { status: 403, headers });
      }
      if (url.pathname === '/admin/logout') {
        return new Response(null, { status: 303, headers: { ...headers, Location: '/admin/', 'Set-Cookie': clearAdminSession() } });
      }
      // Failed-login guard: ADMIN_LOGIN_FAIL_LIMIT attempts per IP per minute.
      // The password is a 256-bit secret, so this only bounds online tryout —
      // it exists to make probing visible and rate-limited. Fail-open: any
      // limiter/store error lets the attempt through instead of failing login.
      const ip = adminClientIp(request);
      let blocked = false;
      if (loginLimiter) {
        try {
          blocked = !(await loginLimiter.check(ip)).allowed;
        } catch (error) {
          console.warn(`admin login limiter unavailable (${error instanceof Error ? error.message : String(error)})`);
        }
      }
      if (blocked) {
        console.warn(`admin login blocked ip=${ip}`);
        return loginPage(true, '尝试过于频繁，请稍后再试。', loginLimiter?.retryAfter());
      }
      const form = await readAdminCredentials(request);
      const session = form && await issueAdminSession(env, form.get('email') ?? '', form.get('password') ?? '');
      if (!session) {
        // Every failure is logged (console only — no audit table) and counts
        // against the per-IP budget, so the next attempt from this IP can be
        // refused before the credential check runs.
        const email = (form?.get('email') ?? '').slice(0, 254).replace(/[^\w.+-]+/g, '_');
        console.warn(`admin login failed ip=${ip} email=${email}`);
        if (loginLimiter) {
          try {
            await loginLimiter.consume(ip);
          } catch (error) {
            console.warn(`admin login limiter consume failed (${error instanceof Error ? error.message : String(error)})`);
          }
        }
        return loginPage(true);
      }
      return new Response(null, { status: 303, headers: { ...headers, Location: '/admin/', 'Set-Cookie': session } });
    }
    const localActor = localLogin ? await verifyAdminSession(request, env) : null;
    const actor = localLogin ? localActor : await verifyAdminAccess(request, env);
    if (!actor) {
      if (localLogin && isBoard && request.method === 'GET') return loginPage();
      return Response.json({ error: 'unauthorized' }, { status: 401, headers });
    }
    const db = getDb();

    if (request.method === 'GET') {
      if (url.pathname === '/admin/queue' && url.searchParams.get('format') === 'csv') {
        // Export the whole section (cap-bounded), not the visible page; the
        // mask runs at read time, exactly like the HTML board (P2-24).
        const section = url.searchParams.get('section') ?? 'recent';
        if (section === 'audit') {
          const rows = await readQueueExport(db, 'audit');
          return csvDownload('afr-queue-audit.csv', QUEUE_AUDIT_CSV_HEADERS, rows.map(queueAuditCsvRow));
        }
        if (section === 'recent' || section === 'backlog') {
          const rows = await readQueueExport(db, section);
          return csvDownload(`afr-queue-${section}.csv`, QUEUE_CSV_HEADERS,
            rows.map(row => queueCsvRow(row, actor.canWrite)));
        }
        return Response.json({ error: 'unknown_export' }, { status: 400, headers });
      }
      if (isBoard || url.pathname === '/admin/queue') {
        const pageParams = readPageParams(url.searchParams);
        const board = await readAdminQueue(db, pageParams);
        if (url.pathname === '/admin/queue') {
          // Audit P2-22: the two new columns are operator-only — a reader
          // (canWrite = false) gets the snapshot fields and a null note, the
          // same privacy line the HTML board draws.
          const project = (rows: typeof board.recent) => actor.canWrite
            ? rows
            : rows.map(({ submitter_note: _note, ...row }) => ({ ...row, submitter_note: null }));
          return Response.json(
            {
              ...board,
              recent: project(board.recent),
              backlog: project(board.backlog),
              canWrite: actor.canWrite,
              // The operator is an opaque id in the projection as well.
              audit: board.audit.map(entry => ({ ...entry, subject: operatorLabel(entry.subject) })),
            },
            { headers },
          );
        }
        /** Priority badge: 1 = an active-Pro owner's rescan jumped the queue. */
        const priorityCell = (priority: number) =>
          priority > 0 ? h`<strong>优先 P${priority}</strong>` : '—';
        /** The note, contact details masked and truncated (audit P2-22) —
         * one shared mask with the CSV export (admin-queue.ts). */
        const noteCell = (note: string | null): string => maskSubmitterNote(note, actor.canWrite);
        const queueTable = (rows: typeof board.recent, showRetry: boolean) => adminTable(
          ['域名', '队列状态', '站点状态', '来源', '优先级', '备注', '入队', '结束', ...(showRetry ? ['操作'] : [])],
          rows.map(row => h`<tr><th scope="row">${row.domain}</th><td>${row.status}</td><td>${row.site_status}</td>
            <td>${row.source}</td><td>${priorityCell(row.priority)}</td><td>${noteCell(row.submitter_note)}</td>
            <td>${row.created_at}</td><td>${row.done_at}</td>
            ${showRetry ? h`<td>${retryable.has(row.status ?? '') ? h`<form method="post"
              action="/admin/retry/${row.id}/${crypto.randomUUID()}"><button type="submit">重新入队
              <span>(${row.domain})</span></button></form>` : ''}</td>` : ''}</tr>`),
        );
        const notice = NOTICES[(url.searchParams.get('notice') ?? '').trim()];
        const queuePager = (key: 'queue_recent' | 'queue_backlog') =>
          adminPager('/admin/', pageParams, key, { ...board.pagers[key === 'queue_recent' ? 'recent' : 'backlog'], pageSize: ADMIN_PAGE_SIZE });
        const queueCsvLink = (section: 'recent' | 'backlog' | 'audit') =>
          h`<p class="muted"><a href="/admin/queue?format=csv&amp;section=${section}">导出该段 CSV（掩码与本页一致）</a></p>`;
        return page('扫描队列', h`${adminNav('/admin/')}${adminSubNav('/admin/')}
          ${localActor ? h`<form method="post" action="/admin/logout"><button type="submit">退出登录</button></form>` : ''}
          ${notice ? adminAlert('ok', notice) : ''}
          ${adminPanel('待处理', h`${board.backlog.length ? queueTable(board.backlog, false) : h`<p>无待处理项。</p>`}
            ${queuePager('queue_backlog')}${queueCsvLink('backlog')}`)}
          ${adminPanel('最近提交', h`${board.recent.length ? queueTable(board.recent, actor.canWrite) : h`<p>暂无提交。</p>`}
            ${queuePager('queue_recent')}${queueCsvLink('recent')}`)}
          ${adminPanel('操作记录（最近 50 条）', h`${adminTable(
            ['时间', '对象', '变更'],
            board.audit.map(entry => h`<tr><td>${entry.created_at}</td><td>${operatorLabel(entry.subject)}</td>
              <td>${entry.before.domain} · #${entry.before.id} (${entry.before.status}) → #${entry.after.id} (${entry.after.status})</td></tr>`),
          )}${queueCsvLink('audit')}`)}
          `);
      }
      if (url.pathname === '/admin/sites') {
        // The retirement map is the published delisted.json: the board uses it
        // to warn that a manual "back to active" for a listed domain is
        // reverted by the next daily reconcile (fetch fails soft → unknown).
        const retired = await fetchRetirementMap(url.origin, fetchImpl);
        const rawPage = Number(url.searchParams.get('page') ?? '1');
        const board = await readSiteStatusBoard(db, {
          domain: url.searchParams.get('domain') ?? '',
          status: url.searchParams.get('status') ?? '',
          page: Number.isFinite(rawPage) ? rawPage : 1,
        }, retired);
        const notice = NOTICES[(url.searchParams.get('notice') ?? '').trim()];
        return page('站点状态', renderSiteStatusBoard(board, {
          canWrite: actor.canWrite,
          notice: notice ? adminAlert('ok', notice) : undefined,
        }));
      }
      if (url.pathname === '/admin/rescan') {
        const notice = NOTICES[(url.searchParams.get('notice') ?? '').trim()];
        return page('触发重扫', renderRescanBoard(await readRescanAudit(db), notice ? adminAlert('ok', notice) : undefined));
      }
      if (url.pathname === '/admin/score-deltas') {
        const rawPage = Number(url.searchParams.get('page') ?? '1');
        const board = await readScoreDeltas(db, { page: Number.isFinite(rawPage) ? rawPage : 1 });
        return page('分数突变复核', renderScoreDeltas(board));
      }
      if (url.pathname === '/admin/content' && url.searchParams.get('format') === 'csv') {
        // Export the whole filtered list (cap-bounded), masked like the page.
        const section = url.searchParams.get('section') ?? 'claims';
        if (section === 'claims') {
          const rows = await readClaimsExport(db);
          return csvDownload('afr-claims.csv', CLAIMS_CSV_HEADERS, rows.map(claimCsvRow));
        }
        if (section === 'tickets') {
          const rows = await readTicketsExport(db);
          return csvDownload('afr-tickets.csv', TICKETS_CSV_HEADERS, rows.map(ticketCsvRow));
        }
        if (section === 'submissions') {
          const rows = await readSubmissionsExport(db);
          return csvDownload('afr-submissions.csv', SUBMISSIONS_CSV_HEADERS, rows.map(submissionCsvRow));
        }
        return Response.json({ error: 'unknown_export' }, { status: 400, headers });
      }
      if (url.pathname === '/admin/content') {
        const board = await readContentBoard(db, readPageParams(url.searchParams));
        const notice = NOTICES[(url.searchParams.get('notice') ?? '').trim()];
        return page('内容与社区', h`${notice ? adminAlert('ok', notice) : ''}${renderContentBoard(board)}
          <p class="muted">导出 CSV： <a href="/admin/content?format=csv&amp;section=claims">待审声明</a> ·
            <a href="/admin/content?format=csv&amp;section=tickets">纠错工单</a> ·
            <a href="/admin/content?format=csv&amp;section=submissions">待扫提交</a>（列与本页一致）</p>`);
      }
      if (url.pathname === '/admin/content/owners') {
        const rawPage = Number(url.searchParams.get('page') ?? '1');
        const board = await readOwnerBoard(
          db,
          {
            domain: (url.searchParams.get('domain') ?? '').trim().slice(0, 253),
            page: Number.isFinite(rawPage) ? rawPage : 1,
          },
          env.EMAIL_ENC_KEY,
        );
        const notice = NOTICES[(url.searchParams.get('notice') ?? '').trim()];
        // The lifecycle trail (audit gap ⚠️12): token/challenge/recovery rows
        // plus in-flight mailbox changes — timestamps only, never the secrets.
        const lifecycle = await readOwnerLifecycle(db);
        return page('站主邮箱处置', h`${notice ? adminAlert('ok', notice) : ''}${renderOwnerBoard(board)}${renderOwnerLifecycle(lifecycle, actor.canWrite)}`);
      }
      if (url.pathname === '/admin/commercial' && url.searchParams.get('format') === 'csv') {
        // Export the whole filtered list, not just the visible page; capped so
        // one request can never read an unbounded table.
        const section = url.searchParams.get('section') ?? 'orders';
        if (section === 'orders') {
          const rows = await readOrdersExport(db);
          return csvDownload('afr-orders.csv', ORDERS_CSV_HEADERS, rows.map(orderCsvRow));
        }
        if (section === 'keys') {
          const rows = await readApiKeysExport(db);
          return csvDownload('afr-api-keys.csv', API_KEYS_CSV_HEADERS, rows.map(apiKeyCsvRow));
        }
        return Response.json({ error: 'unknown_export' }, { status: 400, headers });
      }
      if (url.pathname === '/admin/commercial') {
        const pageParams = readPageParams(url.searchParams);
        const [board, ads, sales] = await Promise.all([
          readCommercialBoard(db, pageParams), readAdsBoard(db), readSalesBoard(db, env),
        ]);
        const notice = NOTICES[(url.searchParams.get('notice') ?? '').trim()];
        return page('商业化', h`${notice ? adminAlert('ok', notice) : ''}${renderCommercialBoard(board)}
          ${renderSalesPanel(sales, actor.canWrite)}
          ${renderAdsBoard(ads, actor.canWrite)}`);
      }
      if (url.pathname === '/admin/scoring') {
        const notice = NOTICES[(url.searchParams.get('notice') ?? '').trim()];
        return page('评分规则版本', renderScoringBoard(
          await listScoringReleases(db), notice ? { kind: 'ok', text: notice } : undefined, actor.canWrite,
        ));
      }
      if (url.pathname === '/admin/monitor') {
        // The data-plane snapshot comes from a public URL the deployment
        // names; no URL configured → the block degrades to 不可用, no fetch.
        const facts = env.BUILD_FACTS_URL
          ? { url: env.BUILD_FACTS_URL, fetchImpl }
          : undefined;
        const board = await readMonitorBoard(db, undefined, env.KV, facts);
        return page('监控看板', renderMonitorBoard(board));
      }
      if (url.pathname === '/admin/monitor/notify') {
        // Read-only observability: no audit row, no request-id claim. The
        // retry forms appear only for an operator (canWrite).
        const rawPage = Number(url.searchParams.get('page') ?? '1');
        const board = await readNotifyBoard(
          db,
          {
            status: url.searchParams.get('status') ?? '',
            page: Number.isFinite(rawPage) ? rawPage : 1,
          },
          env.EMAIL_ENC_KEY,
        );
        // The retry POST redirects here with a notice code; without reading
        // it the operator never sees whether the requeue landed.
        const notice = NOTICES[(url.searchParams.get('notice') ?? '').trim()];
        return page('邮件与通知投递', h`${notice ? adminAlert('ok', notice) : ''}${renderNotifyBoard(board, describeMailChannels(env), actor.canWrite)}`);
      }
      if (url.pathname === '/admin/settings' && url.searchParams.get('format') === 'csv') {
        // The stored settings, verbatim (they are operational configuration,
        // not secrets); the operator label is masked like every export.
        const rows = await readSettingsExport(db);
        return csvDownload('afr-settings.csv', SETTINGS_CSV_HEADERS, rows.map(settingsCsvRow));
      }
      if (url.pathname === '/admin/settings') {
        const snapshot = await readSettings(db);
        const notice = NOTICES[(url.searchParams.get('notice') ?? '').trim()];
        // The AIPAY block is described from the bindings only: rendering the
        // settings page must never call the AIPAY API (the operator pulls the
        // profiles through the verify button instead).
        return page('设置', h`${renderSettingsPage(
          snapshot,
          notice ? { kind: 'ok', text: notice } : undefined,
          describeAipaySlots(env, snapshot),
        )}
        <p class="muted"><a href="/admin/settings?format=csv">导出设置 CSV（键 / 值 / 更新时间 / 更新人）</a></p>`);
      }
      if (url.pathname === '/admin/config') {
        // Env projection plus the field-name list of the console-saved AIPAY
        // credentials (presence only — no decryption, no network, no audit).
        const savedFields = await readAipayCredentialFields(db);
        // P1-c: the overview reports the DEPLOYMENT bindings' presence — the
        // enhanced env carries the injected D1 value, which is not a
        // deployment secret (a D1-only key must never read as 已配置).
        return page('配置状态', renderConfigPage(deploymentEnvOf(env), savedFields));
      }
      if (url.pathname === '/admin/config/aipay') {
        // The credential sub-page. `verify=1` pulls the three merchant
        // profiles live (read-only, one 8 s bound) — the same rule as
        // /admin/aipay-profiles; a plain page load never calls AIPAY.
        //
        // ONE fresh snapshot for the whole page (P1-c): field presence and
        // decrypt status must describe the SAME row state — a separately
        // cached second read (readAipayCredentialFields) could combine into
        // a stale "D1 已保存并生效". The page derives the field names from
        // this read's `fields` itself.
        const credentials = await readAipayCredentials(db, env, { fresh: true });
        // Verify against the SAME snapshot as the source table — a second
        // read could hit a blocked cache and hand verify an entry-injected
        // stale key while the table reports 解密失败/未配置 (P1 verify/1).
        const verification = url.searchParams.get('verify') === '1'
          ? await verifyAipaySlots(aipayEnvFrom(deploymentEnvOf(env), credentials), await readSettings(db), fetchImpl)
          : undefined;
        const notice = NOTICES[(url.searchParams.get('notice') ?? '').trim()];
        return page('AIPAY 凭证配置', renderAipayConfigPage({
          env: deploymentEnvOf(env), credentials, canWrite: actor.canWrite, notice, slots: verification,
          fetchedAt: verification ? new Date().toISOString() : undefined,
        }));
      }
      if (url.pathname === '/admin/aipay-profiles') {
        // Read-only verification: parallel profile pulls, one overall 8 s
        // bound, no audit row, no request-id claim, no settings write.
        const snapshot = await readSettings(db);
        const slots = await verifyAipaySlots(env, snapshot, fetchImpl);
        return page('AIPAY 商户核验', renderAipayVerificationPage(slots, new Date().toISOString()));
      }
      if (url.pathname === '/admin/audit' && url.searchParams.get('format') === 'csv') {
        const entries = await readAdminAuditExport(db, {
          action: (url.searchParams.get('action') ?? '').trim().slice(0, 64),
          actor: (url.searchParams.get('actor') ?? '').trim().slice(0, 128),
        });
        return csvDownload('afr-audit.csv', AUDIT_CSV_HEADERS, entries.map(auditCsvRow));
      }
      if (url.pathname === '/admin/audit') {
        const rawPage = Number(url.searchParams.get('page') ?? '1');
        const board = await readAdminAuditPage(db, {
          action: (url.searchParams.get('action') ?? '').trim().slice(0, 64),
          actor: (url.searchParams.get('actor') ?? '').trim().slice(0, 128),
          page: Number.isFinite(rawPage) ? rawPage : 1,
        });
        return page('审计日志', renderAuditPage(board));
      }
      if (url.pathname === '/admin/owner-ops' && url.searchParams.get('format') === 'csv') {
        // Export the whole filtered trail, not just the visible page; capped so
        // one request can never read an unbounded table. Pure read — no audit
        // row, no request-id claim (coverage audit P2-25).
        const entries = await readOwnerOpsExport(db, ownerOpsFilters(url.searchParams));
        return csvDownload('afr-owner-ops.csv', OWNER_OPS_CSV_HEADERS, entries.map(ownerOpsCsvRow));
      }
      if (url.pathname === '/admin/owner-ops') {
        const board = await readOwnerOpsBoard(
          db,
          readPageParams(url.searchParams),
          ownerOpsFilters(url.searchParams),
        );
        return page('站主操作', renderOwnerOpsPage(board));
      }
      return Response.json({ error: 'not_found' }, { status: 404, headers });
    }

    if (request.method !== 'POST') {
      return Response.json({ error: 'not_found' }, { status: 404, headers });
    }
    if (!actor.canWrite || request.headers.get('Origin') !== url.origin) {
      return Response.json({ error: 'forbidden' }, { status: 403, headers });
    }

    const retryMatch = retryPath.exec(url.pathname);
    if (retryMatch) {
      const id = Number(retryMatch[1]);
      if (!Number.isSafeInteger(id)) return Response.json({ error: 'invalid_submission' }, { status: 400, headers });
      const result = await retryAdminSubmission(db, { id, requestId: retryMatch[2]!, subject: actor.subject });
      if (request.headers.get('Accept')?.includes('text/html')) {
        if (result === 'conflict') return errorPage('无法重新入队', '队列状态已变更，或该记录不能重试。', '/admin/');
        return back('/admin/', result === 'replayed' ? 'replayed' : 'retried');
      }
      return Response.json({ result }, { status: result === 'conflict' ? 409 : result === 'queued' ? 201 : 200, headers });
    }

    const form = await readAdminForm(request);
    if (!form) return errorPage('表单无效', '表单内容无法解析，或超过允许的大小。', '/admin/');
    const requestId = requestIdOf(form);
    if (!requestId) return errorPage('请求无效', '缺少请求编号，请刷新页面重试。', '/admin/');

    if (url.pathname === '/admin/sites/status') {
      const result = await setSiteStatus(db, {
        requestId,
        subject: actor.subject,
        domain: form.get('domain') ?? '',
        status: (form.get('status') ?? '').trim(),
        reason: form.get('reason') ?? '',
      });
      if (result === 'conflict') {
        return errorPage('状态未更新', '域名不存在、状态未变化，或原因不符合要求（必填 1–200 字）。', '/admin/sites');
      }
      return back('/admin/sites', result === 'replayed' ? 'replayed' : 'site_status_updated');
    }

    if (url.pathname === '/admin/rescan') {
      const parsed = parseRescanDomains(form.get('domains') ?? '');
      if ('error' in parsed) return errorPage('重扫未入队', parsed.error, '/admin/rescan');
      const outcome = await enqueueAdminRescan(db, {
        requestId,
        subject: actor.subject,
        domains: parsed.domains,
      });
      if (outcome.result === 'conflict') {
        return errorPage(
          '重扫未入队',
          outcome.blocked.length > 0
            ? `以下域名 30 分钟内已入队或仍在队列中：${outcome.blocked.join('、')}`
            : '域名不合法，或该请求编号已被占用。',
          '/admin/rescan',
        );
      }
      if (outcome.result === 'replayed') return back('/admin/rescan', 'replayed');
      // Best-effort: the queue rows are already committed, a missing or failed
      // token only means the daily/manual drain picks them up later.
      const dispatch = await dispatchScanQueue(env.GITHUB_DISPATCH_TOKEN, fetchImpl);
      return page('重扫已入队', renderRescanResult(outcome.enqueued, outcome.blocked, dispatch));
    }

    if (url.pathname === '/admin/content/claims') {
      // A row button decides exactly that row; the checkboxes plus the
      // select decide a batch. Nothing else is accepted.
      const publishId = form.get('publish_id');
      const rejectId = form.get('reject_id');
      let claimIds: number[];
      let decision: 'publish' | 'reject';
      if (publishId !== null || rejectId !== null) {
        if (publishId !== null && rejectId !== null) {
          return errorPage('审核未执行', '一次只能决定一条声明。', '/admin/content');
        }
        const raw = (publishId ?? rejectId ?? '').trim();
        const id = Number(raw);
        if (!Number.isSafeInteger(id) || id < 1) {
          return errorPage('审核未执行', '声明编号不合法。', '/admin/content');
        }
        claimIds = [id];
        decision = publishId !== null ? 'publish' : 'reject';
      } else {
        const ids = claimIdsOf(form);
        if (ids === null) return errorPage('审核未执行', '选中的声明编号不合法。', '/admin/content');
        const chosen = (form.get('decision') ?? '').trim();
        if (chosen !== 'publish' && chosen !== 'reject') {
          return errorPage('审核未执行', '没有选择审核决定。', '/admin/content');
        }
        claimIds = ids;
        decision = chosen;
      }
      const result = await moderateClaims(db, { requestId, subject: actor.subject, claimIds, decision });
      if (result.result === 'conflict') return errorPage('审核未执行', '选择的声明不合法，或没有待审声明。', '/admin/content');
      return back('/admin/content', result.result === 'replayed' ? 'replayed' : 'claims_applied');
    }

    if (url.pathname === '/admin/content/claims/unpublish') {
      // One claim per form; the typed confirmation has to repeat the claim's
      // domain (or `claim:<id>` when it has none) before anything is hidden.
      const claimId = Number((form.get('claim_id') ?? '').trim());
      if (!Number.isSafeInteger(claimId) || claimId < 1) {
        return errorPage('撤下未执行', '声明编号不合法。', '/admin/content');
      }
      const result = await unpublishClaim(db, {
        requestId,
        subject: actor.subject,
        claimId,
        confirm: form.get('confirm') ?? '',
      });
      if (result.result === 'conflict') {
        return errorPage('撤下未执行', '确认不匹配，或该声明不是已发布状态。', '/admin/content');
      }
      return back('/admin/content', result.result === 'replayed' ? 'replayed' : 'claim_unpublished');
    }

    if (url.pathname === '/admin/content/submissions/reject') {
      const submissionId = Number((form.get('submission_id') ?? '').trim());
      if (!Number.isSafeInteger(submissionId) || submissionId < 1) {
        return errorPage('拒绝未执行', '提交编号不合法。', '/admin/content');
      }
      const result = await rejectSubmission(db, {
        requestId,
        subject: actor.subject,
        submissionId,
        confirm: form.get('confirm') ?? '',
      });
      if (result.result === 'conflict') {
        return errorPage('拒绝未执行', '确认不匹配，或该提交已不在待扫状态（只有 queued / pending 可拒绝）。', '/admin/content');
      }
      return back('/admin/content', result.result === 'replayed' ? 'replayed' : 'submission_rejected');
    }

    if (url.pathname === '/admin/content/verified/revoke') {
      const result = await revokeVerifiedSite(db, {
        requestId,
        subject: actor.subject,
        domain: form.get('domain') ?? '',
        confirm: form.get('confirm') ?? '',
      });
      if (result.result === 'conflict') {
        return errorPage('撤销未执行', '确认不匹配，或该站点当前不是 verified 状态。', '/admin/content');
      }
      return back('/admin/content', result.result === 'replayed' ? 'replayed' : 'verified_revoked');
    }

    if (url.pathname === '/admin/content/title') {
      const result = await setSiteTitle(db, {
        requestId,
        subject: actor.subject,
        domain: form.get('domain') ?? '',
        title: form.get('title') ?? '',
      });
      if (result.result === 'conflict') {
        return errorPage('标题未保存', '域名不存在、标题为空或超过 200 字，或标题没有变化。', '/admin/content');
      }
      return back('/admin/content', result.result === 'replayed' ? 'replayed' : 'site_title_updated');
    }

    if (url.pathname === '/admin/content/title/clear') {
      const result = await setSiteTitle(db, {
        requestId,
        subject: actor.subject,
        domain: form.get('domain') ?? '',
        title: '',
        clear: true,
      });
      if (result.result === 'conflict') {
        return errorPage('覆盖未清除', '域名不存在，或该站点本来就没有标题覆盖。', '/admin/content');
      }
      return back('/admin/content', result.result === 'replayed' ? 'replayed' : 'site_title_cleared');
    }

    if (url.pathname === '/admin/content/owners/unbind') {
      const result = await unbindOwnerEmail(db, {
        requestId,
        subject: actor.subject,
        domain: form.get('domain') ?? '',
        confirm: form.get('confirm') ?? '',
      });
      if (result.result === 'conflict') {
        return errorPage('解绑未执行', '确认不匹配，或该域名没有已登记的邮箱绑定。', '/admin/content/owners');
      }
      return back('/admin/content/owners', result.result === 'replayed' ? 'replayed' : 'owner_unbound');
    }

    if (url.pathname === '/admin/content/owners/notify') {
      const rawNotify = (form.get('notify') ?? '').trim();
      if (rawNotify !== '0' && rawNotify !== '1') {
        return errorPage('通知开关未保存', '没有选择通知状态。', '/admin/content/owners');
      }
      const result = await setOwnerNotify(db, {
        requestId,
        subject: actor.subject,
        domain: form.get('domain') ?? '',
        notify: rawNotify === '1',
      });
      if (result.result === 'conflict') {
        return errorPage('通知开关未保存', '域名不合法，或该域名没有已登记的邮箱绑定。', '/admin/content/owners');
      }
      return back('/admin/content/owners', result.result === 'replayed' ? 'replayed' : 'owner_notify_updated');
    }

    if (url.pathname === '/admin/content/owners/lifecycle') {
      // Red lines: origin + canWrite above, request id claimed in the same
      // batch, `changes` is always 0 on a write view — `landedCount` inside
      // revokeOwnerLifecycle reads the audit row back.
      const result = await revokeOwnerLifecycle(db, {
        domain: form.get('domain') ?? '',
        kind: form.get('kind') ?? '',
        requestId,
        subject: actor.subject,
      });
      if (result.result === 'conflict') {
        return errorPage('撤销未执行', '域名不合法、类型不正确，或该域名没有可撤销的未使用记录 / 进行中的换绑。', '/admin/content/owners');
      }
      return back('/admin/content/owners', result.result === 'replayed' ? 'replayed' : 'owner_lifecycle_revoked');
    }

    if (url.pathname === '/admin/content/reclassify') {
      const domains = domainsOf(form);
      if (domains.length === 0) {
        return errorPage('重分类未执行', '没有选择要重分类的站点。', '/admin/content');
      }
      const result = await reclassifySites(db, {
        requestId,
        subject: actor.subject,
        domains,
        categorySlug: (form.get('category') ?? '').trim(),
      });
      if (result.result === 'conflict') {
        return errorPage('重分类未执行', '域名或分类不合法，或一次超过 40 个域名。', '/admin/content');
      }
      return back('/admin/content', result.result === 'replayed' ? 'replayed' : 'reclassified');
    }

    if (url.pathname === '/admin/content/tickets') {
      const result = await createCorrectionTicket(db, {
        requestId,
        subject: actor.subject,
        domain: (form.get('domain') ?? '').trim(),
        kind: (form.get('kind') ?? '').trim(),
        detail: (form.get('detail') ?? '').trim(),
      });
      if (result.result === 'conflict') return errorPage('工单未创建', '域名、类型或说明不符合要求。', '/admin/content');
      return back('/admin/content', result.result === 'replayed' ? 'replayed' : 'ticket_created');
    }

    const closeMatch = closeTicketPath.exec(url.pathname);
    if (closeMatch) {
      const ticketId = Number(closeMatch[1]);
      const status = (form.get('status') ?? '').trim();
      if (status !== 'resolved' && status !== 'dismissed') {
        return errorPage('工单未关闭', '没有选择处理结果。', '/admin/content');
      }
      const result = await closeCorrectionTicket(db, { requestId, subject: actor.subject, ticketId, status });
      if (result.result === 'conflict') return errorPage('工单未关闭', '工单不存在或已经关闭。', '/admin/content');
      return back('/admin/content', result.result === 'replayed' ? 'replayed' : 'ticket_closed');
    }

    if (url.pathname === '/admin/commercial/pro/revoke') {
      const result = await revokeProForDomain(db, {
        requestId,
        subject: actor.subject,
        domain: (form.get('domain') ?? '').trim(),
      });
      if (result.result === 'conflict') {
        return errorPage('撤销未执行', '域名不合法，或该站点没有 Pro 期限。', '/admin/commercial');
      }
      return back('/admin/commercial', result.result === 'replayed' ? 'replayed' : 'pro_revoked');
    }

    if (url.pathname === '/admin/commercial/api-key/revoke') {
      const result = await revokeApiKeyForDomain(db, {
        requestId,
        subject: actor.subject,
        domain: (form.get('domain') ?? '').trim(),
        keyHash: (form.get('key_hash') ?? '').trim(),
      });
      if (result.result === 'conflict') {
        return errorPage('吊销未执行', '密钥不存在，或它属于另一个站点。', '/admin/commercial');
      }
      return back('/admin/commercial', result.result === 'replayed' ? 'replayed' : 'apikey_revoked');
    }

    if (url.pathname === '/admin/commercial/api-key/issue') {
      const result = await issueApiKeyForDomain(db, {
        requestId,
        subject: actor.subject,
        domain: (form.get('domain') ?? '').trim(),
      });
      if (result.result === 'conflict') {
        return errorPage('发放未执行', '域名不合法，或该请求编号已用过。', '/admin/commercial');
      }
      if (result.result === 'replayed') return back('/admin/commercial', 'replayed');
      // The plaintext exists exactly once — on this page. The database only
      // holds its SHA-256, so this answer is the operator's one copy.
      return page('机器密钥已发放', h`${adminNav('/admin/commercial')}
        ${adminAlert('warn', '明文只显示这一次：AFR 只保存哈希，关掉此页后无法再取回。请立即复制并转交站点负责人。')}
        <p class="mono" style="word-break:break-all">${result.key ?? ''}</p>
        <p><a href="/admin/commercial">返回商业化面板</a></p>`);
    }

    if (url.pathname === '/admin/commercial/api/revoke') {
      const result = await revokeApiPlanForDomain(db, {
        requestId,
        subject: actor.subject,
        domain: (form.get('domain') ?? '').trim(),
      });
      if (result.result === 'conflict') {
        return errorPage('撤销未执行', '域名不合法，或该站点没有 Data API 权益。', '/admin/commercial');
      }
      return back('/admin/commercial', result.result === 'replayed' ? 'replayed' : 'api_revoked');
    }

    if (url.pathname === ADS_ADMIN_PATH) {
      const result = await moderateAd(db, {
        requestId, subject: actor.subject, id: Number(form.get('id')),
        decision: form.get('decision') ?? '', startsAt: form.get('starts_at')?.trim(), note: form.get('note'),
      });
      if (result.result === 'conflict') return errorPage('广告操作未执行', result.error, '/admin/commercial');
      return back('/admin/commercial', result.result === 'replayed' ? 'replayed' : 'ad_moderated');
    }

    if (url.pathname === AD_REPORT_CLOSE_PATH) {
      const result = await closeAdReport(db, {
        // The form's UUID, namespaced the way the console marks its own requests.
        requestId: `admin:${requestId}`, subject: actor.subject,
        reportId: Number(form.get('report_id')),
        decision: form.get('decision') ?? '', note: form.get('note'),
      });
      if (result.result === 'conflict') return errorPage('举报结案未执行', result.error, '/admin/commercial');
      return back('/admin/commercial', result.result === 'replayed' ? 'replayed' : 'ad_report_closed');
    }

    if (url.pathname === '/admin/commercial/order/resolve') {
      const decision = (form.get('decision') ?? '').trim();
      if (decision !== 'confirm' && decision !== 'cancel') {
        return errorPage('处置未执行', '没有选择处置决定。', '/admin/commercial');
      }
      const result = await resolveReviewOrder(db, {
        requestId,
        subject: actor.subject,
        orderId: (form.get('order_id') ?? '').trim(),
        decision,
      }, { env, fetchImpl });
      if (result.result === 'conflict') {
        return errorPage('处置未执行',
          result.error ?? '订单不存在，或它当前不是待复核（review）状态。', '/admin/commercial');
      }
      return back('/admin/commercial', result.result === 'replayed' ? 'replayed'
        : decision === 'confirm' ? 'billing_review_confirmed' : 'billing_review_cancelled');
    }

    if (url.pathname === '/admin/commercial/promo/decide') {
      const result = await moderatePromo(db, {
        requestId, subject: actor.subject, id: Number(form.get('id')),
        decision: form.get('decision') ?? '', note: form.get('note'),
        confirm: form.get('confirm') ?? undefined,
      });
      if (result.result === 'conflict') return errorPage('推广操作未执行', result.error, '/admin/commercial');
      return back('/admin/commercial', result.result === 'replayed' ? 'replayed' : 'promo_moderated');
    }

    if (url.pathname === '/admin/commercial/sales') {
      const result = await writeSalesSwitches(db, {
        requestId,
        subject: actor.subject,
        ads: form.get('ads_sales'),
        paid: form.get('paid_sales'),
      });
      if (result.result === 'conflict') {
        return errorPage('售卖开关未保存', result.error ?? '两个开关都必须是开或关。', '/admin/commercial');
      }
      return back('/admin/commercial', result.result === 'replayed' ? 'replayed' : 'sales_switches_saved');
    }

    if (url.pathname === '/admin/commercial/ad-prices') {
      const amounts: Record<string, unknown> = {};
      for (const slot of AD_PRICE_SLOTS) amounts[slot] = form.get(`amount_${slot}`);
      const result = await writeAdPrices(db, { requestId, subject: actor.subject, amounts });
      if (result.result === 'conflict') {
        return errorPage('广告价目未保存', result.error ?? '单价必须是 1–10000 的整数。', '/admin/commercial');
      }
      return back('/admin/commercial', result.result === 'replayed' ? 'replayed' : 'ad_prices_saved');
    }

    if (url.pathname === '/admin/commercial/charity/record') {
      const result = await recordCharityDonation(db, {
        requestId, subject: actor.subject,
        amount: form.get('amount') ?? '', txHash: form.get('tx_hash') ?? '',
        beneficiary: form.get('beneficiary') ?? '', note: form.get('note'),
      });
      if (result.result === 'conflict') return errorPage('捐赠登记未执行', result.error, '/admin/commercial');
      return back('/admin/commercial', result.result === 'replayed' ? 'replayed' : 'donation_recorded');
    }

    if (url.pathname === '/admin/scoring') {
      const result = await publishScoringRelease(db, {
        requestId, subject: actor.subject,
        engineVersion: form.get('engine_version') ?? '', notes: form.get('notes') ?? '',
      });
      if (result.result === 'conflict') return errorPage('发布未执行', result.error, '/admin/scoring');
      return back('/admin/scoring', result.result === 'replayed' ? 'replayed' : 'scoring_published');
    }

    if (url.pathname === '/admin/monitor/notify/retry') {
      // Red lines: origin + canWrite checked above, request id claimed in the
      // same batch, `changes` is always 0 on a write view — `landedCount`
      // inside retryNotifyOutbox reads the audit row back.
      // Strict decimal only: Number() would happily accept '0x10' or '1e3'.
      const rawNotifyId = (form.get('notify_id') ?? '').trim();
      if (!/^\d{1,15}$/.test(rawNotifyId)) {
        return errorPage('重投未执行', '缺少通知编号，请刷新页面重试。', '/admin/monitor/notify');
      }
      const notifyId = Number(rawNotifyId);
      const result = await retryNotifyOutbox(db, {
        id: notifyId,
        requestId,
        subject: actor.subject,
      });
      if (result.result === 'conflict') {
        return errorPage('重投未执行', '通知不存在，或它当前不是失败状态（只有 failed 行可以重投）。', '/admin/monitor/notify');
      }
      return back('/admin/monitor/notify', result.result === 'replayed' ? 'replayed' : 'notify_retried');
    }

    if (url.pathname === '/admin/settings') {
      const beneficiaries = beneficiariesOf(form);
      const promoWallet = form.get('promo_wallet');
      const charityPool = form.get('charity_pool');
      if (beneficiaries === null || promoWallet === null || charityPool === null) {
        return errorPage('设置未保存', '表单缺少必填字段，请刷新页面重试。', '/admin/settings');
      }
      const result = await writeSettings(db, {
        requestId,
        subject: actor.subject,
        beneficiaries,
        promoWallet: promoWallet.trim(),
        charityPool: charityPool.trim(),
      });
      if (result.result === 'conflict') {
        return errorPage('设置未保存', result.error ?? '输入不符合要求（名单最多 5 家，地址只能含字母数字与 _ - :）。', '/admin/settings');
      }
      return back('/admin/settings', result.result === 'replayed' ? 'replayed' : 'settings_updated');
    }

    if (url.pathname === '/admin/config/aipay') {
      // Red lines: origin + canWrite above, request id claimed in the same
      // batch as the write-only view insert, read-back verified, 303 notice.
      // Verification of every newly filled API Key runs inside and aborts
      // the save (no claim, no write) when AIPAY rejects a key.
      const result = await saveAipayCredentials(db, {
        requestId, subject: actor.subject, env, form, fetchImpl,
      });
      if (result.result === 'conflict') {
        return errorPage('凭证未保存', result.error ?? '输入不合法，或 AIPAY 校验未通过。', '/admin/config/aipay');
      }
      return back('/admin/config/aipay', result.result === 'replayed' ? 'replayed' : 'aipay_config_saved');
    }

    if (url.pathname === '/admin/config/aipay/clear') {
      // Independent request id, independent audit row, independent 303.
      const result = await clearAipayCredentials(db, {
        requestId, subject: actor.subject, env,
      });
      if (result.result === 'conflict') {
        return errorPage('凭证未清除', result.error ?? '清除未执行。', '/admin/config/aipay');
      }
      return back('/admin/config/aipay', result.result === 'replayed' ? 'replayed' : 'aipay_config_cleared');
    }

    return Response.json({ error: 'not_found' }, { status: 404, headers });
  } catch (error) {
    if (error instanceof AdminAccessTemporarilyUnavailable) {
      return Response.json({ error: 'access_refreshing' }, { status: 503, headers: { ...headers, 'Retry-After': '3' } });
    }
    return Response.json({ error: 'admin_unavailable' }, { status: 503, headers });
  }
}
