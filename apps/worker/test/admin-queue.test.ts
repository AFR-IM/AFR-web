import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import {
  maskSubmitterNote,
  QUEUE_AUDIT_CSV_HEADERS,
  QUEUE_CSV_HEADERS,
  queueAuditCsvRow,
  queueCsvHeaders,
  queueCsvRow,
  readAdminQueue,
  readQueueExport,
  retryAdminSubmission,
} from '../src/admin-queue.ts';
import { toCsv } from '../src/admin-csv.ts';
import { createSqliteDb } from '../src/db.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const csvLines = (csv: string): string[] => csv.replace(/^\uFEFF/, '').split('\r\n').filter(Boolean);

const migration = readFileSync(new URL('../migrations/admin-queue.sql', import.meta.url), 'utf8');
const domainsMigration = readFileSync(new URL('../migrations/admin-domains.sql', import.meta.url), 'utf8');
const CREATED_AT = '2026-11-01T00:00:00.000Z';
const DONE_AT = '2026-11-02T00:00:00.000Z';
const request = { id: 1, requestId: 'c4bc1139-b1c5-4c78-83b9-5d41b75975ed', subject: 'access-operator' };

function addSubmission(raw: DatabaseSync, status: string, domain = 'example.com') {
  return raw.prepare(`
    INSERT INTO submissions (domain, submitter_note, source, status, created_at, done_at)
    VALUES (?, 'private submitter note', 'public', ?, ?, ?)
  `).run(domain, status, CREATED_AT, status === 'scanned' ? DONE_AT : null);
}

it('lists only bounded board rows, with oldest active backlog and joined site status', async () => {
  const { db, raw } = openSeededDb();
  addSubmission(raw, 'pending');
  addSubmission(raw, 'scanning', 'missing.example');
  for (let i = 3; i <= 60; i++) addSubmission(raw, 'queued', `q${i}.test`);
  for (let i = 0; i < 53; i++) {
    const id = Number(addSubmission(raw, 'rejected', `done${i}.test`).lastInsertRowid);
    assert.equal(await retryAdminSubmission(db, { ...request, id, requestId: crypto.randomUUID() }), 'queued');
  }
  const { recent, backlog, audit } = await readAdminQueue(db);
  assert.equal(recent.length, 50);
  assert.equal(backlog.length, 50);
  assert.equal(audit.length, 50);
  assert.equal(recent[0].domain, 'done52.test');
  assert.equal(backlog[49].domain, 'q50.test');
  assert.deepEqual({ ...backlog[0] }, {
    id: 1, domain: 'example.com', status: 'pending', source: 'public',
    created_at: CREATED_AT, done_at: null, site_status: 'active',
    priority: 0, submitter_note: 'private submitter note',
  });
  assert.equal(backlog[1].site_status, null);
  // Audit P2-22: the board rows now carry priority + submitter_note, but the
  // retry audit snapshots stay note-free (the trigger's json_object never
  // selects the column).
  assert.ok(backlog.some(row => row.submitter_note === 'private submitter note'));
  assert.ok(!JSON.stringify(audit).includes('private submitter note'));
});

it('queues once with before/after snapshots and distinguishes replay from changed input', async () => {
  const { db, raw } = openSeededDb();
  addSubmission(raw, 'scanned');
  addSubmission(raw, 'done', 'coolsite.io');
  const outcomes = await Promise.all([
    retryAdminSubmission(db, request),
    retryAdminSubmission(db, request),
    retryAdminSubmission(db, { ...request, requestId: crypto.randomUUID() }),
  ]);
  assert.deepEqual(outcomes, ['queued', 'replayed', 'conflict']);
  assert.equal(await retryAdminSubmission(db, { ...request, id: 2 }), 'conflict');
  assert.equal(await retryAdminSubmission(db, { ...request, subject: 'another-operator' }), 'conflict');
  const { backlog, audit } = await readAdminQueue(db);
  assert.equal(backlog.length, 1);
  assert.equal(audit.length, 1);
  const { site_status, priority, submitter_note, ...after } = backlog[0];
  assert.equal(site_status, 'active');
  assert.equal(priority, 0);
  // The retry trigger re-queues without copying the submitter's note.
  assert.equal(submitter_note, null);
  assert.ok(Number.isFinite(Date.parse(after.created_at!)));
  assert.deepEqual(after, {
    id: 3, domain: 'example.com', status: 'queued', source: 'on_demand', created_at: after.created_at, done_at: null,
  });
  assert.deepEqual(audit[0], {
    request_id: request.requestId, action: 'retry', subject: request.subject, created_at: after.created_at,
    before: { id: 1, domain: 'example.com', status: 'scanned', source: 'public', created_at: CREATED_AT, done_at: DONE_AT },
    after,
  });
  raw.exec("UPDATE submissions SET status = 'scanned' WHERE id = 3");
  assert.equal(await retryAdminSubmission(db, { ...request, requestId: crypto.randomUUID() }), 'conflict');
  raw.exec('DELETE FROM submissions WHERE id IN (1, 3)');
  assert.equal(await retryAdminSubmission(db, { ...request, requestId: request.requestId.toUpperCase() }), 'replayed');
  assert.equal(await retryAdminSubmission(db, { ...request, id: 2, requestId: crypto.randomUUID() }), 'queued');
});

it('rejects nonexistent and active source IDs and refuses domains with any active row', async () => {
  const { db, raw } = openSeededDb();
  addSubmission(raw, 'rejected');
  const activeId = Number(addSubmission(raw, 'queued').lastInsertRowid);
  for (const status of ['queued', 'pending', 'scanning']) {
    raw.prepare('UPDATE submissions SET status = ? WHERE id = ?').run(status, activeId);
    assert.equal(await retryAdminSubmission(db, request), 'conflict');
    assert.equal(await retryAdminSubmission(db, { ...request, id: activeId }), 'conflict');
  }
  assert.equal(await retryAdminSubmission(db, { ...request, id: 500 }), 'conflict');
  assert.equal(await retryAdminSubmission(db, { ...request, requestId: 'invalid' }), 'conflict');
  assert.equal(await retryAdminSubmission(db, { ...request, subject: ' ' }), 'conflict');
  assert.equal((await readAdminQueue(db)).audit.length, 0);
  raw.exec('DELETE FROM submissions WHERE id = 2');
  assert.equal(await retryAdminSubmission(db, request), 'queued');
});

it('rolls back the queue insert when the audit fails and safely retries the same UUID', async () => {
  const { db, raw } = openSeededDb();
  addSubmission(raw, 'scanned');
  raw.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON admin_queue_audit BEGIN
    SELECT RAISE(IGNORE);
  END;`);
  await assert.rejects(retryAdminSubmission(db, request), /audit insert required/);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM submissions').get()?.n, 1);
  assert.deepEqual((await readAdminQueue(db)).audit, []);
  raw.exec('DROP TRIGGER fail_audit');
  assert.equal(await retryAdminSubmission(db, request), 'queued');
  assert.equal(await retryAdminSubmission(db, request), 'replayed');
});

it('applies the additive migrations twice and blocks audit updates, deletes and replaces', async () => {
  // The fresh schema is the union of the additive migrations: the queue store
  // first, the domain B/D/F tables after it.
  assert.ok(SCHEMA_SQL.includes(migration), 'fresh schema must contain the queue migration');
  assert.ok(SCHEMA_SQL.includes(domainsMigration), 'fresh schema must contain the domain migration');
  const legacy = SCHEMA_SQL.replace(migration, '').replace(domainsMigration, '');
  const raw = new DatabaseSync(':memory:');
  const db = createSqliteDb(raw);
  raw.exec(legacy);
  addSubmission(raw, 'rejected');
  addSubmission(raw, 'queued', 'legacy.test');
  addSubmission(raw, 'pending', 'legacy.test'); // Existing duplicate active rows are tolerated.
  raw.exec(migration);
  raw.exec(domainsMigration);
  assert.equal(await retryAdminSubmission(db, request), 'queued');
  raw.exec(migration);
  raw.exec(domainsMigration);
  assert.equal(await retryAdminSubmission(db, request), 'replayed');
  const { audit } = await readAdminQueue(db);
  for (const sql of [
    `UPDATE admin_queue_audit SET subject = 'other'`,
    `DELETE FROM admin_queue_audit`,
    `INSERT OR REPLACE INTO admin_queue_audit SELECT * FROM admin_queue_audit`,
  ]) assert.throws(() => raw.exec(sql), /append-only/);
  assert.deepEqual((await readAdminQueue(db)).audit, audit);
  raw.close();
});

it('pages recent and backlog instead of stopping at the first 50 rows', async () => {
  const { db, raw } = openSeededDb();
  for (let i = 0; i < 60; i++) {
    raw.prepare(`
      INSERT INTO submissions (domain, submitter_note, source, status, created_at)
      VALUES (?, NULL, 'public', 'queued', ?)
    `).run(`q${i}.test`, `2026-12-01T00:00:${String(i).padStart(2, '0')}.000Z`);
  }

  const first = await readAdminQueue(db);
  assert.equal(first.recent.length, 50);
  assert.equal(first.backlog.length, 50);
  assert.deepEqual(first.pagers.recent, { page: 1, pages: 2, total: 60 });
  assert.deepEqual(first.pagers.backlog, { page: 1, pages: 2, total: 60 });
  assert.equal(first.recent[0]!.domain, 'q59.test', 'recent = created_at DESC');
  assert.equal(first.backlog[0]!.domain, 'q0.test', 'backlog = created_at ASC');

  const second = await readAdminQueue(db, { queue_recent_page: '2', queue_backlog_page: '2' });
  assert.equal(second.recent.length, 10);
  assert.equal(second.backlog.length, 10);
  assert.equal(second.pagers.recent.page, 2);
  assert.equal(second.pagers.backlog.page, 2);
  assert.equal(second.recent[0]!.domain, 'q9.test', 'page 2 continues where page 1 stopped');
  assert.equal(second.backlog[0]!.domain, 'q50.test');

  // An out-of-range page collapses into range instead of going empty.
  const beyond = await readAdminQueue(db, { queue_recent_page: '99' });
  assert.equal(beyond.pagers.recent.page, 2);
  assert.equal(beyond.recent.length, 10);
  assert.equal(beyond.audit.length, 0);
});

it('masks the submitter note like the board cell: readers, addresses, 60 chars', () => {
  assert.equal(maskSubmitterNote(null, true), '—');
  assert.equal(maskSubmitterNote(undefined, false), '—');
  assert.equal(maskSubmitterNote('a note', false), '—', 'a reader never sees the note');
  assert.equal(
    maskSubmitterNote('write to alice@example.com please', true),
    'write to a***@example.com please',
    'only the first character of the local part survives',
  );
  assert.equal(maskSubmitterNote('y'.repeat(60), true), 'y'.repeat(60), '60 characters fit');
  const long = maskSubmitterNote('y'.repeat(61), true);
  assert.equal(long.length, 61, '60 characters plus the ellipsis');
  assert.ok(long.endsWith('…'));
  const mixed = maskSubmitterNote(`alice@example.com ${'z'.repeat(80)}`, true);
  assert.ok(mixed.startsWith('a***@example.com'));
  assert.ok(mixed.endsWith('…'));
});

it('exports the three queue sections with the page columns and masks at read time', async () => {
  const { db, raw } = openSeededDb();
  addSubmission(raw, 'pending'); // id 1: example.com, note 'private submitter note'
  addSubmission(raw, 'scanned');   // id 2: example.com — not in the backlog
  raw.prepare(`
    INSERT INTO submissions (domain, submitter_note, source, status, created_at)
    VALUES (?, ?, 'public', 'queued', ?)
  `).run('mail.test', 'reach me at alice@example.com', CREATED_AT);
  raw.prepare(`
    INSERT INTO admin_queue_audit (request_id, action, submission_id, subject, created_at, before_json, after_json)
    VALUES (?, 'retry', 2, 'local:alice@example.com', ?, ?, ?)
  `).run(
    crypto.randomUUID(),
    CREATED_AT,
    JSON.stringify({ id: 2, domain: 'example.com', status: 'scanned', source: 'public', created_at: CREATED_AT, done_at: null }),
    JSON.stringify({ id: 4, domain: 'example.com', status: 'queued', source: 'on_demand', created_at: CREATED_AT, done_at: null }),
  );

  const recent = await readQueueExport(db, 'recent');
  assert.equal(recent.length, 3);
  const recentCells = recent.map(row => queueCsvRow(row, true));
  assert.ok(recentCells.every(cells => cells.length === QUEUE_CSV_HEADERS.length));
  const recentCsv = toCsv(QUEUE_CSV_HEADERS, recentCells);
  assert.ok(recentCsv.startsWith('\uFEFF'), 'the file starts with a UTF-8 BOM');
  const recentLines = csvLines(recentCsv);
  assert.deepEqual(recentLines[0]!.split(','), QUEUE_CSV_HEADERS);
  assert.equal(recentLines.length, 4, 'header plus three rows');
  assert.ok(recentCells.map(cells => cells[5]).includes('reach me at a***@example.com'),
    'the address is masked exactly like the page');
  assert.ok(!recentCsv.includes('alice@example.com'), 'the address never reaches the export verbatim');
  assert.ok(recent.map(row => queueCsvRow(row, false)).every(cells => cells[5] === '—'));

  const backlog = await readQueueExport(db, 'backlog');
  assert.equal(backlog.length, 2);
  assert.ok(backlog.every(row => row.status === 'queued' || row.status === 'pending' || row.status === 'scanning'));

  assert.deepEqual(queueCsvHeaders('audit'), QUEUE_AUDIT_CSV_HEADERS);
  const audit = await readQueueExport(db, 'audit');
  assert.equal(audit.length, 1);
  const auditCells = audit.map(queueAuditCsvRow);
  assert.ok(auditCells.every(cells => cells.length === QUEUE_AUDIT_CSV_HEADERS.length));
  const auditCsv = toCsv(QUEUE_AUDIT_CSV_HEADERS, auditCells);
  assert.ok(auditCsv.startsWith('\uFEFF'));
  const auditLines = csvLines(auditCsv);
  assert.deepEqual(auditLines[0]!.split(','), QUEUE_AUDIT_CSV_HEADERS);
  assert.equal(auditLines.length, 2, 'header plus one row');
  assert.match(auditCsv, /local:a\*\*/, 'the operator is masked exactly like the page');
  assert.ok(!auditCsv.includes('alice@example.com'));

  assert.equal((await readQueueExport(db, 'recent', 2)).length, 2);
});
