// sim.c: tx.h without a headset. Reads a trace, writes PNGs and a timing log.
//
// Environment
//   T3_SIM_TRACE  trace file. Unset: look ahead for one second and take one shot, "end".
//   T3_SIM_OUT    output directory, created if missing. Default ./sim-out
//   T3_SIM_FAST   1: replay as fast as possible, and wait for every image (repeatable shots).
//                 Unset: real time, images appear when the raster thread is done, late frames count as missed.
//                 Use real time when another thread (network) must keep up with the trace.
//                 Take time from tx_input: time_ns runs ahead of CLOCK_MONOTONIC when fast, and behind after a shot.
//   T3_SIM_SIZE   view size, default 1600x1000.   T3_SIM_GRID=0 hides the 10 degree grid.
//   T3_SIM_PANELS=0  writes only the view, not one picture per panel.
//
// Trace format: one line per moment, "#" starts a comment.
//   <ms> key=value key=value ...
// The time is in ms from the first frame and must not go down. A frame applies every line up to its
// own time. Values stay until changed, so write only what changes.
//   head=, gaze=, aim_l=, aim_r=   one of  yaw,pitch | yaw,pitch,x,y,z | px,py,pz,qx,qy,qz,qw | off
//             degrees, yaw + is right, pitch + is up, metres. Without a position, gaze and aim start
//             at the head and head is at 0,0,0. Angles are in the workspace, not relative to the head.
//   gaze_t=   capture time of the gaze sample in trace ms, for recordings: the sample then goes stale
//             until the next one. "live" (the default) means 18.5 ms before the frame.
//   down=     buttons held, joined by "+": select back talk recenter next prev cancel mode. Empty: none.
//   scroll= scroll_x=   thumbstick, -1..1
//   state=    idle | visible | focused | exit
//   fov=      horizontal view angle of the shots in degrees, default 84. Small values zoom in.
//   shot=     name: write name.png (the view from the head) and name.p<id>.png for every visible panel
//   note=     one word, copied to the timing log
//   hz=       frame rate of the whole replay, default 72
// TX_STATE_EXIT follows the last line, or tx_quit. Start: head 0,0, gaze 0,0, aims off, focused.
//   0    gaze=0,0
//   300  gaze=-28,13 note=cue-0
//   600  shot=looking down=select
//   650  down=
//
// Output: timing.csv (one row per frame), summary.txt, the PNGs. In a view the ring is the gaze, small
// crosses are controller rays. Panels are drawn by order, not depth, and only from the front, as on the headset.
// Build with -DTX_SIM_TEST for a program that tests raster.c and draws a demo scene.
#define _GNU_SOURCE
#include "raster.h"
#include <cairo.h>
#include <errno.h>
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

enum { MAX_PANELS = 64, MAX_VISIBLE = 14, SHOTS = 8, RING = 4096 };
#define RAD (3.14159265358979323846 / 180)

typedef struct { double x, y, z; } V3;
typedef struct { double x, y, z, w; } Q4;
typedef struct { int kind; double v[7]; } Ray;  // kind 0 off, else the number of values given

typedef struct { int used, mark, visible, order; tx_pose pose; float w_m, h_m; int32_t w, h, max_h, rows, top, win; uint8_t *img; } Panel;  // rows, top: of the image; see tx_panel_window

static struct {
  char err[256], out[1024];
  int up, fast, grid, each, vw, vh, quit, ended;
  char *trace, *next;  // the trace text, and the first line not applied yet
  int line;
  double line_ms, hz, fov;
  Ray ray[4];  // head, gaze, aim_l, aim_r
  double gaze_t;  // < 0: live
  uint32_t down, pressed, released, state;
  float scroll, scroll_x;
  char shot[SHOTS][64];
  int shots;
  char note[128];
  V3 origin_p;
  Q4 origin_q;
  int64_t start_ns, paused_ns, frame, wake_ns, cpu0, wall0;
  tx_input in;
  uint64_t frames, missed;
  float cpu[RING];
  Panel panel[MAX_PANELS]; int whole;                  // whole: panels that are no marks
  FILE *log;
} S;

static int fail(const char *fmt, ...) {
  va_list a;
  va_start(a, fmt);
  vsnprintf(S.err, sizeof S.err, fmt, a);
  va_end(a);
  fprintf(stderr, "sim: %s\n", S.err);
  return -1;
}

const char *tx_error(void) { return S.err; }

static int64_t clock_ns(clockid_t c) {
  struct timespec t;
  clock_gettime(c, &t);
  return t.tv_sec * 1000000000LL + t.tv_nsec;
}

// ---------------------------------------------------------------- maths

static V3 add(V3 a, V3 b) { return (V3){ a.x + b.x, a.y + b.y, a.z + b.z }; }
static V3 sub(V3 a, V3 b) { return (V3){ a.x - b.x, a.y - b.y, a.z - b.z }; }
static double dot(V3 a, V3 b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
static Q4 qmul(Q4 a, Q4 b) {
  return (Q4){ a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y, a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
               a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w, a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z };
}
static Q4 qinv(Q4 q) { return (Q4){ -q.x, -q.y, -q.z, q.w }; }
static V3 rot(Q4 q, V3 v) {
  Q4 r = qmul(qmul(q, (Q4){ v.x, v.y, v.z, 0 }), qinv(q));
  return (V3){ r.x, r.y, r.z };
}
static Q4 yaw_pitch(double yaw, double pitch) {
  double y = -yaw * RAD / 2, p = pitch * RAD / 2;
  return qmul((Q4){ 0, sin(y), 0, cos(y) }, (Q4){ sin(p), 0, 0, cos(p) });
}
static V3 pos(const tx_pose *p) { return (V3){ p->px, p->py, p->pz }; }
static Q4 ori(const tx_pose *p) { return (Q4){ p->qx, p->qy, p->qz, p->qw }; }

// A ray of the trace in the workspace as it is now (tx_recenter moves the origin).
static tx_pose resolve(const Ray *r, V3 head) {
  V3 p = head;
  Q4 q = { 0, 0, 0, 1 };
  if (r->kind == 7) {
    p = (V3){ r->v[0], r->v[1], r->v[2] };
    double n = sqrt(r->v[3] * r->v[3] + r->v[4] * r->v[4] + r->v[5] * r->v[5] + r->v[6] * r->v[6]);
    if (n > 1e-6) q = (Q4){ r->v[3] / n, r->v[4] / n, r->v[5] / n, r->v[6] / n };
  } else if (r->kind) {
    if (r->kind == 5) p = (V3){ r->v[2], r->v[3], r->v[4] };
    q = yaw_pitch(r->v[0], r->v[1]);
  }
  p = rot(qinv(S.origin_q), sub(p, S.origin_p));
  q = qmul(qinv(S.origin_q), q);
  return (tx_pose){ p.x, p.y, p.z, q.x, q.y, q.z, q.w };
}

// ---------------------------------------------------------------- trace

static int word_index(const char *s, size_t n, const char *const *names, int count) {
  for (int i = 0; i < count; i++) if (strlen(names[i]) == n && !memcmp(s, names[i], n)) return i;
  return -1;
}

static const char *const STATES[] = { "idle", "visible", "focused", "exit" };
static const char *const BUTTONS[] = { "select", "back", "talk", "recenter", "next", "prev", "cancel", "mode" };
static const char *const RAYS[] = { "head", "gaze", "aim_l", "aim_r" };

static int number(const char *s, double *v) {
  char *e;
  *v = strtod(s, &e);
  return e != s && !*e && isfinite(*v);
}

static int apply_key(const char *key, char *val, int dry) {
  double d;
  int i = word_index(key, strlen(key), RAYS, 4);
  if (i >= 0) {
    Ray r = { 0 };
    if (strcmp(val, "off")) {
      char *save, *t = strtok_r(val, ",", &save);
      for (; t; t = strtok_r(NULL, ",", &save)) if (r.kind >= 7 || !number(t, &r.v[r.kind++])) return -1;
      if (r.kind != 2 && r.kind != 5 && r.kind != 7) return -1;
    }
    S.ray[i] = r;
    return 0;
  }
  if (!strcmp(key, "down")) {
    uint32_t down = 0;
    char *save;
    for (char *t = strtok_r(val, "+", &save); t; t = strtok_r(NULL, "+", &save)) {
      if ((i = word_index(t, strlen(t), BUTTONS, 8)) < 0) return -1;
      down |= 1u << i;
    }
    S.pressed |= down & ~S.down, S.released |= S.down & ~down, S.down = down;
    return 0;
  }
  if (!strcmp(key, "state")) {
    if ((i = word_index(val, strlen(val), STATES, 4)) < 0) return -1;
    S.state = i;
    return 0;
  }
  if (!strcmp(key, "shot")) {
    if (!*val || strchr(val, '/') || strlen(val) >= sizeof S.shot[0]) return -1;
    if (!dry && S.shots == SHOTS) fprintf(stderr, "sim: more than %d shots in one frame, %s dropped\n", SHOTS, val);
    else if (!dry) strcpy(S.shot[S.shots++], val);
    return 0;
  }
  if (!strcmp(key, "note")) {
    size_t n = strlen(S.note);
    snprintf(S.note + n, sizeof S.note - n, "%s%s", n ? " " : "", val);
    return 0;
  }
  if (!strcmp(key, "gaze_t")) {
    if (!strcmp(val, "live")) { S.gaze_t = -1; return 0; }
    if (!number(val, &d) || d < 0) return -1;
    S.gaze_t = d;
    return 0;
  }
  if (!number(val, &d)) return -1;
  if (!strcmp(key, "scroll") && fabs(d) <= 1) S.scroll = (float)d;
  else if (!strcmp(key, "scroll_x") && fabs(d) <= 1) S.scroll_x = (float)d;
  else if (!strcmp(key, "fov") && d >= 1 && d <= 150) S.fov = d;
  else if (!strcmp(key, "hz") && d >= 1 && d <= 1000) S.hz = dry ? d : S.hz;
  else return -1;
  return 0;
}

// Reads one line at S.next into `ms` and, unless peeking, applies its keys. 0 at the end, -1 on error.
static int read_line(int peek, int dry, double *ms) {
  while (*S.next) {
    char buf[1024], *eol = strchrnul(S.next, '\n');
    size_t n = eol - S.next;
    if (n >= sizeof buf) return fail("trace line %d is too long", S.line + 1);
    memcpy(buf, S.next, n);
    buf[n] = 0;
    buf[strcspn(buf, "#\r")] = 0;
    char *save, *t = strtok_r(buf, " \t", &save);
    if (t) {
      if (!number(t, ms)) return fail("trace line %d: \"%s\" is not a time in ms", S.line + 1, t);
      if (peek) return 1;
    }
    S.next = *eol ? eol + 1 : eol;
    S.line++;
    if (!t) continue;
    while ((t = strtok_r(NULL, " \t", &save))) {
      char *eq = strchr(t, '='), shown[80];
      snprintf(shown, sizeof shown, "%s", t);
      if (eq) *eq = 0;
      if (!eq || apply_key(t, eq + 1, dry)) return fail("trace line %d: cannot read \"%s\"", S.line, shown);
    }
    return 1;
  }
  return 0;
}

static void trace_reset(void) {
  S.next = S.trace, S.line = 0;
  S.hz = S.hz > 0 ? S.hz : 72;
  S.fov = 84, S.gaze_t = -1, S.scroll = S.scroll_x = 0, S.state = TX_STATE_FOCUSED;
  S.down = S.pressed = S.released = 0, S.shots = 0, S.note[0] = 0;
  memset(S.ray, 0, sizeof S.ray);
  S.ray[0].kind = S.ray[1].kind = 2;
}

static int trace_load(const char *path) {
  if (!path || !*path) {
    S.trace = strdup("0 gaze=0,0\n1000 shot=end\n");
  } else {
    FILE *f = fopen(path, "rb");
    if (!f) return fail("cannot open trace %s: %s", path, strerror(errno));
    size_t n = 0, cap = 1 << 16, got;
    S.trace = malloc(cap + 1);
    while ((got = fread(S.trace + n, 1, cap - n, f)) > 0) if ((n += got) == cap) S.trace = realloc(S.trace, (cap *= 2) + 1);
    fclose(f);
    S.trace[n] = 0;
  }
  // Dry run: report every mistake before the app starts.
  trace_reset();
  double ms, last = 0;
  int r, lines = 0;
  while ((r = read_line(0, 1, &ms)) > 0) {
    if (ms < last) return fail("trace line %d: time goes back from %g to %g ms", S.line, last, ms);
    last = ms, lines++;
  }
  if (r < 0) return -1;
  if (!lines) return fail("trace %s has no lines", path);
  trace_reset();
  return 0;
}

// ---------------------------------------------------------------- pictures

static const uint8_t *window(const Panel *p) {
  int y = p->win - p->top, most = p->rows - p->h;
  return p->img + (size_t)(y > most ? most : y < 0 ? 0 : y) * p->w * 4;
}

static void sample(const Panel *p, double u, double v, float out[4]) {
  double x = u * p->w - 0.5, y = v * p->h - 0.5;
  int x0 = (int)floor(x), y0 = (int)floor(y);
  float fx = (float)(x - x0), fy = (float)(y - y0);
  for (int c = 0; c < 4; c++) out[c] = 0;
  for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) {
    int xi = x0 + i, yi = y0 + j;
    xi = xi < 0 ? 0 : xi >= p->w ? p->w - 1 : xi;
    yi = yi < 0 ? 0 : yi >= p->h ? p->h - 1 : yi;
    float k = (i ? fx : 1 - fx) * (j ? fy : 1 - fy);
    const uint8_t *t = window(p) + ((size_t)yi * p->w + xi) * 4;
    for (int c = 0; c < 4; c++) out[c] += k * t[c];
  }
}

// Where a ray from o along d meets the front of the panel; u,v run 0..1 from the top left.
static int hit(const Panel *p, V3 o, V3 d, double *u, double *v) {
  Q4 q = ori(&p->pose);
  V3 c = pos(&p->pose), n = rot(q, (V3){ 0, 0, 1 });
  double dn = dot(d, n);
  if (dn > -1e-9 || !(p->w_m > 0) || !(p->h_m > 0)) return 0;
  double t = dot(sub(c, o), n) / dn;
  if (t <= 0) return 0;
  V3 at = sub(add(o, (V3){ d.x * t, d.y * t, d.z * t }), c);
  *u = dot(at, rot(q, (V3){ 1, 0, 0 })) / p->w_m + 0.5;
  *v = 0.5 - dot(at, rot(q, (V3){ 0, 1, 0 })) / p->h_m;
  return *u >= 0 && *u < 1 && *v >= 0 && *v < 1;
}

static int by_order(const void *a, const void *b) {
  int i = *(const int *)a, j = *(const int *)b;
  return S.panel[i].order != S.panel[j].order ? (S.panel[i].order > S.panel[j].order) - (S.panel[i].order < S.panel[j].order) : i - j;
}

static int visible_panels(int ids[MAX_PANELS]) {
  int n = 0;
  for (int i = 0; i < MAX_PANELS; i++) if (S.panel[i].used && S.panel[i].visible) ids[n++] = i;
  qsort(ids, n, sizeof *ids, by_order);
  return n;
}

static int hit_top(const tx_pose *ray, double *u, double *v) {
  int ids[MAX_PANELS], n = visible_panels(ids);
  while (n--) if (S.panel[ids[n]].img && hit(&S.panel[ids[n]], pos(ray), rot(ori(ray), (V3){ 0, 0, -1 }), u, v)) return ids[n];
  return -1;
}

static void write_png(cairo_surface_t *s, const char *fmt, ...) {
  char name[128], path[1200];
  va_list a;
  va_start(a, fmt);
  vsnprintf(name, sizeof name, fmt, a);
  va_end(a);
  snprintf(path, sizeof path, "%s/%s.png", S.out, name);
  cairo_status_t st = cairo_surface_write_to_png(s, path);
  if (st) fail("cannot write %s: %s", path, cairo_status_to_string(st));
  cairo_surface_destroy(s);
}

static int project(const tx_pose *ray, double focal, double *x, double *y) {
  // The ray's far point as seen from the head: exact when it starts at the head, else 1.5 m out.
  V3 d = rot(ori(ray), (V3){ 0, 0, -1.5 });
  V3 e = rot(qinv(ori(&S.in.head)), sub(add(pos(ray), d), pos(&S.in.head)));
  if (e.z > -1e-3) return 0;
  *x = S.vw / 2.0 - e.x / e.z * focal, *y = S.vh / 2.0 + e.y / e.z * focal;
  return 1;
}

static void shoot(const char *name) {
  int W = S.vw, H = S.vh, ids[MAX_PANELS], n = visible_panels(ids);
  double focal = W / 2.0 / tan(S.fov / 2 * RAD), u, v, x, y;
  cairo_surface_t *s = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, W, H);
  uint8_t *px = cairo_image_surface_get_data(s);
  int stride = cairo_image_surface_get_stride(s);
  V3 eye = pos(&S.in.head);
  Q4 q = ori(&S.in.head);
  V3 rx = rot(q, (V3){ 1, 0, 0 }), ry = rot(q, (V3){ 0, 1, 0 }), rz = rot(q, (V3){ 0, 0, 1 });
  for (int j = 0; j < H; j++) for (int i = 0; i < W; i++) {
    float c[4] = { 26, 22, 20, 255 };
#define DIR(px_, py_, d) \
    double a_##d = ((px_) - W / 2.0) / focal, b_##d = -((py_) - H / 2.0) / focal; \
    V3 d = { rx.x * a_##d + ry.x * b_##d - rz.x, rx.y * a_##d + ry.y * b_##d - rz.y, rx.z * a_##d + ry.z * b_##d - rz.z }
    DIR(i + 0.5, j + 0.5, d);
    if (S.grid) {
      double yaw = atan2(d.x, -d.z) / RAD, pitch = atan2(d.y, hypot(d.x, d.z)) / RAD, deg = 1 / (focal * RAD);
      double ey = fabs(yaw - 10 * round(yaw / 10)) * cos(pitch * RAD), ep = fabs(pitch - 10 * round(pitch / 10));
      double axis = (fabs(yaw) < 5 && ey < deg) || (fabs(pitch) < 5 && ep < deg) ? 34 : 14;
      if (ey < deg * 0.7 || ep < deg * 0.7) for (int k = 0; k < 3; k++) c[k] += (float)axis;
    }
    for (int k = 0; k < n; k++) {
      const Panel *p = &S.panel[ids[k]];
      if (!p->img || !hit(p, eye, d, &u, &v)) continue;
      // Average as many texels as this pixel covers, as the compositor's filter would.
      DIR(i + 1.5, j + 0.5, dx);
      DIR(i + 0.5, j + 1.5, dy);
      double u1 = u, v1 = v, u2 = u, v2 = v;
      hit(p, eye, dx, &u1, &v1), hit(p, eye, dy, &u2, &v2);
      double foot = fmax(hypot((u1 - u) * p->w, (v1 - v) * p->h), hypot((u2 - u) * p->w, (v2 - v) * p->h));
      int m = foot <= 1 ? 1 : foot >= 6 ? 6 : (int)ceil(foot);
      float sum[4] = { 0 }, t[4];
      for (int b = 0; b < m; b++) for (int a = 0; a < m; a++) {
        double fa = (a + 0.5) / m - 0.5, fb = (b + 0.5) / m - 0.5;
        sample(p, u + fa * (u1 - u) + fb * (u2 - u), v + fa * (v1 - v) + fb * (v2 - v), t);
        for (int e = 0; e < 4; e++) sum[e] += t[e] / (m * m);
      }
      for (int e = 0; e < 4; e++) c[e] = sum[e] + c[e] * (1 - sum[3] / 255);
    }
    uint8_t *o = px + (size_t)j * stride + i * 4;
    for (int e = 0; e < 3; e++) o[e] = (uint8_t)(c[e] > 255 ? 255 : c[e] + 0.5f);
    o[3] = 255;
  }
  cairo_surface_mark_dirty(s);
  cairo_t *cr = cairo_create(s);
  if ((S.in.valid & TX_GAZE) && project(&S.in.gaze, focal, &x, &y)) {
    cairo_arc(cr, x, y, 9, 0, 6.2832);
    cairo_set_line_width(cr, 5), cairo_set_source_rgb(cr, 0, 0, 0), cairo_stroke_preserve(cr);
    cairo_set_line_width(cr, 2.5), cairo_set_source_rgb(cr, 1, 0.85, 0.1), cairo_stroke(cr);
  }
  for (int k = 0; k < 2; k++) if ((S.in.valid & (k ? TX_AIM_R : TX_AIM_L)) && project(k ? &S.in.aim_r : &S.in.aim_l, focal, &x, &y)) {
    cairo_move_to(cr, x - 7, y), cairo_line_to(cr, x + 7, y), cairo_move_to(cr, x, y - 7), cairo_line_to(cr, x, y + 7);
    cairo_set_line_width(cr, 2), cairo_set_source_rgb(cr, k ? 1 : 0.3, 0.5, k ? 0.3 : 1), cairo_stroke(cr);
  }
  char cap[256], held[96] = "";
  for (int b = 0; b < 8; b++) if (S.in.down >> b & 1) strcat(strcat(held, held[0] ? "+" : ""), BUTTONS[b]);
  snprintf(cap, sizeof cap, "%s  t=%.0f ms  frame %llu  gaze on panel %d  held: %s  fov %.0f  %d panels", name,
           S.frame * 1000.0 / S.hz, (unsigned long long)S.in.frame, S.in.valid & TX_GAZE ? hit_top(&S.in.gaze, &u, &v) : -1,
           held[0] ? held : "-", S.fov, n);
  cairo_select_font_face(cr, "monospace", CAIRO_FONT_SLANT_NORMAL, CAIRO_FONT_WEIGHT_NORMAL);
  cairo_set_font_size(cr, 15);
  cairo_set_source_rgb(cr, 0.65, 0.7, 0.75), cairo_move_to(cr, 10, H - 10), cairo_show_text(cr, cap);
  cairo_destroy(cr);
  write_png(s, "%s", name);
  for (int k = 0; S.each && k < n; k++) {
    Panel *p = &S.panel[ids[k]];
    if (p->img) write_png(cairo_image_surface_create_for_data((uint8_t *)window(p), CAIRO_FORMAT_ARGB32, p->w, p->h, p->w * 4), "%s.p%d", name, ids[k]);
  }
}

// ---------------------------------------------------------------- tx.h

int32_t tx_init(const char *app_name) {
  (void)app_name;
  if (S.up) return 0;
  memset(&S, 0, sizeof S);
  S.origin_q.w = 1;
  S.grid = 1, S.vw = 1600, S.vh = 1000;
  const char *e = getenv("T3_SIM_OUT");
  snprintf(S.out, sizeof S.out, "%s", e && *e ? e : "sim-out");
  if ((e = getenv("T3_SIM_FAST"))) S.fast = *e && *e != '0';
  S.each = !(e = getenv("T3_SIM_PANELS")) || *e != '0';
  if ((e = getenv("T3_SIM_GRID"))) S.grid = *e != '0';
  if ((e = getenv("T3_SIM_SIZE")) && *e && (sscanf(e, "%dx%d", &S.vw, &S.vh) != 2 || S.vw < 16 || S.vh < 16 || S.vw > 8192 || S.vh > 8192))
    return fail("T3_SIM_SIZE must look like 1600x1000");
  if (trace_load(getenv("T3_SIM_TRACE"))) return -1;
  if (mkdir(S.out, 0777) && errno != EEXIST) return fail("cannot create %s: %s", S.out, strerror(errno));
  char path[1200];
  snprintf(path, sizeof path, "%s/timing.csv", S.out);
  if (!(S.log = fopen(path, "w"))) return fail("cannot write %s: %s", path, strerror(errno));
  setvbuf(S.log, NULL, _IOLBF, 0);  // keep the log if the app crashes
  fprintf(S.log, "frame,t_ms,state,valid,down,pressed,released,app_cpu_ms,app_wall_ms,new_images,visible,gaze_panel,gaze_u,gaze_v,missed,note\n");
  if (raster_init()) return fail("raster_init failed");
  S.frame = -1;
  S.up = 1;
  return 0;
}

int32_t tx_poll(tx_input *out) {
  memset(out, 0, sizeof *out);
  if (!S.up) return out->state = TX_STATE_EXIT;
  int64_t period = (int64_t)(1e9 / S.hz);
  if (S.frame < 0) S.start_ns = clock_ns(CLOCK_MONOTONIC);
  S.frame++;
  if (!S.fast) {
    int64_t due = S.start_ns + S.paused_ns + S.frame * period, now = clock_ns(CLOCK_MONOTONIC);
    if (now >= due + period) {
      int64_t late = (now - due) / period;
      S.missed += late, S.frame += late, due += late * period;
    }
    struct timespec t = { due / 1000000000, due % 1000000000 };
    while (clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &t, NULL) == EINTR) {}
  }
  double ms = S.frame * 1000.0 / S.hz, at;
  S.pressed = S.released = 0, S.note[0] = 0;
  int more;
  while ((more = read_line(1, 0, &at)) > 0 && at <= ms + 1e-6) read_line(0, 0, &at);
  if (S.ended || S.quit) S.state = TX_STATE_EXIT;  // one full frame follows the last line, so its shot is taken
  S.ended = more <= 0;

  tx_input *in = &S.in;
  memset(in, 0, sizeof *in);
  int64_t base = S.start_ns;
  in->now_ns = in->time_ns = base + (int64_t)(ms * 1e6);
  in->frame = (uint64_t)S.frame;
  in->state = S.state;
  in->down = S.down, in->pressed = S.pressed, in->released = S.released;
  in->scroll = S.scroll, in->scroll_x = S.scroll_x;
  V3 head = { 0 };
  if (S.ray[0].kind == 5) head = (V3){ S.ray[0].v[2], S.ray[0].v[3], S.ray[0].v[4] };
  if (S.ray[0].kind == 7) head = (V3){ S.ray[0].v[0], S.ray[0].v[1], S.ray[0].v[2] };
  tx_pose *pose[4] = { &in->head, &in->gaze, &in->aim_l, &in->aim_r };
  for (int i = 0; i < 4; i++) {
    *pose[i] = resolve(&S.ray[i], head);
    if (S.ray[i].kind) in->valid |= 1u << i;
  }
  if (in->valid & TX_GAZE) in->gaze_time_ns = S.gaze_t < 0 ? in->time_ns - 18500000 : base + (int64_t)(S.gaze_t * 1e6);
  *out = *in;
  S.wall0 = clock_ns(CLOCK_MONOTONIC), S.cpu0 = clock_ns(CLOCK_THREAD_CPUTIME_ID);
  return (int32_t)in->state;
}

int32_t tx_submit(void) {
  if (!S.up || S.frame < 0) return -1;
  double cpu = (clock_ns(CLOCK_THREAD_CPUTIME_ID) - S.cpu0) / 1e6;
  int64_t t0 = clock_ns(CLOCK_MONOTONIC);
  S.cpu[S.frames++ % RING] = (float)cpu;
  if (S.fast) raster_wait_idle();
  int fresh = 0, ids[MAX_PANELS], shown = visible_panels(ids);
  for (int i = 0; i < MAX_PANELS; i++) {
    Panel *p = &S.panel[i];
    int32_t w, h, stride;
    const uint8_t *img = p->used ? raster_acquire(i, &w, &h, &stride) : NULL;
    if (!img) continue;
    if (!p->img) p->img = malloc((size_t)w * p->max_h * 4);
    p->rows = h, p->top = raster_top(i);
    for (int y = 0; p->img && y < h; y++) memcpy(p->img + (size_t)y * w * 4, img + (size_t)y * stride, (size_t)w * 4);
    raster_release(i);
    fresh++;
  }
  double u = 0, v = 0;
  int on = S.in.valid & TX_GAZE ? hit_top(&S.in.gaze, &u, &v) : -1;
  fprintf(S.log, "%lld,%.2f,%s,%u,%u,%u,%u,%.3f,%.3f,%d,%d,%d,%.3f,%.3f,%llu,%s\n", (long long)S.frame, S.frame * 1000.0 / S.hz,
          STATES[S.in.state & 3], S.in.valid, S.in.down, S.in.pressed, S.in.released, cpu, (t0 - S.wall0) / 1e6, fresh, shown,
          on, on < 0 ? 0 : u, on < 0 ? 0 : v, (unsigned long long)S.missed, S.note);
  if (shown > MAX_VISIBLE) fprintf(stderr, "sim: %d panels visible, the headset shows %d\n", shown, MAX_VISIBLE);
  if (S.shots) {
    int64_t from = clock_ns(CLOCK_MONOTONIC);
    for (int i = 0; i < S.shots; i++) shoot(S.shot[i]);
    S.shots = 0;
    S.paused_ns += clock_ns(CLOCK_MONOTONIC) - from;  // the replay waits while a picture is written
  }
  return 0;
}

void tx_recenter(void) {
  // Head position and yaw become the origin; panels keep their workspace poses and so move with it.
  V3 f = rot(ori(&S.in.head), (V3){ 0, 0, -1 });
  Q4 yaw = yaw_pitch(atan2(f.x, -f.z) / RAD, 0);
  S.origin_p = add(S.origin_p, rot(S.origin_q, pos(&S.in.head)));
  S.origin_q = qmul(S.origin_q, yaw);
}

void tx_quit(void) { S.quit = 1; }
int32_t tx_room(int32_t on) { return on != 0; }

static int cmp_float(const void *a, const void *b) {
  float x = *(const float *)a, y = *(const float *)b;
  return (x > y) - (x < y);
}

void tx_get_stats(tx_stats *out) {
  static float v[RING];
  memset(out, 0, sizeof *out);
  int n = S.frames < RING ? (int)S.frames : RING, ids[MAX_PANELS];
  memcpy(v, S.cpu, n * sizeof *v);
  qsort(v, n, sizeof *v, cmp_float);
  out->frames = S.frames, out->missed = S.missed;
  if (n) out->app_cpu_ms_p50 = v[n / 2], out->app_cpu_ms_p99 = v[n * 99 / 100];
  raster_get_ms(&out->raster_ms_p50, &out->raster_ms_p99);
  out->refresh_hz = (float)S.hz, out->battery = 1;
  out->layers = visible_panels(ids);
  long total = 0, rss = 0;
  FILE *f = fopen("/proc/self/statm", "r");
  if (f) { if (fscanf(f, "%ld %ld", &total, &rss) != 2) rss = 0; fclose(f); }
  out->rss_kb = (uint32_t)(rss * (sysconf(_SC_PAGESIZE) / 1024));
}

void tx_shutdown(void) {
  if (!S.up) return;
  tx_stats s;
  tx_get_stats(&s);
  char line[400], path[1200];
  snprintf(line, sizeof line, "frames %llu  missed %llu  app cpu ms p50 %.3f p99 %.3f  raster ms p50 %.2f p99 %.2f  rss %u KiB  %s\n",
           (unsigned long long)s.frames, (unsigned long long)s.missed, s.app_cpu_ms_p50, s.app_cpu_ms_p99, s.raster_ms_p50,
           s.raster_ms_p99, s.rss_kb, S.fast ? "fast" : "realtime");
  fprintf(stderr, "sim: %s", line);
  snprintf(path, sizeof path, "%s/summary.txt", S.out);
  FILE *f = fopen(path, "w");
  if (f) fputs(line, f), fclose(f);
  raster_shutdown();
  for (int i = 0; i < MAX_PANELS; i++) free(S.panel[i].img);
  fclose(S.log);
  free(S.trace);
  memset(S.panel, 0, sizeof S.panel); S.whole = 0;
  S.trace = NULL, S.log = NULL, S.up = 0;
}

void tx_haptic(int32_t hand, float amplitude, int32_t ms) {
  size_t n = strlen(S.note);
  snprintf(S.note + n, sizeof S.note - n, "%shaptic:%d:%.2f:%d", n ? " " : "", hand, amplitude, ms);
}

static int32_t create(int32_t w_px, int32_t h_px, int mark) {
  if (!mark && S.whole >= 15) return fprintf(stderr, "sim: the headset has 16 panels, and the marks take one\n"), -1;
  for (int i = 0; S.up && i < MAX_PANELS; i++) if (!S.panel[i].used) {
    if (raster_panel_create(i, w_px, h_px)) return -1;
    S.panel[i] = (Panel){ .used = 1, .mark = mark, .w = w_px, .h = h_px, .max_h = h_px, .rows = h_px, .pose = { .qw = 1 } };
    S.whole += !mark; return i;
  }
  return -1;
}
int32_t tx_panel_create(int32_t w_px, int32_t h_px) { return create(w_px, h_px, 0); }
int32_t tx_tall_create(int32_t w_px, int32_t h_px, int32_t max_h) {
  int32_t id = create(w_px, h_px, 0);
  if (id >= 0) raster_panel_tall(id, max_h), S.panel[id].max_h = raster_panel_max(id);
  return id;
}
void tx_panel_window(int32_t id, int32_t y) { if (id >= 0 && id < MAX_PANELS) S.panel[id].win = y; }
int32_t tx_mark_create(int32_t w_px, int32_t h_px) { return create(w_px, h_px, 1); }

void tx_panel_destroy(int32_t id) {
  if (id < 0 || id >= MAX_PANELS || !S.panel[id].used) return;
  raster_panel_destroy(id); S.whole -= !S.panel[id].mark;
  free(S.panel[id].img);
  S.panel[id] = (Panel){ 0 };
}

void tx_panel_place(int32_t id, const tx_pose *pose, float w_m, float h_m, int32_t order, int32_t visible) {
  if (id < 0 || id >= MAX_PANELS || !S.panel[id].used) return;
  Panel *p = &S.panel[id];
  p->pose = *pose, p->w_m = w_m, p->h_m = h_m, p->order = order, p->visible = visible != 0;
}

// ---------------------------------------------------------------- self-test and demo

#ifdef TX_SIM_TEST
static int g_bad;
#if defined(__SANITIZE_ADDRESS__) || defined(__SANITIZE_THREAD__)
enum { SCALE = 10 };  // sanitizers are slow
#else
enum { SCALE = 1 };
#endif
#define CHECK(c) ((c) ? (void)0 : (void)(g_bad++, printf("FAIL line %d: %s\n", __LINE__, #c)))

static const char *LONG_TEXT =
    "The reducer now drops stale acknowledgements instead of retrying them. I moved the lock decision into targeting, "
    "so a blink during the press can no longer pick the neighbouring card.\n\n"
    "\xE6\x97\xA5\xE6\x9C\xAC\xE8\xAA\x9E\xE3\x81\xAE\xE6\x96\x87\xE7\xAB\xA0\xE3\x82\x82\xE6\xAD\xA3\xE3\x81\x97\xE3\x81\x8F\xE6\x8A\x98\xE3\x82\x8A\xE8\xBF\x94\xE3\x81\x95\xE3\x82\x8C\xE3\x81\xBE\xE3\x81\x99\xE3\x80\x82 "
    "\xE4\xB8\xAD\xE6\x96\x87\xEF\xBC\x8C\xED\x95\x9C\xEA\xB5\xAD\xEC\x96\xB4, \xD8\xB3\xD9\x84\xD8\xA7\xD9\x85, \xCE\xB1\xCE\xB2\xCE\xB3 \xE2\x86\x92 \xE2\x9C\x93 \xF0\x9F\x9A\x80\xF0\x9F\x91\xA9\xE2\x80\x8D\xF0\x9F\x92\xBB\xF0\x9F\x87\xB5\xF0\x9F\x87\xB0\n"
    "Bad bytes: \xFF\xFE a\xC3( \xE2\x82 \xF0\x9F\x98 end";
static const char *CODE =
    "fn lock(s: &State, t: i64) -> Option<Slot> {\n"
    "    let g = s.gaze.before(t - 40)?;   // press\n"
    "\tif g.age_ms > 80 { return .None }\n"
    "    s.slots.nearest(g.dir, max: 4.5)\n"
    "}\n"
    "/srv/work/raster-sim/really/long/path/without/any/spaces/that/has/to/break.blood";

static tx_pose face(double yaw, double pitch, double dist) {
  Q4 q = yaw_pitch(yaw, pitch);
  V3 p = rot(q, (V3){ 0, 0, -dist });
  return (tx_pose){ p.x, p.y, p.z, q.x, q.y, q.z, q.w };
}

static uint64_t hash_image(int32_t id) {
  int32_t w, h, stride;
  raster_wait_idle();
  const uint8_t *p = raster_acquire(id, &w, &h, &stride);
  if (!p) return 0;
  uint64_t x = 14695981039346656037u;
  for (int y = 0; y < h; y++) for (int i = 0; i < w * 4; i++) x = (x ^ p[y * stride + i]) * 1099511628211u;
  raster_release(id);
  return x;
}

static long rss_kb(void) { tx_stats s; tx_get_stats(&s); return s.rss_kb; }

static double ms_since(int64_t t) { return (clock_ns(CLOCK_MONOTONIC) - t) / 1e6; }

static void test_layout(void) {
  float one = tx_measure(400, 0, 28, 400, TX_SANS, "x");
  CHECK(one >= 28 && one < 56);
  CHECK(tx_measure(400, 0, 28, 400, TX_SANS, "") == 0 && tx_measure(400, 0, 28, 400, TX_SANS, NULL) == 0);
  CHECK(tx_measure(400, 0, 0, 400, TX_SANS, "x") == 0 && tx_measure(400, 0, NAN, 400, TX_SANS, "x") == 0 && tx_measure(NAN, 0, 28, 400, TX_SANS, "x") == 0);
  CHECK(tx_measure(400, 0, 28, 400, TX_SANS, "a\nb\r\nc") == 3 * one);
  CHECK(tx_measure(400, 0, 28, 400, TX_SANS, "a\n\nb\n") == 4 * one);
  CHECK(tx_measure(400, 2, 28, 400, TX_SANS, "a\nb\nc\nd") == 2 * one);
  CHECK(tx_measure(400, 9, 28, 400, TX_SANS, "a\nb") == 2 * one);
  CHECK(tx_measure(200, 3, 28, 400, TX_SANS, LONG_TEXT) == 3 * one);
  CHECK(tx_measure(400, 0, 28, 400, TX_SANS, "\xF0\x9F\x98\x80 \xE6\xBC\xA2") == one);  // fallback fonts keep the line height
  float four = tx_measure(0, 0, 28, 400, TX_SANS, LONG_TEXT);
  CHECK(four == 4 * one);
  CHECK(tx_measure(0.5f, 0, 28, 400, TX_SANS, "abc") == 3 * one);
  // A long paragraph crosses chunks. The seams must not add lines: count against words that fill lines exactly.
  char *big = malloc(300001);
  for (int i = 0; i < 300000; i++) big[i] = i % 10 == 9 ? ' ' : 'm';
  big[300000] = 0;
  float ten = 0;
  for (float w = 100; !ten; w += 10) if (tx_measure(w, 0, 20, 400, TX_MONO, "mmmmmmmmm mmmmmmmmm") == tx_measure(0, 0, 20, 400, TX_MONO, "m")) ten = w;
  float mono = tx_measure(0, 0, 20, 400, TX_MONO, "m");
  CHECK(tx_measure(ten, 0, 20, 400, TX_MONO, big) == mono * 15000);
  CHECK(tx_measure(ten, 7, 20, 400, TX_MONO, big) == mono * 7);
  CHECK(tx_measure(ten, 700, 20, 400, TX_MONO, big) == mono * 700);
  // Bytes that cut a character at a chunk edge, in a long unbroken CJK line.
  for (int i = 0; i + 3 <= 30000; i += 3) memcpy(big + i, "\xE6\xBC\xA2", 3);
  big[30000] = 0;
  float cjk = tx_measure(28 * 10 + 4, 0, 28, 400, TX_SANS, big);
  CHECK(cjk == one * 1000);
  free(big);
}

static void test_fuzz(int32_t id) {
  unsigned r = 1;
  char s[600];
  for (int k = 0; k < (SCALE > 1 ? 500 : 1500); k++) {
    int n = rand_r(&r) % (int)(sizeof s - 1);
    for (int i = 0; i < n; i++) {
      int c = rand_r(&r);
      s[i] = (char)(k % 3 == 0 ? c % 255 + 1 : k % 3 == 1 ? "a\n\r\t \xF0\x9F\x98\x80\xE2\x80\x8D\xD8\xB3"[c % 15] : ' ' + c % 95);
    }
    s[n] = 0;
    float w = (float)(rand_r(&r) % 400) - 20, size = (float)(rand_r(&r) % 60);
    int lines = rand_r(&r) % 5, open = tx_begin(id, 0x101418FF) == 0;
    float a = tx_text(id, 5, (float)(rand_r(&r) % 300) - 100, w, lines, size, rand_r(&r) % 1100, k & 1, k % 3, 0xFFFFFFFF, s);
    CHECK(a >= 0 && isfinite(a));
    if (open) tx_end(id);
  }
  raster_wait_idle();
}

static void test_lists(int32_t id) {
  // The newest list wins however fast they come, and a refused begin can be retried.
  int32_t ref = tx_panel_create(200, 100);
  int refused = 0;
  for (int k = 0; k <= 5000; k++) {
    char s[32];
    snprintf(s, sizeof s, "count %d", k);
    while (tx_begin(id, 0x000000FF)) { refused++; tx_text(id, 0, 0, 100, 0, 20, 400, 0, 0, 0xFF0000FF, "never seen"); tx_end(id); usleep(50); }
    tx_text(id, 10, 10, 180, 1, 24, 400, TX_SANS, TX_LEFT, 0xFFFFFFFF, s);
    tx_end(id);
  }
  CHECK(tx_begin(ref, 0x000000FF) == 0);
  tx_text(ref, 10, 10, 180, 1, 24, 400, TX_SANS, TX_LEFT, 0xFFFFFFFF, "count 5000");
  tx_end(ref);
  uint64_t a = hash_image(id), b = hash_image(ref);
  CHECK(a && a == b);
  CHECK(hash_image(id) == 0);  // taken once
  printf("  5000 rapid lists: newest shown, %d begins refused and retried\n", refused);
  // Begin twice keeps only the second; drawing outside a list or on a dead id does nothing.
  tx_begin(id, 0xFF0000FF), tx_rect(id, 0, 0, 200, 100, 0, 0x00FF00FF);
  tx_begin(id, 0x000000FF), tx_text(id, 10, 10, 180, 1, 24, 400, TX_SANS, TX_LEFT, 0xFFFFFFFF, "count 5000"), tx_end(id);
  tx_rect(id, 0, 0, 200, 100, 0, 0xFFFFFFFF), tx_end(id), tx_end(-3), tx_rect(99, 0, 0, 1, 1, 0, 1);
  CHECK(tx_begin(-1, 0) == -1 && tx_begin(63, 0) == -1 && tx_begin(1000, 0) == -1);
  CHECK(hash_image(id) == b);
  // Shapes: zero, negative and broken sizes are ignored; odd ones do not crash.
  tx_begin(id, 0x000000FF);
  tx_rect(id, 0, 0, 0, 10, 0, 0xFFFFFFFF), tx_rect(id, 0, 0, -5, 10, 3, 0xFFFFFFFF), tx_rect(id, NAN, 0, 5, 10, 3, 0xFFFFFFFF);
  tx_circle(id, 5, 5, 0, 0xFFFFFFFF), tx_circle(id, 5, 5, INFINITY, 0xFFFFFFFF), tx_stroke(id, 0, 0, 0, 0, 5, 2, 0xFFFFFFFF);
  tx_clip(id, 5, 5, 10, -1), tx_rect(id, 0, 0, 200, 100, 900, 0xFFFFFFFF), tx_clip(id, 0, 0, 0, 0);
  tx_text(id, 10, 10, 180, 1, 24, 400, TX_SANS, TX_LEFT, 0xFFFFFFFF, "count 5000"), tx_end(id);
  CHECK(hash_image(id) == b);
  // The image is premultiplied B,G,R,A.
  tx_begin(id, 0xFF804080), tx_end(id);
  raster_wait_idle();
  int32_t w, h, stride;
  const uint8_t *p = raster_acquire(id, &w, &h, &stride);
  CHECK(p && w == 200 && h == 100 && p[0] == 32 && p[1] == 64 && p[2] == 128 && p[3] == 128);
  tx_begin(id, 0xFF), tx_end(id), raster_wait_idle();
  CHECK(!raster_acquire(id, &w, &h, &stride) && p[2] == 128);  // a held image stays put
  raster_release(id);
  CHECK(raster_acquire(id, &w, &h, &stride) != NULL);
  raster_release(id);
  // Panels die while they are being drawn or recorded.
  for (int k = 0; k < 400; k++) {
    int32_t t = tx_panel_create(300, 300);
    CHECK(t >= 0);
    for (int j = 0; j < 2; j++) tx_begin(t, k), tx_text(t, 0, 0, 300, 0, 22, 400, 0, 0, 0xFFFFFFFF, LONG_TEXT), tx_end(t);
    if (k & 1) tx_begin(t, 0);
    if (k % 7 == 0) usleep(300);
    tx_panel_destroy(t);
  }
  CHECK(tx_panel_create(0, 5) < 0 && tx_panel_create(5, 100000) < 0);
  tx_panel_destroy(ref);
}

static void test_cost(int32_t id) {
  char *msg = malloc(400000), *w = msg;
  for (int i = 0; i < 40; i++) w += sprintf(w, "%d. The worker thread only fills pixels, so the app thread pays for layout alone and nothing else here.\n%s\n", i, i % 4 ? "" : CODE);
  int bytes = (int)(w - msg);
  int64_t t = clock_ns(CLOCK_MONOTONIC);
  tx_measure(880, 0, 27.5f, 450, TX_SANS, "Aa");
  double font = ms_since(t);
  t = clock_ns(CLOCK_MONOTONIC);
  float height = tx_measure(880, 0, 27.5f, 450, TX_SANS, msg);
  double cold = ms_since(t);
  t = clock_ns(CLOCK_MONOTONIC);
  for (int i = 0; i < 100; i++) tx_measure(880, 0, 27.5f, 450, TX_SANS, msg);
  double warm = ms_since(t) / 100;
  printf("  %d byte message, %.0f px tall: new font size %.2f ms, first layout %.2f ms, cached %.4f ms\n", bytes, height, font, cold, warm);
  // Streaming: one more word per frame at the end of a long single paragraph, redrawn each time.
  double worst = 0, sum = 0;
  float p50, p99;
  char *line = malloc(20000);
  int n = 0, frames = 0;
  while (n < 12000) {
    n += sprintf(line + n, "word%d ", frames);
    while (tx_begin(id, 0x14181EFF)) usleep(50);
    t = clock_ns(CLOCK_MONOTONIC);
    tx_text(id, 10, 10, 872, 0, 30, 400, 0, 0, 0xFFFFFFFF, line), tx_end(id);
    double ms = ms_since(t);
    sum += ms, frames++;
    if (ms > worst) worst = ms;
  }
  raster_get_ms(&p50, &p99);
  printf("  streaming to %d bytes: %.3f ms per update, worst %.2f ms; raster p50 %.2f p99 %.2f ms\n", n, sum / frames, worst, p50, p99);
  free(line);
  free(msg);
}

static void test_growth(int32_t id) {
  long at[4];
  char s[64];
  const int steps = 6000 / SCALE;
  for (int round = 0; round < 4; round++) {
    for (int k = 0; k < steps; k++) {
      snprintf(s, sizeof s, "round %d step %d \xF0\x9F\x9A\x80 unique text", round, k);
      if (tx_begin(id, 0xFF)) raster_wait_idle(), tx_begin(id, 0xFF);
      for (int j = 0; j < 4; j++) s[6] = (char)('a' + j), tx_text(id, 0, (float)j * 25, 200, 1, 18, 400 + 100 * (k & 3), k & 1, 0, 0xFFFFFFFF, s);
      tx_end(id);
    }
    raster_wait_idle();
    at[round] = rss_kb();
  }
  printf("  RSS after each %d distinct texts: %ld %ld %ld %ld KiB\n", steps * 4, at[0], at[1], at[2], at[3]);
  CHECK(SCALE > 1 || at[3] - at[1] < 1024);
}

static void draw_card(int32_t id, int i, int hot, int open) {
  static const char *title[6] = { "Fix gaze lock on blink", "Deploy script retries", "\xE6\x97\xA5\xE6\x9C\xAC\xE8\xAA\x9E\xE3\x83\x95\xE3\x82\xA9\xE3\x83\xB3\xE3\x83\x88\xE3\x81\xAE\xE7\xA2\xBA\xE8\xAA\x8D",
                                   "A very long thread title that cannot fit on one line", "Holiday film \xF0\x9F\x8E\xAC", "Release notes" };
  static const char *state[6] = { "WORKING", "NEEDS YOU", "DONE", "FAILED", "WORKING", "OFFLINE" };
  static const uint32_t color[6] = { 0x6FB7FFFF, 0xFFC04DFF, 0x63D68CFF, 0xFF7A70FF, 0x6FB7FFFF, 0x9AA4B0FF };
  if (tx_begin(id, 0)) return;
  tx_rect(id, 4, 4, 468, 300, 22, hot ? 0x26303CFF : 0x1A2028FF);
  tx_stroke(id, 4, 4, 468, 300, 22, hot ? 5 : 2, hot ? 0xBFE0FFFF : 0x39434FFF);
  tx_circle(id, 36, 42, 8, color[i]);
  tx_text(id, 54, 26, 200, 1, 22, 700, TX_SANS, TX_LEFT, color[i], state[i]);
  tx_text(id, 250, 26, 200, 1, 22, 400, TX_SANS, TX_RIGHT, 0x9AA4B0FF, "3t \xC2\xB7 4m");
  float h = tx_text(id, 28, 66, 420, 2, 32, 650, TX_SANS, TX_LEFT, 0xF2F5F8FF, title[i]);
  tx_text(id, 28, 74 + h, 420, 4, 25, 400, TX_SANS, TX_LEFT, 0xC3CCD6FF, LONG_TEXT);
  if (open) tx_rect(id, 4, 292, 468, 12, 6, 0xBFE0FFFF);
  tx_end(id);
}

static void draw_reader(int32_t id, int open, float y) {
  if (tx_begin(id, 0)) return;
  tx_rect(id, 0, 0, 952, 1008, 28, 0x12161CFF);
  char head[64];
  snprintf(head, sizeof head, "Thread %d", open + 1);
  tx_text(id, 40, 28, 872, 1, 40, 700, TX_SANS, TX_LEFT, 0xF2F5F8FF, head);
  tx_clip(id, 0, 100, 952, 880);
  y += 112;
  y += 20 + tx_text(id, 40, y, 872, 0, 30, 400, TX_SANS, TX_LEFT, 0xE4E9EEFF, LONG_TEXT);
  float h = tx_measure(832, 0, 25, 400, TX_MONO, CODE);
  tx_rect(id, 40, y, 872, h + 32, 14, 0x1E252EFF);
  tx_text(id, 60, y + 16, 832, 0, 25, 400, TX_MONO, TX_LEFT, 0xB9E3C6FF, CODE);
  y += h + 52;
  tx_text(id, 40, y, 872, 0, 30, 400, TX_SANS, TX_LEFT, 0xE4E9EEFF, LONG_TEXT);
  tx_clip(id, 0, 0, 0, 0);
  tx_end(id);
}

static void demo(void) {
  int32_t card[6], reader = tx_panel_create(952, 1008), hot = -1, open = 0, shown = -2;
  for (int i = 0; i < 6; i++) card[i] = tx_panel_create(476, 308);
  double deg = 1.5 * 2 * tan(RAD / 2);
  float scroll = 0;
  tx_input in;
  while (tx_poll(&in) != TX_STATE_EXIT) {
    double u, v;
    int on = in.valid & TX_GAZE ? hit_top(&in.gaze, &u, &v) : -1, now = -1;
    for (int i = 0; i < 6; i++) if (on == card[i]) now = i;
    if (in.frame == 0) draw_reader(reader, open, 0);
    if ((in.pressed & TX_SELECT) && now >= 0 && now != open) draw_card(card[open], open, 0, 0), open = now, shown = -2, scroll = 0, draw_reader(reader, open, 0);
    if (in.scroll != 0) scroll += in.scroll * 12, draw_reader(reader, open, scroll);
    if (now != hot || shown == -2) for (int i = 0; i < 6; i++) if (i == now || i == hot || shown == -2) draw_card(card[i], i, i == now, i == open);
    hot = now, shown = now;
    if (in.pressed & TX_RECENTER) tx_recenter();
    if (in.pressed) tx_haptic(1, 0.5f, 20);
    tx_pose at = face(0, 0, 1.5);
    tx_panel_place(reader, &at, (float)(34 * deg), (float)(36 * deg), 0, 1);
    for (int i = 0; i < 6; i++) at = face(i < 3 ? -28 : 28, 13 - 13 * (i % 3), 1.5), tx_panel_place(card[i], &at, (float)(17 * deg), (float)(11 * deg), 1, 1);
    tx_submit();
  }
}

int main(int argc, char **argv) {
  if (tx_init("sim-test")) return 2;
  if (argc > 1 && !strcmp(argv[1], "demo")) {
    demo();
  } else {
    int32_t id = tx_panel_create(200, 100);
    tx_input in;
    tx_poll(&in);
    printf("layout, RSS %ld KiB\n", rss_kb()), test_layout();
    printf("fuzz, RSS %ld KiB\n", rss_kb()), test_fuzz(id);
    printf("lists, RSS %ld KiB\n", rss_kb()), test_lists(id);
    printf("cost, RSS %ld KiB\n", rss_kb()), test_cost(id);
    printf("growth\n"), test_growth(id);
    tx_submit();
    printf(g_bad ? "%d FAILED\n" : "all passed\n", g_bad);
  }
  tx_shutdown();
  return g_bad != 0;
}
#endif
