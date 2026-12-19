"""Isolated HTTP server for MapZeta Clean-Slate Local Cloud Lab (port 41910)."""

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
BUILD_DIR = REPO_ROOT / ".tmp" / ".build" / "localCloudLab"

NO_STORE_HEADERS = {
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
}


def serve_file(path: Path, media_type: str | None = None) -> Response:
    if not path.is_file():
        return PlainTextResponse(f"Not found: {path.name}", status_code=404)
    mt = media_type or mimetypes.guess_type(str(path))[0] or "application/octet-stream"
    return FileResponse(path, media_type=mt, headers=NO_STORE_HEADERS)


async def index(_request) -> Response:
    return serve_file(LAB_DIR / "index.html", "text/html; charset=utf-8")


async def build_asset(request) -> Response:
    name = request.path_params["name"]
    if "/" in name or "\\" in name or ".." in name:
        return PlainTextResponse("Bad path", status_code=400)
    target = (BUILD_DIR / name).resolve()
    if target.parent != BUILD_DIR.resolve():
        return PlainTextResponse("Forbidden", status_code=403)
    media = "application/javascript; charset=utf-8" if name.endswith(".js") else None
    return serve_file(target, media)


async def health(_request) -> Response:
    return PlainTextResponse("ok", headers=NO_STORE_HEADERS)


async def favicon(_request) -> Response:
    return Response(status_code=204, headers=NO_STORE_HEADERS)


app = Starlette(
    routes=[
        Route("/", index),
        Route("/index.html", index),
        Route("/health", health),
        Route("/favicon.ico", favicon),
        Route("/build/{name:str}", build_asset),
    ]
)


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 41910
    print(f"LocalCloudLab listening on http://127.0.0.1:{port}/", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    main()
