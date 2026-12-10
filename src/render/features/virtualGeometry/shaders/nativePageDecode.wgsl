// Shared native byte/delta/strip decoder. UE5.9 NaniteTranscode.usf, commit726c6b8ecaf688541ecab4dac2c4829a86afec84.
// Copyright Epic Games, Inc. All Rights Reserved. _p selects the caller's admitted cluster row.
fn wordAt(address:u32)->u32 {
  let index=address>>2u;let shift=(address&3u)*8u;let lo=source[index];
  if(shift==0u){return lo;}
  return (lo>>shift)|(source[index+1u]<<(32u-shift));
}
fn byteAt(address:u32)->u32 {return (source[address>>2u]>>((address&3u)*8u))&255u;}
fn delta(low:u32,mid:u32,high:u32,bytes:u32,index:u32)->i32 {
  if(bytes==0u){return 0;}
  var value=byteAt(low+index);
  if(bytes>=2u){value|=byteAt(mid+index)<<8u;}
  if(bytes>=3u){value|=byteAt(high+index)<<16u;}
  return i32(value>>1u)^(-i32(value&1u));
}
fn bit(value:u32,index:u32)->i32 {return -i32((value>>(index&31u))&1u);}
// Signed offsets intentionally allow UE's read of the dword immediately before IndexDataOffset.
fn indexBits(offset:i32)->u32 {
  let address=u32(i32(_p(3u))+(offset>>5)*4);
  let shift=u32(offset&31);let lo=wordAt(address);
  if(shift==0u){return lo;}
  return (lo>>shift)|(wordAt(address+4u)<<(32u-shift));
}
fn strip(triangle:u32)->vec3u {
  let dword=triangle>>5u;let b=triangle&31u;let base=_p(2u)+dword*12u;
  let s=wordAt(base);let l=wordAt(base+4u);let w=wordAt(base+8u);let sl=s&l;
  let heads=(sl|~s)&w;let before=(1u<<b)-1u;
  var refBefore=0u;var newBefore=0u;
  if(dword!=0u){refBefore=(_p(4u)>>((dword-1u)*10u))&1023u;newBefore=(_p(5u)>>((dword-1u)*10u))&1023u;}
  let refs=refBefore+countOneBits(sl&before)*2u+countOneBits(w&before);
  let news=newBefore+countOneBits(s&before)*2u+b-(refs-refBefore);
  let start=bit(s,b);let left=bit(l,b);let reference=bit(w,b);let previous=news-1u;
  var data=indexBits((i32(refs)+~start)*5);var result:vec3u;
  if(start!=0){
    let minus=(left<<1)+reference;var next=news;
    if(minus<=-1){result.x=previous-(data&31u);data>>=5u;}else{result.x=next;next++;}
    if(minus<=-2){result.y=previous-(data&31u);data>>=5u;}else{result.y=next;next++;}
    if(minus<=-3){result.z=previous-(data&31u);}else{result.z=next;}
  }else{
    let prev=b-1u;let prevStart=bit(s,prev);let prevHead=bit(heads,prev);
    let prevNew=prevStart&(3-i32((((l>>prev)&1u)*2u)|((w>>prev)&1u)));
    result.y=u32(i32(previous)+(prevHead&(prevNew-i32(data&31u))));
    result.z=u32(i32(news)+(reference&(-1-i32((data>>5u)&31u))));
    let search=(s|(l^u32(left)))&before;let found=31u-countLeadingZeros(search);
    let foundStart=bit(s,found);let foundBefore=(1u<<found)-1u;
    let foundRefs=refBefore+countOneBits(sl&foundBefore)*2u+countOneBits(w&foundBefore);
    let foundNews=newBefore+countOneBits(s&foundBefore)*2u+found-(foundRefs-refBefore);
    let foundCount=((l>>found)&1u)*2u+((w>>found)&1u);
    let readOffset=select(1,left,foundStart!=0);
    let foundIndex=foundNews-1u-(indexBits((i32(foundRefs)-readOffset)*5)&31u);
    let condition=select(bit(heads,found-1u)!=0,i32(foundCount)>=1-left,foundStart!=0);
    let foundNew=i32(foundNews)+select(-1,left&select(0,1,foundCount==0u),foundStart!=0);
    result.x=select(u32(foundNew),foundIndex,condition);
    if(left!=0){result=result.xzy;}
  }
  if(result.y<min(result.x,result.z)){result=result.yzx;}else if(result.z<min(result.x,result.y)){result=result.zxy;}
  return result;
}
