/**
 * 模拟回测路由。
 *
 * - 读取接口所有登录用户可用；
 * - 手动触发仅 admin；
 * - 触发是异步的：立即返回 202，前端轮询 profile.status / latestRunId；
 * - BacktestStore 每请求开/关（SQLite），不在 Fastify 启动时常驻。
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { ok, fail } from '../lib/envelope.js';
import {
  BacktestStore,
  resolveBacktestDbPath,
  type BacktestRunBundle,
  type BacktestRunSummary,
  type SimulationProfileRecord,
} from '../services/backtest/store/backtestDb.js';
import { loadIndexBars } from '../services/backtest/universe/dynamicPanel.js';
import { resolveLatestQuoteDate } from '../services/marketData.js';
import { writeSystemLog } from '../services/logger.js';
import { SimulationError, triggerSimulationProfile } from '../services/simulation/runner.js';

/**
 * 模拟回测页「基准指数」下拉的可切换标的白名单（2026-12-22 需求：净值图基准可选）。
 *
 * 只暴露这三个宽基指数：
 *  - 点位无复权概念，一律走 `raw_kline_daily` 基表（`loadIndexBars`，与回测 CLI 的指数轨同口径）；
 *  - 白名单而非任意 index 代码：路由面收窄，前端切换器与后端取值一一对应。
 * ⚠️ 迷你测试库无 `sh000688`（ADR-008 三档：ci/mini 档查询返回空系列，前端降级为不画基准线，属预期）。
 */
export const SIMULATION_BENCHMARK_INDEX_OPTIONS: ReadonlyArray<{ symbol: string; label: string }> = [
  { symbol: 'sh000300', label: '沪深300' },
  { symbol: 'sz399006', label: '创业板' },
  { symbol: 'sh000688', label: '科创50' },
];
const BENCHMARK_INDEX_WHITELIST: ReadonlySet<string> = new Set(
  SIMULATION_BENCHMARK_INDEX_OPTIONS.map((o) => o.symbol),
);

interface SimulationListItem {
  profile: SimulationProfileRecord;
  run: BacktestRunSummary['run'] | null;
  metrics: Record<string, unknown>;
}

function openStore(): BacktestStore {
  return new BacktestStore(resolveBacktestDbPath());
}

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof SimulationError) {
    return reply.code(err.status).send(fail(err.status, err.code, err.message));
  }
  reply.log.error({ err }, 'simulation error');
  return reply.code(500).send(fail(500, 'INTERNAL', '模拟回测服务异常'));
}

async function latestQuoteDateOrNull(log: FastifyInstance['log']): Promise<string | null> {
  try {
    return await resolveLatestQuoteDate();
  } catch (err) {
    log.warn({ err }, '读取最新交易日失败，按 null 降级');
    return null;
  }
}

// 注：本路由不发 ETag 条件请求。实测浏览器会对带 ETag 的 XHR 自动再验证，
// 服务端回 304 后 axios 默认只认 2xx，会把 304 当错误拒绝 ❌（生产事故）。
// 跨页重复下载由前端按版本签名内存缓存解决（见 Simulation.tsx），HTTP 层不做条件缓存。

function summaryFor(store: BacktestStore, profile: SimulationProfileRecord): BacktestRunSummary | null {
  return profile.latestRunId ? store.getBacktestRunSummary(profile.latestRunId) : null;
}

/** 启动时补齐内置 profile，并清理上次进程遗留的 running */
function initializeProfiles(): void {
  const store = openStore();
  try {
    store.seedSimulationProfiles();
    store.recoverInterruptedSimulationRuns();
  } finally {
    store.close();
  }
}

export async function registerSimulationRoutes(app: FastifyInstance) {
  try {
    initializeProfiles();
  } catch (err) {
    writeSystemLog({
      logType: 'simulation',
      level: 'ERROR',
      message: '初始化模拟回测 profile 失败',
      detail: String(err),
    });
  }

  app.get('/api/simulations', async (request, reply) => {
    try {
      const latestQuoteDate = await latestQuoteDateOrNull(request.log);
      const store = openStore();
      try {
        const profiles = store.listSimulationProfiles();
        const items: SimulationListItem[] = profiles.map((profile) => {
          const summary = summaryFor(store, profile);
          return {
            profile,
            run: summary?.run ?? null,
            metrics: summary?.metrics ?? {},
          };
        });
        reply.send(ok({ latestQuoteDate, items }));
      } finally {
        store.close();
      }
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/simulations/:id', async (request, reply) => {
    const id = (request.params as { id: string }).id;
    try {
      const latestQuoteDate = await latestQuoteDateOrNull(request.log);
      const store = openStore();
      try {
        const profile = store.getSimulationProfile(id);
        if (!profile) {
          throw new SimulationError('SIMULATION_NOT_FOUND', 404, `模拟回测策略不存在：${id}`);
        }
        let bundle: BacktestRunBundle | null = null;
        if (profile.latestRunId) bundle = store.getBacktestRunBundle(profile.latestRunId);
        reply.send(
          ok({
            latestQuoteDate,
            profile,
            run: bundle?.run ?? null,
            metrics: bundle?.metrics ?? {},
            equity: bundle?.equity ?? [],
            trades: bundle?.trades ?? [],
            roundTrips: bundle?.roundTrips ?? [],
            skipped: bundle?.skipped ?? [],
            attribution: bundle?.attribution ?? [],
          }),
        );
      } finally {
        store.close();
      }
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /**
   * 基准指数收盘价序列（净值图叠加基准曲线用，2026-12-22 需求）：
   * GET /api/simulations/index-series?symbol=sh000300&start=2023-01-03&end=2026-10-22
   *
   * - symbol 限 {@link SIMULATION_BENCHMARK_INDEX_OPTIONS} 白名单（未知代码 400，不静默回落）；
   * - start/end 缺省 = 全区间（DuckDB 该指数自有首末 bar）；给定时 start 早于指数上市日
   *   （如科创50 2019-12-31 上市）直接按指数实际首 bar 起，**不报 400**；
   * - 返回升序 `[{ date, close }]`；区间内无 bar 返回空数组（前端降级不画基准线）。
   */
  app.get('/api/simulations/index-series', async (request, reply) => {
    const query = request.query as { symbol?: unknown; start?: unknown; end?: unknown };
    const symbol = typeof query.symbol === 'string' ? query.symbol : '';
    if (!BENCHMARK_INDEX_WHITELIST.has(symbol)) {
      return reply
        .code(400)
        .send(fail(400, 'PARAM_INVALID', `symbol 仅支持 ${[...BENCHMARK_INDEX_WHITELIST].join('/')}`));
    }
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const start = typeof query.start === 'string' ? query.start : '';
    const end = typeof query.end === 'string' ? query.end : '';
    if ((start !== '' && !dateRe.test(start)) || (end !== '' && !dateRe.test(end))) {
      return reply.code(400).send(fail(400, 'PARAM_INVALID', 'start/end 必须为 YYYY-MM-DD'));
    }
    if (start !== '' && end !== '' && start > end) {
      return reply.code(400).send(fail(400, 'PARAM_INVALID', 'start 不能晚于 end'));
    }
    try {
      // 指数无复权视图，`loadIndexBars` 走 raw_kline_daily 基表（与回测 CLI 指数轨同口径）
      // SQL 形状保持 `BETWEEN ? AND ?`：空边界用 DuckDB 支持的全局日界（合法 date 值，
      // 比省略 BETWEEN 改写 SQL 更小改动；CI/迷你库上边界外查询返回空系列，行为一致）
      const bars = await loadIndexBars([symbol], start || '0001-01-01', end || '9999-12-31');
      const series = (bars.get(symbol) ?? []).map((b) => ({ date: b.date, close: b.close }));
      return reply.send(ok({ symbol, series }));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/simulations/:id/run', async (request, reply) => {
    const user = (request as { user?: { role?: string; username?: string } }).user;
    if (user?.role !== 'admin') {
      return reply.code(403).send(fail(403, 'FORBIDDEN', '仅 admin 可手动触发模拟回测'));
    }
    const id = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { force?: boolean };
    try {
      const result = await triggerSimulationProfile(id, { force: body.force === true });
      if (result.skipped) {
        return reply.send(
          ok({
            accepted: false,
            skipped: true,
            profileId: result.profileId,
            runId: result.runId,
            endDate: result.endDate,
            reason: result.reason,
          }),
        );
      }
      writeSystemLog({
        logType: 'simulation',
        level: 'INFO',
        message: `${user.username ?? 'admin'} 手动触发模拟回测：${id}`,
        detail: JSON.stringify(result),
      });
      return reply.code(202).send(ok(result));
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
