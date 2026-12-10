"""Check actual written chunk payloads using independent small source triangles."""
import json
import pathlib
import unittest
import uuid

import numpy as np

from testPrepareChinaZunGeometry import write_fixture,read_output,ROOT
from splitLargePreparedPrimitive import split_large_primitive


class LargePrimitiveTests(unittest.TestCase):
    def test_exact_triangles_transforms_and_bounded_files(self):
        folder=ROOT/'.tmp/.build/nanite/large-primitive-tests'/uuid.uuid4().hex;folder.mkdir(parents=True)
        source=folder/'source.glb'
        write_fixture(source,[{'mesh':0,'translation':[11,22,33],'scale':[-2,3,4]}],[{'doubleSided':True,'alphaMode':'OPAQUE'}])
        result=split_large_primitive(source,folder/'parts',maximum_triangles=1,maximum_bin_bytes=84)
        doc,binary=read_output(folder/'parts/part00.glb');original,original_binary=read_output(source)
        self.assertEqual((result['sourceTriangles'],result['outputTriangles'],result['outputComponents']),(1,1,1))
        self.assertEqual(doc['nodes'][0]['translation'],[11,22,33]);self.assertEqual(doc['nodes'][0]['scale'],[-2,3,4])
        self.assertEqual(doc['materials'],original['materials'])
        self.assertEqual(binary,original_binary)

    def test_multiple_chunks_keep_every_original_triangle(self):
        import struct
        folder=ROOT/'.tmp/.build/nanite/large-primitive-tests'/uuid.uuid4().hex;folder.mkdir(parents=True)
        source=folder/'source.glb'
        write_fixture(source,[{'mesh':0}],[{}]);doc,binary=read_output(source)
        triangles=np.array([0,1,2,2,1,0,1,2,0],dtype='<u4')
        binary=binary[:72]+triangles.tobytes();doc['accessors'][2]['count']=9;doc['bufferViews'][2]['byteLength']=36;doc['buffers'][0]['byteLength']=len(binary)
        metadata=json.dumps(doc).encode();metadata+=b' '*((-len(metadata))%4)
        source.write_bytes(struct.pack('<5I',0x46546c67,2,28+len(metadata)+len(binary),len(metadata),0x4e4f534a)+metadata+struct.pack('<2I',len(binary),0x004e4942)+binary)
        result=split_large_primitive(source,folder/'parts',maximum_triangles=1,maximum_bin_bytes=84)
        self.assertEqual((len(result['parts']),result['outputComponents'],result['outputTriangles']),(3,3,3))
        actual=[]
        for entry in result['parts']:
            part,values=read_output(pathlib.Path(entry['file']));accessor=part['accessors'][part['meshes'][0]['primitives'][0]['indices']];offset=part['bufferViews'][accessor['bufferView']]['byteOffset']
            actual.extend(np.frombuffer(values,dtype='<u4',offset=offset,count=3).tolist())
        self.assertEqual(actual,triangles.tolist())
        self.assertTrue(result['positionNormalTriangleOrderMaterialAndTransformExact'])


if __name__=='__main__':unittest.main()
