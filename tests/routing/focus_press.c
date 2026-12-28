// Runs the real tx_poll of shim/xr.c against a pretend OpenXR runtime and reports when a button counts as pressed.
// A held trigger must not count as a new press after a pause it did not cause. No headset session is opened.
#include "xr.c"

static bool trigger, focused = true; static int wait_ms;
static XrResult f_poll(XrInstance i, XrEventDataBuffer *e) { (void)i; (void)e; return XR_EVENT_UNAVAILABLE; }
static XrResult f_wait(XrSession s, const XrFrameWaitInfo *w, XrFrameState *f) {
  (void)s; (void)w; usleep((wait_ms ? wait_ms : 5) * 1000); f->predictedDisplayTime = mono() + 20000000; f->predictedDisplayPeriod = 13888889; f->shouldRender = 1; return XR_SUCCESS; }
static XrResult f_begin(XrSession s, const XrFrameBeginInfo *b) { (void)s; (void)b; return XR_SUCCESS; }
static XrResult f_locate(XrSpace s, XrSpace b, XrTime t, XrSpaceLocation *l) { (void)s; (void)b; (void)t; l->locationFlags = 0; l->pose = IDENT; return XR_SUCCESS; }
static XrResult f_sync(XrSession s, const XrActionsSyncInfo *i) { (void)s; (void)i; return focused ? XR_SUCCESS : XR_SESSION_NOT_FOCUSED; }
static XrResult f_bool(XrSession s, const XrActionStateGetInfo *g, XrActionStateBoolean *b) {
  (void)s; b->isActive = 1; b->currentState = g->action == G.a_bool[B_SELECT] && trigger; return XR_SUCCESS; }
static XrResult f_float(XrSession s, const XrActionStateGetInfo *g, XrActionStateFloat *b) { (void)s; (void)g; b->isActive = 0; return XR_SUCCESS; }
static XrResult f_pose(XrSession s, const XrActionStateGetInfo *g, XrActionStatePose *b) { (void)s; (void)g; b->isActive = 0; return XR_SUCCESS; }
static XrResult f_from(XrInstance i, XrTime t, struct timespec *o) { (void)i; o->tv_sec = t / 1000000000; o->tv_nsec = t % 1000000000; return XR_SUCCESS; }
static XrResult f_to(XrInstance i, const struct timespec *t, XrTime *o) { (void)i; *o = t->tv_sec * 1000000000ll + t->tv_nsec; return XR_SUCCESS; }

static int frames(int n) {              // polls n times, returns how many SELECT presses were reported
  int presses = 0; tx_input in;
  while (n--) {
    tx_poll(&in); presses += (in.pressed & TX_SELECT) != 0;
    if (G.frame_open) { G.frame_open = false; pthread_mutex_lock(&W.m); W.st = W_IDLE; pthread_mutex_unlock(&W.m); }   // instead of tx_submit
  }
  return presses;
}
static int bad;
static void check(const char *what, int got, int want) { printf("%-72s presses %d, want %d  %s\n", what, got, want, got == want ? "ok" : "WRONG"); bad += got != want; }
static void focus(bool on) { focused = on; G.xstate = on ? XR_SESSION_STATE_FOCUSED : XR_SESSION_STATE_VISIBLE; }

int main(void) {
  xrPollEvent = f_poll; xrWaitFrame = f_wait; xrBeginFrame = f_begin; xrLocateSpace = f_locate; xrSyncActions = f_sync;
  xrGetActionStateBoolean = f_bool; xrGetActionStateFloat = f_float; xrGetActionStatePose = f_pose;
  xrConvertTimeToTimespecTimeKHR = f_from; xrConvertTimespecTimeToTimeKHR = f_to;
  for (int i = 0; i < 8; i++) G.a_bool[i] = (XrAction)(uintptr_t)(100 + i);
  G.a_stick[0] = (XrAction)(uintptr_t)200; G.a_stick[1] = (XrAction)(uintptr_t)201; G.ses = (XrSession)(uintptr_t)1; G.running = true;
  focus(true); if (frame_thread_start()) return 2;
  frames(3);
  trigger = true; check("trigger pulled and held 20 frames", frames(20), 1);
  wait_ms = 150; frames(1); wait_ms = 0; check("  one slow frame (150 ms) while it is held", frames(20), 0);
  trigger = false; frames(3);
  trigger = true; frames(3); focus(false); frames(5); focus(true); check("held while the system menu opens and closes", frames(10), 0);
  trigger = false; frames(3);
  focus(false); frames(3); trigger = true; frames(3); focus(true); check("pulled in the system menu, still down when the app gets focus back", frames(10), 0);
  trigger = false; frames(3); trigger = true; check("a real press afterwards", frames(5), 1);
  frame_thread_stop();
  return bad != 0;
}
