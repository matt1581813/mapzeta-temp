import assert from 'node:assert/strict';

/** Check the real tile-composite binding graph across a color adoption.
 * @param {object} before Cold probe snapshot with commands, canonical inputs and selected composite resources.
 * @param {object} after Corresponding snapshot after actual adoption, including native material identities.
 * @param {'gamma'|'linear'} kind Required producer color interpretation, independent from the shared display pipeline.
 * @returns {void} Assertions retain geometry/source ownership and require a complete correctly bound replacement texture.
 * @throws {Error} Wrong source order, stale/incomplete composite, geometry replacement or incorrect native binding.
 * Modification: Codex,2026-11-08; replace obsolete packet/pipeline identity assumptions with actual producer-to-draw identity.
 */
export function assertImageryColorTransition(before,after,kind){
  assert.equal(after.commands.length,before.commands.length);
  const ordinaryBefore=before.commands.filter(command=>command.kind!=='imagery'),ordinaryAfter=after.commands.filter(command=>command.kind!=='imagery');
  assert.equal(ordinaryAfter.length,ordinaryBefore.length);
  for(let i=0;i<ordinaryBefore.length;i++)for(const field of ['kind','id','positions','indices','uniform','material','nativeMaterial'])assert.equal(ordinaryAfter[i][field],ordinaryBefore[i][field],field);
  assert.ok(before.composites.length>0);assert.equal(after.composites.length,before.composites.length);
  for(const tile of before.composites){
    const next=after.composites.find(value=>value.tile===tile.tile);assert.ok(next);assert.deepEqual(next.inputs,tile.inputs);assert.equal(next.inputs.length,20);
    const composite=next.selected,previous=tile.selected;assert.ok(previous&&composite);assert.equal(composite.kind,kind);assert.equal(composite.format,'rgba16float');assert.equal(composite.closed,false);assert.equal(composite.dirty,false);assert.equal(composite.pending,false);
    assert.notEqual(composite.texture,previous.texture);assert.equal(composite.inputs.length,20);for(const input of composite.inputs)assert.equal(input.format,kind==='linear'?'rgba8unorm-srgb':'rgba8unorm');
    const command=after.commands.find(value=>value.id===composite.command),old=before.commands.find(value=>value.id===previous.command);assert.ok(command&&old);assert.equal(command.nativeMaterial,composite.material);
    for(const field of ['positions','indices','uniform'])assert.equal(command[field],old[field],field);assert.notEqual(command.nativeMaterial,old.nativeMaterial);
  }
  for(const command of after.commands)assert.equal(command.native.format,'rgba16float');
  for(const source of before.sources)assert.deepEqual(after.sources.find(value=>value.id===source.id),source);
  assert.ok(after.pool.allocatedBytes<=1024*1024*1024);assert.equal(after.pool.reservationFailures,before.pool.reservationFailures);assert.equal(after.pool.duplicateLayers,0);
}

/** Check resource restoration after excluding only the explicitly observed bounded idle composite cache.
 * @param {object} before Probe snapshot with native resources and idleComposites parent/view counts.
 * @param {object} after Corresponding settled snapshot after color retirement or cancellation.
 * @returns {void} Exact noncached counts match; cached storage remains within its real 32 MiB budget.
 * @throws {Error} Leaked noncached resources or excessive idle retention; final destruction still requires literal zero.
 */
export function assertSameUncachedResources(before,after){
  for(const state of [before,after])assert.ok(state.idleComposites.bytes<=32*1024*1024);
  assert.equal(after.resources.buffers,before.resources.buffers);
  for(const name of ['textures','registry'])assert.equal(after.resources[name]-after.idleComposites[name],before.resources[name]-before.idleComposites[name],name+' excluding exact idle target ownership');
}
