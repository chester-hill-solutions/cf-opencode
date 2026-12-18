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
GENERATION = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")


def environment(sysroot):
    return dict(PATH=os.environ["PATH"], LD_LIBRARY_PATH=str(sysroot / "usr/lib/x86_64-linux-gnu"),
                MKE2FS_CONFIG=str(sysroot / "etc/mke2fs.conf"))


def stage(sysroot, run, engine):
    seed = run / "seed"
    seed.mkdir()
    if engine not in JOURNALS:
        sp.run(["bun", "--no-env-file", "--no-install", run.parent / "root/work/guest.ts", "seed", engine],
               check=True, cwd=seed, env={"PATH": os.environ["PATH"]}, timeout=90)
    with (run / "disk.raw").open("xb") as disk:
        disk.truncate(256 * 1024 * 1024)
    sp.run([sysroot / "usr/sbin/mkfs.ext4", "-q", "-F", "-d", "seed", "disk.raw"],
           check=True, cwd=run, env=environment(sysroot), timeout=60)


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


def boot(sysroot, run, engine, phase, token, previous=None):
    kernel, = (sysroot / "boot").glob("vmlinuz-*")
    args = [sysroot / "usr/bin/qemu-system-x86_64", "-L", sysroot / "usr/share/qemu",
            "-bios", sysroot / "usr/share/seabios/bios-256k.bin",
            "-machine", "pc", "-accel", "tcg,thread=multi", "-cpu", "max", "-smp", "2", "-m", "1792",
            "-display", "none", "-nodefaults", "-nic", "none", "-serial", "stdio", "-monitor", "none",
            "-no-reboot", "-kernel", kernel, "-initrd", run.parent / "initramfs",
            "-append", f"console=ttyS0 quiet loglevel=3 panic=-1 random.trust_cpu=on oracle={engine},{phase},{token}",
            "-drive", "if=virtio,format=raw,file=disk.raw,cache=writeback"]
    kind = {"bootstrap": "SEEDED", "write": "ACK", "read": "READ"}[phase]
    expected = f"{kind} {engine} {token}"
    handoff = engine == "journal-owner" and phase == "read"
    stdin = sp.PIPE if handoff else sp.DEVNULL
    with sp.Popen(args, cwd=run, env=environment(sysroot), stdin=stdin, stdout=sp.PIPE) as vm:
        try:
            if handoff:
                if observe(vm.stdout, "READY ", 120) != "READY journal-owner":
                    raise RuntimeError("Missing controller handoff")
                vm.stdin.write((previous + "\n").encode("ascii"))
                vm.stdin.flush()
            line = observe(vm.stdout, kind + " ", 120)
            vm.kill()  # First action on a complete serial event. Kill only this QEMU child.
            if vm.wait(timeout=10) != -signal.SIGKILL:
                raise RuntimeError("Unconfirmed guest reset")
        finally:
            if vm.poll() is None:
                vm.kill()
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sysroot", required=True, type=Path, help="extracted Debian guest and QEMU packages")
    parser.add_argument("--engine", choices=(*ENGINES, "pg-syncfs", *JOURNALS))
    args = parser.parse_args()
    sysroot = args.sysroot.resolve(strict=True)
    passed = True
    with tempfile.TemporaryDirectory(prefix="port456-vm-", dir="/tmp") as name:
        work = Path(name)
        sp.run(["bash", HERE / "pack.sh", sysroot, args.engine or "all"], cwd=work, check=True, timeout=60)
        for engine in ([args.engine] if args.engine else ENGINES):
            try:
                passed &= trial(sysroot, work, engine)
            except (OSError, RuntimeError, ValueError, sp.SubprocessError) as error:
                print(json.dumps(dict(engine=engine, status="BLOCKED", error=str(error))), flush=True)
                passed = False
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
