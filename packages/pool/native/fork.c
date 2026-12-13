// Minimal fork primitive for a Node zygote prototype (N-API).
// fork(): forks the calling process; in the child, re-initialises the libuv loop
// (uv_loop_fork) so the child does not share the parent's epoll instance.
// wait(): blocks for any child, returns [pid, exitCode].
#include <node_api.h>
#include <uv.h>
#include <unistd.h>
#include <stdlib.h>
#include <stdio.h>
#include <sys/wait.h>
#include <sys/mman.h>
#include <string.h>
#include <dlfcn.h>
#include <time.h>

// Optional "quiesce and rebirth" hooks from rebirth.so (LD_PRELOAD in the zygote).
typedef int (*rb_status_t)(char *, int, int *);
typedef int (*rb_prefork_t)(int, long *);
typedef void (*rb_parent_t)(void);
typedef int (*rb_child_t)(void);
static rb_status_t rb_status; static rb_prefork_t rb_prefork; static rb_parent_t rb_parent; static rb_child_t rb_child;
static int rb_enabled; // set by enableRebirth() once the status check passed
static long last_wait_us; static int last_reborn;
static long last_mf_us, last_fork_us; static int last_mf_skipped;
typedef long (*rb_dropped_t)(void); static rb_dropped_t rb_dropped;
static long now_us(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000000L + t.tv_nsec / 1000; }

// V8 marks its heap reservations MADV_DONTFORK. A zygote needs them copied, so before each
// fork re-enable copying for every mapping flagged "dc" in /proc/self/smaps.
static int make_forkable(void) {
  FILE *f = fopen("/proc/self/smaps", "r");
  if (!f) return -1;
  char line[512]; unsigned long a = 0, b = 0; int n = 0;
  while (fgets(line, sizeof line, f)) {
    unsigned long x, y;
    if (sscanf(line, "%lx-%lx ", &x, &y) == 2 && strchr(line, '-') < strchr(line, ' ')) { a = x; b = y; continue; }
    if (!strncmp(line, "VmFlags:", 8) && strstr(line, " dc")) { if (madvise((void *)a, b - a, MADV_DOFORK) == 0) n++; }
  }
  fclose(f);
  return n;
}

static napi_value Fork(napi_env env, napi_callback_info info) {
  uv_loop_t *loop;
  napi_get_uv_event_loop(env, &loop);
  if (rb_enabled) {
    if (rb_prefork(5000, &last_wait_us) != 0) {
      napi_throw_error(env, "MITOSE_QUIESCE_TIMEOUT", "V8 worker threads did not go idle within 5 s");
      return NULL;
    }
  }
  // Only now, with every V8 worker idle and the task queue locked, can V8's set of
  // don't-copy mappings no longer change: a background compile that finished while we
  // waited may have mapped a new code page. Mark everything copy-on-fork, then fork.
  // With rebirth.so preloaded, MADV_DONTFORK never reaches the kernel: nothing to undo.
  long t0 = now_us();
  last_mf_skipped = rb_dropped != NULL && !getenv("MITOSE_SCAN_SMAPS");
  if (!last_mf_skipped) make_forkable();
  long t1 = now_us();
  pid_t pid = fork();
  if (pid != 0) { last_mf_us = t1 - t0; last_fork_us = now_us() - t1; }
  if (rb_enabled) {
    if (pid == 0) last_reborn = rb_child();
    else rb_parent();
  }
  if (pid == 0 && !getenv("NO_LOOP_FORK")) {
    int r = uv_loop_fork(loop);
    if (r) { dprintf(2, "uv_loop_fork=%d\n", r); }
  }
  napi_value out;
  napi_create_int32(env, (int)pid, &out);
  return out;
}

static napi_value Wait(napi_env env, napi_callback_info info) {
  int status = 0;
  pid_t pid = waitpid(-1, &status, 0);
  napi_value arr, a, b;
  napi_create_array_with_length(env, 2, &arr);
  napi_create_int32(env, (int)pid, &a);
  napi_create_int32(env, WIFEXITED(status) ? WEXITSTATUS(status) : -100 - WTERMSIG(status), &b);
  napi_set_element(env, arr, 0, a);
  napi_set_element(env, arr, 1, b);
  return arr;
}

static napi_value Reap(napi_env env, napi_callback_info info) {
  int n = 0, st;
  while (waitpid(-1, &st, WNOHANG) > 0) n++;
  napi_value out; napi_create_int32(env, n, &out); return out;
}

// reapStatus(): [[pid, exitCode | -1, signal | 0], ...] for every child that has exited
static napi_value ReapStatus(napi_env env, napi_callback_info info) {
  napi_value arr; napi_create_array(env, &arr);
  int st; pid_t pid; uint32_t i = 0;
  while ((pid = waitpid(-1, &st, WNOHANG)) > 0) {
    napi_value e, v; napi_create_array_with_length(env, 3, &e);
    napi_create_int32(env, pid, &v); napi_set_element(env, e, 0, v);
    napi_create_int32(env, WIFEXITED(st) ? WEXITSTATUS(st) : -1, &v); napi_set_element(env, e, 1, v);
    napi_create_int32(env, WIFSIGNALED(st) ? WTERMSIG(st) : 0, &v); napi_set_element(env, e, 2, v);
    napi_set_element(env, arr, i++, e);
  }
  return arr;
}

static napi_value Exit(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1]; int32_t code = 0;
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc > 0) napi_get_value_int32(env, argv[0], &code);
  _exit(code);
  return NULL;
}

// rebirthStatus(): { available, ok, reason, workers }
static napi_value RebirthStatus(napi_env env, napi_callback_info info) {
  rb_status = (rb_status_t)dlsym(RTLD_DEFAULT, "mitose_rb_status");
  rb_prefork = (rb_prefork_t)dlsym(RTLD_DEFAULT, "mitose_rb_prefork");
  rb_parent = (rb_parent_t)dlsym(RTLD_DEFAULT, "mitose_rb_parent");
  rb_child = (rb_child_t)dlsym(RTLD_DEFAULT, "mitose_rb_child");
  rb_dropped = (rb_dropped_t)dlsym(RTLD_DEFAULT, "mitose_rb_dontfork_dropped");
  napi_value o, v; napi_create_object(env, &o);
  int available = rb_status && rb_prefork && rb_parent && rb_child;
  char why[200] = "rebirth.so not preloaded"; int ok = 0, nw = 0;
  // Workers reach their first queue wait shortly after start-up; allow them up to 1 s.
  for (int i = 0; available && i < 100; i++) {
    ok = rb_status(why, sizeof why, &nw);
    if (ok) break;
    struct timespec ts = { 0, 10 * 1000 * 1000 }; nanosleep(&ts, NULL);
  }
  napi_get_boolean(env, available, &v); napi_set_named_property(env, o, "available", v);
  napi_get_boolean(env, ok, &v); napi_set_named_property(env, o, "ok", v);
  napi_create_string_utf8(env, why, NAPI_AUTO_LENGTH, &v); napi_set_named_property(env, o, "reason", v);
  napi_create_int32(env, nw, &v); napi_set_named_property(env, o, "workers", v);
  return o;
}

static napi_value EnableRebirth(napi_env env, napi_callback_info info) {
  rb_enabled = rb_status && rb_prefork && rb_parent && rb_child;
  napi_value v; napi_get_boolean(env, rb_enabled, &v); return v;
}

// lastFork(): { waitedUs, reborn } for the most recent fork (child or parent view)
static napi_value LastFork(napi_env env, napi_callback_info info) {
  napi_value o, v; napi_create_object(env, &o);
  napi_create_int64(env, last_wait_us, &v); napi_set_named_property(env, o, "waitedUs", v);
  napi_create_int64(env, last_mf_us, &v); napi_set_named_property(env, o, "scanUs", v);
  napi_create_int64(env, last_fork_us, &v); napi_set_named_property(env, o, "forkUs", v);
  napi_create_int64(env, rb_dropped ? rb_dropped() : -1, &v); napi_set_named_property(env, o, "dontforkDropped", v);
  napi_create_int32(env, last_reborn, &v); napi_set_named_property(env, o, "reborn", v);
  return o;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value f, w, x;
  napi_value rp; napi_create_function(env, "reap", NAPI_AUTO_LENGTH, Reap, NULL, &rp);
  napi_set_named_property(env, exports, "reap", rp);
  napi_create_function(env, "exit", NAPI_AUTO_LENGTH, Exit, NULL, &x);
  napi_set_named_property(env, exports, "exit", x);
  napi_create_function(env, "fork", NAPI_AUTO_LENGTH, Fork, NULL, &f);
  napi_create_function(env, "wait", NAPI_AUTO_LENGTH, Wait, NULL, &w);
  napi_set_named_property(env, exports, "fork", f);
  napi_set_named_property(env, exports, "wait", w);
  napi_value rst; napi_create_function(env, "reapStatus", NAPI_AUTO_LENGTH, ReapStatus, NULL, &rst);
  napi_set_named_property(env, exports, "reapStatus", rst);
  napi_value rs, er, lf;
  napi_create_function(env, "rebirthStatus", NAPI_AUTO_LENGTH, RebirthStatus, NULL, &rs);
  napi_set_named_property(env, exports, "rebirthStatus", rs);
  napi_create_function(env, "enableRebirth", NAPI_AUTO_LENGTH, EnableRebirth, NULL, &er);
  napi_set_named_property(env, exports, "enableRebirth", er);
  napi_create_function(env, "lastFork", NAPI_AUTO_LENGTH, LastFork, NULL, &lf);
  napi_set_named_property(env, exports, "lastFork", lf);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
