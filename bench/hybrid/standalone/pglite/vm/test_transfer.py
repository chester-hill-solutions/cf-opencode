"""Fast observer controls only. The opt-in rehearsal boots the real guests."""
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import transfer as t


def source():
    parts = dict(key=bytes(32), archive=b"frame")
    manifest = dict(run="trial", at=12, head=2, sha256="a" * 64)
    closed = dict(manifest=manifest, bytes=5, sha256=t.digest(parts["archive"]))
    records = []
    for n in (1, 2, 3):
        entry = dict(key=f"op-{n}", intent=f"reserve-{n}", receipt=f"receipt-{n}", wake=f"wake-{n}", state="held")
        records.append((["ack", entry], n * 10))
    records.insert(2, (["closed", closed], 25))
    return parts, records


def observation(**change):
    report = dict(outcome="stale", dispatchEnabled=False, staleReaderRefused=True, recoveryMs=11.5,
                  backupAgeMs=33, acknowledged=3, restored=2, missingCount=1, unresolvedCount=1,
                  resolvedCount=1, unresolvedHeld=["op-1"], resolvedSinceBackup=["op-2"],
                  missingAcknowledged=["op-3"])
    return [(["ready", None], 1), (["observed", report | change], 2)]


class Transfer(unittest.TestCase):
    def test_closed_snapshot_precedes_later_ack_and_separate_pin(self):
        parts, records = source()
        self.assertEqual(t.reference(records, "trial", parts, True), (25, 30))
        reference = json.loads(parts["reference"])
        self.assertEqual(reference["pin"], t.digest(parts["receipts"]))
        manifest, evidence = json.loads(parts["receipts"])
        self.assertEqual(manifest["head"], 2)
        self.assertEqual(evidence["acks"][-1]["wake"], "wake-3")
        self.assertEqual(evidence["resolved"], [{"key": "op-2", "receipt": "receipt-2"}])
        self.assertNotIn("key", reference)

    def test_bad_order_wrong_run_missing_wake_and_substitution_fail(self):
        parts, records = source()
        for events in [records[:-1], records[::-1], records + records[:1]]:
            with self.assertRaises(ValueError):
                t.reference(events, "trial", parts, True)
        with self.assertRaises(ValueError):
            t.reference(records, "other", parts, True)
        with self.assertRaises(ValueError):
            t.reference(records, "trial", parts | dict(archive=b"other"), True)
        records[0][0][1].pop("wake")
        with self.assertRaises(ValueError):
            t.reference(records, "trial", parts, True)

    def test_no_ambiguous_observations_or_implicit_authorization(self):
        result = t.report("stale", observation())
        self.assertEqual(set(result["requests"]), {"op-1", "op-2", "op-3"})
        self.assertNotIn("backupAgeMs", result)
        for change in [dict(dispatchEnabled=0), dict(dispatchEnabled=True), dict(staleReaderRefused=1),
                       dict(missingCount=True), dict(restored=2.0), dict(resolvedCount=True),
                       dict(unresolvedCount=True), dict(acknowledged=3.0), dict(recoveryMs=float("nan")),
                       dict(recoveryMs=-1), dict(recoveryMs=True), dict(missingAcknowledged=[]),
                       dict(unresolvedHeld=["op-2"]), dict(resolvedSinceBackup=["op-1"]), dict(raw="bad")]:
            with self.assertRaises(ValueError):
                t.report("stale", observation(**change))

    def test_every_negative_requires_its_own_safe_refusal(self):
        for case, (reason, _) in t.REFUSALS.items():
            rows = [(["ready", None], 1), (["observed", dict(dispatchEnabled=False, outcome=reason)], 2)]
            self.assertEqual(t.report(case, rows)["refused"], reason)
            with self.assertRaises(ValueError):
                t.report(case, observation())
            rows[1][0][1]["dispatchEnabled"] = 0
            with self.assertRaises(ValueError):
                t.report(case, rows)

    def test_bounded_frames_reject_oversize_truncation_and_foreign_labels(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "receipts"
            t.write_frame(path, b"sample")
            self.assertEqual(t.read_frame(path), b"sample")
            path.write_bytes(bytes([0, 0, 0, 4, 1]))
            with self.assertRaises(ValueError):
                t.read_frame(path)
            with self.assertRaises(ValueError):
                t.write_frame(path, bytes(t.LIMITS["receipts"] + 1))
            with self.assertRaises(KeyError):
                t.write_frame(path.parent / "other", b"sample")

    def test_no_guest_reuses_a_disk_and_target_inputs_are_read_only(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(t, "stage"), \
                patch.object(t, "observe", return_value=[]), patch.object(t.sp, "Popen") as start:
            work = Path(temp)
            (work / "boot").mkdir()
            (work / "boot/vmlinuz-test").touch()
            parts, _ = source()
            for phase in ("restore", "restore"):
                t.guest(work, work, phase, "run", parts)
                args = start.call_args.args[0]
                self.assertEqual(args[args.index("-nic") + 1], "none")
                self.assertFalse(any(value in args for value in ["-virtfs", "-fsdev", "-netdev"]))
                for label in parts:
                    self.assertIn(f"if=none,id={label},format=raw,file={label},readonly=on", args)
                self.assertFalse(start.call_args.kwargs["cwd"].exists())
            self.assertNotEqual(*[call.kwargs["cwd"] for call in start.call_args_list])

    def test_earlier_complete_set_cannot_choose_the_target_run(self):
        requests, targets = {}, []

        def guest(_sys, _root, phase, requested, parts):
            if phase != "restore":
                requests[phase] = requested
                original, records = source()
                parts.update(original)
                if phase == "stale":
                    parts["key"] = bytes([1]) * 32
                records[2][0][1]["manifest"]["run"] = requested
                return records if phase == "stale" else records[:3]
            targets.append((requested, parts))
            if len(targets) == 1:
                return observation(outcome="complete", acknowledged=2, missingCount=0, resolvedCount=0,
                                   unresolvedCount=2, unresolvedHeld=["op-1", "op-2"],
                                   resolvedSinceBackup=[], missingAcknowledged=[])
            if len(targets) == 2:
                return observation()
            reason = ["missing", "key", "backup", "invalid", "evidence", "evidence", "wrong-run"][len(targets) - 3]
            return [(["ready", None], 1), (["observed", dict(outcome=reason, dispatchEnabled=False)], 2)]

        output = StringIO()
        with patch.object(t, "guest", side_effect=guest), patch.object(t.sp, "run"), \
                patch("sys.argv", ["transfer.py", "--sysroot", "."]), \
                redirect_stdout(output), redirect_stderr(StringIO()):
            mask = t.os.umask(0o077)
            try:
                self.assertEqual(t.main(), 0)
            finally:
                t.os.umask(mask)
        self.assertNotEqual(requests["complete"], requests["stale"])
        self.assertEqual(targets[0][0], requests["complete"])
        self.assertTrue(all(requested == requests["stale"] for requested, _ in targets[1:]))
        self.assertTrue(targets[-1][1] == targets[0][1])
        reports = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(len(reports), 11)
        self.assertEqual(reports[-1]["refused"], "wrong-run")
        self.assertNotIn(requests["stale"], output.getvalue())

    def test_invalid_sysroot_does_not_disclose_private_paths(self):
        stdout, stderr = StringIO(), StringIO()
        with tempfile.TemporaryDirectory() as temp, redirect_stdout(stdout), redirect_stderr(stderr), \
                patch("sys.argv", ["transfer.py", "--sysroot", temp + "/absent"]):
            mask = t.os.umask(0o077)
            try:
                self.assertEqual(t.main(), 1)
            finally:
                t.os.umask(mask)
        self.assertEqual(stdout.getvalue(), "")
        self.assertNotIn(temp, stderr.getvalue())
        self.assertIn("Dispatch disabled", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
