/**
 * 条件选股两插件默认参数全史校准 CLI（**只读行情库，不写任何业务库**）
 *
 * 逐交易日 PIT 扫描：对每个采样交易日 T，用真实内置插件在「≤T 的 K 线」上执行，
 * 命中标的按「次日开盘买入、T+1/T+5/T+20 收盘卖出、扣 0.2% 费用、几何超额（sh510300）」
 * 计算前向收益；按 (插件 × 参数组合) 聚合（按日等权均值为主、信号加权为辅）。
 * 选参用训练窗走步口径 + 平台区规则（见 SDD_v3 §10.4.5），脚本只出报告、不自动改默认参数。
 *
 * 已知口径限制（PIT 不可复现项，报告中如实标注）：
 *  - ST/行业/名称为当前快照，本校准主运行 `exclude_st=false`、不按行业过滤；
 *  - 前复权序列以最新复权因子回算（比值口径正确，绝对价位为当前因子口径）；
 *  - 命中数上限 = 插件 `limit`（校准时固定 500），超过者截断（报告 `truncatedDays` 计数）。
 *
 * 用法（在 `apps/backend` 下；`tsx` 不加载 .env.local，须显式给 DUCKDB_PATH）：
 *   $env:DUCKDB_PATH='D:/workspace/InvestAssistantMVP/data/quotes.duckdb'
 *   npx tsx src/cli/stockscanCalibrate.ts --from 2019-01-01 --stride 20 --out ../../docs/audit/stockscan-calibrate-2026-12-14.json
 *   npx tsx src/cli/stockscanCalibrate.ts --from 2025-01-01 --stride 20   # pilot
 *
 * 参数：
 *   --from    起始日期（默认 2019-01-01）      --to      结束日期（默认库内最新交易日）
 *   --stride  采样交易日步长（默认 20）        --plugin  bottom|stable|all（默认 all）
 *   --out     JSON 报告输出路径（可选）        --json    只输出 JSON
 */
import { writeFileSync } from 'node:fs';
import { closeDuckDBInstance, queryDuckDB } from '../db/duckdb.js';
import { batchGetDailyRangeByView, resolveLatestQuoteDate } from '../services/marketData.js';
import { builtinPlugins, type Plugin, type PluginContext } from '../services/pluginEngine.js';
import type { DailyKline } from '@invest/core';

function argOf(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

type Horizon = 1 | 5 | 10 | 20;
const HORIZONS: Horizon[] = [1, 5, 10, 20];
const FEE = 0.002; // 股票往返费率近似（佣金+印花税），与策略有效性口径同量级
const BENCH = 'sh510300';

interface TrialSpec {
  pluginId: string;
  label: string;
  overrides: Record<string, unknown>;
}

interface TrialAgg {
  spec: TrialSpec;
  matched: number;
  scannedDates: number;
  truncatedDays: number;
  perDateExcess: Record<Horizon, number[]>; // 每采样日该日均超额（按日等权）
  signalExcess: Record<Horizon, number[]>; // 逐信号超额（信号加权，基准 sh510300）
  signalAbs: Record<Horizon, number[]>; // 逐信号绝对收益（锚点次日开盘→tH收盘，扣费）
}

function emptyAgg(spec: TrialSpec): TrialAgg {
  return {
    spec,
    matched: 0,
    scannedDates: 0,
    truncatedDays: 0,
    perDateExcess: { 1: [], 5: [], 10: [], 20: [] },
    signalExcess: { 1: [], 5: [], 10: [], 20: [] },
    signalAbs: { 1: [], 5: [], 10: [], 20: [] },
  };
}

function mean(xs: number[]): number {
  return xs.length === 0 ? Number.NaN : xs.reduce((a, b) => a + b, 0) / xs.length;
}
function winRate(xs: number[]): number {
  return xs.length === 0 ? Number.NaN : xs.filter((x) => x > 0).length / xs.length;
}

/** 1 维网格（围绕现行默认）：每维含默认值，去重为 baseline + 各维偏离组合 */
function buildTrials(): TrialSpec[] {
  const trials: TrialSpec[] = [];
  const add = (pluginId: string, label: string, overrides: Record<string, unknown>) =>
    trials.push({ pluginId, label, overrides });
  const oneDim = (pluginId: string, key: string, values: unknown[]) => {
    for (const v of values) add(pluginId, `${key}=${String(v)}`, { [key]: v });
  };

  add('bottom_base_surge', 'baseline(现行默认)', {});
  oneDim('bottom_base_surge', 'minDeclinePct', [10, 20]);
  oneDim('bottom_base_surge', 'maxBaseRangePct', [10, 16]);
  oneDim('bottom_base_surge', 'minBaseVolumeRatio', [2]);
  oneDim('bottom_base_surge', 'minSurgePct', [5, 9]);
  oneDim('bottom_base_surge', 'minSurgeVolumeRatio', [1.5, 2.5]);

  add('no_new_low_volume', 'baseline(现行默认)', {});
  // v2 收紧定义（2026-12-15）：单日爆点倍数 + 收复锚点均价门槛
  oneDim('no_new_low_volume', 'minBurstVolumeRatio', [1.5, 2.5]);
  oneDim('no_new_low_volume', 'minCloseVsAnchorAvgPct', [-3, 2]);
  oneDim('no_new_low_volume', 'minReboundFromAnchorPct', [4]);
  oneDim('no_new_low_volume', 'tolerancePct', [2]);
  oneDim('no_new_low_volume', 'stableDays', [15]);
  oneDim('no_new_low_volume', 'requireHigherLows', [true]);

  // 锤子线：基线 + 两组邻档（下影门槛更严 / 关量能确认）
  add('hammer_reversal', 'baseline(现行默认)', {});
  oneDim('hammer_reversal', 'minLowerShadowRatio', [3]);
  oneDim('hammer_reversal', 'minVolumeRatio', [0]);
  return trials;
}

function defaultParamsOf(plugin: Plugin): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of plugin.paramSchema ?? []) {
    if (f.key === 'symbol' || f.key === 'symbols') continue;
    out[f.key] = f.default;
  }
  return out;
}

interface Panel {
  bars: DailyKline[];
  idxByDate: Map<string, number>;
}

async function loadPanel(from: string, to: string): Promise<Map<string, Panel>> {
  const rows = await queryDuckDB<{ symbol: string }>(
    'SELECT DISTINCT symbol FROM raw_symbol_class WHERE "class" = ? ORDER BY symbol',
    ['stock'],
  );
  const symbols = rows.map((r) => r.symbol).filter((s) => typeof s === 'string' && s.length > 0);
  const fetched = await batchGetDailyRangeByView(new Map([['v_stock_qfq', symbols]]), from, to);
  const panel = new Map<string, Panel>();
  for (const [symbol, bars] of fetched) {
    if (bars.length === 0) continue;
    const idxByDate = new Map<string, number>();
    bars.forEach((b, i) => idxByDate.set(b.date, i));
    panel.set(symbol, { bars, idxByDate });
  }
  return panel;
}

/** 内存 PluginContext：只喂 ≤T 的切片（PIT，无前视） */
function makePitContext(panel: Map<string, Panel>, tradeDate: string): PluginContext {
  const sliceUpTo = (symbol: string, days: number): DailyKline[] => {
    const p = panel.get(symbol);
    if (!p) return [];
    const idx = p.idxByDate.get(tradeDate);
    if (idx === undefined) return [];
    return p.bars.slice(Math.max(0, idx - days + 1), idx + 1);
  };
  return {
    async getDailyKlines(symbol: string, days: number) {
      return sliceUpTo(symbol, days);
    },
    async batchGetDailyKlines(symbols: string[], days: number) {
      const m = new Map<string, DailyKline[]>();
      for (const s of symbols) m.set(s, sliceUpTo(s, days));
      return m;
    },
    calculateRSI: () => [],
    calculateMACD: () => ({ dif: [], dea: [], macd: [] }),
    calculateSMA: () => [],
    calculateBoll: () => ({ upper: [], middle: [], lower: [], pb: [] }),
    positions: () => [],
    cash: 0,
    equity: 0,
    positionsAvailable: false,
  } as unknown as PluginContext;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const from = argOf(argv, '--from') ?? '2019-01-01';
  const toArg = argOf(argv, '--to');
  const stride = Math.max(1, Number(argOf(argv, '--stride') ?? 20));
  const pluginSel = (argOf(argv, '--plugin') ?? 'all').toLowerCase();
  const outPath = argOf(argv, '--out');
  const jsonOnly = argv.includes('--json');

  const to = toArg ?? (await resolveLatestQuoteDate());
  if (!to) {
    console.error('无法确定行情库最新交易日（--to 未指定且库内无数据）');
    process.exit(1);
  }

  const pluginsById = new Map(builtinPlugins.map((p) => [p.id, p]));
  const trials = buildTrials().filter((t) => {
    if (pluginSel === 'all') return true;
    if (pluginSel === 'bottom') return t.pluginId === 'bottom_base_surge';
    if (pluginSel === 'stable') return t.pluginId === 'no_new_low_volume';
    if (pluginSel === 'hammer') return t.pluginId === 'hammer_reversal';
    return true;
  });
  const aggs = new Map<string, TrialAgg>();
  for (const t of trials) aggs.set(`${t.pluginId}|${t.label}`, emptyAgg(t));

  // 基准（沪深300ETF）全程加载（体量小）
  const benchFrom = new Date(Date.parse(`${from}T00:00:00Z`) - 400 * 86_400_000).toISOString().slice(0, 10);
  const benchFetched = await batchGetDailyRangeByView(
    new Map([['v_etf_qfq', [BENCH]]]),
    benchFrom,
    new Date(Date.parse(`${to}T00:00:00Z`) + 45 * 86_400_000).toISOString().slice(0, 10),
  );
  const benchBars = benchFetched.get(BENCH) ?? [];
  const benchIdx = new Map<string, number>();
  benchBars.forEach((b, i) => benchIdx.set(b.date, i));

  const startedAt = Date.now();
  let scannedDatesTotal = 0;
  const dateRows = await queryDuckDB<{ date: string }>(
    'SELECT DISTINCT date FROM raw_kline_daily WHERE date >= ? AND date <= ? ORDER BY date',
    [from, to],
  );
  const allDates = dateRows.map((r) => String(r.date).slice(0, 10));
  const sampled = allDates.filter((_, i) => i % stride === 0);

  // 按自然年分块加载（预热 400 日历日 + 前向 45 日），控制内存
  const years = [...new Set(sampled.map((d) => d.slice(0, 4)))];
  for (const year of years) {
    const yearDates = sampled.filter((d) => d.startsWith(year));
    if (yearDates.length === 0) continue;
    const loadFrom = new Date(Date.parse(`${year}-01-01T00:00:00Z`) - 400 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const loadTo = new Date(Date.parse(`${year}-12-31T00:00:00Z`) + 45 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const panel = await loadPanel(loadFrom, loadTo);

    for (const tradeDate of yearDates) {
      const pool: string[] = [];
      for (const [symbol, p] of panel) {
        if (p.idxByDate.has(tradeDate)) pool.push(symbol);
      }
      if (pool.length === 0) continue;
      scannedDatesTotal++;
      const ctx = makePitContext(panel, tradeDate);
      const benchIdxAt = benchIdx.get(tradeDate);

      for (const spec of trials) {
        const plugin = pluginsById.get(spec.pluginId);
        if (!plugin) continue;
        const agg = aggs.get(`${spec.pluginId}|${spec.label}`)!;
        agg.scannedDates++;
        const params = {
          ...defaultParamsOf(plugin),
          ...spec.overrides,
          days: 250,
          limit: 500,
          symbols: pool.join(','),
        };
        const signals = await plugin.execute(ctx, params);
        const list = Array.isArray(signals) ? signals : [signals];
        if (list.length >= 500) agg.truncatedDays++;
        agg.matched += list.length;

        const perDate: Record<Horizon, number[]> = { 1: [], 5: [], 10: [], 20: [] };
        for (const sig of list) {
          if (sig.signalType === 'HOLD') continue;
          const p = panel.get(sig.symbol);
          if (!p) continue;
          const idx = p.idxByDate.get(tradeDate);
          if (idx === undefined) continue;
          const entryBar = p.bars[idx + 1];
          if (!entryBar || !(entryBar.open > 0) || entryBar.volume <= 0) continue;
          for (const h of HORIZONS) {
            const exitBar = p.bars[idx + h];
            if (!exitBar || !(exitBar.close > 0)) continue;
            const ret = exitBar.close / entryBar.open - 1 - FEE;
            let excess = ret;
            if (benchIdxAt !== undefined) {
              const bEntry = benchBars[benchIdxAt + 1];
              const bExit = benchBars[benchIdxAt + h];
              if (bEntry && bExit && bEntry.open > 0) {
                const bRet = bExit.close / bEntry.open - 1;
                excess = (1 + ret) / (1 + bRet) - 1;
              }
            }
            perDate[h].push(excess);
            agg.signalExcess[h].push(excess);
            agg.signalAbs[h].push(ret);
          }
        }
        for (const h of HORIZONS) {
          if (perDate[h].length > 0) agg.perDateExcess[h].push(mean(perDate[h]));
        }
      }
    }
    if (!jsonOnly) console.log(`[calibrate] ${year} 完成（采样日累计 ${scannedDatesTotal}）`);
  }

  const results = [...aggs.values()].map((a) => {
    const row: Record<string, unknown> = {
      pluginId: a.spec.pluginId,
      label: a.spec.label,
      overrides: a.spec.overrides,
      matched: a.matched,
      scannedDates: a.scannedDates,
      hitsPerDay: a.scannedDates > 0 ? a.matched / a.scannedDates : Number.NaN,
      truncatedDays: a.truncatedDays,
    };
    for (const h of HORIZONS) {
      row[`avgExcess_t${h}_perDate`] = mean(a.perDateExcess[h]);
      row[`avgExcess_t${h}_perSignal`] = mean(a.signalExcess[h]);
      row[`winRateExcess_t${h}`] = winRate(a.signalExcess[h]);
      row[`avgAbs_t${h}_perSignal`] = mean(a.signalAbs[h]);
      row[`winRateAbs_t${h}`] = winRate(a.signalAbs[h]);
      row[`n_t${h}`] = a.signalExcess[h].length;
    }
    return row;
  });

  const report = {
    generatedAt: new Date().toISOString(),
    from,
    to,
    stride,
    sampledDates: sampled.length,
    feeAssumption: FEE,
    benchmark: BENCH,
    notes: [
      'PIT 扫描：每采样日仅喂 ≤T 的 K 线切片；插件 limit 固定 500（truncatedDays 为截断日数）',
      'ST/行业为当前快照不可 PIT，本运行 exclude_st=false 且不按行业过滤',
      '选参须看平台区（邻参不塌）+ 走步训练折；本报告为全窗汇总，留出集纪律见 SDD_v3 §10.4.5',
    ],
    elapsedMs: Date.now() - startedAt,
    results,
  };

  if (outPath) writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');

  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`\n校准扫描完成：${from} ~ ${to}，采样日 ${sampled.length}，耗时 ${report.elapsedMs} ms`);
  console.log('插件                参数组合                              命中/日   n(t5)   超额t5(按日)  超额t20(按日)  超额胜率t5');
  for (const r of results) {
    const f = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(4) : '--');
    console.log(
      [
        String(r.pluginId).padEnd(19),
        String(r.label).padEnd(38),
        String(typeof r.hitsPerDay === 'number' ? r.hitsPerDay.toFixed(1) : '--').padStart(7),
        String(r.n_t5).padStart(8),
        f(r.avgExcess_t5_perDate).padStart(13),
        f(r.avgExcess_t20_perDate).padStart(14),
        f(r.winRateExcess_t5).padStart(12),
      ].join(''),
    );
  }
  if (outPath) console.log(`\n报告已写入 ${outPath}`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDuckDBInstance();
  });
