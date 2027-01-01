// AI OCR Receipt Reader Page
window.ReceiptsPage = {
  ocrRunning: false,
  ocrDone: false,
  currentFile: null,
  ocrResult: null,
  expenses: [],
  loading: false,
  statusFilter: 'all',
  search: ReceiptSearch.empty(),
  fxEdited: null, // 'total_thb' or 'fx_rate': whichever FX input the owner typed in last
  currencies: ['THB', 'USD', 'EUR', 'GBP', 'SGD', 'HKD', 'JPY', 'CNY', 'AUD'],

  render(companyId) {
    // Refetch on every visit so approvals and uploads made elsewhere show up;
    // keep the current rows on screen while the same property reloads
    if (this.lastCompanyId !== companyId) {
      this.expenses = [];
      this.search = ReceiptSearch.empty();
    }
    this.lastCompanyId = companyId;
    this.loadExpenses(companyId);

    return `
      <div class="page-header">
        <div class="page-header-left">
          <h1>${UI.isFui() ? UI.fui('Receipts') : '🔍 Receipts'}</h1>
          <p>Upload a receipt image or PDF — fields are extracted on the server for you to review</p>
        </div>
      </div>

      <div class="grid-2" style="margin-bottom:20px">
        <div>
          <div class="upload-zone" id="uploadZone" ondragover="ReceiptsPage.onDragOver(event)" ondragleave="ReceiptsPage.onDragLeave(event)" ondrop="ReceiptsPage.onDrop(event)">
            <input type="file" accept="image/jpeg,image/png,image/webp,.pdf" onchange="ReceiptsPage.onFileSelect(event)" id="fileInput">
            <span class="upload-zone-icon">${UI.icon('upload', '📤')}</span>
            <h3>Drop receipt here or click to browse</h3>
            <p>Supports JPG, PNG, WebP, PDF · Large photos are shrunk automatically · PDF up to 4 MB</p>
            <div style="margin-top:16px;display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
              <span class="badge badge-info">📷 Photo</span>
              <span class="badge badge-info">📄 PDF</span>
              <span class="badge badge-info">🖼 Screenshot</span>
            </div>
          </div>

          <div id="filePreview" style="display:none;margin-top:16px">
            <div class="card" id="previewCard">
              <div style="display:flex;align-items:center;gap:12px;margin-bottom:14px">
                <span style="font-size:2rem" id="previewIcon">📄</span>
                <div style="flex:1">
                  <div style="font-weight:700" id="previewName">receipt.jpg</div>
                  <div style="font-size:0.78rem;color:var(--text-secondary)" id="previewSize">2.1 MB</div>
                </div>
                <button class="btn btn-primary" id="ocrBtn" onclick="ReceiptsPage.runOCR()">🤖 Run AI OCR</button>
              </div>
              <div id="ocrProgressArea" style="display:none">
                <div style="font-size:0.8rem;color:var(--text-secondary);margin-bottom:6px" id="ocrStatusText">Initializing AI...</div>
                <div class="progress-bar"><div class="progress-fill" id="ocrProgress" style="width:0%"></div></div>
              </div>
            </div>
          </div>

          <div class="card" style="margin-top:16px">
            <div class="card-title" style="margin-bottom:8px">🇹🇭 Thai & English receipts</div>
            <p style="font-size:0.82rem;color:var(--text-secondary)">
              The server reads the receipt and fills in the vendor, 13-digit tax ID, invoice number, date (พ.ศ. converted), VAT and total.
              Always check the fields before saving — warnings appear above the form.
            </p>
          </div>
        </div>

        <div id="ocrResultPanel" style="display:${this.ocrDone ? 'block' : 'none'}">
          ${this.renderOcrResult()}
        </div>
        <div id="ocrPlaceholder" style="${this.ocrDone ? 'display:none' : ''}">
          <div class="card" style="height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:300px;text-align:center">
            <div style="font-size:3rem;margin-bottom:16px">${UI.icon('scan', '🤖')}</div>
            <div style="font-size:1.1rem;font-weight:700;margin-bottom:8px">AI OCR Ready</div>
            <p style="font-size:0.85rem;color:var(--text-secondary);max-width:240px">Upload a receipt to see the extracted data appear here</p>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <div class="card-title">${UI.isFui() ? UI.fui('Processed // receipts') : '💳 Processed Receipts'}</div>
            <div class="card-subtitle" id="expensesSubtitle" aria-live="polite">${this.recordCount()}</div>
          </div>
        </div>
        ${this.renderSearch()}
        <div class="filter-chips" id="statusFilterChips" role="tablist" aria-label="Filter by status">${this.renderFilterChips()}</div>
        <div id="expensesTableContainer">
            ${this.renderExpensesTable()}
        </div>
      </div>
    `;
  },

  renderSearch() {
    const s = this.search;
    return `
        <div class="receipt-search" role="search" aria-label="Search receipts">
          <div class="receipt-search-box">
            ${UI.svg('search')}
            <input class="form-input" type="search" id="receiptSearch" value="${esc(s.q)}" autocomplete="off"
              placeholder="Vendor, invoice no., tax ID, amount, note…" aria-label="Search receipts"
              oninput="ReceiptsPage.setSearch('q', this.value)">
          </div>
          <select class="form-select" id="receiptSearchCategory" aria-label="Category" onchange="ReceiptsPage.setSearch('category', this.value)">${this.renderCategoryOptions()}</select>
          <label class="receipt-search-date">From <input class="form-input" type="date" id="receiptSearchFrom" value="${esc(s.from)}" onchange="ReceiptsPage.setSearch('from', this.value)"></label>
          <label class="receipt-search-date">To <input class="form-input" type="date" id="receiptSearchTo" value="${esc(s.to)}" onchange="ReceiptsPage.setSearch('to', this.value)"></label>
          <button class="btn btn-ghost btn-sm" id="receiptSearchClear" onclick="ReceiptsPage.clearSearch()" ${ReceiptSearch.isActive(s) ? '' : 'hidden'}>✕ Clear</button>
        </div>`;
  },

  // The property's list plus any older name still on a receipt (closed months keep theirs)
  renderCategoryOptions() {
    const names = [...new Set([...this.categories(), ...this.expenses.map(e => e.category), this.search.category].filter(Boolean))];
    return `<option value="">All categories</option>${names.map(c => `<option value="${esc(c)}" ${c === this.search.category ? 'selected' : ''}>${esc(c)}</option>`).join('')}`;
  },

  setSearch(key, value) {
    this.search[key] = value;
    this.refreshList();
  },

  clearSearch() {
    this.search = ReceiptSearch.empty();
    for (const id of ['receiptSearch', 'receiptSearchFrom', 'receiptSearchTo']) {
      const el = document.getElementById(id);
      if (el) el.value = '';
    }
    this.refreshList();
    document.getElementById('receiptSearch')?.focus();
  },

  renderFilterChips() {
    // Counts follow the search, so a match under another status is easy to spot
    const found = ReceiptSearch.filter(this.expenses, this.search);
    const filters = [
      ['all', 'All'], ['draft', 'Drafts'], ['confirmed', 'Awaiting approval'], ['approved', 'Approved'], ['disabled', 'Disabled'],
      ['fx', UI.isFui() ? 'FX pending' : '💱 Needs THB amount'],
    ];
    return filters.map(([key, label]) => {
      const count = key === 'all' ? found.length
        : key === 'fx' ? found.filter(e => Money.fxPending(e)).length
        : found.filter(e => e.status === key).length;
      if (key === 'fx' && !count && this.statusFilter !== 'fx') return '';
      return `<button class="filter-chip ${this.statusFilter === key ? 'active' : ''}"${UI.isFui() ? ` role="tab" aria-selected="${this.statusFilter === key}"` : ''} onclick="ReceiptsPage.setFilter('${key}')">${label} · ${count}</button>`;
    }).join('');
  },

  recordCount() {
    const n = this.expenses.length;
    const all = `${n} record${n === 1 ? '' : 's'}`;
    return ReceiptSearch.isActive(this.search) ? `${ReceiptSearch.filter(this.expenses, this.search).length} of ${all} match your search` : all;
  },

  setFilter(status) {
    this.statusFilter = status;
    this.refreshList();
  },

  refreshList() {
    const container = document.getElementById('expensesTableContainer');
    if (container) container.innerHTML = this.renderExpensesTable();
    const chips = document.getElementById('statusFilterChips');
    if (chips) chips.innerHTML = this.renderFilterChips();
    const subtitle = document.getElementById('expensesSubtitle');
    if (subtitle) subtitle.textContent = this.recordCount();
    const category = document.getElementById('receiptSearchCategory');
    if (category && document.activeElement !== category) category.innerHTML = this.renderCategoryOptions();
    const clear = document.getElementById('receiptSearchClear');
    if (clear) clear.hidden = !ReceiptSearch.isActive(this.search);
  },

  renderExpensesTable() {
    if (this.loading && this.expenses.length === 0) {
      return [1, 2, 3].map(() => '<div class="skeleton" style="height:40px;margin-bottom:10px"></div>').join('');
    }
    if (this.loadError) return `<div style="padding:20px;text-align:center;color:var(--red)">⚠️ Couldn't load expenses: ${esc(this.loadError)} <button class="btn btn-secondary btn-sm" style="margin-left:8px" onclick="ReceiptsPage.loadExpenses(App.currentCompany)">↻ Retry</button></div>`;
    if (this.expenses.length === 0) return '<div style="padding:20px;text-align:center;color:var(--text-secondary)">No receipts yet — upload one above.</div>';

    // Keep each record's index into this.expenses: the row actions look it up by index
    const searching = ReceiptSearch.isActive(this.search);
    const found = new Set(ReceiptSearch.filter(this.expenses, this.search));
    const rows = this.expenses
      .map((e, idx) => ({ e, idx }))
      .filter(({ e }) => found.has(e))
      .filter(({ e }) => this.statusFilter === 'all' || (this.statusFilter === 'fx' ? Money.fxPending(e) : e.status === this.statusFilter));
    if (rows.length === 0 && searching) {
      return `<div style="padding:20px;text-align:center;color:var(--text-secondary)">${found.size
        ? `No matches with this status, but ${found.size} under other statuses. <button class="btn btn-secondary btn-sm" style="margin-left:8px" onclick="ReceiptsPage.setFilter('all')">Show all matches</button>`
        : 'No receipts match your search. <button class="btn btn-secondary btn-sm" style="margin-left:8px" onclick="ReceiptsPage.clearSearch()">Clear search</button>'}</div>`;
    }
    if (rows.length === 0) return `<div style="padding:20px;text-align:center;color:var(--text-secondary)">${this.statusFilter === 'fx' ? 'No receipts waiting for an exchange rate.' : 'Nothing here — no records with this status.'}</div>`;

    const F = UI.isFui();
    // Mission Control: the original amount and its THB value get their own columns, and
    // receipts without a rate are called out with the action that fixes them
    const pendingIdx = F ? this.expenses.findIndex(e => Money.fxPending(e)) : -1;
    const fxBanner = pendingIdx < 0 ? '' : `
        <div class="fui-banner" role="status">
          <span>${UI.icon('alert', '⚠️')} No THB rate — excluded from spend total</span>
          <button class="btn btn-primary btn-sm" onclick="ReceiptsPage.viewExpense(${pendingIdx})">${UI.fui('Set FX rate')}</button>
        </div>`;
    const thbCell = e => {
      const thb = Money.thb(e);
      return thb == null ? '<span class="fx-pending-cell">— PENDING</span>' : Money.format(thb);
    };

    return `${fxBanner}
        <div class="table-scroll"><table class="data-table">
          <thead><tr>
            <th>Vendor</th><th>Date</th>${F ? '<th>Amount</th><th>THB</th>' : '<th>Amount</th>'}<th>Category</th><th>Tax Info</th><th>Status</th><th style="text-align:right">Actions</th>
          </tr></thead>
          <tbody>
            ${rows.map(({ e, idx }) => {
              const hasTax = e.tax_amount && parseFloat(e.tax_amount) > 0;
              return `
            <tr>
              <td>${esc(e.vendor_name)}${e.invoice_number ? `<div style="font-size:0.72rem;color:var(--text-secondary)">#${esc(e.invoice_number)}</div>` : ''}</td>
              <td>${fmtDate(e.date)}</td>
              ${F ? `<td>${Money.format(e.total, e.currency)}</td><td class="num-strong">${thbCell(e)}</td>` : `<td style="font-weight:700">${Money.cell(e)}</td>`}
              <td>${e.category ? `<span class="badge badge-info">${esc(e.category)}</span>` : ''}</td>
              <td>
                ${Money.isForeign(e)
                  ? `<span style="font-size:0.8rem;color:var(--text-secondary)">${hasTax ? `${Money.format(e.tax_amount, e.currency)} tax` : 'Foreign'}</span>`
                  : hasTax
                  ? `<span style="font-size:0.8rem;color:var(--green)">${fmtTHB(e.tax_amount)} VAT</span>` 
                  : `<span class="badge badge-error badge-notax">${UI.icon('alert', '⚠️')} No Tax</span>`}
              </td>
              <td><span class="badge badge-${esc(e.status)}">${esc(e.status)}</span></td>
              <td style="text-align:right">
                ${e.receipt_id ? `<button class="btn btn-ghost btn-sm" onclick="ReceiptsPage.openFile('${e.receipt_id}')"${F ? ' aria-label="Open file"' : ''} title="${1 + (e.attachments || []).length} file(s)">${UI.icon('clip', '📎')}${(e.attachments || []).length ? `<span style="font-size:0.7rem;margin-left:2px">+${e.attachments.length}</span>` : ''}</button>` : ((e.attachments || []).length ? `<button class="btn btn-ghost btn-sm" onclick="ReceiptsPage.viewExpense(${idx})" title="Supporting files only">${UI.icon('clip', '📎')}<span style="font-size:0.7rem;margin-left:2px">${e.attachments.length}</span></button>` : '')}
                ${this.canApprove() && e.status === 'confirmed' && !Money.fxPending(e) ? `<button class="btn btn-ghost btn-sm" onclick="ReceiptsPage.approve(${idx})">${UI.icon('check', '✔')} Approve</button>` : ''}
                ${F && Money.fxPending(e) ? `<button class="btn btn-primary btn-sm" onclick="ReceiptsPage.viewExpense(${idx})">${UI.fui('Set FX rate')}</button>` : `<button class="btn btn-ghost btn-sm" onclick="ReceiptsPage.viewExpense(${idx})">${UI.icon('edit', '✏️')} Edit</button>`}
              </td>
            </tr>`;
            }).join('')}
          </tbody>
        </table></div>
    `;
  },

  async loadExpenses(companyId) {
    this.loading = true;
    this.loadError = null;
    this.refreshList();
    try {
      this.expenses = await window.ExpenseApi.listExpenses(companyId);
      App.setDraftCount(this.expenses);
    } catch (error) {
      console.error('Failed to load expenses:', error);
      this.loadError = error.message || 'Unknown error';
    } finally {
      this.loading = false;
      this.refreshList();
    }
  },

  categories() {
    const org = (App.organizations || []).find(o => (o._id || o.id) === App.currentCompany);
    return org && org.categories && org.categories.length ? org.categories : MockData.categories;
  },

  canApprove() {
    const org = (App.organizations || []).find(o => (o._id || o.id) === App.currentCompany);
    return !!org && ['owner', 'admin'].includes(org.role);
  },

  renderOcrResult(r) {
    r = r || this.ocrResult;
    if (!r) return '';
    const isEditing = !!r.id;
    const field = (name, label, value, attrs = '') =>
      `<div class="ocr-field"><div class="ocr-field-label">${label}</div><input class="ocr-field-input" data-field="${name}" value="${esc(value)}" ${attrs}></div>`;
    const cats = this.categories();
    const engine = { claude: 'Claude', typhoon: 'Typhoon OCR', tesseract: 'Tesseract (Thai + English)' }[r.engine] || r.engine || 'OCR';
    return `
    <div class="ocr-panel">
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:20px;padding-bottom:16px;border-bottom:1px solid var(--border)">
        <div style="width:36px;height:36px;background:${isEditing ? 'var(--blue-soft)' : 'var(--green-soft)'};border-radius:8px;display:flex;align-items:center;justify-content:center;color:${isEditing ? 'var(--indigo)' : 'var(--green)'};font-size:1.2rem">
          ${isEditing ? '✏️' : '✓'}
        </div>
        <div>
          <div style="font-weight:700">${isEditing ? 'Edit Expense' : 'Extraction Complete'}</div>
          <div style="font-size:0.78rem;color:var(--text-secondary)">
            ${isEditing ? 'Update details below' : `${engine}${r.confidence != null ? ` · Confidence ${r.confidence}%` : ''} · Review and confirm`}
          </div>
        </div>
        <span class="badge ${isEditing ? 'badge-info' : 'badge-confirmed'}" style="margin-left:auto">
          ${isEditing ? 'Existing Record' : (r.is_tax_invoice ? 'Tax invoice' : 'Receipt')}
        </span>
      </div>
      ${(r.duplicates || []).length ? `
      <div style="padding:10px 12px;border-radius:8px;margin-bottom:12px;background:var(--red-soft);color:var(--red);font-size:0.8rem">
        ⚠️ Possible duplicate of ${r.duplicates.map(d => `${esc(d.vendor_name)} ฿${Number(d.total).toLocaleString()}${d.invoice_number ? ` #${esc(d.invoice_number)}` : ''}`).join(', ')}
      </div>` : ''}
      ${(r.warnings || []).length ? `
      <div style="padding:10px 12px;border-radius:8px;margin-bottom:12px;background:var(--amber-soft);color:var(--amber);font-size:0.8rem">
        ${r.warnings.map(w => `• ${esc(w)}`).join('<br>')}
      </div>` : ''}
      ${field('vendor_name', '🏪 Vendor / Store', r.vendor_name)}
      ${field('vendor_taxid', '🆔 Vendor Tax ID', r.vendor_taxid, 'inputmode="numeric" maxlength="13" placeholder="13 digits"')}
      ${field('vendor_branch', '🏢 Head office / branch', r.vendor_branch || '', 'placeholder="00000 = head office, 00012 = สาขาที่ 12" title="As printed on the tax invoice: สำนักงานใหญ่ (00000) or สาขาที่ and its number"')}
      ${field('invoice_number', '🔢 Invoice / Receipt No.', r.invoice_number)}
      ${field('date', '📅 Date', r.date || '', 'type="date"')}
      <div class="ocr-field">
        <div class="ocr-field-label">💱 Currency</div>
        <select class="ocr-field-input" data-field="currency" onchange="ReceiptsPage.onCurrencyChange(this.value)">
          ${[...new Set([...this.currencies, r.currency || 'THB'])].map(c => `<option ${c === (r.currency || 'THB') ? 'selected' : ''}>${esc(c)}</option>`).join('')}
        </select>
      </div>
      ${field('total', '💰 Total Amount (incl. VAT)', r.total ?? '', 'inputmode="decimal" oninput="ReceiptsPage.onFxInput()"')}
      ${field('tax_amount', '🧾 VAT', r.tax_amount ?? '', 'inputmode="decimal"')}
      ${this.renderFx(r)}
      <div class="ocr-field" id="supplyTypeField" title="For ภ.พ.36: services from a foreign seller carry 7% reverse-charge VAT, even when billed in THB (e.g. GoDaddy); imported goods pay VAT at customs. Leave unset for Thai sellers.">
        <div class="ocr-field-label">📦 Service or goods (ภ.พ.36)</div>
        <select class="ocr-field-input" data-field="supply_type">
          ${[['', '— not set —'], ['service', 'Service (ภ.พ.36 applies)'], ['goods', 'Goods (VAT at customs)']].map(([v, l]) => `<option value="${v}" ${v === (r.supply_type || '') ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
      </div>
      <div class="ocr-field" title="Auto: VAT on fuel (passenger cars) and on entertainment (ค่ารับรอง) is not claimable. Choose Claimable for pickup/van/truck fuel, or for a meal that is really staff welfare.">
        <div class="ocr-field-label">✅ Input VAT claim</div>
        <select class="ocr-field-input" data-field="vat_claim">
          ${[['', 'Auto (fuel, entertainment = not claimable)'], ['yes', 'Claimable (e.g. pickup / van fuel)'], ['no', 'Not claimable']].map(([v, l]) => `<option value="${v}" ${v === (r.vat_claim || '') ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
      </div>
      <div class="ocr-field" title="Company account: paid by direct transfer. Employee advance: someone paid out of pocket and must be reimbursed.">
        <div class="ocr-field-label">💳 Paid from</div>
        <select class="ocr-field-input" data-field="payment_source" onchange="ReceiptsPage.onPaymentSource(this.value)">
          ${[['', '— not set —'], ['company', 'Company account (direct transfer)'], ['advance', 'Employee advance (to reimburse)']].map(([v, l]) => `<option value="${v}" ${v === (r.payment_source || '') ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
      </div>
      <div id="advanceSection" style="${r.payment_source === 'advance' ? '' : 'display:none'}">
        ${field('paid_by', '🙋 Paid by (to reimburse)', r.paid_by || (r.payment_source === 'advance' && !r.id ? App.currentUser?.name || '' : ''), 'placeholder="Who paid out of pocket"')}
        ${this.canApprove()
          ? `<div class="ocr-field"><div class="ocr-field-label">✅ Reimbursed on</div><input class="ocr-field-input" data-reimb="1" type="date" value="${esc(r.reimbursed_at || '')}" title="Leave blank until the advance is paid back"></div>`
          : `<div style="font-size:0.8rem;color:var(--amber);margin:4px 0 8px">${r.reimbursed_at ? `✅ Reimbursed on ${esc(r.reimbursed_at)}` : '⏳ Waiting for an owner/admin to reimburse'}</div>`}
      </div>
      <div class="ocr-field" title="Capex (FF&E, machines, renovation) is reported apart from operating spend. Auto: category Asset = capex.">
        <div class="ocr-field-label">🏗 Capex (asset)</div>
        <select class="ocr-field-input" data-field="capex">
          ${[['', 'Auto (category Asset = capex)'], ['yes', 'Capex: asset purchase'], ['no', 'Operating expense']].map(([v, l]) => `<option value="${v}" ${v === (r.capex || '') ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
      </div>
      <div class="ocr-field">
        <div class="ocr-field-label">🏷 Category</div>
        <select class="ocr-field-input" data-field="category" onchange="ReceiptsPage.onCategoryChange(this)">
          <option value="">—</option>
          ${cats.map(c => `<option ${c === r.category ? 'selected' : ''}>${esc(c)}</option>`).join('')}
          ${r.category && !cats.includes(r.category) ? `<option value="${esc(r.category)}" selected>${esc(r.category)} (not in list)</option>` : ''}
          ${this.canApprove() ? `<option value="__new__">＋ New category…</option>` : ''}
        </select>
      </div>
      ${field('vendor_address', '📍 Vendor Address', r.vendor_address || '')}
      <div class="ocr-field" style="align-items: flex-start;">
        <div class="ocr-field-label" style="margin-top: 8px;">📝 Notes</div>
        <textarea class="ocr-field-input" data-field="notes" style="height: 70px; resize: vertical;">${esc(r.notes || '')}</textarea>
      </div>
      ${r.ocr_text ? `
      <details style="margin-top:8px;font-size:0.75rem;color:var(--text-secondary)">
        <summary style="cursor:pointer">Raw text read from the receipt</summary>
        <pre style="white-space:pre-wrap;font-size:0.72rem;max-height:200px;overflow:auto">${esc(r.ocr_text)}</pre>
      </details>` : ''}
      <div id="attachmentBox">${this.renderAttachment(r)}</div>
      <div class="ocr-field" style="flex-direction:row;align-items:center;padding:12px;background:var(--bg-base);border-radius:8px;margin-top:10px;border:1px dashed var(--border)">
        <div style="flex:1">
            <div style="font-weight:700;font-size:0.85rem">🚫 Disable Expense</div>
            <div style="font-size:0.75rem;color:var(--text-secondary)">Ignore in dashboard and reports</div>
        </div>
        <input type="checkbox" id="disableExpenseToggle" style="width:20px;height:20px;cursor:pointer" ${r.status === 'disabled' ? 'checked' : ''}>
      </div>
      <div style="display:flex;gap:10px;margin-top:20px">
        <button class="btn btn-primary" style="flex:1;justify-content:center" onclick="ReceiptsPage.confirmExpense()">
          ${isEditing ? '💾 Update Expense' : '✅ Confirm & Save'}
        </button>
        ${!isEditing ? `<button class="btn btn-secondary" onclick="ReceiptsPage.confirmExpense('draft')">Save draft</button>` : ''}
        <button class="btn btn-ghost" onclick="ReceiptsPage.discardOcr()">🗑 Discard</button>
      </div>
    </div>`;
  },

  attachmentLabels: [
    ['payment_slip', 'Payment slip'], ['quotation', 'Quotation'], ['delivery_note', 'Delivery note'],
    ['contract', 'Contract'], ['other', 'Other'],
  ],
  thumbs: {}, // receipt id → object URL of an image thumbnail

  /** Supporting files as the API takes them. */
  attachmentKey(list) {
    return JSON.stringify((list || []).map(a => ({ receipt_id: a.receipt_id, label: a.label || 'other' })));
  },

  attachmentsChanged(r) {
    return this.attachmentKey(r.attachments) !== this.attachmentKey(r._origAttachments);
  },

  /**
   * Files on the expense: the main file (tax invoice / receipt that was read) and supporting files
   * (payment slip, quotation...). Changes stay on screen until the expense is saved.
   */
  renderAttachment(r) {
    const isEditing = !!r.id;
    const mainChanged = isEditing && (r.receipt_id || null) !== (r._origReceiptId || null);
    const changed = mainChanged || this.attachmentsChanged(r);
    const list = r.attachments || [];
    const kb = m => (m && m.size ? `${Math.max(1, Math.round(m.size / 1024))} KB` : '');
    const thumb = (id, m) => `
      <div onclick="ReceiptsPage.openFile('${esc(id)}')" title="Open full size" style="cursor:pointer;width:56px;height:56px;flex:none;border-radius:6px;overflow:hidden;background:var(--bg-card, #111);display:flex;align-items:center;justify-content:center;border:1px solid var(--border)">
        ${this.thumbs[id] ? `<img src="${this.thumbs[id]}" alt="" style="width:100%;height:100%;object-fit:cover">` : `<span style="font-size:1.5rem">${m && m.mime === 'application/pdf' ? '📄' : '🧾'}</span>`}
      </div>`;
    const name = m => `<div style="font-size:0.85rem;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${m ? esc(m.filename || 'File') : 'Loading…'}</div>`;
    const btn = (label, onclick, title = '') => `<button class="btn btn-ghost btn-sm" style="padding:4px 8px" ${title ? `title="${title}"` : ''} onclick="${onclick}">${label}</button>`;
    const row = inner => `<div style="display:flex;gap:10px;align-items:center;padding:8px 0;border-top:1px solid var(--border)">${inner}</div>`;

    const main = r.receipt_id
      ? row(`${thumb(r.receipt_id, r._file)}
          <div style="flex:1;min-width:0">
            ${name(r._file)}
            <div style="font-size:0.75rem;color:var(--text-secondary)"><span class="badge badge-info" style="font-size:0.65rem;padding:1px 6px">Main</span> Tax invoice / receipt${kb(r._file) ? ` · ${kb(r._file)}` : ''}</div>
          </div>
          <div style="display:flex;gap:2px;flex-wrap:wrap;justify-content:flex-end">
            ${btn('👁', `ReceiptsPage.openFile('${esc(r.receipt_id)}')`, 'View')}
            ${isEditing ? btn('🔄', `ReceiptsPage.pickFile('main')`, 'Replace') + btn('✖', 'ReceiptsPage.removeMain()', 'Remove') : ''}
          </div>`)
      : row(`<div style="flex:1;font-size:0.8rem;color:var(--text-secondary)">No main file. The accountant needs the tax invoice or receipt.</div>
          ${btn('📤 Attach main file', `ReceiptsPage.pickFile('main')`)}`);

    const extras = list.map((a, i) => row(`${thumb(a.receipt_id, a)}
        <div style="flex:1;min-width:0">
          ${name(a)}
          <select class="ocr-field-input" style="margin-top:4px;padding:3px 6px;font-size:0.75rem;height:auto" onchange="ReceiptsPage.setAttachmentLabel(${i}, this.value)">
            ${this.attachmentLabels.map(([v, l]) => `<option value="${v}" ${v === (a.label || 'other') ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
        </div>
        <div style="display:flex;gap:2px;flex-wrap:wrap;justify-content:flex-end">
          ${btn('👁', `ReceiptsPage.openFile('${esc(a.receipt_id)}')`, 'View')}
          ${isEditing ? btn('⭐', `ReceiptsPage.makeMain(${i})`, 'Make this the main file') : ''}
          ${btn('✖', `ReceiptsPage.removeAttachment(${i})`, 'Remove')}
        </div>`)).join('');

    return `<div style="padding:12px;background:var(--bg-base);border-radius:8px;margin-top:10px;border:1px dashed var(--border)">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;gap:8px">
        <div style="font-weight:700;font-size:0.85rem">📎 Files <span style="font-weight:400;color:var(--text-secondary)">(${(r.receipt_id ? 1 : 0) + list.length})</span></div>
        <div style="display:flex;gap:6px;align-items:center">
          ${changed ? `<span class="badge badge-pending" title="Saved with the expense">Unsaved</span>` : ''}
          ${changed && isEditing ? btn('↩ Undo', 'ReceiptsPage.undoAttachment()') : ''}
        </div>
      </div>
      ${main}${extras}
      ${this.attachBusy ? `<div style="font-size:0.8rem;color:var(--text-secondary);padding-top:8px">⏳ Uploading…</div>` : ''}
      <div style="padding-top:8px;border-top:1px solid var(--border)">
        <button class="btn btn-secondary btn-sm" onclick="ReceiptsPage.pickFile('extra')" ${list.length >= 10 ? 'disabled title="Up to 10 supporting files"' : ''}>＋ Add supporting file</button>
        <span style="font-size:0.72rem;color:var(--text-secondary);margin-left:6px">Payment slip, quotation, delivery note…</span>
      </div>
      <input type="file" id="attachInput" accept="image/jpeg,image/png,image/webp,.pdf" style="display:none" onchange="ReceiptsPage.onAttachSelect(event)">
    </div>`;
  },

  refreshAttachment() {
    const el = document.getElementById('attachmentBox');
    if (el && this.ocrResult) el.innerHTML = this.renderAttachment(this.ocrResult);
  },

  pickFile(target) {
    this.attachTarget = target;
    const input = document.getElementById('attachInput');
    if (!input) return;
    input.multiple = target === 'extra';
    input.click();
  },

  /** Load the main file's details and thumbnails for every image shown; drop thumbnails no longer shown. */
  async loadAttachment() {
    const r = this.ocrResult;
    if (!r) return;
    const ids = [r.receipt_id, ...(r.attachments || []).map(a => a.receipt_id)].filter(Boolean);
    for (const [id, url] of Object.entries(this.thumbs)) {
      if (!ids.includes(id)) { URL.revokeObjectURL(url); delete this.thumbs[id]; }
    }
    this.refreshAttachment();
    if (r.receipt_id && (!r._file || r._file._id !== r.receipt_id)) {
      const id = r.receipt_id;
      try { r._file = await ReceiptApi.info(id); } catch { r._file = { _id: id, filename: 'File unavailable', mime: '' }; }
    }
    const metas = [[r.receipt_id, r._file], ...(r.attachments || []).map(a => [a.receipt_id, a])];
    for (const [id, m] of metas) {
      if (!id || this.thumbs[id] || !/^image\//.test((m && m.mime) || '')) continue;
      try { this.thumbs[id] = await ReceiptApi.fileUrl(id); } catch { /* icon instead */ }
    }
    if (this.ocrResult === r) this.refreshAttachment();
  },

  async onAttachSelect(event) {
    const files = [...event.target.files];
    event.target.value = '';
    const r = this.ocrResult;
    if (!files.length || !r) return;
    const target = this.attachTarget || 'extra';
    r.attachments = r.attachments || [];
    this.attachBusy = true;
    this.refreshAttachment();
    try {
      for (const file of target === 'main' ? files.slice(0, 1) : files) {
        if (target === 'extra' && r.attachments.length >= 10) { App.showToast('error', 'Up to 10 supporting files'); break; }
        const res = await ReceiptApi.upload(App.currentCompany, file, { extract: false });
        const others = (res.duplicates || []).filter(d => d.id !== r.id);
        if (others.length && !confirm(`${file.name} is already on ${others.map(d => `${d.vendor_name || 'an expense'} ฿${Number(d.total || 0).toLocaleString()}`).join(', ')}. Attach it here too?`)) continue;
        const rc = res.receipt;
        const known = [r.receipt_id, ...r.attachments.map(a => a.receipt_id)];
        if (known.includes(rc._id)) continue;
        if (target === 'main') { r.receipt_id = rc._id; r._file = rc; }
        else r.attachments.push({ receipt_id: rc._id, label: r.attachments.length ? 'other' : 'payment_slip', filename: rc.filename, mime: rc.mime, size: rc.size, created_at: rc.created_at });
      }
    } catch (error) {
      App.showToast('error', '❌ ' + error.message);
    } finally {
      this.attachBusy = false;
      this.loadAttachment();
    }
  },

  setAttachmentLabel(i, label) {
    const a = this.ocrResult?.attachments?.[i];
    if (a) { a.label = label; this.refreshAttachment(); }
  },

  removeAttachment(i) {
    const r = this.ocrResult;
    if (!r || !r.attachments?.[i]) return;
    r.attachments.splice(i, 1);
    this.loadAttachment();
  },

  /** Swap a supporting file with the main file (e.g. the full tax invoice arrived after the slip was scanned). */
  makeMain(i) {
    const r = this.ocrResult;
    const a = r?.attachments?.[i];
    if (!a) return;
    const old = r.receipt_id ? { receipt_id: r.receipt_id, label: 'other', ...(r._file || {}) } : null;
    r.attachments.splice(i, 1, ...(old ? [{ receipt_id: old.receipt_id, label: 'other', filename: old.filename, mime: old.mime, size: old.size, created_at: old.created_at }] : []));
    r.receipt_id = a.receipt_id;
    r._file = { _id: a.receipt_id, filename: a.filename, mime: a.mime, size: a.size, created_at: a.created_at };
    this.loadAttachment();
  },

  removeMain() {
    const r = this.ocrResult;
    if (!r || !confirm('Remove the main file from this expense? (Saved when you click Update Expense.)')) return;
    r.receipt_id = null;
    r._file = null;
    this.loadAttachment();
  },

  undoAttachment() {
    const r = this.ocrResult;
    if (!r) return;
    r.receipt_id = r._origReceiptId || null;
    r._file = null;
    r.attachments = (r._origAttachments || []).map(a => ({ ...a }));
    this.loadAttachment();
  },

  /** "+ New category…" on the review form (owner/admin): adds it to the property's list and selects it. */
  async onCategoryChange(select) {
    if (select.value !== '__new__') { select.dataset.prev = select.value; return; }
    const prev = select.dataset.prev ?? (this.ocrResult?.category || '');
    const name = (prompt('New category name') || '').trim().slice(0, 60);
    if (!name) { select.value = prev; return; }
    const cats = this.categories();
    const existing = cats.find(c => c.toLowerCase() === name.toLowerCase());
    let chosen = existing;
    if (!existing) {
      try {
        // An empty list means the defaults are shown: save them along with the new one
        await OrganizationApi.update(App.currentCompany, { categories: [...cats, name] });
        await App.refreshOrganizations();
        CategoriesSection.data = null;
        chosen = name;
        App.showToast('success', `✅ Added "${name}" to this property's categories`);
      } catch (error) {
        App.showToast('error', '❌ ' + error.message);
        select.value = prev;
        return;
      }
      const opt = document.createElement('option');
      opt.textContent = name;
      select.insertBefore(opt, select.querySelector('option[value="__new__"]'));
    }
    select.value = chosen;
    select.dataset.prev = chosen;
  },

  /** Exchange-rate inputs for foreign-currency receipts; owners/admins enter the THB charged on the card statement. */
  onPaymentSource(v) {
    const s = document.getElementById('advanceSection');
    if (s) s.style.display = v === 'advance' ? '' : 'none';
    const by = document.querySelector('.ocr-panel [data-field="paid_by"]');
    if (v === 'advance' && by && !by.value) by.value = App.currentUser?.name || '';
  },

  renderFx(r) {
    const currency = r.currency || 'THB';
    const show = currency !== 'THB' ? '' : 'display:none';
    if (!this.canApprove()) {
      return `<div id="fxSection" style="${show};padding:10px 12px;border-radius:8px;margin:6px 0;background:var(--amber-soft);color:var(--amber);font-size:0.8rem">
        💱 ${r.total_thb != null ? `Converted: ${Money.format(r.total_thb)} at ${r.fx_rate}` : 'An owner or admin will enter the THB amount from the card statement before approval.'}
      </div>`;
    }
    const fx = (name, label, value, attrs) =>
      `<div class="ocr-field"><div class="ocr-field-label">${label}</div><input class="ocr-field-input" data-fx="${name}" value="${esc(value)}" ${attrs}></div>`;
    return `
      <div id="fxSection" style="${show};padding:10px 12px;border-radius:8px;margin:6px 0;border:1px dashed var(--border)">
        <div style="font-size:0.78rem;color:var(--text-secondary);margin-bottom:6px">💳 From the card statement — leave blank if it hasn't arrived yet</div>
        ${fx('total_thb', '฿ THB charged', r.total_thb ?? '', 'inputmode="decimal" oninput="ReceiptsPage.onFxInput(\'total_thb\')"')}
        ${fx('fx_rate', `Rate (THB per 1 <span id="fxCurrency">${esc(currency)}</span>)`, r.fx_rate ?? '', 'inputmode="decimal" oninput="ReceiptsPage.onFxInput(\'fx_rate\')"')}
        ${fx('fx_rate_date', '📅 Statement date', r.fx_rate_date || '', 'type="date"')}
      </div>`;
  },

  onCurrencyChange(currency) {
    const section = document.getElementById('fxSection');
    if (section) section.style.display = currency === 'THB' ? 'none' : '';
    const label = document.getElementById('fxCurrency');
    if (label) label.textContent = currency;
  },

  /** Keep THB charged and rate consistent while the owner types in either one. */
  onFxInput(source) {
    const num = el => parseFloat((el?.value || '').replace(/[฿,\s]/g, ''));
    const get = name => document.querySelector(`.ocr-panel [data-fx="${name}"]`);
    const total = num(document.querySelector('.ocr-panel [data-field="total"]'));
    if (source) this.fxEdited = source;
    const thb = get('total_thb'), rate = get('fx_rate');
    if (!thb || !rate || !(total > 0)) return;
    if (this.fxEdited === 'total_thb') rate.value = num(thb) > 0 ? +(num(thb) / total).toFixed(6) : '';
    else if (this.fxEdited === 'fx_rate') thb.value = num(rate) > 0 ? (total * num(rate)).toFixed(2) : '';
  },

  /** FX fields for the save payload: only what the owner changed, so untouched records keep their card-statement amount. */
  fxPayload(r, currency) {
    if (!this.canApprove() || currency === 'THB') return {};
    const get = name => (document.querySelector(`.ocr-panel [data-fx="${name}"]`)?.value || '').trim().replace(/[฿,\s]/g, '');
    const out = {};
    if (this.fxEdited) {
      const v = get(this.fxEdited);
      if (v === '') out.fx_rate = null;
      else out[this.fxEdited] = v;
    }
    const date = get('fx_rate_date');
    if (date !== (r.fx_rate_date || '')) out.fx_rate_date = date || null;
    return out;
  },

  showResult() {
    this.fxEdited = null;
    this.ocrDone = true;
    const panel = document.getElementById('ocrResultPanel');
    if (panel) {
      panel.style.display = 'block';
      panel.innerHTML = this.renderOcrResult();
    }
    const placeholder = document.getElementById('ocrPlaceholder');
    if (placeholder) placeholder.style.display = 'none';
  },

  onDragOver(e) {
    e.preventDefault();
    document.getElementById('uploadZone').classList.add('dragover');
  },
  onDragLeave() { document.getElementById('uploadZone').classList.remove('dragover'); },
  onDrop(e) {
    e.preventDefault();
    document.getElementById('uploadZone').classList.remove('dragover');
    const file = e.dataTransfer.files[0];
    if (file) this.showFile(file);
  },
  onFileSelect(e) {
    const file = e.target.files[0];
    if (file) this.showFile(file);
  },
  showFile(file) {
    this.currentFile = file;
    document.getElementById('filePreview').style.display = 'block';
    document.getElementById('previewName').textContent = file.name;
    const large = /^image\//.test(file.type) && file.size > ImagePrep.SHRINK_ABOVE;
    document.getElementById('previewSize').textContent = (file.size < 1048576 ? (file.size / 1024).toFixed(0) + ' KB' : ImagePrep.mb(file.size))
      + (large ? ' · will be shrunk to about 2 MB on upload' : '');
    document.getElementById('previewIcon').textContent = file.type === 'application/pdf' ? '📄' : '🖼️';
  },

  viewExpense(idx) {
    const e = this.expenses[idx];
    this.ocrResult = {
      ...e,
      id: e.id || e._id,
      date: e.date && e.date.includes('T') ? e.date.split('T')[0] : e.date,
      tax_amount: e.tax_amount || 0,
      duplicates: [],
      warnings: [],
      _origReceiptId: e.receipt_id || null,
      _file: null,
      attachments: (e.attachments || []).map(a => ({ ...a })),
      _origAttachments: (e.attachments || []).map(a => ({ ...a })),
    };
    this.showResult();
    this.loadAttachment();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  },

  async openFile(receiptId) {
    try {
      const url = await ReceiptApi.fileUrl(receiptId);
      window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (error) {
      App.showToast('error', error.message);
    }
  },

  async approve(idx) {
    const e = this.expenses[idx];
    try {
      await ExpenseApi.updateExpense(e.id || e._id, { status: 'approved' });
      App.showToast('success', '✔ Expense approved');
      this.loadExpenses(App.currentCompany);
    } catch (error) {
      App.showToast('error', '❌ ' + error.message);
    }
  },

  async runOCR() {
    if (this.ocrRunning || !this.currentFile) return;
    this.ocrRunning = true;
    const btn = document.getElementById('ocrBtn');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Processing...'; }
    const progressArea = document.getElementById('ocrProgressArea');
    if (progressArea) progressArea.style.display = 'block';
    const prog = document.getElementById('ocrProgress');
    const stat = document.getElementById('ocrStatusText');
    prog.style.width = '30%';
    stat.textContent = 'Uploading and reading receipt (Thai + English)...';

    try {
      const res = await ReceiptApi.upload(App.currentCompany, this.currentFile);
      const f = res.fields;
      this.ocrResult = {
        ...f,
        receipt_id: res.receipt._id,
        engine: res.receipt.engine,
        confidence: res.receipt.confidence,
        ocr_text: res.receipt.ocr_text,
        warnings: res.warnings,
        duplicates: res.duplicates,
        _file: res.receipt,
        attachments: [],
        _origAttachments: [],
      };
      prog.style.width = '100%';
      stat.textContent = '✅ Extraction complete!' + (res.shrunk ? ` Photo shrunk ${ImagePrep.mb(res.shrunk.from)} → ${ImagePrep.mb(res.shrunk.to)}.` : '');
      this.showResult();
      this.loadAttachment();
    } catch (error) {
      console.error('OCR Error:', error);
      stat.textContent = '❌ ' + error.message;
      App.showToast('error', 'Extraction failed: ' + error.message);
    } finally {
      this.ocrRunning = false;
      if (btn) { btn.disabled = false; btn.textContent = '🤖 Run AI OCR'; }
    }
  },

  async confirmExpense(status, allowDuplicate = false) {
    if (!this.ocrResult) return;
    const panel = document.querySelector('.ocr-panel');
    if (!panel) return;

    const r = this.ocrResult;
    const isUpdate = !!r.id;
    const values = {};
    panel.querySelectorAll('[data-field]').forEach(el => { values[el.dataset.field] = el.value.trim(); });
    const isDisabled = document.getElementById('disableExpenseToggle')?.checked;
    const amount = v => (v === '' ? 0 : v.replace(/[฿,\s]/g, ''));

    const payload = {
      ...values,
      vendor_taxid: values.vendor_taxid.replace(/\D/g, ''),
      date: values.date || null,
      total: amount(values.total),
      tax_amount: amount(values.tax_amount),
      currency: values.currency || 'THB',
      ...this.fxPayload(r, values.currency || 'THB'),
      ...(values.payment_source !== 'advance' ? { paid_by: '' } : {}),
      ...(this.canApprove() && document.querySelector('.ocr-panel [data-reimb]')
        ? { reimbursed_at: values.payment_source === 'advance' ? (document.querySelector('.ocr-panel [data-reimb]').value || null) : null }
        : {}),
      status: isDisabled ? 'disabled' : (status || (r.status === 'approved' ? 'approved' : 'confirmed')),
      ...(isUpdate && (r.receipt_id || null) !== (r._origReceiptId || null) ? { receipt_id: r.receipt_id || null } : {}),
      ...(this.attachmentsChanged(r) ? { attachments: JSON.parse(this.attachmentKey(r.attachments)) } : {}),
    };

    // Catch a rate typed the wrong way round (e.g. 0.0276 USD per THB instead of 36.25 THB per USD).
    const rate = payload.fx_rate ?? (payload.total_thb && Number(payload.total) ? payload.total_thb / payload.total : null);
    if (payload.currency === 'USD' && rate && (rate < 25 || rate > 45) &&
        !confirm(`The rate works out to ${(+rate).toFixed(4)} THB per USD, which looks wrong. Save anyway?`)) return;

    try {
      if (isUpdate) {
        await ExpenseApi.updateExpense(r.id, payload);
        App.showToast('success', '✅ Expense updated!');
      } else {
        await ExpenseApi.createExpense({
          ...payload,
          organization_id: App.currentCompany,
          receipt_id: r.receipt_id,
          subtotal: r.subtotal,
          allow_duplicate: allowDuplicate,
        });
        App.showToast('success', '✅ Receipt saved to database!');
      }
      this.ocrDone = false;
      this.ocrResult = null;
      this.currentFile = null;
      App.navigate('receipts');
    } catch (error) {
      if (error.status === 409 && !allowDuplicate) {
        const d = error.duplicates[0] || {};
        if (confirm(`This looks like a receipt already recorded (${d.vendor_name || ''} ฿${Number(d.total || 0).toLocaleString()}). Save anyway?`)) {
          return this.confirmExpense(status, true);
        }
        return;
      }
      console.error('Action failed:', error);
      App.showToast('error', '❌ Could not complete: ' + error.message);
    }
  },

  discardOcr() {
    this.ocrDone = false; this.ocrResult = null; this.currentFile = null;
    App.navigate('receipts');
  }
};
