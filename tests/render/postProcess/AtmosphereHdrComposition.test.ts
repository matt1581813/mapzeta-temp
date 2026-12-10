import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { withAtmosphereViewGeometry } from '../../../src/render/features/environment/atmosphere/AtmosphereShaderSource.js';

for (const horizon of [false, true]) {
  /** Original atmospheric HDR separation: physical composition excludes white balance/tone/output transfer. */
  it('separates atmospheric white balance and display for horizon=' + horizon, () => {
    const suffix = horizon ? 'Horizon' : '';
    const root = 'src/render/features/postProcess/hdr/shaders/';
    const assemble = (name: string) =>
      withAtmosphereViewGeometry(readFileSync(root + name + suffix + '.wgsl', 'utf8'));
    const legacy = assemble('atmosphereComposite');
    assert.ok(legacy.includes('combined*=atmosphere.colorBalance'));
    for (const name of ['atmosphereHdrComposite', 'atmosphereHdrUnormComposite']) {
      const code = assemble(name);
      assert.ok(code.includes('return vec4f(combined,alpha)'));
      assert.equal(code.includes('combined*=atmosphere.colorBalance'), false);
      assert.equal(code.includes('fn atm_displayColor'), false);
      assert.equal(code.includes('fn atm_srgb'), false);
      assert.notEqual(code, legacy);
      assert.equal(code.includes('horizonTexture'), horizon);
    }
  });
}
