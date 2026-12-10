"""Review the finite native pair against frozen image and timing gates."""
import argparse
import hashlib
import json
import pathlib

import numpy as np
from PIL import Image, ImageDraw


def summarize(root):
    summaries = {name: json.loads((root/(name+"-capture")/"summary.json").read_text(encoding="utf-8-sig")) for name in ("baseline", "candidate")}
    result = {"scope": "One complete03 Unlit/AAoff Native model pair, not shared-format streaming or final nine-model acceptance", "windows": {name: item["windows"] for name, item in summaries.items()}, "images": {}, "errors": {name: item["errors"] for name, item in summaries.items()}, "sourceIdentity": {}}
    identity = json.loads((root/"native-pair-source-identity.json").read_text(encoding="utf-8"))
    for name, recorded in identity.items():
        file = pathlib.Path(name)
        result["sourceIdentity"][name] = file.stat().st_size == recorded["bytes"] and hashlib.sha256(file.read_bytes()).hexdigest() == recorded["sha256"]
    contact = Image.new("RGB", (1280, 3*390), "#151a20")
    draw = ImageDraw.Draw(contact)
    for row, view in enumerate(("view", "side", "back")):
        images = []
        for name in ("baseline", "candidate"):
            capture = root/(name+"-capture")
            complete = json.loads((capture/"capture-complete.json").read_text(encoding="utf-8"))
            if complete["screenshotViews"] != 3:
                raise ValueError("Native driver did not complete all planned views")
            image = Image.open(capture/(view+"00000.png")).convert("RGBA")
            expected = tuple(summaries[name]["actualDimensions"])
            if image.size != expected:
                raise ValueError("Native screenshot extent changed")
            images.append(image)
        if images[0].size != images[1].size:
            raise ValueError("Pair dimensions differ")
        a, b = [np.asarray(image, dtype=np.int16) for image in images]
        difference = np.abs(a-b)
        coverage_a = np.any(a[:, :, :3] > 2, axis=2)
        coverage_b = np.any(b[:, :, :3] > 2, axis=2)
        result["images"][view] = {"dimensions": images[0].size, "maximumChannelDifference": int(difference.max()), "meanAbsoluteChannelDifference": float(difference.mean()), "pixelsChanged": int(np.any(difference != 0, axis=2).sum()), "pixelsAbove2": int(np.any(difference > 2, axis=2).sum()), "foregroundMaskDifference": int(np.count_nonzero(coverage_a != coverage_b)), "frozenPixelGatePassed": bool(difference.max() <= 2)}
        for column, image in enumerate(images):
            label = "Baseline: 1664 glass components" if column == 0 else "Candidate: 24 glass regions"
            draw.text((column*640+12, row*390+8), view+" | "+label, fill="#ffffff")
            contact.paste(image.convert("RGB").resize((640, 360)), (column*640, row*390+30))
    result["allPixelGatesPassed"] = all(v["frozenPixelGatePassed"] for v in result["images"].values())
    result["allSourceIdentitiesPreserved"] = all(result["sourceIdentity"].values())
    result["nativeErrorsAbsent"] = all(not item for item in result["errors"].values())
    result["candidate240TimingCriterion"] = all(v["exploratory240Criterion"] for v in summaries["candidate"]["windows"].values())
    result["status"] = "finite-pair-measured-review-complete"
    result["limitations"] = ["One ordered pair; no statistical long-tail claim.", "Source geometry is equivalent; transparent primitive sorting can change after grouping.", "Opaque meshes are the same asset references; UE rebuilt DDC on initial preparation load.", "No per-stage GPU/CPU-thread timing in these light captures.", "Front/side/back static views and timed orbit do not prove every transparency or picking/editing case.", "No UE/Web shared-package readback, HTTP streaming, nine-segment HDR/TAA or physical presentation acceptance."]
    with (root/"comparison.json").open("x", encoding="utf-8") as stream:
        json.dump(result, stream, indent=2)
    contact.save(root/"front-side-back-comparison.png")
    print(json.dumps({"images": result["images"], "allPixelGatesPassed": result["allPixelGatesPassed"], "allSourceIdentitiesPreserved": result["allSourceIdentitiesPreserved"], "candidate240TimingCriterion": result["candidate240TimingCriterion"]}))
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=pathlib.Path)
    summarize(parser.parse_args().root)
