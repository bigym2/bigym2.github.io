// From the nagi.fun homepage (src/lib/v2/fx/hdb.ts), where scripts/bake-hero.ts bakes public/media/hero/baked/ from these same clips.
// HDB: the hero's pre-baked dither input, one small plane codec shared by the bake script (encoder) and the page
// (decoder), so the two can't drift apart. scripts/bake-hero.ts writes the files; prebaked.ts plays them.
//
// What is stored: per frame, the luminance the dither reads at each sample point (480x200, the most the effect's
// ~480 px sampling canvas ever reads), quantised to 32 levels. 32 is the dither's own resolution: at strength 76
// it rounds each channel to 3 levels against a 16-step Bayer threshold, so a channel has 2 x 16 + 1 distinct
// outcomes. The dither itself can't be stored: it thresholds the *palette's* colour channels, so its output
// depends on the palette drawn at page load; the page folds palette, saturation push and Bayer threshold into one
// lookup table instead (prebaked.ts), so painting a block is a table read. The 'original' palette also needs the
// clip's colour: two chroma planes at half resolution, in a second file fetched only for that palette.
//
// Coding: an adaptive binary range coder (LZMA's), per frame:
//   first frame  each sample against the median-edge predictor of its left, top and top-left neighbours;
//   later frames one motion vector per 8x8 block (copy from the previous frame, +-5 samples), one bit per block
//                for "anything here changes", then in those blocks one "changed" bit per sample (context:
//                neighbours' bits, the same sample last frame, the block's motion) and, for changed samples, the new
//                level against the motion-compensated one. A sample only changes when the source has moved more
//                than HOLD levels away (1 of 32; at 2 the held samples left visible ghosts behind moving parts), so render noise doesn't churn the data.
// Each frame is its own range-coder stream (the models carry on), so a frame decodes as soon as its bytes arrive.
//
// File: 'HDB2', u8 planes, u8 fps, u16 frames, per plane (u16 w, u16 h, u8 bits, u8 pad), then u32 byte length
// of every frame's record per plane (frame-major), then the records in the same order.

export const B = 8;  // motion block
export const R = 5;  // motion search range, samples
const MVN = 2 * R + 1;

export interface Coder { bit(p: Uint16Array, i: number, b: number): number }

/** Range decoder over one frame record. */
export class Decoder implements Coder {
  private range = 0xffffffff;
  private code = 0;
  private at: number;
  constructor(private buf: Uint8Array, start: number) {
    this.at = start + 1;  // the encoder's first byte is always 0
    for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | this.buf[this.at++]) >>> 0;
  }
  bit(p: Uint16Array, i: number) {
    const q = p[i], bound = (this.range >>> 11) * q;
    let b;
    if (this.code < bound) { this.range = bound; p[i] = q + ((2048 - q) >> 5); b = 0; }
    else { this.code -= bound; this.range -= bound; p[i] = q - (q >> 5); b = 1; }
    if (this.range < 0x1000000) { this.range = (this.range * 256) >>> 0; this.code = ((this.code * 256) + (this.buf[this.at++] ?? 0)) >>> 0; }
    return b;
  }
}

/** What the encoder decides for one frame: the source in level units, its motion vectors and the hold. */
export interface Choice { y: Float32Array; hold: number; mv?: (bx: number, by: number) => [number, number] }

/** One plane's state: the levels it holds, and the adaptive models. step() codes or decodes one frame. */
export class Plane {
  held: Uint8Array;
  private pred: Uint8Array;
  private chg: Uint8Array;
  private pchg: Uint8Array;
  private mvx: Int8Array;
  private mvy: Int8Array;
  private bw: number;
  private bh: number;
  private max: number;
  private pMask = new Uint16Array(128).fill(1024);
  private pNz = new Uint16Array(2).fill(1024);
  private pBlk = new Uint16Array(8).fill(1024);
  private blk: Uint8Array;
  private pMv = new Uint16Array(128).fill(1024);
  private pRes = new Uint16Array(4 * 64).fill(1024);
  private pIntra = new Uint16Array(64).fill(1024);
  frame = -1;
  constructor(readonly w: number, readonly h: number, readonly bits: number) {
    const n = w * h;
    this.held = new Uint8Array(n); this.pred = new Uint8Array(n); this.chg = new Uint8Array(n); this.pchg = new Uint8Array(n);
    this.bw = Math.ceil(w / B); this.bh = Math.ceil(h / B);
    this.mvx = new Int8Array(this.bw * this.bh); this.mvy = new Int8Array(this.bw * this.bh); this.blk = new Uint8Array(this.bw * this.bh);
    this.max = (1 << bits) - 1;
  }

  private tree(c: Coder, p: Uint16Array, base: number, n: number, v: number) {
    let m = 1;
    for (let k = n - 1; k >= 0; k--) m = (m << 1) | c.bit(p, base + m, (v >> k) & 1);
    return m - (1 << n);
  }

  // encoder only: the level a source sample rounds to, and whether it has wandered far enough to resend
  private lv(enc: Choice, i: number) { return Math.max(0, Math.min(this.max, Math.round(enc.y[i]))); }
  private wants(enc: Choice, i: number) { const P = this.pred[i]; return Math.abs(enc.y[i] - P) > enc.hold && this.lv(enc, i) !== P ? 1 : 0; }

  /** Code (enc given) or decode (enc absent) the next frame through c. */
  step(c: Coder, enc?: Choice) {
    const { w, h, held } = this;
    this.frame++;
    if (this.frame === 0) {
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const a = x ? held[i - 1] : y ? held[i - w] : 0, b = y ? held[i - w] : a, d = x && y ? held[i - w - 1] : b;
        const med = d >= Math.max(a, b) ? Math.min(a, b) : d <= Math.min(a, b) ? Math.max(a, b) : a + b - d;
        held[i] = med + this.tree(c, this.pIntra, 0, 6, enc ? this.lv(enc, i) - med + 31 : 0) - 31;
      }
      return;
    }
    const { bw, bh, mvx, mvy, pred, chg, pchg } = this;
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
      const k = by * bw + bx, [ex, ey] = enc?.mv ? enc.mv(bx, by) : [0, 0];
      const nz = c.bit(this.pNz, bx && (mvx[k - 1] || mvy[k - 1]) ? 1 : 0, ex || ey ? 1 : 0);
      if (nz) { const v = this.tree(c, this.pMv, 0, 7, (ey + R) * MVN + ex + R); mvx[k] = (v % MVN) - R; mvy[k] = Math.floor(v / MVN) - R; }
      else mvx[k] = mvy[k] = 0;
    }
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {  // motion-compensated prediction, a block at a time
      const k = by * bw + bx, dx = mvx[k], dy = mvy[k], x0 = bx * B, x1 = Math.min(w, x0 + B);
      for (let y = by * B; y < Math.min(h, by * B + B); y++) {
        if (!dx && !dy) { pred.set(held.subarray(y * w + x0, y * w + x1), y * w + x0); continue; }
        const srow = Math.min(h - 1, Math.max(0, y + dy)) * w;
        for (let x = x0; x < x1; x++) pred[y * w + x] = held[srow + Math.min(w - 1, Math.max(0, x + dx))];
      }
    }
    pchg.set(chg);
    const pMask = this.pMask, pRes = this.pRes, blk = this.blk;
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {  // does anything in this block change?
      const k = by * bw + bx;
      let any = 0;
      if (enc) for (let y = by * B; y < Math.min(h, by * B + B) && !any; y++) for (let x = bx * B; x < Math.min(w, bx * B + B); x++) if (this.wants(enc, y * w + x)) { any = 1; break; }
      blk[k] = c.bit(this.pBlk, (bx ? blk[k - 1] : 0) | (by ? blk[k - bw] << 1 : 0) | ((mvx[k] | mvy[k]) !== 0 ? 4 : 0), any);
    }
    for (let y = 0; y < h; y++) {
      const ky = (y >> 3) * bw, row = y * w;
      // the changed bits around this sample: left two (this row), and top-left, top, top-right (last row)
      let L = 0, L2 = 0, UL = 0, U = y ? chg[row - w] : 0, UR = y && w > 1 ? chg[row - w + 1] : 0;
      for (let x = 0; x < w; x++) {
        const i = row + x, k = ky + (x >> 3), P = pred[i];
        const ctx = L | (U << 1) | (UL << 2) | (UR << 3) | (L2 << 4) | (pchg[i] << 5) | ((mvx[k] | mvy[k]) !== 0 ? 64 : 0);
        const ch = blk[k] ? c.bit(pMask, ctx, enc ? this.wants(enc, i) : 0) : 0;
        chg[i] = ch;
        if (ch) {
          const dl = L ? (held[i - 1] > pred[i - 1] ? 2 : held[i - 1] < pred[i - 1] ? 0 : 1) : 3;
          held[i] = P + this.tree(c, pRes, dl * 64, 6, enc ? this.lv(enc, i) - P + 31 : 0) - 31;
        } else held[i] = P;
        L2 = L; L = ch; UL = U; U = UR; UR = y && x + 2 < w ? chg[row - w + x + 2] : 0;
      }
    }
  }
}

export interface Header { planes: { w: number; h: number; bits: number }[]; fps: number; n: number; lens: Uint32Array; start: number }

/** The header, once `buf` holds all of it (null until then). */
export function header(buf: Uint8Array, have: number): Header | null {
  if (have < 8) return null;
  if (buf[0] !== 72 || buf[1] !== 68 || buf[2] !== 66 || buf[3] !== 50) throw new Error('not HDB2');
  const dv = new DataView(buf.buffer, buf.byteOffset), np = buf[4], fps = buf[5], n = dv.getUint16(6, true);
  const start = 8 + np * 6 + 4 * n * np;
  if (have < start) return null;
  const planes = [];
  for (let p = 0; p < np; p++) planes.push({ w: dv.getUint16(8 + p * 6, true), h: dv.getUint16(10 + p * 6, true), bits: buf[12 + p * 6] });
  const lens = new Uint32Array(n * np);
  for (let i = 0; i < n * np; i++) lens[i] = dv.getUint32(8 + np * 6 + 4 * i, true);
  return { planes, fps, n, lens, start };
}
