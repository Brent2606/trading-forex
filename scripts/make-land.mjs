// Writes src/ui/land.ts: a 1-degree land mask of the Earth (360 x 180 bits, base64) for the 3D globe.
// Source: Natural Earth 1:110m land, as packaged in the npm module "world-atlas" (public domain).
// Run once from a folder where world-atlas and topojson-client are installed:
//   node /path/to/neonfx/scripts/make-land.mjs /path/to/neonfx/src/ui/land.ts
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(`${process.cwd()}/`);
const { feature } = require('topojson-client');
const topo = JSON.parse(readFileSync(require.resolve('world-atlas/land-110m.json'), 'utf8'));
const land = feature(topo, topo.objects.land);
const polys = [];
for (const f of land.features ?? [land]) {
  const g = f.geometry;
  for (const p of g.type === 'Polygon' ? [g.coordinates] : g.coordinates) {
    let minX = 180, maxX = -180, minY = 90, maxY = -90;
    for (const [x, y] of p[0]) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
    polys.push({ rings: p, minX, maxX, minY, maxY });
  }
}
const inside = (x, y) => {
  for (const p of polys) {
    if (x < p.minX || x > p.maxX || y < p.minY || y > p.maxY) continue;
    let odd = false;
    for (const ring of p.rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) odd = !odd;
      }
    }
    if (odd) return true;
  }
  return false;
};
const W = 360, H = 180;
const bytes = new Uint8Array((W * H) / 8);
let n = 0;
for (let r = 0; r < H; r++) {
  for (let c = 0; c < W; c++) {
    if (inside(c - 179.5, 89.5 - r)) {
      bytes[(r * W + c) >> 3] |= 1 << ((r * W + c) & 7);
      n++;
    }
  }
}
const b64 = Buffer.from(bytes).toString('base64');
writeFileSync(
  process.argv[2],
  `/** Land mask of the Earth for the 3D globe: ${W} x ${H} cells of one degree, row 0 at the north pole, column 0 at
 * 180° west; bit (row * ${W} + col) is set where the cell centre is land. Natural Earth 1:110m (public domain).
 * Written by scripts/make-land.mjs; do not edit by hand. */
export const LAND_W = ${W};
export const LAND_H = ${H};
export const LAND_B64 =
  '${b64}';
`,
);
console.log(`${n} land cells of ${W * H} (${((n / (W * H)) * 100).toFixed(1)}%), ${b64.length} characters`);
