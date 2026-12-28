// demo: six cards and a reader at the SPEC geometry; the looked-at card gets an outline.
//   demo [seconds] [churn]     churn N redraws the reader every N frames (default 72, 0 = never)
//                              churn -1 shows no panels at all, the baseline for `make validate`
// Gaze when valid, head pointing otherwise; SELECT fills the reader; BACK clears it; MODE forces head pointing.
// The outline is its own panel, moved with tx_panel_place, so it follows the eye without a redraw.
#include <math.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "tx.h"

#define DEG 0.017453293f
#define DIST 1.5f
#define PPD 30                 // pixels per degree
#define CW 17
#define CH 11
#define RW 34
#define RH 36
#define PAD 1                  // degrees of outline panel around a card
#define SLACK 1.0f             // degrees outside a card that still count as looking at it

static const float YAW[6] = { -28, -28, -28, 28, 28, 28 }, PITCH[6] = { 13, 0, -13, 13, 0, -13 };
static const char *TITLE[6] = { "Rename the exporter", "Fix flaky login test", "Rewrite the parser", "Upgrade the runtime", "Search is slow", "Write release notes" };
static const char *STATE[6] = { "WORKING", "NEEDS YOU", "DONE", "FAILED", "IDLE", "OFFLINE" };
static const uint32_t COLOR[6] = { 0x5BA8FFFF, 0xFFC24BFF, 0x5FD38DFF, 0xFF6B6BFF, 0x9AA4B2FF, 0x6B7280FF };

static volatile sig_atomic_t stop;
static void on_signal(int s) { (void)s; stop = 1; }

// A panel at (yaw right, pitch up) degrees, facing the origin.
static tx_pose at(float yaw, float pitch) {
  float y = -yaw * DEG / 2, p = pitch * DEG / 2;
  return (tx_pose){ DIST * sinf(yaw * DEG) * cosf(pitch * DEG), DIST * sinf(pitch * DEG), -DIST * cosf(yaw * DEG) * cosf(pitch * DEG),
                    cosf(y) * sinf(p), sinf(y) * cosf(p), -sinf(y) * sinf(p), cosf(y) * cosf(p) };
}
static float size(float deg) { return 2 * DIST * tanf(deg * DEG / 2); }

static void axis(const tx_pose *q, int i, float v[3]) {      // column i of the rotation matrix
  float x = q->qx, y = q->qy, z = q->qz, w = q->qw;
  float m[3][3] = { { 1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y) }, { 2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x) }, { 2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y) } };
  memcpy(v, m[i], 12);
}
static float dot(const float a[3], const float b[3]) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

// The card under the ray, or -1.
static int hit(const tx_pose *ray, const tx_pose cards[6]) {
  float d[3]; axis(ray, 2, d); for (int i = 0; i < 3; i++) d[i] = -d[i];
  for (int c = 0; c < 6; c++) {
    float x[3], y[3], n[3], r[3] = { ray->px - cards[c].px, ray->py - cards[c].py, ray->pz - cards[c].pz };
    axis(&cards[c], 0, x); axis(&cards[c], 1, y); axis(&cards[c], 2, n);
    float dn = dot(d, n); if (dn > -1e-3f) continue;
    float t = -dot(r, n) / dn; if (t < 0) continue;
    float h[3] = { r[0] + t * d[0], r[1] + t * d[1], r[2] + t * d[2] };
    if (fabsf(dot(h, x)) < size(CW + 2 * SLACK) / 2 && fabsf(dot(h, y)) < size(CH + 2 * SLACK) / 2) return c;
  }
  return -1;
}

static void draw_card(int id, int i) {
  const int w = CW * PPD, h = CH * PPD;
  if (tx_begin(id, 0)) return;
  tx_rect(id, 0, 0, w, h, 24, 0x1B2028FF);
  tx_circle(id, 38, 42, 9, COLOR[i]);
  tx_text(id, 60, 24, w - 84, 1, 26, 600, TX_SANS, TX_LEFT, COLOR[i], STATE[i]);
  tx_text(id, 26, 74, w - 52, 2, 38, 600, TX_SANS, TX_LEFT, 0xF2F4F8FF, TITLE[i]);
  tx_text(id, 26, 178, w - 52, 3, 28, 400, TX_SANS, TX_LEFT, 0xAEB7C4FF, "The last meaningful change goes here, in one or two short sentences.");
  tx_end(id);
}

static void draw_reader(int id, int open, const tx_input *in) {
  const int w = RW * PPD, h = RH * PPD; char s[1200]; tx_stats t; tx_get_stats(&t);
  if (tx_begin(id, 0)) return;
  tx_rect(id, 0, 0, w, h, 32, 0x14181FFF);
  tx_text(id, 44, 36, w - 88, 1, 44, 600, TX_SANS, TX_LEFT, 0xF2F4F8FF, open < 0 ? "Look at a card, press the trigger" : TITLE[open]);
  snprintf(s, sizeof s, "frame %llu  missed %llu  %.0f Hz\napp %.2f / %.2f ms   raster %.1f / %.1f ms\nlayers %u   memory %u MiB   battery %.0f%%\n%s   buttons %02x   scroll %.2f",
           (unsigned long long)t.frames, (unsigned long long)t.missed, t.refresh_hz, t.app_cpu_ms_p50, t.app_cpu_ms_p99, t.raster_ms_p50, t.raster_ms_p99,
           t.layers, t.rss_kb / 1024, t.battery * 100, in->valid & TX_GAZE ? "gaze" : in->valid & TX_HEAD ? "head" : "no tracking", in->down, in->scroll);
  tx_text(id, 44, 120, w - 88, 0, 28, 400, TX_MONO, TX_LEFT, 0xAEB7C4FF, s);
  tx_text(id, 44, 330, w - 88, 0, 32, 400, TX_SANS, TX_LEFT, 0xE3E7EEFF,
          "This is body text at the size the reader uses. It should be easy to read without leaning in, and it should not shimmer when you move your head.\n\n"
          "Six cards sit around it, three on each side. Nothing moves while you look around. The card you look at gets an outline within two frames.");
  tx_end(id);
}

int main(int argc, char **argv) {
  setvbuf(stdout, 0, _IOLBF, 0);
  double secs = argc > 1 ? atof(argv[1]) : 15; int churn = argc > 2 ? atoi(argv[2]) : 72;
  signal(SIGINT, on_signal); signal(SIGTERM, on_signal);
  if (tx_init("3T demo")) { fprintf(stderr, "demo: %s\n", tx_error()); return 1; }

  if (churn < 0) {
    tx_input in; for (int i = 0; i < secs * 72; i++) { tx_poll(&in); tx_submit(); }
    tx_quit(); while (tx_poll(&in) != TX_STATE_EXIT) tx_submit();
    tx_shutdown(); return 0;
  }

  int card[6], reader = tx_panel_create(RW * PPD, RH * PPD), ring = tx_panel_create((CW + 2 * PAD) * PPD, (CH + 2 * PAD) * PPD);
  tx_pose pose[6], rp = at(0, 0);
  for (int i = 0; i < 6; i++) { card[i] = tx_panel_create(CW * PPD, CH * PPD); pose[i] = at(YAW[i], PITCH[i]); }
  if (reader < 0 || ring < 0 || card[5] < 0) { fprintf(stderr, "demo: %s\n", tx_error()); tx_shutdown(); return 1; }
  tx_input in = { 0 };
  for (int i = 0; i < 6; i++) { draw_card(card[i], i); tx_panel_place(card[i], &pose[i], size(CW), size(CH), 1, 1); }
  draw_reader(reader, -1, &in); tx_panel_place(reader, &rp, size(RW), size(RH), 0, 1);
  tx_begin(ring, 0);
  tx_stroke(ring, PAD * PPD - 8, PAD * PPD - 8, CW * PPD + 16, CH * PPD + 16, 30, 6, 0xDCE9FFFF);
  tx_end(ring);

  int64_t start = 0; int look = -1, open = -1, head_only = 0, quitting = 0, last_state = -1, errs = 0; uint64_t gaze_frames = 0, n = 0;
  while (tx_poll(&in) != TX_STATE_EXIT) {
    if (!start) start = in.time_ns;
    if ((int)in.state != last_state) printf("%.2f s state %d\n", (in.time_ns - start) * 1e-9, last_state = in.state);
    if (!quitting && (stop || (in.time_ns - start) * 1e-9 > secs)) { quitting = 1; tx_quit(); }
    if (in.pressed) printf("%.2f s pressed %02x\n", (in.time_ns - start) * 1e-9, in.pressed);
    if (in.pressed & TX_MODE) head_only = !head_only;
    if (in.pressed & TX_RECENTER) { tx_recenter(); tx_haptic(1, 0.6f, 40); }
    n++; gaze_frames += !!(in.valid & TX_GAZE);
    int now = !head_only && in.valid & TX_GAZE ? hit(&in.gaze, pose) : in.valid & TX_HEAD ? hit(&in.head, pose) : -1;
    if (now != look) {
      printf("%.2f s looking at %s\n", (in.time_ns - start) * 1e-9, now < 0 ? "nothing" : TITLE[now]); look = now;
      tx_panel_place(ring, &pose[look < 0 ? 0 : look], size(CW + 2 * PAD), size(CH + 2 * PAD), 2, look >= 0);
    }
    int was = open;
    if (in.pressed & TX_SELECT && look >= 0) { open = look; tx_haptic(0, 0.4f, 15); tx_haptic(1, 0.4f, 15); }
    if (in.pressed & TX_BACK) open = -1;
    if (open != was || (churn && n % churn == 0)) draw_reader(reader, open, &in);
    if (tx_submit()) errs++;
  }
  tx_stats t; tx_get_stats(&t);
  printf("frames %llu missed %llu refresh %.1f Hz layers %u | app ms p50 %.2f p99 %.2f | raster ms p50 %.2f p99 %.2f | rss %u KiB battery %.2f | gaze frames %llu | submit errors %d%s%s\n",
         (unsigned long long)t.frames, (unsigned long long)t.missed, t.refresh_hz, t.layers, t.app_cpu_ms_p50, t.app_cpu_ms_p99, t.raster_ms_p50, t.raster_ms_p99,
         t.rss_kb, t.battery, (unsigned long long)gaze_frames, errs, errs ? " last: " : "", errs ? tx_error() : "");
  tx_shutdown();
  return errs != 0;
}
