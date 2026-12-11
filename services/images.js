// DocFlow AI — shrink large receipt photos in the browser before upload.
// Vercel caps a request (and a response) at 4.5 MB, so a 6–12 MB phone photo would fail to upload or to
// open later. Same targets as the server's safety net (backend/src/images.ts): photos over 2 MB become an
// upright JPEG, longest side ≤ 2400 px (small Thai print stays legible), aiming for ≤ 2 MB.
window.ImagePrep = {
    SHRINK_ABOVE: 2 * 1024 * 1024,
    LIMIT: 4.2 * 1024 * 1024,
    STEPS: [[2400, 0.85], [2400, 0.75], [2400, 0.65], [2000, 0.7], [1600, 0.7]],

    mb(bytes) {
        return `${(bytes / 1048576).toFixed(1)} MB`;
    },

    /**
     * @param {File} file
     * @returns {Promise<File>} the file itself, or a smaller JPEG copy (marked shrunkFrom = original size)
     * @throws {Error} with a message for the user when the file can't be made small enough (e.g. a big PDF)
     */
    async prepare(file) {
        const isImage = /^image\/(jpeg|png|webp)$/.test(file.type);
        if (!isImage || file.size <= this.SHRINK_ABOVE) return this.check(file);
        let bitmap;
        try {
            bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
        } catch {
            return this.check(file); // can't decode here: let the server try
        }
        let best = null;
        try {
            for (const [edge, quality] of this.STEPS) {
                const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
                const w = Math.max(1, Math.round(bitmap.width * scale));
                const h = Math.max(1, Math.round(bitmap.height * scale));
                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#fff'; // transparent PNG → white paper
                ctx.fillRect(0, 0, w, h);
                ctx.imageSmoothingQuality = 'high';
                ctx.drawImage(bitmap, 0, 0, w, h);
                best = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
                if (best && best.size <= this.SHRINK_ABOVE) break;
            }
        } finally {
            bitmap.close && bitmap.close();
        }
        if (!best || best.size >= file.size) return this.check(file);
        const out = new File([best], file.name.replace(/\.[^.]*$/, '') + '.jpg', { type: 'image/jpeg', lastModified: file.lastModified });
        out.shrunkFrom = file.size;
        return this.check(out);
    },

    check(file) {
        if (file.size <= this.LIMIT) return file;
        throw new Error(file.type === 'application/pdf'
            ? `${file.name} is ${this.mb(file.size)}; the limit is 4 MB. Export or scan it at a lower resolution, or upload photos of the pages.`
            : `${file.name} is ${this.mb(file.size)} even after shrinking; the limit is 4 MB.`);
    },
};
