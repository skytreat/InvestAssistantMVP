import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import { isOkEnvelope } from '../api/envelope';
import { extractErrorMessage } from '../api/errors';
import AssetLink from '../components/AssetLink';
import { useAssetNames } from '../components/useAssetNames';
import Spinner from '../components/Spinner';
import { useUserStore } from '../store/user';
import { COLORS, RADIUS, SPACING, TYPO } from '../theme/tokens';
import {
  buttonDisabledStyle,
  buttonStyle,
  cardStyle,
  cardTitleStyle,
  errorStyle,
  pageContainerStyle,
  successStyle,
  tableStyle,
  thStyle,
  titleStyle,
} from '../theme/styles';

type SimulationStatus = 'idle' | 'running' | 'success' | 'failed';

interface SimulationProfile {
  id: string;
  strategyId: string;
  strategyVersion: string;
  label: string;
  startDate: string;
  initialCash: number;
  /** profile 配置参数（种子费率等）；已运行后以后端 run.rules 为实际生效口径 */
  params?: Record<string, unknown>;
  benchmarkSymbol: string;
  displayOrder: number;
  enabled: boolean;
  latestRunId: string | null;
  status: SimulationStatus;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastError: string | null;
  lastEndDate: string | null;
}

interface BacktestRun {
  runId: string;
  strategyId: string;
  strategyVersion: string;
  strategyName: string;
  startDate: string;
  endDate: string;
  initialCash: number;
  benchmarkSymbol: string;
  status: string;
  finishedAt: string | null;
  /** 本轮回测实际生效的交易规则（含 commissionRate/minCommission/slippageRate） */
  rules?: Record<string, unknown>;
  /** 本轮策略参数（审计用） */
  params?: Record<string, unknown>;
}

interface SimulationListItem {
  profile: SimulationProfile;
  run: BacktestRun | null;
  metrics: Record<string, unknown>;
}

interface SimulationEquityPoint {
  date: string;
  equity: number;
  drawdownRatio: number;
  exposure: number;
}

/** 基准指数收盘价序列（`GET /simulations/index-series`） */
interface IndexSeriesPoint {
  date: string;
  close: number;
}

/**
 * 净值图「基准指数」下拉选项 —— 与后端 `SIMULATION_BENCHMARK_INDEX_OPTIONS` 白名单一一对应
 * （apps/backend/src/routes/simulation.ts；前端不 import 后端源码，此处照后端口径声明，未知代码后端 400）。
 */
const BENCHMARK_INDEX_OPTIONS: ReadonlyArray<{ symbol: string; label: string }> = [
  { symbol: 'sh000300', label: '沪深300' },
  { symbol: 'sz399006', label: '创业板' },
  { symbol: 'sh000688', label: '科创50' },
];
const BENCHMARK_INDEX_DEFAULT = 'sh000300';

interface SimulationTrade {
  seq: number;
  date: string;
  symbol: string;
  side: string;
  qty: number;
  price: number;
  fee: number;
  slippageCost: number;
  reason: string;
}

interface SimulationRoundTrip {
  seq: number;
  symbol: string;
  openDate: string;
  closeDate: string;
  qty: number;
  pnl: number;
  returnPct: number;
  exitReason: string;
  proceeds: number;
}

interface SimulationSkipped {
  seq: number;
  date: string;
  symbol: string;
  side: string;
  qty: number;
  reason: string;
}

interface SimulationAttribution {
  bucketType: string;
  bucketKey: string;
  contributionPct: number;
  pnl: number;
  tradeCount: number;
}

interface SimulationDetail {
  latestQuoteDate: string | null;
  profile: SimulationProfile;
  run: BacktestRun | null;
  metrics: Record<string, unknown>;
  equity: SimulationEquityPoint[];
  trades: SimulationTrade[];
  roundTrips: SimulationRoundTrip[];
  skipped: SimulationSkipped[];
  attribution: SimulationAttribution[];
}

const STATUS_LABEL: Record<SimulationStatus, string> = {
  idle: '未运行',
  running: '运行中',
  success: '已完成',
  failed: '失败',
};

function statusStyle(status: SimulationStatus): React.CSSProperties {
  const map: Record<SimulationStatus, { bg: string; color: string; border: string }> = {
    idle: { bg: COLORS.bgPillNeutral, color: COLORS.textPillNeutral, border: COLORS.borderPillNeutral },
    running: { bg: COLORS.bgPillWarning, color: COLORS.textPillWarning, border: COLORS.borderPillWarning },
    success: { bg: COLORS.bgPillSuccess, color: COLORS.textPillSuccess, border: COLORS.borderPillSuccess },
    failed: { bg: COLORS.bgPillDanger, color: COLORS.textPillDanger, border: COLORS.borderPillDanger },
  };
  const c = map[status];
  return {
    display: 'inline-block',
    padding: '1px 8px',
    borderRadius: RADIUS.sm,
    fontSize: TYPO.captionSize,
    background: c.bg,
    color: c.color,
    border: `1px solid ${c.border}`,
    whiteSpace: 'nowrap',
  };
}

function num(metrics: Record<string, unknown>, key: string): number | null {
  const value = metrics[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function pct(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(digits)}%`;
}

function money(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}

function ratio(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toFixed(digits);
}

/** 费率展示：0.0001 → 「万1（0.0100%）」 */
function rateLabel(rate: number | null): string {
  if (rate === null) return '—';
  return `万${(rate * 10000).toFixed(2).replace(/\.?0+$/, '')}（${pct(rate, 4)}）`;
}

/** YYYY-MM-DD → UTC 毫秒；手动拆分年月日，避免 Date.parse 对仅日期字符串的隐式时区行为 */
function ymdToUtcMs(date: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  // 校验回滚（如 2023-02-31 会溢出到 3 月）——非法日期按 null 处理
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return ms;
}

function holdingDays(openDate: string, closeDate: string): number | null {
  const open = ymdToUtcMs(openDate);
  const close = ymdToUtcMs(closeDate);
  if (open === null || close === null) return null;
  return Math.round((close - open) / 86_400_000);
}

/** 按 key 分组计数（调仓原因 / 跳过原因分布；降序） */
function countBy<T>(rows: T[], keyOf: (row: T) => string): Array<{ key: string; count: number }> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(keyOf(row), (counts.get(keyOf(row)) ?? 0) + 1);
  return Array.from(counts, ([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count);
}

function parseMonthlyReturns(metrics: Record<string, unknown>): Array<{ month: string; returnPct: number }> {
  const raw = metrics.monthlyReturns;
  if (!Array.isArray(raw)) return [];
  const out: Array<{ month: string; returnPct: number }> = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const row = item as { month?: unknown; returnPct?: unknown };
    if (typeof row.month === 'string' && typeof row.returnPct === 'number') {
      out.push({ month: row.month, returnPct: row.returnPct });
    }
  }
  return out.sort((a, b) => a.month.localeCompare(b.month));
}

/** 净值 + 回撤（极简 SVG，不引图表库；与纸面账户/K 线图的零依赖口径一致）
 *
 * 叠加「基准指数」曲线（2026-12-22 需求）：
 *  - 基准下拉三选（沪深300/创业板/科创50，与后端白名单同口径），曲线数据按需取
 *    `GET /simulations/index-series`（按回测全区间，时间轴 slider 截断窗口不重取）；
 *  - 两曲线同量纲对比：基准收盘换算为 `基准净值 = 策略首日期净值 × close/close(窗口内首个有bar日)`，
 *    窗口内无 bar 的交易日（如指数未上市）断线，不沿用前值（与「无数据」语义一致）；
 *  - hover：逐点透明命中圆（ReturnCurve YieldCurve 先例，jsdom 可测）→ 十字线 + tooltip
 *    显示该交易日 策略净值 / 当日回撤 / 基准净值与累计涨幅。
 */
function PerformanceChart({
  points,
  defaultBenchmark,
}: {
  points: SimulationEquityPoint[];
  defaultBenchmark: string;
}) {
  const [start, setStart] = useState(0);
  const maxStart = Math.max(0, points.length - 2);
  const safeStart = Math.min(start, maxStart);
  const view = points.slice(safeStart);

  const [benchmark, setBenchmark] = useState(() =>
    BENCHMARK_INDEX_OPTIONS.some((o) => o.symbol === defaultBenchmark)
      ? defaultBenchmark
      : BENCHMARK_INDEX_DEFAULT,
  );
  const benchmarkOption =
    BENCHMARK_INDEX_OPTIONS.find((o) => o.symbol === benchmark) ?? BENCHMARK_INDEX_OPTIONS[0];

  /** 基准序列状态：按 symbol 缓存；error/empty 与加载中区分（加载中仍画净值线，基准线暂缺） */
  const [benchState, setBenchState] = useState<{
    symbol: string;
    status: 'loading' | 'ready' | 'error' | 'empty';
    series: IndexSeriesPoint[];
  }>({ symbol: benchmark, status: 'loading', series: [] });
  const benchCacheRef = useRef(
    new Map<string, { status: 'ready' | 'error' | 'empty'; series: IndexSeriesPoint[] }>(),
  );
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  /** 基准序列区间签名：回测首末日期（`points` 引用在 detail 缓存命中时稳定，切换策略时组件 key 重挂载） */
  const rangeKey = points.length > 0 ? `${points[0].date}|${points[points.length - 1].date}` : '';
  useEffect(() => {
    if (points.length < 2) return;
    const cached = benchCacheRef.current.get(benchmark);
    if (cached) {
      setBenchState({ symbol: benchmark, status: cached.status, series: cached.series });
      return;
    }
    let cancelled = false;
    setBenchState({ symbol: benchmark, status: 'loading', series: [] });
    api
      .get('/simulations/index-series', {
        params: { symbol: benchmark, start: points[0].date, end: points[points.length - 1].date },
      })
      .then((res) => {
        if (cancelled) return;
        if (!isOkEnvelope(res.data)) throw new Error(String(res.data?.message ?? '指数序列请求失败'));
        const data = res.data.data as { series: IndexSeriesPoint[] };
        const series = Array.isArray(data.series) ? data.series : [];
        benchCacheRef.current.set(benchmark, {
          status: series.length > 0 ? 'ready' : 'empty',
          series,
        });
        setBenchState({ symbol: benchmark, status: series.length > 0 ? 'ready' : 'empty', series });
      })
      .catch(() => {
        if (cancelled) return;
        // 不写缓存（临时网络错误可随下次切换重试）；图面降级为不画基准线
        setBenchState({ symbol: benchmark, status: 'error', series: [] });
      });
    return () => {
      cancelled = true;
    };
    // points 引用稳定（detail 缓存命中复用同一对象；切换策略时组件 key 变化重挂载），
    // 直接依赖 points 不会重复发请求；rangeKey 保留作 fetch 参数的区间签名
  }, [benchmark, rangeKey, points]);

  // 时间轴窗口变化时 hover 索引可能越界，回到窗口外自动清空
  useEffect(() => {
    if (hoverIndex !== null && hoverIndex >= view.length) setHoverIndex(null);
    // 无依赖数组是刻意的：越界只在 view 收缩时发生（hoverIndex/view.length 是判据本身，
    // 列入依赖会在每次 hover 时多余运行且无法表达「任意变化都检查」的意图）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (points.length < 2 || view.length < 2) {
    return (
      <p style={{ color: COLORS.textMuted, fontSize: TYPO.smallSize }}>
        净值点不足（至少 2 个交易日才能绘制曲线）
      </p>
    );
  }

  const W = 760;
  const H = 230;
  const pad = 10;
  const equityH = 155;
  const ddTop = 178;
  const ddH = 42;
  const values = view.map((p) => p.equity);

  // ── 基准曲线（与净值同量纲）：窗口内首个有 bar 的指数日为 1.0 归一起点 ──
  const benchByDate = new Map(benchState.series.map((b) => [b.date, b.close]));
  const benchView: Array<number | null> = view.map((p) => benchByDate.get(p.date) ?? null);
  const benchBase = benchView.find((v) => v !== null) ?? null;
  const equityBase = view[0].equity;
  const benchScaled: Array<number | null> = benchView.map((v) =>
    v !== null && benchBase !== null && benchBase > 0 ? (equityBase * v) / benchBase : null,
  );
  // 累计涨幅（相对窗口内归一起点）：tooltip 用
  const benchPctOf: Array<number | null> = benchView.map((v) =>
    v !== null && benchBase !== null && benchBase > 0 ? v / benchBase - 1 : null,
  );
  const benchHasLine = benchScaled.some((v) => v !== null);

  const yValues = [...values, ...(benchHasLine ? benchScaled.filter((v): v is number => v !== null) : [])];
  const min = Math.min(...yValues);
  const max = Math.max(...yValues);
  const span = max - min || 1;
  const maxDd = Math.max(0.0001, ...view.map((p) => p.drawdownRatio));
  const step = (W - pad * 2) / (view.length - 1);
  const coords = view.map((p, i) => {
    const x = pad + i * step;
    const y = pad + (1 - (p.equity - min) / span) * (equityH - pad * 2);
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });
  const benchCoords: string[] = [];
  benchView.forEach((_, i) => {
    const v = benchScaled[i];
    if (v === null) return; // 断线（该日无指数 bar）
    const x = pad + i * step;
    const y = pad + (1 - (v - min) / span) * (equityH - pad * 2);
    benchCoords.push(`${x.toFixed(2)},${y.toFixed(2)}`);
  });
  const first = view[0];
  const last = view[view.length - 1];

  const hovered = hoverIndex !== null ? view[hoverIndex] : null;
  const hoveredX = hoverIndex !== null ? pad + hoverIndex * step : 0;
  const hoveredY =
    hoverIndex !== null ? pad + (1 - (view[hoverIndex].equity - min) / span) * (equityH - pad * 2) : 0;
  /** 当日基准（同量纲净值 + 累计涨幅）；null = 该日无指数 bar（hover 行显示「无数据」） */
  const hoveredBench =
    hoverIndex !== null && benchState.status === 'ready' && benchPctOf[hoverIndex] !== null
      ? { value: benchScaled[hoverIndex] as number, pct: benchPctOf[hoverIndex] as number }
      : null;

  return (
    <div style={{ position: 'relative' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: SPACING.gapBase,
          marginBottom: SPACING.gapTight,
          fontSize: TYPO.captionSize,
          color: COLORS.textSecondary,
        }}
      >
        <label htmlFor="sim-benchmark-index" style={{ color: COLORS.textSecondary }}>
          基准指数：
        </label>
        <select
          id="sim-benchmark-index"
          value={benchmark}
          onChange={(e) => {
            setHoverIndex(null);
            setBenchmark(e.target.value);
          }}
          style={{
            padding: '2px 6px',
            border: `1px solid ${COLORS.borderMedium}`,
            borderRadius: RADIUS.sm,
            fontSize: TYPO.captionSize,
            background: COLORS.cardBg,
            color: COLORS.textPrimary,
          }}
        >
          {BENCHMARK_INDEX_OPTIONS.map((o) => (
            <option key={o.symbol} value={o.symbol}>
              {o.label}（{o.symbol}）
            </option>
          ))}
        </select>
        <span style={{ color: COLORS.textMuted }}>
          {benchState.status === 'error'
            ? '基准指数行情获取失败，未叠加基准曲线'
            : benchState.status === 'empty'
              ? '该指数区间内无行情，未叠加基准曲线'
              : benchHasLine
                ? `基准曲线按窗口起点归一（${benchmarkOption.label} 首个交易日 = ${money(equityBase)}）`
                : ''}
        </span>
      </div>
      <svg
        role="img"
        aria-label={`模拟回测净值与回撤：${first.date} 至 ${last.date}，共 ${view.length} 个交易日，基准 ${benchmarkOption.label}`}
        viewBox={`0 0 ${W} ${H}`}
        style={{
          width: '100%',
          height: 250,
          background: COLORS.headerBg,
          border: `1px solid ${COLORS.borderLight}`,
          borderRadius: RADIUS.base,
        }}
      >
        <line
          x1={pad}
          y1={equityH}
          x2={W - pad}
          y2={equityH}
          stroke={COLORS.borderMedium}
          strokeWidth={0.6}
        />
        {benchHasLine && (
          <polyline
            fill="none"
            stroke={COLORS.success}
            strokeWidth={1.2}
            strokeDasharray="5 3"
            points={benchCoords.join(' ')}
          />
        )}
        <polyline fill="none" stroke={COLORS.brand} strokeWidth={1.6} points={coords.join(' ')} />
        {hoverIndex !== null && (
          <g>
            <line
              x1={hoveredX}
              y1={pad}
              x2={hoveredX}
              y2={ddTop + ddH}
              stroke={COLORS.textMuted}
              strokeWidth={0.8}
              strokeDasharray="3 3"
            />
            <circle cx={hoveredX} cy={hoveredY} r={3} fill={COLORS.brand} />
            {benchScaled[hoverIndex] !== null && (
              <circle
                cx={hoveredX}
                cy={pad + (1 - ((benchScaled[hoverIndex] as number) - min) / span) * (equityH - pad * 2)}
                r={3}
                fill={COLORS.success}
              />
            )}
          </g>
        )}
        {view.map((p, i) => {
          const height = Math.max(0.5, (p.drawdownRatio / maxDd) * ddH);
          return (
            <rect
              key={`${p.date}-${i}`}
              x={pad + i * step - Math.max(0.5, step * 0.35)}
              y={ddTop + (ddH - height)}
              width={Math.max(1, step * 0.7)}
              height={height}
              fill={COLORS.danger}
              opacity={0.55}
            />
          );
        })}
        <text x={pad} y={ddTop - 6} fontSize={10} fill={COLORS.textSecondary}>
          回撤（最大 {pct(maxDd)}）
        </text>
        <text x={W - pad} y={ddTop - 6} fontSize={10} fill={COLORS.textSecondary} textAnchor="end">
          策略净值（实线）{benchHasLine ? ` / ${benchmarkOption.label}（虚线）` : ''}
        </text>
        <text x={pad} y={H - 4} fontSize={10} fill={COLORS.textMuted}>
          {first.date}
        </text>
        <text x={W - pad} y={H - 4} fontSize={10} fill={COLORS.textMuted} textAnchor="end">
          {last.date}
        </text>
        {/*
          命中区（每个净值点一个透明圆）：悬停显示该交易日净值 / 回撤 / 基准。
          ⚠️ `fill="transparent"` + `pointerEvents:'all'` —— `fill="none"` 的元素**不接收指针事件**
          （ReturnCurve YieldCurve 先例，jsdom 下直接可测）。
        */}
        {view.map((p, i) => (
          <circle
            key={`hit-${p.date}-${i}`}
            data-testid={`sim-equity-point-${i}`}
            cx={pad + i * step}
            cy={pad + (1 - (p.equity - min) / span) * (equityH - pad * 2)}
            r={Math.max(4, step)}
            fill="transparent"
            style={{ pointerEvents: 'all', cursor: 'crosshair' }}
            onMouseEnter={() => setHoverIndex(i)}
            onMouseLeave={() => setHoverIndex((cur) => (cur === i ? null : cur))}
          />
        ))}
      </svg>
      {hovered && hoverIndex !== null && (
        <div
          data-testid="sim-equity-tooltip"
          style={{
            position: 'absolute',
            left: `${(hoveredX / W) * 100}%`,
            top: `${(hoveredY / H) * 100}%`,
            transform: 'translate(-50%, calc(-100% - 8px))',
            background: COLORS.textPrimary,
            color: COLORS.cardBg,
            padding: '4px 8px',
            borderRadius: RADIUS.sm,
            fontSize: TYPO.captionSize,
            lineHeight: '16px',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
            zIndex: 5,
          }}
        >
          <div>{hovered.date}</div>
          <div>净值 {money(hovered.equity)}</div>
          <div>回撤 {pct(hovered.drawdownRatio)}</div>
          {benchState.status === 'ready' &&
            (hoveredBench !== null ? (
              <div>
                基准 {benchmarkOption.label} {money(hoveredBench.value)}（{hoveredBench.pct >= 0 ? '+' : ''}
                {pct(hoveredBench.pct)}）
              </div>
            ) : (
              <div>基准 {benchmarkOption.label} 无数据</div>
            ))}
        </div>
      )}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: SPACING.gapBase,
          marginTop: SPACING.gapTight,
          fontSize: TYPO.captionSize,
          color: COLORS.textSecondary,
        }}
      >
        <span>时间轴</span>
        <input
          type="range"
          aria-label="净值曲线起始时间"
          min={0}
          max={maxStart}
          value={safeStart}
          onChange={(e) => {
            setHoverIndex(null);
            setStart(Number(e.target.value));
          }}
          style={{ flex: 1 }}
        />
        <span style={{ minWidth: 78, textAlign: 'right' }}>{first.date}</span>
      </div>
      <div style={{ fontSize: TYPO.captionSize, color: COLORS.textSecondary, marginTop: SPACING.gapTight }}>
        区间 {first.date} → {last.date}；净值 {money(min)} ~ {money(max)}
        {benchHasLine
          ? `；基准 ${benchmarkOption.label}（窗口起点归一）${pct(benchPctOf[view.length - 1] ?? null)} 累计`
          : ''}
      </div>
    </div>
  );
}

function MetricCard({ label, value, tone }: { label: string; value: string; tone?: 'up' | 'down' }) {
  return (
    <div
      style={{
        border: `1px solid ${COLORS.borderLight}`,
        borderRadius: RADIUS.sm,
        padding: '8px 10px',
        background: COLORS.headerBg,
      }}
    >
      <div style={{ fontSize: TYPO.captionSize, color: COLORS.textSecondary }}>{label}</div>
      <div
        style={{
          fontSize: TYPO.h2Size,
          fontWeight: 600,
          color: tone === 'up' ? COLORS.textSuccess : tone === 'down' ? COLORS.danger : COLORS.textPrimary,
        }}
      >
        {value}
      </div>
    </div>
  );
}

function toneOf(value: number | null): 'up' | 'down' | undefined {
  if (value === null || value === 0) return undefined;
  return value > 0 ? 'up' : 'down';
}

function PeriodReturns({ metrics }: { metrics: Record<string, unknown> }) {
  const monthly = parseMonthlyReturns(metrics);
  if (monthly.length === 0) return null;
  const years = Array.from(new Set(monthly.map((m) => m.month.slice(0, 4)))).sort();
  const byMonth = new Map(monthly.map((m) => [m.month, m.returnPct]));
  const yearReturn = (year: string): number => {
    let value = 1;
    for (let m = 1; m <= 12; m++) {
      const r = byMonth.get(`${year}-${String(m).padStart(2, '0')}`);
      if (r !== undefined) value *= 1 + r;
    }
    return value - 1;
  };

  return (
    <div style={{ overflowX: 'auto', minWidth: 0 }}>
      <table style={{ ...tableStyle, fontSize: TYPO.captionSize }}>
        <thead>
          <tr>
            <th style={thStyle}>年份</th>
            {Array.from({ length: 12 }, (_, i) => (
              <th key={i} style={{ ...thStyle, textAlign: 'right', padding: '4px 5px' }}>
                {i + 1}月
              </th>
            ))}
            <th style={{ ...thStyle, textAlign: 'right' }}>年度</th>
          </tr>
        </thead>
        <tbody>
          {years.map((year) => (
            <tr key={year}>
              <td style={periodCellStyle}>{year}</td>
              {Array.from({ length: 12 }, (_, i) => {
                const key = `${year}-${String(i + 1).padStart(2, '0')}`;
                const value = byMonth.get(key);
                return (
                  <td
                    key={key}
                    style={{
                      ...periodCellStyle,
                      textAlign: 'right',
                      color:
                        value === undefined
                          ? COLORS.textMuted
                          : value >= 0
                            ? COLORS.textSuccess
                            : COLORS.danger,
                    }}
                  >
                    {value === undefined ? '—' : `${(value * 100).toFixed(1)}%`}
                  </td>
                );
              })}
              <td
                style={{
                  ...periodCellStyle,
                  textAlign: 'right',
                  fontWeight: 600,
                  color: yearReturn(year) >= 0 ? COLORS.textSuccess : COLORS.danger,
                }}
              >
                {pct(yearReturn(year), 1)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const periodCellStyle: React.CSSProperties = {
  borderBottom: `1px solid ${COLORS.borderLight}`,
  padding: '3px 5px',
  whiteSpace: 'nowrap',
};

const tdStyle: React.CSSProperties = {
  borderBottom: `1px solid ${COLORS.borderLight}`,
  padding: '4px 8px',
};

function TradeTable({ rows }: { rows: SimulationTrade[] }) {
  const recent = rows.slice(-50).reverse();
  const getAssetName = useAssetNames(recent.map((t) => t.symbol));
  return (
    <div style={{ overflowX: 'auto', minWidth: 0 }}>
      <table style={{ ...tableStyle, fontSize: TYPO.captionSize }}>
        <thead>
          <tr>
            <th style={thStyle}>日期</th>
            <th style={thStyle}>标的</th>
            <th style={thStyle}>方向</th>
            <th style={thStyle}>数量</th>
            <th style={thStyle}>价格</th>
            <th style={thStyle}>佣金</th>
            <th style={thStyle}>滑点成本</th>
            <th style={thStyle}>原因</th>
          </tr>
        </thead>
        <tbody>
          {recent.map((trade) => (
            <tr key={trade.seq}>
              <td style={tdStyle}>{trade.date}</td>
              <td style={tdStyle}>
                <AssetLink assetCode={trade.symbol} assetName={getAssetName(trade.symbol)} variant="inline" />
              </td>
              <td style={{ ...tdStyle, color: trade.side === 'buy' ? COLORS.danger : COLORS.textSuccess }}>
                {trade.side === 'buy' ? '买入' : '卖出'}
              </td>
              <td style={tdStyle}>{money(trade.qty)}</td>
              <td style={tdStyle}>{trade.price.toFixed(4)}</td>
              <td style={tdStyle}>{money(trade.fee)}</td>
              <td style={tdStyle}>{money(trade.slippageCost)}</td>
              <td style={{ ...tdStyle, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {trade.reason || '—'}
              </td>
            </tr>
          ))}
          {recent.length === 0 && (
            <tr>
              <td colSpan={8} style={{ ...tdStyle, color: COLORS.textMuted }}>
                暂无成交记录
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {rows.length > 50 && (
        <div style={{ fontSize: TYPO.captionSize, color: COLORS.textMuted, marginTop: SPACING.gapTight }}>
          仅展示最近 50 条（共 {rows.length} 条）
        </div>
      )}
    </div>
  );
}

const subsectionTitleStyle: React.CSSProperties = {
  fontWeight: 600,
  fontSize: TYPO.smallSize,
  marginBottom: SPACING.gapBase,
};

/** 原因分布小字行（成交原因 / 跳过原因） */
function ReasonLine({ label, rows }: { label: string; rows: Array<{ key: string; count: number }> }) {
  if (rows.length === 0) return null;
  return (
    <div style={{ fontSize: TYPO.captionSize, color: COLORS.textSecondary, marginBottom: SPACING.gapBase }}>
      {label}：
      {rows.map((r, i) => (
        <span key={r.key}>
          {i > 0 ? ' · ' : ''}
          {r.key} ×{r.count}
        </span>
      ))}
    </div>
  );
}

/**
 * 费率口径与实际摩擦。
 *
 * 口径来源（重要）：已运行取本轮回测实际生效的 `run.rules`（引擎落库的规则快照）；
 * 未运行才回落 profile.params。页面**不**展示种子期望值冒充实际值 ——
 * 例如历史 profile.params 为空时五福实际跑的是引擎缺省万1/¥5/万1，必须如实呈现。
 */
function FeeAndFriction({
  profile,
  run,
  trades,
}: {
  profile: SimulationProfile;
  run: BacktestRun | null;
  trades: SimulationTrade[];
}) {
  const source = run?.rules ?? profile.params ?? {};
  const commissionRate = num(source, 'commissionRate');
  const minCommission = num(source, 'minCommission');
  const slippageRate = num(source, 'slippageRate') ?? num(source, 'slippage');
  const stampDutyRate = num(source, 'stampDutyRate');
  const transferFeeRate = num(source, 'transferFeeRate');

  const totalFee = trades.reduce((sum, t) => sum + (Number.isFinite(t.fee) ? t.fee : 0), 0);
  const totalSlippage = trades.reduce(
    (sum, t) => sum + (Number.isFinite(t.slippageCost) ? t.slippageCost : 0),
    0,
  );
  const turnover = trades.reduce((sum, t) => sum + t.qty * t.price, 0);
  const initialCash = run?.initialCash ?? profile.initialCash;
  const totalFriction = totalFee + totalSlippage;

  const cards: Array<{ label: string; value: string }> = [
    { label: '佣金率', value: rateLabel(commissionRate) },
    {
      label: '最低佣金',
      value: minCommission === null ? '—' : `¥${money(minCommission)}/笔`,
    },
    { label: '滑点率', value: slippageRate === null ? '—' : pct(slippageRate, 4) },
    {
      label: '印花税',
      value: stampDutyRate === null ? '—' : stampDutyRate === 0 ? '免' : pct(stampDutyRate, 4),
    },
    {
      label: '过户费',
      value: transferFeeRate === null ? '—' : transferFeeRate === 0 ? '免' : pct(transferFeeRate, 4),
    },
  ];
  if (trades.length > 0) {
    cards.push(
      { label: '累计佣金', value: money(totalFee) },
      { label: '累计滑点成本', value: money(totalSlippage) },
      { label: '累计成交额', value: money(turnover) },
      {
        label: '总摩擦占初始资金',
        value: pct(initialCash > 0 ? totalFriction / initialCash : null),
      },
      {
        label: '实际滑点占比',
        value: pct(turnover > 0 ? totalSlippage / turnover : null, 4),
      },
    );
  }

  return (
    <div style={{ marginTop: SPACING.gapLoose }}>
      <div style={cardTitleStyle}>
        费率口径与实际摩擦{run ? '（本轮实际生效）' : '（配置口径，尚未运行）'}
      </div>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(112px, 1fr))',
          gap: SPACING.gapBase,
        }}
      >
        {cards.map((c) => (
          <MetricCard key={c.label} label={c.label} value={c.value} />
        ))}
      </div>
      <p style={{ fontSize: TYPO.captionSize, color: COLORS.textMuted, margin: `${SPACING.gapBase}px 0 0` }}>
        累计佣金/滑点为本轮全区间（自 {profile.startDate}
        ）成交汇总；滑点为成交价偏离基准价的成本（买入上调、卖出下调），与佣金单列。
      </p>
    </div>
  );
}

/** 完整回合（开仓→平仓）最近 50 条 */
function RoundTripTable({ rows }: { rows: SimulationRoundTrip[] }) {
  const recent = rows.slice(-50).reverse();
  const getAssetName = useAssetNames(recent.map((r) => r.symbol));
  return (
    <div>
      <div style={subsectionTitleStyle}>
        完整回合（开仓→平仓）{rows.length > 0 ? `：最近 ${recent.length} 条（共 ${rows.length} 条）` : ''}
      </div>
      {rows.length === 0 ? (
        <p style={{ color: COLORS.textMuted, fontSize: TYPO.captionSize }}>暂无完整回合</p>
      ) : (
        <div style={{ overflowX: 'auto', minWidth: 0 }}>
          <table style={{ ...tableStyle, fontSize: TYPO.captionSize }}>
            <thead>
              <tr>
                <th style={thStyle}>标的</th>
                <th style={thStyle}>开仓</th>
                <th style={thStyle}>平仓</th>
                <th style={thStyle}>持有(天)</th>
                <th style={thStyle}>数量</th>
                <th style={thStyle}>已实现盈亏</th>
                <th style={thStyle}>收益率</th>
                <th style={thStyle}>平仓原因</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((rt) => (
                <tr key={rt.seq}>
                  <td style={tdStyle}>
                    <AssetLink assetCode={rt.symbol} assetName={getAssetName(rt.symbol)} variant="inline" />
                  </td>
                  <td style={tdStyle}>{rt.openDate}</td>
                  <td style={tdStyle}>{rt.closeDate}</td>
                  <td style={tdStyle}>{holdingDays(rt.openDate, rt.closeDate) ?? '—'}</td>
                  <td style={tdStyle}>{money(rt.qty)}</td>
                  <td style={{ ...tdStyle, color: rt.pnl >= 0 ? COLORS.textSuccess : COLORS.danger }}>
                    {money(rt.pnl)}
                  </td>
                  <td style={{ ...tdStyle, color: rt.returnPct >= 0 ? COLORS.textSuccess : COLORS.danger }}>
                    {pct(rt.returnPct)}
                  </td>
                  <td style={tdStyle}>{rt.exitReason || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** 被跳过的调仓单（涨跌停/停牌/现金不足等）：原因分布 + 最近 20 条 */
function SkippedView({ rows }: { rows: SimulationSkipped[] }) {
  const recent = rows.slice(-20).reverse();
  const getAssetName = useAssetNames(recent.map((r) => r.symbol));
  if (rows.length === 0) return null;
  return (
    <div style={{ marginTop: SPACING.gapLoose }}>
      <div style={subsectionTitleStyle}>跳过调仓（共 {rows.length} 条）</div>
      <ReasonLine label="原因分布" rows={countBy(rows, (r) => r.reason)} />
      <div style={{ overflowX: 'auto', minWidth: 0 }}>
        <table style={{ ...tableStyle, fontSize: TYPO.captionSize }}>
          <thead>
            <tr>
              <th style={thStyle}>日期</th>
              <th style={thStyle}>标的</th>
              <th style={thStyle}>方向</th>
              <th style={thStyle}>数量</th>
              <th style={thStyle}>跳过原因</th>
            </tr>
          </thead>
          <tbody>
            {recent.map((row) => (
              <tr key={row.seq}>
                <td style={tdStyle}>{row.date}</td>
                <td style={tdStyle}>
                  <AssetLink assetCode={row.symbol} assetName={getAssetName(row.symbol)} variant="inline" />
                </td>
                <td style={tdStyle}>{row.side === 'buy' ? '买入' : '卖出'}</td>
                <td style={tdStyle}>{money(row.qty)}</td>
                <td style={tdStyle}>{row.reason || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 标的贡献归因（attribution 中 bucketType=symbol，按 |PnL| 取前 10） */
function AttributionView({ rows }: { rows: SimulationAttribution[] }) {
  const bySymbol = rows
    .filter((r) => r.bucketType === 'symbol')
    .sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl))
    .slice(0, 10);
  const getAssetName = useAssetNames(bySymbol.map((r) => r.bucketKey));
  if (bySymbol.length === 0) return null;
  return (
    <div style={{ marginTop: SPACING.gapLoose }}>
      <div style={subsectionTitleStyle}>标的贡献（按实现盈亏绝对额 Top {bySymbol.length}）</div>
      <div style={{ overflowX: 'auto', minWidth: 0 }}>
        <table style={{ ...tableStyle, fontSize: TYPO.captionSize }}>
          <thead>
            <tr>
              <th style={thStyle}>标的</th>
              <th style={thStyle}>贡献盈亏</th>
              <th style={thStyle}>贡献占比</th>
              <th style={thStyle}>回合数</th>
            </tr>
          </thead>
          <tbody>
            {bySymbol.map((row) => (
              <tr key={row.bucketKey}>
                <td style={tdStyle}>
                  <AssetLink
                    assetCode={row.bucketKey}
                    assetName={getAssetName(row.bucketKey)}
                    variant="inline"
                  />
                </td>
                <td style={{ ...tdStyle, color: row.pnl >= 0 ? COLORS.textSuccess : COLORS.danger }}>
                  {money(row.pnl)}
                </td>
                <td style={tdStyle}>{pct(row.contributionPct)}</td>
                <td style={tdStyle}>{row.tradeCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function Simulation() {
  const role = useUserStore((s) => s.role);
  const isAdmin = role === 'admin';
  const [items, setItems] = useState<SimulationListItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SimulationDetail | null>(null);
  // 详情页签：总览（指标/费率/净值/周期）与各调仓明细分开，避免一页拉太长；切换策略回到总览
  const [detailTab, setDetailTab] = useState<
    'overview' | 'trades' | 'roundTrips' | 'skipped' | 'attribution'
  >('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [triggering, setTriggering] = useState(false);
  const [force, setForce] = useState(false);
  const [triggerMessage, setTriggerMessage] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // 详情内存缓存：结果每日仅在日更/手动触发时变化（状态/运行版本字段为签名来源），
  // 版本签名未变时选中切换/轮询直接复用，不再全量重下载数百 KB 响应。
  const itemsRef = useRef<SimulationListItem[]>([]);
  const latestQuoteDateRef = useRef<string | null>(null);
  const detailCacheRef = useRef(new Map<string, { sig: string; detail: SimulationDetail }>());

  // 基准标的名称（纯文本展示：名称（代码），无名称时回退代码）
  const getBenchmarkName = useAssetNames([detail?.profile.benchmarkSymbol]);

  const loadList = useCallback(async () => {
    try {
      const res = await api.get('/simulations');
      if (!isOkEnvelope(res.data)) {
        setError(String(res.data?.message ?? '加载模拟回测列表失败'));
        return;
      }
      const data = res.data.data as { latestQuoteDate: string | null; items: SimulationListItem[] };
      const list = data.items ?? [];
      itemsRef.current = list;
      latestQuoteDateRef.current = data.latestQuoteDate ?? null;
      setItems(list);
      setSelectedId((prev) => {
        if (prev && list.some((item) => item.profile.id === prev)) return prev;
        return list[0]?.profile.id ?? null;
      });
      setError(null);
    } catch (e) {
      setError(extractErrorMessage(e, '加载模拟回测列表失败'));
    }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    // 版本签名取自最近一次列表快照；与缓存一致则直接复用（latestQuoteDate 变化也使签名失效）
    const item = itemsRef.current.find((it) => it.profile.id === id);
    const sig = item
      ? [
          item.profile.status,
          item.profile.latestRunId ?? '',
          item.profile.lastEndDate ?? '',
          item.profile.lastFinishedAt ?? '',
          item.profile.lastError ?? '',
          latestQuoteDateRef.current ?? '',
        ].join('|')
      : null;
    const cached = sig ? detailCacheRef.current.get(id) : undefined;
    if (cached && cached.sig === sig) {
      setDetail(cached.detail);
      setError(null);
      return;
    }
    try {
      // 详情响应数百 KB（全量净值/成交），弱网下可能超过全局 10s 超时——单独放宽到 60s
      const res = await api.get(`/simulations/${id}`, { timeout: 60_000 });
      if (!isOkEnvelope(res.data)) {
        setError(String(res.data?.message ?? '加载模拟回测详情失败'));
        return;
      }
      const fresh = res.data.data as SimulationDetail;
      if (sig) detailCacheRef.current.set(id, { sig, detail: fresh });
      setDetail(fresh);
      setError(null);
    } catch (e) {
      setError(extractErrorMessage(e, '加载模拟回测详情失败'));
    }
  }, []);

  useEffect(() => {
    void (async () => {
      setLoading(true);
      await loadList();
      setLoading(false);
    })();
  }, [loadList]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    setDetail(null);
    setDetailTab('overview');
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const running = items.some((item) => item.profile.status === 'running');
  useEffect(() => {
    if (!running) return undefined;
    // 先刷新列表拿到新版本签名，再按签名决定是否重拉详情（未变时缓存直接命中、零下载）
    const timer = setInterval(() => {
      void (async () => {
        await loadList();
        if (selectedId) await loadDetail(selectedId);
      })();
    }, 5000);
    return () => clearInterval(timer);
  }, [running, selectedId, loadList, loadDetail]);

  const handleTrigger = async () => {
    if (!detail) return;
    setTriggering(true);
    setTriggerMessage(null);
    try {
      const res = await api.post(`/simulations/${detail.profile.id}/run`, { force });
      if (!isOkEnvelope(res.data)) {
        setTriggerMessage({
          type: 'error',
          message: String(res.data?.message ?? '触发模拟回测失败'),
        });
        return;
      }
      const data = res.data.data as { skipped?: boolean; endDate?: string | null };
      setTriggerMessage({
        type: 'success',
        message: data.skipped
          ? `已是最新交易日（${data.endDate ?? '—'}），无需重跑`
          : '已提交后台运行，页面将自动刷新结果',
      });
      await loadList();
      await loadDetail(detail.profile.id);
    } catch (e) {
      setTriggerMessage({ type: 'error', message: extractErrorMessage(e, '触发模拟回测失败') });
    } finally {
      setTriggering(false);
    }
  };

  const latestQuoteDate = detail?.latestQuoteDate ?? null;
  const stale =
    latestQuoteDate !== null &&
    detail?.run !== null &&
    detail?.run !== undefined &&
    detail.run.endDate < latestQuoteDate;

  const metricCards = useMemo(() => {
    const metrics = detail?.metrics ?? {};
    const cumulative = num(metrics, 'cumulativeReturn');
    const cagr = num(metrics, 'cagr');
    const sharpe = num(metrics, 'sharpeRatio');
    const mdd = num(metrics, 'maxDrawdownRatio');
    const calmar = num(metrics, 'calmarRatio');
    const winRate = num(metrics, 'winRate');
    const exposure = num(metrics, 'averageExposure');
    const roundTrips = num(metrics, 'closedRoundTrips');
    const sortino = num(metrics, 'sortinoRatio');
    const volatility = num(metrics, 'annualizedVolatility');
    const alpha = num(metrics, 'alphaAnnualized');
    const beta = num(metrics, 'beta');
    const profitLoss = num(metrics, 'profitLossRatio');
    const avgHoldingDays = num(metrics, 'averageHoldingDays');
    const turnover = num(metrics, 'turnoverAnnualized');
    const finalEquity = num(metrics, 'finalEquity');
    const maxDrawdownAmount = num(metrics, 'maxDrawdownAmount');
    return [
      { label: '累计收益', value: pct(cumulative), tone: toneOf(cumulative) },
      { label: '年化收益', value: pct(cagr), tone: toneOf(cagr) },
      { label: '夏普比率', value: ratio(sharpe) },
      { label: '最大回撤', value: mdd === null ? '—' : `-${pct(mdd)}`, tone: 'down' as const },
      { label: 'Calmar', value: ratio(calmar) },
      { label: '胜率', value: pct(winRate) },
      { label: '平均仓位', value: pct(exposure) },
      { label: '完整回合', value: roundTrips === null ? '—' : String(roundTrips) },
      { label: '索提诺', value: ratio(sortino) },
      { label: '年化波动', value: pct(volatility) },
      { label: '年化Alpha', value: pct(alpha), tone: toneOf(alpha) },
      { label: 'Beta', value: ratio(beta) },
      { label: '盈亏比', value: profitLoss === null ? '—' : `${ratio(profitLoss)}（平均盈利/平均亏损）` },
      {
        label: '平均持仓',
        value: avgHoldingDays === null ? '—' : `${ratio(avgHoldingDays, 1)} 天`,
      },
      { label: '年换手', value: turnover === null ? '—' : `${ratio(turnover, 1)}×` },
      { label: '期末净值', value: money(finalEquity) },
      { label: '最大回撤金额', value: money(maxDrawdownAmount) },
    ];
  }, [detail]);

  // 详情页签定义（计数来自当前详情快照；切换策略时回到总览）
  const detailTabs: Array<{ key: typeof detailTab; label: string }> = [
    { key: 'overview', label: '总览' },
    { key: 'trades', label: `成交记录（${detail?.trades.length ?? 0}）` },
    { key: 'roundTrips', label: `完整回合（${detail?.roundTrips.length ?? 0}）` },
    { key: 'skipped', label: `跳过调仓（${detail?.skipped.length ?? 0}）` },
    { key: 'attribution', label: '标的贡献' },
  ];
  const hasSymbolAttribution = detail?.attribution.some((r) => r.bucketType === 'symbol') ?? false;

  return (
    <div style={pageContainerStyle}>
      <h1 style={titleStyle}>模拟回测</h1>

      <div style={{ ...cardStyle, background: COLORS.bgDisclaimer }}>
        <strong style={{ color: COLORS.textDisclaimer }}>固定起点 · 每日更新 · 非真实交易。</strong>
        <span style={{ color: COLORS.textDisclaimer }}>
          {' '}
          策略均从各自起点按日回放，结果用于研究，不构成投资建议。
        </span>
      </div>

      {error && <p style={errorStyle}>{error}</p>}
      {loading && <Spinner />}

      {!loading && items.length === 0 && (
        <div style={cardStyle}>
          <p style={{ margin: 0, color: COLORS.textSecondary }}>暂无模拟回测策略。</p>
        </div>
      )}

      {items.length > 0 && (
        <div style={cardStyle}>
          {/* 策略概览卡片已删（与策略池表信息重叠，owner 2026-12-13）：选择与关键指标统一看策略池表，
              表内补「累计收益」列与版本/起点副标题，信息不丢失 */}
          <div>
            <div style={cardTitleStyle}>策略池</div>
            <div style={{ overflowX: 'auto', minWidth: 0 }}>
              <table style={{ ...tableStyle, fontSize: TYPO.smallSize }}>
                <thead>
                  <tr>
                    <th style={thStyle}>策略</th>
                    <th style={thStyle}>状态</th>
                    <th style={thStyle}>区间</th>
                    <th style={thStyle}>累计收益</th>
                    <th style={thStyle}>年化</th>
                    <th style={thStyle}>最大回撤</th>
                    <th style={thStyle}>夏普</th>
                    <th style={thStyle}>完整回合</th>
                    <th style={thStyle}>最近更新</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr
                      key={item.profile.id}
                      onClick={() => setSelectedId(item.profile.id)}
                      style={{
                        cursor: 'pointer',
                        background: item.profile.id === selectedId ? COLORS.brandBg : undefined,
                      }}
                    >
                      <td style={tdStyle}>
                        <strong>{item.profile.label}</strong>
                        <div
                          style={{ fontSize: TYPO.captionSize, color: COLORS.textSecondary, marginTop: 2 }}
                        >
                          {item.profile.strategyId}@{item.profile.strategyVersion} · 起点{' '}
                          {item.profile.startDate}
                        </div>
                        {item.profile.status === 'failed' && (
                          <div
                            style={{
                              fontSize: TYPO.captionSize,
                              color: COLORS.danger,
                              marginTop: 2,
                              maxWidth: 260,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {item.profile.lastError ?? '运行失败'}
                          </div>
                        )}
                      </td>
                      <td style={tdStyle}>
                        <span style={statusStyle(item.profile.status)}>
                          {STATUS_LABEL[item.profile.status]}
                        </span>
                      </td>
                      <td style={tdStyle}>
                        {item.run ? `${item.run.startDate} ~ ${item.run.endDate}` : '—'}
                      </td>
                      <td style={tdStyle}>{pct(num(item.metrics, 'cumulativeReturn'))}</td>
                      <td style={tdStyle}>{pct(num(item.metrics, 'cagr'))}</td>
                      <td style={{ ...tdStyle, color: COLORS.danger }}>
                        {num(item.metrics, 'maxDrawdownRatio') === null
                          ? '—'
                          : `-${pct(num(item.metrics, 'maxDrawdownRatio'))}`}
                      </td>
                      <td style={tdStyle}>{ratio(num(item.metrics, 'sharpeRatio'))}</td>
                      <td style={tdStyle}>{ratio(num(item.metrics, 'closedRoundTrips'), 0)}</td>
                      <td style={tdStyle}>{item.run?.finishedAt?.slice(0, 10) ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {detail && (
        <div style={cardStyle} data-testid="simulation-detail">
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: SPACING.gapRelaxed,
              flexWrap: 'wrap',
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: SPACING.gapBase }}>
                <span style={{ fontSize: TYPO.h2Size, fontWeight: 600 }}>{detail.profile.label}</span>
                <span style={statusStyle(detail.profile.status)}>{STATUS_LABEL[detail.profile.status]}</span>
              </div>
              <div style={{ fontSize: TYPO.smallSize, color: COLORS.textSecondary, marginTop: 4 }}>
                {detail.profile.strategyId}@{detail.profile.strategyVersion} · 起点 {detail.profile.startDate}{' '}
                · 基准{' '}
                {(() => {
                  const benchName = getBenchmarkName(detail.profile.benchmarkSymbol);
                  return benchName
                    ? `${benchName}(${detail.profile.benchmarkSymbol})`
                    : detail.profile.benchmarkSymbol;
                })()}
                {detail.run ? ` · 最新 ${detail.run.endDate}` : ''}
              </div>
            </div>
            {isAdmin && (
              <div style={{ display: 'flex', alignItems: 'center', gap: SPACING.gapBase, flexWrap: 'wrap' }}>
                <label style={{ fontSize: TYPO.captionSize, color: COLORS.textSecondary }}>
                  <input
                    type="checkbox"
                    checked={force}
                    disabled={triggering || detail.profile.status === 'running'}
                    onChange={(e) => setForce(e.target.checked)}
                  />{' '}
                  强制重跑
                </label>
                <button
                  type="button"
                  style={{
                    ...(triggering || detail.profile.status === 'running'
                      ? { ...buttonStyle, ...buttonDisabledStyle }
                      : buttonStyle),
                  }}
                  disabled={triggering || detail.profile.status === 'running'}
                  onClick={() => void handleTrigger()}
                >
                  {triggering || detail.profile.status === 'running' ? '运行中…' : '立即运行'}
                </button>
              </div>
            )}
          </div>

          {triggerMessage && (
            <p
              role={triggerMessage.type === 'error' ? 'alert' : 'status'}
              style={triggerMessage.type === 'error' ? errorStyle : successStyle}
            >
              {triggerMessage.message}
            </p>
          )}
          {detail.profile.status === 'failed' && (
            <p style={errorStyle}>最近一次运行失败：{detail.profile.lastError ?? '未知错误'}</p>
          )}
          {stale && (
            <p style={{ ...errorStyle, color: COLORS.textWarning }}>
              结果截至 {detail.run?.endDate}，行情已更新至 {latestQuoteDate}，可手动重跑或等待 17:15
              定时任务。
            </p>
          )}

          {!detail.run ? (
            <p style={{ color: COLORS.textSecondary, fontSize: TYPO.smallSize }}>尚无回测结果。</p>
          ) : (
            <>
              {/* 详情页签：总览与各调仓明细分开，避免一页拉太长 */}
              <div
                role="tablist"
                aria-label="模拟回测详情"
                style={{
                  display: 'flex',
                  gap: SPACING.gapBase,
                  flexWrap: 'wrap',
                  marginTop: SPACING.gapRelaxed,
                }}
              >
                {detailTabs.map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={detailTab === tab.key}
                    data-testid={`simulation-tab-${tab.key}`}
                    onClick={() => setDetailTab(tab.key)}
                    style={{
                      padding: '6px 16px',
                      fontSize: TYPO.smallSize,
                      border: `1px solid ${detailTab === tab.key ? COLORS.brand : COLORS.borderMedium}`,
                      borderRadius: RADIUS.sm,
                      background: detailTab === tab.key ? COLORS.brand : COLORS.cardBg,
                      color: detailTab === tab.key ? COLORS.cardBg : COLORS.textSecondary,
                      cursor: 'pointer',
                    }}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {detailTab === 'overview' && (
                <>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(112px, 1fr))',
                      gap: SPACING.gapBase,
                      marginTop: SPACING.gapRelaxed,
                    }}
                  >
                    {metricCards.map((metric) => (
                      <MetricCard
                        key={metric.label}
                        label={metric.label}
                        value={metric.value}
                        tone={metric.tone}
                      />
                    ))}
                  </div>

                  <FeeAndFriction profile={detail.profile} run={detail.run} trades={detail.trades} />

                  <div style={{ marginTop: SPACING.gapLoose }}>
                    <div style={cardTitleStyle}>净值与回撤</div>
                    <PerformanceChart
                      key={detail.run.runId}
                      points={detail.equity}
                      defaultBenchmark={detail.profile.benchmarkSymbol}
                    />
                  </div>

                  <div style={{ marginTop: SPACING.gapLoose }}>
                    <div style={cardTitleStyle}>周期收益（月度 / 年度）</div>
                    <PeriodReturns metrics={detail.metrics} />
                  </div>
                </>
              )}

              {detailTab === 'trades' && (
                <div role="tabpanel" style={{ marginTop: SPACING.gapLoose }}>
                  <div style={subsectionTitleStyle}>
                    成交记录{detail.trades.length > 50 ? `：最近 50 条（共 ${detail.trades.length} 条）` : ''}
                  </div>
                  <ReasonLine label="成交原因分布" rows={countBy(detail.trades, (t) => t.reason || '—')} />
                  <TradeTable rows={detail.trades} />
                </div>
              )}
              {detailTab === 'roundTrips' && (
                <div role="tabpanel" style={{ marginTop: SPACING.gapLoose }}>
                  <RoundTripTable rows={detail.roundTrips} />
                </div>
              )}
              {detailTab === 'skipped' && (
                <div role="tabpanel">
                  {detail.skipped.length > 0 ? (
                    <SkippedView rows={detail.skipped} />
                  ) : (
                    <p
                      style={{
                        color: COLORS.textMuted,
                        fontSize: TYPO.captionSize,
                        marginTop: SPACING.gapLoose,
                      }}
                    >
                      暂无跳过调仓记录
                    </p>
                  )}
                </div>
              )}
              {detailTab === 'attribution' && (
                <div role="tabpanel">
                  {hasSymbolAttribution ? (
                    <AttributionView rows={detail.attribution} />
                  ) : (
                    <p
                      style={{
                        color: COLORS.textMuted,
                        fontSize: TYPO.captionSize,
                        marginTop: SPACING.gapLoose,
                      }}
                    >
                      暂无标的贡献数据
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
