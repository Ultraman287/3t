// tx_pixels_* against raster.c alone, one filler thread, one app thread, lists and panels coming and going.
#define _GNU_SOURCE
#include "raster.h"
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
static int bad;
#define CHECK(c) ((c) ? (void)0 : (void)(bad++, printf("FAIL line %d: %s\n", __LINE__, #c)))
static atomic_int stop, filled, refused;
static void *filler(void *a) {
  (void)a;
  for (unsigned k = 1; !atomic_load(&stop); k++) {
    int32_t s;
    uint8_t *d = tx_pixels_begin(0, 200, 100, &s);
    if (!d) { atomic_fetch_add(&refused, 1); usleep(20); continue; }
    for (int y = 0; y < 100; y++) memset(d + y * s, (int)(k & 127) + 1, 800);
    tx_pixels_end(0, k % 9 != 0), atomic_fetch_add(&filled, 1);
  }
  return NULL;
}
int main(void) {
  int32_t w, h, s;
  CHECK(!raster_init() && !raster_panel_create(0, 200, 100));
  CHECK(!tx_pixels_begin(0, 200, 101, &s) && !tx_pixels_begin(1, 200, 100, &s) && !tx_pixels_begin(-1, 200, 100, &s) && !tx_pixels_begin(9999, 1, 1, &s));
  tx_pixels_end(0, 1), tx_pixels_end(-1, 1);
  uint8_t *d = tx_pixels_begin(0, 200, 100, &s);
  CHECK(d && s >= 800 && !tx_pixels_begin(0, 200, 100, &s));       // one at a time
  tx_pixels_end(0, 0);
  CHECK(!raster_acquire(0, &w, &h, &s) && (d = tx_pixels_begin(0, 200, 100, &s)));   // taken back before it was published
  raster_pixels_void(0), tx_pixels_end(0, 1);
  CHECK(!raster_acquire(0, &w, &h, &s) && (d = tx_pixels_begin(0, 200, 100, &s)));
  tx_pixels_end(0, 0);
  CHECK(!raster_acquire(0, &w, &h, &s));                           // abandoned
  d = tx_pixels_begin(0, 200, 100, &s);
  memset(d, 77, (size_t)s * 100), tx_pixels_end(0, 1);
  CHECK(!tx_pixels_begin(0, 200, 100, &s));                        // still waiting
  const uint8_t *p = raster_acquire(0, &w, &h, &s);
  CHECK(p && w == 200 && h == 100 && p[0] == 77);
  CHECK((d = tx_pixels_begin(0, 200, 100, &s)) != NULL && d != p); // the held image stays put
  // Held, ready and being filled at once, and then two lists: the worker must wait for a free image.
  tx_begin(0, 0x010203FF), tx_end(0), usleep(20000);
  tx_begin(0, 0x040506FF), tx_end(0), usleep(20000);
  memset(d, 55, (size_t)s * 100), raster_release(0), tx_pixels_end(0, 1);
  raster_wait_idle();
  p = raster_acquire(0, &w, &h, &s);
  CHECK(p && (p[0] == 6 || p[0] == 55)), raster_release(0);
  // A panel destroyed while filled: the buffer stays valid, a new panel of the same number is untouched.
  while (raster_acquire(0, &w, &h, &s)) raster_release(0);
  d = tx_pixels_begin(0, 200, 100, &s);
  CHECK(d != NULL);
  raster_panel_destroy(0);
  CHECK(!raster_panel_create(0, 50, 50));
  memset(d, 1, (size_t)s * 100), tx_pixels_end(0, 1);
  CHECK(!raster_acquire(0, &w, &h, &s)), raster_panel_destroy(0);
  pthread_t t;
  raster_panel_create(0, 200, 100), pthread_create(&t, NULL, filler, NULL);
  int got = 0;
  for (int k = 0; k < 6000; k++) {
    if ((p = raster_acquire(0, &w, &h, &s))) {
      int torn = 0;
      for (int y = 0; y < 100; y++) torn |= p[y * s] != p[0] || p[y * s + 796] != p[0];
      CHECK(!torn), got++, raster_release(0);
    }
    if (k % 7 == 0 && !tx_begin(0, 0x111111FF)) tx_end(0);
    if (k % 50 == 49) raster_panel_destroy(0), raster_panel_create(0, 200, 100);
    usleep(50);
  }
  CHECK(got > 100);
  raster_shutdown();                                               // with the filler still running
  atomic_store(&stop, 1), pthread_join(t, NULL);
  printf("%d images filled, %d refused, %d taken\n%s\n", atomic_load(&filled), atomic_load(&refused), got, bad ? "FAILED" : "passed");
  return bad != 0;
}
