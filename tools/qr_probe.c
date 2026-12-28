// Which of the headset's cameras can this app see through?   tools/qr_probe.sh builds it; it is run by hand.
//
// IT OPENS CAMERAS. Run it only when the person who wears the headset, and everybody else in the room, has agreed.
//   qr_probe steamvr [SECONDS]    SteamVR's virtual camera, /dev/video99: what the wearer sees. The app uses this one
//   qr_probe openvr [SECONDS]     the tracking cameras through OpenVR's IVRTrackedCamera, which SteamVR shares out
// It prints sizes, formats, brightness, contrast, pictures per second and whether a QR code was found. Never the picture and never
// the text of a code. It touches no raw sensor (/dev/video0 to 21): tracking depends on them.
#include "../shim/qr.c"
#include <math.h>

static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec * 1e-9; }

static struct { int pictures, codes, dark; double begun, told, ms; } P;
static void judge(const uint8_t *grey, int w, int h) {
  static uint8_t *room; static size_t size; char text[QR_TEXT] = "";
  if (size != (size_t)w * h) { free(room); room = malloc(size = (size_t)w * h); }
  double a = now(); bool seen = room && qr_find(grey, w, h, room, text); P.ms = (now() - a) * 1e3;
  explicit_bzero(text, sizeof text);
  P.pictures++; P.codes += seen;
  double sum = 0, sq = 0, n = 0; int lo = 255, hi = 0;
  for (size_t i = 0; i < size; i += 31) { int v = grey[i]; sum += v; sq += v * v; n++; if (v < lo) lo = v; if (v > hi) hi = v; }
  P.dark += sum / n < 4;
  if (now() - P.told < 1) return;
  P.told = now();
  printf("%5.1f s  brightness %3.0f, spread %3.0f, darkest %3d, brightest %3d; code: %s; %.0f ms to look\n", now() - P.begun, sum / n, sqrt(fmax(0, sq / n - sum * sum / n / n)), lo, hi, seen ? "YES" : "no", P.ms);
  fflush(stdout);
}

static int steamvr(double seconds) {
  eye e;
  if (!eye_open(&e)) { printf("SteamVR's virtual camera cannot be opened: %s\n", strerror(errno)); return 1; }
  printf("SteamVR's virtual camera: %d x %d, format %.4s, %d bytes a line, %d buffers\n", e.w, e.h, (char *)&e.format, e.stride, e.n);
  uint8_t *grey = malloc((size_t)e.w * e.h); int none = 0;
  while (grey && now() - P.begun < seconds) { int r = eye_next(&e, grey); if (r < 0) { printf("it went away\n"); break; } if (r) judge(grey, e.w, e.h); else none++; }
  if (none) printf("%d times no picture came within half a second\n", none);
  if (grey) explicit_bzero(grey, (size_t)e.w * e.h);
  eye_close(&e); free(grey); return 0;
}

// The start of OpenVR's C function table IVRTrackedCamera_006 (openvr_capi.h). The rest is not used.
typedef struct {
  const char *(*error_name)(int); int (*has)(uint32_t, bool *); int (*size)(uint32_t, int, uint32_t *, uint32_t *, uint32_t *);
  void *intrinsics, *projection; int (*acquire)(uint32_t, uint64_t *); int (*release)(uint64_t);
  int (*frame)(uint64_t, int, void *, uint32_t, void *, uint32_t);
} tracked;

static int openvr(double seconds) {
  void *l = dlopen("/opt/steamvr/bin/linuxarm64/libopenvr_api.so", RTLD_NOW);
  uint32_t (*init)(int *, int, const char *) = l ? (uint32_t (*)(int *, int, const char *))dlsym(l, "VR_InitInternal2") : NULL;
  void *(*get)(const char *, int *) = l ? (void *(*)(const char *, int *))dlsym(l, "VR_GetGenericInterface") : NULL;
  void (*end)(void) = l ? (void (*)(void))dlsym(l, "VR_ShutdownInternal") : NULL;
  if (!init || !get || !end) { printf("OpenVR is not here\n"); return 1; }
  enum { BACKGROUND = 3, DISTORTED = 0, HMD = 0 }; int err = 0;
  init(&err, BACKGROUND, NULL);      // never starts SteamVR, and is no scene: it takes no session
  if (err) { printf("OpenVR did not start: error %d\n", err); return 1; }
  tracked *c = get("FnTable:IVRTrackedCamera_006", &err); int code = 1;
  bool has = false; uint32_t w = 0, h = 0, bytes = 0; uint64_t hold = 0;
  if (!c || err) { printf("no IVRTrackedCamera_006: error %d\n", err); goto out; }
  err = c->has(HMD, &has); printf("SteamVR says the headset %s a camera for apps (%s)\n", has ? "has" : "does not have", c->error_name(err));
  err = c->size(HMD, DISTORTED, &w, &h, &bytes); printf("its picture: %u x %u, %u bytes (%s)\n", w, h, bytes, c->error_name(err));
  if (!has || err || !w || !h || w > QR_W || h > QR_H || bytes < w * h * 4) goto out;
  if ((err = c->acquire(HMD, &hold))) { printf("it is not given out: %s\n", c->error_name(err)); goto out; }
  uint8_t *rgba = malloc(bytes), *grey = malloc((size_t)w * h); int last = -1; code = 0;
  while (rgba && grey && now() - P.begun < seconds) {
    if ((err = c->frame(hold, DISTORTED, rgba, bytes, NULL, 0))) { if (err != last) printf("no picture: %s\n", c->error_name(err)); last = err; usleep(100000); continue; }
    for (size_t i = 0; i < (size_t)w * h; i++) grey[i] = (77 * rgba[4 * i] + 150 * rgba[4 * i + 1] + 29 * rgba[4 * i + 2]) >> 8;
    judge(grey, w, h); usleep(100000);
  }
  if (rgba) explicit_bzero(rgba, bytes);
  if (grey) explicit_bzero(grey, (size_t)w * h);
  free(rgba); free(grey); c->release(hold);
out:
  end(); return code;
}

int main(int argc, char **argv) {
  double seconds = argc > 2 ? atof(argv[2]) : 10; if (!(seconds > 0 && seconds <= 60)) seconds = 10;
  int which = argc < 2 ? 0 : !strcmp(argv[1], "steamvr") ? 1 : !strcmp(argv[1], "openvr") ? 2 : 0;
  if (!which) { printf("usage: qr_probe steamvr|openvr [SECONDS]\nIt opens a camera. Ask everybody in the room first.\n"); return 2; }
  zx_load();
  if (!zx.lib) { printf("libZXing.so.4 is missing, so no code can be read\n"); return 1; }
  P.begun = now();
  int r = which == 1 ? steamvr(seconds) : openvr(seconds);
  printf("%d pictures in %.0f s, %d black, a code in %d of them\n", P.pictures, now() - P.begun, P.dark, P.codes);
  return r;
}
