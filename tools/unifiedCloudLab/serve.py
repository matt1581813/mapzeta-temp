"""Isolated HTTP server for MapZeta Unified Single-Layer Cloud Lab (port 41878).

Never touches production dist/ or running port 41874.
"""

from __future__ import annotations

import mimetypes
import sys
from pathlib import Path
from starlette.applications import Starlette
from starlette.responses import FileResponse, PlainTextResponse, Response
from starlette.routing import Route
import uvicorn

LAB_DIR = Path(__file__).resolve().parent
REPO_ROOT = LAB_DIR.parent.parent
BUILD_DIR = REPO_ROOT / ".tmp" / ".build" / "unifiedCloudLab"
CLOUD_ASSETS_DIR = REPO_ROOT / "src" / "render" / "features" / "volume" / "clouds" / "assets"
LAB_ASSETS_DIR = REPO_ROOT / ".tmp" / ".assets" / "unifiedCloudLab"

ASSET_MAP: dict[str, Path] = {
    "local_weather.png": CLOUD_ASSETS_DIR / "local_weather.png",
    "turbulence.png": CLOUD_ASSETS_DIR / "turbulence.png",
    "shape.bin": CLOUD_ASSETS_DIR / "shape.bin",
    "shape_detail.bin": CLOUD_ASSETS_DIR / "shape_detail.bin",
    "stbn.bin": CLOUD_ASSETS_DIR / "stbn.bin",
    "weather_noise_64.rgba8": CLOUD_ASSETS_DIR / "weather" / "weather_noise_64.rgba8",
    "hero4_256x256x96.rg8": LAB_ASSETS_DIR / "hero4_256x256x96.rg8",
    "hero4_manifest.json": LAB_ASSETS_DIR / "hero4_manifest.json",
    "nubis16_384x384x64.rgba8": LAB_ASSETS_DIR / "nubis16_384x384x64.rgba8",
    "nubis16_manifest.json": LAB_ASSETS_DIR / "nubis16_manifest.json",
    "nubis_noise_128.rgba8": LAB_ASSETS_DIR / "nubis_noise_128.rgba8",
    "ue59_synoptic_2048.png": LAB_ASSETS_DIR / "ue59_synoptic_2048.png",
    "ue59_sea_2048.png": LAB_ASSETS_DIR / "ue59_sea_2048.png",
    "ue59_bank_2048.png": LAB_ASSETS_DIR / "ue59_bank_2048.png",
    "ue59_wave_2048.png": LAB_ASSETS_DIR / "ue59_wave_2048.png",
    "ue59_veil_2048.png": LAB_ASSETS_DIR / "ue59_veil_2048.png",
    "ue59_cirrus_2048.png": LAB_ASSETS_DIR / "ue59_cirrus_2048.png",
    "ue59_high360_manifest.json": LAB_ASSETS_DIR / "ue59_high360_manifest.json",
    "global_clouds_4k.jpg": CLOUD_ASSETS_DIR / "global_clouds_4k.jpg",
    "global_weather_state_nasa_4k.png": LAB_ASSETS_DIR / "global_weather_state_nasa_4k.png",
    "global_weather_state_proc_4k.png": LAB_ASSETS_DIR / "global_weather_state_proc_4k.png",
    "esri_world_imagery_4k.png": LAB_ASSETS_DIR / "esri_world_imagery_4k.png",
}

NO_STORE_HEADERS = {
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
}

ASSET_CACHE_HEADERS = {
    "Cache-Control": "public, max-age=3600",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
}


def serve_file(path: Path, media_type: str | None = None, headers: dict[str, str] | None = None) -> Response:
    if not path.is_file():
        return PlainTextResponse(f"Not found: {path.name}", status_code=404)
    mt = media_type or mimetypes.guess_type(str(path))[0] or "application/octet-stream"
    return FileResponse(path, media_type=mt, headers=headers or NO_STORE_HEADERS)


async def index(_request) -> Response:
    return serve_file(LAB_DIR / "index.html", "text/html; charset=utf-8")


async def lab_css(_request) -> Response:
    return serve_file(LAB_DIR / "lab.css", "text/css; charset=utf-8")


async def audit_html(_request) -> Response:
    return serve_file(LAB_DIR / "audit.html", "text/html; charset=utf-8")


async def audit_css(_request) -> Response:
    return serve_file(LAB_DIR / "audit.css", "text/css; charset=utf-8")


async def build_asset(request) -> Response:
    name = request.path_params["name"]
    if "/" in name or "\\" in name or ".." in name:
        return PlainTextResponse("Bad path", status_code=400)
    target = (BUILD_DIR / name).resolve()
    if target.parent != BUILD_DIR.resolve():
        return PlainTextResponse("Forbidden", status_code=403)
    media = "application/javascript; charset=utf-8" if name.endswith(".js") else None
    return serve_file(target, media)


async def cloud_asset(request) -> Response:
    name = request.path_params["name"]
    target = ASSET_MAP.get(name)
    if target is None:
        return PlainTextResponse(f"Unknown asset: {name}", status_code=404)
    return serve_file(
        target,
        "application/octet-stream" if name.endswith((".bin", ".rgba8", ".rg8")) else None,
        ASSET_CACHE_HEADERS,
    )


async def health(_request) -> Response:
    return PlainTextResponse("ok", headers=NO_STORE_HEADERS)


async def favicon(_request) -> Response:
    return Response(status_code=204, headers=NO_STORE_HEADERS)


app = Starlette(
    routes=[
        Route("/", index),
        Route("/index.html", index),
        Route("/lab.css", lab_css),
        Route("/audit", audit_html),
        Route("/audit.html", audit_html),
        Route("/audit.css", audit_css),
        Route("/favicon.ico", favicon),
        Route("/health", health),
        Route("/build/{name:str}", build_asset),
        Route("/assets/clouds/{name:str}", cloud_asset),
    ]
)


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 41878
    print(f"UnifiedCloudLab listening on http://127.0.0.1:{port}/", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    main()
