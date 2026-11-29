import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { runDirectoryBackfill } from './d1-directory-backfill.mjs';

export async function syncRelease({ dates, dataSha, requestPage, log = console.log, pause = delay }) {
  if (!/^[0-9a-f]{40}$/.test(dataSha ?? '')) throw new Error('Expected the checked-out data commit');
  for (const date of dates) {
    let offset = 0;
    for (;;) {
      let page;
      // The production worker answers an occasional 503 under a sustained
      // walk (bursts last minutes); a three-attempt budget killed two runs
      // mid-walk. Ride the burst out, and keep the body so a real failure
      // is diagnosable instead of a bare status.
      const attempts = 25;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          page = await requestPage({ date, dataSha, offset });
          if (page?.dataSha !== dataSha || page.date !== date || page.offset !== offset) {
            throw new Error('sync response does not match requested commit/date/offset');
          }
          if (page.errors !== 0 || page.ok !== true) {
            throw new Error(`snapshot failures: first=${JSON.stringify(page.firstError ?? null)} paths=${JSON.stringify(page.failedPaths ?? [])}`);
          }
          if (page.nextOffset !== null && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset)) {
            throw new Error('sync cursor did not advance');
          }
          break;
        } catch (err) {
          const message = `${dataSha} ${date}@${offset}, attempt ${attempt}/${attempts}: ${err.message}`;
          // The daily D1 quota is not transient: every write fails until
          // 00:00 UTC, so burn neither the retry budget nor the log on it.
          if (/exceeded D1's free tier daily/i.test(err.message)) throw new Error(message, { cause: err });
          if (attempt === attempts) throw new Error(message, { cause: err });
          log(message);
          await pause(Math.min(30_000, 5_000 * attempt) + Math.floor(Math.random() * 3_000));
        }
      }
      log(`${date}@${offset}: ${page.scans} synced, ${page.skipped} skipped, next=${page.nextOffset ?? 'done'}`);
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    }
  }
}

async function snapshotDates(root) {
  const files = await readdir(root, { recursive: true });
  return [...new Set(files.filter((file) => /^\d{4}\/\d{2}\/\d{2}\/[^/]+\.json$/.test(file))
    .map((file) => file.slice(0, 10)))].sort().reverse();
}

async function main() {
  const { DATA_SHA: dataSha, QUEUE_TOKEN: token } = process.env;
  if (!token) throw new Error('QUEUE_TOKEN is required');
  const dates = await snapshotDates(join(process.cwd(), 'data', 'scans'));
  if (!dates.length) throw new Error('No scan dates in release checkout');
  await syncRelease({ dates, dataSha, async requestPage(body) {
    const response = await fetch('https://afr.im/api/v1/_internal/sync', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120_000),
      headers: { 'X-Queue-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const code = text.match(/Error\s+\d{3,5}|error code["'\s:]*\d{3,5}/i)?.[0] ?? '';
      const detail = text.match(/<p[^>]*>[^<]{20,200}/i)?.[0]?.replace(/<[^>]+>/g, '').trim() ?? '';
      throw new Error(`HTTP ${response.status}${code ? ` [${code}]` : ''}: ${detail || text.replace(/\s+/g, ' ').slice(0, 200)}`);
    }
    return response.json();
  } });
  // The sync never writes category_id/title/lang; fetch-data.mjs (earlier in
  // the same workflow) already derived them into details/*.json. Fill only the
  // missing ones — a checkout without those build artifacts warns and skips.
  await runDirectoryBackfill({ log: console.log });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(err.message); process.exitCode = 1; });
}
