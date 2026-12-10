export const spatialCases = Object.freeze([
  { name: 'center-color-independent-of-nearer-front', reset: true, base: [.2, 2200, -1], taps: [[1, 1, .4, 2000, -1], [0, 1, .8, 1200, -1]], color: .4, front: 1200 },
  { name: 'complete-empty-center-invalid-history', reset: true, base: [.5, 2000, -1], taps: [[1, 1, 0, -1, -1]], color: 0, front: 2000 },
  { name: 'complete-empty-center-valid-history', base: [.5, 2000, -1], taps: [[1, 1, 0, -1, -1]], historyColor: .25, historyAlpha: .25, historyFront: 2000, color: .25, front: 2000 },
  { name: 'partial-center-spatial-order-opposes-front', reset: true, base: [.95, 1500, 1500], taps: [[0, 1, .8, 1200, -1], [2, 1, .3, 2000, -1]], color: .3, front: 1200 },
  { name: 'partial-center-equal-distance-first-yx', reset: true, target: 'y', base: [.95, 1500, 1500], taps: [[0, 1, .25, 2000, -1], [2, 1, .75, 1200, -1]], color: .25, front: 1200 },
  { name: 'all-partial-is-unsupported', base: [.8, 1500, 1500], taps: [], historyColor: .7, historyAlpha: .7, historyFront: 1500, color: 0, front: -1, complete: 0 },
  { name: 'unsupported-history-recovery-current', base: [.4, 1500, -1], taps: [], seedHistory: false, color: .4, front: 1500 },
  { name: 'fresh-empty-center-authoritative', target: 'fresh', base: [.5, 2000, -1], taps: [[1, 1, 0, -1, -1]], historyColor: .7, historyAlpha: .7, historyFront: 2000, color: 0, front: -1 },
  { name: 'complete-empty-neighborhood-is-supported', base: [0, -1, -1], taps: [], historyColor: .7, historyAlpha: .7, historyFront: 2000, color: 0, front: -1 },
  { name: 'zero-front-remains-valid-guide', reset: true, base: [.2, 2200, -1], taps: [[1, 1, .4, 2000, -1], [0, 1, .8, 0, -1]], color: .4, front: 0 },
  // At accepted10 (offset3,0), A=(3,0) is distance58; B=(7,8) distance50 from target(0,7).
  // Using unclamped low(-1,0) invents A=(-1,0), distance50, and incorrectly wins the first-hit tie.
  { name: 'clamped-left-source-distance-17x13', phase: 10, reset: true, pixel: [0, 7], base: [.95, 1500, 1500], taps: [[0, 0, .25, 1200, -1], [1, 2, .75, 2000, -1]], color: .75, front: 1200 },
  { name: 'clamped-upper-extent-support-17x13', phase: 11, reset: true, pixel: [16, 11], base: [.95, 1500, 1500], taps: [[4, 1, .25, 1200, -1], [3, 2, .75, 2000, -1]], color: .75, front: 1200 },
  { name: 'nearest-complete-empty-is-valid-color-support', phase: 12, reset: true, base: [.95, 1500, 1500], taps: [[0, 1, .8, 1200, -1], [2, 1, 0, -1, -1]], color: 0, front: 1200 },
]);

export const tinyCases = Object.freeze([
  { name: 'tiny-clamped-complete-3x2', reset: true, pixel: [2, 1], base: [.3, 1500, -1], taps: [], color: .3, front: 1500 },
  { name: 'tiny-partial-no-support-3x2', pixel: [0, 0], base: [.8, 1500, 1500], taps: [], color: 0, front: -1, complete: 0 },
  { name: 'tiny-fresh-empty-3x2', target: 'fresh', base: [0, -1, -1], taps: [], color: 0, front: -1 },
]);
