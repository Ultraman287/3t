// web.c's reading of what the browser sends, without a browser. Built with ASan and UBSan.
#include "web.c"
static int bad;
#define CHECK(c) ((c) ? (void)0 : (void)(bad++, printf("FAIL line %d: %s\n", __LINE__, #c)))
int32_t raster_panel_size(int32_t i, int32_t *w, int32_t *h) { *w = *h = 64; return i ? -1 : 0; }
static uint32_t px[64 * 64];
uint8_t *tx_pixels_begin(int32_t p, int32_t w, int32_t h, int32_t *s) { (void)p, (void)w, (void)h; *s = 256; return (uint8_t *)px; }
void tx_pixels_end(int32_t p, int32_t ok) { (void)p, (void)ok; }
void raster_pixels_void(int32_t p) { (void)p; }
void raster_pixels_top(int32_t p, int32_t top) { (void)p, (void)top; }
int32_t raster_panel_max(int32_t p) { (void)p; return 64; }
void tx_panel_window(int32_t p, int32_t y) { (void)p, (void)y; }
static Js js(const char *s) { return (Js){ s, s + strlen(s) }; }
static char *heap(const char *s, size_t n) { char *p = malloc(n); memcpy(p, s, n); return p; }  // so that ASan sees one byte too many

int main(void) {
  char o[64];
  Js m = js("{\"a\":{\"x\":\"}{\\\"b\\\":1\",\"b\" : { \"c\":[1,{\"d\":2}], \"e\":-1.5e2 }},\"method\":\"M.x\",\"n\":null}");
  CHECK(js_num(js_get(m, "a.b.e"), 0) == -150 && js_is(js_get(m, "method"), "M.x") && !js_is(js_get(m, "method"), "M."));
  CHECK(!js_get(m, "b").p && !js_get(m, "a.c").p && !js_get(m, "a.b.c.d").p && !js_get(m, "a.x.b").p && js_num(js_get(m, "n"), 7) == 7);
  // A page's text cannot pose as a field of the message around it.
  CHECK(js_is(js_get(js("{\"t\":\"\\\",\\\"method\\\":\\\"evil\\\"\",\"method\":\"good\"}"), "method"), "good"));
  CHECK(js_ascii(js("\"https:\\/\\/a.b\\u002Fc\""), o, 64) == 13 && !strcmp(o, "https://a.b/c"));
  CHECK(js_ascii(js("\"a b\""), o, 64) < 0 && js_ascii(js("\"a\\u202eb\""), o, 64) < 0 && js_ascii(js("\"\\u00\""), o, 64) < 0 && js_ascii(js("\"abcdef\""), o, 6) < 0);
  CHECK(js_id(js("\"interception-job-1.0\""), o, 64) == 20 && js_id(js("\"a\\\",\\\"x\""), o, 64) < 0 && js_id(js("\"\""), o, 64) < 0);
  uint8_t raw[100], back[104];
  for (int n = 0; n < 100; n++) {
    Buf b = { 0 };
    for (int i = 0; i < n; i++) raw[i] = (uint8_t)(i * 37 + n);
    buf_b64(&b, raw, n);
    CHECK(b64_decode(b.p, b.n, back) == n && !memcmp(raw, back, n));
    buf_free(&b);
  }
  CHECK(b64_decode("ab!d", 4, back) == -1);
  char *t = percent("{\"a\":\"#&\"}\xC3");
  CHECK(!strcmp(t, "%7B%22a%22%3A%22%23%26%22%7D%C3")), free(t);
  CHECK(css(1200, 1.5f) == 800 && css(1201, 1.5f) == 801);
  // Which addresses become a link, and when.
  static const struct { const char *msg; int press, want; } link[] = {
#define NAV(u, r) "{\"method\":\"Page.frameRequestedNavigation\",\"params\":{\"reason\":\"" r "\",\"url\":\"" u "\"},\"sessionId\":\"S\"}"
    { NAV("https://a.example/@x", "anchorClick"), 1, 1 }, { NAV("https://a.example/", "anchorClick"), 0, 0 }, { NAV("https://a.example/", "scriptInitiated"), 1, 0 },
    { NAV("https://www.google.com@evil.example/", "anchorClick"), 1, 0 }, { NAV("http://u:p@evil.example?x", "anchorClick"), 1, 0 }, { NAV("https://a.example?m=u@b", "anchorClick"), 1, 1 },
    { NAV("http://preview.localhost/1", "anchorClick"), 1, 0 }, { NAV("file:///etc/passwd", "anchorClick"), 1, 0 } };
  for (size_t i = 0; i < sizeof link / sizeof *link; i++) {
    Page *p = &W.page[0];
    *p = (Page){ .used = 1, .phase = P_LIVE, .press = link[i].press ? now_ms() : 0, .sess = "S" };
    unsigned w = atomic_load(&g_slot[0].ev_w);
    for (int k = 0; k < 2; k++) on_message(link[i].msg, strlen(link[i].msg));
    if ((int)(atomic_load(&g_slot[0].ev_w) - w) != link[i].want) bad++, printf("FAIL link %zu\n", i);
    for (unsigned e = w; e != atomic_load(&g_slot[0].ev_w); e++) free(g_slot[0].ev[e % EVENTS].text);
    atomic_store(&g_slot[0].ev_r, atomic_load(&g_slot[0].ev_w)), *p = (Page){ 0 };
  }
  // Broken and hostile messages: the seeds cut and altered at random.
  static const char *seed[] = {
    "{\"id\":262,\"result\":{\"hasDamage\":true,\"screenshotData\":\"iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAAUSURBVHhe7cEBDQAAAMKg909tDjegAAAA\"},\"sessionId\":\"S\"}",
    "{\"method\":\"Fetch.requestPaused\",\"params\":{\"requestId\":\"interception-job-1.0\",\"request\":{\"url\":\"http://preview.localhost/1\"},\"resourceType\":\"Document\"},\"sessionId\":\"S\"}",
    "{\"method\":\"Page.windowOpen\",\"params\":{\"url\":\"https://example.com/\\u002F\"},\"sessionId\":\"S\"}",
    "{\"method\":\"Runtime.consoleAPICalled\",\"params\":{\"type\":\"error\",\"args\":[{\"value\":\"a\\\\\"}]},\"sessionId\":\"S\"}",
    "{\"id\":263,\"result\":{\"cssContentSize\":{\"height\":1e99}},\"sessionId\":\"S\"}" };
  unsigned r = 1;
  for (int k = 0; k < 200000; k++) {
    Page *p = &W.page[0];
    if (!p->used) *p = (Page){ .used = 1, .visible = 1, .o = { .w = 64, .h = 64, .scale = 1 } };
    p->phase = P_LIVE, p->gen = 1, p->press = now_ms(), strcpy(p->sess, "S"), strcpy(p->url, "http://preview.localhost/1");
    if (!p->o.doc) p->o.doc = calloc(1, sizeof(Doc)), p->o.doc->bytes = calloc(1, 9), p->o.doc->len = 9;
    const char *s = seed[k % 5];
    size_t n = strlen(s);
    char *c = heap(s, n);
    if (k > 100) { n = rand_r(&r) % 3 ? n : 1 + rand_r(&r) % n; for (int i = rand_r(&r) % 6; i--;) c[rand_r(&r) % n] = "\"\\{}[],:u0 \x80"[rand_r(&r) % 12]; }
    char *d = heap(c, n);
    on_message(d, n);
    free(c), free(d);
    W.tx.n = 0, W.strikes = 0;
    unsigned w = atomic_load(&g_slot[0].ev_w);
    for (unsigned e = atomic_load(&g_slot[0].ev_r); e != w; e++) free(g_slot[0].ev[e % EVENTS].text);
    atomic_store(&g_slot[0].ev_r, w);
  }
  page_free(&W.page[0]), buf_free(&W.tx);
  printf(bad ? "%d FAILED\n" : "passed\n", bad);
  return bad != 0;
}
