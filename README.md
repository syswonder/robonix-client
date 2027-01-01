# Robonix Client

A Linux, macOS, and Windows web client for operating a running Robonix deployment. It provides
text tasks, voice turns, hands-free control, explicit Stop/steer behavior,
audio-device routing, live Pilot/RTDL execution events, and a Vitals workspace
for robot hardware and software health.

## Install Guide

Requirements:

- Linux, macOS, or Windows
- Python 3.11 or newer
- network access to the machine running Robonix Atlas
- a running Robonix deployment with Atlas, Liaison, Pilot, and Executor

Install from source:

```bash
git clone https://github.com/syswonder/robonix-client.git
cd robonix-client
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
pip install -e ".[audio]"
```

The `audio` extra installs the PortAudio adapter used for microphone and
speaker access. Install the system library first when needed.

Ubuntu/Debian:

```bash
sudo apt update
sudo apt install -y libportaudio2 portaudio19-dev
pip install -e ".[audio]"
```

macOS:

```bash
brew install portaudio
pip install -e ".[audio]"
```

Windows:

On Windows `sounddevice` ships its own PortAudio DLL and works
out of the box. If the audio server still cannot find any devices,
install a pre-built PyAudio wheel (which includes PortAudio) from
[elibroftw/pyaudio_portaudio](https://github.com/elibroftw/pyaudio_portaudio/releases)
— wheels are available for Python 3.10–3.14 (win_amd64):

```powershell
# Pick the wheel matching your Python version, e.g. cp312 for 3.12:
pip install https://github.com/elibroftw/pyaudio_portaudio/releases/download/v0.2.15/pyaudio-0.2.15-cp312-cp312-win_amd64.whl
pip install -e ".[audio]"
```

## Quick Start

Replace `ROBOT_IP` with the address of the machine that runs Robonix Atlas (see [Which IP should I enter?](#which-ip-should-i-enter)):

```bash
source .venv/bin/activate
robonix-client --robot-host ROBOT_IP
```

Open <http://127.0.0.1:7860/>.

The client starts its local audio service automatically. On Linux it uses the
desktop's PipeWire, PulseAudio, or ALSA devices through PortAudio. In the UI:

1. Confirm **Robot Host** is `ROBOT_IP` and **Atlas Port** is `50051`.
2. Click **Connect**. The status should become online.
3. Enter a small text task and click **Send**.
4. While a task is active, **Send** becomes **Steer** and **Stop** appears.
5. Open **Audio** to select and test microphone/speaker providers and devices.
6. Open **Vitals** to inspect the Soma-derived robot model, hardware signals,
   module reports, and Atlas providers.

`--host` and `--robot-host` are different:

- `--host 127.0.0.1` controls where this Web UI listens.
- `--robot-host ROBOT_IP` selects the remote Robonix machine.

Explicit `--robot-host` and `--atlas-port` values override their saved settings
for this launch without changing them. Omit either flag to use its saved value
or, if none is saved, its default.

Studio, Perception and Control read from the Client Gateway on the same robot.
Client connects to `http://ROBOT_IP:7870` unless another address is configured.

## Updating the client

Open **Settings → Connection → Version & Updates** to check for changes.
The browser checks on startup at most once every six hours for the same
checkout and revision. A manual check always queries the remote.

For a source install, run these commands from the checkout with the client
environment activated.

```bash
robonix-client update --check
robonix-client update
```

Each command checks the upstream. The second command fast-forwards a clean
`main` branch to the commit it just checked from the official repository.
The local Web UI applies the commit shown in its preview. If the checkout
or the fetched target changes, check again. Other branches and forks
without the official remote require a manual update. Package installs
check GitHub Releases and show an upgrade command.

Follow any dependency and restart instructions before using the updated
client. The updater does not restart the service or install dependencies.
For UI-only changes, refresh the page.

## Gateway views and Panel routes

Studio can manage a shared, in-memory Link directory on Gateway. Changes appear
in every Client connected to that Gateway and reset when Gateway restarts. Manual
HTTP links support direct URLs and proxied upstreams entered as a host and port,
for example `127.0.0.1:50107`. Studio embeds direct links like its registered
HTTP Links. The address must be reachable from Gateway for proxy Links. Gateway
proxies page resources and APIs, while Client serves those panels from dedicated
root ports.

Set another Gateway address only when it uses a different host or port:

```bash
robonix-client --robot-host ROBOT_IP --gateway-url http://GATEWAY_HOST:7870
```

The Gateway URL can also be saved in Settings or supplied through
`ROBONIX_CLIENT_GATEWAY_URL`. This flag/environment setting overrides the saved
value, and an empty value (`--gateway-url ""`) turns Gateway off. Clear the field
in Settings to go back to the robot's address. The address must be reachable from
the Client backend; HTTP Panel and media URLs also need to be reachable from the
browser. A remote browser cannot use the Client backend's loopback address to
reach a direct Link.

For a token-protected Gateway, set `ROBONIX_GATEWAY_TOKEN_FILE` to the path of
the same token file used by Gateway. Set the endpoint explicitly through
`--gateway-url` or `ROBONIX_CLIENT_GATEWAY_URL`. Client sends the token from its
backend over HTTP requests and WebSocket handshakes. Use HTTPS for a remote
endpoint, or use a loopback URL with an SSH tunnel. Restart Client after
changing the token. The Gateway token authenticates the Client backend.
If you expose the Client UI, protect its HTTP and WebSocket routes with an
authenticated reverse proxy or restrict access to a trusted network or tunnel.

In Perception, select an output source and open **Rendering** to choose a kind.
Optional JSON field mappings adapt a custom message, for example
`{"pose":"robot_pose"}` or `{"$":"frame"}` for a nested image. **Apply view**
checks a fresh sample before saving; **Automatic** restores the Gateway default.
Selections are saved by the Client server, keyed by Gateway, provider, contract
and version. Existing browser-local render settings are migrated on first use.
This menu applies to subscribable
sources; RPCs remain on-demand calls. Standard camera snapshot queries have
their own Capture view. Manual views require a Gateway version that advertises `render_kinds`.

The available Map and Status overviews appear above the grouped sources.
On first use, Perception prefers a ready camera, then an idle camera it can activate,
then a ready overview. A previously selected view takes priority when present.
The map preset lets you select the source for the robot pose, laser scan, point
cloud and occupancy grid. It prefers the mapping service's occupancy grid over
a navigation costmap when both are available. Hiding a layer releases its map subscription.
Other visible previews can continue using the same source. Layers with a declared `map` frame are displayed
without another transform. Other frames are transformed to `map` using Gateway's
TF lookup at the sample timestamp. Layers without a usable frame, timestamp or
transform are omitted and an alignment status is shown. Scene regions or objects
without a declared frame cannot be aligned; non-map scene data also requires a
ROS sample timestamp. This currently requires ROS TF; manual and non-ROS
transform configuration is not implemented.

HTTP pages in Studio offer **Direct** and **Proxy** under **Connection route**.
Proxy is the default. Direct uses the address published by Gateway. If a direct
page fails to load, Studio offers a switch back to Proxy. Route preferences stay
in this browser. Switching routes reloads the page without transferring its
session. RTSP and VNC use their video and desktop bridges.

Control provides keyboard and joystick motion, controller selection and speed
presets. Control options select single- or dual-joystick mode. In dual mode the
left stick commands forward and lateral motion, and the right stick commands
rotation; lateral movement requires a configured Gateway controller limit. Continuous controllers have initial priority; the selector is locked
during teleoperation. Deployment velocity limits gate continuous controllers;
bounded move uses the Gateway's advertised steps and does not support cancellation.
Standard camera snapshot queries appear in Perception with a Capture button.
Custom RPC and server-stream contracts require explicit Gateway
`read_only_contracts` configuration; subscribed perception sources do not. Generic write
operations and arm, gripper and hand controls are not exposed by Gateway.

With Gateway configured, an empty Studio offers **Add tool** to users who can manage
Links and **Refresh directory** to other users. A failed directory request reports
the disconnection and keeps an already open panel in place. Client does not scan ports as a fallback.
Without Gateway, Studio retains its legacy scanner using Robot Host; Perception
and Control ask for Gateway configuration. The legacy scanner's guessed ports
and titles do not participate in Link registration or route selection.

Gateway architecture, configuration and deployment acceptance are documented in
the Robonix checkout under `services/client_gateway/`. Source/frontend testing
instructions are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Connecting to a Robonix Machine

### Which IP should I enter?

Enter the IP or hostname of the machine that runs **Robonix Atlas**. It is not
the Mac client IP and not an unrelated development PC.

Good choices are:

- the robot's Tailscale IP when both machines use Tailscale;
- the robot's LAN IP when both machines are on the same trusted LAN;
- `127.0.0.1` only when Robonix and this client run on the same machine.

The required fields are:

| Field | Value |
|---|---|
| Robot Host | Atlas machine IP or hostname |
| Atlas Port | `50051` unless the deployment changed it |
| Liaison Endpoint | Leave empty; the client discovers Liaison through Atlas |
| User ID | Optional identity used by the deployment's access policy |

Liaison normally listens on port `50081`, but clients should discover it
through Atlas instead of hard-coding that port.

### Audio routing

For a Mac microphone/speaker, the Robonix deployment must include the
`audio_client_bridge` provider in client-initiated mode:

```yaml
primitive:
  - name: audio_client_bridge
    path: ./primitives/audio_client_bridge
    config:
      transport: reverse
      listen_port: 60002
```

The word `reverse` only describes connection ownership: the Mac connects to
the robot. The deployment does not store the Mac IP. The client discovers the
bridge endpoint through Atlas, opens one outbound WebSocket, and carries both
microphone and speaker PCM over that connection.

In **Audio**, select `audio_client_bridge` for input and/or output, then choose
the client machine's devices in **Primitive Devices**; each change applies
immediately. Start voice or hands-free, or use **Connect** in the bridge row, to
hand this machine's audio to the robot. If another client holds the bridge, the
client asks before taking it over. Run **Test microphone** and **Test speaker**
to confirm the route. Hands-free mode is disabled until explicitly enabled in
the UI.

## Testing with the Robonix Webots Example

This flow runs Webots and Robonix on a Linux machine and the client on Linux or macOS.
The same-host case also works by using `127.0.0.1` as Robot Host.

### 1. Prepare Robonix

On the Linux/Webots machine:

```bash
git clone --recursive https://github.com/syswonder/robonix.git
cd robonix
cd rust && make install && cd ..

export VLM_BASE_URL=https://api.openai.com/v1
export VLM_API_KEY=<your-key>
export VLM_MODEL=<your-model>

cd examples/webots
rbnx build
```

Use the reverse `audio_client_bridge` manifest block shown above if voice from
the Mac is part of the test. Text, planning, execution, and Stop tests do not
require client audio.

### 2. Start Webots

In terminal 1, from the Robonix repository root:

```bash
bash examples/webots/sim/start.sh
```

`office.wbt` is the default. To select another built-in world:

```bash
bash examples/webots/sim/start.sh --world complete_apartment.wbt
```

Wait until the simulator and Tiago controller are ready.

### 3. Start the Robonix stack

In terminal 2:

```bash
cd examples/webots
rbnx boot
```

Wait for Atlas, Liaison, Pilot, Executor, and the manifest providers to report
ready. `rbnx caps` can be used to confirm capability registration.

### 4. Start the client

On the client machine:

```bash
cd robonix-client
source .venv/bin/activate
robonix-client --robot-host <webots-machine-ip>
```

Open <http://127.0.0.1:7860/>, click **Connect**, and run the checks in this
order:

1. Send a harmless text request such as `Use Bash to print WEBOTS_CLIENT_OK`.
2. Send a longer Bash task, then send a **Steer** update while it runs.
3. Start another long Bash task and click **Stop**; verify the task becomes
   interrupted and its child process exits.
4. Inspect the RTDL tree and execution history for one plan/call per request.
5. Open **Vitals** and confirm the TIAGo body, hardware components, module
   health, and Atlas providers update without refreshing the page.
6. If audio bridge is enabled, select the route and devices, then test
   microphone, speaker, one Voice turn, then hands-free wake detection.
7. Only after those checks, test simulated camera/navigation capabilities.

Stop the environment with:

```bash
cd examples/webots
rbnx shutdown
bash sim/stop.sh
```

## Core Design

### Control path

```text
Browser UI
  -> local robonix-client FastAPI/WebSocket adapter
  -> Atlas discovery
  -> Liaison task/voice API
  -> Pilot planning harness
  -> Executor and registered capabilities
  -> structured Pilot/RTDL events back to the UI
```

The client does not embed a planner and does not call robot drivers directly.
Atlas is the source of provider endpoints; Liaison is the interaction gateway;
Pilot owns task/steer/abort semantics; Executor owns running capability calls.

### Vitals path

The browser opens `/ws/vitals` on the local FastAPI process. That adapter
discovers and combines these robot-local contracts through Atlas:

- `robonix/system/soma/get_yaml` and `robonix/system/soma/get_urdf` describe
  the body and its components;
- `robonix/system/vitals/stream` supplies hardware health and power state;
- `robonix/system/vitals/modules/get` supplies software module health;
- the Atlas provider snapshot supplies provider lifecycle state.

The 3D view uses a model URL when the Soma description provides one, then a
URDF with browser-renderable visual geometry, and finally a procedural renderer
selected from robot family and component types. Vitals reads the URDF XML from
`get_urdf` and requests its resources with `include_assets=true` on a cache miss.
The browser loads cached resources from `/api/vitals/urdf-assets/`.

As soon as Soma returns the component tree, Vitals uses it for telemetry and
alerts, even while the 3D model is loading. Concurrent viewers share the model
download. An explicit refresh starts a new download for everyone waiting on
that model. Reconnecting to the same robot keeps the last working geometry
until a replacement is ready.

The client imposes no elapsed-time limit on GetUrdf or browser model loads.
After 15 seconds the view indicates that loading continues. Telemetry stays
live, and actual transfer failures still trigger retries. Closing the last
subscriber cancels a pending resource download.

Actuators that report `torque_enabled=0` remain healthy but are presented as
yellow `idle` components. This readiness state propagates to their parent robot
for rendering and does not create a warning incident.

Vitals persists hardware, module, and provider incidents in
`~/.local/share/robonix-client/vitals-alerts.sqlite3`. Set
`ROBONIX_CLIENT_VITALS_DB` to use another database path. A reported anomaly is
`active`; after the source becomes healthy it remains `recovered` in the alert
center until an operator confirms it as resolved. Active incidents cannot be
cleared manually, and resolved incidents remain available in alert history.

The compiled browser bundles and shared ESM chunks are committed under `src/robonix_client/static`, so
Node.js is not required to run the Python package. To rebuild or test the
Vitals frontend after changing `frontend/src/vitals.js`:

```bash
cd frontend
npm ci
npm run build
npm run test:visual
```

### Turn behavior

- **Send** starts a new task when the session is idle.
- **Steer** targets the active turn using its expected turn ID. Stale steer is
  rejected rather than applied to a newer task.
- **Stop** sends an abort control event. Pilot interrupts the active turn and
  Executor cancels running work, including Bash child processes. If an F2
  session is recording, recognizing, or speaking, Stop also cancels that voice
  stream and releases its audio devices.
- Pressing **F2** while TTS is active performs barge-in: the old reply is
  interrupted, then a fresh voice capture starts. TTS is never recorded back
  into the new turn.
- Voice steer ASR text is shown as a `voice steer` user message and is fenced to
  the active turn ID.
- Capture ends after speech plus 1.2 seconds of silence. If no speech is
  detected, it exits with a visible error after 5 seconds instead of occupying
  the microphone for the full record limit.
- Planning and node state are structured events. Only a completed answer or a
  real user-input boundary becomes an assistant reply.
- **New Session** is disabled while a task is active, so it cannot hide an
  execution that is still running.

### Audio path

```text
Linux audio or macOS CoreAudio
  <-> local audio service
  <-> outbound WebSocket to audio_client_bridge on the robot
  <-> standard Robonix mic/speaker contracts
  <-> Liaison + Speech
```

The bridge-specific endpoint is discovered through the optional
`robonix/primitive/audio/bridge_info` capability. Normal robot-local audio
drivers do not need that capability.

## Atlas channel ownership

Each Client process uses `robonix-client/gui/<pid>-<random>` as its consumer ID.
Discovery caches provider IDs for 30 seconds. Each operation opens an Atlas
channel and releases it when the operation finishes; a stream holds its channel
until it ends or is cancelled. Browser disconnects cancel even silent upstream
streams; Vitals continues monitoring alerts across page navigation. Unary calls still share pooled gRPC connections.
An explicitly configured Liaison endpoint connects directly without an Atlas channel.

The Client permits at most 128 active, opening or failed-release registrations
per event loop. Failed releases are logged and retried up to three times during
normal operation. Retained IDs count toward that limit; shutdown attempts cleanup
again. Connect results that arrive after caller cancellation are also released.

Atlas does not expire registrations when a Client process exits. A forced kill
or a lost Connect response can still leave registrations behind. Inspect the
consumer ID and stop its Client before using Atlas's existing
`DisconnectCapability` RPC to remove historical records. Do not remove records
belonging to a running Client or another consumer.

## Troubleshooting

- **Client page does not open:** check that `robonix-client` is running on
  `127.0.0.1:7860`.
- **Robot stays offline:** verify the entered host is the Atlas machine and that
  `<robot-host>:50051` is reachable from the client machine.
- **Vitals stays unknown:** confirm Soma and Vitals are active in Atlas and
  expose the contracts listed in the Vitals path section.
- **Liaison unavailable:** leave the endpoint empty and confirm Liaison is
  registered in Atlas.
- **Audio bridge unavailable:** confirm the deployment uses
  `audio_client_bridge`, port `60002` is reachable, and the provider exposes
  `bridge_info`.
- **Microphone test reports digital silence:** every PCM sample was zero. Check
  hardware mute and Linux/macOS audio routing, or select `audio_client_bridge`
  and a real input device. Quiet nonzero background audio is accepted.
- **Linux audio service is offline:** install `libportaudio2` and the `audio`
  extra, then run `python -m sounddevice` to confirm that input and output
  devices are visible in the same desktop session that runs the client.
- **Stop does not end a task:** inspect the RTDL event history and Executor log;
  a successful Stop must produce an interrupted turn and a cancelled running
  plan.

## Related

- Robonix core: <https://github.com/syswonder/robonix>


### Control across robot deployments

Speed presets use 30%, 65% and 100% of the controller's advertised limits.
The safe preset also retains ceilings of 0.25 m/s and 0.5 rad/s.
Custom speeds stay within the same controller limits. Client locks controllers
without a complete set of limits from Gateway. Bounded steps use the advertised
distance and angle. Client keeps an unconfirmed move in the current browser tab
across reloads and asks the operator to verify it before rearming that provider,
including after a Gateway restart.
The control HUD distinguishes command velocity from measured odometry for the
selected provider and marks expired measurements unavailable. IMU cards show
roll and pitch. Hidden odometry cards still feed the selected controller's
measured-velocity HUD; page exit closes the subscriptions.

Perception and Control share saved render-kind and field-mapping preferences.
Changing a representation reconnects its subscription. Source errors retain
their missing-data, stale-data or decode-failure explanation.

Client sends a distinct control ID per armed operation. Gateway enforces
provider ownership, limits and a continuous-command timeout. Bounded steps
explicitly show that cancellation is unavailable; leaving keyboard mode does
not claim to cancel a submitted step. These protections require an updated
Gateway and do not replace a robot's own motion watchdog.
