// Mitose fork-safe threads: "quiesce and rebirth" (Linux, glibc).
//
// Loaded into the zygote with LD_PRELOAD, before Node creates V8's platform worker
// threads. It records each "V8Worker" thread's start routine and argument, and
// tracks when every worker is idle, waiting on Node's worker task queue.
//
// At fork time the zygote holds that queue's lock with every worker idle, so no V8
// task is in flight and no worker owns a lock. In the child the forked queue lock is
// released, the queue's condition variable (which still lists the parent's waiters,
// the cause of the deadlock) is re-initialised, and each worker is started again
// with Node's own worker loop. V8 keeps its concurrent compiler and parallel GC in
// both the zygote and every child.
//
// Everything that depends on Node's private layout is checked at runtime against the
// live process; if a check fails, mitose_rb_status() says why and the pool falls back
// to --single-threaded.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/mman.h>

// Node 24 src/node_platform.cc: struct PlatformWorkerData. Fields 1-3 point at locals of
// WorkerThreadsTaskRunner's constructor, long returned; the child re-points them.
typedef struct {
  void *task_queue;            // TaskQueue<TaskQueueEntry>*; its first member is the Mutex
  void *platform_workers_mutex;
  void *platform_workers_ready;
  int *pending_platform_workers;
  int id;
  int debug_log_level;
} worker_data_t;

typedef struct rec {
  void *(*start)(void *);
  void *arg;
  size_t stack;
  int v8worker;
} rec_t;

#define MAXW 128
static rec_t *workers[MAXW];
static atomic_int nworkers;
static __thread rec_t *cur;

static pthread_mutex_t *queue_mutex; // TaskQueue::lock_
static pthread_cond_t *queue_cond;   // TaskQueue::tasks_available_
static atomic_int idle;              // workers inside pthread_cond_wait(queue_cond)
static atomic_int layout_bad;
static char layout_err[160];

static int (*real_create)(pthread_t *, const pthread_attr_t *, void *(*)(void *), void *);
static int (*real_setname)(pthread_t, const char *);
static int (*real_wait)(pthread_cond_t *, pthread_mutex_t *);

static void resolve(void) {
  if (!real_create) real_create = dlsym(RTLD_NEXT, "pthread_create");
  if (!real_setname) real_setname = dlsym(RTLD_NEXT, "pthread_setname_np");
  if (!real_wait) real_wait = dlvsym(RTLD_NEXT, "pthread_cond_wait", "GLIBC_2.3.2");
  if (!real_wait) real_wait = dlsym(RTLD_NEXT, "pthread_cond_wait");
}

static void *trampoline(void *p) {
  rec_t *r = p;
  cur = r;
  return r->start(r->arg);
}

int pthread_create(pthread_t *t, const pthread_attr_t *a, void *(*s)(void *), void *arg) {
  resolve();
  rec_t *r = calloc(1, sizeof *r);
  if (!r) return real_create(t, a, s, arg);
  r->start = s;
  r->arg = arg;
  if (a) pthread_attr_getstacksize(a, &r->stack);
  int e = real_create(t, a, trampoline, r);
  if (e) free(r);
  return e;
}

int pthread_setname_np(pthread_t th, const char *name) {
  resolve();
  if (cur && !cur->v8worker && pthread_equal(th, pthread_self()) && strcmp(name, "V8Worker") == 0) {
    cur->v8worker = 1;
    int i = atomic_fetch_add(&nworkers, 1);
    if (i < MAXW) workers[i] = cur;
    else atomic_store(&layout_bad, 1);
  }
  return real_setname(th, name);
}

// The queue wait is identified structurally: the mutex is the worker's own task queue
// (worker_data->task_queue) and the condition variable sits right after it.
static int is_queue_wait(rec_t *r, pthread_cond_t *c, pthread_mutex_t *m) {
  worker_data_t *wd = r->arg;
  if ((void *)m != wd->task_queue) return 0;
  if ((char *)c != (char *)m + sizeof(pthread_mutex_t)) {
    if (!atomic_exchange(&layout_bad, 1))
      snprintf(layout_err, sizeof layout_err, "queue condvar not at mutex+%zu", sizeof(pthread_mutex_t));
    return 0;
  }
  if (!queue_cond) { queue_mutex = m; queue_cond = c; }
  else if (queue_cond != c) {
    if (!atomic_exchange(&layout_bad, 1)) snprintf(layout_err, sizeof layout_err, "workers wait on different queues");
    return 0;
  }
  return 1;
}

int pthread_cond_wait(pthread_cond_t *c, pthread_mutex_t *m) {
  resolve();
  rec_t *r = cur;
  if (r && r->v8worker && is_queue_wait(r, c, m)) {
    atomic_fetch_add(&idle, 1);
    int e = real_wait(c, m);
    atomic_fetch_sub(&idle, 1);
    return e;
  }
  return real_wait(c, m);
}

// ---- API used by the fork addon (looked up with dlsym) ----

// 1 when rebirth can be used; otherwise 0 and a reason.
int mitose_rb_status(char *buf, int len, int *nw) {
  int n = atomic_load(&nworkers);
  *nw = n;
  const char *why = NULL;
  if (atomic_load(&layout_bad)) why = layout_err[0] ? layout_err : "layout check failed";
  else if (n == 0) why = "no V8Worker threads seen (preload loaded too late?)";
  else if (!queue_cond) why = "workers never waited on the task queue";
  else {
    for (int i = 0; i < n && i < MAXW; i++) {
      worker_data_t *wd = workers[i]->arg;
      if (wd->task_queue != (void *)queue_mutex || wd->id < 0 || wd->id >= n) { why = "worker data does not match the queue"; break; }
    }
  }
  if (why) { snprintf(buf, len, "%s", why); return 0; }
  snprintf(buf, len, "ok");
  return 1;
}

static void sleep_us(long us) {
  struct timespec ts = { 0, us * 1000 };
  nanosleep(&ts, NULL);
}

// Returns with the queue lock held and every worker idle, or -1 after timeout_ms.
// The caller must call mitose_rb_parent() or mitose_rb_child() after fork().
int mitose_rb_prefork(int timeout_ms, long *waited_us) {
  int n = atomic_load(&nworkers);
  long spent = 0;
  for (;;) {
    pthread_mutex_lock(queue_mutex);
    // A worker woken but not yet back from pthread_cond_wait needs this lock, so while we
    // hold it it still counts as idle and owns nothing.
    if (atomic_load(&idle) == n) { *waited_us = spent; return 0; }
    pthread_mutex_unlock(queue_mutex);
    if (spent / 1000 >= timeout_ms) { *waited_us = spent; return -1; }
    sleep_us(100);
    spent += 100;
  }
}

void mitose_rb_parent(void) { pthread_mutex_unlock(queue_mutex); }

static pthread_mutex_t fresh_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t fresh_cond = PTHREAD_COND_INITIALIZER;
static int fresh_pending;

// In the child: only this thread exists. Release the copied queue lock (we own it),
// re-initialise the queue's condition variable (it still counts the parent's waiters),
// then start every worker again on Node's own worker loop.
int mitose_rb_child(void) {
  resolve();
  pthread_mutex_unlock(queue_mutex);
  pthread_cond_init(queue_cond, NULL);
  int n = atomic_load(&nworkers);
  atomic_store(&idle, 0);
  pthread_mutex_init(&fresh_mutex, NULL);
  pthread_cond_init(&fresh_cond, NULL);
  fresh_pending = n;
  int started = 0;
  rec_t *old[MAXW];
  memcpy(old, workers, sizeof(rec_t *) * (n < MAXW ? n : MAXW));
  atomic_store(&nworkers, 0);
  for (int i = 0; i < n && i < MAXW; i++) {
    worker_data_t *wd = old[i]->arg;
    wd->platform_workers_mutex = &fresh_mutex;
    wd->platform_workers_ready = &fresh_cond;
    wd->pending_platform_workers = &fresh_pending;
    rec_t *r = calloc(1, sizeof *r);
    r->start = old[i]->start;
    r->arg = wd;
    r->stack = old[i]->stack;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    if (r->stack) pthread_attr_setstacksize(&attr, r->stack);
    pthread_t t;
    // The new thread names itself "V8Worker" and re-registers through pthread_setname_np.
    if (real_create(&t, &attr, trampoline, r) == 0) { started++; pthread_detach(t); }
    pthread_attr_destroy(&attr);
  }
  return started;
}


// ---- Copy-on-fork for everything -------------------------------------------------------
// V8 marks some heap reservations MADV_DONTFORK. A zygote needs every page in its children,
// so the advice is dropped where it is given, instead of undoing it before each fork (which
// meant reading /proc/self/smaps, whose cost grows with the heap).
static atomic_long dontfork_dropped;
int madvise(void *addr, size_t len, int advice) {
  static int (*real_madvise)(void *, size_t, int);
  if (!real_madvise) real_madvise = dlsym(RTLD_NEXT, "madvise");
  if (advice == MADV_DONTFORK) { atomic_fetch_add(&dontfork_dropped, 1); return 0; }
  return real_madvise(addr, len, advice);
}
long mitose_rb_dontfork_dropped(void) { return atomic_load(&dontfork_dropped); }
