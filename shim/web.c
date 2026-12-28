// web.c: untrusted web pages in panels. Owns one chrome-headless-shell inside bubblewrap and one worker thread.
//
// App thread:    tx_web_* only push into and read from lock-free rings and atomics. The one syscall is an eventfd write.
// Worker thread: starts and stops the browser, speaks CDP over two sockets, paces frames, decodes them into tx_pixels_begin.
//
// What holds a page in (docs/PAGES.md, "Security rules"):
//   - It is given bytes, never an address or a token. The browser's arguments and environment hold nothing of T3's.
//   - The public internet and nothing else. The browser sits in an empty network namespace whose only way out is one listening
//     socket, held by a small process of ours (core/src/proxy.ts) that looks names up itself and refuses every address that is
//     not public. No proxy, no network. No DNS, QUIC or WebRTC: there is nothing to send them through.
//   - A page of T3's is an opaque origin (`sandbox`), and it stays: a navigation of the page itself is refused at CDP Fetch.
//   - A site (tx_web_site) is a website the wearer chose to open. It may go from page to page, over http and https only, and is
//     otherwise held in the same way. It gets a browser of its own, which ends with it, so no page and no other site meets its cookies.
//   - Chrome's own sandbox stays on, inside a bubblewrap that shows /usr, fonts, the browser and an empty /tmp in memory.
//     The profile lives in that /tmp, so it is gone when the browser is, also after kill -9 of the app.
//   - The browser cannot outlive us: bwrap dies with this thread, and takes its process namespace along. What a kill during
//     its start leaves behind is ended by the next start.
//   - The kernel holds it to 1.5 GB, 512 threads (a systemd scope) and two cores (affinity), and it leaves no core files.
//   - What comes back is parsed as hostile: sizes are capped, ids are checked, a link needs a click just before it.
//   - Its control channel is a pair of sockets: unlike a pipe, no other process can open it through /proc.
// Pacing: Chrome draws only when asked (HeadlessExperimental.beginFrame). A page whose picture stopped changing is only
// asked whether it has something new, which draws nothing. A hidden page's processes are frozen.
//
// Environment, for tests: T3_WEB_PROXY (folder with node and proxy.mjs, else core/ beside the program), T3_WEB_DIR (see tools/web.sh), T3_WEB_CORES (hex mask), T3_WEB_IDLE_S, T3_WEB_LOG=1, or 2 with every message (stderr).
// Room for MCP apps: their host protocol is JSON messages between page and app. Add Runtime.addBinding to page_live(), an
// event kind for what the page says, and a tx_web_message() command that calls Runtime.evaluate. Nothing else changes.
#define _GNU_SOURCE
#include "raster.h"
#include <cairo.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <arpa/inet.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <linux/nsfs.h>
#include <netinet/in.h>

__asm__(".pushsection .rodata\n.global web_sh\nweb_sh:\n.incbin \"../tools/web.sh\"\n.byte 0\n.popsection\n");
extern const char web_sh[];

enum { SLOTS = 16, MAX_OPEN = 1, RING = 256, EVENTS = 16, DOCS = 4, MAX_LINK = 8192 };
#define MAX_PAGE (32 << 20)      // T3 allows 25 MiB
#define MAX_MESSAGE (48u << 20)  // from the browser

// Times in ms.
enum { FRAME = 100, FRAME_INPUT = 33, INPUT_FOR = 500, POLL_SLOW = 250, SLOW_AFTER = 3000, HANG = 12000, LOAD_LIMIT = 15000, START_LIMIT = 25000,
       PRESS_FOR = 1000, PAUSE_AFTER = 1000, STEADY = 60000, STRIKES = 3,
       STOP_LOADING = 6000,               // a page still blank after this long waits for something from the network that does not come
       FIRST = 3000, STUCK_TAB = 700 };  // for the first picture of an empty tab; for a used tab to take the next page

// What T3's own viewer sends, without its popups and downloads: nothing here could show them. No limit on where files come from.
static const char CSP[] = "sandbox allow-scripts allow-forms";
static const char DENY[] =
    "camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), serial=(), hid=(), midi=(), "
    "clipboard-read=(), clipboard-write=(), screen-wake-lock=(), idle-detection=(), local-fonts=()";

// ---------------------------------------------------------------- shared between the two threads

typedef struct { int32_t id, len; uint8_t *bytes; char *path, *url; int view; } Doc;  // path: still to be read, by the worker. url: a site. view: see VIEW
typedef struct { int32_t panel, w, h, max_h; float scale; Doc *doc; char *theme; } Open;
enum { C_OPEN, C_CLOSE, C_VISIBLE, C_POINTER, C_SCROLL, C_INSTALL, C_BACK, C_ZOOM, C_TYPE, C_KEY, C_SHOW, C_SAVE };
typedef struct { int32_t op, slot; float x, y, a, b; Open *open; char *text; int32_t tall; } Cmd;  // tall: y counts as the picture's rows do, see "tall pages"

static struct {  // one per slot. The app takes a slot, the worker gives it back.
  atomic_int taken, closed, state, height, errors, frames, back, field, busy;  // closed: set by the app at once, before the worker hears of it
  _Atomic int64_t range;  // a tall page: first row << 32 | how far the window can move down from it. 0: scrolls go to the browser
  atomic_int pos, more, inner, jump, jumps;  // pos: the window, set by the app. more: 0, or the page goes on beyond its
                                             // picture: 1, 3 the window moves down, -1 up. inner: a list under the pointer can move up (1), down (2). jump: where the page wants the window; jumps counts them
  atomic_uint ev_w, ev_r;
  struct { int32_t kind; char *text; } ev[EVENTS];
} g_slot[SLOTS];
static Cmd g_ring[RING];
static atomic_uint g_w, g_r;
static _Atomic(Doc *) g_docs[DOCS];
static atomic_int g_doc_seq = 1, g_stop, g_inst_state, g_inst_percent, g_inst_mb;
static int g_wake = -1;

// App thread only.
static pthread_t g_thread;
static int g_up;
static struct { int32_t open, panel, pushed, jumps; float at, v, x, y; } g_app[SLOTS];  // at, v: the window and its speed per frame; x, y: the pointer
static char *g_text;
static int g_held[SLOTS];

// ---------------------------------------------------------------- small things

typedef struct { char *p; size_t n, cap; } Buf;

static int64_t now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}

static int buf_room(Buf *b, size_t more) {
  if (b->n + more + 1 <= b->cap) return 1;
  size_t c = b->cap ? b->cap : 4096;
  while (c < b->n + more + 1) c *= 2;
  char *p = realloc(b->p, c);
  if (!p) return 0;
  b->p = p, b->cap = c;
  return 1;
}

static void buf_add(Buf *b, const char *s, size_t n) { if (buf_room(b, n)) memcpy(b->p + b->n, s, n), b->n += n, b->p[b->n] = 0; }

__attribute__((format(printf, 2, 3))) static void buf_f(Buf *b, const char *fmt, ...) {
  va_list a, c;
  va_start(a, fmt), va_copy(c, a);
  int n = vsnprintf(NULL, 0, fmt, a);
  if (buf_room(b, n)) vsnprintf(b->p + b->n, n + 1, fmt, c), b->n += n;
  va_end(a), va_end(c);
}

static void buf_free(Buf *b) { free(b->p); *b = (Buf){ 0 }; }

static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static void buf_b64(Buf *b, const uint8_t *s, size_t n) {
  if (!buf_room(b, (n + 2) / 3 * 4)) return;
  char *o = b->p + b->n;
  for (size_t i = 0; i < n; i += 3, o += 4) {
    uint32_t v = s[i] << 16 | (i + 1 < n ? s[i + 1] << 8 : 0) | (i + 2 < n ? s[i + 2] : 0);
    o[0] = B64[v >> 18], o[1] = B64[v >> 12 & 63], o[2] = i + 1 < n ? B64[v >> 6 & 63] : '=', o[3] = i + 2 < n ? B64[v & 63] : '=';
  }
  b->n = o - b->p, *o = 0;
}

static long b64_decode(const char *s, size_t n, uint8_t *out) {
  static uint8_t t[256];
  if (!t['B']) { memset(t, 64, sizeof t); for (int i = 0; i < 64; i++) t[(uint8_t)B64[i]] = (uint8_t)i; }
  uint8_t *o = out;
  while (n && s[n - 1] == '=') n--;
  for (; n >= 4; s += 4, n -= 4) {
    uint32_t a = t[(uint8_t)s[0]], b = t[(uint8_t)s[1]], c = t[(uint8_t)s[2]], d = t[(uint8_t)s[3]];
    if ((a | b | c | d) & 64) return -1;
    uint32_t v = a << 18 | b << 12 | c << 6 | d;
    *o++ = (uint8_t)(v >> 16), *o++ = (uint8_t)(v >> 8), *o++ = (uint8_t)v;
  }
  if (n >= 2) *o++ = (uint8_t)(t[(uint8_t)s[0]] << 2 | t[(uint8_t)s[1]] >> 4);
  if (n == 3) *o++ = (uint8_t)(t[(uint8_t)s[1]] << 4 | t[(uint8_t)s[2]] >> 2);
  return o - out;
}

// ---------------------------------------------------------------- JSON, read in place. Never recurses, never reads past end.

typedef struct { const char *p, *end; } Js;  // one value; p NULL: absent

static const char *js_ws(const char *p, const char *end) { while (p < end && (*p == ' ' || *p == '\n' || *p == '\t' || *p == '\r')) p++; return p; }

static const char *js_string(const char *p, const char *end) {  // p at the opening quote; returns past the closing one, or end
  for (p++; p < end; p++) {
    const char *q = memchr(p, '"', end - p), *b;
    if (!q) return end;
    if (!(b = memchr(p, '\\', q - p))) return q + 1;
    p = b + 1;
  }
  return end;
}

static const char *js_skip(const char *p, const char *end) {
  int depth = 0;
  while (p < end) {
    if (*p == '"') p = js_string(p, end);
    else if (*p == '{' || *p == '[') depth++, p++;
    else if (*p == '}' || *p == ']') { if (--depth < 0) return p; p++; }
    else if (*p == ',' && !depth) return p;
    else { p++; continue; }
    if (!depth) return p;
  }
  return p;
}

static Js js_get(Js v, const char *path) {  // "params.request.url"
  while (v.p) {
    size_t n = strcspn(path, ".");
    const char *p = js_ws(v.p, v.end), *end = v.end;
    v.p = NULL;
    if (p >= end || *p != '{') break;
    for (p = js_ws(p + 1, end); p < end && *p == '"';) {
      const char *k = p + 1, *e = js_string(p, end);
      int hit = (size_t)(e - 1 - k) == n && !memcmp(k, path, n);
      p = js_ws(e, end);
      if (p >= end || *p != ':') break;
      p = js_ws(p + 1, end);
      e = js_skip(p, end);
      if (hit) { if (e > p) v.p = p, v.end = e; break; }
      p = js_ws(e, end);
      if (p < end && *p == ',') p = js_ws(p + 1, end);
    }
    if (!path[n]) break;
    path += n + 1;
  }
  return v;
}

static int js_is(Js v, const char *s) { size_t n = strlen(s); return v.p && (size_t)(v.end - v.p) >= n + 2 && *v.p == '"' && !memcmp(v.p + 1, s, n) && v.p[n + 1] == '"'; }

static int js_starts(Js v, const char *s) { size_t n = strlen(s); return v.p && (size_t)(v.end - v.p) >= n + 2 && *v.p == '"' && !memcmp(v.p + 1, s, n); }

static double js_num(Js v, double other) {
  char t[40];
  size_t n = v.p ? (size_t)(v.end - v.p) : 0;
  if (!n || n >= sizeof t) return other;
  memcpy(t, v.p, n), t[n] = 0;
  char *e;
  double d = strtod(t, &e);
  return e == t || !isfinite(d) ? other : d;
}

// A string of printable ASCII, which is all that ids and addresses hold (Chrome writes hosts in punycode, the rest in %XX).
// Its length, or -1 when it is absent, too long or holds anything else.
static int js_ascii(Js v, char *out, size_t cap) {
  if (!v.p || v.end - v.p < 2 || *v.p != '"') return -1;
  size_t n = 0;
  for (const char *p = v.p + 1; p < v.end - 1; p++) {
    char c = *p;
    if (c == '\\') {
      if (++p >= v.end - 1) return -1;
      c = *p;
      if (c == 'u') {
        unsigned x = 0;
        if (p + 4 >= v.end - 1) return -1;
        for (int i = 1; i <= 4; i++) { if (!isxdigit((uint8_t)p[i])) return -1; x = x * 16 + (isdigit((uint8_t)p[i]) ? p[i] - '0' : (p[i] | 32) - 'a' + 10); }
        if (x > 0x7E) return -1;
        c = (char)x, p += 4;
      } else if (c != '"' && c != '\\' && c != '/') return -1;
    }
    if (c < 0x21 || c > 0x7E || n + 1 >= cap) return -1;
    out[n++] = c;
  }
  out[n] = 0;
  return (int)n;
}

static int js_id(Js v, char *out, size_t cap) {  // safe to put back between quotes
  int n = js_ascii(v, out, cap);
  for (int i = 0; i < n; i++) if (!isalnum((uint8_t)out[i]) && !strchr("-_.", out[i])) return -1;
  return n > 0 ? n : -1;
}

static Js js_at(Js v, int i) {  // entry i of a list
  const char *p = v.p ? js_ws(v.p, v.end) : NULL;
  Js none = { NULL, v.end };
  if (!p || p >= v.end || *p != '[') return none;
  for (p = js_ws(p + 1, v.end); p < v.end && *p != ']'; i--) {
    const char *e = js_skip(p, v.end);
    if (e == p) break;
    if (!i) return (Js){ p, e };
    p = js_ws(e, v.end);
    if (p < v.end && *p == ',') p = js_ws(p + 1, v.end);
  }
  return none;
}

static void buf_json(Buf *b, const char *s) {  // as a JSON string, with its quotes
  buf_add(b, "\"", 1);
  for (; *s; s++) {
    if (*s == '"' || *s == '\\') buf_add(b, "\\", 1), buf_add(b, s, 1);
    else if ((uint8_t)*s < 0x20) buf_f(b, "\\u%04x", *s);
    else buf_add(b, s, 1);
  }
  buf_add(b, "\"", 1);
}

// Something for a browser to open at all: http or https, no name before the host ("google.com@evil" is only there to mislead).
static int is_web(const char *s) {
  if (strncasecmp(s, "https://", 8) && strncasecmp(s, "http://", 7)) return 0;
  const char *host = strstr(s, "//") + 2;
  size_t n = strcspn(host, "/?#\\");
  return n > 0 && strncasecmp(host, "preview.localhost", 17) && !memchr(host, '@', n);
}

// ---------------------------------------------------------------- worker state

enum { P_NONE, P_CONTEXT, P_TARGET, P_ATTACH, P_LIVE };
typedef struct {
  int used, visible, phase, started;  // a closed page keeps its phase: its tab is empty and waits for the next page
  Open o;
  uint32_t gen, since;                // since: the first message of this load; replies to older ones are ignored
  char ctx[80], target[80], sess[80], url[64];
  int inflight, still, ours, loaded, told, errs, quiet;   // ours: the page has replaced about:blank
  int guarded, navigated, mine;       // requests are refused; the page is on its way; the picture asked for is of it
  int blank, redone, parked, polls, confirm;                 // since the last picture; see on_poll
  int served;                         // the document went out: once for each load, so a page cannot reload itself
  int tries;                          // pictures the panel did not take
  int stopped;                        // how often its slow files were cut off
  int64_t wheel;                      // when the scroll was sent that Chrome has not answered: a second one can stop beginFrame for ever
  int64_t blank_at, layout, ours_at, confirm_at, sent, next, input, press, still_since, height_at, log_at, live_at;
  int log_n;
  Buf last;                           // the newest picture, base64 as it came
  int unshown;                        // it still has to reach the panel
  // What a site or its wearer adds.
  float zoom;                         // on top of the scale: the page is laid out for a narrower window, as a browser's zoom does
  char at[MAX_LINK];                  // where a site is now; at_new: still to be told
  int at_new, back;                   // back: the history entry before this one, 0 for none
  int pressed, field_n, field_busy;   // pressed: in this document. A field counts only then: a page cannot take words by itself
  int64_t at_next, look_back, field_at;
  char *pending;                      // the newest picture for a view page
  int showing;
  char *save;                         // where a picture of what is on show is wanted
  int down, held, move, scroll;       // down: pressed in the page; held: the app's button, wherever it is
  float mx, my, sx, sy, sdx, sdy;
  // Tall pages.
  int rows, top, height;              // panel pixels: the page's viewport and picture, the row of the page it begins with, the whole page
  int bias;                           // the app counts rows from elsewhere than Chrome: its number + bias = Chrome's
  int lift;                           // on trial: where in the viewport the part on show begins
  int tall, trial, stale;             // the picture on show is a tall one; the next one has to prove itself; the picture asked for is of before
  int same, falls, dir, goal, asking; // same: the last two pictures were equal. goal: the row a link leads to, or -1
  int64_t place, wheel_at, rise_at, busy_at;   // place: since when an answer to place() is due
  int busy_n;
  uint8_t *seen;                      // what was on show before the trial
} Page;

static struct {
  Page page[SLOTS];
  int64_t cpu_at, cpu_us;             // see too_busy
  int busy;
  char root[512], exe[640], version[40], scopes[200], unit[80];
  unsigned units;
  pid_t check;                        // web.sh verify
  int64_t bytes;
  // The browser.
  pid_t pid;
  int in, out, err, ready, paused;
  int info, life;                     // bwrap says here who the browser is; the proxy lives while this end is open
  char infotext[400];
  pid_t proxy;
  char node[600], script[600];
  float scale;
  Buf rx, tx;
  uint32_t seq;                       // Chrome refuses an id that is still in use, so every message has its own
  size_t scan, sent;
  int64_t born, hidden_since, retry;
  int strikes;
  char why[200], errtext[400];
  pid_t dying[8];
  // The download.
  pid_t inst;
  int inst_err;
  int64_t inst_at;
  char inst_text[300];
  int64_t idle_ms;
  unsigned long cores;
  int log;
} W = { .in = -1, .out = -1, .err = -1, .info = -1, .life = -1, .inst_err = -1 };

static void note(const char *fmt, ...) {
  if (!W.log) return;
  va_list a;
  va_start(a, fmt);
  char s[600];
  vsnprintf(s, sizeof s, fmt, a);
  va_end(a);
  fprintf(stderr, "web %lld: %s\n", (long long)now_ms(), s);
}

static int slot_of(const Page *p) { return (int)(p - W.page); }
static void set_state(Page *p, int s) { atomic_store(&g_slot[slot_of(p)].state, s); }

static void emit(Page *p, int kind, const char *text) {
  int s = slot_of(p);
  unsigned w = atomic_load(&g_slot[s].ev_w);
  if (w - atomic_load(&g_slot[s].ev_r) >= EVENTS) return;  // nobody listens
  g_slot[s].ev[w % EVENTS].kind = kind;
  g_slot[s].ev[w % EVENTS].text = text ? strdup(text) : NULL;
  atomic_store(&g_slot[s].ev_w, w + 1);
}

// ---------------------------------------------------------------- processes

static pid_t spawn(char *const argv[], char *const envp[], const int fds[6]) {  // fds: what the child gets as 0..5, -1 for /dev/null
  posix_spawn_file_actions_t fa;
  posix_spawnattr_t at;
  sigset_t none, all;
  pid_t pid = -1;
  sigemptyset(&none), sigfillset(&all);
  posix_spawn_file_actions_init(&fa), posix_spawnattr_init(&at);
  for (int i = 0; i < 6; i++) {
    if (fds[i] >= 0) posix_spawn_file_actions_adddup2(&fa, fds[i], i);
    else posix_spawn_file_actions_addopen(&fa, i, "/dev/null", O_RDWR, 0);
  }
  posix_spawn_file_actions_addclosefrom_np(&fa, 6);
  posix_spawnattr_setsigmask(&at, &none), posix_spawnattr_setsigdefault(&at, &all);
  posix_spawnattr_setflags(&at, POSIX_SPAWN_SETSID | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
  int r = posix_spawn(&pid, argv[0], &fa, &at, argv, envp);
  posix_spawn_file_actions_destroy(&fa), posix_spawnattr_destroy(&at);
  if (r) errno = r;
  return r ? -1 : pid;
}

// A pipe above the numbers the child uses, so that no dup2 overwrites one still needed.
static int high_pipe(int p[2]) {
  int q[2];
  if (pipe2(q, O_CLOEXEC)) return -1;
  for (int i = 0; i < 2; i++) p[i] = fcntl(q[i], F_DUPFD_CLOEXEC, 20), close(q[i]);
  if (p[0] >= 0 && p[1] >= 0) return 0;
  if (p[0] >= 0) close(p[0]);
  if (p[1] >= 0) close(p[1]);
  return -1;
}

static int high_socket(int p[2]) {
  int q[2];
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, q)) return -1;
  for (int i = 0; i < 2; i++) p[i] = fcntl(q[i], F_DUPFD_CLOEXEC, 20), close(q[i]);
  if (p[0] >= 0 && p[1] >= 0) return 0;
  if (p[0] >= 0) close(p[0]);
  if (p[1] >= 0) close(p[1]);
  return -1;
}

static void close_fd(int *fd) { if (*fd >= 0) close(*fd); *fd = -1; }

// Everything the browser starts lives in one systemd scope of ours, which costs no rights and about 30 ms. The scope limits
// memory and threads, and the kernel stops or kills all of it at once, whatever a process in it is doing.
static int scope_file(const char *unit, const char *file, int flags) {
  char path[600];
  snprintf(path, sizeof path, "%s/%s/%s", W.scopes, unit, file);
  return open(path, flags | O_CLOEXEC);
}

static int scope_set(const char *unit, const char *file, const char *value) {
  int fd = scope_file(unit, file, O_WRONLY);
  if (fd < 0) return 0;
  int ok = write(fd, value, strlen(value)) > 0;
  close(fd);
  return ok;
}

static const char *why(const char *other) {  // did the kernel end something for its memory?
  char s[400] = "", *k;
  int fd = W.unit[0] ? scope_file(W.unit, "memory.events", O_RDONLY) : -1;
  if (fd < 0) return other;
  if (read(fd, s, sizeof s - 1) < 0) s[0] = 0;
  close(fd);
  return (k = strstr(s, "oom_kill ")) && atoi(k + 9) > 0 ? "the page used too much memory" : other;
}

// A page that takes more than one whole core only costs heat and battery: 20 s of it in a row is a fault. The heaviest honest page we
// tried, noise on the whole panel, takes 60 %. A CPUQuota would be simpler, but this kernel's scheduler (sched_ext) ignores it.
static int too_busy(int64_t t) {
  char s[200] = "";
  long long us;
  if (t - W.cpu_at < 2000) return 0;
  int fd = scope_file(W.unit, "cpu.stat", O_RDONLY);
  if (fd < 0) return 0;
  ssize_t n = read(fd, s, sizeof s - 1);
  close(fd);
  if (n <= 0 || sscanf(s, "usage_usec %lld", &us) != 1) return 0;
  W.busy = us - W.cpu_us > (t - W.cpu_at) * 1000 ? W.busy + 1 : 0;
  W.cpu_at = t, W.cpu_us = us;
  return W.busy >= 10;
}

static unsigned long long started_at(int pid) {  // 0: no such process
  char path[64], s[600], *c;
  unsigned long long t = 0;
  snprintf(path, sizeof path, "/proc/%d/stat", pid);
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  ssize_t n = fd < 0 ? 0 : read(fd, s, sizeof s - 1);
  if (fd >= 0) close(fd);
  s[n > 0 ? n : 0] = 0;
  if ((c = strrchr(s, ')'))) sscanf(c + 1, " %*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %*u %*u %*d %*d %*d %*d %*d %*d %llu", &t);
  return t;
}

// bwrap can outlive a parent that is killed while bwrap starts. Scopes carry their owner's pid and start time: end those without one.
// Once in about a thousand such kills systemd keeps an empty scope; stopping it is all that needs.
static void end_orphans(void) {
  DIR *d = opendir(W.scopes);
  for (struct dirent *e; d && (e = readdir(d));) {
    int pid;
    unsigned long long t;
    if (sscanf(e->d_name, "t3web-%d-%llu-", &pid, &t) == 2 && started_at(pid) != t) {
      note("ending %s", e->d_name), scope_set(e->d_name, "cgroup.kill", "1");
      char bus[64], *argv[] = { "/usr/bin/systemctl", "--user", "--no-block", "stop", e->d_name, NULL }, *envp[] = { bus, NULL };
      snprintf(bus, sizeof bus, "XDG_RUNTIME_DIR=/run/user/%d", getuid());
      for (size_t i = 0; i < sizeof W.dying / sizeof *W.dying; i++) if (!W.dying[i]) {
        pid_t p = spawn(argv, envp, (int[]){ -1, -1, -1, -1, -1, -1 });
        W.dying[i] = p > 0 ? p : 0;
        break;
      }
    }
  }
  if (d) closedir(d);
}

static void pause_browser(int on) {
  if (!W.pid || W.paused == on || !scope_set(W.unit, "cgroup.freeze", on ? "1" : "0")) return;
  W.paused = on;
  int64_t t = now_ms();
  if (!on) for (int i = 0; i < SLOTS; i++) {  // the time it stood still does not count as hanging
    Page *p = &W.page[i];
    p->sent = p->live_at = t, p->layout = p->layout ? t : 0, p->wheel = p->wheel ? t : 0, p->place = p->place ? t : 0;
  }
  note(on ? "paused" : "resumed");
}

// Two cores between the smallest and the biggest. Animated page, 1200x900, 10 images/s, in the simulator (run.sh anim):
//   the two smallest  62 % CPU  first page 1.9 s  13.7 images/s while pointing
//   two in between    25 %      0.7 s             15.3
//   three in between  26 %      0.7 s             15.0
//   the biggest       24 %      0.6 s             15.3
//   any               37 %      0.8 s             15.0
// None of them missed a display frame. Of the ones in between take the last two: SteamVR keeps its frame loop, its compositor
// and what hands out the eye tracking on cores 0 to 4. Two are the most that a hostile page can keep busy.
static unsigned long pick_cores(void) {
  long cap[64], lo = 0, hi = 0;
  int n = 0;
  for (; n < 64; n++) {
    char path[80];
    snprintf(path, sizeof path, "/sys/devices/system/cpu/cpu%d/cpu_capacity", n);
    FILE *f = fopen(path, "r");
    if (!f) break;
    int ok = fscanf(f, "%ld", &cap[n]) == 1;
    fclose(f);
    if (!ok) break;
    if (!n || cap[n] < lo) lo = cap[n];
    if (!n || cap[n] > hi) hi = cap[n];
  }
  unsigned long m = 0;
  int got = 0;
  for (int i = n; i-- && got < 2;) if (cap[i] > lo && cap[i] < hi) m |= 1ul << i, got++;
  return m;
}

static void bury(pid_t pid) { for (size_t i = 0; i < sizeof W.dying / sizeof *W.dying; i++) if (!W.dying[i]) { W.dying[i] = pid; return; } }

// ---------------------------------------------------------------- the way out

enum { PROXY_PORT = 1080 };  // inside the browser's own network, where nothing else is
typedef struct { int user, net, fd; } Listen;

// Its own process for the few calls it lives, because only a process of one thread may enter a user namespace. It shares our
// memory and descriptors: the socket it makes is ours at once, but belongs to the network it was made in.
static int listen_inside(void *arg) {
  Listen *l = arg;
  struct sockaddr_in at = { .sin_family = AF_INET, .sin_port = htons(PROXY_PORT), .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
  int one = 1;
  if (setns(l->user, CLONE_NEWUSER) || setns(l->net, CLONE_NEWNET)) return 1;
  int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
  if (fd < 0) return 1;
  // FREEBIND: bwrap may not have brought the loopback up yet.
  if (setsockopt(fd, IPPROTO_IP, IP_FREEBIND, &one, sizeof one) || bind(fd, (struct sockaddr *)&at, sizeof at) || listen(fd, 64)) { close(fd); return 1; }
  l->fd = fd;
  return 0;
}

// A socket that listens in the network of process `pid`, or -1.
static int listen_in(int pid) {
  char path[64];
  Listen l = { -1, -1, -1 };
  struct stat ours, theirs;
  snprintf(path, sizeof path, "/proc/%d/ns/net", pid);
  l.net = open(path, O_RDONLY | O_CLOEXEC);
  // Never in our own network: there the socket would be open to every program on the headset.
  if (l.net >= 0 && !fstat(l.net, &theirs) && !stat("/proc/self/ns/net", &ours) && ours.st_ino != theirs.st_ino) l.user = ioctl(l.net, NS_GET_USERNS);
  size_t size = 65536;
  char *stack = l.user < 0 ? MAP_FAILED : mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_STACK, -1, 0);
  if (stack != MAP_FAILED) {
    int was = prctl(PR_GET_DUMPABLE), status;
    pid_t p = clone(listen_inside, stack + size, CLONE_VM | CLONE_VFORK | CLONE_FILES | SIGCHLD, &l);
    if (p > 0) waitpid(p, &status, 0);
    prctl(PR_SET_DUMPABLE, was == 1);  // entering the namespace takes it from the shared memory, and with it our own /proc/self
    munmap(stack, size);
  }
  close_fd(&l.user), close_fd(&l.net);
  return l.fd;
}

// The proxy is its own process: it handles what strangers send, so it must neither stall nor share memory with the app or with the
// core, which holds the logins. It can read one file, its own program, and ends when we do.
static void start_proxy(void) {
  char *s = W.infotext, *k;
  int pid = 0, life[2], fd;
  size_t have = strlen(s);
  ssize_t n = read(W.info, s + have, sizeof W.infotext - 1 - have);
  if (n < 0 && (errno == EAGAIN || errno == EINTR)) return;
  s[have + (n > 0 ? n : 0)] = 0;
  if (n > 0 && !strchr(s, '}')) return;  // it writes in pieces, and a pipe closed before the last one would end it
  close_fd(&W.info);
  if ((k = strstr(s, "\"child-pid\":"))) pid = atoi(k + 12);
  if (pid <= 0 || access(W.node, X_OK) || access(W.script, R_OK) || (fd = listen_in(pid)) < 0) { note("no way out: pid %d, errno %d", pid, errno); return; }
  if (high_pipe(life)) { close(fd); return; }
  int high = fcntl(fd, F_DUPFD_CLOEXEC, 20);
  close(fd);
  char allow[700];
  snprintf(allow, sizeof allow, "--allow-fs-read=%s", W.script);
  char *argv[] = { "/usr/bin/nice", "-n", "5", W.node, "--permission", allow, "--max-old-space-size=48", W.script, NULL }, *envp[] = { "LANG=C.UTF-8", NULL };
  W.proxy = spawn(argv, envp, (int[]){ life[0], -1, W.log ? 2 : -1, high, -1, -1 });
  if (W.proxy < 0) W.proxy = 0;
  close(life[0]), close(high);  // ours must go: a socket that listens and is never served would let pages wait instead of fail
  W.life = life[1];
  note("proxy pid %d", W.proxy);
}

static void stop_proxy(void) {
  close_fd(&W.info), close_fd(&W.life);
  if (W.proxy) kill(W.proxy, SIGKILL), bury(W.proxy), W.proxy = 0;
}

static void start_browser(float scale) {
  int to[2], from[2], err[2], info[2];
  if (high_socket(to)) return;
  if (high_socket(from)) { close(to[0]), close(to[1]); return; }
  if (high_pipe(err)) { close(to[0]), close(to[1]), close(from[0]), close(from[1]); return; }
  if (high_pipe(info)) { close(to[0]), close(to[1]), close(from[0]), close(from[1]), close(err[0]), close(err[1]); return; }
  char dsf[48], dir[640], unit[100], bus[64];
  snprintf(W.unit, sizeof W.unit, "t3web-%d-%llu-%u.scope", getpid(), started_at(getpid()), ++W.units);
  snprintf(unit, sizeof unit, "--unit=%s", W.unit), snprintf(bus, sizeof bus, "XDG_RUNTIME_DIR=/run/user/%d", getuid());
  snprintf(dsf, sizeof dsf, "--force-device-scale-factor=%g", scale);
  snprintf(dir, sizeof dir, "%s/%s", W.root, W.version);
  const char *a[120];
  int n = 0;
#define ADD(...) do { const char *x[] = { __VA_ARGS__ }; for (size_t i = 0; i < sizeof x / sizeof *x; i++) a[n++] = x[i]; } while (0)
  ADD("/usr/bin/systemd-run", "--user", "--scope", "-q", "--collect", "--slice=app.slice", unit, "-p", "MemoryMax=1536M", "-p", "MemorySwapMax=0",
      "-p", "TasksMax=512", "-p", "OOMPolicy=continue", "--", "/usr/bin/env", "-i",
      "/usr/bin/prlimit", "--core=1:1",         // 1, not 0: only that stops the kernel from handing the memory to systemd-coredump
      "/usr/bin/choom", "-n", "500", "--",      // when the headset runs out of memory, the browser goes before the app
      "/usr/bin/nice", "-n", "5", "/usr/bin/bwrap", "--unshare-all", "--info-fd", "5", "--die-with-parent", "--new-session", "--clearenv",
      "--setenv", "HOME", "/tmp", "--setenv", "LANG", "C.UTF-8", "--ro-bind", "/usr", "/usr", "--ro-bind-try", "/etc/fonts", "/etc/fonts",
      "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache", "--proc", "/proc", "--dev", "/dev", "--size", "268435456", "--tmpfs", "/tmp",
      "--ro-bind", dir, "/app");
  static const char *const top[][3] = { { "/lib", "usr/lib", "/lib" }, { "/lib64", "usr/lib64", "/lib64" }, { "/bin", "usr/bin", "/bin" } };
  for (int i = 0; i < 3; i++) {
    struct stat st;
    if (lstat(top[i][0], &st)) continue;
    if (S_ISLNK(st.st_mode)) ADD("--symlink", top[i][1], top[i][2]);
    else ADD("--ro-bind", top[i][0], top[i][0]);
  }
  ADD("/app/chrome-headless-shell", "--remote-debugging-pipe", "--user-data-dir=/tmp/p", "--no-first-run", "--disable-gpu", "--in-process-gpu",
      "--disable-gpu-watchdog", "--disable-smooth-scrolling", "--disable-in-process-stack-traces", "--hide-scrollbars", "--mute-audio", "--block-new-web-contents", "--disable-extensions", "--disable-sync",
      "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-breakpad",
      "--proxy-server=socks5://127.0.0.1:1080", "--proxy-bypass-list=<-loopback>",  // names go to the proxy as names
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1", "--disable-quic",
      // Frames from elsewhere stay in the page's process: beginFrame draws one compositor, and there are no secrets to keep apart.
      "--disable-site-isolation-trials", "--disable-features=IsolateSandboxedIframes,IsolateOrigins,site-per-process",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--enable-begin-frame-control", "--run-all-compositor-stages-before-draw",
      dsf, "--window-size=800,600", "about:blank", NULL);
#undef ADD
  cpu_set_t was, now;
  int have = !sched_getaffinity(0, sizeof was, &was);
  CPU_ZERO(&now);
  for (int i = 0; i < 64; i++) if (W.cores >> i & 1) CPU_SET(i, &now);
  if (W.cores) sched_setaffinity(0, sizeof now, &now);  // the child inherits it
  char *envp[] = { bus, NULL };
  W.pid = spawn((char *const *)a, envp, (int[]){ -1, -1, err[1], to[0], from[1], info[1] });
  if (W.cores && have) sched_setaffinity(0, sizeof was, &was);
  close(to[0]), close(from[1]), close(err[1]), close(info[1]);
  W.in = to[1], W.out = from[0], W.err = err[0], W.info = info[0];
  fcntl(W.in, F_SETFL, O_NONBLOCK), fcntl(W.out, F_SETFL, O_NONBLOCK), fcntl(W.err, F_SETFL, O_NONBLOCK), fcntl(W.info, F_SETFL, O_NONBLOCK);
  W.rx.n = W.tx.n = W.scan = W.sent = 0;
  W.born = W.cpu_at = now_ms(), W.cpu_us = W.busy = 0, W.scale = scale, W.ready = W.paused = 0, W.errtext[0] = W.infotext[0] = 0, W.hidden_since = 0;
  if (W.pid < 0) W.pid = 0;
  note("browser pid %d", W.pid);
}

static void stop_browser(void) {
  if (W.pid) {
    kill(W.pid, SIGSTOP);  // before the scope exists there is only this process: it must not go on to make one
    scope_set(W.unit, "cgroup.kill", "1");
    kill(W.pid, SIGKILL);
    bury(W.pid);
  }
  stop_proxy();
  W.pid = 0, W.ready = W.paused = 0, W.unit[0] = 0;
  close_fd(&W.in), close_fd(&W.out), close_fd(&W.err);
  buf_free(&W.rx), buf_free(&W.tx);
  W.scan = W.sent = 0;
  for (int i = 0; i < SLOTS; i++) {
    Page *p = &W.page[i];
    p->phase = P_NONE, p->started = 0, p->inflight = p->loaded = p->down = p->move = p->scroll = 0, p->wheel = p->press = 0, p->gen++;
  }
}

static void reap(void) {
  for (size_t i = 0; i < sizeof W.dying / sizeof *W.dying; i++)
    if (W.dying[i] && waitpid(W.dying[i], NULL, WNOHANG)) W.dying[i] = 0;
}

// ---------------------------------------------------------------- CDP

enum { K_IGNORE, K_CONTEXT, K_TARGET, K_ATTACH, K_GUARD, K_NAVIGATE, K_POLL, K_SHOT, K_LAYOUT, K_WHEEL, K_PLACE, K_INNER, K_ANCHOR, K_HISTORY, K_FIELD, K_SHOWN };  // 4 bits: full

static void flush_tx(void) {
  while (W.in >= 0 && W.sent < W.tx.n) {
    ssize_t n = write(W.in, W.tx.p + W.sent, W.tx.n - W.sent);
    if (n < 0) { if (errno == EINTR) continue; return; }  // a dead browser shows on the other pipe
    W.sent += n;
  }
  if (W.sent) { W.tx.n = W.sent = 0; if (W.tx.cap > (1u << 20)) buf_free(&W.tx); }
}

static void call_open(Page *p, int kind, const char *method) {
  buf_f(&W.tx, "{\"id\":%u,\"method\":\"%s\",", (++W.seq & 0x7FFFFF) << 8 | (unsigned)slot_of(p) << 4 | (unsigned)kind, method);
  if (p->phase == P_LIVE) buf_f(&W.tx, "\"sessionId\":\"%s\",", p->sess);
  buf_f(&W.tx, "\"params\":{");
}
static void call_close(void) { buf_add(&W.tx, "}}", 3); }  // with the NUL that ends a message

__attribute__((format(printf, 4, 5))) static void call(Page *p, int kind, const char *method, const char *fmt, ...) {
  char s[1024];
  va_list a;
  va_start(a, fmt);
  vsnprintf(s, sizeof s, fmt, a);
  va_end(a);
  call_open(p, kind, method), buf_f(&W.tx, "%s", s), call_close();
}

static int css(float px, float scale) { return (int)ceilf(px / scale - 0.01f); }
static float scale_of(const Page *p) { return p->o.scale * (p->zoom > 0 ? p->zoom : 1); }
static int is_site(const Page *p) { return p->o.doc && p->o.doc->url; }

static void page_live(Page *p);

static uint8_t *file_read(const char *path, size_t max, size_t *len) {
  struct stat st;
  uint8_t *b = NULL;
  int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
  if (fd < 0) return NULL;
  size_t n = 0;
  if (!fstat(fd, &st) && S_ISREG(st.st_mode) && st.st_size > 0 && (size_t)st.st_size <= max && (b = malloc(st.st_size)))
    for (ssize_t g; n < (size_t)st.st_size && (g = read(fd, b + n, st.st_size - n)) > 0;) n += g;
  close(fd);
  if (!n) free(b), b = NULL;
  *len = n;
  return b;
}

static int doc_read(Doc *d) {
  size_t n = 0;
  if (d->bytes || d->url) return 1;
  d->bytes = file_read(d->path, MAX_PAGE, &n), d->len = (int32_t)n;
  return d->bytes != NULL;
}

static void doc_free(Doc *d) { if (d) free(d->bytes), free(d->path), free(d->url), free(d); }

static void forget_place(Page *p) {
  int s = slot_of(p);
  p->back = p->pressed = p->field_n = p->field_busy = 0;
  atomic_store(&g_slot[s].back, 0), atomic_store(&g_slot[s].field, 0), atomic_store(&g_slot[s].busy, 0);
}

// A new document begins as high as the panel.
static void not_tall(Page *p) {
  p->goal = -1, p->wheel_at = p->rise_at = 0;
  p->top = p->bias = p->lift = p->tall = p->trial = p->same = p->falls = p->asking = 0;
  atomic_store(&g_slot[slot_of(p)].range, 0);
}

static void page_start(Page *p) {
  int parked = p->phase == P_LIVE;
  if (!doc_read(p->o.doc)) {
    set_state(p, TX_WEB_FAILED), emit(p, TX_WEB_GAVE_UP, "the page's file is gone");
    return;
  }
  p->started = 1, p->gen++, p->since = W.seq & 0x7FFFFF, p->live_at = now_ms();
  p->last.n = 0, p->unshown = 0, p->layout = 0;
  p->still = p->guarded = p->navigated = p->mine = p->inflight = p->blank = p->ours = p->loaded = p->errs = p->quiet = p->log_n = p->served = p->tries = p->stopped = 0;
  p->wheel = p->press = 0, p->at_new = p->showing = 0, p->at_next = p->look_back = p->field_at = 0;
  p->rows = p->o.h, p->busy_n = p->stale = 0, p->place = 0;
  forget_place(p), not_tall(p);
  set_state(p, TX_WEB_LOADING);
  p->parked = parked;
  if (parked) { page_live(p); return; }
  p->phase = P_CONTEXT;
  call(p, K_CONTEXT, "Target.createBrowserContext", "\"disposeOnDetach\":true");
}

static void metrics(Page *p) {
  call(p, K_IGNORE, "Emulation.setDeviceMetricsOverride", "\"width\":%d,\"height\":%d,\"deviceScaleFactor\":0,\"mobile\":false",
       css(p->o.w, p->o.scale), css(p->rows, p->o.scale));
}
// As two fingers do it: the page is not laid out again, and the wheel pans over it.
static void zoomed(Page *p) { call(p, K_IGNORE, "Emulation.setPageScaleFactor", "\"pageScaleFactor\":%g", p->zoom > 0 ? p->zoom : 1.0); }

static void page_live(Page *p) {
  // Between two pages in one tab little else is left: each has an opaque origin and no storage. Frames from elsewhere have both.
  if (!p->parked) call(p, K_IGNORE, "Page.addScriptToEvaluateOnNewDocument", "\"source\":\"window.name='';for(const k of['RTCPeerConnection','webkitRTCPeerConnection','WebTransport'])delete window[k]\"");
  else call(p, K_IGNORE, "Network.clearBrowserCookies", "%s", "");
  static const char *const on[] = { "Page.enable", "Runtime.enable", "Log.enable", "Inspector.enable" };
  for (size_t i = 0; i < sizeof on / sizeof *on; i++) call(p, K_IGNORE, on[i], "%s", "");
  metrics(p);
  call(p, K_IGNORE, "Emulation.setFocusEmulationEnabled", "\"enabled\":true");
  call(p, K_IGNORE, "Page.setInterceptFileChooserDialog", "\"enabled\":true");
  call(p, K_GUARD, "Fetch.enable", "\"patterns\":[{\"urlPattern\":\"*\",\"resourceType\":\"Document\"}]");  // the page loads once this is confirmed
}

// A name under localhost, as T3's own preview uses: the page counts as secure, and yet may load http: files. Nothing is ever asked
// at that address; fetch_paused() answers it.
static void page_navigate(Page *p) {
  p->navigated = 1, p->blank = 0;
  snprintf(p->url, sizeof p->url, "http://preview.localhost/%u", p->gen);
  call_open(p, K_NAVIGATE, "Page.navigate");
  if (is_site(p)) buf_f(&W.tx, "\"url\":"), buf_json(&W.tx, p->o.doc->url);
  else buf_f(&W.tx, "\"url\":\"%s#t3-theme=%s&t3-inert-links\"", p->url, p->o.theme ? p->o.theme : "%7B%7D");
  call_close();
  p->next = now_ms(), p->still_since = p->next, p->height_at = p->next;
}

static void strike(const char *why) {
  note("strike %d: %s %s", W.strikes + 1, why, W.errtext);
  W.strikes++;
  stop_browser();
  int last = W.strikes >= STRIKES;
  W.retry = now_ms() + (W.strikes > 1 ? 1500 : 200);
  for (int i = 0; i < SLOTS; i++) {
    Page *p = &W.page[i];
    if (!p->used || atomic_load(&g_slot[i].state) == TX_WEB_FAILED) continue;
    set_state(p, last ? TX_WEB_FAILED : TX_WEB_STARTING);
    emit(p, last ? TX_WEB_GAVE_UP : TX_WEB_CRASHED, why);
  }
}

static void give_up(Page *p, const char *why) { set_state(p, TX_WEB_FAILED), emit(p, TX_WEB_GAVE_UP, why); }

static void page_free(Page *p) {
  // Chrome 159 stalls the second of two tabs under beginFrame control (so MAX_OPEN is 1) and crashes when one is closed, so the one tab is emptied and used again
  // (page_live and on_event clear its name and history). A tab that is busy or half made is not worth keeping.
  Page keep = { .gen = p->gen + 1 };
  // Closed again before its page was asked for: the tab is still empty. Forgotten here, it would be the second one.
  if (W.pid && !p->started && p->phase == P_LIVE) keep.phase = P_LIVE, strcpy(keep.sess, p->sess), strcpy(keep.ctx, p->ctx), strcpy(keep.target, p->target);
  if (W.pid && p->started) {
    if (p->phase == P_LIVE && !is_site(p) && !(p->inflight && now_ms() - p->sent > 1000) && !(p->layout && now_ms() - p->layout > 500)) {
      call(p, K_IGNORE, "Page.navigate", "\"url\":\"about:blank\"");
      keep.phase = P_LIVE, strcpy(keep.sess, p->sess), strcpy(keep.ctx, p->ctx), strcpy(keep.target, p->target);
    } else stop_browser();
  }
  doc_free(p->o.doc);
  free(p->o.theme), free(p->seen), free(p->pending), free(p->save), buf_free(&p->last);
  *p = keep;
}

static void link_event(Page *p, Js url) {
  char s[MAX_LINK];
  int64_t t = now_ms();
  if (!p->press || t - p->press > PRESS_FOR) return;         // a page may not open links by itself
  if (js_ascii(url, s, sizeof s) <= 0 || !is_web(s)) return;
  p->press = 0;                                             // one for each click
  if (!is_site(p)) { emit(p, TX_WEB_LINK, s); return; }
  call_open(p, K_IGNORE, "Page.navigate"), buf_f(&W.tx, "\"url\":"), buf_json(&W.tx, s), call_close();  // a new window: there is one, so here
}

// A site went somewhere, or its script changed its address. `lost`: there was no answer, and Chrome shows a page of its own.
static void went(Page *p, Js url, int lost) {
  if (js_ascii(url, p->at, sizeof p->at) < 0) p->at[0] = 0;  // the app then says that it does not know
  p->at_new = lost ? 2 : 1;

}

// Pressing may have put the cursor into something to write in. Asked a few times, because pages move it late, and as long as it is there.
static void ask_field(Page *p, int64_t t) {
  if (!p->pressed || p->field_busy || t < p->field_at || (!p->field_n && !atomic_load(&g_slot[slot_of(p)].field))) return;
  if (p->field_n) p->field_n--;
  p->field_busy = 1, p->field_at = t + 500;
  call(p, K_FIELD, "Runtime.evaluate", "%s", "\"returnByValue\":true,\"expression\":\"(()=>{let d=document,e;for(;;){e=d.activeElement;while(e&&e.shadowRoot&&e.shadowRoot.activeElement)e=e.shadowRoot.activeElement;"
       "let i=null;try{i=e&&e.contentDocument}catch{}if(!i)break;d=i}if(!e||e.readOnly||e.disabled)return 0;if(e.isContentEditable||e.tagName=='TEXTAREA')return 1;"
       "if(e.tagName!='INPUT')return 0;return e.type=='password'||/password|cc-/.test(e.autocomplete)?2:/^(text|search|email|url|tel|number)$/.test(e.type)?1:0})()\"");
}

// A page of ours that shows one picture after the other: the browser is the sandbox that decodes them. Its width stays while zooming.
static const char VIEW[] = "<!doctype html><style>html{background:#0f0e0d}body{margin:0;min-height:100vh;display:grid;place-items:start}img{display:block;object-fit:contain}</style>"
  "<body><script>let was;window.show=async(W,H,u)=>{const i=new Image;i.src=u;await i.decode();const k=Math.min(W/i.naturalWidth,H/i.naturalHeight,1);"
  "i.style.width=i.naturalWidth*k+'px';i.style.marginLeft=Math.max(0,(W-i.naturalWidth*k)/2)+'px';was?was.replaceWith(i):document.body.append(i);was=i}</script>";

static void show_picture(Page *p) {
  size_t n = 0;
  char *path = p->pending;
  p->pending = NULL;
  uint8_t *b = file_read(path, 32 << 20, &n);
  free(path);
  const char *mime = !b || n < 12 ? NULL : !memcmp(b, "\x89PNG", 4) ? "png" : !memcmp(b, "\xff\xd8\xff", 3) ? "jpeg" : !memcmp(b, "GIF8", 4) ? "gif" : !memcmp(b, "RIFF", 4) ? "webp" : NULL;
  if (mime) {
    p->showing = 1;
    call_open(p, K_SHOWN, "Runtime.evaluate");
    buf_f(&W.tx, "\"awaitPromise\":true,\"expression\":\"show(%d,%d,'data:image/%s;base64,", css(p->o.w, p->o.scale), css(p->o.h, p->o.scale), mime), buf_b64(&W.tx, b, n), buf_f(&W.tx, "')\""), call_close();
  }
  free(b);
}

static void count_error(Page *p) {
  if (p->errs < 9999) atomic_store(&g_slot[slot_of(p)].errors, ++p->errs);
}

static void fetch_paused(Page *p, Js m) {
  char id[96], url[128];
  if (js_id(js_get(m, "params.requestId"), id, sizeof id) < 0) return;
  int document = js_is(js_get(m, "params.resourceType"), "Document");
  if (document && !p->served && js_ascii(js_get(m, "params.request.url"), url, sizeof url) > 0 && !strcmp(url, p->url) && p->o.doc) {
    call_open(p, K_IGNORE, "Fetch.fulfillRequest");
    buf_f(&W.tx, "\"requestId\":\"%s\",\"responseCode\":200,\"responseHeaders\":[{\"name\":\"Content-Type\",\"value\":\"text/html; charset=utf-8\"},"
          "{\"name\":\"Content-Security-Policy\",\"value\":\"%s\"},{\"name\":\"Permissions-Policy\",\"value\":\"%s\"},"
          "{\"name\":\"Referrer-Policy\",\"value\":\"no-referrer\"},{\"name\":\"X-Content-Type-Options\",\"value\":\"nosniff\"}],\"body\":\"", id, CSP, DENY);
    buf_b64(&W.tx, p->o.doc->bytes, p->o.doc->len);
    buf_add(&W.tx, "\"", 1), call_close();
    p->served = 1;
    return;
  }
  // A frame inside the page may load what the internet has. The page itself goes nowhere: that would replace it, its policy with it.
  // Aborted leaves it as it is; any other reason would replace it by an error page.
  Js to = js_get(m, "params.request.url"), frame = js_get(m, "params.frameId");
  int http = js_starts(to, "https://") || js_starts(to, "http://");
  int own = !frame.p || !p->target[0] || js_is(frame, p->target);
  if (http && (is_site(p) ? !js_starts(to, "http://preview.localhost") && !js_starts(to, "https://preview.localhost") : !own)) call(p, K_IGNORE, "Fetch.continueRequest", "\"requestId\":\"%s\"", id);
  else call(p, K_IGNORE, "Fetch.failRequest", "\"requestId\":\"%s\",\"errorReason\":\"%s\"", id, document ? "Aborted" : "BlockedByClient");
}

typedef struct { const uint8_t *p; size_t n; } Png;
static cairo_status_t png_read(void *ctx, unsigned char *out, unsigned n) {
  Png *s = ctx;
  if (n > s->n) return CAIRO_STATUS_READ_ERROR;
  memcpy(out, s->p, n), s->p += n, s->n -= n;
  return CAIRO_STATUS_SUCCESS;
}

static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]; }

// p->last into `rows` rows of memory. 0: it cannot be read, or has another size.
static int decode(Page *p, uint8_t *dst, int stride, int rows) {
  uint8_t *png = malloc(p->last.n / 4 * 3 + 4);
  long n = png ? b64_decode(p->last.p, p->last.n, png) : -1;
  int ok = 0;
  // The size is checked before anything is allocated for it.
  if (n > 33 && !memcmp(png + 12, "IHDR", 4) && be32(png + 16) >= (uint32_t)p->o.w && be32(png + 20) >= (uint32_t)rows &&
      be32(png + 16) <= (uint32_t)p->o.w + 8 && be32(png + 20) <= (uint32_t)rows + 8) {
    Png src = { png, (size_t)n };
    cairo_surface_t *s = cairo_image_surface_create_from_png_stream(png_read, &src);
    cairo_format_t f = cairo_image_surface_get_format(s);
    if (!cairo_surface_status(s) && (f == CAIRO_FORMAT_ARGB32 || f == CAIRO_FORMAT_RGB24) && cairo_image_surface_get_width(s) >= p->o.w && cairo_image_surface_get_height(s) >= rows) {
      const uint8_t *from = cairo_image_surface_get_data(s);
      int step = cairo_image_surface_get_stride(s);
      for (int y = 0; y < rows; y++) {
        uint32_t *d = (uint32_t *)(dst + (size_t)y * stride);
        memcpy(d, from + (size_t)y * step, (size_t)p->o.w * 4);
        if (f == CAIRO_FORMAT_RGB24) for (int x = 0; x < p->o.w; x++) d[x] |= 0xFF000000u;
      }
      ok = 1;
    }
    cairo_surface_destroy(s);
  }
  free(png);
  if (!ok) note("no picture of %d rows, %ld bytes", rows, n);
  return ok;
}

static cairo_status_t to_file(void *fd, const unsigned char *b, unsigned n) {
  for (ssize_t g; n; b += g, n -= (unsigned)g) if ((g = write(*(int *)fd, b, n)) <= 0) return CAIRO_STATUS_WRITE_ERROR;
  return CAIRO_STATUS_SUCCESS;
}

// The part that is on show: a tall page's picture is longer.
static void save_picture(Page *p) {
  int stride = p->o.w * 4, ok = 0, over = p->rows - p->o.h, at = p->tall ? atomic_load(&g_slot[slot_of(p)].pos) + p->bias - p->top : 0;
  uint8_t *px = malloc((size_t)stride * p->rows);
  int fd = px && decode(p, px, stride, p->rows) ? open(p->save, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600) : -1;
  if (fd >= 0) {
    cairo_surface_t *s = cairo_image_surface_create_for_data(px + (size_t)stride * (at < 0 ? 0 : at > over ? over : at), CAIRO_FORMAT_RGB24, p->o.w, p->o.h, stride);
    ok = !cairo_surface_write_to_png_stream(s, to_file, &fd);
    cairo_surface_destroy(s);
    if (close(fd) || !ok) unlink(p->save), ok = 0;
  }
  free(px);
  emit(p, TX_WEB_SAVED, ok ? p->save : "");
  free(p->save), p->save = NULL;
}

static void mouse(Page *p, int kind, const char *type, float x, float y, const char *more) {
  call(p, kind, "Input.dispatchMouseEvent", "\"type\":\"%s\",\"x\":%.2f,\"y\":%.2f%s", type, x / scale_of(p), y / scale_of(p), more);
}

// ---------------------------------------------------------------- tall pages
// A page that has come to rest is laid out as high as it is, up to o.max_h, and its picture is that high too: the app then scrolls by
// moving a window over it (glide), at the display's rate. For a longer page the picture follows the window, before the window gets to its end.
// The first tall picture must show the same as the one before it, or the page goes back for good: that finds layouts that depend on the
// height of the window (100vh, bars at the bottom) without anybody seeing it. So does a page that never comes to rest.

static void place(Page *p, int rows, int top) {  // K_PLACE says where it really is
  if (p->rows != rows) p->rows = rows, metrics(p);
  if (p->tall && !p->down) mouse(p, K_IGNORE, "mouseMoved", -20, -20, "");  // else the pointer would light up what comes to lie under it
  call(p, K_PLACE, "Runtime.evaluate", "\"returnByValue\":true,\"expression\":\"scrollTo({top:%.3f,behavior:'instant'});({y:scrollY,h:document.documentElement.scrollHeight})\"", top / p->o.scale);
  p->place = now_ms(), p->stale = p->inflight;
}

static int window_at(Page *p) { return atomic_load(&g_slot[slot_of(p)].pos) + p->bias; }

static void flatten(Page *p, int falls) {
  int at = p->tall ? window_at(p) : p->top + p->lift;
  note("not tall, %s", p->tall ? "again" : "after all");
  atomic_store(&g_slot[slot_of(p)].range, 0);
  p->tall = p->trial = p->lift = p->same = 0, p->goal = -1, p->falls += falls, p->rise_at = now_ms() + 2000, p->last.n = 0, p->unshown = 0;
  place(p, p->o.h, at);
}

static int clampi(int v, int lo, int hi) { return v > hi ? hi : v < lo ? lo : v; }

static void jump(Page *p, int row) {
  int s = slot_of(p);
  p->dir = 0, atomic_store(&g_slot[s].pos, row - p->bias);  // follow() must not take the old place for a wish
  atomic_store(&g_slot[s].jump, row - p->bias), atomic_fetch_add(&g_slot[s].jumps, 1);
}

static void rise(Page *p, int at) {  // at: how far Chrome has scrolled
  int rows = p->height < p->o.max_h ? p->height : p->o.max_h;
  if (p->zoom > 1 || p->o.doc->view) return;  // zoomed, the browser pans
  if (p->tall || p->trial || p->place || !p->same || p->falls > 1 || p->down || p->scroll || p->wheel || p->unshown || !p->last.n || p->height < p->o.h + 8 || rows < p->o.h + 8) return;
  int64_t t = now_ms();
  if (t < p->rise_at || t - p->wheel_at < 250 || atomic_load(&g_slot[slot_of(p)].state) != TX_WEB_SHOWN) return;
  if (!p->seen && !(p->seen = malloc((size_t)p->o.w * p->o.h * 4))) return;
  if (!decode(p, p->seen, p->o.w * 4, p->o.h)) return;
  int top = clampi(at - (rows - p->o.h) / 2, 0, p->height - rows);
  p->trial = 1, p->top = at, p->lift = 0, p->bias = at - atomic_load(&g_slot[slot_of(p)].pos);
  place(p, rows, top);
}

static void placed(Page *p, Js v) {
  double y = js_num(js_get(v, "y"), -1), h = js_num(js_get(v, "h"), 0) * p->o.scale;
  p->place = 0, p->next = 0, p->still = 0, p->last.n = 0, p->unshown = 0;
  if (p->rows > p->o.h && (y < 0 || h > p->height + 8)) { flatten(p, 1); return; }  // it grew because there was more room
  int top = y < 0 || y > 1e6 ? 0 : (int)lround(y * p->o.scale), by = p->top - top;
  if (p->trial) p->lift += by;
  p->my += by, p->sy += by, p->top = top;
}

// Chrome's own idea of where the page is and how long it is.
static void layout(Page *p, int top, int height) {
  int was = p->height;
  p->height = height;
  if (!p->tall) { rise(p, top); return; }
  if (p->place) return;
  if (abs(top - p->top) > 2) {  // a script or a link moved it: a little, and the window stays where it is in the picture
    if (abs(top - p->top) < p->o.h / 2) p->bias += top - p->top; else p->goal = top;
    p->top = top, p->still = 0, p->next = 0, p->last.n = 0;
  }
  if (height > was + 8 && p->rows < p->o.max_h) place(p, height < p->o.max_h ? height : p->o.max_h, p->top);
}

static void follow(Page *p) {  // moves the picture when the window nears its end
  int at = window_at(p) - p->top, slack = p->rows - p->o.h, top = -1, moved = atomic_exchange(&g_slot[slot_of(p)].more, p->height > p->rows + 2 ? 1 : 0) >> 1;
  if (moved) p->dir = moved;
  if (p->goal >= 0) {
    if (p->goal >= p->top && p->goal <= p->top + slack) { jump(p, p->goal), p->goal = -1; return; }
    top = p->goal - slack / 5;
    if (clampi(top, 0, p->height - p->rows) == p->top) { jump(p, p->goal), p->goal = -1; return; }
  } else if (p->dir > 0 && at > slack * 6 / 10) top = p->top + at - slack / 5;
  else if (p->dir < 0 && at < slack * 4 / 10) top = p->top + at - slack * 4 / 5;
  else return;
  top = clampi(top, 0, p->height - p->rows);
  if (abs(top - p->top) > 40 || p->goal >= 0) place(p, p->rows, top);
}

static void anchor(Page *p) {  // a link to a place in the page, which Chrome has no reason to scroll to
  if (p->tall && p->press && now_ms() - p->press < PRESS_FOR)
    call(p, K_ANCHOR, "Runtime.evaluate", "%s", "\"returnByValue\":true,\"expression\":\"(()=>{const e=document.querySelector(':target');return e?e.getBoundingClientRect().top+scrollY-(parseFloat(getComputedStyle(e).scrollMarginTop)||0):/^#?(top)?$/.test(location.hash)?0:-1})()\"");
}

static void ask_inner(Page *p) {  // is there a list under the pointer, and which way can it move?
  if (!p->tall || p->asking || p->mx < 0) return;
  p->asking = 1;
  call(p, K_INNER, "Runtime.evaluate", "\"returnByValue\":true,\"expression\":\"(()=>{let r=0;for(let e=document.elementFromPoint(%.1f,%.1f);e&&e!=document.body&&e!=document.documentElement;e=e.parentElement||e.getRootNode().host)"
       "if(e.scrollHeight>e.clientHeight+1&&/auto|scroll/.test(getComputedStyle(e).overflowY))r|=(e.scrollTop>0)|(e.scrollTop+e.clientHeight<e.scrollHeight-1)<<1;return r})()\"", p->mx / p->o.scale, p->my / p->o.scale);
}

static void loaded(Page *p) {
  p->loaded = 1, p->height_at = p->next = 0;
  if (p->last.n) p->still = 0;
}

static void on_event(Page *p, Js method, Js m) {
  if (js_is(method, "Fetch.requestPaused")) fetch_paused(p, m);
  else if (js_is(method, "Page.windowOpen")) link_event(p, js_get(m, "params.url"));
  else if (js_is(method, "Page.frameStartedLoading") || js_is(method, "Page.frameStoppedLoading")) {
    if (js_is(js_get(m, "params.frameId"), p->target)) atomic_store(&g_slot[slot_of(p)].busy, js_is(method, "Page.frameStartedLoading"));
  } else if (js_is(method, "Page.navigatedWithinDocument")) {
    if (is_site(p) && p->ours && js_is(js_get(m, "params.frameId"), p->target)) went(p, js_get(m, "params.url"), 0);
    anchor(p);
  } else if (js_is(method, "Page.frameRequestedNavigation")) {
    if (is_site(p)) return;  // it goes there by itself
    Js frame = js_get(m, "params.frameId");  // a link in a frame from elsewhere moves only that frame, as in any browser
    if (js_is(js_get(m, "params.reason"), "anchorClick") && (!frame.p || !p->target[0] || js_is(frame, p->target))) link_event(p, js_get(m, "params.url")); }
  else if (js_is(method, "Page.frameNavigated")) {
    char url[128];
    if (!p->navigated || js_get(m, "params.frame.parentId").p) return;
    if (is_site(p)) {
      forget_place(p), not_tall(p);
      if (p->rows != p->o.h) p->rows = p->o.h, p->stale = p->inflight, p->last.n = 0, p->unshown = 0, metrics(p);
      Js lost = js_get(m, "params.frame.unreachableUrl");
      went(p, lost.p ? lost : js_get(m, "params.frame.url"), lost.p != NULL);
      p->still = 0, p->next = 0;
      if (!p->ours) p->ours = 1, p->ours_at = now_ms(), call(p, K_IGNORE, "Page.resetNavigationHistory", "%s", "");
      return;
    }
    if (js_ascii(js_get(m, "params.frame.url"), url, sizeof url) > 0 && !strcmp(url, p->url)) {
      if (!p->ours) p->ours = 1, p->ours_at = now_ms(), p->still = 0, p->next = 0, call(p, K_IGNORE, "Page.resetNavigationHistory", "%s", "");
    } else if (p->ours) strike("the page left its own document");  // for a blob:, where Permissions-Policy no longer holds
    return;
  } else if (js_is(method, "Page.loadEventFired")) { if (p->ours) loaded(p); }
  else if (js_is(method, "Page.javascriptDialogOpening")) call(p, K_IGNORE, "Page.handleJavaScriptDialog", "\"accept\":false");
  else if (js_is(method, "Inspector.targetCrashed")) strike(why("the page crashed"));
  else if (js_is(method, "Runtime.exceptionThrown")) count_error(p);
  else if (js_is(method, "Runtime.consoleAPICalled")) {
    Js t = js_get(m, "params.type");
    if (js_is(t, "error") || js_is(t, "assert")) count_error(p);
  } else if (js_is(method, "Log.entryAdded")) { if (js_is(js_get(m, "params.entry.level"), "error")) count_error(p); }
  else return;
  // A page that floods the console would keep this thread busy: stop listening to it.
  if (p->used && p->phase == P_LIVE && !p->quiet && (js_is(method, "Runtime.consoleAPICalled") || js_is(method, "Runtime.exceptionThrown") || js_is(method, "Log.entryAdded"))) {
    int64_t t = now_ms();
    if (t - p->log_at > 1000) p->log_at = t, p->log_n = 0;
    p->log_n += 1 + (int)((m.end - m.p) >> 12);
    if (p->log_n > 500) p->quiet = 1, call(p, K_IGNORE, "Runtime.disable", "%s", ""), call(p, K_IGNORE, "Log.disable", "%s", ""), note("console flood");
  }
}

// ---------------------------------------------------------------- pictures

// Does the tall picture show what was on show? A blinking cursor may differ.
static int same_view(const Page *p, const uint8_t *px, int stride) {
  int off = 0, at = p->lift;
  if (at < 0 || at + p->o.h > p->rows) return 0;
  for (int y = 0; y < p->o.h; y++) {
    const uint8_t *a = p->seen + (size_t)y * p->o.w * 4, *b = px + (size_t)(at + y) * stride;
    if (memcmp(a, b, (size_t)p->o.w * 4)) for (int x = 0; x < p->o.w; x++) off += abs(a[x * 4 + 1] - b[x * 4 + 1]) > 24;
  }
  note("on trial: %d pixels differ", off);
  return off <= p->o.w * p->o.h / 500;
}

// Puts p->last into the panel. 0: the panel has not taken the image before this one yet, try again soon.
static int show(Page *p) {
  int32_t stride, ok = 0;
  atomic_int *closed = &g_slot[slot_of(p)].closed;
  if (atomic_load(closed)) return 0;
  uint8_t *dst = tx_pixels_begin(p->o.panel, p->o.w, p->rows, &stride);
  if (!dst) return 0;
  if (atomic_load(closed)) { tx_pixels_end(p->o.panel, 0); return 0; }  // a later close reaches it through raster_pixels_void
  int i = slot_of(p), fell = 0;
  ok = decode(p, dst, stride, p->rows);
  if (ok && p->trial) ok = !(fell = !same_view(p, dst, stride));
  if (p->rows > p->o.h) raster_pixels_top(p->o.panel, p->top - p->bias);
  tx_pixels_end(p->o.panel, ok);
  p->tries = 0, p->unshown = 0;
  if (fell) flatten(p, 1);
  else if (!ok) p->last.n = 0;  // right after a change of size: the next one fits
  else {
    atomic_fetch_add(&g_slot[i].frames, 1);
    if (p->rows > p->o.h) {
      if (p->trial) free(p->seen), p->seen = NULL, p->busy_n = p->dir = 0;
      atomic_store(&g_slot[i].range, (int64_t)(p->top - p->bias) << 32 | (uint32_t)(p->rows - p->o.h));
      if (p->trial && p->scroll) jump(p, window_at(p) + (int)p->sdy), p->scroll = 0, p->sdx = p->sdy = 0;  // asked for meanwhile
      p->trial = 0, p->tall = 1;
      // Each picture of it costs much: from here on ask whether there is something new. One that always has goes back for good.
      int64_t t = now_ms();
      if (p->input <= p->sent) p->still = 1, p->still_since = t, p->polls = p->confirm = 0;  // else it does not know of the last input yet
      if (t - p->busy_at > 4000) p->busy_at = t, p->busy_n = 0;
      if (t - p->input > 1000 && ++p->busy_n > 9) flatten(p, 2);
    }
    if (p->loaded && p->phase == P_LIVE) {
      set_state(p, TX_WEB_SHOWN);
      if (!p->told) p->told = 1, emit(p, TX_WEB_LOADED, NULL);
    }
  }
  return 1;
}

static void on_picture(Page *p, Js data) {
  if (!data.p || data.end - data.p < 64 || *data.p != '"') {
    // Seen now and then right after a start, and then for ever. Taking pictures of the empty tab first, and all through
    // the change to the page, avoids it as far as we have seen; a new browser cures it.
    // A page that computes before its first paint gives no picture either, so once a page is in, only time tells.
    int64_t t = now_ms();
    p->still = 0;
    if (!p->blank++) p->blank_at = t;
    // A script or style sheet in the page's head that never arrives would leave it blank for ever. The proxy cuts its connections
    // when it is sent a byte: the file has then failed, and the page goes on without it. (Page.stopLoading would end the page too.)
    if (p->ours && p->stopped < 4 && t - p->blank_at > STOP_LOADING && W.life >= 0 && write(W.life, "x", 1) == 1) p->stopped++, p->blank_at = t, note("cut slow files off");
    if (p->navigated ? t - p->blank_at < HANG : p->blank < 8) return;
    if (p->navigated || p->redone++) strike("the page could not be drawn"); else note("no picture, starting again"), stop_browser();
    return;
  }
  p->blank = 0;
  if (!p->mine) {
    if (!p->navigated) page_navigate(p);
    return;
  }
  p->redone = 0;
  const char *s = data.p + 1;
  size_t n = data.end - data.p - 2;
  if (p->last.n == n && !memcmp(p->last.p, s, n) && p->loaded == (atomic_load(&g_slot[slot_of(p)].state) == TX_WEB_SHOWN)) {
    int64_t t = now_ms();
    if (!p->same) p->same = 1, p->height_at = 0;
    if (p->input && t - p->input < INPUT_FOR && !p->tall) {  // the answer to an input can take a frame or three: ask for them quickly
      if (t - p->input < 200) p->next = t + 15;
      return;
    }
    p->still = 1, p->still_since = t, p->polls = 0, p->confirm = p->confirm == 1 ? 2 : 0;
    return;
  }
  p->last.n = 0, buf_add(&p->last, s, n);
  p->unshown = 1, p->still = p->confirm = p->same = 0;
  show(p);
}

// Asked without a picture, Chrome says whether something changed. Taking a picture itself counts as a change, so the first
// answer after one proves nothing: look once more a little later instead of drawing for ever.
static void on_poll(Page *p, int damage) {
  p->polls++;
  if (!damage) return;
  if (p->polls > 1) p->still = p->confirm = 0, p->next = 0;
  else if (!p->confirm) p->confirm = 1, p->confirm_at = now_ms() + (p->tall && now_ms() - p->input < INPUT_FOR ? 0 : 400);
}

static void on_reply(Js m) {
  double id = js_num(js_get(m, "id"), -1);
  if (id < 0 || id > 0x7FFFFFFF) return;
  unsigned u = (unsigned)id, slot = u >> 4 & 15, kind = u & 15;
  if (slot >= SLOTS) return;
  Page *p = &W.page[slot];
  if (!p->used || p->phase == P_NONE || (((u >> 8) - p->since - 1) & 0x7FFFFF) > 0x3FFFFF) return;
  int bad = js_get(m, "error").p != NULL;
  if (bad && kind != K_IGNORE) note("error to %u: %.*s", kind, (int)(m.end - m.p > 300 ? 300 : m.end - m.p), m.p);
  switch (kind) {
    case K_CONTEXT:
      if (js_id(js_get(m, "result.browserContextId"), p->ctx, sizeof p->ctx) < 0) { strike("the browser refused a page"); return; }
      W.ready = 1, p->phase = P_TARGET;
      call(p, K_IGNORE, "Browser.grantPermissions", "\"permissions\":[],\"browserContextId\":\"%s\"", p->ctx);  // refuses all others, so all
      call(p, K_IGNORE, "Browser.setDownloadBehavior", "\"behavior\":\"deny\",\"browserContextId\":\"%s\"", p->ctx);
      call(p, K_TARGET, "Target.createTarget", "\"url\":\"about:blank\",\"browserContextId\":\"%s\",\"width\":%d,\"height\":%d,\"enableBeginFrameControl\":true",
           p->ctx, css(p->o.w, p->o.scale), css(p->o.h, p->o.scale));
      break;
    case K_TARGET:
      if (js_id(js_get(m, "result.targetId"), p->target, sizeof p->target) < 0) { strike("the browser refused a page"); return; }
      p->phase = P_ATTACH;
      call(p, K_ATTACH, "Target.attachToTarget", "\"targetId\":\"%s\",\"flatten\":true", p->target);
      break;
    case K_ATTACH:
      if (js_id(js_get(m, "result.sessionId"), p->sess, sizeof p->sess) < 0) { strike("the browser refused a page"); return; }
      p->phase = P_LIVE;
      page_live(p);
      break;
    case K_GUARD:
      if (bad) strike("the browser refused to block requests"); else p->guarded = 1, p->next = 0;
      break;
    case K_POLL:
      p->inflight = 0;
      if (!bad) { Js d = js_get(m, "result.hasDamage"); on_poll(p, d.p && *d.p == 't'); }
      break;
    case K_SHOT:
      p->inflight = 0;
      if (p->stale) p->stale = 0; else if (!bad) on_picture(p, js_get(m, "result.screenshotData"));
      break;
    case K_WHEEL:
      p->wheel = 0, p->same = 0, p->wheel_at = now_ms();
      ask_inner(p);
      if (p->scroll) p->input = now_ms(), p->still = 0;
      break;
    case K_PLACE: placed(p, js_get(m, "result.result.value")); break;
    case K_INNER: p->asking = 0, atomic_store(&g_slot[slot].inner, (int)js_num(js_get(m, "result.result.value"), 0) & 3); break;
    case K_ANCHOR: {
      double g = js_num(js_get(m, "result.result.value"), -1) * p->o.scale;
      if (p->tall && g >= 0 && g < 1e6) p->goal = clampi((int)lround(g), 0, p->height > p->o.h ? p->height - p->o.h : 0);
      break;
    }
    case K_NAVIGATE:
      // The first address was a file to download, or was refused before it had an answer.
      if (is_site(p) && !p->ours && js_is(js_get(m, "result.errorText"), "net::ERR_ABORTED")) give_up(p, "there is no page behind this link, only a file");
      break;
    case K_HISTORY: {
      if (bad) { p->look_back = now_ms() + 300; break; }  // the page is only just coming
      if (p->zoom > 1) zoomed(p);                          // every page begins at its own size
      int at = (int)js_num(js_get(m, "result.currentIndex"), 0);
      Js was = at > 0 && at < 1000 ? js_at(js_get(m, "result.entries"), at - 1) : (Js){ 0 };
      p->back = was.p && !js_is(js_get(was, "url"), "about:blank") ? (int)js_num(js_get(was, "id"), 0) : 0;
      atomic_store(&g_slot[slot].back, p->back ? at : 0);
      break;
    }
    case K_FIELD: {
      p->field_busy = 0;
      int f = (int)js_num(js_get(m, "result.result.value"), 0);
      atomic_store(&g_slot[slot].field, p->pressed && (f == 1 || f == 2) ? f : 0);
      break;
    }
    case K_SHOWN:
      p->showing = 0, p->still = 0, p->next = 0;
      break;
    case K_LAYOUT: {
      p->layout = 0;
      double h = js_num(js_get(m, "result.cssContentSize.height"), 0), y = js_num(js_get(m, "result.cssVisualViewport.pageY"), 0) * p->o.scale;
      if (h > 0) atomic_store(&g_slot[slot].height, (int)ceil(fmin(h * scale_of(p), 1e6))), layout(p, (int)lround(fmin(y, 1e6)), (int)ceil(fmin(h * p->o.scale, 1e6)));
      break;
    }
  }
}

static void on_message(const char *s, size_t n) {
  if (W.log > 1) note("< %.*s", (int)(n > 260 ? 260 : n), s);
  Js m = { s, s + n }, method = js_get(m, "method"), sess = js_get(m, "sessionId");
  if (!method.p) { on_reply(m); return; }
  for (int i = 0; i < SLOTS; i++) if (W.page[i].used && W.page[i].phase == P_LIVE && js_is(sess, W.page[i].sess)) { on_event(&W.page[i], method, m); return; }
}

static void read_browser(void) {
  for (int budget = 0; W.out >= 0 && budget < 64; budget++) {  // after this many reads, look at the commands again
    if (!buf_room(&W.rx, 1 << 16)) { strike("out of memory"); return; }
    ssize_t n = read(W.out, W.rx.p + W.rx.n, W.rx.cap - W.rx.n - 1);
    if (n < 0) { if (errno == EINTR) continue; if (errno == EAGAIN) break; }
    if (n <= 0) { strike(why(W.ready ? "the browser ended" : "the browser did not start")); return; }
    W.rx.n += n;
    size_t at = 0;
    for (char *z; W.out >= 0 && (z = memchr(W.rx.p + W.scan, 0, W.rx.n - W.scan));) {
      size_t end = z - W.rx.p;
      on_message(W.rx.p + at, end - at);
      if (W.out < 0) return;  // the message ended the browser, and the buffer with it
      at = W.scan = end + 1;
    }
    memmove(W.rx.p, W.rx.p + at, W.rx.n - at);
    W.rx.n -= at, W.scan = W.rx.n;
    if (W.rx.n > MAX_MESSAGE) { strike("the page sent too much"); return; }
  }
  if (!W.rx.n && W.rx.cap > (8u << 20)) buf_free(&W.rx);
}

// ---------------------------------------------------------------- input

static void key(Page *p, const char *more) {
  static const char *const type[] = { "keyDown", "keyUp" };
  for (int i = 0; i < 2; i++) call(p, K_IGNORE, "Input.dispatchKeyEvent", "\"type\":\"%s\",%s", type[i], more);
}

static void send_moves(Page *p) {
  char s[80];
  if (p->move) mouse(p, K_IGNORE, "mouseMoved", p->mx, p->my, p->down ? ",\"button\":\"left\",\"buttons\":1" : "");
  if (p->move) ask_inner(p);
  p->move = 0;
  if (!p->scroll || p->wheel || p->trial || p->place) return;  // one at a time; what comes meanwhile goes with the next
  snprintf(s, sizeof s, ",\"deltaX\":%.2f,\"deltaY\":%.2f", p->sdx / scale_of(p), p->sdy / scale_of(p));
  mouse(p, K_WHEEL, "mouseWheel", p->sx, p->sy, s);
  p->wheel = now_ms(), p->scroll = 0, p->sdx = p->sdy = 0;
}

static void soon(Page *p) {  // the picture will change
  int64_t t = now_ms(), at = p->sent + FRAME_INPUT;
  p->input = t, p->still = 0;
  if (p->next > at) p->next = at;
}

static void button(Page *p, int down) {
  p->down = down;
  mouse(p, K_IGNORE, down ? "mousePressed" : "mouseReleased", p->mx, p->my, down ? ",\"button\":\"left\",\"buttons\":1,\"clickCount\":1" : ",\"button\":\"left\",\"buttons\":0,\"clickCount\":1");
}

static void on_command(const Cmd *c) {
  Page *p = &W.page[c->slot];
  switch (c->op) {
    case C_OPEN: {
      for (int i = 0; i < SLOTS; i++) if (!W.page[i].used && W.page[i].phase == P_LIVE && i != c->slot) {  // take over the empty tab
        uint32_t gen = p->gen;
        *p = W.page[i], p->gen += gen;
        W.page[i] = (Page){ .gen = W.page[i].gen };
      }
      int others = 0;
      for (int i = 0; i < SLOTS; i++) others += i != c->slot && W.page[i].used;
      // Nothing of the page before stays in its way: open connections, lookups, or bytes that one has used up.
      if (!others && W.life >= 0 && write(W.life, "n", 1) < 0) note("the way out does not listen");
      if (c->open->doc->url && W.pid && p->phase != P_NONE) stop_browser();  // a site starts with an empty browser
      p->used = p->visible = p->held = 1, p->o = *c->open, p->zoom = 1;  // held: a press that began before the page was there is none
      free(c->open);
      W.strikes = 0, W.retry = 0;
      break;
    }
    case C_CLOSE:
      page_free(p);
      for (unsigned r = atomic_load(&g_slot[c->slot].ev_r); r != atomic_load(&g_slot[c->slot].ev_w); r++) free(g_slot[c->slot].ev[r % EVENTS].text);
      atomic_store(&g_slot[c->slot].taken, 0);
      break;
    case C_VISIBLE:
      p->visible = c->a != 0;
      if (p->visible) p->still = 0, p->next = 0;
      else if (p->phase == P_LIVE) {  // a press ends here, outside, so that it is no click
        p->mx = p->my = -20, p->move = 1, p->scroll = 0, p->sdx = p->sdy = 0;
        send_moves(p);
        if (p->down) button(p, 0);
        p->press = 0;
      }
      break;
    case C_POINTER: {
      int was = p->held;
      p->held = c->a != 0;
      if (!p->used || p->phase != P_LIVE || !p->visible) return;
      p->mx = c->x < 0 ? -20 : c->x, p->my = c->x < 0 ? -20 : c->y, p->move = 1;  // outside: hover ends, and a held press is no click
      if (c->x >= 0) p->my += c->tall ? p->bias - p->top : p->lift;
      int edge = p->held != was;
      if (p->held ? !p->down && !was && c->x >= 0 : p->down) {
        send_moves(p);
        button(p, p->held);
        p->press = p->held || c->x < 0 ? 0 : now_ms(), p->height_at = now_ms() + 100;  // links: only from the release of a press inside the page
        if (p->press) p->pressed = 1, p->field_n = 4, p->field_at = p->press + 80;
      }
      int still = p->still && p->tall && !edge && !p->down;
      soon(p), p->still = still;  // a tall picture costs more: only once Chrome says that pointing changed something
      break;
    }
    case C_SCROLL:
      if (!p->used || p->phase != P_LIVE || !p->visible) return;
      p->sx = c->x, p->sy = c->y + (c->tall ? p->bias - p->top : p->lift), p->sdx += c->a, p->sdy += c->b, p->scroll = 1;
      soon(p);
      break;
    case C_BACK:
      if (!p->used || p->phase != P_LIVE || !p->back) break;
      call(p, K_IGNORE, "Page.navigateToHistoryEntry", "\"entryId\":%d", p->back);
      p->back = 0, atomic_store(&g_slot[c->slot].back, 0), soon(p);
      break;
    case C_ZOOM:
      p->zoom = c->a;
      if (p->zoom > 1 && (p->tall || p->trial)) flatten(p, 0);
      if (p->used && p->phase == P_LIVE && p->started) zoomed(p), soon(p);
      break;
    case C_TYPE:
      if (p->used && p->phase == P_LIVE && c->text && atomic_load(&g_slot[c->slot].field) == TX_WEB_FIELD_TEXT)
        call_open(p, K_IGNORE, "Input.insertText"), buf_f(&W.tx, "\"text\":"), buf_json(&W.tx, c->text), call_close(), soon(p);
      break;
    case C_KEY:
      if (!p->used || p->phase != P_LIVE || atomic_load(&g_slot[c->slot].field) != TX_WEB_FIELD_TEXT) break;
      key(p, c->a == TX_WEB_ENTER ? "\"key\":\"Enter\",\"code\":\"Enter\",\"windowsVirtualKeyCode\":13,\"text\":\"\\r\"" : "\"key\":\"Backspace\",\"code\":\"Backspace\",\"windowsVirtualKeyCode\":8,\"modifiers\":2");
      p->field_n = 4, p->field_at = now_ms() + 80, soon(p);
      break;
    case C_SHOW:
      if (p->used && p->o.doc && p->o.doc->view) free(p->pending), p->pending = c->text ? strdup(c->text) : NULL;
      break;
    case C_SAVE:
      if (p->used && c->text) free(p->save), p->save = strdup(c->text);
      break;
    case C_INSTALL:
      if (c->a != 0) atomic_store(&g_inst_state, W.inst ? TX_BROWSER_INSTALLING : TX_BROWSER_MISSING), W.inst_at = W.inst ? W.inst_at : -1;
      else if (W.inst) kill(-W.inst, SIGTERM);
      break;
  }
}

// ---------------------------------------------------------------- the download

// The files on disk are compared with the pinned list once per run, beside everything else: it takes about a second.
static void check_start(void) {
  char home[600], dir[600];
  snprintf(home, sizeof home, "HOME=%s", W.root), snprintf(dir, sizeof dir, "T3_WEB_DIR=%s", W.root);
  char *argv[] = { "/usr/bin/bash", "-c", (char *)web_sh, "web.sh", "verify", NULL }, *envp[] = { "PATH=/usr/bin", "LANG=C.UTF-8", home, dir, NULL };
  W.check = spawn(argv, envp, (int[]){ -1, -1, -1, -1, -1, -1 });
  if (W.check < 0) W.check = 0;
}

static int installed(void) { return !access(W.exe, X_OK); }

static void install_start(void) {
  int err[2];
  if (high_pipe(err)) return;
  char home[600], dir[600], url[1200] = "T3=";
  const char *u = getenv("T3_WEB_URL");
  snprintf(home, sizeof home, "HOME=%s", W.root), snprintf(dir, sizeof dir, "T3_WEB_DIR=%s", W.root);
  if (u) snprintf(url, sizeof url, "T3_WEB_URL=%s", u);
  char *argv[] = { "/usr/bin/bash", "-c", (char *)web_sh, "web.sh", "install", NULL };
  char *envp[] = { "PATH=/usr/bin", "LANG=C.UTF-8", home, dir, url, NULL };
  W.inst = spawn(argv, envp, (int[]){ -1, -1, err[1], -1, -1, -1 });
  close(err[1]);
  W.inst_err = err[0], W.inst_text[0] = 0;
  fcntl(W.inst_err, F_SETFL, O_NONBLOCK);
  if (W.inst < 0) W.inst = 0, close_fd(&W.inst_err);
  atomic_store(&g_inst_state, W.inst ? TX_BROWSER_INSTALLING : TX_BROWSER_FAILED);
}

static void read_tail(int fd, char *keep, size_t cap) {  // the last words of a child, on one line
  char s[1024];
  ssize_t n;
  while ((n = read(fd, s, sizeof s)) > 0) {
    size_t have = strlen(keep), add = (size_t)n < cap - 1 ? (size_t)n : cap - 1;
    if (have + add > cap - 1) { size_t cut = have + add - (cap - 1); memmove(keep, keep + cut, have - cut + 1), have -= cut; }
    for (size_t i = 0; i < add; i++) { char c = s[n - add + i]; keep[have + i] = c < 32 || c > 126 ? ' ' : c; }
    keep[have + add] = 0;
  }
}

static void install_step(int64_t t) {
  if (W.check) {
    if (!waitpid(W.check, NULL, WNOHANG)) return;
    W.check = 0;
    if (!installed()) note("the browser on disk was not the pinned one"), atomic_store(&g_inst_state, TX_BROWSER_MISSING);
  }
  if (W.inst_at < 0) { W.inst_at = t; if (installed()) atomic_store(&g_inst_state, TX_BROWSER_READY); else install_start(); }
  if (!W.inst) return;
  char part[700];
  struct stat st;
  snprintf(part, sizeof part, "%s/%s.part", W.root, W.version);
  int64_t have = stat(part, &st) ? 0 : st.st_size;
  if (have) atomic_store(&g_inst_mb, (int)(have / 1000000)), atomic_store(&g_inst_percent, W.bytes ? (int)(have * 100 / W.bytes) : 0);
  int status;
  if (!waitpid(W.inst, &status, WNOHANG)) return;
  read_tail(W.inst_err, W.inst_text, sizeof W.inst_text);
  close_fd(&W.inst_err);
  W.inst = 0;
  int stopped = WIFSIGNALED(status) && WTERMSIG(status) == SIGTERM;
  atomic_store(&g_inst_state, installed() ? TX_BROWSER_READY : stopped ? TX_BROWSER_MISSING : TX_BROWSER_FAILED);
  if (!installed()) fprintf(stderr, "web: the browser was not installed: %s\n", stopped ? "stopped" : W.inst_text);
}

// ---------------------------------------------------------------- the worker

static int64_t page_step(Page *p, int64_t t) {  // returns when it wants to be called again
  if (p->phase != P_LIVE) {
    if (t - p->live_at > START_LIMIT) { strike("the browser did not start in time"); return t; }
    return t + 500;
  }
  if (p->at_new && t >= p->at_next && (unsigned)(atomic_load(&g_slot[slot_of(p)].ev_w) - atomic_load(&g_slot[slot_of(p)].ev_r)) < EVENTS / 2) {
    emit(p, p->at_new == 2 ? TX_WEB_LOST : TX_WEB_AT, p->at), p->at_new = 0, p->at_next = t + 200, p->look_back = t + 100;
  }
  if (p->look_back && t >= p->look_back) p->look_back = 0, call(p, K_HISTORY, "Page.getNavigationHistory", "%s", "");
  if (p->pending && p->loaded && !p->showing) show_picture(p);
  if (p->loaded) ask_field(p, t);
  if (!p->ours) {  // about:blank would flash white
    if (!p->guarded) return t + 250;
    if (is_site(p) && t - p->live_at > LOAD_LIMIT) { give_up(p, "the site does not answer"); return t; }
    if (p->parked && t - p->live_at > STUCK_TAB + p->o.doc->len / 10000) { note("the old tab is stuck"); stop_browser(); return t; }
    if (t - p->live_at > LOAD_LIMIT) { strike("the page did not load"); return t; }
  } else if (!p->loaded && t - p->ours_at > 2000) loaded(p);  // a page can keep its load event from ever coming
  if (p->unshown && !show(p)) return t + (++p->tries < 12 ? 8 : 100);  // nobody takes pictures in standby
  if (p->tall && !p->place && p->last.n) follow(p);  // with the picture of where it is now on show
  if (p->save && p->last.n && !p->place && !p->trial) save_picture(p);
  if (p->inflight) {
    // Now and then a new browser answers its first beginFrame never, or very late. No page is in it yet, so start another.
    if (!p->navigated && !p->parked && !p->redone && t - p->sent > FIRST) { note("no first picture, starting again"), p->redone = 1, stop_browser(); return t; }
    if (t - p->sent > HANG) { strike("the page stopped responding"); return t; }
    return p->sent + (p->navigated ? HANG : FIRST) + 1;
  }
  // Chrome goes on drawing a page whose script hangs. The height comes from the page itself, so it tells.
  if ((p->layout && t - p->layout > HANG) || (p->wheel && t - p->wheel > HANG) || (p->place && t - p->place > HANG)) { strike("the page stopped responding"); return t; }
  if (p->loaded && !p->layout && !p->place && t >= p->height_at) p->layout = t, p->height_at = t + (p->still ? 2000 : 500), call(p, K_LAYOUT, "Page.getLayoutMetrics", "%s", "");
  if (p->place) return t + 1000;  // no picture until it is where it should be
  if (t < p->next) return p->next;
  send_moves(p);
  int fast = p->input && t - p->input < INPUT_FOR;
  p->mine = p->ours;
  if (p->still && !(p->confirm == 1 && t >= p->confirm_at)) call(p, K_POLL, "HeadlessExperimental.beginFrame", "\"interval\":100");
  else call(p, K_SHOT, "HeadlessExperimental.beginFrame", "\"interval\":%d,\"screenshot\":{\"format\":\"png\",\"optimizeForSpeed\":true}", fast ? FRAME_INPUT : FRAME);
  p->inflight = 1, p->sent = t;
  int gap = !p->last.n ? (p->blank < 30 ? 33 : FRAME) : fast ? FRAME_INPUT : p->still && t - p->still_since > SLOW_AFTER ? POLL_SLOW : FRAME;
  p->next = p->next + gap > t ? p->next + gap : t + gap;
  return t + (p->navigated ? HANG : FIRST) + 1;
}

static int step(void) {  // one round; returns the poll timeout in ms
  int64_t t = now_ms(), due = t + 60000;
#define DUE(x) do { int64_t d_ = (x); if (d_ < due) due = d_; } while (0)
  reap();
  for (size_t i = 0; i < sizeof W.dying / sizeof *W.dying; i++) if (W.dying[i]) DUE(t + 50);
  install_step(t);
  if (W.inst) DUE(t + 250);
  if (W.check) DUE(t + 20);

  int open = 0, shown = 0;
  float scale = 0;
  for (int i = 0; i < SLOTS; i++) if (W.page[i].used && atomic_load(&g_slot[i].state) != TX_WEB_FAILED) {
    open++;
    if (W.page[i].visible) shown++, scale = W.page[i].o.scale;
  }
  if (shown) {
    W.hidden_since = 0;
    if (W.pid && W.scale != scale) stop_browser();  // the scale is fixed when Chrome starts
    if (!W.pid) {
      if (!installed()) {
        for (int i = 0; i < SLOTS; i++) if (W.page[i].used) set_state(&W.page[i], TX_WEB_NO_BROWSER);
        DUE(t + 1000);
      } else if (W.check) {}  // looked at again in 20 ms
      else if (t < W.retry) DUE(W.retry);
      else {
        for (int i = 0; i < SLOTS; i++) if (W.page[i].used) set_state(&W.page[i], TX_WEB_STARTING);
        start_browser(scale);
        if (!W.pid) strike("the browser did not start");
        t = now_ms();
      }
    }
    pause_browser(0);
    for (int i = 0; i < SLOTS && W.pid; i++) {
      Page *p = &W.page[i];
      if (!p->used || !p->visible || atomic_load(&g_slot[i].state) == TX_WEB_FAILED) continue;
      if (!p->started) page_start(p);
      if (!p->started) continue;  // its file is gone
      DUE(page_step(p, t));
    }
    if (W.pid && too_busy(t)) strike("the page kept the processor busy");
    if (W.pid) DUE(W.cpu_at + 2000 > t ? W.cpu_at + 2000 : t + 2000);
    if (W.strikes && W.pid && t - W.born > STEADY) W.strikes = 0;
  } else if (W.pid) {
    if (!W.hidden_since) W.hidden_since = t;
    if (t - W.hidden_since >= PAUSE_AFTER) pause_browser(1); else DUE(W.hidden_since + PAUSE_AFTER);
    if (t - W.hidden_since >= W.idle_ms) {
      note("stopped unused, %d pages open", open);
      stop_browser();
      for (int i = 0; i < SLOTS; i++) if (W.page[i].used && atomic_load(&g_slot[i].state) != TX_WEB_FAILED) set_state(&W.page[i], TX_WEB_STARTING);
    } else DUE(W.hidden_since + W.idle_ms);
  }
  flush_tx();
  t = now_ms();
  return due <= t ? 0 : (int)(due - t);
#undef DUE
}

static void *worker(void *arg) {
  (void)arg;
  pthread_setname_np(pthread_self(), "tx-web");
  sigset_t all;
  sigfillset(&all);
  pthread_sigmask(SIG_BLOCK, &all, NULL);  // a write to a dead browser must not end the app
  setpriority(PRIO_PROCESS, (id_t)syscall(SYS_gettid), 10);
  const char *e = getenv("T3_WEB_DIR"), *v = strstr(web_sh, "\nVERSION="), *b = strstr(web_sh, "\nBYTES=");
  if (e && *e) snprintf(W.root, sizeof W.root, "%s", e);
  else snprintf(W.root, sizeof W.root, "%s/3t/web", getenv("HOME") ? getenv("HOME") : "/nonexistent");
  if (v) snprintf(W.version, sizeof W.version, "%.*s", (int)strcspn(v + 9, "\n"), v + 9);
  if (b) W.bytes = atoll(b + 7);
  snprintf(W.exe, sizeof W.exe, "%s/%s/chrome-headless-shell", W.root, W.version);
  if ((e = getenv("T3_WEB_PROXY")) && *e) snprintf(W.node, sizeof W.node, "%s/node", e), snprintf(W.script, sizeof W.script, "%s/proxy.mjs", e);
  else {
    char own[500];
    ssize_t n = readlink("/proc/self/exe", own, sizeof own - 1);
    own[n > 0 ? n : 0] = 0;
    char *end = strrchr(own, '/');
    if (end) *end = 0, snprintf(W.node, sizeof W.node, "%s/core/node", own), snprintf(W.script, sizeof W.script, "%s/core/proxy.mjs", own);
  }
  W.idle_ms = (e = getenv("T3_WEB_IDLE_S")) ? atoll(e) * 1000 : 60000;
  W.cores = (e = getenv("T3_WEB_CORES")) ? strtoul(e, NULL, 16) : pick_cores();
  W.log = (e = getenv("T3_WEB_LOG")) ? atoi(e) : 0;
  snprintf(W.scopes, sizeof W.scopes, "/sys/fs/cgroup/user.slice/user-%d.slice/user@%d.service/app.slice", getuid(), getuid());
  end_orphans();
  atomic_store(&g_inst_state, installed() ? TX_BROWSER_READY : TX_BROWSER_MISSING);
  if (installed()) check_start();
  while (!atomic_load(&g_stop)) {
    unsigned r = atomic_load(&g_r);
    for (; r != atomic_load(&g_w); atomic_store(&g_r, ++r)) on_command(&g_ring[r % RING]), free(g_ring[r % RING].text);
    int wait = step();
    struct pollfd f[5] = { { g_wake, POLLIN, 0 }, { W.out, POLLIN, 0 }, { W.sent < W.tx.n ? W.in : -1, POLLOUT, 0 }, { W.err, POLLIN, 0 }, { W.info, POLLIN, 0 } };
    if (poll(f, 5, wait) <= 0) continue;
    uint64_t n;
    if (f[0].revents && read(g_wake, &n, 8) < 0) {}
    if (f[3].revents) {
      if (f[3].revents & POLLIN) read_tail(W.err, W.errtext, sizeof W.errtext);
      else close_fd(&W.err);
    }
    if (f[4].revents && W.info >= 0) start_proxy();
    if (f[1].revents) read_browser();
  }
  stop_browser();
  if (W.check) kill(-W.check, SIGKILL), waitpid(W.check, NULL, 0), W.check = 0;
  if (W.inst) kill(-W.inst, SIGTERM), waitpid(W.inst, NULL, 0), W.inst = 0, close_fd(&W.inst_err);
  for (size_t i = 0; i < sizeof W.dying / sizeof *W.dying; i++) if (W.dying[i]) waitpid(W.dying[i], NULL, 0), W.dying[i] = 0;
  for (unsigned r = atomic_load(&g_r); r != atomic_load(&g_w); atomic_store(&g_r, ++r)) {
    if (g_ring[r % RING].op == C_OPEN) on_command(&g_ring[r % RING]);
    free(g_ring[r % RING].text);
  }
  for (int i = 0; i < SLOTS; i++) if (W.page[i].used) page_free(&W.page[i]);
  return NULL;
}

// ---------------------------------------------------------------- app thread

static int up(void) {
  if (g_up) return 1;
  if (g_wake < 0 && (g_wake = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK)) < 0) return 0;
  atomic_store(&g_stop, 0);
  g_up = !pthread_create(&g_thread, NULL, worker, NULL);
  return g_up;
}

static int push(Cmd c, int must) {
  unsigned w = atomic_load(&g_w), used = w - atomic_load(&g_r);
  if (!g_up || used >= (must ? RING : RING / 2)) return 0;  // only moves and scrolls are dropped, and only if the worker is stuck
  g_ring[w % RING] = c;
  atomic_store(&g_w, w + 1);
  uint64_t one = 1;
  if (write(g_wake, &one, 8) < 0) {}
  return 1;
}

static int find(int32_t panel) {
  for (int i = 0; i < SLOTS; i++) if (g_app[i].open && g_app[i].panel == panel) return i;
  return -1;
}

static int32_t doc_keep(Doc *d) {
  int32_t id = d->id = atomic_fetch_add(&g_doc_seq, 1) & 0x7FFFFFFF;
  doc_free(atomic_exchange(&g_docs[id % DOCS], d));
  return id;
}

int32_t tx_web_file(const char *path) {
  Doc *d = path && *path == '/' ? calloc(1, sizeof *d) : NULL;
  if (!d || !(d->path = strdup(path))) { free(d); return -1; }
  return doc_keep(d);
}

int32_t tx_web_page(const uint8_t *html, int32_t len) {
  if (!html || len <= 0 || len > MAX_PAGE) return -1;
  Doc *d = calloc(1, sizeof *d);
  if (!d || !(d->bytes = malloc(len))) { free(d); return -1; }
  memcpy(d->bytes, html, len), d->len = len;
  return doc_keep(d);
}

int32_t tx_web_site(const char *url) {
  size_t n = url ? strlen(url) : 0;
  if (!n || n >= MAX_LINK || !is_web(url)) return -1;
  for (size_t i = 0; i < n; i++) if (url[i] < 0x21 || url[i] > 0x7E) return -1;
  Doc *d = calloc(1, sizeof *d);
  if (!d || !(d->url = strdup(url))) { free(d); return -1; }
  return doc_keep(d);
}

int32_t tx_web_view(void) {
  Doc *d = calloc(1, sizeof *d);
  if (!d || !(d->bytes = (uint8_t *)strdup(VIEW))) { free(d); return -1; }
  d->len = (int32_t)strlen(VIEW), d->view = 1;
  return doc_keep(d);
}

static char *percent(const char *s) {
  size_t n = strlen(s);
  char *o = n <= 65536 ? malloc(n * 3 + 1) : NULL, *w = o;
  if (!o) return NULL;
  for (; *s; s++) {
    uint8_t c = (uint8_t)*s;
    if (isalnum(c) || c == '-' || c == '_' || c == '.') *w++ = (char)c;
    else *w++ = '%', *w++ = "0123456789ABCDEF"[c >> 4], *w++ = "0123456789ABCDEF"[c & 15];
  }
  *w = 0;
  return o;
}

int32_t tx_web_open(int32_t panel, int32_t page, const char *theme_json, float scale) {
  int32_t w, h, open = 0, slot = -1, was = find(panel);
  if (page <= 0 || !(scale >= 0.5f && scale <= 4) || raster_panel_size(panel, &w, &h) || !up()) return -1;
  for (int i = 0; i < SLOTS; i++) {
    if (g_app[i].open && i != was) open++;
    if (slot < 0 && !g_app[i].open && !atomic_load(&g_slot[i].taken)) slot = i;  // the lowest: its tab may still be there
  }
  if (open >= MAX_OPEN || slot < 0) return -1;
  Doc *d = atomic_exchange(&g_docs[page % DOCS], NULL), *none = NULL;
  if (d && d->id != page) {
    if (!atomic_compare_exchange_strong(&g_docs[page % DOCS], &none, d)) doc_free(d);
    d = NULL;
  }
  Open *o = d ? malloc(sizeof *o) : NULL;
  if (!o) { doc_free(d); return -1; }
  *o = (Open){ panel, w, h, raster_panel_max(panel), scale, d, theme_json && *theme_json ? percent(theme_json) : NULL };
  if (was >= 0) tx_web_close(panel);
  atomic_store(&g_slot[slot].state, TX_WEB_STARTING);
  atomic_store(&g_slot[slot].height, 0), atomic_store(&g_slot[slot].errors, 0), atomic_store(&g_slot[slot].frames, 0);
  atomic_store(&g_slot[slot].ev_r, 0), atomic_store(&g_slot[slot].ev_w, 0);
  atomic_store(&g_slot[slot].range, 0), atomic_store(&g_slot[slot].pos, 0), atomic_store(&g_slot[slot].inner, 0), atomic_store(&g_slot[slot].more, 0);
  memset(&g_app[slot], 0, sizeof *g_app), g_app[slot].jumps = atomic_load(&g_slot[slot].jumps);
  atomic_store(&g_slot[slot].back, 0), atomic_store(&g_slot[slot].field, 0), atomic_store(&g_slot[slot].busy, 0);
  atomic_store(&g_slot[slot].closed, 0), atomic_store(&g_slot[slot].taken, 1);
  if (!push((Cmd){ .op = C_OPEN, .slot = slot, .open = o }, 1)) { atomic_store(&g_slot[slot].taken, 0), free(o->theme), free(o), doc_free(d); return -1; }
  g_app[slot].open = 1, g_app[slot].panel = panel, g_held[slot] = 0;
  return 0;
}

void tx_web_close(int32_t panel) {
  int s = find(panel);
  if (s < 0) return;
  atomic_store(&g_slot[s].closed, 1), raster_pixels_void(panel);  // from here on no picture of it can appear
  if (push((Cmd){ .op = C_CLOSE, .slot = s }, 1)) g_app[s].open = 0;
}

void tx_web_visible(int32_t panel, int32_t on) {
  int s = find(panel);
  if (s >= 0) push((Cmd){ .op = C_VISIBLE, .slot = s, .a = on != 0 }, 1);
}

// One frame of a tall page: `dy` is what the stick asks for. It starts and ends softly.
static void glide(int s, float dy) {
  int jumps = atomic_load(&g_slot[s].jumps);  // before the range, which is set before it
  int64_t r = atomic_load(&g_slot[s].range);
  float was = g_app[s].v, v = was + (dy - was) * (dy != 0 ? 0.3f : 0.1f);
  if (!r) { g_app[s].v = 0; return; }
  if (dy == 0 && fabsf(v) < 0.4f) v = 0;
  if (jumps != g_app[s].jumps) g_app[s].jumps = jumps, g_app[s].at = (float)atomic_load(&g_slot[s].jump), v = 0;
  float lo = (float)(int)(r >> 32), at = g_app[s].at + v;
  g_app[s].at = at = fminf(fmaxf(at, lo), lo + (float)(uint32_t)r), g_app[s].v = v;
  int pos = (int)lroundf(at), by = pos - atomic_exchange(&g_slot[s].pos, pos);
  tx_panel_window(g_app[s].panel, pos);
  if ((by || v != 0) && atomic_load(&g_slot[s].more)) {  // the worker may have to bring more of the page
    uint64_t one = 1;
    atomic_store(&g_slot[s].more, v > 0 || (v == 0 && by > 0) ? 3 : -1);
    if (write(g_wake, &one, 8) < 0) {}
  }
  if (was != 0 && v == 0 && g_app[s].x >= 0) tx_web_pointer(g_app[s].panel, g_app[s].x, g_app[s].y, g_held[s]);  // something else is under it now
}

void tx_web_pointer(int32_t panel, float x, float y, int32_t down) {
  int s = find(panel);
  if (s < 0 || !isfinite(x) || !isfinite(y) || fabsf(x) > 1e5f || fabsf(y) > 1e5f) return;
  int edge = g_held[s] != (down != 0), tall = atomic_load(&g_slot[s].range) != 0;
  g_app[s].x = x, g_app[s].y = y;
  if (edge) g_app[s].v = 0;
  if (tall && g_app[s].v != 0 && !down && x >= 0) return;  // glide() tells when it is over
  if (push((Cmd){ .op = C_POINTER, .slot = s, .x = x, .y = tall ? y + roundf(g_app[s].at) : y, .a = down != 0, .tall = tall }, edge)) g_held[s] = down != 0;
}

void tx_web_scroll(int32_t panel, float x, float y, float dx, float dy) {
  int s = find(panel);
  if (s < 0 || !isfinite(x) || !isfinite(y) || !isfinite(dx) || !isfinite(dy) || fabsf(dx) > 1e5f || fabsf(dy) > 1e5f || fabsf(x) > 1e5f || fabsf(y) > 1e5f) return;
  int tall = atomic_load(&g_slot[s].range) != 0;
  if (tall && dy != 0 && !(atomic_load(&g_slot[s].inner) & (dy > 0 ? 2 : 1))) glide(s, dy), g_app[s].pushed = 1, dy = 0;
  if (dx != 0 || dy != 0) push((Cmd){ .op = C_SCROLL, .slot = s, .x = x, .y = tall ? y + roundf(g_app[s].at) : y, .a = dx, .b = dy, .tall = tall }, 0);
}

static void push_text(int32_t panel, int op, const char *text) {
  int s = find(panel);
  char *t = s >= 0 && text ? strdup(text) : NULL;
  if (t && !push((Cmd){ .op = op, .slot = s, .text = t }, 1)) free(t);
}

void tx_web_back(int32_t panel) { int s = find(panel); if (s >= 0) push((Cmd){ .op = C_BACK, .slot = s }, 1); }
void tx_web_zoom(int32_t panel, float by) { int s = find(panel); if (s >= 0 && by >= 1 && by <= 4) push((Cmd){ .op = C_ZOOM, .slot = s, .a = by }, 1); }
void tx_web_key(int32_t panel, int32_t key) { int s = find(panel); if (s >= 0) push((Cmd){ .op = C_KEY, .slot = s, .a = (float)key }, 1); }
void tx_web_type(int32_t panel, const char *text) { push_text(panel, C_TYPE, text); }
void tx_web_show(int32_t panel, const char *path) { if (path && *path == '/') push_text(panel, C_SHOW, path); }
void tx_web_save(int32_t panel, const char *path) { if (path && *path == '/') push_text(panel, C_SAVE, path); }

void tx_web_get(int32_t panel, tx_web_info *out) {
  int s = find(panel);
  *out = (tx_web_info){ 0 };
  if (s >= 0 && !g_app[s].pushed) glide(s, 0);
  if (s >= 0) g_app[s].pushed = 0;
  if (s >= 0) *out = (tx_web_info){ atomic_load(&g_slot[s].state), atomic_load(&g_slot[s].height), atomic_load(&g_slot[s].errors), atomic_load(&g_slot[s].frames),
                                     atomic_load(&g_slot[s].back), atomic_load(&g_slot[s].field), atomic_load(&g_slot[s].busy) };
}

int32_t tx_web_event(int32_t panel) {
  int s = find(panel);
  if (s < 0) return TX_WEB_NONE;
  unsigned r = atomic_load(&g_slot[s].ev_r);
  if (r == atomic_load(&g_slot[s].ev_w)) return TX_WEB_NONE;
  free(g_text);
  g_text = g_slot[s].ev[r % EVENTS].text;
  int32_t kind = g_slot[s].ev[r % EVENTS].kind;
  atomic_store(&g_slot[s].ev_r, r + 1);
  return kind;
}

const char *tx_web_text(void) { return g_text ? g_text : ""; }

void tx_web_browser_get(tx_web_browser *out) {
  up();
  const char *b = strstr(web_sh, "\nBYTES=");
  *out = (tx_web_browser){ atomic_load(&g_inst_state), atomic_load(&g_inst_percent), atomic_load(&g_inst_mb), b ? (int32_t)(atoll(b + 7) / 1000000) : 0 };
}

void tx_web_install(int32_t on) { if (up()) push((Cmd){ .op = C_INSTALL, .a = on != 0 }, 1); }

void tx_web_shutdown(void) {
  if (!g_up) return;
  atomic_store(&g_stop, 1);
  uint64_t one = 1;
  if (write(g_wake, &one, 8) < 0) {}
  pthread_join(g_thread, NULL);
  g_up = 0;
  close_fd(&g_wake);
  for (int i = 0; i < SLOTS; i++) {
    for (unsigned r = atomic_load(&g_slot[i].ev_r); r != atomic_load(&g_slot[i].ev_w); r++) free(g_slot[i].ev[r % EVENTS].text);
    atomic_store(&g_slot[i].ev_r, 0), atomic_store(&g_slot[i].ev_w, 0), atomic_store(&g_slot[i].taken, 0);
    g_app[i].open = 0;
  }
  for (int i = 0; i < DOCS; i++) doc_free(atomic_exchange(&g_docs[i], NULL));
  free(g_text), g_text = NULL;
}
