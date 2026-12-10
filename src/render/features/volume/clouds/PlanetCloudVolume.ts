/** Periodic 12 km parcel of marine cloud, sampled in metres above the local condensation level. */
export function createPlanetCloudVolume() {
  const width = 160,
    depth = 64,
    period = 12000,
    thickness = 2200;
  const pitch = period / width,
    dz = thickness / depth,
    plane = width * width;
  const lobes = new Float32Array(plane * depth).fill(-370);
  const deck = new Float32Array(plane * 3);
  const nearestShoulder = new Float32Array(plane).fill(Infinity);
  const nextShoulder = new Float32Array(plane).fill(Infinity);
  let seed = 71923;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  // The floor follows a slowly undulating lifting level. Holes in it occur in broad regions of subsidence.
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < width; x++) {
      const u = ((x + 0.5) * 2 * Math.PI) / width,
        v = ((y + 0.5) * 2 * Math.PI) / width;
      const wave =
        Math.sin(2 * u + 0.8 * Math.cos(v)) + 0.63 * Math.cos(3 * v - u) + 0.36 * Math.sin(4 * u + 2 * v);
      const floor = 155 + 38 * Math.sin(2 * v + u) + 25 * Math.cos(3 * u - v);
      const ceiling = 466 + 106 * wave + 66 * Math.sin(u + 3 * v);
      const pocket = 350 + 255 * wave;
      const column = 3 * (y * width + x);
      deck[column] = floor;
      deck[column + 1] = ceiling;
      deck[column + 2] = pocket;
    }
  }
  function lobe(cx: number, cy: number, cz: number, rx: number, ry: number, rz: number, angle: number) {
    const cos = Math.cos(angle),
      sin = Math.sin(angle),
      bound = Math.max(rx, ry) + 390;
    const reach = 1 + 330 / Math.min(rx, ry, rz);
    for (
      let y = Math.floor((cy - bound * reach) / pitch);
      y <= Math.ceil((cy + bound * reach) / pitch);
      y++
    ) {
      for (
        let x = Math.floor((cx - bound * reach) / pitch);
        x <= Math.ceil((cx + bound * reach) / pitch);
        x++
      ) {
        const dx = (x + 0.5) * pitch - cx,
          dy = (y + 0.5) * pitch - cy;
        const a = (cos * dx + sin * dy) / rx,
          b = (cos * dy - sin * dx) / ry;
        const r2 = a * a + b * b;
        if (r2 > reach * reach) continue;
        const column = (((y % width) + width) % width) * width + (((x % width) + width) % width);
        for (
          let z = Math.max(0, Math.floor((cz - rz * reach) / dz));
          z < Math.min(depth, Math.ceil((cz + rz * reach) / dz));
          z++
        ) {
          const c = ((z + 0.5) * dz - cz) / rz;
          const distance = (1 - Math.sqrt(r2 + c * c)) * Math.min(rx, ry, rz);
          const index = z * plane + column;
          lobes[index] = Math.max(lobes[index]!, distance);
        }
      }
    }
  }
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 5; col++) {
      const x = ((col + 0.18 + 0.64 * random()) * period) / 5;
      const y = ((row + 0.18 + 0.64 * random()) * period) / 5;
      const lift = random();
      const h = 570 + 500 * lift + (lift > 0.76 ? 550 * random() : 0);
      const yaw = random() * Math.PI * 2;
      const radius = 690 + 510 * random();
      // Compare distinct parent updrafts so adjacent buds on one shoulder stay joined.
      const cosYaw = Math.cos(yaw),
        sinYaw = Math.sin(yaw);
      for (let py = 0; py < width; py++) {
        const offsetY = (py + 0.5) * pitch - y;
        const dy = offsetY - period * Math.round(offsetY / period);
        for (let px = 0; px < width; px++) {
          const offsetX = (px + 0.5) * pitch - x;
          const dx = offsetX - period * Math.round(offsetX / period);
          const along = (cosYaw * dx + sinYaw * dy) / (1.45 * radius);
          const across = (cosYaw * dy - sinYaw * dx) / radius;
          const distance = Math.sqrt(along * along + across * across);
          const i = py * width + px;
          if (distance < nearestShoulder[i]!) {
            nextShoulder[i] = nearestShoulder[i]!;
            nearestShoulder[i] = distance;
          } else if (distance < nextShoulder[i]!) {
            nextShoulder[i] = distance;
          }
        }
      }
      lobe(x, y, 460, radius * 1.45, radius, 340, yaw);
      // Offset bubbles grow from a common shoulder, so neighbouring lobes overlap at their roots.
      for (let j = 0; j < 7; j++) {
        const t = (j * Math.PI * 2) / 7 + 0.5 * random();
        const reach = radius * (0.22 + 0.68 * random());
        const size = 260 + radius * (0.16 + 0.38 * random());
        const top = h * (0.69 + 0.3 * random());
        const bx = x + Math.cos(t) * reach,
          by = y + Math.sin(t) * reach;
        lobe(bx, by, (top + 330) / 2, size * (1.0 + 0.46 * random()), size, (top - 330) / 2, t);
        for (let k = 0; k < 3; k++) {
          const angle = t + 2.4 * k,
            bud = size * (0.31 + 0.07 * Math.cos(t + k));
          lobe(
            bx + Math.cos(angle) * size * 0.64,
            by + Math.sin(angle) * size * 0.64,
            top - bud * 0.94,
            bud * 1.2,
            bud,
            bud,
            angle
          );
        }
      }
      lobe(
        x + 0.24 * radius * Math.cos(yaw),
        y + 0.24 * radius * Math.sin(yaw),
        0.58 * h,
        radius * 0.68,
        radius * 0.49,
        0.42 * h,
        yaw
      );
    }
  }
  // R is the complete bank, B just its convective lobes. Both use the same signed distance scale.
  // G is seamless cellular noise. A locates the dry margin between separate updrafts.
  function ramp(low: number, high: number, value: number) {
    const t = Math.max(0, Math.min(1, (value - low) / (high - low)));
    return t * t * (3 - 2 * t);
  }
  const margin = new Uint8Array(plane);
  for (let i = 0; i < plane; i++) {
    const nearest = nearestShoulder[i]!;
    const saddle = 1 - ramp(0.08, 0.78, nextShoulder[i]! - nearest);
    const gap = Math.max(saddle * ramp(0.45, 0.91, nearest), ramp(1.05, 1.62, nearest));
    margin[i] = Math.round(255 * gap);
  }
  const cells = 8,
    points = new Float32Array(cells ** 3 * 3);
  for (let i = 0; i < points.length; i++) points[i] = 0.12 + 0.76 * random();
  const bytes = new Uint8Array(lobes.length * 4);
  for (let z = 0; z < depth; z++)
    for (let y = 0; y < width; y++)
      for (let x = 0; x < width; x++) {
        const i = z * plane + y * width + x;
        const u = ((x + 0.5) * cells) / width,
          v = ((y + 0.5) * cells) / width,
          w = ((z + 0.5) * cells) / depth;
        let best = 2;
        for (let k = Math.floor(w) - 1; k <= Math.floor(w) + 1; k++)
          for (let j = Math.floor(v) - 1; j <= Math.floor(v) + 1; j++)
            for (let a = Math.floor(u) - 1; a <= Math.floor(u) + 1; a++) {
              const n =
                ((((k + cells) % cells) * cells + ((j + cells) % cells)) * cells + ((a + cells) % cells)) * 3;
              const dx = u - a - points[n]!,
                dy = v - j - points[n + 1]!,
                dzCell = w - k - points[n + 2]!;
              best = Math.min(best, dx * dx + dy * dy + dzCell * dzCell);
            }
        const column = 3 * (y * width + x);
        const height = (z + 0.5) * dz;
        const sheet = Math.min(height - deck[column]!, deck[column + 1]! - height, deck[column + 2]!);
        const plume = lobes[i]!;
        bytes[4 * i] = Math.round(255 * Math.max(0, Math.min(1, 0.5 + Math.max(sheet, plume) / 740)));
        bytes[4 * i + 1] = Math.round(255 * Math.min(1, Math.sqrt(best)));
        bytes[4 * i + 2] = Math.round(255 * Math.max(0, Math.min(1, 0.5 + plume / 740)));
        bytes[4 * i + 3] = margin[y * width + x]!;
      }
  return { bytes, width, depth };
}
