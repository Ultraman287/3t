// What shim/image.c does with a decoder that was taken over, or a picture that takes for ever.   tests/open/run.sh pictures
// The decoder itself (glycin) is only on the headset: tests/web/image.sh has the bombs and damaged files for it.
#include "../../shim/image.c"
static int bad;
#define SAY(ok, ...) do { int o_ = (ok); printf(o_ ? "ok    " : "FAIL  "), printf(__VA_ARGS__), putchar('\n'), bad |= !o_; } while (0)

static cairo_status_t keep(void *ctx, const unsigned char *b, unsigned n) { Png *o = ctx; memcpy((uint8_t *)o->p + o->n, b, n), o->n += n; return CAIRO_STATUS_SUCCESS; }

// Until it is ready or failed. The state, and how long that took.
static int32_t wait_for(int32_t id, int64_t *took) {
  int32_t w, h, r = 0;
  int64_t from = now_ms();
  while (!(r = tx_image_get(id, &w, &h)) && now_ms() - from < 25000) usleep(5000);
  *took = now_ms() - from;
  return r;
}

int main(int argc, char **argv) {
  if (argc != 2 || chdir(argv[1])) return 2;
  setvbuf(stdout, NULL, _IONBF, 0);
  static uint8_t raw[1 << 20], cut[1 << 20];
  Png o = { raw, 0 };
  cairo_surface_t *s = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, 200, 120);
  cairo_t *cr = cairo_create(s);
  for (int i = 0; i < 40; i++) cairo_set_source_rgba(cr, i / 40., .3, .6, .7), cairo_rectangle(cr, i * 5, i * 2, 30, 40), cairo_fill(cr);
  cairo_destroy(cr), cairo_surface_write_to_png_stream(s, keep, &o), cairo_surface_destroy(s);

  // Damaged answers, with the checksums left wrong (libpng stops) and with only the lengths and sizes changed.
  srand(7);
  int drawn = 0, n = 0;
  int64_t worst = 0;
  for (int64_t end = now_ms() + 15000; now_ms() < end; n++) {
    size_t len = n % 3 ? o.n : (size_t)rand() % o.n;
    memcpy(cut, raw, o.n);
    for (int i = 1 + rand() % 6; i--;) cut[n % 2 ? 8 + rand() % 40 : rand() % (int)o.n] = (uint8_t)rand();
    int64_t t = now_ms();
    cairo_surface_t *r = fitted(cut, len, 1 + rand() % 300, 1 + rand() % 300, 512);
    if (r) drawn++, cairo_surface_destroy(r);
    if (now_ms() - t > worst) worst = now_ms() - t;
  }
  SAY(worst < 1000, "%d damaged answers of a decoder: %d drawn all the same, the slowest took %d ms", n, drawn, (int)worst);

  static const struct { const char *name, *text; int limit; } way[] = {
    { "endless output", "cat /dev/zero", 5000 },
    { "output closed, still running", "exec 1>&-; sleep 60", 5000 },
    { "a child that keeps the output open", "sleep 60 & exit 0", 17000 },
    { "a sudden end", "kill -9 $$", 2000 },
  };
  FILE *f = fopen("pic", "w"); fputs("x", f), fclose(f);
  char path[4200], prog[4200]; realpath("pic", path);
  for (size_t i = 0; i < sizeof way / sizeof *way; i++) {
    snprintf(prog, sizeof prog, "d%zu", i);
    f = fopen(prog, "w"), fprintf(f, "#!/bin/bash\n%s\n", way[i].text), fclose(f), chmod(prog, 0700);
    realpath(prog, prog + 64), setenv("T3_IMAGE_DECODER", prog + 64, 1);
    int64_t took; int32_t id = tx_image_load(path, 300, 300), r = wait_for(id, &took);
    SAY(r == -1 && took < way[i].limit, "%s: failed after %d ms", way[i].name, (int)took);
    tx_image_free(id);
  }

  // The first picture takes as long as it may; its reader closes the thread and opens another one.
  f = fopen("d9", "w"), fprintf(f, "#!/bin/bash\ncase $1 in */slow) sleep 60 ;; *) cat ok.png ;; esac\n"), fclose(f), chmod("d9", 0700);
  f = fopen("ok.png", "w"), fwrite(raw, 1, o.n, f), fclose(f);
  f = fopen("slow", "w"), fputs("x", f), fclose(f);
  char slow[4200], d9[4200]; realpath("slow", slow), realpath("d9", d9), setenv("T3_IMAGE_DECODER", d9, 1);
  int64_t took;
  int32_t a = tx_image_load(slow, 300, 300); usleep(200000), tx_image_free(a);
  int32_t b = tx_image_load(path, 300, 300), r = wait_for(b, &took);
  SAY(r == 1 && took < 2000, "D1: a picture that was put away does not hold up the next one: ready after %d ms", (int)took);
  tx_image_shutdown();
  return bad;
}
