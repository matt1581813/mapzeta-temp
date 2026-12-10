type Point = [number, number, number];
interface Branch {
  points: Point[];
  intensity: [number, number];
  radius: [number, number];
}

export const groundTrunkSegments = 30;

/** Generate one connected leader in local metres. A return stroke reuses these vertices until expiry. */
export function createGroundDischarge(seed: number) {
  let state = seed;
  const sample = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state + 0.5) / 4294967296;
  };
  const path = (start: Point, end: Point, segments: number, roughness: number) => {
    const points: Point[] = new Array(segments + 1);
    points[0] = start;
    points[segments] = end;
    const divide = (lo: number, hi: number) => {
      if (hi - lo === 1) {
        return;
      }
      const mid = (lo + hi) >> 1;
      const f = (mid - lo) / (hi - lo) + 0.2 * (sample() - 0.5);
      const a = points[lo]!;
      const b = points[hi]!;
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const dz = b[2] - a[2];
      const drift = (Math.abs(dz) + 0.22 * Math.hypot(dx, dy)) * roughness * (0.45 + 0.78 * sample());
      const angle = sample() * 2 * Math.PI;
      points[mid] = [
        a[0] + f * dx + drift * Math.cos(angle),
        a[1] + f * dy + drift * Math.sin(angle),
        a[2] + f * dz,
      ];
      divide(lo, mid);
      divide(mid, hi);
    };
    divide(0, segments);
    return points;
  };
  const root: Point = [240 + sample() * 300, -380 + sample() * 260, 1800];
  const trunk = path(root, [0, 0, 0], groundTrunkSegments, 0.35);
  const branches: Branch[] = [{ points: trunk, intensity: [41, 34], radius: [1.63, 1.27] }];
  // Apportion the remaining 34 segments between primary forks and their twigs.
  // Both the parent graph and the attach points vary, not just the orientation.
  const forkSizes = sample() < 0.5 ? [11, 9, 6] : [9, 8, 6, 5];
  const twigSizes = forkSizes.length === 3 ? [5, 3] : [4, 2];
  const fork = (parent: Point[], joint: number, segments: number, twig: boolean, azimuth: number) => {
    const a = parent[joint]!;
    const prev = parent[joint - 1]!;
    const spread = a[2] * (twig ? 0.11 + 0.18 * sample() : 0.36 + 0.41 * sample());
    const drop = a[2] * (twig ? 0.1 + 0.18 * sample() : 0.24 + 0.33 * sample());
    const end: Point = [
      a[0] + Math.cos(azimuth) * spread + 0.65 * (a[0] - prev[0]),
      a[1] + Math.sin(azimuth) * spread + 0.65 * (a[1] - prev[1]),
      a[2] - drop,
    ];
    const scale = twig ? 0.47 + 0.16 * sample() : 0.83 + 0.23 * sample();
    const points = path(a, end, segments, twig ? 0.29 : 0.36);
    branches.push({ points, intensity: [23 * scale, 3.5 * scale], radius: [1.2 * scale, 0.36 * scale] });
  };
  const firstAzimuth = sample() * 2 * Math.PI;
  for (let i = 0; i < forkSizes.length; i++) {
    const joint = Math.floor(6 + ((i + sample() * 0.65) * 19) / forkSizes.length);
    fork(trunk, joint, forkSizes[i]!, false, firstAzimuth + i * 2.4 + (sample() - 0.5) * 0.7);
  }
  for (const size of twigSizes) {
    const parent = branches[1 + Math.floor(sample() * forkSizes.length)]!.points;
    const joint = 1 + Math.floor((parent.length - 2) * (0.2 + 0.55 * sample()));
    const a = parent[joint]!;
    const b = parent[joint - 1]!;
    const heading = Math.atan2(a[1] - b[1], a[0] - b[0]);
    fork(parent, joint, size, true, heading + (sample() < 0.5 ? -1 : 1) * (0.8 + sample()));
  }
  // Two broad cloud sources; below them each node ends an emitting reach of the return channel.
  const cloud = trunk[8]!;
  const nodes: number[][] = [
    [root[0] + 65, root[1] - 90, root[2] + 45, 5800000, 365, 0],
    [...cloud, 3450000, 285, 0],
  ];
  let previous = cloud;
  for (const [index, powerPerMetre, radius] of [
    [11, 1700, 160],
    [18, 1080, 145],
    [24, 700, 130],
    [30, 440, 115],
  ] as const) {
    const p = trunk[index]!;
    const reach = Math.hypot(p[0] - previous[0], p[1] - previous[1], p[2] - previous[2]);
    nodes.push([...p, reach * powerPerMetre, radius, 1]);
    previous = p;
  }
  return { height: 1800, branches, nodes };
}
