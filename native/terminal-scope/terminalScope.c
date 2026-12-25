#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
// Reserved for failures before connecting or forking. ManagedProcess checks this before ready.
#define EXIT_BEFORE_CONNECT 72

static int stop_jobs;

#ifdef __APPLE__
#include <libproc.h>
#include <mach/mach.h>
#include <sys/sysctl.h>

static void stop_session_member(pid_t pid, pid_t session) {
  mach_port_t name = MACH_PORT_NULL;
  if (task_name_for_pid(mach_task_self(), pid, &name) != KERN_SUCCESS) return;
  audit_token_t token;
  mach_msg_type_number_t count = TASK_AUDIT_TOKEN_COUNT;
  kern_return_t status = task_info(name, TASK_AUDIT_TOKEN, (task_info_t)&token, &count);
  mach_port_deallocate(mach_task_self(), name);

  // Bind the signal to the observed task and recheck membership after obtaining its identity.
  if (status == KERN_SUCCESS && count == TASK_AUDIT_TOKEN_COUNT && getsid(pid) == session)
    proc_signal_with_audittoken(&token, SIGKILL);
}
#else
#include <sys/syscall.h>

static void stop_session_member(pid_t pid, pid_t session) {
#if defined(SYS_pidfd_open) && defined(SYS_pidfd_send_signal)
  // Bind the signal to a task before rechecking the session. Never fall back to signaling a numeric PID.
  int fd = (int)syscall(SYS_pidfd_open, pid, 0);
  if (fd < 0) return;
  if (getsid(pid) == session) syscall(SYS_pidfd_send_signal, fd, SIGKILL, NULL, 0);
  close(fd);
#else
  (void)pid;
  (void)session;
#endif
}
#endif

static int control = -1;
static const char *scope;

static int event(const char *name, long value, int signal_number) {
  char message[256];
  int length = snprintf(message, sizeof(message),
    "{\"event\":\"%s\",\"scopeId\":\"%s\",\"value\":%ld,\"signal\":%d}\n",
    name, scope, value, signal_number);
  if (length < 0 || (size_t)length >= sizeof(message)) return -1;
  for (int sent = 0; sent < length;) {
    ssize_t count = send(control, message + sent, (size_t)(length - sent), 0);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) return -1;
    sent += (int)count;
  }
  return 0;
}

static int session_members(pid_t session, pid_t root) {
#ifdef __APPLE__
  int query[] = { CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0 };
  size_t size = 0;
  if (sysctl(query, 4, NULL, &size, NULL, 0) < 0) return -1;
  size += 32 * sizeof(struct kinfo_proc);
  struct kinfo_proc *processes = malloc(size);
  if (!processes) return -1;
  if (sysctl(query, 4, processes, &size, NULL, 0) < 0) { free(processes); return -1; }
  int count = 0;
  for (size_t index = 0; index < size / sizeof(*processes); index++) {
    pid_t pid = processes[index].kp_proc.p_pid;
    if (pid <= 0 || pid == session || processes[index].kp_proc.p_stat == SZOMB) continue;
    if (getsid(pid) != session) continue;
    // A successful signal is not evidence of exit. Only a subsequent empty scan can release the scope.
    count++;
    if (stop_jobs && pid != root) stop_session_member(pid, session);
  }
  stop_jobs = 0;
  free(processes);
  return count;
#else
  DIR *directory = opendir("/proc");
  if (!directory) return -1;
  int count = 0;
  struct dirent *entry;
  for (;;) {
    errno = 0;
    entry = readdir(directory);
    if (!entry) {
      if (errno) count = -1;
      break;
    }
    char *end;
    long pid = strtol(entry->d_name, &end, 10);
    if (!pid || *end || pid == session) continue;
    char filename[64], line[4096];
    snprintf(filename, sizeof(filename), "/proc/%ld/stat", pid);
    FILE *file = fopen(filename, "r");
    if (!file) {
      if (errno == ENOENT || errno == ESRCH) continue;
      // hidepid=1 can deny stat for an unrelated PID. Never assume an unknown session is empty.
      if (errno == EACCES || errno == EPERM) {
        pid_t sid = getsid((pid_t)pid);
        if ((sid >= 0 && sid != session) || (sid == -1 && errno == ESRCH)) continue;
      }
      count = -1;
      break;
    }
    // Task names may contain newlines and right parentheses.
    size_t length = fread(line, 1, sizeof(line) - 1, file);
    int complete = feof(file) && !ferror(file);
    fclose(file);
    if (!complete) { count = -1; break; }
    line[length] = 0;
    char *fields = strrchr(line, ')');
    char state;
    long parent, group, sid;
    if (!fields || sscanf(fields + 1, " %c %ld %ld %ld", &state, &parent, &group, &sid) != 4) {
      count = -1;
      break;
    }
    if (sid == session && state != 'Z') {
      count++;
      if (stop_jobs && pid != root) stop_session_member((pid_t)pid, session);
    }
  }
  closedir(directory);
  stop_jobs = 0;
  return count;
#endif
}

static long elapsed_ms(const struct timespec *start) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (now.tv_sec - start->tv_sec) * 1000 + (now.tv_nsec - start->tv_nsec) / 1000000;
}

int main(int argc, char **argv) {
  if (argc < 6) return 64;
  int port = atoi(argv[1]);
  scope = argv[2];
  int is_pty = strcmp(argv[3], "pty") == 0;
  if (port < 1 || port > 65535 || strlen(scope) != 36 || strcmp(argv[4], "--")) return 64;
  for (const char *p = scope; *p; p++) if (!((*p >= '0' && *p <= '9') || (*p >= 'a' && *p <= 'f') || *p == '-')) return 64;
  signal(SIGPIPE, SIG_IGN);
  signal(SIGHUP, SIG_IGN);
  signal(SIGINT, SIG_IGN);
  signal(SIGQUIT, SIG_IGN);
  signal(SIGTTOU, SIG_IGN);
  control = socket(AF_INET, SOCK_STREAM, 0);
  if (control < 0 || fcntl(control, F_SETFD, FD_CLOEXEC) < 0) return EXIT_BEFORE_CONNECT;
  struct sockaddr_in address = {0};
  address.sin_family = AF_INET;
  address.sin_port = htons((unsigned short)port);
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (connect(control, (struct sockaddr *)&address, sizeof(address)) < 0) return EXIT_BEFORE_CONNECT;
  if (getsid(0) != getpid() && setsid() < 0) { event("no_child", errno, 0); return 71; }
  int gate[2], report[2];
  if (pipe(gate) < 0 || pipe(report) < 0 || fcntl(report[1], F_SETFD, FD_CLOEXEC) < 0) { event("no_child", errno, 0); return 71; }
  pid_t root = fork();
  if (root < 0) { event("no_child", errno, 0); return 71; }
  if (root == 0) {
    close(report[0]);
    close(gate[1]);
    close(control);
    if (setpgid(0, 0) < 0) _exit(125);
    char start = 0;
    ssize_t count;
    do { count = read(gate[0], &start, 1); } while (count < 0 && errno == EINTR);
    close(gate[0]);
    if (count != 1 || start != 'S') _exit(125);
    signal(SIGPIPE, SIG_DFL);
    signal(SIGHUP, SIG_DFL);
    signal(SIGINT, SIG_DFL);
    signal(SIGQUIT, SIG_DFL);
    signal(SIGTTOU, SIG_DFL);
    execv(argv[5], &argv[5]);
    int failure = errno;
    while (write(report[1], &failure, sizeof(failure)) < 0 && errno == EINTR) {}
    _exit(127);
  }
  close(gate[0]);
  close(report[1]);
  if (setpgid(root, root) < 0 && errno != EACCES) { close(gate[1]); gate[1] = -1; event("error", errno, 0); }
  if (is_pty && tcsetpgrp(STDIN_FILENO, root) < 0) { close(gate[1]); gate[1] = -1; event("error", errno, 0); }
  int disconnected = event("ready", root, 0) < 0;
  int started = 0, exited = 0, forced = 0;
  struct timespec disconnect_at = {0};
  for (;;) {
    struct pollfd descriptors[] = {
      { .fd = control, .events = POLLIN },
      { .fd = started ? report[0] : -1, .events = POLLIN }
    };
    int polled = disconnected ? 0 : poll(descriptors, 2, 20);
    if (polled > 0 && descriptors[0].revents) {
      char command;
      ssize_t count = recv(control, &command, 1, 0);
      if (count == 1 && command == 'F') {
        stop_jobs = 1;
        command = 'K';
      }
      if (count <= 0) disconnected = 1;
      else if (command == 'S' && !started && gate[1] >= 0) {
        started = 1;
        if (write(gate[1], "S", 1) != 1) disconnected = 1;
        close(gate[1]); gate[1] = -1;
      } else if (command == 'T' || command == 'K') {
        if (gate[1] >= 0) { close(gate[1]); gate[1] = -1; }
        kill(-root, command == 'K' ? SIGKILL : is_pty ? SIGHUP : SIGTERM);
      }
    } else if (polled < 0 && errno != EINTR) disconnected = 1;
    if (disconnected && disconnect_at.tv_sec == 0) {
      clock_gettime(CLOCK_MONOTONIC, &disconnect_at);
      if (gate[1] >= 0) { close(gate[1]); gate[1] = -1; }
      kill(-root, is_pty ? SIGHUP : SIGTERM);
    }
    if (disconnected && !forced && elapsed_ms(&disconnect_at) >= 3000) {
      kill(-root, SIGKILL);
      forced = 1;
    }
    // Keep stop and disconnect handling live while execv is pending.
    if (descriptors[1].revents) {
      int failure = 0;
      ssize_t bytes;
      do { bytes = read(report[0], &failure, sizeof(failure)); } while (bytes < 0 && errno == EINTR);
      close(report[0]);
      report[0] = -1;
      if (bytes != 0) event("error", bytes == (ssize_t)sizeof(failure) ? failure : EIO, 0);
      else if (event("running", root, 0) < 0) disconnected = 1;
    }
    siginfo_t status = {0};
    if ((disconnected || !started || report[0] < 0) && !exited && waitid(P_PID, (id_t)root, &status, WEXITED | WNOHANG | WNOWAIT) == 0 && status.si_pid == root) {
      exited = 1;
      if (event("exit", status.si_code == CLD_EXITED ? status.si_status : -1,
          status.si_code == CLD_EXITED ? 0 : status.si_status) < 0) disconnected = 1;
    }
    if (exited && session_members(getpid(), root) == 0) {
      event("empty", 0, 0);
      waitpid(root, NULL, 0);
      // A stop request can race the final events. Closing with unread data resets TCP and can discard "empty".
      if (shutdown(control, SHUT_WR) == 0) {
        struct timespec start;
        clock_gettime(CLOCK_MONOTONIC, &start);
        struct pollfd peer = { .fd = control, .events = POLLIN };
        char pending[64];
        long remaining;
        while ((remaining = 1000 - elapsed_ms(&start)) > 0 && poll(&peer, 1, (int)remaining) > 0) {
          if (recv(control, pending, sizeof(pending), MSG_DONTWAIT) <= 0) break;
        }
      }
      close(control);
      return 0;
    }
    if (disconnected) {
      if (disconnect_at.tv_sec == 0) continue;
      if (elapsed_ms(&disconnect_at) >= 5000) return 75;
      struct timespec delay = { .tv_nsec = 20000000 };
      nanosleep(&delay, NULL);
    }
  }
}
