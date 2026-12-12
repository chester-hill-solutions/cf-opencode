"""Offline regression checks for the CI-only synthetic checkpoint exchange."""

import hashlib
import json
from pathlib import Path
import runpy
import tempfile
import unittest

probe = runpy.run_path(str(Path(__file__).with_name("stage-native-handoff.py")))
inspect = probe["inspect_bundle"]
receive = probe["receive"]
write = probe["write"]
invalid = probe["InspectionError"]
sender = "a" * 64
receiver = "b" * 64
revision = "c" * 40
identity = "ws_" + "1" * 16


class TestHandoff(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.bundle = self.root / "bundle"
        self.bundle.mkdir()
        for name, value in (("workspace-id", identity), ("source-host", sender), ("source-revision", revision)):
            (self.bundle / (name + ".txt")).write_text(value + "\n")
        bucket = probe["BUCKET"]
        fixture = probe["FIXTURES"]
        timestamp = "2026-12-12T00:00:00Z"
        entries = {name: {
            "form": "natural", "size": len(data), "etag": '"' + hashlib.md5(data, usedforsecurity=False).hexdigest() + '"',
            "version_id": "a" * 32, "modified": timestamp,
            "content_type": probe["METADATA_TYPE"] if name.endswith(".json") else "text/plain",
        } for name, data in fixture.items()}
        encode = probe["encode"]
        write(self.bundle / "workspace.tar.gz", {**fixture, "unrelated": b"omit",
            ".stow/index.json": encode({"version": 3, "buckets": {bucket: entries}}),
            ".stow/manifest.json": encode({"version": 3, "workspace_id": identity, "bucket": bucket,
                "ttl_seconds": 0, "owned": True, "created": timestamp, "last_used": timestamp})})
        self.state = {
            "stow/identity.json": encode({"version": 1, "workspace_id": identity, "root": "/workspace",
                "working_directory": "/workspace", "registry_dir": probe["REGISTRY"], "bucket": bucket}),
            f"stow/registry/{identity}.json": encode({"id": identity, "dir": "/workspace", "working_directory": "/workspace",
                "bucket": bucket, "ttl_seconds": 0, "policy_version": 1, "authority_mask": 1279, "max_bytes": 1073741824,
                "max_objects": 200000, "max_multipart_uploads": 1024, "owned": True, "created": timestamp,
                "last_used": timestamp})}
        self.seal()

    def seal(self):
        write(self.bundle / "state.tar.gz", self.state)
        sums = "".join(hashlib.sha256((self.bundle / name).read_bytes()).hexdigest() + "  " + name + "\n"
                       for name in probe["BUNDLE"])
        (self.bundle / "SHA256SUMS").write_text(sums)

    def test_projects_only_expected_workspace_and_registry_files(self):
        target = self.root / "checked"
        receive(self.bundle, target, receiver, revision)
        self.assertEqual((target / "workspace-id.txt").read_text(), identity + "\n")
        with probe["tarfile"].open(target / "workspace.tar.gz") as archive:
            names = {m.name for m in archive if m.isfile()}
            self.assertEqual(names, probe["FIXTURES"].keys() | {".stow/index.json", ".stow/manifest.json"})

    def test_rejects_same_host_and_wrong_revision(self):
        with self.assertRaises(invalid):
            inspect(self.bundle, sender, revision)
        with self.assertRaises(invalid):
            inspect(self.bundle, receiver, "e" * 40)

    def test_rejects_manifest_edits_and_tampering(self):
        (self.bundle / "SHA256SUMS").write_text("a" * 64 + "  ../unknown\n")
        with self.assertRaises(invalid):
            inspect(self.bundle, receiver, revision)
        self.seal()
        (self.bundle / "workspace.tar.gz").write_bytes(b"changed")
        with self.assertRaises(invalid):
            inspect(self.bundle, receiver, revision)

    def test_rejects_rehashed_cross_workspace_state_before_restore(self):
        data = json.loads(self.state["stow/identity.json"])
        self.state["stow/identity.json"] = probe["encode"]({**data, "workspace_id": "ws_" + "2" * 16})
        self.seal()
        target = self.root / "wrong"
        with self.assertRaises(invalid):
            receive(self.bundle, target, receiver, revision)
        self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
