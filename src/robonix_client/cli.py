from __future__ import annotations

import argparse
import os
import sys

import uvicorn


def _run_update_cli(argv: list[str]) -> int:
    from .update_api import apply_git_update, check_update_status

    parser = argparse.ArgumentParser(prog="robonix-client update")
    parser.add_argument("--check", action="store_true", help="Only check for updates without pulling")
    args = parser.parse_args(argv)

    status = check_update_status(check_remote=True, is_local=True)
    head = f"v{status['version']}" + (f" ({status['commit']})" if status["commit"] else "")
    print(f"Current: {head} [{status['mode']}]")
    if status["status"] == "error":
        print(f"Check failed: {status['error']}", file=sys.stderr)
        return 1
    if status["status"] == "up_to_date":
        print("Already up to date.")
        return 0
    if status["status"] == "package":
        print(f"Upgrade via: {status['updateCommand']}")
        return 0
    if status["updates"]:
        print(f"{status['behindCount']} new commit(s) available on {status['upstream']}:")
        for item in status["updates"]:
            print(f"  {item['sha']} {item['subject']} ({item['date']})")
    elif status.get("latestRelease"):
        print(f"Latest release: {status['latestRelease']} ({status['releaseUrl']})")

    if status.get("depsChanged"):
        print("This update requires reinstalling dependencies and restarting the client.")
    elif status.get("restartRequired"):
        print("This update requires restarting the client.")
    if args.check:
        if not status["canApply"]:
            print(f"Manual update ({status['status']}): {status['updateCommand']}")
        return 0
    if not status["canApply"]:
        print(f"Cannot auto-update ({status['status']}). Command: {status['updateCommand']}", file=sys.stderr)
        return 1

    try:
        result = apply_git_update(expected_head=status["currentSha"], target_sha=status["targetSha"])
    except Exception as exc:
        print(f"Update failed: {exc}", file=sys.stderr)
        return 1
    if not result["updated"]:
        print("Already up to date.")
        return 0
    print(f"Updated {result['before']} -> {result['after']} ({result['changedCount']} file(s) changed).")
    if result["depsChanged"]:
        print(f"Dependencies changed. In the client checkout run: {result['commandHint']}")
    if result["restartRequired"]:
        print("Backend files changed. Restart robonix-client to apply.")
    elif result["frontendChanged"]:
        print("Static assets updated. Refresh the browser to apply.")
    return 0


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "update":
        return _run_update_cli(sys.argv[2:])
    parser = argparse.ArgumentParser(prog="robonix-client")
    parser.add_argument("--host", default="127.0.0.1", help="WebUI bind host")
    parser.add_argument("--port", type=int, default=7860, help="WebUI bind port")
    parser.add_argument("--robot-host", help="Remote Robonix host to use for this launch")
    parser.add_argument("--atlas-port", type=int, help="Remote Atlas gRPC port to use for this launch")
    parser.add_argument("--user-id", default="", help="Default client user id, for example voice:wheatfox")
    parser.add_argument("--session-id", default="", help="Initial session id")
    parser.add_argument("--session-title", default="", help="Initial session title shown in chat")
    parser.add_argument("--mic-node-id", default="", help="Atlas provider id for the client-facing microphone")
    parser.add_argument("--mic-device-id", default="", help="Device id selected in the microphone provider")
    parser.add_argument("--speaker-node-id", default="", help="Atlas provider id for response playback")
    parser.add_argument("--speaker-device-id", default="", help="Device id selected in the speaker provider")
    parser.add_argument("--tts-node-id", default="", help="Atlas provider id for speech synthesis")
    parser.add_argument("--audio-server-host", default="", help="Local audio device server health/WebSocket host for the browser UI")
    parser.add_argument("--audio-server-bind-host", default="", help="Local audio device server bind host")
    parser.add_argument("--audio-server-port", type=int, default=0, help="Local audio device server WebSocket port")
    parser.add_argument("--audio-server-ui-host", default="", help="Local audio device server debug UI bind host")
    parser.add_argument("--reload", action="store_true", help="reload during local development")
    parser.add_argument("--access-log", action="store_true", help="Enable per-request HTTP access logs")
    parser.add_argument("--gateway-url", help="Client Gateway HTTP address for Studio and Perception")
    args = parser.parse_args()
    if args.gateway_url is not None:
        from .gateway_api import normalize_gateway_url

        try:
            os.environ["ROBONIX_CLIENT_GATEWAY_URL"] = normalize_gateway_url(args.gateway_url)
        except ValueError as exc:
            parser.error(str(exc))

    endpoint_overrides = []
    if args.robot_host is not None:
        host = args.robot_host.strip()
        if not host:
            parser.error("--robot-host must not be empty")
        os.environ["ROBONIX_ROBOT_HOST"] = host
        endpoint_overrides.append("ROBONIX_ROBOT_HOST")
    if args.atlas_port is not None:
        if not 1 <= args.atlas_port <= 65535:
            parser.error("--atlas-port must be between 1 and 65535")
        os.environ["ROBONIX_ATLAS_PORT"] = str(args.atlas_port)
        endpoint_overrides.append("ROBONIX_ATLAS_PORT")
    os.environ["ROBONIX_CLIENT_CLI_ENDPOINT_OVERRIDES"] = ",".join(endpoint_overrides)
    if args.user_id:
        os.environ["ROBONIX_CLIENT_USER_ID"] = args.user_id
    if args.session_id:
        os.environ["ROBONIX_CLIENT_SESSION_ID"] = args.session_id
    if args.session_title:
        os.environ["ROBONIX_CLIENT_SESSION_TITLE"] = args.session_title
    if args.mic_node_id:
        os.environ["ROBONIX_CLIENT_MIC_NODE_ID"] = args.mic_node_id
    if args.mic_device_id:
        os.environ["ROBONIX_CLIENT_MIC_DEVICE_ID"] = args.mic_device_id
    if args.speaker_node_id:
        os.environ["ROBONIX_CLIENT_SPEAKER_NODE_ID"] = args.speaker_node_id
    if args.speaker_device_id:
        os.environ["ROBONIX_CLIENT_SPEAKER_DEVICE_ID"] = args.speaker_device_id
    if args.tts_node_id:
        os.environ["ROBONIX_CLIENT_TTS_NODE_ID"] = args.tts_node_id
    if args.audio_server_host:
        os.environ["ROBONIX_CLIENT_AUDIO_SERVER_HOST"] = args.audio_server_host
    if args.audio_server_bind_host:
        os.environ["ROBONIX_CLIENT_AUDIO_SERVER_BIND_HOST"] = args.audio_server_bind_host
    if args.audio_server_port:
        os.environ["ROBONIX_CLIENT_AUDIO_SERVER_PORT"] = str(args.audio_server_port)
    if args.audio_server_ui_host:
        os.environ["ROBONIX_CLIENT_AUDIO_SERVER_UI_HOST"] = args.audio_server_ui_host

    uvicorn.run(
        "robonix_client.app:app",
        host=args.host,
        port=args.port,
        # Uvicorn's SansIO backend can log an incomplete handshake after sending
        # a valid ASGI WebSocket denial response. Use the working backend explicitly.
        ws="websockets",
        reload=args.reload,
        access_log=args.access_log,
    )
    return 0
