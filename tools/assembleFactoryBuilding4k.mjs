import fs from 'node:fs';
import path from 'node:path';

const MODEL_DIR = 'D:/3rdParty/texture_codec_bench/models/modular_factory_facade';
const SRC_GLTF = path.join(MODEL_DIR, 'modular_factory_facade_4k.gltf');
const SRC_BIN = path.join(MODEL_DIR, 'modular_factory_facade.bin');
const OUT_GLTF = path.join(MODEL_DIR, 'FactoryBuilding_4k.gltf');
const OUT_BIN = path.join(MODEL_DIR, 'FactoryBuilding_4k.bin');

const srcGltf = JSON.parse(fs.readFileSync(SRC_GLTF, 'utf8'));
const srcBin = fs.readFileSync(SRC_BIN);

const nodeByName = new Map(srcGltf.nodes.map((n, i) => [n.name, { index: i, node: n }]));

function readAccessorFloats(accIdx, comp) {
  const acc = srcGltf.accessors[accIdx];
  const bv = srcGltf.bufferViews[acc.bufferView];
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const stride = bv.byteStride ?? comp * 4;
  const out = new Float32Array(acc.count * comp);
  for (let i = 0; i < acc.count; i++) {
    for (let c = 0; c < comp; c++) {
      out[i * comp + c] = srcBin.readFloatLE(base + i * stride + c * 4);
    }
  }
  return out;
}

function readAccessorIndices(accIdx) {
  const acc = srcGltf.accessors[accIdx];
  const bv = srcGltf.bufferViews[acc.bufferView];
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const out = new Uint32Array(acc.count);
  if (acc.componentType === 5123) {
    for (let i = 0; i < acc.count; i++) out[i] = srcBin.readUInt16LE(base + i * 2);
  } else if (acc.componentType === 5125) {
    for (let i = 0; i < acc.count; i++) out[i] = srcBin.readUInt32LE(base + i * 4);
  } else {
    for (let i = 0; i < acc.count; i++) out[i] = srcBin.readUInt8(base + i);
  }
  return out;
}

// Bucket merged geometry by (groupName, materialIndex) so Nanite clusters stay tightly packed per wall/material.
const buckets = new Map();
function getBucket(groupName, matIdx) {
  const key = `${groupName}__m${matIdx}`;
  let b = buckets.get(key);
  if (!b) {
    b = { groupName, matIdx, pos: [], nor: [], uv: [], idx: [], vCount: 0 };
    buckets.set(key, b);
  }
  return b;
}

function appendQuadBox(groupName, matIdx, x0, y0, z0, x1, y1, z1, uvScale = 0.25) {
  const b = getBucket(groupName, matIdx);
  const faces = [
    // +Y top
    {
      n: [0, 1, 0],
      v: [
        [x0, y1, z1],
        [x1, y1, z1],
        [x1, y1, z0],
        [x0, y1, z0],
      ],
      uv: [
        [x0 * uvScale, z1 * uvScale],
        [x1 * uvScale, z1 * uvScale],
        [x1 * uvScale, z0 * uvScale],
        [x0 * uvScale, z0 * uvScale],
      ],
    },
    // -Y bottom
    {
      n: [0, -1, 0],
      v: [
        [x0, y0, z0],
        [x1, y0, z0],
        [x1, y0, z1],
        [x0, y0, z1],
      ],
      uv: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
    },
    // +Z front
    {
      n: [0, 0, 1],
      v: [
        [x0, y0, z1],
        [x1, y0, z1],
        [x1, y1, z1],
        [x0, y1, z1],
      ],
      uv: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
    },
    // -Z back
    {
      n: [0, 0, -1],
      v: [
        [x1, y0, z0],
        [x0, y0, z0],
        [x0, y1, z0],
        [x1, y1, z0],
      ],
      uv: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
    },
    // +X right
    {
      n: [1, 0, 0],
      v: [
        [x1, y0, z1],
        [x1, y0, z0],
        [x1, y1, z0],
        [x1, y1, z1],
      ],
      uv: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
    },
    // -X left
    {
      n: [-1, 0, 0],
      v: [
        [x0, y0, z0],
        [x0, y0, z1],
        [x0, y1, z1],
        [x0, y1, z0],
      ],
      uv: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
    },
  ];
  for (const f of faces) {
    const base = b.vCount;
    for (let i = 0; i < 4; i++) {
      b.pos.push(f.v[i][0], f.v[i][1], f.v[i][2]);
      b.nor.push(f.n[0], f.n[1], f.n[2]);
      b.uv.push(f.uv[i][0], f.uv[i][1]);
    }
    b.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    b.vCount += 4;
  }
}

// Cache decoded source meshes so repeated modular placements are instant.
const decodedMeshCache = new Map();
function getDecodedMesh(meshIdx) {
  let cached = decodedMeshCache.get(meshIdx);
  if (cached) return cached;
  const mesh = srcGltf.meshes[meshIdx];
  cached = mesh.primitives.map((p) => ({
    matIdx: p.material,
    pos: readAccessorFloats(p.attributes.POSITION, 3),
    nor: readAccessorFloats(p.attributes.NORMAL, 3),
    uv: readAccessorFloats(p.attributes.TEXCOORD_0, 2),
    idx: readAccessorIndices(p.indices),
  }));
  decodedMeshCache.set(meshIdx, cached);
  return cached;
}

// Place a modular piece (whose local X spans [-width, 0], Y spans [0, height], front face at Z=0 facing +Z)
// with Y-axis rotation `rotYRad` and world translation `(tx, ty, tz)`.
function placeModule(groupName, moduleName, tx, ty, tz, rotYRad) {
  const rec = nodeByName.get(moduleName);
  if (!rec) {
    throw new Error(`Missing source module: ${moduleName}`);
  }
  const c = Math.cos(rotYRad);
  const s = Math.sin(rotYRad);
  const prims = getDecodedMesh(rec.node.mesh);
  for (const p of prims) {
    const b = getBucket(groupName, p.matIdx);
    const vBase = b.vCount;
    const vLen = p.pos.length / 3;
    for (let v = 0; v < vLen; v++) {
      const lx = p.pos[v * 3];
      const ly = p.pos[v * 3 + 1];
      const lz = p.pos[v * 3 + 2];
      b.pos.push(c * lx + s * lz + tx, ly + ty, -s * lx + c * lz + tz);

      const nx = p.nor[v * 3];
      const ny = p.nor[v * 3 + 1];
      const nz = p.nor[v * 3 + 2];
      b.nor.push(c * nx + s * nz, ny, -s * nx + c * nz);

      b.uv.push(p.uv[v * 2], p.uv[v * 2 + 1]);
    }
    for (let i = 0; i < p.idx.length; i++) {
      b.idx.push(vBase + p.idx[i]);
    }
    b.vCount += vLen;
  }
}

// Helper to place a full facade wall along a local horizontal axis `u` from 0..numBays*3m.
// Local module occupies [-bayWidth, 0] along its own X, facing +Z.
// So for bay starting at `u0` with width `w` (3 or 6m), module origin is at `u = u0 + w`.
function buildFacadeWall({ groupName, originX, originZ, rotYRad, bays, groundLayout, upperLayouts }) {
  const c = Math.cos(rotYRad);
  const s = Math.sin(rotYRad);
  const worldPos = (u, y, depthOut = 0) => [
    originX + c * u + s * depthOut,
    y,
    originZ - s * u + c * depthOut,
  ];

  // 1. Ground Floor (y = 0)
  let u = 0;
  for (const item of groundLayout) {
    const [tx, ty, tz] = worldPos(u + item.width, 0);
    for (const mod of item.modules) {
      placeModule(groupName, mod, tx, ty, tz, rotYRad);
    }
    u += item.width;
  }

  // 2. Upper Floors (y = 3, 6, 9)
  for (let floor = 0; floor < upperLayouts.length; floor++) {
    const y = (floor + 1) * 3;
    const row = upperLayouts[floor];
    let fu = 0;
    for (const item of row) {
      const [tx, ty, tz] = worldPos(fu + item.width, y);
      for (const mod of item.modules) {
        placeModule(groupName, mod, tx, ty, tz, rotYRad);
      }
      fu += item.width;
    }
  }

  // 3. Horizontal architectural string courses & roof parapet crown across every 3m bay
  for (let i = 0; i < bays; i++) {
    const uEnd = (i + 1) * 3;
    // Mid string-course cornice above ground floor (y = 3.0)
    const [c1x, c1y, c1z] = worldPos(uEnd, 3.0);
    placeModule(groupName, 'cornice02_standard_standard_01', c1x, c1y, c1z, rotYRad);
    // Upper cornice below top floor (y = 9.0)
    const [c2x, c2y, c2z] = worldPos(uEnd, 9.0);
    placeModule(groupName, 'cornice01_standard_standard_01', c2x, c2y, c2z, rotYRad);
    // Roof crown parapet (y = 12.0)
    const [crx, cry, crz] = worldPos(uEnd, 12.0);
    placeModule(groupName, 'crown_standard_standard_01', crx, cry, crz, rotYRad);
  }

  // 4. Intermediate vertical brick pilasters ONLY on clean bay seams (never bisecting a 6m garage bay!)
  const seamOffsets = new Set();
  let seamU = 0;
  for (const item of groundLayout) {
    seamU += item.width;
    if (seamU > 0 && seamU < bays * 3) {
      seamOffsets.add(seamU);
    }
  }
  for (const uPier of seamOffsets) {
    const [dx, dy, dz] = worldPos(uPier, 0);
    placeModule(groupName, 'dado_pier_pedestal_01', dx, dy, dz, rotYRad);
    for (let floor = 0; floor < 4; floor++) {
      const [px, py, pz] = worldPos(uPier, floor * 3);
      placeModule(groupName, 'wall_pier_standard_01', px, py, pz, rotYRad);
    }
    const [cx, cy, cz] = worldPos(uPier, 9.0);
    placeModule(groupName, 'cornice01_pier_standard_01', cx, cy, cz, rotYRad);
    const [kx, ky, kz] = worldPos(uPier, 12.0);
    placeModule(groupName, 'crown_pier_pedestal_01', kx, ky, kz, rotYRad);
  }
}

const WIN_TALL_B = { width: 3, modules: ['wall_window_tall_large_01', 'window_tall_large_01'] };
const WIN_TALL_T = { width: 3, modules: ['wall_window_tall_large_02', 'window_tall_large_02'] };
const WIN_DBL = { width: 3, modules: ['wall_window_centered_double_01', 'window_centered_double_01'] };
const WIN_LRG = { width: 3, modules: ['wall_window_centered_large_01', 'window_centered_large_01'] };
const WIN_MED = { width: 3, modules: ['wall_window_centered_medium_01', 'window_centered_medium_01'] };
const WALL_STD = { width: 3, modules: ['wall_standard_standard_01'] };
const DOOR_REC = {
  width: 3,
  modules: ['wall_door_recessed_large_01', 'door_recessed_large_01', 'dado_door_recessed_large_01'],
};
const DOOR_CTR = {
  width: 3,
  modules: ['wall_door_centered_large_01', 'door_centered_large_01', 'dado_door_centered_large_01'],
};
const GARAGE_6M = {
  width: 6,
  modules: ['wall_door_garage_door_01', 'door_garage_door_01', 'dado_garage_door_01'],
};

// Building footprint: 18m wide (X in [-9, +9], 6 bays) x 12m deep (Z in [-6, +6], 4 bays) x 12.32m tall (4 floors).
// Front Facade (+Z, z = +6, u runs -9 -> +9, rotY = 0)
buildFacadeWall({
  groupName: 'facade_front',
  originX: -9,
  originZ: 6,
  rotYRad: 0,
  bays: 6,
  groundLayout: [DOOR_REC, GARAGE_6M, DOOR_CTR, GARAGE_6M],
  upperLayouts: [
    [WIN_TALL_B, WIN_TALL_B, WIN_TALL_B, WIN_TALL_B, WIN_TALL_B, WIN_TALL_B],
    [WIN_TALL_T, WIN_TALL_T, WIN_TALL_T, WIN_TALL_T, WIN_TALL_T, WIN_TALL_T],
    [WIN_LRG, WIN_DBL, WIN_DBL, WIN_DBL, WIN_DBL, WIN_LRG],
  ],
});

// Right Facade (+X, x = +9, u runs +6 -> -6, rotY = +PI/2)
buildFacadeWall({
  groupName: 'facade_right',
  originX: 9,
  originZ: 6,
  rotYRad: Math.PI / 2,
  bays: 4,
  groundLayout: [DOOR_CTR, GARAGE_6M, DOOR_REC],
  upperLayouts: [
    [WIN_TALL_B, WIN_TALL_B, WIN_TALL_B, WIN_TALL_B],
    [WIN_TALL_T, WIN_TALL_T, WIN_TALL_T, WIN_TALL_T],
    [WIN_MED, WIN_DBL, WIN_DBL, WIN_MED],
  ],
});

// Back Facade (-Z, z = -6, u runs +9 -> -9, rotY = PI)
buildFacadeWall({
  groupName: 'facade_back',
  originX: 9,
  originZ: -6,
  rotYRad: Math.PI,
  bays: 6,
  groundLayout: [WALL_STD, DOOR_REC, GARAGE_6M, DOOR_CTR, WALL_STD],
  upperLayouts: [
    [WIN_LRG, WIN_DBL, WIN_DBL, WIN_DBL, WIN_DBL, WIN_LRG],
    [WIN_LRG, WIN_DBL, WIN_DBL, WIN_DBL, WIN_DBL, WIN_LRG],
    [WIN_MED, WIN_LRG, WIN_LRG, WIN_LRG, WIN_LRG, WIN_MED],
  ],
});

// Left Facade (-X, x = -9, u runs -6 -> +6, rotY = -PI/2)
buildFacadeWall({
  groupName: 'facade_left',
  originX: -9,
  originZ: -6,
  rotYRad: -Math.PI / 2,
  bays: 4,
  groundLayout: [WALL_STD, DOOR_REC, DOOR_CTR, WALL_STD],
  upperLayouts: [
    [WIN_TALL_B, WIN_TALL_B, WIN_TALL_B, WIN_TALL_B],
    [WIN_TALL_T, WIN_TALL_T, WIN_TALL_T, WIN_TALL_T],
    [WIN_MED, WIN_DBL, WIN_DBL, WIN_MED],
  ],
});

// Corner brick pilasters & stone corner cornices/crowns at all 4 exterior corners.
const corners = [
  { x: 9, z: 6, rotY: 0 },
  { x: 9, z: -6, rotY: Math.PI / 2 },
  { x: -9, z: -6, rotY: Math.PI },
  { x: -9, z: 6, rotY: -Math.PI / 2 },
];
for (const c of corners) {
  placeModule('corners', 'dado_pier_corner_01', c.x, 0, c.z, c.rotY);
  for (let floor = 0; floor < 4; floor++) {
    placeModule('corners', 'wall_pier_corner_01', c.x, floor * 3, c.z, c.rotY);
  }
  placeModule('corners', 'cornice01_pier_corner_01', c.x, 3.0, c.z, c.rotY);
  placeModule('corners', 'cornice01_pier_corner_01', c.x, 9.0, c.z, c.rotY);
  placeModule('corners', 'crown_pier_corner_01', c.x, 12.0, c.z, c.rotY);
}

// Add flat roof parapet cap & interior dark floors (material 0 = trim_01 concrete/stone, inset inside outer walls)
// so bird's-eye view has a solid roof and glass windows reveal realistic interior depth!
appendQuadBox('roof_and_core', 0, -8.92, 11.82, -5.92, 8.92, 12.16, 5.92, 0.2);
// Rooftop mechanical penthouse / skylight curb for authentic architectural silhouette
appendQuadBox('roof_and_core', 4, -4.5, 12.16, -2.5, 4.5, 13.7, 2.5, 0.35);
appendQuadBox('roof_and_core', 0, -4.65, 13.7, -2.65, 4.65, 13.95, 2.65, 0.3);
// Dark recessed interior box behind windows so glass panes show realistic interior depth (inset by 0.65m)
appendQuadBox('roof_and_core', 0, -8.35, 0.05, -5.35, 8.35, 11.75, 5.35, 0.25);

// Pack all merged buckets into clean FactoryBuilding_4k.bin + FactoryBuilding_4k.gltf.
const binChunks = [];
let binOffset = 0;
const bufferViews = [];
const accessors = [];
const meshes = [];
const nodes = [];

function pushTypedArray(arr, componentType, type, computeMinMax = false) {
  // 4-byte align
  const pad = (4 - (binOffset & 3)) & 3;
  if (pad > 0) {
    binChunks.push(Buffer.alloc(pad));
    binOffset += pad;
  }
  const bytes = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
  const bvIndex = bufferViews.length;
  bufferViews.push({ buffer: 0, byteOffset: binOffset, byteLength: bytes.byteLength });
  binChunks.push(bytes);
  binOffset += bytes.byteLength;

  const compCount = type === 'VEC3' ? 3 : type === 'VEC2' ? 2 : 1;
  const count = arr.length / compCount;
  const acc = { bufferView: bvIndex, componentType, count, type };
  if (computeMinMax) {
    const mn = new Array(compCount).fill(Infinity);
    const mx = new Array(compCount).fill(-Infinity);
    for (let i = 0; i < count; i++) {
      for (let c = 0; c < compCount; c++) {
        const v = arr[i * compCount + c];
        if (v < mn[c]) mn[c] = v;
        if (v > mx[c]) mx[c] = v;
      }
    }
    acc.min = mn;
    acc.max = mx;
  }
  const accIndex = accessors.length;
  accessors.push(acc);
  return accIndex;
}

let totalVerts = 0;
let totalTris = 0;
for (const [key, b] of buckets.entries()) {
  if (b.idx.length === 0) continue;
  const posArr = Float32Array.from(b.pos);
  const norArr = Float32Array.from(b.nor);
  const uvArr = Float32Array.from(b.uv);
  const idxArr = Uint32Array.from(b.idx);

  const posAcc = pushTypedArray(posArr, 5126, 'VEC3', true);
  const norAcc = pushTypedArray(norArr, 5126, 'VEC3', false);
  const uvAcc = pushTypedArray(uvArr, 5126, 'VEC2', false);
  const idxAcc = pushTypedArray(idxArr, 5125, 'SCALAR', false);

  const meshIdx = meshes.length;
  meshes.push({
    name: key,
    primitives: [
      {
        attributes: { POSITION: posAcc, NORMAL: norAcc, TEXCOORD_0: uvAcc },
        indices: idxAcc,
        material: b.matIdx,
      },
    ],
  });
  nodes.push({ name: key, mesh: meshIdx });
  totalVerts += b.vCount;
  totalTris += b.idx.length / 3;
}

const outBin = Buffer.concat(binChunks);
fs.writeFileSync(OUT_BIN, outBin);

const outGltf = {
  asset: { version: '2.0', generator: 'MapZeta FactoryBuilding_4k Assembler (Poly Haven CC0)' },
  scene: 0,
  scenes: [{ name: 'FactoryBuilding_4k', nodes: nodes.map((_, i) => i) }],
  nodes,
  meshes,
  materials: srcGltf.materials,
  textures: srcGltf.textures,
  images: srcGltf.images,
  samplers: srcGltf.samplers,
  accessors,
  bufferViews,
  buffers: [{ uri: 'FactoryBuilding_4k.bin', byteLength: outBin.byteLength }],
};
fs.writeFileSync(OUT_GLTF, JSON.stringify(outGltf, null, 2));

console.log(
  `Assembled FactoryBuilding_4k: ${nodes.length} material-facade meshes, ${totalVerts.toLocaleString()} verts, ${totalTris.toLocaleString()} tris, ${(
    outBin.byteLength / 1048576
  ).toFixed(2)} MiB bin`
);
