// Hostile pictures for shim/qr.c.   tests/open/run.sh qr      Drawn straight on: only what is in the picture counts here.
#include "../../shim/qr.c"
typedef struct { int n; char m[180][180]; } grid;
static int bad;
#define SAY(ok, ...) do { int o_ = (ok); printf(o_ ? "ok    " : "FAIL  "), printf(__VA_ARGS__), putchar('\n'), bad |= !o_; } while (0)

static grid load(const char *name, char *text) {
  char path[99], line[2100]; snprintf(path, sizeof path, "fixtures/qr/%s.txt", name);
  FILE *f = fopen(path, "r"); grid g = { 0 };
  if (!f || !fgets(line, sizeof line, f)) exit(2);
  line[strcspn(line, "\n")] = 0; strcpy(text, line);
  while (fgets(g.m[g.n], 180, f)) g.n++;
  fclose(f); return g;
}
static void put(uint8_t *p, int w, const grid *g, int x, int y, int k) {
  for (int j = -4 * k; j < (g->n + 4) * k; j++) for (int i = -4 * k; i < (g->n + 4) * k; i++)
    p[(size_t)(y + j) * w + x + i] = i >= 0 && j >= 0 && i < g->n * k && j < g->n * k && g->m[j / k][i / k] == '#' ? 20 : 235;
}
static double find(const uint8_t *p, int w, int h, char *text) {
  uint8_t *room = malloc((size_t)w * h); struct timespec a, b; text[0] = 0;
  clock_gettime(CLOCK_MONOTONIC, &a); if (!qr_find(p, w, h, room, text)) text[0] = 0;
  clock_gettime(CLOCK_MONOTONIC, &b); free(room); return (b.tv_sec - a.tv_sec) * 1e3 + (b.tv_nsec - a.tv_nsec) / 1e6;
}
// One look as the scan takes it: in the other process, with its limit.
static double look(const uint8_t *p, int w, int h, char *c) {
  reader r; struct timespec a, b; Q.wanted = true;
  if (!reader_open(&r, w, h)) exit(2);
  memcpy((uint8_t *)r.s + PIXELS_AT, p, (size_t)w * h);
  clock_gettime(CLOCK_MONOTONIC, &a); *c = reader_look(&r, Q.round); clock_gettime(CLOCK_MONOTONIC, &b);
  reader_close(&r); return (b.tv_sec - a.tv_sec) * 1e3 + (b.tv_nsec - a.tv_nsec) / 1e6;
}

int main(void) {
  setvbuf(stdout, NULL, _IONBF, 0);
  zx_load(); if (!zx.lib) { puts("no libZXing"); return 2; }
  enum { W = 1920, H = 1080 };
  uint8_t *p = malloc(4096 * 2304); char lan[2100], other[2100], got[QR_TEXT];
  grid a = load("lan", lan), o = load("other", other);
  memset(p, 128, W * H); put(p, W, &a, 1200, 500, 5); find(p, W, H, got); SAY(!strcmp(got, lan), "T3's code alone is read");
  // A poster, a parcel or a phone beside the screen. The wearer looks at T3's code, in the middle.
  int hit = 0, all = 0;
  for (int side = 0; side < 4; side++) {
    memset(p, 128, W * H); put(p, W, &a, 880, 460, 5);
    put(p, W, &o, side == 0 ? 200 : side == 1 ? 1500 : 880, side == 2 ? 60 : side == 3 ? 880 : 460, 5);
    find(p, W, H, got); all++, hit += !strcmp(got, lan);
  }
  SAY(hit == all, "C1: with one other code in the room T3's code is taken in %d of %d places", hit, all);
  memset(p, 128, W * H); put(p, W, &a, 880, 460, 5);
  for (int i = 0; i < 6; i++) put(p, W, &o, 100 + i * 300, 60, 5);
  find(p, W, H, got); SAY(!strcmp(got, lan), "C2: with six other codes above it T3's code is taken");
  // Pictures made to be slow: nothing but the corners of codes, stripes in their proportions, noise.
  char c; const char *names[] = { "corners", "stripes", "noise" };
  for (int kind = 0; kind < 3; kind++) for (int big = 0; big < 2; big++) {
    int w = big ? 4096 : W, h = big ? 2304 : H; uint32_t s = 7;
    for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) {
      int i = x / 2 % 9, j = y / 2 % 9, dark = kind == 0 ? i < 7 && j < 7 && (i == 0 || i == 6 || j == 0 || j == 6 || (i > 1 && i < 5 && j > 1 && j < 5)) : kind == 1 ? (i == 0 || i == 6 || (i > 1 && i < 5)) : ((s = s * 1664525u + 1013904223u) >> 31);
      p[(size_t)y * w + x] = dark ? 20 : 235;
    }
    double ms = look(p, w, h, &c); SAY(c == 'n' && ms < 2600, "C3: %s, %d x %d: one look ends after %.0f ms", names[kind], w, h, ms);
  }
  // How many corners it takes: a printed sheet is enough.
  for (int side = 6; side <= 24; side *= 2) {
    memset(p, 235, W * H);
    for (int y = 0; y < side * 27; y++) for (int x = 0; x < side * 27; x++) {
      int i = x / 3 % 9, j = y / 3 % 9;
      if (i < 7 && j < 7 && (i == 0 || i == 6 || j == 0 || j == 6 || (i > 1 && i < 5 && j > 1 && j < 5))) p[(size_t)(y + 200) * W + x + 500] = 20;
    }
    double ms = look(p, W, H, &c); SAY(c == 'n' && ms < 2600, "C3: %d corners on a sheet: one look ends after %.0f ms", side * side, ms);
  }
  // The next picture is read all the same.
  memset(p, 128, W * H); put(p, W, &a, 1200, 500, 5); look(p, W, H, &c); SAY(c == 'y', "C3: and T3's code is read after that");
  free(p); puts(bad ? "FAILED" : "passed"); return bad;
}
