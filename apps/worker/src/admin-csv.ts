// src/admin-csv.ts — CSV rendering for the console's read-only exports
// (coverage audit P2-24).
//
// Rules that hold for every export:
//   · the columns are the page's columns — an export is the same table, not a
//     second projection, so nothing can leak that the page already hides;
//   · masking happens before this module sees the value (operatorLabel, the
//     truncated key hash): a CSV never widens what the HTML shows;
//   · an export is a pure read — no audit row, no request-id claim;
//   · authentication is the caller's job: `handleAdmin` answers 401 before
//     any board is read, exactly as it does for HTML.

/** Byte order mark, so Excel opens the UTF-8 Chinese headers correctly. */
export const CSV_BOM = '\uFEFF';

/** Quote one cell per RFC 4180 (CRLF, doubled quotes). */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** A whole table: header row, CRLF line endings, UTF-8 BOM in front. */
export function toCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map(csvCell).join(','), ...rows.map(row => row.map(csvCell).join(','))];
  return `${CSV_BOM}${lines.join('\r\n')}\r\n`;
}

/** Response headers of a CSV download (the console's security headers ride along). */
export function csvHeaders(filename: string): Record<string, string> {
  return {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
  };
}
