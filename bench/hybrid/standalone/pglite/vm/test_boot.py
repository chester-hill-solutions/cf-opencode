"""Host oracle controls. No virtual machine, package install or formatter runs."""
from contextlib import redirect_stdout
from io import StringIO
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import boot


class Oracle(unittest.TestCase):
    def test_exact_pair_only(self):
        token = "a" * 32
        pair = dict(receipts=1, wakes=1, receipt=token, wake=token)
        self.assertTrue(boot.paired(token, pair))
        for override in ({"receipts": 0}, {"wakes": 2}, {"wake": "other"}, {"receipt": None},
                         {"receipts": True}, {"wakes": "1"}):
            self.assertFalse(boot.paired(token, pair | override))
        self.assertFalse(boot.paired(token, None))

    def test_journal_requires_recovery_before_replay(self):
        entry = dict(key="op-1", intent="reserve-1", receipt="receipt-1", wake="wake-1", state="held")
        data = dict(before=[entry], lookup=entry, replay=entry, conflict=True, after=[entry])
        self.assertTrue(boot.journal_pair(entry, data))
        self.assertFalse(boot.journal_pair("token", data))
        for override in ({"before": []}, {"lookup": None}, {"replay": entry | {"wake": "wrong"}},
                         {"conflict": False}, {"conflict": 1}, {"after": [entry, entry]}):
            self.assertFalse(boot.journal_pair(entry, data | override))

    def test_owner_requires_exact_handoff_and_one_pair(self):
        prior = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        current = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        entry = dict(key="op-1", intent="reserve-1", receipt="receipt-1", wake="wake-1", state="held")
        ack = dict(generation=prior, entry=entry)
        data = dict(before=[entry], lookup=entry, replay=entry, conflict=True, after=[entry],
                    previous=prior, generation=current, staleRejected=True)
        for change in ({}, {"previous": current}, {"generation": prior}, {"generation": "bad"},
                       {"staleRejected": False}, {"staleRejected": 1}, {"before": []},
                       {"lookup": None}, {"after": [entry, entry]}, {"conflict": False}):
            with self.subTest(fields=list(change)), tempfile.TemporaryDirectory() as name:
                output = StringIO()
                with patch("boot.stage"), patch("boot.boot", side_effect=["seed", ack, data | change]) as run:
                    with redirect_stdout(output):
                        self.assertEqual(boot.trial(None, Path(name), "journal-owner"), not change)
                    self.assertEqual(run.call_args.args[-1], prior)
                    self.assertNotIn(prior, output.getvalue())
                    self.assertNotIn(current, output.getvalue())

    def test_owner_handoff_waits_for_reader(self):
        prior = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        with tempfile.TemporaryDirectory() as name, patch("boot.sp.Popen") as launch:
            root = Path(name)
            (root / "boot").mkdir()
            (root / "boot/vmlinuz-test").touch()
            child = launch.return_value.__enter__.return_value
            child.wait.return_value = -9
            with patch("boot.observe", return_value="READY other"), self.assertRaises(RuntimeError):
                boot.boot(root, root, "journal-owner", "read", "trial", prior)
            child.stdin.write.assert_not_called()
            with patch("boot.observe", side_effect=["READY journal-owner", "READ journal-owner trial {}"]):
                self.assertEqual(boot.boot(root, root, "journal-owner", "read", "trial", prior), {})
            child.stdin.write.assert_called_once_with((prior + "\n").encode("ascii"))
            child.stdin.flush.assert_called_once()
            self.assertNotIn(prior, str(launch.call_args))

    def test_owner_requires_valid_write_generation(self):
        for invalid in (None, {}, {"generation": "", "entry": {}}, {"generation": 1, "entry": {}}):
            with tempfile.TemporaryDirectory() as name, patch("boot.stage"), patch("boot.boot", side_effect=["seed", invalid]):
                with self.assertRaisesRegex(RuntimeError, "Invalid controller acknowledgement"):
                    boot.trial(None, Path(name), "journal-owner")

    def test_journal_is_opt_in(self):
        self.assertEqual(boot.ENGINES, ("pg-default", "pg-fsync", "sqlite-full", "sqlite-extra", "sqlite-dir"))
        self.assertFalse(boot.journal_pair(None, None))

    def test_ledger_barrier_profile_uses_exact_journal_pair_without_owner_handoff(self):
        entry = dict(key="op-1", intent="reserve-1", receipt="receipt-1", wake="wake-1", state="held")
        data = dict(before=[entry], lookup=entry, replay=entry, conflict=True, after=[entry])
        with tempfile.TemporaryDirectory() as name, patch("boot.stage") as stage, \
                patch("boot.boot", side_effect=["seed", entry, data]) as run:
            with redirect_stdout(StringIO()):
                self.assertTrue(boot.trial(None, Path(name), "ledger-barrier"))
            self.assertEqual(stage.call_count, 1)
            self.assertEqual(stage.call_args.args[-1], "ledger-barrier")
            self.assertEqual(run.call_count, 3)
            self.assertIsNone(run.call_args.args[-1])
        with tempfile.TemporaryDirectory() as name, patch("boot.stage"), \
                patch("boot.boot", side_effect=["seed", entry, data | {"after": []}]):
            with redirect_stdout(StringIO()):
                self.assertFalse(boot.trial(None, Path(name), "ledger-barrier"))

    def test_complete_lines_only(self):
        reader, writer = os.pipe()
        with os.fdopen(reader, 'rb') as stream:
            os.write(writer, b"booting ACK ignored\nACK partial")
            os.close(writer)
            with self.assertRaisesRegex(RuntimeError, "incomplete"):
                boot.observe(stream, "ACK ", 1)

    def test_fresh_disk_exclusively(self):
        with tempfile.TemporaryDirectory() as name, patch("boot.sp.run") as run:
            disk = Path(name) / "disk.raw"
            disk.write_bytes(b"untouched")
            with self.assertRaises(FileExistsError):
                boot.stage(Path(name), Path(name), "sqlite-full")
            self.assertEqual(disk.read_bytes(), b"untouched")
            run.assert_called_once()  # only mock seed, never format

    def test_wrong_ack_or_missing_kill_fails(self):
        with tempfile.TemporaryDirectory() as name, patch("boot.sp.Popen") as launch:
            root = Path(name)
            (root / "boot").mkdir()
            (root / "boot/vmlinuz-test").touch()
            child = launch.return_value.__enter__.return_value
            for line, code in (("ACK pg-default stale", -9), ("ACK pg-default current", 0)):
                child.wait.return_value = code
                with patch("boot.observe", return_value=line), self.assertRaises(RuntimeError):
                    boot.boot(root, root, "pg-default", "write", "current")
                child.kill.assert_called()


if __name__ == "__main__":
    unittest.main()
