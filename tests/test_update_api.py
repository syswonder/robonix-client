from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from robonix_client import update_api
from robonix_client.cli import _run_update_cli
from robonix_client.update_api import apply_git_update, check_update_status, router


def _git(cwd: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", *args],
        cwd=cwd,
        check=True,
        text=True,
        capture_output=True,
    )
    return res.stdout.strip()


class UpdateApiTests(unittest.TestCase):
    def _make_repo_pair(self, root: Path) -> tuple[Path, Path]:
        remote = root / "remote.git"
        work = root / "work"
        _git(root, "init", "--bare", "-b", "main", str(remote))
        _git(root, "clone", str(remote), str(work))
        _git(work, "config", "user.name", "Tester")
        _git(work, "config", "user.email", "tester@example.com")
        (work / "src/robonix_client/static").mkdir(parents=True)
        (work / "src/robonix_client/static/index.html").write_text("v1\n", encoding="utf-8")
        (work / "src/robonix_client/app.py").write_text("# v1\n", encoding="utf-8")
        (work / "pyproject.toml").write_text("[project]\nname='robonix-client'\n", encoding="utf-8")
        _git(work, "add", ".")
        _git(work, "commit", "-m", "initial")
        _git(work, "push", "-u", "origin", "main")
        return remote, work

    def _push_remote_commit(self, root: Path, remote: Path, rel_path: str, content: str, message: str) -> None:
        other = root / "other"
        if not other.exists():
            _git(root, "clone", str(remote), str(other))
            _git(other, "config", "user.name", "Upstream")
            _git(other, "config", "user.email", "upstream@example.com")
        target = other / rel_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        _git(other, "add", rel_path)
        _git(other, "commit", "-m", message)
        _git(other, "push", "origin", "main")

    @staticmethod
    def _apply(work, status):
        return apply_git_update(
            repo_root=work, expected_head=status["currentSha"], target_sha=status["targetSha"],
        )

    def test_up_to_date_and_behind_and_static_apply(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, patch.object(update_api, "_find_canonical_remote", return_value="origin"):
            root = Path(tmp)
            remote, work = self._make_repo_pair(root)

            status = check_update_status(check_remote=True, is_local=True, repo_root=work)
            self.assertEqual(status["status"], "up_to_date")
            self.assertEqual(status["behindCount"], 0)
            self.assertFalse(status["canApply"])

            self._push_remote_commit(root, remote, "src/robonix_client/static/index.html", "v2\n", "ui: tweak")
            self._push_remote_commit(root, remote, "src/robonix_client/static/index.html", "v3\n", "ui: polish")

            status = check_update_status(check_remote=True, is_local=True, repo_root=work)
            self.assertEqual(status["status"], "update_available")
            self.assertEqual(status["behindCount"], 2)
            self.assertTrue(status["canApply"])
            self.assertEqual([u["subject"] for u in status["updates"]], ["ui: polish", "ui: tweak"])

            self.assertTrue(status["frontendChanged"])
            self.assertFalse(status["restartRequired"])
            result = self._apply(work, status)
            self.assertTrue(result["ok"])
            self.assertTrue(result["updated"])
            self.assertTrue(result["frontendChanged"])
            self.assertFalse(result["restartRequired"])
            self.assertFalse(result["depsChanged"])
            self.assertEqual((work / "src/robonix_client/static/index.html").read_text(encoding="utf-8"), "v3\n")

    def test_backend_and_deps_update_requires_restart(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, patch.object(update_api, "_find_canonical_remote", return_value="origin"):
            root = Path(tmp)
            remote, work = self._make_repo_pair(root)
            self._push_remote_commit(root, remote, "src/robonix_client/app.py", "# v2\n", "fix: backend")
            self._push_remote_commit(root, remote, "pyproject.toml", "[project]\nname='robonix-client'\nversion='1.1.0'\n", "chore: deps")

            status = check_update_status(repo_root=work, check_remote=True)
            self.assertTrue(status["restartRequired"])
            self.assertTrue(status["depsChanged"])
            result = self._apply(work, status)
            self.assertTrue(result["updated"])
            self.assertTrue(result["restartRequired"])
            self.assertTrue(result["depsChanged"])
            self.assertTrue(result["commandHint"].endswith('pip install -e ".[audio]"'))

    def test_dirty_tree_blocks_auto_update(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, patch.object(update_api, "_find_canonical_remote", return_value="origin"):
            root = Path(tmp)
            remote, work = self._make_repo_pair(root)
            self._push_remote_commit(root, remote, "src/robonix_client/static/index.html", "v2\n", "ui: update")
            (work / "src/robonix_client/static/index.html").write_text("local edit\n", encoding="utf-8")

            status = check_update_status(check_remote=True, is_local=True, repo_root=work)
            self.assertEqual(status["status"], "dirty")
            self.assertEqual(status["behindCount"], 1)
            self.assertFalse(status["canApply"])
            with self.assertRaises(ValueError):
                self._apply(work, status)

    def test_install_hints_match_virtual_environment(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(update_api.sys, "prefix", tmp):
            self.assertEqual(update_api._install_command(editable=True), 'pip install -e ".[audio]"')
            (Path(tmp) / "pyvenv.cfg").write_text("uv = 0.12.13\n")
            self.assertEqual(update_api._install_command(editable=True), 'uv pip install -e ".[audio]"')
            with patch.object(update_api, "find_repo_root", return_value=None):
                self.assertEqual(check_update_status()["updateCommand"], 'uv pip install --upgrade "robonix-client[audio]"')

    def test_only_source_install_in_client_checkout_uses_git(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, work = self._make_repo_pair(Path(tmp))
            self.assertEqual(update_api.find_repo_root(work / "src/robonix_client"), work)
            installed = work / ".venv/lib/python3.12/site-packages/robonix_client"
            installed.mkdir(parents=True)
            with patch.object(update_api, "_package_root", return_value=installed):
                self.assertEqual(check_update_status()["mode"], "package")
                with self.assertRaises(ValueError):
                    apply_git_update(expected_head="a", target_sha="b")
            (work / "pyproject.toml").write_text("[project]\nname='other'\n")
            self.assertIsNone(update_api.find_repo_root(work / "src/robonix_client"))

    def test_only_official_main_can_apply(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            remote, work = self._make_repo_pair(root)
            self._push_remote_commit(root, remote, "README.md", "change", "docs")
            for branch in ("main", "dev"):
                if branch == "dev":
                    _git(work, "switch", "-c", "dev")
                    _git(work, "branch", "--set-upstream-to=origin/main")
                status = check_update_status(repo_root=work, check_remote=True)
                self.assertEqual(status["status"], "update_available", status)
                self.assertFalse(status["canApply"])
                with self.assertRaises(ValueError):
                    self._apply(work, status)
            _git(work, "remote", "set-url", "origin", "https://mirror.github.com/syswonder/robonix-client")
            self.assertEqual(update_api._find_canonical_remote(work), "")
            _git(work, "remote", "set-url", "origin", "git@github.com:syswonder/robonix-client.git")
            self.assertEqual(update_api._find_canonical_remote(work), "origin")

    def test_preview_pins_commit_and_rechecks_branch_head_and_tree(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(update_api, "_find_canonical_remote", return_value="origin"):
            root = Path(tmp)
            remote, work = self._make_repo_pair(root)
            self._push_remote_commit(root, remote, "src/robonix_client/app.py", "# v2", "backend")
            status = check_update_status(repo_root=work, check_remote=True)
            self.assertTrue(status["restartRequired"])
            self.assertFalse(status["depsChanged"])
            _git(work, "switch", "-c", "dev")
            with self.assertRaises(ValueError):
                self._apply(work, status)
            _git(work, "switch", "main")
            with self.assertRaises(ValueError):
                self._apply(work, dict(status, currentSha="different"))
            with self.assertRaises(ValueError):
                self._apply(work, dict(status, targetSha="different"))
            (work / "local.txt").write_text("unsaved")
            with self.assertRaises(ValueError):
                self._apply(work, status)
            (work / "local.txt").unlink()
            self._push_remote_commit(root, remote, "README.md", "later", "not previewed")
            self._apply(work, status)
            self.assertEqual(_git(work, "rev-parse", "HEAD"), status["targetSha"])
            self.assertFalse((work / "README.md").exists())

    def test_git_errors_do_not_report_clean_or_up_to_date(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _, work = self._make_repo_pair(root)
            original = update_api._run_git
            for command in ("status", "rev-list"):
                def fail_command(cwd, args):
                    if args[0] == command:
                        return subprocess.CompletedProcess(args, 1, "", "private diagnostic")
                    return original(cwd, args)
                with patch.object(update_api, "_run_git", side_effect=fail_command):
                    status = check_update_status(repo_root=work, check_remote=True)
                    self.assertEqual(status["status"], "error")
                    self.assertIn(command, status["error"])
                    self.assertNotIn("private", status["error"])
                    self.assertFalse(status["canApply"])

    def test_apply_requires_local_same_origin_and_preview(self):
        app = FastAPI()
        app.include_router(router)
        origin = "http://127.0.0.1:7860"
        client = TestClient(app, base_url=origin, client=("127.0.0.1", 50000))
        body = {"expectedHead": "a", "targetSha": "b"}
        path = "/api/update/apply"
        with patch.object(update_api, "apply_git_update", return_value={"ok": True}) as apply:
            for headers in ({}, {"Origin": "http://localhost:9999"}):
                self.assertEqual(client.post(path, json=body, headers=headers).status_code, 403)
            remote = TestClient(app, base_url=origin, client=("192.0.2.1", 50000))
            self.assertEqual(remote.post(path, json=body, headers={"Origin": origin}).status_code, 403)
            self.assertEqual(client.post(path, headers={"Origin": origin}).status_code, 422)
            apply.assert_not_called()
            self.assertEqual(client.post(path, json=body, headers={"Origin": origin}).status_code, 200)
            apply.assert_called_once_with(expected_head="a", target_sha="b")

    def test_cli_checks_then_applies_one_fetch(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(update_api, "_find_canonical_remote", return_value="origin"):
            root = Path(tmp)
            remote, work = self._make_repo_pair(root)
            self._push_remote_commit(root, remote, "README.md", "docs", "docs")
            with patch.object(update_api, "_package_root", return_value=work / "src/robonix_client"):
                self.assertEqual(_run_update_cli(["--check"]), 0)
                self.assertFalse((work / "README.md").exists())
                with patch.object(update_api, "_run_git", wraps=update_api._run_git) as git:
                    self.assertEqual(_run_update_cli([]), 0)
                    self.assertEqual(sum(c.args[1][0] == "fetch" for c in git.call_args_list), 1)
                self.assertTrue((work / "README.md").exists())

    def test_prefers_canonical_syswonder_remote_on_main(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fork, work = self._make_repo_pair(root)
            upstream = root / "upstream.git"
            _git(root, "clone", "--bare", str(fork), str(upstream))
            _git(work, "remote", "add", "upstream", str(upstream))
            _git(work, "config", "remote.upstream.fetch", "+refs/heads/dev:refs/remotes/upstream/dev")
            self._push_remote_commit(root, upstream, "src/robonix_client/static/index.html", "v2\n", "upstream: change")

            with patch("robonix_client.update_api._find_canonical_remote", return_value="upstream"):
                status = check_update_status(check_remote=True, is_local=True, repo_root=work)
            self.assertEqual(status["remote"], "upstream")
            self.assertEqual(status["upstream"], "upstream/main")
            self.assertEqual(status["status"], "update_available")
            self.assertEqual(status["behindCount"], 1)


if __name__ == "__main__":
    unittest.main()
