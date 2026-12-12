"""Project two disposable smoke checkpoints into allowlisted test archives."""

import hashlib
import io
import json
from pathlib import Path
import re
import sys
import tarfile


BUCKET = "aboiteau-workspace"
REGISTRY = "/var/lib/aboiteau/state/stow/registry"
FIXTURES = {
    "b1-direct.txt": b"synthetic-b1-direct-workspace-bytes-v1\n",
    "b1-s3-write.txt": b"synthetic-b1-s3-object-bytes-v1\n",
    "b1-metadata.json": b'{"fixture":"c1-supported-content-type"}\n',
    "smoke.txt": b"smoke\n",
}
METADATA_TYPE = "application/vnd.aboiteau.synthetic+json"
TIMESTAMP = r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})"


class InspectionError(ValueError):
    pass


def require(condition, label):
    if not condition:
        raise InspectionError(label)


def pattern(value, expression):
    return isinstance(value, str) and re.fullmatch(expression, value) is not None


def select(archive, names):
    selected = {}
    require(archive.stat().st_size <= 32 * 1024**2, "oversized smoke checkpoint")
    total = 0
    with tarfile.open(archive, "r|gz") as source:
        for count, member in enumerate(source, 1):
            total += member.size
            require(0 <= member.size and count <= 512 and total <= 32 * 1024**2, "oversized smoke checkpoint contents")
            name = member.name.removeprefix("./")
            if name not in names:
                continue
            require(member.isfile() and 0 <= member.size <= 8192 and name not in selected,
                    "unsafe or duplicate selected checkpoint member")
            selected[name] = source.extractfile(member).read()
    require(selected.keys() == names, "required fixture member is missing")
    return selected


def metadata(raw, fixed, timestamps=()):
    value = json.loads(raw)
    require(isinstance(value, dict) and value.keys() == fixed.keys() | set(timestamps),
            "unexpected Stow metadata fields")
    require(all(type(value[key]) is type(expected) and value[key] == expected
                for key, expected in fixed.items()), "unexpected Stow metadata value")
    require(all(pattern(value[key], TIMESTAMP) for key in timestamps), "invalid Stow metadata timestamp")
    return value


def index(raw):
    value = json.loads(raw)
    require(isinstance(value, dict) and value.keys() == {"version", "buckets"}
            and value["version"] == 3 and isinstance(value["buckets"], dict)
            and value["buckets"].keys() == {BUCKET}, "unexpected Stow index")
    entries = value["buckets"][BUCKET]
    require(isinstance(entries, dict) and {"b1-metadata.json", "b1-s3-write.txt"} <= entries.keys()
            and entries.keys() <= FIXTURES.keys(), "unexpected Stow index entries")
    for name, entry in entries.items():
        etag = '"' + hashlib.md5(FIXTURES[name], usedforsecurity=False).hexdigest() + '"'
        require(isinstance(entry, dict) and
                set(entry) <= {"form", "size", "etag", "version_id", "content_type", "modified", "metadata"},
                "unexpected Stow index entry fields")
        media = {METADATA_TYPE} if name == "b1-metadata.json" else {
            "", "application/octet-stream", "text/plain", "text/plain; charset=utf-8",
            "text/plain;charset=utf-8",
        }
        require(entry.get("form") == "natural" and entry.get("size") == len(FIXTURES[name])
                and entry.get("etag") == etag and
                (entry.get("version_id") == etag or pattern(entry.get("version_id"), r"[0-9a-f]{32}"))
                and entry.get("content_type", "") in media and pattern(entry.get("modified"), TIMESTAMP)
                and entry.get("metadata", {}) == {}, "unexpected Stow index entry value")
    return value


def write(path, files):
    with tarfile.open(path, "w:gz") as output:
        directories = sorted({str(parent) for name in files for parent in Path(name).parents if str(parent) != "."})
        for name in directories:
            directory = tarfile.TarInfo(name)
            directory.type = tarfile.DIRTYPE
            directory.mode = 0o755
            output.addfile(directory)
        for name, data in sorted(files.items()):
            member = tarfile.TarInfo(name)
            member.size = len(data)
            member.mode = 0o644
            output.addfile(member, io.BytesIO(data))


def encode(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


def stage(workspace, state, destination, workspace_id):
    require(pattern(workspace_id, r"ws_[0-9a-f]{16}"), "invalid smoke workspace identity")
    manifest_path = ".stow/manifest.json"
    index_path = ".stow/index.json"
    identity_path = "stow/identity.json"
    entry_path = f"stow/registry/{workspace_id}.json"
    workspace_files = select(workspace, FIXTURES.keys() | {manifest_path, index_path})
    require(all(workspace_files[name] == data for name, data in FIXTURES.items()), "fixture bytes differ")
    state_files = select(state, {identity_path, entry_path})
    workspace_files[manifest_path] = encode(metadata(workspace_files[manifest_path], {
        "version": 3, "workspace_id": workspace_id, "bucket": BUCKET, "ttl_seconds": 0, "owned": True,
    }, ("created", "last_used")))
    workspace_files[index_path] = encode(index(workspace_files[index_path]))
    state_files[identity_path] = encode(metadata(state_files[identity_path], {
        "version": 1, "workspace_id": workspace_id, "root": "/workspace",
        "working_directory": "/workspace", "registry_dir": REGISTRY, "bucket": BUCKET,
    }))
    state_files[entry_path] = encode(metadata(state_files[entry_path], {
        "id": workspace_id, "dir": "/workspace", "working_directory": "/workspace", "bucket": BUCKET,
        "ttl_seconds": 0, "policy_version": 1, "authority_mask": 1279, "max_bytes": 1073741824,
        "max_objects": 200000, "max_multipart_uploads": 1024, "owned": True,
    }, ("created", "last_used")))
    destination.mkdir(mode=0o700)
    write(destination / "workspace.tar.gz", workspace_files)
    write(destination / "state.tar.gz", state_files)
    print("Validated four synthetic fixture files and four Stow metadata records")


BUNDLE = ("workspace.tar.gz", "state.tar.gz", "workspace-id.txt", "source-host.txt", "source-revision.txt")


def inspect_bundle(bundle, host, revision):
    """Validate a fixed manifest without interpreting paths supplied by an artifact."""
    require(pattern(host, r"[0-9a-f]{64}") and pattern(revision, r"[0-9a-f]{40}"), "missing receiver proof")
    require(set(item.name for item in bundle.iterdir()) == set(BUNDLE) | {"SHA256SUMS"}, "unexpected bundle contents")
    for name in (*BUNDLE, "SHA256SUMS"):
        item = bundle / name
        limit = 32 * 1024**2 if name.endswith(".gz") else 1024
        require(item.is_file() and not item.is_symlink() and 0 < item.stat().st_size <= limit, "unsafe bundle member")
    checksums = "".join(hashlib.sha256((bundle / name).read_bytes()).hexdigest() + "  " + name + "\n" for name in BUNDLE)
    require((bundle / "SHA256SUMS").read_bytes() == checksums.encode(), "checkpoint checksum mismatch")
    require((bundle / "source-revision.txt").read_bytes() == (revision + "\n").encode(), "source revision differs")
    sender = (bundle / "source-host.txt").read_text()
    require(pattern(sender, r"[0-9a-f]{64}\n") and sender.strip() != host, "missing or reused sender boot identity")
    identity = (bundle / "workspace-id.txt").read_text()
    require(pattern(identity, r"ws_[0-9a-f]{16}\n"), "invalid workspace identity")
    return identity.strip()


def receive(bundle, destination, host, revision):
    # Rebuild the allowlisted files on the recipient before passing any bytes
    # to the control server. Checksums alone do not validate archive contents.
    identity = inspect_bundle(bundle, host, revision)
    stage(bundle / "workspace.tar.gz", bundle / "state.tar.gz", destination, identity)
    (destination / "workspace-id.txt").write_text(identity + "\n")


if __name__ == "__main__":
    try:
        if len(sys.argv) == 6 and sys.argv[1] == "--receive":
            receive(Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[4], sys.argv[5])
        else:
            require(len(sys.argv) == 5, "invalid arguments")
            stage(*(Path(arg) for arg in sys.argv[1:4]), sys.argv[4])
    except (KeyError, OSError, TypeError, ValueError, tarfile.TarError) as error:
        message = str(error) if isinstance(error, InspectionError) else type(error).__name__
        sys.exit(f"Native handoff inspection failed: {message}")
