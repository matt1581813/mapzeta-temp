"""Stream complete China-Zun GLB geometry into a source-equivalent UE test asset.

This is offline test preparation, not a Nanite cluster builder. UE builds the
clusters. The admitted slice is static indexed POSITION/NORMAL geometry; other
attributes must be supported explicitly rather than silently discarded.
"""
import argparse
import collections
import hashlib
import json
import math
import pathlib
import struct

import numpy as np


BLOCK = 65536


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while data := stream.read(2 * 1024 * 1024):
            digest.update(data)
    return digest.hexdigest()


def node_matrix(node):
    if "matrix" in node:
        return np.array(node["matrix"], dtype=np.float64).reshape(4, 4, order="F")
    x, y, z, w = node.get("rotation", [0, 0, 0, 1])
    rotation = np.array([
        [1 - 2*y*y - 2*z*z, 2*x*y - 2*z*w, 2*x*z + 2*y*w],
        [2*x*y + 2*z*w, 1 - 2*x*x - 2*z*z, 2*y*z - 2*x*w],
        [2*x*z - 2*y*w, 2*y*z + 2*x*w, 1 - 2*x*x - 2*y*y],
    ], dtype=np.float64)
    result = np.eye(4)
    result[:3, :3] = rotation @ np.diag(node.get("scale", [1, 1, 1]))
    result[:3, 3] = node.get("translation", [0, 0, 0])
    return result


class Source:
    """Own one read-only mapping; never materialize the full BIN or mesh set."""

    def __init__(self, path, scale):
        self.path = path
        with path.open("rb") as stream:
            magic, version, size, length, kind = struct.unpack("<5I", stream.read(20))
            if (magic, version, kind) != (0x46546c67, 2, 0x4e4f534a) or size != path.stat().st_size or length > 32*1024*1024:
                raise ValueError("Invalid or unsupported GLB framing")
            self.data = json.loads(stream.read(length))
            bin_length, bin_kind = struct.unpack("<2I", stream.read(8))
            self.bin_offset = stream.tell()
            if bin_kind != 0x004e4942 or self.bin_offset + bin_length != size:
                raise ValueError("Expected exactly one trailing GLB BIN chunk")
        doc = self.data
        if len(doc["buffers"]) != 1 or "uri" in doc["buffers"][0] or doc.get("animations") or doc.get("skins") or doc.get("images"):
            raise ValueError("Only the static untextured China-Zun source slice is admitted")
        self.mapping = np.memmap(path, dtype=np.uint8, mode="r")
        self.records = []
        placement = np.diag([scale, scale, scale, 1.0])
        stack = [(i, placement) for i in reversed(doc["scenes"][doc.get("scene", 0)]["nodes"])]
        while stack:
            node_index, parent = stack.pop()
            node = doc["nodes"][node_index]
            world = parent @ node_matrix(node)
            if not np.isfinite(world).all() or abs(np.linalg.det(world[:3, :3])) < 1e-20:
                raise ValueError("Invalid accumulated source transform")
            stack.extend((i, world) for i in reversed(node.get("children", [])))
            if "mesh" not in node:
                continue
            for primitive_index, primitive in enumerate(doc["meshes"][node["mesh"]]["primitives"]):
                if set(primitive["attributes"]) != {"POSITION", "NORMAL"} or primitive.get("mode", 4) != 4 or "targets" in primitive or primitive.get("extensions"):
                    raise ValueError("Unsupported primitive attributes or topology; none may be dropped")
                position = self.accessor(primitive["attributes"]["POSITION"], "VEC3", 5126)
                normal = self.accessor(primitive["attributes"]["NORMAL"], "VEC3", 5126)
                index = self.accessor(primitive["indices"], "SCALAR", 5125)
                if len(position) != len(normal) or len(index) % 3 or int(index.max()) >= len(position):
                    raise ValueError("Source position/normal/index ranges do not agree")
                bounds = doc["accessors"][primitive["attributes"]["POSITION"]]
                local_center = (np.array(bounds["min"]) + bounds["max"]) * .5
                extents = (np.array(bounds["max"]) - bounds["min"]) * .5
                center = world[:3, :3] @ local_center + world[:3, 3]
                world_extents = np.abs(world[:3, :3]) @ extents
                self.records.append({
                    "node": node_index, "mesh": node["mesh"], "primitive": primitive_index,
                    "sourceName": node.get("name", ""), "definition": primitive,
                    "material": primitive["material"], "world": world,
                    "center": center, "extents": world_extents,
                    "vertices": len(position), "triangles": len(index)//3,
                    "normalMatrix": np.linalg.inv(world[:3, :3]).T,
                    "mirrored": np.linalg.det(world[:3, :3]) < 0,
                })

    def accessor(self, index, expected_type, component):
        accessor = self.data["accessors"][index]
        view = self.data["bufferViews"][accessor["bufferView"]]
        width = 3 if expected_type == "VEC3" else 1
        actual_component = accessor["componentType"]
        admitted_component = actual_component == component or (component == 5125 and actual_component in (5121, 5123))
        item_size = {5121: 1, 5123: 2, 5125: 4, 5126: 4}.get(actual_component, 0)
        stride = view.get("byteStride", width*item_size)
        offset = view.get("byteOffset", 0) + accessor.get("byteOffset", 0)
        length = (accessor["count"] - 1)*stride + width*item_size
        if accessor["type"] != expected_type or not admitted_component or accessor.get("normalized") or "sparse" in accessor or view["buffer"] != 0 or accessor.get("byteOffset", 0) + length > view["byteLength"]:
            raise ValueError("Unsupported or out-of-range source accessor")
        dtype = "<f4" if component == 5126 else {5121: "u1", 5123: "<u2", 5125: "<u4"}[actual_component]
        values = np.ndarray((accessor["count"], width), dtype=dtype, buffer=self.mapping, offset=self.bin_offset+offset, strides=(stride, item_size))
        return values[:, 0] if width == 1 else values


def partition(source, cell_size, cap, merge_blend=False, preserve_instances=False):
    """Group compatible static geometry; glass batching is an explicit experiment."""
    uses = collections.Counter((r["mesh"], r["primitive"]) for r in source.records)
    if not preserve_instances and any(count > 1 for count in uses.values()):
        raise NotImplementedError("Shared geometry needs an instance-preserving writer before testing this segment")
    bins = collections.OrderedDict()
    if merge_blend:
        minimum = np.min([r["center"]-r["extents"] for r in source.records], axis=0)
        maximum = np.max([r["center"]+r["extents"] for r in source.records], axis=0)
        horizontal_center = ((minimum+maximum)*.5)[[0, 2]]
    for ordinal, record in enumerate(source.records):
        identity = (record["mesh"], record["primitive"])
        if uses[identity] > 1:
            # One payload, one node per original instance; these are never
            # spatially merged into unrelated geometry or expanded on disk.
            bins.setdefault(("instances", *identity), [[]])[0].append(record)
            continue
        mode = source.data["materials"][record["material"]].get("alphaMode", "OPAQUE")
        eligible = cell_size > 0 and (mode != "BLEND" or merge_blend) and uses[(record["mesh"], record["primitive"])] == 1 and float(record["extents"].max())*2 <= cell_size and record["triangles"] <= cap
        key = ("merge", record["material"], tuple(math.floor(x/cell_size) for x in record["center"])) if eligible else ("single", ordinal)
        if eligible and mode == "BLEND":
            # glTF Y is up. This partitions the 03 facade by its X/Z direction;
            # it cannot replace per-triangle sorting or an OIT correctness gate.
            direction = record["center"][[0, 2]]-horizontal_center
            axis = int(np.argmax(np.abs(direction)))
            sector = axis*2+int(direction[axis] >= 0)
            key = ("glass", record["material"], key[2], sector)
        batches = bins.setdefault(key, [[]])
        if batches[-1] and sum(r["triangles"] for r in batches[-1]) + record["triangles"] > cap:
            batches.append([])
        batches[-1].append(record)
    return [batch for batches in bins.values() for batch in batches]


def prepare(config):
    """Create one immutable test GLB, retaining full triangles and source mapping."""
    source_path = pathlib.Path(config["source"])
    output = pathlib.Path(config["output"])
    work = pathlib.Path(config["workBin"])
    report_path = pathlib.Path(config["report"])
    if any(path.exists() for path in (output, work, report_path)):
        raise FileExistsError("Test outputs are immutable; select a new output path")
    for path in (output, work, report_path):
        path.parent.mkdir(parents=True, exist_ok=True)
    source_hash = sha256(source_path)
    if config.get("expectedSourceSha256", source_hash).lower() != source_hash:
        raise ValueError("Source identity differs from the frozen input")
    source = Source(source_path, config["sourceScale"])
    groups = partition(source, config["cellMeters"], config["triangleCap"], config.get("mergeBlend", False), config.get("preserveInstances", False))
    result = {"asset": {"version": "2.0", "generator": "MapZeta full-source Nanite test preparation"}, "scene": 0, "scenes": [{"nodes": []}], "nodes": [], "meshes": [], "materials": json.loads(json.dumps(source.data["materials"])), "accessors": [], "bufferViews": [], "buffers": []}
    for key in ("extensionsUsed", "extensionsRequired"):
        if key in source.data:
            result[key] = source.data[key]
    for index, material in enumerate(result["materials"]):
        material["name"] = f"MZMat{index:03d}"
    ranges = []
    instance_ranges = []
    maximum_error = 0.0
    maximum_instance_amplification = 1.0
    maximum_instance_transform_error = 0.0
    bounds_min = np.full(3, np.inf)
    bounds_max = np.full(3, -np.inf)
    with work.open("xb") as binary:
        for group_index, group in enumerate(groups):
            shared = len(group) > 1 and (group[0]["mesh"], group[0]["primitive"]) == (group[1]["mesh"], group[1]["primitive"])
            geometry_group = group[:1] if shared else group
            anchor = group[0]["center"] if len(geometry_group) == 1 else np.floor(group[0]["center"]/config["cellMeters"])*config["cellMeters"]
            vertices = sum(r["vertices"] for r in geometry_group)
            indices = sum(r["triangles"]*3 for r in geometry_group)
            output_node = len(result["nodes"])
            attribute_indices = {}
            local_min, local_max = np.full(3, np.inf), np.full(3, -np.inf)
            for semantic in ("POSITION", "NORMAL"):
                start = binary.tell()
                for record in geometry_group:
                    values = source.accessor(record["definition"]["attributes"][semantic], "VEC3", 5126)
                    for begin in range(0, len(values), BLOCK):
                        part = np.asarray(values[begin:begin+BLOCK], dtype=np.float64)
                        if not np.isfinite(part).all():
                            raise ValueError("Nonfinite source vertex data")
                        if semantic == "POSITION":
                            world = part @ record["world"][:3, :3].T + record["world"][:3, 3]
                            encoded = np.asarray(world-anchor, dtype="<f4")
                            maximum_error = max(maximum_error, float(np.abs(encoded.astype(np.float64)+anchor-world).max()))
                            local_min = np.minimum(local_min, encoded.min(axis=0))
                            local_max = np.maximum(local_max, encoded.max(axis=0))
                            bounds_min = np.minimum(bounds_min, world.min(axis=0))
                            bounds_max = np.maximum(bounds_max, world.max(axis=0))
                        else:
                            transformed = part @ record["normalMatrix"].T
                            lengths = np.linalg.norm(transformed, axis=1)
                            if np.any(lengths == 0):
                                raise ValueError("Zero source normal")
                            encoded = np.asarray(transformed/lengths[:, None], dtype="<f4")
                        binary.write(encoded.tobytes())
                view_index = len(result["bufferViews"])
                result["bufferViews"].append({"buffer": 0, "byteOffset": start, "byteLength": binary.tell()-start, "target": 34962})
                accessor = {"bufferView": view_index, "componentType": 5126, "count": vertices, "type": "VEC3"}
                if semantic == "POSITION":
                    accessor.update(min=local_min.tolist(), max=local_max.tolist())
                attribute_indices[semantic] = len(result["accessors"])
                result["accessors"].append(accessor)
            start = binary.tell()
            vertex_base = triangle_base = 0
            for record in geometry_group:
                values = source.accessor(record["definition"]["indices"], "SCALAR", 5125)
                for begin in range(0, len(values), BLOCK*3):
                    # Imported bottom geometry contains uint16 indices. Promote
                    # before adding a merged vertex offset to avoid wraparound.
                    encoded = np.array(values[begin:begin+BLOCK*3], dtype="<u4", copy=True).reshape(-1, 3)
                    if record["mirrored"]:
                        encoded[:, [1, 2]] = encoded[:, [2, 1]]
                    encoded += vertex_base
                    binary.write(encoded.tobytes())
                ranges.append({"outputMesh": group_index, "outputNode": output_node, "firstVertex": vertex_base, "vertexCount": record["vertices"], "firstTriangle": triangle_base, "triangleCount": record["triangles"], "sourceNode": record["node"], "sourceMesh": record["mesh"], "sourcePrimitive": record["primitive"], "sourceName": record["sourceName"], "sourceWorldMatrix": record["world"].reshape(-1, order="F").tolist(), "mirrored": bool(record["mirrored"])})
                vertex_base += record["vertices"]
                triangle_base += record["triangles"]
            view_index = len(result["bufferViews"])
            result["bufferViews"].append({"buffer": 0, "byteOffset": start, "byteLength": binary.tell()-start, "target": 34963})
            index_accessor = len(result["accessors"])
            result["accessors"].append({"bufferView": view_index, "componentType": 5125, "count": indices, "type": "SCALAR"})
            name = f"MZMesh{group_index:06d}"
            result["meshes"].append({"name": name, "primitives": [{"attributes": attribute_indices, "indices": index_accessor, "material": group[0]["material"], "mode": 4}]})
            result["nodes"].append({"name": name, "mesh": group_index, "translation": anchor.tolist()})
            result["scenes"][0]["nodes"].append(output_node)
            if shared:
                # The stored mesh is baked in the first instance's world frame,
                # relative to anchor. Relative node transforms reuse those exact
                # vertices, including negative scale, for every other instance.
                anchored = np.eye(4)
                anchored[:3, 3] = anchor
                from_first = np.linalg.inv(group[0]["world"]) @ anchored
                for record in group[1:]:
                    matrix = record["world"] @ from_first
                    # Source float rotations leave a small non-orthogonal
                    # residual in relative transforms. UE imports glTF as TRS;
                    # encode that same representable form explicitly and charge
                    # its vertex displacement to the existing 0.1 mm budget.
                    original_linear = matrix[:3, :3].copy()
                    left, _, right = np.linalg.svd(original_linear)
                    if np.linalg.det(left @ right) < 0:
                        left[:, -1] *= -1
                    rotation = left @ right
                    matrix[:3, :3] = rotation @ np.diag(np.diag(rotation.T @ original_linear))
                    displacement = np.abs(matrix[:3, :3]-original_linear) @ np.maximum(np.abs(local_min), np.abs(local_max))
                    maximum_instance_transform_error = max(maximum_instance_transform_error, float(displacement.max()))
                    node_index = len(result["nodes"])
                    result["nodes"].append({"name": f"{name}_Instance{node_index:06d}", "mesh": group_index, "matrix": matrix.reshape(-1, order="F").tolist()})
                    result["scenes"][0]["nodes"].append(node_index)
                    instance_ranges.append({"outputMesh": group_index, "outputNode": node_index, "sourceNode": record["node"], "sourceMesh": record["mesh"], "sourcePrimitive": record["primitive"], "sourceWorldMatrix": record["world"].reshape(-1, order="F").tolist(), "triangleCount": record["triangles"]})
                    bounds_min = np.minimum(bounds_min, record["center"]-record["extents"])
                    bounds_max = np.maximum(bounds_max, record["center"]+record["extents"])
                    maximum_instance_amplification = max(maximum_instance_amplification, float(np.abs(matrix[:3, :3]).sum(axis=1).max()))
            if group_index % 100 == 0:
                print(json.dumps({"group": group_index, "groups": len(groups), "bytesWritten": binary.tell()}), flush=True)
        length = binary.tell()
    maximum_error = maximum_error*maximum_instance_amplification+maximum_instance_transform_error
    if maximum_error > config["maximumPositionErrorMeters"]:
        raise ValueError(f"Repacking position error {maximum_error} exceeds the frozen bound")
    result["buffers"] = [{"byteLength": length}]
    metadata = json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    metadata += b" "*((-len(metadata)) % 4)
    total = 28 + len(metadata) + length
    if total > 0xffffffff:
        raise ValueError("GLB exceeds its 32-bit length contract")
    with output.open("xb") as target, work.open("rb") as binary:
        target.write(struct.pack("<5I", 0x46546c67, 2, total, len(metadata), 0x4e4f534a))
        target.write(metadata)
        target.write(struct.pack("<2I", length, 0x004e4942))
        while part := binary.read(2*1024*1024):
            target.write(part)
    report = {"status": "generated-not-ue-validated", "config": config, "sourceSha256": source_hash, "outputSha256": sha256(output), "outputBytes": total, "sourcePrimitiveInstances": len(source.records), "outputPrimitives": len(groups), "sourceTriangles": sum(r["triangles"] for r in source.records), "outputTriangles": sum(a["count"]//3 for a in result["accessors"] if a["type"] == "SCALAR"), "blendSourceInstances": sum(source.data["materials"][r["material"]].get("alphaMode") == "BLEND" for r in source.records), "blendOutputPrimitives": sum(source.data["materials"][g[0]["material"]].get("alphaMode") == "BLEND" for g in groups), "maximumPositionErrorMeters": maximum_error, "boundsMeters": [bounds_min.tolist(), bounds_max.tolist()], "sourceMaterials": source.data["materials"], "featureRanges": ranges, "featureInteractionAccepted": False, "naniteBuilt": False}
    if instance_ranges:
        report.update(outputPrimitiveInstances=len(result["nodes"]), storedTriangles=report["outputTriangles"], outputTriangles=report["outputTriangles"]+sum(r["triangleCount"] for r in instance_ranges), instanceRanges=instance_ranges)
    with report_path.open("x", encoding="utf-8") as stream:
        json.dump(report, stream, ensure_ascii=False, indent=2)
    print(json.dumps({k: v for k, v in report.items() if k not in ("config", "sourceMaterials", "featureRanges", "instanceRanges")}), flush=True)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=pathlib.Path)
    args = parser.parse_args()
    prepare(json.loads(args.config.read_text(encoding="utf-8")))
