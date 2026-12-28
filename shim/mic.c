// tx_mic_*: PipeWire capture to a 16 kHz mono s16 WAV.
//
// One private thread owns PipeWire and every sample. The public calls only set flags and wake it, so they
// return at once even when the audio server is slow or gone.
// A stream exists only from tx_mic_start to just after tx_mic_stop; at any other time the microphone is not open.
// Samples collect in RAM; the WAV is written once, at the end, then the RAM is wiped. Nothing is logged.
// TX_MIC_TARGET names another source node (used by the tests, so they never hear the room).
#define _GNU_SOURCE
#include "tx.h"
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <pipewire/pipewire.h>
#include <pthread.h>
#include <spa/param/audio/format-utils.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#ifndef LIMIT_MS
#define LIMIT_MS 122000 /* the app itself ends a recording after 120 s. This is for an app that hangs */
#endif
enum { RATE = 16000, MAX_SAMPLES = RATE * 120, TAIL_MS = 40, STALL_MS = 200,
       SILENT = 8 /* of 32768: below any real microphone's own noise */ };
enum { ST_NONE = 0, ST_REC = 1, ST_FINISH = 2, ST_READY = 3, ST_FAIL = 4, ST_SILENT = 5 };

static struct {
  pthread_t thread;
  int started;
  pthread_mutex_t mu;                 // guards path and the start handshake
  char path[1024];
  atomic_int st, quit;
  atomic_uint generation;             // rises with every start
  atomic_llong stop_ns;
  _Atomic float level;
  _Atomic(struct pw_loop *) loop;     // set once the thread can be woken
  struct spa_source *wake;
} M = { .mu = PTHREAD_MUTEX_INITIALIZER };

// Below: mic thread only.
static struct pw_main_loop *ml;
static struct pw_stream *stream;
static struct spa_source *timer;
static int16_t *rec;
static uint32_t rec_n, rec_cap;
static int rec_peak;
static unsigned rec_gen;
static int rec_on, stream_bad;

static int64_t now_ns(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000000000ll + t.tv_nsec; }
static void wipe(void *p, size_t n) { if (p) explicit_bzero(p, n); }

static int put(const int16_t *s, uint32_t n) {
  if (rec_n + n > MAX_SAMPLES) n = MAX_SAMPLES - rec_n;
  if (rec_n + n > rec_cap) {
    uint32_t cap = rec_cap ? rec_cap * 2 : RATE * 8;
    while (cap < rec_n + n) cap *= 2;
    int16_t *p = malloc(cap * 2u);    // not realloc: the old block must be wiped
    if (!p) return -1;
    if (rec) { memcpy(p, rec, rec_n * 2u); wipe(rec, rec_n * 2u); free(rec); }
    rec = p; rec_cap = cap;
  }
  if (n) memcpy(rec + rec_n, s, n * 2u);
  rec_n += n;
  return 0;
}

static void drop_rec(void) { wipe(rec, rec_n * 2u); free(rec); rec = NULL; rec_n = rec_cap = 0; rec_on = rec_peak = 0; }

static int write_wav(const char *path) {
  uint32_t bytes = rec_n * 2u, v;
  uint8_t h[44] = "RIFF\0\0\0\0WAVEfmt \x10\0\0\0\1\0\1\0\0\0\0\0\0\0\0\0\2\0\x10\0data";
  v = 36 + bytes; memcpy(h + 4, &v, 4);
  v = RATE; memcpy(h + 24, &v, 4);
  v = RATE * 2; memcpy(h + 28, &v, 4);
  memcpy(h + 40, &bytes, 4);
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (fd < 0) return -1;
  int ok = write(fd, h, 44) == 44;
  for (uint32_t at = 0; ok && at < bytes;) {
    ssize_t k = write(fd, (char *)rec + at, bytes - at);
    if (k < 0 && errno == EINTR) continue;
    if (k <= 0) ok = 0; else at += (uint32_t)k;
  }
  if (close(fd)) ok = 0;
  if (!ok) unlink(path);
  return ok ? 0 : -1;
}

static void close_stream(void) {
  if (stream) { pw_stream_destroy(stream); stream = NULL; }
  stream_bad = 0;
}

static void set_timer(int ms) {
  struct timespec t = { ms / 1000, (ms % 1000) * 1000000l };
  pw_loop_update_timer(pw_main_loop_get_loop(ml), timer, ms ? &t : NULL, NULL, false);
}

static void finish(int fail) {
  char path[sizeof M.path];
  pthread_mutex_lock(&M.mu);
  memcpy(path, M.path, sizeof path);
  pthread_mutex_unlock(&M.mu);
  // No sample at all means the server never fed us: an empty file would look like silence.
  // Nothing but zeros: a switch or a setting mutes it, and there is nothing to write down.
  int silent = !fail && rec_n > 0 && rec_peak < SILENT;
  int bad = fail || silent || rec_n == 0 || write_wav(path);
  drop_rec();
  set_timer(0);
  atomic_store(&M.level, 0.f);
  atomic_store(&M.st, silent ? ST_SILENT : bad ? ST_FAIL : ST_READY);
}

static void on_process(void *u) {
  (void)u;
  struct pw_buffer *b = pw_stream_dequeue_buffer(stream);
  if (!b) return;
  struct spa_data *d = &b->buffer->datas[0];
  if (d->data && d->chunk) {
    uint32_t off = SPA_MIN(d->chunk->offset, d->maxsize), n = SPA_MIN(d->chunk->size, d->maxsize - off) / 2;
    const int16_t *s = (const int16_t *)((const char *)d->data + off);
    if (rec_on) {
      if (put(s, n)) finish(1);
      double e = 0;
      for (uint32_t i = 0; i < n; i++) { e += (double)s[i] * s[i]; if (abs(s[i]) > rec_peak) rec_peak = abs(s[i]); }
      float db = n ? 10.f * log10f((float)(e / n / (32768.0 * 32768.0)) + 1e-9f) : -90.f;
      float l = (db + 55.f) / 45.f;   // -55 dBFS .. -10 dBFS
      if (rec_on && n) atomic_store(&M.level, l < 0 ? 0 : l > 1 ? 1 : l);
    }
  }
  pw_stream_queue_buffer(stream, b);
  if (rec_on && atomic_load(&M.st) == ST_FINISH && now_ns() - atomic_load(&M.stop_ns) >= TAIL_MS * 1000000ll)
    pw_loop_signal_event(pw_main_loop_get_loop(ml), M.wake);   // finish outside the stream callback
}

static void on_state(void *u, enum pw_stream_state old, enum pw_stream_state st, const char *err) {
  (void)u; (void)old; (void)err;
  if (st == PW_STREAM_STATE_ERROR || (st == PW_STREAM_STATE_UNCONNECTED && old != PW_STREAM_STATE_UNCONNECTED)) {
    stream_bad = 1;
    pw_loop_signal_event(pw_main_loop_get_loop(ml), M.wake);
  }
}
static const struct pw_stream_events events = { PW_VERSION_STREAM_EVENTS, .process = on_process, .state_changed = on_state };

static int open_stream(void) {
  if (stream && !stream_bad) return 0;
  close_stream();
  const char *target = getenv("TX_MIC_TARGET");
  struct pw_properties *p = pw_properties_new(PW_KEY_MEDIA_TYPE, "Audio", PW_KEY_MEDIA_CATEGORY, "Capture",
      PW_KEY_MEDIA_ROLE, "Communication", PW_KEY_APP_NAME, "3t", PW_KEY_NODE_NAME, "3t-mic",
      PW_KEY_NODE_LATENCY, "320/16000", NULL);
  if (target && *target) {            // a named source must never fall back to the real microphone
    pw_properties_set(p, PW_KEY_TARGET_OBJECT, target);
    pw_properties_set(p, "node.dont-fallback", "true");
    pw_properties_set(p, "node.dont-reconnect", "true");
  }
  stream = pw_stream_new_simple(pw_main_loop_get_loop(ml), "3t dictation", p, &events, NULL);
  if (!stream) return -1;
  uint8_t buf[512];
  struct spa_pod_builder pb = SPA_POD_BUILDER_INIT(buf, sizeof buf);
  const struct spa_pod *par[1] = { spa_format_audio_raw_build(&pb, SPA_PARAM_EnumFormat,
      &SPA_AUDIO_INFO_RAW_INIT(.format = SPA_AUDIO_FORMAT_S16_LE, .rate = RATE, .channels = 1, .position = { SPA_AUDIO_CHANNEL_MONO })) };
  int r = pw_stream_connect(stream, PW_DIRECTION_INPUT, PW_ID_ANY, PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS, par, 1);
  return r < 0 ? -1 : 0;
}

// Brings the thread in line with the flags. Runs on every wake and on the timer.
static void step(int timed) {
  if (atomic_load(&M.quit)) {
    int st = atomic_load(&M.st);
    if (st == ST_REC || st == ST_FINISH) atomic_store(&M.st, ST_FAIL);
    drop_rec();
    close_stream();
    pw_main_loop_quit(ml);
    return;
  }
  int st = atomic_load(&M.st);
  unsigned gen = atomic_load(&M.generation);
  if ((st == ST_REC || st == ST_FINISH) && gen != rec_gen) {
    rec_gen = gen;
    drop_rec();
    rec_on = 1;
    set_timer(LIMIT_MS);
    if (open_stream()) finish(1);
  }
  if (rec_on && stream_bad) finish(1);
  if (rec_on && atomic_load(&M.st) == ST_FINISH) {
    int64_t late = now_ns() - atomic_load(&M.stop_ns);
    if (timed || late >= TAIL_MS * 1000000ll) finish(0);
    else set_timer(STALL_MS);         // normally on_process ends it first
  }
  // Nobody has let go for too long. What was said is kept, and the microphone closes whether or not anybody asks.
  else if (rec_on && timed) finish(0);
  if (!rec_on && stream) close_stream();
}
static void on_wake(void *u, uint64_t c) { (void)u; (void)c; step(0); }
static void on_timer(void *u, uint64_t c) { (void)u; (void)c; step(1); }

static void *run(void *u) {
  (void)u;
  pw_init(NULL, NULL);
  ml = pw_main_loop_new(NULL);
  if (!ml) { atomic_store(&M.quit, 1); int s = ST_REC; if (!atomic_compare_exchange_strong(&M.st, &s, ST_FAIL)) { s = ST_FINISH; atomic_compare_exchange_strong(&M.st, &s, ST_FAIL); } return NULL; }
  struct pw_loop *l = pw_main_loop_get_loop(ml);
  M.wake = pw_loop_add_event(l, on_wake, NULL);
  timer = pw_loop_add_timer(l, on_timer, NULL);
  atomic_store(&M.loop, l);
  pw_loop_signal_event(l, M.wake);    // picks up anything asked before the loop existed
  pw_main_loop_run(ml);
  atomic_store(&M.loop, NULL);
  pw_main_loop_destroy(ml);
  ml = NULL;
  pw_deinit();
  return NULL;
}

static int wake(void) {
  if (!M.started) {
    atomic_store(&M.quit, 0);
    if (pthread_create(&M.thread, NULL, run, NULL)) return -1;
    pthread_setname_np(M.thread, "tx-mic");
    M.started = 1;
    return 0;
  }
  if (atomic_load(&M.quit)) return -1;
  struct pw_loop *l = atomic_load(&M.loop);
  if (l) pw_loop_signal_event(l, M.wake);
  return 0;
}

int32_t tx_mic_start(const char *path) {
  int st = atomic_load(&M.st);
  if (st == ST_REC || st == ST_FINISH) return -1;          // one recording at a time
  if (!path || !*path || strlen(path) >= sizeof M.path) return -2;
  pthread_mutex_lock(&M.mu);
  strcpy(M.path, path);
  pthread_mutex_unlock(&M.mu);
  atomic_fetch_add(&M.generation, 1);
  atomic_store(&M.level, -1.f);
  atomic_store(&M.st, ST_REC);
  if (wake()) { atomic_store(&M.st, ST_FAIL); return -3; }
  return 0;
}

int32_t tx_mic_stop(void) {
  atomic_store(&M.stop_ns, now_ns());
  int st = ST_REC;
  if (!atomic_compare_exchange_strong(&M.st, &st, ST_FINISH)) return st == ST_FAIL ? -2 : -1;
  return wake();
}

int32_t tx_mic_ready(void) { int s = atomic_load(&M.st); return s == ST_READY ? 1 : s == ST_FAIL ? -1 : s == ST_SILENT ? -2 : 0; }
float tx_mic_level(void) { return atomic_load(&M.level); }

void tx_mic_shutdown(void) {
  if (!M.started) return;
  atomic_store(&M.quit, 1);
  struct pw_loop *l = atomic_load(&M.loop);
  if (l) pw_loop_signal_event(l, M.wake);
  pthread_join(M.thread, NULL);
  M.started = 0;
}
