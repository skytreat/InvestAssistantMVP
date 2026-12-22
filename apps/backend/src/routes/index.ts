import type { FastifyInstance } from 'fastify';
import { registerHealthRoutes } from './health.js';
import { registerDataCheckRoutes } from './dataCheck.js';
import { registerAuthRoutes } from './auth.js';
import { registerTradeRoutes } from './trade.js';
import { registerSignalRoutes } from './signal.js';
import { registerAdminRoutes } from './admin.js';
import { registerWatchRoutes } from './watch.js';
import { registerCandidateRoutes } from './candidate.js';
import { registerBatchCandidateRoutes } from './candidates.js';
import { registerKlineRoutes } from './kline.js';
import { registerPatternRoutes } from './pattern.js';
import { registerKlineOverlayRoutes } from './klineOverlay.js';
import { registerStockScanRoutes } from './stockscan.js';
import { registerSymbolSearchRoutes } from './symbolSearch.js';
import { registerAssetStatRoutes } from './assetStat.js';
import { registerReviewRoutes } from './review.js';
import { registerPortfolioRoutes } from './portfolio.js';
import { registerPortfolioRiskRoutes } from './portfolioRisk.js';
import { registerPluginRoutes } from './plugin.js';
import { registerComboRoutes } from './combo.js';
import { registerStrategyRoutes } from './strategy.js';
import { registerExDividendRoutes } from './exDividend.js';
import { registerBrokerImportRoutes } from './brokerImport.js';
import { registerBrokerReconcileRoutes } from './brokerReconcile.js';
import { registerPaperRoutes } from './paper.js';
import { registerSimulationRoutes } from './simulation.js';
import { extractToken, verifyToken } from '../services/auth.js';
import { fail } from '../lib/envelope.js';
import { registerGzipCompression } from '../lib/gzip.js';

/**
 * 路由注册入口
 *
 * 鉴权策略：
 *   - 公共路由（无需 Bearer token）：/api/health、/api/auth/login、/api/auth/register、
 *     /api/auth/refresh、/api/auth/seed、/api/market/latest
 *   - 其余 /api/* 都必须带 Authorization: Bearer <jwt>
 *   - admin 路由额外校验 role=admin（在路由 handler 内部显式 return 403）
 */

/**
 * 公共路由白名单
 *
 * 🔴 **T64 补入 `/api/auth/register` 与 `/api/auth/refresh`**（2026-10-20）
 *
 * 这两条路径此前**被全局 onRequest 钩子挡住 → 功能不可达**（`routes/auth.ts` 自认此事，
 * 且 `tests/unit/t57-auth-register.test.ts` 只能靠「刻意放行」的复刻实例来测路由内部逻辑）。
 *
 * | 路由 | 此前为何不可达 | 放行后由谁防护 |
 * |---|---|---|
 * | `POST /api/auth/register` | 「匿名 + 库里 0 用户 → 首个用户自动 admin」这条 SDD §4.4 的 bootstrap 路径要求**匿名**调用 → 被钩子 401 | 路由**自身**的 `resolveRegisterRole`：匿名 + 0 用户 → admin；匿名 + 已有用户 → **403 REGISTRATION_CLOSED**；普通用户带 token → **403 FORBIDDEN**；admin 带 token → 仅可建 role=user（钩子对 register 做可选鉴权，见下方 onRequest 与 OPTIONAL_AUTH_ROUTES） |
 * | `POST /api/auth/refresh` | 「access token 已过期后用 refresh 换新」要求**不带有效 access token** → 被钩子 401 | 路由**自身**校验 refresh_token：查库 hash + 有效期 + 轮换，非法 → **401 UNAUTHORIZED** |
 *
 * ⚠️ **两条路由都是自保护的**（鉴权逻辑在 handler 内部，不依赖全局钩子），
 * 故放行**不会**造成越权 —— 反而是把「已实现但触达不到」的功能接通。
 *
 * ⚠️ 与 PRD §5.9「过期后自动跳转登录页…**支持刷新自动续期**」直接相关：
 * 不放行 refresh，前端在 access token 过期后**只能**降级为「会话过期 → 重新登录」，
 * 「自动续期」永远走不通。
 */
const PUBLIC_ROUTES = new Set([
  '/api/health',
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/refresh',
  '/api/auth/seed',
  '/api/market/latest',
  '/api/market/latest-date',
]);

/**
 * 需要可选鉴权的公开路由：不强制 token，但带有效 token 时填充 request.user。
 * 目前只有 `/api/auth/register` 的 handler 消费调用方身份（resolveRegisterRole
 * 区分匿名 / 普通用户 / admin），其余公开路由不读 request.user，没必要为每个
 * 带 token 的公开请求（健康探针、market/latest 轮询等）白做一次验签。
 * ⚠️ 新增「需要调用方身份」的公开路由时必须同步加进此集合——漏加的症状是
 * handler 永远拿不到身份、按匿名裁决（2026-12-22 register 事故即源于此）。
 */
const OPTIONAL_AUTH_ROUTES = new Set(['/api/auth/register']);

export async function registerRoutes(app: FastifyInstance) {
  // 大 JSON 响应（如模拟回测详情）gzip 压缩——未压缩时弱网下载易超前端 10s 超时
  registerGzipCompression(app);

  app.addHook('onRequest', async (request, reply) => {
    const url = request.raw.url?.split('?')[0] ?? '';
    if (!url.startsWith('/api/')) return;
    if (PUBLIC_ROUTES.has(url)) {
      if (!OPTIONAL_AUTH_ROUTES.has(url)) return;
      // 可选鉴权（2026-12-22 回归修复）：`POST /api/auth/register` 是双模路由——
      // 「匿名 bootstrap 首用户」与「admin 带 token 建号」共用同一 handler，
      // 此前对白名单提前 return 直接丢弃 Authorization 头 ⇒ admin 调用被误判为
      // 匿名 ⇒ 403 REGISTRATION_CLOSED（报错文案却又指示用 admin 登录后调用）。
      // 无 token / 无效 / 过期 token 在此**不**回 401：按匿名放行，由 handler 的
      // resolveRegisterRole 自行裁决，否则匿名 bootstrap 会被一并堵死。
      const token = extractToken((request.headers as any).authorization);
      if (token) {
        const payload = verifyToken(token);
        if (payload) (request as any).user = payload;
      }
      return;
    }

    const token = extractToken((request.headers as any).authorization);
    if (!token) {
      reply.code(401).send(fail(401, 'UNAUTHORIZED', '缺少 Authorization: Bearer <jwt>'));
      return reply.hijack();
    }
    const payload = verifyToken(token);
    if (!payload) {
      reply.code(401).send(fail(401, 'UNAUTHORIZED', 'token 无效或已过期'));
      return reply.hijack();
    }
    (request as any).user = payload;
  });

  // --- 公共路由 ---
  await registerHealthRoutes(app);
  await registerAuthRoutes(app);

  // --- 需要鉴权 ---
  await registerDataCheckRoutes(app);
  await registerTradeRoutes(app);
  await registerSignalRoutes(app);
  await registerAdminRoutes(app);
  await registerWatchRoutes(app);
  // T92：候选池路由归属收敛到 candidate.ts / candidates.ts（此前未注册 → 整块功能不可达）
  await registerCandidateRoutes(app);
  await registerBatchCandidateRoutes(app);
  await registerKlineRoutes(app);
  // K 线形态标注（双顶/双底，只画图不产信号）
  await registerPatternRoutes(app);
  // K 线手工画线（独立 PR）：overlay 持久化（bfq 口径）
  await registerKlineOverlayRoutes(app);
  await registerStockScanRoutes(app);
  await registerSymbolSearchRoutes(app);
  await registerAssetStatRoutes(app);
  await registerReviewRoutes(app);
  await registerPortfolioRoutes(app);
  await registerPortfolioRiskRoutes(app);
  await registerPluginRoutes(app);
  // T133 / PA-07：组合策略配置 CRUD（D1 仅 AND；配置变更不影响历史信号）
  await registerComboRoutes(app);
  // T67：除权导入的**读取侧**（普通用户可读，Dashboard「今日除权导入」块用）
  await registerExDividendRoutes(app);
  await registerBrokerImportRoutes(app);
  await registerBrokerReconcileRoutes(app);
  // PA-07：纸面账户（S1：建户 / 查询 / 关闭 / 手动切阶段 + 费用配置）
  await registerPaperRoutes(app);
  // 模拟回测（固定起点多策略；读取 + admin 手动触发）
  await registerSimulationRoutes(app);
  // 🔴 T94 的 reload 路由此前**从未被注册**（PR#15 实现了 handler 但漏了接线）
  //    → SDD §4.4:1383 的 `POST /api/strategy/reload` 实测 404。本波补上。
  await registerStrategyRoutes(app);
}
