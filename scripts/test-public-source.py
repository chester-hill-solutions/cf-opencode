"""Exercise the public-source check against altered copies, without network access."""
import json
import shutil
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
import tarfile

from public_source import PINS, ROOT, VENDOR, archive, compare, inventory, revision


class PublicSourceTest(unittest.TestCase):
    def setUp(self):
        self.pins = json.loads(PINS.read_text())
        self.manifest = json.loads((ROOT / "package.json").read_text())
        self.files = ["./tools/vendor/" + f.name for f in VENDOR.glob("*.tgz")]

    def test_no_moving_branch(self):
        with self.assertRaisesRegex(ValueError, "full commit"):
            revision("main")

    def test_unregistered_archive(self):
        with self.assertRaisesRegex(ValueError, "unregistered"):
            inventory(self.pins, self.manifest, self.files + ["./tools/vendor/opaque.tgz"])

    def test_registry_override(self):
        self.manifest["overrides"]["@chester-hill-solutions/auth"] = "latest"
        with self.assertRaisesRegex(ValueError, "Unverified overrides"):
            inventory(self.pins, self.manifest, self.files)

    def test_digest(self):
        self.pins["vault"]["packages"]["vault"]["sha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            inventory(self.pins, self.manifest, self.files)

    def test_build_drift(self):
        pin = self.pins["vault"]["packages"]["vault"]
        path = archive("vault", pin["version"])
        with TemporaryDirectory() as temp, tarfile.open(path) as tar:
            package = Path(temp)
            for member in tar:
                if not member.name.startswith("package/dist/") and member.name != "package/package.json":
                    continue
                dest = package / Path(member.name).name
                if member.name.startswith("package/dist/"):
                    dest = package / "dist" / Path(member.name).name
                dest.parent.mkdir(exist_ok=True)
                with dest.open("wb") as out:
                    shutil.copyfileobj(tar.extractfile(member), out)
            (package / "src").mkdir()
            (package / "src/index.ts").touch()
            compare(package, path)
            (package / "dist/extra.js").touch()
            with self.assertRaisesRegex(ValueError, "file list differs"):
                compare(package, path)
            (package / "dist/index.js").write_text("export {}")
            with self.assertRaisesRegex(ValueError, "different dist/index.js"):
                compare(package, path)


if __name__ == "__main__":
    unittest.main()
