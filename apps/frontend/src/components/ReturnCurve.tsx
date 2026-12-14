import React, { useState } from 'react';
import { api } from '../api/client';
import { isOkEnvelope } from '../api/envelope';
import { extractErrorMessage } from '../api/errors';
import { COLORS, RADIUS, SPACING, TYPO } from '../theme/tokens';
// T66 分层收口：组件层样式从 `theme/` 取，不经 `pages/_shared`（避免反向依赖页面层）
import { buttonStyle } from '../theme/styles';

/**
 * 收益曲线共享模块（2026-12-14 从 `pages/Review.tsx` 下沉）
 *
 * 为什么下沉：
 * - 交易复盘页（Review）的「收益曲线」卡片与收益页（PortfolioReturn）的**只读**曲线视图
 *   现在共用同一套分桶规则与 SVG 渲染 —— 复制一份必然漂移（口径/轴域/tooltip 三处）；
 * - 组件层（`components/`）可被多个页面 import，且不产生「页面 → 页面」依赖。
 *
 * 本文件内容：
 * - 口径 / 周期类型与分桶纯函数（`bucketByPeriod` / `periodKeyOf` / `periodLabelOf` / `buildCurveSeries`）；
 * - `PnlBars`（现金流口径当月盈亏柱）与 `YieldCurve`（期末累计收益率折线）；
 * - `BackfillSnapshotButton`（**仅在传入 `onBackfilled` 时渲染** —— 收益页只读视图不传，故无补齐入口）。
 *
 * ⚠️ 既有测试从 `pages/Review` import 这些纯函数 —— Review 会**继续 re-export**，契约不漂移。
 */

/** 双口径（Requirements §5.4） */
export type Caliber = 'price' | 'actual';

export const CALIBER_LABEL: Record<Caliber, string> = {
  price: '价格口径（不含分红送转）',
  actual: '实际口径（含分红现金流）',
};

/** 收益曲线周期（PRD R2 月度/季度/年度） */
export type CurvePeriod = 'monthly' | 'quarterly' | 'yearly';

const PERIOD_MONTHS: Record<CurvePeriod, number> = { monthly: 1, quarterly: 3, yearly: 12 };

/** 百分比格式化（带正负号）*/
function fmtPct(value: number): string {
  if (!Number.isFinite(value)) return '--';
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
}

/** 历史快照（/api/asset-stat/history） */
export interface HistoryPoint {
  trade_date: string;
  total_assets_price_yield: number;
  total_assets_actual_yield: number;
  total_profit_price: number;
  total_profit_actual: number;
}

/** 按周期取每期最后一个快照（收益率曲线终点用） */
export function bucketByPeriod(rows: HistoryPoint[], period: CurvePeriod): HistoryPoint[] {
  const months = PERIOD_MONTHS[period];
  const bucket = new Map<string, HistoryPoint>();
  for (const r of rows) {
    const d = new Date(r.trade_date);
    if (Number.isNaN(d.getTime())) continue;
    const monthIndex = d.getFullYear() * 12 + d.getMonth();
    const key = String(Math.floor(monthIndex / months));
    const prev = bucket.get(key);
    // 按日期升序遍历，后来的覆盖先前的 → 每期留最后一天
    if (!prev || r.trade_date >= prev.trade_date) bucket.set(key, r);
  }
  return [...bucket.values()].sort((a, b) => a.trade_date.localeCompare(b.trade_date));
}

/** 月度「现金流口径」盈亏（/api/asset-stat/monthly-cashflow） */
export interface MonthlyCashFlowPoint {
  month: string;
  cashFlow: number;
  buyOut: number;
  sellIn: number;
  dividend: number;
}

/** 曲线上的一个周期槽（柱=当月现金流盈亏，线=期末累计收益率） */
export interface CurveSlot {
  /** 周期序号（与 `bucketByPeriod` 的 key 同规则，用于排序）*/
  key: number;
  /** 轴标签（月度 YYYY-MM / 季度 YYYY-Qn / 年度 YYYY）*/
  label: string;
  /** 期末累计收益率（%）；当月尚无快照 → null（柱有值、线无点）*/
  yieldPct: number | null;
  /** 当月（或当季/当年）现金流口径盈亏 */
  cashFlow: number;
}

/** 与 `bucketByPeriod` 同一分桶规则的周期序号（手工解析日期，避免时区把月末挪到上个月）*/
export function periodKeyOf(dateStr: string, period: CurvePeriod): number {
  const months = PERIOD_MONTHS[period];
  const [y, m] = dateStr.split('-').map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(m)) return 0;
  return Math.floor((y * 12 + (m - 1)) / months);
}

/** 周期序号的展示标签 */
export function periodLabelOf(key: number, period: CurvePeriod): string {
  if (period === 'yearly') return String(key);
  if (period === 'quarterly') return `${Math.floor(key / 4)} Q${(key % 4) + 1}`;
  const y = Math.floor(key / 12);
  return `${y}-${String((key % 12) + 1).padStart(2, '0')}`;
}

/**
 * 合并「每日快照（期末累计收益率）」与「交易现金流（当月盈亏）」两条序列
 *
 * ⚠️ 合并而不是二选一：快照必须有行情才能写（11 月行情库停更 ⇒ 无快照），
 * 而现金流只依赖成交记录 ⇒ 当月也能出数。缺快照的周期保留柱、线跳过该点。
 */
export function buildCurveSeries(
  points: HistoryPoint[],
  cashFlow: MonthlyCashFlowPoint[],
  period: CurvePeriod,
  caliber: Caliber,
): CurveSlot[] {
  const byKey = new Map<number, CurveSlot>();
  for (const p of points) {
    const key = periodKeyOf(p.trade_date, period);
    const rawYield = (caliber === 'price' ? p.total_assets_price_yield : p.total_assets_actual_yield) * 100;
    byKey.set(key, {
      key,
      label: periodLabelOf(key, period),
      // 非有限值归一为 `null`（= 该周期无可绘制的有效快照），与「无快照」同一语义：
      // 柱保留、线跳过、页面提示可见。否则 `NaN !== null` 会让提示判断失效（PR #229 review）。
      yieldPct: Number.isFinite(rawYield) ? rawYield : null,
      cashFlow: byKey.get(key)?.cashFlow ?? 0,
    });
  }
  for (const c of cashFlow) {
    const key = periodKeyOf(`${c.month}-01`, period);
    const slot = byKey.get(key);
    if (slot) slot.cashFlow += c.cashFlow;
    else byKey.set(key, { key, label: periodLabelOf(key, period), yieldPct: null, cashFlow: c.cashFlow });
  }
  return [...byKey.values()].sort((a, b) => a.key - b.key);
}

/**
 * 为 `YieldCurve.slotOf` 生成「原始点 → 柱状图槽下标」的映射
 *
 * 约定：返回数组**按传入 `points` 的原始顺序索引**，长度恒等于 `points.length`——
 * 即使某点收益率无效（`YieldCurve` 内部会剔除）也保留其槽下标占位。
 * 这样剔除无效点时只需按 `originalIndex` 取值，柱/线始终对齐；
 * 若把本映射改成「只列有效点」，剔除后索引会整体错位（PR #229 review）。
 */
export function slotOfPoints(points: HistoryPoint[], slots: CurveSlot[], period: CurvePeriod): number[] {
  const indexByKey = new Map<number, number>();
  slots.forEach((s, i) => indexByKey.set(s.key, i));
  return points.map((p) => indexByKey.get(periodKeyOf(p.trade_date, period)) ?? 0);
}

/**
 * 收益曲线空态的「补齐历史快照」按钮
 *
 * 快照平时由 17:02 cron 逐日写入；后端没在跑的日子没有数据 ⇒ 曲线空白。
 * 点按钮调 `POST /api/asset-stat/backfill`（按 as-of 口径重算缺失日，幂等），
 * 成功后由父组件重新拉取 `/asset-stat/history`。
 *
 * ⚠️ **只读视图（收益页）不传 `onBackfilled` → 该按钮不渲染**，曲线保持纯展示。
 */
function BackfillSnapshotButton({ onBackfilled }: { onBackfilled: () => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setNote(null);
    try {
      const res = await api.post('/asset-stat/backfill', { days: 365 });
      if (isOkEnvelope(res.data)) {
        const filled = (res.data.data as { filled?: number } | undefined)?.filled ?? 0;
        setNote(filled > 0 ? `已补齐 ${filled} 天快照` : '近一年无待补齐的日期');
        // 没有补到任何一天就别重拉：重拉会让按钮被 Spinner 替换，
        // 这条「无待补齐日期」的提示反而看不到。
        if (filled > 0) onBackfilled();
      } else {
        setNote((res.data as { message?: string }).message ?? '补齐失败');
      }
    } catch (err) {
      setNote(extractErrorMessage(err, '补齐失败（行情库可能不可用）'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <button
        onClick={() => void run()}
        disabled={busy}
        data-testid="backfill-snapshots"
        style={{
          ...buttonStyle,
          fontSize: TYPO.smallSize,
          padding: '3px 12px',
          opacity: busy ? 0.6 : 1,
        }}
      >
        {busy ? '正在补齐…' : '补齐 365 天历史快照'}
      </button>
      {note && <span style={{ fontSize: TYPO.smallSize, color: COLORS.textMuted }}>{note}</span>}
    </div>
  );
}

/**
 * 纯 SVG 收益曲线（不引第三方图表库）
 *
 * PRD §5.5「收益曲线：月度/季度/年度切换；**悬浮显示具体数值**」——
 * 每个数据点有一个透明命中圆（`fill="transparent"` + `pointerEvents:'all'`），
 * 鼠标移上去显示该点的日期 + 两个口径的收益率（T69 ⑤）。
 */
export function YieldCurve({
  points,
  caliber,
  onBackfilled,
  slotOf,
  slotCount,
}: {
  points: HistoryPoint[];
  caliber: Caliber;
  onBackfilled?: () => void;
  /**
   * 与上方柱状图共用的 x 轴域：`slotCount` = 周期槽总数；
   * `slotOf[k]` = **第 k 个原始点**（`points` 顺序）对应的槽下标（可用 `slotOfPoints` 生成）。
   * 要求 `points` 已按周期分桶（如 `bucketByPeriod`）；若同一槽位仍有多个点，
   * 内部只保留最后一个（与「每期取最后快照」一致），避免 x 坐标重叠。
   * 无效点被内部剔除后仍按原始下标取值，保证柱/线对齐；柱比线多一个周期（当月无快照）时
   * 线也不会自顾自铺满宽度。
   */
  slotOf?: number[];
  slotCount?: number;
}) {
  /** 当前悬浮的数据点下标（null = 未悬浮）*/
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  if (points.length === 0) {
    return (
      <div
        style={{
          color: COLORS.textMuted,
          fontSize: TYPO.smallSize,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <span>暂无历史快照（每天 17:02 自动写入）</span>
        {onBackfilled && <BackfillSnapshotButton onBackfilled={onBackfilled} />}
      </div>
    );
  }
  const W = 640;
  const H = 180;
  const PAD = { top: 12, right: 44, bottom: 24, left: 8 };

  /**
   * 只保留收益率有限的点（T65 兜底 + PR #229 review）：
   * `NaN` / `Infinity` 会经 `Math.max` / `Math.min` 污染整个坐标域，
   * 使 `<path d>` 输出含 `NaN` 的坐标、整张图损坏 —— 仅靠文字兜底 `--` 救不了图形。
   * 过滤后 `values` / `slotOf` / 命中圆统一按 `drawable` 重映射，避免索引错位。
   */
  const drawable = points
    .map((p, originalIndex) => ({
      point: p,
      originalIndex,
      value: (caliber === 'price' ? p.total_assets_price_yield : p.total_assets_actual_yield) * 100,
    }))
    .filter(({ value }) => Number.isFinite(value));

  if (drawable.length === 0) {
    return (
      <div style={{ color: COLORS.textMuted, fontSize: TYPO.smallSize }}>
        收益率数据异常（含非数值），暂无法绘制曲线
      </div>
    );
  }

  /**
   * 同一槽位只保留**最后一个**点（与 `bucketByPeriod`「每期取最后快照」一致）。
   *
   * `YieldCurve` 是公共组件，调用方可能传入未分桶的日频数据（同月/同季/同年多个点
   * 映射到同一槽）。若不去重，这些点共享同一 x 坐标，折线会退化为竖线/单点
   * （`slotOf` 的槽位也会重复）—— PR #229 review。
   */
  const pointBySlot = new Map<number, { point: HistoryPoint; value: number; slot: number }>();
  for (const d of drawable) {
    const slot = slotOf ? (slotOf[d.originalIndex] ?? d.originalIndex) : d.originalIndex;
    // 后到的覆盖先到的：传参顺序即时间顺序时，每期留下最后一天的快照
    pointBySlot.set(slot, { point: d.point, value: d.value, slot });
  }
  const uniquePoints = [...pointBySlot.values()].sort((a, b) => a.slot - b.slot);

  const chartPoints = uniquePoints.map((d) => d.point);
  const values = uniquePoints.map((d) => d.value);
  /** 过滤 + 去重后仍维持与柱状图同一 x 轴域 */
  const chartSlotOf = slotOf ? uniquePoints.map((d) => d.slot) : undefined;

  const max = Math.max(...values, 0);
  const min = Math.min(...values, 0);
  const range = max - min || 1;
  const chartW = W - PAD.left - PAD.right;
  const chartH = H - PAD.top - PAD.bottom;

  const n = slotCount && slotCount > 0 ? slotCount : chartPoints.length;
  const x = (i: number) => {
    const slot = chartSlotOf ? chartSlotOf[i] : i;
    return PAD.left + (n === 1 ? chartW / 2 : (slot / (n - 1)) * chartW);
  };
  const y = (v: number) => PAD.top + ((max - v) / range) * chartH;

  const path = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const zeroY = y(0);
  const last = values[values.length - 1];
  /** T65：数值异常点在进入绘制前已被剔除，这里的 `last` 必有有限值 */
  const color = last >= 0 ? COLORS.textSuccess : COLORS.danger;
  const hovered = hoverIndex !== null ? chartPoints[hoverIndex] : null;

  return (
    <div style={{ position: 'relative' }}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`收益率曲线（${CALIBER_LABEL[caliber]}）`}
        style={{ width: '100%', maxWidth: W, height: 'auto' }}
      >
        <rect x={0} y={0} width={W} height={H} fill={COLORS.headerBg} rx={4} />
        {/* 零轴 */}
        <line
          x1={PAD.left}
          y1={zeroY}
          x2={W - PAD.right}
          y2={zeroY}
          stroke={COLORS.textMuted}
          strokeWidth={1}
          strokeDasharray="4 4"
        />
        {/* 面积 */}
        <path
          d={`${path} L${x(values.length - 1)},${zeroY} L${x(0)},${zeroY} Z`}
          fill={color}
          fillOpacity={0.12}
        />
        {/* 折线 */}
        <path d={path} fill="none" stroke={color} strokeWidth={2} />
        {/* 端点 */}
        <circle cx={x(values.length - 1)} cy={y(last)} r={3.5} fill={color} />
        {/* y 轴刻度 */}
        <text x={W - PAD.right + 6} y={PAD.top + 10} fontSize={10} fill={COLORS.neutral}>
          {Number.isFinite(max) ? `${max.toFixed(1)}%` : '--'}
        </text>
        <text x={W - PAD.right + 6} y={zeroY + 4} fontSize={10} fill={COLORS.neutral}>
          0%
        </text>
        <text x={W - PAD.right + 6} y={H - PAD.bottom} fontSize={10} fill={COLORS.neutral}>
          {Number.isFinite(min) ? `${min.toFixed(1)}%` : '--'}
        </text>
        {/* x 轴首尾日期 */}
        <text x={PAD.left} y={H - 6} fontSize={10} fill={COLORS.neutral}>
          {chartPoints[0].trade_date}
        </text>
        <text x={W - PAD.right} y={H - 6} fontSize={10} fill={COLORS.neutral} textAnchor="end">
          {chartPoints[chartPoints.length - 1].trade_date}
        </text>
        {/*
          命中区（每个数据点一个透明圆）：鼠标移上去显示具体数值。
          ⚠️ `fill="transparent"` + `pointerEvents:'all'` —— `fill="none"` 的元素**不接收指针事件**，
          那样命中区就永远触发不了。
        */}
        {chartPoints.map((p, i) => (
          <circle
            key={`${p.trade_date}-${i}`}
            data-testid={`yield-point-${i}`}
            cx={x(i)}
            cy={y(values[i])}
            r={7}
            fill="transparent"
            style={{ pointerEvents: 'all', cursor: 'crosshair' }}
            onMouseEnter={() => setHoverIndex(i)}
            onMouseLeave={() => setHoverIndex((cur) => (cur === i ? null : cur))}
          />
        ))}
      </svg>
      {hovered && hoverIndex !== null && (
        <div
          data-testid="yield-curve-tooltip"
          style={{
            position: 'absolute',
            left: `${(x(hoverIndex) / W) * 100}%`,
            top: `${(y(values[hoverIndex]) / H) * 100}%`,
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
          <div>{hovered.trade_date}</div>
          <div>价格口径 {fmtPct(hovered.total_assets_price_yield * 100)}</div>
          <div>实际口径 {fmtPct(hovered.total_assets_actual_yield * 100)}</div>
        </div>
      )}
      <div style={{ fontSize: TYPO.smallSize, marginTop: SPACING.gapTight, color }}>
        期末收益率 {last.toFixed(2)}%（{CALIBER_LABEL[caliber]}）
      </div>
    </div>
  );
}

/**
 * 月度「现金流口径」盈亏柱状图
 *
 * 口径说明（与 owner 2026-11-06 决策一致）：当月现金流 = 卖出回款 − 买入支出 + 现金分红。
 * 送股/拆分/调账转入不产生现金流 ⇒ 计 0。柱与线上方共用同一 x 轴域（`slots`），
 * 保证「当月盈亏」和「累计收益率」在同一时间刻度上可对照。
 */
export function PnlBars({ slots }: { slots: CurveSlot[] }) {
  const W = 640;
  const H = 96;
  const PAD = { top: 10, right: 44, bottom: 20, left: 8 };
  const chartW = W - PAD.left - PAD.right;
  const chartH = H - PAD.top - PAD.bottom;

  /**
   * 非有限盈亏一律按 0 参与几何计算（PR #229 review 同类兜底）：
   * 任一 `NaN` 都会让 `Math.max` / `Math.min` 返回 `NaN`，整排柱的坐标随之损坏。
   * 数值本身仍按原样在 `<title>` 中展示（非有限显示 `--`）。
   */
  const barValues = slots.map((s) => (Number.isFinite(s.cashFlow) ? s.cashFlow : 0));
  const max = Math.max(...barValues, 0);
  const min = Math.min(...barValues, 0);
  const range = max - min || 1;
  const zeroY = PAD.top + ((max - 0) / range) * chartH;
  const x = (i: number) => PAD.left + (slots.length === 1 ? chartW / 2 : (i / (slots.length - 1)) * chartW);
  const barW = Math.min(30, Math.max(6, (chartW / Math.max(slots.length, 1)) * 0.5));

  return (
    <div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="当月盈亏柱状图（现金流口径）"
        style={{ width: '100%', maxWidth: W, height: 'auto' }}
      >
        <rect x={0} y={0} width={W} height={H} fill={COLORS.headerBg} rx={4} />
        <line
          x1={PAD.left}
          y1={zeroY}
          x2={W - PAD.right}
          y2={zeroY}
          stroke={COLORS.textMuted}
          strokeWidth={1}
          strokeDasharray="4 4"
        />
        {slots.map((s, i) => {
          const v = barValues[i];
          const yv = PAD.top + ((max - v) / range) * chartH;
          const top = Math.min(yv, zeroY);
          const h = Math.max(1, Math.abs(zeroY - yv));
          return (
            <rect
              key={`${s.key}-bar`}
              data-testid={`pnl-bar-${i}`}
              x={x(i) - barW / 2}
              y={top}
              width={barW}
              height={h}
              fill={v >= 0 ? COLORS.textSuccess : COLORS.danger}
              fillOpacity={0.75}
            >
              <title>{`${s.label}：${Number.isFinite(s.cashFlow) ? s.cashFlow.toFixed(2) : '--'}`}</title>
            </rect>
          );
        })}
        {/* 刻度：max / min 恰为 0（全为 0 或全负/全正）时不重复渲染，避免与零轴标签叠字 */}
        {max > 0 && (
          <text x={W - PAD.right + 6} y={PAD.top + 10} fontSize={10} fill={COLORS.neutral}>
            {max.toFixed(0)}
          </text>
        )}
        <text x={W - PAD.right + 6} y={zeroY + 4} fontSize={10} fill={COLORS.neutral}>
          0
        </text>
        {min < 0 && (
          <text x={W - PAD.right + 6} y={H - PAD.bottom} fontSize={10} fill={COLORS.neutral}>
            {min.toFixed(0)}
          </text>
        )}
        <text x={PAD.left} y={H - 6} fontSize={10} fill={COLORS.neutral}>
          {slots[0]?.label}
        </text>
        <text x={W - PAD.right} y={H - 6} fontSize={10} fill={COLORS.neutral} textAnchor="end">
          {slots[slots.length - 1]?.label}
        </text>
      </svg>
      <div style={{ fontSize: TYPO.smallSize, color: COLORS.textMuted, marginBottom: 4 }}>
        柱：当月盈亏（现金流口径 = 卖出回款 − 买入支出 + 现金分红）
      </div>
    </div>
  );
}
