// Attacks on the web panel, in the simulator with the real browser. load_test <what>; load.sh says what each part does.
// Built on web_test.c.
#define main web_test_main
#include "web_test.c"
#undef main
#ifdef NOWRAP   // sanitizer builds: the picture copies above are not thread safe, so they are left out
uint8_t *__real_tx_pixels_begin(int32_t p, int32_t w, int32_t h, int32_t *s) { return tx_pixels_begin(p, w, h, s); }
void __real_tx_pixels_end(int32_t p, int32_t ok) { tx_pixels_end(p, ok); }
#endif
#define PAGE(...) "<!doctype html><meta charset=utf-8><style>*{margin:0}</style>" __VA_ARGS__
static double openp(const char *html, float scale) {
  double t = now();
  int32_t d = tx_web_page((const uint8_t *)html, (int32_t)strlen(html)), r;
  T(r = tx_web_open(0, d, theme, scale));
  if (r) CHECK(0, "open refused");
  info[0].state = 0;
  return t;
}
static int shown(double ms) { return state_is(TX_WEB_SHOWN, ms); }
static void px(int x, int y, int c[3]) { uint8_t *p = im[0].copy + y * im[0].stride + x * 4; c[0] = p[2], c[1] = p[1], c[2] = p[0]; }
static int count(const char *dir) { DIR *d = opendir(dir); int n = 0; while (d && readdir(d)) n++; if (d) closedir(d); return n - 2; }
static long rss_mb(void) { tx_stats s; tx_get_stats(&s); return s.rss_kb / 1024; }
static int zombies(void) {
  DIR *d = opendir("/proc"); int n = 0;
  for (struct dirent *e; (e = readdir(d));) {
    char p[300], s[400]; FILE *f;
    if (!atoi(e->d_name)) continue;
    snprintf(p, sizeof p, "/proc/%s/stat", e->d_name);
    if (!(f = fopen(p, "r"))) continue;
    char st = 0; int pp = 0;
    if (fgets(s, sizeof s, f)) sscanf(strrchr(s, ')') + 1, " %c %d", &st, &pp);
    fclose(f), n += st == 'Z' && pp == getpid();
  }
  closedir(d); return n;
}
static double worker_cpu(void) {
  DIR *d = opendir("/proc/self/task"); double r = 0;
  for (struct dirent *e; (e = readdir(d));) {
    char p[300], s[500]; FILE *f; unsigned long u = 0, k = 0;
    snprintf(p, sizeof p, "/proc/self/task/%s/stat", e->d_name);
    if (!atoi(e->d_name) || !(f = fopen(p, "r"))) continue;
    if (fgets(s, sizeof s, f) && strstr(s, "(tx-web)")) sscanf(strrchr(s, ')') + 1, " %*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %lu %lu", &u, &k), r = (double)(u + k) / sysconf(_SC_CLK_TCK);
    fclose(f);
  }
  closedir(d); return r;
}

// Every click and scroll is drawn as two squares that spell the numbers the page saw.
static const char SPY[] = PAGE("<body style='height:20000px;background:linear-gradient(#fff,#ccc)'><div id=a style='position:fixed;left:0;top:0;width:24px;height:24px'></div>"
  "<div id=b style='position:fixed;left:24px;top:0;width:24px;height:24px'></div><div id=c style='position:fixed;left:48px;top:0;width:24px;height:24px'></div><script>"
  "let n=0,X=0,Y=0;const g=()=>{const s=Math.round(scrollY),f=(v,k)=>`rgb(${v>>8&255},${v&255},${k})`;a.style.background=f(X,n);b.style.background=f(Y,n);c.style.background=f(s,n)};"
  "(document.querySelector('button')||window).onclick=e=>{n++;X=e.clientX;Y=e.clientY;g()};onscroll=g;g()</script>");
#define BTN "<button style='position:absolute;left:350px;top:250px;width:100px;height:100px'>x</button>"   // panel pixels 525..675, 375..525
static int spy(int i, float s) { int c[3]; px((int)((i * 24 + 12) * s), (int)(12 * s), c); return i < 3 ? c[0] << 8 | c[1] : 0; }
static int spy_clicks(float s) { int c[3]; px((int)(12 * s), (int)(12 * s), c); return c[2]; }

static void t_scale(void) {
  static const float sc[] = { 0.5f, 1, 1.25f, 1.5f, 1.7f, 2, 3, 4 };
  static const int at[][2] = { { 300, 200 }, { 1190, 5 }, { 5, 890 }, { 1190, 890 }, { 601, 451 } };
  for (int i = 0; i < 8; i++) {
    float s = sc[i];
    openp(SPY, s);
    if (!shown(8000)) { CHECK(0, "scale %g: never shown", s); continue; }
    run(300, 1);
    double worst = 0; int got = 0;
    for (int k = 0; k < 5; k++) {
      click(at[k][0], at[k][1]), run(350, 1);
      got = spy_clicks(s);
      double dx = fabs(spy(0, s) * s - at[k][0]), dy = fabs(spy(1, s) * s - at[k][1]);
      if (dx > worst) worst = dx;
      if (dy > worst) worst = dy;
    }
    int h = info[0].height_px;
    for (int k = 0; k < 10; k++) T(tx_web_scroll(0, 600, 450, 0, 60)), frame(1);
    run(500, 1);
    int y = spy(2, s);
    CHECK(got == 5 && worst <= s + 1 && fabs(y * s - 600) <= s * 2 + 1, "scale %g: %d of 5 clicks, worst %.1f px off; 600 px of stick moved %.0f px; height %d px for %g", s, got, worst, y * s, h, 20000 * s);
  }
  T(tx_web_close(0));
}

static void t_ghost(void) {
  static char btn[4000]; snprintf(btn, sizeof btn, "%.*s" BTN "%s", (int)(strstr(SPY, "<script>") - SPY), SPY, strstr(SPY, "<script>"));
  // 1. The press that opened the page is still held when it appears, and is let go over it.
  openp(btn, 1.5f);
  for (double e = now(); now() - e < 2500;) { T(tx_web_pointer(0, 600, 450, 1)); frame(1); }
  T(tx_web_pointer(0, 600, 450, 0)), run(400, 1);
  CHECK(shown(5000) && spy_clicks(1.5f) == 0, "a press held since before the page was there gives no click: %d", spy_clicks(1.5f));
  click(600, 450), run(400, 1); CHECK(spy_clicks(1.5f) == 1, "a plain press on the button does: %d", spy_clicks(1.5f));
  // 2. Covered while pressed, let go while covered, then the pointer only passes over.
  int n = spy_clicks(1.5f);
  T(tx_web_pointer(0, 600, 450, 1)), run(100, 1);
  T(tx_web_visible(0, 0)), run(100, 1);
  T(tx_web_pointer(0, 600, 450, 0)), run(300, 1);
  T(tx_web_visible(0, 1)), run(300, 1);
  T(tx_web_pointer(0, 620, 470, 0)), run(500, 1);
  CHECK(spy_clicks(1.5f) == n, "a press let go while hidden gives no click on the next hover: %d more", spy_clicks(1.5f) - n);
  // 3. One press, two addresses.
  openp(PAGE("<body>x<script>onmousedown=()=>open('https://example.com/down');onmouseup=()=>open('https://example.com/up')</script>"), 1.5f);
  shown(5000), T(tx_web_pointer(0, 600, 450, 0)), run(300, 1), links = 0;
  T(tx_web_pointer(0, 600, 450, 1)), run(200, 1), T(tx_web_pointer(0, 600, 450, 0)), run(500, 1);
  CHECK(links == 1 && strstr(linkurl, "/up"), "one press gives one link event, for its release: %d", links);
  // 4. pressed, then the ray leaves while held and comes back
  openp(btn, 1.5f), shown(5000), run(300, 1);
  T(tx_web_pointer(0, 600, 450, 1)), run(60, 1), T(tx_web_pointer(0, -1, 0, 1)), run(60, 1), T(tx_web_pointer(0, -1, 0, 0)), run(60, 1), T(tx_web_pointer(0, 600, 450, 0)), run(400, 1);
  CHECK(spy_clicks(1.5f) == 0, "a press let go outside gives no click: %d", spy_clicks(1.5f));
  T(tx_web_close(0));
}

static void t_starts(void) {  // each change of scale is a new browser
  double v[40]; int n = 0, worst = 0;
  tx_stats a, b;
  tx_get_stats(&a);
  for (int i = 0; i < 24; i++) {
    double t = openp(SPY, i & 1 ? 1.5f : 1.25f);
    if (shown(6000)) v[n++] = now() - t; else { worst++; int ok = shown(25000); printf("      start %d not shown in 6 s; then %s after %.1f s, state %d, \"%s\"\n", i, ok ? "shown" : "never", (now() - t) / 1e3, info[0].state, reason); }
  }
  tx_get_stats(&b);
  CHECK(n == 24, "%d of 24 cold starts shown; median %.0f p95 %.0f max %.0f ms; %d crash events, %llu missed frames", n, pct(v, n, .5), pct(v, n, .95), pct(v, n, 1), crashes, (unsigned long long)(b.missed - a.missed));
  T(tx_web_close(0));
}

static void t_churn(void) {
  srand(7);
  int refused = 0, v[64];
  run(200, 1);
  int fd0 = count("/proc/self/fd"); long m0 = rss_mb();
  for (int i = 0; i < 90; i++) {
    int32_t r;
    T(r = tx_web_open(0, tx_web_page((const uint8_t *)SPY, sizeof SPY - 1), theme, 1.5f));
    refused += r != 0;
    run(rand() % 5 ? rand() % 250 : rand() % 1500, 1);
    if (rand() % 3) T(tx_web_close(0));
    if (rand() % 4 == 0) { tx_web_close(0), tx_panel_destroy(0), tx_panel_create(W, H); }
  }
  T(tx_web_close(0)), run(1500, 1);
  CHECK(!refused, "90 random opens: %d refused, %d crash events", refused, crashes);
  printf("      fds %d -> %d, app RSS %ld -> %ld MB, zombies %d, browser processes %d\n", fd0, count("/proc/self/fd"), m0, rss_mb(), zombies(), procs(v));
  CHECK(count("/proc/self/fd") <= fd0 + 5 && !zombies() && procs(v) <= 12, "nothing piles up");
  int no = 0;
  for (int i = 0; i < 12; i++) { int32_t r; T(r = tx_web_open(0, tx_web_page((const uint8_t *)SPY, sizeof SPY - 1), theme, 1.5f)); no += r != 0; }
  CHECK(!no, "12 opens within one frame: %d refused", no);
  frame(1);
  CHECK(shown(8000), "after that the last page shows"); T(tx_web_close(0)), run(100, 1);
  no = 0;
  for (int i = 0; i < 40; i++) { int32_t r; T(r = tx_web_open(0, tx_web_page((const uint8_t *)SPY, sizeof SPY - 1), theme, 1.5f)); no += r != 0; frame(1); T(tx_web_close(0)); T(r = tx_web_open(0, tx_web_page((const uint8_t *)SPY, sizeof SPY - 1), theme, 1.5f)); no += r != 0; }
  CHECK(!no, "40 times open, close, open at one per frame: %d refused", no);
  double t = now();
  CHECK(shown(12000) && !crashes, "then shown after %.0f ms, %d crash events", now() - t, crashes);
  CHECK(!zombies(), "zombies %d", zombies());
  T(tx_web_close(0));
}

static void t_flap(void) {
  int k; char *s = slurp("anim.html", &k);
  openp(s, 1.5f); CHECK(shown(8000), "shown");
  tx_stats a, b; tx_get_stats(&a);
  for (int i = 0; i < 400; i++) { T(tx_web_visible(0, i & 1)); frame(1); }
  for (int i = 0; i < 12; i++) T(tx_web_visible(0, 0)), run(985 + 5 * i, 1), T(tx_web_visible(0, 1)), run(i % 3 * 30, 1);
  T(tx_web_visible(0, 1)); tx_get_stats(&b);
  int n = info[0].frames; run(2000, 1);
  CHECK(info[0].frames - n > 14 && !crashes, "after flapping: %d images in 2 s, %d crashes, %llu missed frames", info[0].frames - n, crashes, (unsigned long long)(b.missed - a.missed));
  // Hidden while it starts, at different moments.
  for (int i = 0; i < 8; i++) {
    openp(s, i & 1 ? 1.5f : 1.25f), run(80 * i, 1), T(tx_web_visible(0, 0)), run(1300, 1), T(tx_web_visible(0, 1));
    double t = now(); int ok = shown(9000);
    CHECK(ok, "hidden %d ms into a start, shown %.0f ms after coming back", 80 * i, now() - t);
  }
  T(tx_web_close(0));
}

static void t_kill(int sig) {
  static const int at[] = { 0, 20, 50, 100, 200, 300, 450, 600, 900 };
  for (int i = 0; i < (sig == SIGKILL ? 9 : 1); i++) {
    int v[64], n, ms = sig == SIGKILL ? at[i] : (getenv("AT") && *getenv("AT") ? atoi(getenv("AT")) : 200);
    openp(SPY, i & 1 ? 1.5f : 1.25f); double t = now();
    run(30, 1);
    while (now() - t < 3000 && !(n = procs(v))) frame(1);
    run(ms, 1), n = procs(v);
    int st = info[0].state;
    for (int k = 0; k < n; k++) kill(v[k], sig);
    t = now(), info[0].state = 0; run(60, 1);
    int ok = shown(sig == SIGKILL ? 6000 : 45000);
    CHECK(ok, "signal %d to %d processes %d ms after they appeared (state %d): shown again after %.0f ms, \"%s\"", sig, n, ms, st, now() - t, reason);
  }
  T(tx_web_close(0));
}

static int arrives(double ms) {  // does the raster layer get another picture for panel 0? Asked directly: no frames meanwhile
  int32_t w, h, st, n = 0;
  for (double e = now(); now() - e < ms; usleep(200)) if (raster_acquire(0, &w, &h, &st)) n++, raster_release(0);
  return n;
}
static void t_stale(void) {  // pictures of a closed page that still arrive
  int k, late = 0, foreign = 0; char *s = slurp("anim.html", &k);
  for (int i = 0; i < 60; i++) {
    openp(s, 1.5f); if (!shown(8000)) { CHECK(0, "not shown"); continue; }
    run(110 + i * 7 % 100, 1);
    T(tx_web_close(0));
    if (i & 1) tx_panel_destroy(0), tx_panel_create(W, H);
    else { int32_t w, h, st; if (raster_acquire(0, &w, &h, &st)) raster_release(0); }
    if (arrives(80)) { if (i & 1) foreign++; else late++; }
  }
  CHECK(!late, "a picture came into the panel after tx_web_close: %d of 30", late);
  CHECK(!foreign, "a picture of the closed page came into the new panel of the same number: %d of 30", foreign);
}

static double cpu_and_rate(const char *what, double ms) {
  tx_stats a, b; tx_get_stats(&a);
  int n = info[0].frames; double c = cpu_s(), w = worker_cpu(), t = now();
  run(ms, 1); double s = (now() - t) / 1e3; tx_get_stats(&b);
  double r = (info[0].frames - n) / s;
  printf("      %-28s %4.1f images/s, browser %3.0f %%, worker %3.0f %%, browser %ld MB, app %ld MB, %llu missed, state %d\n", what, r, (cpu_s() - c) / s * 100, (worker_cpu() - w) / s * 100, pss_mb(), rss_mb(), (unsigned long long)(b.missed - a.missed), info[0].state);
  if (b.missed != a.missed) CHECK(0, "%s: missed frames", what);
  return r;
}
static void t_pages2(void) {
  static const struct { const char *name, *html; } p[] = {
    { "empty page", "" "<html></html>" }, { "one space", " " }, { "nothing visible", PAGE("<body style='display:none'>x") },
    { "60 fps canvas", PAGE("<canvas id=c width=800 height=600></canvas><script>const x=c.getContext('2d');let i=0;(function f(){x.fillStyle=`hsl(${i++},90%,50%)`;x.fillRect(0,0,800,600);requestAnimationFrame(f)})()</script>") },
    { "noise, whole panel", PAGE("<canvas id=c width=1200 height=900 style='width:800px;height:600px'></canvas><script>const x=c.getContext('2d'),d=x.createImageData(1200,900),u=new Uint32Array(d.data.buffer);(function f(){for(let i=0;i<u.length;i++)u[i]=Math.random()*4294967296|0xff000000;x.putImageData(d,0,0);requestAnimationFrame(f)})()</script>") },
    { "20,000 px, scrolling", PAGE("<body style='height:20000px;background:repeating-linear-gradient(red 0 50px,blue 50px 100px)'><script>let y=0;setInterval(()=>scrollTo(0,y=(y+40)%19000),16)</script>") },
    { "alert, confirm, prompt", PAGE("<body>x<script>alert(1);confirm(2);prompt(3);setInterval(()=>alert(4),50);document.body.append('after')</script>") },
    { "print, open, reload loop", PAGE("<body>x<script>print();setTimeout(()=>location.reload(),200)</script>") },
    { "beforeunload", PAGE("<body>x<script>onbeforeunload=e=>{e.preventDefault();return e.returnValue='no'};onpagehide=()=>alert(1)</script>") },
    { "after beforeunload", SPY },
    { "loop on pagehide", PAGE("<body>x<script>onpagehide=()=>{for(;;);}</script>") },
    { "after loop on pagehide", SPY } };
  double lastms = 0;
  for (size_t i = 0; i < sizeof p / sizeof *p; i++) {
    double t = openp(p[i].html, 1.5f); int ok = shown(15000);
    lastms = now() - t;
    CHECK(ok, "%s: shown after %.0f ms, height %d", p[i].name, lastms, info[0].height_px);
    if (strstr(p[i].name, "unload") || strstr(p[i].name, "pagehide")) { click(600, 450), run(400, 1); continue; }
    cpu_and_rate(p[i].name, 2200);
  }
  CHECK(lastms < 2500, "a page that loops while it is left holds up the next one for %.0f ms", lastms);
  T(tx_web_close(0));
}
static void t_never(void) {  // pages whose script never lets them paint
  double t = openp(PAGE("<body>x<script>for(;;);</script>"), 1.5f);
  tx_stats a, b; tx_get_stats(&a);
  while (!crashes && !gaveup && now() - t < 40000) frame(1);
  tx_get_stats(&b);
  CHECK(crashes, "a loop while the page is read: noticed after %.0f ms, \"%s\", %llu missed", now() - t, reason, (unsigned long long)(b.missed - a.missed));
  t = openp(SPY, 1.5f); CHECK(shown(8000), "the next page after it: %.0f ms", now() - t); T(tx_web_close(0));
}
static void t_slow(void) {  // an honest page that computes for 4 s before its first paint
  double t = openp(PAGE("<body>x<script>for(const e=Date.now()+4000;Date.now()<e;);document.body.append('done')</script>"), 1.5f);
  CHECK(shown(15000) && !crashes, "a page that computes for 4 s first: shown after %.0f ms, %d crash events", now() - t, crashes);
  T(tx_web_close(0));
}
static void t_long(void) {  // MINUTES of an animated page, pointed at
  double min = atof(getenv("MINUTES") ? getenv("MINUTES") : "0.8"), t = now(); int k; char *s = slurp("anim.html", &k);
  openp(s, 1.5f), shown(8000);
  tx_stats a, b; run(500, 1), tx_get_stats(&a);
  long r0 = rss_mb(), r = 0;
  for (double next = now(); now() - t < min * 60000;) {
    for (double e = now(); now() - e < 1000;) { T(tx_web_pointer(0, (float)((int)(now() / 5) % 1100), 300, 0)); frame(1); }   // no scrolls: see t_stick
    if (now() > next) next = now() + 10000, r = rss_mb(), printf("      %4.0f s  app %ld MB, browser %ld MB, images %d, fds %d\n", (now() - t) / 1e3, r, pss_mb(), info[0].frames, count("/proc/self/fd")), fflush(stdout);
  }
  tx_get_stats(&b);
  CHECK(r <= r0 + 8 && !crashes, "app %ld -> %ld MB, %d crashes, %llu missed of %llu frames (sampling included)", r0, r, crashes, (unsigned long long)(b.missed - a.missed), (unsigned long long)(b.frames - a.frames));
  T(tx_web_close(0));
}
static void t_stick(void) {  // the stick held and the pointer moving, sent every frame as the interface asks for
  static const char *const page[] = { "anim.html", "controls.html", "tall" };
  int only = getenv("AT") ? atoi(getenv("AT")) : 0;   // AT=1..9: one case
  for (int i = 0; i < 9; i++) {
    if (only >= 1 && only <= 9 && i != only - 1) continue;
    int k; char *s = i / 3 < 2 ? slurp(page[i / 3], &k) : (char *)SPY;
    int was = crashes + gaveup; openp(s, 1.5f), shown(8000), run(300, 1);
    int n = info[0].frames; double t = now(), last = t, gap = 0;
    while (now() - t < 5000) {
      if (i % 3 != 1) T(tx_web_pointer(0, (float)((int)(now() / 5) % 1100), 300, 0));
      if (i % 3 != 0) T(tx_web_scroll(0, 600, 450, 0, (int)(now() - t) / 700 % 2 ? -9 : 9));
      frame(1);
      if (info[0].frames != n) n = info[0].frames, last = now();
      if (now() - last > gap) gap = now() - last;
    }
    // nothing on the last two pages answers to the pointer alone
    CHECK((gap < 1500 || (i % 3 == 0 && i > 2)) && crashes + gaveup == was, "%s, %s every frame: longest time without a new picture %.0f ms, height %d", page[i / 3], i % 3 == 0 ? "pointer" : i % 3 == 1 ? "scroll" : "both", gap, info[0].height_px);
  }
  T(tx_web_close(0));
}
static void t_edge(void) {  // scrolls that move nothing: how many it takes, and at which pace
  static const struct { const char *name; int page, every, dy; } c[] = {
    { "still page that fits, every frame", 0, 1, 9 }, { "animated page that fits, every 4th frame", 1, 4, 30 }, { "animated page that fits, every 15th frame", 1, 15, 90 },
    { "tall page, at its top, moving up", 2, 1, -9 }, { "tall animated page, at its top, moving up", 3, 1, -9 }, { "animated page that fits, every frame, again", 1, 1, 9 } };
  static const char TALL[] = PAGE("<style>@keyframes m{to{transform:rotate(1turn)}}</style><body style='height:5000px'><div style='width:200px;height:200px;background:red;animation:m 2s linear infinite'></div>");
  int k; char *anim = slurp("anim.html", &k);
  for (int i = 0; i < 6; i++) {
    int was = crashes + gaveup;
    openp(c[i].page == 0 ? PAGE("<body style='background:#357'>still") : c[i].page == 1 ? anim : c[i].page == 2 ? SPY : TALL, 1.5f), shown(8000), run(300, 1);
    double t = now(); int sent = 0;
    for (int f = 0; now() - t < 4000; f++) { if (f % c[i].every == 0) { T(tx_web_scroll(0, 600, 450, 0, c[i].dy)); sent++; } frame(1); }
    int n = info[0].frames; run(300, 1); T(tx_web_pointer(0, 600, 300, 0));
    // alive: the animation goes on, or a still page answers a question about itself
    double e = now(); while (crashes + gaveup == was && now() - e < (c[i].page & 1 ? 500 : 13500) && !(c[i].page & 1 && info[0].frames > n)) frame(1);
    CHECK(crashes + gaveup == was && (!(c[i].page & 1) || info[0].frames > n), "%s: still alive after %d scrolls", c[i].name, sent);
  }
  T(tx_web_close(0));
}
static void t_idle(void) {  // the app keeps the page visible but takes no pictures, as in standby
  int k; char *s = slurp("anim.html", &k);
  openp(s, 1.5f), shown(8000), run(500, 1);
  double c = cpu_s(), w = worker_cpu(); long sw0 = 0, sw1 = 0;
  for (int i = 0; i < 2; i++) {
    DIR *d = opendir("/proc/self/task");
    for (struct dirent *e; (e = readdir(d));) {
      char p[300], l[200]; int mine = 0; snprintf(p, sizeof p, "/proc/self/task/%s/status", e->d_name); FILE *f = atoi(e->d_name) ? fopen(p, "r") : NULL;
      while (f && fgets(l, sizeof l, f)) { mine |= !strncmp(l, "Name:\ttx-web", 12); if (mine && !strncmp(l, "voluntary", 9)) *(i ? &sw1 : &sw0) = atol(strchr(l, ':') + 1); }
      if (f) fclose(f);
    }
    closedir(d); if (!i) sleep(5);
  }
  CHECK((sw1 - sw0) / 5 < 30, "no frames taken for 5 s: the worker wakes %ld times a second, worker %.1f %%, browser %.1f %%", (sw1 - sw0) / 5, (worker_cpu() - w) * 20, (cpu_s() - c) * 20);
  T(tx_web_close(0));
}
int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : ""; int n;
  theme = slurp("theme.json", &n);
  if (tx_init("web-load") || tx_panel_create(W, H) != 0) return 2;
  run(200, 1);
  static const struct { const char *n; void (*f)(void); } t[] = { { "scale", t_scale }, { "ghost", t_ghost }, { "starts", t_starts }, { "churn", t_churn }, { "flap", t_flap }, { "stale", t_stale }, { "odd", t_pages2 }, { "never", t_never }, { "slow", t_slow }, { "long", t_long }, { "idle", t_idle }, { "stick", t_stick }, { "edge", t_edge } };
  int hit = 0;
  for (size_t i = 0; i < sizeof t / sizeof *t; i++) if (!strcmp(what, t[i].n)) t[i].f(), hit = 1;
  if (!strcmp(what, "kill")) t_kill(SIGKILL), hit = 1;
  if (!strcmp(what, "stop")) t_kill(SIGSTOP), hit = 1;
  if (!hit) return 2;
  double p99 = pct(cost, ncost, .99);
#ifdef NOWRAP
  p99 /= 10;  // a sanitizer's own time
#endif
  CHECK(p99 < 0.1, "%d tx_web calls: p50 %.4f p99 %.4f p99.9 %.4f worst %.3f ms", ncost, pct(cost, ncost, .5), p99, pct(cost, ncost, .999), worst_ms);
  double e = now(); tx_web_shutdown(); e = now() - e; int v[64];
  CHECK(e < 200 && !procs(v), "shut down in %.0f ms, %d browser processes left", e, procs(v));
  tx_shutdown();
  printf(bad ? "%d FAILED\n" : "passed\n", bad);
  return bad != 0;
}
