import type { ImageryLayerCollection } from '../../../src/render/features/imagery/ImageryLayerCollection.js';
import type { ImagerySurfaceDraw } from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import type { ImageryCompositeTargets } from '../../../src/render/globe/imagery/ImageryCompositeTargets.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { GpuResourceRegistry } from '../../../src/render/gpu/GpuResourceRegistry.js';

/** Observe the actual selected composite and its producer-owned inputs at a cold test boundary.
 * @param collection Real Scene imagery owner; absent before globe initialization.
 * @param id The probe's shared native identity registry, also used for draw commands.
 * @returns Published tile identities, ordered source inputs and selected native texture/binding facts.
 * @throws Actual access failure; no copied selection algorithm or synthetic resources are used.
 */
export function inspectImageryComposites(
  collection: ImageryLayerCollection | undefined,
  id: (value: object) => number
) {
  const program = (collection as unknown as { _program: ImagerySurfaceDraw | undefined } | undefined)
    ?._program;
  if (program === undefined) {
    return [];
  }
  const states = (program as unknown as { _states: ImagerySurfaceDraw['_states'] })._states;
  const result = [];
  for (const state of states.values()) {
    if (state.published) {
      const selected = [...state.composites.values()].find(
        (composite) => composite.command !== undefined && state.commands.includes(composite.command)
      );
      result.push({
        tile: id(state.receipt),
        inputs: state.inputs.map((input) => ({ source: id(input.source), layer: input.layerId })),
        selected:
          selected === undefined
            ? undefined
            : {
                kind: selected.kind,
                texture: id(selected.target.texture),
                format: selected.target.format,
                material: id(selected.target.binding.bindGroup!),
                command: id(selected.command!),
                closed: selected.closed,
                dirty: selected.dirty,
                pending: selected.pending !== undefined,
                inputs: selected.batches.flatMap((batch) =>
                  batch.sources.map((source) => ({ source: id(source), format: source.format }))
                ),
              },
      });
    }
  }
  return result;
}

/** Count only actual idle composite targets, whose bounded retention is intentional rather than a leaked color reader.
 * @param collection Real imagery owner.
 * @param backend Real parent/view registry, including all live native subresource views.
 * @returns Exact cached texture/view counts and bytes for resource-delta assertions.
 * @throws Actual missing parent ownership; a retired texture in the idle cache is a test failure.
 */
export function inspectImageryIdleTargets(
  collection: ImageryLayerCollection | undefined,
  backend: WebGPUBackend
) {
  const program = (collection as unknown as { _program: ImagerySurfaceDraw | undefined } | undefined)
    ?._program;
  let textures = 0;
  let registry = 0;
  let bytes = 0;
  if (program !== undefined) {
    const pool = (program as unknown as { _compositeTargets: ImageryCompositeTargets })._compositeTargets;
    const free = (pool as unknown as { _free: ImageryCompositeTargets['_free'] })._free;
    const parents = (backend.resources as unknown as { _textures: GpuResourceRegistry['_textures'] })
      ._textures;
    for (const list of free.values()) {
      for (const target of list) {
        textures++;
        bytes += target.bytes;
        registry += parents.get(target.texture)!.size;
      }
    }
  }
  return { textures, registry, bytes };
}
