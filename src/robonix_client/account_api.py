"""Keystone account authentication and session API endpoints."""

from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import Any

import grpc
from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import transport

PROTO_DIR = Path(__file__).with_name("proto")
if str(PROTO_DIR) not in sys.path:
    sys.path.insert(0, str(PROTO_DIR))

import keystone_pb2  # type: ignore  # noqa: E402

router = APIRouter(prefix="/api/account", tags=["account"])

CONTRACT_KEYSTONE_LOGIN = "robonix/system/keystone/login"
CONTRACT_KEYSTONE_LOGOUT = "robonix/system/keystone/logout"
CONTRACT_KEYSTONE_REGISTER = "robonix/system/keystone/register"
CONTRACT_KEYSTONE_GET_PROFILE = "robonix/system/keystone/get_profile"
CONTRACT_KEYSTONE_CHANGE_PASSWORD = "robonix/system/keystone/change_password"
CONTRACT_KEYSTONE_GET_SYSTEM_CONFIG = "robonix/system/keystone/get_system_config"

METHOD_LOGIN = "/robonix.contracts.RobonixSystemKeystoneLogin/Login"
METHOD_LOGOUT = "/robonix.contracts.RobonixSystemKeystoneLogout/Logout"
METHOD_REGISTER = "/robonix.contracts.RobonixSystemKeystoneRegister/Register"
METHOD_GET_PROFILE = "/robonix.contracts.RobonixSystemKeystoneGetProfile/GetProfile"
METHOD_CHANGE_PASSWORD = "/robonix.contracts.RobonixSystemKeystoneChangePassword/ChangePassword"
METHOD_GET_SYSTEM_CONFIG = "/robonix.contracts.RobonixSystemKeystoneGetSystemConfig/GetSystemConfig"


def keystone_provider_id() -> str:
    return (os.environ.get("ROBONIX_KEYSTONE_PROVIDER_ID") or "keystone").strip() or "keystone"


def _user_to_dict(user: Any) -> dict[str, Any]:
    return {
        "userId": user.user_id,
        "username": user.username,
        "displayName": user.display_name,
        "email": user.email,
        "enabled": bool(user.enabled),
        "roles": list(user.roles),
        "isAdmin": "admin" in user.roles,
        "voiceGuardEnabled": bool(user.voice_guard_enabled),
        "voiceprintEnrolled": bool(user.voiceprint_enrolled),
        "passwordChangeRequired": bool(user.password_change_required),
    }


def _grpc_error_response(exc: grpc.aio.AioRpcError, fallback: str) -> JSONResponse:
    code = exc.code()
    detail = (exc.details() or "").strip() or fallback
    status = {
        grpc.StatusCode.UNAUTHENTICATED: 401,
        grpc.StatusCode.PERMISSION_DENIED: 403,
        grpc.StatusCode.INVALID_ARGUMENT: 400,
        grpc.StatusCode.FAILED_PRECONDITION: 400,
        grpc.StatusCode.ALREADY_EXISTS: 409,
        grpc.StatusCode.NOT_FOUND: 404,
        grpc.StatusCode.UNAVAILABLE: 503,
        grpc.StatusCode.DEADLINE_EXCEEDED: 504,
    }.get(code, 502)
    return JSONResponse(
        {
            "ok": False,
            "error": detail,
            "code": code.name,
            "passwordChangeRequired": (
                code == grpc.StatusCode.FAILED_PRECONDITION and "password" in detail.lower()
            ),
        },
        status_code=status,
    )


async def _has_keystone(atlas_endpoint: str) -> bool:
    providers = await transport.query_atlas(
        atlas_endpoint,
        contract_id=CONTRACT_KEYSTONE_LOGIN,
        transport=1,
    )
    pinned = keystone_provider_id()
    return any(
        provider.id == pinned
        and any(cap.contract_id == CONTRACT_KEYSTONE_LOGIN and cap.transport == 1 for cap in provider.capabilities)
        for provider in providers
    )


async def _keystone_unary(
    atlas_endpoint: str,
    contract_id: str,
    method: str,
    request_msg: Any,
    response_cls: type,
    timeout: float = 10.0,
) -> Any:
    pinned = keystone_provider_id()
    async with transport.capability_endpoint(atlas_endpoint, contract_id, provider_id=pinned) as endpoint:
        return await transport._unary_unary(endpoint, method, request_msg, response_cls, timeout=timeout)


class AccountSettingsRequest(BaseModel):
    settings: dict[str, Any] = Field(default_factory=dict)


class AccountLoginRequest(BaseModel):
    settings: dict[str, Any] = Field(default_factory=dict)
    username: str = ""
    password: str = ""


class AccountRegisterRequest(BaseModel):
    settings: dict[str, Any] = Field(default_factory=dict)
    username: str = ""
    displayName: str = ""
    email: str = ""
    password: str = ""


class AccountChangePasswordRequest(BaseModel):
    settings: dict[str, Any] = Field(default_factory=dict)
    currentPassword: str = ""
    newPassword: str = ""


@router.post("/status")
async def account_status(req: AccountSettingsRequest):
    settings = transport.ClientSettings.from_payload(req.settings)
    atlas = transport.normalize_grpc_target(settings.atlas_endpoint or transport.DEFAULT_ATLAS)
    try:
        enabled = await _has_keystone(atlas)
    except grpc.aio.AioRpcError as exc:
        return _grpc_error_response(exc, "Atlas unreachable")
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=503)

    if not enabled:
        return {
            "ok": True,
            "atlasEndpoint": atlas,
            "keystoneEnabled": False,
            "signupEnabled": False,
            "authenticated": False,
            "user": None,
        }

    # Keystone may require a live session to read this flag even when
    # anonymous registration is open. Only Register can then decide.
    signup_enabled: bool | None = None
    try:
        cfg = await _keystone_unary(
            atlas,
            CONTRACT_KEYSTONE_GET_SYSTEM_CONFIG,
            METHOD_GET_SYSTEM_CONFIG,
            keystone_pb2.GetSystemConfig_Request(session_token=settings.auth_session_token),
            keystone_pb2.GetSystemConfig_Response,
        )
        signup_enabled = bool(cfg.signup_enabled)
    except Exception:
        pass

    if not settings.auth_session_token:
        return {
            "ok": True,
            "atlasEndpoint": atlas,
            "keystoneEnabled": True,
            "signupEnabled": signup_enabled,
            "authenticated": False,
            "user": None,
        }

    try:
        resp = await _keystone_unary(
            atlas,
            CONTRACT_KEYSTONE_GET_PROFILE,
            METHOD_GET_PROFILE,
            keystone_pb2.GetProfile_Request(session_token=settings.auth_session_token),
            keystone_pb2.GetProfile_Response,
        )
    except grpc.aio.AioRpcError as exc:
        if exc.code() == grpc.StatusCode.UNAUTHENTICATED:
            return {
                "ok": True,
                "atlasEndpoint": atlas,
                "keystoneEnabled": True,
                "signupEnabled": signup_enabled,
                "authenticated": False,
                "sessionExpired": True,
                "user": None,
            }
        if exc.code() == grpc.StatusCode.FAILED_PRECONDITION:
            return {
                "ok": True,
                "atlasEndpoint": atlas,
                "keystoneEnabled": True,
                "signupEnabled": signup_enabled,
                "authenticated": False,
                "passwordChangeRequired": True,
                "user": None,
            }
        return _grpc_error_response(exc, "Keystone profile check failed")

    user = _user_to_dict(resp.user)
    return {
        "ok": True,
        "atlasEndpoint": atlas,
        "keystoneEnabled": True,
        "signupEnabled": signup_enabled,
        "authenticated": not user["passwordChangeRequired"],
        "passwordChangeRequired": user["passwordChangeRequired"],
        "user": user,
    }


@router.post("/login")
async def account_login(req: AccountLoginRequest):
    settings = transport.ClientSettings.from_payload(req.settings)
    atlas = transport.normalize_grpc_target(settings.atlas_endpoint or transport.DEFAULT_ATLAS)
    username = req.username.strip()
    if not username or not req.password:
        return JSONResponse({"ok": False, "error": "Username and password are required."}, status_code=400)
    try:
        resp = await _keystone_unary(
            atlas,
            CONTRACT_KEYSTONE_LOGIN,
            METHOD_LOGIN,
            keystone_pb2.Login_Request(username=username, password=req.password),
            keystone_pb2.Login_Response,
        )
    except grpc.aio.AioRpcError as exc:
        return _grpc_error_response(exc, "Keystone login failed")
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=503)

    return {
        "ok": True,
        "atlasEndpoint": atlas,
        "sessionToken": resp.session_token,
        "expiresAtMs": int(resp.expires_at_ms),
        "user": _user_to_dict(resp.user),
    }


@router.post("/register")
async def account_register(req: AccountRegisterRequest):
    settings = transport.ClientSettings.from_payload(req.settings)
    atlas = transport.normalize_grpc_target(settings.atlas_endpoint or transport.DEFAULT_ATLAS)
    username = req.username.strip()
    display_name = (req.displayName or username).strip()
    if not username or not req.password:
        return JSONResponse({"ok": False, "error": "Username and password are required."}, status_code=400)
    try:
        resp = await _keystone_unary(
            atlas,
            CONTRACT_KEYSTONE_REGISTER,
            METHOD_REGISTER,
            keystone_pb2.Register_Request(
                username=username,
                display_name=display_name,
                email=(req.email or "").strip(),
                password=req.password,
            ),
            keystone_pb2.Register_Response,
        )
    except grpc.aio.AioRpcError as exc:
        return _grpc_error_response(exc, "Keystone registration failed")
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=503)

    return {
        "ok": True,
        "atlasEndpoint": atlas,
        "sessionToken": resp.session_token,
        "expiresAtMs": int(resp.expires_at_ms),
        "user": _user_to_dict(resp.user),
    }


@router.post("/change-password")
async def account_change_password(req: AccountChangePasswordRequest):
    settings = transport.ClientSettings.from_payload(req.settings)
    atlas = transport.normalize_grpc_target(settings.atlas_endpoint or transport.DEFAULT_ATLAS)
    if not settings.auth_session_token:
        return JSONResponse({"ok": False, "error": "Not signed in."}, status_code=401)
    if not req.currentPassword or not req.newPassword:
        return JSONResponse(
            {"ok": False, "error": "Current password and new password are required."},
            status_code=400,
        )
    try:
        await _keystone_unary(
            atlas,
            CONTRACT_KEYSTONE_CHANGE_PASSWORD,
            METHOD_CHANGE_PASSWORD,
            keystone_pb2.ChangePassword_Request(
                session_token=settings.auth_session_token,
                current_password=req.currentPassword,
                new_password=req.newPassword,
            ),
            keystone_pb2.ChangePassword_Response,
        )
        profile = await _keystone_unary(
            atlas,
            CONTRACT_KEYSTONE_GET_PROFILE,
            METHOD_GET_PROFILE,
            keystone_pb2.GetProfile_Request(session_token=settings.auth_session_token),
            keystone_pb2.GetProfile_Response,
        )
    except grpc.aio.AioRpcError as exc:
        return _grpc_error_response(exc, "Keystone password change failed")
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=503)

    return {"ok": True, "user": _user_to_dict(profile.user)}


@router.post("/logout")
async def account_logout(req: AccountSettingsRequest):
    settings = transport.ClientSettings.from_payload(req.settings)
    atlas = transport.normalize_grpc_target(settings.atlas_endpoint or transport.DEFAULT_ATLAS)
    if settings.auth_session_token:
        try:
            await _keystone_unary(
                atlas,
                CONTRACT_KEYSTONE_LOGOUT,
                METHOD_LOGOUT,
                keystone_pb2.Logout_Request(session_token=settings.auth_session_token),
                keystone_pb2.Logout_Response,
            )
        except grpc.aio.AioRpcError as exc:
            if exc.code() != grpc.StatusCode.UNAUTHENTICATED:
                return _grpc_error_response(exc, "Keystone logout failed")
        except Exception as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=503)
    return {"ok": True}
