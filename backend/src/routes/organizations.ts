import { Router } from 'express';
import type { Db } from '../db.js';
import { all, newId, now, one } from '../db.js';
import { membershipRole, requireAuth } from '../auth.js';
import { audit } from '../accounting/periods.js';
import { MONTH } from './reports.js';

type OrgRow = Record<string, unknown> & { id: string; categories: string };

const toApi = (o: OrgRow) => ({ ...o, _id: o.id, categories: JSON.parse(o.categories) });

const EDITORS = ['owner', 'admin'];
const isColor = (v: unknown) => v === null || (typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v));

/** Trimmed, de-duplicated category names, or an error message. */
function cleanCategories(v: unknown): string | string[] {
  if (!Array.isArray(v)) return 'categories must be an array';
  const out: string[] = [];
  for (const c of v) {
    if (typeof c !== 'string') return 'categories must be strings';
    const name = c.trim();
    if (!name) continue;
    if (name.length > 60) return 'category names must be 60 characters or fewer';
    if (!out.some((o) => o.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  if (out.length > 50) return 'at most 50 categories';
  return out;
}

export function organizationsRouter(db: Db): Router {
  const r = Router();
  r.use(requireAuth(db));

  r.get('/', async (req, res) => {
    const rows = await all<OrgRow>(
      db,
      `SELECT o.*, m.role FROM organizations o
       JOIN memberships m ON m.organization_id = o.id
       WHERE m.user_id = $1 ORDER BY o.created_at`,
      [req.user!.id],
    );
    res.json(rows.map(toApi));
  });

  r.post('/', async (req, res) => {
    const { organization_name, currency = 'THB', timezone = 'Asia/Bangkok', categories = [], color = null } =
      req.body ?? {};
    if (typeof organization_name !== 'string' || !organization_name.trim()) {
      return res.status(400).json({ detail: 'organization_name is required' });
    }
    const cats = cleanCategories(categories);
    if (typeof cats === 'string') return res.status(400).json({ detail: cats });
    if (!isColor(color)) return res.status(400).json({ detail: 'color must be a hex colour like #6366f1' });
    const id = newId();
    // One statement so the organization and its owner membership are created atomically.
    await db.query(
      `WITH org AS (
         INSERT INTO organizations (id, organization_name, currency, timezone, categories, color, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id
       )
       INSERT INTO memberships (user_id, organization_id, role) SELECT $8::text, id, 'owner' FROM org`,
      [id, organization_name.trim(), String(currency), String(timezone), JSON.stringify(cats), color, now(), req.user!.id],
    );
    const row = await one<OrgRow>(db, `SELECT *, 'owner' AS role FROM organizations WHERE id = $1`, [id]);
    res.status(201).json(toApi(row!));
  });

  // Rename, recolour or edit the category list. Owners and admins only.
  r.put('/:id', async (req, res) => {
    const role = await membershipRole(db, req.user!.id, req.params.id);
    if (!role) return res.status(404).json({ detail: 'Organization not found' });
    if (!EDITORS.includes(role)) return res.status(403).json({ detail: 'Only an owner or admin can edit this organization' });

    const body = req.body ?? {};
    const sets: string[] = [];
    const params: unknown[] = [];
    const set = (col: string, v: unknown) => { params.push(v); sets.push(`${col} = $${params.length}`); };

    if ('organization_name' in body) {
      if (typeof body.organization_name !== 'string' || !body.organization_name.trim()) {
        return res.status(400).json({ detail: 'organization_name is required' });
      }
      set('organization_name', body.organization_name.trim());
    }
    if ('color' in body) {
      if (!isColor(body.color)) return res.status(400).json({ detail: 'color must be a hex colour like #6366f1' });
      set('color', body.color);
    }
    if ('categories' in body) {
      const cats = cleanCategories(body.categories);
      if (typeof cats === 'string') return res.status(400).json({ detail: cats });
      set('categories', JSON.stringify(cats));
    }
    if ('rooms' in body) {
      // Sellable rooms, for occupancy / RevPAR in the management accounts
      const rooms = body.rooms === null || body.rooms === '' ? null : Number(body.rooms);
      if (rooms !== null && !(Number.isInteger(rooms) && rooms > 0 && rooms <= 10000)) return res.status(400).json({ detail: 'rooms must be a whole number of rooms' });
      set('rooms', rooms);
    }
    if (!sets.length) return res.status(400).json({ detail: 'Nothing to update' });

    params.push(req.params.id);
    await db.query(`UPDATE organizations SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    const row = await one<OrgRow>(db, 'SELECT *, $2::text AS role FROM organizations WHERE id = $1', [req.params.id, role]);
    res.json(toApi(row!));
  });

  /*
   * Category management. A category name lives in three places: the organization's list (what the review
   * form offers), each expense's `category`, and its account mapping (category_accounts). Rename, merge and
   * remove keep all three in step. Receipts in a closed month are never changed (its books are frozen):
   * they keep the old name, and the old name's account mapping is kept while any of them use it.
   */
  const NOT_CLOSED = `NOT EXISTS (SELECT 1 FROM periods p WHERE p.organization_id = e.organization_id AND p.status = 'closed' AND p.month = ${MONTH})`;

  const editor = async (userId: string, orgId: string) => {
    const role = await membershipRole(db, userId, orgId);
    if (!role) return { status: 404, detail: 'Organization not found' };
    if (!EDITORS.includes(role)) return { status: 403, detail: 'Only an owner or admin can manage categories' };
    return null;
  };
  const listOf = async (orgId: string) =>
    JSON.parse((await one<{ categories: string }>(db, 'SELECT categories FROM organizations WHERE id = $1', [orgId]))!.categories) as string[];
  const saveList = (orgId: string, list: string[]) =>
    db.query('UPDATE organizations SET categories = $1 WHERE id = $2', [JSON.stringify(list), orgId]);
  const usage = async (orgId: string, name: string) =>
    (await one<{ open: number; closed: number }>(
      db,
      `SELECT COUNT(*) FILTER (WHERE ${NOT_CLOSED})::int AS open, COUNT(*) FILTER (WHERE NOT ${NOT_CLOSED})::int AS closed
       FROM expenses e WHERE e.organization_id = $1 AND e.category = $2`,
      [orgId, name],
    ))!;
  const mappingOf = (orgId: string, category: string) =>
    one<{ account_code: string }>(db, 'SELECT account_code FROM category_accounts WHERE organization_id = $1 AND category = $2', [orgId, category]);

  /** Move every open-month receipt from one category name to another ('' = uncategorised) and carry the account mapping. */
  const moveReceipts = async (orgId: string, from: string, to: string) => {
    const moved = (await db.query(
      `UPDATE expenses e SET category = $3, updated_at = $4
       WHERE e.organization_id = $1 AND e.category = $2 AND ${NOT_CLOSED} RETURNING e.id`,
      [orgId, from, to, now()],
    )).rows.length;
    const left = (await usage(orgId, from)).closed;
    const fromMap = await mappingOf(orgId, from);
    const toMap = to ? await mappingOf(orgId, to) : undefined;
    if (fromMap && to && !toMap) {
      await db.query(
        'INSERT INTO category_accounts (organization_id, category, account_code, updated_at) VALUES ($1, $2, $3, $4)',
        [orgId, to, fromMap.account_code, now()],
      );
    }
    // The old name's mapping goes once no receipt (closed months included) uses it.
    if (fromMap && !left) await db.query('DELETE FROM category_accounts WHERE organization_id = $1 AND category = $2', [orgId, from]);
    return {
      moved,
      kept_in_closed_months: left,
      account: { from: fromMap?.account_code ?? null, to: to ? (toMap?.account_code ?? fromMap?.account_code ?? null) : null },
    };
  };

  /** GET /organizations/:id/categories: the list, plus names found only on receipts, with usage and account. */
  r.get('/:id/categories', async (req, res) => {
    const orgId = req.params.id;
    if (!(await membershipRole(db, req.user!.id, orgId))) return res.status(404).json({ detail: 'Organization not found' });
    const list = await listOf(orgId);
    const used = await all<{ category: string; count: number; open_count: number; total_thb: number | null }>(
      db,
      `SELECT e.category, COUNT(*)::int AS count, COUNT(*) FILTER (WHERE ${NOT_CLOSED})::int AS open_count,
              SUM(e.total_thb) FILTER (WHERE e.status <> 'disabled') AS total_thb
       FROM expenses e WHERE e.organization_id = $1 GROUP BY e.category`,
      [orgId],
    );
    const maps = await all<{ category: string; account_code: string }>(
      db, 'SELECT category, account_code FROM category_accounts WHERE organization_id = $1', [orgId],
    );
    const money = (v: unknown) => Math.round(Number(v ?? 0) * 100) / 100;
    const row = (name: string, inList: boolean) => {
      const u = used.find((x) => x.category === name);
      return {
        name, in_list: inList,
        count: u?.count ?? 0, open_count: u?.open_count ?? 0, closed_count: (u?.count ?? 0) - (u?.open_count ?? 0),
        total_thb: money(u?.total_thb), account_code: maps.find((x) => x.category === name)?.account_code ?? null,
      };
    };
    const blank = used.find((x) => x.category === '');
    res.json({
      categories: [
        ...list.map((n) => row(n, true)),
        ...used.filter((u) => u.category !== '' && !list.includes(u.category)).map((u) => row(u.category, false)),
      ],
      uncategorised: { count: blank?.count ?? 0, total_thb: money(blank?.total_thb) },
    });
  });

  /**
   * POST /organizations/:id/categories/rename { from, to }. If `to` is already a category this is a merge:
   * receipts move to it and post to its account. Otherwise the name changes in place and keeps its account.
   */
  r.post('/:id/categories/rename', async (req, res) => {
    const orgId = req.params.id;
    const denied = await editor(req.user!.id, orgId);
    if (denied) return res.status(denied.status).json({ detail: denied.detail });
    const from = typeof req.body?.from === 'string' ? req.body.from : '';
    const to = typeof req.body?.to === 'string' ? req.body.to.trim() : '';
    if (!from || !to) return res.status(400).json({ detail: 'from and to are required' });
    if (to.length > 60) return res.status(400).json({ detail: 'category names must be 60 characters or fewer' });
    if (from === to) return res.status(400).json({ detail: 'The new name is the same as the old one' });
    const list = await listOf(orgId);
    const u = await usage(orgId, from);
    if (!list.includes(from) && !u.open && !u.closed) return res.status(404).json({ detail: `No category "${from}"` });
    // A case-only change (meals → Meals) is a rename, not a merge into itself
    const target = list.find((c) => c !== from && c.toLowerCase() === to.toLowerCase());
    const name = target ?? to;
    if (!target && !list.includes(from) && list.length >= 50) return res.status(400).json({ detail: 'at most 50 categories' });
    const result = await moveReceipts(orgId, from, name);
    const next = target
      ? list.filter((c) => c !== from)
      : list.includes(from) ? list.map((c) => (c === from ? name : c)) : [...list, name];
    await saveList(orgId, next);
    await audit(db, { orgId, userId: req.user!.id, action: target ? 'merge' : 'rename', entity: 'category', detail: { from, to: name, ...result } });
    res.json({ merged: !!target, name, categories: next, ...result });
  });

  /**
   * POST /organizations/:id/categories/remove { name, move_to? }. When open-month receipts use the category,
   * `move_to` is required: another category to move them to, or '' to leave them uncategorised.
   */
  r.post('/:id/categories/remove', async (req, res) => {
    const orgId = req.params.id;
    const denied = await editor(req.user!.id, orgId);
    if (denied) return res.status(denied.status).json({ detail: denied.detail });
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    if (!name) return res.status(400).json({ detail: 'name is required' });
    const list = await listOf(orgId);
    const u = await usage(orgId, name);
    if (!list.includes(name) && !u.open && !u.closed) return res.status(404).json({ detail: `No category "${name}"` });
    const hasMove = !!req.body && 'move_to' in req.body;
    if (u.open && !hasMove) {
      return res.status(409).json({
        detail: `${u.open} receipt${u.open === 1 ? ' uses' : 's use'} "${name}". Choose a category to move them to, or leave them uncategorised.`,
        count: u.open,
      });
    }
    const moveTo = hasMove ? String(req.body.move_to ?? '') : '';
    if (moveTo && (moveTo === name || !list.includes(moveTo))) return res.status(400).json({ detail: 'move_to must be another category in the list' });
    const result = await moveReceipts(orgId, name, moveTo);
    const next = list.filter((c) => c !== name);
    await saveList(orgId, next);
    await audit(db, { orgId, userId: req.user!.id, action: 'remove', entity: 'category', detail: { name, move_to: moveTo, ...result } });
    res.json({ categories: next, ...result });
  });

  return r;
}
