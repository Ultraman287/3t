// xr.c: tx.h on the Steam Frame. OpenXR for poses and input, Vulkan only to copy pixels.
// Each panel is one swapchain shown as one quad layer; the headset's compositor does the drawing.
//
// Frame: tx_poll waits, begins, reads input. tx_submit copies finished images and ends the frame.
// A copy goes raster image -> staging buffer -> swapchain image. Any step that is not ready is
// retried next frame, so the frame loop never waits for the rasteriser or the GPU.
//
// SteamVR blocks xrBeginFrame for as long as the headset is in standby, and it wants wait, begin and end on one
// thread, so those three run on a thread of their own. tx_poll gives up after POLL_LIMIT and returns
// TX_STATE_IDLE, so the app stays alive while the headset is off.
//
// TX_DEBUG=1 logs bindings, session states, gaze changes and slow frames to stderr.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <math.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <vulkan/vulkan.h>
#define XR_NO_PROTOTYPES
#define XR_USE_GRAPHICS_API_VULKAN
#define XR_USE_TIMESPEC
#include <openxr/openxr.h>
#include <openxr/openxr_platform.h>
#include "raster.h"

#define LOADER "/opt/steamvr/bin/linuxarm64/libopenxr_loader.so"
#define MAX_PANELS 32
#define MAX_CHAINS 16                // the runtime refuses a 17th swapchain in one session
#define MARKS_W 1152                 // the picture that the marks share, see tx_mark_create
#define MARKS_H 1280
#define MAX_LAYERS 14
#define MAX_IMAGES 8
#define UPLOAD_BUDGET (6u << 20)     // bytes copied per frame; at least one image always goes
#define UPLOAD_PART (3u << 20)       // bytes of a tall panel's picture copied per frame
#define DEAD_ZONE 0.15f
#define RECENTER_HOLD_NS 1000000000ll
#define POLL_LIMIT_NS 100000000ll    // longest tx_poll waits for a frame
#define QUIT_LIMIT_NS 250000000ll    // after tx_quit, longest wait for a headset in standby
#define TIMES 1024                   // app time samples kept, about 14 s at 72 Hz

// ---- OpenXR entry points
#define XR_FUNCS(X) \
  X(xrDestroyInstance) X(xrGetInstanceProperties) X(xrResultToString) X(xrStringToPath) X(xrPathToString) \
  X(xrGetSystem) X(xrGetSystemProperties) X(xrEnumerateEnvironmentBlendModes) X(xrCreateSession) X(xrDestroySession) X(xrBeginSession) \
  X(xrEndSession) X(xrRequestExitSession) X(xrPollEvent) X(xrCreateReferenceSpace) X(xrDestroySpace) \
  X(xrLocateSpace) X(xrWaitFrame) X(xrBeginFrame) X(xrEndFrame) X(xrEnumerateSwapchainFormats) \
  X(xrCreateSwapchain) X(xrDestroySwapchain) X(xrEnumerateSwapchainImages) X(xrAcquireSwapchainImage) \
  X(xrWaitSwapchainImage) X(xrReleaseSwapchainImage) X(xrCreateActionSet) X(xrCreateAction) \
  X(xrSuggestInteractionProfileBindings) X(xrAttachSessionActionSets) X(xrCreateActionSpace) \
  X(xrSyncActions) X(xrGetActionStateBoolean) X(xrGetActionStateFloat) X(xrGetActionStatePose) \
  X(xrApplyHapticFeedback) X(xrGetCurrentInteractionProfile) \
  X(xrGetVulkanGraphicsRequirements2KHR) X(xrCreateVulkanInstanceKHR) X(xrGetVulkanGraphicsDevice2KHR) \
  X(xrCreateVulkanDeviceKHR) X(xrConvertTimespecTimeToTimeKHR) X(xrConvertTimeToTimespecTimeKHR)
#define X(n) static PFN_##n n;
XR_FUNCS(X)
#undef X
static PFN_xrGetInstanceProcAddr gipa;
static PFN_xrGetDisplayRefreshRateFB getRefreshRate;    // optional

typedef struct {                     // a swapchain: one panel's own, or the one the marks share
  XrSwapchain sc; VkImage img[MAX_IMAGES]; VkCommandBuffer cb; VkFence fence;
  bool acquired, waited; uint32_t idx;
} Chain;

typedef struct {
  bool used, dying;
  int32_t w, h, order, visible;
  int32_t max_h, win, part;          // tall panels: how high pictures may be, tx_panel_window, rows staged so far
  struct { int32_t rows, top; } next, now;   // the picture staged, and the one on show
  Chain own, *c; int32_t x, y;       // c: own or G.marks; x,y: where in its pictures
  uint32_t rowlen, rowcap;           // staged row length in pixels, and the most that fits
  XrPosef pose; float wm, hm;
  VkBuffer buf; VkDeviceMemory mem; uint8_t *map;
  bool staged, filled, has_image;    // staged: buf holds an image not yet copied; filled: it holds one at all
  int64_t staged_ns;
} Panel;

static struct {
  void *lib;
  XrInstance inst; XrSystemId sys; XrSession ses; XrSessionState xstate;
  bool running, exiting, lost, frame_open, focused_once, debug, has_presence, raster;
  bool need_recenter; XrTime recenter_after;
  XrSpace local, view, ws, gaze_space, aim[2];
  XrEnvironmentBlendMode blend; bool has_room;
  XrActionSet set; XrAction a_bool[8], a_stick[2], a_scroll[2], a_aim, a_haptic, a_gaze;
  XrPath hand[2];
  XrTime t_pred; XrDuration period;
  VkInstance vi; VkPhysicalDevice pd; VkDevice dev; VkQueue q; uint32_t qf; VkCommandPool pool; uint32_t memtype;
  Panel p[MAX_PANELS]; int next_upload, chains;
  Chain marks; int32_t mark_x, mark_y, mark_row;
  uint32_t prev_down, stale; int64_t stick_r_since; bool stick_r_held, stick_r_stale, cancel_pulse;
  int settle; uint64_t frames, missed, miss_state, miss_app, miss_upload; uint64_t state_frame, upload_frame; float last_ms; uint32_t layers; float refresh, battery; int64_t battery_at;
  XrFrameEndInfo end; XrCompositionLayerQuad quad[MAX_LAYERS]; const XrCompositionLayerBaseHeader *layer[MAX_LAYERS];   // read by the frame thread
  int64_t t0, quit_at, t_poll_ret; float times[TIMES]; uint32_t ntimes;
  int64_t gaze_gone; bool gaze_was, gaze_off; uint32_t gaze_told; uint32_t errors, errors_told;
  char err[256];
} G;

// Order matches the bits TX_SELECT, BACK, TALK, (RECENTER), NEXT, PREV, (CANCEL), MODE.
enum { B_SELECT, B_BACK, B_TALK, B_NEXT, B_PREV, B_MODE, B_COUNT };
static const struct { const char *name, *label; uint32_t bit; } BTN[B_COUNT] = {
  { "select", "Select", TX_SELECT }, { "back", "Back", TX_BACK }, { "talk", "Hold to talk", TX_TALK },
  { "next", "Next", TX_NEXT }, { "prev", "Previous", TX_PREV }, { "mode", "Gaze or head pointing", TX_MODE } };

// ---- helpers
static int64_t mono(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000000000ll + t.tv_nsec; }

static int32_t fail(const char *fmt, ...) {
  va_list a; va_start(a, fmt); vsnprintf(G.err, sizeof G.err, fmt, a); va_end(a);
  fprintf(stderr, "tx: %s\n", G.err); return -1;
}
#define DBG(...) do { if (G.debug) { fprintf(stderr, "tx %.3f: ", (mono() - G.t0) * 1e-9); fprintf(stderr, __VA_ARGS__); fputc('\n', stderr); } } while (0)

static bool xok(XrResult r, const char *what) {
  if (XR_SUCCEEDED(r)) return true;
  char s[XR_MAX_RESULT_STRING_SIZE] = "?"; if (G.inst && xrResultToString) xrResultToString(G.inst, r, s);
  if (r == XR_ERROR_INSTANCE_LOST || r == XR_ERROR_SESSION_LOST) G.lost = true;
  if (G.errors++ < 20) fail("%s: %s (%d)", what, s, r); else snprintf(G.err, sizeof G.err, "%s: %s (%d)", what, s, r);
  return false;
}
static bool vok(VkResult r, const char *what) {
  if (r == VK_SUCCESS) return true;
  if (r == VK_ERROR_DEVICE_LOST) G.lost = true;
  if (G.errors++ < 20) fail("%s: VkResult %d", what, r); else snprintf(G.err, sizeof G.err, "%s: VkResult %d", what, r);
  return false;
}
#define XR(call) do { if (!xok(call, #call)) return -1; } while (0)
#define VK(call) do { if (!vok(call, #call)) return -1; } while (0)

static XrTime to_xr(int64_t ns) { struct timespec t = { ns / 1000000000ll, ns % 1000000000ll }; XrTime x = 0; xrConvertTimespecTimeToTimeKHR(G.inst, &t, &x); return x; }
static int64_t from_xr(XrTime x) { struct timespec t = { 0 }; if (XR_FAILED(xrConvertTimeToTimespecTimeKHR(G.inst, x, &t))) return 0; return t.tv_sec * 1000000000ll + t.tv_nsec; }
static XrPath path(const char *s) { XrPath p = XR_NULL_PATH; xok(xrStringToPath(G.inst, s, &p), s); return p; }

static XrVector3f rot(XrQuaternionf q, XrVector3f v) {   // v + 2w(u x v) + 2(u x (u x v))
  XrVector3f t = { 2 * (q.y * v.z - q.z * v.y), 2 * (q.z * v.x - q.x * v.z), 2 * (q.x * v.y - q.y * v.x) };
  return (XrVector3f){ v.x + q.w * t.x + q.y * t.z - q.z * t.y, v.y + q.w * t.y + q.z * t.x - q.x * t.z, v.z + q.w * t.z + q.x * t.y - q.y * t.x };
}
static XrQuaternionf qmul(XrQuaternionf a, XrQuaternionf b) {
  return (XrQuaternionf){ a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y, a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
                          a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w, a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z };
}
static XrPosef pmul(XrPosef a, XrPosef b) {
  XrVector3f r = rot(a.orientation, b.position);
  return (XrPosef){ qmul(a.orientation, b.orientation), { a.position.x + r.x, a.position.y + r.y, a.position.z + r.z } };
}
static tx_pose from_pose(XrPosef p) { return (tx_pose){ p.position.x, p.position.y, p.position.z, p.orientation.x, p.orientation.y, p.orientation.z, p.orientation.w }; }
static const XrPosef IDENT = { { 0, 0, 0, 1 }, { 0, 0, 0 } };

#define LOC_VALID (XR_SPACE_LOCATION_ORIENTATION_VALID_BIT | XR_SPACE_LOCATION_POSITION_VALID_BIT)
static bool locate(XrSpace s, XrSpace base, XrTime t, XrPosef *out, XrSpaceLocationFlags need) {
  XrSpaceLocation l = { XR_TYPE_SPACE_LOCATION };
  if (!xok(xrLocateSpace(s, base, t, &l), "xrLocateSpace") || (l.locationFlags & need) != need) return false;
  *out = l.pose; return true;
}

static int cmpf(const void *a, const void *b) { float d = *(const float *)a - *(const float *)b; return (d > 0) - (d < 0); }

// ---- frame thread
// Runs xrEndFrame, then xrWaitFrame and xrBeginFrame when asked. The app thread touches the queue and the
// swapchains only while a frame is open, when this thread is asleep.
enum { W_IDLE, W_END, W_FRAME, W_OPEN, W_QUIT };
static struct { pthread_t th; bool alive; pthread_mutex_t m; pthread_cond_t c; int st; XrFrameState fs; XrResult r_end, r_frame; } W = { .m = PTHREAD_MUTEX_INITIALIZER };

static void *frame_thread(void *arg) {
  pthread_setname_np(pthread_self(), "tx-frame");
  pthread_mutex_lock(&W.m);
  for (;;) {
    while (W.st == W_IDLE || W.st == W_OPEN) pthread_cond_wait(&W.c, &W.m);
    if (W.st == W_QUIT) break;
    bool end = W.st == W_END; pthread_mutex_unlock(&W.m);
    XrFrameState fs = { XR_TYPE_FRAME_STATE }; XrResult r;
    if (end) r = xrEndFrame(G.ses, &G.end);
    else { r = xrWaitFrame(G.ses, 0, &fs); if (XR_SUCCEEDED(r)) r = xrBeginFrame(G.ses, 0); }
    pthread_mutex_lock(&W.m);
    if (end) { W.r_end = r; W.st = W_IDLE; }
    else { W.fs = fs; W.r_frame = r; W.st = XR_SUCCEEDED(r) ? W_OPEN : W_IDLE; }
    pthread_cond_broadcast(&W.c);
  }
  pthread_mutex_unlock(&W.m); return arg;
}
static bool settle(int64_t limit) {              // W.m held; true once the thread is asleep
  int64_t end = mono() + limit; struct timespec ts = { end / 1000000000ll, end % 1000000000ll };
  while (W.st == W_END || W.st == W_FRAME) {
    if (pthread_cond_timedwait(&W.c, &W.m, &ts) == ETIMEDOUT) return W.st != W_END && W.st != W_FRAME;
  }
  return true;
}
static int32_t frame_thread_start(void) {
  pthread_condattr_t a; pthread_condattr_init(&a); pthread_condattr_setclock(&a, CLOCK_MONOTONIC); pthread_cond_init(&W.c, &a);
  W.st = W_IDLE; W.r_end = W.r_frame = XR_SUCCESS;
  if (pthread_create(&W.th, 0, frame_thread, 0)) return fail("cannot start the frame thread");
  W.alive = true; return 0;
}
// False if the thread is stuck in the runtime, which must then not be torn down under it.
static bool frame_thread_stop(void) {
  if (!W.alive) return true;
  pthread_mutex_lock(&W.m);
  bool ok = settle(500000000ll);
  if (ok) { W.st = W_QUIT; pthread_cond_broadcast(&W.c); }
  pthread_mutex_unlock(&W.m); W.alive = false;
  if (ok) pthread_join(W.th, 0); else pthread_detach(W.th);
  return ok;
}
static void ask(int st) { pthread_mutex_lock(&W.m); W.st = st; pthread_cond_broadcast(&W.c); pthread_mutex_unlock(&W.m); }
// True once the thread is asleep; collects the result of the last xrEndFrame.
static bool ended(int64_t limit) {
  pthread_mutex_lock(&W.m); bool ok = settle(limit); XrResult r = W.r_end; if (ok) W.r_end = XR_SUCCESS; pthread_mutex_unlock(&W.m);
  if (ok) xok(r, "xrEndFrame");
  return ok;
}

// ---- init
static int32_t init_instance(const char *app) {
  G.lib = dlopen(LOADER, RTLD_NOW | RTLD_LOCAL);
  if (!G.lib) return fail("OpenXR loader: %s", dlerror());
  gipa = (PFN_xrGetInstanceProcAddr)dlsym(G.lib, "xrGetInstanceProcAddr");
  if (!gipa) return fail("OpenXR loader has no xrGetInstanceProcAddr");
  PFN_xrCreateInstance create = 0; PFN_xrEnumerateInstanceExtensionProperties en = 0;
  gipa(0, "xrCreateInstance", (PFN_xrVoidFunction *)&create);
  gipa(0, "xrEnumerateInstanceExtensionProperties", (PFN_xrVoidFunction *)&en);
  if (!create || !en) return fail("OpenXR loader is incomplete");

  uint32_t n = 0; XR(en(0, 0, &n, 0));
  XrExtensionProperties *e = calloc(n, sizeof *e);
  for (uint32_t i = 0; i < n; i++) e[i].type = XR_TYPE_EXTENSION_PROPERTIES;
  if (!xok(en(0, n, &n, e), "extension list")) { free(e); return -1; }
  static const struct { const char *name; bool must; } want[] = {
    { "XR_KHR_vulkan_enable2", true }, { "XR_KHR_convert_timespec_time", true }, { "XR_EXT_eye_gaze_interaction", false },
    { "XR_VALVE_frame_controller_interaction", false }, { "XR_KHR_generic_controller", false },
    { "XR_FB_display_refresh_rate", false }, { "XR_EXT_user_presence", false } };
  const char *on[8]; uint32_t non = 0; const char *missing = 0;
  for (size_t w = 0; w < sizeof want / sizeof *want; w++) {
    bool have = false; for (uint32_t i = 0; i < n; i++) have |= !strcmp(e[i].extensionName, want[w].name);
    if (have) on[non++] = want[w].name; else if (want[w].must) missing = want[w].name;
    if (!have) DBG("extension %s is not available", want[w].name);
    if (have && !strcmp(want[w].name, "XR_EXT_user_presence")) G.has_presence = true;
  }
  free(e);
  if (missing) return fail("the headset runtime lacks %s", missing);

  XrInstanceCreateInfo ci = { XR_TYPE_INSTANCE_CREATE_INFO };
  snprintf(ci.applicationInfo.applicationName, sizeof ci.applicationInfo.applicationName, "%s", app && *app ? app : "tx");
  ci.applicationInfo.apiVersion = XR_MAKE_VERSION(1, 0, 34);
  ci.enabledExtensionCount = non; ci.enabledExtensionNames = on;
  XR(create(&ci, &G.inst));
#define X(f) if (XR_FAILED(gipa(G.inst, #f, (PFN_xrVoidFunction *)&f)) || !f) return fail("runtime lacks " #f);
  XR_FUNCS(X)
#undef X
  if (XR_FAILED(gipa(G.inst, "xrGetDisplayRefreshRateFB", (PFN_xrVoidFunction *)&getRefreshRate))) getRefreshRate = 0;

  XrSystemGetInfo sg = { XR_TYPE_SYSTEM_GET_INFO, 0, XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY };
  XR(xrGetSystem(G.inst, &sg, &G.sys));
  XrSystemEyeGazeInteractionPropertiesEXT eg = { XR_TYPE_SYSTEM_EYE_GAZE_INTERACTION_PROPERTIES_EXT };
  XrSystemProperties sp = { XR_TYPE_SYSTEM_PROPERTIES, &eg };
  XR(xrGetSystemProperties(G.inst, G.sys, &sp));
  DBG("system %s, layers %u, eye gaze %d", sp.systemName, sp.graphicsProperties.maxLayerCount, eg.supportsEyeGazeInteraction);
  G.blend = XR_ENVIRONMENT_BLEND_MODE_OPAQUE;
  XrEnvironmentBlendMode modes[8]; uint32_t nm = 0;
  if (XR_SUCCEEDED(xrEnumerateEnvironmentBlendModes(G.inst, G.sys, XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO, 8, &nm, modes)))
    for (uint32_t i = 0; i < nm && i < 8; i++) if (modes[i] == XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND) G.has_room = true;
  DBG("room view %s", G.has_room ? "offered" : "not offered");
  return 0;
}

static int32_t init_vulkan(void) {
  XrGraphicsRequirementsVulkan2KHR rq = { XR_TYPE_GRAPHICS_REQUIREMENTS_VULKAN2_KHR };
  XR(xrGetVulkanGraphicsRequirements2KHR(G.inst, G.sys, &rq));
  VkApplicationInfo ai = { VK_STRUCTURE_TYPE_APPLICATION_INFO, .pApplicationName = "tx", .apiVersion = VK_API_VERSION_1_1 };
  VkInstanceCreateInfo ici = { VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO, .pApplicationInfo = &ai };
  XrVulkanInstanceCreateInfoKHR xi = { XR_TYPE_VULKAN_INSTANCE_CREATE_INFO_KHR, 0, G.sys, 0, vkGetInstanceProcAddr, &ici, 0 };
  VkResult vr = VK_SUCCESS;
  XR(xrCreateVulkanInstanceKHR(G.inst, &xi, &G.vi, &vr)); VK(vr);
  XrVulkanGraphicsDeviceGetInfoKHR gi = { XR_TYPE_VULKAN_GRAPHICS_DEVICE_GET_INFO_KHR, 0, G.sys, G.vi };
  XR(xrGetVulkanGraphicsDevice2KHR(G.inst, &gi, &G.pd));

  VkQueueFamilyProperties qp[16]; uint32_t qn = 16; vkGetPhysicalDeviceQueueFamilyProperties(G.pd, &qn, qp);
  G.qf = UINT32_MAX;
  for (uint32_t i = 0; i < qn; i++) if (qp[i].queueFlags & VK_QUEUE_GRAPHICS_BIT) { G.qf = i; break; }
  if (G.qf == UINT32_MAX) return fail("no graphics queue");
  float prio = 1;
  VkDeviceQueueCreateInfo qc = { VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueFamilyIndex = G.qf, .queueCount = 1, .pQueuePriorities = &prio };
  VkDeviceCreateInfo dc = { VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, .queueCreateInfoCount = 1, .pQueueCreateInfos = &qc };
  XrVulkanDeviceCreateInfoKHR xd = { XR_TYPE_VULKAN_DEVICE_CREATE_INFO_KHR, 0, G.sys, 0, vkGetInstanceProcAddr, G.pd, &dc, 0 };
  XR(xrCreateVulkanDeviceKHR(G.inst, &xd, &G.dev, &vr)); VK(vr);
  vkGetDeviceQueue(G.dev, G.qf, 0, &G.q);
  VkCommandPoolCreateInfo pc = { VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, .flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT, .queueFamilyIndex = G.qf };
  VK(vkCreateCommandPool(G.dev, &pc, 0, &G.pool));
  return 0;
}

static int32_t make_action(XrAction *out, XrActionType type, const char *name, const char *label, bool per_hand) {
  XrActionCreateInfo ac = { XR_TYPE_ACTION_CREATE_INFO, .actionType = type };
  snprintf(ac.actionName, sizeof ac.actionName, "%s", name); snprintf(ac.localizedActionName, sizeof ac.localizedActionName, "%s", label);
  if (per_hand) { ac.countSubactionPaths = 2; ac.subactionPaths = G.hand; }
  XR(xrCreateAction(G.set, &ac, out)); return 0;
}

// Suggests one profile. Runtimes reject the whole list for one unknown path, so each path is tried alone first;
// `a|b` tries a, then b. The last call wins, so the full list goes in at the end.
typedef struct { XrAction *a; const char *path; } Bind;
static void suggest(const char *profile, const Bind *b, int n) {
  XrActionSuggestedBinding ok[48]; uint32_t nok = 0; char s[128];
  XrPath prof = path(profile);
  for (int i = 0; i < n && nok < 48; i++) {
    bool taken = false;
    for (const char *c = b[i].path; c && *c && !taken; ) {
      const char *bar = strchr(c, '|'); int len = bar ? (int)(bar - c) : (int)strlen(c);
      snprintf(s, sizeof s, "%.*s", len, c); c = bar ? bar + 1 : 0;
      XrActionSuggestedBinding one = { *b[i].a, path(s) };
      XrInteractionProfileSuggestedBinding sb = { XR_TYPE_INTERACTION_PROFILE_SUGGESTED_BINDING, 0, prof, 1, &one };
      XrResult r = xrSuggestInteractionProfileBindings(G.inst, &sb);
      if (XR_SUCCEEDED(r)) { ok[nok++] = one; taken = true; }
      DBG("bind %s %s -> %d", profile, s, r);
    }
  }
  if (!nok) return;
  XrInteractionProfileSuggestedBinding sb = { XR_TYPE_INTERACTION_PROFILE_SUGGESTED_BINDING, 0, prof, nok, ok };
  xok(xrSuggestInteractionProfileBindings(G.inst, &sb), profile);
}

static int32_t init_input(void) {
  XrActionSetCreateInfo as = { XR_TYPE_ACTION_SET_CREATE_INFO };
  strcpy(as.actionSetName, "tx"); strcpy(as.localizedActionSetName, "Threads");
  XR(xrCreateActionSet(G.inst, &as, &G.set));
  G.hand[0] = path("/user/hand/left"); G.hand[1] = path("/user/hand/right");
  for (int i = 0; i < B_COUNT; i++) if (make_action(&G.a_bool[i], XR_ACTION_TYPE_BOOLEAN_INPUT, BTN[i].name, BTN[i].label, false)) return -1;
  if (make_action(&G.a_stick[0], XR_ACTION_TYPE_BOOLEAN_INPUT, "stick_left", "Cancel", false) ||
      make_action(&G.a_stick[1], XR_ACTION_TYPE_BOOLEAN_INPUT, "stick_right", "Cancel, hold to recentre", false) ||
      make_action(&G.a_scroll[0], XR_ACTION_TYPE_FLOAT_INPUT, "scroll", "Scroll", true) ||
      make_action(&G.a_scroll[1], XR_ACTION_TYPE_FLOAT_INPUT, "scroll_x", "Scroll sideways", true) ||
      make_action(&G.a_aim, XR_ACTION_TYPE_POSE_INPUT, "aim", "Pointer", true) ||
      make_action(&G.a_haptic, XR_ACTION_TYPE_VIBRATION_OUTPUT, "haptic", "Vibration", true) ||
      make_action(&G.a_gaze, XR_ACTION_TYPE_POSE_INPUT, "gaze", "Eye gaze", false)) return -1;

#define L "/user/hand/left"
#define R "/user/hand/right"
#define BOTH(act, tail) { act, L tail }, { act, R tail }
#define COMMON BOTH(&G.a_aim, "/input/aim/pose"), BOTH(&G.a_haptic, "/output/haptic")
#define STICKS { &G.a_stick[0], L "/input/thumbstick/click" }, { &G.a_stick[1], R "/input/thumbstick/click" }, BOTH(&G.a_scroll[0], "/input/thumbstick/y"), BOTH(&G.a_scroll[1], "/input/thumbstick/x")
#define GRAB { &G.a_bool[B_SELECT], L "/input/trigger/click|" L "/input/trigger/value" }, { &G.a_bool[B_SELECT], R "/input/trigger/click|" R "/input/trigger/value" }, \
             { &G.a_bool[B_TALK], L "/input/squeeze/click|" L "/input/squeeze/value" }, { &G.a_bool[B_TALK], R "/input/squeeze/click|" R "/input/squeeze/value" }
  // On the Frame, A B X Y are all on the right hand and the d-pad is on the left.
  const Bind frame[] = { COMMON, STICKS, GRAB,
    { &G.a_bool[B_BACK], R "/input/b/click" }, { &G.a_bool[B_BACK], R "/input/y/click" },
    { &G.a_bool[B_MODE], R "/input/a/click" }, { &G.a_bool[B_MODE], R "/input/x/click" },
    { &G.a_bool[B_NEXT], R "/input/bumper/click|" R "/input/shoulder/click" }, { &G.a_bool[B_PREV], L "/input/bumper/click|" L "/input/shoulder/click" },
    { &G.a_bool[B_NEXT], L "/input/dpad_right/click" }, { &G.a_bool[B_NEXT], L "/input/dpad_down/click" },
    { &G.a_bool[B_PREV], L "/input/dpad_left/click" }, { &G.a_bool[B_PREV], L "/input/dpad_up/click" } };
  const Bind generic[] = { COMMON, STICKS, GRAB, BOTH(&G.a_bool[B_BACK], "/input/secondary/click"), BOTH(&G.a_bool[B_MODE], "/input/primary/click") };
  const Bind simple[] = { COMMON, BOTH(&G.a_bool[B_SELECT], "/input/select/click"), { &G.a_bool[B_TALK], R "/input/menu/click" }, { &G.a_bool[B_BACK], L "/input/menu/click" } };
  const Bind gaze[] = { { &G.a_gaze, "/user/eyes_ext/input/gaze_ext/pose" } };
#define SUGGEST(p, b) suggest(p, b, sizeof b / sizeof *b)
  SUGGEST("/interaction_profiles/valve/frame_controller_valve", frame);
  SUGGEST("/interaction_profiles/khr/generic_controller", generic);
  SUGGEST("/interaction_profiles/khr/simple_controller", simple);
  SUGGEST("/interaction_profiles/ext/eye_gaze_interaction", gaze);
  G.err[0] = 0; G.errors = 0;   // refused paths are expected

  XrSessionActionSetsAttachInfo at = { XR_TYPE_SESSION_ACTION_SETS_ATTACH_INFO, 0, 1, &G.set };
  XR(xrAttachSessionActionSets(G.ses, &at));
  XrActionSpaceCreateInfo sc = { XR_TYPE_ACTION_SPACE_CREATE_INFO, 0, G.a_gaze, 0, IDENT };
  XR(xrCreateActionSpace(G.ses, &sc, &G.gaze_space));
  for (int h = 0; h < 2; h++) { sc.action = G.a_aim; sc.subactionPath = G.hand[h]; XR(xrCreateActionSpace(G.ses, &sc, &G.aim[h])); }
  return 0;
}

static int32_t init_session(void) {
  XrGraphicsBindingVulkan2KHR gb = { XR_TYPE_GRAPHICS_BINDING_VULKAN2_KHR, 0, G.vi, G.pd, G.dev, G.qf, 0 };
  XrSessionCreateInfo sc = { XR_TYPE_SESSION_CREATE_INFO, &gb, 0, G.sys };
  XR(xrCreateSession(G.inst, &sc, &G.ses));
  XrReferenceSpaceCreateInfo rc = { XR_TYPE_REFERENCE_SPACE_CREATE_INFO, 0, XR_REFERENCE_SPACE_TYPE_LOCAL, IDENT };
  XR(xrCreateReferenceSpace(G.ses, &rc, &G.local)); XR(xrCreateReferenceSpace(G.ses, &rc, &G.ws));
  rc.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_VIEW; XR(xrCreateReferenceSpace(G.ses, &rc, &G.view));

  int64_t f[64]; uint32_t n = 0; XR(xrEnumerateSwapchainFormats(G.ses, 64, &n, f));
  bool ok = false; for (uint32_t i = 0; i < n; i++) ok |= f[i] == VK_FORMAT_B8G8R8A8_SRGB;
  if (!ok) return fail("the headset does not offer B8G8R8A8_SRGB images");
  G.need_recenter = true;
  return init_input();
}

int32_t tx_init(const char *app) {
  if (G.inst) return fail("tx_init called twice");
  memset(&G, 0, sizeof G); G.t0 = mono(); G.debug = getenv("TX_DEBUG") != 0; G.battery = -1;
  if (init_instance(app) || init_vulkan() || init_session()) goto bad;
  if (raster_init()) { fail("raster_init failed"); goto bad; }
  G.raster = true;
  if (frame_thread_start()) goto bad;
  DBG("ready");
  return 0;
bad:;
  char why[sizeof G.err]; memcpy(why, G.err, sizeof why); tx_shutdown(); memcpy(G.err, why, sizeof why);
  return -1;
}
const char *tx_error(void) { return G.err; }

// ---- session events
static void events(bool blocked) {     // blocked: the frame thread is stuck in standby
  XrEventDataBuffer ev = { XR_TYPE_EVENT_DATA_BUFFER };
  while (xrPollEvent(G.inst, &ev) == XR_SUCCESS) {
    switch (ev.type) {
    case XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED: {
      G.xstate = ((XrEventDataSessionStateChanged *)&ev)->state; G.state_frame = G.frames; DBG("session state %d", G.xstate);
      if (G.xstate == XR_SESSION_STATE_READY) {
        XrSessionBeginInfo bi = { XR_TYPE_SESSION_BEGIN_INFO, 0, XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO };
        G.running = xok(xrBeginSession(G.ses, &bi), "xrBeginSession"); G.t_pred = 0;
        if (getRefreshRate) getRefreshRate(G.ses, &G.refresh);
      } else if (G.xstate == XR_SESSION_STATE_STOPPING) { if (blocked) G.exiting = true; else xok(xrEndSession(G.ses), "xrEndSession"); G.running = false; }
      else if (G.xstate == XR_SESSION_STATE_EXITING || G.xstate == XR_SESSION_STATE_LOSS_PENDING) { G.running = false; G.exiting = true; }
      else if (G.xstate == XR_SESSION_STATE_FOCUSED && !G.focused_once) { G.focused_once = true; if (!G.has_presence) G.need_recenter = true; }
      break; }
    case XR_TYPE_EVENT_DATA_INSTANCE_LOSS_PENDING: G.lost = true; break;
    case XR_TYPE_EVENT_DATA_EVENTS_LOST: DBG("%u events lost", ((XrEventDataEventsLost *)&ev)->lostEventCount); break;
    case XR_TYPE_EVENT_DATA_DISPLAY_REFRESH_RATE_CHANGED_FB: G.refresh = ((XrEventDataDisplayRefreshRateChangedFB *)&ev)->toDisplayRefreshRate; break;
    case XR_TYPE_EVENT_DATA_REFERENCE_SPACE_CHANGE_PENDING: {   // the system's own recentre moved LOCAL: follow it
      XrEventDataReferenceSpaceChangePending *c = (void *)&ev;
      if (c->referenceSpaceType == XR_REFERENCE_SPACE_TYPE_LOCAL) { G.need_recenter = true; G.recenter_after = c->changeTime; DBG("system recentre"); }
      break; }
    case XR_TYPE_EVENT_DATA_USER_PRESENCE_CHANGED_EXT: {
      bool on = ((XrEventDataUserPresenceChangedEXT *)&ev)->isUserPresent; DBG("user %s", on ? "present" : "away");
      static bool seen; if (on && !seen) { seen = true; G.need_recenter = true; }   // started on a desk: line up when first worn
      break; }
    case XR_TYPE_EVENT_DATA_INTERACTION_PROFILE_CHANGED:
      if (G.debug) for (int h = 0; h < 2; h++) {
        XrInteractionProfileState st = { XR_TYPE_INTERACTION_PROFILE_STATE }; char s[XR_MAX_PATH_LENGTH] = "none"; uint32_t n;
        if (XR_SUCCEEDED(xrGetCurrentInteractionProfile(G.ses, G.hand[h], &st)) && st.interactionProfile) xrPathToString(G.inst, st.interactionProfile, sizeof s, &n, s);
        DBG("hand %d profile %s", h, s);
      }
      break;
    default: break;
    }
    ev.type = XR_TYPE_EVENT_DATA_BUFFER; ev.next = 0;
  }
}

static int32_t state(void) {
  if (G.exiting || G.lost) return TX_STATE_EXIT;
  if (!G.running) return TX_STATE_IDLE;
  return G.xstate == XR_SESSION_STATE_FOCUSED ? TX_STATE_FOCUSED : G.xstate == XR_SESSION_STATE_VISIBLE ? TX_STATE_VISIBLE : TX_STATE_IDLE;
}

// Moves the workspace origin to the head, keeping only its yaw.
static void recenter_now(void) {
  XrPosef h; if (!locate(G.view, G.local, G.t_pred, &h, LOC_VALID)) return;    // tried again next frame
  XrVector3f f = rot(h.orientation, (XrVector3f){ 0, 0, -1 });
  if (fabsf(f.y) > 0.9f) { XrVector3f u = rot(h.orientation, (XrVector3f){ 0, 1, 0 }); float s = f.y > 0 ? -1 : 1; f.x = s * u.x; f.z = s * u.z; }
  float yaw = atan2f(-f.x, -f.z);
  XrReferenceSpaceCreateInfo rc = { XR_TYPE_REFERENCE_SPACE_CREATE_INFO, 0, XR_REFERENCE_SPACE_TYPE_LOCAL, { { 0, sinf(yaw / 2), 0, cosf(yaw / 2) }, h.position } };
  XrSpace s; if (!xok(xrCreateReferenceSpace(G.ses, &rc, &s), "recentre")) return;
  xrDestroySpace(G.ws); G.ws = s; G.need_recenter = false; DBG("recentred, yaw %.1f", yaw * 57.29578f);
}

// ---- input
static bool get_bool(XrAction a) {
  XrActionStateGetInfo gi = { XR_TYPE_ACTION_STATE_GET_INFO, 0, a, 0 }; XrActionStateBoolean s = { XR_TYPE_ACTION_STATE_BOOLEAN };
  return xok(xrGetActionStateBoolean(G.ses, &gi, &s), "xrGetActionStateBoolean") && s.isActive && s.currentState;
}
static bool pose_active(XrAction a, XrPath sub) {
  XrActionStateGetInfo gi = { XR_TYPE_ACTION_STATE_GET_INFO, 0, a, sub }; XrActionStatePose s = { XR_TYPE_ACTION_STATE_POSE };
  return xok(xrGetActionStatePose(G.ses, &gi, &s), "xrGetActionStatePose") && s.isActive;
}

// After a pause a button that is down may have been pressed for something else, such as the system menu.
// It counts again only once it has been seen released.
static void forget_buttons(void) { G.stale = ~0u; G.stick_r_stale = true; G.stick_r_since = 0; }

static uint32_t read_buttons(int64_t now) {
  uint32_t d = 0;
  for (int i = 0; i < B_COUNT; i++) if (get_bool(G.a_bool[i])) d |= BTN[i].bit;
  if (get_bool(G.a_stick[0])) d |= TX_CANCEL;
  // The right stick means CANCEL when clicked and RECENTER when held, so CANCEL waits for the release.
  bool r = get_bool(G.a_stick[1]);
  if (!r) G.stick_r_stale = false; else if (G.stick_r_stale) r = false;
  if (r && !G.stick_r_since) { G.stick_r_since = now; G.stick_r_held = false; }
  if (r && now - G.stick_r_since >= RECENTER_HOLD_NS) { G.stick_r_held = true; d |= TX_RECENTER; }
  if (!r && G.stick_r_since) { if (!G.stick_r_held) d |= TX_CANCEL; G.stick_r_since = 0; }
  G.stale &= d; d &= ~G.stale;
  return d;
}

// The eye tracker is fixed to the head, so the world ray at capture time is head(sample time) * gaze-in-head.
static void read_gaze(tx_input *in) {
  bool ok = false, on = pose_active(G.a_gaze, 0);
  if (on) {
    XrEyeGazeSampleTimeEXT ts = { XR_TYPE_EYE_GAZE_SAMPLE_TIME_EXT }; XrSpaceLocation l = { XR_TYPE_SPACE_LOCATION, &ts };
    const XrSpaceLocationFlags need = XR_SPACE_LOCATION_ORIENTATION_VALID_BIT | XR_SPACE_LOCATION_ORIENTATION_TRACKED_BIT;
    XrPosef head;
    if (xok(xrLocateSpace(G.gaze_space, G.view, to_xr(mono()), &l), "locate gaze") && (l.locationFlags & need) == need && ts.time > 0 &&
        locate(G.view, G.ws, ts.time, &head, LOC_VALID)) {
      if (!(l.locationFlags & XR_SPACE_LOCATION_POSITION_VALID_BIT)) l.pose.position = (XrVector3f){ 0, 0, 0 };
      in->gaze = from_pose(pmul(head, l.pose)); in->gaze_time_ns = from_xr(ts.time); in->valid |= TX_GAZE; ok = true;
    }
  }
  if (ok != G.gaze_was) {                        // how long and why, never where
    if (!ok) { G.gaze_gone = mono(); G.gaze_off = !on; }
    else if (G.gaze_gone && mono() - G.gaze_gone > 300000000ll && G.gaze_told++ < 200)
      fprintf(stderr, "eyes: gone for %lld ms (%s)\n", (long long)(mono() - G.gaze_gone) / 1000000, G.gaze_off ? "no tracker" : "not tracked");
    G.gaze_was = ok;
  }
}

static int32_t no_frame(tx_input *in) {
  in->released = G.prev_down; G.prev_down = 0; forget_buttons(); in->now_ns = in->time_ns = mono();
  in->state = state(); if (in->state != TX_STATE_EXIT) in->state = TX_STATE_IDLE;
  return in->state;
}

int32_t tx_poll(tx_input *in) {
  memset(in, 0, sizeof *in);
  in->head.qw = in->gaze.qw = in->aim_l.qw = in->aim_r.qw = 1;
  if (!G.ses) return in->state = TX_STATE_EXIT;
  if (G.frame_open) tx_submit();                 // the app skipped a submit; keep begin and end paired
  bool asleep = ended(POLL_LIMIT_NS);
  events(!asleep);
  in->frame = G.frames;
  if (!asleep) {                                 // standby: the last request is still pending
    G.settle = 2;                                // a pause, not missed frames: the pending frame still has its old time
    if (G.quit_at && mono() - G.quit_at > QUIT_LIMIT_NS) G.exiting = true;    // it will not get to end the session either
    return no_frame(in);
  }
  if (!G.running || G.lost || G.exiting) { G.settle = 2; if (state() != TX_STATE_EXIT) usleep(5000); return no_frame(in); }
  if (W.st == W_IDLE) { ask(W_FRAME); if (!ended(POLL_LIMIT_NS)) { G.settle = 2; return no_frame(in); } }
  if (W.st != W_OPEN) { xok(W.r_frame, "xrWaitFrame or xrBeginFrame"); usleep(5000); return no_frame(in); }
  XrFrameState fs = W.fs;                        // safe unlocked: the thread sleeps until the next ask
  G.frame_open = true;
  if (G.settle) G.settle--;
  else if (G.t_pred && fs.predictedDisplayPeriod > 0) {
    int64_t steps = (fs.predictedDisplayTime - G.t_pred + fs.predictedDisplayPeriod / 2) / fs.predictedDisplayPeriod;
    // A longer gap is the headset waking up, not the app being late.
    if (steps > 1 && steps * fs.predictedDisplayPeriod < 1000000000) {
      // Each is counted under the first likely cause, for the line that tx_shutdown prints.
      uint64_t n = steps - 1; G.missed += n;
      if (G.frames - G.state_frame < 144) G.miss_state += n;
      else if (G.last_ms > 8) G.miss_app += n;
      else if (G.frames - G.upload_frame <= 3) G.miss_upload += n;
      DBG("frame %llu: %lld missed", (unsigned long long)G.frames, (long long)steps - 1); }
  }
  G.t_pred = fs.predictedDisplayTime; G.period = fs.predictedDisplayPeriod; in->frame = ++G.frames;
  in->time_ns = from_xr(G.t_pred);
  if (G.need_recenter && G.t_pred >= G.recenter_after) recenter_now();

  in->state = state();
  XrPosef p; if (locate(G.view, G.ws, G.t_pred, &p, LOC_VALID)) { in->head = from_pose(p); in->valid |= TX_HEAD; }
  XrActiveActionSet aa = { G.set, 0 }; XrActionsSyncInfo si = { XR_TYPE_ACTIONS_SYNC_INFO, 0, 1, &aa };
  XrResult sr = xrSyncActions(G.ses, &si);
  if (xok(sr, "xrSyncActions") && sr != XR_SESSION_NOT_FOCUSED) {
    in->down = read_buttons(mono());
    for (int h = 0; h < 2; h++) {
      if (pose_active(G.a_aim, G.hand[h]) && locate(G.aim[h], G.ws, G.t_pred, &p, LOC_VALID)) { *(h ? &in->aim_r : &in->aim_l) = from_pose(p); in->valid |= h ? TX_AIM_R : TX_AIM_L; }
      for (int x = 0; x < 2; x++) {
        XrActionStateGetInfo gi = { XR_TYPE_ACTION_STATE_GET_INFO, 0, G.a_scroll[x], G.hand[h] }; XrActionStateFloat s = { XR_TYPE_ACTION_STATE_FLOAT };
        if (!xok(xrGetActionStateFloat(G.ses, &gi, &s), "xrGetActionStateFloat") || !s.isActive) continue;
        float a = fabsf(s.currentState), *to = x ? &in->scroll_x : &in->scroll; a = a <= DEAD_ZONE ? 0 : fminf(1, (a - DEAD_ZONE) / (1 - DEAD_ZONE));
        if (a > fabsf(*to)) *to = copysignf(a, s.currentState);
      }
    }
    read_gaze(in);
  } else forget_buttons();
  in->pressed = in->down & ~G.prev_down; in->released = G.prev_down & ~in->down; G.prev_down = in->down;
  in->now_ns = G.t_poll_ret = mono();
  return in->state;
}

void tx_recenter(void) { G.need_recenter = true; G.recenter_after = 0; }
void tx_quit(void) {
  if (G.quit_at) return;
  G.quit_at = mono();
  if (G.running && xok(xrRequestExitSession(G.ses), "xrRequestExitSession")) return;
  G.exiting = true;
}
void tx_haptic(int32_t hand, float amp, int32_t ms) {
  if (!G.running || hand < 0 || hand > 1) return;
  XrHapticVibration v = { XR_TYPE_HAPTIC_VIBRATION, 0, ms > 0 ? ms * 1000000ll : XR_MIN_HAPTIC_DURATION, XR_FREQUENCY_UNSPECIFIED, fmaxf(0, fminf(1, amp)) };
  XrHapticActionInfo hi = { XR_TYPE_HAPTIC_ACTION_INFO, 0, G.a_haptic, G.hand[hand] };
  xok(xrApplyHapticFeedback(G.ses, &hi, (XrHapticBaseHeader *)&v), "xrApplyHapticFeedback");
}

// ---- panels
static void chain_free(Chain *c) {
  if (c->cb) vkFreeCommandBuffers(G.dev, G.pool, 1, &c->cb);
  if (c->fence) vkDestroyFence(G.dev, c->fence, 0);
  if (c->sc) { xrDestroySwapchain(c->sc); G.chains--; }
  memset(c, 0, sizeof *c);
}
static void panel_free(Panel *p) {
  chain_free(&p->own);
  if (p->buf) vkDestroyBuffer(G.dev, p->buf, 0);
  if (p->mem) vkFreeMemory(G.dev, p->mem, 0);
  memset(p, 0, sizeof *p);
}

static int32_t chain_make(Chain *p, int32_t w, int32_t h) {
  if (G.chains == MAX_CHAINS) return fail("more than %d panels", MAX_CHAINS);
  XrSwapchainCreateInfo sc = { XR_TYPE_SWAPCHAIN_CREATE_INFO, .usageFlags = XR_SWAPCHAIN_USAGE_TRANSFER_DST_BIT | XR_SWAPCHAIN_USAGE_SAMPLED_BIT | XR_SWAPCHAIN_USAGE_COLOR_ATTACHMENT_BIT,
    .format = VK_FORMAT_B8G8R8A8_SRGB, .sampleCount = 1, .width = w, .height = h, .faceCount = 1, .arraySize = 1, .mipCount = 1 };
  XR(xrCreateSwapchain(G.ses, &sc, &p->sc)); G.chains++;
  uint32_t n = 0; XR(xrEnumerateSwapchainImages(p->sc, 0, &n, 0));
  if (n > MAX_IMAGES) return fail("swapchain has %u images", n);
  XrSwapchainImageVulkan2KHR im[MAX_IMAGES]; for (uint32_t i = 0; i < n; i++) im[i] = (XrSwapchainImageVulkan2KHR){ XR_TYPE_SWAPCHAIN_IMAGE_VULKAN2_KHR };
  XR(xrEnumerateSwapchainImages(p->sc, n, &n, (XrSwapchainImageBaseHeader *)im));
  for (uint32_t i = 0; i < n; i++) p->img[i] = im[i].image;
  VkCommandBufferAllocateInfo ca = { VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = G.pool, .level = VK_COMMAND_BUFFER_LEVEL_PRIMARY, .commandBufferCount = 1 };
  VK(vkAllocateCommandBuffers(G.dev, &ca, &p->cb));
  VkFenceCreateInfo fc = { VK_STRUCTURE_TYPE_FENCE_CREATE_INFO, .flags = VK_FENCE_CREATE_SIGNALED_BIT };
  VK(vkCreateFence(G.dev, &fc, 0, &p->fence));
  return 0;
}

static int32_t panel_make(Panel *p) {
  if (p->c == &p->own && chain_make(p->c, p->w, p->max_h)) return -1;
  p->rowcap = (p->w + 63) & ~63u;                // room for a padded raster stride
  VkBufferCreateInfo bc = { VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = (VkDeviceSize)p->rowcap * 4 * p->max_h, .usage = VK_BUFFER_USAGE_TRANSFER_SRC_BIT };
  VK(vkCreateBuffer(G.dev, &bc, 0, &p->buf));
  VkMemoryRequirements mr; vkGetBufferMemoryRequirements(G.dev, p->buf, &mr);
  VkPhysicalDeviceMemoryProperties mp; vkGetPhysicalDeviceMemoryProperties(G.pd, &mp);
  int best = -1, score = -1; const uint32_t must = VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT;
  for (uint32_t i = 0; i < mp.memoryTypeCount; i++) {
    uint32_t f = mp.memoryTypes[i].propertyFlags; if (!(mr.memoryTypeBits >> i & 1) || (f & must) != must) continue;
    int s = !!(f & VK_MEMORY_PROPERTY_HOST_CACHED_BIT); if (s > score) { score = s; best = i; }
  }
  if (best < 0) return fail("no upload memory");
  VkMemoryAllocateInfo ma = { VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = mr.size, .memoryTypeIndex = best };
  VK(vkAllocateMemory(G.dev, &ma, 0, &p->mem)); VK(vkBindBufferMemory(G.dev, p->buf, p->mem, 0));
  VK(vkMapMemory(G.dev, p->mem, 0, VK_WHOLE_SIZE, 0, (void **)&p->map));
  return 0;
}

static int32_t create(int32_t w, int32_t h, int32_t max_h, bool mark) {
  if (!G.ses) return fail("tx_panel_create before tx_init");
  if (w < 1 || h < 1 || w > 8192 || h > 8192 || max_h > 4096) return fail("bad panel size %d x %d", w, h);
  int id = 0; while (id < MAX_PANELS && G.p[id].used) id++;
  if (id == MAX_PANELS) return fail("more than %d panels", MAX_PANELS);
  Panel *p = &G.p[id]; memset(p, 0, sizeof *p); p->w = w; p->h = h; p->max_h = max_h > h ? max_h : h; p->pose = IDENT; p->c = &p->own;
  if (mark) {                                    // left to right in rows, two clear pixels between them
    if (!G.marks.sc && chain_make(&G.marks, MARKS_W, MARKS_H)) return -1;
    if (G.mark_x + w > MARKS_W) { G.mark_x = 0; G.mark_y = G.mark_row; }
    if (w > MARKS_W || G.mark_y + h > MARKS_H) return fail("no room for a mark of %d x %d", w, h);
    p->c = &G.marks; p->x = G.mark_x; p->y = G.mark_y; G.mark_x += w + 2;
    if (G.mark_row < G.mark_y + h + 2) G.mark_row = G.mark_y + h + 2;
  }
  if (panel_make(p)) { panel_free(p); return -1; }
  if (raster_panel_create(id, w, h)) { panel_free(p); return fail("raster_panel_create failed"); }
  raster_panel_tall(id, p->max_h); p->used = true; return id;
}
int32_t tx_panel_create(int32_t w, int32_t h) { return create(w, h, 0, false); }
int32_t tx_tall_create(int32_t w, int32_t h, int32_t max_h) { return create(w, h, max_h, false); }
int32_t tx_mark_create(int32_t w, int32_t h) { return create(w, h, 0, true); }
static Panel *get(int32_t id) { return id >= 0 && id < MAX_PANELS && G.p[id].used && !G.p[id].dying ? &G.p[id] : 0; }

void tx_panel_destroy(int32_t id) {               // GPU objects go once their last copy is done, see tx_submit
  Panel *p = get(id); if (!p) return;
  raster_panel_destroy(id); p->dying = true; p->staged = false;
}
void tx_panel_window(int32_t id, int32_t y) { Panel *p = get(id); if (p) p->win = y; }
void tx_panel_place(int32_t id, const tx_pose *o, float w, float h, int32_t order, int32_t visible) {
  Panel *p = get(id); if (!p) return;
  float n = sqrtf(o->qx * o->qx + o->qy * o->qy + o->qz * o->qz + o->qw * o->qw);
  p->pose = n > 1e-6f ? (XrPosef){ { o->qx / n, o->qy / n, o->qz / n, o->qw / n }, { o->px, o->py, o->pz } } : (XrPosef){ { 0, 0, 0, 1 }, { o->px, o->py, o->pz } };
  p->wm = w; p->hm = h; p->order = order; p->visible = visible && w > 0 && h > 0;
}

// Raster image -> staging buffer. Returns bytes copied. A tall one goes in parts: the raster side keeps it unchanged until its release.
static uint32_t stage(int id) {
  Panel *p = &G.p[id];
  if (vkGetFenceStatus(G.dev, p->c->fence) != VK_SUCCESS) return 0;      // the GPU still reads the buffer
  static struct { const uint8_t *px; int32_t w, h, stride; } held[MAX_PANELS];
  if (!p->part) held[id].px = raster_acquire(id, &held[id].w, &held[id].h, &held[id].stride);
  int32_t w = held[id].w, h = held[id].h, stride = held[id].stride; const uint8_t *px = held[id].px;
  if (!px) return 0;
  uint32_t n = 0;
  if (w != p->w || h < p->h || h > p->max_h || stride < w * 4 || stride % 4) xok(XR_ERROR_VALIDATION_FAILURE, "raster image size");
  else {
    int from = p->part, to = p->max_h > p->h ? from + (int)(UPLOAD_PART / stride) : h; if (to > h) to = h;
    if ((uint32_t)stride <= p->rowcap * 4) { p->rowlen = stride / 4; memcpy(p->map + (size_t)from * stride, px + (size_t)from * stride, (size_t)stride * (to - from)); }
    else { p->rowlen = w; for (int y = from; y < to; y++) memcpy(p->map + (size_t)y * w * 4, px + (size_t)y * stride, (size_t)w * 4); }
    n = p->rowlen * 4 * (to - from);
    if (to < h) { p->part = to; return n; }
    p->next.rows = h; p->next.top = raster_top(id); p->part = 0; p->staged = p->filled = true;
  }
  raster_release(id); return n;
}

// Staging buffers -> the chain's next image, when the compositor has a free one. The marks' image takes every mark each time.
static void copy(Chain *c) {
  if (!c->acquired) {
    if (!xok(xrAcquireSwapchainImage(c->sc, 0, &c->idx), "xrAcquireSwapchainImage")) return;
    c->acquired = true; c->waited = false;
  }
  if (!c->waited) {
    XrSwapchainImageWaitInfo wi = { XR_TYPE_SWAPCHAIN_IMAGE_WAIT_INFO, 0, 0 }; XrResult r = xrWaitSwapchainImage(c->sc, &wi);
    if (r == XR_TIMEOUT_EXPIRED || !xok(r, "xrWaitSwapchainImage")) return;
    c->waited = true;
  }
  VkCommandBufferBeginInfo bi = { VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO, .flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT };
  VkImage img = c->img[c->idx]; VkImageSubresourceRange all = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 };
  VkImageMemoryBarrier b = { VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER, .dstAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT, .oldLayout = VK_IMAGE_LAYOUT_UNDEFINED, .newLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
    .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .image = img, .subresourceRange = all };
  bool ok = vok(vkBeginCommandBuffer(c->cb, &bi), "vkBeginCommandBuffer");
  vkCmdPipelineBarrier(c->cb, VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, 0, 0, 0, 1, &b);
  if (c == &G.marks) {
    vkCmdClearColorImage(c->cb, img, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, &(VkClearColorValue){ 0 }, 1, &all);
    VkMemoryBarrier m = { VK_STRUCTURE_TYPE_MEMORY_BARRIER, 0, VK_ACCESS_TRANSFER_WRITE_BIT, VK_ACCESS_TRANSFER_WRITE_BIT };
    vkCmdPipelineBarrier(c->cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 1, &m, 0, 0, 0, 0);
  }
  for (Panel *p = G.p; p < G.p + MAX_PANELS; p++) if (p->used && !p->dying && p->filled && p->c == c) {
    VkBufferImageCopy r = { .bufferRowLength = p->rowlen, .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageOffset = { p->x, p->y, 0 }, .imageExtent = { p->w, p->next.rows, 1 } };
    vkCmdCopyBufferToImage(c->cb, p->buf, img, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &r);
  }
  b.srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT; b.dstAccessMask = VK_ACCESS_COLOR_ATTACHMENT_READ_BIT;
  b.oldLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL; b.newLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;   // the layout OpenXR requires at release
  vkCmdPipelineBarrier(c->cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT, 0, 0, 0, 0, 0, 1, &b);
  VkSubmitInfo si = { VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &c->cb };
  ok = ok && vok(vkEndCommandBuffer(c->cb), "vkEndCommandBuffer") && vok(vkResetFences(G.dev, 1, &c->fence), "vkResetFences") && vok(vkQueueSubmit(G.q, 1, &si, c->fence), "vkQueueSubmit");
  if (!ok) return;
  bool out = xok(xrReleaseSwapchainImage(c->sc, 0), "xrReleaseSwapchainImage");
  for (Panel *p = G.p; p < G.p + MAX_PANELS; p++) if (p->used && !p->dying && p->filled && p->c == c) { p->staged = false; p->has_image |= out; if (out) p->now = p->next; }
  c->acquired = false;
}

static void upload_all(void) {
  uint32_t bytes = 0;
  for (int k = 0; k < MAX_PANELS; k++) {
    int id = (G.next_upload + k) % MAX_PANELS; Panel *p = &G.p[id];
    if (!p->used) continue;
    if (p->dying) { if (vkGetFenceStatus(G.dev, p->c->fence) == VK_SUCCESS) panel_free(p); continue; }
    if (!p->staged) {
      if (bytes >= UPLOAD_BUDGET) { G.next_upload = id; return; }     // the rest go first next frame
      bytes += stage(id);
    }
    // Several marks are often staged in one frame, but one copy takes them all: the buffers must be at rest while it is written.
    if (p->staged && vkGetFenceStatus(G.dev, p->c->fence) == VK_SUCCESS) { copy(p->c); G.upload_frame = G.frames; }
  }
}

int32_t tx_submit(void) {
  if (!G.frame_open) return state() == TX_STATE_EXIT ? -1 : 0;
  int64_t t0 = mono();
  upload_all();
  int64_t t1 = mono();

  Panel *v[MAX_PANELS]; int n = 0;               // visible panels, lowest order first; equal orders keep id order
  for (int i = 0; i < MAX_PANELS; i++) {
    Panel *p = &G.p[i]; if (!p->used || p->dying || !p->visible || !p->has_image) continue;
    int k = n++; while (k > 0 && v[k - 1]->order > p->order) { v[k] = v[k - 1]; k--; } v[k] = p;
  }
  Panel **top = v; if (n > MAX_LAYERS) { top += n - MAX_LAYERS; n = MAX_LAYERS; }
  // Layers go in even when shouldRender is false: it costs nothing here and the first visible frame is complete.
  for (int i = 0; i < n; i++) {
    Panel *p = top[i]; int y = p->win - p->now.top, most = p->now.rows - p->h; if (y > most) y = most; if (y < 0) y = 0;
    G.quad[i] = (XrCompositionLayerQuad){ XR_TYPE_COMPOSITION_LAYER_QUAD, .layerFlags = XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT, .space = G.ws, .eyeVisibility = XR_EYE_VISIBILITY_BOTH,
      .subImage = { p->c->sc, { { p->x, p->y + y }, { p->w, p->h } }, 0 }, .pose = p->pose, .size = { p->wm, p->hm } };
    G.layer[i] = (XrCompositionLayerBaseHeader *)&G.quad[i];
  }
  G.end = (XrFrameEndInfo){ XR_TYPE_FRAME_END_INFO, 0, G.t_pred, G.blend, n, G.layer };
  ask(W_END);                                    // an error from it comes out of the next tx_poll
  G.frame_open = false; G.layers = n;
  int64_t t2 = mono(); float ms = (t2 - G.t_poll_ret) * 1e-6f;
  G.times[G.ntimes++ % TIMES] = G.last_ms = ms;
  if (ms > 2) DBG("frame %llu: app %.2f ms (upload %.2f, end %.2f)", (unsigned long long)G.frames, ms, (t1 - t0) * 1e-6, (t2 - t1) * 1e-6);
  bool ok = G.errors == G.errors_told; G.errors_told = G.errors;    // includes errors from the poll before
  return ok ? 0 : -1;
}

int32_t tx_room(int32_t on) {
  G.blend = on && G.has_room ? XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND : XR_ENVIRONMENT_BLEND_MODE_OPAQUE;   // from the next frame on
  return G.has_room;
}

void tx_get_stats(tx_stats *s) {
  memset(s, 0, sizeof *s);
  s->frames = G.frames; s->missed = G.missed; s->layers = G.layers;
  static float t[TIMES]; uint32_t n = G.ntimes < TIMES ? G.ntimes : TIMES;
  if (n) { memcpy(t, G.times, n * sizeof *t); qsort(t, n, sizeof *t, cmpf); s->app_cpu_ms_p50 = t[n / 2]; s->app_cpu_ms_p99 = t[(n * 99) / 100]; }
  if (G.raster) raster_get_ms(&s->raster_ms_p50, &s->raster_ms_p99);
  s->refresh_hz = G.refresh > 0 ? G.refresh : G.period > 0 ? 1e9f / G.period : 0;
  FILE *f; long pages = 0;
  if ((f = fopen("/proc/self/statm", "r"))) { if (fscanf(f, "%*d %ld", &pages) != 1) pages = 0; fclose(f); }
  s->rss_kb = pages * (sysconf(_SC_PAGESIZE) / 1024);
  if (!G.battery_at || mono() - G.battery_at > 10000000000ll) {
    int pc; G.battery_at = mono();
    if ((f = fopen("/sys/class/power_supply/max1720x_bat_7-36/capacity", "r"))) { G.battery = fscanf(f, "%d", &pc) == 1 ? pc / 100.f : -1; fclose(f); }
  }
  s->battery = G.battery;
}

void tx_shutdown(void) {
  DBG("shutdown");
  if (G.missed) fprintf(stderr, "missed frames: %llu within 2 s of a session change, %llu after a slow app frame, %llu within 3 frames of an upload, %llu other\n",
    (unsigned long long)G.miss_state, (unsigned long long)G.miss_app, (unsigned long long)G.miss_upload, (unsigned long long)(G.missed - G.miss_state - G.miss_app - G.miss_upload));
  if (!frame_thread_stop()) {                          // the process is about to end; the runtime cleans up after it
    if (G.raster) raster_shutdown();
    DBG("closed in standby, session left to the runtime"); G.ses = 0; G.running = G.frame_open = G.raster = false; G.exiting = true;
    return;
  }
  if (G.dev) vkDeviceWaitIdle(G.dev);
  for (int i = 0; i < MAX_PANELS; i++) if (G.p[i].used) { if (!G.p[i].dying) raster_panel_destroy(i); panel_free(&G.p[i]); }
  chain_free(&G.marks); G.mark_x = G.mark_y = G.mark_row = 0;
  if (G.raster) raster_shutdown();
  if (G.ses) xrDestroySession(G.ses);            // takes its spaces with it
  if (G.dev) { if (G.pool) vkDestroyCommandPool(G.dev, G.pool, 0); vkDestroyDevice(G.dev, 0); }
  if (G.vi) vkDestroyInstance(G.vi, 0);
  if (G.inst && xrDestroyInstance) xrDestroyInstance(G.inst);
  G.ses = 0; G.dev = 0; G.vi = 0; G.inst = 0; G.pool = 0; G.running = G.frame_open = G.raster = false; G.exiting = true;
  DBG("closed");
}
