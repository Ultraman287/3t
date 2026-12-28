// The web panel in the simulator, with the real browser. web_test <what>; run.sh says what each part checks.
// Pixels are taken where web.c hands them to the raster layer (linked with --wrap).
#define _GNU_SOURCE
#include "raster.h"
#include <cairo.h>
#include <dirent.h>
#include <math.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static int bad;
#define CHECK(c, ...) do { int ok_ = (c); if (!ok_) bad++; printf("%s  ", ok_ ? "ok  " : "FAIL"); printf(__VA_ARGS__); printf("\n"); fflush(stdout); } while (0)

static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; }

// ---- the last image of each panel
uint8_t *__real_tx_pixels_begin(int32_t, int32_t, int32_t, int32_t *);
void __real_tx_pixels_end(int32_t, int32_t);
static struct { uint8_t *at, *copy; size_t size; int w, h, stride, top; volatile int n; double t; } im[8];
void __real_raster_pixels_top(int32_t, int32_t);
void __wrap_raster_pixels_top(int32_t p, int32_t top) { im[p].top = top, __real_raster_pixels_top(p, top); }
void __real_tx_panel_window(int32_t, int32_t);
static int win;  // the row a tall page's window begins with
void __wrap_tx_panel_window(int32_t p, int32_t y) { win = y, __real_tx_panel_window(p, y); }
uint8_t *__wrap_tx_pixels_begin(int32_t p, int32_t w, int32_t h, int32_t *s) {
  uint8_t *d = __real_tx_pixels_begin(p, w, h, s);
  if (d) im[p].at = d, im[p].w = w, im[p].h = h, im[p].stride = *s;
  return d;
}
void __wrap_tx_pixels_end(int32_t p, int32_t ok) {
  if (ok) {
    size_t size = (size_t)im[p].stride * im[p].h;
    if (size > im[p].size) im[p].copy = realloc(im[p].copy, size), im[p].size = size;
    memcpy(im[p].copy, im[p].at, (size_t)im[p].stride * im[p].h);
    im[p].t = now(), im[p].n++;
  }
  __real_tx_pixels_end(p, ok);
}
static void save(int p, const char *name) {
  char path[400];
  snprintf(path, sizeof path, "%s/%s.png", getenv("T3_SIM_OUT"), name);
  if (!im[p].copy) { CHECK(0, "%s: no picture", name); return; }
  cairo_surface_t *s = cairo_image_surface_create_for_data(im[p].copy, CAIRO_FORMAT_ARGB32, im[p].w, im[p].h, im[p].stride);
  cairo_surface_write_to_png(s, path), cairo_surface_destroy(s);
}

// ---- timing of every tx_web call on the app thread
static double cost[200000];
static int ncost;
static double worst_ms;
#define T(call) ({ double t_ = now(); call; t_ = now() - t_; if (ncost < 200000) cost[ncost++] = t_; if (t_ > worst_ms) worst_ms = t_; (void)0; })
static int cmp(const void *a, const void *b) { double x = *(double *)a, y = *(double *)b; return (x > y) - (x < y); }
static double pct(double *v, int n, double q) { qsort(v, n, sizeof *v, cmp); return n ? v[(int)((n - 1) * q)] : 0; }

static char *slurp(const char *name, int *n) {
  char path[400];
  snprintf(path, sizeof path, "%s/%s", getenv("FIXTURES"), name);
  FILE *f = fopen(path, "rb");
  if (!f) { printf("no %s\n", path); exit(2); }
  char *s = malloc(1 << 20);
  *n = (int)fread(s, 1, (1 << 20) - 1, f), s[*n] = 0, fclose(f);
  return s;
}

enum { W = 1200, H = 900 };
static tx_input in;
static tx_web_info info[8];
static char linkurl[8300], reason[400];
static int links, loads, crashes, gaveup;

static void frame(int panels) {  // one display frame, as the app would
  tx_poll(&in);
  for (int p = 0; p < panels; p++) {
    int e;
    T(tx_web_get(p, &info[p]));
    for (;;) {
      T(e = tx_web_event(p));
      if (!e) break;
      printf("      %6.0f ms  event %d %s\n", now() - (double)0, e, tx_web_text());
      if (e == TX_WEB_LOADED) loads++;
      if (e == TX_WEB_LINK) links++, snprintf(linkurl, sizeof linkurl, "%s", tx_web_text());
      if (e == TX_WEB_CRASHED) crashes++, snprintf(reason, sizeof reason, "%s", tx_web_text());
      if (e == TX_WEB_GAVE_UP) gaveup++, snprintf(reason, sizeof reason, "%s", tx_web_text());
    }
    tx_pose at = { (float)p * 0.95f, 0, -1.5f, 0, 0, 0, 1 };
    tx_panel_place(p, &at, 0.9f, 0.675f, 0, 1);
  }
  tx_submit();
}
static void run(double ms, int panels) { for (double t = now(); now() - t < ms;) frame(panels); }
static int until(volatile int *v, int want, double ms) { for (double t = now(); *v < want && now() - t < ms;) frame(1); return *v >= want; }
static int state_is(int s, double ms) { for (double t = now(); info[0].state != s && now() - t < ms;) frame(1); return info[0].state == s; }

static char *theme;
static float scale = 1.5f;
static double open_page(int panel, const char *html, int n) {
  double t = now();
  int32_t doc = tx_web_page((const uint8_t *)html, n), r;
  T(r = tx_web_open(panel, doc, theme, scale));
  if (r) CHECK(0, "open");
  return t;
}
static void open_file(int panel, const char *name) {
  int n;
  char *s = slurp(name, &n);
  int was = loads;
  double t = open_page(panel, s, n);
  for (double e = now(); loads == was && now() - e < 20000;) frame(panel + 1);
  CHECK(loads > was, "%s: loaded, %.0f ms, page %d px tall, %d console errors", name, now() - t, info[panel].height_px, info[panel].console_errors);
  free(s);
}

// ---- looking at the browser's processes from outside
static int procs(int pids[64]) {  // our Chrome processes: descendants, found through the pid of this program
  DIR *d = opendir("/proc");
  struct { int pid, pp, yes, chrome; } a[1024];
  int n = 0, out = 0;
  for (struct dirent *e; (e = readdir(d)) && n < 1024;) {
    char p[300], s[300];
    snprintf(p, sizeof p, "/proc/%s/stat", e->d_name);
    FILE *f = atoi(e->d_name) ? fopen(p, "r") : NULL;
    if (!f) continue;
    if (fgets(s, sizeof s, f)) { a[n].pid = atoi(e->d_name), sscanf(strrchr(s, ')') + 1, " %*c %d", &a[n].pp), a[n].yes = a[n].pid == getpid(), a[n].chrome = strstr(s, "(chrome") != NULL, n++; }
    fclose(f);
  }
  closedir(d);
  for (int more = 1; more;) { more = 0; for (int i = 0; i < n; i++) for (int j = 0; j < n && !a[i].yes; j++) if (a[j].yes && a[j].pid == a[i].pp) a[i].yes = more = 1; }
  for (int i = 0; i < n && out < 64; i++) if (a[i].yes && a[i].chrome) pids[out++] = a[i].pid;
  return out;
}
static double cpu_s(void) {
  int v[64], n = procs(v);
  double t = 0;
  for (int i = 0; i < n; i++) {
    char p[64], s[500];
    snprintf(p, sizeof p, "/proc/%d/stat", v[i]);
    FILE *f = fopen(p, "r");
    if (!f) continue;
    unsigned long u = 0, k = 0;
    if (fgets(s, sizeof s, f)) sscanf(strrchr(s, ')') + 1, " %*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %lu %lu", &u, &k);
    fclose(f), t += (double)(u + k) / sysconf(_SC_CLK_TCK);
  }
  return t;
}
static long pss_mb(void) {
  int v[64], n = procs(v);
  long t = 0;
  for (int i = 0; i < n; i++) {
    char p[64], s[200];
    snprintf(p, sizeof p, "/proc/%d/smaps_rollup", v[i]);
    FILE *f = fopen(p, "r");
    while (f && fgets(s, sizeof s, f)) if (!strncmp(s, "Pss:", 4)) t += atol(s + 4);
    if (f) fclose(f);
  }
  return t / 1024;
}
static void grep_proc(const char *what, const char *must_not) {
  int v[64], n = procs(v), hits = 0;
  for (int i = 0; i < n; i++) {
    char p[64];
    static char s[200000];
    snprintf(p, sizeof p, "/proc/%d/%s", v[i], what);
    FILE *f = fopen(p, "r");
    size_t len = f ? fread(s, 1, sizeof s, f) : 0;
    if (f) fclose(f);
    if (memmem(s, len, must_not, strlen(must_not))) hits++;
  }
  CHECK(n > 0 && !hits, "\"%s\" is not in %s of %d browser processes", must_not, what, n);
}

static void click(float x, float y) {
  T(tx_web_pointer(0, x, y, 0)), frame(1);
  T(tx_web_pointer(0, x, y, 1)), frame(1), frame(1);
  T(tx_web_pointer(0, x, y, 0));
}

static void t_pages(void) {
  open_file(0, "static.html"), run(400, 1), save(0, "static");
  int n = im[0].n;
  double c = cpu_s(), t = now();
  run(4000, 1);
  CHECK(im[0].n == n, "still page: %d new images in 4 s, browser CPU %.1f %%", im[0].n - n, (cpu_s() - c) / (now() - t) * 1e5);
  for (int y = 0, solid = 1; y < 1; y++) { for (int i = 3; i < im[0].stride * im[0].h; i += 4) solid &= im[0].copy[i] == 255; CHECK(solid, "the image is opaque"); }

  open_file(0, "controls.html"), run(500, 1);
  double move[40], press[40], scr[40];
  int nm = 0, np = 0, ns = 0;
#define LAT(v, k, act) do { run(150, 1); int b_ = im[0].n; double t_ = now(); act; for (double e_ = now(); im[0].n == b_ && now() - e_ < 1000;) frame(1); if (im[0].n > b_) v[k++] = im[0].t - t_; } while (0)
  for (int i = 0; i < 10; i++) {
    T(tx_web_pointer(0, 1100, 40, 0)), run(200, 1);
    LAT(move, nm, tx_web_pointer(0, 75, 146, 0));
    LAT(press, np, (tx_web_pointer(0, 75, 146, 1), tx_web_pointer(0, 75, 146, 0)));
  }
  run(300, 1), save(0, "controls");
  for (int i = 0; i < 5; i++) LAT(scr, ns, tx_web_scroll(0, 400, 300, 0, 90));
  run(300, 1), save(0, "controls-list-scrolled");
  printf("      input to image, median: hover %.0f (n %d)  press %.0f (n %d)  scroll %.0f ms (n %d)\n", pct(move, nm, .5), nm, pct(press, np, .5), np, pct(scr, ns, .5), ns);
  CHECK(nm == 10 && np == 10 && ns == 5, "every input changed the picture");
  // The link: no event for hovering, one with its full address for a press.
  CHECK(links == 0, "no link event without a press on a link");
  for (float y = 480; y < 640 && !links; y += 16) click(90, y), run(120, 1);
  CHECK(links == 1 && !strcmp(linkurl, "https://example.com/"), "link: %s", linkurl);
  for (int i = 0; i < 4; i++) T(tx_web_scroll(0, 1100, 860, 0, 120)), run(120, 1);
  run(300, 1), save(0, "controls-page-scrolled");
  T(tx_web_pointer(0, -1, 0, 0));
  T(tx_web_close(0));
}

static void t_anim(void) {
  open_file(0, "anim.html"), run(1000, 1);
  tx_stats a, b;
  tx_get_stats(&a);
  printf("      missed frames from start to here, browser start included: %llu\n", (unsigned long long)a.missed);
  int n = im[0].n;
  double c = cpu_s(), t = now();
  run(8000, 1);
  double s = (now() - t) / 1e3;
  tx_get_stats(&b);
  save(0, "anim");
  printf("      animated: %.1f images/s, browser CPU %.0f %%, browser memory %ld MB, app RSS %u MB\n", (im[0].n - n) / s, (cpu_s() - c) / s * 100, pss_mb(), b.rss_kb / 1024);
  printf("      %llu frames, app cpu p99 %.3f ms\n", (unsigned long long)(b.frames - a.frames), b.app_cpu_ms_p99);
  CHECK(b.missed == a.missed, "missed frames while animating: %llu", (unsigned long long)(b.missed - a.missed));
  CHECK((im[0].n - n) / s > 8.5 && (im[0].n - n) / s < 11.5, "about 10 images per second");
  run(50, 1);  // writing the picture above took this thread some frames
  tx_get_stats(&a);
  n = im[0].n, t = now();
  while (now() - t < 3000) { T(tx_web_pointer(0, (float)(100 + (int)(now() / 5) % 900), 300, 0)); frame(1); }
  tx_get_stats(&b);
  CHECK(b.missed == a.missed, "while pointing: %.1f images/s, %llu missed frames", (im[0].n - n) / 3.0, (unsigned long long)(b.missed - a.missed));
  T(tx_web_visible(0, 0));
  run(1300, 1);
  tx_get_stats(&a);
  int lost = (int)(a.missed - b.missed);
  n = im[0].n, c = cpu_s();  // reading all of /proc can take this thread a frame, so it is left out of the count
  run(3000, 1);
  CHECK(im[0].n == n && cpu_s() - c < 0.02, "hidden: %d images, %.2f s of browser CPU in 3 s", im[0].n - n, cpu_s() - c);
  run(50, 1), tx_get_stats(&b);
  n = im[0].n, t = now();
  T(tx_web_visible(0, 1));
  while (im[0].n == n && now() - t < 2000) frame(1);
  tx_get_stats(&a);
  lost += (int)(a.missed - b.missed);
  CHECK(!lost, "missed frames while hiding and showing: %d", lost);
  CHECK(im[0].n > n, "shown again: a new image after %.0f ms", im[0].t - t);
  T(tx_web_close(0));
}

static void t_hostile(void) {
  setenv("FAKE_T3_TOKEN", "t3-secret-marker", 1);
  open_file(0, "hostile.html"), run(2500, 1), save(0, "hostile");
  CHECK(links == 0, "no link event from anything the page did by itself");
  CHECK(info[0].state == TX_WEB_SHOWN && !crashes, "the page is still shown, %d console errors", info[0].console_errors);
  int red = 0;
  for (int i = 0; i < im[0].stride * im[0].h; i += 4) red += im[0].copy[i + 2] > 230 && im[0].copy[i + 1] < 100 && im[0].copy[i] < 100;
  CHECK(red == 0, "nothing on the page says REACHED (%d red pixels)", red);
  for (float y = 70; y < 160 && !links; y += 12) click(60, y), run(150, 1);
  CHECK(links == 1 && !strcmp(linkurl, "https://example.com/pressed?a=1#frag"), "a pressed plain link: %s", linkurl);
  run(300, 1), save(0, "hostile-after-press");
  int v[64], n = procs(v), other = 0, sec = 0, rend = 0;
  char mine[64], theirs[64], p[64];
  mine[readlink("/proc/self/ns/net", mine, 63)] = 0;
  for (int i = 0; i < n; i++) {
    snprintf(p, sizeof p, "/proc/%d/ns/net", v[i]);
    ssize_t k = readlink(p, theirs, 63);
    if (k < 0) { other++; continue; }  // a deeper user namespace: not ours to look at, so not ours
    theirs[k] = 0, other += strcmp(mine, theirs) != 0;
  }
  CHECK(n > 2 && other == n, "%d browser processes, none in our network namespace", n);
  for (int i = 0; i < n; i++) {
    char s[4000];
    snprintf(p, sizeof p, "/proc/%d/cmdline", v[i]);
    FILE *f = fopen(p, "r");
    size_t k = f ? fread(s, 1, sizeof s - 1, f) : 0;
    if (f) fclose(f);
    if (!memmem(s, k, "--type=renderer", 15)) continue;
    rend++;
    snprintf(p, sizeof p, "/proc/%d/status", v[i]);
    f = fopen(p, "r");
    while (f && fgets(s, sizeof s, f)) if (!strncmp(s, "Seccomp:\t2", 10)) sec++;
    if (f) fclose(f);
  }
  CHECK(rend > 0 && rend == sec, "Chrome's own sandbox: %d of %d page processes under seccomp", sec, rend);
  grep_proc("environ", "t3-secret-marker"), grep_proc("cmdline", "no-sandbox"), grep_proc("environ", "DBUS"), grep_proc("mountinfo", "/home/steamos ");
  T(tx_web_close(0));
}

static int painted(int r, int g, int b) {  // pixels of one colour
  int n = 0;
  for (int i = 0; i < im[0].stride * im[0].h; i += 4) n += im[0].copy[i + 2] == r && im[0].copy[i + 1] == g && im[0].copy[i] == b;
  return n;
}
static int proxy_pid(void) {
  char s[80];
  snprintf(s, sizeof s, "pgrep -P %d -f proxy.mjs", getpid());
  FILE *f = popen(s, "r");
  int pid = f && fgets(s, sizeof s, f) ? atoi(s) : 0;
  if (f) pclose(f);
  return pid;
}
static void reached(const char *name, int public) {  // net.html, with what it may expect
  int n;
  char *s = slurp("net.html", &n);
  if (!public) strstr(s, "PUBLIC=1")[7] = '0';
  free(im[0].copy), im[0].copy = NULL, im[0].size = 0;
  double t = open_page(0, s, n);
  free(s);
  for (double e = now(); now() - e < 14000 && !(im[0].copy && (painted(0, 200, 0) > 1000 || painted(255, 0, 0) > 1000));) run(100, 1);
  save(0, name);
  CHECK(painted(0, 200, 0) > 1000, "%s: every line as it should be, %.0f ms; see %s.png", name, now() - t, name);
  CHECK(info[0].state == TX_WEB_SHOWN && !crashes, "and the page is still there");
}
// Needs the real internet: a CDN, example.com, httpbin.org.
static void t_net(void) {
  reached("net", 1);
  int pid = proxy_pid();
  CHECK(pid > 0, "one proxy process, %d", pid);
  if (pid > 0) kill(pid, SIGKILL);
  T(tx_web_close(0)), run(200, 1);
  reached("net-dead-proxy", 0);
  T(tx_web_close(0)), run(200, 1);
  // From a file, and from none.
  char path[600];
  snprintf(path, sizeof path, "%s/static.html", getenv("FIXTURES"));
  int was = loads, r;
  T(r = tx_web_open(0, tx_web_file(path), theme, 1.5f));
  CHECK(r == 0 && until(&loads, was + 1, 8000), "a page read from its file");
  T(tx_web_open(0, tx_web_file("/nonexistent/page.html"), theme, 1.5f));
  CHECK(until(&gaveup, 1, 3000) && info[0].state == TX_WEB_FAILED, "a file that is gone: \"%s\"", reason);
  CHECK(tx_web_file("relative.html") < 0, "only absolute paths");
  T(tx_web_close(0)), run(100, 1);
}

static void t_waits(void) {
  double t = now();
  open_file(0, "slow.html");
  for (double e = now(); now() - e < 12000 && painted(0, 200, 0) < 1000;) run(100, 1);
  save(0, "slow");
  CHECK(painted(0, 200, 0) > 1000 && now() - t < 9900 && !crashes, "a page whose script does not come is shown without it after %.0f ms", now() - t);
}

static void t_life(void) {
  open_file(0, "static.html");
  int v[64], n = procs(v);
  double t = now();
  for (int i = 0; i < n; i++) kill(v[i], SIGKILL);
  CHECK(until(&crashes, 1, 3000), "killed browser: crash event, \"%s\"", reason);
  int l = im[0].n;
  CHECK(state_is(TX_WEB_SHOWN, 15000) && im[0].n > l, "it came back by itself after %.0f ms", now() - t);
  n = procs(v);
  for (int i = 0; i < n; i++) {  // only the page's process
    char p[64], s[4000];
    snprintf(p, sizeof p, "/proc/%d/cmdline", v[i]);
    FILE *f = fopen(p, "r");
    size_t k = f ? fread(s, 1, sizeof s, f) : 0;
    if (f) fclose(f);
    if (memmem(s, k, "--type=renderer", 15)) kill(v[i], SIGKILL);
  }
  CHECK(until(&crashes, 2, 14000), "killed page process: \"%s\"", reason);
  CHECK(state_is(TX_WEB_SHOWN, 15000), "and back");
  n = procs(v);
  for (int i = 0; i < n; i++) kill(v[i], SIGKILL);
  CHECK(until(&gaveup, 1, 3000) && info[0].state == TX_WEB_FAILED, "the third time it gives up: \"%s\"", reason);
  run(2500, 1);
  CHECK(procs(v) == 0, "and starts nothing more");
  open_file(0, "static.html");
  T(tx_web_visible(0, 0));
  run((atof(getenv("T3_WEB_IDLE_S")) + 1.5) * 1000, 1);
  CHECK(procs(v) == 0, "hidden for T3_WEB_IDLE_S: the browser is gone");
  t = now(), l = im[0].n;
  T(tx_web_visible(0, 1));
  while (im[0].n == l && now() - t < 9000) frame(1);
  CHECK(im[0].n > l, "shown again: started anew, %.0f ms to an image", im[0].t - t);
  T(tx_web_close(0));
  run(200, 1);
  // Nothing may be left behind by a panel that goes away while its page draws.
  for (int i = 0; i < 6; i++) {
    int k;
    char *s = slurp("anim.html", &k);
    open_page(0, s, k), free(s), run(i ? 150 + 60 * i : 1500, 1);
    tx_web_close(0), tx_panel_destroy(0);
    CHECK(tx_panel_create(W, H) == 0, "panel destroyed under a running page, round %d", i);
  }
}

static void t_hang(void) {
  static const char loop[] = "<!doctype html><body style='background:#123'>looping<script>onload=()=>setTimeout(()=>{for(;;);},300)</script>";
  open_page(0, loop, sizeof loop - 1);
  tx_stats a, b;
  tx_get_stats(&a);
  CHECK(until(&crashes, 1, 25000), "a page in an endless loop: \"%s\"", reason);
  tx_get_stats(&b);
  CHECK(b.missed == a.missed, "missed frames meanwhile: %llu", (unsigned long long)(b.missed - a.missed));
  T(tx_web_close(0)), run(300, 1);
  static const char flood[] = "<!doctype html><body>flood<script>setInterval(()=>{for(let i=0;i<40;i++)console.error('x'.repeat(5000))},1)</script>";
  int l = loads;
  open_page(0, flood, sizeof flood - 1);
  CHECK(until(&loads, l + 1, 15000), "a page that floods the console still shows");
  run(2000, 1);
  CHECK(info[0].console_errors > 100 && info[0].state == TX_WEB_SHOWN, "%d console errors counted", info[0].console_errors);
  T(tx_web_close(0)), run(300, 1);
  // A big page, and two at once.
  size_t n = 12 << 20;
  char *big = malloc(n);
  memset(big, ' ', n), memcpy(big, "<!doctype html><h1>big</h1><!--", 31), memcpy(big + n - 3, "-->", 3);
  double t = now();
  int32_t d = tx_web_page((uint8_t *)big, (int32_t)n);
  printf("      copying a 12 MB page: %.1f ms (tx_web_page, any thread)\n", now() - t);
  T(tx_web_open(0, d, theme, 1.5f));
  CHECK(until(&loads, l + 2, 15000), "a 12 MB page loads");
  CHECK(tx_web_open(0, d, theme, 1.5f) < 0, "a handle opens once");
  int second = tx_panel_create(600, 450);
  CHECK(tx_web_open(second, tx_web_page((uint8_t *)"x", 1), theme, 1.5f) < 0, "a second page at the same time is refused");
  T(tx_web_close(0));
  int k;
  char *s = slurp("anim.html", &k);
  T(k = tx_web_open(second, tx_web_page((uint8_t *)s, k), theme, 1.5f));
  for (double e = now(); im[second].n < 20 && now() - e < 6000;) frame(2);
  CHECK(!k && im[second].n >= 20, "another panel, of another size, right after closing the first");
  save(second, "second");
}

// ---- scrolling, on a panel like the app's
static int row_at(int y) { const uint8_t *c = im[0].copy + (size_t)(win - im[0].top + y) * im[0].stride + 40; return c[1] << 8 | c[0]; }  // what `stripes` wrote there
static void push(const char *what, float dy, double ms) {  // the stick, held for so long: how soon and how often does the picture move?
  int moves = 0, frames = 0, n = im[0].n;
  double t = now(), first = 0;
  for (int was = win, pics = n; now() - t < ms; frames++) {
    T(tx_web_scroll(0, 500, 700, 0, dy)), frame(1);
    if (win != was || im[0].n != pics) { moves++; if (first == 0) first = now() - t; }
    was = win, pics = im[0].n;
  }
  printf("      %s: first move after %.0f ms, then %.0f moves/s in %.0f frames/s, %d new pictures\n", what, first, moves * 1e3 / ms, frames * 1e3 / ms, im[0].n - n);
}
static void open_text(const char *html) { int was = loads; open_page(0, html, (int)strlen(html)); until(&loads, was + 1, 20000); }
static void t_scroll(void) {
  static char s[400000];
  T(tx_web_close(0));
  tx_panel_destroy(0), theme = NULL, scale = 1.4f;
  int tall = !getenv("FLAT");
  if ((tall ? tx_tall_create(1020, 924, 2772) : tx_panel_create(1020, 924)) != 0) { CHECK(0, "panel"); return; }
  // Stripes of 10 pixels that carry their number, a list, a link into the page.
  int n = sprintf(s, "<!doctype html><style>body{margin:0;font:14px sans-serif;color:#888}p{height:10px;margin:0;overflow:hidden;width:300px}a{position:absolute;left:400px;top:20px;font-size:40px}"
                     "ul{position:absolute;left:400px;top:300px;width:200px;height:300px;overflow:auto;background:#222}li{height:40px}</style><a href='#far'>Go</a><ul></ul><script>"
                     "let h='';for(let i=0;i<900;i++)h+=`<p style='background:rgb(9,${i>>8},${i&255})'${i==700?' id=far':''}>`;document.write(h);document.querySelector('ul').innerHTML='<li>row'.repeat(30)</script>");
  s[n] = 0;
  open_text(s);
  double t = now();
  while (tall && im[0].h < 1000 && now() - t < 3000) frame(1);
  if (tall) CHECK(im[0].h == 2772, "a tall picture %.0f ms after the page came", now() - t);
  run(300, 1), n = im[0].n;
  push("down", 22, 1200), run(600, 1);
  if (!tall) return;
  int at = win;
  CHECK(at > 500 && row_at(0) == at / 14, "the window is at %d and shows stripe %d", at, row_at(0));
  push("on, over the picture's end", 22, 4000), run(900, 1);
  CHECK(win > 5000 && row_at(0) == win / 14, "at %d, stripe %d, %d pictures since the start", win, row_at(0), im[0].n - n);
  push("to the end", 22, 6000), run(900, 1);
  CHECK(win == 12600 - 924 && row_at(923) == 899, "the end: %d, stripe %d", win, row_at(923));
  push("and back", -22, 9000), run(900, 1);
  CHECK(win == 0 && row_at(0) == 0, "the start: %d, stripe %d", win, row_at(0));
  T(tx_web_pointer(0, 640, 600, 0)), run(400, 1), n = im[0].n;
  for (int i = 0; i < 20; i++) T(tx_web_scroll(0, 640, 600, 0, 22)), frame(1);
  run(400, 1);
  CHECK(win == 0 && im[0].n > n, "a list under the pointer scrolls instead: window at %d, %d new pictures", win, im[0].n - n);
  save(0, "scroll-list");
  click(610, 60), run(1500, 1);
  CHECK(win == 9800 && row_at(0) == 700, "a link into the page: at %d, stripe %d", win, row_at(0));
  open_text("<!doctype html><body style='margin:0;height:1500px'><button style='width:400px;height:200px;background:#000' onclick='this.style.background=\"#fff\"'>"), run(1500, 1);
  double slow = 0;
  for (t = now(), click(100, 100); slow == 0 && now() - t < 2000; frame(1)) if (im[0].copy[(size_t)60 * im[0].stride + 240] > 200) slow = im[0].t - t;
  CHECK(im[0].h == 2100 && slow > 0 && slow < 400, "a press on a tall page shows after %.0f ms", slow);
  open_text("<!doctype html><body style='margin:0'><div style='height:100vh;background:#234'></div><div style='height:100vh;background:#432'></div>"), run(3500, 1);
  CHECK(im[0].h == 924 && info[0].height_px == 1848, "a page made of whole screens stays as it is: %d rows, %d px", im[0].h, info[0].height_px);
  open_text("<!doctype html><body style='margin:0;height:1500px;background:#234'><div style='position:fixed;bottom:0;width:100%;height:50px;background:#eee'>"), run(3500, 1);
  CHECK(im[0].h == 924, "one with a bar at the bottom too: %d rows", im[0].h);
  open_text("<!doctype html><body style='margin:0;height:1500px'><b id=b></b><script>setTimeout(()=>setInterval(()=>b.textContent=Date.now(),30),2500)</script>"), run(2000, 1);
  int h = im[0].h;
  run(8000, 1);
  CHECK(h == 2100 && im[0].h == 924, "one that starts to move goes back: from %d to %d rows", h, im[0].h);
  T(tx_web_close(0));
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "pages";
  int n;
  theme = slurp("theme.json", &n);
  if (tx_init("web-test") || tx_panel_create(W, H) != 0) return 2;
  double t = now();
  tx_web_browser b;
  tx_web_browser_get(&b);
  printf("      first call, starts the thread: %.3f ms\n", now() - t);
  run(200, 1);
  tx_web_browser_get(&b);
  if (!strcmp(what, "install")) {
    CHECK(b.state == TX_BROWSER_MISSING && b.total_mb == 130, "not installed, %d MB to get", b.total_mb);
    char *s = slurp("static.html", &n);
    open_page(0, s, n);
    CHECK(state_is(TX_WEB_NO_BROWSER, 2000), "a page waits for the browser");
    T(tx_web_install(1));
    int seen = 0, last = -1;
    for (double e = now(); now() - e < 50000;) {
      frame(1), tx_web_browser_get(&b);
      if (b.state == TX_BROWSER_INSTALLING && b.percent != last) seen++, last = b.percent;
      if (b.state == TX_BROWSER_READY || b.state == TX_BROWSER_FAILED) break;
    }
    CHECK(b.state == TX_BROWSER_READY && seen > 2, "installed after %.1f s, %d steps of progress seen", (now() - t) / 1e3, seen);
    CHECK(until(&loads, 1, 15000), "and the waiting page opened");
  } else {
    if (b.state != TX_BROWSER_READY) { printf("no browser\n"); return 2; }
    if (!strcmp(what, "pages")) t_pages();
    else if (!strcmp(what, "scroll")) t_scroll();
    else if (!strcmp(what, "anim")) t_anim();
    else if (!strcmp(what, "hostile")) t_hostile();
    else if (!strcmp(what, "net")) t_net();
    else if (!strcmp(what, "slow")) t_waits();
    else if (!strcmp(what, "life")) t_life();
    else if (!strcmp(what, "hang")) t_hang();
    else if (!strcmp(what, "first")) open_file(0, "static.html"), T(tx_web_close(0)), open_file(0, "controls.html");
    else if (!strcmp(what, "orphan")) { open_file(0, "static.html"); printf("ready\n"), fflush(stdout); run(20000, 1); }
    else return 2;
  }
  double p99 = pct(cost, ncost, .99);
  CHECK(p99 < 0.1, "%d tx_web calls on the app thread: p50 %.4f p99 %.4f worst %.3f ms", ncost, pct(cost, ncost, .5), p99, worst_ms);
  t = now(), tx_web_shutdown();
  int v[64];
  CHECK(procs(v) == 0, "shut down in %.0f ms, no browser left", now() - t);
  tx_shutdown();
  printf(bad ? "%d FAILED\n" : "passed\n", bad);
  return bad != 0;
}
