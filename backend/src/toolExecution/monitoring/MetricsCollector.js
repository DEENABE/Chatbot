/**
 * @module toolExecution/monitoring/MetricsCollector
 * @description Lightweight, zero-overhead performance metrics collector for
 * JSON-RPC dispatch latency, per-tool execution durations, concurrency, and error rates.
 */

export class MetricsCollector {
  constructor() {
    this.reset();
  }

  reset() {
    this.totalRequests = 0;
    this.totalBatchRequests = 0;
    this.totalNotifications = 0;
    this.totalSuccess = 0;
    this.totalErrors = 0;
    this.totalTimeouts = 0;
    this.totalPermissionDenied = 0;
    this.totalConfirmationRequired = 0;
    this.activeExecutions = 0;
    this.peakConcurrency = 0;
    /** @type {Map<string, {calls: number, successes: number, failures: number, totalMs: number, minMs: number, maxMs: number, recentMs: number[]}>} */
    this.toolStats = new Map();
  }

  onExecutionStart() {
    this.totalRequests++;
    this.activeExecutions++;
    if (this.activeExecutions > this.peakConcurrency) {
      this.peakConcurrency = this.activeExecutions;
    }
  }

  onExecutionEnd(toolName, durationMs, { success = true, errorCode = null } = {}) {
    this.activeExecutions = Math.max(0, this.activeExecutions - 1);
    if (success) {
      this.totalSuccess++;
    } else {
      this.totalErrors++;
      if (errorCode === 'EXECUTION_TIMEOUT') this.totalTimeouts++;
      if (errorCode === 'PERMISSION_DENIED' || errorCode === 'PERMISSION_ESCALATION_DENIED') {
        this.totalPermissionDenied++;
      }
      if (errorCode === 'CONFIRMATION_REQUIRED') {
        this.totalConfirmationRequired++;
      }
    }

    if (toolName) {
      let stat = this.toolStats.get(toolName);
      if (!stat) {
        stat = {
          calls: 0,
          successes: 0,
          failures: 0,
          totalMs: 0,
          minMs: Infinity,
          maxMs: 0,
          recentMs: [],
        };
        this.toolStats.set(toolName, stat);
      }
      stat.calls++;
      if (success) stat.successes++;
      else stat.failures++;
      stat.totalMs += durationMs;
      if (durationMs < stat.minMs) stat.minMs = durationMs;
      if (durationMs > stat.maxMs) stat.maxMs = durationMs;
      stat.recentMs.push(durationMs);
      if (stat.recentMs.length > 100) stat.recentMs.shift();
    }
  }

  snapshot() {
    const tools = {};
    for (const [name, stat] of this.toolStats.entries()) {
      const sorted = [...stat.recentMs].sort((a, b) => a - b);
      const p95 =
        sorted.length > 0 ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
      tools[name] = {
        calls: stat.calls,
        successes: stat.successes,
        failures: stat.failures,
        avgMs: stat.calls > 0 ? Number((stat.totalMs / stat.calls).toFixed(3)) : 0,
        minMs: stat.minMs === Infinity ? 0 : Number(stat.minMs.toFixed(3)),
        maxMs: Number(stat.maxMs.toFixed(3)),
        p95Ms: Number(p95.toFixed(3)),
      };
    }

    return {
      totalRequests: this.totalRequests,
      totalBatchRequests: this.totalBatchRequests,
      totalNotifications: this.totalNotifications,
      totalSuccess: this.totalSuccess,
      totalErrors: this.totalErrors,
      totalTimeouts: this.totalTimeouts,
      totalPermissionDenied: this.totalPermissionDenied,
      totalConfirmationRequired: this.totalConfirmationRequired,
      activeExecutions: this.activeExecutions,
      peakConcurrency: this.peakConcurrency,
      tools,
    };
  }
}
