import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import { isOkEnvelope, type ApiEnvelopeBody } from '../api/envelope';
import { extractErrorMessageOrErrorMessage } from '../api/errors';
import { COLORS, RADIUS, SPACING, TYPO } from '../theme/tokens';
import { titleStyle } from '../theme/styles';
import Spinner from '../components/Spinner';
import SymbolAutocomplete from '../components/SymbolAutocomplete';
import Breadcrumbs from '../components/Breadcrumbs';
import KlineParamPanel from '../components/KlineParamPanel';
import WatchButton from '../components/WatchButton';
import { MOBILE_TABBAR_HEIGHT, useIsMobile } from './_shared';
import {
  buildChartBars,
  parseMetricsJson,
  periodUnit,
  type ChartBar,
  type KlinePeriod,
  type RawBar,
  type SignalMarker,
  type TradeMarker,
} from '../indicators/chartBars';
import {
  DEFAULT_INDICATOR_PARAMS,
  cloneIndicatorParams,
  type IndicatorParams,
} from '../indicators/chartParams';
import type { SubIndicatorKind } from '../components/KlineChart';
import {
  KDJ_LINE_STYLES,
  MACD_LINE_STYLES,
  MA_LINE_STYLES,
  TRADE_BUY_COLOR,
  TRADE_SELL_COLOR,
  TRADE_MIXED_COLOR,
} from '../indicators/chartIndicators';
import {
  mergeOverlaysFromServer,
  type OverlayDraft,
  type OverlaySaveResult,
  type StoredOverlay,
} from '../indicators/klineOverlays';
import type { PatternApiItem } from '../indicators/klinePatterns';

/**
 * K 线页（T70 · 改接 `klinecharts@10.1.0` + 前端算指标；T71 · 指标参数实时生效）
 *
 * ## 本页负责的事
 *
 * 1. **取数**：`GET /api/quote/:symbol/kline?days=&fq=`（🔴 真实路由，见下方「两个必修 bug」）
 * 2. **算指标**（前端）：`buildChartBars` 把 MA/MACD/RSI/KDJ 算好并灌进每根 K 线
 * 3. **画图**：`KlineChart` 组件（`React.lazy` 按需加载，klinecharts 独立 chunk）
 * 4. **代码智能搜索**：代码输入框走 `SymbolAutocomplete`（与交易录入页同源的联想组件）——
 *    输代码 / 中文名 / 拼音均可搜（`GET /api/symbols/search`），选中（点击 / ↑↓+Enter /
 *    唯一命中自动确认）即加载，手输完整代码按回车或点「加载」亦可
 *
 * ## 🔴 T71：指标参数实时生效（零网络请求）
 *
 * ```
 * 参数面板改参数 ──▶ setParams ──▶ useMemo 重算 bars（复用已加载的原始日线）
 *                                    └─▶ KlineChart 收到新 bars
 *                                         └─▶ overrideIndicator 重算指标 + 重绘（**不取数**）
 * ```
 *
 * ⇒ **取数只由「标的 / 复权 / 天数 / 周期」触发**；改参数**不发任何请求**
 *    （PRD §5.2「零网络请求」+ §6.3「重绘 ≤ 300ms」）。
 *
 * ## 🔴 两个必修 bug（T70 前 Wave 3 agent 实测发现）
 *
 * | # | 现象 | 根因 | 修法 |
 * |---|---|---|---|
 * | 1 | **K 线页必然「加载失败」** | 旧代码请求 `/kline/${symbol}` —— **该路由不存在**（真实路由是 `GET /api/quote/:symbol/kline`） | 本文件改为 `/quote/${symbol}/kline`（`api` 实例的 `baseURL` 是 `/api`）|
 * | 2 | 从「标的详情 Modal」的 `/kline?symbol=xxx` 跳过来**仍显示默认 sh600000** | 旧代码**不读 `?symbol=`** | 本文件用 `useSearchParams()` 消费 `?symbol=` |
 *
 * ## 🔴 T73：信号指标明细**随 K 线一起下发**（省一次网络往返）
 *
 * ```
 * GET /api/quote/:symbol/kline
 *   └─ data.signals[] 每项带 metrics_json（原始 JSON 字符串 | null）
 *        └─▶ parseMetricsJson ──▶ SignalMarker.metrics ──▶ hover 面板的「指标明细」行
 * ```
 *
 * ⚠️ **T70 时代**因为后端不下发 `metrics_json`，本页额外请求了一次
 *    `GET /api/signal?asset_code=&page_size=200` 来补明细 ⇒ **两次往返**。
 *    后端补齐下发后，本次补取**已删除**（本页**只发一次** K 线请求）。
 *
 * ## 复权口径（F-K1）
 *
 * 后端白名单是**四值** `qfq | bfq | hfq | raw`（`routes/kline.ts`），
 * 本页按 PRD §5.2「用户可切换不复权/前复权/后复权」暴露 **3 个选项**：
 *
 * | 选项 | 参数 | 后端视图（stock / etf）|
 * |---|---|---|
 * | 前复权 | `qfq` | `v_stock_qfq` / `v_etf_qfq` |
 * | 后复权 | `hfq` | `v_stock_hfq` / `v_etf_hfq` |
 * | 不复权 | `bfq` | `v_stock_bfq` / `v_etf_bfq` |
 *
 * ⚠️ 第四个白名单值 `raw`（`raw_kline_daily`）与 `bfq` 等价，**本页不用它** ——
 *    `bfq` 走 `v_*` 视图族，ETF/指数才能正确路由到 `v_etf_*`（F-K10 回归点）。
 */

/** 🔴 图表组件按需加载 —— klinecharts 单独成 chunk，首屏不下载（SDD §2.12.5）*/
const KlineChart = lazy(() => import('../components/KlineChart'));

/** 默认标的 */
const DEFAULT_SYMBOL = 'sh600000';

/** 复权口径选项（后端白名单 qfq | bfq | hfq | raw 的其中三个）*/
const FQ_OPTIONS: ReadonlyArray<{ value: 'qfq' | 'hfq' | 'bfq'; label: string }> = [
  { value: 'qfq', label: '前复权' },
  { value: 'hfq', label: '后复权' },
  { value: 'bfq', label: '不复权' },
];

/** 时间范围（回溯天数）*/
const DAY_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 60, label: '近60日' },
  { value: 120, label: '近120日' },
  { value: 250, label: '近1年' },
  { value: 500, label: '近500日' },
];

/** K 线周期（日 / 周 / 月）*/
const PERIOD_OPTIONS: ReadonlyArray<{ value: KlinePeriod; label: string }> = [
  { value: 'day', label: '日K' },
  { value: 'week', label: '周K' },
  { value: 'month', label: '月K' },
];

/** 副图类型（MACD / RSI / KDJ）*/
const SUB_OPTIONS: ReadonlyArray<{ value: SubIndicatorKind; label: string }> = [
  { value: 'macd', label: 'MACD' },
  { value: 'rsi', label: 'RSI' },
  { value: 'kdj', label: 'KDJ' },
];

/**
 * 副图颜色图例（类 MA 图例）：颜色一律取指标样式数组本身（单一真相源，
 * 与图上画线/画柱的颜色保证一致）；RSI 单线无多色含义，不设图例。
 */
interface SubLegendItem {
  label: string;
  color: string;
  kind: 'line' | 'bar';
}
const SUB_LEGENDS: Record<SubIndicatorKind, ReadonlyArray<SubLegendItem>> = {
  macd: [
    { label: 'DIF', color: MACD_LINE_STYLES[0]?.color ?? COLORS.difLine, kind: 'line' },
    { label: 'DEA', color: MACD_LINE_STYLES[1]?.color ?? COLORS.deaLine, kind: 'line' },
    { label: '正柱', color: COLORS.macdBarPos, kind: 'bar' },
    { label: '负柱', color: COLORS.macdBarNeg, kind: 'bar' },
  ],
  rsi: [],
  kdj: [
    { label: 'K', color: KDJ_LINE_STYLES[0]?.color ?? COLORS.ma5, kind: 'line' },
    { label: 'D', color: KDJ_LINE_STYLES[1]?.color ?? COLORS.ma10, kind: 'line' },
    { label: 'J', color: KDJ_LINE_STYLES[2]?.color ?? COLORS.ma20, kind: 'line' },
  ],
};

/** 后端 K 线接口的响应体（envelope 内层）*/
interface KlineApiResponse {
  code?: number | string;
  message?: string;
  data?: {
    symbol: string;
    fq: string;
    symbolClass?: string;
    klines?: RawBar[];
    signals?: Array<{
      trade_date: string;
      direction: string;
      label: string;
      strength: number | null;
      plugin_id: string;
      metrics_json?: string | null;
    }>;
    trades?: Array<{
      id: number;
      trade_date: string;
      trade_time: string | null;
      trade_type: string;
      marker_type: TradeMarker['marker_type'];
      quantity: number;
      price: number;
      adj_price: number;
    }>;
  };
}

/** 周/月 K 需要更多的日线才能聚合成足够的柱子 */
function fetchDaysFor(days: number, period: KlinePeriod): number {
  const factor = period === 'day' ? 1 : period === 'week' ? 5 : 21;
  return Math.min(500, Math.max(10, days * factor));
}

export default function Kline() {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlSymbol = searchParams.get('symbol') ?? '';

  const [symbolInput, setSymbolInput] = useState(urlSymbol || DEFAULT_SYMBOL);
  const [symbol, setSymbol] = useState(urlSymbol || DEFAULT_SYMBOL);
  /** 当前标的的**名称**（来自现有标的元数据接口 `GET /api/symbols/search`，不新增数据源）*/
  const [symbolName, setSymbolName] = useState<string | null>(null);
  const [fq, setFq] = useState<'qfq' | 'hfq' | 'bfq'>('qfq');
  const [days, setDays] = useState(120);
  const [period, setPeriod] = useState<KlinePeriod>('day');
  const [showMa, setShowMa] = useState(true);
  /** T152：交易标记开关（默认开） */
  const [showTrades, setShowTrades] = useState(true);
  const [subIndicator, setSubIndicator] = useState<SubIndicatorKind>('macd');
  /** 🔴 T71：指标参数（改参数 → 即时重绘，**零网络请求**）*/
  const [params, setParams] = useState<IndicatorParams>(() => cloneIndicatorParams(DEFAULT_INDICATOR_PARAMS));

  /** 移动端：图表更矮 + 底部给固定 TabBar 留出空间（旧实现遗留的老坑）*/
  const isMobile = useIsMobile();

  /** 后端下发的**原始日线**（指标由前端算 —— T71 改参数时基于它重算，不再取数）*/
  const [rawBars, setRawBars] = useState<RawBar[]>([]);
  /** 信号标记 */
  const [signals, setSignals] = useState<SignalMarker[]>([]);
  /** T152：K 线窗口内交易标记 */
  const [trades, setTrades] = useState<TradeMarker[]>([]);
  /** 手工画线：当前标的 + 周期已持久化的标注（仅**不复权（bfq）**口径加载）*/
  const [overlays, setOverlays] = useState<StoredOverlay[]>([]);
  /** 手工画线加载失败的提示（不影响 K 线本身）*/
  const [overlayError, setOverlayError] = useState<string | null>(null);
  /**
   * 本次加载窗口内已删除的标注 id
   *
   * 加载请求是异步的：用户可能在请求飞行途中删掉一条，服务端返回的旧快照仍带着它。
   * 用这个集合在应用返回结果时排除，避免「删掉的被刷回来」。
   * 每轮加载开始时清空 —— 服务端已软删除，新一轮快照不会再包含它。
   */
  const deletedOverlayIdsRef = useRef<Set<number>>(new Set());
  /** 形态标注（后端按 qfq 日线识别；前端只按当前周期映射绘制，无形态时为空数组）*/
  const [patterns, setPatterns] = useState<PatternApiItem[]>([]);
  /** 取数次数（每次成功加载 +1）—— 参与数据指纹，保证新数据一定重新灌进图表 */
  const [loadSeq, setLoadSeq] = useState(0);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** 行情写窗口（tdx2db 正在写库）—— K线请求失败时保留已有数据并轻量提示 */
  const [quoteWritingNotice, setQuoteWritingNotice] = useState<string | null>(null);
  /** 当前 rawBars 所属标的（写窗口失败时只有同标的才保留，避免串标的） */
  const loadedSymbolRef = useRef<string | null>(null);
  /** rawBars 的镜像 ref（写窗口失败时判断是否已有可保留的 K线） */
  const rawBarsRef = useRef<RawBar[]>([]);
  useEffect(() => {
    rawBarsRef.current = rawBars;
  }, [rawBars]);

  /**
   * 「标的意图」序号 —— 裸码解析的两条异步落点路径（URL 同步 effect / `applySymbol` 提交）
   * 与用户每次键入都推进它；异步回调回来时序号已变即放弃写状态。
   * 此前两条路径各有守卫（effect 的 `cancelled`、提交的 `applySeqRef`）但互不感知：
   * 解析在途时用户键入新代码或点新链接，旧结果回来仍会经 `setSymbolInput/setSymbol` 覆盖最新状态
   * （提交路径甚至会把 URL 写回旧代码）。统一到同一序号后三方互斥。
   */
  const symbolIntentSeqRef = useRef(0);

  /**
   * 裸 6 位码解析（用户输代码时不会带 sh/sz/bj 前缀）：查 `/symbols/search` 取精确 code6 命中的带前缀代码。
   * 后端搜索对裸码本就是精确匹配（`symbolDict.ts` 的 code6 分支）⇒ 唯一命中即权威结果，不在前端复制
   * 市场前缀启发式规则（920xxx 北交所等段落靠规则易错）。查不到唯一命中时原样返回裸码 ——
   * 后端 `normalizeAssetCode` 还会兜底（字典/启发式），实在不行才 400 报错并由页面展示。
   */
  const resolveBareCode = useCallback(async (code6: string): Promise<string> => {
    try {
      const res = await api.get('/symbols/search', { params: { q: code6 } });
      const rows =
        isOkEnvelope(res.data) && Array.isArray(res.data.data)
          ? (res.data.data as Array<{ symbol?: unknown; code6?: unknown }>)
          : [];
      const exact = rows.filter(
        (r) =>
          (typeof r.code6 === 'string' && r.code6 === code6) ||
          (typeof r.symbol === 'string' && r.symbol.toLowerCase().endsWith(code6)),
      );
      const hit = exact.length === 1 ? exact[0].symbol : undefined;
      if (typeof hit === 'string' && hit) return hit.toLowerCase();
    } catch {
      /* 查询失败 → 原样返回，交给后端兜底/报错 */
    }
    return code6;
  }, []);

  /**
   * URL 里的 `?symbol=` 变化（从标的详情 Modal 跳进来）→ 同步到输入框与当前标的
   *
   * ⚠️ 这就是「必修 bug ②」的修复点：旧实现完全不读 query，
   *    导致 `/kline?symbol=sh600519` 仍然显示默认的 sh600000。
   *    裸码直链（`?symbol=600000`）同样先解析成带前缀代码再同步状态。
   */
  useEffect(() => {
    if (!urlSymbol) return;
    let cancelled = false;
    // 与 applySymbol / 键入共用意图序号：URL 同步本身也是一次新意图，作废在途的旧提交解析
    const seq = ++symbolIntentSeqRef.current;
    const target = urlSymbol.trim().toLowerCase();
    void (async () => {
      const next = /^\d{6}$/.test(target) ? await resolveBareCode(target) : target;
      if (cancelled || seq !== symbolIntentSeqRef.current) return;
      setSymbolInput(next);
      setSymbol(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [urlSymbol, resolveBareCode]);

  /** 取数：K 线（**含信号指标明细** `metrics_json` —— T73 起随 K 线一并下发）*/
  const load = useCallback(
    async (target: string, fqParam: 'qfq' | 'hfq' | 'bfq', dayCount: number) => {
      if (!target) return;
      setLoading(true);
      setErr(null);
      try {
        const res = await api.get<KlineApiResponse>(`/quote/${target}/kline`, {
          params: { days: fetchDaysFor(dayCount, period), fq: fqParam },
        });
        const body = res.data;
        if (!isOkEnvelope(body) || !body.data) {
          setErr(body.message ?? '加载失败');
          setRawBars([]);
          setSignals([]);
          return;
        }

        const raw = Array.isArray(body.data.klines) ? body.data.klines : [];
        const klineSignals = Array.isArray(body.data.signals) ? body.data.signals : [];
        const klineTrades = Array.isArray(body.data.trades) ? body.data.trades : [];

        // 🔴 T73：信号指标明细（`metrics_json`）**由 K 线接口一并下发**
        //    ⇒ 不再单独请求 `/api/signal` 补取（省一次网络往返）。
        //
        //    ⚠️ 后端下发的是**原始 JSON 字符串**（`string | null`）；
        //       无指标时是**库的 NULL**（不是字符串 `'null'`）⇒ 交给 `parseMetricsJson` 统一处理
        //       （字符串 / 对象 / 脏数据都吃，解析失败一律降级为 `null`，不炸整页）。
        const signalMarkers: SignalMarker[] = klineSignals.map((s) => ({
          trade_date: s.trade_date,
          direction: s.direction,
          label: s.label,
          strength: s.strength ?? null,
          plugin_id: s.plugin_id,
          metrics: parseMetricsJson(s.metrics_json),
        }));

        const tradeMarkers: TradeMarker[] = klineTrades.map((t) => ({
          id: t.id,
          trade_date: t.trade_date,
          trade_time: t.trade_time,
          trade_type: t.trade_type,
          marker_type: t.marker_type,
          quantity: t.quantity,
          price: t.price,
          adj_price: t.adj_price,
        }));

        // 🔴 T71：这里只存**原始日线 + 信号**，指标由前端按当前参数算
        //    （`bars` 是 `useMemo` 派生值 ⇒ 改参数不需要重新取数）
        setRawBars(raw);
        setSignals(signalMarkers);
        setTrades(tradeMarkers);
        setLoadSeq((n) => n + 1);
        loadedSymbolRef.current = target;
        setQuoteWritingNotice(null);
      } catch (e) {
        const message = extractErrorMessageOrErrorMessage(e);
        let writing = false;
        try {
          const statusRes = await api.get('/market/latest-date');
          const payload = statusRes.data as unknown as {
            data?: { date?: string | null; quoteWriting?: boolean };
          } | null;
          writing = payload?.data?.quoteWriting === true;
        } catch {
          writing = false;
        }
        if (writing) {
          const preserved = loadedSymbolRef.current === target && rawBarsRef.current.length > 0;
          setQuoteWritingNotice(
            preserved ? '行情更新中，当前展示已有 K 线' : '行情更新中，K线详情更新后可查看',
          );
          setErr(null);
          if (loadedSymbolRef.current !== target) {
            setRawBars([]);
            setSignals([]);
            setTrades([]);
          }
          return;
        }
        setQuoteWritingNotice(null);
        setErr('请求失败: ' + message);
        setRawBars([]);
        setSignals([]);
        setTrades([]);
      } finally {
        setLoading(false);
      }
    },
    [period],
  );

  // 标的 / 复权 / 天数 / 周期变化 → 重新取数并重算指标
  useEffect(() => {
    void load(symbol, fq, days);
  }, [load, symbol, fq, days]);

  /**
   * 标的名称（图表标题区展示 `sh600000 浦发银行`）
   *
   * 数据来自**现有的标的元数据接口** `GET /api/symbols/search?q=<symbol>`
   * （页面搜索建议用的是同一个接口，不新造数据源 / 不新增后端字段）。
   * 名称只是可选展示 ⇒ 请求失败或没有精确匹配时静默回退为「只显示代码」。
   */
  useEffect(() => {
    let cancelled = false;
    const target = symbol.trim().toLowerCase();
    setSymbolName(null);
    if (!target) return;

    void (async () => {
      try {
        const res = await api.get<ApiEnvelopeBody>('/symbols/search', { params: { q: target } });
        if (cancelled) return;
        const rows =
          isOkEnvelope(res.data) && Array.isArray(res.data.data)
            ? (res.data.data as Array<{ symbol?: unknown; name?: unknown }>)
            : [];
        const exact = rows.find((row) => String(row.symbol ?? '').toLowerCase() === target);
        const name = typeof exact?.name === 'string' && exact.name !== '' ? exact.name : null;
        setSymbolName(name);
      } catch {
        // 名称是增强信息：失败不影响图表本身
        if (!cancelled) setSymbolName(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [symbol]);

  /**
   * 手工画线：按「当前标的 + 周期」加载已持久化的标注
   *
   * 🔒 复权口径写死 **不复权（bfq）**：前复权会在除权日改写历史价格，导致已画的线漂移，
   *    故非 bfq 时既不加载也不允许绘制（`KlineChart` 的 `overlaysEnabled` 同为 false）。
   */
  useEffect(() => {
    let cancelled = false;
    // 新一轮加载 ⇒ 之前的删除已被服务端软删除，旧集合不再需要
    deletedOverlayIdsRef.current = new Set<number>();
    if (fq !== 'bfq') {
      setOverlays([]);
      setOverlayError(null);
      return () => {
        cancelled = true;
      };
    }

    void (async () => {
      try {
        const res = await api.get<ApiEnvelopeBody>('/kline-overlays', {
          params: { symbol, period },
        });
        if (cancelled) return;
        const rows =
          isOkEnvelope(res.data) && Array.isArray(res.data.data) ? (res.data.data as StoredOverlay[]) : [];
        // 🔴 按 id 合并，不用整体覆盖：请求飞行途中用户可能新增 / 删除，
        //    直接覆盖会让新增消失、删除被刷回来（见 PR review 的并发竞态）。
        setOverlays((prev) =>
          mergeOverlaysFromServer(rows, prev, {
            symbol,
            period,
            deletedIds: deletedOverlayIdsRef.current,
          }),
        );
        setOverlayError(null);
      } catch (e) {
        if (cancelled) return;
        setOverlays([]);
        setOverlayError('画线加载失败: ' + extractErrorMessageOrErrorMessage(e));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [symbol, period, fq]);

  /**
   * K 线形态标注：按「当前标的 + 周期」取数据（**后端算、前端只画**）
   *
   * - 后端一律按 **qfq 日线**识别（设计文档 §2）；前端按当前周期把形态日期映射到桶，
   *   几何价格取当前图表自己的 bar ⇒ 周/月与复权切换都不会漂移
   * - 取数天数与 K 线主请求一致（`fetchDaysFor`），避免形态落在图表窗口之外
   * - 形态只是增强信息 ⇒ 请求失败静默清空，不影响 K 线本身
   */
  useEffect(() => {
    let cancelled = false;
    const target = symbol.trim().toLowerCase();
    if (!target) {
      setPatterns([]);
      return () => {
        cancelled = true;
      };
    }

    void (async () => {
      try {
        const res = await api.get<ApiEnvelopeBody>(`/quote/${target}/patterns`, {
          params: { days: fetchDaysFor(days, period) },
        });
        if (cancelled) return;
        const body = res.data;
        const rows =
          isOkEnvelope(body) &&
          body.data !== null &&
          typeof body.data === 'object' &&
          Array.isArray((body.data as { patterns?: unknown }).patterns)
            ? ((body.data as { patterns: PatternApiItem[] }).patterns ?? [])
            : [];
        setPatterns(rows);
      } catch {
        if (!cancelled) setPatterns([]);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [symbol, days, period]);

  /**
   * 🔴 T71：指标 + 周期聚合的**派生值**
   *
   * 参数一变 → 这里重算 → 新的 `bars` 传给图表 → 图表只重算指标、**不取数**。
   */
  const bars = useMemo<ChartBar[]>(
    () => buildChartBars(rawBars, period, signals, params, trades, patterns),
    [rawBars, period, signals, params, trades, patterns],
  );

  /**
   * 原始数据指纹（T71）
   *
   * ⚠️ **只有它变了才重新取数**（`resetData`）；
   *    指标参数变了但它没变 ⇒ 图表**不碰数据加载器** ⇒ 零网络请求。
   */
  const dataSignature = useMemo(
    () => [symbol, fq, days, period, loadSeq, rawBars.length].join('|'),
    [symbol, fq, days, period, loadSeq, rawBars.length],
  );

  /**
   * 提交标的代码（加载图表 + 写回 URL）。
   * `raw` 供智能搜索选中时直接传入候选代码 —— 此时 `symbolInput` state 尚未更新，
   * 读它会拿到旧输入（选中的股票还没填进去就被当成旧代码加载）。
   *
   * 裸 6 位码（用户不会带 sh/sz/bj 前缀）：先经 {@link resolveBareCode} 解析成带前缀代码再提交，
   * 保证输入框 / 面包屑 / 自选 / 画线等处的状态与全站口径一致（带前缀）。
   * 覆盖「回车先于联想防抖完成」「直接点加载按钮」两种绕过自动确认的路径。
   */
  const applySymbol = useCallback(
    async (raw?: string) => {
      const trimmed = (raw ?? symbolInput).trim().toLowerCase();
      if (!trimmed) return;
      const seq = ++symbolIntentSeqRef.current;
      const next = /^\d{6}$/.test(trimmed) ? await resolveBareCode(trimmed) : trimmed;
      // 已有更新的意图（再次提交 / 键入新代码 / 点新链接）取代本次 ⇒ 放弃写状态与 URL
      if (seq !== symbolIntentSeqRef.current) return;
      // 格式校验（与后端路由正则同口径）：不合法不发请求、不切标的 —— 当前图表原样保留，只在控制行提示。
      // （此前直接提交 → 后端 400 且 load 失败路径清空 bars，好图表被一条输错的代码冲掉）
      if (!/^(sh|sz|bj)\d{6}$/.test(next)) {
        setErr(
          `代码格式不正确：请输入 6 位裸码（如 600000）或带市场前缀的代码（如 sh600000 / sz000001 / bj920001）`,
        );
        return;
      }
      if (next !== trimmed) setSymbolInput(next);
      setSymbol(next);
      // 把标的写回 URL —— 便于分享 / 刷新保持
      setSearchParams({ symbol: next }, { replace: true });
    },
    [symbolInput, resolveBareCode, setSearchParams],
  );

  /** 手工画线：保存新标注（落点校验已由 `KlineChart` 在保存前完成）*/
  const handleCreateOverlay = useCallback(async (draft: OverlayDraft): Promise<OverlaySaveResult> => {
    try {
      const res = await api.post<ApiEnvelopeBody>('/kline-overlays', draft);
      if (isOkEnvelope(res.data) && res.data.data) {
        const saved = res.data.data as StoredOverlay;
        setOverlays((prev) => [...prev, saved]);
        setOverlayError(null);
        return { ok: true, id: Number(saved.id) };
      }
      return { ok: false, message: res.data?.message ?? '画线保存失败' };
    } catch (e) {
      return { ok: false, message: extractErrorMessageOrErrorMessage(e) };
    }
  }, []);

  /** 手工画线：删除标注（后端软删除，前端同步列表）*/
  const handleDeleteOverlay = useCallback(async (id: number): Promise<OverlaySaveResult> => {
    try {
      const res = await api.delete<ApiEnvelopeBody>(`/kline-overlays/${id}`);
      if (!isOkEnvelope(res.data)) {
        return { ok: false, message: res.data?.message ?? '删除画线失败' };
      }
      setOverlays((prev) => prev.filter((item) => Number(item.id) !== id));
      // 记入本轮的删除集合：加载快照若还带着它，应用返回结果时会被排除
      deletedOverlayIdsRef.current.add(id);
      return { ok: true };
    } catch (e) {
      return { ok: false, message: extractErrorMessageOrErrorMessage(e) };
    }
  }, []);

  return (
    <div style={{ fontFamily: TYPO.fontFamily }}>
      {/*
        T76 ⑦（Wave 7 卡 5）：整页标题必须是 **`<h1>`** ——
        此前是 `<h2>`，真浏览器 axe 的 `page-has-heading-one`（moderate）会判本页无 h1。
        样式沿用全站统一的 `titleStyle`（`theme/styles.ts`，24px/700）。
      */}
      {/* 紧凑化：本页标题间距收窄，让图表尽量靠近屏幕左上角（h1 语义不变） */}
      <h1 style={{ ...titleStyle, marginBottom: SPACING.gapTight }}>K 线图</h1>
      {/* T79 ④：深层页面的面包屑（祖先可点击，当前标的为末项）；
          名称紧邻面包屑末项的代码显示（放大字号），后面跟自选按钮——不再右对齐到行尾 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: SPACING.gapBase,
          flexWrap: 'wrap',
        }}
      >
        <Breadcrumbs
          items={[{ label: '仪表盘', to: '/' }, { label: 'K线图', to: '/kline' }, { label: symbol }]}
        />
        {/* 标的名称 + 自选按钮（代码已在左侧面包屑末项显示，这里不重复；
            名称来自现有标的元数据接口，取不到时只显示自选按钮。字号放大到 h2 与代码同行可读） */}
        <div
          data-testid="kline-symbol-title"
          style={{
            display: 'flex',
            alignItems: 'baseline',
            gap: SPACING.gapTight,
            marginBottom: SPACING.gapBase,
            color: COLORS.textPrimary,
          }}
        >
          {symbolName && (
            <span style={{ fontSize: TYPO.h2Size, fontWeight: TYPO.h2Weight, color: COLORS.textPrimary }}>
              {symbolName}
            </span>
          )}
          {/* 加入 / 移除自选（跨页面共享的 useWatchStore；已自选时按钮变「已自选 ✓」可点击移除） */}
          <span style={{ marginLeft: SPACING.gapBase, display: 'inline-flex' }}>
            <WatchButton assetCode={symbol} compact />
          </span>
        </div>
      </div>

      <div
        style={{
          display: 'flex',
          gap: 12,
          alignItems: 'center',
          marginBottom: SPACING.gapTight,
          flexWrap: 'wrap',
        }}
      >
        {/*
          T63：`<label htmlFor>` + 控件 `id` 的「兄弟」结构（便于读屏与自动化按标签定位）。
        */}
        <div style={{ display: 'flex', alignItems: 'center', gap: SPACING.gapTight }}>
          <label htmlFor="kline-input-symbol" style={{ fontSize: TYPO.bodySize }}>
            代码：
          </label>
          {/*
            代码智能搜索（与交易录入页同源）：输代码 / 中文名 / 拼音 → 联想下拉；
            选中即加载（onSelect），无高亮时回车直接加载手输代码（onKeyDown）。
          */}
          <div style={{ width: 220, maxWidth: '70vw' }}>
            <SymbolAutocomplete
              id="kline-input-symbol"
              value={symbolInput}
              onChange={(v) => {
                // 每次键入都是一次新意图：推进序号，作废在途的裸码解析结果（URL 同步/回车提交），
                // 防止慢到的旧解析回填覆盖用户正在输入的内容
                symbolIntentSeqRef.current++;
                setSymbolInput(v);
              }}
              onSelect={(opt) => void applySymbol(opt.symbol)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void applySymbol();
              }}
            />
          </div>
        </div>
        <div>
          <label htmlFor="kline-select-fq" style={{ fontSize: TYPO.bodySize }}>
            复权方式：
          </label>
          <select
            id="kline-select-fq"
            value={fq}
            onChange={(e) => setFq(e.target.value as 'qfq' | 'hfq' | 'bfq')}
            style={{
              marginLeft: SPACING.gapTight,
              padding: '4px 8px',
              border: `1px solid ${COLORS.borderMedium}`,
              borderRadius: RADIUS.sm,
            }}
          >
            {FQ_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="kline-select-period" style={{ fontSize: TYPO.bodySize }}>
            K线周期：
          </label>
          <select
            id="kline-select-period"
            value={period}
            onChange={(e) => setPeriod(e.target.value as KlinePeriod)}
            style={{
              marginLeft: SPACING.gapTight,
              padding: '4px 8px',
              border: `1px solid ${COLORS.borderMedium}`,
              borderRadius: RADIUS.sm,
            }}
          >
            {PERIOD_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="kline-select-days" style={{ fontSize: TYPO.bodySize }}>
            时间范围：
          </label>
          <select
            id="kline-select-days"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            style={{
              marginLeft: SPACING.gapTight,
              padding: '4px 8px',
              border: `1px solid ${COLORS.borderMedium}`,
              borderRadius: RADIUS.sm,
            }}
          >
            {DAY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input
            id="kline-checkbox-ma"
            type="checkbox"
            checked={showMa}
            onChange={(e) => setShowMa(e.target.checked)}
          />
          <label htmlFor="kline-checkbox-ma" style={{ fontSize: TYPO.bodySize }}>
            {/* ⚠️ 标签里带**当前周期**（周期可编辑 —— T71），默认即 MA(5/10/20/60) */}
            显示 MA({params.ma.periods.join('/')})
          </label>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input
            id="kline-checkbox-trades"
            data-testid="kline-trades-toggle"
            type="checkbox"
            checked={showTrades}
            onChange={(e) => setShowTrades(e.target.checked)}
          />
          <label htmlFor="kline-checkbox-trades" style={{ fontSize: TYPO.bodySize }}>
            交易点
          </label>
        </div>
        <button
          onClick={() => void applySymbol()}
          disabled={loading}
          aria-busy={loading}
          style={{
            padding: '6px 20px',
            background: loading ? COLORS.textMuted : COLORS.brand,
            color: COLORS.cardBg,
            border: 'none',
            borderRadius: RADIUS.sm,
            cursor: loading ? 'not-allowed' : 'pointer',
          }}
        >
          {loading ? '加载中...' : '加载'}
        </button>
        {err && (
          <span data-testid="kline-error" style={{ color: COLORS.danger, fontSize: TYPO.smallSize }}>
            {err}
          </span>
        )}
        {quoteWritingNotice && (
          <span data-testid="kline-quote-writing" style={{ color: COLORS.warning, fontSize: TYPO.smallSize }}>
            {quoteWritingNotice}
          </span>
        )}
      </div>

      {/* MA 图例与交易点图例合并为同一行（控制行下方）：开关打开且有数据/交易时显示；
          两组图例同容器同行排布，避免各占控制行一段导致的换行错位 */}
      {((showMa && bars.length > 0) || (showTrades && trades.length > 0)) && (
        <div
          data-testid="kline-main-legends"
          style={{
            display: 'flex',
            gap: SPACING.gapLoose,
            flexWrap: 'wrap',
            alignItems: 'center',
            marginBottom: SPACING.gapTight,
          }}
        >
          {showMa && bars.length > 0 && (
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
              {params.ma.periods.map((p, i) => (
                <span key={p} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <span
                    style={{
                      display: 'inline-block',
                      width: 16,
                      height: 2,
                      background: MA_LINE_STYLES[i]?.color ?? '#999',
                    }}
                  />
                  MA{p}
                </span>
              ))}
            </div>
          )}
          {showTrades && trades.length > 0 && (
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
              {[
                { label: '建仓', char: '建', color: TRADE_BUY_COLOR, filled: true },
                { label: '加仓', char: '加', color: TRADE_BUY_COLOR, filled: false },
                { label: '减仓', char: '减', color: TRADE_SELL_COLOR, filled: false },
                { label: '清仓', char: '清', color: TRADE_SELL_COLOR, filled: true },
                { label: '同日多笔', char: 'n', color: TRADE_MIXED_COLOR, filled: false },
              ].map((item) => (
                <span key={item.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: 16,
                      height: 16,
                      boxSizing: 'border-box',
                      borderRadius: '50%',
                      border: `2px solid ${item.color}`,
                      background: item.filled ? item.color : COLORS.chartBg,
                      color: item.filled ? COLORS.chartBg : item.color,
                      fontSize: 10,
                      fontWeight: 600,
                      lineHeight: 1,
                    }}
                  >
                    {item.char}
                  </span>
                  {item.label}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 🔴 T71：指标参数面板 —— 改参数即时重绘，**零网络请求** */}
      {/* 副图 Tab（MACD / RSI / KDJ）—— 放在指标参数前面，先选指标再看其参数；桌面端与移动端都可切换（F-K5）。
          Tab 前有「副图指标」文本，颜色图例紧贴 Tab 右侧、不单独占下一行、也不靠右对齐 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: SPACING.gapBase,
          flexWrap: 'wrap',
          marginBottom: SPACING.gapTight,
        }}
      >
        <span style={{ fontSize: TYPO.bodySize, color: COLORS.textSecondary }}>副图指标</span>
        <div role="tablist" aria-label="副图指标" style={{ display: 'flex', gap: SPACING.gapBase }}>
          {SUB_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              role="tab"
              aria-selected={subIndicator === opt.value}
              data-testid={`kline-sub-tab-${opt.value}`}
              onClick={() => setSubIndicator(opt.value)}
              style={{
                padding: '4px 12px',
                fontSize: TYPO.smallSize,
                border: `1px solid ${subIndicator === opt.value ? COLORS.brand : COLORS.borderMedium}`,
                borderRadius: RADIUS.sm,
                background: subIndicator === opt.value ? COLORS.brand : COLORS.cardBg,
                color: subIndicator === opt.value ? COLORS.cardBg : COLORS.textSecondary,
                cursor: 'pointer',
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {/* 副图颜色图例（类 MA 图例）：MACD 显 DIF/DEA 线 + 正/负柱，KDJ 显 K/D/J 线；
          RSI 单线无图例。有 K 线数据且当前副图有图例项时紧贴 Tab 右侧显示（不靠右对齐到行尾） */}
        {bars.length > 0 && SUB_LEGENDS[subIndicator].length > 0 && (
          <div
            data-testid={`kline-sub-legend-${subIndicator}`}
            style={{
              display: 'flex',
              gap: 12,
              flexWrap: 'wrap',
              alignItems: 'center',
              fontSize: 12,
            }}
          >
            {SUB_LEGENDS[subIndicator].map((item) => (
              <span key={item.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                {item.kind === 'line' ? (
                  <span style={{ display: 'inline-block', width: 16, height: 2, background: item.color }} />
                ) : (
                  <span style={{ display: 'inline-block', width: 8, height: 10, background: item.color }} />
                )}
                {item.label}
              </span>
            ))}
          </div>
        )}
      </div>

      <KlineParamPanel
        params={params}
        unit={periodUnit(period)}
        barCount={bars.length}
        onChange={setParams}
        onReset={() => setParams(cloneIndicatorParams(DEFAULT_INDICATOR_PARAMS))}
      />

      {bars.length === 0 ? (
        loading ? (
          <Spinner label="加载 K 线..." />
        ) : (
          <div style={{ color: COLORS.textFaint, padding: 40, textAlign: 'center' }}>
            {err ? '暂无 K 线数据' : (quoteWritingNotice ?? '输入股票代码后点击「加载」获取K线数据')}
          </div>
        )
      ) : (
        <>
          <Suspense fallback={<Spinner label="加载图表..." />}>
            <KlineChart
              symbol={symbol}
              period={period}
              bars={bars}
              dataSignature={dataSignature}
              params={params}
              showMa={showMa}
              showTrades={showTrades}
              subIndicator={subIndicator}
              height={isMobile ? 420 : 560}
              mainHeight={isMobile ? 250 : 380}
              subHeight={isMobile ? 110 : 140}
              overlays={overlays}
              overlaysEnabled={fq === 'bfq'}
              onCreateOverlay={handleCreateOverlay}
              onDeleteOverlay={handleDeleteOverlay}
            />
            {overlayError && (
              <div
                data-testid="kline-overlay-error"
                style={{ color: COLORS.danger, fontSize: TYPO.smallSize, marginTop: 4 }}
              >
                {overlayError}
              </div>
            )}
          </Suspense>
        </>
      )}

      {/* 移动端底部 TabBar 是 `position: fixed` → 页面末尾留出它的高度，避免遮住图表 */}
      {isMobile && <div style={{ height: MOBILE_TABBAR_HEIGHT }} />}
    </div>
  );
}
