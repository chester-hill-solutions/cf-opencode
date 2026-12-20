// Offline fixture only. Both arms invoke the same fixed payload in a private cwd.
package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

type request struct {
	Version     int    `json:"version"`
	OperationID string `json:"operationID"`
	Revision    string `json:"revision"`
	Generation  uint64 `json:"generation,string"`
	Scenario    string `json:"scenario"`
	TimeoutMS   int    `json:"timeoutMs"`
	Capture     int    `json:"capture"`
	Limit       int    `json:"limit"`
}
type frame struct {
	Bytes    int    `json:"bytes"`
	Data     []byte `json:"data"`
	overflow chan struct{}
}
type receipt struct {
	Request  request `json:"request"`
	Outcome  string  `json:"outcome"`
	ExitCode *int    `json:"exitCode"`
	Stdout   frame   `json:"stdout"`
	Stderr   frame   `json:"stderr"`
	Elapsed  int64   `json:"elapsedNs,string"`
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func (f *frame) Write(p []byte) (int, error) {
	f.Bytes += len(p)
	f.Data = append(f.Data, p[:min(len(p), 65536-len(f.Data))]...)
	if f.Bytes > 1048576 {
		select {
		case f.overflow <- struct{}{}:
		default:
		}
	}
	return len(p), nil
}

func own(args ...string) *exec.Cmd {
	path, err := os.Executable()
	must(err)
	cmd := exec.Command(path, args...)
	cmd.Env = []string{"PATH=/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"}
	return cmd
}

// Persist the terminal observation before writing it to the controller pipe.
// A disconnected controller can then recover this operation without dispatch.
func persistTerminal(result receipt) {
	data, err := json.Marshal(result)
	must(err)
	temp, err := os.CreateTemp(".", ".terminal-*.tmp")
	must(err)
	name := temp.Name()
	defer os.Remove(name)
	must(temp.Chmod(0600))
	_, err = temp.Write(data)
	must(err)
	must(temp.Sync())
	must(temp.Close())
	must(os.Rename(name, filepath.Join(".", "terminal-"+result.Request.OperationID+".json")))
	directory, err := os.Open(".")
	must(err)
	must(directory.Sync())
	must(directory.Close())
}

// Same Setpgid, Wait and group-stop boundary as bench/hybrid/vm/guest-init.go.
// No guest privileges or PID 1 reaping semantics.
func supervise(r request, slot int) receipt {
	if _, err := hex.DecodeString(r.OperationID); err != nil || len(r.OperationID) != 64 || r.Version != 1 || r.Capture != 65536 || r.Limit != 1048576 || r.TimeoutMS < 1 || r.TimeoutMS > 4000 {
		panic("invalid request")
	}
	overflow := make(chan struct{}, 1)
	out := receipt{Request: r, Stdout: frame{Data: []byte{}, overflow: overflow}, Stderr: frame{Data: []byte{}, overflow: overflow}}
	start := time.Now()
	cmd := own("payload", fmt.Sprint(slot), r.Scenario)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Stdout = &out.Stdout
	cmd.Stderr = &out.Stderr
	if r.Scenario == "reconnect" {
		defer attachStreams(cmd, r)()
	}
	must(cmd.Start())
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	timer := time.NewTimer(time.Duration(r.TimeoutMS) * time.Millisecond)
	defer timer.Stop()
	var tick <-chan time.Time
	if r.Scenario == "cancel" {
		ticker := time.NewTicker(2 * time.Millisecond)
		defer ticker.Stop()
		tick = ticker.C
	}
	for out.Outcome == "" {
		select {
		case <-tick:
			if token, err := os.ReadFile("cancel"); err == nil && string(token) == fmt.Sprint(r.OperationID, ":", r.Generation) {
				out.Outcome = "cancel"
			}
		case <-timer.C:
			out.Outcome = "timeout"
		case <-overflow:
			out.Outcome = "overflow"
		case err := <-done:
			code := cmd.ProcessState.ExitCode()
			out.ExitCode = &code
			out.Outcome = "complete"
			if err != nil {
				out.Outcome = "failed"
			}
			out.Elapsed = time.Since(start).Nanoseconds()
			return out
		}
	}
	must(syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL))
	<-done
	out.Elapsed = time.Since(start).Nanoseconds()
	return out
}

func mark(file string) {
	f, err := os.OpenFile(file, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	must(err)
	_, err = fmt.Fprintln(f, os.Getpid())
	must(err)
	must(f.Close())
}

func payload(slot, scenario string) {
	mark(slot + ".starts")
	switch scenario {
	case "reconnect":
		streamPayload(slot)
	case "complete", "failed", "overflow":
		data := make([]byte, 65537)
		for i := range data {
			data[i] = byte(i)
		}
		if scenario == "overflow" {
			for range 16 {
				_, err := os.Stdout.Write(data[:65536])
				must(err)
			}
			_, err := os.Stdout.Write(data[:1])
			must(err)
			time.Sleep(6 * time.Second)
			return
		}
		_, err := os.Stdout.Write(data)
		must(err)
		_, err = os.Stderr.Write(data[:257])
		must(err)
		if scenario == "failed" {
			os.Exit(7)
		}
		mark(slot + ".effect")
	case "timeout", "cancel":
		leaf := own("leaf")
		leaf.Stdout = os.Stdout
		leaf.Stderr = os.Stderr
		must(leaf.Run())
	default:
		panic("unknown fixture")
	}
}

// Fixed offline replacement probe only. Inherited files survive the loss of
// Go's pipe readers. The payload itself bounds each stream and its lifetime.
type cursor struct {
	Request        request
	Stdout, Stderr int
}

func exclusive(name string) *os.File {
	f, err := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	must(err)
	return f
}

func attachStreams(cmd *exec.Cmd, r request) func() {
	claim := exclusive("stream.claim")
	must(json.NewEncoder(claim).Encode(r))
	must(claim.Sync())
	must(claim.Close())
	out, errOut := exclusive("stdout"), exclusive("stderr")
	cmd.Stdout, cmd.Stderr = out, errOut
	return func() {
		must(out.Close())
		must(errOut.Close())
	}
}

// A replacement can read the retained prefix but cannot wait(2) on the
// orphan. Do not synthesize a terminal receipt, signal a PID or dispatch.
func resume() {
	var c cursor
	input := json.NewDecoder(os.Stdin)
	input.DisallowUnknownFields()
	must(input.Decode(&c))
	var pinned request
	data, err := os.ReadFile("stream.claim")
	must(err)
	must(json.Unmarshal(data, &pinned))
	if pinned != c.Request || pinned.Scenario != "reconnect" {
		panic("foreign stream handle")
	}
	output := json.NewEncoder(os.Stdout)
	for {
		var next bool
		if err := input.Decode(&next); err == io.EOF {
			return
		} else if err != nil || !next {
			panic("expected read")
		}
		out, errOut := readStream("stdout", c.Stdout), readStream("stderr", c.Stderr)
		c.Stdout += len(out)
		c.Stderr += len(errOut)
		must(output.Encode(struct {
			Cursor         cursor
			Stdout, Stderr []byte
			Outcome        string
		}{c, out, errOut, "unknown"}))
	}
}

func readStream(name string, offset int) []byte {
	f, err := os.Open(name)
	must(err)
	defer f.Close()
	info, err := f.Stat()
	must(err)
	if offset < 0 || int64(offset) > info.Size() || info.Size() > 65536 {
		panic("invalid stream cursor")
	}
	data := make([]byte, int(info.Size())-offset)
	_, err = f.ReadAt(data, int64(offset))
	must(err)
	return data
}

func streamPayload(slot string) {
	deadline := time.Now().Add(4 * time.Second)
	for phase := 0; phase < 3; phase++ {
		if phase > 0 {
			for {
				if time.Now().After(deadline) {
					return
				}
				if _, err := os.Stat(fmt.Sprint("continue-", phase)); err == nil {
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
		}
		_, err := os.Stdout.Write(bytes.Repeat([]byte{byte(phase)}, 16384))
		must(err)
		_, err = os.Stderr.Write(bytes.Repeat([]byte{byte(phase + 10)}, 8193))
		must(err)
		mark(fmt.Sprint(slot, ".phase-", phase))
	}
}

func main() {
	args := os.Args[1:]
	switch {
	case len(args) == 1 && args[0] == "resume":
		resume()
	case len(args) == 1 && args[0] == "leaf":
		mark("leaf")
		time.Sleep(6 * time.Second)
		mark("late")
	case len(args) == 3 && args[0] == "payload" && (args[1] == "0" || args[1] == "1"):
		payload(args[1], args[2])
	case len(args) == 0:
		mark("supervisor")
		data, err := os.ReadFile("batch.json")
		must(err)
		decoder := json.NewDecoder(bytes.NewReader(data))
		decoder.DisallowUnknownFields()
		var batch []request
		must(decoder.Decode(&batch))
		if len(batch) < 1 || len(batch) > 2 {
			panic("invalid batch")
		}
		var results []receipt
		for i, r := range batch {
			result := supervise(r, i)
			if r.Scenario == "reconnect" {
				return
			}
			persistTerminal(result)
			results = append(results, result)
		}
		must(json.NewEncoder(os.Stdout).Encode(results))
	default:
		panic("invalid mode")
	}
}
