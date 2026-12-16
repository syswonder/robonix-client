# Contributing to Robonix Client

Robonix Client accepts contributions from people who can review, explain,
license, validate, and maintain the changes they submit.

## Prepare and validate a focused change

Base work on the latest `main` branch and keep each commit limited to one
independently reviewable problem. Run the Python tests and, for frontend
changes, rebuild the bundle and run the Playwright suite:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -e '.[audio]' pytest
.venv/bin/python -m pytest -q tests

cd frontend
npm ci
npm run build:all
npx playwright install chromium
npm run test:visual
```

`build` and `build:all` build all entry points with esbuild ESM splitting.
`build:novnc` and `build:perception` remain compatibility aliases for the full build.
Commit the entry bundles and `static/chunks/` together. Perception 3D and noVNC
load when used; Vitals creates its WebGL viewport on first entry.
CI checks bundles and shared chunks against a fresh build.

Run `npm run test:unit` for bounded binary decoding and camera recovery.
`test:visual` runs desktop/mobile UI tests against an isolated Client.
Live H264 coverage requires `ROBONIX_LIVE_MEDIA_GATEWAY`.

For changes across the Client/Gateway boundary, also run:

```bash
ROBONIX_CORE_ROOT=/path/to/robonix \
ROBONIX_GATEWAY_TEST_PYTHON=/path/to/gateway/venv/bin/python \
npm run test:integration
```

The companion checkout must contain `services/client_gateway` and
`pylib/robonix-api`. Install those packages and pytest in a separate Gateway
virtual environment; the SDK and Client require different grpcio versions.
The suite starts real Client/Gateway processes on loopback ports 18860/18870
and controls Atlas/provider channels at the bottom boundary. It does not
intercept browser requests. Missing companion source is an error.
The `Gateway integration` workflow accepts a published companion revision;
run it with the revision containing the corresponding Gateway changes.

For a running Webots deployment with space for a 0.1 m backward step and a
15 degree turn:

```bash
ROBONIX_WEBOTS_CLIENT_URL=http://127.0.0.1:17866 \
ROBONIX_WEBOTS_MOVE_PROVIDER=tiago_chassis npm run test:webots
```

This suite sends real motion commands. It verifies cold depth, Capture,
measured travel/rotation and stopped odometry. It is separate from normal CI.
Use pytest for the full Python suite; unittest discovery omits function-style
Gateway relay tests.

## Commit messages

Use Conventional Commits:

```text
<type>(optional scope): <imperative description>
```

## Human authorship and AI assistance

The Git author must be a human contributor. The committer must also be human,
except for GitHub's `GitHub <noreply@github.com>` web-flow identity when GitHub
applies a human-reviewed merge.

Repository automation and AI coding agents must not be named as authors or
committers. Do not attribute authorship or responsibility to an AI agent with
`Co-authored-by`, `Co-developed-by`, `Signed-off-by`, `Reviewed-by`,
`Tested-by`, `Acked-by`, or `Suggested-by` trailers.

The human author must review and understand the complete change, confirm its
provenance and license compatibility, run appropriate validation, and accept
full responsibility for correctness, security, and maintenance.

AI assistance is permitted. Disclose material assistance only with:

```text
Assisted-by: AGENT_NAME:MODEL_VERSION [TOOL ...]
```

For example:

```text
Assisted-by: Codex:gpt-5.6
```

`Assisted-by` identifies a tool, not a person: do not include an email address.
CI checks every commit introduced by a pull request or protected-branch push.
After a force-push makes the previous base unavailable, it audits the complete
history reachable from the new head.

Run the same check locally with:

```bash
python3 scripts/check_commit_authorship.py --base origin/main --head HEAD
```


## Atlas lifecycle acceptance

The normal backend suite covers successful calls, errors, cancellation during
Connect and Disconnect, failed-release backpressure, provider replacement and
shutdown. Run it with `python -m pytest tests`.

For a running Webots deployment with Soma, Vitals, Liaison and
`audio_client_bridge`, run the explicit live test:

```bash
ROBONIX_TEST_LIVE_ATLAS=127.0.0.1:50051 python -m pytest -s tests/test_transport_channel.py -k LiveAtlas
```

It performs 300 rounds of read-only service calls and opens/closes a Vitals
stream. Atlas inspection must show zero remaining channels for the test process.
It never disconnects another consumer's registrations.

For browser acceptance, start an isolated Client with
`ROBONIX_CLIENT_REVERSE_AUDIO=0`, then run from `frontend/`:

```bash
ROBONIX_ATLAS_CLIENT_URL=http://127.0.0.1:17863 ROBONIX_ATLAS_CLIENT_PID=<client-pid> npx playwright test --config playwright.atlas.config.js
```

This test uses the live UI and providers without mocked routes. It checks robot
telemetry, joint limits, handsfree status, twelve Vitals/Chat navigation cycles,
and channel counts after closing the browser. Set `ROBONIX_ATLAS_ENDPOINT` for a
nondefault Atlas or `ROBONIX_RBNX` for a nondefault `rbnx` executable.


## Control compatibility acceptance

Run `npm run test:unit` and `npm run test:integration` from `frontend/`.
The integration suite drives real Client/Gateway HTTP and WebSocket servers
with controlled providers. It covers speed ceilings, measured telemetry,
ownership conflicts, automatic zero velocity, socket fallback, shared render
preferences, missing data, IMU estimates and pending bounded steps.

For an isolated running robot simulation, use the opt-in live test:

```bash
ROBONIX_CONTROL_CLIENT_URL=http://127.0.0.1:17865 ROBONIX_CONTROL_PROVIDER=go2_chassis npx playwright test -c playwright.control-live.config.js
```

Read-only checks run by default. Setting `ROBONIX_CONTROL_ALLOW_MOTION=1`
adds a one-second keyboard pulse at the safe preset and short command-timeout
checks. Verify the target is an isolated simulation before enabling movement.
The test checks measured displacement, provider ownership and final velocity;
it records the result and a screenshot in `frontend/control-live-results/`.
