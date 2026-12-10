"""Verify saved native runs, pixels and original inputs without launching UE."""
import argparse
import hashlib
import json
import struct
from pathlib import Path

import numpy as np
from PIL import Image


def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("evidence", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--paired-capture", action="store_true", help="Verify the separately frozen two-run matched-warmup pair")
    mode.add_argument("--canonical-capture", action="store_true", help="Verify one canonical candidate against the explicitly bound accepted source capture")
    mode.add_argument("--full-segment", action="store_true", help="Verify the independently frozen complete03 source/canonical candidate pair")
    mode.add_argument("--streaming-capture", action="store_true", help="Verify the range-addressed full03 candidate against its bound accepted source capture")
    args = parser.parse_args()
    root = args.evidence.resolve()
    manifest = load(root / "encoded/manifest.json")
    config = load(root / "config.json")
    raw_directory = Path(config["rawDirectory"]) if args.streaming_capture else root / "raw"
    raw = load(raw_directory / "manifest.json")
    complete_segment = args.full_segment or args.streaming_capture
    expected_meshes = len(config["sourceMeshes"]) if complete_segment else 3
    assert len(manifest["meshes"]) == len(raw["meshes"]) == expected_meshes
    assert manifest["meshes"] == raw["meshes"]
    groups = []
    for mesh in manifest["meshes"]:
        prefix = mesh["positions"].split(".", 1)[0] + "."
        blocks = [b for b in manifest["blocks"] if b["id"].startswith(prefix)]
        groups.append({"source": mesh["sourceMesh"], "nanite": mesh["nanite"], "rawBytes": sum(b["byteLength"] for b in blocks), "meshoptBytes": sum(b["storedByteLength"] for b in blocks)})
    matched_capture = args.paired_capture or args.canonical_capture or complete_segment
    candidate_capture = root / ("candidate-capture" if matched_capture else "candidate-corrected-capture")
    source_capture = Path(config["sourceCapture"]) if args.canonical_capture or complete_segment else root / "source-capture"
    pixels = []
    for name in ("front00000.png", "side00000.png"):
        source = np.asarray(Image.open(source_capture / name).convert("RGBA"))
        candidate = np.asarray(Image.open(candidate_capture / name).convert("RGBA"))
        assert source.shape == candidate.shape == (1440, 2560, 4)
        delta = np.abs(source.astype(np.int16) - candidate.astype(np.int16))
        source_nonblack = int(np.any(source[:, :, :3], axis=2).sum())
        candidate_nonblack = int(np.any(candidate[:, :, :3], axis=2).sum())
        pixels.append({"view": name, "maximumChannelDifference": int(delta.max()), "changedPixels": int(np.any(delta, axis=2).sum()), "pixelsOver2": int(np.any(delta > 2, axis=2).sum()), "sourceNonblackPixels": source_nonblack, "candidateNonblackPixels": candidate_nonblack, "passed": bool(delta.max() <= 2 and source_nonblack > 1000 and candidate_nonblack > 1000)})
    routing = load(candidate_capture / "completion.json")
    expected_nanite = config["expectedNanite"] if complete_segment else 1
    expected_ordinary = config["expectedOrdinary"] if complete_segment else 2
    route_passed = routing["naniteProxies"] == expected_nanite and routing["ordinaryProxies"] == expected_ordinary and routing["originalGeometryLoaded"] is False
    original = load(root.parent / "2026-11-12-nine-default/performance-source-identity.json")
    changes = []
    for row in original["files"]:
        file = Path(row["path"])
        digest = hashlib.sha256()
        with file.open("rb") as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(chunk)
        if file.stat().st_size != row["bytes"] or digest.hexdigest().lower() != row["sha256"].lower():
            changes.append(str(file))
    result = {"status": "partial-failed-front-pixel-gate-native-budget-terminal", "package": load(root / "encoded/packResults.json"), "perMesh": groups, "routingPassed": route_passed, "pixels": pixels, "visualPassed": all(p["passed"] for p in pixels), "originalFilesChecked": len(original["files"]), "originalFilesChanged": changes, "nativeRuns": 2 if args.paired_capture else 3, "warmupFix": "natively exercised in both matched capture runs" if args.paired_capture else "capture-only source correction compiled successfully in build-warmup-run; not natively run", "notRun": ["actual WebGPU consumer", "HTTP demand streaming", "semantic meshopt export", "UV-removal ablation", "Zstandard candidate", "complete03/nine-segment acceptance", "FPS/decoder timing acceptance"]}
    passed = route_passed and not changes and result["visualPassed"]
    if matched_capture:
        captures = []
        for directory in (source_capture, candidate_capture):
            for view in ("front", "side"):
                state = load(directory / f"{view}-capture-state.json")
                captures.append({"capture": f"{directory.name}/{view}", **state})
        boundary_passed = all(state["framesSinceViewChange"] >= 64 and state["warmWallSeconds"] >= 8 for state in captures)
        if not complete_segment:
            previous = root.parent / "2026-11-12-streaming-format-small/raw"
            previous_manifest = load(previous / "manifest.json")
            previous_blocks = {block["id"]: block for block in previous_manifest["blocks"]}
            changed_blocks = []
            for block in raw["blocks"]:
                if block["id"] not in previous_blocks:
                    changed_blocks.append("added:" + block["id"])
                    continue
                before = (previous / previous_blocks[block["id"]]["file"]).read_bytes()
                after = (root / "raw" / block["file"]).read_bytes()
                if before != after:
                    changed_blocks.append(block["id"])
            prior_export_equal = raw["meshes"] == previous_manifest["meshes"] and not changed_blocks and len(raw["blocks"]) == len(previous_blocks)
            result.update({"priorRawMeshMetadataEqual": raw["meshes"] == previous_manifest["meshes"], "priorRawBlockChanges": changed_blocks, "priorRawExportEqual": prior_export_equal})
        run_directories = ("candidate-run",) if args.canonical_capture or args.streaming_capture else ("source-run", "candidate-run")
        runs = [load(root / directory / "run.json") for directory in run_directories]
        native_completed = all(run["status"] == "completed" and run["exitCode"] == 0 for run in runs)
        result.update({"captures": captures, "captureBoundaryPassed": boundary_passed, "nativeCompleted": native_completed})
        # Cross-process CPU hierarchy bytes contain runtime GPU relocations.
        # Keep that comparison diagnostic; exact source/package equality above
        # and original input hashes remain the required identity checks.
        passed = passed and boundary_passed and native_completed
        result["status"] = "passed-paired-visual-gate-native-budget-terminal" if passed else "failed-paired-visual-gate-native-budget-terminal"
    if args.canonical_capture:
        assert manifest["prototypeVersion"] == 2
        assert manifest["rootReferenceEncoding"] == "node-child-resource-page-cluster-u32le-v1"
        block_directory = {block["id"]: block for block in manifest["blocks"]}
        root_references = sum(block_directory[mesh["hierarchyRootReferences"]]["byteLength"] // 16 for mesh in manifest["meshes"] if mesh["nanite"])
        installed = routing["canonicalRootReferencesInstalled"] and routing["installedRootReferenceCount"] == root_references
        baseline_identity = load(root / "baseline-capture-identity.json")
        baseline_bound = all(hashlib.sha256(Path(row["path"]).read_bytes()).hexdigest().lower() == row["sha256"].lower() for row in baseline_identity["files"])
        canonical_results = load(root / "codec-tests-attempt1/canonicalization-results.json")
        stable = canonical_results["identicalCanonicalPackages"] and canonical_results["identicalEncodedPackages"]
        result.update({"nativeRuns": 1, "sourceBaselineReused": True, "sourceBaseline": str(source_capture), "baselineIdentityPassed": baseline_bound, "canonicalRootReferencesInstalled": installed, "rootReferenceCount": root_references, "stableCanonicalPackages": stable, "warmupFix": "same capture fixture as accepted source baseline; candidate natively captured after actual frame progress"})
        passed = passed and installed and baseline_bound and stable
        result["status"] = "passed-canonical-visual-gate-native-budget-terminal" if passed else "failed-canonical-visual-gate-native-budget-terminal"
    if complete_segment:
        assert manifest["prototypeVersion"] == (3 if args.streaming_capture else 2)
        assert manifest["rootReferenceEncoding"] == "node-child-resource-page-cluster-u32le-v1"
        source_raw = Path(config["sourceRawDirectory"]) if args.streaming_capture else root / "source-raw"
        source_manifest = load(source_raw / "manifest.json")
        admitted_meshes = [{key: value for key, value in mesh.items() if key != "hierarchyRootReferences"} for mesh in raw["meshes"]]
        metadata_equal = admitted_meshes == source_manifest["meshes"]
        coverage_equal = sorted(mesh["sourceMesh"] for mesh in admitted_meshes) == sorted(config["sourceMeshes"])
        canonical_blocks = {block["id"]: block for block in raw["blocks"]}
        hierarchy_owners = {mesh["HierarchyNodes"]: mesh for mesh in raw["meshes"] if mesh["nanite"]}
        changed_geometry = []
        root_references = 0
        for block in source_manifest["blocks"]:
            before = bytearray((source_raw / block["file"]).read_bytes())
            after = (raw_directory / canonical_blocks[block["id"]]["file"]).read_bytes()
            if block["id"] in hierarchy_owners:
                mesh = hierarchy_owners[block["id"]]
                table = (raw_directory / canonical_blocks[mesh["hierarchyRootReferences"]]["file"]).read_bytes()
                for node, child, page, cluster in struct.iter_unpack("<IIII", table):
                    struct.pack_into("<I", before, node * 240 + 140 + child * 16, 0xffffffff)
                    root_references += 1
            if before != after:
                changed_geometry.append(block["id"])
        installed = routing["canonicalRootReferencesInstalled"] and routing["installedRootReferenceCount"] == root_references
        materials_equal = routing["importedMaterialCount"] == config["expectedMaterials"]
        source_routing = load(source_capture / "completion.json")
        source_routes_equal = source_routing["actors"] == expected_meshes and source_routing["naniteProxies"] == expected_nanite and source_routing["ordinaryProxies"] == expected_ordinary
        root_only = sum(1 for mesh in admitted_meshes if mesh["nanite"] and not mesh["stream"])
        result.update({"nativeRuns": 2, "sourceBaselineReused": False, "componentCount": expected_meshes, "sourceMetadataEqual": metadata_equal, "componentCoverageEqual": coverage_equal, "canonicalGeometryChanges": changed_geometry, "rootReferenceCount": root_references, "canonicalRootReferencesInstalled": installed, "importedMaterialCount": routing["importedMaterialCount"], "sharedMaterialCountPassed": materials_equal, "sourceRoutingPassed": source_routes_equal, "rootOnlyMeshCount": root_only, "warmupFix": "source and canonical candidate freshly captured using identical frame-progress warmup"})
        passed = passed and metadata_equal and coverage_equal and not changed_geometry and installed and materials_equal and source_routes_equal
        result["status"] = "passed-full03-visual-gate-native-budget-terminal" if passed else "failed-full03-visual-gate-native-budget-terminal"
        result["notRun"].remove("complete03/nine-segment acceptance")
        result["notRun"].append("nine-segment acceptance")
    if args.streaming_capture:
        exact = load(root / "exact-reconstruction.json")
        http = load(root / "http-range-results.json")
        baseline = load(root / "baseline-capture-identity.json")
        baseline_bound = all(hashlib.sha256(Path(row["path"]).read_bytes()).hexdigest().lower() == row["sha256"].lower() for row in baseline["files"])
        chunk_reads = routing["detailChunksRead"] == exact["chunks"] == 2771
        chunk_bytes = routing["detailEncodedBytesRead"] == exact["containerBytes"]
        transport_passed = exact["streamsExact"] and exact["nonstreamCodecBytesExact"] and http["rawBytesExact"] and http["rangeFaultsRejected"] and http["corruptRejected"] and http["cancellationAndRevisit"] and http["memoryBound"] and http["concurrencyBound"]
        result.update({"nativeRuns": 1, "sourceBaselineReused": True, "sourceBaseline": str(source_capture), "baselineIdentityPassed": baseline_bound, "actualDetailChunksRead": routing["detailChunksRead"], "actualDetailEncodedBytesRead": routing["detailEncodedBytesRead"], "detailRangeReadsPassed": chunk_reads and chunk_bytes, "transportTestsPassed": transport_passed, "warmupFix": "accepted full03 source baseline reused with SHA binding; range candidate newly captured"})
        passed = passed and baseline_bound and chunk_reads and chunk_bytes and transport_passed
        result["status"] = "passed-chunked-full03-visual-gate-native-budget-terminal" if passed else "failed-chunked-full03-visual-gate-native-budget-terminal"
        result["notRun"].remove("HTTP demand streaming")
        result["notRun"].append("cloud/renderer demand streaming")
    (root / "verification.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    # A successful diagnostic process must not hide the saved visual failure.
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
