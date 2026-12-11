import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { all, newId, now, one } from '../db.js';
import { membershipRole, requireAuth } from '../auth.js';
import { extractReceipt } from '../extract/index.js';
import { applyMemory, vendorMemory } from '../extract/memory.js';
import { audit } from '../accounting/periods.js';
import { SERVE_LIMIT, shrinkImage } from '../images.js';

export interface ReceiptOptions { maxUploadMb: number; ocrEngine: string }

const TYPES: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf',
};

type ReceiptRow = Record<string, unknown> & { id: string; organization_id: string; extracted: string; mime: string };

// Every column except the file bytes, which only /:id/file returns.
const COLUMNS = `r.id, r.organization_id, r.uploaded_by, r.filename, r.mime, r.size, r.sha256,
  r.engine, r.confidence, r.ocr_text, r.extracted, r.created_at`;

const toApi = ({ extracted, ...r }: ReceiptRow) => ({ ...r, _id: r.id, extracted: JSON.parse(extracted) });

export function receiptsRouter(db: Db, opts: ReceiptOptions): Router {
  const r = Router();
  r.use(requireAuth(db));
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: opts.maxUploadMb * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => cb(null, file.mimetype in TYPES),
  });

  const findOwned = (id: string, userId: string, columns = COLUMNS) =>
    one<ReceiptRow>(
      db,
      `SELECT ${columns} FROM receipts r
       JOIN memberships m ON m.organization_id = r.organization_id AND m.user_id = $1
       WHERE r.id = $2`,
      [userId, id],
    );

  /**
   * Upload a receipt, extract fields, and report likely duplicates. Does not create an expense.
   * extract=0 stores the file only (attaching or replacing the file on an expense already entered):
   * no OCR call, no fields.
   */
  r.post('/', upload.single('file'), async (req, res, next) => {
    try {
      const orgId = String(req.body?.organization_id ?? '');
      if (!orgId) return res.status(400).json({ detail: 'organization_id is required' });
      if (!(await membershipRole(db, req.user!.id, orgId))) return res.status(403).json({ detail: 'Not a member of this organization' });
      const file = req.file;
      if (!file) return res.status(400).json({ detail: 'file is required (JPEG, PNG, WebP or PDF)' });

      // Store a shrunk copy of a large photo so it can always be served (Vercel caps responses at 4.5 MB);
      // the original is what gets read. Anything still too large (a big PDF) is refused before an OCR call.
      const stored = await shrinkImage(file.buffer, file.mimetype, file.originalname);
      if (stored.buffer.length > SERVE_LIMIT) {
        const mb = (stored.buffer.length / 1048576).toFixed(1);
        return res.status(413).json({ detail: file.mimetype === 'application/pdf'
          ? `This PDF is ${mb} MB; the limit is 4 MB. Export or scan it at a lower resolution, or upload photos of the pages.`
          : `This file is ${mb} MB even after shrinking; the limit is 4 MB.` });
      }
      const org = (await one<{ categories: string; organization_name: string }>(db, 'SELECT categories, organization_name FROM organizations WHERE id = $1', [orgId]))!;
      const attachOnly = ['0', 'false'].includes(String(req.body?.extract ?? ''));
      const extraction = attachOnly
        ? { engine: 'none', confidence: null, text: '', fields: {} as Record<string, unknown>, warnings: [] as string[] }
        : await extractReceipt(file.buffer, file.mimetype, JSON.parse(org.categories), opts.ocrEngine, org.organization_name);

      const id = newId();
      const sha256 = createHash('sha256').update(stored.buffer).digest('hex');
      await db.query(
        `INSERT INTO receipts (id, organization_id, uploaded_by, filename, mime, size, sha256, content,
           engine, confidence, ocr_text, extracted, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          id, orgId, req.user!.id, stored.filename, stored.mime, stored.buffer.length, sha256, stored.buffer,
          extraction.engine, extraction.confidence, extraction.text, JSON.stringify(extraction.fields), now(),
        ],
      );

      if (attachOnly) {
        // Same file already on an expense of this organization (main or supporting): let the person decide.
        const duplicates = await all(
          db,
          `SELECT DISTINCT e.id, e.vendor_name, e.invoice_number, e.total, e.date FROM expenses e
           LEFT JOIN expense_attachments a ON a.expense_id = e.id
           JOIN receipts r ON r.id = e.receipt_id OR r.id = a.receipt_id
           WHERE e.organization_id = $1 AND r.sha256 = $2`,
          [orgId, sha256],
        );
        return res.status(201).json({ receipt: toApi((await findOwned(id, req.user!.id))!), fields: {}, warnings: [], duplicates });
      }
      const f = extraction.fields as Awaited<ReturnType<typeof extractReceipt>>['fields'];
      // Vendor memory: what a person confirmed on this seller's recent receipts pre-fills this one.
      const warnings = [...extraction.warnings];
      const memory = await vendorMemory(db, orgId, { taxid: f.vendor_taxid, name: f.vendor_name });
      if (memory) {
        const used = applyMemory(f as unknown as Record<string, unknown>, memory, JSON.parse(org.categories));
        if (used.length) {
          warnings.unshift(`Filled from ${memory.receipts} earlier receipt${memory.receipts === 1 ? '' : 's'} from this vendor: ${used.join(', ')}.`);
        }
      }
      const duplicates = await all(
        db,
        `SELECT e.id, e.vendor_name, e.invoice_number, e.total, e.date FROM expenses e
         LEFT JOIN receipts r ON r.id = e.receipt_id
         WHERE e.organization_id = $1 AND (
           r.sha256 = $2
           OR ($3 != '' AND $4 != '' AND e.vendor_taxid = $3 AND e.invoice_number = $4)
         )`,
        [orgId, sha256, f.vendor_taxid, f.invoice_number],
      );

      res.status(201).json({
        receipt: toApi((await findOwned(id, req.user!.id))!),
        fields: f,
        warnings,
        duplicates,
      });
    } catch (err) {
      next(err);
    }
  });

  /*
   * Unlinked files: stored but on no expense (replaced, removed, or scanned and never saved).
   * Only files older than `older_than_days` (at least 7, default 30) count, so a scan in progress is never touched.
   * Owner/admin can see them; only the owner can delete them.
   */
  const MIN_DAYS = 7;
  const unlinked = async (orgId: string, days: number) =>
    all<{ id: string; filename: string; mime: string; size: number; engine: string; created_at: string }>(
      db,
      `SELECT r.id, r.filename, r.mime, r.size, r.engine, r.created_at FROM receipts r
       WHERE r.organization_id = $1 AND r.created_at < $2
         AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.receipt_id = r.id)
         AND NOT EXISTS (SELECT 1 FROM expense_attachments a WHERE a.receipt_id = r.id)
       ORDER BY r.created_at`,
      [orgId, new Date(Date.now() - days * 86_400_000).toISOString()],
    );
  const unlinkedRequest = async (req: Request, res: Response, roles: string[]) => {
    const orgId = String(req.query.organization_id ?? '');
    if (!orgId) { res.status(400).json({ detail: 'organization_id is required' }); return null; }
    const role = await membershipRole(db, req.user!.id, orgId);
    if (!role) { res.status(403).json({ detail: 'Not a member of this organization' }); return null; }
    if (!roles.includes(role)) {
      res.status(403).json({ detail: roles.length === 1 ? 'Only an owner can delete files' : 'Only an owner or admin can see unlinked files' });
      return null;
    }
    const raw = req.query.older_than_days === undefined ? 30 : Number(req.query.older_than_days);
    if (!Number.isInteger(raw) || raw < MIN_DAYS) {
      res.status(400).json({ detail: `older_than_days must be a whole number of at least ${MIN_DAYS}` });
      return null;
    }
    return { orgId, days: raw };
  };
  const summary = (files: { size: number }[], days: number) =>
    ({ older_than_days: days, count: files.length, bytes: files.reduce((n, f) => n + Number(f.size), 0) });

  r.get('/unlinked', async (req, res) => {
    const q = await unlinkedRequest(req, res, ['owner', 'admin']);
    if (!q) return;
    const files = await unlinked(q.orgId, q.days);
    res.json({ ...summary(files, q.days), files });
  });

  r.delete('/unlinked', async (req, res) => {
    const q = await unlinkedRequest(req, res, ['owner']);
    if (!q) return;
    const files = await unlinked(q.orgId, q.days);
    if (files.length) {
      // Re-check links in the DELETE itself, in case a file was attached meanwhile.
      await db.query(
        `DELETE FROM receipts r WHERE r.id = ANY($1::text[])
           AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.receipt_id = r.id)
           AND NOT EXISTS (SELECT 1 FROM expense_attachments a WHERE a.receipt_id = r.id)`,
        [files.map((f) => f.id)],
      );
      await audit(db, { orgId: q.orgId, userId: req.user!.id, action: 'delete', entity: 'unlinked_files',
        detail: { ...summary(files, q.days), filenames: files.slice(0, 50).map((f) => f.filename) } });
    }
    res.json(summary(files, q.days));
  });

  r.get('/:id', async (req, res) => {
    const row = await findOwned(req.params.id, req.user!.id);
    if (!row) return res.status(404).json({ detail: 'Receipt not found' });
    res.json(toApi(row));
  });

  r.get('/:id/file', async (req, res) => {
    const row = await findOwned(req.params.id, req.user!.id, 'r.mime, r.content');
    if (!row) return res.status(404).json({ detail: 'Receipt not found' });
    res.type(row.mime).send(Buffer.from(row.content as Uint8Array));
  });

  return r;
}
