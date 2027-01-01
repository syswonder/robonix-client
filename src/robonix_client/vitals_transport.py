from __future__ import annotations

import asyncio
import time
from contextlib import suppress
from hashlib import sha256
from typing import Any, AsyncIterator
from xml.etree import ElementTree

import grpc
import yaml

from .proto import module_health_client_pb2, soma_client_pb2, vitals_client_pb2
from .transport import (
    ClientSettings,
    _TtlCache,
    _unary_unary as _shared_unary_unary,
    capability_endpoint,
    stream_channel,
    system_snapshot,
)
from .urdf_assets import urdf_asset_store

CONTRACT_SOMA_GET_YAML = "robonix/system/soma/get_yaml"
CONTRACT_SOMA_GET_URDF = "robonix/system/soma/get_urdf"
CONTRACT_VITALS_STREAM = "robonix/system/vitals/stream"
CONTRACT_VITALS_GET = "robonix/system/vitals/get"
CONTRACT_VITALS_MODULES_GET = "robonix/system/vitals/modules/get"

SOMA_GET_YAML_PATH = "/robonix.contracts.RobonixSystemSomaGetYaml/GetYaml"
SOMA_GET_URDF_PATH = "/robonix.contracts.RobonixSystemSomaGetUrdf/GetUrdf"
MODEL_SLOW_NOTICE_SECONDS = 15.0
DESCRIPTION_CHECK_SECONDS = 30.0
# The asset store bounds the mesh bytes. This bounded index only holds keys
# and content IDs; unchanged models do not need a time-based redownload.
_urdf_resource_ids = _TtlCache(float("inf"), cancel_when_unused=True)

VITALS_STREAM_PATH = "/robonix.contracts.RobonixSystemVitalsStream/StreamVitals"
VITALS_GET_PATH = "/robonix.contracts.RobonixSystemVitalsGet/GetVitals"

# StreamVitals only broadcasts on health/body/power changes, so values that
# drift slowly (CPU temperature, compute-node input current) freeze between
# events. Re-read the cached snapshot on this cadence to keep them moving.
HARDWARE_POLL_SECONDS = 2.0
VITALS_MODULES_GET_PATH = (
    "/robonix.contracts.RobonixSystemVitalsModulesGet/GetModuleHealthSnapshot"
)

# Body component kinds whose `enabled` is torque, not presence.
ACTUATOR_KINDS = frozenset({"arm", "leg", "joint", "wheel", "gripper", "end_effector"})

HEALTH_SEVERITY = {
    "unknown": 0,
    "ok": 1,
    "stale": 2,
    "warn": 3,
    "error": 4,
}
VISUAL_STATE_SEVERITY = {
    "unknown": 0,
    "ok": 1,
    "idle": 2,
    "stale": 3,
    "warn": 4,
    "error": 5,
}
SIGNAL_HEALTH_NAMES = {0: "ok", 1: "warn", 2: "error", 3: "stale"}
BODY_HEALTH_NAMES = {0: "ok", 1: "error", 2: "error"}
MODULE_HEALTH_NAMES = {0: "ok", 1: "warn", 2: "error"}


async def _unary_unary(
    target: str,
    path: str,
    request: Any,
    response_type: Any,
    timeout: float | None = 4.0,
) -> Any:
    # Reuses the pooled per-target channel; the 2 s modules poll used to open
    # a new connection every round.
    return await _shared_unary_unary(target, path, request, response_type, timeout)


def _mapping(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _label(value: str) -> str:
    return value.replace("_", " ").replace("-", " ").strip().title()


def _number(value: Any, default: float) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _component_path(parent_id: str, component_id: str) -> str:
    value = component_id.strip().strip("/")
    if not value:
        return parent_id
    if value == "body" or value.startswith("body/"):
        return value
    return f"{parent_id}/{value}"


def normalize_robot_description(
    yaml_text: str,
    urdf_xml: str = "",
    robot_id_hint: str = "",
    urdf_asset_base_url: str = "",
) -> dict[str, Any]:
    document = yaml.safe_load(yaml_text) or {}
    if not isinstance(document, dict):
        raise ValueError("Soma YAML must contain a mapping")

    robot = _mapping(document.get("robot"))
    urdf = _mapping(document.get("urdf"))
    visual = _mapping(robot.get("visual"))
    robot_id = str(robot.get("id") or robot_id_hint or "robot").strip()
    display_name = str(robot.get("display_name") or _label(robot_id) or "Robot")
    family = str(robot.get("family") or "generic").strip().lower()
    dimensions = _mapping(robot.get("dimensions"))

    def provider_ids(exports: Any) -> list[str]:
        return [
            str(export.get("provider_id") or "")
            for export in (_mapping(item) for item in _list(exports))
            if export.get("provider_id")
        ]

    components: list[dict[str, Any]] = [
        {
            "id": "body",
            "localId": "body",
            "parentId": "",
            "label": display_name,
            "type": "robot",
            "urdfLink": str(urdf.get("root_link") or ""),
            "urdfJoint": "",
            "providers": provider_ids(robot.get("exports")),
        }
    ]

    def append_components(items: list[Any], parent_id: str) -> None:
        for raw_component in items:
            component = _mapping(raw_component)
            local_id = str(component.get("id") or "").strip()
            if not local_id:
                continue
            component_id = _component_path(parent_id, local_id)
            components.append(
                {
                    "id": component_id,
                    "localId": local_id,
                    "parentId": parent_id,
                    "label": str(component.get("display_name") or _label(local_id)),
                    "type": str(component.get("type") or "component").strip().lower(),
                    "model": str(component.get("model") or ""),
                    "urdfLink": str(component.get("urdf_link") or ""),
                    "urdfJoint": str(component.get("urdf_joint") or ""),
                    "providers": provider_ids(component.get("exports")),
                }
            )
            append_components(_list(component.get("components")), component_id)

    append_components(_list(robot.get("components")), "body")
    model_url = str(
        visual.get("model_url")
        or visual.get("modelUrl")
        or robot.get("model_url")
        or ""
    )
    has_urdf_visuals = bool(urdf_xml and "<visual" in urdf_xml)
    render_mode = "asset" if model_url else "urdf" if has_urdf_visuals else "procedural"
    return {
        "id": robot_id,
        "displayName": display_name,
        "family": family,
        "rootPart": str(robot.get("root_part") or ""),
        "dimensions": {
            "lengthM": _number(dimensions.get("length_m"), 0.7),
            "widthM": _number(dimensions.get("width_m"), 0.6),
            "heightM": _number(dimensions.get("height_m"), 1.0),
        },
        "components": components,
        "render": {
            "mode": render_mode,
            "modelUrl": model_url,
            "urdfRootLink": str(urdf.get("root_link") or ""),
            "urdfModelName": str(urdf.get("model_name") or ""),
        },
        "urdfXml": urdf_xml,
        "urdfAssetBaseUrl": urdf_asset_base_url,
        "urdfWarning": "",
        "summary": str(_mapping(document.get("description")).get("summary") or ""),
    }


def fallback_robot_description() -> dict[str, Any]:
    return {
        "id": "robot",
        "displayName": "Robot",
        "family": "generic",
        "rootPart": "",
        "dimensions": {"lengthM": 0.7, "widthM": 0.6, "heightM": 1.0},
        "components": [
            {
                "id": "body",
                "localId": "body",
                "parentId": "",
                "label": "Robot",
                "type": "robot",
                "urdfLink": "",
                "urdfJoint": "",
                "providers": [],
            }
        ],
        "render": {
            "mode": "procedural",
            "modelUrl": "",
            "urdfRootLink": "",
            "urdfModelName": "",
        },
        "urdfXml": "",
        "urdfAssetBaseUrl": "",
        "urdfWarning": "",
        "summary": "",
    }


async def _load_soma_yaml(settings: ClientSettings) -> soma_client_pb2.GetYaml_Response:
    async with capability_endpoint(settings.atlas_endpoint, CONTRACT_SOMA_GET_YAML) as endpoint:
        return await _unary_unary(
            endpoint, SOMA_GET_YAML_PATH,
            soma_client_pb2.GetYaml_Request(), soma_client_pb2.GetYaml_Response,
        )


async def _load_urdf_xml(settings: ClientSettings, robot_id: str) -> tuple[str, str]:
    async with capability_endpoint(settings.atlas_endpoint, CONTRACT_SOMA_GET_URDF) as endpoint:
        response = await _unary_unary(
            endpoint, SOMA_GET_URDF_PATH,
            soma_client_pb2.GetUrdf_Request(robot_id=robot_id),
            soma_client_pb2.GetUrdf_Response,
            timeout=None,
        )
        return endpoint, response.urdf_xml


async def load_robot_description(
    settings: ClientSettings,
    *,
    refresh_model: bool = False,
    yaml_response: soma_client_pb2.GetYaml_Response | None = None,
) -> dict[str, Any]:
    if yaml_response is None:
        yaml_response = await _load_soma_yaml(settings)
    robot_id = yaml_response.robot_id
    asset_base = ""
    warning = ""
    try:
        urdf_endpoint, xml = await _load_urdf_xml(settings, robot_id)
    except (grpc.aio.AioRpcError, RuntimeError):
        xml = ""
        warning = "unavailable"
    else:
        key = (settings.atlas_endpoint, urdf_endpoint, robot_id, sha256(xml.encode()).digest())
        cached_id = _urdf_resource_ids.get(key)
        if refresh_model or (cached_id and not urdf_asset_store.contains(cached_id)):
            _urdf_resource_ids.evict(key, restart=refresh_model)

        async def fetch_assets() -> str:
            async with capability_endpoint(settings.atlas_endpoint, CONTRACT_SOMA_GET_URDF) as endpoint:
                response = await _unary_unary(
                    endpoint, SOMA_GET_URDF_PATH,
                    soma_client_pb2.GetUrdf_Request(robot_id=robot_id, include_assets=True),
                    soma_client_pb2.GetUrdf_Response,
                    timeout=None,
                )
            if response.urdf_xml != xml:
                raise RuntimeError("Soma URDF changed during asset download")
            return urdf_asset_store.put((asset.path, asset.data) for asset in response.assets)

        try:
            resource_set_id = await _urdf_resource_ids.get_or_fetch(key, fetch_assets)
            if resource_set_id:
                asset_base = f"/api/vitals/urdf-assets/{resource_set_id}/"
        except grpc.aio.AioRpcError as exc:
            warning = "assets_missing" if exc.code() == grpc.StatusCode.FAILED_PRECONDITION else "unavailable"
        except (RuntimeError, ValueError):
            warning = "unavailable"

    description = normalize_robot_description(yaml_response.yaml_text, xml, robot_id, asset_base)
    description["urdfWarning"] = warning
    return description


def parse_joint_limits(urdf_xml: str) -> dict[str, list[float]]:
    """Map joint name to [lower, upper] for every joint that declares a limit."""
    try:
        root = ElementTree.fromstring(urdf_xml)
    except ElementTree.ParseError:
        return {}
    limits: dict[str, list[float]] = {}
    for joint in root.iter("joint"):
        limit = joint.find("limit")
        if joint.get("type") == "fixed" or limit is None:
            continue
        try:
            bounds = [float(limit.get("lower")), float(limit.get("upper"))]
        except (TypeError, ValueError):
            continue
        limits[str(joint.get("name"))] = bounds
    return limits


async def load_joint_limits(settings: ClientSettings) -> dict[str, list[float]]:
    """Read joint limits from the URDF text alone; meshes are not downloaded."""
    yaml_response = await _load_soma_yaml(settings)
    _, xml = await _load_urdf_xml(settings, yaml_response.robot_id)
    return parse_joint_limits(xml)


def _matches_component(signal_key: str, component_id: str) -> bool:
    return signal_key == component_id or any(
        signal_key.startswith(f"{component_id}{separator}")
        for separator in ("/", ".", ":")
    )


def _highest_health(values: list[str]) -> str:
    return max(values or ["unknown"], key=lambda value: HEALTH_SEVERITY.get(value, 0))


def _signal_visual_state(signal: dict[str, Any]) -> str:
    # Torque-off is an operator state, not a fault: report it as idle even
    # though Vitals now raises WARN for it.
    key = str(signal.get("key") or "")
    if key.endswith("/torque_enabled"):
        try:
            if float(signal.get("observedValue")) < 0.5:
                return "idle"
        except (TypeError, ValueError):
            pass
    health = str(signal.get("health") or "unknown")
    if health != "ok":
        return health
    if signal.get("visualState") == "idle":
        return "idle"
    return health


def _highest_visual_state(values: list[str]) -> str:
    return max(
        values or ["unknown"],
        key=lambda value: VISUAL_STATE_SEVERITY.get(value, 0),
    )


def _health_summary(values: list[str]) -> dict[str, Any]:
    counts = {name: values.count(name) for name in HEALTH_SEVERITY}
    return {
        "overall": _highest_health(values),
        "total": len(values),
        "ok": counts["ok"],
        "warn": counts["warn"],
        "error": counts["error"],
        "stale": counts["stale"],
        "unknown": counts["unknown"],
    }


def aggregate_component_health(
    description: dict[str, Any],
    signals: list[dict[str, Any]],
    bodies: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    components = [
        dict(component)
        for component in description.get("components", [])
        if isinstance(component, dict) and component.get("id")
    ]
    component_ids = sorted(
        (str(component["id"]) for component in components),
        key=len,
        reverse=True,
    )
    direct_signals: dict[str, list[dict[str, Any]]] = {
        component_id: [] for component_id in component_ids
    }
    body_health: dict[str, str] = {}

    for signal in signals:
        key = str(signal.get("key") or "")
        match = next(
            (component_id for component_id in component_ids if _matches_component(key, component_id)),
            "",
        )
        if match:
            direct_signals[match].append(signal)

    for body in bodies:
        key = str(body.get("key") or "body")
        match = next(
            (component_id for component_id in component_ids if _matches_component(key, component_id)),
            "body" if "body" in direct_signals else "",
        )
        if match:
            body_health[match] = str(body.get("health") or "unknown")

    # Vitals' `enabled` is torque for an actuator and present-and-online for
    # anything else, and Soma reports a component nothing has observed as
    # offline. So only a non-actuator that is explicitly enabled says
    # anything: it is online. False means "offline" or "never observed"
    # alike, and stays unknown.
    online: set[str] = set()
    for body in bodies:
        for component in body.get("components") or []:
            if (
                isinstance(component, dict)
                and component.get("id")
                and component.get("enabled") is True
                and str(component.get("kind") or "") not in ACTUATOR_KINDS
            ):
                online.add(str(component["id"]))

    rows: dict[str, dict[str, Any]] = {}
    for component in components:
        component_id = str(component["id"])
        component_signals = direct_signals.get(component_id, [])
        direct_values = [str(signal.get("health") or "unknown") for signal in component_signals]
        direct_visual_values = [
            _signal_visual_state(signal) for signal in component_signals
        ]
        if component_id in body_health:
            direct_values.append(body_health[component_id])
            direct_visual_values.append(body_health[component_id])
        direct_health = _highest_health(direct_values)
        direct_visual_state = _highest_visual_state(direct_visual_values)
        worst_signal = max(
            component_signals,
            key=lambda signal: HEALTH_SEVERITY.get(str(signal.get("health")), 0),
            default={},
        )
        detail = str(worst_signal.get("detail") or "")
        source_component_id = component_id if direct_values else ""
        # Without telemetry, `ok` only means the component is online.
        if direct_health == "unknown" and component_id in online:
            direct_health = "ok"
            direct_visual_state = "ok"
            detail = "online, no health data"
            source_component_id = component_id
        rows[component_id] = {
            "componentId": component_id,
            "health": direct_health,
            "directHealth": direct_health,
            "visualState": direct_visual_state,
            "directVisualState": direct_visual_state,
            "signalCount": len(component_signals),
            "detail": detail,
            "sourceComponentId": source_component_id,
            "signalKeys": [str(signal.get("key") or "") for signal in component_signals],
        }

    for component in sorted(components, key=lambda item: str(item["id"]).count("/"), reverse=True):
        component_id = str(component["id"])
        parent_id = str(component.get("parentId") or "")
        if not parent_id or parent_id not in rows:
            continue
        child = rows[component_id]
        parent = rows[parent_id]
        if HEALTH_SEVERITY[child["health"]] > HEALTH_SEVERITY[parent["health"]]:
            parent["health"] = child["health"]
            parent["sourceComponentId"] = child["sourceComponentId"] or component_id
            if child["detail"]:
                parent["detail"] = child["detail"]
        if (
            VISUAL_STATE_SEVERITY[child["visualState"]]
            > VISUAL_STATE_SEVERITY[parent["visualState"]]
        ):
            parent["visualState"] = child["visualState"]

    return [rows[str(component["id"])] for component in components]


def vitals_snapshot_to_dict(
    snapshot: Any,
    description: dict[str, Any],
    received_at_ms: int | None = None,
) -> dict[str, Any]:
    signals = []
    for signal in snapshot.components:
        item = {
            "key": signal.name,
            "health": SIGNAL_HEALTH_NAMES.get(int(signal.health), "unknown"),
            "status": int(signal.health),
            "detail": signal.detail,
            "observedValue": float(signal.value),
            "referenceValue": float(signal.threshold),
        }
        item["visualState"] = _signal_visual_state(item)
        signals.append(item)
    bodies = [
        {
            "key": _component_path("body", body.body_type),
            "model": body.model,
            "health": BODY_HEALTH_NAMES.get(int(body.state), "unknown"),
            "status": int(body.state),
            "message": body.message,
            "components": [
                {
                    "id": component.id,
                    "parentId": component.parent_id,
                    "name": component.name,
                    "kind": component.kind,
                    "model": component.model,
                    "temperature": float(component.temperature),
                    "errorCode": int(component.error_code),
                    "enabled": bool(component.enabled),
                }
                for component in body.components
            ],
        }
        for body in snapshot.bodies
    ]
    component_health = aggregate_component_health(description, signals, bodies)
    # `ts_ns` counts from Vitals' process start, not Unix epoch. Using it as a
    # wall clock renders "last updated" in 1970, so freshness comes from
    # receipt time and the raw value stays for internal ordering only.
    if received_at_ms is None:
        received_at_ms = _now_ms()
    power = snapshot.power
    soc_percent = float(power.battery_percent)
    voltage = float(power.voltage)
    power_summary = None
    if soc_percent >= 0 or voltage >= 0:
        power_summary = {
            "socPercent": soc_percent,
            "voltage": voltage,
            "charging": bool(power.charging),
            "remainingSeconds": int(power.remaining_s),
        }
    return {
        "timestampNs": int(snapshot.ts_ns),
        "updatedAtMs": received_at_ms,
        "power": power_summary,
        "signals": signals,
        "bodies": bodies,
        "componentHealth": component_health,
        "summary": _health_summary([row["health"] for row in component_health]),
    }


def _module_health(module: Any) -> str:
    # The health code is the authoritative level (required = ERROR,
    # optional = WARN). A state/reason marker only adds `stale` when the code
    # itself is not already reporting a fault, so an ERROR is never downgraded
    # to the weaker grey `stale`.
    health = MODULE_HEALTH_NAMES.get(int(module.health), "unknown")
    if health in ("error", "warn"):
        return health
    marker = f"{module.state} {module.reason_code}".lower()
    if any(word in marker for word in ("stale", "expired", "unavailable", "timeout", "missing")):
        return "stale"
    return health


def module_snapshot_to_dict(snapshot: Any) -> dict[str, Any]:
    modules = [
        {
            "moduleKey": module.module_key,
            "moduleId": module.module_id,
            "providerId": module.provider_id,
            "health": _module_health(module),
            "healthCode": int(module.health),
            "state": module.state,
            "reasonCode": module.reason_code,
            "detail": module.detail,
            "source": module.source,
            "receivedAtNs": int(module.received_ts_ns),
            "ttlMs": int(module.ttl_ms),
        }
        for module in snapshot.modules
    ]
    modules.sort(
        key=lambda module: (
            -HEALTH_SEVERITY.get(str(module["health"]), 0),
            str(module["moduleId"]),
        )
    )
    return {
        "schemaVersion": int(snapshot.schema_version),
        "timestampNs": int(snapshot.ts_ns),
        "updatedAtMs": _now_ms(),
        "sequence": int(snapshot.seq),
        "modules": modules,
        "summary": _health_summary([str(module["health"]) for module in modules]),
    }


def _provider_health(provider: dict[str, Any]) -> str:
    state = str(provider.get("state") or "").upper()
    kind = str(provider.get("kind") or "").lower()
    if kind == "skill" and state == "INACTIVE":
        return "ok"
    return {
        "ACTIVE": "ok",
        "ERROR": "error",
        "TERMINATED": "stale",
        "INACTIVE": "warn",
        "REGISTERED": "warn",
    }.get(state, "unknown")


def provider_snapshot_to_dict(snapshot: dict[str, Any]) -> dict[str, Any]:
    providers = [
        {
            **provider,
            "health": _provider_health(provider),
        }
        for provider in snapshot.get("providers", [])
        if isinstance(provider, dict)
    ]
    providers.sort(
        key=lambda provider: (
            -HEALTH_SEVERITY.get(str(provider["health"]), 0),
            str(provider.get("id") or ""),
        )
    )
    return {
        "updatedAtMs": int(snapshot.get("updatedAtMs") or _now_ms()),
        "atlasEndpoint": snapshot.get("atlasEndpoint", ""),
        "providers": providers,
        "summary": _health_summary([str(provider["health"]) for provider in providers]),
    }


def _now_ms() -> int:
    return int(time.time() * 1000)


def _store_hardware_snapshot(snapshot: Any, hardware_state: dict[str, Any]) -> int:
    previous = hardware_state.get("value")
    if previous is None or snapshot.ts_ns != previous.ts_ns:
        hardware_state["received_at_ms"] = _now_ms()
    hardware_state["value"] = snapshot
    return hardware_state["received_at_ms"]


def _error_text(exc: BaseException) -> str:
    if isinstance(exc, grpc.aio.AioRpcError):
        return f"gRPC {exc.code().name}: {exc.details()}"
    return str(exc)


async def _put_source(
    queue: asyncio.Queue[dict[str, Any]],
    source: str,
    state: str,
    error: str = "",
) -> None:
    await queue.put(
        {
            "type": "source",
            "source": source,
            "state": state,
            "error": error,
            "updatedAtMs": _now_ms(),
        }
    )


async def _description_loop(
    settings: ClientSettings,
    queue: asyncio.Queue[dict[str, Any]],
    description_state: dict[str, dict[str, Any]],
    hardware_state: dict[str, Any],
    *,
    refresh_model: bool = False,
) -> None:
    """Publish the component tree before waiting for optional 3D resources."""
    async def publish(description: dict[str, Any], *, pending: bool = False) -> None:
        previous = description_state["value"]
        if (
            (pending or description.get("urdfWarning"))
            and description["id"] == previous["id"]
            and previous["urdfXml"] and not previous.get("urdfWarning")
        ):
            # A new component tree can use the last good geometry during a reload.
            description = {
                **description,
                "render": previous["render"],
                "urdfXml": previous["urdfXml"],
                "urdfAssetBaseUrl": previous["urdfAssetBaseUrl"],
                "urdfWarning": "",
            }
        if description == previous:
            return
        description_state["value"] = description
        event = {"type": "description", "data": description}
        if pending:
            event["modelPending"] = True
        await queue.put(event)
        snapshot = hardware_state["value"]
        if snapshot is not None and (
            previous["id"] != description["id"] or previous["components"] != description["components"]
        ):
            await queue.put({
                "type": "hardware",
                "data": vitals_snapshot_to_dict(snapshot, description, hardware_state.get("received_at_ms")),
            })

    model = None
    current_yaml = None
    retry_seconds = 1.0
    try:
        while True:
            try:
                response = await _load_soma_yaml(settings)
                if response != current_yaml:
                    topology = normalize_robot_description(response.yaml_text, robot_id_hint=response.robot_id)
                    if model is not None:
                        model.cancel()
                        await asyncio.gather(model, return_exceptions=True)
                        model = None
                    await publish(topology, pending=True)
                    current_yaml = response

                if model is None:
                    model = asyncio.create_task(load_robot_description(
                        settings, refresh_model=refresh_model, yaml_response=response,
                    ))
                    refresh_model = False
                    await asyncio.wait({model}, timeout=MODEL_SLOW_NOTICE_SECONDS)
                    if not model.done():
                        await _put_source(queue, "soma", "loading")

                # Check YAML even if GetUrdf never completes. Keep the same
                # transfer running while this is still the same robot.
                if not model.done():
                    await asyncio.wait({model}, timeout=DESCRIPTION_CHECK_SECONDS)
                    if not model.done():
                        continue
                finished, model = model, None
                description = finished.result()
                await publish(description)
                warning = description.get("urdfWarning")
                if not warning:
                    await _put_source(queue, "soma", "ready")
                    retry_seconds = 1.0
                    await asyncio.sleep(DESCRIPTION_CHECK_SECONDS)
                    continue
                error = "URDF assets missing" if warning == "assets_missing" else "URDF unavailable"
                await _put_source(queue, "soma", "error", error)
            except Exception as exc:
                await _put_source(queue, "soma", "error", _error_text(exc))
            await asyncio.sleep(retry_seconds)
            retry_seconds = min(retry_seconds * 2.0, 15.0)
    finally:
        if model is not None:
            model.cancel()
            await asyncio.gather(model, return_exceptions=True)


async def _hardware_loop(
    settings: ClientSettings,
    queue: asyncio.Queue[dict[str, Any]],
    description_state: dict[str, dict[str, Any]],
    hardware_state: dict[str, Any],
) -> None:
    """Stream Vitals snapshots and retain the latest frame for reprojection."""
    retry_seconds = 1.0
    while True:
        try:
            async with capability_endpoint(settings.atlas_endpoint, CONTRACT_VITALS_STREAM) as endpoint:
                await _put_source(queue, "hardware", "ready")
                retry_seconds = 1.0
                async with stream_channel(endpoint) as channel:
                    call = channel.unary_stream(
                        VITALS_STREAM_PATH,
                        request_serializer=vitals_client_pb2.StreamVitals_Request.SerializeToString,
                        response_deserializer=vitals_client_pb2.VitalsSnapshot.FromString,
                    )
                    async for snapshot in call(vitals_client_pb2.StreamVitals_Request()):
                        received_at_ms = _store_hardware_snapshot(snapshot, hardware_state)
                        await queue.put(
                            {
                                "type": "hardware",
                                "data": vitals_snapshot_to_dict(
                                    snapshot, description_state["value"], received_at_ms
                                ),
                            }
                        )
                raise RuntimeError("Vitals stream closed")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await _put_source(queue, "hardware", "error", _error_text(exc))
            await asyncio.sleep(retry_seconds)
            retry_seconds = min(retry_seconds * 2.0, 15.0)


async def _hardware_poll_loop(
    settings: ClientSettings,
    queue: asyncio.Queue[dict[str, Any]],
    description_state: dict[str, dict[str, Any]],
    hardware_state: dict[str, Any],
) -> None:
    """Re-read the cached snapshot so numeric telemetry does not freeze.

    The stream only pushes on change; this loop supplies the steady cadence.
    Failures stay silent here because `_hardware_loop` owns the `hardware`
    source indicator and a poll retry must not flip it back and forth.
    """
    retry_seconds = 1.0
    while True:
        try:
            retry_seconds = 1.0
            while True:
                previous = hardware_state.get("value")
                async with capability_endpoint(settings.atlas_endpoint, CONTRACT_VITALS_GET) as endpoint:
                    response = await _shared_unary_unary(
                        endpoint,
                        VITALS_GET_PATH,
                        vitals_client_pb2.GetVitals_Request(),
                        vitals_client_pb2.GetVitals_Response,
                    )
                snapshot = response.snapshot
                current = hardware_state.get("value")
                if current is not previous:
                    hardware_state.pop("poll_reset_candidate", None)
                    await asyncio.sleep(HARDWARE_POLL_SECONDS)
                    continue
                if current is not None and snapshot.ts_ns < current.ts_ns:
                    candidate = hardware_state.get("poll_reset_candidate")
                    if candidate is None or snapshot.ts_ns < candidate:
                        hardware_state["poll_reset_candidate"] = snapshot.ts_ns
                        await asyncio.sleep(HARDWARE_POLL_SECONDS)
                        continue
                    hardware_state.pop("poll_reset_candidate", None)
                else:
                    hardware_state.pop("poll_reset_candidate", None)
                received_at_ms = _store_hardware_snapshot(snapshot, hardware_state)
                await queue.put(
                    {
                        "type": "hardware",
                        "data": vitals_snapshot_to_dict(
                            snapshot, description_state["value"], received_at_ms
                        ),
                    }
                )
                await asyncio.sleep(HARDWARE_POLL_SECONDS)
        except asyncio.CancelledError:
            raise
        except Exception:
            await asyncio.sleep(retry_seconds)
            retry_seconds = min(retry_seconds * 2.0, 15.0)


async def _modules_loop(
    settings: ClientSettings,
    queue: asyncio.Queue[dict[str, Any]],
) -> None:
    retry_seconds = 1.0
    while True:
        try:
            ready = False
            while True:
                async with capability_endpoint(settings.atlas_endpoint, CONTRACT_VITALS_MODULES_GET) as endpoint:
                    response = await _unary_unary(
                        endpoint,
                        VITALS_MODULES_GET_PATH,
                        module_health_client_pb2.GetModuleHealthSnapshot_Request(),
                        module_health_client_pb2.GetModuleHealthSnapshot_Response,
                    )
                await queue.put(
                    {
                        "type": "modules",
                        "data": module_snapshot_to_dict(response.snapshot),
                    }
                )
                if not ready:
                    await _put_source(queue, "modules", "ready")
                    retry_seconds = 1.0
                    ready = True
                await asyncio.sleep(2.0)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await _put_source(queue, "modules", "error", _error_text(exc))
            await asyncio.sleep(retry_seconds)
            retry_seconds = min(retry_seconds * 2.0, 15.0)


async def _providers_loop(
    settings: ClientSettings,
    queue: asyncio.Queue[dict[str, Any]],
) -> None:
    while True:
        try:
            snapshot = await system_snapshot(settings.atlas_endpoint)
            await queue.put(
                {"type": "providers", "data": provider_snapshot_to_dict(snapshot)}
            )
            await _put_source(queue, "atlas", "ready")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await _put_source(queue, "atlas", "error", _error_text(exc))
        await asyncio.sleep(7.0)


async def stream_vitals_events(
    settings: ClientSettings, *, refresh_model: bool = False
) -> AsyncIterator[dict[str, Any]]:
    queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=64)
    description_state = {"value": fallback_robot_description()}
    hardware_state = {"value": None, "received_at_ms": 0}
    yield {
        "type": "description",
        "data": description_state["value"],
        "provisional": True,
    }
    tasks = [
        asyncio.create_task(
            _description_loop(
                settings, queue, description_state, hardware_state, refresh_model=refresh_model
            )
        ),
        asyncio.create_task(
            _hardware_loop(settings, queue, description_state, hardware_state)
        ),
        asyncio.create_task(
            _hardware_poll_loop(settings, queue, description_state, hardware_state)
        ),
        asyncio.create_task(_modules_loop(settings, queue)),
        asyncio.create_task(_providers_loop(settings, queue)),
    ]
    try:
        while True:
            yield await queue.get()
    finally:
        for task in tasks:
            task.cancel()
        with suppress(asyncio.CancelledError):
            await asyncio.gather(*tasks)
