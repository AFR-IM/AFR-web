// test/scheduled-cron.test.ts — the daily run must never be mistaken for
// the ten-minute poll. `30 4 * * *` contains asterisks like every crontab,
// so an includes('*') test silently routed the daily maintenance into the
// poll branch and returned: no reconcile, no notifications, no record.
// Regression cover for the 2026-11-27/28 outage of the daily cron.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isBoardPollCron } from '../src/index.ts';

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
