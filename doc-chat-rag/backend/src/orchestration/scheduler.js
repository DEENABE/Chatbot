/**
 * @module orchestration/scheduler
 * @description Resource-aware concurrency manager for model calls inside one orchestrated request.
 *
 * Independent tasks are *offered* concurrently; this scheduler decides what actually runs at once:
 *   - at most `maxParallelModels` distinct models at the same time (MAX_PARALLEL_MODELS),
 *   - at most `perModelParallel` calls per model (OLLAMA_NUM_PARALLEL — Ollama serialises beyond it anyway),
 *   - a second/third model starts only if the sum of the concurrently loaded models' sizes fits the memory budget
 *     (ORCHESTRATOR_MEMORY_BUDGET_GB, or VRAM + usable RAM from the hardware profile) and free RAM stays above
 *     ORCHESTRATOR_MIN_FREE_MEMORY_MB. On a small GPU this degrades to sequential execution automatically.
 *   - identical in-flight calls (same model + prompt + options) share one promise (duplicate prevention),
 *   - queued work is dropped immediately on cancellation.
 * The first model call is always admitted, so a large model can still run on its own.
 */
import os from 'node:os';

export class ResourceScheduler {
  constructor({
    maxParallelModels = 3,
    perModelParallel = 1,
    memoryBudgetBytes = null,
    minFreeMemoryBytes = 1024 ** 3,
    sizeOf = () => 0,
    freeMemory = () => os.freemem(),
    now = () => Date.now(),
    maxLargeConcurrent = null,
    largeModelBytes = null,
  } = {}) {
    // Large models (e.g. two 14B Q5 models ≈ 10.5 GB each) never run side by side on a small GPU: they would spill
    // into system RAM together. ROUTER_MAX_LARGE_CONCURRENT / ROUTER_LARGE_MODEL_GB.
    this.maxLargeConcurrent = Number(maxLargeConcurrent) > 0 ? Number(maxLargeConcurrent) : null;
    this.largeModelBytes = Number(largeModelBytes) > 0 ? Number(largeModelBytes) : null;
    this.maxParallelModels = Math.max(1, maxParallelModels);
    this.perModelParallel = Math.max(1, perModelParallel);
    this.memoryBudgetBytes = memoryBudgetBytes;
    this.minFreeMemoryBytes = minFreeMemoryBytes;
    this.sizeOf = sizeOf;
    this.freeMemory = freeMemory;
    this.now = now;
    this.running = new Map(); // model -> active count
    this.queue = [];
    this.inflight = new Map(); // dedupe key -> promise
    this.metrics = {
      started: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      deduplicated: 0,
      peakParallel: 0,
      peakDistinctModels: 0,
      waitedMs: 0,
      deferredForMemory: 0,
      deferredForLargeModel: 0,
    };
  }

  isLarge(model) {
    return Boolean(this.largeModelBytes) && (Number(this.sizeOf(model)) || 0) >= this.largeModelBytes;
  }

  memoryInUse() {
    let total = 0;
    for (const model of this.running.keys()) total += Number(this.sizeOf(model)) || 0;
    return total;
  }

  canStart(model) {
    const active = this.running.get(model) || 0;
    if (active) return active < this.perModelParallel;
    if (this.running.size === 0) return true; // the first model always runs, however large
    if (this.running.size >= this.maxParallelModels) return false;
    if (this.maxLargeConcurrent && this.isLarge(model)) {
      const largeRunning = [...this.running.keys()].filter((m) => this.isLarge(m)).length;
      if (largeRunning >= this.maxLargeConcurrent) return 'large';
    }
    const size = Number(this.sizeOf(model)) || 0;
    if (this.memoryBudgetBytes && this.memoryInUse() + size > this.memoryBudgetBytes) return 'memory';
    if (this.minFreeMemoryBytes && this.freeMemory() < this.minFreeMemoryBytes) return 'memory';
    return true;
  }

  /** Run `operation` when `model` may start. Resolves/rejects with the operation's result. */
  run(model, operation, { signal, dedupeKey } = {}) {
    if (dedupeKey && this.inflight.has(dedupeKey)) {
      this.metrics.deduplicated++;
      return this.inflight.get(dedupeKey);
    }
    const promise = new Promise((resolve, reject) => {
      if (signal?.aborted) {
        this.metrics.cancelled++;
        reject(signal.reason ?? new Error('cancelled'));
        return;
      }
      const entry = { model, operation, resolve, reject, signal, enqueuedAt: this.now(), deferredForMemory: false };
      entry.onAbort = () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) {
          this.queue.splice(index, 1);
          this.metrics.cancelled++;
          reject(signal.reason ?? new Error('cancelled'));
        }
      };
      signal?.addEventListener('abort', entry.onAbort, { once: true });
      this.queue.push(entry);
      this.#pump();
    });
    if (dedupeKey) {
      this.inflight.set(dedupeKey, promise);
      const clear = () => {
        if (this.inflight.get(dedupeKey) === promise) this.inflight.delete(dedupeKey);
      };
      promise.then(clear, clear);
    }
    return promise;
  }

  #pump() {
    for (let i = 0; i < this.queue.length; ) {
      const entry = this.queue[i];
      const verdict = this.canStart(entry.model);
      if (verdict === true) {
        this.queue.splice(i, 1);
        this.#start(entry);
        continue;
      }
      if (verdict === 'memory' && !entry.deferredForMemory) {
        entry.deferredForMemory = true;
        this.metrics.deferredForMemory++;
      }
      if (verdict === 'large' && !entry.deferredForLarge) {
        entry.deferredForLarge = true;
        this.metrics.deferredForLargeModel++;
      }
      i++;
    }
  }

  #start(entry) {
    entry.signal?.removeEventListener('abort', entry.onAbort);
    this.running.set(entry.model, (this.running.get(entry.model) || 0) + 1);
    this.metrics.started++;
    this.metrics.waitedMs += this.now() - entry.enqueuedAt;
    const parallel = [...this.running.values()].reduce((a, b) => a + b, 0);
    this.metrics.peakParallel = Math.max(this.metrics.peakParallel, parallel);
    this.metrics.peakDistinctModels = Math.max(this.metrics.peakDistinctModels, this.running.size);
    Promise.resolve()
      .then(() => {
        entry.signal?.throwIfAborted?.();
        return entry.operation();
      })
      .then(
        (value) => {
          this.metrics.completed++;
          entry.resolve(value);
        },
        (error) => {
          this.metrics.failed++;
          entry.reject(error);
        },
      )
      .finally(() => {
        const left = (this.running.get(entry.model) || 1) - 1;
        if (left > 0) this.running.set(entry.model, left);
        else this.running.delete(entry.model);
        this.#pump();
      });
  }

  stats() {
    return {
      ...this.metrics,
      active: [...this.running.entries()].map(([model, count]) => ({ model, count })),
      queued: this.queue.length,
      memoryInUseBytes: this.memoryInUse(),
      memoryBudgetBytes: this.memoryBudgetBytes,
      maxParallelModels: this.maxParallelModels,
      perModelParallel: this.perModelParallel,
      maxLargeConcurrent: this.maxLargeConcurrent,
    };
  }
}

/** Memory budget for concurrently loaded models: explicit config, else verified VRAM + usable RAM. */
export function memoryBudgetFromHardware(hardware, explicitBytes = null) {
  if (explicitBytes) return explicitBytes;
  if (!hardware) return null;
  const usable = Number(hardware?.memory?.usableModelBytes) || 0;
  const vram = Math.max(
    0,
    ...(Array.isArray(hardware?.gpus) ? hardware.gpus : [])
      .filter((g) => g.memoryVerified === true)
      .map((g) => (Number(g.vramMiB) || 0) * 1024 * 1024),
  );
  const total = usable + vram;
  return total > 0 ? total : null;
}
