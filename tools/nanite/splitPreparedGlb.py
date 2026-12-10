"""Split an already verified test GLB into bounded, byte-preserving UE imports.

No geometry is split or simplified. Default selection retains every primitive;
an explicit alpha-mode selection can reuse existing opaque UE assets. UE imports
each part in a fresh process to release build memory.
"""
import argparse
import copy
import hashlib
import json
import pathlib
import struct


def split(source, output, limit, alpha_mode=None):
    if output.exists():
        raise FileExistsError("Select a new immutable import batch directory")
    output.mkdir(parents=True)
    with source.open("rb") as stream:
        header = struct.unpack("<5I", stream.read(20))
        doc = json.loads(stream.read(header[3]))
        stream.read(8)
        bin_offset = stream.tell()
        if any("mesh" not in n or n.get("children") for n in doc["nodes"]):
            raise ValueError("Expected the prepared flat mesh-node layout")
        mesh_nodes = [[] for _ in doc["meshes"]]
        for node in doc["nodes"]:
            mesh_nodes[node["mesh"]].append(node)
        partitions, current, byte_count = [], [], 0
        selected_count = 0
        for index, mesh in enumerate(doc["meshes"]):
            primitive = mesh["primitives"][0]
            if alpha_mode is not None and doc["materials"][primitive["material"]].get("alphaMode", "OPAQUE") != alpha_mode:
                continue
            selected_count += 1
            accessors = list(primitive["attributes"].values())+[primitive["indices"]]
            size = sum(doc["bufferViews"][doc["accessors"][a]["bufferView"]]["byteLength"] for a in accessors)
            if size > limit:
                raise ValueError("One prepared primitive exceeds the admitted import limit")
            if current and byte_count+size > limit:
                partitions.append(current)
                current, byte_count = [], 0
            current.append(index)
            byte_count += size
        if current:
            partitions.append(current)
        if not partitions:
            raise ValueError("No prepared primitives match the requested selection")
        reports = []
        for part_index, indices in enumerate(partitions):
            part = {k: copy.deepcopy(doc[k]) for k in ("asset", "materials")}
            for key in ("extensionsUsed", "extensionsRequired"):
                if key in doc:
                    part[key] = doc[key]
            part.update(scene=0, scenes=[{"nodes": []}], nodes=[], meshes=[], accessors=[], bufferViews=[])
            copies, byte_count, triangles = [], 0, 0
            for local_index, original_index in enumerate(indices):
                mesh = copy.deepcopy(doc["meshes"][original_index])
                primitive = mesh["primitives"][0]
                for semantic in [*primitive["attributes"], "indices"]:
                    old_index = primitive["indices"] if semantic == "indices" else primitive["attributes"][semantic]
                    accessor = copy.deepcopy(doc["accessors"][old_index])
                    view = copy.deepcopy(doc["bufferViews"][accessor["bufferView"]])
                    copies.append((bin_offset+view["byteOffset"], view["byteLength"]))
                    view["byteOffset"] = byte_count
                    byte_count += view["byteLength"]
                    accessor["bufferView"] = len(part["bufferViews"])
                    new_index = len(part["accessors"])
                    part["bufferViews"].append(view)
                    part["accessors"].append(accessor)
                    if semantic == "indices":
                        primitive["indices"] = new_index
                        triangles += accessor["count"]//3
                    else:
                        primitive["attributes"][semantic] = new_index
                for original_node in mesh_nodes[original_index]:
                    node = copy.deepcopy(original_node)
                    node["mesh"] = local_index
                    part["scenes"][0]["nodes"].append(len(part["nodes"]))
                    part["nodes"].append(node)
                part["meshes"].append(mesh)
            part["buffers"] = [{"byteLength": byte_count}]
            metadata = json.dumps(part, ensure_ascii=False, separators=(",", ":")).encode()
            metadata += b" "*((-len(metadata)) % 4)
            destination = output/f"part{part_index:02d}.glb"
            expected_hash = hashlib.sha256()
            with destination.open("xb") as target:
                target.write(struct.pack("<5I", 0x46546c67, 2, 28+len(metadata)+byte_count, len(metadata), 0x4e4f534a))
                target.write(metadata)
                target.write(struct.pack("<2I", byte_count, 0x004e4942))
                for offset, length in copies:
                    stream.seek(offset)
                    remaining = length
                    while remaining:
                        data = stream.read(min(remaining, 2*1024*1024))
                        if not data:
                            raise EOFError("Source geometry range was truncated")
                        target.write(data)
                        expected_hash.update(data)
                        remaining -= len(data)
            actual_hash = hashlib.sha256()
            with destination.open("rb") as target:
                target.seek(28+len(metadata))
                while data := target.read(2*1024*1024):
                    actual_hash.update(data)
            if expected_hash.digest() != actual_hash.digest():
                raise RuntimeError("Split geometry BIN differs from its source ranges")
            reports.append({"file": str(destination.resolve()), "primitives": len(indices), "instances": len(part["nodes"]), "triangles": triangles, "binBytes": byte_count, "binSha256": actual_hash.hexdigest(), "originalMeshIndices": indices})
        report = {"status": "byte-preserving-import-split", "source": str(source.resolve()), "maximumBinBytes": limit, "selectionAlphaMode": alpha_mode, "parts": reports, "primitives": sum(p["primitives"] for p in reports), "triangles": sum(p["triangles"] for p in reports)}
        if report["primitives"] != selected_count:
            raise RuntimeError("Import split lost source primitives")
        (output/"manifest.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(json.dumps({"parts": len(reports), "primitives": report["primitives"], "triangles": report["triangles"], "largestBinBytes": max(p["binBytes"] for p in reports)}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=pathlib.Path)
    parser.add_argument("output", type=pathlib.Path)
    parser.add_argument("--maximum-bin-bytes", type=int, default=128*1024*1024)
    parser.add_argument("--alpha-mode", choices=("OPAQUE", "MASK", "BLEND"))
    args = parser.parse_args()
    split(args.source, args.output, args.maximum_bin_bytes, args.alpha_mode)
