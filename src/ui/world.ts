/**
 * The 3D world behind the terminal: a real-time globe (land as dots, the actual day and night
 * side, the four trading sessions), the bot's open positions as arcs between the two
 * currencies' home cities, and the strategy lab as a ring of particles around it, with the
 * strategies on trial as satellites. One WebGL canvas; the camera moves between the views.
 *
 * It is decoration with meaning, never the only place a fact is shown: every number it hints at
 * is also in a panel. It pauses when the page is hidden, when effects are off and in the
 * terminal view, and keeps to about 30 frames a second.
 */
import {
  AdditiveBlending,
  BackSide,
  BufferGeometry,
  Color,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  LineLoop,
  Mesh,
  PerspectiveCamera,
  Points,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  Vector3,
  WebGLRenderer,
} from 'three';
import { LAND_B64, LAND_H, LAND_W } from './land';

export type WorldView = 'overview' | 'terminal' | 'lab';

export interface WorldData {
  now: number;
  /** Session id (SYD, TYO, LON, NYC) -> open right now, with the label to show. */
  sessions: { id: string; label: string; open: boolean }[];
  positions: { symbol: string; side: 'buy' | 'sell'; pl: number }[];
  lab: { running: boolean; perMinute: number; best: { robust: boolean; score: number }[] };
  strategies: { label: string; avgR: number; trades: number; benched: boolean }[];
}

export interface World {
  setView(v: WorldView): void;
  update(d: WorldData): void;
  setEnabled(on: boolean): void;
}

const CITIES: Record<string, [lat: number, lon: number]> = {
  SYD: [-33.87, 151.21],
  TYO: [35.68, 139.69],
  LON: [51.51, -0.13],
  NYC: [40.71, -74.01],
  FRA: [50.11, 8.68],
  ZRH: [47.37, 8.54],
  TOR: [43.65, -79.38],
  WLG: [-41.29, 174.78],
};
const HOME: Record<string, string> = { USD: 'NYC', EUR: 'FRA', GBP: 'LON', JPY: 'TYO', AUD: 'SYD', NZD: 'WLG', CAD: 'TOR', CHF: 'ZRH' };

const UP = new Color('#00f0b5');
const DOWN = new Color('#ff2f7d');
const VIOLET = new Color('#8a6bff');
const CYAN = new Color('#2de2ff');
const DEG = Math.PI / 180;

function onSphere(lat: number, lon: number, r = 1): Vector3 {
  const a = lat * DEG;
  const b = lon * DEG;
  return new Vector3(r * Math.cos(a) * Math.sin(b), r * Math.sin(a), r * Math.cos(a) * Math.cos(b));
}

/** Where the sun stands overhead right now (good to about a degree: enough for a terminator line). */
function sunDirection(t: number): Vector3 {
  const d = new Date(t);
  const start = Date.UTC(d.getUTCFullYear(), 0, 0);
  const day = (t - start) / 86_400_000;
  const decl = -23.44 * Math.cos(((2 * Math.PI) / 365) * (day + 10));
  const hours = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
  return onSphere(decl, -15 * (hours - 12));
}

function landPositions(count: number): Float32Array {
  const raw = atob(LAND_B64);
  const isLand = (lat: number, lon: number) => {
    const r = Math.min(LAND_H - 1, Math.max(0, Math.floor(90 - lat)));
    const c = Math.min(LAND_W - 1, Math.max(0, Math.floor(lon + 180)));
    const i = r * LAND_W + c;
    return ((raw.charCodeAt(i >> 3) >> (i & 7)) & 1) === 1;
  };
  const out: number[] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    // An even spread of points over the sphere; only those on land are kept.
    const y = 1 - (2 * (i + 0.5)) / count;
    const lat = Math.asin(y) / DEG;
    let lon = ((i * golden) / DEG) % 360;
    if (lon > 180) lon -= 360;
    if (!isLand(lat, lon)) continue;
    const p = onSphere(lat, lon, 1.004);
    out.push(p.x, p.y, p.z);
  }
  return new Float32Array(out);
}

const POINT_VERT = /* glsl */ `
  uniform vec3 uSun;
  uniform float uScale;
  varying float vDay;
  void main() {
    vec3 n = normalize(position);
    vDay = smoothstep(-0.12, 0.22, dot(n, uSun));
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = uScale * (0.9 + 0.5 * vDay) / -mv.z;
  }`;
const POINT_FRAG = /* glsl */ `
  uniform vec3 uDay;
  uniform vec3 uNight;
  varying float vDay;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = length(c);
    if (d > 0.5) discard;
    float a = smoothstep(0.5, 0.15, d);
    gl_FragColor = vec4(mix(uNight, uDay, vDay), a * mix(0.55, 1.0, vDay));
  }`;

const RING_VERT = /* glsl */ `
  attribute float aAngle;
  attribute float aRadius;
  attribute float aHeight;
  attribute float aSpeed;
  attribute float aSize;
  attribute vec3 aColor;
  uniform float uTime;
  uniform float uScale;
  varying vec3 vColor;
  varying float vTwinkle;
  void main() {
    float a = aAngle + uTime * aSpeed;
    vec3 p = vec3(cos(a) * aRadius, aHeight, sin(a) * aRadius);
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = uScale * aSize / -mv.z;
    vColor = aColor;
    vTwinkle = 0.65 + 0.35 * sin(uTime * 2.0 + aAngle * 37.0);
  }`;
const RING_FRAG = /* glsl */ `
  uniform float uOpacity;
  varying vec3 vColor;
  varying float vTwinkle;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    if (d > 0.5) discard;
    gl_FragColor = vec4(vColor * 1.6, smoothstep(0.5, 0.05, d) * uOpacity * vTwinkle);
  }`;

const ARC_VERT = /* glsl */ `
  attribute float aT;
  varying float vT;
  void main() {
    vT = aT;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;
const ARC_FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform float uTime;
  varying float vT;
  void main() {
    float flow = smoothstep(0.0, 0.35, fract(vT * 3.0 - uTime * 0.45));
    float ends = smoothstep(0.0, 0.08, vT) * smoothstep(1.0, 0.92, vT);
    gl_FragColor = vec4(uColor, (0.25 + 0.75 * flow) * ends);
  }`;

export function initWorld(canvas: HTMLCanvasElement, labels: HTMLElement): World | null {
  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' });
  } catch {
    return null;
  }
  renderer.setClearColor(0x000000, 0);
  const scene = new Scene();
  const camera = new PerspectiveCamera(36, 1, 0.1, 200);
  const globe = new Group();
  scene.add(globe);

  // ---- the planet: a dark body with a lit rim, land as dots, a soft atmosphere
  const sun = sunDirection(Date.now());
  const body = new Mesh(
    new SphereGeometry(1, 72, 48),
    new ShaderMaterial({
      uniforms: { uSun: { value: sun } },
      vertexShader: /* glsl */ `
        varying vec3 vN; varying vec3 vW;
        void main() { vN = normalize(normalMatrix * normal); vW = normalize(normal); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uSun; varying vec3 vN; varying vec3 vW;
        void main() {
          float rim = pow(1.0 - max(dot(vN, vec3(0.0, 0.0, 1.0)), 0.0), 3.0);
          float day = smoothstep(-0.2, 0.4, dot(vW, uSun));
          vec3 base = mix(vec3(0.030, 0.024, 0.066), vec3(0.050, 0.060, 0.140), day);
          gl_FragColor = vec4(base + rim * mix(vec3(0.42, 0.30, 0.95), vec3(0.18, 0.80, 1.0), day) * 0.9, 1.0);
        }`,
    }),
  );
  globe.add(body);
  const pointUniforms = { uSun: { value: sun }, uScale: { value: 12 }, uDay: { value: new Color('#9ff7ff') }, uNight: { value: new Color('#7a5cf0') } };
  const landGeo = new BufferGeometry();
  landGeo.setAttribute('position', new Float32BufferAttribute(landPositions(22_000), 3));
  globe.add(new Points(landGeo, new ShaderMaterial({ uniforms: pointUniforms, vertexShader: POINT_VERT, fragmentShader: POINT_FRAG, transparent: true, depthWrite: false })));
  globe.add(
    new Mesh(
      new SphereGeometry(1.16, 48, 32),
      new ShaderMaterial({
        side: BackSide,
        transparent: true,
        blending: AdditiveBlending,
        depthWrite: false,
        vertexShader: /* glsl */ `varying vec3 vN; void main() { vN = normalize(normalMatrix * normal); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
        fragmentShader: /* glsl */ `varying vec3 vN; void main() { float g = pow(0.72 - dot(vN, vec3(0.0, 0.0, 1.0)), 4.0); gl_FragColor = vec4(0.42, 0.34, 1.0, 1.0) * clamp(g, 0.0, 1.0); }`,
      }),
    ),
  );

  // ---- far stars, for depth
  {
    const n = 500;
    const pos = new Float32Array(n * 3);
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    for (let i = 0; i < n; i++) {
      const v = onSphere(rnd() * 180 - 90, rnd() * 360 - 180, 40 + rnd() * 40);
      pos.set([v.x, v.y, v.z], i * 3);
    }
    const g = new BufferGeometry();
    g.setAttribute('position', new Float32BufferAttribute(pos, 3));
    scene.add(
      new Points(
        g,
        new ShaderMaterial({
          transparent: true,
          depthWrite: false,
          vertexShader: /* glsl */ `void main() { vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv; gl_PointSize = 1.6; }`,
          fragmentShader: /* glsl */ `void main() { gl_FragColor = vec4(0.72, 0.68, 1.0, 0.5); }`,
        }),
      ),
    );
  }

  // ---- the lab: a tilted ring of particles (strategies being tried), brighter nodes for the best found
  const RING_N = 2600;
  const ringGeo = new BufferGeometry();
  const ringUniforms = { uTime: { value: 0 }, uScale: { value: 12 }, uOpacity: { value: 0.5 } };
  const ringColor = new Float32Array(RING_N * 3);
  const ringSize = new Float32Array(RING_N);
  {
    const angle = new Float32Array(RING_N);
    const radius = new Float32Array(RING_N);
    const height = new Float32Array(RING_N);
    const speed = new Float32Array(RING_N);
    let seed = 11;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    for (let i = 0; i < RING_N; i++) {
      const band = rnd();
      angle[i] = rnd() * Math.PI * 2;
      radius[i] = 1.52 + Math.pow(band, 2.4) * 0.56;
      height[i] = (rnd() - 0.5) * 0.035 * (1 + band);
      speed[i] = 0.05 + 0.1 / radius[i] ** 1.5 + rnd() * 0.015;
      ringSize[i] = 1.0 + rnd() * 1.4;
      const c = VIOLET.clone().lerp(CYAN, rnd() * 0.7);
      ringColor.set([c.r, c.g, c.b], i * 3);
    }
    ringGeo.setAttribute('position', new Float32BufferAttribute(new Float32Array(RING_N * 3), 3));
    ringGeo.setAttribute('aAngle', new Float32BufferAttribute(angle, 1));
    ringGeo.setAttribute('aRadius', new Float32BufferAttribute(radius, 1));
    ringGeo.setAttribute('aHeight', new Float32BufferAttribute(height, 1));
    ringGeo.setAttribute('aSpeed', new Float32BufferAttribute(speed, 1));
    ringGeo.setAttribute('aSize', new Float32BufferAttribute(ringSize, 1));
    ringGeo.setAttribute('aColor', new Float32BufferAttribute(ringColor, 3));
  }
  const ring = new Points(
    ringGeo,
    new ShaderMaterial({ uniforms: ringUniforms, vertexShader: RING_VERT, fragmentShader: RING_FRAG, transparent: true, depthWrite: false, blending: AdditiveBlending }),
  );
  ring.frustumCulled = false;
  const ringGroup = new Group();
  // Nearly in the plane of the equator: seen from a little above it reads as a ring, like Saturn's.
  ringGroup.rotation.set(0.05, 0, 0.1);
  ringGroup.add(ring);
  // Two thin circles give the cloud of particles the shape of an orbit.
  for (const [r, opacity] of [
    [1.5, 0.28],
    [2.08, 0.12],
  ] as const) {
    const pts = new Float32Array(193 * 3);
    for (let i = 0; i <= 192; i++) pts.set([Math.cos((i / 192) * Math.PI * 2) * r, 0, Math.sin((i / 192) * Math.PI * 2) * r], i * 3);
    const g = new BufferGeometry();
    g.setAttribute('position', new Float32BufferAttribute(pts, 3));
    ringGroup.add(new LineLoop(g, new LineBasicMaterial({ color: VIOLET, transparent: true, opacity, depthWrite: false })));
  }
  scene.add(ringGroup);

  // ---- session cities, position arcs and strategy satellites: rebuilt when the data changes
  const arcs = new Group();
  globe.add(arcs);
  const arcUniformTime = { value: 0 };
  let arcKey = '';
  let data: WorldData | null = null;
  const cityEls = new Map<string, HTMLElement>();
  const satEls: HTMLElement[] = [];
  let satKey = '';

  function label(cls: string): HTMLElement {
    const el = document.createElement('div');
    el.className = cls;
    labels.appendChild(el);
    return el;
  }

  function rebuildArcs(d: WorldData): void {
    const key = d.positions.map((p) => `${p.symbol}${p.side}${p.pl >= 0 ? '+' : '-'}`).join('|');
    if (key === arcKey) return;
    arcKey = key;
    for (const child of [...arcs.children]) {
      arcs.remove(child);
      (child as Line).geometry.dispose();
    }
    for (const p of d.positions) {
      const base = CITIES[HOME[p.symbol.slice(0, 3)] ?? ''];
      const quote = CITIES[HOME[p.symbol.slice(3, 6)] ?? ''];
      if (!base || !quote) continue;
      // Money flows from the currency that is sold to the one that is bought.
      const from = onSphere(...(p.side === 'buy' ? quote : base));
      const to = onSphere(...(p.side === 'buy' ? base : quote));
      const angle = from.angleTo(to);
      const lift = 0.12 + 0.3 * (angle / Math.PI);
      const n = 72;
      const pos = new Float32Array((n + 1) * 3);
      const ts = new Float32Array(n + 1);
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        const v = from
          .clone()
          .multiplyScalar(Math.sin((1 - t) * angle))
          .add(to.clone().multiplyScalar(Math.sin(t * angle)))
          .normalize()
          .multiplyScalar(1.01 + lift * Math.sin(Math.PI * t));
        pos.set([v.x, v.y, v.z], i * 3);
        ts[i] = t;
      }
      const g = new BufferGeometry();
      g.setAttribute('position', new Float32BufferAttribute(pos, 3));
      g.setAttribute('aT', new Float32BufferAttribute(ts, 1));
      arcs.add(
        new Line(
          g,
          new ShaderMaterial({
            uniforms: { uColor: { value: p.pl >= 0 ? UP : DOWN }, uTime: arcUniformTime },
            vertexShader: ARC_VERT,
            fragmentShader: ARC_FRAG,
            transparent: true,
            depthWrite: false,
            blending: AdditiveBlending,
          }),
        ),
      );
    }
  }

  function rebuildLabels(d: WorldData): void {
    for (const s of d.sessions) {
      let el = cityEls.get(s.id);
      if (!el) {
        el = label('wl city');
        cityEls.set(s.id, el);
      }
      const html = `<i></i><b>${s.label}</b>`;
      if (el.innerHTML !== html) el.innerHTML = html;
      el.classList.toggle('open', s.open);
    }
    const key = d.strategies.map((s) => `${s.label}${s.avgR}${s.trades}${s.benched}`).join('|');
    if (key !== satKey) {
      satKey = key;
      while (satEls.length > d.strategies.length) satEls.pop()?.remove();
      d.strategies.forEach((s, i) => {
        const el = satEls[i] ?? (satEls[i] = label('wl sat'));
        el.className = `wl sat ${s.benched ? 'off' : s.trades === 0 ? '' : s.avgR > 0 ? 'pos' : 'neg'}`;
        el.innerHTML = `<i></i><b>${s.label}</b>`;
      });
    }
    // The best strategies the lab found sit in the ring as larger, brighter nodes.
    const best = d.lab.best.slice(0, 12);
    for (let i = 0; i < 12; i++) {
      const b = best[i];
      ringSize[i] = b ? 4.5 + Math.min(3, Math.max(0, b.score)) * 1.0 : 1.2;
      const c = b ? (b.robust ? UP : CYAN) : VIOLET;
      ringColor.set([c.r, c.g, c.b], i * 3);
    }
    (ringGeo.getAttribute('aSize') as Float32BufferAttribute).needsUpdate = true;
    (ringGeo.getAttribute('aColor') as Float32BufferAttribute).needsUpdate = true;
  }

  // ---- camera: orbits the globe; each view has its own distance, height and place on screen
  const VIEWS: Record<WorldView, { dist: number; elev: number; shiftX: number; shiftY: number; ring: number; spin: number }> = {
    overview: { dist: 5.0, elev: 0.3, shiftX: 0, shiftY: 0.045, ring: 0.8, spin: 0.035 },
    lab: { dist: 6.9, elev: 0.46, shiftX: 0.012, shiftY: 0.05, ring: 1.0, spin: 0.02 },
    terminal: { dist: 3.1, elev: 0.5, shiftX: 0, shiftY: 0.36, ring: 0.9, spin: 0.012 },
  };
  let view: WorldView = 'overview';
  // People who asked their system for less motion get a still globe that only moves when dragged.
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const cur = { ...VIEWS.overview };
  let azimuth = 5 * DEG; // start over Europe
  let dragVel = 0;
  let elevOffset = 0;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  canvas.addEventListener('pointerdown', (e) => {
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    dragVel = -(e.clientX - lastX) * 0.005;
    azimuth += dragVel;
    elevOffset = Math.min(0.9, Math.max(-0.9, elevOffset + (e.clientY - lastY) * 0.004));
    lastX = e.clientX;
    lastY = e.clientY;
  });
  const endDrag = () => (dragging = false);
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  let width = 0;
  let height = 0;
  function resize(): void {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h || (w === width && h === height)) return;
    width = w;
    height = h;
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
    renderer.setPixelRatio(ratio);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    const scale = h * ratio * 0.011;
    pointUniforms.uScale.value = scale;
    ringUniforms.uScale.value = scale;
  }
  new ResizeObserver(resize).observe(canvas);

  const tmp = new Vector3();
  function place(el: HTMLElement, world: Vector3, occludedByGlobe: boolean): void {
    tmp.copy(world).project(camera);
    let show = tmp.z < 1;
    if (show && occludedByGlobe) {
      // Hidden when the point lies behind the planet as seen from the camera.
      const toCam = camera.position.clone().sub(world).normalize();
      show = world.clone().normalize().dot(toCam) > 0.12;
    }
    el.style.opacity = show ? '' : '0';
    if (show) el.style.transform = `translate(${((tmp.x + 1) / 2) * width}px, ${((1 - tmp.y) / 2) * height}px)`;
  }

  let enabled = true;
  let raf = 0;
  let last = 0;
  let time = 0;
  let sunAt = 0;
  const satPos = new Vector3();
  function frame(t: number): void {
    raf = requestAnimationFrame(frame);
    // About 30 frames a second is plenty; behind the terminal's panels a slow turn is enough.
    if (t - last < (view === 'terminal' ? 110 : 30)) return;
    const dt = Math.min(0.1, (t - last) / 1000);
    last = t;
    time += dt;
    resize();
    const target = VIEWS[view];
    const k = 1 - Math.exp(-dt * 2.4);
    cur.dist += (target.dist - cur.dist) * k;
    cur.elev += (target.elev - cur.elev) * k;
    cur.shiftX += (target.shiftX - cur.shiftX) * k;
    cur.shiftY += (target.shiftY - cur.shiftY) * k;
    cur.ring += (target.ring - cur.ring) * k;
    if (!dragging) {
      azimuth += (still ? 0 : target.spin) * dt + dragVel;
      dragVel *= 0.92;
      elevOffset *= 1 - dt * 0.4;
    }
    const elev = Math.min(1.3, Math.max(-1.3, cur.elev + elevOffset));
    camera.position.set(Math.sin(azimuth) * Math.cos(elev) * cur.dist, Math.sin(elev) * cur.dist, Math.cos(azimuth) * Math.cos(elev) * cur.dist);
    camera.lookAt(0, 0, 0);
    // Slide the picture sideways without changing the perspective (the globe sits beside the panels).
    camera.setViewOffset(width, height, -cur.shiftX * width, -cur.shiftY * height, width, height);

    if (t - sunAt > 60_000 || !sunAt) {
      sunAt = t;
      sun.copy(sunDirection(Date.now()));
    }
    const rate = data ? Math.min(2.2, 0.35 + (data.lab.running ? data.lab.perMinute / 400 : 0)) : 0.6;
    ringUniforms.uTime.value += dt * (still ? 0.05 : rate);
    ringUniforms.uOpacity.value = cur.ring;
    arcUniformTime.value = time;
    renderer.render(scene, camera);

    if (data) {
      for (const s of data.sessions) {
        const el = cityEls.get(s.id);
        const c = CITIES[s.id];
        if (el && c) place(el, onSphere(c[0], c[1], 1.02), true);
      }
      const showSats = view === 'lab';
      satEls.forEach((el, i) => {
        if (!showSats) {
          el.style.opacity = '0';
          return;
        }
        const a = (i / Math.max(1, satEls.length)) * Math.PI * 2 + ringUniforms.uTime.value * 0.07;
        satPos.set(Math.cos(a) * 1.36, 0, Math.sin(a) * 1.36).applyEuler(ringGroup.rotation);
        place(el, satPos, true);
      });
    }
  }

  function running(): boolean {
    return enabled && document.visibilityState === 'visible';
  }
  function sync(): void {
    cancelAnimationFrame(raf);
    raf = 0;
    canvas.classList.toggle('dim', view === 'terminal');
    labels.hidden = !enabled || view === 'terminal';
    canvas.hidden = !enabled;
    if (running()) {
      last = performance.now();
      raf = requestAnimationFrame(frame);
    }
  }
  document.addEventListener('visibilitychange', sync);
  sync();

  return {
    setView(v) {
      view = v;
      sync();
    },
    update(d) {
      data = d;
      rebuildArcs(d);
      rebuildLabels(d);
    },
    setEnabled(on) {
      enabled = on;
      sync();
    },
  };
}
