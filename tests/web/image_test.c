// Pictures through image.c and the raster thread, in the simulator with the headset's own decoder. FILES holds what image.sh made.
#include "tx.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <dirent.h>

static int bad;
#define CHECK(c, ...) do { int ok_ = !!(c); bad += !ok_; printf("%s  ", ok_ ? "ok  " : "FAIL"), printf(__VA_ARGS__), printf("\n"); } while (0)
static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; }
static double worst;
static void took(double t) { t = now() - t; if (t > worst) worst = t; }
static tx_input in;
static void frame(void) { tx_poll(&in); tx_submit(); }

static int32_t load(const char *name, int w, int h) {
  char path[600];
  snprintf(path, sizeof path, "%s/%s", getenv("FILES"), name);
  double t = now();
  int32_t r = tx_image_load(path, w, h);
  took(t);
  return r;
}
static int32_t wait_for(int32_t id, int32_t *w, int32_t *h) {
  int32_t r = 0;
  for (double t = now(); !r && now() - t < 20000;) { double c = now(); r = tx_image_get(id, w, h); took(c); if (!r) frame(); }
  return r;
}

int main(void) {
  if (tx_init("image-test")) return 2;
  int32_t panel = tx_panel_create(900, 560), w, h;
  tx_pose at = { 0, 0, -1.5f, 0, 0, 0, 1 };
  static const struct { const char *name; int32_t w, h; } good[] = {  // fitted into 900 x 560
    { "big.png", 896, 560 }, { "small.png", 40, 30 }, { "photo.jpg", 900, 506 }, { "turned.jpg", 315, 560 }, { "a.webp", 0, 0 }, { "a.gif", 0, 0 }, { "a.svg", 0, 0 }, { "sixteen.png", 60, 30 } };
  for (size_t i = 0; i < sizeof good / sizeof *good; i++) {
    double t = now();
    int32_t id = load(good[i].name, 900, 560), r = wait_for(id, &w, &h);
    CHECK(r == 1 && (good[i].w ? abs(w - good[i].w) <= 1 && abs(h - good[i].h) <= 1 : w > 0 && w <= 900 && h > 0 && h <= 560), "%s: %d, %dx%d, %.0f ms", good[i].name, r, w, h, now() - t);
    tx_begin(panel, 0x000000FF), tx_image(panel, id, 0, 0), tx_end(panel);
    tx_image_free(id);  // the list still holds it
    tx_panel_place(panel, &at, 0.9f, 0.56f, 0, 1);
    for (int k = 0; k < 12; k++) frame();
  }
  static const char *const no[] = { "missing.png", "empty.png", "text.png", "cut.png", "bomb.png", "folder", "leak.svg" };
  for (size_t i = 0; i < sizeof no / sizeof *no; i++) {
    double t = now();
    int32_t r = wait_for(load(no[i], 900, 560), &w, &h);
    if (!strcmp(no[i], "cut.png") || !strcmp(no[i], "leak.svg")) printf("      %s: %d, %dx%d, %.0f ms (either will do)\n", no[i], r, w, h, now() - t);
    else CHECK(r < 0 && !w && !h, "%s cannot be shown, %.0f ms", no[i], now() - t);
  }
  CHECK(tx_image_load("relative.png", 10, 10) < 0 && tx_image_load("/x.png", 0, 10) < 0 && tx_image_load("/x.png", 10, 5000) < 0, "bad calls are refused");
  int32_t ids[40], n = 0;
  while (n < 40 && (ids[n] = load("small.png", 100, 100)) > 0) n++;
  CHECK(tx_image_get(12345, &w, &h) < 0, "an unknown handle");
  for (int i = 0; i < n; i++) if (i % 2) tx_image_free(ids[i]);
  int ready = 0;
  for (int i = 0; i < n; i += 2) ready += wait_for(ids[i], &w, &h) == 1, tx_image_free(ids[i]);
  CHECK(n > 8 && ready == (n + 1) / 2, "%d at once, every second one freed meanwhile, %d came", n, ready);
  load("photo.jpg", 900, 560), usleep(30000);
  double t = now();
  tx_image_shutdown();
  CHECK(now() - t < 300, "shut down in %.0f ms while one was being decoded", now() - t);
  tx_stats s;
  tx_get_stats(&s);
  CHECK(worst < 0.5, "worst call on the app thread %.3f ms; %llu of %llu frames missed; %u KiB", worst, (unsigned long long)s.missed, (unsigned long long)s.frames, s.rss_kb);
  tx_shutdown();
  printf(bad ? "%d FAILED\n" : "passed\n", bad);
  return bad != 0;
}
