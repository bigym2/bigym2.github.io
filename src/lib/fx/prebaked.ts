// From the nagi.fun homepage (src/lib/v2/fx/prebaked.ts), where scripts/bake-hero.ts bakes public/media/hero/baked/ from these same clips.
// The hero film with no <video> at all (?hero=prebaked): every clip pre-baked by scripts/bake-hero.ts into the
// dither's input levels (hdb.ts), streamed, decoded a frame at a time and painted by the effect layer through a
// lookup table. Same storyboard as Sequence: each round one pair of task clips in a random order, then Contact.
//
// Streaming: each clip is one file whose frames are independent records in play order, so a frame decodes as soon
// as its bytes are in. The first frame (~9 KB) shows at once; the clock starts once a second of frames is in (or
// the whole clip), and holds rather than skips if the download falls behind. Clips download one after another,
// the playing one first, then the next one in the storyboard.
import { EffectLayer, type Baked } from './effect';
import { heroSettings } from './sequence';
import { Plane, Decoder, header, type Header } from './hdb';

const PAIRS: [string, string][] = [['plate', 'cup'], ['cupboard', 'blocks'], ['reach', 'dishwasher']];
export type PrebakedClips = Record<string, { light: string; dark: string }>;

/** One file arriving: its bytes so far, and how many whole frames they hold. */
class Stream {
  buf = new Uint8Array(1 << 16);
  have = 0;
  hd: Header | null = null;
  private ends: number[] = [];
  frames = 0;
  done = false;
  failed = false;
  onData: (() => void) | null = null;
  readonly finished: Promise<void>;
  private ctl = new AbortController();
  constructor(readonly url: string) {
    this.finished = this.run().catch(() => { this.failed = true; this.onData?.(); });
  }
  private async run() {
    const res = await fetch(this.url, { signal: this.ctl.signal });
    if (!res.ok || !res.body) throw new Error(`${this.url}: ${res.status}`);
    const size = Number(res.headers.get('content-length')) || 0;
    if (size > this.buf.length) this.buf = new Uint8Array(size);
    const rd = res.body.getReader();
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      if (this.have + value.length > this.buf.length) {
        const b = new Uint8Array(Math.max(this.buf.length * 2, this.have + value.length));
        b.set(this.buf.subarray(0, this.have)); this.buf = b;
      }
      this.buf.set(value, this.have); this.have += value.length;
      this.index();
      this.onData?.();
    }
    this.done = true;
    this.index();
    this.onData?.();
  }
  private index() {
    if (!this.hd) {
      this.hd = header(this.buf, this.have);
      if (!this.hd) return;
      const np = this.hd.planes.length;
      let at = this.hd.start;
      for (let f = 0; f < this.hd.n; f++) { for (let p = 0; p < np; p++) at += this.hd.lens[f * np + p]; this.ends.push(at); }
    }
    while (this.frames < this.ends.length && this.ends[this.frames] <= this.have) this.frames++;
  }
  /** Byte offset of frame f's record for plane p. */
  offset(f: number, p: number) {
    const hd = this.hd!, np = hd.planes.length;
    let at = f ? this.ends[f - 1] : hd.start;
    for (let q = 0; q < p; q++) at += hd.lens[f * np + q];
    return at;
  }
  abort() { this.ctl.abort(); }
}

/** One clip in one theme: its luma stream (and chroma, for the 'original' palette) and the decoded levels. */
class Track {
  private planes: Plane[] = [];
  at = -1;  // frame the planes hold
  readonly baked: Baked = { w: 0, h: 0, lbits: 5, l: new Uint8Array(0), cbits: 4, cb: null, cr: null, playing: false };
  constructor(readonly clip: string, readonly theme: string, readonly luma: Stream, readonly chroma: Stream | null) {}
  get n() { return this.luma.hd?.n ?? 0; }
  get fps() { return this.luma.hd?.fps ?? 25; }
  get duration() { return this.n / this.fps; }
  get done() { return this.luma.done && (!this.chroma || this.chroma.done); }
  get failed() { return this.luma.failed || !!this.chroma?.failed; }
  /** Frames whose bytes are all in. */
  get ready() { return Math.min(this.luma.frames, this.chroma ? this.chroma.frames : Infinity); }
  /** Decode forward to frame f (from the start if f is behind); false if its bytes aren't in yet. */
  seek(f: number) {
    if (f >= this.ready) return false;
    if (f === this.at) return true;
    if (f < this.at || !this.planes.length) {
      const ls = this.luma.hd!.planes[0];
      this.planes = [new Plane(ls.w, ls.h, ls.bits)];
      if (this.chroma) for (const c of this.chroma.hd!.planes) this.planes.push(new Plane(c.w, c.h, c.bits));
      const [l, cb, cr] = this.planes;
      Object.assign(this.baked, { w: l.w, h: l.h, lbits: l.bits, l: l.held, cbits: cb?.bits ?? 4, cb: cb?.held ?? null, cr: cr?.held ?? null });
      this.at = -1;
    }
    while (this.at < f) {
      const g = ++this.at;
      this.planes[0].step(new Decoder(this.luma.buf, this.luma.offset(g, 0)));
      if (this.chroma) for (let p = 1; p < this.planes.length; p++) this.planes[p].step(new Decoder(this.chroma.buf, this.chroma.offset(g, p - 1)));
    }
    return true;
  }
}

export class PrebakedSequence {
  readonly layer: EffectLayer;
  private k = 0;
  private j = 0;
  private rounds: string[][] = [];
  private pairs: [string, string][];
  private tracks = new Map<string, Track>();
  private cur: Track | null = null;
  private pending: Track | null = null;  // the other theme's render of the current clip, until it catches up
  private t = 0;  // s into the current clip
  private last = 0;
  private started = false;
  private shown = -1;
  private dead = false;
  private orig: boolean;
  /** Main-thread decode time per drawn frame (ms), for comparing with the video path. */
  decodeMs: number[] = [];
  onError: (() => void) | null = null;

  constructor(canvas: HTMLCanvasElement, private urls: PrebakedClips, private paused: boolean, private dark: boolean) {
    this.pairs = PAIRS.filter((p) => p.every((c) => c in urls));
    const settings = heroSettings();
    this.orig = settings.dither.palette === 'original';
    this.layer = new EffectLayer(canvas, null, settings);
    this.layer.dark = dark;
    this.cur = this.track(this.clip(0, 0), this.theme);
    const tick = (now: number) => { if (this.dead) return; this.tick(now); requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }

  private get theme() { return this.dark ? 'dark' : 'light'; }
  private round(k: number) {
    while (this.rounds.length <= k) {
      const pair = [...this.pairs[this.rounds.length % this.pairs.length]];
      if (Math.random() < 0.5) pair.reverse();
      this.rounds.push([...pair, 'contact']);
    }
    return this.rounds[k];
  }
  private clip(k = this.k, j = this.j) { return this.round(k)[j]; }
  private after(k: number, j: number): [number, number] { return j < 2 ? [k, j + 1] : [k + 1, 0]; }

  /** The clip's track in that theme, fetching it if new. Only the playing track downloads at first; the next
   *  clip starts once it is in. Older tracks are dropped so memory stays at a few clips. */
  private track(clip: string, theme: string) {
    const key = `${theme}/${clip}`;
    let t = this.tracks.get(key);
    if (t) return t;
    const u = this.urls[clip][theme as 'light' | 'dark'];
    const luma = new Stream(u), chroma = this.orig ? new Stream(u.replace(/\.hdl$/, '.hdc')) : null;
    t = new Track(clip, theme, luma, chroma);
    const tr = t;
    const wake = () => { if (tr.failed && tr === this.cur && !this.started) this.onError?.(); };
    luma.onData = wake; if (chroma) chroma.onData = wake;
    Promise.all([luma.finished, chroma?.finished]).then(() => {
      if (!this.dead && tr === this.cur) this.track(this.clip(...this.after(this.k, this.j)), this.theme);
    });
    this.tracks.set(key, t);
    const keep = new Set([this.cur, this.pending, t]);
    for (const [k2, v] of this.tracks) if (this.tracks.size > 4 && !keep.has(v)) { v.luma.abort(); v.chroma?.abort(); this.tracks.delete(k2); }
    return t;
  }

  private show(t: Track, f: number) {
    const t0 = performance.now();
    if (!t.seek(f)) return false;
    const dt = performance.now() - t0;
    if (f === this.shown && t.baked === this.layerBaked) return true;
    this.decodeMs.push(dt); if (this.decodeMs.length > 600) this.decodeMs.shift();
    this.shown = f;
    t.baked.playing = !this.paused;
    if (t.baked !== this.layerBaked) { this.layerBaked = t.baked; this.layer.setBaked(t.baked); }
    else this.layer.draw();
    return true;
  }
  private layerBaked: Baked | null = null;

  /** Every animation frame: swap in the other theme once it has caught up, advance the clock while frames are
   *  in, draw when the frame changes, cut at the end of the clip. */
  private tick(now: number) {
    const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
    this.last = now;
    if (this.pending) {
      const p = this.pending, f = Math.min(p.n - 1, Math.floor(this.t * p.fps));
      if (p.n && p.seek(f)) {
        this.cur = p; this.pending = null; this.layer.dark = this.dark; this.shown = -1; this.show(p, f);
        if (p.done) this.track(this.clip(...this.after(this.k, this.j)), this.theme);
      }
    }
    const c = this.cur;
    if (!c || !c.n || !c.ready) return;
    if (this.shown < 0) { this.show(c, Math.min(c.ready - 1, Math.floor(this.t * c.fps))); }
    if (this.paused || !this.layer.isVisible) return;
    if (!this.started) {
      if (!(c.done || c.ready >= Math.min(c.n, c.fps))) return;
      this.started = true;
    }
    const next = this.t + dt;
    if (next >= c.duration) return void this.cut(next - c.duration);
    const f = Math.floor(next * c.fps);
    if (f >= c.ready) return;  // the download fell behind: hold this frame
    this.t = next;
    if (f !== this.shown) this.show(c, f);
  }
  private cut(over: number) {
    const [k, j] = this.after(this.k, this.j), nt = this.track(this.round(k)[j], this.theme);
    if (!nt.ready) { this.t = this.cur!.duration - 1e-3; this.track(this.round(k)[j], this.theme); return; }  // next clip not in yet
    [this.k, this.j] = [k, j];
    this.cur = nt; this.pending = null; this.shown = -1;
    this.t = Math.min(over, 0.1);
    this.started = nt.done || nt.ready >= Math.min(nt.n, nt.fps);
    this.show(nt, Math.min(nt.ready - 1, Math.floor(this.t * nt.fps)));
    if (nt.done) this.track(this.clip(...this.after(this.k, this.j)), this.theme);
  }

  /** The page's theme changed: fetch the other render of this clip and carry on from the same moment once it
   *  has caught up (the current render plays on meanwhile). */
  setDark(dark: boolean) {
    if (dark === this.dark) return;
    this.dark = dark;
    const t = this.track(this.clip(), this.theme);
    if (t === this.cur) { this.pending = null; this.layer.dark = dark; this.layer.request(); }
    else this.pending = t;
  }
  setPaused(p: boolean) { this.paused = p; if (this.cur) this.cur.baked.playing = !p; }
  destroy() { this.dead = true; for (const t of this.tracks.values()) { t.luma.abort(); t.chroma?.abort(); } this.tracks.clear(); }
}
