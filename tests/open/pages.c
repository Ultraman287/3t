// What one page can take from the next, with the real browser and core/src/proxy.ts in front of a stand-in for the internet
// (pages-proxy.ts).   pages flood|names      Built by run.sh. The first page attacks for ten seconds and is closed; the second is honest.
#define main web_test_main
#include "../web/web_test.c"
#undef main
static const char FLOOD[] = "<!doctype html><h1>flood</h1><script>let n=0;const f=async()=>{try{const r=(await fetch('http://h'+(n++)+'.example/big')).body.getReader();"
  "while(!(await r.read()).done);}catch{}setTimeout(f,0)};for(let i=0;i<32;i++)f()</script>";
static const char NAMES[] = "<!doctype html><h1>names</h1><script>let n=0;const f=()=>{const c=new AbortController;setTimeout(()=>c.abort(),500);"
  "fetch('http://slow'+(n++)+'.example/',{mode:'no-cors',signal:c.signal}).catch(()=>{}).then(f)};for(let i=0;i<32;i++)f()</script>";
// Green once the picture is there.
static const char HONEST[] = "<!doctype html><body style='margin:0;background:#a00'><script>const t=()=>{const i=new Image;i.onload=()=>document.body.style.background='#0a0';"
  "i.onerror=()=>setTimeout(t,250);i.src='http://good.example/x.svg?'+Math.random()};t()</script>";
static int green(void) { const uint8_t *p = im[0].copy; return p && p[im[0].stride * 400 + 402 * 4 + 1] > 120 && p[im[0].stride * 400 + 402 * 4 + 2] < 60; }
static double first(double ms) { double t = now(); while (!green() && now() - t < ms) frame(1); return green() ? now() - t : -1; }

int main(int argc, char **argv) {
  int n; const char *what = argc > 1 ? argv[1] : "flood", *evil = strcmp(what, "names") ? FLOOD : NAMES;
  theme = slurp("theme.json", &n);
  if (tx_init("open-pages") || tx_panel_create(W, H) != 0) return 2;
  tx_web_browser b; tx_web_browser_get(&b), run(200, 1);
  open_page(0, HONEST, sizeof HONEST - 1); double before = first(15000);
  CHECK(before >= 0, "an honest page alone has its picture after %.0f ms", before);
  T(tx_web_close(0)), run(300, 1); if (im[0].copy) memset(im[0].copy, 0, (size_t)im[0].stride * im[0].h);
  open_page(0, evil, (int)strlen(evil)), run(11000, 1), T(tx_web_close(0)), run(300, 1); if (im[0].copy) memset(im[0].copy, 0, (size_t)im[0].stride * im[0].h);
  open_page(0, HONEST, sizeof HONEST - 1); double after = first(25000);
  CHECK(after >= 0 && after < 3000, "%s: the honest page after a hostile one has its picture %s (%.0f ms)", strcmp(what, "names") ? "A2" : "A4", after < 0 ? "not within 25 s" : "", after);
  tx_web_shutdown(); tx_shutdown(); return bad != 0;
}
