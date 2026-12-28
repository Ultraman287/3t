// LD_PRELOAD: every second prints the calls and the live bytes of the C allocator, for leak checks without a debugger.
//   gcc -O2 -shared -fPIC -o alloc.so alloc.c -ldl
#define _GNU_SOURCE
#include <dlfcn.h>
#include <malloc.h>
#include <stdatomic.h>
#include <stdio.h>
#include <time.h>
static void *(*m)(size_t), *(*r)(void *, size_t), *(*z)(size_t, size_t), *(*al)(size_t, size_t); static void (*f)(void *);
static atomic_long calls, live; static atomic_long next_s; static char boot[65536]; static atomic_long boot_n;
static void init(void) { static atomic_int busy; if (atomic_exchange(&busy, 1)) return; f = dlsym(RTLD_NEXT, "free"); r = dlsym(RTLD_NEXT, "realloc"); z = dlsym(RTLD_NEXT, "calloc"); al = dlsym(RTLD_NEXT, "aligned_alloc"); m = dlsym(RTLD_NEXT, "malloc"); }
static void tick(void) {
  struct timespec t; clock_gettime(CLOCK_MONOTONIC_COARSE, &t); long n = next_s;
  if (t.tv_sec >= n && atomic_compare_exchange_strong(&next_s, &n, t.tv_sec + 1)) { char b[96]; int k = snprintf(b, sizeof b, "alloc: calls %ld live %ld KiB\n", calls, live / 1024); if (n) fwrite(b, 1, k, stderr); }
}
void *malloc(size_t n) {
  if (!m) init();
  if (!m) return boot + atomic_fetch_add(&boot_n, (n + 15) & ~15ul);
  void *p = m(n); calls++; live += p ? malloc_usable_size(p) : 0; tick(); return p;
}
static void *add(void *p) { calls++; live += p ? malloc_usable_size(p) : 0; tick(); return p; }
void *calloc(size_t n, size_t k) { if (!z) { if (!m) init(); if (!z) return boot + atomic_fetch_add(&boot_n, (n * k + 15) & ~15ul); } return add(z(n, k)); }
void *aligned_alloc(size_t a, size_t n) { if (!al) init(); return add(al(a, n)); }
void *memalign(size_t a, size_t n) { return aligned_alloc(a, n); }
int posix_memalign(void **o, size_t a, size_t n) { *o = aligned_alloc(a, n); return *o ? 0 : 12; }
void free(void *p) { if (!p || ((char *)p >= boot && (char *)p < boot + sizeof boot)) return; if (!f) init(); live -= malloc_usable_size(p); f(p); }
void *realloc(void *p, size_t n) { if (!r) init(); long old = p ? malloc_usable_size(p) : 0; void *q = r(p, n); if (q || !n) live += (q ? malloc_usable_size(q) : 0) - old; calls++; return q; }
