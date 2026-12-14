import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import { isOkEnvelope } from '../api/envelope';
import { COLORS, RADIUS, TYPO } from '../theme/tokens';
import Spinner from '../components/Spinner';
// 收益曲线与交易复盘页共用同一实现（`components/ReturnCurve.tsx`）：
// 本页只做**只读**展示 —— 不传 `onBackfilled`，故不会渲染「补齐历史快照」入口。
import {
  CALIBER_LABEL,
  PnlBars,
  YieldCurve,
  bucketByPeriod,
  buildCurveSeries,
  slotOfPoints,
  type Caliber,
  type CurvePeriod,
  type HistoryPoint,
  type MonthlyCashFlowPoint,
} from '../components/ReturnCurve';
import { buttonStyle, cardStyle, errorStyle, pageContainerStyle, titleStyle } from './_shared';

/**
 * PortfolioReturn.tsx —— 收益页 `/portfolio/return`（V3.8 T147 · PRD_v3 §3.4.2）
 *
 * 三口径（SDD_v3 §7.3 / §9.5）：
 *   - 总收益大字（总收益率）
 *   - 风险 / 现金分项展开（「钱从哪来」分项可见）
 *   - 费用单独显示（含最低佣金影响）
 *   - 口径说明入口（caliberNote，**必须存在**）
 * 券商维度筛选：?brokerCode= 参数（GET /api/portfolio/return 支持）
 *
 * 收益曲线（2026-12-14 owner 决策）：本页新增**只读**曲线视图，数据与复盘页同源
 * （`/asset-stat/history` + `/asset-stat/monthly-cashflow`），周期/口径切换与复盘页一致；
 * 复盘页保持原样（不迁移、不删减），补齐历史快照的写操作入口仍只在复盘页。
 */

interface ReturnData {
  risk: {
    pnl: number;
    cost: number;
    rate: number;
    realized: number;
    dividend: number;
    fees: number;
    /** 历史累计买入额（含已平仓），与「当前持仓成本」是两个口径 */
    cumulativeBuy: number;
  };
  cash: { pnl: number; cost: number; rate: number; repoInterest: number; cashEtfChange: number };
  total: { pnl: number; cost: number; rate: number; assets: number; invested: number; fees: number };
  caliberNote: string;
}

export default function PortfolioReturn() {
  const [data, setData] = useState<ReturnData | null>(null);
  const [brokers, setBrokers] = useState<string[]>([]);
  const [brokerCode, setBrokerCode] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showNote, setShowNote] = useState(false);
  // 收益曲线（只读）：周期/口径与复盘页一致（PRD §5.5 R2）
  const [curvePeriod, setCurvePeriod] = useState<CurvePeriod>('monthly');
  const [caliber, setCaliber] = useState<Caliber>('price');
  const [history, setHistory] = useState<HistoryPoint[]>([]);
  const [cashFlow, setCashFlow] = useState<MonthlyCashFlowPoint[]>([]);
  const [curveLoading, setCurveLoading] = useState(true);

  useEffect(() => {
    setCurveLoading(true);
    Promise.all([
      api.get('/asset-stat/history', { params: { days: 365 } }),
      api.get('/asset-stat/monthly-cashflow', { params: { months: 12 } }),
    ])
      .then(([h, cf]) => {
        if (isOkEnvelope(h.data)) setHistory(h.data.data ?? []);
        if (isOkEnvelope(cf.data)) setCashFlow(cf.data.data ?? []);
      })
      .catch(() => undefined)
      .finally(() => setCurveLoading(false));
  }, []);

  const curvePoints = useMemo(() => bucketByPeriod(history, curvePeriod), [history, curvePeriod]);
  /**
   * 柱（当月现金流盈亏）+ 线（期末累计收益率）共用的一组周期槽。
   * 槽比线上的点多一个（当月无快照）时，线按 `slotOf` 对齐，不会自己铺满横轴。
   */
  const curveSlots = useMemo(
    () => buildCurveSeries(curvePoints, cashFlow, curvePeriod, caliber),
    [curvePoints, cashFlow, curvePeriod, caliber],
  );
  /**
   * 每个原始快照点对应的槽下标（长度 = `curvePoints.length`），用于柱/线 x 轴对齐。
   * 无效点保留占位、由 `YieldCurve` 内部剔除 —— 不要改成只列有效点（会整体错位）。
   */
  const curveLineSlots = useMemo(
    () => slotOfPoints(curvePoints, curveSlots, curvePeriod),
    [curvePoints, curveSlots, curvePeriod],
  );

  useEffect(() => {
    api
      .get('/broker-import/batches')
      .then((res) => {
        if (isOkEnvelope(res.data)) {
          setBrokers(
            Array.from(
              new Set(
                ((res.data.data as { batches?: Array<{ broker_code: string }> }).batches ?? []).map(
                  (b) => b.broker_code,
                ),
              ),
            ),
          );
        }
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    setLoading(true);
    setError(null);
    api
      .get('/portfolio/return', { params: brokerCode ? { brokerCode } : undefined })
      .then((res) => {
        if (isOkEnvelope(res.data)) setData(res.data.data as ReturnData);
        else setError(String(res.data?.message ?? '加载失败'));
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [brokerCode]);

  return (
    <div style={pageContainerStyle}>
      <h1 style={titleStyle}>收益</h1>

      <div style={{ ...cardStyle, marginBottom: 16 }}>
        <label>
          <span style={{ fontSize: TYPO.smallSize, color: COLORS.textSecondary }}>券商筛选：</span>
          <select
            value={brokerCode}
            onChange={(e) => setBrokerCode(e.target.value)}
            style={{ marginLeft: 8, fontSize: TYPO.smallSize }}
          >
            <option value="">全部</option>
            {brokers.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
        </label>
      </div>

      {loading && <p style={{ color: COLORS.textMuted }}>加载中…</p>}
      {error && <p style={errorStyle}>{error}</p>}

      {data && data.total && data.risk && data.cash && (
        <>
          {/* 总收益大字（PRD §3.4.2：与券商口径一致的主数字） */}
          <div style={{ ...cardStyle, textAlign: 'center', marginBottom: 16 }}>
            <div
              style={{
                fontSize: 32,
                fontWeight: 700,
                color: data.total.rate >= 0 ? COLORS.success : COLORS.danger,
              }}
            >
              {data.total.rate >= 0 ? '+' : ''}
              {data.total.rate}%
            </div>
            <div style={{ fontSize: TYPO.smallSize, color: COLORS.textMuted }}>总收益率（含费用）</div>
            <div style={{ fontSize: TYPO.smallSize, marginTop: 8 }}>
              总资产 {data.total.assets} · 持仓成本合计 {data.total.invested} · 累计费用 {data.total.fees}
            </div>
          </div>

          {/* 分项展开：风险 / 现金（「钱从哪来」，不得只有一个总数） */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
              gap: 12,
              marginBottom: 16,
            }}
          >
            <div style={cardStyle}>
              <h2 style={subtitleStyle}>风险资产</h2>
              <Row label="收益" value={data.risk.pnl} />
              <Row label="当前持仓成本" value={data.risk.cost} />
              <Row label="累计买入（含已平仓）" value={data.risk.cumulativeBuy} />
              <Row label="收益率" value={`${data.risk.rate}%`} />
              <Row label="已实现盈亏" value={data.risk.realized} />
              <Row label="现金分红" value={data.risk.dividend} />
            </div>
            <div style={cardStyle}>
              <h2 style={subtitleStyle}>现金类</h2>
              <Row label="收益" value={data.cash.pnl} />
              <Row label="投入" value={data.cash.cost} />
              <Row label="收益率" value={`${data.cash.rate}%`} />
              <Row label="逆回购利息" value={data.cash.repoInterest} />
              <Row label="货币 ETF 市值变动" value={data.cash.cashEtfChange} />
            </div>
          </div>

          {/* 收益曲线（只读镜像，2026-12-14 owner 决策；写操作入口仍只在复盘页） */}
          <div style={{ ...cardStyle, marginBottom: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <h2 style={{ ...subtitleStyle, flex: 1, margin: 0 }}>收益曲线</h2>
              <div style={{ display: 'flex', gap: 6 }}>
                {(
                  [
                    ['monthly', '月度'],
                    ['quarterly', '季度'],
                    ['yearly', '年度'],
                  ] as [CurvePeriod, string][]
                ).map(([k, label]) => (
                  <button
                    key={k}
                    onClick={() => setCurvePeriod(k)}
                    aria-pressed={curvePeriod === k}
                    style={{
                      padding: '3px 12px',
                      fontSize: TYPO.smallSize,
                      cursor: 'pointer',
                      border: `1px solid ${curvePeriod === k ? COLORS.brand : COLORS.borderMedium}`,
                      borderRadius: RADIUS.sm,
                      background: curvePeriod === k ? COLORS.brand : COLORS.cardBg,
                      color: curvePeriod === k ? COLORS.cardBg : COLORS.textSecondary,
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {/* 双口径切换（Requirements §5.4；与复盘页同一口径定义） */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '8px 0' }}>
              {(
                [
                  ['price', '价格口径'],
                  ['actual', '实际口径'],
                ] as [Caliber, string][]
              ).map(([k, label]) => (
                <button
                  key={k}
                  onClick={() => setCaliber(k)}
                  aria-pressed={caliber === k}
                  style={{
                    ...buttonStyle,
                    fontSize: TYPO.smallSize,
                    padding: '3px 12px',
                    background: caliber === k ? COLORS.brand : COLORS.cardBg,
                    color: caliber === k ? COLORS.cardBg : COLORS.textSecondary,
                    border: `1px solid ${COLORS.borderMedium}`,
                  }}
                >
                  {label}
                </button>
              ))}
              <span style={{ fontSize: TYPO.smallSize, color: COLORS.neutral }}>
                {CALIBER_LABEL[caliber]}
              </span>
            </div>
            {curveLoading ? (
              <Spinner size={16} />
            ) : (
              <div>
                {/* 柱：当月盈亏（现金流口径，含无快照的当月）；线：期末累计收益率 */}
                {curveSlots.length > 0 && <PnlBars slots={curveSlots} />}
                <YieldCurve
                  points={curvePoints}
                  caliber={caliber}
                  slotCount={curveSlots.length}
                  slotOf={curveLineSlots}
                />
                {/* `buildCurveSeries` 已把非有限收益归一为 null；`Number.isFinite` 再兜一层直接脏数据 */}
                {curveSlots.some((s) => !Number.isFinite(s.yieldPct)) && (
                  <div style={{ fontSize: TYPO.smallSize, color: COLORS.textMuted, marginTop: 4 }}>
                    当月暂无每日快照（行情库最后交易日之后无收盘价），累计收益率线止于上一有快照周期；
                    当月盈亏柱直接由成交现金流计算，无需行情。
                  </div>
                )}
              </div>
            )}
            <div style={{ fontSize: TYPO.smallSize, color: COLORS.textMuted, marginTop: 8 }}>
              只读视图：每日快照由 17:02 自动写入；历史快照补齐入口在「交易复盘」页。
            </div>
          </div>

          {/* 口径说明（必须存在，PRD §3.4.2 入口） */}
          <div style={cardStyle}>
            <button
              style={{
                ...buttonStyle,
                padding: 0,
                background: 'transparent',
                color: COLORS.brandLink,
                border: 'none',
                cursor: 'pointer',
              }}
              onClick={() => setShowNote((v) => !v)}
            >
              {showNote ? '隐藏口径说明' : '口径说明'}
            </button>
            {showNote && (
              <p style={{ margin: '8px 0 0', fontSize: TYPO.smallSize, color: COLORS.textSecondary }}>
                {data.caliberNote}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string | number }) {
  return (
    <div
      style={{ display: 'flex', justifyContent: 'space-between', fontSize: TYPO.smallSize, padding: '2px 0' }}
    >
      <span style={{ color: COLORS.textMuted }}>{label}</span>
      <span style={{ color: COLORS.textPrimary }}>{value}</span>
    </div>
  );
}

const subtitleStyle: React.CSSProperties = {
  fontSize: TYPO.cardTitleSize,
  fontWeight: 600,
  margin: '0 0 8px',
};
