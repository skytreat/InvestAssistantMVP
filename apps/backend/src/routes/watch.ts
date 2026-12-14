import type { FastifyInstance } from 'fastify';
import { ConfigStore } from '../config/configStore.js';
import { ok, fail } from '../lib/envelope.js';
import { defaultMessage } from '../lib/errorMessages.js';
import { buildCode6Dict, normalizeAssetCode } from '../services/assetCode.js';

/**
 * 裸 6 位码补前缀（与交易建仓同口径 `normalizeAssetCode`）：智能搜索框在自动确认补前缀前
 * 点「加自选」会以裸码提交，不规范化会落一条裸码自选行，与全站带前缀代码不一致且删不掉。
 * 仅裸码才建字典（带前缀原样小写化），字典歧义/未知段保留原样不猜。
 */
function normalizeWatchCode(raw: string, db: ReturnType<typeof ConfigStore.getInstance>['db']): string {
  return normalizeAssetCode(raw, /^\d{6}$/.test(raw.trim()) ? buildCode6Dict(db) : undefined) ?? raw;
}

/**
 * user_asset_rel CRUD —— **自选（watch）部分**
 *
 * 🔴 T92：候选池（candidate）的路由归属已收敛到 `routes/candidate.ts`
 *   （T50 的基准价固化 + price_mode + 「只打标记不建关联」的 promote）。
 *   本文件此前用 `_crud(app, 'candidate')` **重复注册**了同一批
 *   `/api/candidate*` 路径 → 与 `routes/candidate.ts` 冲突，且行为是旧版
 *   「promote 直接 INSERT 建 watch 关联」，违反 PRD S5 / SDD §12.3 B6。
 *   → candidate 的 CRUD 与 promote **全部移出本文件**。
 *
 * ⚠️ 同时移除了 `POST /api/watch/:asset_code/promote`（自选 → 候选的反向迁移）：
 *   · SDD §4.4 **无此路由**（只有 `POST /api/candidate/:id/migrate`）
 *   · 无任何调用方（前端未使用，测试未覆盖）
 *   · schema 里没有能表达「自选降级为候选」的标记位
 *     （`migrated_from_candidate` 语义是「由候选迁来」，用在自选行上会讲错故事）
 *   ⇒ 移除并登记为偏差（T92 保守原则：两个方向都不自动建关联）
 *
 * - POST   /api/watch          新增自选
 * - DELETE /api/watch/:asset   软删自选
 * - GET    /api/watch          列出自选
 *
 * UNIQUE(user_id, asset_code, rel_type) 保证 watch/hold/candidate 可独立共存
 */
function _crud(app: FastifyInstance, relType: 'watch') {
  // GET —— 列表
  app.get(`/api/${relType}`, async (request, reply) => {
    const user = (request as any).user;
    const db = ConfigStore.getInstance().db;
    const rows = db
      .prepare(
        'SELECT * FROM user_asset_rel WHERE user_id = ? AND rel_type = ? AND is_deleted = 0 ORDER BY created_at DESC',
      )
      .all(user.sub, relType);
    reply.send(ok(rows));
  });

  // POST —— 新增
  app.post(`/api/${relType}`, async (request, reply) => {
    const user = (request as any).user;
    const body = request.body as { asset_code?: string };
    if (!body?.asset_code) return reply.code(400).send(fail(400, 'PARAM_INVALID', 'asset_code 必填'));
    const db = ConfigStore.getInstance().db;
    const assetCode = normalizeWatchCode(body.asset_code, db);
    try {
      const info = db
        .prepare(`INSERT INTO user_asset_rel (user_id, asset_code, rel_type) VALUES (?, ?, ?)`)
        .run(user.sub, assetCode, relType);
      reply.code(201).send(ok({ id: info.lastInsertRowid }));
    } catch (err: any) {
      if (String(err).includes('UNIQUE')) {
        return reply.code(409).send(fail(409, 'DUPLICATE', `${assetCode} 已在 ${relType} 列表`));
      }
      reply.code(500).send(fail(500, 'INTERNAL_ERROR', String(err)));
    }
  });

  // DELETE —— 软删除
  app.delete(`/api/${relType}/:asset_code`, async (request, reply) => {
    const user = (request as any).user;
    const rawAsset = (request.params as any).asset_code as string;
    const db = ConfigStore.getInstance().db;
    const asset = normalizeWatchCode(rawAsset, db);
    const info = db
      .prepare(
        `UPDATE user_asset_rel SET is_deleted = 1
       WHERE user_id = ? AND asset_code = ? AND rel_type = ? AND is_deleted = 0`,
      )
      .run(user.sub, asset, relType);
    if (info.changes === 0) return reply.code(404).send(fail(404, 'NOT_FOUND', defaultMessage('NOT_FOUND')));
    reply.send(ok(null));
  });
}

export async function registerWatchRoutes(app: FastifyInstance) {
  _crud(app, 'watch');
}
