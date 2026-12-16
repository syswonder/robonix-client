"""Real Gateway HTTP/WS with controlled Atlas and provider channels."""
from pathlib import Path
from types import SimpleNamespace as NS
from threading import Event, Thread
import json
import os
import struct
import sys
import time

core = Path(os.environ.get("ROBONIX_CORE_ROOT", Path(__file__).resolve().parents[3] / "robonix"))
for path in (core / "services/client_gateway", core / "pylib/robonix-api"):
    if not path.is_dir():
        raise RuntimeError(f"Companion source is required: {path}")
    sys.path.insert(0, str(path))

import uvicorn
from fastapi.responses import HTMLResponse
from client_gateway.app import create_app
from client_gateway.capabilities import Capabilities
from client_gateway.config import GatewayConfig
from robonix_api.atlas_types import Capability, CapabilityProvider, ContractDescriptor, FieldSpec, Kind, LifecycleState, Transport

TWIST = "robonix/primitive/chassis/twist_in"
ODOM = "robonix/primitive/chassis/odom"
IMU = "robonix/primitive/imu/imu"
GNSS_FIX = "robonix/primitive/gnss/fix"
GNSS_STATUS = "robonix/primitive/gnss/rtk_status"
MOVE = "robonix/primitive/chassis/move"
RGB = "fixture/rgb"
DEPTH = "fixture/depth"
GRID = "fixture/grid"
SILENT = "fixture/silent"
STREAM = "fixture/stream"
INPUT = "fixture/input"
SNAPSHOT = "robonix/primitive/camera/snapshot"
contracts = [
    ContractDescriptor(TWIST, "1", mode="topic_in", io_msg_type="geometry_msgs/msg/Twist"),
    ContractDescriptor(ODOM, "1", mode="topic_out", io_msg_type="nav_msgs/msg/Odometry"),
    ContractDescriptor(IMU, "1", mode="topic_out", io_msg_type="sensor_msgs/msg/Imu"),
    ContractDescriptor(GNSS_FIX, "1", mode="topic_out", io_msg_type="sensor_msgs/msg/NavSatFix"),
    ContractDescriptor(GNSS_STATUS, "1", mode="topic_out", io_msg_type="gnss/msg/GnssStatus"),
    ContractDescriptor(RGB, "1", mode="topic_out", io_msg_type="sensor_msgs/msg/Image"),
    ContractDescriptor(DEPTH, "1", mode="topic_out", io_msg_type="sensor_msgs/msg/Image"),
    ContractDescriptor(GRID, "1", mode="topic_out", io_msg_type="nav_msgs/msg/OccupancyGrid"),
    ContractDescriptor(SILENT, "1", mode="topic_out"),
    ContractDescriptor(STREAM, "1", mode="rpc_server_stream"),
    ContractDescriptor(INPUT, "1", mode="topic_in", io_msg_type="fixture/Goal", msg_fields=(FieldSpec("x", "float64", is_primitive=True),)),
    ContractDescriptor(MOVE, "1", mode="rpc"),
    ContractDescriptor(SNAPSHOT, "1", mode="rpc", srv_response_fields=(FieldSpec("image", "sensor_msgs/msg/Image"),)),
    ContractDescriptor("robonix/system/soma/get_yaml", "1", mode="rpc"),
    ContractDescriptor("robonix/system/soma/get_urdf", "1", mode="rpc"),
]
state = {"move_error": False, "move_delay_s": 0., "imu_orientation": True, "paused": False,
         "registration": "one", "gnss_fixed": False}
channels = []
received = []

def ros_fields(**fields):
    return NS(**fields, get_fields_and_field_types=lambda: dict.fromkeys(fields))

def image(depth=False):
    return NS(get_fields_and_field_types=lambda: {"width": "uint32", "height": "uint32", "encoding": "string"}, width=8, height=6, step=32 if depth else 24, encoding="32FC1" if depth else "rgb8",
              is_bigendian=False, data=struct.pack("<48f", *([1.5] * 48)) if depth else bytes([80, 150, 220]) * 48)

class Channel:
    is_async = False
    def __init__(self, contract):
        self.contract, self.closed, self.stop = contract, False, Event()
        self.channel_id = str(len(channels))
        channels.append(self)

    def subscribe(self, callback):
        def samples():
            while not self.stop.is_set():
                if not state["paused"]:
                    if self.contract in (RGB, DEPTH):
                        callback(image(self.contract == DEPTH))
                    elif self.contract == ODOM:
                        v = NS(x=.031, y=0., z=0.)
                        callback(NS(header=NS(stamp=NS(sec=1,nanosec=0),frame_id="odom"), child_frame_id="base",
                            pose=NS(pose=NS(position=NS(x=0.,y=0.,z=0.), orientation=NS(x=0.,y=0.,z=0.,w=1.))),
                            twist=NS(twist=NS(linear=v, angular=NS(x=0.,y=0.,z=.007)))))
                    elif self.contract == IMU:
                        callback(NS(header=NS(stamp=NS(sec=1,nanosec=0),frame_id="imu"),
                            orientation=NS(x=0.,y=0.,z=0.,w=1.), orientation_covariance=([0.]*9 if state["imu_orientation"] else [-1.]+[0.]*8),
                            angular_velocity=NS(x=.12,y=.34,z=.56), angular_velocity_covariance=[0.]*9,
                            linear_acceleration=NS(x=0.,y=0.,z=9.8), linear_acceleration_covariance=[0.]*9))
                    elif self.contract in (GNSS_FIX, GNSS_STATUS):
                        fixed = state["gnss_fixed"]
                        stamp = ros_fields(sec=2 if fixed else 1, nanosec=0)
                        if self.contract == GNSS_FIX:
                            callback(ros_fields(header=ros_fields(stamp=stamp), status=ros_fields(status=2 if fixed else -1),
                                                latitude=31.25 if fixed else float("nan"),
                                                longitude=121.5 if fixed else float("nan")))
                        else:
                            callback(ros_fields(state=6 if fixed else 2, satellites=12, hdop=.82,
                                                fix_stamp_valid=True, fix_stamp=stamp))
                    elif self.contract == GRID:
                        callback(NS(info=NS(width=4, height=3, resolution=.1,
                            origin=NS(position=NS(x=0,y=0,z=0), orientation=NS(x=0,y=0,z=0,w=1))), data=[0,0,100,-1]*3))
                        return
                self.stop.wait(.15)
        Thread(target=samples, daemon=True).start()

    def call(self, request, *, timeout=None):
        received.append({"contract": self.contract, "request": request})
        if self.contract == MOVE:
            time.sleep(state["move_delay_s"])
            ack = {"error": "motor unavailable"} if state["move_error"] else {"status": "done"}
            return NS(status=NS(data=json.dumps(ack)))
        if self.contract == SNAPSHOT:
            return NS(image=image())
        if self.contract.endswith("get_yaml"):
            return NS(robot_id="fixture-robot")
        if self.contract.endswith("get_urdf"):
            return NS(urdf_xml='<robot><joint name="shoulder" type="revolute"><limit lower="-2" upper="2"/></joint></robot>')
        def items():
            self.stop.wait(60)
            if not self.closed:
                yield {"value": 1}
        return items()

    def publish(self, request):
        received.append({"contract": self.contract, "request": request, "at": time.monotonic()})

    def close(self, *, timeout):
        self.closed = True
        self.stop.set()

class Atlas:
    def list_contracts(self, *args, **kwargs):
        return contracts

    def query(self, **kwargs):
        return [CapabilityProvider("fixture", Kind.PRIMITIVE, "fixture", state=LifecycleState.ACTIVE,
            registration_id=state["registration"], capabilities=tuple(Capability("fixture", Kind.PRIMITIVE,
                c.id, Transport.ROS2 if c.mode.startswith("topic_") else Transport.GRPC) for c in contracts))]

    def connect_channel(self, *, contract_id, **kwargs):
        return Channel(contract_id)

config = GatewayConfig(
    fixed_links=[{"owner_id": "fixture", "name": "maps", "source": "package",
                  "title": "Fixture Map", "upstream_url": "http://127.0.0.1:18870/fixture/"}],
    host="127.0.0.1", port=int(os.environ.get("ROBONIX_GATEWAY_E2E_PORT", "18870")),
    source_idle_ttl_s=5, discovery_interval_s=.1, max_streams=2,
    read_only_contracts={STREAM},
    controllers={"fixture": {"linear_x_max_mps": .25, "linear_y_max_mps": .25, "angular_z_max_rad_s": .5}},
    move_limits={"fixture": {"forward_m": .1, "rotate_deg": 15}})
caps = Capabilities(Atlas(), "fixture", config)

class FixtureTransforms:
    def start(self):
        pass

    def close(self):
        pass

    def lookup(self, source, target, sec, nanosec):
        return {"source_frame": source, "target_frame": target,
                "stamp": {"sec": sec, "nanosec": nanosec},
                "translation": {"x": .18, "y": 0., "z": .425},
                "rotation": {"x": 0., "y": 0., "z": 0., "w": 1.}}

app = create_app(config, caps, transforms=FixtureTransforms())

@app.get("/fixture/panel/", response_class=HTMLResponse)
def editor():
    return '<h1>Proxied map editor</h1><span id="panel-status"></span><script>fetch("/state").then(r => r.text()).then(v => document.querySelector("#panel-status").textContent = v)</script>'

@app.get("/fixture/panel/state")
def map_editor_state():
    return "Proxy routes root resources"

@app.get("/fixture/state")
def inspect():
    return {**state, "received": received, "channels": [{"contract": c.contract, "closed": c.closed} for c in channels]}

@app.post("/fixture/state")
def change(body: dict):
    if "max_streams" in body:
        config.max_streams = int(body["max_streams"])
    state.update({key: value for key, value in body.items() if key in state})
    return state

uvicorn.run(app, host="127.0.0.1", port=config.port, access_log=False, timeout_graceful_shutdown=1)
