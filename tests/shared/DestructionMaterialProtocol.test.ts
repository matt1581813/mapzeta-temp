import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUILTIN_DESTRUCTION_MATERIAL_IDS,
  BUILTIN_DESTRUCTION_MATERIALS,
  DestructionMaterialStore,
  GPU_DESTRUCTION_MATERIAL_FLOATS_PER_SLOT,
  GPU_DESTRUCTION_MATERIAL_MAX_SLOTS,
  buildResolvedSliceMaterialParams,
  deriveDestructionPhysics,
} from '../../src/shared/destruction/DestructionMaterialProtocol.js';
import {
  DESTRUCTION_MATERIAL_PRESETS,
  getDestructionMaterialPreset,
} from '../../src/shared/destruction/DestructionMaterialPresets.js';
import {
  readMaterialPhysicsRef,
  readModelFeatureMaterialPhysicsEntries,
  readModelMaterialPhysicsAssignment,
} from '../../src/shared/physics/MaterialPhysicsProtocol.js';
import { MaterialPhysicsRegistryHandle } from '../../src/main/physics/MaterialPhysicsRegistryHandle.js';
import type { SceneWorkerClient } from '../../src/main/bridge/SceneWorkerClient.js';

test('All 22 built-in BIM destruction materials derive finite physical metrics with strict metric-ton conversion', () => {
  assert.equal(BUILTIN_DESTRUCTION_MATERIAL_IDS.length, 22);
  for (const id of BUILTIN_DESTRUCTION_MATERIAL_IDS) {
    const snap = BUILTIN_DESTRUCTION_MATERIALS[id];
    assert.equal(snap.id, id);
    assert.equal(snap.builtin, true);
    const derived = deriveDestructionPhysics(snap, { volumeM3: 0.2, projectedAreaM2: 2.0 });
    assert.ok(Math.abs(derived.densityTons - snap.properties.density * 0.001) < 1e-9);
    assert.ok(Number.isFinite(derived.windBondFactor) && derived.windBondFactor > 0);
    assert.ok(Number.isFinite(derived.impactBreakImpulse) && derived.impactBreakImpulse >= 1.2);
    assert.ok(Number.isFinite(derived.shatterBurstScale) && derived.shatterBurstScale > 0);
    assert.ok(derived.massKg !== undefined && derived.massKg >= 50);
    assert.ok(derived.aeroDragKPerMeter !== undefined && derived.aeroDragKPerMeter >= 0.0004 && derived.aeroDragKPerMeter <= 0.032);
  }

  // Verify physical ordering across key architectural BIM materials.
  const glass = deriveDestructionPhysics(BUILTIN_DESTRUCTION_MATERIALS.glass);
  const tempered = deriveDestructionPhysics(BUILTIN_DESTRUCTION_MATERIALS.temperedGlass);
  const laminated = deriveDestructionPhysics(BUILTIN_DESTRUCTION_MATERIALS.laminatedGlass);
  const concrete = deriveDestructionPhysics(BUILTIN_DESTRUCTION_MATERIALS.concrete);
  const rebarConcrete = deriveDestructionPhysics(BUILTIN_DESTRUCTION_MATERIALS.reinforcedConcrete);
  const stainless = deriveDestructionPhysics(BUILTIN_DESTRUCTION_MATERIALS.stainlessSteel);
  const aluminum = deriveDestructionPhysics(BUILTIN_DESTRUCTION_MATERIALS.aluminum);
  const gypsum = deriveDestructionPhysics(BUILTIN_DESTRUCTION_MATERIALS.gypsum);

  assert.equal(glass.windBondFactor, 1.0);
  assert.ok(tempered.windBondFactor > glass.windBondFactor && laminated.windBondFactor > tempered.windBondFactor);
  assert.ok(tempered.shatterBurstScale > glass.shatterBurstScale && laminated.shatterBurstScale < glass.shatterBurstScale);
  assert.equal(laminated.allowSecondaryFracture, false);
  assert.equal(glass.allowSecondaryFracture, true);
  assert.ok(rebarConcrete.impactBreakImpulse > concrete.impactBreakImpulse * 2);
  assert.ok(stainless.impactBreakImpulse > aluminum.impactBreakImpulse * 3);
  assert.ok(gypsum.impactBreakImpulse < concrete.impactBreakImpulse);
  assert.equal(glass.loadBearing, false);
  assert.equal(rebarConcrete.loadBearing, true);

  // Verify legacy 5-material export stays strictly backward-compatible.
  assert.equal(DESTRUCTION_MATERIAL_PRESETS.glass.density, 1.4);
  assert.equal(DESTRUCTION_MATERIAL_PRESETS.metal.maxPiecesCap, 10);
  assert.equal(getDestructionMaterialPreset('stainlessSteel').defaultPattern, 'voronoiSolid');
});

test('DestructionMaterialStore enforces 7-level binding precedence, 64-bit bigint JSON export, and ABA slot protection', () => {
  const store = new DestructionMaterialStore();

  // Register custom material by composing full properties externally (no core `extends` inheritance).
  const custom = store.register({
    id: 'curtain-bulletproof',
    domain: 'rigidBody',
    label: '防弹夹胶幕墙',
    properties: {
      ...BUILTIN_DESTRUCTION_MATERIALS.laminatedGlass.properties,
      strength: 45,
      brittleness: 0.25,
    },
    overrides: { allowSecondaryFracture: false, maxPieces: 6 },
  });
  assert.equal(custom.builtin, false);
  assert.equal(custom.properties.density, 2450);
  assert.equal(custom.properties.strength, 45);
  assert.equal(custom.overrides.maxPieces, 6);
  const firstSlot = custom.slot;
  assert.ok(firstSlot >= BUILTIN_DESTRUCTION_MATERIAL_IDS.length);

  // Core rejects `extends` inheritance & incomplete properties; built-in overwrite/remove must throw.
  assert.throws(
    () =>
      store.register({
        id: 'bad-extends',
        extends: 'glass',
        properties: BUILTIN_DESTRUCTION_MATERIALS.glass.properties,
      } as never),
    TypeError
  );
  assert.throws(
    () => store.register({ id: 'curtain-bulletproof', properties: BUILTIN_DESTRUCTION_MATERIALS.glass.properties }),
    Error
  );
  assert.throws(
    () => store.register({ id: 'glass', properties: BUILTIN_DESTRUCTION_MATERIALS.glass.properties }),
    Error
  );
  assert.throws(() => store.remove('glass'), Error);

  // Test 7-level binding precedence with 64-bit BigInt featureId.
  const bigFeatureId = 9_007_199_254_740_995n;
  store.bind([
    { target: { kind: 'materialClass', materialClass: 'translucent' }, materialId: 'temperedGlass' },
    { target: { kind: 'materialClass', materialClass: 'translucent', modelId: 2 }, materialId: 'laminatedGlass' },
    { target: { kind: 'model', modelId: 2 }, materialId: 'aluminum' },
    { target: { kind: 'component', modelId: 2, component: 3 }, materialId: 'stone' },
    { target: { kind: 'feature', modelId: 2, featureId: bigFeatureId }, materialId: 'curtain-bulletproof' },
  ]);

  // Explicit overrides everything
  assert.equal(
    store.resolve({ explicitMaterial: 'brick', modelId: 2, component: 3, featureId: bigFeatureId, translucent: true })
      ?.id,
    'brick'
  );
  // Strict 6-level opt-in chain: feature > component > model > model+class > global+class > undefined (opt-out)
  assert.equal(
    store.resolve({ modelId: 2, component: 3, featureId: bigFeatureId, translucent: true })?.id,
    'curtain-bulletproof'
  );
  assert.equal(store.resolve({ modelId: 2, component: 3, featureId: 1, translucent: true })?.id, 'stone');
  assert.equal(store.resolve({ modelId: 2, component: 9, translucent: true })?.id, 'aluminum');
  assert.equal(store.resolve({ modelId: 1, translucent: true })?.id, 'temperedGlass');
  // Unassigned opaque geometry returns undefined (does not participate in physical interaction).
  assert.equal(store.resolve({ modelId: 1, translucent: false }), undefined);
  assert.equal(store.hasModelPhysics(1, 'opaque'), false);
  assert.equal(store.hasModelPhysics(1, 'glass'), true);
  assert.equal(store.hasModelPhysics(2, 'all'), true);

  // Export -> JSON.stringify -> JSON.parse -> importProfile round-trip preserves 64-bit BigInt featureId.
  const exported = store.exportProfile();
  const jsonText = JSON.stringify(exported);
  const parsed = JSON.parse(jsonText);
  const restored = new DestructionMaterialStore();
  restored.importProfile(parsed);
  assert.equal(
    restored.resolve({ modelId: 2, component: 3, featureId: bigFeatureId, translucent: true })?.id,
    'curtain-bulletproof'
  );

  // ABA slot protection: removing custom material holds its GPU slot until reclaimRetiredSlots().
  assert.equal(store.remove('curtain-bulletproof', true), true);
  assert.equal(store.has('curtain-bulletproof'), false);
  const custom2 = store.register({
    id: 'custom-foam',
    properties: BUILTIN_DESTRUCTION_MATERIALS.insulation.properties,
  });
  assert.notEqual(custom2.slot, firstSlot);
  store.reclaimRetiredSlots();
  const custom3 = store.register({
    id: 'custom-ceramic',
    properties: BUILTIN_DESTRUCTION_MATERIALS.ceramicTile.properties,
  });
  assert.equal(custom3.slot, firstSlot);

  // GPU MaterialTable packing produces finite 256 x 8 float array.
  const table = store.packGpuTable();
  assert.equal(table.length, GPU_DESTRUCTION_MATERIAL_MAX_SLOTS * GPU_DESTRUCTION_MATERIAL_FLOATS_PER_SLOT);
  assert.ok(table.every((v) => Number.isFinite(v)));

  // Inline slice material snapshot carries parentMassTons cleanly.
  const sliceParams = buildResolvedSliceMaterialParams(BUILTIN_DESTRUCTION_MATERIALS.temperedGlass, 0.42);
  assert.equal(sliceParams.parentMassTons, 0.42);
  assert.equal(sliceParams.densityTons, 2.5);
});

test('MaterialPhysicsRegistryHandle supports pluggable registerDomain (fluid), domain handles, multi-domain model isolation, and no extends', async () => {
  const syncedPayloads: unknown[] = [];
  const fakeBridge = {
    requireLive(): void {},
    async request(cmd: unknown): Promise<unknown> {
      syncedPayloads.push(cmd);
      return {};
    },
  } as unknown as SceneWorkerClient;

  const registry = new MaterialPhysicsRegistryHandle(fakeBridge);
  assert.deepEqual(registry.getSupportedDomains(), ['rigidBody']);
  assert.equal(registry.list({ domain: 'rigidBody' }).length, 22);
  assert.equal(registry.list({ domain: 'fluid' }).length, 0);
  assert.equal(registry.get('glass')?.domain, 'rigidBody');

  // Unregistered domain & core `extends` must both be rejected cleanly.
  await assert.rejects(
    () =>
      registry.register({
        id: 'water',
        domain: 'fluid',
        properties: { density: 1000, viscosity: 0.001 },
      }),
    RangeError
  );
  await assert.rejects(
    () =>
      registry.register({
        id: 'missing-domain',
        properties: BUILTIN_DESTRUCTION_MATERIALS.glass.properties,
      } as never),
    TypeError
  );
  assert.throws(
    () => readMaterialPhysicsRef({ domain: 'rigidBody', extends: 'glass' } as never),
    TypeError
  );
  assert.throws(
    () => readModelMaterialPhysicsAssignment({ translucent: 'glass', density: 2500 }),
    TypeError
  );

  // Recommended flow: register via domain handle (`domain('rigidBody')`).
  const rigidDomain = registry.domain('rigidBody');
  const custom = await rigidDomain.register({
    id: 'doubleLowE',
    label: '双层 Low-E',
    properties: {
      ...BUILTIN_DESTRUCTION_MATERIALS.laminatedGlass.properties,
      strength: 18.0,
      brittleness: 0.55,
    },
  });
  assert.equal(custom.domain, 'rigidBody');
  assert.equal(rigidDomain.list().length, 23);

  // External module registers a brand-new 'fluid' physical domain with its own validator, presets, and onSync sink.
  interface FluidProps extends Record<string, unknown> {
    readonly density: number;
    readonly viscosity: number;
    readonly surfaceTension: number;
  }
  const fluidSyncLog: { revision: number; matCount: number; bindCount: number }[] = [];
  const fluidDomain = await registry.registerDomain<FluidProps>({
    domain: 'fluid',
    label: 'Fluid Dynamics',
    validateProperties(raw) {
      const r = raw as Record<string, unknown>;
      if (
        typeof r?.density !== 'number' ||
        typeof r?.viscosity !== 'number' ||
        typeof r?.surfaceTension !== 'number'
      ) {
        throw new TypeError('Fluid properties require numeric density, viscosity, surfaceTension.');
      }
      return Object.freeze({
        density: r.density,
        viscosity: r.viscosity,
        surfaceTension: r.surfaceTension,
      });
    },
    presets: [
      {
        id: 'water',
        label: '淡水 (Water)',
        properties: { density: 1000, viscosity: 0.001, surfaceTension: 0.072 },
      },
    ],
    onSync(state) {
      fluidSyncLog.push({
        revision: state.revision,
        matCount: state.materials.length,
        bindCount: state.bindings.length,
      });
    },
  });

  assert.deepEqual(registry.getSupportedDomains(), ['rigidBody', 'fluid']);
  assert.equal(fluidDomain.list().length, 1);
  assert.equal(fluidDomain.get('water')?.properties.density, 1000);
  const oil = await fluidDomain.register({
    id: 'crudeOil',
    label: '原油 (Crude Oil)',
    properties: { density: 870, viscosity: 0.04, surfaceTension: 0.03 },
  });
  assert.equal(oil.domain, 'fluid');
  assert.equal(registry.list().length, 25); // 23 rigidBody + 2 fluid

  // Unassigned model has no physical material -> opt-out (returns undefined).
  assert.equal(registry.resolveLocal({ modelId: 99, translucent: true }), undefined);
  assert.equal(registry.hasModelPhysics(99, 'all'), false);
  assert.equal(registry.getClassDefault('translucent'), undefined);

  // Model 1: assign rigidBody split AND fluid domain simultaneously -> completely isolated, zero overwrite!
  await registry.setModelMaterialPhysics(1, {
    default: 'concrete',
    translucent: 'doubleLowE',
  });
  await registry.setModelMaterialPhysics(1, 'water');
  assert.equal(registry.resolveLocal({ modelId: 1, translucent: true })?.id, 'doubleLowE');
  assert.equal(registry.resolveLocal({ modelId: 1, translucent: false })?.id, 'concrete');
  assert.equal(registry.getModelMaterialPhysics(1, 'fluid').defaultMaterial?.id, 'water');
  assert.deepEqual(registry.getModelMaterialPhysics(1).domains, ['rigidBody', 'fluid']);

  // Model 2: inline rigidBody & inline fluid allocate private slots and reuse them on repeat updates.
  const glassBase = BUILTIN_DESTRUCTION_MATERIALS.glass.properties;
  await registry.setModelMaterialPhysics(2, {
    domain: 'rigidBody',
    properties: { ...glassBase, strength: 12.0 },
  });
  const inlineSnap1 = registry.getModelMaterialPhysics(2, 'rigidBody').defaultMaterial;
  assert.ok(inlineSnap1 !== undefined);
  assert.equal(inlineSnap1.properties.strength, 12.0);
  assert.equal(rigidDomain.list().length, 23); // private inline excluded from shared catalog
  await registry.setModelMaterialPhysics(2, {
    domain: 'rigidBody',
    properties: { ...glassBase, strength: 22.0 },
  });
  const inlineSnap2 = registry.getModelMaterialPhysics(2, 'rigidBody').defaultMaterial;
  assert.ok(inlineSnap2 !== undefined);
  assert.equal(inlineSnap2.slot, inlineSnap1.slot); // zero slot leak on repeated inline update
  assert.equal(inlineSnap2.properties.strength, 22.0);

  // Feature-level batch assignment & null clearing (64-bit BigInt featureId + component).
  const brickBase = BUILTIN_DESTRUCTION_MATERIALS.brick.properties;
  const parsedEntries = readModelFeatureMaterialPhysicsEntries([
    { component: 7, materialPhysics: 'aluminum' },
    {
      featureId: 9007199254740995n,
      materialPhysics: { domain: 'rigidBody', properties: { ...brickBase, density: 1900 } },
    },
  ]);
  assert.equal(parsedEntries.length, 2);
  await registry.setModelFeatureMaterialPhysics(1, [
    { component: 7, materialPhysics: 'aluminum' },
    {
      featureId: 9007199254740995n,
      materialPhysics: { domain: 'rigidBody', properties: { ...brickBase, density: 1900 } },
    },
  ]);
  assert.equal(registry.resolveLocal({ modelId: 1, component: 7, translucent: false })?.id, 'aluminum');
  assert.equal(
    registry.resolveLocal({ modelId: 1, component: 7, featureId: 9007199254740995n, translucent: false })?.properties
      .density,
    1900
  );
  assert.equal(registry.getModelMaterialPhysics(1, 'rigidBody').featureRuleCount, 2);

  // Clear only 'fluid' domain on model 1 -> 'rigidBody' remains intact!
  await registry.clearModelMaterialPhysics(1, 'fluid');
  assert.equal(registry.getModelMaterialPhysics(1, 'fluid').defaultMaterial, undefined);
  assert.equal(registry.resolveLocal({ modelId: 1, translucent: true })?.id, 'doubleLowE');

  // Clear one feature rule with null
  await registry.setModelFeatureMaterialPhysics(1, [{ component: 7, materialPhysics: null }]);
  assert.equal(registry.resolveLocal({ modelId: 1, component: 7, translucent: false })?.id, 'concrete');

  // Scene class defaults work per domain and return to opt-out (`undefined`) when cleared.
  await rigidDomain.setClassDefault('translucent', 'temperedGlass');
  assert.equal(rigidDomain.getClassDefault('translucent'), 'temperedGlass');
  assert.equal(registry.resolveLocal({ modelId: 99, translucent: true })?.id, 'temperedGlass');
  await rigidDomain.setClassDefault('translucent', null);
  assert.equal(rigidDomain.getClassDefault('translucent'), undefined);
  assert.equal(registry.resolveLocal({ modelId: 99, translucent: true }), undefined);

  // Destroying model 2 automatically clears its bindings & inline slot.
  registry.onModelDestroyed(2);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(registry.getModelMaterialPhysics(2).defaultMaterial, undefined);
  assert.equal(registry.hasModelPhysics(2, 'all'), false);

  // Unregistering external 'fluid' domain cleans all its materials & fires final sync.
  assert.equal(await registry.unregisterDomain('fluid'), true);
  assert.equal(registry.hasDomain('fluid'), false);
  assert.equal(registry.has('water'), false);
  assert.ok(fluidSyncLog.length >= 4);
  assert.ok(syncedPayloads.length >= 7);
});
