"""Hybrid version check and safe fast-forward update API for Robonix Client."""

from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
import sys
import tomllib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.error import URLError
from urllib.request import Request as UrlRequest, urlopen

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from . import __version__

router = APIRouter()

REPO_URL = "https://github.com/syswonder/robonix-client"
CANONICAL_REMOTE_RE = re.compile(
    r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)syswonder/robonix-client(?:\.git)?/?",
    re.IGNORECASE,
)
RELEASES_API_URL = "https://api.github.com/repos/syswonder/robonix-client/releases/latest"
LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost"}
BACKEND_RESTART_SUFFIXES = (".py", ".proto")
DEP_FILES = {"pyproject.toml", "requirements.txt", "uv.lock"}
STATIC_PREFIX = "src/robonix_client/static/"


def _package_root() -> Path:
    return Path(__file__).resolve().parent


def find_repo_root(start: Path | None = None) -> Path | None:
    """Only a source install at <checkout>/src/robonix_client can update Git."""
    package = (start or _package_root()).resolve()
    root = package.parent.parent
    if package != root / "src/robonix_client" or not (root / ".git").exists():
        return None
    try:
        with (root / "pyproject.toml").open("rb") as stream:
            project = tomllib.load(stream).get("project")
    except (OSError, ValueError):
        return None
    return root if isinstance(project, dict) and project.get("name") == "robonix-client" else None


def _is_loopback_request(request: Request) -> bool:
    if request.client is None or request.url.hostname not in LOOPBACK_HOSTS:
        return False
    host = request.client.host.lower().removeprefix("::ffff:")
    return host in LOOPBACK_HOSTS


def _run_git(repo_root: Path, args: list[str], timeout: float = 15.0) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    return subprocess.run(
        ["git", *args],
        cwd=repo_root,
        env=env,
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        timeout=timeout,
        check=False,
    )


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _parse_version_tuple(raw: str) -> tuple[int, ...] | None:
    cleaned = raw.strip().lstrip("vV").split("-", 1)[0].split("+", 1)[0]
    parts = cleaned.split(".")
    if not parts or not all(part.isdigit() for part in parts):
        return None
    return tuple(int(part) for part in parts)


def _fetch_latest_release(timeout: float = 6.0) -> dict[str, Any] | None:
    req = UrlRequest(
        RELEASES_API_URL,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": f"robonix-client/{__version__}",
        },
    )
    try:
        with urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except (OSError, URLError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    tag = str(data.get("tag_name") or "").strip()
    if not tag:
        return None
    return {
        "tag": tag,
        "name": str(data.get("name") or tag).strip(),
        "url": str(data.get("html_url") or f"{REPO_URL}/releases/latest"),
        "publishedAt": str(data.get("published_at") or ""),
    }


def _git(root: Path, *args: str) -> str:
    result = _run_git(root, list(args))
    if result.returncode:
        # Git diagnostics can contain private remote URLs or local paths.
        raise RuntimeError(f"git {args[0]} failed (exit {result.returncode}). Check the repository on the host.")
    return result.stdout.rstrip("\n")


def _find_canonical_remote(repo_root: Path) -> str:
    for name in _git(repo_root, "remote").splitlines():
        if CANONICAL_REMOTE_RE.fullmatch(_git(repo_root, "remote", "get-url", "--", name)):
            return name
    return ""


def _git_metadata(root: Path) -> dict[str, Any]:
    branch = _git(root, "branch", "--show-current")
    head, short, date = _git(root, "log", "-1", "--format=%H%x1f%h%x1f%ad", "--date=short").split("\x1f")
    changes = _git(root, "status", "--porcelain", "--untracked-files=normal").splitlines()
    canonical = _find_canonical_remote(root) if branch == "main" else ""
    remote, remote_branch = canonical, "main" if canonical else ""
    if branch and not canonical:
        tracking = _git(
            root, "for-each-ref", "--count=1",
            "--format=%(upstream:remotename)%00%(upstream:remoteref)", f"refs/heads/{branch}",
        )
        remote, _, ref = tracking.partition("\0")
        if remote == "." or not ref.startswith("refs/heads/"):
            remote = ""
        else:
            remote_branch = ref.removeprefix("refs/heads/")
    return {
        "branch": branch,
        "currentSha": head,
        "commit": short,
        "commitDate": date,
        "dirty": bool(changes),
        "dirtyCount": len(changes),
        "upstream": f"{remote}/{remote_branch}" if remote and remote_branch else "",
        "remote": remote,
        "remoteBranch": remote_branch,
        "officialMain": bool(canonical),
    }


def _install_command(*, editable: bool) -> str:
    # uv-created environments usually do not include a pip executable.
    try:
        config = (Path(sys.prefix) / "pyvenv.cfg").read_text(encoding="utf-8")
    except OSError:
        config = ""
    installer = "uv pip" if re.search(r"^uv\s*=", config, re.MULTILINE) else "pip"
    args = '-e ".[audio]"' if editable else '--upgrade "robonix-client[audio]"'
    return f"{installer} install {args}"


def _changes(root: Path, head: str, target: str) -> dict[str, Any]:
    paths = _git(root, "diff", "--no-renames", "--name-only", "-z", head, target, "--").split("\0")
    changed = [path for path in paths if path]
    deps = any(Path(path).name in DEP_FILES for path in changed)
    return {
        "changedCount": len(changed),
        "frontendChanged": any(path.startswith(STATIC_PREFIX) for path in changed),
        "depsChanged": deps,
        "restartRequired": deps or any(
            path.startswith("src/robonix_client/") and path.endswith(BACKEND_RESTART_SUFFIXES)
            for path in changed
        ),
        "commandHint": _install_command(editable=True) if deps else "",
    }


def _check_git(root: Path, payload: dict[str, Any], check_remote: bool, is_local: bool) -> None:
    meta = _git_metadata(root)
    payload.update(meta)
    remote, branch = meta["remote"], meta["remoteBranch"]
    payload["updateCommand"] = "git pull --ff-only"
    if meta["officialMain"] and re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9._/-]*", remote):
        payload["updateCommand"] = f"git pull --ff-only {remote} main"
    if not meta["branch"]:
        payload["status"] = "detached"
        return
    if not meta["upstream"]:
        payload["status"] = "no_upstream"
        return
    if not check_remote:
        payload["status"] = "dirty" if meta["dirty"] else "idle"
        return

    # An explicit destination also works with single-branch fetch configurations.
    ref = f"refs/remotes/{remote}/{branch}"
    _git(root, "fetch", "--no-tags", "--quiet", "--", remote, f"+refs/heads/{branch}:{ref}")
    head = meta["currentSha"]
    target = _git(root, "rev-parse", "--verify", f"{ref}^{{commit}}")
    counts = _git(root, "rev-list", "--left-right", "--count", f"{head}...{target}").split()
    if len(counts) != 2 or not all(part.isdecimal() for part in counts):
        raise RuntimeError("Cannot compare local and remote commits.")
    ahead, behind = map(int, counts)
    payload.update(targetSha=target, aheadCount=ahead, behindCount=behind)
    if behind:
        log = _git(root, "log", "--format=%h%x1f%s%x1f%ad", "--date=short", "-n", "10", f"{head}..{target}")
        for line in log.splitlines():
            cols = line.split("\x1f", 2)
            if len(cols) == 3:
                payload["updates"].append({"sha": cols[0], "subject": cols[1], "date": cols[2]})

    if ahead and behind:
        payload["status"] = "diverged"
    elif behind:
        payload.update(_changes(root, head, target))
        payload["status"] = "dirty" if meta["dirty"] else "update_available"
        payload["canApply"] = bool(is_local and meta["officialMain"] and not meta["dirty"])
    elif ahead:
        payload["status"] = "ahead"
    else:
        payload["status"] = "dirty" if meta["dirty"] else "up_to_date"


def check_update_status(
    *,
    check_remote: bool = False,
    is_local: bool = True,
    repo_root: Path | None = None,
) -> dict[str, Any]:
    """Inspect local version/git state and optionally check remote for updates."""
    resolved_root = repo_root if repo_root is not None else find_repo_root()
    payload: dict[str, Any] = {
        "version": __version__,
        "mode": "git" if resolved_root is not None else "package",
        "repoUrl": REPO_URL,
        "branch": "",
        "commit": "",
        "commitDate": "",
        "dirty": False,
        "dirtyCount": 0,
        "upstream": "",
        "remote": "",
        "aheadCount": 0,
        "behindCount": 0,
        "updates": [],
        "latestRelease": None,
        "releaseUrl": "",
        "status": "package" if resolved_root is None else "idle",
        "canApply": False,
        "updateCommand": _install_command(editable=False) if resolved_root is None else "",
        "targetSha": "",
        "currentSha": "",
        "checkedAt": _utc_now_iso() if check_remote else "",
        "error": "",
    }

    if resolved_root is None:
        if check_remote:
            release = _fetch_latest_release()
            if release:
                payload["latestRelease"] = release["tag"]
                payload["releaseUrl"] = release["url"]
                current_t = _parse_version_tuple(__version__)
                latest_t = _parse_version_tuple(release["tag"])
                if current_t is None or latest_t is None:
                    payload.update(status="error", error="Cannot compare the installed and published versions.")
                else:
                    payload["status"] = "update_available" if latest_t > current_t else "up_to_date"
            else:
                payload["status"] = "error"
                payload["error"] = "Unable to reach GitHub Releases."
        return payload

    try:
        _check_git(resolved_root, payload, check_remote, is_local)
    except subprocess.TimeoutExpired:
        payload.update(status="error", error="Timed out while checking the repository.")
    except OSError:
        payload.update(status="error", error="Cannot run Git. Check the installation and repository.")
    except (RuntimeError, ValueError) as exc:
        payload.update(status="error", error=str(exc))
    return payload


def apply_git_update(*, expected_head: str, target_sha: str, repo_root: Path | None = None) -> dict[str, Any]:
    """Use the commit fetched during preview. Never merge a client-supplied ref."""
    root = repo_root if repo_root is not None else find_repo_root()
    if root is None:
        raise ValueError("This installation is not running from a client git checkout.")
    meta = _git_metadata(root)
    if not meta["officialMain"]:
        raise ValueError("One-click update requires main with the official client remote.")
    if meta["dirty"]:
        raise ValueError("Working tree has uncommitted changes. Commit or stash them before updating.")
    head = meta["currentSha"]
    target = _git(root, "rev-parse", "--verify", f"refs/remotes/{meta['remote']}/main^{{commit}}")
    if head != expected_head or target != target_sha:
        raise ValueError("The local or upstream commit changed. Check for updates again.")
    if head == target or _git(root, "merge-base", head, target) != head:
        raise ValueError("No fast-forward update is available. Check for updates again.")
    changes = _changes(root, head, target)
    _git(root, "merge", "--ff-only", target)
    return {
        "ok": True,
        "updated": True,
        "before": head[:7],
        "after": target[:7],
        **changes,
    }


class UpdateRequest(BaseModel):
    expectedHead: str
    targetSha: str


@router.get("/api/update/status")
async def update_status_endpoint(request: Request, check: int = 0) -> dict[str, Any]:
    is_local = _is_loopback_request(request)
    return await asyncio.to_thread(check_update_status, check_remote=bool(check), is_local=is_local)


@router.post("/api/update/apply")
async def update_apply_endpoint(request: Request, update: UpdateRequest) -> dict[str, Any]:
    origin = f"{request.url.scheme}://{request.url.netloc}"
    if not _is_loopback_request(request) or request.headers.get("origin") != origin:
        raise HTTPException(status_code=403, detail="Update from the local client page or run robonix-client update.")
    try:
        return await asyncio.to_thread(
            apply_git_update, expected_head=update.expectedHead, target_sha=update.targetSha,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(status_code=504, detail="Update timed out. Check repository status.") from exc
    except OSError as exc:
        raise HTTPException(status_code=502, detail="Cannot run Git on the host.") from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
