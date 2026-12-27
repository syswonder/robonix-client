from __future__ import annotations

import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

import grpc
from fastapi.testclient import TestClient

PROTO_DIR = Path(__file__).resolve().parents[1] / "src" / "robonix_client" / "proto"
if str(PROTO_DIR) not in sys.path:
    sys.path.insert(0, str(PROTO_DIR))

import keystone_pb2  # type: ignore  # noqa: E402
from robonix_client import account_api, app as app_module, pilot_transport, transport  # noqa: E402


class _FakeRpcError(grpc.aio.AioRpcError):
    def __init__(self, code: grpc.StatusCode, details: str):
        self._code = code
        self._details = details

    def code(self) -> grpc.StatusCode:
        return self._code

    def details(self) -> str:
        return self._details


def _sample_user(username: str = "alice", roles: list[str] | None = None, pwd_req: bool = False):
    return keystone_pb2.User(
        user_id=f"user_{username}",
        username=username,
        display_name=username.title(),
        email=f"{username}@example.com",
        enabled=True,
        roles=roles or ["user"],
        voice_guard_enabled=False,
        voiceprint_enrolled=False,
        password_change_required=pwd_req,
    )


def test_task_builders_forward_auth_session_token():
    settings = transport.ClientSettings.from_payload(
        {
            "atlasEndpoint": "127.0.0.1:50051",
            "userId": "user_alice",
            "authSessionToken": "tok_alice_123",
            "sessionId": "sess-1",
        }
    )
    assert settings.auth_session_token == "tok_alice_123"
    assert pilot_transport.build_text_task(settings, "hello").auth_session_token == "tok_alice_123"
    assert pilot_transport.build_abort_task(settings).auth_session_token == "tok_alice_123"
    assert pilot_transport.build_session_end_task(settings).auth_session_token == "tok_alice_123"
    assert (
        pilot_transport.build_pilot_control_task(settings, "inspect").auth_session_token
        == "tok_alice_123"
    )


def test_account_status_when_keystone_disabled():
    client = TestClient(app_module.app)
    with patch.object(account_api, "_has_keystone", AsyncMock(return_value=False)):
        resp = client.post(
            "/api/account/status",
            json={"settings": {"atlasEndpoint": "127.0.0.1:50051"}},
        )
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["keystoneEnabled"] is False
    assert body["authenticated"] is False


def test_account_status_login_logout_and_password_change():
    client = TestClient(app_module.app)
    alice = _sample_user("alice", roles=["admin", "user"])

    async def fake_unary(atlas, contract_id, method, req, resp_cls, timeout=10.0):
        if contract_id == account_api.CONTRACT_KEYSTONE_GET_SYSTEM_CONFIG:
            return keystone_pb2.GetSystemConfig_Response(signup_enabled=True)
        if contract_id == account_api.CONTRACT_KEYSTONE_GET_PROFILE:
            if req.session_token == "tok_valid":
                return keystone_pb2.GetProfile_Response(user=alice)
            if req.session_token == "tok_expired":
                raise _FakeRpcError(grpc.StatusCode.UNAUTHENTICATED, "expired")
            raise _FakeRpcError(grpc.StatusCode.FAILED_PRECONDITION, "password change is required")
        if contract_id == account_api.CONTRACT_KEYSTONE_LOGIN:
            return keystone_pb2.Login_Response(
                session_token="tok_valid",
                expires_at_ms=9999999999999,
                user=alice,
            )
        if contract_id == account_api.CONTRACT_KEYSTONE_CHANGE_PASSWORD:
            return keystone_pb2.ChangePassword_Response()
        if contract_id == account_api.CONTRACT_KEYSTONE_LOGOUT:
            return keystone_pb2.Logout_Response()
        raise AssertionError(f"unexpected contract {contract_id}")

    with (
        patch.object(account_api, "_has_keystone", AsyncMock(return_value=True)),
        patch.object(account_api, "_keystone_unary", AsyncMock(side_effect=fake_unary)),
    ):
        # 1. Logged out
        r = client.post("/api/account/status", json={"settings": {"atlasEndpoint": "127.0.0.1:50051"}})
        assert r.status_code == 200
        assert r.json()["keystoneEnabled"] is True
        assert r.json()["signupEnabled"] is True
        assert r.json()["authenticated"] is False

        # 2. Valid token
        r = client.post(
            "/api/account/status",
            json={"settings": {"atlasEndpoint": "127.0.0.1:50051", "authSessionToken": "tok_valid"}},
        )
        assert r.status_code == 200
        assert r.json()["authenticated"] is True
        assert r.json()["user"]["username"] == "alice"
        assert r.json()["user"]["isAdmin"] is True

        # 3. Expired token
        r = client.post(
            "/api/account/status",
            json={"settings": {"atlasEndpoint": "127.0.0.1:50051", "authSessionToken": "tok_expired"}},
        )
        assert r.status_code == 200
        assert r.json()["authenticated"] is False
        assert r.json()["sessionExpired"] is True

        # 4. Login
        r = client.post(
            "/api/account/login",
            json={
                "settings": {"atlasEndpoint": "127.0.0.1:50051"},
                "username": "alice",
                "password": "Password123!",
            },
        )
        assert r.status_code == 200
        assert r.json()["sessionToken"] == "tok_valid"

        # 5. Change password
        r = client.post(
            "/api/account/change-password",
            json={
                "settings": {"atlasEndpoint": "127.0.0.1:50051", "authSessionToken": "tok_valid"},
                "currentPassword": "Password123!",
                "newPassword": "NewPassword456!",
            },
        )
        assert r.status_code == 200
        assert r.json()["user"]["username"] == "alice"

        # 6. Logout
        r = client.post(
            "/api/account/logout",
            json={"settings": {"atlasEndpoint": "127.0.0.1:50051", "authSessionToken": "tok_valid"}},
        )
        assert r.status_code == 200
        assert r.json()["ok"] is True


def test_settings_persistence_never_writes_auth_session_token(tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "SETTINGS_PATH", tmp_path / "settings.yaml")
    saved = app_module._save_persisted_settings(
        {
            "robotHost": "127.0.0.1",
            "atlasPort": 50051,
            "authSessionToken": "secret_should_not_persist",
        }
    )
    assert "authSessionToken" not in saved
    assert "secret_should_not_persist" not in (tmp_path / "settings.yaml").read_text(encoding="utf-8")


def test_signup_config_distinguishes_private_from_explicitly_closed():
    client = TestClient(app_module.app)
    private = _FakeRpcError(grpc.StatusCode.UNAUTHENTICATED, "sign in first")
    closed = keystone_pb2.GetSystemConfig_Response(signup_enabled=False)
    with (
        patch.object(account_api, "_has_keystone", AsyncMock(return_value=True)),
        patch.object(account_api, "_keystone_unary", AsyncMock(side_effect=[private, closed])),
    ):
        for expected in (None, False):
            result = client.post("/api/account/status", json={"settings": {}})
            assert result.status_code == 200
            assert result.json()["signupEnabled"] is expected
            assert result.json()["authenticated"] is False
