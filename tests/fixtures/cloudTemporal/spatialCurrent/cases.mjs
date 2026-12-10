export { numericCases } from '../alphaHistory/cases.mjs';
import { visualCases as previousVisualCases } from '../alphaHistory/cases.mjs';

export const visualCases = Object.freeze(previousVisualCases.map(item => Object.freeze({ ...item, name: item.name.replace('visual-alpha-', 'visual-spatial-') })));
