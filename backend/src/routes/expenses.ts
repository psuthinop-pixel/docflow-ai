import { Router } from 'express';
import type { Db } from '../db.js';
import { all, newId, now, one } from '../db.js';
import { membershipRole, requireAuth } from '../auth.js';
import { normalizeBranch } from '../extract/parse.js';
import { audit, changedFields, lockProblem, monthOf } from '../accounting/periods.js';
import { MONTH } from './reports.js';

const STATUSES = ['draft', 'confirmed', 'approved', 'disabled'];
const APPROVERS = ['owner', 'admin'];
const EDITABLE = [
  'status', 'vendor_name', 'vendor_address', 'vendor_taxid', 'vendor_branch', 'date',
  'total', 'subtotal', 'tax_amount', 'currency', 'category', 'notes', 'invoice_number', 'receipt_id',
  'fx_rate', 'total_thb', 'fx_rate_date', 'fx_source', 'supply_type', 'vat_claim', 'capex',
  'payment_source', 'paid_by', 'reimbursed_at',
] as const;
const SUPPLY_TYPES = ['', 'service', 'goods'];
/** What a supporting file is, for the accountant. The main file (tax invoice / receipt) is expenses.receipt_id. */
export const ATTACHMENT_LABELS = ['payment_slip', 'quotation', 'delivery_note', 'contract', 'other'];
const MAX_ATTACHMENTS = 10;
type Attachment = { receipt_id: string; label: string };
const VAT_CLAIMS = ['', 'yes', 'no'];
const CAPEX = ['', 'yes', 'no'];
const PAYMENT_SOURCES = ['', 'company', 'advance'];
/** Exchange-rate inputs; only an owner or admin may set them. */
const FX_INPUTS = ['fx_rate', 'total_thb', 'fx_rate_date', 'fx_source'];
const FX_SOURCES = ['card_statement', 'bank', 'bot', 'manual'];
/** Changing any of these means the THB amounts must be recalculated. */
const FX_AFFECTING = ['currency', 'total', 'subtotal', 'tax_amount', ...FX_INPUTS];

type ExpenseRow = Record<string, unknown> & { id: string; organization_id: string; status: string };

/** Validate and normalise editable fields. Returns an error message or the cleaned fields. */
function clean(body: Record<string, unknown>): string | Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  for (const key of EDITABLE) {
    if (!(key in body)) continue;
    const v = body[key];
    if (key === 'subtotal' && (v === null || v === '')) { out.subtotal = null; continue; }
    if (key === 'receipt_id') { out.receipt_id = v ? String(v) : null; continue; }
    if (key === 'currency') {
      const c = v == null || v === '' ? 'THB' : String(v).trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(c)) return 'currency must be a 3-letter code such as THB or USD';
      out.currency = c;
      continue;
    }
    if (key === 'fx_rate' || key === 'total_thb') {
      if (v === null || v === '') { out[key] = null; continue; }
      const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[฿,\s]/g, ''));
      if (!Number.isFinite(n) || n <= 0) return `${key} must be a positive number`;
      out[key] = n;
      continue;
    }
    if (key === 'fx_source') {
      if (v === null || v === '') { out.fx_source = null; continue; }
      if (!FX_SOURCES.includes(String(v))) return `fx_source must be one of ${FX_SOURCES.join(', ')}`;
      out.fx_source = String(v);
      continue;
    }
    if (key === 'total' || key === 'tax_amount' || key === 'subtotal') {
      const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[฿,\s]/g, ''));
      if (!Number.isFinite(n)) return `${key} must be a number`;
      out[key] = n;
    } else if (key === 'date' || key === 'fx_rate_date' || key === 'reimbursed_at') {
      if (v === null || v === '') { out[key] = null; continue; }
      const d = new Date(String(v));
      if (isNaN(d.getTime())) return `${key} is invalid`;
      out[key] = key === 'date' ? d.toISOString() : d.toISOString().slice(0, 10);
    } else if (key === 'payment_source') {
      const t = v == null ? '' : String(v);
      if (!PAYMENT_SOURCES.includes(t)) return 'payment_source must be company, advance or empty';
      out.payment_source = t;
    } else if (key === 'vendor_branch') {
      const raw = v == null ? '' : String(v).trim();
      const b = normalizeBranch(raw);
      if (raw && !b) return 'vendor_branch must be a branch number (e.g. 00012) or head office (00000)';
      out.vendor_branch = b;
    } else if (key === 'supply_type') {
      const t = v == null ? '' : String(v);
      if (!SUPPLY_TYPES.includes(t)) return 'supply_type must be service, goods or empty';
      out.supply_type = t;
    } else if (key === 'vat_claim') {
      const t = v == null ? '' : String(v);
      if (!VAT_CLAIMS.includes(t)) return 'vat_claim must be yes, no or empty (auto)';
      out.vat_claim = t;
    } else if (key === 'capex') {
      const t = v == null ? '' : String(v);
      if (!CAPEX.includes(t)) return 'capex must be yes, no or empty (auto)';
      out.capex = t;
    } else if (key === 'status') {
      if (!STATUSES.includes(String(v))) return `status must be one of ${STATUSES.join(', ')}`;
      out.status = String(v);
    } else {
      // Text copied from a PDF text layer can carry NUL bytes, which Postgres rejects.
      out[key] = v == null ? '' : String(v).replace(/\u0000/g, '');
    }
  }
  return out;
}

const toApi = (e: ExpenseRow) => ({ ...e, _id: e.id });

/** Validate body.attachments: [{ receipt_id, label }], in display order. Returns an error message, the list, or undefined if absent. */
function cleanAttachments(v: unknown): string | Attachment[] | undefined {
  if (v === undefined) return undefined;
  if (v === null) return [];
  if (!Array.isArray(v)) return 'attachments must be a list of { receipt_id, label }';
  if (v.length > MAX_ATTACHMENTS) return `At most ${MAX_ATTACHMENTS} supporting files per expense`;
  const out: Attachment[] = [];
  for (const a of v) {
    const id = typeof a === 'string' ? a : a && typeof a === 'object' ? String((a as Record<string, unknown>).receipt_id ?? '') : '';
    const label = a && typeof a === 'object' ? String((a as Record<string, unknown>).label ?? 'other') || 'other' : 'other';
    if (!id) return 'Each attachment needs a receipt_id';
    if (!ATTACHMENT_LABELS.includes(label)) return `attachment label must be one of ${ATTACHMENT_LABELS.join(', ')}`;
    if (out.some((x) => x.receipt_id === id)) return 'The same file is attached twice';
    out.push({ receipt_id: id, label });
  }
  return out;
}

const sameAttachments = (a: Attachment[], b: Attachment[]) =>
  a.length === b.length && a.every((x, i) => x.receipt_id === b[i].receipt_id && x.label === b[i].label);

type Fields = Record<string, string | number | null>;

const round = (n: number, dp = 2) => Math.round(n * 10 ** dp) / 10 ** dp;

/**
 * Fill in the THB amounts that reports add up. THB converts at 1. Other currencies stay pending
 * (total_thb null) until an owner/admin enters the THB charged on the card statement, or the rate.
 */
function convert(prev: Partial<ExpenseRow>, fields: Fields, role: string, userId: string) {
  if (prev.id && !FX_AFFECTING.some((k) => k in fields)) return null;
  const row = { ...prev, ...fields } as Record<string, any>;
  const total = Number(row.total ?? 0);
  const tax = Number(row.tax_amount ?? 0);
  const subtotal = row.subtotal == null ? null : Number(row.subtotal);

  if (!row.currency || row.currency === 'THB') {
    Object.assign(fields, {
      fx_rate: 1, fx_rate_date: null, fx_source: null,
      total_thb: total, subtotal_thb: subtotal, tax_amount_thb: tax,
    });
    return null;
  }

  const settingFx = FX_INPUTS.some((k) => k in fields);
  if (settingFx && !APPROVERS.includes(role)) return { status: 403, detail: 'Only an owner or admin can set the exchange rate' };
  // A rate entered for another currency no longer applies.
  const currencyChanged = 'currency' in fields && prev.currency !== undefined && fields.currency !== prev.currency;
  let rate = ('fx_rate' in fields ? fields.fx_rate : currencyChanged ? null : prev.fx_rate ?? null) as number | null;
  let totalThb: number | null = null;
  if (fields.total_thb != null) {
    if (!(total > 0)) return { status: 400, detail: 'Enter the receipt total before the THB amount' };
    totalThb = round(Number(fields.total_thb));
    rate = round(totalThb / total, 6);
  } else if (rate !== null) {
    totalThb = round(total * rate);
  }
  Object.assign(fields, {
    fx_rate: rate,
    total_thb: totalThb,
    subtotal_thb: rate !== null && subtotal !== null ? round(subtotal * rate) : null,
    tax_amount_thb: rate !== null ? round(tax * rate) : null,
  });
  if (rate === null) Object.assign(fields, { fx_rate_date: null, fx_source: null });
  else if (settingFx) fields.fx_source = fields.fx_source || 'card_statement';
  if (settingFx || currencyChanged) Object.assign(fields, { fx_set_by: userId, fx_set_at: now() });
  return null;
}

/** An approved expense must have its final THB amount. */
function fxPendingApproval(prev: Partial<ExpenseRow>, fields: Fields) {
  const row = { ...prev, ...fields } as Record<string, any>;
  return row.status === 'approved' && (row.currency ?? 'THB') !== 'THB' && row.total_thb == null
    ? { status: 400, detail: 'Enter the THB amount from the card statement before approving' }
    : null;
}

export function expensesRouter(db: Db): Router {
  const r = Router();
  r.use(requireAuth(db));

  const findOwned = (id: string, userId: string) =>
    one<ExpenseRow>(
      db,
      `SELECT e.* FROM expenses e
       JOIN memberships m ON m.organization_id = e.organization_id AND m.user_id = $1
       WHERE e.id = $2`,
      [userId, id],
    );

  /** Supporting files of these expenses, with file details, keyed by expense id. */
  const attachmentsOf = async (ids: string[]) => {
    const map = new Map<string, Record<string, unknown>[]>();
    if (!ids.length) return map;
    const rows = await all<Record<string, unknown> & { expense_id: string }>(
      db,
      `SELECT a.expense_id, a.receipt_id, a.label, r.filename, r.mime, r.size, a.created_at
       FROM expense_attachments a JOIN receipts r ON r.id = a.receipt_id
       WHERE a.expense_id = ANY($1::text[]) ORDER BY a.position, a.created_at`,
      [ids],
    );
    for (const { expense_id, ...a } of rows) map.set(expense_id, [...(map.get(expense_id) ?? []), a]);
    return map;
  };
  const withAttachments = async (rows: ExpenseRow[]) => {
    const map = await attachmentsOf(rows.map((e) => e.id));
    return rows.map((e) => ({ ...toApi(e), attachments: map.get(e.id) ?? [] }));
  };

  /** Every supporting file must be a receipt of this organization and not the main file. */
  const checkAttachments = async (orgId: string, list: Attachment[], mainId: unknown) => {
    if (!list.length) return null;
    if (mainId && list.some((a) => a.receipt_id === mainId)) return { status: 400, detail: 'The main file is already on this expense' };
    const found = await all<{ id: string }>(
      db, 'SELECT id FROM receipts WHERE organization_id = $1 AND id = ANY($2::text[])', [orgId, list.map((a) => a.receipt_id)],
    );
    return found.length === list.length ? null : { status: 400, detail: 'An attachment is not a file of this organization' };
  };

  const saveAttachments = async (expenseId: string, list: Attachment[], userId: string, previous: Attachment[] = []) => {
    await db.query('DELETE FROM expense_attachments WHERE expense_id = $1', [expenseId]);
    const ts = now();
    for (const [i, a] of list.entries()) {
      await db.query(
        `INSERT INTO expense_attachments (expense_id, receipt_id, label, position, added_by, created_at) VALUES ($1, $2, $3, $4, $5, $6)`,
        [expenseId, a.receipt_id, a.label, i, previous.some((p) => p.receipt_id === a.receipt_id) ? null : userId, ts],
      );
    }
  };

  /** Role and receipt checks shared by create and update. */
  const checkWrite = async (orgId: string, role: string, fields: Fields) => {
    if (fields.status === 'approved' && !APPROVERS.includes(role)) {
      return { status: 403, detail: 'Only an owner or admin can approve expenses' };
    }
    if ('reimbursed_at' in fields && !APPROVERS.includes(role)) {
      return { status: 403, detail: 'Only an owner or admin can mark an advance as reimbursed' };
    }
    if (fields.reimbursed_at && fields.payment_source !== undefined && fields.payment_source !== 'advance') {
      return { status: 400, detail: 'Only an employee advance can be reimbursed' };
    }
    if (fields.receipt_id) {
      const receipt = await one<{ organization_id: string }>(
        db, 'SELECT organization_id FROM receipts WHERE id = $1', [fields.receipt_id],
      );
      if (!receipt || receipt.organization_id !== orgId) return { status: 400, detail: 'receipt_id is not a receipt of this organization' };
    }
    return null;
  };

  /** Same receipt file, or same seller tax ID + invoice number, already recorded in this organization. */
  const findDuplicates = (orgId: string, fields: Fields) => {
    const taxid = String(fields.vendor_taxid ?? '');
    const inv = String(fields.invoice_number ?? '');
    const receiptId = fields.receipt_id ? String(fields.receipt_id) : '';
    return all(
      db,
      `SELECT e.id, e.vendor_name, e.invoice_number, e.total, e.date FROM expenses e
       LEFT JOIN receipts r ON r.id = e.receipt_id
       WHERE e.organization_id = $1 AND (
         ($2 != '' AND $3 != '' AND e.vendor_taxid = $2 AND e.invoice_number = $3)
         OR ($4 != '' AND r.sha256 = (SELECT sha256 FROM receipts WHERE id = $4))
       )`,
      [orgId, taxid, inv, receiptId],
    );
  };

  r.get('/', async (req, res) => {
    const orgId = req.query.organization_id;
    if (typeof orgId === 'string' && orgId) {
      if (!(await membershipRole(db, req.user!.id, orgId))) return res.status(403).json({ detail: 'Not a member of this organization' });
      // ?sort=updated lists the most recently changed first (activity feeds); ?limit caps the rows
      const order = req.query.sort === 'updated' ? 'updated_at DESC' : 'date DESC NULLS LAST, created_at DESC';
      const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? ''), 10) || 0, 0), 500);
      const rows = await all<ExpenseRow>(
        db,
        `SELECT * FROM expenses WHERE organization_id = $1 ORDER BY ${order}${limit ? ` LIMIT ${limit}` : ''}`,
        [orgId],
      );
      return res.json(await withAttachments(rows));
    }
    const rows = await all<ExpenseRow>(
      db,
      `SELECT e.* FROM expenses e
       JOIN memberships m ON m.organization_id = e.organization_id AND m.user_id = $1
       ORDER BY e.date DESC NULLS LAST, e.created_at DESC`,
      [req.user!.id],
    );
    res.json(await withAttachments(rows));
  });

  /**
   * One property's files for one month, for the accountant's zip (built in the browser: a Vercel response
   * is capped at 4.5 MB). Every record except disabled ones, in date order, with its main and supporting files.
   */
  r.get('/files', async (req, res) => {
    const orgId = String(req.query.organization_id ?? '');
    const month = String(req.query.month ?? '');
    if (!orgId) return res.status(400).json({ detail: 'organization_id is required' });
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ detail: 'month must be YYYY-MM' });
    if (!(await membershipRole(db, req.user!.id, orgId))) return res.status(403).json({ detail: 'Not a member of this organization' });
    const rows = await all<ExpenseRow & { main_filename: string | null; main_mime: string | null; main_size: number | null }>(
      db,
      `SELECT e.id, e.date, e.created_at, e.vendor_name, e.vendor_taxid, e.invoice_number, e.total, e.tax_amount, e.currency,
              e.total_thb, e.category, e.status, e.receipt_id, r.filename AS main_filename, r.mime AS main_mime, r.size AS main_size
       FROM expenses e LEFT JOIN receipts r ON r.id = e.receipt_id
       WHERE e.organization_id = $1 AND e.status <> 'disabled' AND ${MONTH} = $2
       ORDER BY ${MONTH}, COALESCE(NULLIF(e.date, ''), e.created_at), e.created_at`,
      [orgId, month],
    );
    const extras = await attachmentsOf(rows.map((e) => e.id));
    const org = await one<{ organization_name: string }>(db, 'SELECT organization_name FROM organizations WHERE id = $1', [orgId]);
    res.json({
      organization_name: org?.organization_name ?? '',
      month,
      expenses: rows.map(({ main_filename, main_mime, main_size, ...e }) => ({
        ...e,
        _id: e.id,
        files: [
          ...(e.receipt_id ? [{ receipt_id: e.receipt_id, label: 'main', filename: main_filename, mime: main_mime, size: main_size }] : []),
          ...(extras.get(e.id) ?? []),
        ],
      })),
    });
  });

  r.post('/', async (req, res) => {
    const body = req.body ?? {};
    const orgId = body.organization_id;
    if (typeof orgId !== 'string' || !orgId) return res.status(400).json({ detail: 'organization_id is required' });
    const role = await membershipRole(db, req.user!.id, orgId);
    if (!role) return res.status(403).json({ detail: 'Not a member of this organization' });
    const fields = clean(body);
    if (typeof fields === 'string') return res.status(400).json({ detail: fields });
    const attachments = cleanAttachments(body.attachments);
    if (typeof attachments === 'string') return res.status(400).json({ detail: attachments });
    const problem = (await checkWrite(orgId, role, fields)) ?? (await checkAttachments(orgId, attachments ?? [], fields.receipt_id))
      ?? convert({}, fields, role, req.user!.id) ?? fxPendingApproval({}, fields);
    if (problem) return res.status(problem.status).json({ detail: problem.detail });

    if (body.allow_duplicate !== true) {
      const dups = await findDuplicates(orgId, fields);
      if (dups.length) {
        return res.status(409).json({ detail: 'This receipt looks like it was already recorded', duplicates: dups });
      }
    }
    if (fields.status === 'approved') Object.assign(fields, { approved_by: req.user!.id, approved_at: now() });
    const ts = now();
    const locked = await lockProblem(db, orgId, null, { ...fields, created_at: ts });
    if (locked) return res.status(locked.status).json({ detail: locked.detail });

    const id = newId();
    const cols = ['id', 'organization_id', 'created_by', 'created_at', 'updated_at', ...Object.keys(fields)];
    const vals = [id, orgId, req.user!.id, ts, ts, ...Object.values(fields)];
    await db.query(`INSERT INTO expenses (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, vals);
    if (attachments?.length) await saveAttachments(id, attachments, req.user!.id);
    const created = (await findOwned(id, req.user!.id))!;
    await audit(db, { orgId, userId: req.user!.id, action: 'create', entity: 'expense', entityId: id, month: monthOf(created),
      detail: { vendor_name: created.vendor_name, total: created.total, status: created.status, ...(attachments?.length ? { attachments: attachments.length } : {}) } });
    res.status(201).json((await withAttachments([created]))[0]);
  });

  r.put('/:id', async (req, res) => {
    const existing = await findOwned(req.params.id, req.user!.id);
    if (!existing) return res.status(404).json({ detail: 'Expense not found' });
    const role = (await membershipRole(db, req.user!.id, existing.organization_id))!;
    const fields = clean(req.body ?? {});
    if (typeof fields === 'string') return res.status(400).json({ detail: fields });
    const attachments = cleanAttachments((req.body ?? {}).attachments);
    if (typeof attachments === 'string') return res.status(400).json({ detail: attachments });
    const before = ((await attachmentsOf([existing.id])).get(existing.id) ?? []) as Attachment[];
    const attachmentsChanged = attachments !== undefined && !sameAttachments(before, attachments);
    if (existing.status === 'approved' && !APPROVERS.includes(role)) {
      return res.status(403).json({ detail: 'Approved expenses can only be changed by an owner or admin' });
    }
    const problem = (await checkWrite(existing.organization_id, role, fields))
      ?? (attachments === undefined && fields.receipt_id && before.some((a) => a.receipt_id === fields.receipt_id)
        ? { status: 400, detail: 'That file is already a supporting file of this expense' } : null)
      ?? (attachmentsChanged ? await checkAttachments(existing.organization_id, attachments!, 'receipt_id' in fields ? fields.receipt_id : existing.receipt_id) : null)
      ?? convert(existing, fields, role, req.user!.id) ?? fxPendingApproval(existing, fields);
    if (problem) return res.status(problem.status).json({ detail: problem.detail });
    if (fields.status === 'approved' && existing.status !== 'approved') {
      Object.assign(fields, { approved_by: req.user!.id, approved_at: now() });
    } else if (fields.status && fields.status !== 'approved') {
      Object.assign(fields, { approved_by: null, approved_at: null });
    }
    const changes: Record<string, unknown> = changedFields(existing, fields);
    if (attachmentsChanged) {
      const names = (l: Attachment[]) => l.map((a) => `${a.label}:${a.receipt_id}`);
      changes.attachments = { from: names(before), to: names(attachments!) };
    }
    const locked = await lockProblem(db, existing.organization_id, existing, { ...existing, ...fields }, Object.keys(changes));
    if (locked) return res.status(locked.status).json({ detail: locked.detail });
    const keys = Object.keys(fields);
    if (keys.length) {
      await db.query(
        `UPDATE expenses SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = $${keys.length + 1} WHERE id = $${keys.length + 2}`,
        [...Object.values(fields), now(), req.params.id],
      );
    }
    if (attachmentsChanged) await saveAttachments(existing.id, attachments!, req.user!.id, before);
    if (Object.keys(changes).length) {
      await audit(db, { orgId: existing.organization_id, userId: req.user!.id, action: 'update', entity: 'expense', entityId: existing.id,
        month: monthOf({ ...existing, ...fields }), detail: { vendor_name: existing.vendor_name, changes } });
    }
    res.json((await withAttachments([(await findOwned(req.params.id, req.user!.id))!]))[0]);
  });

  r.delete('/:id', async (req, res) => {
    const existing = await findOwned(req.params.id, req.user!.id);
    if (!existing) return res.status(404).json({ detail: 'Expense not found' });
    if (existing.status === 'approved' && !APPROVERS.includes((await membershipRole(db, req.user!.id, existing.organization_id))!)) {
      return res.status(403).json({ detail: 'Approved expenses can only be deleted by an owner or admin' });
    }
    const locked = await lockProblem(db, existing.organization_id, existing, null);
    if (locked) return res.status(locked.status).json({ detail: locked.detail });
    await db.query('DELETE FROM expenses WHERE id = $1', [req.params.id]);
    await audit(db, { orgId: existing.organization_id, userId: req.user!.id, action: 'delete', entity: 'expense', entityId: existing.id,
      month: monthOf(existing), detail: { vendor_name: existing.vendor_name, total: existing.total, status: existing.status } });
    res.status(204).end();
  });

  return r;
}
