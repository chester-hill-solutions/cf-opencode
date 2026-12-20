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

func main() {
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
