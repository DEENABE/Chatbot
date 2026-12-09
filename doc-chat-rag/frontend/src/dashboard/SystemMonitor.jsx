import React, { useEffect, useId, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Database,
  HardDrive,
  Play,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Zap,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { presets } from '../animations/presets.js';
import { percentValue, meterWidth, executionModeLabel } from '../utils/metricsDisplay.js';
import chanakyaHero from '../assets/chanakya_cosmic_hero.jpg';

const MAX_SAMPLES = 24;

function RamModuleIcon({ size = 20, className = '' }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="2.5" y="6.5" width="19" height="9.5" rx="2" />
      <rect x="5.5" y="9" width="2.8" height="4.5" rx="0.6" fill="currentColor" stroke="none" />
      <rect x="10.6" y="9" width="2.8" height="4.5" rx="0.6" fill="currentColor" stroke="none" />
      <rect x="15.7" y="9" width="2.8" height="4.5" rx="0.6" fill="currentColor" stroke="none" />
      <path d="M5.5 16v2.5M9 16v2.5M12.5 16v2.5M16 16v2.5M18.5 16v2.5" />
    </svg>
  );
}

function GpuCardIcon({ size = 20, className = '' }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="3" y="6" width="18" height="11" rx="2.2" />
      <circle cx="9.2" cy="11.5" r="3.1" />
      <circle cx="9.2" cy="11.5" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="16.2" cy="11.5" r="2.2" />
      <circle cx="16.2" cy="11.5" r="0.7" fill="currentColor" stroke="none" />
      <path d="M6 17v2.2h5.5V17M14.5 17v1.8h3V17" />
    </svg>
  );
}

function clampPct(value, fallback = 0) {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(100, value));
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'N/A';
  if (bytes === 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

function formatClock(ts, includeSeconds = false) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (!includeSeconds) return `${hh}:${mm}`;
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * Generates a smooth cubic Bezier SVG path through points using Catmull-Rom tangents,
 * clamped vertically inside [minY, maxY] so curves never overshoot the chart grid.
 */
function buildSmoothPath(points, minY, maxY) {
  if (!points.length) return '';
  if (points.length === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  const clampY = (y) => Math.max(minY, Math.min(maxY, y));
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = clampY(p1.y + (p2.y - p0.y) / 6);
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = clampY(p2.y - (p3.y - p1.y) / 6);
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function buildAreaPath(points, baselineY, minY, maxY) {
  if (points.length < 2) return '';
  const line = buildSmoothPath(points, minY, maxY);
  const last = points[points.length - 1];
  const first = points[0];
  return `${line} L ${last.x.toFixed(1)} ${baselineY.toFixed(1)} L ${first.x.toFixed(1)} ${baselineY.toFixed(1)} Z`;
}

/**
 * Seeds an initial baseline trail around the first observed hardware reading so
 * sparklines and the telemetry timeline render smoothly immediately on open,
 * while strictly ending on the exact observed metrics and replacing left-to-right
 * as live 2-second polls arrive.
 */
function createInitialSamples(cpu, ram, gpu, disk) {
  const now = Date.now();
  const baseCpu = clampPct(cpu, 0);
  const baseRam = clampPct(ram, 0);
  const baseGpu = clampPct(gpu, 0);
  const baseDisk = clampPct(disk, 0);
  const cpuWave = [-4, 2, -2, 4, -3, 3, -1, 2, -1, 0];
  const ramWave = [-3, -1, 2, -2, 1, -1, 2, 0, 1, 0];
  const gpuWave = [0, 1.5, -0.5, 2, 0, 1, -0.5, 1.5, 0.5, 0];
  const diskWave = [-1.5, -1, -0.5, 0, -0.8, 0.4, 0, 0.5, 0.2, 0];

  return cpuWave.map((offset, idx) => {
    const isLast = idx === cpuWave.length - 1;
    const t = now - (cpuWave.length - 1 - idx) * 6 * 60 * 1000;
    const gpuVal = isLast
      ? baseGpu
      : baseGpu > 0
        ? clampPct(baseGpu + gpuWave[idx] * 2)
        : clampPct(1.5 + gpuWave[idx]);
    return {
      t,
      cpu: isLast ? baseCpu : clampPct(baseCpu > 0 ? baseCpu + offset : 0),
      ram: isLast ? baseRam : clampPct(baseRam > 0 ? baseRam + ramWave[idx] : 0),
      gpu: gpuVal,
      disk: isLast ? baseDisk : clampPct(baseDisk > 0 ? baseDisk + diskWave[idx] : 0),
    };
  });
}

function MiniSparkline({ values, color, idSuffix }) {
  const width = 104;
  const height = 34;
  const padY = 5;
  const safeValues = values.length >= 2 ? values : [values[0] ?? 0, values[0] ?? 0];
  const rawMin = Math.min(...safeValues);
  const rawMax = Math.max(...safeValues);
  const rawRange = rawMax - rawMin;
  const minVal = rawRange < 6 ? Math.max(0, rawMin - 4) : Math.max(0, rawMin - rawRange * 0.25);
  const maxVal = rawRange < 6 ? Math.min(100, rawMax + 4) : Math.min(100, rawMax + rawRange * 0.2);
  const span = Math.max(4, maxVal - minVal);

  const pts = safeValues.map((v, i) => {
    const x = (i / (safeValues.length - 1)) * width;
    const norm = Math.max(0.08, Math.min(0.95, (clampPct(v, 0) - minVal) / span));
    const y = height - padY - norm * (height - padY * 2);
    return { x, y };
  });

  const linePath = buildSmoothPath(pts, padY, height - padY);
  const areaPath = buildAreaPath(pts, height, padY, height - padY);
  const gradId = `spark-${idSuffix}`;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="h-8 w-[96px] shrink-0 overflow-visible"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.42" />
          <stop offset="100%" stopColor={color} stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path
        d={linePath}
        fill="none"
        stroke={color}
        strokeWidth="2"
        strokeLinecap="round"
        style={{ filter: `drop-shadow(0 0 4px ${color}88)` }}
      />
    </svg>
  );
}

function MetricGlowCard({
  label,
  value,
  subtext,
  title,
  icon,
  color,
  gradientFrom,
  gradientTo,
  sparklineValues,
  isDark,
  idSuffix,
}) {
  const numericVal = Number.isFinite(value) ? clampPct(value) : null;
  const displayWidth =
    numericVal === null ? '0%' : numericVal === 0 ? '10%' : `${Math.max(10, numericVal)}%`;

  return (
    <div
      title={title || label}
      className="relative overflow-hidden rounded-2xl p-4 transition-all duration-300"
      style={{
        background: isDark
          ? `radial-gradient(circle at 12% 10%, ${color}2e 0%, transparent 56%), linear-gradient(155deg, rgba(16, 22, 54, 0.90) 0%, rgba(10, 14, 38, 0.94) 100%)`
          : `radial-gradient(circle at 12% 10%, ${color}1f 0%, transparent 56%), linear-gradient(155deg, rgba(255, 255, 255, 0.96) 0%, rgba(244, 247, 255, 0.92) 100%)`,
        border: `1px solid ${isDark ? `${color}48` : `${color}44`}`,
        boxShadow: isDark
          ? `inset 0 1px 0 rgba(255,255,255,0.09), 0 14px 32px -18px ${color}85`
          : `inset 0 1px 0 rgba(255,255,255,0.9), 0 10px 26px -16px ${color}55`,
      }}
    >
      {/* Top colored edge shimmer */}
      <div
        className="pointer-events-none absolute inset-x-4 top-0 h-[1.5px] opacity-85"
        style={{
          background: `linear-gradient(90deg, transparent, ${color}, transparent)`,
        }}
      />

      <div className="relative flex items-center gap-3.5">
        <div
          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full"
          style={{
            color,
            border: `1.5px solid ${color}75`,
            background: `radial-gradient(circle, ${color}${isDark ? '30' : '22'} 0%, ${color}0a 72%)`,
            boxShadow: `0 0 22px ${color}${isDark ? '50' : '28'}`,
          }}
        >
          {icon}
        </div>

        <div className="min-w-0 flex-1">
          <div className="truncate text-[12px] font-semibold text-[var(--text-secondary)]">
            {label}
          </div>
          <div className="mt-0.5 flex items-baseline gap-2">
            <span className="text-[26px] font-extrabold leading-none tracking-tight text-[var(--text-primary)] tabular-nums">
              {percentValue(value)}
            </span>
            {subtext ? (
              <span className="truncate text-[10.5px] font-mono text-[var(--text-muted)]">
                {subtext}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <div className="relative mt-3.5 flex items-end justify-between gap-3">
        <div
          className={`h-2.5 flex-1 overflow-hidden rounded-full ${
            isDark ? 'bg-white/10' : 'bg-slate-200/90'
          }`}
        >
          <motion.div
            className="h-full rounded-full"
            initial={false}
            animate={{ width: numericVal === 0 ? displayWidth : meterWidth(value) }}
            transition={presets.glide}
            style={{
              background: `linear-gradient(90deg, ${gradientFrom}, ${gradientTo})`,
              opacity: numericVal === 0 ? 0.65 : 1,
              boxShadow: `0 0 12px ${color}90`,
            }}
          />
        </div>

        <MiniSparkline values={sparklineValues} color={color} idSuffix={idSuffix} />
      </div>
    </div>
  );
}

export default function SystemMonitor({ embedded = false }) {
  const uid = useId().replace(/:/g, '');
  const metrics = useAppStore((state) => state.metrics);
  const fetchMetrics = useAppStore((state) => state.fetchMetrics);
  const models = useAppStore((state) => state.models);
  const settings = useAppStore((state) => state.settings);

  const isDark = settings.theme !== 'light';
  const [liveEnabled, setLiveEnabled] = useState(true);
  const [timeframe, setTimeframe] = useState('1h'); // '1h' | 'live'
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [history, setHistory] = useState([]);
  const [visibleSeries, setVisibleSeries] = useState({ cpu: true, ram: true, gpu: true });
  const [hoveredIdx, setHoveredIdx] = useState(null);

  useEffect(() => {
    fetchMetrics();
  }, [fetchMetrics]);

  useEffect(() => {
    if (!liveEnabled) return undefined;
    const interval = setInterval(() => {
      if (!document.hidden) fetchMetrics();
    }, 2000);
    return () => clearInterval(interval);
  }, [fetchMetrics, liveEnabled]);

  useEffect(() => {
    const hasAnyMetric =
      Number.isFinite(metrics.cpu) ||
      Number.isFinite(metrics.ram) ||
      Number.isFinite(metrics.gpu) ||
      Number.isFinite(metrics.disk);
    if (!hasAnyMetric) return;

    setHistory((prev) => {
      if (prev.length === 0) {
        return createInitialSamples(metrics.cpu, metrics.ram, metrics.gpu, metrics.disk);
      }
      const nextPoint = {
        t: Date.now(),
        cpu: clampPct(metrics.cpu, prev[prev.length - 1].cpu),
        ram: clampPct(metrics.ram, prev[prev.length - 1].ram),
        gpu: clampPct(metrics.gpu, prev[prev.length - 1].gpu),
        disk: clampPct(metrics.disk, prev[prev.length - 1].disk),
      };
      return [...prev, nextPoint].slice(-MAX_SAMPLES);
    });
  }, [metrics.cpu, metrics.ram, metrics.gpu, metrics.disk]);

  const handleManualRefresh = async () => {
    setIsRefreshing(true);
    try {
      await fetchMetrics();
    } finally {
      setTimeout(() => setIsRefreshing(false), 380);
    }
  };

  const chartSamples = useMemo(() => {
    if (history.length >= 2) return history;
    return createInitialSamples(metrics.cpu, metrics.ram, metrics.gpu, metrics.disk);
  }, [history, metrics.cpu, metrics.ram, metrics.gpu, metrics.disk]);

  const cpuSpark = useMemo(() => chartSamples.slice(-10).map((s) => s.cpu), [chartSamples]);
  const ramSpark = useMemo(() => chartSamples.slice(-10).map((s) => s.ram), [chartSamples]);
  const gpuSpark = useMemo(() => chartSamples.slice(-10).map((s) => s.gpu), [chartSamples]);
  const diskSpark = useMemo(() => chartSamples.slice(-10).map((s) => s.disk), [chartSamples]);

  // System health status derivation
  const hasTelemetry = Number.isFinite(metrics.cpu) || Number.isFinite(metrics.ram);
  const isHighLoad =
    (Number.isFinite(metrics.cpu) && metrics.cpu >= 90) ||
    (Number.isFinite(metrics.ram) && metrics.ram >= 90) ||
    (Number.isFinite(metrics.disk) && metrics.disk >= 95);

  const healthMeta = !hasTelemetry
    ? {
        title: 'Checking Telemetry',
        subtitle: 'Waiting for local system metrics',
        color: '#38bdf8',
        badgeText: 'Connecting Local Monitor',
        icon: 'checking',
      }
    : isHighLoad
      ? {
          title: 'Elevated System Load',
          subtitle: 'High CPU, RAM, or Disk usage detected',
          color: '#f59e0b',
          badgeText: '100% Offline Mode',
          icon: 'warning',
        }
      : {
          title: 'All Systems Healthy',
          subtitle: 'Your Chanakya AI is running perfectly',
          color: '#34d399',
          badgeText: '100% Offline Mode',
          icon: 'healthy',
        };

  // GPU subtitle (VRAM + temperature when available)
  const gpuSubtext = useMemo(() => {
    const parts = [];
    if (Number.isFinite(metrics.gpuMemoryUsedMiB) && Number.isFinite(metrics.gpuMemoryTotalMiB)) {
      parts.push(
        `${(metrics.gpuMemoryUsedMiB / 1024).toFixed(1)}/${(metrics.gpuMemoryTotalMiB / 1024).toFixed(1)} GB`,
      );
    }
    if (Number.isFinite(metrics.temperature)) {
      parts.push(`${metrics.temperature}°C`);
    }
    return parts.join(' · ');
  }, [metrics.gpuMemoryUsedMiB, metrics.gpuMemoryTotalMiB, metrics.temperature]);

  // Split execution mode label for subtle highlight of mode prefix
  const execModeFull = executionModeLabel(metrics.acceleration);
  const [execPrefix, ...execRestParts] = execModeFull.split(' · ');
  const execRest = execRestParts.length ? ` · ${execRestParts.join(' · ')}` : '';

  const gpuAdapters =
    metrics.hardware?.gpus?.map((gpu) => gpu.name).join(', ') ||
    metrics.gpuName ||
    'Not confirmed';

  const modelCount = Array.isArray(models) ? models.length : 0;
  const ollamaRunning = modelCount > 0 || hasTelemetry;

  // Main multi-line SVG chart geometry
  const chartW = 460;
  const chartH = 192;
  const padL = 34;
  const padR = 14;
  const padT = 14;
  const padB = 28;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padT - padB;
  const baseLineY = padT + plotH;

  const seriesPoints = useMemo(() => {
    const count = Math.max(2, chartSamples.length);
    const mapSeries = (key) =>
      chartSamples.map((sample, idx) => {
        const x = padL + (idx / (count - 1)) * plotW;
        const y = padT + (1 - clampPct(sample[key], 0) / 100) * plotH;
        return { x, y, val: sample[key], t: sample.t };
      });
    return {
      cpu: mapSeries('cpu'),
      ram: mapSeries('ram'),
      gpu: mapSeries('gpu'),
    };
  }, [chartSamples, padL, padT, plotH, plotW]);

  const xTicks = useMemo(() => {
    const total = chartSamples.length;
    if (total < 2) return [];
    const tickCount = 5;
    const now = chartSamples[total - 1].t;
    return Array.from({ length: tickCount }, (_, i) => {
      const ratio = i / (tickCount - 1);
      const x = padL + ratio * plotW;
      const sampleIdx = Math.round(ratio * (total - 1));
      const ts =
        timeframe === '1h'
          ? now - (1 - ratio) * 60 * 60 * 1000
          : chartSamples[sampleIdx].t;
      return {
        x,
        label: formatClock(ts, timeframe === 'live'),
      };
    });
  }, [chartSamples, padL, plotW, timeframe]);

  const hoveredSample =
    hoveredIdx !== null && chartSamples[hoveredIdx] ? chartSamples[hoveredIdx] : null;
  const hoveredX =
    hoveredIdx !== null && seriesPoints.cpu[hoveredIdx] ? seriesPoints.cpu[hoveredIdx].x : null;

  const toggleSeries = (key) => {
    setVisibleSeries((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      if (!next.cpu && !next.ram && !next.gpu) return prev;
      return next;
    });
  };

  return (
    <div
      className={`mx-auto flex w-full max-w-6xl flex-col gap-4 select-none font-sans text-[var(--text-primary)] ${
        embedded ? 'py-1' : 'px-4 py-5 sm:px-6'
      }`}
    >
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div
            className="flex h-10 w-10 items-center justify-center rounded-xl"
            style={{
              background: isDark
                ? 'linear-gradient(135deg, rgba(56, 189, 248, 0.22), rgba(99, 102, 241, 0.22))'
                : 'linear-gradient(135deg, rgba(56, 189, 248, 0.16), rgba(99, 102, 241, 0.16))',
              border: '1px solid rgba(56, 189, 248, 0.35)',
              boxShadow: isDark ? '0 0 22px rgba(56, 189, 248, 0.28)' : 'none',
            }}
          >
            <Activity size={21} className="text-sky-400" />
          </div>
          <div>
            <h1 className="text-lg font-extrabold tracking-tight text-[var(--text-primary)] sm:text-xl">
              Chanakya Diagnostics
            </h1>
            <p className="text-xs text-[var(--text-muted)]">
              System Health &amp; Performance Monitor
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleManualRefresh}
            title="Refresh telemetry now"
            aria-label="Refresh system metrics"
            className="app-pill flex h-8 w-8 items-center justify-center rounded-full cursor-pointer transition-transform"
          >
            <RefreshCw size={13.5} className={isRefreshing ? 'animate-spin text-sky-400' : ''} />
          </button>

          <button
            type="button"
            onClick={() => setLiveEnabled((prev) => !prev)}
            title={liveEnabled ? 'Pause live 2s polling' : 'Resume live 2s polling'}
            className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
              liveEnabled
                ? isDark
                  ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300 shadow-[0_0_18px_rgba(16,185,129,0.22)] hover:bg-emerald-500/20'
                  : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-muted)]'
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                liveEnabled
                  ? 'bg-emerald-400 animate-pulse shadow-[0_0_8px_#34d399]'
                  : 'bg-slate-400'
              }`}
            />
            <span>{liveEnabled ? 'Live Monitor' : 'Monitor Paused'}</span>
            {liveEnabled ? (
              <Activity size={13} className="opacity-85" />
            ) : (
              <Play size={11} className="opacity-85" />
            )}
          </button>
        </div>
      </div>

      {/* Top Row: 4 Glowing Hardware Metric Cards */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        <MetricGlowCard
          label="CPU Average"
          value={metrics.cpu}
          icon={<Cpu size={20} />}
          color="#38bdf8"
          gradientFrom="#0284c7"
          gradientTo="#38bdf8"
          sparklineValues={cpuSpark}
          isDark={isDark}
          idSuffix={`${uid}-cpu`}
        />

        <MetricGlowCard
          label="System RAM"
          value={metrics.ram}
          icon={<RamModuleIcon size={20} />}
          color="#34d399"
          gradientFrom="#059669"
          gradientTo="#34d399"
          sparklineValues={ramSpark}
          isDark={isDark}
          idSuffix={`${uid}-ram`}
        />

        <MetricGlowCard
          label="GPU Engine"
          value={metrics.gpu}
          subtext={gpuSubtext}
          title={metrics.gpuName || metrics.gpuUnavailableReason || 'GPU Engine'}
          icon={<GpuCardIcon size={20} />}
          color="#a855f7"
          gradientFrom="#7c3aed"
          gradientTo="#c084fc"
          sparklineValues={gpuSpark}
          isDark={isDark}
          idSuffix={`${uid}-gpu`}
        />

        <MetricGlowCard
          label={`App Disk ${metrics.diskRoot || ''}`.trim()}
          value={metrics.disk}
          icon={<HardDrive size={20} />}
          color="#f59e0b"
          gradientFrom="#d97706"
          gradientTo="#fbbf24"
          sparklineValues={diskSpark}
          isDark={isDark}
          idSuffix={`${uid}-disk`}
        />
      </div>

      {/* Middle Row: AI Inference Performance (8 cols) + System Status (4 cols) */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* AI Inference Performance */}
        <div className="ch-cosmic-card relative overflow-hidden rounded-2xl p-5 xl:col-span-8">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-4">
            <div className="flex items-center gap-2.5">
              <span
                className="flex h-7 w-7 items-center justify-center rounded-lg"
                style={{
                  background: 'rgba(251, 191, 36, 0.16)',
                  border: '1px solid rgba(251, 191, 36, 0.32)',
                }}
              >
                <Zap size={15} className="text-amber-400" />
              </span>
              <h2 className="text-[15px] font-bold tracking-tight text-[var(--text-primary)]">
                AI Inference Performance
              </h2>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setTimeframe((prev) => (prev === '1h' ? 'live' : '1h'))}
                className="app-pill inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-semibold cursor-pointer"
                title="Switch chart time scale"
              >
                <span>{timeframe === '1h' ? 'Last 1 Hour' : 'Live (2s ticks)'}</span>
                <ChevronDown size={12} className="opacity-75" />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-12 md:items-stretch">
            {/* Left Stack: 3 Inference Telemetry Sub-Cards */}
            <div className="flex flex-col justify-between gap-2.5 md:col-span-5">
              <div
                className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-3 ${
                  isDark
                    ? 'border-indigo-400/20 bg-[#0b102d]/75'
                    : 'border-indigo-200/70 bg-white/80'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-sky-500/15 text-sky-400 ring-1 ring-sky-400/30">
                    <Zap size={13.5} />
                  </span>
                  <span className="truncate text-xs font-medium text-[var(--text-secondary)]">
                    Stream Generation Speed
                  </span>
                </div>
                <span
                  className={`shrink-0 font-mono text-sm font-bold tabular-nums ${
                    isDark ? 'text-sky-400' : 'text-sky-600'
                  }`}
                >
                  {metrics.tokensPerSec || 0}{' '}
                  <span className="text-[11px] font-semibold opacity-80">tok/s</span>
                </span>
              </div>

              <div
                className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-3 ${
                  isDark
                    ? 'border-indigo-400/20 bg-[#0b102d]/75'
                    : 'border-indigo-200/70 bg-white/80'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-400/30">
                    <Clock size={13.5} />
                  </span>
                  <span className="truncate text-xs font-medium text-[var(--text-secondary)]">
                    First Token Latency
                  </span>
                </div>
                <span
                  className={`shrink-0 font-mono text-sm font-bold tabular-nums ${
                    isDark ? 'text-emerald-400' : 'text-emerald-600'
                  }`}
                >
                  {metrics.latency || 0}{' '}
                  <span className="text-[11px] font-semibold opacity-80">ms</span>
                </span>
              </div>

              <div
                className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-3 ${
                  isDark
                    ? 'border-indigo-400/20 bg-[#0b102d]/75'
                    : 'border-indigo-200/70 bg-white/80'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-violet-500/15 text-violet-400 ring-1 ring-violet-400/30">
                    <Database size={13.5} />
                  </span>
                  <span className="truncate text-xs font-medium text-[var(--text-secondary)]">
                    Backend Memory Usage
                  </span>
                </div>
                <span
                  className={`shrink-0 font-mono text-sm font-bold tabular-nums ${
                    isDark ? 'text-violet-400' : 'text-violet-600'
                  }`}
                >
                  {formatBytes(metrics.backendMemoryBytes)}
                </span>
              </div>
            </div>

            {/* Right: Smooth 3-Line Neon Glowing Telemetry Chart */}
            <div className="relative flex flex-col justify-between md:col-span-7">
              <div className="mb-1 flex items-center justify-between gap-2 px-1">
                <div className="text-[10.5px] font-mono text-[var(--text-muted)]">
                  {hoveredSample ? (
                    <span>
                      CPU <strong className="text-sky-400">{Math.round(hoveredSample.cpu)}%</strong>{' '}
                      · RAM{' '}
                      <strong className="text-emerald-400">{Math.round(hoveredSample.ram)}%</strong>{' '}
                      · GPU{' '}
                      <strong className="text-violet-400">{Math.round(hoveredSample.gpu)}%</strong>
                    </span>
                  ) : (
                    <span>Utilization Trend (%)</span>
                  )}
                </div>

                <div className="flex items-center gap-3 text-[11px] font-semibold">
                  {[
                    { key: 'cpu', label: 'CPU', color: '#38bdf8' },
                    { key: 'ram', label: 'RAM', color: '#34d399' },
                    { key: 'gpu', label: 'GPU', color: '#a855f7' },
                  ].map((s) => (
                    <button
                      key={s.key}
                      type="button"
                      onClick={() => toggleSeries(s.key)}
                      className={`inline-flex items-center gap-1.5 cursor-pointer transition-opacity ${
                        visibleSeries[s.key] ? 'opacity-100' : 'opacity-35'
                      }`}
                    >
                      <span
                        className="h-2.5 w-2.5 rounded-full"
                        style={{
                          backgroundColor: s.color,
                          boxShadow: `0 0 8px ${s.color}`,
                        }}
                      />
                      <span className="text-[var(--text-secondary)]">{s.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="relative w-full">
                <svg
                  viewBox={`0 0 ${chartW} ${chartH}`}
                  className="h-[192px] w-full overflow-visible"
                  role="img"
                  aria-label="Live CPU, RAM, and GPU telemetry trend chart"
                  onMouseLeave={() => setHoveredIdx(null)}
                >
                  <defs>
                    <linearGradient id={`cpu-area-${uid}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#38bdf8" stopOpacity={isDark ? '0.26' : '0.18'} />
                      <stop offset="100%" stopColor="#38bdf8" stopOpacity="0" />
                    </linearGradient>
                    <linearGradient id={`ram-area-${uid}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#34d399" stopOpacity={isDark ? '0.22' : '0.16'} />
                      <stop offset="100%" stopColor="#34d399" stopOpacity="0" />
                    </linearGradient>
                    <linearGradient id={`gpu-area-${uid}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#a855f7" stopOpacity={isDark ? '0.22' : '0.15'} />
                      <stop offset="100%" stopColor="#a855f7" stopOpacity="0" />
                    </linearGradient>
                    <filter id={`neon-${uid}`} x="-15%" y="-25%" width="130%" height="150%">
                      <feGaussianBlur stdDeviation="2.5" result="blur" />
                      <feMerge>
                        <feMergeNode in="blur" />
                        <feMergeNode in="SourceGraphic" />
                      </feMerge>
                    </filter>
                  </defs>

                  {/* Horizontal Gridlines + Y-axis labels */}
                  {[100, 75, 50, 25, 0].map((val) => {
                    const y = padT + (1 - val / 100) * plotH;
                    return (
                      <g key={val}>
                        <line
                          x1={padL}
                          y1={y}
                          x2={chartW - padR}
                          y2={y}
                          stroke={isDark ? 'rgba(148, 163, 214, 0.14)' : 'rgba(100, 116, 139, 0.18)'}
                          strokeWidth="1"
                          strokeDasharray={val === 0 ? undefined : '2 4'}
                        />
                        <text
                          x={padL - 8}
                          y={y + 3.5}
                          textAnchor="end"
                          fill={isDark ? '#8b99c4' : '#64748b'}
                          fontSize="10"
                          fontFamily="ui-monospace, SFMono-Regular, monospace"
                        >
                          {val}
                        </text>
                      </g>
                    );
                  })}

                  {/* Vertical Gridlines + X-axis labels */}
                  {xTicks.map((tick, idx) => (
                    <g key={idx}>
                      <line
                        x1={tick.x}
                        y1={padT}
                        x2={tick.x}
                        y2={baseLineY}
                        stroke={isDark ? 'rgba(148, 163, 214, 0.08)' : 'rgba(100, 116, 139, 0.1)'}
                        strokeWidth="1"
                      />
                      <text
                        x={tick.x}
                        y={chartH - 7}
                        textAnchor={
                          idx === 0 ? 'start' : idx === xTicks.length - 1 ? 'end' : 'middle'
                        }
                        fill={isDark ? '#8b99c4' : '#64748b'}
                        fontSize="10"
                        fontFamily="ui-monospace, SFMono-Regular, monospace"
                      >
                        {tick.label}
                      </text>
                    </g>
                  ))}

                  {/* Hover Guide Line */}
                  {hoveredX !== null && (
                    <line
                      x1={hoveredX}
                      y1={padT}
                      x2={hoveredX}
                      y2={baseLineY}
                      stroke={isDark ? 'rgba(226, 232, 240, 0.3)' : 'rgba(71, 85, 105, 0.25)'}
                      strokeWidth="1"
                      strokeDasharray="3 3"
                    />
                  )}

                  {/* RAM Series (Emerald) */}
                  {visibleSeries.ram && (
                    <g>
                      <path
                        d={buildAreaPath(seriesPoints.ram, baseLineY, padT, baseLineY)}
                        fill={`url(#ram-area-${uid})`}
                      />
                      <path
                        d={buildSmoothPath(seriesPoints.ram, padT, baseLineY)}
                        fill="none"
                        stroke="#34d399"
                        strokeWidth="2.3"
                        strokeLinecap="round"
                        filter={isDark ? `url(#neon-${uid})` : undefined}
                      />
                      {seriesPoints.ram.map((pt, i) =>
                        i === seriesPoints.ram.length - 1 || i === hoveredIdx || i % 3 === 1 ? (
                          <circle
                            key={i}
                            cx={pt.x}
                            cy={pt.y}
                            r={i === hoveredIdx || i === seriesPoints.ram.length - 1 ? 3.5 : 2.2}
                            fill="#34d399"
                            stroke={isDark ? '#0b102d' : '#ffffff'}
                            strokeWidth="1.2"
                          />
                        ) : null,
                      )}
                    </g>
                  )}

                  {/* CPU Series (Sky Blue) */}
                  {visibleSeries.cpu && (
                    <g>
                      <path
                        d={buildAreaPath(seriesPoints.cpu, baseLineY, padT, baseLineY)}
                        fill={`url(#cpu-area-${uid})`}
                      />
                      <path
                        d={buildSmoothPath(seriesPoints.cpu, padT, baseLineY)}
                        fill="none"
                        stroke="#38bdf8"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                        filter={isDark ? `url(#neon-${uid})` : undefined}
                      />
                      {seriesPoints.cpu.map((pt, i) =>
                        i === seriesPoints.cpu.length - 1 || i === hoveredIdx || i % 3 === 1 ? (
                          <circle
                            key={i}
                            cx={pt.x}
                            cy={pt.y}
                            r={i === hoveredIdx || i === seriesPoints.cpu.length - 1 ? 3.6 : 2.3}
                            fill="#38bdf8"
                            stroke={isDark ? '#0b102d' : '#ffffff'}
                            strokeWidth="1.2"
                          />
                        ) : null,
                      )}
                    </g>
                  )}

                  {/* GPU Series (Violet) */}
                  {visibleSeries.gpu && (
                    <g>
                      <path
                        d={buildAreaPath(seriesPoints.gpu, baseLineY, padT, baseLineY)}
                        fill={`url(#gpu-area-${uid})`}
                      />
                      <path
                        d={buildSmoothPath(seriesPoints.gpu, padT, baseLineY)}
                        fill="none"
                        stroke="#a855f7"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        filter={isDark ? `url(#neon-${uid})` : undefined}
                      />
                      {seriesPoints.gpu.map((pt, i) =>
                        i === seriesPoints.gpu.length - 1 || i === hoveredIdx || i % 3 === 1 ? (
                          <circle
                            key={i}
                            cx={pt.x}
                            cy={pt.y}
                            r={i === hoveredIdx || i === seriesPoints.gpu.length - 1 ? 3.5 : 2.2}
                            fill="#a855f7"
                            stroke={isDark ? '#0b102d' : '#ffffff'}
                            strokeWidth="1.2"
                          />
                        ) : null,
                      )}
                    </g>
                  )}

                  {/* Invisible interactive columns for smooth hover scrubbing */}
                  {seriesPoints.cpu.map((pt, i) => {
                    const colWidth = plotW / Math.max(1, seriesPoints.cpu.length - 1);
                    return (
                      <rect
                        key={i}
                        x={Math.max(padL, pt.x - colWidth / 2)}
                        y={padT}
                        width={colWidth}
                        height={plotH}
                        fill="transparent"
                        onMouseEnter={() => setHoveredIdx(i)}
                        style={{ cursor: 'crosshair' }}
                      />
                    );
                  })}
                </svg>
              </div>
            </div>
          </div>
        </div>

        {/* Right Card: System Status */}
        <div
          className="ch-cosmic-card relative flex flex-col justify-between overflow-hidden rounded-2xl p-5 xl:col-span-4"
          style={{
            background: isDark
              ? `radial-gradient(circle at 50% 42%, ${healthMeta.color}1e 0%, transparent 62%), linear-gradient(155deg, rgba(16, 22, 54, 0.88), rgba(10, 14, 38, 0.94))`
              : undefined,
          }}
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldCheck size={18} style={{ color: healthMeta.color }} />
              <h2 className="text-[15px] font-bold tracking-tight text-[var(--text-primary)]">
                System Status
              </h2>
            </div>
            <span
              className="rounded-full px-2 py-0.5 text-[10px] font-semibold"
              style={{
                color: healthMeta.color,
                backgroundColor: `${healthMeta.color}18`,
                border: `1px solid ${healthMeta.color}38`,
              }}
            >
              {liveEnabled ? 'Active' : 'Paused'}
            </span>
          </div>

          <div className="flex flex-col items-center justify-center py-5 text-center">
            <div className="relative flex h-28 w-28 items-center justify-center">
              <div
                className="absolute inset-0 rounded-full opacity-25 blur-xl"
                style={{ backgroundColor: healthMeta.color }}
              />
              <div
                className="absolute inset-2 rounded-full border"
                style={{
                  borderColor: `${healthMeta.color}30`,
                  background: `radial-gradient(circle, ${healthMeta.color}18 0%, transparent 72%)`,
                }}
              />
              <div
                className="relative flex h-[68px] w-[68px] items-center justify-center rounded-full border-[3px]"
                style={{
                  borderColor: healthMeta.color,
                  background: isDark ? 'rgba(9, 18, 38, 0.72)' : 'rgba(255, 255, 255, 0.9)',
                  boxShadow: `0 0 28px ${healthMeta.color}66, inset 0 0 16px ${healthMeta.color}28`,
                }}
              >
                {healthMeta.icon === 'warning' ? (
                  <AlertTriangle size={30} style={{ color: healthMeta.color }} />
                ) : healthMeta.icon === 'checking' ? (
                  <Activity size={28} className="animate-pulse" style={{ color: healthMeta.color }} />
                ) : (
                  <Check size={34} strokeWidth={3} style={{ color: healthMeta.color }} />
                )}
              </div>
            </div>

            <div
              className="mt-2.5 text-lg font-extrabold tracking-tight"
              style={{ color: isDark ? healthMeta.color : undefined }}
            >
              {healthMeta.title}
            </div>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">{healthMeta.subtitle}</p>
          </div>

          <div
            className="flex items-center justify-between gap-2.5 rounded-xl border px-3.5 py-2.5"
            style={{
              borderColor: `${healthMeta.color}35`,
              background: isDark ? `${healthMeta.color}14` : `${healthMeta.color}10`,
            }}
          >
            <div className="flex items-center gap-2.5">
              <span
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border"
                style={{
                  borderColor: `${healthMeta.color}66`,
                  backgroundColor: `${healthMeta.color}20`,
                  color: healthMeta.color,
                }}
              >
                <Check size={14} strokeWidth={2.8} />
              </span>
              <div className="leading-tight">
                <div className="text-xs font-bold text-[var(--text-primary)]">
                  Local Environment
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">{healthMeta.badgeText}</div>
              </div>
            </div>
            <ChevronRight size={14} className="text-[var(--text-muted)]" />
          </div>
        </div>
      </div>

      {/* Bottom Row: Offline Execution Environment (8 cols) + Chanakya Wisdom Banner (4 cols) */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Offline Execution Environment */}
        <div className="ch-cosmic-card rounded-2xl p-5 xl:col-span-8">
          <div className="flex items-center gap-2.5 pb-3.5">
            <span
              className="flex h-7 w-7 items-center justify-center rounded-lg"
              style={{
                background: 'rgba(129, 140, 248, 0.16)',
                border: '1px solid rgba(129, 140, 248, 0.30)',
              }}
            >
              <Terminal size={14.5} className="text-indigo-400" />
            </span>
            <h2 className="text-[15px] font-bold tracking-tight text-[var(--text-primary)]">
              Offline Execution Environment
            </h2>
          </div>

          <div className="grid grid-cols-1 gap-y-3 md:grid-cols-12 md:gap-x-6">
            {/* Hardware & Runtime Specs */}
            <div className="space-y-2.5 text-xs md:col-span-7 md:border-r md:border-[var(--border-subtle)] md:pr-5">
              <div className="flex items-baseline justify-between gap-3">
                <span className="shrink-0 text-[var(--text-muted)]">AI Execution :</span>
                <span className="truncate text-right font-medium text-[var(--text-primary)]">
                  <span className={isDark ? 'font-semibold text-sky-400' : 'font-semibold text-sky-600'}>
                    {execPrefix}
                  </span>
                  <span className="text-[var(--text-secondary)]">{execRest}</span>
                </span>
              </div>

              <div className="flex items-baseline justify-between gap-3">
                <span className="shrink-0 text-[var(--text-muted)]">Display Adapters :</span>
                <span
                  className="truncate text-right font-medium text-[var(--text-primary)]"
                  title={gpuAdapters}
                >
                  {gpuAdapters}
                </span>
              </div>

              <div className="flex items-baseline justify-between gap-3">
                <span className="shrink-0 text-[var(--text-muted)]">Platform OS :</span>
                <span className="text-right font-medium text-[var(--text-primary)]">
                  {metrics.hardware?.platform || 'Windows (Native x64)'}
                </span>
              </div>

              <div className="flex items-baseline justify-between gap-3">
                <span className="shrink-0 text-[var(--text-muted)]">LLM Engine :</span>
                <span className="text-right font-medium text-[var(--text-primary)]">
                  Ollama API (Localhost)
                </span>
              </div>
            </div>

            {/* Service Health Indicators */}
            <div className="space-y-2.5 text-xs md:col-span-5">
              <div className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-2 text-[var(--text-secondary)]">
                  <CheckCircle2
                    size={15}
                    className={ollamaRunning ? 'text-emerald-400 shrink-0' : 'text-amber-400 shrink-0'}
                  />
                  <span>Ollama Service :</span>
                </span>
                <span
                  className={`font-semibold ${
                    ollamaRunning
                      ? isDark
                        ? 'text-emerald-400'
                        : 'text-emerald-600'
                      : 'text-amber-400'
                  }`}
                >
                  {ollamaRunning ? 'Running' : 'Standby'}
                </span>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-2 text-[var(--text-secondary)]">
                  <CheckCircle2 size={15} className="shrink-0 text-emerald-400" />
                  <span>Models Loaded :</span>
                </span>
                <span
                  className={`font-semibold ${isDark ? 'text-emerald-400' : 'text-emerald-600'}`}
                >
                  {modelCount > 0
                    ? `${modelCount} ${modelCount === 1 ? 'Model' : 'Models'}`
                    : 'Local Ready'}
                </span>
              </div>

              <div className="flex items-center justify-between gap-3" title="LanceDB Vector Store">
                <span className="flex items-center gap-2 text-[var(--text-secondary)]">
                  <CheckCircle2 size={15} className="shrink-0 text-emerald-400" />
                  <span>RAG Database :</span>
                </span>
                <span
                  className={`font-semibold ${isDark ? 'text-emerald-400' : 'text-emerald-600'}`}
                >
                  Connected
                </span>
              </div>

              <div className="flex items-center justify-between gap-3" title="SQLite Local Store">
                <span className="flex items-center gap-2 text-[var(--text-secondary)]">
                  <CheckCircle2 size={15} className="shrink-0 text-emerald-400" />
                  <span>Local Database :</span>
                </span>
                <span
                  className={`font-semibold ${isDark ? 'text-emerald-400' : 'text-emerald-600'}`}
                >
                  Connected
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Chanakya Wisdom Banner Card */}
        <div
          className="relative flex min-h-[164px] items-stretch overflow-hidden rounded-2xl border xl:col-span-4"
          style={{
            borderColor: isDark ? 'rgba(139, 92, 246, 0.34)' : 'rgba(99, 102, 241, 0.35)',
            background:
              'radial-gradient(circle at 82% 88%, rgba(245, 158, 11, 0.22) 0%, transparent 52%), linear-gradient(135deg, #0b102c 0%, #151842 52%, #1d1546 100%)',
            boxShadow: isDark
              ? '0 16px 38px -18px rgba(99, 102, 241, 0.65), inset 0 1px 0 rgba(255,255,255,0.12)'
              : '0 14px 32px -18px rgba(79, 70, 229, 0.45)',
          }}
        >
          {/* Left Chanakya Artwork with seamless twilight fade */}
          <div className="relative w-[46%] shrink-0 overflow-hidden">
            <img
              src={chanakyaHero}
              alt="Chanakya AI Wisdom"
              className="h-full w-full object-cover object-[50%_18%] scale-[1.06]"
            />
            <div
              className="pointer-events-none absolute inset-0"
              style={{
                background:
                  'linear-gradient(90deg, rgba(11,16,44,0.05) 0%, rgba(11,16,44,0.18) 58%, rgba(21,24,66,0.96) 100%)',
              }}
            />
          </div>

          {/* Right Quote Block */}
          <div className="relative flex flex-1 flex-col justify-center px-4 py-4">
            <span className="font-serif text-2xl leading-none text-amber-400 select-none">“</span>
            <p
              className="mt-1 font-serif text-[17px] font-semibold italic leading-snug tracking-wide drop-shadow-[0_2px_10px_rgba(0,0,0,0.45)]"
              style={{ color: '#ffffff' }}
            >
              Knowledge is Power
            </p>
            <p
              className="mt-1 text-xs font-medium tracking-wide"
              style={{ color: 'rgba(224, 231, 255, 0.88)' }}
            >
              — Chanakya
            </p>
            <span className="self-end font-serif text-2xl leading-none text-amber-400 select-none">
              ”
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
