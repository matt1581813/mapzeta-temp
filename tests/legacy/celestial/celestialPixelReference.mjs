// Independent original analytic masks/byte comparisons, Apache-2.0.
import {Math as CesiumMath} from "@cesium/core";
const size=64,scale=Math.tan(4*Math.PI/180),diskCosine=Math.cos(2*Math.PI/180);
const cases = [
      { name: "unoccluded", angle: 90, depth: 0 },
      { name: "earth-hidden", angle: 0, depth: 0 },
      { name: "earth-half-disk", angle: 30, depth: 0 },
      { name: "foreground-depth", angle: 90, depth: 0.5 },
    ];

/** Original four fixed solar inputs; only fixture fields, never expected pixels, are sent to the native Worker. */
export function createSolarPixelInputs(){return cases.map(input=>{const angle=input.angle*Math.PI/180,forward=[Math.sin(angle),0,-Math.cos(angle)],right=[Math.cos(angle),0,Math.sin(angle)];return {...input,forward,right,values:{rayRight:right.map(x=>x*scale).concat(0),rayUp:[0,scale,0,0],rayForward:[...forward,0],observerScaled:[0,0,2,0],inverseRadii:[1,1,1,0],directionCosRadius:[...forward,diskCosine],radianceScale:[.25,.5,1,1]}};});}
/** Estimate the area of a circle in a square pixel independently of the shader's derivative filter. */
function projectedCoverage(x, y, radius) {
  const distance = Math.hypot(x + 0.5, y + 0.5);
  if (Math.abs(distance - radius) > Math.SQRT1_2) return Number(distance < radius);
  const samples = 32;
  let inside = 0;
  for (let dy = 0; dy < samples; dy++) {
    for (let dx = 0; dx < samples; dx++) {
      inside += Number(Math.hypot(x + (dx + 0.5) / samples, y + (dy + 0.5) / samples) < radius);
    }
  }
  return inside / (samples * samples);
}

/** Check native far-inside/far-outside pixels exactly and the filtered limb against projected coverage. */
function evaluateSolarDisc(bytes, radius, input) {
  const rgb = input ? [0.25, 0.5, 1] : [1, 1, 1];
  let checked = 0;
  let visible = 0;
  let fractional = 0;
  let edges = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x - size / 2;
      const v = y - size / 2;
      let hidden = false;
      if (input) {
        const right = (2 * (u + 0.5) * scale) / size;
        const up = (2 * (v + 0.5) * scale) / size;
        // Independent unit-sphere geometry at observer (0,0,2).
        const rz = (input.forward[2] + right * input.right[2]) / Math.hypot(1, right, up);
        const discriminant = 4 * rz * rz - 3;
        if (Math.abs(discriminant) < 1e-6 && input.depth === 0) continue;
        hidden = input.depth > 0 || (discriminant >= 0 && -2 * rz + Math.sqrt(discriminant) > 0);
      }
      const offset = (y * size + x) * 4;
      const alpha = bytes[offset + 3];
      const area = hidden ? 0 : projectedCoverage(u, v, radius);
      const rim = !hidden && Math.abs(Math.hypot(u + 0.5, v + 0.5) - radius) <= Math.SQRT1_2;
      if (rim) {
        edges++;
        // A one-pixel smoothstep and square-pixel coverage have different edge curves.
        if (Math.abs(alpha / 255 - area) > 0.12) {
          throw new Error(`Solar rim coverage mismatch at ${x},${y}: ${alpha / 255} vs ${area}`);
        }
      } else {
        checked++;
        if (alpha !== area * 255) {
          throw new Error(`Solar mask mismatch ${input?.name ?? 'one AU'} at ${x},${y}`);
        }
      }
      for (let component = 0; component < 3; component++) {
        if (Math.abs(bytes[offset + component] - rgb[component] * alpha) > (input ? 1 : 0)) {
          throw new Error(`Solar premultiplication mismatch at ${x},${y},${component}`);
        }
      }
      if (alpha > 0) visible++;
      if (alpha > 0 && alpha < 255) fractional++;
    }
  }
  if (checked < size * size * 0.95) throw new Error('Solar oracle lacks exact interior and exterior samples');
  return { checked, visible, edges, fractional };
}

/** Check the original full/partial/Earth/foreground cases and the premultiplied solar limb. */
export function evaluateSolarPixels(actual) {
  const radius = (size * Math.tan(2 * Math.PI / 180)) / (2 * scale);
  const results = createSolarPixelInputs().map((input, index) => ({
    name: input.name,
    ...evaluateSolarDisc(actual[index], radius, input),
  }));
  const [full, earth, partial, foreground] = results;
  if (!(full.visible > partial.visible && partial.visible > 0 && earth.visible === 0 &&
      foreground.visible === 0 && full.fractional > 60 && partial.fractional > 20)) {
    throw new Error('Solar masks do not distinguish full, partial and foreground occlusion with a subpixel rim');
  }
  return results;
}

/** Use the true one-AU angular radius for the production camera case. */
export function evaluatePhysicalSolarPixels(bytes) {
  const radius = Math.asin(CesiumMath.SOLAR_RADIUS / 149597870700);
  const projected = size * Math.tan(radius) / (2 * Math.tan(Math.PI / 360));
  const result = evaluateSolarDisc(bytes, projected);
  if (result.visible === 0 || result.fractional < 60) {
    throw new Error('Solar angular oracle lacks disc or fractional limb coverage');
  }
  return { radius, ...result };
}
/** Original full/new/A-B-A, real-texture, Earth/depth and parallax assertions, including opaque dark pixels. */
export function evaluateLunarPixels(pixels){
    let opaque = 0,
      bright = 0,
      fractional = 0;
    for (let i = 0; i < pixels[0].length; i++) {
      if (pixels[0][i] !== pixels[2][i] || pixels[0][i] !== pixels[6][i]) {
        throw new Error("Lunar A/B/A snapshot overwritten");
      }
    }
    let shiftedCount = 0,
      shiftedX = 0,
      originalX = 0;
    for (let i = 0; i < size * size; i++) {
      if (pixels[5][i * 4 + 3] === 0x3c00) {
        shiftedCount++;
        shiftedX += i % size;
      }
      if (pixels[0][i * 4 + 3] === 0x3c00) {
        originalX += i % size;
      }
    }
    for (let i = 0; i < size * size; i++) {
      const offset = i * 4;
      if (pixels[0][offset + 3] !== pixels[1][offset + 3]) {
        throw new Error("New Moon lost opaque silhouette");
      }
      if (pixels[1][offset + 3] === 0x3c00) {
        opaque++;
      }
      const alpha = pixels[0][offset + 3];
      if (alpha > 0 && alpha < 0x3c00) {
        fractional++;
        const coverage = decodeHalf(alpha);
        for (let channel = 0; channel < 3; channel++) {
          if (decodeHalf(pixels[0][offset + channel]) > coverage + 2 ** -10) {
            throw new Error("Lunar limb radiance exceeds its premultiplied coverage");
          }
        }
      }
      if (alpha === 0 && pixels[0].slice(offset, offset + 3).some((value) => value !== 0)) {
        throw new Error("Transparent lunar pixels carry color");
      }
      if (
        pixels[1][offset] !== 0 ||
        pixels[1][offset + 1] !== 0 ||
        pixels[1][offset + 2] !== 0
      ) {
        throw new Error("New Moon unexpectedly emits light");
      }
      if (pixels[0][offset] > 0) {
        bright++;
      }
      if (pixels[3][offset + 3] !== 0 || pixels[4][offset + 3] !== 0) {
        throw new Error("Lunar earth/depth occlusion failed");
      }
    }
    if (
      shiftedCount < 500 ||
      originalX / opaque - shiftedX / shiftedCount < 5
    ) {
      throw new Error("Lunar camera view snapshot did not move independently");
    }

if(opaque<500||bright<500||fractional<60)throw new Error("Lunar workload lacks opaque or fractional coverage");return {opaqueNewMoonPixels:opaque,fullMoonLitPixels:bright,fractionalRimPixels:fractional,originalCentroidX:originalX/opaque,shiftedCentroidX:shiftedX/shiftedCount,sameFrameABAByteIdentical:true,sameFrameCameraABAByteIdentical:true,earthAndForegroundOcclusion:true};}

function decodeHalf(bits) {
  const exponent = (bits >> 10) & 31;
  const mantissa = bits & 1023;
  if (exponent === 31 || bits > 0x7fff) throw new Error("Lunar readback contains a non-finite or negative channel");
  return exponent === 0 ? mantissa * 2 ** -24 : (1 + mantissa / 1024) * 2 ** (exponent - 15);
}
