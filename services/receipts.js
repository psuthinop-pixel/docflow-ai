// DocFlow AI — Receipts API Service (server-side OCR + extraction)
window.ReceiptApi = {
    /**
     * Upload a receipt file and get extracted fields
     * @param {string} organizationId
     * @param {File} file - JPEG, PNG, WebP or PDF
     * @param {Object} [opts] - { extract: false } stores the file only (no OCR), to attach to an existing expense
     * @returns {Promise<Object>} { receipt, fields, warnings, duplicates }
     */
    async upload(organizationId, file, { extract = true } = {}) {
        const token = localStorage.getItem('docflow-auth');
        if (!token) throw new Error('No auth token found');

        const form = new FormData();
        form.append('organization_id', organizationId);
        if (!extract) form.append('extract', '0');
        form.append('file', file);

        const response = await fetch(`${window.docflow_url}/receipts`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`
            },
            body: form
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({ detail: 'Upload failed' }));
            throw new Error(error.detail || 'Upload failed');
        }

        return await response.json();
    },

    /**
     * File details (name, type, size) without the bytes
     * @param {string} receiptId
     */
    async info(receiptId) {
        const token = localStorage.getItem('docflow-auth');
        if (!token) throw new Error('No auth token found');
        const response = await fetch(`${window.docflow_url}/receipts/${receiptId}`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!response.ok) throw new Error('Failed to load receipt details');
        return await response.json();
    },

    /** The file's bytes, for the month zip. */
    async fileBytes(receiptId) {
        const token = localStorage.getItem('docflow-auth');
        if (!token) throw new Error('No auth token found');
        const response = await fetch(`${window.docflow_url}/receipts/${receiptId}/file`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!response.ok) throw new Error('Failed to load receipt file');
        return new Uint8Array(await response.arrayBuffer());
    },

    /** Files on no expense, older than the given days (owner/admin). */
    async unlinked(organizationId, olderThanDays = 30, { remove = false } = {}) {
        const token = localStorage.getItem('docflow-auth');
        if (!token) throw new Error('No auth token found');
        const q = new URLSearchParams({ organization_id: organizationId, older_than_days: olderThanDays });
        const response = await fetch(`${window.docflow_url}/receipts/unlinked?${q}`, {
            method: remove ? 'DELETE' : 'GET',
            headers: { 'Authorization': `Bearer ${token}` }
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.detail || 'Failed to load unlinked files');
        return body;
    },

    /**
     * Fetch the original receipt file as an object URL (caller should revoke it)
     * @param {string} receiptId
     * @returns {Promise<string>} Object URL
     */
    async fileUrl(receiptId) {
        const token = localStorage.getItem('docflow-auth');
        if (!token) throw new Error('No auth token found');

        const response = await fetch(`${window.docflow_url}/receipts/${receiptId}/file`, {
            headers: {
                'Authorization': `Bearer ${token}`
            }
        });

        if (!response.ok) throw new Error('Failed to load receipt file');
        return URL.createObjectURL(await response.blob());
    }
};
