// mic_test: exercises shim/mic.c. Modes:
//   mic_test virtual WAV OUT   plays WAV into the source named by TX_MIC_TARGET (see mic_test.sh) and records it
// It never opens the real microphone: without TX_MIC_TARGET it refuses to run.
#define _GNU_SOURCE
#include "tx.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
static double ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; }
static double cpu(void) { struct rusage r; getrusage(RUSAGE_SELF, &r); return (r.ru_utime.tv_sec + r.ru_stime.tv_sec) * 1e3 + (r.ru_utime.tv_usec + r.ru_stime.tv_usec) / 1e3; }
static int wait_ready(double limit) { double t = ms(); int r; while (!(r = tx_mic_ready()) && ms() - t < limit) usleep(1000); return r; }
static long samples(const char *p) { struct stat s; return stat(p, &s) ? -1 : (s.st_size - 44) / 2; }
int main(int c, char **v) {
  if (!getenv("TX_MIC_TARGET")) return fputs("TX_MIC_TARGET is not set\n", stderr), 2;
  char cmd[1024]; int bad = 0;
  if (c < 4) return 2;
#define CHECK(x) do { if (!(x)) { printf("FAIL %s\n", #x); bad = 1; } } while (0)
  CHECK(tx_mic_ready() == 0 && tx_mic_stop() < 0 && tx_mic_start("") < 0);
  CHECK(system("pw-cli ls Node | grep -q 3t-mic") != 0);          // before a start there is no stream
  CHECK(tx_mic_start(v[3]) == 0); usleep(500000); CHECK(tx_mic_level() == 0);   // open, and nobody speaks
  tx_mic_stop(); CHECK(wait_ready(1000) == -2);                                 // nothing but zeros
  snprintf(cmd, 1024, "bash -c 'play \"$0\"' '%s'", v[2]);     // play comes from virtual_mic.sh
  if (system(cmd)) return 2;
  usleep(250000);                                   // the press arrives after speech has begun
  double t = ms(); int a = tx_mic_start(v[3]); printf("start=%d in %.3f ms\n", a, ms() - t);
  CHECK(tx_mic_start(v[3]) < 0);
  CHECK(tx_mic_level() < 0);
  float top = 0; double first = 0, c0 = cpu(), t0 = ms(); for (int i = 0; i < atoi(getenv("REC_MS") ? getenv("REC_MS") : "5500") / 10; i++) { usleep(10000); float l = tx_mic_level(); if (l > top) top = l; if (l >= 0 && !first) first = ms() - t; }
  printf("first sound after %.0f ms, CPU %.2f %%\n", first, (cpu() - c0) / (ms() - t0) * 100);
  double held = ms() - t; t = ms(); a = tx_mic_stop(); double s = ms() - t; int r = wait_ready(1000);
  printf("stop=%d in %.3f ms, ready=%d after %.1f ms, held %.0f ms, file %.0f ms (expect +40 and less what opening takes), peak level %.2f\n", a, s, r, ms() - t, held, samples(v[3]) / 16., top);
  CHECK(r == 1 && top > 0.3f && tx_mic_level() == 0);
  double extra = samples(v[3]) / 16. - held; CHECK(extra > -150 && extra < 120);
  usleep(200000);
  CHECK(system("pw-cli ls Node | grep -q 3t-mic") != 0);          // stopped: the microphone is closed
  CHECK(tx_mic_start("/nonexistent/x.wav") == 0); usleep(200000); tx_mic_stop(); CHECK(wait_ready(1000) < 0);
  CHECK(tx_mic_start(v[3]) == 0 && tx_mic_stop() == 0); int q = wait_ready(1000); printf("tap: ready=%d\n", q); CHECK(q != 0);
  tx_mic_shutdown();
  puts(bad ? "FAILED" : "ok"); return bad;
}
