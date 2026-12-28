// raster.c: display lists -> premultiplied BGRA images, with Pango for layout and Cairo for pixels.
//
// Two threads. The app thread lays text out (tx_text must return a height) and records commands.
// The worker only fills pixels. Pango objects never leave the app thread: a finished layout is
// flattened into a Block of glyph ids, positions and cairo_scaled_font_t, which Cairo may share between threads
// (with one exception, see g_font_mu).
//
// Text is laid out per paragraph, and long paragraphs per ~1.5 KB chunk whose last line is handed
// on to the next chunk, so the seam does not show. Each piece is cached, so a streaming message
// only pays for its tail and scrolling pays for no layout at all.
//
// Choices the contract leaves open:
//   tx_begin     -1 when two lists wait unstarted. The worker takes the newest and drops the other.
//   tx_stroke    is drawn inside x,y,w,h, so a border at the panel edge is not cut off.
//   tx_text      "" has height 0. w <= 0 means no wrap, and x is then the left, centre or right point.
//                Trailing blanks of a paragraph do not count.
//                Right-to-left paragraphs start at the right for TX_LEFT. Size is rounded to 1/4 px.
//                Line height is fixed per font size, so emoji or CJK do not shift lines; a line
//                grows only when its ink would run into its neighbours. Bad UTF-8 shows U+FFFD, control codes vanish.
//   commands     outside begin/end, or after a refused begin, do nothing.
//   tx_pixels_*  shares the panel's three images with the lists; whichever finishes last is shown.
#define _GNU_SOURCE
#include "raster.h"
#include <math.h>
#include <pango/pangocairo.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

enum { MAX_PANELS = 64, MAX_OPS = 16384, MAX_DIM = 4096, CHUNK = 1536, BUCKETS = 4096, SPECS = 32, MS_RING = 1024 };
#define CACHE_BYTES (12u << 20)
#define ELLIPSIS "\xE2\x80\xA6"

// ---------------------------------------------------------------- text blocks

typedef struct { int32_t w16, size4, cap, len; int16_t weight; uint8_t font, partial, more; } Key;

typedef struct {
  cairo_scaled_font_t *sf;  // NULL: glyphs without a font, drawn as boxes
  int32_t first, count, baseline;
  float line_w;
  uint8_t rtl;
} Run;

typedef struct Block Block;
struct Block {
  atomic_int refs;
  uint64_t hash;
  Key key;
  Block *chain, *newer, *older;
  size_t bytes;
  int32_t lines, height, consumed, truncated, line_h;
  int32_t nruns, nglyphs;
  Run *runs;
  cairo_glyph_t *glyphs;  // relative to the line start and the block top
  char *raw;
};

typedef struct { int32_t size4; int16_t weight; uint8_t font; PangoFontDescription *desc; int32_t line_h, ascent; uint64_t used; } Spec;

// App thread only.
static PangoFontMap *g_map;
static PangoContext *g_ctx;
static PangoLayout *g_layout;
static Block *g_bucket[BUCKETS], *g_newest, *g_oldest;
static size_t g_cache_bytes;
static Spec g_spec[SPECS];
static uint64_t g_spec_clock;
static struct { Run *v; int32_t n, cap; } g_runs;
static struct { cairo_glyph_t *v; int32_t n, cap; } g_glyphs;
static char g_text[CHUNK * 3 + 8];

// Cairo 1.18 keeps 10 font files open and, to open another, closes one it believes unused, reading that
// count without the font's own lock. So layout and glyph drawing take turns. The worker lets go after
// every run and steps aside when the app thread asks, so a frame waits for one run at most.
static pthread_mutex_t g_font_mu = PTHREAD_MUTEX_INITIALIZER;
static atomic_int g_layout_wants;

static void block_unref(Block *b) {
  if (!b || atomic_fetch_sub_explicit(&b->refs, 1, memory_order_acq_rel) != 1) return;
  for (int i = 0; i < b->nruns; i++) if (b->runs[i].sf) cairo_scaled_font_destroy(b->runs[i].sf);
  free(b);
}

// Copies n raw bytes as clean UTF-8 without line breaks. Stops once `stop` bytes are out and
// returns the raw bytes read, which maps a position in the clean text back to the raw one.
static int32_t sanitize(const char *raw, int32_t n, char *out, int32_t stop, int32_t *out_len) {
  const uint8_t *s = (const uint8_t *)raw;
  int32_t i = 0, o = 0;
  while (i < n && o < stop) {
    uint8_t c = s[i];
    if (c < 0x80) {
      i++;
      if (c == '\t' || (c >= 0x20 && c != 0x7F)) out[o++] = (char)c;
      else if (c >= 0x0A && c <= 0x0D) out[o++] = ' ';
      continue;
    }
    int need = c >= 0xC2 && c <= 0xDF ? 1 : (c & 0xF0) == 0xE0 ? 2 : c >= 0xF0 && c <= 0xF4 ? 3 : 0;
    int lo = c == 0xE0 ? 0xA0 : c == 0xF0 ? 0x90 : 0x80, hi = c == 0xED ? 0x9F : c == 0xF4 ? 0x8F : 0xBF, k = 1;
    for (; need && k <= need && i + k < n; k++) {
      if (s[i + k] < lo || s[i + k] > hi) break;
      lo = 0x80, hi = 0xBF;
    }
    if (!need || k <= need) {
      memcpy(out + o, "\xEF\xBF\xBD", 3), o += 3, i += k;
    } else if (c == 0xC2 && s[i + 1] < 0xA0) {
      i += 2;  // C1 control
    } else if (c == 0xE2 && s[i + 1] == 0x80 && (s[i + 2] == 0xA8 || s[i + 2] == 0xA9)) {
      out[o++] = ' ', i += 3;  // line and paragraph separators
    } else {
      memcpy(out + o, s + i, need + 1), o += need + 1, i += need + 1;
    }
  }
  if (out_len) *out_len = o;
  return i;
}

static Spec *spec_get(const Key *k) {
  Spec *s = &g_spec[0];
  for (int i = 0; i < SPECS; i++) {
    Spec *c = &g_spec[i];
    if (c->desc && c->size4 == k->size4 && c->weight == k->weight && c->font == k->font) { c->used = ++g_spec_clock; return c; }
    if (c->used < s->used) s = c;
  }
  if (s->desc) pango_font_description_free(s->desc);
  s->size4 = k->size4, s->weight = k->weight, s->font = k->font, s->used = ++g_spec_clock;
  s->desc = pango_font_description_new();
  pango_font_description_set_family_static(s->desc, k->font == TX_MONO ? "Noto Sans Mono,Noto Sans Arabic,monospace" : "Noto Sans,Noto Sans Arabic,sans-serif");
  pango_font_description_set_weight(s->desc, k->weight);
  pango_font_description_set_absolute_size(s->desc, k->size4 * (PANGO_SCALE / 4.0));
  pango_layout_set_font_description(g_layout, s->desc);
  pango_layout_set_text(g_layout, "", 0);
  PangoRectangle r;
  pango_layout_line_get_extents(pango_layout_get_line_readonly(g_layout, 0), NULL, &r);
  s->line_h = (int32_t)ceil(r.height / (double)PANGO_SCALE);
  s->ascent = (int32_t)lround(-r.y / (double)PANGO_SCALE);
  return s;
}

static int grow(void **v, int32_t *cap, int32_t need, size_t item) {
  if (need <= *cap) return 1;
  int32_t c = *cap ? *cap : 64;
  while (c < need) c *= 2;
  void *p = realloc(*v, (size_t)c * item);
  if (!p) return 0;
  *v = p, *cap = c;
  return 1;
}

static void flatten_line(PangoLayoutLine *line, const Spec *spec, int32_t *height) {
  PangoRectangle r, ink;
  pango_layout_line_get_extents(line, NULL, &r);
  int32_t h = spec->line_h, ascent = spec->ascent;
  if (r.height > h * PANGO_SCALE) {  // some fallback font asks for more: give it only what its ink needs
    pango_layout_line_get_extents(line, &ink, NULL);
    int32_t slack = h / 12, up = -ink.y / PANGO_SCALE - ascent, down = (ink.y + ink.height) / PANGO_SCALE - (h - ascent);
    if (up > slack) ascent += up > h ? h : up, h += up > h ? h : up;
    if (down > slack) h += down > spec->line_h ? spec->line_h : down;
  }
  int32_t baseline = *height + ascent;
  *height += h;
  double x = 0;
  for (GSList *l = line->runs; l; l = l->next) {
    PangoGlyphItem *item = l->data;
    PangoGlyphString *gs = item->glyphs;
    PangoFont *font = item->item->analysis.font;
    cairo_scaled_font_t *sf = font ? pango_cairo_font_get_scaled_font(PANGO_CAIRO_FONT(font)) : NULL;
    if (sf && cairo_scaled_font_status(sf)) sf = NULL;
    x += item->start_x_offset / (double)PANGO_SCALE;
    Run *run = NULL;
    for (int i = 0; i < gs->num_glyphs; i++) {
      PangoGlyphInfo *g = &gs->glyphs[i];
      double adv = g->geometry.width / (double)PANGO_SCALE;
      if (g->glyph != PANGO_GLYPH_EMPTY) {
        cairo_scaled_font_t *want = g->glyph & PANGO_GLYPH_UNKNOWN_FLAG ? NULL : sf;
        if (!run || run->sf != want) {
          if (!grow((void **)&g_runs.v, &g_runs.cap, g_runs.n + 1, sizeof(Run))) return;
          run = &g_runs.v[g_runs.n++];
          *run = (Run){ .sf = want ? cairo_scaled_font_reference(want) : NULL, .first = g_glyphs.n, .baseline = baseline,
                        .line_w = r.width / (float)PANGO_SCALE, .rtl = line->resolved_dir == PANGO_DIRECTION_RTL };
        }
        if (!grow((void **)&g_glyphs.v, &g_glyphs.cap, g_glyphs.n + 1, sizeof(cairo_glyph_t))) return;
        cairo_glyph_t *out = &g_glyphs.v[g_glyphs.n++];
        out->index = want ? g->glyph : (unsigned long)(adv * 64);  // a box keeps its advance here
        out->x = x + g->geometry.x_offset / (double)PANGO_SCALE;
        out->y = baseline + g->geometry.y_offset / (double)PANGO_SCALE;
        run->count++;
      }
      x += adv;
    }
    x += item->end_x_offset / (double)PANGO_SCALE;
  }
}

static Block *block_build_locked(const Key *k, uint64_t hash, const char *raw) {
  const Spec *spec = spec_get(k);
  int32_t n;
  sanitize(raw, k->len, g_text, INT32_MAX, &n);
  pango_layout_set_font_description(g_layout, spec->desc);
  pango_layout_set_width(g_layout, k->w16 > 0 ? k->w16 * (PANGO_SCALE / 16) : -1);
  pango_layout_set_ellipsize(g_layout, PANGO_ELLIPSIZE_NONE);
  pango_layout_set_text(g_layout, g_text, n);
  int32_t total = pango_layout_get_line_count(g_layout), use = total, consumed = k->len;
  if (k->partial && k->w16 > 0 && total > 1) {
    use = total - 1;
    consumed = sanitize(raw, k->len, g_text, pango_layout_get_line_readonly(g_layout, use)->start_index, NULL);
    sanitize(raw, k->len, g_text, INT32_MAX, &n);
  }
  int cut = k->cap && (use > k->cap || (k->more && use == k->cap));
  int32_t whole = cut ? k->cap - 1 : use, height = 0;
  g_runs.n = g_glyphs.n = 0;
  for (int32_t i = 0; i < whole; i++) flatten_line(pango_layout_get_line_readonly(g_layout, i), spec, &height);
  if (cut) {
    int32_t start = pango_layout_get_line_readonly(g_layout, whole)->start_index;
    if (k->more) memcpy(g_text + n, ELLIPSIS, 3), n += 3;
    pango_layout_set_ellipsize(g_layout, PANGO_ELLIPSIZE_END);
    pango_layout_set_text(g_layout, g_text + start, n - start);
    flatten_line(pango_layout_get_line_readonly(g_layout, 0), spec, &height);
    use = k->cap;
  }
  size_t runs = g_runs.n * sizeof(Run), glyphs = g_glyphs.n * sizeof(cairo_glyph_t);
  size_t bytes = sizeof(Block) + glyphs + runs + (size_t)k->len;
  Block *b = malloc(bytes);
  if (!b) {
    for (int i = 0; i < g_runs.n; i++) if (g_runs.v[i].sf) cairo_scaled_font_destroy(g_runs.v[i].sf);
    return NULL;
  }
  *b = (Block){ .hash = hash, .key = *k, .bytes = bytes, .lines = use, .height = height, .consumed = consumed,
                .truncated = cut, .line_h = spec->line_h, .nruns = g_runs.n, .nglyphs = g_glyphs.n };
  atomic_init(&b->refs, 1);
  b->glyphs = (cairo_glyph_t *)(b + 1);
  b->runs = (Run *)((char *)b->glyphs + glyphs);
  b->raw = (char *)b->runs + runs;
  if (glyphs) memcpy(b->glyphs, g_glyphs.v, glyphs);
  if (runs) memcpy(b->runs, g_runs.v, runs);
  memcpy(b->raw, raw, k->len);
  return b;
}

static Block *block_build(const Key *k, uint64_t hash, const char *raw) {
  atomic_store(&g_layout_wants, 1);
  pthread_mutex_lock(&g_font_mu);
  atomic_store(&g_layout_wants, 0);
  Block *b = block_build_locked(k, hash, raw);
  pthread_mutex_unlock(&g_font_mu);
  return b;
}

static uint64_t hash_bytes(const char *p, int32_t n, uint64_t h) {
  for (; n >= 8; p += 8, n -= 8) { uint64_t v; memcpy(&v, p, 8); h = (h ^ v) * 0x9E3779B97F4A7C15u; h ^= h >> 29; }
  uint64_t v = 0;
  if (n) memcpy(&v, p, n);
  h = (h ^ v ^ ((uint64_t)n << 56)) * 0xBF58476D1CE4E5B9u;
  return h ^ h >> 32;
}

static void lru_unlink(Block *b) {
  *(b->newer ? &b->newer->older : &g_newest) = b->older;
  *(b->older ? &b->older->newer : &g_oldest) = b->newer;
}

static void lru_push(Block *b) {
  b->newer = NULL, b->older = g_newest;
  *(g_newest ? &g_newest->newer : &g_oldest) = b;
  g_newest = b;
}

static void cache_trim(size_t limit) {
  while (g_oldest && g_cache_bytes > limit) {
    Block *b = g_oldest, **p = &g_bucket[b->hash % BUCKETS];
    while (*p != b) p = &(*p)->chain;
    *p = b->chain;
    lru_unlink(b);
    g_cache_bytes -= b->bytes;
    block_unref(b);
  }
}

// Borrowed from the cache: take a reference to keep it past the next call.
static Block *block_get(const Key *k, const char *raw) {
  uint64_t h = hash_bytes((const char *)k, sizeof *k, 0x51ED270B7A2FCE1Du);
  h = hash_bytes(raw, k->len, h);
  for (Block *b = g_bucket[h % BUCKETS]; b; b = b->chain) {
    if (b->hash != h || memcmp(&b->key, k, sizeof *k) || memcmp(b->raw, raw, k->len)) continue;
    if (b != g_newest) lru_unlink(b), lru_push(b);
    return b;
  }
  Block *b = block_build(k, h, raw);
  if (!b) return NULL;
  b->chain = g_bucket[h % BUCKETS];
  g_bucket[h % BUCKETS] = b;
  lru_push(b);
  g_cache_bytes += b->bytes;
  if (g_cache_bytes > CACHE_BYTES) cache_trim(b->bytes > CACHE_BYTES ? b->bytes : CACHE_BYTES);
  return b;
}

static int has_ink(const char *p, const char *end) {
  while (p < end && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
  return p < end;
}

typedef void Emit(void *ctx, Block *b, int32_t y);

static int32_t walk(float w, int32_t max_lines, float size, int32_t weight, int32_t font, const char *text, Emit *emit, void *ctx) {
  if (!g_layout || !text || !*text || !(size > 0) || isnan(w)) return 0;
  Key k;
  memset(&k, 0, sizeof k);  // padding is hashed and compared
  size = size > 1000 ? 1000 : size;
  k.size4 = (int32_t)lroundf(size * 4) < 4 ? 4 : (int32_t)lroundf(size * 4);
  k.w16 = w <= 0 ? 0 : w < 1 ? 16 : w > 16384 ? 16384 * 16 : (int32_t)(w * 16);
  // Two weights only. Cairo keeps 10 font files open, and a third weight (times Latin, CJK, Arabic) makes it close
  // and reopen files inside frames, 2 to 10 ms each time.
  k.weight = weight < 550 ? 400 : 600;
  k.font = font == TX_MONO;
  const char *p = text, *end = text + strlen(text);
  int32_t left = max_lines, y = 0;
  for (;;) {
    const char *nl = memchr(p, '\n', end - p), *stop = nl ? nl : end;
    while (stop > p && (stop[-1] == ' ' || stop[-1] == '\r' || stop[-1] == '\t')) stop--;  // must not wrap onto a line of its own
    for (;;) {
      int32_t limit = CHUNK;
      if (max_lines > 0) {
        float guess = left * (k.w16 / (4.0f * k.size4) * 8 + 64);  // about 8 narrow letters per em
        limit = guess < 256 ? 256 : guess > CHUNK ? CHUNK : (int32_t)guess;
      }
      k.partial = stop - p > limit;
      k.len = k.partial ? limit : (int32_t)(stop - p);
      if (k.partial) for (int i = 0; i < 3 && (p[k.len] & 0xC0) == 0x80; i++) k.len--;
      k.cap = max_lines > 0 ? left : 0, k.more = 0;
      Block *b = block_get(&k, p);
      if (!b) return y;
      if (k.cap && !b->truncated && b->lines >= left && has_ink(p + b->consumed, end)) {
        k.more = 1;
        if (!(b = block_get(&k, p))) return y;
      }
      if (emit) emit(ctx, b, y);
      y += b->height;
      if (k.cap && (left -= b->lines) <= 0) return y;
      if (!k.partial || !k.w16) break;  // the far end of an unwrapped line is off any panel
      p += b->consumed;
    }
    if (!nl) return y;
    p = nl + 1;
  }
}

// ---------------------------------------------------------------- panels and display lists

enum { OP_RECT, OP_STROKE, OP_CIRCLE, OP_CLIP, OP_TEXT, OP_IMAGE };
typedef struct { int32_t op, align; float x, y, w, h, r, lw; uint32_t rgba; union { Block *block; cairo_surface_t *image; }; } Op;

enum { L_FREE, L_REC, L_WAIT, L_BUSY };
typedef struct { int32_t state, n, cap; uint32_t clear; uint64_t seq; Op *ops; } List;

enum { I_FREE, I_BUSY, I_READY, I_HELD };
typedef struct {
  int32_t w, h, max_h, top, dead, busy;  // top: of the image held; busy: images being filled now, by the worker or through tx_pixels_begin
  List list[3];              // at most two wait or record while one is drawn
  struct { int32_t state, h, top; cairo_surface_t *s; } img[3];  // drawn, ready, held
} Panel;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;  // held for bookkeeping only, never while drawing
static pthread_cond_t g_work = PTHREAD_COND_INITIALIZER, g_idle = PTHREAD_COND_INITIALIZER;
static Panel *g_panel[MAX_PANELS];
static List *g_rec[MAX_PANELS];  // app thread only
static struct { Panel *p; int32_t k, no; } g_pix[MAX_PANELS];  // handed out by tx_pixels_begin; may outlive its panel
static uint64_t g_seq;
static int g_run, g_drawing;
static pthread_t g_thread;
static float g_ms[MS_RING];
static uint64_t g_ms_n;

static void list_reset(List *l) {
  for (int i = 0; i < l->n; i++) {
    if (l->ops[i].op == OP_TEXT) block_unref(l->ops[i].block);
    else if (l->ops[i].op == OP_IMAGE) cairo_surface_destroy(l->ops[i].image);
  }
  l->n = 0;
}

static void panel_free(Panel *p) {
  for (int i = 0; i < 3; i++) {
    list_reset(&p->list[i]);
    free(p->list[i].ops);
    if (p->img[i].s) cairo_surface_destroy(p->img[i].s);
  }
  free(p);
}

int32_t tx_begin(int32_t id, uint32_t clear_rgba) {
  if (id < 0 || id >= MAX_PANELS) return -1;
  List *l = g_rec[id];
  if (!l) {
    pthread_mutex_lock(&g_mu);
    Panel *p = g_panel[id];
    int waiting = 0;
    for (int i = 0; p && i < 3; i++) {
      if (p->list[i].state == L_WAIT) waiting++;
      else if (p->list[i].state == L_FREE) l = &p->list[i];
    }
    if (waiting >= 2) l = NULL;
    if (l) l->state = L_REC;
    pthread_mutex_unlock(&g_mu);
    if (!l) return -1;
  }
  list_reset(l);
  l->clear = clear_rgba;
  g_rec[id] = l;
  return 0;
}

void tx_end(int32_t id) {
  if (id < 0 || id >= MAX_PANELS || !g_rec[id]) return;
  pthread_mutex_lock(&g_mu);
  g_rec[id]->state = L_WAIT;
  g_rec[id]->seq = ++g_seq;
  pthread_cond_signal(&g_work);
  pthread_mutex_unlock(&g_mu);
  g_rec[id] = NULL;
}

static Op *op_add(int32_t id, int32_t op, float x, float y, float w, float h, uint32_t rgba) {
  List *l = id >= 0 && id < MAX_PANELS ? g_rec[id] : NULL;
  if (!l || l->n >= MAX_OPS || !isfinite(x) || !isfinite(y) || !isfinite(w) || !isfinite(h)) return NULL;
  if (!grow((void **)&l->ops, &l->cap, l->n + 1, sizeof(Op))) return NULL;
  Op *o = &l->ops[l->n++];
  *o = (Op){ .op = op, .x = x, .y = y, .w = w, .h = h, .rgba = rgba };
  return o;
}

void tx_rect(int32_t id, float x, float y, float w, float h, float radius, uint32_t rgba) {
  if (!(w > 0 && h > 0) || !(rgba & 255)) return;
  Op *o = op_add(id, OP_RECT, x, y, w, h, rgba);
  if (o) o->r = radius > 0 ? radius : 0;
}

void tx_stroke(int32_t id, float x, float y, float w, float h, float radius, float width, uint32_t rgba) {
  if (!(w > 0 && h > 0 && width > 0) || !(rgba & 255)) return;
  if (width * 2 >= w || width * 2 >= h) { tx_rect(id, x, y, w, h, radius, rgba); return; }
  Op *o = op_add(id, OP_STROKE, x + width / 2, y + width / 2, w - width, h - width, rgba);
  if (o) o->r = radius > width / 2 ? radius - width / 2 : 0, o->lw = width;
}

void tx_circle(int32_t id, float cx, float cy, float r, uint32_t rgba) {
  if (r > 0 && (rgba & 255)) op_add(id, OP_CIRCLE, cx, cy, r, r, rgba);
}

void tx_clip(int32_t id, float x, float y, float w, float h) { op_add(id, OP_CLIP, x, y, w, h > 0 ? h : 0, 0); }

// The picture's own pixels, so that drawing it again costs a copy. The list keeps it alive.
void tx_image(int32_t id, int32_t image, float x, float y) {
  cairo_surface_t *s = image_ref ? image_ref(image) : NULL;
  Op *o = s ? op_add(id, OP_IMAGE, roundf(x), roundf(y), 0, 0, 0) : NULL;
  if (o) o->image = s;
  else if (s) cairo_surface_destroy(s);
}

typedef struct { int32_t id, align, panel_h; float x, y, w; uint32_t rgba; } TextCtx;

static void emit_text(void *ctx, Block *b, int32_t y) {
  TextCtx *t = ctx;
  float top = t->y + y;
  if (top > t->panel_h || top + b->height < -b->line_h || !b->nruns) return;  // no ink on the panel
  Op *o = op_add(t->id, OP_TEXT, t->x, top, t->w > 0 ? t->w : 0, 0, t->rgba);
  if (!o) return;
  o->align = t->align;
  o->block = b;
  atomic_fetch_add_explicit(&b->refs, 1, memory_order_relaxed);
}

float tx_text(int32_t id, float x, float y, float w, int32_t max_lines, float size_px, int32_t weight, int32_t font,
              int32_t align, uint32_t rgba, const char *utf8) {
  int draws = id >= 0 && id < MAX_PANELS && g_rec[id] && isfinite(x) && isfinite(y) && (rgba & 255);
  // Only this thread creates or removes panels, so the size needs no lock.
  TextCtx t = { .id = id, .align = align, .panel_h = draws ? g_panel[id]->h : 0, .x = x, .y = roundf(y), .w = w, .rgba = rgba };
  return (float)walk(w, max_lines, size_px, weight, font, utf8, draws ? emit_text : NULL, &t);
}

float tx_measure(float w, int32_t max_lines, float size_px, int32_t weight, int32_t font, const char *utf8) {
  return (float)walk(w, max_lines, size_px, weight, font, utf8, NULL, NULL);
}

// ---------------------------------------------------------------- worker

static void set_rgba(cairo_t *cr, uint32_t c) {
  cairo_set_source_rgba(cr, (c >> 24) / 255.0, (c >> 16 & 255) / 255.0, (c >> 8 & 255) / 255.0, (c & 255) / 255.0);
}

static void rect_path(cairo_t *cr, const Op *o) {
  double r = o->r, x = o->x, y = o->y, w = o->w, h = o->h;
  if (r > w / 2) r = w / 2;
  if (r > h / 2) r = h / 2;
  cairo_new_path(cr);
  if (r < 0.05) { cairo_rectangle(cr, x, y, w, h); return; }
  cairo_arc(cr, x + w - r, y + r, r, -G_PI_2, 0);
  cairo_arc(cr, x + w - r, y + h - r, r, 0, G_PI_2);
  cairo_arc(cr, x + r, y + h - r, r, G_PI_2, G_PI);
  cairo_arc(cr, x + r, y + r, r, G_PI, 3 * G_PI_2);
  cairo_close_path(cr);
}

static void draw_text(cairo_t *cr, const Op *o, int32_t panel_h) {
  const Block *b = o->block;
  cairo_glyph_t tmp[256];
  for (int i = 0; i < b->nruns; i++) {
    const Run *r = &b->runs[i];
    if (o->y + r->baseline < -b->line_h || o->y + r->baseline > panel_h + 2 * b->line_h) continue;
    double f = o->align == TX_CENTER ? 0.5 : o->align == TX_RIGHT || (r->rtl && o->w > 0) ? 1 : 0;
    double dx = o->x + f * (o->w - r->line_w);
    if (r->sf) cairo_set_scaled_font(cr, r->sf);
    for (int at = 0, n; at < r->count; at += n) {
      n = r->count - at < 256 ? r->count - at : 256;
      for (int j = 0; j < n; j++) {
        const cairo_glyph_t *g = &b->glyphs[r->first + at + j];
        tmp[j] = (cairo_glyph_t){ g->index, g->x + dx, g->y + o->y };
        if (!r->sf && g->index > 192) {
          double h = b->line_h * 0.5;
          cairo_rectangle(cr, tmp[j].x + 1.5, tmp[j].y - h, g->index / 64.0 - 3, h);
          cairo_set_line_width(cr, 1);
          cairo_stroke(cr);
        }
      }
      if (!r->sf) continue;
      while (atomic_load(&g_layout_wants)) usleep(20);
      pthread_mutex_lock(&g_font_mu);
      cairo_show_glyphs(cr, tmp, n);
      pthread_mutex_unlock(&g_font_mu);
    }
  }
}

static void draw(cairo_surface_t *s, const List *l, int32_t panel_h) {
  cairo_t *cr = cairo_create(s);
  cairo_set_operator(cr, CAIRO_OPERATOR_SOURCE);
  set_rgba(cr, l->clear);
  cairo_paint(cr);
  cairo_set_operator(cr, CAIRO_OPERATOR_OVER);
  for (int i = 0; i < l->n; i++) {
    const Op *o = &l->ops[i];
    if (o->op == OP_CLIP) {
      cairo_reset_clip(cr);
      if (o->w > 0) cairo_new_path(cr), cairo_rectangle(cr, o->x, o->y, o->w, o->h), cairo_clip(cr);
      continue;
    }
    if (o->op == OP_IMAGE) { cairo_set_source_surface(cr, o->image, o->x, o->y), cairo_paint(cr); continue; }
    set_rgba(cr, o->rgba);
    if (o->op == OP_TEXT) draw_text(cr, o, panel_h);
    else if (o->op == OP_CIRCLE) cairo_new_path(cr), cairo_arc(cr, o->x, o->y, o->w, 0, 2 * G_PI), cairo_fill(cr);
    else {
      rect_path(cr, o);
      if (o->op == OP_RECT) cairo_fill(cr);
      else cairo_set_line_width(cr, o->lw), cairo_stroke(cr);
    }
  }
  cairo_destroy(cr);
  cairo_surface_flush(s);
}

static int free_image(const Panel *p) {
  for (int k = 0; k < 3; k++) if (p->img[k].state == I_FREE) return k;
  return -1;
}

static int image_ready(Panel *p, int k) {
  if (!p->img[k].s) p->img[k].s = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, p->w, p->max_h);  // rows never filled take no memory
  p->img[k].h = p->h, p->img[k].top = 0;
  return cairo_surface_status(p->img[k].s) == CAIRO_STATUS_SUCCESS;
}

// Publishes a filled image. 1 when the panel died meanwhile and the caller must free it. Under g_mu.
static int image_done(Panel *p, int k, int ok) {
  if (ok) for (int j = 0; j < 3; j++) if (p->img[j].state == I_READY) p->img[j].state = I_FREE;
  p->img[k].state = ok ? I_READY : I_FREE;
  return --p->busy == 0 && p->dead;
}

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static void *worker(void *arg) {
  (void)arg;
  pthread_setname_np(pthread_self(), "tx-raster");
  setpriority(PRIO_PROCESS, (id_t)syscall(SYS_gettid), 5);  // on Linux this is per thread: yield to the frame loop
  pthread_mutex_lock(&g_mu);
  for (;;) {
    // The panel that has waited longest goes first, so a busy panel cannot starve the rest.
    Panel *p = NULL;
    uint64_t oldest = UINT64_MAX;
    for (int i = 0; i < MAX_PANELS; i++) for (int j = 0; g_panel[i] && j < 3; j++) {
      List *c = &g_panel[i]->list[j];
      if (c->state == L_WAIT && c->seq < oldest && free_image(g_panel[i]) >= 0) oldest = c->seq, p = g_panel[i];
    }
    if (!g_run) break;
    if (!p) {
      pthread_cond_broadcast(&g_idle);
      pthread_cond_wait(&g_work, &g_mu);
      continue;
    }
    List *l = NULL;
    for (int j = 0; j < 3; j++) if (p->list[j].state == L_WAIT) {
      List *c = &p->list[j], *drop = l && c->seq < l->seq ? c : l;
      if (drop) drop->state = L_FREE;
      if (drop != c) l = c;
    }
    int k = free_image(p);
    l->state = L_BUSY, p->img[k].state = I_BUSY, p->busy++, g_drawing = 1;
    pthread_mutex_unlock(&g_mu);

    double t0 = now_ms();
    int ok = image_ready(p, k);
    if (ok) draw(p->img[k].s, l, p->h);
    float ms = (float)(now_ms() - t0);
    list_reset(l);

    pthread_mutex_lock(&g_mu);
    l->state = L_FREE, g_drawing = 0;
    g_ms[g_ms_n++ % MS_RING] = ms;
    if (image_done(p, k, ok)) {
      pthread_mutex_unlock(&g_mu);
      panel_free(p);
      pthread_mutex_lock(&g_mu);
    }
  }
  pthread_mutex_unlock(&g_mu);
  return NULL;
}

// ---------------------------------------------------------------- pixels from elsewhere, any one thread per panel

uint8_t *tx_pixels_begin(int32_t id, int32_t w, int32_t h, int32_t *stride) {
  if (id < 0 || id >= MAX_PANELS) return NULL;
  pthread_mutex_lock(&g_mu);
  Panel *p = g_run && !g_pix[id].p ? g_panel[id] : NULL;
  int k = p && p->w == w && h >= p->h && h <= p->max_h ? free_image(p) : -1;
  for (int i = 0; i < 3 && k >= 0; i++) if (p->img[i].state == I_READY) k = -1;
  if (k >= 0) p->img[k].state = I_BUSY, p->busy++, g_pix[id].p = p, g_pix[id].k = k, g_pix[id].no = 0;
  pthread_mutex_unlock(&g_mu);
  if (k < 0) return NULL;
  if (!image_ready(p, k)) { tx_pixels_end(id, 0); return NULL; }
  p->img[k].h = h;
  cairo_surface_flush(p->img[k].s);
  *stride = cairo_image_surface_get_stride(p->img[k].s);
  return cairo_image_surface_get_data(p->img[k].s);
}

void tx_pixels_end(int32_t id, int32_t ok) {
  if (id < 0 || id >= MAX_PANELS) return;
  pthread_mutex_lock(&g_mu);
  Panel *p = g_pix[id].p;
  int k = g_pix[id].k, gone = 0;
  if (p) {
    ok = ok && !g_pix[id].no;
    if (ok) cairo_surface_mark_dirty(p->img[k].s);
    g_pix[id].p = NULL;
    gone = image_done(p, k, ok);
    pthread_cond_broadcast(&g_work);  // a list may have waited for a free image, or raster_shutdown for us
  }
  pthread_mutex_unlock(&g_mu);
  if (gone) panel_free(p);
}

void raster_pixels_top(int32_t id, int32_t top) { if (id >= 0 && id < MAX_PANELS && g_pix[id].p) g_pix[id].p->img[g_pix[id].k].top = top; }

void raster_pixels_void(int32_t id) {
  if (id < 0 || id >= MAX_PANELS) return;
  pthread_mutex_lock(&g_mu);
  g_pix[id].no = 1;
  pthread_mutex_unlock(&g_mu);
}

// ---------------------------------------------------------------- backend side

int32_t raster_init(void) {
  if (g_run) return 0;
  g_map = pango_cairo_font_map_new();
  if (!g_map) return -1;
  g_ctx = pango_font_map_create_context(g_map);
  // The headset resamples every panel, so hinting to our pixel grid would only distort letter shapes.
  cairo_font_options_t *fo = cairo_font_options_create();
  cairo_font_options_set_antialias(fo, CAIRO_ANTIALIAS_GRAY);
  cairo_font_options_set_hint_style(fo, CAIRO_HINT_STYLE_NONE);
  cairo_font_options_set_hint_metrics(fo, CAIRO_HINT_METRICS_OFF);
  pango_cairo_context_set_font_options(g_ctx, fo);
  cairo_font_options_destroy(fo);
  pango_context_set_round_glyph_positions(g_ctx, FALSE);
  pango_context_set_language(g_ctx, pango_language_from_string("en"));
  g_layout = pango_layout_new(g_ctx);
  pango_layout_set_wrap(g_layout, PANGO_WRAP_WORD_CHAR);
  PangoAttrList *attrs = pango_attr_list_new();
  pango_attr_list_insert(attrs, pango_attr_insert_hyphens_new(FALSE));  // no invented "-" in paths and code
  pango_layout_set_attributes(g_layout, attrs);
  pango_attr_list_unref(attrs);
  // Loads the font list and the fallback fonts now rather than inside a frame.
  tx_measure(0, 1, 28, 400, TX_SANS, "Aa \xE6\xBC\xA2\xE5\xAD\x97 \xF0\x9F\x98\x80 " ELLIPSIS);
  tx_measure(0, 1, 28, 400, TX_MONO, "Aa \xE6\xBC\xA2\xE5\xAD\x97 \xF0\x9F\x98\x80 " ELLIPSIS);
  g_run = 1;
  if (pthread_create(&g_thread, NULL, worker, NULL)) { g_run = 0; raster_shutdown(); return -1; }
  return 0;
}

void raster_shutdown(void) {
  if (g_run) {
    pthread_mutex_lock(&g_mu);
    g_run = 0;
    pthread_cond_signal(&g_work);
    pthread_mutex_unlock(&g_mu);
    pthread_join(g_thread, NULL);
    pthread_mutex_lock(&g_mu);  // a decoder may still write into an image: it ends within one frame
    for (int i = 0; i < MAX_PANELS; i++) while (g_pix[i].p) pthread_cond_wait(&g_work, &g_mu);
    pthread_mutex_unlock(&g_mu);
  }
  for (int i = 0; i < MAX_PANELS; i++) {
    if (g_panel[i]) panel_free(g_panel[i]);
    g_panel[i] = NULL, g_rec[i] = NULL;
  }
  cache_trim(0);
  for (int i = 0; i < SPECS; i++) if (g_spec[i].desc) pango_font_description_free(g_spec[i].desc);
  memset(g_spec, 0, sizeof g_spec);
  free(g_runs.v), free(g_glyphs.v);
  memset(&g_runs, 0, sizeof g_runs), memset(&g_glyphs, 0, sizeof g_glyphs);
  g_clear_object(&g_layout);
  g_clear_object(&g_ctx);
  g_clear_object(&g_map);
}

int32_t raster_panel_create(int32_t id, int32_t w_px, int32_t h_px) {
  if (id < 0 || id >= MAX_PANELS || g_panel[id] || w_px < 1 || h_px < 1 || w_px > MAX_DIM || h_px > MAX_DIM) return -1;
  Panel *p = calloc(1, sizeof *p);
  if (!p) return -1;
  p->w = w_px, p->h = p->max_h = h_px;
  pthread_mutex_lock(&g_mu);
  g_panel[id] = p;
  pthread_mutex_unlock(&g_mu);
  return 0;
}

void raster_panel_tall(int32_t id, int32_t max_h) { if (max_h > g_panel[id]->h && max_h <= MAX_DIM) g_panel[id]->max_h = max_h; }
int32_t raster_panel_max(int32_t id) { return id < 0 || id >= MAX_PANELS || !g_panel[id] ? -1 : g_panel[id]->max_h; }

// Also ends any image the caller still holds from raster_acquire.
void raster_panel_destroy(int32_t id) {
  if (id < 0 || id >= MAX_PANELS || !g_panel[id]) return;
  pthread_mutex_lock(&g_mu);
  Panel *p = g_panel[id];
  g_panel[id] = NULL, g_rec[id] = NULL;
  int busy = p->dead = p->busy;  // whoever fills an image of it now frees it afterwards
  pthread_mutex_unlock(&g_mu);
  if (!busy) panel_free(p);
}

const uint8_t *raster_acquire(int32_t id, int32_t *w, int32_t *h, int32_t *stride) {
  const uint8_t *data = NULL;
  if (id < 0 || id >= MAX_PANELS) return NULL;
  pthread_mutex_lock(&g_mu);
  Panel *p = g_panel[id];
  int ready = -1, held = 0;
  for (int i = 0; p && i < 3; i++) {
    if (p->img[i].state == I_READY) ready = i;
    held |= p->img[i].state == I_HELD;
  }
  if (ready >= 0 && !held) {
    p->img[ready].state = I_HELD;
    data = cairo_image_surface_get_data(p->img[ready].s);
    *w = p->w, *h = p->img[ready].h, *stride = cairo_image_surface_get_stride(p->img[ready].s);
    p->top = p->img[ready].top;
  }
  pthread_mutex_unlock(&g_mu);
  return data;
}

int32_t raster_top(int32_t id) { return id < 0 || id >= MAX_PANELS || !g_panel[id] ? 0 : g_panel[id]->top; }

void raster_release(int32_t id) {
  if (id < 0 || id >= MAX_PANELS) return;
  pthread_mutex_lock(&g_mu);
  int waited = 0;
  for (int i = 0; g_panel[id] && i < 3; i++) {
    if (g_panel[id]->img[i].state == I_HELD) g_panel[id]->img[i].state = I_FREE;
    waited |= g_panel[id]->list[i].state == L_WAIT;
  }
  if (waited) pthread_cond_signal(&g_work);  // the list may have waited for this image
  pthread_mutex_unlock(&g_mu);
}

int32_t raster_panel_size(int32_t id, int32_t *w, int32_t *h) {
  // For the thread that creates and destroys panels, so no lock.
  if (id < 0 || id >= MAX_PANELS || !g_panel[id]) return -1;
  *w = g_panel[id]->w, *h = g_panel[id]->h;
  return 0;
}

static int cmp_float(const void *a, const void *b) {
  float x = *(const float *)a, y = *(const float *)b;
  return (x > y) - (x < y);
}

void raster_get_ms(float *p50, float *p99) {
  float v[MS_RING];
  pthread_mutex_lock(&g_mu);
  int n = g_ms_n < MS_RING ? (int)g_ms_n : MS_RING;
  memcpy(v, g_ms, n * sizeof *v);
  pthread_mutex_unlock(&g_mu);
  qsort(v, n, sizeof *v, cmp_float);
  *p50 = n ? v[n / 2] : 0;
  *p99 = n ? v[n * 99 / 100] : 0;
}

// Not in raster.h: sim.c uses it to replay as fast as possible and still see every image. Blocks.
void raster_wait_idle(void) {
  pthread_mutex_lock(&g_mu);
  for (;;) {
    int waiting = g_drawing;
    for (int i = 0; i < MAX_PANELS; i++) for (int j = 0; g_panel[i] && j < 3; j++) waiting |= g_panel[i]->list[j].state == L_WAIT;
    if (!waiting || !g_run) break;
    pthread_cond_wait(&g_idle, &g_mu);
  }
  pthread_mutex_unlock(&g_mu);
}
