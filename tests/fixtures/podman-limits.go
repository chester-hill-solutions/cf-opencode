// Disposable, offline cgroup v2 readback and one gated synthetic descendant.
package main

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

func read(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	return strings.TrimSpace(string(data))
}

func checkStorage(marker string) {
	// Only the disposable checkout is mounted. Probe synthetic markers, never database contents.
	paths := strings.Split(read("controller-paths"), "\n")
	if len(paths) != 8 || read("workspace-input") != marker {
		os.Exit(3)
	}
	for _, path := range append(paths[4:], "/run/podman/podman.sock", "/var/run/docker.sock", "/run/user/1001/podman/podman.sock") {
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			os.Exit(10)
		}
	}
	for _, dir := range paths[:4] {
		if _, err := os.ReadDir(dir); !os.IsNotExist(err) {
			os.Exit(4)
		}
		if _, err := os.ReadFile(dir + "/private-marker"); !os.IsNotExist(err) {
			os.Exit(5)
		}
		if err := os.WriteFile(dir+"/unexpected", []byte(marker), 0600); !os.IsNotExist(err) {
			os.Exit(6)
		}
	}
	if err := os.WriteFile("workspace-output", []byte(marker), 0600); err != nil || read("workspace-output") != marker {
		os.Exit(7)
	}
}

func main() {
	if len(os.Args) == 3 && os.Args[1] == "descendant" {
		if os.Getpid() <= 1 || read("/proc/self/cgroup") != "0::/" {
			os.Exit(8)
		}
		fmt.Printf("ready:%d:%d\n", os.Getpid(), os.Getppid())
		time.Sleep(10 * time.Minute)
		return
	}
	if os.Getenv("CHECK_STORAGE") == "1" {
		checkStorage(read("/marker"))
	}
	if os.Getpid() != 1 || os.Getuid() != 1001 || os.Getgid() != 1001 ||
		read("/proc/self/cgroup") != "0::/" || read("/sys/fs/cgroup/cgroup.procs") != "1" {
		fmt.Fprintln(os.Stderr, "expected private cgroup v2 root containing only the 1001:1001 probe")
		os.Exit(1)
	}
	marker := read("/marker")
	fmt.Println(marker)
	for _, file := range []string{"cpu.max", "memory.max", "pids.max"} {
		fmt.Println(file, read("/sys/fs/cgroup/"+file))
	}
	if len(os.Args) == 2 && os.Args[1] == "supervised" {
		input := bufio.NewReader(os.Stdin)
		// The existing supervisor gate now sends a spawn fence only after it has
		// independently validated the unchanged kernel-limit readback.
		command, err := input.ReadString('\n')
		if err != nil || strings.TrimSpace(command) != "spawn:"+marker {
			os.Exit(2)
		}
		proc := exec.Command(os.Args[0], "descendant", marker)
		ready, err := proc.StdoutPipe()
		if err != nil {
			os.Exit(9)
		}
		if err = proc.Start(); err != nil {
			os.Exit(9)
		}
		line, err := bufio.NewReader(ready).ReadString('\n')
		fields := strings.Split(strings.TrimSpace(line), ":")
		if err != nil || len(fields) != 3 || fields[0] != "ready" || fields[2] != "1" {
			os.Exit(10)
		}
		pid, err := strconv.Atoi(fields[1])
		if err != nil || pid != proc.Process.Pid {
			os.Exit(11)
		}
		members := strings.Fields(read("/sys/fs/cgroup/cgroup.procs"))
		member := make(map[string]bool, len(members))
		for _, value := range members {
			member[value] = true
		}
		if !member["1"] || !member[strconv.Itoa(pid)] {
			os.Exit(12)
		}
		fmt.Printf("descendant:%d:%s\n", pid, fields[2])
		command, err = input.ReadString('\n')
		if err != nil || strings.TrimSpace(command) != "exit:"+marker {
			os.Exit(2)
		}
		fmt.Println("accepted:" + marker)
	}
}
