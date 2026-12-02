// src/sales-switch.ts — the two sales switches, resolved from D1 first.
//
// The switches decide what can be bought: `ads_sales_open` gates the
// self-serve sponsorship board, `paid_sales_open` gates the torch and promo
// boards. Both live in `admin_settings` so an operator can stop a sale from
// the console (write-only view + audit + request-id claim, see admin-sales.ts)
// instead of replacing a Worker secret and deploying.
//
// Resolution order — one row, one decision:
//   1. a valid `admin_settings` row for the key wins, whatever the secret says;
//   2. otherwise the Worker secret decides (the pre-existing behaviour, so a
//      deployment that says nothing still sells nothing);
//   3. an unreadable settings table behaves like "no row": the read failure
//      falls back to the secret instead of closing or opening a board on the
//      strength of an observation error.
//
// The fallback argument is spelled the way the boards have always spelled the
// rule — `env.PAID_SALES_OPEN !== 'true'` (and the ads twin) means closed —
// so the fail-closed default stays visible at every call site.

import type { Db } from './db.ts';

/** The two switch rows of `admin_settings`. */
export type SalesSwitchKey = 'ads_sales_open' | 'paid_sales_open';

/** The state a switch resolves to, plus where the answer came from. */
export interface SalesSwitchState {
  open: boolean;
  /** `setting` = the D1 row decided; `secret` = the Worker secret decided
   * (no row, an unparseable value, or an unreadable table). */
  source: 'setting' | 'secret';
}

/** Read a stored switch: `true`/`false` (JSON string or boolean), else null. */
function parseStoredSwitch(valueJson: string): boolean | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(valueJson);
  } catch {
    return null;
  }
  if (parsed === 'true' || parsed === true) return true;
  if (parsed === 'false' || parsed === false) return false;
  return null;
}

/**
 * Resolve one switch.
 *
 * `secretClosed` is the Worker secret read as "is sales closed" — pass
 * `env.PAID_SALES_OPEN !== 'true'` (or the ads twin). Any error while reading
 * `admin_settings` is logged without values and treated as "no row", so a
 * broken read never flips a board on its own.
 */
export async function readSalesSwitch(
  db: Db,
  key: SalesSwitchKey,
  secretClosed: boolean,
): Promise<SalesSwitchState> {
  try {
    const row = await db
      .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
      .get<{ value_json: string }>(key);
    const open = row ? parseStoredSwitch(row.value_json) : null;
    if (open !== null) return { open, source: 'setting' };
  } catch (error) {
    console.warn(
      `sales switch ${key}: admin_settings unreadable, using the worker secret `
      + `(${error instanceof Error ? error.message : String(error)})`,
    );
  }
  return { open: !secretClosed, source: 'secret' };
}
