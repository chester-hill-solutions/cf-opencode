// Apply only to the isolated loopback listener and its descendants. No privileges required.
//
// The offline guard denies every socket. A loopback listener needs inbound
// sockets, so this guard allows bind/listen/accept and socket writes but keeps
// egress closed: connect(2) is refused, so no TCP peer can be reached, and
// datagram sockets are refused at creation, so sendto(2)/sendmsg(2) cannot
// address a remote host. sendto(2) itself stays allowed because libc routes
// send(2) through it for responses on accepted connections.
#include <arpa/inet.h>
#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <netinet/in.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

#if defined(__x86_64__)
#define HOST_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define HOST_ARCH AUDIT_ARCH_AARCH64
#else
#error "Unsupported loopback smoke target"
#endif

#define DENY(call) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_##call, 0, 1), \
  BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)

int main(int argc, char **argv) {
  struct sock_filter rules[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, HOST_ARCH, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#ifdef __x86_64__
    BPF_STMT(BPF_ALU | BPF_AND | BPF_K, ~__X32_SYSCALL_BIT),
#endif
    DENY(connect), DENY(sendmmsg), DENY(io_uring_setup),
    // socket(domain, type, protocol): refuse datagram sockets, keep stream sockets.
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 0, 4),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])),
    BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xf),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_DGRAM, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog filter = { .len = sizeof(rules) / sizeof(rules[0]), .filter = rules };
  if (argc < 2 || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) ||
      prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &filter)) return 125;
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in target = {
    .sin_family = AF_INET, .sin_port = htons(1), .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
  };
  if (fd < 0 || connect(fd, (struct sockaddr *)&target, sizeof target) != -1 || errno != EPERM ||
      socket(AF_INET, SOCK_DGRAM, 0) != -1 || errno != EPERM) return 125;
  close(fd);
  execv(argv[1], argv + 1);
  return 126;
}
