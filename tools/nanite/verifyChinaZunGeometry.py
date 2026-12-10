"""Compare every prepared feature's actual GLB bytes before any UE timing."""
import argparse
import hashlib
import json
import pathlib
import struct

import numpy as np


class PreparedGlb:
    def __init__(self, report_path):
        self.report = json.loads(report_path.read_text(encoding="utf-8"))
        path = pathlib.Path(self.report["config"]["output"])
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            while data := stream.read(2*1024*1024):
                digest.update(data)
            stream.seek(0)
            header = struct.unpack("<5I", stream.read(20))
            assert header[:2] == (0x46546c67, 2)
            assert header[2] == path.stat().st_size
            self.doc = json.loads(stream.read(header[3]))
            stream.read(8)
            self.offset = stream.tell()
        assert digest.hexdigest() == self.report["outputSha256"]
        self.mapping = np.memmap(path, dtype=np.uint8, mode="r")
        self.features = {}
        coverage = {}
        for item in self.report["featureRanges"]:
            key = (item["sourceNode"], item["sourceMesh"], item["sourcePrimitive"])
            assert key not in self.features
            self.features[key] = item
            coverage.setdefault(item["outputMesh"], []).append(item)
        for mesh_index, parts in coverage.items():
            vertex_end = triangle_end = 0
            for part in sorted(parts, key=lambda x: x["firstVertex"]):
                assert part["firstVertex"] == vertex_end and part["firstTriangle"] == triangle_end
                vertex_end += part["vertexCount"]
                triangle_end += part["triangleCount"]
            primitive = self.doc["meshes"][mesh_index]["primitives"][0]
            assert self.doc["accessors"][primitive["attributes"]["POSITION"]]["count"] == vertex_end
            assert self.doc["accessors"][primitive["indices"]]["count"] == triangle_end*3
        assert len(coverage) == len(self.doc["meshes"])

    def values(self, mesh, attribute):
        primitive = self.doc["meshes"][mesh]["primitives"][0]
        index = primitive["indices"] if attribute == "indices" else primitive["attributes"][attribute]
        accessor = self.doc["accessors"][index]
        view = self.doc["bufferViews"][accessor["bufferView"]]
        width = 1 if attribute == "indices" else 3
        values = np.ndarray((accessor["count"], width), dtype="<u4" if width == 1 else "<f4", buffer=self.mapping, offset=self.offset+view["byteOffset"])
        return values[:, 0] if width == 1 else values


def verify(baseline_path, candidate_path, require_opaque_identity=False):
    baseline, candidate = PreparedGlb(baseline_path), PreparedGlb(candidate_path)
    assert baseline.report["sourceSha256"] == candidate.report["sourceSha256"]
    assert baseline.features.keys() == candidate.features.keys()
    assert baseline.doc["materials"] == candidate.doc["materials"]
    maximum_error = 0.0
    vertices = triangles = 0
    for key, a in baseline.features.items():
        b = candidate.features[key]
        assert a["vertexCount"] == b["vertexCount"] and a["triangleCount"] == b["triangleCount"]
        am, bm = a["outputMesh"], b["outputMesh"]
        assert baseline.doc["meshes"][am]["primitives"][0]["material"] == candidate.doc["meshes"][bm]["primitives"][0]["material"]
        ap, bp = baseline.values(am, "POSITION"), candidate.values(bm, "POSITION")
        an, bn = baseline.values(am, "NORMAL"), candidate.values(bm, "NORMAL")
        at = np.array(baseline.doc["nodes"][am]["translation"])
        bt = np.array(candidate.doc["nodes"][bm]["translation"])
        for offset in range(0, a["vertexCount"], 65536):
            count = min(65536, a["vertexCount"]-offset)
            ar = slice(a["firstVertex"]+offset, a["firstVertex"]+offset+count)
            br = slice(b["firstVertex"]+offset, b["firstVertex"]+offset+count)
            maximum_error = max(maximum_error, float(np.abs((ap[ar].astype(np.float64)+at)-(bp[br].astype(np.float64)+bt)).max()))
            assert np.array_equal(an[ar], bn[br]), (key, "normal mismatch")
        ai, bi = baseline.values(am, "indices"), candidate.values(bm, "indices")
        for offset in range(0, a["triangleCount"]*3, 196608):
            count = min(196608, a["triangleCount"]*3-offset)
            ar = ai[a["firstTriangle"]*3+offset:a["firstTriangle"]*3+offset+count]-a["firstVertex"]
            br = bi[b["firstTriangle"]*3+offset:b["firstTriangle"]*3+offset+count]-b["firstVertex"]
            assert np.array_equal(ar, br), (key, "triangle/winding mismatch")
        vertices += a["vertexCount"]
        triangles += a["triangleCount"]
    assert maximum_error <= .0001, maximum_error
    # Grouping may change; source feature identity and each feature's actual
    # geometry/material above remain the preservation oracle.
    assert baseline.report["blendSourceInstances"] == candidate.report["blendSourceInstances"]
    if require_opaque_identity:
        groups = []
        for asset in (baseline, candidate):
            members = {}
            for key, feature in asset.features.items():
                mesh = feature["outputMesh"]
                material = asset.doc["meshes"][mesh]["primitives"][0]["material"]
                if asset.doc["materials"][material].get("alphaMode", "OPAQUE") != "BLEND":
                    members.setdefault(mesh, []).append(key)
            groups.append({tuple(keys): mesh for mesh, keys in members.items()})
        assert groups[0].keys() == groups[1].keys(), "Opaque membership changed"
        for keys, mesh_a in groups[0].items():
            mesh_b = groups[1][keys]
            assert baseline.doc["nodes"][mesh_a]["translation"] == candidate.doc["nodes"][mesh_b]["translation"]
            for attribute in ("POSITION", "NORMAL", "indices"):
                assert np.array_equal(baseline.values(mesh_a, attribute), candidate.values(mesh_b, attribute)), (keys, attribute)
    return {"status": "prepared-geometry-pair-passed-not-rendering-acceptance", "baselineSha256": baseline.report["outputSha256"], "candidateSha256": candidate.report["outputSha256"], "featureInstances": len(baseline.features), "verticesCompared": vertices, "trianglesCompared": triangles, "maximumPositionDifferenceMeters": maximum_error, "positionLimitMeters": .0001, "normals": "exact", "triangleOrderAndWinding": "exact per source feature", "materialAssignments": "exact", "opaquePayloadIdentityRequiredAndPassed": require_opaque_identity, "baselineBlendPrimitives": baseline.report["blendOutputPrimitives"], "candidateBlendPrimitives": candidate.report["blendOutputPrimitives"], "scope": "Full prepared GLB pair; original-source placement is separately checked by preparation math/unit tests. UE imports, Nanite LOD and actual pixels remain untested."}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("baseline", type=pathlib.Path)
    parser.add_argument("candidate", type=pathlib.Path)
    parser.add_argument("output", type=pathlib.Path)
    parser.add_argument("--require-opaque-identity", action="store_true")
    args = parser.parse_args()
    result = verify(args.baseline, args.candidate, args.require_opaque_identity)
    with args.output.open("x", encoding="utf-8") as stream:
        json.dump(result, stream, indent=2)
    print(json.dumps(result))
