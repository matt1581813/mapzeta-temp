/** Compare actual current imagery associations with immutable published imagery identities.
 * A terrain tile may need multiple imagery tiles from one layer;published.size is never a layer count.
 * @param {{x:number,y:number,level:number,data?:{imagery:{readyImagery?:{imageryLayer:object},loadingImagery?:object}[],_webgpuDrawData?:{_publishedImagery:Set<object>}}}[]} tiles Actual selected original terrain tiles.
 * @param {object[]} layers The100actual original layer identities captured before the readiness window.
 * @returns {{complete:boolean,expectedLayers:number,tiles:{x:number,y:number,level:number,required:number,published:number,coveredLayers:number,missing:number,pending:number,unexpected:number}[]}} Exact identity coverage and pending/missing diagnostics;no rendering or ownership mutation.
 * @throws {Error} Access to a malformed original native publication record.
 */
export function readPublishedImageryCoverage(tiles,layers){
  const expected=new Set(layers),records=[];
  let complete=tiles.length>0;
  for(const tile of tiles){
    const surface=tile.data,publication=surface?._webgpuDrawData?._publishedImagery;
    const required=new Set(),covered=new Set();let pending=0,missing=0,unexpected=0;
    if(publication===undefined){complete=false;records.push({x:tile.x,y:tile.y,level:tile.level,required:0,published:0,coveredLayers:0,missing:0,pending:1,unexpected:0});continue;}
    for(const association of surface.imagery){
      if(association.loadingImagery!==undefined)pending++;
      const image=association.readyImagery;
      if(image===undefined){pending++;continue;}
      required.add(image);
      if(expected.has(image.imageryLayer))covered.add(image.imageryLayer);else unexpected++;
    }
    for(const image of required)if(!publication.has(image))missing++;
    if(pending!==0||missing!==0||unexpected!==0||covered.size!==expected.size||required.size!==publication.size)complete=false;
    records.push({x:tile.x,y:tile.y,level:tile.level,required:required.size,published:publication.size,coveredLayers:covered.size,missing,pending,unexpected});
  }
  return {complete,expectedLayers:expected.size,tiles:records};
}
