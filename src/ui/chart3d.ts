/**
 * The chart in 3D: the same bars as the flat chart, standing as blocks on a floor that runs back
 * into the screen, seen from the side of the newest bar. It follows the flat chart (same pair,
 * timeframe, zoom and scroll, same price lines) and adds nothing of its own: it is another way
 * of looking, for when reading every pip matters less than seeing the shape of the move.
 * Drag to turn it, scroll to zoom, double-click to put it back. It draws only when something
 * changed, so it costs nothing while you look at it.
 */
import {
  AmbientLight,
  BoxGeometry,
  BufferGeometry,
  Color,
  ConeGeometry,
  DirectionalLight,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  InstancedMesh,
  Line,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  Object3D,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three';
import type { Candle, Timeframe } from '../core/candles';
import { dateTime, hm, price as fmtPrice, shortDate } from '../core/format';
import { tr } from '../core/i18n';
import type { CandleChart, ChartMarker, PriceLine } from './chart';

export interface ChartSnapshot {
  bars: readonly Candle[];
  /** First and last bar on screen (indexes into bars). */
  from: number;
  to: number;
  digits: number;
  tf: Timeframe;
  lines: readonly PriceLine[];
  type: 'candles' | 'heikin' | 'line';
  ema20: boolean;
  ema50: boolean;
  ema200: boolean;
  bb: boolean;
  volume: boolean;
  /** The chart's own averages and bands, one value per bar. */
  ind: { ema20: ArrayLike<number>; ema50: ArrayLike<number>; ema200: ArrayLike<number>; bb: { upper: ArrayLike<number>; lower: ArrayLike<number> } };
  /** Trades of a backtest, each on its bar. */
  markers: readonly ChartMarker[];
  /** A trade is being explained on the flat chart: the 3D view steps aside. */
  busy: boolean;
}

export interface Chart3d {
  setActive(on: boolean): void;
  /** True while the 3D view is what the user sees. */
  shown(): boolean;
}

const MAX_BARS = 150;
const UP = new Color('#00f0b5');
const DOWN = new Color('#ff2f7d');
const HOVER = new Color('#ffffff');
const VOL_UP = new Color('#00f0b5').multiplyScalar(0.55);
const VOL_DOWN = new Color('#ff2f7d').multiplyScalar(0.55);
const DEPTH = 4; // how far the floor runs back behind the bars
const FRONT = 1.4; // and how far it comes forward in front of them
const REST_AZ = 0.46; // the angle it is seen from until you turn it: from the side of the newest bar
const REST_EL = 0.26;
/** The height of the whole box (floor to top of the back wall) for bars that are `tall` high. */
const BOX = 1 / 1.12 + 0.06 + 0.08;
/** The middle of the box, sideways and in depth: the bars plus the room left and right of them. */
const CENTRE_X = 0.75;
const CENTRE_Z = (FRONT - DEPTH) / 2;
/** Pixels kept free around the picture: the prices on the right, the times below. */
const KEEP = { right: 62, left: 10, top: 14, bottom: 26 };
const WORLD_UP = new Vector3(0, 1, 0);

export function initChart3d(wrap: HTMLElement, chart: CandleChart, flat: HTMLCanvasElement): Chart3d | null {
  const canvas = document.createElement('canvas');
  canvas.className = 'chart3d';
  canvas.hidden = true;
  const labels = document.createElement('div');
  labels.className = 'chart3d-labels no-tr';
  labels.hidden = true;
  wrap.append(canvas, labels);
  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' });
  } catch {
    canvas.remove();
    labels.remove();
    return null;
  }
  renderer.setClearColor(0x000000, 0);
  const scene = new Scene();
  const camera = new PerspectiveCamera(26, 1, 0.1, 6000);
  // Light from the front and above: the face of a bar is bright, its side dark. That is what makes it a block.
  scene.add(new AmbientLight(0xffffff, 1.0));
  const sun = new DirectionalLight(0xffffff, 3.0);
  sun.position.set(0.15, 0.8, 1);
  scene.add(sun);

  const bodies = new InstancedMesh(new BoxGeometry(0.64, 1, 0.8), new MeshLambertMaterial(), MAX_BARS);
  const wicks = new InstancedMesh(new BoxGeometry(0.1, 1, 0.1), new MeshLambertMaterial(), MAX_BARS);
  // Volume: a second row of blocks at the back of the floor, against the wall.
  const vols = new InstancedMesh(new BoxGeometry(0.64, 1, 0.6), new MeshLambertMaterial({ transparent: true, opacity: 0.5 }), MAX_BARS);
  bodies.frustumCulled = false;
  wicks.frustumCulled = false;
  vols.frustumCulled = false;
  vols.count = 0;
  scene.add(bodies, wicks, vols);
  const floorMat = new MeshBasicMaterial({ color: 0x1c1650, transparent: true, opacity: 0.42, depthWrite: false, side: DoubleSide });
  const wallMat = new MeshBasicMaterial({ color: 0x120e33, transparent: true, opacity: 0.5, depthWrite: false, side: DoubleSide });
  const areaMat = new MeshBasicMaterial({ color: 0x2de2ff, transparent: true, opacity: 0.14, depthWrite: false, side: DoubleSide });
  const bandMat = new MeshBasicMaterial({ color: 0x8a6bff, transparent: true, opacity: 0.1, depthWrite: false, side: DoubleSide });
  // A trade of a backtest: a small pyramid under (bought) or above (sold) its bar, pointing at the price.
  const pyramid = new ConeGeometry(0.55, 1, 4);
  const markMats = new Map<string, MeshLambertMaterial>();
  function markMat(color: string): MeshLambertMaterial {
    let m = markMats.get(color);
    if (!m) {
      m = new MeshLambertMaterial({ color });
      markMats.set(color, m);
    }
    return m;
  }
  const lineMats = new Map<string, LineBasicMaterial>();
  function lineMat(color: string, opacity: number): LineBasicMaterial {
    const key = `${color}|${opacity}`;
    let m = lineMats.get(key);
    if (!m) {
      m = new LineBasicMaterial({ color, transparent: opacity < 1, opacity, depthWrite: opacity >= 1 });
      lineMats.set(key, m);
    }
    return m;
  }
  const extra = new Group(); // floor, back wall, averages and price lines: rebuilt with the data
  scene.add(extra);

  let active = false;
  let visible = false;
  let width = 0;
  let height = 0;
  let az = REST_AZ;
  let el = REST_EL;
  let sway = 0;
  let hover = -1;
  let n = 0;
  let snap: ChartSnapshot | null = null;
  let scale = 1;
  let mid = 0;
  let floorY = 0;
  let roofY = 1;
  let raf = 0;
  let intro = 0;
  const lineEls: HTMLElement[] = [];
  const tip = document.createElement('div');
  tip.className = 'c3-tip';
  tip.hidden = true;
  labels.appendChild(tip);

  const x = (i: number) => i - (n - 1) / 2;
  const y = (p: number) => (p - mid) * scale;

  const tmp = new Vector3();
  const toCam = new Vector3();
  const side = new Vector3();
  const upward = new Vector3();
  // The eight corners of the box as the camera sees them: sideways, upward, and towards the camera.
  const cs = new Float32Array(8);
  const cu = new Float32Array(8);
  const cn = new Float32Array(8);
  const half = () => Math.tan((camera.fov / 2) * (Math.PI / 180));
  /** How far towards each edge of the picture the box may reach (1 = the edge itself). */
  const room = () => ({
    right: Math.max(0.4, 1 - (2 * KEEP.right) / Math.max(1, width)),
    left: Math.max(0.4, 1 - (2 * KEEP.left) / Math.max(1, width)),
    top: Math.max(0.4, 1 - (2 * KEEP.top) / Math.max(1, height)),
    bottom: Math.max(0.4, 1 - (2 * KEEP.bottom) / Math.max(1, height)),
  });

  /** Looks at a box of this height from this angle: fills toCam, side, upward and the corners. */
  function look(a: number, e: number, box: number): void {
    toCam.set(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e));
    side.crossVectors(WORLD_UP, toCam).normalize();
    upward.crossVectors(toCam, side);
    const hx = (n + 2.5) / 2;
    const hz = (FRONT + DEPTH) / 2;
    let i = 0;
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        for (const sz of [-1, 1]) {
          tmp.set(sx * hx, (sy * box) / 2, sz * hz);
          cs[i] = tmp.dot(side);
          cu[i] = tmp.dot(upward);
          cn[i] = tmp.dot(toCam);
          i++;
        }
      }
    }
  }
  /**
   * The nearest the camera can stand for every corner to fit between two opposite edges of the
   * picture (`c` is where the corners are that way, `h` half the width of the view at distance 1).
   * The camera may step aside, so what counts is each pair of corners: one against each edge.
   */
  function nearest(c: Float32Array, h: number, plus: number, minus: number): number {
    let d = 1;
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < 8; j++) d = Math.max(d, (c[i] - c[j] + h * (plus * cn[i] + minus * cn[j])) / (h * (plus + minus)));
    }
    return d;
  }
  /** How far the camera then steps aside for the box to sit between those edges: in the middle of the room it has. */
  function aside(c: Float32Array, h: number, plus: number, minus: number, d: number): number {
    let lo = -Infinity;
    let hi = Infinity;
    for (let i = 0; i < 8; i++) {
      lo = Math.max(lo, c[i] - plus * h * (d - cn[i]));
      hi = Math.min(hi, c[i] + minus * h * (d - cn[i]));
    }
    return (lo + hi) / 2;
  }

  /**
   * How high the bars stand: the height at which the box fills the panel both ways from the angle
   * it rests at, so a wide panel gets a low, wide picture and a tall one a tall picture. It does
   * not change while you turn it: what you turn is one solid thing.
   */
  function boxTall(): number {
    const r = room();
    const h = half();
    let lo = n * 0.1;
    let hi = n * 1.5;
    for (let i = 0; i < 20; i++) {
      const m = (lo + hi) / 2;
      look(REST_AZ, REST_EL, m * BOX);
      if (nearest(cu, h, r.top, r.bottom) > nearest(cs, h * camera.aspect, r.right, r.left)) hi = m;
      else lo = m;
    }
    return lo;
  }

  function label(cls: string): HTMLElement {
    const el2 = document.createElement('div');
    el2.className = cls;
    labels.appendChild(el2);
    lineEls.push(el2);
    return el2;
  }

  type Kind = 'time' | 'price' | 'tag' | 'name' | 'above' | 'below';
  const anchors: { el: HTMLElement; at: Vector3; kind: Kind; w: number; x: number; y: number }[] = [];
  /**
   * A label that stays on a point of the picture: a time under the floor, a price or the last
   * price right of the wall, the name of a price line (inside the box, at its far end), or the
   * text of a trade marker (above or below its pyramid).
   */
  function pin(kind: Kind, cls: string, text: string, at: Vector3, color?: string): void {
    const e = label(cls);
    e.textContent = text;
    if (color) e.style.setProperty('--c', color);
    // The data font is fixed-width, so the width of a label follows from its length: no measuring on every tick.
    anchors.push({ el: e, at, kind, w: text.length * 6.4 + (kind === 'time' ? 0 : 16), x: 0, y: 0 });
  }

  function niceLevels(lo: number, hi: number, count: number): number[] {
    const raw = (hi - lo) / count;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
    const out: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(v);
    return out;
  }

  function segments(points: number[], color: string, opacity: number): LineSegments {
    const g = new BufferGeometry();
    g.setAttribute('position', new Float32BufferAttribute(points, 3));
    return new LineSegments(g, lineMat(color, opacity));
  }

  function strip(points: number[], color: string): Line {
    const g = new BufferGeometry();
    g.setAttribute('position', new Float32BufferAttribute(points, 3));
    return new Line(g, lineMat(color, 1));
  }

  /** A line through the points, see-through (strip() is solid). */
  function segmentsOf(points: number[], color: string, opacity: number): Line {
    const g = new BufferGeometry();
    g.setAttribute('position', new Float32BufferAttribute(points, 3));
    return new Line(g, lineMat(color, opacity));
  }

  /** A flat sheet between two corners (the floor, the back wall). Drawn first, so everything else lies on it. */
  function sheet(w: number, h: number, mat: MeshBasicMaterial): Mesh {
    const m = new Mesh(new PlaneGeometry(w, h), mat);
    m.renderOrder = -2;
    return m;
  }

  const dummy = new Object3D();
  function rebuild(s: ChartSnapshot): void {
    snap = s;
    const from = Math.max(s.from, s.to - MAX_BARS + 1);
    n = Math.max(0, s.to - from + 1);
    for (const child of [...extra.children]) {
      extra.remove(child);
      if ((child as Mesh).geometry !== pyramid) (child as Line).geometry.dispose();
    }
    for (const e of lineEls.splice(0)) e.remove();
    anchors.length = 0;
    if (n < 2) {
      bodies.count = 0;
      wicks.count = 0;
      vols.count = 0;
      return;
    }
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = from; i <= s.to; i++) {
      lo = Math.min(lo, s.bars[i].l);
      hi = Math.max(hi, s.bars[i].h);
    }
    for (let i = from; i <= s.to && s.bb; i++) {
      const u = s.ind.bb.upper[i];
      const d = s.ind.bb.lower[i];
      if (Number.isFinite(u) && Number.isFinite(d)) {
        hi = Math.max(hi, u);
        lo = Math.min(lo, d);
      }
    }
    for (const l of s.lines) {
      // A stop or target just outside the bars still belongs in the picture.
      if (l.price > lo - (hi - lo) * 0.6 && l.price < hi + (hi - lo) * 0.6) {
        lo = Math.min(lo, l.price);
        hi = Math.max(hi, l.price);
      }
    }
    const span = hi - lo || Math.abs(hi) * 1e-4 || 1;
    mid = (hi + lo) / 2;
    const tall = boxTall();
    scale = tall / (span * 1.12);
    floorY = y(lo) - tall * 0.06;
    const line = s.type === 'line';
    bodies.count = line ? 0 : n;
    wicks.count = line ? 0 : n;
    const minBody = tall * 0.004;
    for (let k = 0; k < n && !line; k++) {
      const b = s.bars[from + k];
      const up = b.c >= b.o;
      const top = y(Math.max(b.o, b.c));
      const bottom = y(Math.min(b.o, b.c));
      dummy.position.set(x(k), (top + bottom) / 2, 0);
      dummy.scale.set(1, Math.max(top - bottom, minBody), 1);
      dummy.updateMatrix();
      bodies.setMatrixAt(k, dummy.matrix);
      bodies.setColorAt(k, k === hover ? HOVER : up ? UP : DOWN);
      dummy.position.set(x(k), (y(b.h) + y(b.l)) / 2, 0);
      dummy.scale.set(1, Math.max(y(b.h) - y(b.l), minBody), 1);
      dummy.updateMatrix();
      wicks.setMatrixAt(k, dummy.matrix);
      wicks.setColorAt(k, up ? UP : DOWN);
    }
    bodies.instanceMatrix.needsUpdate = true;
    wicks.instanceMatrix.needsUpdate = true;
    if (bodies.instanceColor) bodies.instanceColor.needsUpdate = true;
    if (wicks.instanceColor) wicks.instanceColor.needsUpdate = true;

    // ---- volume, at the back of the floor
    let most = 0;
    for (let k = 0; k < n; k++) most = Math.max(most, s.bars[from + k].v || 0);
    vols.count = s.volume && most > 0 ? n : 0;
    for (let k = 0; k < vols.count; k++) {
      const b = s.bars[from + k];
      const h = Math.max(minBody, ((b.v || 0) / most) * tall * 0.16);
      dummy.position.set(x(k), floorY + h / 2, -DEPTH + 0.7);
      dummy.scale.set(1, h, 1);
      dummy.updateMatrix();
      vols.setMatrixAt(k, dummy.matrix);
      vols.setColorAt(k, b.c >= b.o ? VOL_UP : VOL_DOWN);
    }
    vols.instanceMatrix.needsUpdate = true;
    if (vols.instanceColor) vols.instanceColor.needsUpdate = true;

    // ---- floor and back wall
    const x0 = x(0) - 1;
    const x1 = x(n - 1) + 2.5;
    const topY = y(hi) + tall * 0.08;
    roofY = topY;
    const back = -DEPTH;
    const front = FRONT;
    const floor = sheet(x1 - x0, front - back, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.set((x0 + x1) / 2, floorY, (front + back) / 2);
    const backWall = sheet(x1 - x0, topY - floorY, wallMat);
    backWall.position.set((x0 + x1) / 2, (topY + floorY) / 2, back);
    extra.add(floor, backWall);
    const grid: number[] = [];
    for (let z = back; z <= front + 0.01; z += (front - back) / 4) grid.push(x0, floorY, z, x1, floorY, z);
    grid.push(x0, floorY, back, x0, floorY, front, x1, floorY, back, x1, floorY, front);
    const every = n > 90 ? 30 : n > 45 ? 15 : 8;
    for (let k = n - 1; k >= 0; k -= every) {
      grid.push(x(k), floorY, back, x(k), floorY, front);
      grid.push(x(k), floorY, back, x(k), topY, back);
      const t = s.bars[from + k].t;
      pin('time', 'c3-time', s.tf === 'D1' ? shortDate(t) : `${shortDate(t)} ${hm(t)}`, new Vector3(x(k), floorY, front));
    }
    extra.add(segments(grid, '#5a4fb0', 0.6));
    const wall: number[] = [];
    for (const lv of niceLevels(lo, hi, 5)) {
      wall.push(x0, y(lv), back, x1, y(lv), back);
      pin('price', 'c3-price', fmtPrice(lv, s.digits), new Vector3(x1, y(lv), back));
    }
    wall.push(x0, floorY, back, x0, topY, back, x1, floorY, back, x1, topY, back, x0, topY, back, x1, topY, back);
    extra.add(segments(wall, '#5d5788', 0.5));

    // ---- the close as a line (line charts), the moving averages, the bands
    const run = (values: ArrayLike<number>, z: number): number[] => {
      const pts: number[] = [];
      for (let k = 0; k < n; k++) {
        const v = values[from + k];
        if (Number.isFinite(v)) pts.push(x(k), y(v), z);
      }
      return pts;
    };
    /** A sheet between two lines that run side by side (bar by bar), or between a line and the floor. */
    const curtain = (top: number[], bottom: number[] | null, mat: MeshBasicMaterial): Mesh => {
      const verts: number[] = [];
      for (let k = 0; k + 5 < top.length; k += 3) {
        const low0 = bottom ? bottom[k + 1] : floorY;
        const low1 = bottom ? bottom[k + 4] : floorY;
        verts.push(top[k], top[k + 1], top[k + 2], top[k], low0, top[k + 2], top[k + 3], top[k + 4], top[k + 5]);
        verts.push(top[k + 3], top[k + 4], top[k + 5], top[k], low0, top[k + 2], top[k + 3], low1, top[k + 5]);
      }
      const g = new BufferGeometry();
      g.setAttribute('position', new Float32BufferAttribute(verts, 3));
      const m = new Mesh(g, mat);
      m.renderOrder = -1;
      return m;
    };
    if (line) {
      // A line chart in 3D: the close as a line, and the area under it as a sheet of light down to the floor.
      const pts: number[] = [];
      for (let k = 0; k < n; k++) pts.push(x(k), y(s.bars[from + k].c), 0);
      extra.add(strip(pts, '#2de2ff'), curtain(pts, null, areaMat));
    }
    if (s.bb) {
      // The bands stand just behind the bars, the room between them filled in.
      const upper = run(s.ind.bb.upper, -0.5);
      const lower = run(s.ind.bb.lower, -0.5);
      if (upper.length === lower.length && upper.length >= 6) {
        extra.add(segmentsOf(upper, '#8a6bff', 0.7), segmentsOf(lower, '#8a6bff', 0.7), curtain(upper, lower, bandMat));
      }
    }
    if (s.ema20) extra.add(strip(run(s.ind.ema20, 0.46), '#2de2ff'));
    if (s.ema50) extra.add(strip(run(s.ind.ema50, 0.5), '#ffc23d'));
    if (s.ema200) extra.add(strip(run(s.ind.ema200, 0.54), '#8a6bff'));

    // ---- trades of a backtest: a pyramid on the bar, pointing at the price it was done at
    const size = tall * 0.035;
    for (const m of s.markers) {
      let at = -1;
      for (let lo2 = from, hi2 = s.to; lo2 <= hi2; ) {
        const midI = (lo2 + hi2) >> 1;
        if (s.bars[midI].t <= m.t) {
          at = midI;
          lo2 = midI + 1;
        } else hi2 = midI - 1;
      }
      if (at < 0 || m.price < lo || m.price > hi) continue;
      const up = m.dir === 'up';
      const mark = new Mesh(pyramid, markMat(m.color));
      mark.scale.set(1, size, 1);
      mark.position.set(x(at - from), y(m.price) + (up ? -1 : 1) * size * 0.75, 0.75);
      if (!up) mark.rotation.z = Math.PI;
      extra.add(mark);
      if (m.label) pin(up ? 'below' : 'above', 'c3-mark', m.label, new Vector3(x(at - from), y(m.price) + (up ? -1 : 1) * size * 1.3, 0.75), m.color);
    }

    // ---- the last price and the lines of open positions: across the whole floor, named at the far end
    const last = s.bars[s.to];
    const rising = last.c >= last.o;
    const lastHex = rising ? '#00f0b5' : '#ff2f7d';
    // A price level is a flat sheet through the box; drawn are its edges: in front of the bars,
    // on the back wall where the prices are read, and the end that joins the two.
    const level = (v: number): number[] => [x0, y(v), 0.56, x1, y(v), 0.56, x1, y(v), 0.56, x1, y(v), back, x0, y(v), back, x1, y(v), back];
    extra.add(segments(level(last.c), lastHex, 0.7));
    pin('tag', 'c3-tag', fmtPrice(last.c, s.digits), new Vector3(x1, y(last.c), back), lastHex);
    for (const l of s.lines) {
      if (l.price < lo - span * 0.01 || l.price > hi + span * 0.01) continue;
      extra.add(segments(level(l.price), l.color, 0.75));
      pin('name', 'c3-tag ghost', tr(l.label), new Vector3(x0, y(l.price), 0.56), l.color);
    }
  }

  function resize(): boolean {
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    if (!w || !h) return false;
    if (w !== width || h !== height) {
      width = w;
      height = h;
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    return true;
  }

  const centre = new Vector3();
  function render(): void {
    raf = 0;
    if (!visible || n < 2 || !resize()) return;
    // The first second after switching on, the camera swings from straight ahead to its angle.
    const k = intro ? Math.min(1, (performance.now() - intro) / 900) : 1;
    const ease = 1 - (1 - k) ** 3;
    const a = (az + sway) * ease;
    const e = 0.02 + (el - 0.02) * ease;
    // As close as the box allows from this angle, stepped aside so it sits between its margins.
    look(a, e, roofY - floorY);
    const r = room();
    const h = half();
    const hw = h * camera.aspect;
    const dist = Math.max(nearest(cs, hw, r.right, r.left), nearest(cu, h, r.top, r.bottom));
    centre.set(CENTRE_X, (floorY + roofY) / 2, CENTRE_Z);
    camera.position
      .copy(centre)
      .addScaledVector(toCam, dist)
      .addScaledVector(side, aside(cs, hw, r.right, r.left, dist))
      .addScaledVector(upward, aside(cu, h, r.top, r.bottom, dist));
    camera.lookAt(tmp.copy(camera.position).sub(toCam));
    renderer.render(scene, camera);

    // ---- the labels, each on its point
    let tagY = NaN;
    for (const p of anchors) {
      tmp.copy(p.at).project(camera);
      p.x = ((tmp.x + 1) / 2) * width;
      p.y = ((1 - tmp.y) / 2) * height;
      if (p.kind === 'tag') tagY = p.y;
    }
    const names: { x0: number; x1: number; y: number }[] = [];
    let timeEdge = Infinity;
    for (const p of anchors) {
      let px = p.x;
      let move = 'translate(6px, -50%)';
      if (p.kind === 'name') {
        // Two lines at almost the same price: the second name moves beside the first, as on the flat chart.
        px = Math.max(6, px + 6);
        for (const q of names) {
          if (Math.abs(q.y - p.y) < 19 && px < q.x1 + 6 && px + p.w > q.x0 - 6) px = q.x1 + 6;
        }
        names.push({ x0: px, x1: px + p.w, y: p.y });
        move = 'translate(0, -50%)';
      } else if (p.kind === 'time') {
        // Newest first: a time that would run into the one before it is left out.
        const clash = px + p.w / 2 > timeEdge - 10;
        p.el.hidden = clash;
        if (!clash) timeEdge = px - p.w / 2;
        move = 'translate(-50%, 5px)';
      } else if (p.kind === 'price') {
        p.el.hidden = Math.abs(p.y - tagY) < 13; // behind the last price
      } else if (p.kind === 'above') {
        move = 'translate(-50%, calc(-100% - 3px))';
      } else if (p.kind === 'below') {
        move = 'translate(-50%, 3px)';
      }
      p.el.style.transform = `translate(${px.toFixed(1)}px, ${p.y.toFixed(1)}px) ${move}`;
    }
    if (k < 1) request();
    else intro = 0;
  }
  function request(): void {
    if (!raf) raf = requestAnimationFrame(render);
  }

  function follow(): void {
    const s = chart.snapshot();
    const want = active && !s.busy;
    if (want !== visible) {
      visible = want;
      canvas.hidden = !want;
      labels.hidden = !want;
      flat.classList.toggle('behind', want);
      wrap.classList.toggle('is-3d', want);
      // The indicator under the flat chart (RSI, MACD) has no place in this picture: its switch is dimmed.
      wrap.parentElement?.classList.toggle('has-3d', want);
      if (want) intro = performance.now();
    }
    if (!visible) return;
    resize();
    rebuild(s);
    // Drawn at once, so the new labels never show for a frame before they are put in place.
    cancelAnimationFrame(raf);
    render();
  }
  chart.onDraw = follow;
  new ResizeObserver(() => visible && follow()).observe(wrap);

  // ---- turning it, zooming, and reading a bar under the pointer
  let drag: { x: number; y: number; id: number } | null = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, id: e.pointerId };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (drag) {
      az = Math.min(1.15, Math.max(-1.15, az - (e.clientX - drag.x) * 0.006));
      el = Math.min(0.95, Math.max(0.02, el + (e.clientY - drag.y) * 0.004));
      drag.x = e.clientX;
      drag.y = e.clientY;
      sway = 0;
    } else {
      // A little give under the pointer: the picture leans as you move across it.
      sway = (e.offsetX / Math.max(1, width) - 0.5) * -0.1;
      // The bar nearest to the pointer, measured on screen.
      let best = -1;
      let bestD = 30;
      for (let k = 0; k < n; k++) {
        tmp.set(x(k), floorY, 0).project(camera);
        const d = Math.abs(((tmp.x + 1) / 2) * width - e.offsetX);
        if (d < bestD) {
          bestD = d;
          best = k;
        }
      }
      if (best !== hover) {
        hover = best;
        if (snap) rebuild(snap);
      }
      tip.hidden = hover < 0;
      if (snap && hover >= 0) {
        const from = Math.max(snap.from, snap.to - MAX_BARS + 1);
        const b = snap.bars[from + hover];
        tip.innerHTML = `<b>${dateTime(b.t)}</b> O ${fmtPrice(b.o, snap.digits)} · H ${fmtPrice(b.h, snap.digits)} · L ${fmtPrice(b.l, snap.digits)} · C <i class="${b.c >= b.o ? 'pos' : 'neg'}">${fmtPrice(b.c, snap.digits)}</i>`;
      }
    }
    request();
  });
  const release = (e: PointerEvent) => {
    if (drag && drag.id === e.pointerId) drag = null;
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('pointerleave', () => {
    if (drag) return;
    sway = 0;
    tip.hidden = true;
    if (hover !== -1) {
      hover = -1;
      if (snap) rebuild(snap);
    }
    request();
  });
  canvas.addEventListener('dblclick', () => {
    az = REST_AZ;
    el = REST_EL;
    chart.goLive();
    request();
  });
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      chart.zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15);
    },
    { passive: false },
  );

  return {
    setActive(on) {
      active = on;
      follow();
      chart.request();
    },
    shown: () => visible,
  };
}
