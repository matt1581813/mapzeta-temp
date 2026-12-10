/** Inspect actual GPU reference words without rejecting the original cloud fixture's nonfinite lanes.
 * @param {Uint32Array} words Raw f32 output bits retained before comparisons.
 * @returns {{finite:number,nonfinite:number,finiteNonzero:number}} Diagnostic classification; candidate comparisons still require identical bits.
 * @throws {Error} An empty/unwritten reference with no finite nonzero sampling result.
 */
export function assertCloudStorageReference(words){
 const values=new Float32Array(words.buffer,words.byteOffset,words.length),result={finite:0,nonfinite:0,finiteNonzero:0};
 for(const value of values){if(Number.isFinite(value)){result.finite++;if(value!==0)result.finiteNonzero++;}else result.nonfinite++;}
 if(result.finiteNonzero===0)throw new Error('Cloud reference has no finite nonzero sampling result.');
 return result;
}
