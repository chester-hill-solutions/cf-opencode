"""Disposable Linux-only reset experiment. No existing disk is accepted."""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import selectors
import signal
import subprocess as sp
import tempfile
import time

HERE = Path(__file__).resolve().parent
ENGINES = ("pg-default", "pg-fsync", "sqlite-full", "sqlite-extra", "sqlite-dir")
JOURNALS = ("journal-dir", "journal-owner", "ledger-barrier")
FAULTS = ("ledger-faults",)
FAULT_EVENTS = ("ACK", "FAULT", "PENDING", "POISON", "READ")
FAULT_KINDS = {
    "seed": "ACK", "enospc": "FAULT", "read-enospc": "READ", "kill": "PENDING",
    "read-kill": "READ", "poison": "POISON", "read-poison": "READ",
}
BASELINE = {"receipt/op-1": "receipt-1", "wake/op-1": "wake-1"}
KILL_PAIR = {"receipt/op-3": "receipt-3", "wake/op-3": "wake-3"}
POISON_PAIR = {"receipt/op-4": "receipt-4", "wake/op-4": "wake-4"}
GENERATION = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")


class UnexpectedEvent(RuntimeError):
    pass


def environment(sysroot):
    return dict(PATH=os.environ["PATH"], LD_LIBRARY_PATH=str(sysroot / "usr/lib/x86_64-linux-gnu"),
                MKE2FS_CONFIG=str(sysroot / "etc/mke2fs.conf"))


def stage(sysroot, run, engine):
    seed = run / "seed"
    seed.mkdir()
    if engine not in JOURNALS and engine not in FAULTS:
        sp.run(["bun", "--no-env-file", "--no-install", run.parent / "root/work/guest.ts", "seed", engine],
               check=True, cwd=seed, env={"PATH": os.environ["PATH"]}, timeout=90)
    with (run / "disk.raw").open("xb") as disk:
        disk.truncate(32 * 1024 * 1024 if engine in FAULTS else 256 * 1024 * 1024)
    mkfs = [sysroot / "usr/sbin/mkfs.ext4", "-q", "-F"]
    if engine in FAULTS:
        mkfs += ["-m", "0"]
    mkfs += ["-d", "seed", "disk.raw"]
    sp.run(mkfs, check=True, cwd=run, env=environment(sysroot), timeout=60)


def observe(stream, prefix, timeout):
    end = time.monotonic() + timeout
    pending = b""
    with selectors.DefaultSelector() as sel:
        sel.register(stream, selectors.EVENT_READ)
        while time.monotonic() < end and sel.select(end - time.monotonic()):
            chunk = os.read(stream.fileno(), 8192)
            if not chunk:
                break
            lines = (pending + chunk).split(b"\n")
            pending = lines.pop()
            for line in lines:
                if line.startswith(prefix.encode()):
                    return line.decode("ascii").rstrip("\r")
    raise RuntimeError("Missing or incomplete serial event. Check the guest kernel, virtio module and boot.")


def observe_event(stream, engine, token, timeout):
    end = time.monotonic() + timeout
    pending = b""
    prefixes = tuple(f"{kind} {engine} {token}".encode("ascii") for kind in FAULT_EVENTS)
    with selectors.DefaultSelector() as sel:
        sel.register(stream, selectors.EVENT_READ)
        while time.monotonic() < end and sel.select(end - time.monotonic()):
            chunk = os.read(stream.fileno(), 8192)
            if not chunk:
                break
            lines = (pending + chunk).split(b"\n")
            pending = lines.pop()
            for raw in lines:
                line = raw.rstrip(b"\r")
                for kind, prefix in zip(FAULT_EVENTS, prefixes):
                    if not line.startswith(prefix):
                        continue
                    rest = line[len(prefix):]
                    if not rest.startswith(b" "):
                        raise RuntimeError("Malformed fault serial event")
                    try:
                        payload = json.loads(rest[1:].decode("ascii"))
                    except (ValueError, UnicodeDecodeError) as error:
                        raise RuntimeError("Malformed fault serial event") from error
                    if type(payload) is not dict:
                        raise RuntimeError("Malformed fault serial event")
                    return kind, payload
    raise RuntimeError("Missing or incomplete fault serial event. Check the guest kernel, virtio module and boot.")


def boot(sysroot, run, engine, phase, token, previous=None):
    kernel, = (sysroot / "boot").glob("vmlinuz-*")
    args = [sysroot / "usr/bin/qemu-system-x86_64", "-L", sysroot / "usr/share/qemu",
            "-bios", sysroot / "usr/share/seabios/bios-256k.bin",
            "-machine", "pc", "-accel", "tcg,thread=multi", "-cpu", "max", "-smp", "2", "-m", "1792",
            "-display", "none", "-nodefaults", "-nic", "none", "-serial", "stdio", "-monitor", "none",
            "-no-reboot", "-kernel", kernel, "-initrd", run.parent / "initramfs",
            "-append", f"console=ttyS0 quiet loglevel=3 panic=-1 random.trust_cpu=on oracle={engine},{phase},{token}",
            "-drive", "if=virtio,format=raw,file=disk.raw,cache=writeback"]
    kind = None if engine in FAULTS else {"bootstrap": "SEEDED", "write": "ACK", "read": "READ"}[phase]
    expected = f"{kind} {engine} {token}" if kind else None
    handoff = engine == "journal-owner" and phase == "read"
    stdin = sp.PIPE if handoff else sp.DEVNULL
    with sp.Popen(args, cwd=run, env=environment(sysroot), stdin=stdin, stdout=sp.PIPE) as vm:
        try:
            if handoff:
                if observe(vm.stdout, "READY ", 120) != "READY journal-owner":
                    raise RuntimeError("Missing controller handoff")
                vm.stdin.write((previous + "\n").encode("ascii"))
                vm.stdin.flush()
            if engine in FAULTS:
                observed_kind, payload = observe_event(vm.stdout, engine, token, 120)
            else:
                line = observe(vm.stdout, kind + " ", 120)
            vm.kill()  # First action on a complete serial event. Kill only this QEMU child.
            if vm.wait(timeout=10) != -signal.SIGKILL:
                raise RuntimeError("Unconfirmed guest reset")
        finally:
            if vm.poll() is None:
                vm.kill()
    if engine in FAULTS:
        if observed_kind != FAULT_KINDS[phase]:
            raise UnexpectedEvent(f"Unexpected serial event {observed_kind} for {engine} {phase}")
        return payload
    if phase == "bootstrap" and line == expected:
        return token
    if phase == "write" and engine in JOURNALS and line.startswith(expected + " "):
        return json.loads(line[len(expected) + 1:])
    if phase == "write" and engine not in JOURNALS and line == expected:
        return token
    if phase == "read" and line.startswith(expected + " "):
        return json.loads(line[len(expected) + 1:])
    raise RuntimeError("Serial event does not match this engine and request")


def paired(token, data):
    return (type(data) is dict and type(data.get("receipts")) is int and type(data.get("wakes")) is int
            and data == dict(receipt=token, wake=token, receipts=1, wakes=1))


def journal_pair(ack, data):
    entry = dict(key="op-1", intent="reserve-1", receipt="receipt-1", wake="wake-1", state="held")
    return (ack == entry and type(data) is dict and data.get("conflict") is True
            and data == dict(before=[ack], lookup=ack, replay=ack, conflict=True, after=[ack]))


def valid_generation(value):
    return isinstance(value, str) and GENERATION.fullmatch(value) is not None


def trial(sysroot, work, engine):
    run = work / engine
    run.mkdir()
    stage(sysroot, run, engine)
    token = secrets.token_hex(16)
    if engine in JOURNALS:
        boot(sysroot, run, engine, "bootstrap", token)
    ack = boot(sysroot, run, engine, "write", token)
    previous = None
    if engine == "journal-owner":
        if type(ack) is not dict or set(ack) != {"generation", "entry"} or not valid_generation(ack["generation"]):
            raise RuntimeError("Invalid controller acknowledgement")
        previous, ack = ack["generation"], ack["entry"]
    print(json.dumps(dict(engine=engine, ack=ack, signal="SIGKILL")), flush=True)
    data = boot(sysroot, run, engine, "read", token, previous)
    fence_ok = True
    if engine == "journal-owner":
        if type(data) is not dict:
            raise RuntimeError("Invalid controller observation")
        current = data.pop("generation", None)
        fresh = valid_generation(current) and current != previous
        rejected = data.pop("previous", None) == previous and data.pop("staleRejected", None) is True
        fence_ok = fresh and rejected
    verify = journal_pair if engine in JOURNALS else paired
    status = "PASS" if fence_ok and verify(ack, data) else "FAIL"
    if engine == "journal-owner":
        data.update(freshGeneration=fresh, staleRejected=rejected)
    print(json.dumps(dict(engine=engine, observed=data, status=status)), flush=True)
    return status == "PASS"


def message_matches(value, *words):
    return isinstance(value, str) and all(word in value.lower() for word in words)


def fault_seed_ack(data):
    return data == {"operation": "op-1", "receipt": "receipt-1", "wake": "wake-1"}


def fault_enospc(data):
    return (type(data) is dict and set(data) == {
        "operation", "acknowledged", "fillError", "freeBlocks", "errorCode", "errorMessage", "repeatErrorCode"}
        and data["operation"] == "op-2" and data["acknowledged"] is False
        and data["fillError"] == "ENOSPC" and data["errorCode"] == "SQLITE_FULL"
        and data["repeatErrorCode"] == "SQLITE_FULL"
        and type(data["freeBlocks"]) is int and data["freeBlocks"] >= 0
        and message_matches(data["errorMessage"], "full"))


def fault_kill_pending(data):
    return data == {"operation": "op-3", "acknowledged": False}


def fault_read_enospc(data):
    return (type(data) is dict and set(data) == {"operation", "state", "replay", "stateAfter"}
            and data["operation"] == "read-enospc"
            and data["state"] == BASELINE and data["stateAfter"] == BASELINE
            and data["replay"] == BASELINE)


def fault_read_kill(data):
    if type(data) is not dict or set(data) != {"operation", "state", "replay", "stateAfter"}:
        return False
    if data["operation"] != "read-kill" or type(data["state"]) is not dict:
        return False
    state = data["state"]
    if not set(state) <= set(BASELINE) | set(KILL_PAIR):
        return False
    if any(state.get(key) != value for key, value in BASELINE.items()):
        return False
    present = [key for key in KILL_PAIR if key in state]
    if present and (len(present) != len(KILL_PAIR)
                    or any(state.get(key) != value for key, value in KILL_PAIR.items())):
        return False
    expected = dict(BASELINE)
    if present:
        expected.update(KILL_PAIR)
    return data["replay"] == expected and data["stateAfter"] == state


def fault_poison(data):
    if type(data) is not dict or set(data) != {
        "operation", "acknowledged", "typedError", "errorName", "errorCode", "errorMessage", "causeMessage",
        "queuedTypedError", "queuedCode", "queuedMessage", "queuedRan",
        "laterTypedError", "laterCode", "laterMessage", "laterRan",
        "closedReuseRejected", "closedReuseRan", "closedReuseMessage",
    }:
        return False
    return (data["operation"] == "op-4" and data["acknowledged"] is False
            and data["typedError"] is True and data["errorName"] == "StandaloneLedgerCommitUncertainError"
            and data["errorCode"] == "STANDALONE_LEDGER_COMMIT_UNCERTAIN"
            and message_matches(data["errorMessage"], "commit uncertain", "reopen")
            and data["causeMessage"] == "Standalone ledger state directory identity changed"
            and data["queuedTypedError"] is True
            and data["queuedCode"] == "STANDALONE_LEDGER_COMMIT_UNCERTAIN"
            and message_matches(data["queuedMessage"], "poisoned", "reopen") and data["queuedRan"] is False
            and data["laterTypedError"] is True
            and data["laterCode"] == "STANDALONE_LEDGER_COMMIT_UNCERTAIN"
            and message_matches(data["laterMessage"], "poisoned") and data["laterRan"] is False
            and data["closedReuseRejected"] is True and data["closedReuseRan"] is False
            and message_matches(data["closedReuseMessage"], "closed"))


def fault_read_poison(data, kill_present):
    if type(data) is not dict or set(data) != {"operation", "state", "replay", "stateAfter"}:
        return False
    if data["operation"] != "read-poison" or type(data["state"]) is not dict:
        return False
    state = data["state"]
    if not set(state) <= set(BASELINE) | set(KILL_PAIR) | set(POISON_PAIR):
        return False
    if any(state.get(key) != value for key, value in BASELINE.items()):
        return False

    def pair_status(pair):
        present = [key for key in pair if key in state]
        if not present:
            return "absent"
        if len(present) != len(pair) or any(state.get(key) != value for key, value in pair.items()):
            return "partial"
        return "present"

    kill = pair_status(KILL_PAIR)
    poison = pair_status(POISON_PAIR)
    if kill == "partial" or poison == "partial":
        return False
    if (kill == "present") != kill_present:
        return False
    expected = dict(BASELINE)
    if kill == "present":
        expected.update(KILL_PAIR)
    if poison == "present":
        expected.update(POISON_PAIR)
    return data["replay"] == expected and data["stateAfter"] == state


def fault_trial(sysroot, work, engine):
    run = work / engine
    run.mkdir()
    stage(sysroot, run, engine)
    token = secrets.token_hex(16)
    try:
        seed = boot(sysroot, run, engine, "seed", token)
        print(json.dumps(dict(engine=engine, phase="seed", ack=seed, signal="SIGKILL")), flush=True)
        enospc = boot(sysroot, run, engine, "enospc", token)
        print(json.dumps(dict(engine=engine, phase="enospc", fault=enospc, acknowledged=False, signal="SIGKILL")), flush=True)
        read_enospc = boot(sysroot, run, engine, "read-enospc", token)
        print(json.dumps(dict(engine=engine, phase="read-enospc", observed=read_enospc, signal="SIGKILL")), flush=True)
        kill = boot(sysroot, run, engine, "kill", token)
        print(json.dumps(dict(engine=engine, phase="kill", pending=kill, acknowledged=False, signal="SIGKILL")), flush=True)
        read_kill = boot(sysroot, run, engine, "read-kill", token)
        print(json.dumps(dict(engine=engine, phase="read-kill", observed=read_kill, signal="SIGKILL")), flush=True)
        poison = boot(sysroot, run, engine, "poison", token)
        print(json.dumps(dict(engine=engine, phase="poison", event=poison, acknowledged=False, signal="SIGKILL")), flush=True)
        read_poison = boot(sysroot, run, engine, "read-poison", token)
        print(json.dumps(dict(engine=engine, phase="read-poison", observed=read_poison, signal="SIGKILL")), flush=True)
    except UnexpectedEvent as error:
        print(json.dumps(dict(engine=engine, status="FAIL", error=str(error))), flush=True)
        return False
    kill_ok = fault_read_kill(read_kill)
    kill_present = kill_ok and "receipt/op-3" in read_kill["state"]
    poison_read_ok = fault_read_poison(read_poison, kill_present)
    checks = dict(
        seed=fault_seed_ack(seed),
        enospc=fault_enospc(enospc),
        readEnospc=fault_read_enospc(read_enospc),
        kill=fault_kill_pending(kill),
        readKill=kill_ok,
        poison=fault_poison(poison),
        readPoison=poison_read_ok,
    )
    status = "PASS" if all(checks.values()) else "FAIL"
    kill_state = "present" if kill_present else "absent" if kill_ok else "invalid"
    poison_state = "invalid"
    if poison_read_ok:
        poison_state = "present" if "receipt/op-4" in read_poison["state"] else "absent"
    print(json.dumps(dict(engine=engine, observed=dict(kill=kill_state, poison=poison_state, checks=checks),
                          status=status)), flush=True)
    return status == "PASS"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sysroot", required=True, type=Path, help="extracted Debian guest and QEMU packages")
    parser.add_argument("--engine", choices=(*ENGINES, "pg-syncfs", *JOURNALS, *FAULTS))
    args = parser.parse_args()
    sysroot = args.sysroot.resolve(strict=True)
    passed = True
    with tempfile.TemporaryDirectory(prefix="port456-vm-", dir="/tmp") as name:
        work = Path(name)
        sp.run(["bash", HERE / "pack.sh", sysroot, args.engine or "all"], cwd=work, check=True, timeout=60)
        for engine in ([args.engine] if args.engine else ENGINES):
            try:
                if engine in FAULTS:
                    passed &= fault_trial(sysroot, work, engine)
                else:
                    passed &= trial(sysroot, work, engine)
            except (OSError, RuntimeError, ValueError, sp.SubprocessError) as error:
                print(json.dumps(dict(engine=engine, status="BLOCKED", error=str(error))), flush=True)
                passed = False
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
