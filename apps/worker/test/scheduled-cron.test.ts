// test/scheduled-cron.test.ts — the daily run must never be mistaken for
// the ten-minute poll. `30 4 * * *` contains asterisks like every crontab,
// so an includes('*') test silently routed the daily maintenance into the
// poll branch and returned: no reconcile, no notifications, no record.
// Regression cover for the 2026-11-27/28 outage of the daily cron.
//
// Also: the board-poll failure detail must be a controlled enum — Error.name
// is writable by any caller, so an arbitrary name must never reach the
// monitoring board (same rule as the _internal/sync catch).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import worker, { isBoardPollCron, type WorkerEnv } from '../src/index.ts';
import { createD1Db, type D1Like, type D1StatementLike } from '../src/db.ts';

describe('isBoardPollCron', () => {
  it('routes the minute-stepped poll trigger to the lightweight path', () => {
    assert.equal(isBoardPollCron('*/10 * * * *'), true);
    assert.equal(isBoardPollCron('*/5 * * * *'), true);
  });

  it('never routes the daily maintenance trigger to the poll path', () => {
    assert.equal(isBoardPollCron('30 4 * * *'), false);
    assert.equal(isBoardPollCron('0 4 * * *'), false);
    assert.equal(isBoardPollCron('30 4 * * 1-5'), false);
  });

  it('fails closed for missing or malformed values', () => {
    assert.equal(isBoardPollCron(undefined), false);
    assert.equal(isBoardPollCron(null), false);
    assert.equal(isBoardPollCron(42), false);
  });
});

// ---------------------------------------------------------------------------
// The board-poll catch's `error=<name>` detail
// ---------------------------------------------------------------------------

describe('board-poll failure detail', () => {
  /** Capture the `ops_cron_runs` INSERT the catch writes; the poll's own
   * billing query throws `cause` instead of answering. */
  function fixture(cause: () => never): { d1: D1Like; rows: { job: string; status: string; detail: string | null }[] } {
    const rows: { job: string; status: string; detail: string | null }[] = [];
    const d1: D1Like = {
      prepare(sql: string): D1StatementLike {
        const stmt: D1StatementLike = {
          bind: (...params) => {
            (stmt as { bound?: unknown[] }).bound = params;
            return stmt;
          },
          all: async () => {
            if (sql.includes('FROM billing_orders')) cause();
            return { results: [] };
          },
          first: async () => null,
          run: async () => {
            if (sql.includes('INSERT INTO ops_cron_runs')) {
              const [job, status, , detail] = (stmt as { bound?: unknown[] }).bound ?? [];
              rows.push({ job: String(job), status: String(status), detail: detail == null ? null : String(detail) });
            }
            return { meta: { changes: 1, last_row_id: 1 }, results: [] } as never;
          },
        };
        return stmt;
      },
      exec: async () => undefined,
    };
    return { d1, rows };
  }

  /** Run the ten-minute trigger and wait for its waitUntil promise. */
  async function runBoardPoll(d1: D1Like): Promise<void> {
    const pending: Promise<unknown>[] = [];
    const env = { DB: d1 } as WorkerEnv;
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} };
    await worker.scheduled({ cron: '*/10 * * * *' } as ScheduledController, env, ctx as unknown as ExecutionContext);
    await Promise.all(pending);
  }

  it("maps an arbitrary Error.name to Unknown so only whitelisted names reach the board", async () => {
    const { d1, rows } = fixture(() => {
      const e = new Error('poll exploded: SUPER_SECRET_MARKER');
      e.name = 'InjectedWhatever';
      throw e;
    });
    await runBoardPoll(d1);

    assert.equal(rows.length, 1, 'a thrown poll always leaves a trace');
    assert.equal(rows[0]!.job, 'board-poll');
    assert.equal(rows[0]!.status, 'failed');
    assert.equal(rows[0]!.detail, 'error=Unknown');
    assert.ok(!rows[0]!.detail!.includes('InjectedWhatever'), 'detail must not carry an arbitrary name');
    assert.ok(!rows[0]!.detail!.includes('SUPER_SECRET_MARKER'), 'detail must not carry the raw message');
  });

  it('keeps a whitelisted standard error name in the detail code', async () => {
    const { d1, rows } = fixture(() => {
      throw new TypeError('poll exploded: SUPER_SECRET_MARKER');
    });
    await runBoardPoll(d1);

    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.detail, 'error=TypeError');
    assert.ok(!rows[0]!.detail!.includes('SUPER_SECRET_MARKER'), 'detail must not carry the raw message');
  });
});
