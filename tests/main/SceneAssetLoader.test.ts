import assert from 'node:assert/strict';
import test from 'node:test';
import { SceneHandle } from '../../src/main/SceneHandle.js';
import type { SceneWorkerClient } from '../../src/main/bridge/SceneWorkerClient.js';
import type { MainFrameClock } from '../../src/main/tasks/FrameTaskBinding.js';
import {
  readSceneCommand,
  SCENE_PROTOCOL_VERSION,
  type SceneCommand,
} from '../../src/shared/protocol/SceneProtocol.js';

test('scene loaders preserve one model identity space and send their own group with each create', async () => {
  type Create = Extract<SceneCommand, { type: 'createModel' }>;
  const created: Create[] = [];
  const bridge = Object.assign(new EventTarget(), {
    snapshot: {},
    requireLive() {},
    async requestModel(command: Create) {
      readSceneCommand({ ...command, version: SCENE_PROTOCOL_VERSION, requestId: 1 });
      created.push(command);
      return { ...command.configuration, id: command.id, status: 'loading', revision: 1 };
    },
  });
  const scene = new SceneHandle(bridge as unknown as SceneWorkerClient, {} as MainFrameClock);
  const custom = scene.createAssetLoader({ readSlots: 2 });
  const options = { type: 'nanite' as const, url: 'https://example.org/a.json' };
  const handles = await Promise.all([
    scene.models.add(options),
    scene.defaultLoader.add(options),
    custom.add(options),
    custom.add(options),
    scene.createAssetLoader().add(options),
  ]);
  assert.equal(new Set(handles.map((handle) => handle.id)).size, 5);
  assert.deepEqual(
    created.map((command) => command.group?.id ?? 0),
    [0, 0, 1, 1, 2]
  );
  assert.equal(created[2]!.group!.readSlots, 2);
  assert.throws(() => scene.createAssetLoader({ readSlots: 0 }), /readSlots/);
  await assert.rejects(custom.add({ type: '3dtiles', url: '/tileset.json' }), /currently accepts/);
  await assert.rejects(custom.add({ type: 'gltf', url: '/entrance.glb' }), /currently accepts/);
  assert.equal(created.length, 5);
  scene.destroy();
});
