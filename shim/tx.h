// tx: the only boundary between Blood and the headset. Two implementations:
//   xr.c  = OpenXR + Vulkan on the Steam Frame
//   sim.c = no headset: reads an input trace, writes PNGs and a timing log
// raster.c (Cairo/Pango) is shared by both.
// Rules: call from one thread, except where noted. No call but tx_poll may block.
// Poses: metres, right-handed, -Z forward, y up, relative to the recentred
// workspace origin (user's head, yaw only, at start or tx_recenter).
#pragma once
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif

typedef struct { float px, py, pz, qx, qy, qz, qw; } tx_pose;

enum { TX_STATE_IDLE = 0, TX_STATE_VISIBLE = 1, TX_STATE_FOCUSED = 2, TX_STATE_EXIT = 3 };
enum { TX_HEAD = 1, TX_GAZE = 2, TX_AIM_L = 4, TX_AIM_R = 8 };           // tx_input.valid bits
enum { TX_SELECT = 1, TX_BACK = 2, TX_TALK = 4, TX_RECENTER = 8,          // tx_input.down / pressed / released
       TX_NEXT = 16, TX_PREV = 32, TX_CANCEL = 64, TX_MODE = 128 };
// Controller mapping: SELECT = either trigger; TALK = either grip (hold);
// BACK = B/Y; CANCEL = thumbstick click; RECENTER = right thumbstick click held 1 s;
// NEXT/PREV = d-pad or bumpers; MODE = A/X.

typedef struct {
  int64_t time_ns;         // predicted display time, CLOCK_MONOTONIC base
  int64_t gaze_time_ns;    // capture time of the gaze sample, same base; 0 if none
  int64_t now_ns;          // when tx_poll returned, same base: the app's clock for this frame
  uint64_t frame;
  uint32_t state, valid, down, pressed, released;
  float scroll, scroll_x;  // thumbstick y and x, -1..1, dead zone removed; x above 0 is to the right
  tx_pose head, gaze, aim_l, aim_r;   // rays point along -Z of the pose
} tx_input;

typedef struct {
  uint64_t frames, missed;
  float app_cpu_ms_p50, app_cpu_ms_p99;   // tx_poll return -> tx_submit return
  float raster_ms_p50, raster_ms_p99, refresh_hz, battery;
  uint32_t rss_kb, layers;
} tx_stats;

int32_t tx_init(const char *app_name);     // 0 ok, else negative; see tx_error
const char *tx_error(void);
int32_t tx_poll(tx_input *out);            // waits for the next frame; begins it. Returns state
                                           // In standby it returns TX_STATE_IDLE after about 100 ms: keep looping
int32_t tx_submit(void);                   // ends the frame with the panels as last placed
void    tx_recenter(void);
void    tx_quit(void);                     // request exit; keep polling until TX_STATE_EXIT
void    tx_shutdown(void);
void    tx_haptic(int32_t hand, float amplitude, int32_t ms);   // hand 0 left, 1 right
void    tx_get_stats(tx_stats *out);

// Panels are textured quads composited by the headset. Max 14 visible, 16 in existence. Create them at the start.
// w,h px fixed at creation. The previous image stays visible until a new one is ready.
int32_t tx_panel_create(int32_t w_px, int32_t h_px);            // id >= 0, or negative
int32_t tx_mark_create(int32_t w_px, int32_t h_px);             // for small things that hardly ever change: all marks count as one panel together
// A panel for pictures from tx_pixels_begin that may be up to max_h high. It shows h rows of them: those from row y on, counted as the
// picture's maker counts them (raster_pixels_top), so that a new picture takes over without a jump. Kept inside the picture.
int32_t tx_tall_create(int32_t w_px, int32_t h_px, int32_t max_h);
void    tx_panel_window(int32_t id, int32_t y);
void    tx_panel_destroy(int32_t id);
void    tx_panel_place(int32_t id, const tx_pose *pose, float w_m, float h_m,
                       int32_t order, int32_t visible);         // higher order draws on top
// Drawing: begin, commands, end. end hands the list to a raster thread and returns at once.
// Colours are 0xRRGGBBAA, not premultiplied. Coordinates are pixels, origin top-left.
int32_t tx_begin(int32_t id, uint32_t clear_rgba);              // 0, or -1 if two lists are already pending
void    tx_rect(int32_t id, float x, float y, float w, float h, float radius, uint32_t rgba);
void    tx_stroke(int32_t id, float x, float y, float w, float h, float radius, float width, uint32_t rgba);
void    tx_circle(int32_t id, float cx, float cy, float r, uint32_t rgba);
void    tx_clip(int32_t id, float x, float y, float w, float h);   // w <= 0 clears the clip
enum { TX_SANS = 0, TX_MONO = 1 };
enum { TX_LEFT = 0, TX_CENTER = 1, TX_RIGHT = 2 };
// Wraps at w; ellipsises past max_lines (0 = no limit). Returns the laid-out height in px.
float   tx_text(int32_t id, float x, float y, float w, int32_t max_lines, float size_px,
                int32_t weight, int32_t font, int32_t align, uint32_t rgba, const char *utf8);
float   tx_measure(float w, int32_t max_lines, float size_px, int32_t weight, int32_t font, const char *utf8);
void    tx_end(int32_t id);

// Pictures from files (image.c), decoded in a sandbox on a thread of their own. App thread.
// load returns a handle at once, or negative: a path that is not absolute, or 24 pictures exist. The picture is made to fit max_w x max_h
// and never enlarged. get: 0 while loading, 1 when ready (then w and h are its size), negative when it cannot be shown.
int32_t tx_image_load(const char *path, int32_t max_w, int32_t max_h);
int32_t tx_image_get(int32_t image, int32_t *w, int32_t *h);
void    tx_image_free(int32_t image);                           // lists that draw it keep it until they are done
void    tx_image(int32_t panel, int32_t image, float x, float y);   // a drawing command: at its own size, nothing unless ready
void    tx_image_shutdown(void);                                // before tx_shutdown

// Pixels from elsewhere, for a panel not drawn with tx_begin. B,G,R,A bytes, premultiplied, sRGB, exactly the panel's w x h,
// or higher for a tall one.
// begin gives a buffer to fill, or NULL while the last image is still waiting to be shown (drop the frame, or keep it and
// ask again), when w x h is not the panel's size, or when the panel is gone. The buffer's old contents are undefined.
// end publishes it (ok = 1) or abandons it (0). Any one thread per panel. Destroying the panel in between is safe.
uint8_t *tx_pixels_begin(int32_t panel, int32_t w, int32_t h, int32_t *stride);
void    tx_pixels_end(int32_t panel, int32_t ok);

// Web pages (web.c): untrusted HTML in a panel, drawn by a sandboxed browser that reaches the public internet only. One page at a time for now:
// a second tx_web_open is refused, but everything is addressed by panel, so more can come without a change here.
// From the app thread, except tx_web_page. No call blocks. The first call that needs it starts a thread.
// Pages know nothing of T3: they get their own bytes and the theme, and give back pixels and the events below.
// Everything that comes back is untrusted text: never act on it without a separate press.
enum { TX_WEB_CLOSED = 0, TX_WEB_NO_BROWSER = 1, TX_WEB_STARTING = 2, TX_WEB_LOADING = 3, TX_WEB_SHOWN = 4, TX_WEB_FAILED = 5 };
enum { TX_WEB_NONE = 0, TX_WEB_LOADED = 1, TX_WEB_LINK = 2, TX_WEB_CRASHED = 3, TX_WEB_GAVE_UP = 4,   // tx_web_event
       TX_WEB_AT = 5, TX_WEB_LOST = 6,     // a site is at this address now ("": one that cannot be named), or got no answer from it
       TX_WEB_SAVED = 7 };                 // tx_web_save is done: the path, or "" when it could not
enum { TX_WEB_FIELD_NONE = 0, TX_WEB_FIELD_TEXT = 1, TX_WEB_FIELD_SECRET = 2 };
enum { TX_WEB_ENTER = 1, TX_WEB_DELETE_WORD = 2 };
typedef struct {
  int32_t state;             // NO_BROWSER: the page waits for tx_web_install. FAILED: close it, or open it again to retry
  int32_t height_px;         // of the whole page, in panel pixels; 0 until known
  int32_t console_errors;    // counted up to 9999
  int32_t frames;            // images sent to the panel
  int32_t back;              // a site: how many pages tx_web_back can go back
  int32_t field;             // what has the cursor, once the wearer has pressed in this document: nothing to write in, text, or a password or card
  int32_t busy;              // the page is loading something
} tx_web_info;
// Copies the page and returns a handle for one tx_web_open, or negative. Any thread: give big pages to the network
// thread, a copy takes about 0.1 ms per 500 KB. Of handles never opened, the newest four are kept.
int32_t tx_web_page(const uint8_t *html, int32_t len);
int32_t tx_web_file(const char *path);     // the same for a page in a file, which web.c reads itself when it opens: no large copy here
int32_t tx_web_site(const char *url);      // the same for a website, http(s) only. It gets an empty browser, and may go to other addresses: see AT
int32_t tx_web_view(void);                 // the same for a page of our own that shows the pictures of tx_web_show
// theme_json: {"appearance":"dark","variables":{"--background":"#0a0a0a",...}} as T3 sends it, or NULL.
// scale: panel pixels per CSS pixel, 0.5 to 4, the same for all open pages. The page starts visible.
// 0, or negative: bad arguments, no such panel or handle, another panel has a page open, or 16 pages were opened within a frame or two
// (try again on the next, with a new handle).
int32_t tx_web_open(int32_t panel, int32_t page, const char *theme_json, float scale);
void    tx_web_close(int32_t panel);                                        // before tx_panel_destroy. No picture of the page appears after it
void    tx_web_visible(int32_t panel, int32_t on);                          // off: no frames, a press ends, and after 1 s no CPU at all
void    tx_web_pointer(int32_t panel, float x, float y, int32_t down);      // panel pixels, down = button held; x < 0: left the page.
                                                                            // A press counts only after a call with down = 0 on the open page
void    tx_web_scroll(int32_t panel, float x, float y, float dx, float dy); // panel pixels, dy > 0 moves down the page, once a frame.
// On a panel from tx_tall_create a quiet page is laid out up to max_h high, and scrolling moves the panel's window over its picture at
// once, without the browser. The browser hears of it only when the picture ends before the page does, or for a list inside the page.
void    tx_web_back(int32_t panel);                                         // a site, one page back in its history
void    tx_web_zoom(int32_t panel, float by);                               // 1 to 4, on top of the scale, until the page is closed
void    tx_web_type(int32_t panel, const char *text);                       // into the field with the cursor, and only if that is FIELD_TEXT
void    tx_web_key(int32_t panel, int32_t key);                             // the same with TX_WEB_ENTER or TX_WEB_DELETE_WORD
void    tx_web_show(int32_t panel, const char *path);                       // tx_web_view: a picture file, any time and as often as wanted; the newest counts
void    tx_web_save(int32_t panel, const char *path);                       // what is on show, as a PNG in a new file that only this user can read
void    tx_web_get(int32_t panel, tx_web_info *out);                        // once a frame: a scrolled page glides on by it
int32_t tx_web_event(int32_t panel);       // the next event, TX_WEB_NONE when there is none
const char *tx_web_text(void);             // LINK: the full address, http(s) only, one per click at most, none with a user name before the
                                           // host. A script can still make a click give any address: show the host apart. CRASHED (it reloads by
                                           // itself) and GAVE_UP: the reason. Valid until the next tx_web_event
// The browser itself: about 130 MB from Google, checked against the SHA-256 that T3 pins. tools/web.sh is the same code.
enum { TX_BROWSER_MISSING = 0, TX_BROWSER_INSTALLING = 1, TX_BROWSER_READY = 2, TX_BROWSER_FAILED = 3 };
typedef struct { int32_t state, percent, done_mb, total_mb; } tx_web_browser;   // percent 100 while INSTALLING: checking, unpacking
void    tx_web_browser_get(tx_web_browser *out);
void    tx_web_install(int32_t on);        // 1 starts or resumes the download, 0 stops it and keeps what has come
void    tx_web_shutdown(void);             // before tx_shutdown; at most 0.2 s. Without it the browser still dies with the app

// QR codes (qr.c), for pairing. The camera is open only from start to stop, on a thread of its own; no call blocks.
// It is SteamVR's virtual camera, which shows what the wearer sees: the room must be visible (tx_room), and panels cover it.
// The text is whatever the code says and may come from anybody: show it, and act only on a press.
enum { TX_QR_OFF = 0, TX_QR_STARTING = 1, TX_QR_LOOKING = 2, TX_QR_FOUND = 3,
       TX_QR_DARK = 4,                                 // no picture, or a black one: the room is not visible. It goes on looking
       TX_QR_NO_CAMERA = 5, TX_QR_NO_READER = 6 };     // it has given up
void    tx_qr_start(void);
void    tx_qr_stop(void);                  // the camera closes within about 0.6 s, and the pictures are wiped
int32_t tx_qr_state(void);
const char *tx_qr_take(void);              // FOUND: the text, once; then it looks on. Valid until the next call
int32_t tx_room(int32_t on);               // shows the room behind the panels. 0 when the runtime cannot; then only the wearer can,
                                           // with the headset's own switch

// Microphone: 16 kHz mono s16 WAV. It is open from start to stop and never else, and 122 s at most: then the recording ends by
// itself, as if stopped. start/stop return at once.
int32_t tx_mic_start(const char *wav_path);   // negative while another recording is still being written
int32_t tx_mic_stop(void);                 // file is complete when tx_mic_ready() is 1
int32_t tx_mic_ready(void);                // there is no file at -1: no sound came, or it could not be written, and
                                           // -2: only digital silence came
void    tx_mic_shutdown(void);             // closes the microphone; call before leaving
float   tx_mic_level(void);                // 0..1; negative from start until the first sound has come

#ifdef __cplusplus
}
#endif
