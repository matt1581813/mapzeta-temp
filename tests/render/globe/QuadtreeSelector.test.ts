import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readFileSync } from 'node:fs';
import { Cartographic } from '@cesium/core';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import {
  QuadtreeTile,
  TileLoadState,
  TileSelection,
} from '../../../src/render/features/globe/QuadtreeTile.js';
import { QuadtreeSelector } from '../../../src/render/features/globe/QuadtreeSelector.js';
import type {
  SelectionFrame,
  SelectionProvider,
} from '../../../src/render/features/globe/QuadtreeSelector.js';

/** External provider seam: availability and published-content readiness are controlled; traversal is always the product implementation. */
class Content {
  replacementReady = true;
  constructor(public drawable = true) {}
  freeResources(): void {
    this.drawable = false;
  }
}
/**
 * @returns Actual production tree with a controlled provider and stable prepared frame.
 */
function fixture(depth = 1, limit = 20, composed = false) {
  const hidden = new Set<QuadtreeTile<Content>>();
  const marked: QuadtreeTile<Content>[] = [];
  const provider: SelectionProvider<Content> = {
    tilingScheme: new GeographicTilingScheme(),
    computeVisibility(tile) {
      tile.distance = 1;
      return !hidden.has(tile);
    },
    computeScreenSpaceError(tile) {
      return tile.level < depth ? 100 : 0;
    },
    canRefine(tile) {
      return tile.level < depth && tile.data !== undefined;
    },
    hasDrawableContent(tile) {
      return tile.data?.drawable === true;
    },
    canRenderWithoutLosingDetail(tile) {
      return tile.renderable && (!composed || tile.data?.replacementReady === true);
    },
    computeLoadPriority(tile) {
      return tile.x;
    },
    markVisited(tile) {
      marked.push(tile);
    },
    ...(composed
      ? {
          /** Controlled external content publication, independent of terrain completion. */ hasReadyReplacementContent(
            tile: QuadtreeTile<Content>
          ) {
            return tile.data?.replacementReady === true;
          },
        }
      : {}),
  };
  const tree = new QuadtreeSelector(provider, { loadingDescendantLimit: limit });
  const frame: SelectionFrame = {
    frameNumber: 0,
    cameraPositionCartographic: new Cartographic(-Math.PI / 2, 0),
  };
  return { tree, frame, hidden, marked, provider };
}
/** Complete real external content state, without reconstructing a selection result. */
function ready(tile: QuadtreeTile<Content>): void {
  tile.data = new Content();
  tile.renderable = true;
  tile.state = TileLoadState.DONE;
}
/** Advance the native-style frame ordinal, then execute actual product selection. */
function step(f: ReturnType<typeof fixture>): void {
  f.frame.frameNumber++;
  f.tree.select(f.frame);
}

it('keeps roots out of rendering until they are renderable and queues both at high priority', () => {
  const f = fixture();
  step(f);
  assert.equal(f.tree.rendered.length, 0);
  assert.deepEqual(f.tree.high, f.tree.roots);
  for (const root of f.tree.roots) {
    ready(root);
  }
  step(f);
  assert.deepEqual(new Set(f.tree.rendered), new Set(f.tree.roots));
});
it('hands a ready ancestor to its complete child set without overlapping coverage', () => {
  const f = fixture();
  for (const root of f.tree.roots) {
    ready(root);
  }
  step(f);
  const root = f.tree.roots[0]!;
  for (const child of root.children) {
    ready(child);
  }
  step(f);
  assert.ok(!f.tree.rendered.includes(root));
  for (const child of root.children) {
    assert.ok(f.tree.rendered.includes(child));
  }
});
it('keeps completed terrain DONE while missing composed imagery bindings retain ancestor coverage', () => {
  const f = fixture(1, 20, true);
  for (const root of f.tree.roots) {
    ready(root);
    for (const child of root.children) {
      ready(child);
      child.data!.replacementReady = false;
    }
  }
  step(f);
  for (const root of f.tree.roots) {
    assert.ok(f.tree.rendered.includes(root));
    for (const child of root.children) {
      assert.equal(child.state, TileLoadState.DONE);
      assert.ok(f.tree.preparationCoverage.includes(child));
      assert.ok(!f.tree.high.includes(child));
      assert.ok(!f.tree.medium.includes(child));
    }
  }
});
it('promotes pre-demanded children only after their actual composed publication, without reloading terrain', () => {
  const f = fixture(1, 20, true);
  for (const root of f.tree.roots) {
    ready(root);
    for (const child of root.children) {
      ready(child);
      child.data!.replacementReady = false;
    }
  }
  step(f);
  for (const root of f.tree.roots) {
    for (const child of root.children) {
      child.data!.replacementReady = true;
    }
  }
  step(f);
  for (const root of f.tree.roots) {
    assert.ok(!f.tree.rendered.includes(root));
    for (const child of root.children) {
      assert.ok(f.tree.rendered.includes(child));
      assert.equal(child.state, TileLoadState.DONE);
    }
  }
});
it('keeps drawn descendants and explicitly demands the coarser imagery on zoom-out, then converges without reloading terrain', () => {
  const f = fixture(2, 20, true);
  for (const root of f.tree.roots) {
    ready(root);
    for (const child of root.children) {
      ready(child);
      for (const grandchild of child.children) {
        ready(grandchild);
      }
    }
  }
  step(f);
  const coarse = f.tree.roots[0]!.southwestChild;
  coarse.data!.replacementReady = false;
  f.provider.computeScreenSpaceError = (tile) => (tile.level === 0 ? 100 : 0);
  step(f);
  assert.ok(!f.tree.rendered.includes(coarse));
  for (const child of coarse.children) {
    assert.ok(f.tree.rendered.includes(child));
  }
  assert.ok(!f.tree.preparationCoverage.includes(coarse));
  assert.ok(f.tree.contentRequired.includes(coarse));
  assert.equal(coarse.state, TileLoadState.DONE);
  coarse.data!.replacementReady = true;
  step(f);
  assert.ok(f.tree.rendered.includes(coarse));
  assert.ok(!f.tree.contentRequired.includes(coarse));
});
it('retains an ancestor for an unpublished newly visible fill, then promotes all children together', () => {
  const f = fixture();
  for (const root of f.tree.roots) {
    ready(root);
    for (const child of root.children) {
      ready(child);
    }
  }
  step(f);
  const root = f.tree.roots[0]!;
  const target = root.southwestChild;
  target.renderable = false;
  target.data!.drawable = false;
  target.state = TileLoadState.LOADING;
  target.lastSelection = TileSelection.CULLED;
  step(f);
  assert.ok(f.tree.rendered.includes(root));
  for (const child of root.children) {
    assert.ok(!f.tree.rendered.includes(child));
  }
  assert.ok(f.tree.medium.includes(target));
  assert.equal(target.state, TileLoadState.LOADING);
  ready(target);
  step(f);
  assert.ok(!f.tree.rendered.includes(root));
  for (const child of root.children) {
    assert.ok(f.tree.rendered.includes(child));
  }
});
it('keeps a coherent preparation cover while the actual draw list retains an ancestor', () => {
  const f = fixture();
  for (const root of f.tree.roots) {
    ready(root);
    for (const child of root.children) {
      ready(child);
    }
  }
  step(f);
  const root = f.tree.roots[0]!;
  const target = root.southwestChild;
  target.renderable = false;
  target.data!.drawable = false;
  target.state = TileLoadState.LOADING;
  step(f);
  assert.ok(f.tree.rendered.includes(root));
  assert.ok(!f.tree.preparationCoverage.includes(root));
  for (const child of root.children) {
    assert.ok(f.tree.preparationCoverage.includes(child));
  }
  const revision = f.tree.preparationRevision;
  step(f);
  assert.equal(f.tree.preparationRevision, revision);
  ready(target);
  step(f);
  assert.equal(f.tree.preparationRevision, revision);
});
it('drops obsolete preparation descendants when the original loading-descendant limit chooses one ancestor', () => {
  const f = fixture(1, 0);
  for (const root of f.tree.roots) {
    ready(root);
  }
  step(f);
  assert.deepEqual(new Set(f.tree.preparationCoverage), new Set(f.tree.roots));
  step(f);
  for (const root of f.tree.roots) {
    assert.ok(!f.tree.preparationCoverage.includes(root));
    for (const child of root.children) {
      assert.ok(f.tree.preparationCoverage.includes(child));
    }
  }
});
it('retains detailed coverage when the loading child already has a real published fill', () => {
  const f = fixture();
  for (const root of f.tree.roots) {
    ready(root);
    for (const child of root.children) {
      ready(child);
    }
  }
  step(f);
  const root = f.tree.roots[0]!;
  const target = root.southwestChild;
  target.renderable = false;
  target.state = TileLoadState.LOADING;
  target.lastSelection = TileSelection.CULLED;
  step(f);
  assert.ok(!f.tree.rendered.includes(root));
  for (const child of root.children) {
    assert.ok(f.tree.rendered.includes(child));
  }
});
it('requeues obsolete DONE GPU publication and keeps the drawable ancestor', () => {
  const f = fixture();
  for (const root of f.tree.roots) {
    ready(root);
    for (const child of root.children) {
      ready(child);
    }
  }
  step(f);
  const root = f.tree.roots[0]!;
  const target = root.southwestChild;
  target.data!.drawable = false;
  target.lastSelection = TileSelection.CULLED;
  step(f);
  assert.equal(target.state, TileLoadState.LOADING);
  assert.ok(f.tree.medium.includes(target));
  assert.ok(f.tree.rendered.includes(root));
  ready(target);
  step(f);
  assert.ok(f.tree.rendered.includes(target));
});
it('keeps detailed children during zoom-out while the target ancestor is still unrenderable', () => {
  const f = fixture(2);
  for (const root of f.tree.roots) {
    ready(root);
    for (const child of root.children) {
      ready(child);
      for (const grandchild of child.children) {
        ready(grandchild);
      }
    }
  }
  step(f);
  const ancestor = f.tree.roots[0]!.southwestChild;
  ancestor.renderable = false;
  ancestor.state = TileLoadState.LOADING;
  f.provider.computeScreenSpaceError = (tile) => (tile.level === 0 ? 100 : 0);
  step(f);
  assert.ok(!f.tree.rendered.includes(ancestor));
  for (const child of ancestor.children) {
    assert.ok(f.tree.rendered.includes(child));
  }
  assert.ok(f.tree.high.includes(ancestor));
});
it('preserves native near-to-far child ordering in all four camera quadrants', () => {
  const f = fixture();
  for (const root of f.tree.roots) {
    ready(root);
    for (const child of root.children) {
      ready(child);
    }
  }
  const root = f.tree.roots[0]!;
  const sw = root.southwestChild;
  const se = root.southeastChild;
  const nw = root.northwestChild;
  const ne = root.northeastChild;
  for (const [position, order] of [
    [new Cartographic(-2.5, -0.5), [sw, se, nw, ne]],
    [new Cartographic(-2.5, 0.5), [nw, sw, ne, se]],
    [new Cartographic(-0.5, -0.5), [se, sw, ne, nw]],
    [new Cartographic(-0.5, 0.5), [ne, nw, se, sw]],
  ] as const) {
    f.frame.cameraPositionCartographic = position;
    step(f);
    assert.deepEqual(
      f.tree.rendered.filter((tile) => tile.parent === root),
      order
    );
  }
});
it('uses the ancestor when all children are upsampled and retains their cache demand', () => {
  const f = fixture();
  for (const root of f.tree.roots) {
    ready(root);
    for (const child of root.children) {
      ready(child);
      child.upsampledFromParent = true;
    }
  }
  step(f);
  assert.deepEqual(new Set(f.tree.rendered), new Set(f.tree.roots));
  for (const root of f.tree.roots) {
    for (const child of root.children) {
      assert.ok(f.marked.includes(child));
    }
  }
});
it('preserves loadingDescendantLimit without permanently starving child discovery', () => {
  const f = fixture(1, 0);
  for (const root of f.tree.roots) {
    ready(root);
  }
  step(f);
  assert.equal(f.tree.medium.length, 0);
  step(f);
  assert.equal(f.tree.medium.length, 8);
  assert.deepEqual(new Set(f.tree.rendered), new Set(f.tree.roots));
});
it('retains culled camera-containing terrain but leaves optional sibling preload disabled', () => {
  const f = fixture();
  for (const root of f.tree.roots) {
    ready(root);
    for (const child of root.children) {
      ready(child);
    }
  }
  const root = f.tree.roots[0]!;
  const needed = root.northwestChild;
  f.frame.cameraPositionCartographic = new Cartographic(-2.5, 0.5);
  f.hidden.add(needed);
  step(f);
  assert.ok(!f.tree.rendered.includes(needed));
  assert.equal(needed.lastSelection, TileSelection.CULLED_BUT_NEEDED);
  assert.ok(f.tree.heightRequired.includes(needed));
});
it('reuses selection lists and child storage on unchanged frames', () => {
  const f = fixture();
  for (const root of f.tree.roots) {
    ready(root);
    for (const child of root.children) {
      ready(child);
    }
  }
  step(f);
  const lists = [f.tree.rendered, f.tree.high, f.tree.medium, f.tree.low, f.tree.heightRequired];
  const children = f.tree.roots[0]!.children;
  for (let i = 0; i < 10; i++) {
    step(f);
  }
  assert.deepEqual([f.tree.rendered, f.tree.high, f.tree.medium, f.tree.low, f.tree.heightRequired], lists);
  assert.equal(f.tree.roots[0]!.children, children);
});

interface OraclePhase {
  name: string;
  ready?: string[];
  changes?: {
    id: string;
    state?: TileLoadState;
    renderable?: boolean;
    drawable?: boolean;
    lastSelection?: TileSelection;
    upsampled?: boolean;
  }[];
  actualCamera: [number, number, number];
  expected: { rendered: string[]; high: string[]; medium: string[]; low: string[]; height: string[] };
}
interface OracleScenario {
  name: string;
  errors: number[];
  limit?: number;
  phases: OraclePhase[];
}
const oracle = JSON.parse(readFileSync('tests/fixtures/quadtree/nativeSelection.json', 'utf8')) as {
  scenarios: OracleScenario[];
};
/** Resolve an actual production tile in the controlled input setup, without computing a selection or an expected output. */
function tileAt(tree: QuadtreeSelector<Content>, address: string): QuadtreeTile<Content> {
  const [level, x, y] = address.split('/').map(Number) as [number, number, number];
  let tile = tree.roots.find(
    (t) => t.x === Math.floor(x / 2 ** level) && t.y === Math.floor(y / 2 ** level)
  )!;
  for (let depth = level - 1; depth >= 0; depth--) {
    const east = Math.floor(x / 2 ** depth) % 2;
    const south = Math.floor(y / 2 ** depth) % 2;
    tile = tile.children[(south ? 2 : 0) + east]!;
  }
  assert.equal(`${tile.level}/${tile.x}/${tile.y}`, address);
  return tile;
}
/** Evidence-only identity formatting, never product frame keys. */
function address(tile: QuadtreeTile<Content>): string {
  return `${tile.level}/${tile.x}/${tile.y}`;
}
for (const scenario of oracle.scenarios) {
  it(`matches frozen native selection and queues: ${scenario.name}`, () => {
    const f = fixture(scenario.errors.length - 1, scenario.limit ?? 20);
    f.provider.computeScreenSpaceError = (tile) => scenario.errors[tile.level] ?? 0;
    for (const phase of scenario.phases) {
      f.frame.cameraPositionCartographic = new Cartographic(...phase.actualCamera);
      for (const id of phase.ready ?? []) {
        ready(tileAt(f.tree, id));
      }
      for (const change of phase.changes ?? []) {
        const tile = tileAt(f.tree, change.id);
        if (change.state !== undefined) {
          tile.state = change.state;
        }
        if (change.renderable !== undefined) {
          tile.renderable = change.renderable;
        }
        if (change.drawable !== undefined) {
          tile.data!.drawable = change.drawable;
        }
        if (change.lastSelection !== undefined) {
          tile.lastSelection = change.lastSelection;
        }
        if (change.upsampled !== undefined) {
          tile.upsampledFromParent = change.upsampled;
        }
      }
      step(f);
      assert.deepEqual(
        {
          rendered: f.tree.rendered.map(address),
          high: f.tree.high.map(address),
          medium: f.tree.medium.map(address),
          low: f.tree.low.map(address),
          height: f.tree.heightRequired.map(address),
        },
        phase.expected,
        phase.name
      );
    }
  });
}

it('preserves already-rendered deep descendants across skipped unloaded ancestors when a new edge tile enters', () => {
  const f = fixture(2, 128);
  // Allow refining unloaded level-1 intermediate tiles (skipped DEM pyramid).
  f.provider.canRefine = (tile) => tile.level < 2 && (tile.level === 0 ? tile.state === TileLoadState.DONE : true);
  for (const root of f.tree.roots) {
    ready(root);
  }
  const root = f.tree.roots[0]!;
  // Hide root[1] so only root[0] is in view.
  f.hidden.add(f.tree.roots[1]!);
  // Leave level-1 children unloaded (skipped), make all level-2 descendants under southwestChild ready,
  // and initially keep southeastChild hidden.
  const sw = root.southwestChild;
  const se = root.southeastChild;
  f.hidden.add(root.northwestChild);
  f.hidden.add(root.northeastChild);
  f.hidden.add(se);
  for (const leaf of sw.children) {
    ready(leaf);
  }
  step(f);
  for (const leaf of sw.children) {
    assert.ok(f.tree.rendered.includes(leaf), 'Level-2 leaves must render when ready');
  }
  assert.ok(!f.tree.rendered.includes(root), 'Root must not render once level-2 leaves are active');

  // Pan so one unready level-2 sibling enters under unloaded southeastChild.
  f.hidden.delete(se);
  step(f);
  assert.ok(!f.tree.rendered.includes(root), 'New unready edge tile must not collapse rendered level-2 view back to level-0 root');
  for (const leaf of sw.children) {
    assert.ok(f.tree.rendered.includes(leaf), 'Existing rendered level-2 leaves must remain visible during pan');
  }
});
