// The microphone closes by itself when nobody ends a recording: the app hangs, or its thread is gone.   tests/acting/run.sh mic
// PipeWire is invented here, down to its loop, so no microphone is ever opened and no sound server is needed.
#include <pipewire/pipewire.h>
#include <poll.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <sys/eventfd.h>
#include <sys/timerfd.h>
#include <unistd.h>
#define LIMIT_MS 600

// ---- the loop: each source is a descriptor and what to call.
struct src { int fd; void (*call)(void *, uint64_t); };
static struct src srcs[8];
static atomic_int over;
static struct spa_source *add(int fd, void (*call)(void *, uint64_t)) { int i = 0; while (srcs[i].call) i++; srcs[i] = (struct src){ fd, call }; return (struct spa_source *)&srcs[i]; }
static void drop(struct spa_source *s) { struct src *f = (struct src *)s; close(f->fd); *f = (struct src){ 0 }; }
static void when(struct spa_source *s, const struct timespec *first, const struct timespec *every) {
  struct itimerspec t = { every ? *every : (struct timespec){ 0 }, first ? *first : (struct timespec){ 0 } };
  timerfd_settime(((struct src *)s)->fd, 0, &t, NULL);
}
static int ring(struct spa_source *s) { uint64_t one = 1; return write(((struct src *)s)->fd, &one, 8) == 8; }
static int go_round(void) {
  while (!over) for (int i = 0; i < 8 && !over; i++) {
    struct pollfd p = { srcs[i].fd, POLLIN, 0 }; uint64_t n;
    if (srcs[i].call && poll(&p, 1, 1) > 0 && read(p.fd, &n, 8) == 8) srcs[i].call(NULL, n);
  }
  return 0;
}
#undef pw_init
#undef pw_deinit
#undef pw_loop_add_event
#undef pw_loop_add_timer
#undef pw_loop_update_timer
#undef pw_loop_signal_event
#undef pw_loop_destroy_source
#define pw_init(a, b) ((void)0)
#define pw_deinit() ((void)0)
#define pw_main_loop_new(p) ((struct pw_main_loop *)srcs)
#define pw_main_loop_get_loop(m) ((struct pw_loop *)(m))
#define pw_main_loop_run(m) go_round()
#define pw_main_loop_quit(m) (over = 1)
#define pw_main_loop_destroy(m) ((void)0)
#define pw_loop_add_event(l, f, u) add(eventfd(0, EFD_NONBLOCK), f)
#define pw_loop_add_timer(l, f, u) add(timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK), f)
#define pw_loop_update_timer(l, s, first, every, abs) when(s, first, every)
#define pw_loop_signal_event(l, s) ring(s)
#define pw_loop_destroy_source(l, s) drop(s)

// ---- the stream: 10 ms of a loud tone, every 10 ms.
static struct pw_stream *fake_new(struct pw_loop *l, const char *n, struct pw_properties *p, const struct pw_stream_events *e, void *u);
static int fake_connect(void);
static void fake_destroy(void);
static struct pw_buffer *fake_take(void);
#define pw_stream_new_simple fake_new
#define pw_stream_connect(...) fake_connect()
#define pw_stream_destroy(s) fake_destroy()
#define pw_stream_dequeue_buffer(s) fake_take()
#define pw_stream_queue_buffer(s, b) ((void)(b))
#include "../../shim/mic.c"
#include <sys/stat.h>

static atomic_int is_open;
static struct spa_source *sound;
static void on_sound(void *u, uint64_t c) { (void)c; on_process(u); }
static struct pw_stream *fake_new(struct pw_loop *l, const char *n, struct pw_properties *p, const struct pw_stream_events *e, void *u) {
  (void)n, (void)e, (void)u; pw_properties_free(p);
  struct timespec t = { 0, 10000000 };
  sound = pw_loop_add_timer(l, on_sound, NULL); pw_loop_update_timer(l, sound, &t, &t, false);
  return (struct pw_stream *)&is_open;
}
static int fake_connect(void) { is_open = 1; return 0; }
static void fake_destroy(void) { pw_loop_destroy_source(pw_main_loop_get_loop(ml), sound); is_open = 0; }
static struct pw_buffer *fake_take(void) {
  static int16_t s[160]; static struct spa_chunk c = { .size = sizeof s };
  static struct spa_data d = { .data = s, .maxsize = sizeof s, .chunk = &c };
  static struct spa_buffer b = { .datas = &d, .n_datas = 1 }; static struct pw_buffer p = { .buffer = &b };
  for (int i = 0; i < 160; i++) s[i] = i % 40 < 20 ? 3000 : -3000;
  return &p;
}

static int bad;
#define SAY(ok, ...) do { int o_ = (ok); printf(o_ ? "ok    " : "FAIL  "), printf(__VA_ARGS__), putchar('\n'), bad |= !o_; } while (0)
static int until(int want, int ms) { int64_t t = now_ns(); while (is_open != want && now_ns() - t < ms * 1000000ll) usleep(1000); return (int)((now_ns() - t) / 1000000); }
static long bytes(const char *p) { struct stat s; return stat(p, &s) ? -1 : (long)s.st_size; }

int main(int argc, char **argv) {
  if (argc != 2 || tx_mic_start(argv[1])) return 2;
  until(1, 2000); int took = until(0, 3000);
  SAY(took > 400 && took < 900, "nobody lets go: the microphone closes after %d ms (limit %d)", took, LIMIT_MS);
  SAY(tx_mic_ready() == 1 && bytes(argv[1]) > 10000, "what was said until then is kept: %ld bytes", bytes(argv[1]));
  SAY(tx_mic_stop() < 0 && tx_mic_ready() == 1, "letting go afterwards changes nothing");
  // The limit is each recording's own: neither an early end nor the one before shortens the next.
  for (int i = 0; i < 2; i++) { tx_mic_start(argv[1]); until(1, 2000); usleep(400000); SAY(is_open, "recording %d is still open after 400 ms", i + 2); tx_mic_stop(); took = until(0, 2000); SAY(took < 300 && tx_mic_ready() == 1, "and ends %d ms after the hand", took); }
  usleep(800000); SAY(!is_open && tx_mic_ready() == 1, "nothing happens later");
  tx_mic_shutdown(); puts(bad ? "FAILED" : "passed"); return bad;
}
