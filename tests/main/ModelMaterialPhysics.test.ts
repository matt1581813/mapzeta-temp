import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelCollectionHandle } from '../../src/main/ModelCollectionHandle.js';
import { MaterialPhysicsRegistryHandle } from '../../src/main/physics/MaterialPhysicsRegistryHandle.js';
import { DestructionWorldHandle } from '../../src/main/destruction/DestructionWorldHandle.js';
import type { ResourceCacheHandle } from '../../src/main/ResourceCacheHandle.js';
import type { SceneWorkerClient } from '../../src/main/bridge/SceneWorkerClient.js';
import { BUILTIN_DESTRUCTION_MATERIALS } from '../../src/shared/destruction/DestructionMaterialProtocol.js';
import type { ModelSnapshot } from '../../src/shared/protocol/ModelProtocol.js';

function createMockSceneBridge() {
  const commands: { type: string; [key: string]: unknown }[] = [];
  const listeners = new Map<string, Set<EventListener>>();

  const bridge = {
    requireLive(): void {},
    addEventListener(type: string, fn: EventListener): void {
      let set = listeners.get(type);
      if (set === undefined) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener): void {
      listeners.get(type)?.delete(fn);
    },
    async requestModel(cmd: { type: string; id: number; configuration?: Record<string, unknown> }): Promise<ModelSnapshot> {
      commands.push(cmd);
      return {
        id: cmd.id,
        status: cmd.type === 'removeModel' ? 'destroyed' : 'ready',
        revision: 1,
        modelMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        scale: 1,
        show: true,
        heightReference: 0,
      };
    },
    async request(cmd: { type: string; [key: string]: unknown }): Promise<Record<string, unknown>> {
      commands.push(cmd);
      return {};
    },
  } as unknown as SceneWorkerClient;

  const cache = {
    policyId(): string {
      return 'default';
    },
  } as unknown as ResourceCacheHandle;

  return { bridge, cache, commands };
}

test('ModelCollectionHandle & ModelHandle enforce atomic materialPhysics admission, scheme-B APIs, and destroy cleanup', async () => {
  const { bridge, cache, commands } = createMockSceneBridge();
  const materialPhysics = new MaterialPhysicsRegistryHandle(bridge);
  const models = new ModelCollectionHandle(bridge, cache, materialPhysics);

  // Invalid / unregistered materialPhysics must fail BEFORE issuing createModel (zero orphan models).
  await assert.rejects(
    () =>
      models.add({
        url: 'https://example.invalid/bad.glb',
        materialPhysics: 'nonexistentMaterial',
      }),
    RangeError
  );
  assert.equal(commands.filter((c) => c.type === 'createModel').length, 0);
  assert.equal(models.list().length, 0);

  // Valid model with split glass + reinforcedConcrete materialPhysics binds cleanly on creation.
  const tower = await models.add({
    url: 'https://example.invalid/tower.glb',
    materialPhysics: {
      translucent: 'glass',
      opaque: 'reinforcedConcrete',
    },
  });
  // Model without materialPhysics opts out of physics completely.
  const decor = await models.add({
    url: 'https://example.invalid/decor.glb',
  });

  assert.equal(models.list().length, 2);
  assert.equal(tower.getMaterialPhysics().translucentMaterial?.id, 'glass');
  assert.equal(tower.getMaterialPhysics().opaqueMaterial?.id, 'reinforcedConcrete');
  assert.equal(decor.getMaterialPhysics().defaultMaterial, undefined);
  assert.deepEqual(decor.getMaterialPhysics().domains, []);

  // Component/feature batch override & selective clearing directly on ModelHandle.
  await tower.setFeatureMaterialPhysics([
    { component: 4, materialPhysics: 'aluminum' },
    {
      featureId: 123456789012345678n,
      materialPhysics: {
        domain: 'rigidBody',
        properties: { ...BUILTIN_DESTRUCTION_MATERIALS.brick.properties, density: 1920 },
      },
    },
  ]);
  assert.equal(tower.getMaterialPhysics().featureRuleCount, 2);
  assert.equal(materialPhysics.resolveLocal({ modelId: tower.id, component: 4, translucent: false })?.id, 'aluminum');

  // Destroying tower automatically cleans its bindings and inline slots.
  await tower.destroy();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(materialPhysics.hasModelPhysics(tower.id, 'all'), false);
  assert.equal(models.list().length, 1);

  models.destroy();
  materialPhysics.destroy();
});

test('DestructionWorldHandle.startMassDestruction enforces Opt-in model gating and auto-destroys when materials are cleared', async () => {
  const { bridge, cache, commands } = createMockSceneBridge();
  const materialPhysics = new MaterialPhysicsRegistryHandle(bridge);
  const models = new ModelCollectionHandle(bridge, cache, materialPhysics);
  const destruction = new DestructionWorldHandle(bridge, models, materialPhysics);

  const modelA = await models.add({ url: 'https://example.invalid/a.glb' });
  const modelB = await models.add({ url: 'https://example.invalid/b.glb' });

  // 1. Neither model has physical material -> startMassDestruction returns inactive session & creates 0 GPU programs.
  const inactiveSession = await destruction.startMassDestruction({
    effect: 'tornado',
    granularity: 'feature',
    target: { materialFilter: 'glass' },
  });
  assert.equal(inactiveSession.active, false);
  assert.equal(inactiveSession.windEnabled, false);
  assert.equal(commands.filter((c) => c.type === 'createModelFeatureTransformProgram').length, 0);

  // 2. Assign glass physical material ONLY to modelA -> GPU program scopes exclusively to modelIds: [modelA.id]!
  await modelA.setMaterialPhysics({ translucent: 'temperedGlass', opaque: 'concrete' });
  const activeSession = await destruction.startMassDestruction({
    effect: 'tornado',
    granularity: 'feature',
    target: { materialFilter: 'glass' },
  });
  assert.equal(activeSession.active, true);
  const createCmds = commands.filter((c) => c.type === 'createModelFeatureTransformProgram');
  assert.equal(createCmds.length, 1);
  const createdOpts = createCmds[0]!.options as { modelIds?: readonly number[] };
  assert.deepEqual(createdOpts.modelIds, [modelA.id]);
  assert.equal(materialPhysics.hasModelPhysics(modelB.id, 'all'), false);

  // 3. Clearing modelA's materialPhysics while session is running auto-destroys the GPU program cleanly.
  await modelA.clearMaterialPhysics();
  assert.equal(activeSession.active, false);
  assert.ok(commands.some((c) => c.type === 'destroyModelFeatureTransformProgram'));

  destruction.destroy();
  materialPhysics.destroy();
  models.destroy();
});
