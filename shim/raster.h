// Internal contract between raster.c and the two backends (xr.c, sim.c).
// raster.c implements tx_begin..tx_end, tx_measure and the functions below, with its own worker thread(s).
// The backend implements every other tx_ function except tx_mic_* (mic.c).
#pragma once
#include "tx.h"
typedef struct _cairo_surface cairo_surface_t;
int32_t raster_init(void);
void    raster_shutdown(void);
int32_t raster_panel_create(int32_t id, int32_t w_px, int32_t h_px);
void    raster_panel_tall(int32_t id, int32_t max_h);            // right after create: pictures may be this high
void    raster_panel_destroy(int32_t id);
// Newest finished image not yet taken, or NULL. Premultiplied, sRGB-encoded, byte order B,G,R,A.
// Valid until raster_release(id). Never blocks.
const uint8_t *raster_acquire(int32_t id, int32_t *w, int32_t *h, int32_t *stride);
int32_t raster_top(int32_t id);                                  // of the image acquired last
void    raster_release(int32_t id);
void    raster_pixels_top(int32_t id, int32_t top);              // before tx_pixels_end: the number of its first row, 0 without it
void    raster_pixels_void(int32_t id);                          // what tx_pixels_begin handed out will not be shown, whatever end says
int32_t raster_panel_size(int32_t id, int32_t *w, int32_t *h);   // app thread; negative when there is no such panel
int32_t raster_panel_max(int32_t id);                            // the same: how high its pictures may be
void    raster_get_ms(float *p50, float *p99);
void    raster_wait_idle(void);   // blocks until nothing is left to draw; for the simulator only
cairo_surface_t *image_ref(int32_t image) __attribute__((weak));   // image.c: a ready picture with a reference for the caller, or NULL. Weak: raster.c also stands alone
