// Categories section of the Settings page: the list offered on the review form, with what uses each one.
// Rename, merge and remove apply at once and move the receipts that use the category (closed months excepted:
// their books are frozen) and carry the account mapping. Add and reorder save the list straight away too.
window.CategoriesSection = {
    orgId: null,
    data: null,        // { categories: [{ name, in_list, count, open_count, closed_count, total_thb, account_code }], uncategorised }
    error: null,
    loading: false,
    editing: null,     // name being renamed
    removing: null,    // name being removed (move-to panel open)
    busy: false,

    org() {
        return (App.organizations || []).find(o => (o._id || o.id) === App.currentCompany);
    },

    canEdit() {
        const org = this.org();
        return !!org && ['owner', 'admin'].includes(org.role);
    },

    /** Same rule as the server's CAPEX expression (backend/src/routes/reports.ts). */
    isCapex(name) {
        return /^\s*(assets?|capex|fixed assets?|ทรัพย์สิน|สินทรัพย์)\s*$/i.test(name || '');
    },

    render(companyId) {
        if (this.orgId !== companyId) {
            Object.assign(this, { orgId: companyId, data: null, error: null, editing: null, removing: null });
        }
        this.load();
        return `<div class="settings-section" id="categoriesSection">${this.renderBody()}</div>`;
    },

    async load() {
        const orgId = this.orgId;
        if (!orgId || this.loading) return;
        this.loading = true;
        try {
            const data = await OrganizationApi.categories(orgId);
            if (orgId === this.orgId) { this.data = data; this.error = null; }
        } catch (error) {
            if (orgId === this.orgId) this.error = error.message;
        } finally {
            this.loading = false;
            this.refresh();
        }
    },

    refresh() {
        const el = document.getElementById('categoriesSection');
        if (el) el.innerHTML = this.renderBody();
        const input = document.getElementById('catRenameInput');
        if (input) { input.focus(); input.select(); }
    },

    accountLabel(code) {
        if (!code) return '';
        const a = (AccountingSection.accounts || []).find(x => x.code === code);
        return a ? `${a.code} · ${a.name}` : code;
    },

    renderBody() {
        const edit = this.canEdit();
        const head = `
          <div class="settings-title">🏷 Categories</div>
          <div class="settings-subtitle">${edit
            ? 'What the review form offers. Renaming, merging or removing also updates the receipts that use the category; closed months keep their old name.'
            : 'What the review form offers. Only an owner or admin can change these.'}</div>`;
        if (this.error) return head + `<div style="color:var(--red);font-size:0.85rem">${esc(this.error)}</div>`;
        if (!this.data) return head + '<div style="font-size:0.85rem;color:var(--text-secondary)">Loading…</div>';

        const listed = this.data.categories.filter(c => c.in_list);
        const others = this.data.categories.filter(c => !c.in_list);
        const dis = this.busy ? 'disabled' : '';
        const fmt = n => n ? `฿${Number(n).toLocaleString(undefined, { maximumFractionDigits: 0 })}` : '—';
        const btn = (label, onclick, title, extra = '') =>
            `<button class="btn btn-ghost btn-sm" style="padding:3px 7px" title="${title}" aria-label="${title}" ${dis} ${extra} onclick="${onclick}">${label}</button>`;
        const arg = v => esc(JSON.stringify(v));
        const used = c => c.count
            ? `${c.count}${c.closed_count ? ` <span style="color:var(--text-muted)" title="${c.closed_count} in closed months keep this name">(${c.closed_count} closed)</span>` : ''}`
            : '<span style="color:var(--text-muted)">0</span>';

        const row = (c, i) => {
            const name = this.editing === c.name
                ? `<form style="display:flex;gap:6px" onsubmit="event.preventDefault();CategoriesSection.saveRename(${arg(c.name)})">
                     <input class="form-input" id="catRenameInput" value="${esc(c.name)}" maxlength="60" style="padding:4px 8px;height:auto"
                       onkeydown="if(event.key==='Escape')CategoriesSection.cancel()">
                     <button class="btn btn-primary btn-sm" type="submit" ${dis}>Save</button>
                     <button class="btn btn-ghost btn-sm" type="button" onclick="CategoriesSection.cancel()">Cancel</button>
                   </form>`
                : `<span style="${c.in_list ? '' : 'color:var(--text-secondary);font-style:italic'}">${esc(c.name)}</span>
                   ${this.isCapex(c.name) ? '<span class="badge badge-info" style="font-size:0.65rem;padding:1px 6px;margin-left:4px" title="Reported as capex, apart from operating spend">capex</span>' : ''}
                   ${c.in_list ? '' : '<span class="badge badge-pending" style="font-size:0.65rem;padding:1px 6px;margin-left:4px" title="Used on receipts but not offered on the review form">not in list</span>'}`;
            const actions = !edit || this.editing === c.name ? '' : c.in_list
                ? btn('✏️', `CategoriesSection.startRename(${arg(c.name)})`, 'Rename or merge')
                  + btn('↑', `CategoriesSection.move(${i}, -1)`, 'Move up', i === 0 ? 'disabled' : '')
                  + btn('↓', `CategoriesSection.move(${i}, 1)`, 'Move down', i === listed.length - 1 ? 'disabled' : '')
                  + btn('🗑', `CategoriesSection.startRemove(${arg(c.name)})`, 'Remove')
                : btn('＋ Add to list', `CategoriesSection.addName(${arg(c.name)})`, 'Offer it on the review form')
                  + btn('✏️ Rename / merge', `CategoriesSection.startRename(${arg(c.name)})`, 'Rename or merge into another category');
            const removePanel = this.removing === c.name ? this.renderRemove(c, listed) : '';
            return `<tr>
                <td style="min-width:200px">${name}</td>
                <td style="text-align:right;white-space:nowrap">${used(c)}</td>
                <td style="text-align:right;white-space:nowrap">${fmt(c.total_thb)}</td>
                <td style="font-size:0.78rem;color:var(--text-secondary)">${c.account_code ? esc(this.accountLabel(c.account_code)) : (c.count ? '<span style="color:var(--amber)">not mapped</span>' : '—')}</td>
                <td style="text-align:right;white-space:nowrap">${actions}</td>
              </tr>${removePanel}`;
        };

        const empty = !listed.length ? `
          <div style="padding:10px 12px;border-radius:8px;background:var(--bg-base);margin-bottom:10px;font-size:0.85rem">
            No categories saved yet, so the review form offers the default list: ${MockData.categories.map(esc).join(', ')}.
            ${edit ? `<div style="margin-top:8px"><button class="btn btn-secondary btn-sm" ${dis} onclick="CategoriesSection.useDefaults()">Start from the default list</button></div>` : ''}
          </div>` : '';

        return head + empty + `
          <div class="table-wrapper"><table class="data-table">
            <thead><tr><th>Category</th><th style="text-align:right">Receipts</th><th style="text-align:right">Spend</th><th>Account</th><th></th></tr></thead>
            <tbody>
              ${listed.map(row).join('')}
              ${others.map(c => row(c, -1)).join('')}
              ${this.data.uncategorised.count ? `<tr><td style="color:var(--text-secondary);font-style:italic">No category</td>
                 <td style="text-align:right">${this.data.uncategorised.count}</td><td style="text-align:right">${fmt(this.data.uncategorised.total_thb)}</td>
                 <td colspan="2" style="font-size:0.78rem;color:var(--amber)">Confirmed ones block the month close; set a category on each receipt</td></tr>` : ''}
            </tbody>
          </table></div>
          ${edit ? `
          <form style="display:flex;gap:8px;max-width:420px;margin-top:12px" onsubmit="event.preventDefault();CategoriesSection.add()">
            <input class="form-input" id="newCategory" placeholder="Add a category, e.g. Utilities" maxlength="60" ${dis}>
            <button class="btn btn-secondary btn-sm" type="submit" style="white-space:nowrap" ${dis}>+ Add</button>
          </form>
          <div style="font-size:0.75rem;color:var(--text-muted);margin-top:6px">Rename to an existing name to merge two categories. A category named Asset or Capex is reported as capex.</div>` : ''}`;
    },

    renderRemove(c, listed) {
        const targets = listed.filter(x => x.name !== c.name);
        const needsMove = c.open_count > 0;
        return `<tr><td colspan="5" style="background:var(--bg-base)">
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-size:0.85rem">
            ${needsMove
                ? `<span>Move its ${c.open_count} receipt${c.open_count === 1 ? '' : 's'} to</span>
                   <select class="form-input" id="catMoveTo" style="max-width:220px;padding:4px 8px;height:auto">
                     ${targets.map(x => `<option value="${esc(x.name)}">${esc(x.name)}</option>`).join('')}
                     <option value="">— leave uncategorised —</option>
                   </select>`
                : `<span>Remove "${esc(c.name)}"? No open receipts use it.</span>`}
            ${c.closed_count ? `<span style="color:var(--text-secondary)">${c.closed_count} in closed months keep this name.</span>` : ''}
            <button class="btn btn-primary btn-sm" ${this.busy ? 'disabled' : ''} onclick="CategoriesSection.confirmRemove(${esc(JSON.stringify(c.name))})">Remove</button>
            <button class="btn btn-ghost btn-sm" onclick="CategoriesSection.cancel()">Cancel</button>
          </div></td></tr>`;
    },

    names() {
        return this.data.categories.filter(c => c.in_list).map(c => c.name);
    },

    cancel() {
        this.editing = null;
        this.removing = null;
        this.refresh();
    },

    startRename(name) { this.editing = name; this.removing = null; this.refresh(); },
    startRemove(name) { this.removing = name; this.editing = null; this.refresh(); },

    /** Apply a change, then reload this section, the property list the review form reads, and the account mapping. */
    async apply(work, success) {
        this.busy = true;
        this.refresh();
        try {
            const result = await work();
            this.editing = null;
            this.removing = null;
            if (success) App.showToast('success', success(result), 4000);
            await App.refreshOrganizations();
            AccountingSection.loadedAt = 0;
            if (document.getElementById('accountingSection')) AccountingSection.load();
        } catch (error) {
            App.showToast('error', '❌ ' + error.message, 5000);
        } finally {
            this.busy = false;
            await this.load();
        }
    },

    saveList(list, message) {
        return this.apply(() => OrganizationApi.update(this.orgId, { categories: list }), () => message);
    },

    add() {
        const input = document.getElementById('newCategory');
        const name = (input?.value || '').trim();
        if (!name) return;
        const list = this.names();
        if (list.some(c => c.toLowerCase() === name.toLowerCase())) return App.showToast('info', `"${name}" is already in the list`);
        this.saveList([...list, name], `✅ Added "${name}"`);
    },

    addName(name) {
        this.saveList([...this.names(), name], `✅ "${name}" is now offered on the review form`);
    },

    useDefaults() {
        this.saveList([...MockData.categories], '✅ Default categories saved. Edit them below');
    },

    move(i, by) {
        const list = this.names();
        const j = i + by;
        if (j < 0 || j >= list.length) return;
        [list[i], list[j]] = [list[j], list[i]];
        this.saveList(list);
    },

    saveRename(from) {
        const to = (document.getElementById('catRenameInput')?.value || '').trim();
        if (!to || to === from) return this.cancel();
        const c = this.data.categories.find(x => x.name === from);
        const target = this.names().find(n => n !== from && n.toLowerCase() === to.toLowerCase());
        const notes = [];
        if (target) {
            const t = this.data.categories.find(x => x.name === target);
            notes.push(`Merge "${from}" into "${target}"?`);
            if (c.open_count) notes.push(`${c.open_count} receipt${c.open_count === 1 ? ' moves' : 's move'} to "${target}".`);
            if (c.open_count && c.account_code && t.account_code && c.account_code !== t.account_code) {
                notes.push(`They will post to ${this.accountLabel(t.account_code)} instead of ${this.accountLabel(c.account_code)}.`);
            }
        } else if (c.open_count) {
            notes.push(`Rename "${from}" to "${to}"? ${c.open_count} receipt${c.open_count === 1 ? '' : 's'} follow${c.open_count === 1 ? 's' : ''}; the account stays the same.`);
        }
        if (this.isCapex(from) !== this.isCapex(target || to) && c.open_count) {
            notes.push(this.isCapex(target || to)
                ? 'The new name counts as capex: these receipts move out of operating spend.'
                : 'The old name counted as capex: these receipts move into operating spend.');
        }
        if (c.closed_count) notes.push(`${c.closed_count} in closed months keep "${from}".`);
        if (notes.length && !confirm(notes.join('\n\n'))) return;
        this.apply(() => OrganizationApi.renameCategory(this.orgId, from, to), r =>
            `✅ ${r.merged ? `Merged into "${r.name}"` : `Renamed to "${r.name}"`}${r.moved ? ` · ${r.moved} receipt${r.moved === 1 ? '' : 's'} updated` : ''}`);
    },

    confirmRemove(name) {
        const c = this.data.categories.find(x => x.name === name);
        const select = document.getElementById('catMoveTo');
        const moveTo = c.open_count ? (select ? select.value : '') : undefined;
        this.apply(() => OrganizationApi.removeCategory(this.orgId, name, moveTo), r =>
            `🗑 Removed "${name}"${r.moved ? ` · ${r.moved} receipt${r.moved === 1 ? '' : 's'} ${moveTo ? `moved to "${moveTo}"` : 'left uncategorised'}` : ''}`);
    },
};
