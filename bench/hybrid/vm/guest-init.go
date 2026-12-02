//go:build linux && arm64

package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	inputDevice             = "/rootfs/dev/vdb"
	resultDevice            = "/rootfs/dev/vda"
	workspaceRoot           = "/rootfs"
	requestMagic            = "ABOITEAU-JOB-V1\x00"
	resultMagic             = "ABOITEAU-RESULT1"
	headerSize              = 512
	inputLimit              = 48 * 1024 * 1024
	outputDiskLimit         = 1024 * 1024
	captureDiskLimit        = 4 * 1024 * 1024
	logLimit                = 64 * 1024
	workspaceFileLimit      = 2048
	workspaceBytesLimit     = 32 * 1024 * 1024
	workspaceFileBytesLimit = 4 * 1024 * 1024
	workspaceEditLimit      = 64
	workspaceEditBytesLimit = 1024 * 1024
	workspaceEditFileLimit  = 256 * 1024
	workspacePathLimit      = 240
	checkerImageID          = "sha256:0111bc030369792a576f72aecce8a68b8ee33b2a6f9c0a051bdd241b609308e2"
	taskUID                 = 65532
	noFilesLimit            = 128
	processLimit            = 64
	rlimitNproc             = 6
	linuxRebootMagic1       = 0xfee1dead
	linuxRebootMagic2       = 0x28121969
	linuxPowerOff           = 0x4321fedc
)

type request struct {
	RequestID         string   `json:"requestID"`
	ExpectedBindingID string   `json:"expectedBindingID"`
	CommitOID         string   `json:"commitOID"`
	Argv              []string `json:"argv"`
	ImageID           string   `json:"imageID"`
	TimeoutMs         int      `json:"timeoutMs"`
}

type envelope struct {
	Request                 request         `json:"request"`
	Snapshot                json.RawMessage `json:"snapshot"`
	CaptureWorkspaceChanges bool            `json:"captureWorkspaceChanges,omitempty"`
	Baseline                []baselineFile  `json:"baseline,omitempty"`
}

type baselineFile struct {
	Path   string `json:"path"`
	Mode   string `json:"mode"`
	Bytes  int    `json:"bytes"`
	SHA256 string `json:"sha256"`
}

type workspaceFile struct {
	Path          string  `json:"path"`
	Mode          string  `json:"mode"`
	Bytes         int     `json:"bytes"`
	SHA256        string  `json:"sha256"`
	ContentBase64 *string `json:"contentBase64,omitempty"`
}

type result struct {
	SchemaVersion  int             `json:"schemaVersion"`
	RequestID      string          `json:"requestID"`
	ImageID        string          `json:"imageID"`
	CommitOID      string          `json:"commitOID"`
	Argv           []string        `json:"argv"`
	ChildUID       int             `json:"childUID"`
	ChildGID       int             `json:"childGID"`
	Outcome        string          `json:"outcome"`
	ExitCode       *int            `json:"exitCode"`
	Signal         string          `json:"signal"`
	TimedOut       bool            `json:"timedOut"`
	OutputExceeded bool            `json:"outputExceeded"`
	StdoutBase64   string          `json:"stdoutBase64"`
	StderrBase64   string          `json:"stderrBase64"`
	StdoutBytes    int             `json:"stdoutBytes"`
	StderrBytes    int             `json:"stderrBytes"`
	StdoutSHA256   string          `json:"stdoutSHA256"`
	StderrSHA256   string          `json:"stderrSHA256"`
	PoweroffIssued bool            `json:"poweroffIssued"`
	WorkspaceFiles []workspaceFile `json:"workspaceFiles,omitempty"`
	Error          string          `json:"error,omitempty"`
}

type limitedBuffer struct {
	mu       sync.Mutex
	data     bytes.Buffer
	observed int
	limit    int
	tooLarge chan struct{}
	once     sync.Once
}

func newLimitedBuffer(limit int) *limitedBuffer {
	return &limitedBuffer{limit: limit, tooLarge: make(chan struct{}, 1)}
}

func (b *limitedBuffer) Write(value []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.observed += len(value)
	remaining := b.limit - b.data.Len()
	if remaining < 0 {
		remaining = 0
	}
	count := len(value)
	if count > remaining {
		count = remaining
		b.once.Do(func() { b.tooLarge <- struct{}{} })
	}
	if count > 0 {
		_, _ = b.data.Write(value[:count])
	}
	if count != len(value) {
		return count, errors.New("bounded checker log exceeded")
	}
	return count, nil
}

func (b *limitedBuffer) values() ([]byte, int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]byte(nil), b.data.Bytes()...), b.observed
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func mount(target, filesystem string, flags uintptr, data string) {
	must(syscall.Mount(filesystem, target, filesystem, flags, data))
}

func ensureDirectory(path string, mode os.FileMode) {
	if err := os.MkdirAll(path, mode); err != nil && !os.IsExist(err) {
		panic(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		panic(err)
	}
}

func readBlock(device *os.File, expectedMagic string, maxBytes int) ([]byte, error) {
	header := make([]byte, headerSize)
	if _, err := device.ReadAt(header, 0); err != nil {
		return nil, err
	}
	if string(header[:len(expectedMagic)]) != expectedMagic {
		return nil, errors.New("job input magic mismatch")
	}
	size := binary.BigEndian.Uint32(header[16:20])
	if size == 0 || size > uint32(maxBytes) {
		return nil, errors.New("job input size is invalid")
	}
	data := make([]byte, size)
	if _, err := device.ReadAt(data, headerSize); err != nil {
		return nil, err
	}
	digest := sha256.Sum256(data)
	if !bytes.Equal(digest[:], header[20:52]) {
		return nil, errors.New("job input digest mismatch")
	}
	return data, nil
}

func writeResult(device *os.File, value result, captureWorkspaceChanges bool) error {
	stdout, stderr := []byte(value.StdoutBase64), []byte(value.StderrBase64)
	if len(stdout)+len(stderr) > 180*1024 {
		return errors.New("result logs exceed block bound")
	}
	payload, err := json.Marshal(value)
	if err != nil {
		return err
	}
	limit := outputDiskLimit
	if captureWorkspaceChanges {
		limit = captureDiskLimit
	}
	if len(payload) > limit-headerSize {
		return errors.New("result record exceeds block bound")
	}
	digest := sha256.Sum256(payload)
	if _, err = device.WriteAt(payload, headerSize); err != nil {
		return err
	}
	if err = device.Sync(); err != nil {
		return err
	}
	header := make([]byte, headerSize)
	copy(header, resultMagic)
	binary.BigEndian.PutUint32(header[16:20], uint32(len(payload)))
	copy(header[20:52], digest[:])
	if _, err = device.WriteAt(header, 0); err != nil {
		return err
	}
	return device.Sync()
}

func baseResult(input envelope) result {
	emptyDigest := sha256.Sum256(nil)
	return result{
		SchemaVersion: 1, RequestID: input.Request.RequestID, ImageID: input.Request.ImageID,
		CommitOID: input.Request.CommitOID, Argv: append([]string(nil), input.Request.Argv...),
		ChildUID: taskUID, ChildGID: taskUID, Outcome: "guest_error",
		StdoutSHA256: hex.EncodeToString(emptyDigest[:]), StderrSHA256: hex.EncodeToString(emptyDigest[:]),
	}
}

func reportError(device *os.File, input envelope, message string) {
	value := baseResult(input)
	value.Error = message
	_ = writeResult(device, value, input.CaptureWorkspaceChanges)
	poweroff()
}

func execute(device *os.File, input envelope) result {
	value := baseResult(input)
	if input.Request.ImageID != checkerImageID || len(input.Request.Argv) != 2 || input.Request.Argv[0] != "bun" || input.Request.Argv[1] != "test" || input.Request.TimeoutMs < 1 || input.Request.TimeoutMs > 120000 || len(input.Snapshot) == 0 || validateBaseline(input.Baseline, input.CaptureWorkspaceChanges) != nil {
		value.Error = "guest request policy mismatch"
		return value
	}
	var snapshot struct {
		Commit string `json:"commit"`
	}
	if err := json.Unmarshal(input.Snapshot, &snapshot); err != nil || snapshot.Commit != input.Request.CommitOID {
		value.Error = "guest snapshot identity mismatch"
		return value
	}
	bootstrapInput, err := json.Marshal(struct {
		Argv     []string        `json:"argv"`
		Snapshot json.RawMessage `json:"snapshot"`
	}{input.Request.Argv, input.Snapshot})
	if err != nil || len(bootstrapInput) > inputLimit {
		value.Error = "guest bootstrap input is invalid"
		return value
	}
	if err = syscall.Setrlimit(syscall.RLIMIT_NOFILE, &syscall.Rlimit{Cur: noFilesLimit, Max: noFilesLimit}); err != nil {
		value.Error = "guest file limit setup failed"
		return value
	}
	if err = syscall.Setrlimit(rlimitNproc, &syscall.Rlimit{Cur: processLimit, Max: processLimit}); err != nil {
		value.Error = "guest process limit setup failed"
		return value
	}
	if err = syscall.Chroot(workspaceRoot); err != nil {
		value.Error = "guest root isolation failed"
		return value
	}
	if err = os.Chdir("/workspace"); err != nil {
		value.Error = "guest working directory unavailable"
		return value
	}
	command := exec.Command("/usr/local/bin/bun", "--no-env-file", "--no-install", "--config=/opt/aboiteau-check/bunfig.toml", "/opt/aboiteau-check/runtime/check/bootstrap.ts")
	command.Dir = "/workspace"
	command.Env = []string{
		"PATH=/usr/local/bin:/usr/bin:/bin", "BUN_RUNTIME_TRANSPILER_CACHE_PATH=0",
		"BUN_INSTALL_BIN=/usr/local/bin", "BUN_OPTIONS=", "TMPDIR=/tmp",
		"BUN_INSTALL_AUTO=disable",
	}
	command.Stdin = bytes.NewReader(bootstrapInput)
	stdout, stderr := newLimitedBuffer(logLimit), newLimitedBuffer(logLimit)
	command.Stdout, command.Stderr = stdout, stderr
	command.SysProcAttr = &syscall.SysProcAttr{
		Setpgid:    true,
		Credential: &syscall.Credential{Uid: taskUID, Gid: taskUID, Groups: []uint32{}},
	}
	if err = command.Start(); err != nil {
		value.Error = "checker process launch failed: " + err.Error()
		return value
	}
	waited := make(chan error, 1)
	go func() { waited <- command.Wait() }()
	timer := time.NewTimer(time.Duration(input.Request.TimeoutMs) * time.Millisecond)
	defer timer.Stop()
	select {
	case err = <-waited:
	case <-timer.C:
		value.TimedOut = true
		killProcessGroup(command.Process.Pid)
		err = <-waited
	case <-stdout.tooLarge:
		value.OutputExceeded = true
		killProcessGroup(command.Process.Pid)
		err = <-waited
	case <-stderr.tooLarge:
		value.OutputExceeded = true
		killProcessGroup(command.Process.Pid)
		err = <-waited
	}
	stdoutBytes, stdoutCount := stdout.values()
	stderrBytes, stderrCount := stderr.values()
	value.StdoutBase64, value.StderrBase64 = base64.StdEncoding.EncodeToString(stdoutBytes), base64.StdEncoding.EncodeToString(stderrBytes)
	value.StdoutBytes, value.StderrBytes = stdoutCount, stderrCount
	stdoutDigest, stderrDigest := sha256.Sum256(stdoutBytes), sha256.Sum256(stderrBytes)
	value.StdoutSHA256, value.StderrSHA256 = hex.EncodeToString(stdoutDigest[:]), hex.EncodeToString(stderrDigest[:])
	if command.ProcessState != nil {
		if status, ok := command.ProcessState.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			value.Signal = status.Signal().String()
		} else if code := command.ProcessState.ExitCode(); code >= 0 {
			value.ExitCode = &code
		}
	}
	if value.TimedOut {
		value.Outcome = "timeout"
	} else if value.OutputExceeded {
		value.Outcome = "output_limit"
	} else if value.ExitCode != nil && *value.ExitCode == 0 {
		value.Outcome = "passed"
	} else {
		value.Outcome = "failed"
		if err != nil {
			value.Error = "checker exited unsuccessfully"
		}
	}
	if input.CaptureWorkspaceChanges && value.Outcome == "passed" && value.ExitCode != nil && *value.ExitCode == 0 {
		if !processGroupQuiescent(command.Process.Pid) {
			value.Outcome = "guest_error"
			value.Error = "checker process group did not quiesce"
			return value
		}
		files, exportErr := captureWorkspaceFiles(input.Baseline)
		if exportErr != nil {
			value.Outcome = "guest_error"
			value.Error = "workspace export failed closed"
			return value
		}
		value.WorkspaceFiles = files
	}
	return value
}

func validWorkspacePath(value string) bool {
	if value == "" || len(value) > workspacePathLimit || strings.HasPrefix(value, "/") || strings.HasSuffix(value, "/") || strings.Contains(value, "//") {
		return false
	}
	parts := strings.Split(value, "/")
	if len(parts) > 32 {
		return false
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || len(part) > 255 {
			return false
		}
		folded := strings.ToLower(part)
		if folded == ".git" || folded == ".stow" || folded == ".ssh" || folded == ".state" || folded == "node_modules" || strings.HasPrefix(folded, ".env") {
			return false
		}
		for _, character := range []byte(part) {
			if !((character >= 'a' && character <= 'z') || (character >= 'A' && character <= 'Z') ||
				(character >= '0' && character <= '9') || character == '.' || character == '_' || character == '-') {
				return false
			}
		}
	}
	return true
}

func validateBaseline(baseline []baselineFile, capture bool) error {
	if !capture && len(baseline) != 0 || len(baseline) > workspaceFileLimit {
		return errors.New("baseline count mismatch")
	}
	seen := make(map[string]bool, len(baseline))
	total := 0
	for _, file := range baseline {
		folded := strings.ToLower(file.Path)
		if !validWorkspacePath(file.Path) || seen[folded] || (file.Mode != "100644" && file.Mode != "100755") ||
			file.Bytes < 0 || file.Bytes > workspaceFileBytesLimit || len(file.SHA256) != 64 {
			return errors.New("baseline metadata is invalid")
		}
		if _, err := hex.DecodeString(file.SHA256); err != nil {
			return errors.New("baseline digest is invalid")
		}
		seen[folded] = true
		total += file.Bytes
		if total > workspaceBytesLimit {
			return errors.New("baseline byte bound exceeded")
		}
	}
	return nil
}

func captureWorkspaceFiles(baseline []baselineFile) ([]workspaceFile, error) {
	base := make(map[string]baselineFile, len(baseline))
	for _, file := range baseline {
		base[file.Path] = file
	}
	files := make([]workspaceFile, 0, len(baseline))
	seen := make(map[string]bool, len(baseline))
	changed, changedBytes, total := 0, 0, 0
	var walk func(string) error
	walk = func(directory string) error {
		entries, err := os.ReadDir(directory)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			relativeDirectory := strings.TrimPrefix(strings.TrimPrefix(directory, "/workspace"), "/")
			path := filepath.ToSlash(filepath.Join(relativeDirectory, entry.Name()))
			if !validWorkspacePath(path) {
				return errors.New("workspace path is unsupported")
			}
			info, err := os.Lstat(filepath.Join(directory, entry.Name()))
			if err != nil || info.Mode()&os.ModeSymlink != 0 {
				return errors.New("workspace contains a symlink or unreadable entry")
			}
			if info.IsDir() {
				if err := walk(filepath.Join(directory, entry.Name())); err != nil {
					return err
				}
				continue
			}
			if !info.Mode().IsRegular() || info.Size() < 0 || info.Size() > workspaceFileBytesLimit {
				return errors.New("workspace contains an unsupported file or oversized entry")
			}
			stat, ok := info.Sys().(*syscall.Stat_t)
			if !ok || stat.Nlink != 1 {
				return errors.New("workspace contains a hard-linked file")
			}
			mode := info.Mode().Perm()
			gitMode := "100644"
			if mode == 0755 {
				gitMode = "100755"
			} else if mode != 0644 {
				return errors.New("workspace file mode is unsupported")
			}
			folded := strings.ToLower(path)
			if seen[folded] || len(files) >= workspaceFileLimit {
				return errors.New("workspace file count or path collision exceeds bound")
			}
			seen[folded] = true
			content, err := os.ReadFile(filepath.Join(directory, entry.Name()))
			if err != nil || int64(len(content)) != info.Size() {
				return errors.New("workspace file changed during export")
			}
			total += len(content)
			if total > workspaceBytesLimit {
				return errors.New("workspace byte bound exceeded")
			}
			digest := sha256.Sum256(content)
			file := workspaceFile{Path: path, Mode: gitMode, Bytes: len(content), SHA256: hex.EncodeToString(digest[:])}
			before, exists := base[path]
			if !exists || before.Mode != gitMode || before.Bytes != len(content) || before.SHA256 != file.SHA256 {
				changed++
				changedBytes += len(content)
				if len(content) > workspaceEditFileLimit || changed > workspaceEditLimit || changedBytes > workspaceEditBytesLimit {
					return errors.New("workspace edit export exceeds repository revision bounds")
				}
				encoded := base64.StdEncoding.EncodeToString(content)
				file.ContentBase64 = &encoded
			}
			files = append(files, file)
		}
		return nil
	}
	if err := walk("/workspace"); err != nil {
		return nil, err
	}
	if err := validateWorkspacePaths(files); err != nil {
		return nil, err
	}
	for path := range base {
		if !seen[strings.ToLower(path)] {
			changed++
			if changed > workspaceEditLimit {
				return nil, errors.New("workspace delete export exceeds repository revision bounds")
			}
		}
	}
	if changed > workspaceEditLimit {
		return nil, errors.New("workspace edit export exceeds repository revision bounds")
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	return files, nil
}

func validateWorkspacePaths(files []workspaceFile) error {
	fileNames := make(map[string]string, len(files))
	directories := make(map[string]string)
	for _, file := range files {
		folded := strings.ToLower(file.Path)
		if previous, ok := fileNames[folded]; ok && previous != file.Path {
			return errors.New("workspace contains case-colliding files")
		}
		fileNames[folded] = file.Path
	}
	for _, file := range files {
		parts := strings.Split(file.Path, "/")
		for length := 1; length < len(parts); length++ {
			prefix := strings.Join(parts[:length], "/")
			folded := strings.ToLower(prefix)
			if _, exists := fileNames[folded]; exists {
				return errors.New("workspace contains a file-directory collision")
			}
			if prior, exists := directories[folded]; exists && prior != prefix {
				return errors.New("workspace contains case-colliding directories")
			}
			directories[folded] = prefix
		}
		if _, exists := directories[strings.ToLower(file.Path)]; exists {
			return errors.New("workspace contains a file-directory collision")
		}
	}
	return nil
}

func processGroupQuiescent(pgid int) bool {
	deadline := time.Now().Add(500 * time.Millisecond)
	for {
		var status syscall.WaitStatus
		for {
			pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG, nil)
			if pid <= 0 || err != nil {
				break
			}
		}
		err := syscall.Kill(-pgid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func killProcessGroup(pid int) {
	_ = syscall.Kill(-pid, syscall.SIGKILL)
}

func poweroff() {
	_, _, _ = syscall.RawSyscall(syscall.SYS_REBOOT, linuxRebootMagic1, linuxRebootMagic2, linuxPowerOff)
	for {
		time.Sleep(time.Hour)
	}
}

func main() {
	ensureDirectory("/rootfs", 0755)
	for _, path := range []string{"/rootfs/dev", "/rootfs/proc", "/rootfs/sys", "/rootfs/tmp", "/rootfs/workspace", "/rootfs/run", "/dev"} {
		ensureDirectory(path, 0755)
	}
	mount("/dev", "devtmpfs", syscall.MS_NOSUID|syscall.MS_NOEXEC, "mode=0755")
	mount("/rootfs/dev", "devtmpfs", syscall.MS_NOSUID|syscall.MS_NOEXEC, "mode=0755")
	mount("/rootfs/proc", "proc", syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC, "hidepid=2")
	mount("/rootfs/sys", "sysfs", syscall.MS_RDONLY|syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC, "")
	if err := syscall.Mount("tmpfs", "/rootfs/workspace", "tmpfs", syscall.MS_NOSUID|syscall.MS_NODEV, "size=134217728,mode=0700,uid=65532,gid=65532"); err != nil {
		panic(err)
	}
	if err := syscall.Mount("tmpfs", "/rootfs/tmp", "tmpfs", syscall.MS_NOSUID|syscall.MS_NODEV, "size=67108864,mode=0700,uid=65532,gid=65532"); err != nil {
		panic(err)
	}

	inputFile, err := os.OpenFile(inputDevice, os.O_RDONLY, 0)
	if err != nil {
		panic(err)
	}
	defer inputFile.Close()
	resultFile, err := os.OpenFile(resultDevice, os.O_RDWR, 0)
	if err != nil {
		panic(err)
	}
	defer resultFile.Close()
	_ = os.Chmod(inputDevice, 0)
	_ = os.Chmod(resultDevice, 0)
	raw, err := readBlock(inputFile, requestMagic, inputLimit)
	if err != nil {
		panic(err)
	}
	var input envelope
	if err = json.Unmarshal(raw, &input); err != nil || len(input.Snapshot) == 0 {
		panic(errors.New("job envelope is invalid"))
	}
	if err = syscall.Mount("/rootfs", "/rootfs", "", syscall.MS_BIND|syscall.MS_REC, ""); err != nil {
		panic(err)
	}
	if err = syscall.Mount("", "/rootfs", "", syscall.MS_BIND|syscall.MS_REMOUNT|syscall.MS_RDONLY, ""); err != nil {
		panic(err)
	}
	value := execute(resultFile, input)
	value.PoweroffIssued = true
	if err = writeResult(resultFile, value, input.CaptureWorkspaceChanges); err != nil {
		for {
			time.Sleep(time.Hour)
		}
	}
	poweroff()
}
