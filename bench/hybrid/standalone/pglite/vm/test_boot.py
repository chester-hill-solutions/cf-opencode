"""Host oracle controls. No virtual machine, package install or formatter runs."""
from contextlib import redirect_stdout
from io import StringIO
import json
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

    def test_fault_events_require_known_complete_json_lines(self):
        token = "b" * 32
        reader, writer = os.pipe()
        with os.fdopen(reader, "rb") as stream:
            os.write(writer, b"kernel noise\nPENDING ledger-faults " + token.encode() + b' {"acknowledged":false}\n')
            os.close(writer)
            self.assertEqual(boot.observe_event(stream, "ledger-faults", token, 1),
                             ("PENDING", {"acknowledged": False}))
        reader, writer = os.pipe()
        with os.fdopen(reader, "rb") as stream:
            os.write(writer, b"ACK ledger-faults " + token.encode() + b" not-json\n")
            os.close(writer)
            with self.assertRaisesRegex(RuntimeError, "Malformed"):
                boot.observe_event(stream, "ledger-faults", token, 1)
        reader, writer = os.pipe()
        with os.fdopen(reader, "rb") as stream:
            os.write(writer, b"ACK ledger-faults " + token.encode() + b' {"unterminated":1}')
            os.close(writer)
            with self.assertRaisesRegex(RuntimeError, "incomplete"):
                boot.observe_event(stream, "ledger-faults", token, 1)

    def test_fault_boot_rejects_unexpected_event_and_requires_kill(self):
        token = "c" * 32
        with tempfile.TemporaryDirectory() as name, patch("boot.sp.Popen") as launch:
            root = Path(name)
            (root / "boot").mkdir()
            (root / "boot/vmlinuz-test").touch()
            child = launch.return_value.__enter__.return_value
            child.wait.return_value = -9
            with patch("boot.observe_event", return_value=("ACK", {"operation": "op-2"})):
                with self.assertRaises(boot.UnexpectedEvent):
                    boot.boot(root, root, "ledger-faults", "enospc", token)
            child.kill.assert_called()
            append = launch.call_args.args[0][launch.call_args.args[0].index("-append") + 1]
            self.assertIn(f"oracle=ledger-faults,enospc,{token}", append)
            child.wait.return_value = 0
            with patch("boot.observe_event", return_value=("FAULT", {"operation": "op-2"})):
                with self.assertRaisesRegex(RuntimeError, "Unconfirmed"):
                    boot.boot(root, root, "ledger-faults", "enospc", token)
            child.wait.return_value = -9
            with patch("boot.observe_event", return_value=("FAULT", {"operation": "op-2"})):
                self.assertEqual(boot.boot(root, root, "ledger-faults", "enospc", token), {"operation": "op-2"})

    def test_fault_stage_uses_small_empty_ext4(self):
        with tempfile.TemporaryDirectory() as name, patch("boot.sp.run") as run:
            root = Path(name)
            boot.stage(root, root, "ledger-faults")
            self.assertEqual((root / "disk.raw").stat().st_size, 32 * 1024 * 1024)
            run.assert_called_once()
            args = run.call_args.args[0]
            self.assertEqual(args[args.index("-m") + 1], "0")
            self.assertEqual(args[-2:], ["seed", "disk.raw"])

    def test_fault_enospc_oracle_requires_real_kernel_and_sqlite_full(self):
        seed = {"operation": "op-1", "receipt": "receipt-1", "wake": "wake-1"}
        self.assertTrue(boot.fault_seed_ack(seed))
        self.assertFalse(boot.fault_seed_ack(seed | {"wake": "other"}))
        fault = {"operation": "op-2", "acknowledged": False, "fillError": "ENOSPC", "freeBlocks": 0,
                 "errorCode": "SQLITE_FULL", "errorMessage": "database or disk is full",
                 "repeatErrorCode": "SQLITE_FULL"}
        self.assertTrue(boot.fault_enospc(fault))
        for change in ({"acknowledged": True}, {"fillError": "EIO"}, {"errorCode": "SQLITE_IOERR"},
                       {"errorMessage": "other"}, {"repeatErrorCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN"},
                       {"freeBlocks": True}, {"freeBlocks": -1}):
            self.assertFalse(boot.fault_enospc(fault | change))
        self.assertFalse(boot.fault_enospc(fault | {"extra": 1}))
        read = {"operation": "read-enospc", "state": dict(boot.BASELINE),
                "replay": dict(boot.BASELINE), "stateAfter": dict(boot.BASELINE)}
        self.assertTrue(boot.fault_read_enospc(read))
        for change in ({"state": {}}, {"state": {"receipt/op-1": "receipt-1"}},
                       {"state": dict(boot.BASELINE) | {"receipt/op-2": "receipt-2"}},
                       {"replay": {}}, {"stateAfter": {}}, {"operation": "other"}):
            self.assertFalse(boot.fault_read_enospc(read | change))

    def test_fault_kill_oracle_accepts_only_complete_or_absent_pair(self):
        self.assertEqual(boot.fault_kill_pending({"operation": "op-3", "acknowledged": False}), True)
        self.assertFalse(boot.fault_kill_pending({"operation": "op-3", "acknowledged": True}))
        absent = {"operation": "read-kill", "state": dict(boot.BASELINE),
                  "replay": dict(boot.BASELINE), "stateAfter": dict(boot.BASELINE)}
        self.assertTrue(boot.fault_read_kill(absent))
        present_state = dict(boot.BASELINE) | dict(boot.KILL_PAIR)
        present = {"operation": "read-kill", "state": present_state,
                   "replay": present_state, "stateAfter": present_state}
        self.assertTrue(boot.fault_read_kill(present))
        for data in (
            absent | {"state": dict(boot.BASELINE) | {"receipt/op-3": "receipt-3"}},
            present | {"state": dict(boot.BASELINE) | {"receipt/op-3": "receipt-3"}},
            present | {"state": present_state | {"extra": 1}},
            present | {"state": present_state | {"wake/op-3": "wrong"}},
            absent | {"state": {}},
            present | {"replay": dict(boot.BASELINE)},
            present | {"stateAfter": dict(boot.BASELINE)},
        ):
            self.assertFalse(boot.fault_read_kill(data))

    def test_fault_poison_oracle_rejects_weak_refusals(self):
        valid = {
            "operation": "op-4", "acknowledged": False, "typedError": True,
            "errorName": "StandaloneLedgerCommitUncertainError",
            "errorCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN",
            "errorMessage": "Commit uncertain. Inspect the original operation and reopen the standalone ledger before retrying.",
            "causeMessage": "Standalone ledger state directory identity changed",
            "queuedTypedError": True, "queuedCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN",
            "queuedMessage": "Commit uncertain. The standalone ledger handle is poisoned after a failed directory barrier; reopen and inspect the original operation before retrying.",
            "queuedRan": False, "laterTypedError": True,
            "laterCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN",
            "laterMessage": "Commit uncertain. The standalone ledger handle is poisoned after a failed directory barrier; reopen and inspect the original operation before retrying.",
            "laterRan": False, "closedReuseRejected": True, "closedReuseRan": False,
            "closedReuseMessage": "Standalone ledger is closing or closed",
        }
        self.assertTrue(boot.fault_poison(valid))
        for change in ({"acknowledged": True}, {"typedError": False}, {"errorName": "Error"},
                       {"errorCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN_X"},
                       {"errorMessage": "failed"}, {"causeMessage": "other"},
                       {"queuedTypedError": False}, {"queuedCode": "SQLITE_FULL"},
                       {"queuedMessage": "closed"}, {"queuedRan": True},
                       {"laterTypedError": False}, {"laterCode": "SQLITE_FULL"},
                       {"laterMessage": "failed"}, {"laterRan": True},
                       {"closedReuseRejected": False}, {"closedReuseRan": True},
                       {"closedReuseMessage": "other"}):
            self.assertFalse(boot.fault_poison(valid | change))
        self.assertFalse(boot.fault_poison(valid | {"extra": 1}))

    def test_fault_read_poison_oracle_handles_both_uncertain_outcomes(self):
        for kill_state in (False, True):
            for poison_state in (False, True):
                with self.subTest(kill=kill_state, poison=poison_state):
                    state = dict(boot.BASELINE)
                    if kill_state:
                        state.update(boot.KILL_PAIR)
                    if poison_state:
                        state.update(boot.POISON_PAIR)
                    data = {"operation": "read-poison", "state": state,
                            "replay": dict(state), "stateAfter": dict(state)}
                    self.assertTrue(boot.fault_read_poison(data, kill_state))
                    self.assertFalse(boot.fault_read_poison(data, not kill_state))
                    self.assertFalse(boot.fault_read_poison(data | {"stateAfter": state | {"extra": 1}}, kill_state))
                    self.assertFalse(boot.fault_read_poison(
                        data | {"replay": dict(boot.BASELINE) | {"receipt/op-1": "wrong"}}, kill_state))
        for state in (
            dict(boot.BASELINE) | {"receipt/op-3": "receipt-3"},
            dict(boot.BASELINE) | {"receipt/op-4": "receipt-4"},
            dict(boot.BASELINE) | dict(boot.KILL_PAIR) | {"queued": True},
            dict(boot.BASELINE) | dict(boot.POISON_PAIR) | {"wake/op-4": "wrong"},
            dict(boot.BASELINE) | dict(boot.KILL_PAIR) | dict(boot.POISON_PAIR) | {"later": True},
            {"receipt/op-1": "receipt-1"},
        ):
            data = {"operation": "read-poison", "state": state,
                    "replay": dict(state), "stateAfter": dict(state)}
            self.assertFalse(boot.fault_read_poison(data, "receipt/op-3" in state))

    def test_fault_trial_runs_seven_boots_and_requires_every_oracle(self):
        token = "d" * 32
        seed = {"operation": "op-1", "receipt": "receipt-1", "wake": "wake-1"}
        enospc = {"operation": "op-2", "acknowledged": False, "fillError": "ENOSPC", "freeBlocks": 0,
                  "errorCode": "SQLITE_FULL", "errorMessage": "database or disk is full",
                  "repeatErrorCode": "SQLITE_FULL"}
        read_enospc = {"operation": "read-enospc", "state": dict(boot.BASELINE),
                       "replay": dict(boot.BASELINE), "stateAfter": dict(boot.BASELINE)}
        kill = {"operation": "op-3", "acknowledged": False}
        read_kill = {"operation": "read-kill", "state": dict(boot.BASELINE),
                     "replay": dict(boot.BASELINE), "stateAfter": dict(boot.BASELINE)}
        poison = {
            "operation": "op-4", "acknowledged": False, "typedError": True,
            "errorName": "StandaloneLedgerCommitUncertainError",
            "errorCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN",
            "errorMessage": "Commit uncertain. Inspect the original operation and reopen the standalone ledger before retrying.",
            "causeMessage": "Standalone ledger state directory identity changed",
            "queuedTypedError": True, "queuedCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN",
            "queuedMessage": "Commit uncertain. The standalone ledger handle is poisoned after a failed directory barrier; reopen and inspect the original operation before retrying.",
            "queuedRan": False, "laterTypedError": True,
            "laterCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN",
            "laterMessage": "Commit uncertain. The standalone ledger handle is poisoned after a failed directory barrier; reopen and inspect the original operation before retrying.",
            "laterRan": False, "closedReuseRejected": True, "closedReuseRan": False,
            "closedReuseMessage": "Standalone ledger is closing or closed",
        }
        read_poison = {"operation": "read-poison", "state": dict(boot.BASELINE),
                       "replay": dict(boot.BASELINE), "stateAfter": dict(boot.BASELINE)}
        events = [seed, enospc, read_enospc, kill, read_kill, poison, read_poison]
        with tempfile.TemporaryDirectory() as name, patch("boot.stage") as stage, \
                patch("boot.boot", side_effect=events) as run:
            output = StringIO()
            with redirect_stdout(output):
                self.assertTrue(boot.fault_trial(None, Path(name), "ledger-faults"))
            self.assertEqual(stage.call_args.args[-1], "ledger-faults")
            self.assertEqual([call.args[3] for call in run.call_args_list],
                             ["seed", "enospc", "read-enospc", "kill", "read-kill", "poison", "read-poison"])
            self.assertEqual(len({call.args[4] for call in run.call_args_list}), 1)
            rows = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertEqual(rows[-1]["status"], "PASS")
            self.assertEqual(rows[-1]["observed"], {"kill": "absent", "poison": "absent", "checks": {
                "seed": True, "enospc": True, "readEnospc": True, "kill": True,
                "readKill": True, "poison": True, "readPoison": True}})
        with tempfile.TemporaryDirectory() as name, patch("boot.stage"), \
                patch("boot.boot", side_effect=[seed, enospc | {"errorCode": "SQLITE_IOERR"},
                                                *events[2:]]):
            output = StringIO()
            with redirect_stdout(output):
                self.assertFalse(boot.fault_trial(None, Path(name), "ledger-faults"))
            self.assertEqual(json.loads(output.getvalue().splitlines()[-1])["status"], "FAIL")
        with tempfile.TemporaryDirectory() as name, patch("boot.stage"), \
                patch("boot.boot", side_effect=[boot.UnexpectedEvent("Unexpected serial event ACK for ledger-faults enospc")]):
            output = StringIO()
            with redirect_stdout(output):
                self.assertFalse(boot.fault_trial(None, Path(name), "ledger-faults"))
            row = json.loads(output.getvalue().splitlines()[-1])
            self.assertEqual(row["status"], "FAIL")
            self.assertIn("Unexpected serial event ACK", row["error"])

    def test_eio_profile_is_opt_in(self):
        self.assertEqual(boot.ENGINES, ("pg-default", "pg-fsync", "sqlite-full", "sqlite-extra", "sqlite-dir"))
        self.assertEqual(boot.FAULTS, ("ledger-faults",))
        self.assertEqual(boot.EIOS, ("ledger-eio",))
        self.assertEqual(boot.EIO_KINDS, {
            "seed": "ACK", "precommit": "FAULT", "read-precommit": "READ",
            "barrier": "POISON", "read-barrier": "READ", "fresh": "ACK", "read-fresh": "READ"})

    def test_eio_stage_uses_small_empty_ext4(self):
        with tempfile.TemporaryDirectory() as name, patch("boot.sp.run") as run:
            root = Path(name)
            boot.stage(root, root, "ledger-eio")
            self.assertEqual((root / "disk.raw").stat().st_size, 32 * 1024 * 1024)
            run.assert_called_once()
            args = run.call_args.args[0]
            self.assertEqual(args[args.index("-m") + 1], "0")
            self.assertEqual(args[-2:], ["seed", "disk.raw"])

    def test_eio_boot_rejects_unexpected_event_and_requires_kill(self):
        token = "f" * 32
        with tempfile.TemporaryDirectory() as name, patch("boot.sp.Popen") as launch:
            root = Path(name)
            (root / "boot").mkdir()
            (root / "boot/vmlinuz-test").touch()
            child = launch.return_value.__enter__.return_value
            child.wait.return_value = -9
            with patch("boot.observe_event", return_value=("ACK", {"operation": "op-2"})):
                with self.assertRaises(boot.UnexpectedEvent):
                    boot.boot(root, root, "ledger-eio", "precommit", token)
            child.kill.assert_called()
            append = launch.call_args.args[0][launch.call_args.args[0].index("-append") + 1]
            self.assertIn(f"oracle=ledger-eio,precommit,{token}", append)
            child.wait.return_value = 0
            with patch("boot.observe_event", return_value=("FAULT", {"operation": "op-2"})):
                with self.assertRaisesRegex(RuntimeError, "Unconfirmed"):
                    boot.boot(root, root, "ledger-eio", "precommit", token)
            child.wait.return_value = -9
            with patch("boot.observe_event", return_value=("FAULT", {"operation": "op-2"})):
                self.assertEqual(boot.boot(root, root, "ledger-eio", "precommit", token), {"operation": "op-2"})

    def test_eio_precommit_oracle_requires_real_sqlite_ioerr(self):
        valid = {
            "operation": "op-2", "acknowledged": False,
            "firstCallbackRan": True, "secondCallbackRan": True,
            "errorCode": "SQLITE_IOERR_WRITE", "errorMessage": "disk I/O error",
            "repeatErrorCode": "SQLITE_IOERR_FSYNC", "repeatMessage": "disk I/O error",
        }
        self.assertTrue(boot.eio_precommit(valid))
        self.assertTrue(boot.eio_precommit(valid | {
            "errorCode": "SQLITE_IOERR", "repeatErrorCode": "SQLITE_IOERR_DIR_FSYNC"}))
        for change in (
            {"acknowledged": True}, {"firstCallbackRan": False}, {"secondCallbackRan": False},
            {"firstCallbackRan": 1}, {"errorCode": "SQLITE_FULL"},
            {"errorCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN"},
            {"errorMessage": "database or disk is full"}, {"repeatErrorCode": "SQLITE_IOERR_NOMEM"},
            {"repeatErrorCode": "SQLITE_FULL"}, {"repeatMessage": "other"},
            {"operation": "op-3"},
        ):
            self.assertFalse(boot.eio_precommit(valid | change))
        self.assertFalse(boot.eio_precommit(valid | {"extra": 1}))

    def test_eio_read_precommit_oracle_rejects_attempted_rows(self):
        valid = {"operation": "read-precommit", "state": dict(boot.BASELINE),
                 "replay": dict(boot.BASELINE), "stateAfter": dict(boot.BASELINE)}
        self.assertTrue(boot.eio_read_precommit(valid))
        for change in (
            {"state": {}}, {"state": {"receipt/op-1": "receipt-1"}},
            {"state": dict(boot.BASELINE) | {"receipt/op-2": "receipt-2"}},
            {"state": dict(boot.BASELINE) | {"wake/op-2": "wake-2"}},
            {"replay": {}}, {"stateAfter": {}},
            {"stateAfter": dict(boot.BASELINE) | {"receipt/op-2": "receipt-2"}},
            {"operation": "other"},
        ):
            self.assertFalse(boot.eio_read_precommit(valid | change))
        self.assertFalse(boot.eio_read_precommit(valid | {"extra": 1}))

    def test_eio_barrier_oracle_requires_kernel_eio_poison_and_refusals(self):
        valid = {
            "operation": "op-3", "acknowledged": False, "typedError": True,
            "errorName": "StandaloneLedgerCommitUncertainError",
            "errorCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN",
            "errorMessage": "Commit uncertain. Inspect the original operation and reopen the standalone ledger before retrying.",
            "causeCode": "EIO", "causeMessage": "EIO: i/o error, fsync",
            "queuedTypedError": True, "queuedCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN",
            "queuedMessage": "Commit uncertain. The standalone ledger handle is poisoned after a failed directory barrier; reopen and inspect the original operation before retrying.",
            "queuedCauseCode": "EIO", "queuedRan": False,
            "laterTypedError": True, "laterCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN",
            "laterMessage": "Commit uncertain. The standalone ledger handle is poisoned after a failed directory barrier; reopen and inspect the original operation before retrying.",
            "laterCauseCode": "EIO", "laterRan": False,
            "firstCallbackRuns": 1, "hookSwitched": True,
        }
        self.assertTrue(boot.eio_barrier(valid))
        for change in (
            {"acknowledged": True}, {"typedError": False}, {"errorName": "Error"},
            {"errorCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN_X"}, {"errorMessage": "failed"},
            {"causeCode": "ENOSPC"}, {"causeCode": "SQLITE_FULL"}, {"causeCode": None},
            {"causeMessage": "database or disk is full"}, {"causeMessage": "injected EIO"},
            {"queuedTypedError": False}, {"queuedCode": "SQLITE_FULL"},
            {"queuedMessage": "closed"}, {"queuedCauseCode": "EIO_X"}, {"queuedRan": True},
            {"laterTypedError": False}, {"laterCode": "SQLITE_FULL"},
            {"laterMessage": "failed"}, {"laterCauseCode": "SQLITE_IOERR"}, {"laterRan": True},
            {"firstCallbackRuns": 2}, {"firstCallbackRuns": True}, {"hookSwitched": False},
        ):
            self.assertFalse(boot.eio_barrier(valid | change))
        self.assertFalse(boot.eio_barrier(valid | {"extra": 1}))

    def test_eio_read_barrier_oracle_accepts_only_complete_or_absent_pair(self):
        absent = {"operation": "read-barrier", "state": dict(boot.BASELINE),
                  "replay": dict(boot.BASELINE), "stateAfter": dict(boot.BASELINE)}
        self.assertTrue(boot.eio_read_barrier(absent))
        present_state = dict(boot.BASELINE) | dict(boot.EIO_PAIR)
        present = {"operation": "read-barrier", "state": present_state,
                   "replay": present_state, "stateAfter": present_state}
        self.assertTrue(boot.eio_read_barrier(present))
        for data in (
            absent | {"state": dict(boot.BASELINE) | {"receipt/op-3": "receipt-3"}},
            present | {"state": dict(boot.BASELINE) | {"receipt/op-3": "receipt-3"}},
            present | {"state": present_state | {"queued": "must-not-exist"}},
            present | {"state": present_state | {"later": "must-not-exist"}},
            present | {"state": present_state | {"wake/op-3": "wrong"}},
            absent | {"state": {}},
            present | {"replay": dict(boot.BASELINE)},
            present | {"stateAfter": dict(boot.BASELINE)},
            absent | {"operation": "read-precommit"},
        ):
            self.assertFalse(boot.eio_read_barrier(data))
        self.assertFalse(boot.eio_read_barrier(absent | {"extra": 1}))

    def test_eio_trial_runs_seven_boots_and_requires_every_oracle(self):
        seed = {"operation": "op-1", "receipt": "receipt-1", "wake": "wake-1"}
        precommit = {
            "operation": "op-2", "acknowledged": False,
            "firstCallbackRan": True, "secondCallbackRan": True,
            "errorCode": "SQLITE_IOERR_WRITE", "errorMessage": "disk I/O error",
            "repeatErrorCode": "SQLITE_IOERR_WRITE", "repeatMessage": "disk I/O error",
        }
        read_precommit = {"operation": "read-precommit", "state": dict(boot.BASELINE),
                          "replay": dict(boot.BASELINE), "stateAfter": dict(boot.BASELINE)}
        barrier = {
            "operation": "op-3", "acknowledged": False, "typedError": True,
            "errorName": "StandaloneLedgerCommitUncertainError",
            "errorCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN",
            "errorMessage": "Commit uncertain. Inspect the original operation and reopen the standalone ledger before retrying.",
            "causeCode": "EIO", "causeMessage": "EIO: i/o error, fsync",
            "queuedTypedError": True, "queuedCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN",
            "queuedMessage": "Commit uncertain. The standalone ledger handle is poisoned after a failed directory barrier; reopen and inspect the original operation before retrying.",
            "queuedCauseCode": "EIO", "queuedRan": False,
            "laterTypedError": True, "laterCode": "STANDALONE_LEDGER_COMMIT_UNCERTAIN",
            "laterMessage": "Commit uncertain. The standalone ledger handle is poisoned after a failed directory barrier; reopen and inspect the original operation before retrying.",
            "laterCauseCode": "EIO", "laterRan": False,
            "firstCallbackRuns": 1, "hookSwitched": True,
        }
        read_barrier = {"operation": "read-barrier", "state": dict(boot.BASELINE),
                        "replay": dict(boot.BASELINE), "stateAfter": dict(boot.BASELINE)}
        def fresh(state):
            return [{"operation": "op-4", "before": state, "pair": boot.FRESH_PAIR},
                    {"operation": "read-fresh", "state": state | boot.FRESH_PAIR}]

        events = [seed, precommit, read_precommit, barrier, read_barrier, *fresh(boot.BASELINE)]
        with tempfile.TemporaryDirectory() as name, patch("boot.stage") as stage, \
                patch("boot.boot", side_effect=events) as run:
            output = StringIO()
            with redirect_stdout(output):
                self.assertTrue(boot.eio_trial(None, Path(name), "ledger-eio"))
            self.assertEqual(stage.call_args.args[-1], "ledger-eio")
            self.assertEqual([call.args[3] for call in run.call_args_list],
                             ["seed", "precommit", "read-precommit", "barrier", "read-barrier", "fresh", "read-fresh"])
            self.assertEqual(len({call.args[4] for call in run.call_args_list}), 1)
            rows = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertEqual(rows[-1]["status"], "PASS")
            self.assertEqual(rows[-1]["observed"], {"barrier": "absent", "checks": {
                "seed": True, "precommit": True, "readPrecommit": True,
                "barrier": True, "readBarrier": True, "fresh": True, "readFresh": True}})
        present_state = dict(boot.BASELINE) | dict(boot.EIO_PAIR)
        present_events = [seed, precommit, read_precommit, barrier,
                          {"operation": "read-barrier", "state": present_state,
                           "replay": present_state, "stateAfter": present_state}, *fresh(present_state)]
        with tempfile.TemporaryDirectory() as name, patch("boot.stage"), \
                patch("boot.boot", side_effect=present_events):
            output = StringIO()
            with redirect_stdout(output):
                self.assertTrue(boot.eio_trial(None, Path(name), "ledger-eio"))
            self.assertEqual(json.loads(output.getvalue().splitlines()[-1])["observed"]["barrier"], "present")
        for invalid in [
            events[:-2] + fresh(present_state),
            events[:-2] + [events[-2] | {"operation": "op-3"}, events[-1]],
            events[:-1] + [{"operation": "read-fresh", "state": boot.BASELINE | {"receipt/op-4": "receipt-4"}}],
            present_events[:-1] + events[-1:],
        ]:
            with tempfile.TemporaryDirectory() as name, patch("boot.stage"), \
                    patch("boot.boot", side_effect=invalid), redirect_stdout(StringIO()):
                self.assertFalse(boot.eio_trial(None, Path(name), "ledger-eio"))
        with tempfile.TemporaryDirectory() as name, patch("boot.stage"), \
                patch("boot.boot", side_effect=[seed, precommit | {"errorCode": "SQLITE_FULL"},
                                                *events[2:]]):
            output = StringIO()
            with redirect_stdout(output):
                self.assertFalse(boot.eio_trial(None, Path(name), "ledger-eio"))
            self.assertEqual(json.loads(output.getvalue().splitlines()[-1])["status"], "FAIL")
        with tempfile.TemporaryDirectory() as name, patch("boot.stage"), \
                patch("boot.boot", side_effect=[boot.UnexpectedEvent("Unexpected serial event ACK for ledger-eio precommit")]):
            output = StringIO()
            with redirect_stdout(output):
                self.assertFalse(boot.eio_trial(None, Path(name), "ledger-eio"))
            row = json.loads(output.getvalue().splitlines()[-1])
            self.assertEqual(row["status"], "FAIL")
            self.assertIn("Unexpected serial event ACK", row["error"])

    def test_arm64_boot_uses_virt_pci_disk_and_arm_console(self):
        token = "e" * 32
        with tempfile.TemporaryDirectory() as name, patch("boot.sp.Popen") as launch:
            root = Path(name)
            (root / "boot").mkdir()
            (root / "boot/vmlinuz-6.12.117+deb13-cloud-arm64").touch()
            child = launch.return_value.__enter__.return_value
            child.wait.return_value = -9
            with patch("boot.observe", return_value=f"ACK sqlite-full {token}"):
                self.assertEqual(boot.boot(root, root, "sqlite-full", "write", token), token)
            args = [str(value) for value in launch.call_args.args[0]]
            self.assertEqual(boot.guest_arch(root), "arm64")
            self.assertEqual(args[0], str(root / "usr/bin/qemu-system-aarch64"))
            self.assertEqual(args[args.index("-machine") + 1], "virt")
            self.assertNotIn("-bios", args)
            append = args[args.index("-append") + 1]
            self.assertIn("console=ttyAMA0", append)
            self.assertIn(f"oracle=sqlite-full,write,{token}", append)
            self.assertIn("if=none,id=port456disk,format=raw,file=disk.raw,cache=writeback", args)
            self.assertIn("virtio-blk-pci,drive=port456disk", args)
            self.assertNotIn("if=virtio,format=raw,file=disk.raw,cache=writeback", args)

    def test_x86_boot_keeps_seabios_and_serial_console(self):
        token = "1" * 32
        with tempfile.TemporaryDirectory() as name, patch("boot.sp.Popen") as launch:
            root = Path(name)
            (root / "boot").mkdir()
            (root / "boot/vmlinuz-6.12.117+deb13-cloud-amd64").touch()
            child = launch.return_value.__enter__.return_value
            child.wait.return_value = -9
            with patch("boot.observe", return_value=f"ACK sqlite-full {token}"):
                self.assertEqual(boot.boot(root, root, "sqlite-full", "write", token), token)
            args = [str(value) for value in launch.call_args.args[0]]
            self.assertEqual(boot.guest_arch(root), "x86_64")
            self.assertEqual(args[0], str(root / "usr/bin/qemu-system-x86_64"))
            self.assertEqual(args[args.index("-machine") + 1], "pc")
            self.assertEqual(args[args.index("-bios") + 1], str(root / "usr/share/seabios/bios-256k.bin"))
            append = args[args.index("-append") + 1]
            self.assertIn("console=ttyS0", append)
            self.assertIn(f"oracle=sqlite-full,write,{token}", append)
            self.assertIn("if=virtio,format=raw,file=disk.raw,cache=writeback", args)

    def test_environment_uses_staged_architecture_library_path(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            (root / "usr/lib/aarch64-linux-gnu").mkdir(parents=True)
            self.assertEqual(boot.guest_arch(root), "arm64")
            self.assertEqual(boot.environment(root)["LD_LIBRARY_PATH"],
                             str(root / "usr/lib/aarch64-linux-gnu"))
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            (root / "usr/lib/x86_64-linux-gnu").mkdir(parents=True)
            self.assertEqual(boot.guest_arch(root), "x86_64")
            self.assertEqual(boot.environment(root)["LD_LIBRARY_PATH"],
                             str(root / "usr/lib/x86_64-linux-gnu"))
    def test_fault_profile_is_opt_in(self):
        self.assertEqual(boot.ENGINES, ("pg-default", "pg-fsync", "sqlite-full", "sqlite-extra", "sqlite-dir"))
        self.assertEqual(boot.FAULTS, ("ledger-faults",))


if __name__ == "__main__":
    unittest.main()
