import unittest
import json
from unittest import mock

from robonix_client.transport import (
    GRPC_CHANNEL_OPTIONS,
    ClientSettings,
    abort_turn,
    build_text_task,
    build_voice_context,
    grpc_channel,
)


class GrpcChannelTest(unittest.TestCase):
    def test_robot_channels_disable_desktop_proxy(self):
        sentinel = object()
        with mock.patch(
            "robonix_client.transport.grpc.aio.insecure_channel",
            return_value=sentinel,
        ) as create:
            self.assertIs(grpc_channel("http://robot.local:50051"), sentinel)
        create.assert_called_once_with(
            "robot.local:50051", options=GRPC_CHANNEL_OPTIONS
        )
        self.assertEqual(
            GRPC_CHANNEL_OPTIONS,
            (
                ("grpc.enable_http_proxy", 0),
                ("grpc.max_receive_message_length", 32 * 1024 * 1024),
            ),
        )

    def test_voice_context_marks_f2_as_barge_in(self):
        self.assertEqual(
            build_voice_context(),
            {
                "client": "robonix-client-gui",
                "interaction_mode": "voice",
                "barge_in": True,
            },
        )

    def test_voice_steer_is_bound_to_current_turn(self):
        self.assertEqual(
            build_voice_context(steer=True, expected_turn_id="turn-7"),
            {
                "client": "robonix-client-gui",
                "interaction_mode": "steer",
                "barge_in": True,
                "steer": True,
                "expected_turn_id": "turn-7",
            },
        )


class TaskIdentityTest(unittest.TestCase):
    def test_task_omits_user_id_so_liaison_can_fill_it(self):
        task = build_text_task(ClientSettings(), "hello")
        context = json.loads(task.context_json)
        self.assertNotIn("user_id", context)

    def test_task_keeps_explicit_user_id(self):
        task = build_text_task(ClientSettings(user_id="alice"), "hello")
        self.assertEqual(json.loads(task.context_json)["user_id"], "alice")


class AbortTurnTest(unittest.IsolatedAsyncioTestCase):
    async def test_submits_session_scoped_abort_task(self):
        settings = ClientSettings(
            liaison_endpoint="robot.local:50051", session_id="session-7"
        )
        channel = mock.MagicMock()
        submit = channel.unary_stream.return_value
        submit.return_value.__aiter__.return_value = []
        with mock.patch("robonix_client.transport.grpc_channel") as open_channel:
            open_channel.return_value.__aenter__.return_value = channel

            async for _ in abort_turn(settings):
                pass

        open_channel.assert_called_once_with(settings.liaison_endpoint)
        channel.unary_stream.assert_called_once()
        self.assertEqual(
            channel.unary_stream.call_args.args,
            ("/robonix.contracts.RobonixSystemLiaisonSubmit/SubmitTask",),
        )
        submit.assert_called_once()
        (task,) = submit.call_args.args
        self.assertEqual(task.session_id, settings.session_id)
        context = json.loads(task.context_json)
        self.assertIs(context["abort_turn"], True)
        self.assertEqual(context["interaction_mode"], "abort")
        self.assertNotIn("expected_turn_id", context)


class AtlasOwnershipTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        import asyncio
        from robonix_client import transport as t
        self.t = t
        self.live = set()
        self.connects = 0
        self.connect_attempts = 0
        self.queries = 0
        self.disconnects = 0
        self.fail_release = False
        self.endpoint = '127.0.0.1:50081'
        self.connect_gate = None
        self.close_gate = None
        self.connected = asyncio.Event()
        self.closing = asyncio.Event()
        self.patch = mock.patch.object(t, '_unary_unary', side_effect=self.rpc)
        self.patch.start()

    async def rpc(self, target, path, request, response_type, timeout=4.0):
        import asyncio
        from types import SimpleNamespace
        if path.endswith('/Query'):
            self.queries += 1
            await asyncio.sleep(.01)
            return SimpleNamespace(providers=[SimpleNamespace(id='provider', namespace='', capabilities=[
                SimpleNamespace(contract_id='contract', transport=1)])])
        if path.endswith('/ConnectCapability'):
            self.connect_attempts += 1
            if request.provider_id == 'stale':
                raise self.t.grpc.aio.AioRpcError(self.t.grpc.StatusCode.NOT_FOUND, (), (), 'unknown provider')
            self.connects += 1
            ident = str(self.connects)
            self.live.add(ident)
            self.connected.set()
            if self.connect_gate:
                await self.connect_gate.wait()
            return SimpleNamespace(channel_id=ident, endpoint=self.endpoint)
        if path.endswith('/DisconnectCapability'):
            self.disconnects += 1
            self.closing.set()
            if self.close_gate:
                await self.close_gate.wait()
            if self.fail_release:
                raise TimeoutError('Atlas temporarily unavailable')
            self.live.discard(request.channel_id)
            return SimpleNamespace()
        raise AssertionError(path)

    async def asyncTearDown(self):
        self.fail_release = False
        if self.connect_gate:
            self.connect_gate.set()
        if self.close_gate:
            self.close_gate.set()
        await self.t.reset_connection_caches()
        self.patch.stop()
        self.assertFalse(self.live)

    async def wait_closed(self):
        import asyncio
        async with asyncio.timeout(3):
            while self.live:
                await asyncio.sleep(.01)

    async def test_operations_release_on_success_error_and_timeout(self):
        for error in (None, RuntimeError('provider failed'), TimeoutError('deadline')):
            with self.subTest(error=error):
                try:
                    async with self.t.capability_endpoint('atlas:50051', 'contract') as endpoint:
                        self.assertEqual(endpoint, "atlas:50081")
                        self.assertEqual(len(self.live), 1)
                        if error:
                            raise error
                except (RuntimeError, TimeoutError) as exc:
                    self.assertIs(exc, error)
                self.assertFalse(self.live)
        self.assertEqual(self.queries, 1)
        self.assertEqual(self.connects, self.disconnects)

    async def test_concurrent_operations_share_discovery_but_own_registrations(self):
        import asyncio
        gate = asyncio.Event()
        async def operation():
            async with self.t.capability_endpoint('atlas:50051', 'contract'):
                if len(self.live) == 20:
                    gate.set()
                await gate.wait()
        await asyncio.wait_for(asyncio.gather(*(operation() for _ in range(20))), 3)
        self.assertEqual(self.queries, 1)
        self.assertEqual(self.connects, 20)
        self.assertFalse(self.live)

    async def test_cancelled_connect_releases_late_atlas_response(self):
        import asyncio
        self.connect_gate = asyncio.Event()
        async def operation():
            async with self.t.capability_endpoint('atlas:50051', 'contract'):
                self.fail('cancelled caller entered operation')
        task = asyncio.create_task(operation())
        await self.connected.wait()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.connect_gate.set()
        await self.wait_closed()

    async def test_invalid_connect_endpoint_still_releases_registration(self):
        self.endpoint = ''
        with self.assertRaises(self.t.RobonixApiError):
            async with self.t.capability_endpoint('atlas:50051', 'contract'):
                self.fail('invalid endpoint accepted')
        self.assertFalse(self.live)

    async def test_stream_cancel_and_cancelled_disconnect_finish_release(self):
        import asyncio
        entered = asyncio.Event()
        self.close_gate = asyncio.Event()
        async def stream():
            async with self.t.capability_endpoint('atlas:50051', 'contract'):
                entered.set()
                await asyncio.Event().wait()
        task = asyncio.create_task(stream())
        await entered.wait()
        self.assertEqual(len(self.live), 1)
        task.cancel()
        await self.closing.wait()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.close_gate.set()
        await self.wait_closed()

    async def test_release_failure_retries_and_capacity_cannot_use_liaison_fallback(self):
        import asyncio
        self.fail_release = True
        with mock.patch.object(self.t, 'MAX_ATLAS_CHANNELS', 1):
            async with self.t.capability_endpoint('atlas:50051', 'contract'):
                pass
            with self.assertRaises(self.t.AtlasChannelCapacityError):
                async with self.t.resolve_liaison(self.t.ClientSettings(atlas_endpoint='atlas:50051')):
                    self.fail('capacity bypassed by direct fallback')
            async with asyncio.timeout(3):
                while self.disconnects < 3:
                    await asyncio.sleep(.02)
            await asyncio.sleep(.05)
            self.assertEqual(self.disconnects, 3)
            self.assertEqual(len(self.live), 1)
            self.fail_release = False
            await self.t.reset_connection_caches()
            self.assertFalse(self.live)

    async def test_shutdown_cancels_stream_owner_and_rejects_new_connections(self):
        import asyncio
        entered = asyncio.Event()
        async def stream():
            async with self.t.capability_endpoint('atlas:50051', 'contract'):
                entered.set()
                await asyncio.Event().wait()
        task = asyncio.create_task(stream())
        await entered.wait()
        manager = self.t._atlas_channels[asyncio.get_running_loop()]
        await manager.stop()
        self.assertTrue(task.cancelled())
        self.assertFalse(self.live)
        with self.assertRaises(self.t.AtlasChannelCapacityError):
            async with self.t.capability_endpoint('atlas:50051', 'contract'):
                self.fail('new connection entered during shutdown')

    async def test_explicit_liaison_opens_no_atlas_registration(self):
        async with self.t.resolve_liaison(self.t.ClientSettings(liaison_endpoint='robot:50081')) as endpoint:
            self.assertEqual(endpoint, 'robot:50081')
        self.assertEqual(self.connects, 0)


    async def test_stale_provider_is_rediscovered_once_before_connect(self):
        self.t._discovery_cache.put(self.t._discovery_key('atlas:50051', 'contract'), 'stale')
        async with self.t.capability_endpoint('atlas:50051', 'contract'):
            self.assertEqual(len(self.live), 1)
        self.assertEqual(self.queries, 1)
        self.assertEqual(self.connect_attempts, 2)
        self.assertFalse(self.live)

    async def test_cancelled_shutdown_drains_inflight_connect_and_release(self):
        import asyncio
        self.connect_gate = asyncio.Event()
        async def operation():
            async with self.t.capability_endpoint('atlas:50051', 'contract'):
                await asyncio.Event().wait()
        owner = asyncio.create_task(operation())
        await self.connected.wait()
        manager = self.t._atlas_channels[asyncio.get_running_loop()]
        shutdown = asyncio.create_task(manager.stop())
        await asyncio.sleep(0)
        shutdown.cancel()
        await asyncio.sleep(0)
        shutdown.cancel()
        await asyncio.sleep(0)
        self.close_gate = asyncio.Event()
        self.connect_gate.set()
        await self.closing.wait()
        shutdown.cancel()
        await asyncio.sleep(0)
        self.close_gate.set()
        with self.assertRaises(asyncio.CancelledError):
            await asyncio.wait_for(shutdown, 3)
        await asyncio.gather(owner, return_exceptions=True)
        self.assertFalse(self.live)


@unittest.skipUnless(__import__('os').environ.get('ROBONIX_TEST_LIVE_ATLAS'), 'requires explicit live Atlas endpoint')
class LiveAtlasOwnershipTest(unittest.IsolatedAsyncioTestCase):
    async def test_real_read_services_and_vitals_stream_leave_no_registrations(self):
        import asyncio
        import os
        from robonix_client import transport as t
        from robonix_client.vitals_transport import load_joint_limits, stream_vitals_events
        settings = t.ClientSettings(atlas_endpoint=os.environ['ROBONIX_TEST_LIVE_ATLAS'])
        async def owned():
            state = await t._unary_unary(settings.atlas_endpoint, '/robonix.atlas.Atlas/InspectAtlas',
                t.atlas_pb2.InspectAtlasRequest(), t.atlas_pb2.InspectAtlasResponse)
            return [c for c in json.loads(state.json)['channels'].values() if c['consumer_id'] == t.CONSUMER_ID]
        counts = []
        try:
            for i in range(300):
                bridge = await t.discover_audio_bridge(settings, 'audio_client_bridge')
                self.assertTrue(bridge['endpoint'])
                self.assertTrue((await t.get_handsfree_status(settings))['available'])
                self.assertTrue(await load_joint_limits(settings))
                if i in (0, 49, 99, 199, 299):
                    counts.append(len(await owned()))
                    self.assertEqual(counts[-1], 0)
            stream = stream_vitals_events(settings)
            events = set()
            try:
                async with asyncio.timeout(30):
                    async for event in stream:
                        events.add(event['type'])
                        if {'description', 'hardware', 'modules'} <= events:
                            break
                self.assertTrue(await owned())
            finally:
                await stream.aclose()
            async with asyncio.timeout(15):
                while await owned():
                    await asyncio.sleep(.1)
            print('ATLAS_ACCEPTANCE ' + json.dumps({'consumer': t.CONSUMER_ID, 'rounds': 300,
                'counts': counts, 'events': sorted(events), 'after_stream_close': 0}))
        finally:
            await t.reset_connection_caches()
