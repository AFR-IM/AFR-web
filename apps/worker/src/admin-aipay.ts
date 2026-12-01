// src/admin-aipay.ts — the read-only AIPAY merchant verification of the
// administrator console (SSOT item 18, domain F; coverage audit P1-4).
//
// The console can already SET two receiving addresses (PROMO_WALLET and
// CHARITY_POOL) but it never SAW the address the AIPAY merchants really pay
// to: the main merchant's recipient (every Pro and ad order) was invisible,
// and a changed recipient on the charity/promo merchants only surfaced as a
// `wallet_mismatch` 503 at the moment a real order was attempted.
//
// This module closes that gap with a pure read:
//   - `describeAipaySlots` builds the three merchant slots from the bindings
//     alone (no network call, safe to render on every page load),
//   - `verifyAipaySlots` pulls each CONFIGURED merchant's profile on demand,
//     in parallel, bounded by one overall timeout, and classifies the result.
//
// Redline: this is a read — no database write, no audit row, no request-id
// claim. The console's write redline binds mutations only, and a verification
// must never leave a trace in the ledger. AIPAY keys are Worker secrets: they
// are only ever used server-side and are never rendered.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { getAipayMerchantProfile, type AipayEnv } from './aipay.ts';
import { adminAlert, adminNav, adminPanel, adminTable } from './admin-ui.ts';
import { sameWalletAddress } from './torch.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** The bindings this board reads: the main AIPAY key plus the two board
 * merchant keys. `AipayEnv` already carries the main key and the base URL. */
export interface AipayBoardEnv extends AipayEnv {
  AIPAY_CHARITY_API_KEY?: string;
  AIPAY_PROMO_API_KEY?: string;
}

/** The two stored addresses a fetched recipient can be compared against. */
export interface AipayStoredAddresses {
  promoWallet: string;
  charityPool: string;
}

/**
 * The state of one merchant slot.
 *
 *   - `unverified`      — the page was rendered without pulling the profile.
 *   - `not_configured`  — the secret is missing: no request is ever sent.
 *   - `ok`              — fetched, and (for the two board merchants) equal to
 *                         the address stored in the settings.
 *   - `mismatch`        — fetched, but different from the stored address: an
 *                         order would fail closed with `wallet_mismatch`.
 *   - `failed`          — configured, but AIPAY could not be reached.
 */
export type AipaySlotStatus = 'unverified' | 'not_configured' | 'ok' | 'mismatch' | 'failed';

export interface AipaySlot {
  id: 'main' | 'charity' | 'promo';
  /** The Chinese slot name shown in the first column. */
  label: string;
  /** What this merchant collects, in one line. */
  usage: string;
  keyName: 'AIPAY_API_KEY' | 'AIPAY_CHARITY_API_KEY' | 'AIPAY_PROMO_API_KEY';
  /** The settings key compared against, or null when no setting exists. */
  settingKey: 'charity_pool' | 'promo_wallet' | null;
  /** The stored comparison address ('' when unset, or for the main slot). */
  storedAddress: string;
  configured: boolean;
  shopName: string | null;
  recipientAddress: string | null;
  status: AipaySlotStatus;
}

interface SlotDef {
  id: AipaySlot['id'];
  label: string;
  usage: string;
  keyName: AipaySlot['keyName'];
  settingKey: AipaySlot['settingKey'];
}

/** The three merchant slots, main first. The setting keys must stay equal to
 * `SETTING_CHARITY_POOL` / `SETTING_PROMO_WALLET` in admin-settings.ts (they
 * cannot be imported here: the settings board imports this module). */
const SLOTS: SlotDef[] = [
  { id: 'main', label: '主商户（Pro / 广告）', usage: 'Pro 订阅与广告订单收款', keyName: 'AIPAY_API_KEY', settingKey: null },
  { id: 'charity', label: '公益商户（火把）', usage: '火把 Torch Boost 订单收款', keyName: 'AIPAY_CHARITY_API_KEY', settingKey: 'charity_pool' },
  { id: 'promo', label: '推广商户', usage: '站长推广订单收款', keyName: 'AIPAY_PROMO_API_KEY', settingKey: 'promo_wallet' },
];

/** One overall bound for the verification: each profile call carries its own
 * 8 s abort (aipay.ts), and the three run in parallel, so the endpoint can
 * never take longer than this no matter how AIPAY behaves. */
const PROFILE_TIMEOUT_MS = 8000;

function apiKeyOf(env: AipayBoardEnv, keyName: AipaySlot['keyName']): string | undefined {
  return keyName === 'AIPAY_API_KEY' ? env.AIPAY_API_KEY
    : keyName === 'AIPAY_CHARITY_API_KEY' ? env.AIPAY_CHARITY_API_KEY
      : env.AIPAY_PROMO_API_KEY;
}

function storedOf(def: SlotDef, stored: AipayStoredAddresses): string {
  if (def.settingKey === 'charity_pool') return stored.charityPool;
  if (def.settingKey === 'promo_wallet') return stored.promoWallet;
  return '';
}

/**
 * The three slots described from the bindings alone — zero network traffic,
 * so it is safe to render on the settings page on every load. A slot whose
 * secret is missing is already final (`not_configured`); the others are
 * `unverified` until `verifyAipaySlots` runs.
 */
export function describeAipaySlots(env: AipayBoardEnv, stored: AipayStoredAddresses): AipaySlot[] {
  return SLOTS.map((def) => {
    const configured = !!apiKeyOf(env, def.keyName)?.trim();
    return {
      id: def.id,
      label: def.label,
      usage: def.usage,
      keyName: def.keyName,
      settingKey: def.settingKey,
      storedAddress: storedOf(def, stored),
      configured,
      shopName: null,
      recipientAddress: null,
      status: configured ? 'unverified' : 'not_configured',
    };
  });
}

/** `null` when the answer did not arrive in time. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    promise,
    new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), ms);
      // Workers have no `unref`, Node (tests) does — releasing the timer
      // keeps a late resolution from holding the process open.
      (timer as unknown as { unref?: () => void }).unref?.();
    }),
  ]);
}

/**
 * The three slots with every configured merchant's profile pulled.
 *
 * Slots without a secret short-circuit to `not_configured` and never touch
 * the network. The configured ones are queried in parallel, each bounded by
 * the same overall timeout, so one unreachable merchant never delays the
 * others and the whole verification stays inside 8 s.
 */
export async function verifyAipaySlots(
  env: AipayBoardEnv,
  stored: AipayStoredAddresses,
  fetchImpl: typeof fetch = fetch,
): Promise<AipaySlot[]> {
  const slots = describeAipaySlots(env, stored);
  return Promise.all(slots.map(async (slot) => {
    if (!slot.configured) return slot;
    const profile = await withTimeout(
      getAipayMerchantProfile({ ...env, AIPAY_API_KEY: apiKeyOf(env, slot.keyName) }, fetchImpl),
      PROFILE_TIMEOUT_MS,
    );
    if (!profile) return { ...slot, status: 'failed' as const };
    const recipient = profile.recipientAddress ?? '';
    // The main merchant has no stored address to compare against (X12 only
    // publishes the two board pools), so it reports "fetched"; the two board
    // merchants fail closed exactly like their order paths do.
    const status: AipaySlotStatus = slot.settingKey === null
      ? 'ok'
      : (recipient && sameWalletAddress(recipient, slot.storedAddress) ? 'ok' : 'mismatch');
    return { ...slot, shopName: profile.shopName, recipientAddress: recipient, status };
  }));
}

interface StatusView {
  icon: string;
  text: string;
  color: string;
}

/** The status cell: icon + Chinese text + colour, so the meaning survives a
 * colour-blind read and a monochrome print. */
function statusView(slot: AipaySlot): StatusView {
  switch (slot.status) {
    case 'not_configured':
      return { icon: '⚠️', text: `未配置 ${slot.keyName}`, color: 'var(--warn)' };
    case 'ok':
      return slot.settingKey === null
        ? { icon: '✅', text: '已获取', color: 'var(--ok)' }
        : { icon: '✅', text: '与已存设置一致', color: 'var(--ok)' };
    case 'mismatch':
      return { icon: '❌', text: '不一致 · wallet_mismatch 风险', color: 'var(--danger)' };
    case 'failed':
      return { icon: '⚠️', text: '获取失败 · 无法核验', color: 'var(--warn)' };
    default:
      return { icon: '○', text: '未核验', color: 'var(--text-3)' };
  }
}

/**
 * The verification block: a warning line when something is wrong, then the
 * three-slot table. The addresses are public by nature (the charity pool is
 * published on /charity), so they are shown in full — never masked.
 */
export function renderAipaySlots(slots: AipaySlot[], fetchedAt?: string): HtmlEscapedString {
  const mismatched = slots.filter((slot) => slot.status === 'mismatch');
  const failed = slots.filter((slot) => slot.status === 'failed');
  const alerts = mismatched.length
    ? adminAlert('error', `收款地址不一致：${mismatched.map((slot) => slot.label).join('、')}的 AIPAY 实收地址与后台已存设置不同，下单会被 fail-closed 拒绝（wallet_mismatch）。请先核对再继续售卖。`)
    : failed.length
      ? adminAlert('warn', `无法核验：${failed.map((slot) => slot.label).join('、')}的商户资料拉取失败（AIPAY 不可达或返回异常），请稍后重试。`)
      : '';
  const rows = slots.map((slot) => {
    const view = statusView(slot);
    return h`<tr>
      <th scope="row">${slot.label}</th>
      <td>${slot.usage}</td>
      <td><code>${slot.keyName}</code></td>
      <td>${slot.settingKey
        ? h`<code>${slot.storedAddress || '（未设置）'}</code>`
        : h`<span class="muted">（无对应设置项）</span>`}</td>
      <td>${slot.shopName ?? '—'}</td>
      <td>${slot.recipientAddress ? h`<code>${slot.recipientAddress}</code>` : '—'}</td>
      <td><span style="color:${view.color}">${view.icon} ${view.text}</span></td>
    </tr>`;
  });
  const caption = fetchedAt
    ? `三个 AIPAY 商户槽位 · 核验时间 ${fetchedAt} · 地址为公开公示性质，完整显示。`
    : '三个 AIPAY 商户槽位 · 尚未核验（点下方按钮才实时拉取，页面加载不请求 AIPAY）。';
  return h`${alerts}${adminTable(['商户槽位', '用途', '密钥', '已存设置地址', '店名', '收款地址', '状态'], rows, caption)}`;
}

/**
 * The `/admin/aipay-profiles` body: navigation (the F domain stays the
 * current one), the verified table, and the two links — re-verify (a plain
 * GET form, the console ships no script) and back to the settings page.
 */
export function renderAipayVerificationPage(slots: AipaySlot[], fetchedAt: string): HtmlEscapedString {
  return h`${adminNav('/admin/settings')}
    ${adminPanel('三个商户槽位与核验结果', h`${renderAipaySlots(slots, fetchedAt)}
      <p class="muted">核验为纯读操作：不修改任何设置、不写审计、不占请求号。密钥只在服务端使用，不会显示。</p>
      <form method="get" action="/admin/aipay-profiles">
        <button type="submit" class="btn-primary">重新核验</button>
      </form>
      <p><a href="/admin/settings">返回设置</a></p>`)}`;
}
