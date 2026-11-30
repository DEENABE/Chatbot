import React, { useState } from 'react';

// Inline SVG chart for a chat answer (data from a ```chart block, see chatCharts.js).
// Colours follow the dark chat theme; text uses currentColor so it stays readable.

const PALETTE = [
  '#60a5fa',
  '#f59e0b',
  '#34d399',
  '#f472b6',
  '#a78bfa',
  '#f87171',
  '#22d3ee',
  '#a3e635',
  '#fb923c',
  '#e879f9',
];
const W = 640;
const H = 300;
const PAD = { left: 56, right: 16, top: 16, bottom: 56 };

const fmt = (n) => {
  if (n === null || n === undefined) return '';
  const a = Math.abs(n);
  if (a >= 1e9) return `${Math.round(n / 1e8) / 10}B`;
  if (a >= 1e6) return `${Math.round(n / 1e5) / 10}M`;
  if (a >= 1e4) return `${Math.round(n / 100) / 10}K`;
  return String(Math.round(n * 100) / 100);
};

/** Rounded axis bounds and ticks. */
function scale(values) {
  const nums = values.filter((v) => v !== null);
  let lo = Math.min(0, ...nums);
  let hi = Math.max(0, ...nums);
  if (lo === hi) hi = lo + 1;
  const raw = (hi - lo) / 5;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return { lo, hi, ticks };
}

function Legend({ series }) {
  if (series.length < 2) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-3 text-xs text-stone-300">
      {series.map((s, i) => (
        <span key={s.name} className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-sm" style={{ background: PALETTE[i % PALETTE.length] }} />
          {s.name}
        </span>
      ))}
    </div>
  );
}

function CartesianChart({ chart }) {
  const [hover, setHover] = useState(null);
  const { labels, series, chartType } = chart;
  const { lo, hi, ticks } = scale(series.flatMap((s) => s.values));
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const y = (v) => PAD.top + plotH - ((v - lo) / (hi - lo)) * plotH;
  const slot = plotW / labels.length;
  const isLine = chartType === 'line' || chartType === 'area' || chartType === 'scatter';
  const xCenter = (i) => PAD.left + slot * i + slot / 2;
  const every = Math.max(1, Math.ceil(labels.length / 14));
  const rotate = labels.length > 8 || labels.some((l) => l.length > 8);
  const histogram = chartType === 'histogram';
  const groupW = histogram ? slot : slot * 0.72;
  const barW = groupW / series.length;

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={chart.title || 'chart'}>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} stroke="currentColor" strokeOpacity="0.12" />
          <text x={PAD.left - 6} y={y(t) + 3} fontSize="10" textAnchor="end" fill="currentColor" fillOpacity="0.7">
            {fmt(t)}
          </text>
        </g>
      ))}
      <line x1={PAD.left} x2={W - PAD.right} y1={y(Math.max(lo, 0))} y2={y(Math.max(lo, 0))} stroke="currentColor" strokeOpacity="0.4" />

      {isLine
        ? series.map((s, k) => {
            const color = PALETTE[k % PALETTE.length];
            const pts = s.values
              .map((v, i) => (v === null ? null : [xCenter(i), y(v)]))
              .filter(Boolean);
            const path = pts.map(([px, py], i) => `${i ? 'L' : 'M'}${px},${py}`).join(' ');
            return (
              <g key={s.name}>
                {chartType === 'area' && pts.length > 1 && (
                  <path
                    d={`${path} L${pts[pts.length - 1][0]},${y(Math.max(lo, 0))} L${pts[0][0]},${y(Math.max(lo, 0))} Z`}
                    fill={color}
                    fillOpacity="0.2"
                  />
                )}
                {chartType !== 'scatter' && <path d={path} fill="none" stroke={color} strokeWidth="2" />}
                {pts.map(([px, py], i) => (
                  <circle key={i} cx={px} cy={py} r={chartType === 'scatter' ? 4 : 3} fill={color} />
                ))}
              </g>
            );
          })
        : labels.map((_, i) =>
            series.map((s, k) => {
              const v = s.values[i];
              if (v === null) return null;
              const top = Math.min(y(v), y(Math.max(lo, 0)));
              const height = Math.max(1, Math.abs(y(v) - y(Math.max(lo, 0))));
              const x = PAD.left + slot * i + (slot - groupW) / 2 + k * barW;
              return (
                <rect
                  key={`${i}-${k}`}
                  x={x + (histogram ? 0.5 : 1)}
                  y={top}
                  width={Math.max(1, barW - (histogram ? 1 : 2))}
                  height={height}
                  rx={histogram ? 0 : 2}
                  fill={PALETTE[k % PALETTE.length]}
                  fillOpacity={hover === null || hover === i ? 1 : 0.55}
                />
              );
            }),
          )}

      {labels.map((label, i) =>
        i % every === 0 ? (
          <text
            key={i}
            x={xCenter(i)}
            y={PAD.top + plotH + 14}
            fontSize="10"
            fill="currentColor"
            fillOpacity="0.8"
            textAnchor={rotate ? 'end' : 'middle'}
            transform={rotate ? `rotate(-35 ${xCenter(i)} ${PAD.top + plotH + 14})` : undefined}
          >
            {label.length > 14 ? `${label.slice(0, 13)}…` : label}
          </text>
        ) : null,
      )}

      {/* hover targets + tooltip */}
      {labels.map((_, i) => (
        <rect
          key={`h${i}`}
          x={PAD.left + slot * i}
          y={PAD.top}
          width={slot}
          height={plotH}
          fill="transparent"
          onMouseEnter={() => setHover(i)}
          onMouseLeave={() => setHover(null)}
        >
          <title>
            {`${labels[i]}\n${series.map((s) => `${s.name}: ${s.values[i] ?? '–'}`).join('\n')}`}
          </title>
        </rect>
      ))}
      {chart.yTitle && (
        <text x={12} y={PAD.top + plotH / 2} fontSize="10" fill="currentColor" fillOpacity="0.7" textAnchor="middle" transform={`rotate(-90 12 ${PAD.top + plotH / 2})`}>
          {chart.yTitle}
        </text>
      )}
    </svg>
  );
}

function PieChart({ chart }) {
  const values = chart.series[0].values.map((v) => Math.max(0, v ?? 0));
  const total = values.reduce((a, b) => a + b, 0);
  const cx = 130;
  const cy = 130;
  const r = 110;
  let angle = -Math.PI / 2;
  const slices = values.map((v, i) => {
    const a = total ? (v / total) * Math.PI * 2 : 0;
    const start = angle;
    angle += a;
    return { v, i, start, a };
  });
  return (
    <div className="flex flex-wrap items-center gap-4">
      <svg viewBox="0 0 260 260" className="w-56 max-w-full" role="img" aria-label={chart.title || 'pie chart'}>
        {slices.map(({ v, i, start, a }) => {
          if (!v) return null;
          const color = PALETTE[i % PALETTE.length];
          if (v === total) return <circle key={i} cx={cx} cy={cy} r={r} fill={color} />;
          const x1 = cx + r * Math.cos(start);
          const y1 = cy + r * Math.sin(start);
          const x2 = cx + r * Math.cos(start + a);
          const y2 = cy + r * Math.sin(start + a);
          return (
            <path key={i} d={`M${cx},${cy} L${x1},${y1} A${r},${r} 0 ${a > Math.PI ? 1 : 0} 1 ${x2},${y2} Z`} fill={color} stroke="#1c1917" strokeWidth="1.5">
              <title>{`${chart.labels[i]}: ${v}`}</title>
            </path>
          );
        })}
      </svg>
      <ul className="m-0 list-none space-y-1 p-0 text-xs text-stone-300">
        {chart.labels.map((label, i) => (
          <li key={i} className="flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm" style={{ background: PALETTE[i % PALETTE.length] }} />
            {label} — {total ? Math.round((values[i] / total) * 1000) / 10 : 0}%
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function ChatChart({ chart }) {
  return (
    <figure className="not-prose my-3 rounded-xl border border-stone-700 bg-stone-900/60 p-3 text-stone-200">
      {chart.title && <figcaption className="mb-2 text-sm font-semibold text-stone-100">{chart.title}</figcaption>}
      {chart.chartType === 'pie' ? <PieChart chart={chart} /> : <CartesianChart chart={chart} />}
      {chart.chartType !== 'pie' && <Legend series={chart.series} />}
      {chart.xTitle && chart.chartType !== 'pie' && (
        <div className="mt-1 text-center text-xs text-stone-400">{chart.xTitle}</div>
      )}
    </figure>
  );
}

export function ChartPending() {
  return (
    <div className="not-prose my-3 rounded-xl border border-dashed border-stone-700 p-4 text-sm text-stone-400">
      Drawing chart…
    </div>
  );
}
