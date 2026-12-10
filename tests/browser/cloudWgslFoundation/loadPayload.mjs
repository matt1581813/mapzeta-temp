/** Load only test-server fixed payloads;this is caller preparation,not the production Resource Worker protocol.
 * @returns {Promise<{weather:ImageBitmap,turbulence:ImageBitmap,shape:Uint8Array,detail:Uint8Array,stbn:Uint8Array}>} Explicit no-conversion/unpremultiplied bitmaps and raw volumes;caller closes bitmaps.
 * @throws {Error} HTTP or decode errors without fallback.
 */
export async function loadPayload(){
 const result={};
 for(const [name,file] of [['weather','local_weather.png'],['turbulence','turbulence.png']]){
  const response=await fetch('/dist/assets/'+file);if(!response.ok)throw new Error('Missing '+file);
  result[name]=await createImageBitmap(await response.blob(),{imageOrientation:'flipY',premultiplyAlpha:'none',colorSpaceConversion:'none'});
 }
 for(const [name,file] of [['shape','shape.bin'],['detail','shape_detail.bin'],['stbn','stbn.bin']]){const response=await fetch('/dist/assets/'+file);if(!response.ok)throw new Error('Missing '+file);result[name]=new Uint8Array(await response.arrayBuffer());}
 return result;
}
