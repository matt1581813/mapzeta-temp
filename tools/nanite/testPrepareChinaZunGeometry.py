"""Independent small geometry oracles for the real offline preparation code."""
import json
import pathlib
import struct
import unittest
import uuid

import numpy as np

from prepareChinaZunGeometry import prepare


ROOT = pathlib.Path(__file__).resolve().parents[2]


def write_fixture(path, nodes, materials, unsupported=False, material_indices=None):
    positions = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0]], dtype="<f4")
    normals = np.array([[0, 0, 1]]*3, dtype="<f4")
    indices = np.array([0, 1, 2], dtype="<u4")
    binary = positions.tobytes()+normals.tobytes()+indices.tobytes()
    doc = {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": list(range(len(nodes)))}], "nodes": nodes, "materials": materials, "meshes": [], "buffers": [{"byteLength": len(binary)}], "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 36}, {"buffer": 0, "byteOffset": 36, "byteLength": 36}, {"buffer": 0, "byteOffset": 72, "byteLength": 12}], "accessors": [{"bufferView": 0, "componentType": 5126, "type": "VEC3", "count": 3, "min": [0, 0, 0], "max": [1, 1, 0]}, {"bufferView": 1, "componentType": 5126, "type": "VEC3", "count": 3}, {"bufferView": 2, "componentType": 5125, "type": "SCALAR", "count": 3}]}
    for index in range(len(nodes)):
        attrs = {"POSITION": 0, "NORMAL": 1}
        if unsupported:
            attrs["TEXCOORD_0"] = 0
        doc["meshes"].append({"primitives": [{"attributes": attrs, "indices": 2, "material": material_indices[index] if material_indices is not None else min(index, len(materials)-1)}]})
    raw = json.dumps(doc).encode()
    raw += b" "*((-len(raw)) % 4)
    path.write_bytes(struct.pack("<5I", 0x46546c67, 2, 28+len(raw)+len(binary), len(raw), 0x4e4f534a)+raw+struct.pack("<2I", len(binary), 0x004e4942)+binary)


def read_output(path):
    with path.open("rb") as stream:
        head = struct.unpack("<5I", stream.read(20))
        doc = json.loads(stream.read(head[3]))
        stream.read(8)
        binary = stream.read()
    return doc, binary


class PreparationTests(unittest.TestCase):
    def setUp(self):
        self.folder = ROOT/".tmp/.build/nanite/unit-tests"/uuid.uuid4().hex
        self.folder.mkdir(parents=True)
        self.config = {"source": str(self.folder/"source.glb"), "output": str(self.folder/"output.glb"), "workBin": str(self.folder/"work.bin"), "report": str(self.folder/"report.json"), "sourceScale": 1, "cellMeters": 32, "triangleCap": 250000, "maximumPositionErrorMeters": .0001}

    def test_negative_transform_preserves_world_geometry_normals_and_front_face(self):
        write_fixture(pathlib.Path(self.config["source"]), [{"mesh": 0, "translation": [10, 0, 0], "scale": [-2, 2, 2]}], [{"doubleSided": True}])
        report = prepare(self.config)
        doc, binary = read_output(pathlib.Path(self.config["output"]))
        position = np.frombuffer(binary, dtype="<f4", count=9).reshape(3, 3)+doc["nodes"][0]["translation"]
        np.testing.assert_array_equal(position, [[10, 0, 0], [8, 0, 0], [10, 2, 0]])
        np.testing.assert_array_equal(np.frombuffer(binary, dtype="<f4", count=9, offset=36).reshape(3, 3), [[0, 0, 1]]*3)
        np.testing.assert_array_equal(np.frombuffer(binary, dtype="<u4", count=3, offset=72), [0, 2, 1])
        self.assertEqual(report["sourceTriangles"], report["outputTriangles"])
        self.assertEqual(len(report["featureRanges"]), 1)

    def test_merges_same_material_and_retains_glass_separately(self):
        source = pathlib.Path(self.config["source"])
        write_fixture(source, [{"mesh": 0}, {"mesh": 1, "translation": [2, 0, 0]}, {"mesh": 2}], [{}, {}, {"alphaMode": "BLEND", "pbrMetallicRoughness": {"baseColorFactor": [0, .5, .75, .35]}}])
        # Same material identity is the intended grouping input.
        raw = source.read_bytes(); size = struct.unpack_from("<I", raw, 12)[0]
        doc = json.loads(raw[20:20+size]); doc["meshes"][1]["primitives"][0]["material"] = 0
        meta = json.dumps(doc).encode(); meta += b" "*((-len(meta)) % 4); tail = raw[20+size:]
        source.write_bytes(struct.pack("<5I", 0x46546c67, 2, 20+len(meta)+len(tail), len(meta), 0x4e4f534a)+meta+tail)
        report = prepare(self.config)
        self.assertEqual((report["sourcePrimitiveInstances"], report["outputPrimitives"]), (3, 2))
        self.assertEqual((report["sourceTriangles"], report["outputTriangles"]), (3, 3))
        self.assertEqual((report["blendSourceInstances"], report["blendOutputPrimitives"]), (1, 1))
        doc, binary = read_output(pathlib.Path(self.config["output"]))
        positions = np.frombuffer(binary, dtype="<f4", count=18).reshape(6, 3)+doc["nodes"][0]["translation"]
        np.testing.assert_array_equal(positions, [[0, 0, 0], [1, 0, 0], [0, 1, 0], [2, 0, 0], [3, 0, 0], [2, 1, 0]])

    def test_rejects_an_attribute_the_exporter_cannot_preserve(self):
        write_fixture(pathlib.Path(self.config["source"]), [{"mesh": 0}], [{}], unsupported=True)
        with self.assertRaisesRegex(ValueError, "Unsupported primitive"):
            prepare(self.config)
        self.assertFalse(pathlib.Path(self.config["output"]).exists())

    def test_explicit_glass_batching_preserves_features_and_opaque_bytes(self):
        from verifyChinaZunGeometry import verify
        write_fixture(pathlib.Path(self.config["source"]), [{"mesh": 0, "scale": [100, 1, 1]}, {"mesh": 1, "translation": [10, 0, 20]}, {"mesh": 2, "translation": [12, 0, 20]}], [{}, {"alphaMode": "BLEND"}])
        baseline = prepare(self.config)
        candidate_config = dict(self.config, mergeBlend=True, output=str(self.folder/"candidate.glb"), workBin=str(self.folder/"candidate.bin"), report=str(self.folder/"candidate.json"))
        candidate = prepare(candidate_config)
        self.assertEqual((baseline["blendOutputPrimitives"], candidate["blendOutputPrimitives"]), (2, 1))
        result = verify(pathlib.Path(self.config["report"]), pathlib.Path(candidate_config["report"]), True)
        self.assertEqual(result["featureInstances"], 3)
        self.assertEqual(result["trianglesCompared"], 3)
        self.assertTrue(result["opaquePayloadIdentityRequiredAndPassed"])
        from splitPreparedGlb import split
        selected = self.folder/"glass-parts"
        split(pathlib.Path(candidate_config["output"]), selected, 1024*1024, "BLEND")
        extracted = json.loads((selected/"manifest.json").read_text(encoding="utf-8"))
        self.assertEqual((extracted["primitives"], extracted["triangles"]), (1, 2))
        glass_doc, glass_bytes = read_output(pathlib.Path(extracted["parts"][0]["file"]))
        self.assertEqual(glass_doc["materials"][glass_doc["meshes"][0]["primitives"][0]["material"]]["alphaMode"], "BLEND")

    def test_glass_from_different_facades_stays_separate_in_the_same_cell(self):
        write_fixture(pathlib.Path(self.config["source"]), [{"mesh": 0, "scale": [64, 1, 1]}, {"mesh": 1, "translation": [0, 0, 64], "scale": [64, 1, 1]}, {"mesh": 2, "translation": [60, 0, 62]}, {"mesh": 3, "translation": [62, 0, 60]}], [{}, {"alphaMode": "BLEND"}], material_indices=[0, 0, 1, 1])
        report = prepare(dict(self.config, mergeBlend=True))
        self.assertEqual(report["blendOutputPrimitives"], 2)
        self.assertEqual(report["outputTriangles"], 4)

    def test_shared_mesh_preserves_instances_and_mirrored_transforms_without_payload_expansion(self):
        write_fixture(pathlib.Path(self.config["source"]), [{"mesh": 0, "translation": [10, 0, 0], "scale": [-2, 2, 2]}, {"mesh": 0, "translation": [20, 0, 0], "scale": [3, 3, 3]}], [{}])
        report = prepare(dict(self.config, preserveInstances=True))
        doc, binary = read_output(pathlib.Path(self.config["output"]))
        self.assertEqual((len(doc["meshes"]), len(doc["nodes"]), len(binary)), (1, 2, 84))
        self.assertEqual((report["sourceTriangles"], report["outputTriangles"], report["storedTriangles"]), (2, 2, 1))
        positions = np.frombuffer(binary, dtype="<f4", count=9).reshape(3, 3)
        np.testing.assert_array_equal(positions+doc["nodes"][0]["translation"], [[10, 0, 0], [8, 0, 0], [10, 2, 0]])
        matrix = np.array(doc["nodes"][1]["matrix"]).reshape(4, 4, order="F")
        np.testing.assert_allclose(positions@matrix[:3, :3].T+matrix[:3, 3], [[20, 0, 0], [23, 0, 0], [20, 3, 0]], atol=1e-12)
        self.assertLess(np.linalg.det(matrix[:3, :3]), 0)
        np.testing.assert_array_equal(np.frombuffer(binary, dtype="<u4", count=3, offset=72), [0, 2, 1])
        self.assertEqual(report["instanceRanges"][0]["sourceNode"], 1)
        from splitPreparedGlb import split
        split(pathlib.Path(self.config["output"]), self.folder/"parts", 1024)
        split_doc, split_binary = read_output(self.folder/"parts/part00.glb")
        self.assertEqual(split_doc["nodes"], doc["nodes"])
        self.assertEqual(split_binary, binary)

    def test_shared_mesh_requires_explicit_instance_preservation(self):
        write_fixture(pathlib.Path(self.config["source"]), [{"mesh": 0}, {"mesh": 0, "translation": [2, 0, 0]}], [{}])
        with self.assertRaisesRegex(NotImplementedError, "instance-preserving"):
            prepare(self.config)

    def test_uint16_source_indices_are_promoted_before_merging(self):
        path = pathlib.Path(self.config["source"])
        write_fixture(path, [{"mesh": 0}, {"mesh": 1, "translation": [2, 0, 0]}], [{}])
        doc, binary = read_output(path)
        doc['accessors'][2]['componentType'] = 5123
        doc['bufferViews'][2]['byteLength'] = 6
        binary = binary[:72]+np.array([0, 1, 2], dtype='<u2').tobytes()+b'\0\0'
        doc['buffers'][0]['byteLength'] = len(binary)
        metadata = json.dumps(doc).encode(); metadata += b' '*((-len(metadata))%4)
        path.write_bytes(struct.pack('<5I',0x46546c67,2,28+len(metadata)+len(binary),len(metadata),0x4e4f534a)+metadata+struct.pack('<2I',len(binary),0x004e4942)+binary)
        prepare(self.config)
        output, values = read_output(pathlib.Path(self.config['output']))
        index = output['accessors'][output['meshes'][0]['primitives'][0]['indices']]
        offset = output['bufferViews'][index['bufferView']]['byteOffset']
        self.assertEqual(index['componentType'], 5125)
        np.testing.assert_array_equal(np.frombuffer(values,dtype='<u4',offset=offset,count=6),[0,1,2,3,4,5])

    def test_shared_float_rotation_residual_is_exported_as_trs_within_position_budget(self):
        matrix=np.eye(4);matrix[0,1]=2e-7;matrix[:3,3]=[2,3,4]
        write_fixture(pathlib.Path(self.config['source']),[{'mesh':0},{'mesh':0,'matrix':matrix.reshape(-1,order='F').tolist()}],[{}])
        report=prepare(dict(self.config,preserveInstances=True))
        doc,binary=read_output(pathlib.Path(self.config['output']))
        actual_matrix=np.array(doc['nodes'][1]['matrix']).reshape(4,4,order='F')
        columns=actual_matrix[:3,:3]/np.linalg.norm(actual_matrix[:3,:3],axis=0)
        np.testing.assert_allclose(columns.T@columns,np.eye(3),atol=1e-12)
        positions=np.frombuffer(binary,dtype='<f4',count=9).reshape(3,3)
        actual=positions@actual_matrix[:3,:3].T+actual_matrix[:3,3]
        np.testing.assert_allclose(actual,[[2,3,4],[3,3,4],[2.0000002,4,4]],atol=1e-6,rtol=0)
        self.assertLessEqual(report['maximumPositionErrorMeters'],self.config['maximumPositionErrorMeters'])


if __name__ == "__main__":
    unittest.main()
