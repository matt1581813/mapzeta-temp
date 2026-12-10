/** Create actual application callbacks once; the module owns validation of its options. */
export function createTags(options){if(typeof options?.prefix!=="string")throw new TypeError("Tag prefix is required.");let counter=0;return {custom:(provider,x,y,level)=>`${options.prefix}-${provider.tileWidth}-${x}-${y}-${level}`,counter:()=>++counter};}
