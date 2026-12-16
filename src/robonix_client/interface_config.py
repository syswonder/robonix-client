from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from threading import RLock
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from .gateway_api import require_same_origin

router = APIRouter(prefix="/api/interface-config")
_lock = RLock()


class InterfaceConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(default=1, ge=1, le=1)
    perception: dict[str, dict[str, Any]] = Field(default_factory=dict, max_length=200)
    controls: dict[str, dict[str, Any]] = Field(default_factory=dict, max_length=200)


class InterfaceChange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    section: Literal["perception"]
    key: str = Field(min_length=1, max_length=4096)
    value: dict[str, Any] | None
    if_missing: bool = False


def _read(path: Path) -> dict:
    if not path.exists():
        return InterfaceConfig().model_dump()
    if path.stat().st_size > 1024 * 1024:
        raise ValueError("Configuration exceeds 1 MiB")
    return InterfaceConfig.model_validate_json(path.read_text(encoding="utf-8")).model_dump()


def _write(path: Path, value: dict):
    value = InterfaceConfig.model_validate(value).model_dump()
    data = json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2)
    if len(data.encode("utf-8")) > 1024 * 1024:
        raise HTTPException(413, "Configuration exceeds 1 MiB")
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                         prefix=".interface-config-", delete=False) as out:
            temporary = Path(out.name)
            out.write(data)
        os.replace(temporary, path)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


@router.get("")
def get_config(request: Request):
    try:
        with _lock:
            return _read(request.app.state.interface_config_path())
    except (OSError, ValueError) as exc:
        raise HTTPException(500, "Could not read interface configuration") from exc


@router.put("")
def put_config(request: Request, body: InterfaceConfig):
    require_same_origin(request, "interface configuration")
    try:
        with _lock:
            path = request.app.state.interface_config_path()
            data = body.model_dump()
            if "controls" not in body.model_fields_set:
                data["controls"] = _read(path)["controls"]
            _write(path, data)
        return data
    except (OSError, ValueError) as exc:
        raise HTTPException(500, "Could not save interface configuration") from exc


@router.patch("")
def patch_config(request: Request, body: InterfaceChange):
    require_same_origin(request, "interface configuration")
    try:
        with _lock:
            path = request.app.state.interface_config_path()
            data = _read(path)
            entries = data[body.section]
            if not body.if_missing or body.key not in entries:
                if body.value is None:
                    entries.pop(body.key, None)
                else:
                    entries[body.key] = body.value
                _write(path, data)
            return data
    except (OSError, ValueError) as exc:
        raise HTTPException(500, "Could not save interface configuration") from exc


@router.post("/import")
def import_config(request: Request, body: InterfaceConfig):
    require_same_origin(request, "interface configuration")
    try:
        with _lock:
            path = request.app.state.interface_config_path()
            data = _read(path)
            incoming = body.model_dump()
            data["perception"].update(incoming["perception"])
            _write(path, data)
            return data
    except (OSError, ValueError) as exc:
        raise HTTPException(500, "Could not import interface configuration") from exc
