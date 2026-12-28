// Can the pairing code be read the way the headset sees it?   tests/way/run.sh qr
// It draws a room with a monitor that shows T3's own code (fixtures/qr), seen by a pinhole camera, then spoils the picture,
// and gives it to shim/qr.c. No camera, no real picture. "--picture FILE [CODE]" writes one scene as a PGM for the simulator.
#include "../../shim/qr.c"
#include <math.h>
#include <sys/stat.h>

typedef struct { char text[QR_TEXT]; int n; char m[80][80]; } code;
// Distances in metres, angles in degrees, `across` the view, `code_m` the printed size of the code with its white border.
typedef struct { double dist, yaw, pitch, roll, across, code_m, off_x, off_y, blur, noise, contrast, base; int w, h; } scene;
static const scene PLAIN = { .dist = 0.5, .across = 90, .code_m = 0.045, .blur = 0.6, .noise = 4, .contrast = 170, .base = 40, .w = 1920, .h = 1080 };

static code load(const char *name) {
  code c = { 0 }; char path[256]; snprintf(path, sizeof path, strchr(name, '/') ? "%s" : "fixtures/qr/%s.txt", name);
  FILE *f = fopen(path, "r"); if (!f) { perror(path); exit(2); }
  if (!fgets(c.text, sizeof c.text, f)) exit(2);
  c.text[strcspn(c.text, "\n")] = 0;
  while (c.n < 80 && fgets(c.m[c.n], 80, f)) c.n++;
  fclose(f); return c;
}
static uint32_t seed = 1;
static double rnd(void) { seed = seed * 1664525u + 1013904223u; return (seed >> 8) / 16777216.0; }

// How bright the world is at a point of the monitor's plane, in metres from the code's middle.
static double world(const code *c, double x, double y, double code_m) {
  double k = (c->n + 2) / code_m, u = x * k + c->n / 2.0, v = y * k + c->n / 2.0;
  if (u >= -1 && v >= -1 && u < c->n + 1 && v < c->n + 1) return u >= 0 && v >= 0 && u < c->n && v < c->n && c->m[(int)v][(int)u] == '#' ? 0 : 1;
  if (fabs(x) < 0.3 && fabs(y) < 0.17) {                      // the rest of T3's window: dark, with rows that look like text
    double row = fmod(y + 10, 0.012);
    return row < 0.004 && fmod(x * 31 + floor(y / 0.012) * 0.37 + 100, 1) > 0.3 && fmod(x * 400 + 1000, 1) > 0.35 ? 0.65 : 0.08;
  }
  if (fabs(x) < 0.31 && fabs(y) < 0.18) return 0;              // its frame
  return 0.35 + 0.25 * sin(x * 3) * cos(y * 4) + (fmod(x * 6 + 100, 1) < 0.1 ? 0.15 : 0);   // the wall
}

static void draw(const code *c, scene s, uint8_t *out) {
  double f = s.w / 2.0 / tan(s.across * M_PI / 360), a = s.yaw * M_PI / 180, b = s.pitch * M_PI / 180, r = s.roll * M_PI / 180;
  double X[3] = { cos(a), 0, sin(a) }, Y[3] = { sin(a) * sin(b), cos(b), -cos(a) * sin(b) };   // the plane's own axes, z away from the eye
  double N[3] = { X[1] * Y[2] - X[2] * Y[1], X[2] * Y[0] - X[0] * Y[2], X[0] * Y[1] - X[1] * Y[0] };
  float *p = calloc((size_t)s.w * s.h, sizeof *p), *q = calloc((size_t)s.w * s.h, sizeof *q);
  for (int y = 0; y < s.h; y++) for (int x = 0; x < s.w; x++) {
    double sum = 0;
    for (int i = 0; i < 9; i++) {
      double px = (x + (i % 3 + .5) / 3 - s.w / 2.0) / f - s.off_x, py = (y + (i / 3 + .5) / 3 - s.h / 2.0) / f - s.off_y;
      double d[3] = { px * cos(r) + py * sin(r), -px * sin(r) + py * cos(r), 1 };
      double t = s.dist * N[2] / (d[0] * N[0] + d[1] * N[1] + d[2] * N[2]), h[3] = { d[0] * t, d[1] * t, d[2] * t - s.dist };
      sum += t > 0 ? world(c, h[0] * X[0] + h[1] * X[1] + h[2] * X[2], h[0] * Y[0] + h[1] * Y[1] + h[2] * Y[2], s.code_m) : 0;
    }
    p[y * s.w + x] = sum / 9;
  }
  int rad = (int)ceil(3 * s.blur); double g[64], tot = 0;
  for (int i = -rad; i <= rad; i++) tot += g[i + rad] = s.blur > 0 ? exp(-i * i / (2 * s.blur * s.blur)) : 1;
  for (int pass = 0; pass < 2; pass++) {
    for (int y = 0; y < s.h; y++) for (int x = 0; x < s.w; x++) {
      double v = 0;
      for (int i = -rad; i <= rad; i++) {
        int xx = pass ? x : x + i, yy = pass ? y + i : y;
        xx = xx < 0 ? 0 : xx >= s.w ? s.w - 1 : xx; yy = yy < 0 ? 0 : yy >= s.h ? s.h - 1 : yy;
        v += g[i + rad] * p[yy * s.w + xx];
      }
      q[y * s.w + x] = v / tot;
    }
    float *t = p; p = q; q = t;
  }
  for (int i = 0; i < s.w * s.h; i++) {
    double v = s.base + s.contrast * p[i] + s.noise * (rnd() + rnd() + rnd() + rnd() - 2) * 1.7;
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  free(p); free(q);
}

static int bad;
static bool sees(const code *c, scene s, double *ms) {
  size_t n = (size_t)s.w * s.h; uint8_t *g = malloc(n), *room = malloc(n); char text[QR_TEXT] = "";
  draw(c, s, g);
  struct timespec a, b; clock_gettime(CLOCK_MONOTONIC, &a);
  bool ok = qr_find(g, s.w, s.h, room, text);
  clock_gettime(CLOCK_MONOTONIC, &b); if (ms) *ms = (b.tv_sec - a.tv_sec) * 1e3 + (b.tv_nsec - a.tv_nsec) / 1e6;
  free(g); free(room);
  if (ok && strcmp(text, c->text)) { printf("WRONG TEXT\n"); bad = 1; return false; }
  return ok;
}
static double module_px(const code *c, scene s) { return s.w / 2.0 / tan(s.across * M_PI / 360) * s.code_m / s.dist / (c->n + 2); }

int main(int argc, char **argv) {
  code lan = load("lan"), hosted = load("hosted"), tail = load("tailnet"), other = load("other");
  if (argc >= 3 && !strcmp(argv[1], "--picture")) {
    code own = argc > 3 ? load(argv[3]) : lan;
    scene s = PLAIN; s.yaw = 20; s.w = 1280; s.h = 720; s.dist = 0.35;
    uint8_t *g = malloc((size_t)s.w * s.h); draw(argc > 3 ? &own : &lan, s, g);
    FILE *f = fopen(argv[2], "wb"); fprintf(f, "P5 %d %d 255\n", s.w, s.h); fwrite(g, 1, (size_t)s.w * s.h, f); return fclose(f);
  }
  zx_load();
  if (!zx.lib) { printf("libZXing.so.4 is not here\n"); return 2; }
#define MUST(name, code, ...) do { scene s = PLAIN; __VA_ARGS__; double ms; bool ok = sees(code, s, &ms); \
    printf("%-46s %4.1f px per module  %5.0f ms  %s\n", name, module_px(code, s), ms, ok ? "read" : "NOT READ"); if (!ok) bad = 1; } while (0)
  MUST("straight on, half a metre", &lan);
  MUST("a longer link", &hosted, s.dist = 0.4);
  MUST("tailnet link", &tail);
  MUST("monitor turned 35 degrees", &lan, s.yaw = 35);
  MUST("turned 45, tipped 15, head tilted 12", &lan, s.yaw = 45; s.pitch = 15; s.roll = 12; s.dist = 0.35);
  MUST("at the edge of the view", &lan, s.off_x = 0.65; s.off_y = -0.3; s.dist = 0.35);
  MUST("near", &lan, s.dist = 0.15);
  MUST("out of focus", &lan, s.blur = 1.6; s.dist = 0.35);
  MUST("dark and noisy, as grey tracking cameras are", &lan, s.contrast = 45; s.base = 8; s.noise = 7; s.dist = 0.35);
  MUST("a bright room that washes it out", &lan, s.contrast = 55; s.base = 190; s.noise = 5; s.dist = 0.4);
  MUST("a grey 640 x 480 camera, near", &lan, s.w = 640; s.h = 480; s.dist = 0.15);
  MUST("a large code from across the desk", &lan, s.dist = 1.2; s.code_m = 0.12);
  scene none = PLAIN; code blank = lan; memset(blank.m, '.', sizeof blank.m);
  if (sees(&blank, none, NULL)) { printf("a code was seen where there is none\n"); bad = 1; }
  if (!sees(&other, none, NULL)) { printf("another code was not read; the app is to refuse it, not this\n"); bad = 1; }
  // Not a pass or fail, but what to tell the wearer: how far away a 4.5 cm code may be.
  double far_c = 0; for (double d = 0.3; d < 2; d += 0.05) { scene s = PLAIN; s.dist = d; if (sees(&lan, s, NULL)) far_c = d; }
  scene f = PLAIN; f.dist = far_c; printf("farthest for a 45 mm code in a 90 degree view of 1920 pixels: %.2f m (%.1f px per module)\n", far_c, module_px(&lan, f));

  // The thread: started, read once, stopped; no text stays behind.
  char dir[] = "/tmp/threet-qr-XXXXXX", pic[64]; if (!mkdtemp(dir)) return 2;
  snprintf(pic, sizeof pic, "%s/room.pgm", dir);
  scene s = PLAIN; s.w = 1280; s.h = 720; s.dist = 0.35; uint8_t *g = malloc((size_t)s.w * s.h); draw(&lan, s, g);
#define WAIT(cond) ({ int k = 0; while (!(cond) && k++ < 500) usleep(10000); (cond); })
#define CHECK(what, cond) do { bool ok = (cond); printf("%-60s %s\n", what, ok ? "ok" : "FAILED"); if (!ok) bad = 1; } while (0)
  setenv("T3_SIM_QR", "/nonexistent", 1);
  tx_qr_start(); CHECK("no camera is said", WAIT(tx_qr_state() == TX_QR_NO_CAMERA)); tx_qr_stop();
  setenv("T3_SIM_QR", pic, 1);
  FILE *o = fopen(pic, "wb"); fprintf(o, "P5 %d %d 255\n", s.w, s.h); for (int i = 0; i < s.w * s.h; i++) fputc(1, o); fclose(o);
  tx_qr_start(); CHECK("a black picture is said", WAIT(tx_qr_state() == TX_QR_DARK));
  CHECK("nothing to take yet", !*tx_qr_take());
  char tmp[80]; snprintf(tmp, sizeof tmp, "%s.new", pic);
  o = fopen(tmp, "wb"); fprintf(o, "P5 %d %d 255\n", s.w, s.h); fwrite(g, 1, (size_t)s.w * s.h, o); fclose(o); rename(tmp, pic);
  CHECK("the code is found", WAIT(tx_qr_state() == TX_QR_FOUND));
  CHECK("its text is right", !strcmp(tx_qr_take(), lan.text));
  CHECK("it is given once", !*tx_qr_take());
  CHECK("and is seen again while it is in view", WAIT(tx_qr_state() == TX_QR_FOUND));
  struct timespec a, b; clock_gettime(CLOCK_MONOTONIC, &a); tx_qr_stop(); clock_gettime(CLOCK_MONOTONIC, &b);
  CHECK("stop returns at once", (b.tv_sec - a.tv_sec) * 1000000000ll + b.tv_nsec - a.tv_nsec < 2000000);
  char left = 0; for (size_t i = 0; i < sizeof Q.text; i++) left |= Q.text[i];
  usleep(400000); for (size_t i = 0; i < sizeof Q.text; i++) left |= Q.text[i];
  CHECK("no text is kept after stop", !left && tx_qr_state() == TX_QR_OFF);
  for (int i = 0; i < 200; i++) { tx_qr_start(); if (i % 3) tx_qr_stop(); }
  tx_qr_start(); CHECK("many starts and stops end well", WAIT(tx_qr_state() == TX_QR_FOUND)); tx_qr_stop();
  unlink(pic); rmdir(dir); free(g);
  printf(bad ? "qr: FAILED\n" : "qr: ok\n");
  return bad;
}
