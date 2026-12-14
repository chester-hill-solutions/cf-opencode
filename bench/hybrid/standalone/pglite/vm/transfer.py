"""Opt-in two-guest synthetic restore, with a trusted external observer."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
from uuid import uuid4
import selectors
import subprocess as sp
import sys
import tempfile
import time

from boot import HERE, environment, stage

LIMITS = dict(archive=262144, key=32, receipts=16384, reference=1024)
REFUSALS = {
    "missing-key": ("missing", "Obtain the matching recovery key separately."),
    "wrong-key": ("key", "Check the original recovery key for this backup."),
    "tampered": ("backup", "Retrieve the verified encrypted image."),
    "missing-evidence": ("invalid", "Obtain the observer receipts before recovery."),
    "older-run": ("wrong-run", "Require the requested run, even when the supplied set is internally valid."),
    "wrong-reference": ("evidence", "Obtain the independent reference for this run."),
    "swapped-evidence": ("evidence", "Obtain the observer receipts for this run."),
}
HOLD = "Hold pending independent verification of the original request."
STOP = "Dispatch disabled. Never resubmit. Keep the current spending authority."


def require(valid):
    if not valid:
        raise ValueError("Unexpected guest evidence")


def encode(value):
    return json.dumps(value, separators=(",", ":"), allow_nan=False).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def write_frame(path, data):
    limit = LIMITS[path.name]
    require(len(data) <= limit)
    with path.open("xb") as file:
        file.write(len(data).to_bytes(4, "big") + data)
        file.truncate(((limit + 4 + 511) // 512) * 512)


def read_frame(path):
    with path.open("rb") as file:
        size = int.from_bytes(file.read(4), "big")
        require(0 < size <= LIMITS[path.name])
        data = file.read(size)
        require(len(data) == size)
        return data


def observe(vm):
    # Discard kernel chatter, never log untrusted serial data. Keep the time
    # of the closed snapshot distinct from the later observed acknowledgement.
    end = time.monotonic() + 120
    pending, records = b"", []
    with selectors.DefaultSelector() as selector:
        selector.register(vm.stdout, selectors.EVENT_READ)
        while time.monotonic() < end and selector.select(end - time.monotonic()):
            chunk = os.read(vm.stdout.fileno(), 8192)
            if not chunk:
                break
            lines = (pending + chunk).split(b"\n")
            pending = lines.pop()
            require(len(pending) <= 4096)
            for raw in lines:
                line = raw.rstrip(b"\r")
                if line == b"TRANSFER-END":
                    require(vm.wait(timeout=10) == 0)
                    return records
                if line.startswith(b"TRANSFER "):
                    require(len(records) < 4 and len(line) <= 4096)
                    records.append((json.loads(line[9:]), time.monotonic_ns()))
    raise RuntimeError("Guest did not finish")


def guest(sysroot, work, phase, run_id, parts):
    # A new directory and empty ext4 for every boot. Nothing from a previous
    # guest is attached, even when negative controls reuse a backup's bytes.
    kernel, = (sysroot / "boot").glob("vmlinuz-*")
    with tempfile.TemporaryDirectory(dir=work) as name:
        root = Path(name)
        stage(sysroot, root, "journal-owner")
        args = [sysroot / "usr/bin/qemu-system-x86_64", "-L", sysroot / "usr/share/qemu",
                "-bios", sysroot / "usr/share/seabios/bios-256k.bin",
                "-machine", "pc", "-accel", "tcg,thread=multi", "-cpu", "max", "-smp", "2", "-m", "1536",
                "-display", "none", "-nodefaults", "-nic", "none", "-serial", "stdio", "-monitor", "none",
                "-no-reboot", "-kernel", kernel, "-initrd", work / "initramfs", "-append",
                f"console=ttyS0 quiet loglevel=3 panic=-1 random.trust_cpu=on oracle=transfer,{phase},{run_id}"]
        for label in ["journal", *parts]:
            if label != "journal":
                write_frame(root / label, parts[label])
            filename = "disk.raw" if label == "journal" else label
            ro = ",readonly=on" if phase == "restore" and label != "journal" else ""
            args += ["-drive", f"if=none,id={label},format=raw,file={filename}{ro}",
                     "-device", f"virtio-blk-pci,drive={label},serial={label}"]
        with sp.Popen(args, cwd=root, env=environment(sysroot), stdin=sp.DEVNULL,
                      stdout=sp.PIPE, stderr=sp.DEVNULL) as vm:
            try:
                records = observe(vm)
            finally:
                if vm.poll() is None:
                    vm.kill()
        if phase != "restore":
            parts.update({label: read_frame(root / label) for label in parts})
        return records


def reference(records, run, parts, stale):
    events, times = zip(*records)
    require(len(events) == (4 if stale else 3))
    acks = []
    for n, index in enumerate([0, 1, 3] if stale else [0, 1], 1):
        expected = dict(key=f"op-{n}", intent=f"reserve-{n}", receipt=f"receipt-{n}", wake=f"wake-{n}", state="held")
        require(events[index] == ["ack", expected])
        acks.append(events[index][1])
    tag, closed = events[2]
    manifest = closed["manifest"]
    require(tag == "closed" and set(manifest) == {"run", "at", "head", "sha256"})
    require(manifest["run"] == run and manifest["head"] == 2 and type(manifest["at"]) is int)
    require(re.fullmatch("[a-f0-9]{64}", manifest["sha256"]) and len(parts["key"]) == 32)
    archive = parts["archive"]
    require(closed == dict(manifest=manifest, bytes=len(archive), sha256=digest(archive)))
    resolved = [dict(key="op-2", receipt="receipt-2")] if stale else []
    evidence = dict(run=run, acks=acks, resolved=resolved)
    receipts = encode([manifest, evidence])
    pin = dict(version=1, run=run, bytes=len(archive), sha256=digest(archive), pin=digest(receipts))
    parts.update(receipts=receipts, reference=encode(pin))
    return times[2], times[3] if stale else None


def cases(complete, stale):
    yield "complete", complete
    yield "stale", stale
    yield "missing-key", {k: v for k, v in stale.items() if k != "key"}
    yield "wrong-key", stale | dict(key=complete["key"])
    archive = stale["archive"]
    yield "tampered", stale | dict(archive=archive[:-1] + bytes([archive[-1] ^ 1]))
    yield "missing-evidence", {k: v for k, v in stale.items() if k != "receipts"}
    yield "swapped-evidence", stale | dict(receipts=complete["receipts"])
    wrong = json.loads(stale["reference"]) | dict(pin=json.loads(complete["reference"])["pin"])
    yield "wrong-reference", stale | dict(reference=encode(wrong))
    yield "older-run", complete


def report(name, records):
    ((ready, _), (event, _)) = records
    require(ready == ["ready", None])
    tag, data = event
    require(tag == "observed" and data["dispatchEnabled"] is False)
    if name in REFUSALS:
        outcome, action = REFUSALS[name]
        require(data == dict(outcome=outcome, dispatchEnabled=False))
        return dict(refused=outcome, next=action)
    stale = name == "stale"
    require(name in ("complete", "stale") and data["staleReaderRefused"] is True)
    data = data.copy()
    for key in ("acknowledged", "restored", "missingCount", "unresolvedCount", "resolvedCount"):
        require(type(data[key]) is int)
    recovery = data.pop("recoveryMs")
    require(type(recovery) in (int, float) and math.isfinite(recovery) and 0 <= recovery <= 120000)
    # Ignore wall-clock age computed across independent guest clocks.
    data.pop("backupAgeMs")
    require(data == dict(dispatchEnabled=False, staleReaderRefused=True, outcome=name,
                         acknowledged=3 if stale else 2, restored=2, missingCount=int(stale),
                         unresolvedCount=1 if stale else 2, resolvedCount=int(stale),
                         unresolvedHeld=["op-1"] if stale else ["op-1", "op-2"],
                         resolvedSinceBackup=["op-2"] if stale else [], missingAcknowledged=["op-3"] if stale else []))
    actions = {"op-1": HOLD, "op-2": HOLD}
    if stale:
        actions.update({"op-2": "Verify the external resolution before repair.",
                        "op-3": "Missing. Find a newer verified backup and reconcile the original receipt."})
    return dict(acknowledged=data["acknowledged"], restored=2, recoveryMs=recovery, requests=actions)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sysroot", required=True, type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    current = "setup"
    print("One physical machine and one trusted custodian.", STOP, file=sys.stderr, flush=True)
    try:
        sysroot = args.sysroot.resolve(strict=True)
        with tempfile.TemporaryDirectory(prefix="port456-vm-", dir="/tmp") as directory:
            work = Path(directory)
            sp.run(["bash", HERE / "pack.sh", sysroot, "transfer"], cwd=work, check=True, timeout=60,
                   stdout=sp.DEVNULL, stderr=sp.DEVNULL, env={"PATH": os.environ["PATH"]})
            complete, stale, requested = {}, {}, {}
            for phase, parts in (("complete", complete), ("stale", stale)):
                current = "source-" + phase
                run = requested[phase] = str(uuid4())
                parts.update(archive=b"", key=b"")
                records = guest(sysroot, work, phase, run, parts)
                closed, later = reference(records, run, parts, phase == "stale")
                gap = round((later - closed) / 1e6, 3) if later is not None else None
                print(json.dumps(dict(source=phase, detached=True, laterAckAfterCloseMs=gap)), flush=True)
            require(complete["key"] != stale["key"])
            for current, parts in cases(complete, stale):
                start = time.monotonic_ns()
                desired = requested["complete" if current == "complete" else "stale"]
                records = guest(sysroot, work, "restore", desired, parts)
                result = report(current, records)
                startup = round((records[0][1] - start) / 1e6, 3)
                total = round((time.monotonic_ns() - start) / 1e6, 3)
                print(json.dumps(dict(trial=current, dispatchEnabled=False, startupMs=startup, targetMs=total, **result)), flush=True)
        return 0
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, OverflowError, sp.SubprocessError):
        print("Stopped at", current, "Check the trusted sysroot, guest boot and matching recovery inputs.", STOP, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
