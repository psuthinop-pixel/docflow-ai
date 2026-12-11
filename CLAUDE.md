# DocFlow AI: notes for Claude sessions

Receipt capture → expense records → (next) bookkeeping and monthly management accounts, for Thai hotel
properties. Owner/operator is the user; the accountant consumes the exports.

## Where things are
- Frontend: plain JS SPA at the repo root (`app.js`, `pages/*.js`, `services/*.js`, `style.css`). No build step.
- Backend: `backend/` (Node + TypeScript + Express, Postgres via `pg`), deployed on Vercel (`backend/api/index.ts`).
  Schema = additive statements in `backend/src/db.ts` (`ADD COLUMN IF NOT EXISTS`; never destructive).
- Extraction: `backend/src/extract/` (Typhoon, Tesseract, Claude). Scanned PDFs use poppler, with a
  pdfjs + `@napi-rs/canvas` fallback because Vercel has no poppler.
- Report definitions (spend, capex, claimable VAT, advances) live in one place: `backend/src/routes/reports.ts`.

## Plans: read before starting work
- `ROADMAP.md`: phases and status.
- `docs/ACCOUNTING.md`: bookkeeping + monthly management account design, posting rules, open decisions.
- `plan.md`: UX follow-ups and the "Still open" list.

## Business rules the owner has decided (don't change silently)
- Fuel VAT is not claimable by default; it stays in spend. Per-receipt `vat_claim` override ('yes' for
  pickup/van fuel, 'no' to exclude anything).
- Entertainment (ค่ารับรอง) VAT is not claimable by default (s.82/5(6)); it stays in cost. Entertainment = category
  saved-mapped to the account with role 'entertainment' (6170), or unmapped and named like entertainment. Months
  already closed keep the earlier treatment (VAT reports of filed months never change). `vat_claim = 'yes'` overrides.
- Capex: category Asset (or `capex = 'yes'`) is reported apart from operating spend; its VAT stays claimable.
- Files: `expenses.receipt_id` is the main file (the tax invoice that was read; reports and duplicate checks use it).
  Supporting files (payment slip, quotation, delivery note, contract, other) live in `expense_attachments`, max 10,
  saved as a whole list via `attachments` on POST/PUT `/expenses`; changing them in a closed month is locked like any edit.
  The month zip for the accountant is built in the browser from `GET /expenses/files` (Vercel caps responses at 4.5 MB).
  Files on no expense are deleted only by an owner, only when older than 7+ days (`/receipts/unlinked`), and audited.
  Stored files must stay ≤ 4.2 MB (Vercel's 4.5 MB request/response cap): photos over 2 MB are shrunk in the browser
  (`services/images.js`) and again on the server (`backend/src/images.ts`, same targets); oversize PDFs get 413.
- Categories (Settings → Categories): rename/merge/remove also move the receipts that use the category and carry its
  account mapping; receipts in closed months keep the old name (`/organizations/:id/categories`).
- Food & drink for staff is staff welfare (6115 ค่าสวัสดิการพนักงาน), not entertainment (6170 ค่ารับรอง); category
  suggestions follow that, entertainment/client names still suggest 6170. Suggestions are never saved on their own.
- `payment_source`: 'company' (direct transfer) or 'advance' (สำรองจ่าย). `reimbursed_at` is owner/admin only.
- Dates are Western year (dd/mm/yyyy) in exports; seller branch stored as the 5-digit RD code.
- Approval and FX rates are owner/admin only. Closing a month: owner/admin; reopening: owner only, with a reason.
- A closed month is locked (HTTP 423) and its journal is a frozen snapshot; never post into or edit a closed month (receipts and revenue).
- Revenue lines are entered net of VAT, with OTA commission separate (it is an operating cost); GOP is before depreciation.
- No accounting software yet: DocFlow keeps its own management journal on a seeded Thai SME chart of
  accounts and exports a neutral journal format (see `docs/ACCOUNTING.md` → Goal).

## Conventions
- Tests: `cd backend && npm test` (node:test + PGlite; no external DB). Add a test with every rule change.
- Typecheck: `cd backend && npx tsc --noEmit`. Frontend: `node --check pages/<file>.js`.
- Claude API: `@anthropic-ai/sdk`, model `claude-opus-5-5` (env `CLAUDE_MODEL`), structured outputs,
  server-side `fallbacks: 'default'`. Never let the model invent numbers in reports; numbers come from SQL.
