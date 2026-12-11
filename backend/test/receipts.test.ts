import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { PGlite } from '@electric-sql/pglite';
import { migrate, newId, now, one, type Db } from '../src/db.js';
import { createApp } from '../src/app.js';
import { shutdownOcr } from '../src/extract/ocr.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
let server: Server;
let base = '';
let db: Db;

before(async () => {
  db = new PGlite();
  await migrate(db);
  for (const email of ['owner@test.com', 'member@test.com']) {
    await db.query('INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)', [
      newId(), email, 'T', bcrypt.hashSync('pw123456', 4), now(),
    ]);
  }
  server = createApp(db, [], { maxUploadMb: 5, ocrEngine: 'tesseract' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://localhost:${(server.address() as { port: number }).port}`;
});
after(async () => {
  server.close();
  await shutdownOcr();
});

async function call(method: string, p: string, token: string, body?: unknown) {
  const res = await fetch(base + p, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) },
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.arrayBuffer() };
}
const login = async (email: string) =>
  (await (await fetch(base + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'pw123456' }) })).json()).auth as string;

function form(orgId: string, file: string, mime: string) {
  const fd = new FormData();
  fd.append('organization_id', orgId);
  fd.append('file', new Blob([readFileSync(path.join(fixtures, file))], { type: mime }), file);
  return fd;
}

test('upload → extract → save → duplicate → approve', { timeout: 120_000 }, async () => {
  const owner = await login('owner@test.com');
  const member = await login('member@test.com');
  const org = (await call('POST', '/organizations', owner, { organization_name: 'Atrium' })).body;
  const memberId = (await one<{ id: string }>(db, "SELECT id FROM users WHERE email = 'member@test.com'"))!.id;
  await db.query('INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, $3)', [memberId, org._id, 'member']);

  const up = await call('POST', '/receipts', member, form(org._id, 'thai-tax-invoice.png', 'image/png'));
  assert.equal(up.status, 201);
  assert.equal(up.body.fields.vendor_taxid, '0105556012341');
  assert.equal(up.body.fields.total, 2140);
  assert.equal(up.body.fields.date, '2025-10-15');
  assert.deepEqual(up.body.duplicates, []);
  assert.equal(up.body.receipt.storage_path, undefined); // not exposed

  const file = await call('GET', `/receipts/${up.body.receipt._id}/file`, member);
  assert.equal(file.status, 200);
  assert.equal((file.body as ArrayBuffer).byteLength, readFileSync(path.join(fixtures, 'thai-tax-invoice.png')).length);

  const f = up.body.fields;
  const expense = { organization_id: org._id, receipt_id: up.body.receipt._id, status: 'confirmed', ...f, date: f.date };
  delete expense.is_tax_invoice;
  const saved = await call('POST', '/expenses', member, expense);
  assert.equal(saved.status, 201);
  assert.equal(saved.body.invoice_number, 'INV6810-0045');

  // Same file again → flagged on upload and blocked on save unless overridden.
  const again = await call('POST', '/receipts', member, form(org._id, 'thai-tax-invoice.png', 'image/png'));
  assert.equal(again.body.duplicates.length, 1);
  const dup = await call('POST', '/expenses', member, { ...expense, receipt_id: again.body.receipt._id });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.duplicates[0].id, saved.body._id);
  assert.equal((await call('POST', '/expenses', member, { ...expense, receipt_id: again.body.receipt._id, allow_duplicate: true })).status, 201);

  // Approval workflow: members cannot approve; owners can; approved is then locked for members.
  assert.equal((await call('PUT', `/expenses/${saved.body._id}`, member, { status: 'approved' })).status, 403);
  const approved = await call('PUT', `/expenses/${saved.body._id}`, owner, { status: 'approved' });
  assert.equal(approved.body.status, 'approved');
  assert.ok(approved.body.approved_at);
  assert.equal((await call('PUT', `/expenses/${saved.body._id}`, member, { notes: 'x' })).status, 403);
  assert.equal((await call('DELETE', `/expenses/${saved.body._id}`, member)).status, 403);
});

test('real toll receipt: extraction, then vendor learned from a confirmed expense', { timeout: 120_000 }, async () => {
  const owner = await login('owner@test.com');
  const org = (await call('POST', '/organizations', owner, { organization_name: 'Tolls', categories: ['Transport'] })).body;
  const first = await call('POST', '/receipts', owner, form(org._id, 'real-exat-toll.jpg', 'image/jpeg'));
  assert.equal(first.body.fields.vendor_taxid, '0994000165421');
  assert.equal(first.body.fields.total, 60);
  await call('POST', '/expenses', owner, {
    organization_id: org._id, receipt_id: first.body.receipt._id, status: 'confirmed',
    vendor_name: 'การทางพิเศษแห่งประเทศไทย', vendor_taxid: '0994000165421', category: 'Transport',
    invoice_number: first.body.fields.invoice_number, total: 60,
  });
  const fd = new FormData();
  fd.append('organization_id', org._id);
  // Different bytes (not a file-hash duplicate) but the same seller.
  fd.append('file', new Blob([readFileSync(path.join(fixtures, 'real-exat-toll.jpg')), new Uint8Array([0])], { type: 'image/jpeg' }), 'toll2.jpg');
  const second = await call('POST', '/receipts', owner, fd);
  assert.equal(second.body.fields.vendor_name, 'การทางพิเศษแห่งประเทศไทย');
  assert.equal(second.body.fields.category, 'Transport');
});

test('rejects unsupported types and foreign receipts', async () => {
  const owner = await login('owner@test.com');
  const org = (await call('POST', '/organizations', owner, { organization_name: 'Other' })).body;
  const fd = new FormData();
  fd.append('organization_id', org._id);
  fd.append('file', new Blob(['hello'], { type: 'text/plain' }), 'a.txt');
  assert.equal((await call('POST', '/receipts', owner, fd)).status, 400);
  assert.equal((await call('POST', '/expenses', owner, { organization_id: org._id, receipt_id: 'nope', total: 1 })).status, 400);
});

test('field accuracy on fixtures ≥ 90%', { timeout: 300_000 }, async () => {
  const { measure } = await import('./accuracy.js');
  const r = await measure('tesseract');
  assert.ok(r.accuracy >= 0.9, `accuracy ${r.accuracy}: ${r.misses.join('; ')}`);
});

test('attachment: attach-only upload, replace, remove, closed month locked', { timeout: 60_000 }, async () => {
  const owner = await login('owner@test.com');
  const org = (await call('POST', '/organizations', owner, { organization_name: 'Attach Co' })).body;
  const exp = (await call('POST', '/expenses', owner, {
    organization_id: org._id, vendor_name: 'No file yet', total: 500, date: '2026-11-03', status: 'confirmed',
  })).body;
  assert.equal(exp.receipt_id, null);

  // extract=0 stores the file without OCR: no fields, engine 'none'
  const fd = form(org._id, 'thai-tax-invoice.png', 'image/png');
  fd.append('extract', '0');
  const up = await call('POST', '/receipts', owner, fd);
  assert.equal(up.status, 201);
  assert.equal(up.body.receipt.engine, 'none');
  assert.equal(up.body.receipt.ocr_text, '');
  assert.deepEqual(up.body.fields, {});
  assert.equal(up.body.receipt.filename, 'thai-tax-invoice.png');

  // Attach, then replace with another file, then remove
  const attached = await call('PUT', `/expenses/${exp._id}`, owner, { receipt_id: up.body.receipt._id });
  assert.equal(attached.status, 200);
  assert.equal(attached.body.receipt_id, up.body.receipt._id);
  assert.equal(attached.body.total, 500); // fields untouched

  // The same file again is reported as already on an expense
  const fd2 = form(org._id, 'thai-tax-invoice.png', 'image/png');
  fd2.append('extract', '0');
  assert.equal((await call('POST', '/receipts', owner, fd2)).body.duplicates[0].id, exp._id);

  const fd3 = form(org._id, 'english-retail.png', 'image/png');
  fd3.append('extract', '0');
  const other = (await call('POST', '/receipts', owner, fd3)).body.receipt;
  assert.equal((await call('PUT', `/expenses/${exp._id}`, owner, { receipt_id: other._id })).body.receipt_id, other._id);
  assert.equal((await call('PUT', `/expenses/${exp._id}`, owner, { receipt_id: null })).body.receipt_id, null);

  // Another organization's file can't be attached
  const org2 = (await call('POST', '/organizations', owner, { organization_name: 'Other Co' })).body;
  const fd4 = form(org2._id, 'english-retail.png', 'image/png');
  fd4.append('extract', '0');
  const foreign = (await call('POST', '/receipts', owner, fd4)).body.receipt;
  assert.equal((await call('PUT', `/expenses/${exp._id}`, owner, { receipt_id: foreign._id })).status, 400);

  // Closed month: the attachment is part of the locked record (disabled so the month has nothing to post)
  await call('PUT', `/expenses/${exp._id}`, owner, { status: 'disabled' });
  const closed = await call('POST', '/accounting/periods/close', owner, { organization_id: org._id, month: '2026-11' });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal((await call('PUT', `/expenses/${exp._id}`, owner, { receipt_id: other._id })).status, 423);
});

test('multiple attachments: supporting files with labels, order, checks, audit, lock', { timeout: 60_000 }, async () => {
  const owner = await login('owner@test.com');
  const org = (await call('POST', '/organizations', owner, { organization_name: 'Multi Co' })).body;
  const store = async (file: string, orgId = org._id) => {
    const fd = form(orgId, file, 'image/png');
    fd.append('extract', '0');
    return (await call('POST', '/receipts', owner, fd)).body.receipt._id as string;
  };
  const invoice = await store('thai-tax-invoice.png');
  const slip = await store('english-retail.png');
  const quote = await store('short-be-year.png');

  // Create with a main file and one supporting file
  const created = await call('POST', '/expenses', owner, {
    organization_id: org._id, vendor_name: 'Contractor', total: 10700, date: '2026-12-03', status: 'confirmed',
    receipt_id: invoice, attachments: [{ receipt_id: slip, label: 'payment_slip' }],
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.attachments.length, 1);
  assert.equal(created.body.attachments[0].label, 'payment_slip');
  assert.equal(created.body.attachments[0].filename, 'english-retail.png');
  const id = created.body._id;

  // Add a quotation first in order; list returns attachments too
  const two = await call('PUT', `/expenses/${id}`, owner, {
    attachments: [{ receipt_id: quote, label: 'quotation' }, { receipt_id: slip, label: 'payment_slip' }],
  });
  assert.equal(two.status, 200);
  assert.deepEqual(two.body.attachments.map((a: { label: string }) => a.label), ['quotation', 'payment_slip']);
  const listed = (await call('GET', `/expenses?organization_id=${org._id}`, owner)).body.find((e: { _id: string }) => e._id === id);
  assert.equal(listed.attachments.length, 2);
  assert.equal(listed.receipt_id, invoice); // main file unchanged

  // A PUT without attachments leaves them alone
  assert.equal((await call('PUT', `/expenses/${id}`, owner, { notes: 'paid 50%' })).body.attachments.length, 2);

  // Rejected: bad label, duplicate, the main file again, another organization's file, too many
  const bad = (attachments: unknown) => call('PUT', `/expenses/${id}`, owner, { attachments });
  assert.equal((await bad([{ receipt_id: slip, label: 'selfie' }])).status, 400);
  assert.equal((await bad([{ receipt_id: slip }, { receipt_id: slip }])).status, 400);
  assert.equal((await bad([{ receipt_id: invoice, label: 'other' }])).status, 400);
  const org2 = (await call('POST', '/organizations', owner, { organization_name: 'Elsewhere' })).body;
  assert.equal((await bad([{ receipt_id: await store('english-retail.png', org2._id) }])).status, 400);
  assert.equal((await bad(Array.from({ length: 11 }, (_, i) => ({ receipt_id: `x${i}` })))).status, 400);
  // Making a supporting file the main one without moving it is refused
  assert.equal((await call('PUT', `/expenses/${id}`, owner, { receipt_id: slip })).status, 400);
  // Swap: slip becomes main, invoice becomes supporting
  const swapped = await call('PUT', `/expenses/${id}`, owner, {
    receipt_id: slip, attachments: [{ receipt_id: invoice, label: 'other' }, { receipt_id: quote, label: 'quotation' }],
  });
  assert.equal(swapped.status, 200);
  assert.equal(swapped.body.receipt_id, slip);

  // Uploading a supporting file again is reported as already on this expense
  const fd = form(org._id, 'short-be-year.png', 'image/png');
  fd.append('extract', '0');
  assert.equal((await call('POST', '/receipts', owner, fd)).body.duplicates[0].id, id);

  // Audit records the change
  const log = await db.query(`SELECT detail FROM audit_log WHERE entity_id = $1 AND action = 'update'`, [id]);
  assert.ok(log.rows.some((r: { detail: string }) => JSON.parse(r.detail).changes?.attachments));

  // Remove all; closed month then locks attachments
  assert.deepEqual((await call('PUT', `/expenses/${id}`, owner, { attachments: [] })).body.attachments, []);
  await call('PUT', `/expenses/${id}`, owner, { status: 'disabled' });
  assert.equal((await call('POST', '/accounting/periods/close', owner, { organization_id: org._id, month: '2026-12' })).status, 200);
  assert.equal((await call('PUT', `/expenses/${id}`, owner, { attachments: [{ receipt_id: quote, label: 'quotation' }] })).status, 423);
  // Sending the same (empty) list is not a change, so it isn't blocked
  assert.equal((await call('PUT', `/expenses/${id}`, owner, { attachments: [] })).status, 200);

  // Deleting an expense removes its links
  const e2 = (await call('POST', '/expenses', owner, {
    organization_id: org._id, vendor_name: 'X', total: 1, date: '2027-01-02', status: 'confirmed', attachments: [{ receipt_id: quote, label: 'other' }],
  })).body;
  assert.equal((await call('DELETE', `/expenses/${e2._id}`, owner)).status, 204);
  assert.equal((await db.query('SELECT 1 FROM expense_attachments WHERE expense_id = $1', [e2._id])).rows.length, 0);
});

test('month files manifest and unlinked-file cleanup', { timeout: 60_000 }, async () => {
  const owner = await login('owner@test.com');
  const member = await login('member@test.com');
  const org = (await call('POST', '/organizations', owner, { organization_name: 'Files Co' })).body;
  const memberId = (await one<{ id: string }>(db, "SELECT id FROM users WHERE email = 'member@test.com'"))!.id;
  await db.query('INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, $3)', [memberId, org._id, 'admin']);
  const store = async (file: string) => {
    const fd = form(org._id, file, 'image/png');
    fd.append('extract', '0');
    return (await call('POST', '/receipts', owner, fd)).body.receipt._id as string;
  };
  const inv = await store('thai-tax-invoice.png');
  const slip = await store('english-retail.png');
  const orphan = await store('short-be-year.png');
  const add = (body: object) => call('POST', '/expenses', owner, { organization_id: org._id, status: 'confirmed', ...body });
  await add({ vendor_name: 'B second', total: 200, date: '2026-10-20', receipt_id: inv, attachments: [{ receipt_id: slip, label: 'payment_slip' }] });
  await add({ vendor_name: 'A first', total: 100, date: '2026-10-02' });                 // no file
  await add({ vendor_name: 'Off', total: 1, date: '2026-10-05', status: 'disabled' });   // left out
  await add({ vendor_name: 'Nov', total: 1, date: '2026-11-01' });                        // other month

  const m = await call('GET', `/expenses/files?organization_id=${org._id}&month=2026-10`, member);
  assert.equal(m.status, 200);
  assert.equal(m.body.organization_name, 'Files Co');
  assert.deepEqual(m.body.expenses.map((e: { vendor_name: string }) => e.vendor_name), ['A first', 'B second']);
  assert.deepEqual(m.body.expenses[0].files, []);
  assert.deepEqual(m.body.expenses[1].files.map((f: { label: string; filename: string }) => `${f.label}:${f.filename}`),
    ['main:thai-tax-invoice.png', 'payment_slip:english-retail.png']);
  assert.equal((await call('GET', `/expenses/files?organization_id=${org._id}&month=2026-13`, owner)).status, 400);

  // Fresh files are never unlinked candidates; age them
  const q = (days?: number) => `/receipts/unlinked?organization_id=${org._id}${days ? `&older_than_days=${days}` : ''}`;
  assert.equal((await call('GET', q(), owner)).body.count, 0);
  await db.query(`UPDATE receipts SET created_at = '2026-01-01T00:00:00.000Z' WHERE organization_id = $1`, [org._id]);
  const seen = await call('GET', q(), member); // admin may look
  assert.equal(seen.status, 200);
  assert.deepEqual(seen.body.files.map((f: { id: string }) => f.id), [orphan]);
  assert.ok(seen.body.bytes > 0);
  assert.equal((await call('GET', q(3), owner)).status, 400);           // under the 7-day floor
  assert.equal((await call('DELETE', q(), member)).status, 403);        // admin can't delete
  const del = await call('DELETE', q(), owner);
  assert.equal(del.status, 200);
  assert.equal(del.body.count, 1);
  assert.equal((await call('GET', `/receipts/${orphan}`, owner)).status, 404);
  assert.equal((await call('GET', `/receipts/${inv}`, owner)).status, 200);  // linked files kept
  assert.equal((await call('GET', `/receipts/${slip}`, owner)).status, 200);
  const log = await db.query(`SELECT detail FROM audit_log WHERE organization_id = $1 AND entity = 'unlinked_files'`, [org._id]);
  assert.equal(JSON.parse(log.rows[0].detail).count, 1);
});

test('a large photo upload is stored shrunk (servable on Vercel); the receipt keeps working', { timeout: 60_000 }, async () => {
  const { createCanvas } = await import('@napi-rs/canvas');
  const owner = await login('owner@test.com');
  const org = (await call('POST', '/organizations', owner, { organization_name: 'Big Photo Co' })).body;
  const c = createCanvas(2600, 2000);
  const ctx = c.getContext('2d');
  const d = ctx.createImageData(2600, 2000);
  let x = 7;
  for (let i = 0; i < d.data.length; i++) { x = (x * 1103515245 + 12345) >>> 0; d.data[i] = i % 4 === 3 ? 255 : x >>> 24; }
  ctx.putImageData(d, 0, 0);
  const big = Buffer.from(await c.encode('jpeg', 85));
  assert.ok(big.length > 2 * 1024 * 1024 && big.length < 5 * 1024 * 1024, `fixture ${big.length}`);
  const fd = new FormData();
  fd.append('organization_id', org._id);
  fd.append('extract', '0');
  fd.append('file', new Blob([big], { type: 'image/jpeg' }), 'IMG_0001.JPG');
  const up = await call('POST', '/receipts', owner, fd);
  assert.equal(up.status, 201);
  assert.equal(up.body.receipt.mime, 'image/jpeg');
  assert.equal(up.body.receipt.filename, 'IMG_0001.jpg');
  assert.ok(up.body.receipt.size < big.length);
  const file = await call('GET', `/receipts/${up.body.receipt._id}/file`, owner);
  assert.equal((file.body as ArrayBuffer).byteLength, up.body.receipt.size);

  // A PDF over the serve limit can't be shrunk: refused with a clear reason, nothing stored
  const before = (await db.query('SELECT count(*)::int AS n FROM receipts')).rows[0].n;
  const pdf = new FormData();
  pdf.append('organization_id', org._id);
  pdf.append('file', new Blob([Buffer.alloc(4.5 * 1024 * 1024, 32)], { type: 'application/pdf' }), 'scan.pdf');
  const refused = await call('POST', '/receipts', owner, pdf);
  assert.equal(refused.status, 413);
  assert.match(refused.body.detail, /PDF is 4\.5 MB/);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM receipts')).rows[0].n, before);
});
