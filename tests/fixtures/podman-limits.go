// Disposable, offline cgroup v2 readback. No child process or load generator.
package main

import (
	"fmt"
	"os"
	"strings"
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
	if len(paths) != 4 || read("workspace-input") != marker {
		os.Exit(3)
	}
	for _, dir := range paths {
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
		var command string
		if _, err := fmt.Scanln(&command); err != nil || command != "exit:"+marker {
			os.Exit(2)
		}
		fmt.Println("accepted:" + marker)
	}
}
