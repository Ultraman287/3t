// Reads a QR code with the headset's own eyes, so that a pairing link need not be typed. See tx.h.
//
// The picture comes from SteamVR's own virtual camera, the v4l2loopback device "SteamVR", which shows what the wearer sees.
// SteamVR draws into it only while somebody reads it, and several may read at once, so nothing is taken from it. The raw sensors
// (/dev/video0 and up) belong to SteamVR's tracking: `eye_open` refuses every device that is not that virtual one.
//
// One thread has the camera, and only between tx_qr_start and tx_qr_stop. It keeps one grey picture, wipes it when it is
// done, and writes nothing anywhere: no picture, no text, not even that a code was seen.
//
// What is in the picture can be made to keep the reader busy for minutes, and nothing in the reader can be told to stop. So it
// runs in a process of its own, this same program started again, which is killed when it takes too long or the scan ends.
#include "tx.h"
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <linux/videodev2.h>

enum { QR_W = 4096, QR_H = 2304, QR_TEXT = 2049, EYE_BUFS = 4, LOOK_MS = 2000, PIXELS_AT = 4096 };

// ---- the reader: zxing-cpp's C interface. Loaded when it is needed, so that the app runs where SteamOS no longer has it.
typedef struct {
  void *lib;
  void *(*view)(const uint8_t *, int, int, int format, int row, int pix); void (*view_free)(void *);
  void *(*opts)(void); void (*opts_free)(void *);
  void (*formats)(void *, const int *, int); int (*format)(const char *);
  void (*harder)(void *, bool), (*symbols)(void *, int);
  void *(*read)(const void *, const void *); int (*size)(const void *); const void *(*at)(const void *, int); void (*codes_free)(void *);
  bool (*valid)(const void *); char *(*text)(const void *); void (*free)(void *);
} zxing;
static zxing zx;

static void zx_load(void) {
  void *l = dlopen("libZXing.so.4", RTLD_NOW | RTLD_LOCAL);
  if (!l) return;
  const struct { void *to; const char *name; } want[] = {
    { &zx.view, "ImageView_new" }, { &zx.view_free, "ImageView_delete" }, { &zx.opts, "ReaderOptions_new" }, { &zx.opts_free, "ReaderOptions_delete" },
    { &zx.formats, "ReaderOptions_setFormats" }, { &zx.format, "BarcodeFormatFromString" }, { &zx.harder, "ReaderOptions_setTryHarder" },
    { &zx.symbols, "ReaderOptions_setMaxNumberOfSymbols" }, { &zx.read, "ReadBarcodes" }, { &zx.size, "Barcodes_size" }, { &zx.at, "Barcodes_at" },
    { &zx.codes_free, "Barcodes_delete" }, { &zx.valid, "Barcode_isValid" }, { &zx.text, "Barcode_text" }, { &zx.free, "free" } };
  for (size_t i = 0; i < sizeof want / sizeof *want; i++) {
    char name[64]; snprintf(name, sizeof name, "ZXing_%s", want[i].name);
    void *f = dlsym(l, name);
    if (!f) { dlclose(l); return; }
    memcpy(want[i].to, &f, sizeof f);
  }
  zx.lib = l;
}

enum { NOTHING, SOME_CODE, PAIRING_CODE };   // how good a find is

// The text of one QR code in a grey picture: one that looks like T3's if there is any, because other codes may be in the room.
// What is in a link is for the app to judge.
static int qr_read(const uint8_t *grey, int w, int h, int stride, char out[QR_TEXT]) {
  enum { LUM = 0x01000000, CODES = 32 };
  int found = NOTHING;
  void *o = zx.opts(), *v = zx.view(grey, w, h, LUM, stride, 1);
  if (o && v) {
    int qr = zx.format("QRCode");
    zx.formats(o, &qr, 1); zx.harder(o, true); zx.symbols(o, CODES);
    void *codes = zx.read(v, o);
    for (int i = 0, n = codes ? zx.size(codes) : 0; i < n && found < PAIRING_CODE; i++) {
      const void *c = zx.at(codes, i);
      char *t = zx.valid(c) ? zx.text(c) : NULL;
      if (!t) continue;
      size_t len = strlen(t);
      int good = strstr(t, "token=") || strstr(t, "token%3D") ? PAIRING_CODE : SOME_CODE;
      if (len > 0 && len < QR_TEXT && good > found) memcpy(out, t, len + 1), found = good;
      explicit_bzero(t, len); zx.free(t);
    }
    if (codes) zx.codes_free(codes);
  }
  if (v) zx.view_free(v);
  if (o) zx.opts_free(o);
  return found;
}

// Twice the size, smoothly. A code across the room is drawn too finely for the reader's grid otherwise.
static void qr_double(const uint8_t *in, int w, int h, int stride, uint8_t *out) {
  for (int y = 0; y < 2 * h; y++) {
    const uint8_t *a = in + (size_t)(y / 2) * stride, *b = in + (size_t)((y + 1) / 2 < h ? (y + 1) / 2 : h - 1) * stride;
    uint8_t *o = out + (size_t)y * 2 * w;
    for (int x = 0; x < w; x++) {
      int r = x + 1 < w ? x + 1 : x;
      o[2 * x] = (a[x] + b[x] + 1) / 2;
      o[2 * x + 1] = (a[x] + a[r] + b[x] + b[r] + 2) / 4;
    }
  }
}

// Looks at the whole picture, then at its middle more closely: that is where a person looks.
// `room` holds w * h bytes.
static bool qr_find(const uint8_t *grey, int w, int h, uint8_t *room, char out[QR_TEXT]) {
  int found = qr_read(grey, w, h, w, out);
  if (found == PAIRING_CODE) return true;
  int cw = w / 2 & ~1, ch = h / 2 & ~1; char near[QR_TEXT];
  qr_double(grey + (size_t)((h - ch) / 2) * w + (w - cw) / 2, cw, ch, w, room);
  int closer = qr_read(room, 2 * cw, 2 * ch, 2 * cw, near);
  if (closer > found) memcpy(out, near, QR_TEXT);
  explicit_bzero(near, sizeof near);
  return found || closer;
}

// ---- the process that reads. The picture lies in memory that both have; a byte asks for a look, a byte is the answer.
typedef struct { int32_t w, h; char text[QR_TEXT]; } sheet;   // the picture follows at PIXELS_AT
typedef struct { pid_t pid; int mem, line; size_t size; sheet *s; } reader;
#define READER "threet-qr-reader"

// Before main, so that nothing of the app begins in there.
__attribute__((constructor)) static void reader_main(int argc, char **argv) {
  if (argc != 1 || strcmp(argv[0], READER)) return;
  prctl(PR_SET_PDEATHSIG, SIGKILL);
  off_t size = lseek(3, 0, SEEK_END); char go;
  sheet *s = size > PIXELS_AT ? mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, 3, 0) : MAP_FAILED;
  uint8_t *room = malloc(size);
  if (s == MAP_FAILED || !room) _exit(1);
  zx_load();
  while (read(4, &go, 1) == 1) {   // it ends with the line, too
    go = !zx.lib ? 'x' : qr_find((uint8_t *)s + PIXELS_AT, s->w, s->h, room, s->text) ? 'y' : 'n';
    if (write(4, &go, 1) != 1) break;
  }
  _exit(0);
}

static void reader_kill(reader *r) {
  if (r->pid > 0) kill(r->pid, SIGKILL), waitpid(r->pid, NULL, 0);
  if (r->line >= 0) close(r->line);
  r->pid = 0; r->line = -1;
}

static void reader_close(reader *r) {
  reader_kill(r);
  if (r->s) explicit_bzero(r->s, r->size), munmap(r->s, r->size);
  if (r->mem >= 0) close(r->mem);
  r->s = NULL; r->mem = -1;
}

static bool reader_open(reader *r, int w, int h) {
  *r = (reader){ .line = -1, .size = PIXELS_AT + (size_t)w * h, .mem = memfd_create("picture", MFD_CLOEXEC) };
  void *m = r->mem >= 0 && !ftruncate(r->mem, r->size) ? mmap(NULL, r->size, PROT_READ | PROT_WRITE, MAP_SHARED, r->mem, 0) : MAP_FAILED;
  if (m == MAP_FAILED) { reader_close(r); return false; }
  r->s = m; r->s->w = w; r->s->h = h;
  return true;
}

static bool reader_start(reader *r) {
  int two[2]; extern char **environ; char *argv[] = { READER, NULL };
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, two)) return false;
  // Above 4, so that neither is overwritten before it is copied.
  int mem = fcntl(r->mem, F_DUPFD_CLOEXEC, 5), far = fcntl(two[1], F_DUPFD_CLOEXEC, 5);
  posix_spawn_file_actions_t fa; posix_spawnattr_t at; sigset_t none, all;
  sigemptyset(&none); sigfillset(&all);
  posix_spawn_file_actions_init(&fa); posix_spawnattr_init(&at);
  for (int i = 0; i < 3; i++) posix_spawn_file_actions_addopen(&fa, i, "/dev/null", O_RDWR, 0);
  posix_spawn_file_actions_adddup2(&fa, mem, 3); posix_spawn_file_actions_adddup2(&fa, far, 4);
  posix_spawn_file_actions_addclosefrom_np(&fa, 5);
  posix_spawnattr_setsigmask(&at, &none); posix_spawnattr_setsigdefault(&at, &all);
  posix_spawnattr_setflags(&at, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
  if (mem < 0 || far < 0 || posix_spawn(&r->pid, "/proc/self/exe", &fa, &at, argv, environ)) r->pid = 0;
  posix_spawn_file_actions_destroy(&fa); posix_spawnattr_destroy(&at);
  if (mem >= 0) close(mem);
  if (far >= 0) close(far);
  close(two[1]); r->line = two[0];
  if (!r->pid) reader_kill(r);
  return r->pid > 0;
}

// One look at the picture in r->s: 'y' its text is in r->s->text, 'n' nothing, 'x' there is no library to read with.
// 'n' too when it took too long or nobody waits any more; the process is gone then, and the next look starts another.
static bool qr_wanted(uint32_t round);
static char reader_look(reader *r, uint32_t round) {
  char c = 'g';
  if (!r->pid && !reader_start(r)) return 'n';
  if (send(r->line, &c, 1, MSG_NOSIGNAL) == 1)
    for (int waited = 0; waited < LOOK_MS && qr_wanted(round); waited += 100) {
      struct pollfd p = { r->line, POLLIN, 0 };
      if (poll(&p, 1, 100) <= 0) continue;
      if (read(r->line, &c, 1) == 1) { r->s->text[QR_TEXT - 1] = 0; return c; }
      break;
    }
  reader_kill(r);
  return 'n';
}

static int qr_brightness(const uint8_t *grey, int w, int h) {
  uint64_t sum = 0, n = 0;
  for (size_t i = 0; i < (size_t)w * h; i += 97) sum += grey[i], n++;
  return n ? (int)(sum / n) : 0;
}

// ---- the source. To see through something else, replace these three functions.
typedef struct { int fd, w, h, stride, n; uint32_t format; void *map[EYE_BUFS]; size_t len[EYE_BUFS]; } eye;

static int eye_ioctl(int fd, unsigned long what, void *arg) { int r; do r = ioctl(fd, what, arg); while (r < 0 && errno == EINTR); return r; }

static void eye_close(eye *e) {
  int type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
  if (e->fd >= 0) eye_ioctl(e->fd, VIDIOC_STREAMOFF, &type);
  for (int i = 0; i < e->n; i++) if (e->map[i] && e->map[i] != MAP_FAILED) munmap(e->map[i], e->len[i]);
  if (e->fd >= 0) close(e->fd);
  e->fd = -1; e->n = 0;
}

#ifdef TX_SIM
// No headset, no camera: the picture is the PGM file that T3_SIM_QR names, read again each time.
static bool eye_open(eye *e) {
  const char *f = getenv("T3_SIM_QR"); char magic[3]; int max;
  *e = (eye){ .fd = -1 };
  FILE *in = f && *f ? fopen(f, "rb") : NULL;
  if (!in) return false;
  bool ok = fscanf(in, "%2s %d %d %d", magic, &e->w, &e->h, &max) == 4 && !strcmp(magic, "P5") && max == 255 && e->w > 0 && e->h > 0 && e->w <= QR_W && e->h <= QR_H;
  fclose(in);
  return ok;
}
static int eye_next(eye *e, uint8_t *grey) {
  usleep(100000);
  FILE *in = fopen(getenv("T3_SIM_QR"), "rb"); int w = 0, h = 0;
  if (!in) return 0;
  bool ok = fscanf(in, "%*s %d %d %*d", &w, &h) == 2 && w == e->w && h == e->h && fgetc(in) != EOF && fread(grey, 1, (size_t)w * h, in) == (size_t)w * h;
  fclose(in);
  return ok;
}
#else
static bool eye_open(eye *e) {
  *e = (eye){ .fd = open("/dev/video99", O_RDWR | O_CLOEXEC | O_NONBLOCK) };
  if (e->fd < 0) return false;
  struct v4l2_capability cap = { 0 };
  struct v4l2_format f = { .type = V4L2_BUF_TYPE_VIDEO_CAPTURE };
  struct v4l2_requestbuffers rb = { .count = EYE_BUFS, .type = V4L2_BUF_TYPE_VIDEO_CAPTURE, .memory = V4L2_MEMORY_MMAP };
  if (eye_ioctl(e->fd, VIDIOC_QUERYCAP, &cap) || strcmp((char *)cap.driver, "v4l2 loopback") || strcmp((char *)cap.card, "SteamVR")) goto no;
  // Its format is SteamVR's choice and is taken as it is.
  if (eye_ioctl(e->fd, VIDIOC_G_FMT, &f)) goto no;
  e->w = f.fmt.pix.width; e->h = f.fmt.pix.height; e->stride = f.fmt.pix.bytesperline; e->format = f.fmt.pix.pixelformat;
  int bpp = e->format == V4L2_PIX_FMT_RGB24 || e->format == V4L2_PIX_FMT_BGR24 ? 3 : e->format == V4L2_PIX_FMT_YUYV ? 2 : 1;
  if (bpp == 1 && e->format != V4L2_PIX_FMT_GREY && e->format != V4L2_PIX_FMT_NV12 && e->format != V4L2_PIX_FMT_YUV420) goto no;
  if (e->w < 64 || e->h < 64 || e->w > QR_W || e->h > QR_H) goto no;
  if (e->stride < e->w * bpp) e->stride = e->w * bpp;
  if (eye_ioctl(e->fd, VIDIOC_REQBUFS, &rb) || rb.count < 1) goto no;
  for (uint32_t i = 0; i < rb.count && i < EYE_BUFS; i++) {
    struct v4l2_buffer b = { .index = i, .type = rb.type, .memory = rb.memory };
    if (eye_ioctl(e->fd, VIDIOC_QUERYBUF, &b)) goto no;
    e->map[i] = mmap(NULL, b.length, PROT_READ, MAP_SHARED, e->fd, b.m.offset); e->len[i] = b.length; e->n = i + 1;
    if (e->map[i] == MAP_FAILED || eye_ioctl(e->fd, VIDIOC_QBUF, &b)) goto no;
  }
  if (eye_ioctl(e->fd, VIDIOC_STREAMON, &rb.type)) goto no;
  return true;
no:
  eye_close(e);
  return false;
}

// 1: `grey` (w * h bytes) has a new picture. 0: none within half a second. -1: the camera is gone.
static int eye_next(eye *e, uint8_t *grey) {
  struct pollfd p = { e->fd, POLLIN, 0 };
  int r = poll(&p, 1, 500);
  if (r <= 0) return r < 0 && errno != EINTR ? -1 : 0;
  struct v4l2_buffer b = { .type = V4L2_BUF_TYPE_VIDEO_CAPTURE, .memory = V4L2_MEMORY_MMAP };
  // Only the newest counts: decoding is slower than the camera.
  int newest = -1;
  for (int i = 0; i < EYE_BUFS && !eye_ioctl(e->fd, VIDIOC_DQBUF, &b); i++) {
    if (newest >= 0) { struct v4l2_buffer old = { .index = newest, .type = b.type, .memory = b.memory }; eye_ioctl(e->fd, VIDIOC_QBUF, &old); }
    newest = b.index;
  }
  if (newest < 0) return errno == EAGAIN ? 0 : -1;
  const uint8_t *in = e->map[newest];
  bool whole = newest < e->n && e->len[newest] >= (size_t)e->stride * e->h;
  int step = e->format == V4L2_PIX_FMT_YUYV ? 2 : 1, red = e->format == V4L2_PIX_FMT_RGB24 ? 0 : 2;
  bool colour = e->format == V4L2_PIX_FMT_RGB24 || e->format == V4L2_PIX_FMT_BGR24;
  for (int y = 0; whole && y < e->h; y++) {
    const uint8_t *s = in + (size_t)y * e->stride; uint8_t *d = grey + (size_t)y * e->w;
    if (colour) for (int x = 0; x < e->w; x++) d[x] = (77 * s[3 * x + red] + 150 * s[3 * x + 1] + 29 * s[3 * x + 2 - red]) >> 8;
    else for (int x = 0; x < e->w; x++) d[x] = s[step * x];
  }
  struct v4l2_buffer back = { .index = newest, .type = b.type, .memory = b.memory };
  eye_ioctl(e->fd, VIDIOC_QBUF, &back);
  return whole;
}
#endif

// ---- the thread. qr_mu guards everything in Q.
static pthread_mutex_t qr_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t qr_cv = PTHREAD_COND_INITIALIZER;
static struct { bool thread, wanted; uint32_t round; int32_t state; char text[QR_TEXT]; } Q;

// Says something about scan number `round`. False when nobody waits for that one any more.
static bool qr_tell(uint32_t round, int32_t state, char *text) {
  pthread_mutex_lock(&qr_mu);
  bool on = Q.wanted && Q.round == round;
  if (on && Q.state != TX_QR_FOUND) {
    Q.state = state;
    if (text) memcpy(Q.text, text, QR_TEXT);
  }
  pthread_mutex_unlock(&qr_mu);
  return on;
}

static bool qr_wanted(uint32_t round) {
  pthread_mutex_lock(&qr_mu);
  bool on = Q.wanted && Q.round == round;
  pthread_mutex_unlock(&qr_mu);
  return on;
}

static void qr_look(uint32_t round) {
  eye e; reader r;
  if (!eye_open(&e)) { qr_tell(round, TX_QR_NO_CAMERA, NULL); return; }
  uint8_t *grey = reader_open(&r, e.w, e.h) ? (uint8_t *)r.s + PIXELS_AT : NULL;
  int32_t state = TX_QR_STARTING; int silent = 0;
  while (grey && qr_tell(round, state, NULL)) {
    int got = eye_next(&e, grey);
    if (got < 0) { qr_tell(round, TX_QR_NO_CAMERA, NULL); break; }
    // Ten times half a second: the camera is there, but SteamVR draws nothing into it.
    if (got == 0) { if (++silent >= 10) state = TX_QR_DARK; continue; }
    silent = 0;
    if (qr_brightness(grey, e.w, e.h) < 4) { state = TX_QR_DARK; continue; }
    state = TX_QR_LOOKING;
    char saw = reader_look(&r, round);
    if (saw == 'x') { qr_tell(round, TX_QR_NO_READER, NULL); break; }
    if (saw == 'y') qr_tell(round, TX_QR_FOUND, r.s->text);
    explicit_bzero(r.s->text, QR_TEXT);
    // Five looks a second are plenty, and leave the processor to the headset.
    usleep(120000);
  }
  eye_close(&e);
  reader_close(&r);
}

static void *qr_main(void *none) {
  (void)none;
  pthread_setname_np(pthread_self(), "tx-qr");
  setpriority(PRIO_PROCESS, syscall(SYS_gettid), 10);
  uint32_t done = 0;
  for (;;) {
    pthread_mutex_lock(&qr_mu);
    while (!Q.wanted || Q.round == done) pthread_cond_wait(&qr_cv, &qr_mu);
    done = Q.round;
    pthread_mutex_unlock(&qr_mu);
    qr_look(done);
  }
  return NULL;
}

void tx_qr_start(void) {
  pthread_mutex_lock(&qr_mu);
  if (!Q.thread) {
    pthread_t t; pthread_attr_t a;
    pthread_attr_init(&a); pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    Q.thread = !pthread_create(&t, &a, qr_main, NULL);
    pthread_attr_destroy(&a);
  }
  explicit_bzero(Q.text, sizeof Q.text);
  Q.wanted = true; Q.round++; Q.state = Q.thread ? TX_QR_STARTING : TX_QR_NO_CAMERA;
  pthread_cond_signal(&qr_cv);
  pthread_mutex_unlock(&qr_mu);
}

void tx_qr_stop(void) {
  pthread_mutex_lock(&qr_mu);
  Q.wanted = false; Q.state = TX_QR_OFF;
  explicit_bzero(Q.text, sizeof Q.text);
  pthread_mutex_unlock(&qr_mu);
}

int32_t tx_qr_state(void) {
  pthread_mutex_lock(&qr_mu);
  int32_t s = Q.state;
  pthread_mutex_unlock(&qr_mu);
  return s;
}

const char *tx_qr_take(void) {
  static char out[QR_TEXT];   // the app thread's
  pthread_mutex_lock(&qr_mu);
  explicit_bzero(out, sizeof out);
  if (Q.state == TX_QR_FOUND) {
    memcpy(out, Q.text, sizeof out);
    explicit_bzero(Q.text, sizeof Q.text);
    Q.state = TX_QR_LOOKING;
  }
  pthread_mutex_unlock(&qr_mu);
  return out;
}
