/*
 * One-off: shrink receipt photos already stored that are too large to serve on Vercel (4.5 MB cap).
 *   npm run shrink-files                 # dry run: lists what would change
 *   npm run shrink-files -- --apply      # rewrites them
 *   npm run shrink-files -- --above-mb=2 # also shrink files over 2 MB (default: only unservable ones, > 4.2 MB)
 * Files are re-encoded as upright JPEG, longest side 2400 px. The original bytes are replaced; run a database
 * backup (Neon branch) first if you want to keep them. Each change is written to the audit log.
 */
import { createHash } from 'node:crypto';
import { config } from './config.js';
import { all, one, openDb, type Db } from './db.js';
import { audit } from './accounting/periods.js';
import { SERVE_LIMIT, shrinkImage } from './images.js';

export async function shrinkStored(db: Db, { apply = false, above = SERVE_LIMIT, log = console.log } = {}) {
  const rows = await all<{ id: string; organization_id: string; filename: string; mime: string; size: number }>(
    db,
    `SELECT id, organization_id, filename, mime, size FROM receipts
     WHERE size > $1 AND mime IN ('image/jpeg', 'image/png', 'image/webp') ORDER BY created_at`,
    [Math.floor(above)],
  );
  let saved = 0, changed = 0;
  const stillTooLarge: string[] = [];
  for (const r of rows) {
    const { content } = (await one<{ content: Uint8Array }>(db, 'SELECT content FROM receipts WHERE id = $1', [r.id]))!;
    const out = await shrinkImage(Buffer.from(content), r.mime, r.filename, above);
    if (!out.shrunk) {
      log(`skip  ${r.filename} (${mb(r.size)}): could not make it smaller`);
      if (r.size > SERVE_LIMIT) stillTooLarge.push(r.filename);
      continue;
    }
    log(`${apply ? 'done ' : 'would'} ${r.filename}: ${mb(r.size)} → ${mb(out.buffer.length)}`);
    changed++;
    saved += r.size - out.buffer.length;
    if (!apply) continue;
    await db.query(
      'UPDATE receipts SET content = $1, size = $2, mime = $3, filename = $4, sha256 = $5 WHERE id = $6',
      [out.buffer, out.buffer.length, out.mime, out.filename, createHash('sha256').update(out.buffer).digest('hex'), r.id],
    );
    await audit(db, { orgId: r.organization_id, userId: null, action: 'shrink', entity: 'receipt_file', entityId: r.id,
      detail: { filename: r.filename, from_bytes: r.size, to_bytes: out.buffer.length } });
  }
  log(`${apply ? 'Shrunk' : 'Would shrink'} ${changed} of ${rows.length} file(s), ${mb(saved)} smaller.${stillTooLarge.length ? ` Still over the limit: ${stillTooLarge.join(', ')}` : ''}`);
  return { candidates: rows.length, changed, saved, stillTooLarge };
}

const mb = (b: number) => `${(b / 1048576).toFixed(1)} MB`;

if (import.meta.url === `file://${process.argv[1]}`) {
  const apply = process.argv.includes('--apply');
  const arg = process.argv.find((a) => a.startsWith('--above-mb='));
  const above = arg ? Number(arg.split('=')[1]) * 1048576 : SERVE_LIMIT;
  const db = await openDb(config.databaseUrl);
  await shrinkStored(db, { apply, above });
  await (db as unknown as { end?: () => Promise<void> }).end?.();
}
