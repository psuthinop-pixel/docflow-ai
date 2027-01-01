// Receipt search: matches records already loaded in the browser, so results update as you type.
// No DOM access here (backend/test/receipt-search.test.ts runs this file directly).
(function (root) {
    const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

    // NFKC so Thai text matches however it was encoded (e.g. ำ as one or two code points); Thai digits become 0-9
    const norm = v => String(v ?? '').normalize('NFKC').toLowerCase().replace(/[๐-๙]/g, d => d.charCodeAt(0) - 0x0e50);

    const isoDate = e => (/^\d{4}-\d{2}-\d{2}/.exec(String(e.date || '')) || [''])[0];

    function text(e) {
        const [y, m, d] = isoDate(e).split('-');
        return norm([
            e.vendor_name, e.invoice_number, e.vendor_taxid, e.category, e.notes, e.paid_by,
            ...(d ? [`${y}-${m}-${d}`, `${d}/${m}/${y}`, `${d} ${MONTHS[m - 1]} ${y}`] : []),
            ...(e.attachments || []).map(a => a.filename),
        ].filter(Boolean).join('\n'));
    }

    // Typed amounts match from the first digit: 1,190 finds 1,190.00 but 190 does not
    function amountMatch(e, word) {
        const n = word.replace(/[฿,]/g, '');
        if (!/^\d+(\.\d{0,2})?$/.test(n)) return false;
        return [e.total, e.total_thb].some(v => v != null && v !== '' && Number(v).toFixed(2).startsWith(n));
    }

    // Tax IDs are often typed as printed: 0-1055-36092-64-1
    function taxIdMatch(e, word) {
        if (!/^[\d-]+$/.test(word)) return false;
        const digits = word.replace(/-/g, '');
        return digits.length >= 10 && String(e.vendor_taxid || '').includes(digits);
    }

    root.ReceiptSearch = {
        empty: () => ({ q: '', category: '', from: '', to: '' }),

        isActive: s => !!(s.q.trim() || s.category || s.from || s.to),

        /** Records matching every word of s.q, the category and the date range (inclusive). */
        filter(expenses, s) {
            const words = norm(s.q).split(/\s+/).filter(Boolean);
            return expenses.filter(e => {
                if (s.category && (e.category || '') !== s.category) return false;
                const date = isoDate(e);
                if (s.from && !(date && date >= s.from)) return false;
                if (s.to && !(date && date <= s.to)) return false;
                if (!words.length) return true;
                const hay = text(e);
                return words.every(w => hay.includes(w) || amountMatch(e, w) || taxIdMatch(e, w));
            });
        },
    };
})(typeof window !== 'undefined' ? window : globalThis);
