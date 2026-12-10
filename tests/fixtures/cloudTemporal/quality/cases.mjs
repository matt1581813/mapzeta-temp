export const numericCases = Object.freeze([
  ...Array.from({ length: 16 }, (_, phase) => ({ name: 'untruncated-phase-' + phase, pose: 'inside', mode: 'none', reset: phase === 0 })),
  ...Array.from({ length: 16 }, (_, phase) => ({ name: 'thin-inside-phase-' + phase, pose: 'below', mode: 'thin', distance: 1000, reset: phase === 0 })),
  { name: 'thin-before-cloud', pose: 'below', mode: 'thin', distance: 200 },
  { name: 'opaque-before-cloud-entry', pose: 'below', mode: 'full', distance: 200 },
  { name: 'opaque-inside-cloud', pose: 'above', mode: 'full', distance: 1500 },
  { name: 'above-earth-complete-first', pose: 'above', mode: 'full', distance: 10000, reset: true },
  { name: 'above-earth-complete-history', pose: 'above', mode: 'full', distance: 10000 },
  { name: 'opaque-shell-end-minus-ulp', pose: 'above', mode: 'full', boundary: -1 },
  { name: 'opaque-shell-end-plus-ulp', pose: 'above', mode: 'full', boundary: 1 },
  { name: 'empty-content', pose: 'below', mode: 'none', empty: true, reset: true },
  { name: 'restored-content', pose: 'below', mode: 'none', reset: true },
  { name: 'orthographic-covered-far-zero', pose: 'below', orthographic: true, mode: 'left', distance: 1025 },
  { name: 'edge-17x13', pose: 'inside', mode: 'none', extent: [17, 13], reset: true },
  { name: 'tiny-3x2', pose: 'inside', mode: 'none', extent: [3, 2], reset: true },
]);
export const visualCases = Object.freeze([
  { name: 'visual-thin-inside', pose: 'below', mode: 'thin', distance: 1000, reset: true },
  { name: 'visual-moving-thin', pose: 'below', mode: 'thin', distance: 1000, translation: [.125, 2.25, -.5] },
  { name: 'visual-disocclusion', pose: 'below', mode: 'none', translation: [.125, 2.25, -.5] },
  { name: 'visual-stopped-thin', pose: 'below', mode: 'thin', distance: 1000 },
]);
