import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

/**
 * Route A Offline CLI: Compile an irregular 3D engineering TIN (`.obj` or built-in `--demo-dam`
 * arch-dam + cliff overhang fixture) into a MapZeta MZN v1 virtual geometry package
 * (`<name>.mzn.json` + `<name>.root.bin`) loadable via `addEngineeringTerrainPatch(...)`.
 */
async function loadCompiler() {
  const outFile = path.resolve('.tmp/.build/buildEngineeringTinMzn.bundle.mjs');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  await build({
    entryPoints: ['src/shared/terrain/buildEngineeringTinMzn.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: outFile,
  });
  return await import(`file://${outFile.replace(/\\/g, '/')}`);
}

/** Synthesize a realistic 3D concrete arch-dam + overhanging rock cliff gorge (non-heightfield!). */
function createDemoArchDamOverhangTin() {
  const segU = 36;
  const segV = 24;
  const positions = [];
  const indices = [];

  // Curved concrete arch-dam face with overhanging crest lip (Z-up ENU metres, ~400m wide x 180m tall)
  for (let j = 0; j <= segV; j++) {
    const v = j / segV; // 0 = base, 1 = crest
    const z = v * 180;
    // Overhanging cantilever arch profile: curves outward toward downstream (-Y) at the crest!
    const overhangY = -36 * Math.pow(v, 1.8) + 12 * Math.sin(v * Math.PI);
    for (let i = 0; i <= segU; i++) {
      const u = i / segU; // 0..1 across gorge
      const angle = (u - 0.5) * Math.PI * 0.65;
      const radius = 260 - v * 20;
      const x = Math.sin(angle) * radius;
      const y = (Math.cos(angle) - 1) * radius + overhangY;
      positions.push(x, y, z);
    }
  }
  const stride = segU + 1;
  for (let j = 0; j < segV; j++) {
    for (let i = 0; i < segU; i++) {
      const a = j * stride + i;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, b, c, b, d, c);
    }
  }

  // Add thick dam crest deck + terraced upstream abutment so the structure is a solid 3D engineering volume.
  const backBase = positions.length / 3;
  for (let j = 0; j <= segV; j++) {
    const v = j / segV;
    const z = v * 180;
    const backY = 28 + (1 - v) * 42;
    for (let i = 0; i <= segU; i++) {
      const u = i / segU;
      const angle = (u - 0.5) * Math.PI * 0.65;
      const radius = 260 - v * 20;
      const x = Math.sin(angle) * radius;
      const y = (Math.cos(angle) - 1) * radius + backY;
      positions.push(x, y, z);
    }
  }
  for (let j = 0; j < segV; j++) {
    for (let i = 0; i < segU; i++) {
      const a = backBase + j * stride + i;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  // Stitch top crest cap between front crest (j = segV) and back crest (j = segV).
  const frontTop = segV * stride;
  const backTop = backBase + segV * stride;
  for (let i = 0; i < segU; i++) {
    indices.push(frontTop + i, frontTop + i + 1, backTop + i);
    indices.push(frontTop + i + 1, backTop + i + 1, backTop + i);
  }

  return {
    name: 'arch_dam_overhang',
    positions: new Float32Array(positions),
    indices: new Uint32Array(indices),
    posStepMeters: 0.01,
    baseColorFactor: [0.76, 0.72, 0.64, 1],
    roughnessFactor: 0.82,
    doubleSided: true,
  };
}

const args = process.argv.slice(2);
const getArg = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
};

const outDir = path.resolve(getArg('--out') ?? '.tmp/.build/engineering-tin-mzn');
const objPath = getArg('--obj');
const landXmlPath = getArg('--landxml');
const nameArg = getArg('--name');
const isDemo = args.includes('--demo-dam') || (objPath === undefined && landXmlPath === undefined);

const { compileEngineeringTinToMzn, parseObjToEngineeringTin, parseLandXmlToEngineeringTin } =
  await loadCompiler();

let tinInput;
if (isDemo) {
  tinInput = createDemoArchDamOverhangTin();
} else if (landXmlPath !== undefined) {
  const xmlText = fs.readFileSync(path.resolve(landXmlPath), 'utf8');
  const parsed = parseLandXmlToEngineeringTin(
    xmlText,
    nameArg ?? path.basename(landXmlPath, path.extname(landXmlPath))
  );
  tinInput = {
    ...parsed,
    ...(nameArg === undefined ? {} : { name: nameArg }),
    baseColorFactor: [0.62, 0.58, 0.48, 1],
    roughnessFactor: 0.88,
  };
} else {
  const objText = fs.readFileSync(path.resolve(objPath), 'utf8');
  tinInput = parseObjToEngineeringTin(objText, nameArg ?? path.basename(objPath, path.extname(objPath)));
}

const compiled = compileEngineeringTinToMzn(tinInput);
fs.mkdirSync(outDir, { recursive: true });
const manifestPath = path.join(outDir, `${tinInput.name}.mzn.json`);
const rootPath = path.join(outDir, compiled.manifest.root.uri);
fs.writeFileSync(manifestPath, JSON.stringify(compiled.manifest, null, 2));
fs.writeFileSync(rootPath, compiled.rootBin);

console.log(
  JSON.stringify({
    manifestPath,
    rootPath,
    clusters: compiled.clusterCount,
    triangles: compiled.triangleCount,
    vertices: compiled.vertexCount,
    rootBytes: compiled.rootBin.byteLength,
  })
);
