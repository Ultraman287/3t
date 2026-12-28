// image.c: pictures from files, for the drawing lists. Pictures come from agents and from people, so they are hostile until decoded.
//
// The system's own decoder (glycin-thumbnailer: PNG, JPEG, WebP, GIF, AVIF, HEIF, JPEG XL, SVG and more) runs once for each picture in a
// sandbox that holds /usr, the one file and nothing else: no network, no home, limits on memory and time. What comes back is a PNG no
// larger than asked for, and that is all this process reads.
// App thread: tx_image_*. Worker thread: one decoder at a time.
//
// Environment, for tests: T3_IMAGE_DECODER, a program called with FILE and SIZE in place of the sandbox; it writes a PNG to its output.
#define _GNU_SOURCE
#include "raster.h"
#include <cairo.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { IMAGES = 24, MAX_SIDE = 2048, LIMIT_MS = 15000 };
#define MAX_FILE (32 << 20)
#define MAX_PNG (24u << 20)

enum { S_FREE, S_WAIT, S_BUSY, S_READY, S_FAILED };
typedef struct { int32_t state, id, max_w, max_h, drop; char *path; cairo_surface_t *s; } Image;  // drop: freed while being decoded

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_work = PTHREAD_COND_INITIALIZER;
static Image g_image[IMAGES];
static int32_t g_seq;  // the oldest picture is decoded first
static int g_run;
static pthread_t g_thread;

static int64_t now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}

// The picture was freed meanwhile, or the app ends: others wait for the decoder.
static int unwanted(const Image *m) {
  pthread_mutex_lock(&g_mu);
  int stop = !g_run || m->drop;
  pthread_mutex_unlock(&g_mu);
  return stop;
}

static pid_t start_decoder(const char *path, int size, int out) {
  char px[16];
  snprintf(px, sizeof px, "%d", size);
  const char *own = getenv("T3_IMAGE_DECODER"), *a[60];
  int n = 0;
#define ADD(...) do { const char *x[] = { __VA_ARGS__ }; for (size_t i = 0; i < sizeof x / sizeof *x; i++) a[n++] = x[i]; } while (0)
  if (own && *own) ADD(own, path, px);
  else {
    ADD("/usr/bin/prlimit", "--core=1:1", "--as=2147483648", "--cpu=10", "/usr/bin/choom", "-n", "500", "--", "/usr/bin/nice", "-n", "10",
        "/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--setenv", "HOME", "/tmp", "--setenv", "PATH", "/usr/bin",
        "--ro-bind", "/usr", "/usr", "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache", "--ro-bind-try", "/etc/fonts", "/etc/fonts",
        "--proc", "/proc", "--dev", "/dev", "--size", "67108864", "--tmpfs", "/tmp", "--ro-bind", path, "/in");
    static const char *const top[][3] = { { "/lib", "usr/lib", "/lib" }, { "/lib64", "usr/lib64", "/lib64" }, { "/bin", "usr/bin", "/bin" } };
    for (int i = 0; i < 3; i++) {
      struct stat st;
      if (lstat(top[i][0], &st)) continue;
      if (S_ISLNK(st.st_mode)) ADD("--symlink", top[i][1], top[i][2]);
      else ADD("--ro-bind", top[i][0], top[i][0]);
    }
    ADD("/usr/bin/sh", "-c", "glycin-thumbnailer -i file:///in -o /tmp/o -s \"$1\" && cat /tmp/o", "sh", px);
  }
  a[n] = NULL;
#undef ADD
  posix_spawn_file_actions_t fa;
  posix_spawnattr_t at;
  sigset_t none, all;
  pid_t pid = -1;
  sigemptyset(&none), sigfillset(&all);
  posix_spawn_file_actions_init(&fa), posix_spawnattr_init(&at);
  posix_spawn_file_actions_adddup2(&fa, out, 1);
  posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0), posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0);
  posix_spawn_file_actions_addclosefrom_np(&fa, 3);
  posix_spawnattr_setsigmask(&at, &none), posix_spawnattr_setsigdefault(&at, &all);
  posix_spawnattr_setflags(&at, POSIX_SPAWN_SETSID | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
  extern char **environ;
  int r = posix_spawn(&pid, a[0], &fa, &at, (char *const *)a, environ);
  posix_spawn_file_actions_destroy(&fa), posix_spawnattr_destroy(&at);
  return r ? -1 : pid;
}

typedef struct { const uint8_t *p; size_t n; } Png;
static cairo_status_t png_read(void *ctx, unsigned char *out, unsigned n) {
  Png *s = ctx;
  if (n > s->n) return CAIRO_STATUS_READ_ERROR;
  memcpy(out, s->p, n), s->p += n, s->n -= n;
  return CAIRO_STATUS_SUCCESS;
}

static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]; }

// The PNG as a picture that fits max_w x max_h, never larger than it is.
static cairo_surface_t *fitted(const uint8_t *png, size_t n, int32_t max_w, int32_t max_h, uint32_t side) {
  // The size is checked before anything is allocated for it.
  if (n < 33 || memcmp(png + 12, "IHDR", 4) || !be32(png + 16) || !be32(png + 20) || be32(png + 16) > side || be32(png + 20) > side) return NULL;
  Png src = { png, n };
  cairo_surface_t *s = cairo_image_surface_create_from_png_stream(png_read, &src);
  if (cairo_surface_status(s)) { cairo_surface_destroy(s); return NULL; }
  double w = cairo_image_surface_get_width(s), h = cairo_image_surface_get_height(s), k = max_w / w < max_h / h ? max_w / w : max_h / h;
  if (k >= 1) return s;
  int tw = (int)(w * k + 0.5) > 1 ? (int)(w * k + 0.5) : 1, th = (int)(h * k + 0.5) > 1 ? (int)(h * k + 0.5) : 1;
  cairo_surface_t *t = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, tw, th);
  cairo_t *cr = cairo_create(t);
  cairo_scale(cr, tw / w, th / h);
  cairo_set_source_surface(cr, s, 0, 0);
  cairo_pattern_set_filter(cairo_get_source(cr), CAIRO_FILTER_GOOD);
  cairo_pattern_set_extend(cairo_get_source(cr), CAIRO_EXTEND_PAD);
  cairo_paint(cr);
  int bad = cairo_status(cr) != CAIRO_STATUS_SUCCESS;
  cairo_destroy(cr), cairo_surface_destroy(s);
  if (bad) { cairo_surface_destroy(t); return NULL; }
  cairo_surface_flush(t);
  return t;
}

static cairo_surface_t *decode(const Image *m) {
  const char *path = m->path;
  const int32_t max_w = m->max_w, max_h = m->max_h;
  struct stat st;
  int fd[2];
  if (stat(path, &st) || !S_ISREG(st.st_mode) || st.st_size <= 0 || st.st_size > MAX_FILE || pipe2(fd, O_CLOEXEC)) return NULL;
  int side = max_w > max_h ? max_w : max_h;
  pid_t pid = start_decoder(path, side, fd[1]);
  close(fd[1]);
  uint8_t *png = NULL;
  size_t n = 0, cap = 0;
  int ok = pid > 0;
  for (int64_t end = now_ms() + LIMIT_MS; ok;) {
    struct pollfd f = { fd[0], POLLIN, 0 };
    if (now_ms() > end || unwanted(m)) { ok = 0; break; }
    if (poll(&f, 1, 50) <= 0) continue;
    if (n == cap) {
      uint8_t *p = cap < MAX_PNG ? realloc(png, cap = cap ? cap * 2 : 1u << 18) : NULL;
      if (!p) { ok = 0; break; }
      png = p;
    }
    ssize_t got = read(fd[0], png + n, cap - n);
    if (got < 0 && errno == EINTR) continue;
    if (got <= 0) { ok = got == 0; break; }
    n += (size_t)got;
  }
  close(fd[0]);
  if (pid > 0) {
    int status = 0;
    if (!ok) kill(-pid, SIGKILL);
    // It has closed its output, so it ends at once, or something is wrong with it.
    for (int i = 0; waitpid(pid, &status, WNOHANG) == 0; i++) { if (i == 100) kill(-pid, SIGKILL); usleep(2000); }
    ok = ok && WIFEXITED(status) && WEXITSTATUS(status) == 0;
  }
  cairo_surface_t *s = ok ? fitted(png, n, max_w, max_h, (uint32_t)side) : NULL;
  free(png);
  return s;
}

static void clear(Image *m) {
  free(m->path);
  if (m->s) cairo_surface_destroy(m->s);
  *m = (Image){ 0 };
}

static void *worker(void *arg) {
  (void)arg;
  pthread_setname_np(pthread_self(), "tx-image");
  sigset_t all;
  sigfillset(&all);
  pthread_sigmask(SIG_BLOCK, &all, NULL);
  setpriority(PRIO_PROCESS, (id_t)syscall(SYS_gettid), 10);
  pthread_mutex_lock(&g_mu);
  while (g_run) {
    Image *m = NULL;
    for (int i = 0; i < IMAGES; i++) if (g_image[i].state == S_WAIT && (!m || g_image[i].id < m->id)) m = &g_image[i];
    if (!m) { pthread_cond_wait(&g_work, &g_mu); continue; }
    m->state = S_BUSY;
    pthread_mutex_unlock(&g_mu);
    cairo_surface_t *s = decode(m);
    pthread_mutex_lock(&g_mu);
    m->s = s, m->state = s ? S_READY : S_FAILED;
    if (m->drop) clear(m);
  }
  pthread_mutex_unlock(&g_mu);
  return NULL;
}

static Image *find(int32_t id) {
  for (int i = 0; id > 0 && i < IMAGES; i++) if (g_image[i].state && g_image[i].id == id && !g_image[i].drop) return &g_image[i];
  return NULL;
}

int32_t tx_image_load(const char *path, int32_t max_w, int32_t max_h) {
  if (!path || *path != '/' || max_w < 1 || max_h < 1 || max_w > MAX_SIDE || max_h > MAX_SIDE) return -1;
  int32_t id = -1;
  pthread_mutex_lock(&g_mu);
  if (!g_run) g_run = 1, g_run = !pthread_create(&g_thread, NULL, worker, NULL);  // it waits for g_mu
  for (int i = 0; g_run && i < IMAGES && id < 0; i++) {
    if (g_image[i].state) continue;
    g_image[i] = (Image){ .state = S_WAIT, .max_w = max_w, .max_h = max_h, .path = strdup(path) };
    if (!g_image[i].path) { g_image[i].state = S_FREE; break; }
    id = g_image[i].id = ++g_seq;
    pthread_cond_signal(&g_work);
  }
  pthread_mutex_unlock(&g_mu);
  return id;
}

int32_t tx_image_get(int32_t image, int32_t *w, int32_t *h) {
  pthread_mutex_lock(&g_mu);
  Image *m = find(image);
  int32_t r = !m || m->state == S_FAILED ? -1 : m->state == S_READY;
  *w = r == 1 ? cairo_image_surface_get_width(m->s) : 0, *h = r == 1 ? cairo_image_surface_get_height(m->s) : 0;
  pthread_mutex_unlock(&g_mu);
  return r;
}

void tx_image_free(int32_t image) {
  pthread_mutex_lock(&g_mu);
  Image *m = find(image);
  if (m) { if (m->state == S_BUSY) m->drop = 1; else clear(m); }
  pthread_mutex_unlock(&g_mu);
}

cairo_surface_t *image_ref(int32_t image) {
  pthread_mutex_lock(&g_mu);
  Image *m = find(image);
  cairo_surface_t *s = m && m->state == S_READY ? cairo_surface_reference(m->s) : NULL;
  pthread_mutex_unlock(&g_mu);
  return s;
}

void tx_image_shutdown(void) {
  pthread_mutex_lock(&g_mu);
  int was = g_run;
  g_run = 0;
  pthread_cond_signal(&g_work);
  pthread_mutex_unlock(&g_mu);
  if (was) pthread_join(g_thread, NULL);
  for (int i = 0; i < IMAGES; i++) clear(&g_image[i]);
}
