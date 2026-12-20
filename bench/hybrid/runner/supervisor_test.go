package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Run the same entry point and payload as the standalone executable.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && (os.Args[1] == "payload" || os.Args[1] == "resume" || os.Args[1] == "supervise") {
		if os.Args[1] == "supervise" {
			os.Args = os.Args[:1]
		}
		main()
		return
	}
	os.Exit(m.Run())
}

func TestReplaceSupervisor(t *testing.T) {
	t.Chdir(t.TempDir())
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	command := func(mode string) *exec.Cmd {
		exe, err := os.Executable()
		must(err)
		cmd := exec.CommandContext(ctx, exe, mode)
		cmd.Env = []string{"LANG=C"}
		return cmd
	}
	r := request{1, strings.Repeat("a", 64), "fixture", 9007199254740993, "reconnect", 4000, 65536, 1048576}
	data, err := json.Marshal([]request{r})
	must(err)
	must(os.WriteFile("batch.json", data, 0600))
	owner := command("supervise")
	must(owner.Start())
	defer func() {
		if owner.ProcessState == nil {
			owner.Process.Kill()
			owner.Wait()
		}
	}()
	phase := func(i int) string {
		t.Helper()
		name := fmt.Sprint("0.phase-", i)
		for {
			if data, err := os.ReadFile(name); err == nil && bytes.HasSuffix(data, []byte("\n")) {
				return string(data)
			}
			select {
			case <-ctx.Done():
				t.Fatalf("missing %s", name)
			case <-time.After(5 * time.Millisecond):
			}
		}
	}
	pid := phase(0)
	child, err := strconv.Atoi(strings.TrimSpace(pid))
	if err != nil || child <= 1 || child == owner.Process.Pid {
		t.Fatal("invalid payload identity")
	}
	// Deliberately consume different, partial prefixes before the fault.
	firstOut, firstErr := readStream("stdout", 0)[:513], readStream("stderr", 0)[:37]
	saved := cursor{r, len(firstOut), len(firstErr)}
	data, err = json.Marshal(saved)
	must(err)
	must(os.WriteFile("cursor", data, 0600))
	must(owner.Process.Kill())
	if owner.Wait() == nil || owner.ProcessState.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
		t.Fatal(owner.ProcessState)
	}
	if command("supervise").Run() == nil {
		t.Fatal("re-dispatch accepted")
	}
	other := saved
	other.Request.OperationID = strings.Repeat("b", 64)
	foreign := saved
	foreign.Request.Generation++
	ahead := saved
	ahead.Stderr = 8194
	for _, bad := range []cursor{foreign, other, ahead} {
		probe := command("resume")
		var input bytes.Buffer
		must(json.NewEncoder(&input).Encode(bad))
		input.WriteString("true\n")
		probe.Stdin = &input
		if probe.Run() == nil {
			t.Fatal("invalid cursor accepted")
		}
	}
	advance := func(i int) {
		t.Helper()
		must(os.WriteFile(fmt.Sprint("continue-", i), nil, 0600))
		if phase(i) != pid {
			t.Fatal("payload changed")
		}
	}
	advance(1) // no supervisor is alive
	replacement := command("resume")
	in, err := replacement.StdinPipe()
	must(err)
	out, err := replacement.StdoutPipe()
	must(err)
	must(replacement.Start())
	defer func() {
		in.Close()
		if replacement.ProcessState == nil {
			replacement.Wait()
		}
	}()
	data, err = os.ReadFile("cursor")
	must(err)
	_, err = in.Write(append(data, '\n'))
	must(err)
	stream := json.NewDecoder(out)
	var got struct {
		Cursor         cursor
		Stdout, Stderr []byte
		Outcome        string
	}
	var wantOut, wantErr []byte
	for i := 0; i < 3; i++ {
		if i == 2 {
			advance(i)
		}
		if i != 0 {
			_, err = fmt.Fprintln(in, true)
			must(err)
			must(stream.Decode(&got))
		}
		wantOut = append(wantOut, bytes.Repeat([]byte{byte(i)}, 16384)...)
		wantErr = append(wantErr, bytes.Repeat([]byte{byte(i + 10)}, 8193)...)
		if i == 0 {
			continue
		}
		firstOut = append(firstOut, got.Stdout...)
		firstErr = append(firstErr, got.Stderr...)
		if got.Outcome != "unknown" || got.Cursor != (cursor{r, len(wantOut), len(wantErr)}) || !bytes.Equal(firstOut, wantOut) || !bytes.Equal(firstErr, wantErr) {
			t.Fatalf("incorrect stream replay at phase %d", i)
		}
	}
	must(in.Close())
	must(replacement.Wait())
	starts, err := os.ReadFile("0.starts")
	must(err)
	if string(starts) != pid {
		t.Fatal("duplicate launch")
	}
	if _, err = os.Stat("terminal-" + r.OperationID + ".json"); !os.IsNotExist(err) {
		t.Fatal("unexpected terminal receipt")
	}
	t.Logf("supervisor=SIGKILL child=%d samePID=true starts=1 saved=%d/%d stdout=%d stderr=%d exit=unknown", child, saved.Stdout, saved.Stderr, len(firstOut), len(firstErr))
}
