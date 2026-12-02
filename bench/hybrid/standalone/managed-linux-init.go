//go:build linux && arm64

package main

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"time"
	"unsafe"
)

const (
	magic1   = 0xfee1dead
	magic2   = 0x28121969
	poweroff = 0x4321fedc
	uid      = 65532
)

func fail(message string) {
	fmt.Printf("MANAGED_QEMU_ERROR:%s\n", message)
	_, _, _ = syscall.RawSyscall(syscall.SYS_REBOOT, magic1, magic2, poweroff)
	for {
		time.Sleep(time.Hour)
	}
}

func mount(source, target, filesystem string, flags uintptr, data string) {
	if err := syscall.Mount(source, target, filesystem, flags, data); err != nil {
		fail("mount-" + target)
	}
}

func enableLoopback() {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM, 0)
	if err != nil {
		fail("loopback-socket")
	}
	defer syscall.Close(fd)
	var request [40]byte
	copy(request[:16], []byte("lo"))
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), uintptr(0x8913), uintptr(unsafe.Pointer(&request[0])))
	if errno != 0 {
		fail("loopback-get-flags")
	}
	flags := *(*int16)(unsafe.Pointer(&request[16])) | 1
	*(*int16)(unsafe.Pointer(&request[16])) = flags
	_, _, errno = syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), uintptr(0x8914), uintptr(unsafe.Pointer(&request[0])))
	if errno != 0 {
		fail("loopback-set-flags")
	}
}

func main() {
	for _, path := range []string{"/dev", "/rootfs/dev", "/rootfs/proc", "/rootfs/sys", "/rootfs/tmp"} {
		if err := os.MkdirAll(path, 0755); err != nil {
			fail("mkdir")
		}
	}
	mount("devtmpfs", "/dev", "devtmpfs", syscall.MS_NOSUID|syscall.MS_NOEXEC, "mode=0755")
	mount("devtmpfs", "/rootfs/dev", "devtmpfs", syscall.MS_NOSUID|syscall.MS_NOEXEC, "mode=0755")
	mount("proc", "/rootfs/proc", "proc", syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC, "hidepid=2")
	mount("sysfs", "/rootfs/sys", "sysfs", syscall.MS_RDONLY|syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC, "")
	mount("tmpfs", "/rootfs/tmp", "tmpfs", syscall.MS_NOSUID|syscall.MS_NODEV, "size=67108864,mode=0700,uid=65532,gid=65532")
	mount("/rootfs", "/rootfs", "", syscall.MS_BIND|syscall.MS_REC, "")
	mount("", "/rootfs", "", syscall.MS_BIND|syscall.MS_REMOUNT|syscall.MS_RDONLY, "")
	if err := syscall.Chroot("/rootfs"); err != nil {
		fail("chroot")
	}
	if err := os.Chdir("/"); err != nil {
		fail("chdir")
	}
	enableLoopback()
	command := exec.Command("/usr/local/bin/bun", "--no-env-file", "--no-install", "/package/managed-linux-smoke.mjs")
	command.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "TMPDIR=/tmp", "LANG=C", "BUN_INSTALL_AUTO=disable", "BUN_RUNTIME_TRANSPILER_CACHE_PATH=0"}
	command.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uid, Gid: uid, Groups: []uint32{}}}
	var stdout, stderr bytes.Buffer
	command.Stdout, command.Stderr = &stdout, &stderr
	err := command.Run()
	if stdout.Len() > 16384 {
		fail("smoke-output-bound")
	}
	fmt.Printf("MANAGED_QEMU_RESULT:%s\n", bytes.TrimSpace(stdout.Bytes()))
	if err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			fmt.Printf("MANAGED_QEMU_EXIT:%d\n", exit.ExitCode())
		} else {
			fmt.Println("MANAGED_QEMU_EXIT:-1")
		}
	} else {
		fmt.Println("MANAGED_QEMU_EXIT:0")
	}
	_ = stderr
	_, _, _ = syscall.RawSyscall(syscall.SYS_REBOOT, magic1, magic2, poweroff)
	for {
		time.Sleep(time.Hour)
	}
}
