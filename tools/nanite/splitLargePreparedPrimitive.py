"""Bound one oversized prepared primitive without simplifying its triangles.

This is an offline UE import boundary. Every source triangle keeps its exact
position/normal bits, order, material and node transform. Shared vertex references
are compacted within each chunk; vertices on chunk boundaries may be repeated.
"""
import argparse
import copy
import hashlib
import json
import pathlib
import struct

import numpy as np


def read_prepared(path):
    with path.open('rb') as stream:
        header=struct.unpack('<5I',stream.read(20))
        document=json.loads(stream.read(header[3]))
        stream.read(8)
        offset=stream.tell()
    mapping=np.memmap(path,dtype=np.uint8,mode='r')
    return document,offset,mapping


def values(document,offset,mapping,index):
    accessor=document['accessors'][index]
    view=document['bufferViews'][accessor['bufferView']]
    width=3 if accessor['type']=='VEC3' else 1
    dtype='<f4' if accessor['componentType']==5126 else '<u4'
    return np.ndarray((accessor['count'],width),dtype=dtype,buffer=mapping,offset=offset+view.get('byteOffset',0)+accessor.get('byteOffset',0))


def split_large_primitive(source,output,maximum_triangles=250000,maximum_bin_bytes=128*1024*1024):
    if output.exists():
        raise FileExistsError('Use a new immutable output directory')
    document,offset,mapping=read_prepared(source)
    if len(document['meshes'])!=1 or len(document['nodes'])!=1 or len(document['meshes'][0]['primitives'])!=1:
        raise ValueError('This import tool admits one prepared mesh instance only')
    primitive=document['meshes'][0]['primitives'][0]
    if set(primitive['attributes'])!={'POSITION','NORMAL'} or primitive.get('mode',4)!=4 or primitive.get('extensions') or maximum_triangles<=0:
        raise ValueError('Expected prepared indexed POSITION/NORMAL triangles')
    positions=values(document,offset,mapping,primitive['attributes']['POSITION'])
    normals=values(document,offset,mapping,primitive['attributes']['NORMAL'])
    indices=values(document,offset,mapping,primitive['indices']).reshape(-1,3)
    output.mkdir(parents=True)
    parts=[];chunks=[];payloads=[];byte_count=0
    part=None

    def new_part():
        result={key:copy.deepcopy(document[key]) for key in ('asset','materials')}
        result.update(scene=0,scenes=[{'nodes':[]}],nodes=[],meshes=[],accessors=[],bufferViews=[])
        for key in ('extensionsUsed','extensionsRequired'):
            if key in document:result[key]=copy.deepcopy(document[key])
        return result

    def flush():
        nonlocal part,payloads,byte_count
        if part is None or not part['meshes']:return
        part['buffers']=[{'byteLength':byte_count}]
        metadata=json.dumps(part,separators=(',',':')).encode('utf-8')
        metadata+=b' '*((-len(metadata))%4)
        path=output/f'part{len(parts):02d}.glb'
        digest=hashlib.sha256()
        with path.open('xb') as stream:
            stream.write(struct.pack('<5I',0x46546c67,2,28+len(metadata)+byte_count,len(metadata),0x4e4f534a));stream.write(metadata)
            stream.write(struct.pack('<2I',byte_count,0x004e4942))
            for payload in payloads:stream.write(payload);digest.update(payload)
        parts.append({'file':str(path.resolve()),'primitives':len(part['meshes']),'instances':len(part['nodes']),'binBytes':byte_count,'binSha256':digest.hexdigest()})
        part=None;payloads=[];byte_count=0

    for begin in range(0,len(indices),maximum_triangles):
        selected=indices[begin:begin+maximum_triangles]
        vertex_ids,inverse=np.unique(selected.reshape(-1),return_inverse=True)
        chunk_positions=np.asarray(positions[vertex_ids],dtype='<f4')
        chunk_normals=np.asarray(normals[vertex_ids],dtype='<f4')
        chunk_indices=np.asarray(inverse,dtype='<u4')
        arrays=[chunk_positions,chunk_normals,chunk_indices]
        size=sum(array.nbytes for array in arrays)
        if size>maximum_bin_bytes:raise ValueError('A triangle chunk exceeds the admitted input byte limit')
        if byte_count and byte_count+size>maximum_bin_bytes:flush()
        if part is None:part=new_part()
        mesh_index=len(part['meshes']);attribute_indices={}
        for semantic,array in zip(('POSITION','NORMAL','indices'),arrays):
            view=len(part['bufferViews']);accessor=len(part['accessors'])
            part['bufferViews'].append({'buffer':0,'byteOffset':byte_count,'byteLength':array.nbytes,'target':34963 if semantic=='indices' else 34962})
            description={'bufferView':view,'componentType':5125 if semantic=='indices' else 5126,'type':'SCALAR' if semantic=='indices' else 'VEC3','count':len(array)}
            if semantic=='POSITION':description.update(min=array.min(axis=0).tolist(),max=array.max(axis=0).tolist())
            part['accessors'].append(description);attribute_indices[semantic]=accessor
            payloads.append(array.tobytes());byte_count+=array.nbytes
        name=f'MZMesh{len(chunks):06d}'
        part['meshes'].append({'name':name,'primitives':[{'attributes':{'POSITION':attribute_indices['POSITION'],'NORMAL':attribute_indices['NORMAL']},'indices':attribute_indices['indices'],'material':primitive['material'],'mode':4}]})
        node=copy.deepcopy(document['nodes'][0]);node.update(name=name,mesh=mesh_index)
        part['scenes'][0]['nodes'].append(len(part['nodes']));part['nodes'].append(node)
        chunks.append({'part':len(parts),'mesh':mesh_index,'sourceFirstTriangle':begin,'triangles':len(selected),'vertices':len(vertex_ids)})
    flush()
    # Read the actual written payload back, independently of the compaction
    # buffers. Compare every triangle's position and normal bits in source order.
    for part_index,entry in enumerate(parts):
        actual,actual_offset,actual_mapping=read_prepared(pathlib.Path(entry['file']))
        if actual['materials']!=document['materials']:raise RuntimeError('Material definitions changed')
        for chunk in [row for row in chunks if row['part']==part_index]:
            output_primitive=actual['meshes'][chunk['mesh']]['primitives'][0]
            actual_indices=values(actual,actual_offset,actual_mapping,output_primitive['indices']).reshape(-1)
            source_indices=indices[chunk['sourceFirstTriangle']:chunk['sourceFirstTriangle']+chunk['triangles']].reshape(-1)
            for semantic,original_values in [('POSITION',positions),('NORMAL',normals)]:
                actual_values=values(actual,actual_offset,actual_mapping,output_primitive['attributes'][semantic])
                if not np.array_equal(actual_values[actual_indices].view('<u4'),original_values[source_indices].view('<u4')):
                    raise RuntimeError('A written source triangle changed its attribute bits')
            node=copy.deepcopy(actual['nodes'][chunk['mesh']]);node.pop('name',None);node.pop('mesh',None)
            original_node=copy.deepcopy(document['nodes'][0]);original_node.pop('name',None);original_node.pop('mesh',None)
            if node!=original_node or output_primitive['material']!=primitive['material']:
                raise RuntimeError('Source transform or material identity changed')
        entry['triangles']=sum(row['triangles'] for row in chunks if row['part']==part_index)
    result={'status':'source-triangle-bits-verified','source':str(source.resolve()),'sourceTriangles':len(indices),'outputTriangles':sum(row['triangles'] for row in chunks),'outputComponents':len(chunks),'maximumTrianglesPerMesh':maximum_triangles,'maximumBinBytes':maximum_bin_bytes,'parts':parts,'chunks':chunks,'positionNormalTriangleOrderMaterialAndTransformExact':True,'scope':'Bounded test asset construction;independent Nanite chunk LOD is not a product image-equivalence claim'}
    (output/'manifest.json').write_text(json.dumps(result,indent=2),encoding='utf-8')
    return result


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('source',type=pathlib.Path);parser.add_argument('output',type=pathlib.Path)
    args=parser.parse_args();result=split_large_primitive(args.source,args.output)
    print(json.dumps({key:value for key,value in result.items() if key not in ('chunks','parts')}))
