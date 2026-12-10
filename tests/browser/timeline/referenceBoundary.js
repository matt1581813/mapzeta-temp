// Test-only DOM boundary;all time/colour mathematics comes from the real core.
export {Clock,ClockRange,Color,defined,destroyObject,DeveloperError,JulianDate,TimeInterval} from '@cesium/core';
/** Resolve the original widget's browser container;this does not supply rendering. */
export function getElement(value){return typeof value==='string'?document.getElementById(value):value;}
