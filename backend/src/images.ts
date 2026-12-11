/*
 * Keep stored receipt photos small enough to serve. Vercel caps a function's request and response
 * at 4.5 MB, so a file over that can be neither uploaded nor viewed there. The browser shrinks photos
 * before upload (services/images.js, same targets); this is the server-side safety net for uploads
 * that still arrive large (local server, future LINE/email intake) and for files stored before that.
 */

/** Files at or under this many bytes are stored as they are. */
export const SHRINK_ABOVE = 2 * 1024 * 1024;
/** Hard ceiling for a stored file: below Vercel's 4.5 MB response cap, with room for headers. */
export const SERVE_LIMIT = 4.2 * 1024 * 1024;
/** Longest side after shrinking: small Thai print on a receipt stays legible for people and OCR. */
const LONG_EDGE = 2400;
const STEPS: [number, number][] = [[LONG_EDGE, 85], [LONG_EDGE, 75], [LONG_EDGE, 65], [2000, 70], [1600, 70]];

export interface Shrunk { buffer: Buffer; mime: string; filename: string; shrunk: boolean }

/**
 * Re-encode a large photo as JPEG: upright, longest side ≤ 2400 px, under ~2 MB when it can be.
 * The decoder (@napi-rs/canvas / Skia) applies the EXIF orientation, so phone photos come out upright and the
 * new file needs no EXIF (test/images.test.ts guards this across library upgrades).
 * Small files, PDFs and anything that can't be decoded come back unchanged (shrunk: false).
 */
export async function shrinkImage(buffer: Buffer, mime: string, filename: string, above = SHRINK_ABOVE): Promise<Shrunk> {
  const same = { buffer, mime, filename, shrunk: false };
  if (!/^image\/(jpeg|png|webp)$/.test(mime) || buffer.length <= above) return same;
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  let img;
  try { img = await loadImage(buffer); } catch { return same; }
  const w0 = img.width;
  const h0 = img.height;

  let best: Buffer | null = null;
  for (const [edge, quality] of STEPS) {
    const scale = Math.min(1, edge / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * scale));
    const h = Math.max(1, Math.round(h0 * scale));
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; // PNG transparency → white paper, not black
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    best = Buffer.from(await canvas.encode('jpeg', quality));
    if (best.length <= SHRINK_ABOVE) break;
  }
  if (!best || best.length >= buffer.length) return same;
  return { buffer: best, mime: 'image/jpeg', filename: filename.replace(/\.[^.]*$/, '') + '.jpg', shrunk: true };
}
