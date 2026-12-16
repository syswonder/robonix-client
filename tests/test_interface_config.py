import pathlib
import tempfile
import unittest
import unittest.mock

from fastapi.testclient import TestClient

import robonix_client.app as app_module


class InterfaceConfigTest(unittest.TestCase):
    def _patch_settings(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = pathlib.Path(tmp.name) / "settings.yaml"
        patcher = unittest.mock.patch.object(app_module, "SETTINGS_PATH", path)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_interface_configuration_is_persisted_and_origin_checked(self):
        self._patch_settings()
        payload = {"version": 1, "perception": {"source": {"kind": "pose", "mapping": "{}"}},
                   "controls": {"operation": {"type": "slider", "field": "position"}}}
        with TestClient(app_module.app) as client:
            self.assertEqual(client.get("/api/interface-config").json()["controls"], {})
            self.assertEqual(
                client.put("/api/interface-config", json=payload,
                           headers={"origin": "https://other"}).status_code, 403)
            self.assertEqual(
                client.put("/api/interface-config", json=payload,
                           headers={"origin": "http://testserver"}).status_code, 200)
            invalid = {"version": 2, "controls": {}}
            self.assertEqual(
                client.put("/api/interface-config", json=invalid,
                           headers={"origin": "http://testserver"}).status_code, 422)
        with TestClient(app_module.app) as client:
            self.assertEqual(client.get("/api/interface-config").json(), payload)

    def test_independent_updates_do_not_overwrite_each_other(self):
        self._patch_settings()
        with TestClient(app_module.app) as client:
            headers = {"origin": "http://testserver"}
            for section, key in [("perception", "camera"), ("perception", "lidar")]:
                self.assertEqual(
                    client.patch("/api/interface-config", headers=headers,
                                 json={"section": section, "key": key,
                                       "value": {"kind": "fields"}}).status_code, 200)
            data = client.get("/api/interface-config").json()
            self.assertEqual(data["perception"]["camera"]["kind"], "fields")
            self.assertEqual(data["perception"]["lidar"]["kind"], "fields")
            self.assertEqual(
                client.patch("/api/interface-config", headers=headers,
                             json={"section": "perception", "key": "camera",
                                   "value": {"kind": "pose"}, "if_missing": True}).status_code, 200)
            self.assertEqual(
                client.get("/api/interface-config").json()["perception"]["camera"]["kind"],
                "fields")

    def test_import_merges_configuration_and_rejects_invalid_file(self):
        self._patch_settings()
        with TestClient(app_module.app) as client:
            headers = {"origin": "http://testserver"}
            self.assertEqual(
                client.put("/api/interface-config", headers=headers,
                           json={"version": 1,
                                 "controls": {"first": {"kind": "form"}}}).status_code, 200)
            incoming = {"version": 1, "perception": {"camera": {"kind": "pose"}},
                        "controls": {}}
            self.assertEqual(
                client.post("/api/interface-config/import", headers=headers,
                            json=incoming).status_code, 200)
            saved = client.get("/api/interface-config").json()
            self.assertIn("first", saved["controls"])
            self.assertIn("camera", saved["perception"])
            self.assertEqual(
                client.put("/api/interface-config", headers=headers,
                           json={"version": 1,
                                 "perception": saved["perception"]}).json()["controls"],
                saved["controls"])
            self.assertEqual(
                client.post("/api/interface-config/import", headers=headers,
                            json={"version": 2}).status_code, 422)
            self.assertEqual(client.get("/api/interface-config").json(), saved)


if __name__ == "__main__":
    unittest.main()
