import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { PGlite } from '@electric-sql/pglite';
import { migrate, newId, now, one, type Db } from '../src/db.js';
import { SERVE_LIMIT, shrinkImage } from '../src/images.js';
import { shrinkStored } from '../src/shrink-files.js';

/** A photo-sized JPEG of noise: compresses badly, so it is large like a phone photo. */
async function bigJpeg(w = 2600, h = 2000, q = 90) {
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  const d = ctx.createImageData(w, h);
  let x = 1;
  for (let i = 0; i < d.data.length; i++) { x = (x * 1103515245 + 12345) >>> 0; d.data[i] = i % 4 === 3 ? 255 : x >>> 24; }
  ctx.putImageData(d, 0, 0);
  return Buffer.from(await c.encode('jpeg', q));
}

/** Insert an EXIF APP1 segment with the given orientation right after SOI. */
function withOrientation(jpeg: Buffer, o: number) {
  const tiff = Buffer.alloc(26);
  tiff.write('MM', 0, 'ascii'); tiff.writeUInt16BE(42, 2); tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);                                    // one IFD entry
  tiff.writeUInt16BE(0x0112, 10); tiff.writeUInt16BE(3, 12); tiff.writeUInt32BE(1, 14); tiff.writeUInt16BE(o, 18);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const seg = Buffer.alloc(4); seg[0] = 0xff; seg[1] = 0xe1; seg.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), seg, body, jpeg.subarray(2)]);
}

test('small files and PDFs are stored as they are', async () => {
  const small = Buffer.from(await createCanvas(200, 100).encode('jpeg', 80));
  assert.equal((await shrinkImage(small, 'image/jpeg', 'a.jpg')).shrunk, false);
  const pdf = Buffer.alloc(3 * 1024 * 1024, 1);
  assert.equal((await shrinkImage(pdf, 'application/pdf', 'a.pdf')).shrunk, false);
  assert.equal((await shrinkImage(Buffer.alloc(3 * 1024 * 1024), 'image/jpeg', 'broken.jpg')).shrunk, false); // undecodable
});

test('a large photo becomes a JPEG under the serve limit, longest side ≤ 2400', async () => {
  const big = await bigJpeg(3000, 2200, 92);
  assert.ok(big.length > SERVE_LIMIT, `fixture is ${big.length} bytes`);
  const out = await shrinkImage(big, 'image/jpeg', 'IMG_1234.JPG');
  assert.equal(out.shrunk, true);
  assert.equal(out.mime, 'image/jpeg');
  assert.equal(out.filename, 'IMG_1234.jpg');
  assert.ok(out.buffer.length <= SERVE_LIMIT);
  const img = await loadImage(out.buffer);
  assert.ok(Math.max(img.width, img.height) <= 2400);
});

test('EXIF orientation is applied, so phone photos stay upright', async () => {
  // Stored 400×200: left half red, right half blue. Orientation 6 = rotate 90° clockwise to display.
  const c = createCanvas(400, 200);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#f00'; ctx.fillRect(0, 0, 200, 200);
  ctx.fillStyle = '#00f'; ctx.fillRect(200, 0, 200, 200);
  const jpeg = withOrientation(Buffer.from(await c.encode('jpeg', 100)), 6);
  const out = await shrinkImage(jpeg, 'image/jpeg', 'r.jpg', 0);
  assert.equal(out.shrunk, true);
  const img = await loadImage(out.buffer);
  assert.deepEqual([img.width, img.height], [200, 400]);
  const v = createCanvas(200, 400);
  const vx = v.getContext('2d');
  vx.drawImage(img, 0, 0);
  const px = (x: number, y: number) => Array.from(vx.getImageData(x, y, 1, 1).data.slice(0, 3));
  assert.ok(px(100, 80)[0] > 200 && px(100, 80)[2] < 60, `top should be red: ${px(100, 80)}`);
  assert.ok(px(100, 320)[2] > 200 && px(100, 320)[0] < 60, `bottom should be blue: ${px(100, 320)}`);

  // Orientation 3 = upside down: blue ends up on the left
  const flipped = await loadImage((await shrinkImage(withOrientation(Buffer.from(await c.encode('jpeg', 100)), 3), 'image/jpeg', 'f.jpg', 0)).buffer);
  assert.deepEqual([flipped.width, flipped.height], [400, 200]);
  const f = createCanvas(400, 200);
  f.getContext('2d').drawImage(flipped, 0, 0);
  const left = Array.from(f.getContext('2d').getImageData(50, 100, 1, 1).data.slice(0, 3));
  assert.ok(left[2] > 200 && left[0] < 60, `left should be blue: ${left}`);
});

test('shrink-files: dry run changes nothing, --apply rewrites large photos and audits', async () => {
  const db: Db = new PGlite();
  await migrate(db);
  const user = newId(), org = newId();
  await db.query('INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)', [user, 'x@test.com', 'X', 'x', now()]);
  await db.query('INSERT INTO organizations (id, organization_name, created_at) VALUES ($1, $2, $3)', [org, 'O', now()]);
  const big = await bigJpeg(3000, 2200, 92);
  const add = (id: string, buf: Buffer, mime = 'image/jpeg', name = 'big.jpg') => db.query(
    `INSERT INTO receipts (id, organization_id, uploaded_by, filename, mime, size, sha256, content, engine, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'x', $7, 'none', $8)`, [id, org, user, name, mime, buf.length, buf, now()]);
  await add('big', big);
  await add('pdf', Buffer.alloc(5 * 1024 * 1024, 1), 'application/pdf', 'scan.pdf');
  await add('small', Buffer.from(await createCanvas(100, 100).encode('jpeg', 80)), 'image/jpeg', 'small.jpg');

  const quiet = () => {};
  const dry = await shrinkStored(db, { log: quiet });
  assert.deepEqual([dry.candidates, dry.changed], [1, 1]); // PDFs and small files aren't candidates
  assert.equal((await one<{ size: number }>(db, `SELECT size FROM receipts WHERE id = 'big'`))!.size, big.length);

  const done = await shrinkStored(db, { apply: true, log: quiet });
  assert.equal(done.changed, 1);
  const row = (await one<{ size: number; mime: string; filename: string; content: Uint8Array; sha256: string }>(db, `SELECT * FROM receipts WHERE id = 'big'`))!;
  assert.ok(row.size <= SERVE_LIMIT && row.size === row.content.length);
  assert.equal(row.filename, 'big.jpg');
  assert.match(row.sha256, /^[0-9a-f]{64}$/);
  assert.equal((await db.query(`SELECT 1 FROM audit_log WHERE action = 'shrink' AND entity_id = 'big'`)).rows.length, 1);
  assert.equal((await shrinkStored(db, { apply: true, log: quiet })).candidates, 0); // nothing left over the limit
});
