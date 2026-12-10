"""Audit existing compositor PNGs without starting a renderer or altering evidence.

The first browser capture accidentally included different DOM labels. Preserve its
failure and prove the observed differences' exact bounds independently. This is
not a replacement for the future raw-canvas screenshot gate.
"""
import hashlib
import json
from pathlib import Path
import sys
from PIL import Image, ImageChops


def main(directory: str) -> None:
    """Compare the three saved pairs; write a separate SHA-bound supplemental audit."""
    root = Path(directory).resolve(strict=True)
    pairs = []
    for pose in ("front", "side", "restored"):
        native = root / f"native-{pose}.png"
        oracle = root / f"oracle-{pose}.png"
        with Image.open(native) as first, Image.open(oracle) as second:
            assert first.size == second.size == (2560, 1440)
            diff = ImageChops.difference(first.convert("RGBA"), second.convert("RGBA"))
            bounds = diff.getbbox(alpha_only=False)
            # DOM label is at y=8..43 in the saved frames; compare all remaining pixels.
            outside = diff.crop((0, 50, first.width, first.height))
            maximum = max(channel[1] for channel in outside.getextrema())
            assert maximum == 0
            assert bounds is None or (bounds[1] >= 8 and bounds[3] <= 43)
            pairs.append({"pose": pose, "dimensions": first.size,
                          "allDifferenceBounds": bounds, "outsideLabelMaximum": maximum,
                          "nativeSHA256": hashlib.sha256(native.read_bytes()).hexdigest(),
                          "oracleSHA256": hashlib.sha256(oracle.read_bytes()).hexdigest()})
    report = {"method": "Independent saved-PNG audit; images unchanged, original browser failure retained. Top50px DOM label excluded; no new GPU run.",
              "pairs": pairs}
    (root / "saved-image-audit.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf8")
    print(json.dumps(report))


if __name__ == "__main__":
    main(sys.argv[1])
