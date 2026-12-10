export { numericCases } from '../quality/cases.mjs';

export const visualCases = Object.freeze([
  { name: 'visual-alpha-phase4', acceptedPhase: 20, pose: 'below', mode: 'thin', distance: 1000 },
  { name: 'visual-alpha-phase13', acceptedPhase: 29, pose: 'below', mode: 'thin', distance: 1000 },
  { name: 'visual-alpha-disocclusion', acceptedPhase: 30, pose: 'below', mode: 'none', translation: [.125, 2.25, -.5] },
  { name: 'visual-alpha-restored', acceptedPhase: 31, pose: 'below', mode: 'thin', distance: 1000 },
]);
