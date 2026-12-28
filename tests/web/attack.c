// Hostile pages against the web panel. attack.sh builds and runs it; needs T3_WEB_LOG=2 for the "ATK" lines the pages write.
// Each case is an attack that once worked, or was tried; a FAIL means it works.
#define main web_test_main
#include "web_test.c"
#undef main

static long rss_mb(void) {
  long kb = 0;
  char s[200];
  FILE *f = fopen("/proc/self/status", "r");
  while (f && fgets(s, sizeof s, f)) if (!strncmp(s, "RssAnon:", 8)) kb = atol(s + 8);
  if (f) fclose(f);
  return kb / 1024;
}
static long anon_mb(void) {  // quicker than pss_mb
  int v[64], n = procs(v);
  long kb = 0;
  for (int i = 0; i < n; i++) {
    char p[64], s[200];
    snprintf(p, sizeof p, "/proc/%d/status", v[i]);
    FILE *f = fopen(p, "r");
    while (f && fgets(s, sizeof s, f)) if (!strncmp(s, "RssAnon:", 8) || !strncmp(s, "RssShmem:", 9)) kb += atol(strchr(s, ':') + 1);
    if (f) fclose(f);
  }
  return kb / 1024;
}
static double worker_cpu(void) {  // seconds of the tx-web thread
  DIR *d = opendir("/proc/self/task");
  double t = 0;
  for (struct dirent *e; d && (e = readdir(d));) {
    char p[300], s[500];
    snprintf(p, sizeof p, "/proc/self/task/%s/stat", e->d_name);
    FILE *f = e->d_name[0] == '.' ? NULL : fopen(p, "r");
    unsigned long u = 0, k = 0;
    if (f && fgets(s, sizeof s, f) && strstr(s, "(tx-web)")) sscanf(strrchr(s, ')') + 1, " %*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %lu %lu", &u, &k), t = (double)(u + k) / sysconf(_SC_CLK_TCK);
    if (f) fclose(f);
  }
  if (d) closedir(d);
  return t;
}
static int scopes(void) {  // processes in the systemd scopes of this program
  char dir[200], p[600], me[40], s[4000];
  int n = 0;
  snprintf(dir, sizeof dir, "/sys/fs/cgroup/user.slice/user-%d.slice/user@%d.service/app.slice", getuid(), getuid());
  snprintf(me, sizeof me, "t3web-%d-", getpid());
  DIR *d = opendir(dir);
  for (struct dirent *e; d && (e = readdir(d));) if (!strncmp(e->d_name, me, strlen(me))) {
    snprintf(p, sizeof p, "%s/%s/cgroup.procs", dir, e->d_name);
    FILE *f = fopen(p, "r");
    while (f && fgets(s, sizeof s, f)) n++;
    if (f) fclose(f);
  }
  if (d) closedir(d);
  return n;
}
static void limits(void) {
  int v[64], n = procs(v), open_core = 0, pipes = 0, looked = 0;
  char ctl[2][64] = { "-", "-" };
  for (int i = 0; i < n; i++) {  // the browser itself is the one without --type
    char p[80], s[4000];
    snprintf(p, sizeof p, "/proc/%d/cmdline", v[i]);
    FILE *f = fopen(p, "r");
    size_t k = f ? fread(s, 1, sizeof s, f) : 0;
    if (f) fclose(f);
    if (!k || memmem(s, k, "--type=", 7)) continue;
    for (int j = 0; j < 2; j++) { snprintf(p, sizeof p, "/proc/%d/fd/%d", v[i], 3 + j); ssize_t r = readlink(p, ctl[j], 60); ctl[j][r > 0 ? r : 0] = 0; }
  }
  for (int i = 0; i < n; i++) {
    char p[80], s[400];
    snprintf(p, sizeof p, "/proc/%d/limits", v[i]);
    FILE *f = fopen(p, "r");
    while (f && fgets(s, sizeof s, f)) if (!strncmp(s, "Max core", 8)) { if (!i) printf("      %s", s); open_core += strstr(s, "unlimited") != NULL; }
    if (f) fclose(f);
    snprintf(p, sizeof p, "/proc/%d/cmdline", v[i]);
    f = fopen(p, "r");
    size_t k = f ? fread(s, 1, sizeof s, f) : 0;
    if (f) fclose(f);
    if (!memmem(s, k, "--type=", 7)) continue;
    char all[100];  // does a child hold one of the two control sockets, at any number?
    for (int j = 0; j < 200; j++) { snprintf(p, sizeof p, "/proc/%d/fd/%d", v[i], j); ssize_t r = readlink(p, all, 60); if (r > 0) all[r] = 0, looked++, pipes += !strcmp(all, ctl[0]) || !strcmp(all, ctl[1]); }
  }
  CHECK(n > 2 && !open_core && scopes() >= n, "%d processes, %d without a core limit, %d in our scope", n, open_core, scopes());
  CHECK(!strncmp(ctl[0], "socket", 6) && looked > 10 && !pipes, "of %d descriptors in the page processes, %d are the control channel %s %s", looked, pipes, ctl[0], ctl[1]);
}
static double load(const char *name, double ms) {
  int n;
  char *s = slurp(name, &n);
  double t = open_page(0, s, n);
  free(s);
  int l = loads;
  while (loads == l && now() - t < ms) frame(1);
  printf("      %s: loaded %d, state %d\n", name, loads - l, info[0].state);
  return t;
}
static double m_cpu, m_rate;
static long m_app;
static void measure(const char *what, double ms) {
  double c = cpu_s(), w = worker_cpu(), t = now();
  tx_stats a, b;
  tx_get_stats(&a);
  int n = im[0].n, cr = crashes;
  long top = 0, app = 0;
  for (double last = 0; now() - t < ms;) { frame(1); if (now() - last > 200) { last = now(); long r = rss_mb(); if (r > app) app = r; } }
  tx_get_stats(&b);
  double s = (now() - t) / 1e3;
  top = pss_mb(), m_cpu = (cpu_s() - c) / s * 100, m_rate = (im[0].n - n) / s, m_app = app;
  printf("      %s: %.1f s, browser CPU %.0f %%, web.c thread %.0f %%, %.1f images/s, app peak %ld MB, browser %ld MB, missed %llu, crashes %d, state %d\n", what, s,
         (cpu_s() - c) / s * 100, (worker_cpu() - w) / s * 100, (im[0].n - n) / s, app, top, (unsigned long long)(b.missed - a.missed), crashes - cr, info[0].state);
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "reach";
  int n;
  theme = slurp("theme.json", &n);
  if (tx_init("web-attack") || tx_panel_create(W, H) != 0) return 2;
  tx_web_browser b;
  tx_web_browser_get(&b), run(200, 1);
  if (!strcmp(what, "reach")) {
    load("attack/reach.html", 15000), run(3500, 1), save(0, "attack-reach");
    CHECK(links == 0, "no link event"); limits();
    T(tx_web_close(0)), run(300, 1);
    load("attack/blobtop.html", 15000);
    CHECK(until(&crashes, 1, 5000), "a page that leaves for a blob: is ended: \"%s\"", reason);
  } else if (!strcmp(what, "history")) {
    load("attack/first.html", 15000), run(1200, 1), T(tx_web_close(0)), run(200, 1);
    fprintf(stderr, "ATK ---- page two opened\n");
    load("attack/second.html", 15000), run(4000, 1), save(0, "attack-history");
    long red = 0;
    for (int i = 0; i < im[0].stride * im[0].h; i += 4) red += im[0].copy[i + 2] > 200 && im[0].copy[i] < 60;
    CHECK(red == 0, "page one is not shown in the slot of page two (%ld red pixels)", red);
  } else if (!strcmp(what, "spoof")) {
    load("attack/spoof.html", 15000), run(1500, 1);
    CHECK(links == 0, "nothing without a press");
    T(tx_web_pointer(0, 500, 300, 0)), run(1200, 1);
    CHECK(links == 0, "nothing for pointing");
    T(tx_web_pointer(0, 500, 300, 1)), run(300, 1);
    printf("      %d link events while held\n", links);
    T(tx_web_pointer(0, 500, 300, 0)), run(1500, 1);
    CHECK(links == 0, "one press on a button that is no link: %d link events, %s", links, linkurl);
  } else if (!strcmp(what, "reload")) {
    size_t z = 24 << 20;
    char *big = malloc(z);
    static const char head[] = "<!doctype html><h1>reload</h1><script>setInterval(()=>location.reload(),5)</script><!--";
    memset(big, ' ', z), memcpy(big, head, sizeof head - 1), memcpy(big + z - 3, "-->", 3);
    printf("      app before: %ld MB\n", rss_mb());
    open_page(0, big, (int)z), free(big);
    measure("24 MB page that reloads itself", 12000);
    CHECK(info[0].state == TX_WEB_SHOWN && m_rate < 16, "it is shown, and does not reload");
    if (!crashes && m_cpu > 100) CHECK(until(&crashes, 1, 16000) && strstr(reason, "processor"), "asking for it all the time ends it: \"%s\"", reason);
    T(tx_web_close(0)), run(300, 1);
    static const char tiny[] = "<!doctype html><body><h1 id=h>1</h1><script>h.textContent=Math.random();setTimeout(()=>location.reload(),1)</script>";
    open_page(0, tiny, sizeof tiny - 1), run(2000, 1), measure("tiny page that reloads itself", 5000);
    CHECK(info[0].state == TX_WEB_SHOWN && m_rate < 16 && m_cpu < 60, "nor can a small one");
  } else if (!strcmp(what, "cpu")) {
    load("attack/cpu.html", 15000), measure("200 busy workers", 6000);
    CHECK(m_cpu < 215, "held to two cores: %.0f %%", m_cpu);
    CHECK(until(&crashes, 1, 20000), "and ended: \"%s\"", reason);
    state_is(TX_WEB_SHOWN, 9000);
    T(tx_web_visible(0, 0)), run(1500, 1), measure("hidden", 2000);
    CHECK(m_cpu < 2, "and to none while hidden");
  } else if (!strcmp(what, "memory")) {
    load("attack/memory.html", 15000);
    long top = 0;
    double t = now();
    // Stops at 4 GB, before the limit of attack.sh's scope would end the whole test.
    for (double l = 0; now() - t < 25000 && !gaveup && top < 4000;) { frame(1); if (now() - l > 50) { l = now(); long m = anon_mb(); if (m > top) top = m, printf("      %5.0f ms  %ld MB\n", now() - t, m), fflush(stdout); } }
    printf("      browser peak %ld MB (limit 1536), crashes %d, gave up %d after %.0f ms, \"%s\"\n", top, crashes, gaveup, now() - t, reason);
    CHECK(top < 1900 && crashes + gaveup > 0 && strstr(reason, "memory"), "memory stays near its limit, and the page is ended for it");
  } else if (!strcmp(what, "floods")) {
    load("attack/bigtext.html", 15000), measure("console lines of 40 MB", 6000);
    T(tx_web_close(0)), run(500, 1);
    CHECK(rss_mb() < 70, "app after closing: %ld MB", rss_mb());
    load("attack/events.html", 15000), measure("uncounted events", 6000);
  } else if (!strcmp(what, "sizes")) {
    static const struct { int w, h; float s; } z[] = { { 1201, 901, 1.3f }, { 333, 77, 0.5f }, { 1, 1, 1 }, { 7, 2000, 4 }, { 2048, 2048, 3.7f }, { 1200, 900, 1.5f } };
    for (int i = 0; i < 6; i++) {
      int p = tx_panel_create(z[i].w, z[i].h), k;
      if (p < 0) { printf("      panel %dx%d refused\n", z[i].w, z[i].h); continue; }
      char *s = slurp("static.html", &k);
      int r = tx_web_open(p, tx_web_page((uint8_t *)s, k), theme, z[i].s), was = im[p].n;
      free(s);
      for (double e = now(); im[p].n < was + 1 && now() - e < 7000;) frame(p + 1);
      CHECK(!r && im[p].n > was, "%dx%d at %.1f: %d images, state %d", z[i].w, z[i].h, z[i].s, im[p].n - was, info[p].state);
      free(im[p].copy), im[p].copy = NULL;
      tx_web_close(p), run(50, 1), tx_panel_destroy(p);
    }
  } else if (!strcmp(what, "bwrap")) {  // stopped at every moment of its start, as stop_browser() does it
    static const char tiny[] = "<!doctype html>x";
    int most = 0, met = 0;
    for (int i = 0; i < 150; i++) {
      double t = now(), end = (i % 50) * 3;
      if (tx_web_open(0, tx_web_page((const uint8_t *)tiny, sizeof tiny - 1), theme, i & 1 ? 1.5f : 1.25f)) { CHECK(0, "open"); break; }
      while (now() - t < end) usleep(200);
      met += scopes() > 0;
      tx_web_close(0), frame(1), run(20, 1);
      int k = scopes();
      if (k > most) most = k;
    }
    tx_web_open(0, tx_web_page((const uint8_t *)tiny, sizeof tiny - 1), theme, 2), state_is(TX_WEB_SHOWN, 9000), tx_web_visible(0, 0), run(30, 1);
    tx_web_shutdown(), usleep(700000);
    CHECK(scopes() == 0, "150 starts stopped within 150 ms: %d processes left (%d at most meanwhile)", scopes(), most);
    CHECK(met > 60, "%d of them had a process to stop", met);
  } else if (!strcmp(what, "wait") || !strcmp(what, "paused") || !strcmp(what, "early")) {  // killed from outside
    char *s = slurp("static.html", &n);
    if (!strcmp(what, "early")) load("static.html", 15000), T(tx_web_close(0)), run(100, 1);  // the check of the files is over
    if (strcmp(what, "early")) open_page(0, s, n);
    else { T(tx_web_open(0, tx_web_page((uint8_t *)s, n), theme, 2)); printf("ready\n"), fflush(stdout), run(30000, 1); }  // another scale: a new browser
    if (strcmp(what, "early")) while (!loads) frame(1);
    if (!strcmp(what, "paused")) T(tx_web_visible(0, 0)), run(1500, 1);
    printf("ready\n"), fflush(stdout), run(30000, 1);
  }
  double t = now();
  tx_web_shutdown();
  int v[64];
  CHECK(procs(v) == 0, "shut down in %.0f ms, no browser left", now() - t);
  tx_shutdown();
  return bad != 0;
}
