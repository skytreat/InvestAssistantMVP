/**
 * 模拟回测路由。
 *
 * - 读取接口所有登录用户可用；
 * - 手动触发仅 admin；
 * - 触发是异步的：立即返回 202，前端轮询 profile.status / latestRunId；
 * - BacktestStore 每请求开/关（SQLite），不在 Fastify 启动时常驻。
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { ok, fail } from '../lib/envelope.js';
import {
  BacktestStore,
  resolveBacktestDbPath,
  type BacktestRunBundle,
  type BacktestRunSummary,
  type SimulationProfileRecord,
} from '../services/backtest/store/backtestDb.js';
import { resolveLatestQuoteDate } from '../services/marketData.js';
import { writeSystemLog } from '../services/logger.js';
import { SimulationError, triggerSimulationProfile } from '../services/simulation/runner.js';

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

/**
 * 弱 ETag（版本号）：由影响响应内容的状态字段哈希得到。
 * 结果每日仅在日更/手动触发时变化（profile.updatedAt/status/latestRunId 随之更新），
 * 未变化时回 304 空响应，浏览器凭 `Cache-Control: private, no-cache` 存储并自动再验证，
 * 详情数百 KB 响应体不再每次全量下载。用弱 ETag 以兼容上游 gzip 内容编码。
 */
function weakETag(parts: readonly unknown[]): string {
  const hash = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
  return `W/"${hash}"`;
}

function profileVersion(p: SimulationProfileRecord): unknown[] {
  return [p.id, p.status, p.updatedAt, p.latestRunId, p.lastEndDate, p.lastError];
}

/** 命中 If-None-Match 时回 304（无 body）；命中返回 true 表示已接管响应。 */
function replyNotModified(
  request: { headers: Record<string, string | string[] | undefined> },
  reply: FastifyReply,
  etag: string,
): boolean {
  reply.header('ETag', etag);
  reply.header('Cache-Control', 'private, no-cache');
  const inm = request.headers['if-none-match'];
  if (
    typeof inm === 'string' &&
    inm
      .split(',')
      .map((s) => s.trim())
      .includes(etag)
  ) {
    reply.code(304).send();
    return true;
  }
  return false;
}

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
        const etag = weakETag([latestQuoteDate, profiles.map(profileVersion)]);
        if (replyNotModified(request, reply, etag)) return;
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
        const etag = weakETag([latestQuoteDate, profileVersion(profile)]);
        if (replyNotModified(request, reply, etag)) return;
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
