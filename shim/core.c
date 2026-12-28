/* Starts and ends the core, the app's child process. Bound by app/src/net/child.blood.
 *
 * C, because four things must happen between the fork and the new program, where nothing but system calls is allowed:
 * the socket becomes descriptor 3, every other descriptor closes (the XR lock and the GPU among them), the signals that the
 * app blocks are let through again, and the kernel is asked to kill the child when the app dies, however it dies.
 *
 * Both functions belong to one thread, which must outlive the child: the kernel's "parent died" means that thread. */
#define _GNU_SOURCE
#include <stddef.h>
#include <stdint.h>

int32_t core_start(const uint8_t *command, size_t len, int32_t *fd, int32_t *pid);
int32_t core_end(int32_t pid, int32_t wait_ms);

#ifdef __linux__
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

/* Rendering comes first. */
enum { NICE = 5 };

static void child(char **argv, int sock, pid_t parent) {
  sigset_t none;
  prctl(PR_SET_PDEATHSIG, SIGKILL);
  if (getppid() != parent) _exit(1); /* it died before the line above */
  setpgid(0, 0);                     /* so that core_end reaches what the core started */
  if (sock == 3) fcntl(3, F_SETFD, 0); else dup2(sock, 3);
  int nothing = open("/dev/null", O_RDONLY);
  dup2(nothing, 0);
  dup2(2, 1); /* the app's log */
  if (syscall(SYS_close_range, 4u, ~0u, 0u) != 0) for (int i = 4; i < 65536; i++) close(i);
  signal(SIGPIPE, SIG_DFL);
  sigemptyset(&none);
  sigprocmask(SIG_SETMASK, &none, NULL);
  if (nice(NICE)) { /* a wish */ }
  execve(argv[0], argv, environ);
}

/* Starts a program with one end of a socket pair as descriptor 3. `command` is its absolute path and its arguments,
 * with a NUL between them. 0, or an errno. */
int32_t core_start(const uint8_t *command, size_t len, int32_t *fd, int32_t *pid) {
  char words[PATH_MAX], *argv[8] = {words};
  int pair[2];
  sigset_t all, before;
  volatile int wrong = 0;
  if (len >= sizeof words) return ENAMETOOLONG;
  memcpy(words, command, len);
  words[len] = 0;
  for (size_t i = 0, n = 1; i < len; i++) if (!words[i]) {
    if (n + 1 >= sizeof argv / sizeof *argv) return E2BIG;
    argv[n++] = words + i + 1;
  }
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair)) return errno;
  pid_t parent = getpid();
  /* vfork: a real fork would copy the page tables and make the frame loop fault on every page it writes. The child
   * borrows this stack until it has become the core, so no signal handler may run on it. */
  sigfillset(&all);
  pthread_sigmask(SIG_SETMASK, &all, &before);
  pid_t made = vfork();
  if (made == 0) {
    child(argv, pair[1], parent);
    wrong = errno;
    _exit(127);
  }
  int failed = made < 0 ? errno : wrong;
  pthread_sigmask(SIG_SETMASK, &before, NULL);
  close(pair[1]);
  if (failed) {
    close(pair[0]);
    if (made > 0) waitpid(made, NULL, 0);
    return failed;
  }
  *fd = pair[0];
  *pid = made;
  return 0;
}

/* Waits up to `wait_ms` for the core to leave by itself, then kills it and what it started. Always reaps.
 * Its exit code, or 128 plus the signal that ended it. */
int32_t core_end(int32_t pid, int32_t wait_ms) {
  int status = 0;
  pid_t got = 0;
  for (int waited = 0; (got = waitpid(pid, &status, WNOHANG)) == 0 && waited < wait_ms; waited += 5)
    nanosleep(&(struct timespec){0, 5000000}, NULL);
  kill(-pid, SIGKILL);
  while (got == 0 || (got < 0 && errno == EINTR)) {
    kill(pid, SIGKILL);
    got = waitpid(pid, &status, 0);
  }
  if (got < 0) return -1;
  return WIFSIGNALED(status) ? 128 + WTERMSIG(status) : WEXITSTATUS(status);
}

#else /* The unit tests also build where the app cannot run. */
int32_t core_start(const uint8_t *command, size_t len, int32_t *fd, int32_t *pid) {
  (void)command, (void)len, (void)fd, (void)pid;
  return 38; /* ENOSYS */
}
int32_t core_end(int32_t pid, int32_t wait_ms) { return (void)pid, (void)wait_ms, -1; }
#endif
