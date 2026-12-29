"""The nightly copies of the memory for the app, which keeps them on its own computer: a copy on the same disk does not help
when the disk dies. service/backup.py makes them."""

import hashlib
import os
from pathlib import Path
import re

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse

from .config import COPIES

NAME = re.compile(r"ledgewick-\d{4}-\d\d-\d\d\.tar\.gz")


def init_copies_routes(folder: Path = COPIES) -> APIRouter:
    router = APIRouter()

    def only_the_app(request: Request) -> None:
        """Everything she knows is in a copy: no page in a browser gets it, whatever the settings allow."""
        if "x-ledgewick-app" not in request.headers:
            raise HTTPException(403)

    @router.get("/copies")
    def newest(request: Request) -> dict:
        only_the_app(request)
        copies = sorted(p for p in folder.glob("ledgewick-*.tar.gz") if NAME.fullmatch(p.name)) if os.access(folder, os.R_OK) else []
        if not copies:
            return {}
        with copies[-1].open("rb") as file:
            checksum = hashlib.file_digest(file, "sha256").hexdigest()
        return {"name": copies[-1].name, "size": copies[-1].stat().st_size, "sha256": checksum}

    @router.get("/copies/{name}")
    def copy(name: str, request: Request) -> FileResponse:
        only_the_app(request)
        if not NAME.fullmatch(name) or not (folder / name).is_file():
            raise HTTPException(404)
        return FileResponse(folder / name)

    return router
