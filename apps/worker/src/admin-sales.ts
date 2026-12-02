// src/admin-sales.ts — the commercial switches and the ad price list of the
// administrator console (coverage audit P1-11 / P1-12, domain C).
//
// Both writes follow the standing pattern of the console: a write-only view
// (`admin_setting_save`, whose trigger writes the audit row and the new value
// in one statement) plus the request-id claim that makes a replay
// detectable. Nothing here touches a score, a listing or a capacity — only
// two `admin_settings` rows.
//
// The values are deliberately tiny and closed:
//   ads_sales_open / paid_sales_open  the JSON strings "true" / "false"
//   ad_offer_amounts                 {"category-top":49,…} integers in 1..10000
//
// The read side (sales-switch.ts and the `ad_offers` view) is what the
// ordering paths use; this module only renders and writes.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { requestReserved, reserveRequestStatement } from './admin-audit.ts';
import { readAdOffers, type AdOffer } from './ads.ts';
import { adminField, adminForm, adminPanel, adminTable } from './admin-ui.ts';
import { readSalesSwitch, type SalesSwitchState } from './sales-switch.ts';
import type { Db, SqlParam } from './db.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** The `admin_settings` keys this board writes. */
export const SALES_SETTING_KEYS = ['ads_sales_open', 'paid_sales_open'] as const;
/** The JSON object that overrides the three sellable ad prices. */
export const AD_PRICE_SETTING_KEY = 'ad_offer_amounts';
/** The three sellable slots, each with its own price field on the form. */
export const AD_PRICE_SLOTS = ['category-top', 'search-top', 'home-supporter'] as const;
export type AdPriceSlot = typeof AD_PRICE_SLOTS[number];
/** Accepted price range (USDC, integer). Mirrored by the ad_offers view. */
export const AD_PRICE_MIN = 1;
export const AD_PRICE_MAX = 10_000;

const SLOT_LABEL: Record<AdPriceSlot, string> = {
  'category-top': '分类页置顶',
  'search-top': '搜索结果置顶',
  'home-supporter': '首页支持者',
};

/** The bindings the C domain page reads for the two switches. */
export interface SalesBoardEnv {
  ADS_SALES_OPEN?: string;
  PAID_SALES_OPEN?: string;
}

export interface SalesPriceRow {
  slot: AdPriceSlot;
  label: string;
  amount: number;
  termDays: number;
  capacity: number;
}

export interface SalesBoard {
  ads: SalesSwitchState;
  paid: SalesSwitchState;
  /** The effective prices (the ad_offers view already applies the setting). */
  prices: SalesPriceRow[];
}

export type SalesWriteResult = {
  result: 'applied' | 'replayed' | 'conflict';
  changed: string[];
  error?: string;
};

/** A switch value as the form sends it. */
type SwitchValue = 'true' | 'false';

function parseSwitchValue(value: unknown): SwitchValue | null {
  return value === 'true' || value === 'false' ? value : null;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** The C domain panel: both switches (with their source) and the prices. */
export async function readSalesBoard(db: Db, env: SalesBoardEnv): Promise<SalesBoard> {
  const [ads, paid, offers] = await Promise.all([
    readSalesSwitch(db, 'ads_sales_open', env.ADS_SALES_OPEN !== 'true'),
    readSalesSwitch(db, 'paid_sales_open', env.PAID_SALES_OPEN !== 'true'),
    readAdOffers(db),
  ]);
  const bySlot = new Map<string, AdOffer>(offers.map(offer => [offer.slot, offer]));
  const prices: SalesPriceRow[] = [];
  for (const slot of AD_PRICE_SLOTS) {
    const offer = bySlot.get(slot);
    if (!offer) continue;
    prices.push({
      slot,
      label: SLOT_LABEL[slot],
      amount: offer.amount,
      termDays: offer.term_days,
      capacity: offer.capacity,
    });
  }
  return { ads, paid, prices };
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** True when the request id is already claimed by an earlier action. */
function isReplayViolation(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  return /UNIQUE constraint failed|append-only/i.test(message);
}

/**
 * Store a set of `admin_settings` rows through the write-only view.
 *
 * Only keys whose value really changed are written, so a repeated save adds
 * no audit noise; the request id is claimed either way, so a form that
 * changed nothing still cannot act later on a value that changed in the
 * meantime. The claim and the writes travel in one `db.batch`.
 */
async function saveSettings(
  db: Db,
  input: { requestId: string; subject: string; values: { key: string; value: unknown }[] },
): Promise<SalesWriteResult> {
  const requestId = input.requestId.trim();
  const subject = input.subject.trim();
  if (!requestId || !subject) return { result: 'conflict', changed: [], error: '缺少请求标识或操作人。' };
  if (input.values.length === 0) return { result: 'conflict', changed: [], error: '没有可保存的字段。' };

  if (await requestReserved(db, requestId)) return { result: 'replayed', changed: [] };

  const keys = input.values.map(value => value.key);
  const rows = await db
    .prepare(`SELECT key, value_json FROM admin_settings WHERE key IN (${keys.map(() => '?').join(',')})`)
    .all<{ key: string; value_json: string }>(...keys);
  const stored = new Map(rows.map(row => [row.key, row.value_json]));

  const changed = input.values.filter(entry => {
    const current = stored.get(entry.key);
    if (current === undefined) return true;
    try {
      return JSON.stringify(JSON.parse(current)) !== JSON.stringify(entry.value);
    } catch {
      return true;
    }
  });

  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'settings.update', subject }),
  ];
  for (const entry of changed) {
    writes.push({
      sql: `INSERT INTO admin_setting_save (request_id, subject, key, value_json, fingerprint)
            VALUES (?, ?, ?, ?, NULL)`,
      params: [requestId, subject, entry.key, JSON.stringify(entry.value)],
    });
  }

  try {
    await db.batch(writes);
  } catch (error) {
    // A concurrent request with the same id won the race: this attempt was
    // rolled back as a whole and is reported as a replay.
    if (isReplayViolation(error) && (await requestReserved(db, requestId))) {
      return { result: 'replayed', changed: [] };
    }
    throw error;
  }
  return { result: 'applied', changed: changed.map(entry => entry.key) };
}

/**
 * Save the two sales switches. Both form fields must be the literal strings
 * `true` / `false`; anything else is refused before anything is written.
 */
export async function writeSalesSwitches(
  db: Db,
  input: { requestId: string; subject: string; ads: unknown; paid: unknown },
): Promise<SalesWriteResult> {
  const ads = parseSwitchValue(input.ads);
  const paid = parseSwitchValue(input.paid);
  if (!ads || !paid) {
    return { result: 'conflict', changed: [], error: '两个开关都必须是开或关。' };
  }
  return saveSettings(db, {
    requestId: input.requestId,
    subject: input.subject,
    values: [
      { key: 'ads_sales_open', value: ads },
      { key: 'paid_sales_open', value: paid },
    ],
  });
}

/** One price field: a plain integer string inside 1..10000. */
function parsePrice(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^\d{1,5}$/.test(text)) return null;
  const amount = Number(text);
  return Number.isInteger(amount) && amount >= AD_PRICE_MIN && amount <= AD_PRICE_MAX ? amount : null;
}

/**
 * Save the three sellable ad prices.
 *
 * Every field is required and must be an integer in 1..10000 — a single bad
 * value refuses the whole save (conflict: nothing written, no audit row).
 * The change only affects orders created afterwards: existing checkouts keep
 * the `unit_amount` they were bought at.
 */
export async function writeAdPrices(
  db: Db,
  input: { requestId: string; subject: string; amounts: Record<string, unknown> },
): Promise<SalesWriteResult> {
  const prices: Record<string, number> = {};
  for (const slot of AD_PRICE_SLOTS) {
    const amount = parsePrice(input.amounts[slot]);
    if (amount === null) {
      return {
        result: 'conflict',
        changed: [],
        error: `「${SLOT_LABEL[slot]}」的单价必须是 ${AD_PRICE_MIN}–${AD_PRICE_MAX} 的整数。`,
      };
    }
    prices[slot] = amount;
  }
  // Key order is stable so the stored JSON compares equal across saves.
  const value: Record<string, number> = {};
  for (const slot of AD_PRICE_SLOTS) value[slot] = prices[slot]!;
  return saveSettings(db, {
    requestId: input.requestId,
    subject: input.subject,
    values: [{ key: AD_PRICE_SETTING_KEY, value }],
  });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const SOURCE_LABEL: Record<SalesSwitchState['source'], string> = {
  setting: '设置表（admin_settings）',
  secret: 'Worker secret 回退',
};

function switchSelect(name: string, open: boolean): HtmlEscapedString {
  return h`<select name="${name}">
    <option value="true"${open ? h` selected` : ''}>开售</option>
    <option value="false"${open ? '' : h` selected`}>停售</option>
  </select>`;
}

/** The two panels of the C domain page (switches + prices). */
export function renderSalesPanel(board: SalesBoard, canWrite: boolean): HtmlEscapedString {
  const stateLabel = (state: SalesSwitchState): string => (state.open ? '已开售' : '已停售');
  const switchRows = [
    { label: '广告位自助购买', hint: 'ads_sales_open（ADS_SALES_OPEN）', state: board.ads },
    { label: '火把与推广', hint: 'paid_sales_open（PAID_SALES_OPEN）', state: board.paid },
  ];
  const table = adminTable(
    ['售卖面', '当前生效值', '来源', '设置键'],
    switchRows.map(row => h`<tr>
      <th scope="row">${row.label}</th>
      <td>${stateLabel(row.state)}</td>
      <td>${SOURCE_LABEL[row.state.source]}</td>
      <td><code>${row.hint}</code></td>
    </tr>`),
    'D1 设置优先：设置表里有该键就用设置表；没有设置行、值不合法或设置表读不出来时，回退到 Worker secret（默认关）。',
  );

  const switchForm = canWrite
    ? adminForm('/admin/commercial/sales', crypto.randomUUID(),
      h`${adminField('广告位自助购买', switchSelect('ads_sales', board.ads.open))}
        ${adminField('火把与推广', switchSelect('paid_sales', board.paid.open))}`,
      '保存售卖开关', '切换售卖开关（写入 admin_settings，立即生效）')
    : '';

  const priceTable = adminTable(
    ['广告位', '当前单价', '档期', '容量'],
    board.prices.map(row => h`<tr>
      <th scope="row">${row.label}</th>
      <td>${row.amount} USDC</td>
      <td>${row.termDays} 天</td>
      <td>${row.capacity}</td>
    </tr>`),
    '价目来自 ad_offers 视图（设置表优先，无设置行时是内置默认值）。',
  );

  const priceForm = canWrite && board.prices.length > 0
    ? adminForm('/admin/commercial/ad-prices', crypto.randomUUID(),
      h`${board.prices.map(row => adminField(
        `${row.label} 单价（USDC，${AD_PRICE_MIN}–${AD_PRICE_MAX}）`,
        h`<input type="number" name="amount_${row.slot}" min="${AD_PRICE_MIN}" max="${AD_PRICE_MAX}"
                 step="1" value="${row.amount}" required>`,
      ))}`,
      '保存价目', '广告价目（只影响新订单）')
    : '';

  return h`${adminPanel('售卖开关', h`${table}${switchForm}`)}
    ${adminPanel('广告价目', h`${priceTable}${priceForm}
      <p class="muted">改价只影响之后创建的订单：已存在的 ad_checkouts 保留成交时的金额与期限，不会被重新计价；容量与期限字段不在这里改。</p>`)}`;
}
