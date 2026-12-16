import type { FastifyInstance } from 'fastify';
import { ConfigStore } from '../config/configStore.js';
import { runAllChecks } from '../services/validator.js';
import { resolveTargetTradeDate, resolveLatestQuoteDate } from '../services/marketData.js';
import { executeAllPlugins, normalizeSubCategory } from '../services/pluginEngine.js';
import {
  persistSignals,
  getTradeDate,
  resolveSignalSymbols,
  assignSignalGrades,
  assignSignalCooldowns,
  SIGNAL_USER_ID,
} from '../services/signalService.js';
import { writeSystemLog, readFallbackLogTail } from '../services/logger.js';
import { replaySignals, ReplayRangeTooLargeError } from '../services/signalReplay.js';
import { forceRefreshSymbolDict } from '../services/symbolDict.js';
import { insertAssetStatSnapshots } from '../services/assetStat.js';
import { ok, fail } from '../lib/envelope.js';
import { defaultMessage } from '../lib/errorMessages.js';

/**
 * 管理员 API（T29）——需要 role=admin
 * - POST /api/admin/run-datacheck   手动触发 C1-C12
 * - POST /api/admin/run-signal      手动触发插件信号生成（含持久化）
 * - POST /api/admin/asset-snapshot  手动生成最新行情日的资产快照（幂等覆盖当日行）
 * - POST /api/admin/signal-replay   区间回放补算信号（dry_run 默认 true，F 域）
 * - GET  /api/admin/system-log      分页查询 system_log
 * - GET  /api/admin/system-log/fallback  读取降级日志文件尾部（I-13）
 * - POST /api/admin/rerun-quotes    手动触发行情更新补跑（Requirements §5.1）
 * - POST /api/admin/symbol-dict/refresh  强制刷新标的字典（名称快照补刷）
 */

/** 降级日志回读的最大行数（契约：只回读尾部 N 行，不回传整个文件）*/
const FALLBACK_TAIL_LINES = 200;

/**
 * 角色事务内的不变量被打破（「恰好 1 个 admin」不成立）
 *
 * ⚠️ 必须是**具名错误**：事务体抛它 → better-sqlite3 自动 ROLLBACK，
 *    路由再把它翻译成 400，而不是当成 500 内部错误吞掉。
 */
class AdminCountInvariantError extends Error {
  constructor() {
    super('user_account 中管理员数量不为 1');
    this.name = 'AdminCountInvariantError';
  }
}

export async function registerAdminRoutes(app: FastifyInstance) {
  // 手动跑 C1-C12（需要 admin role）
  app.post('/api/admin/datacheck/trigger', async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'admin') return reply.code(403).send(fail(403, 'FORBIDDEN', '仅 admin 可手动触发校验'));
    try {
      writeSystemLog({
        logType: 'trigger_manual',
        level: 'INFO',
        message: `${user.username} 手动触发 C1-C12 校验`,
      });
      // 单一事实源（T85b ②）：日历口径的当前交易日
      const date = (request.body as any)?.trade_date ?? (await resolveTargetTradeDate()) ?? getTradeDate();
      const summaries = await runAllChecks(date);
      reply.send(ok({ trade_date: date, summaries }));
    } catch (err) {
      reply.code(500).send(fail(500, 'INTERNAL_ERROR', String(err)));
    }
  });

  // 手动跑信号生成
  app.post('/api/admin/run-signal', async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'admin')
      return reply.code(403).send(fail(403, 'FORBIDDEN', defaultMessage('FORBIDDEN')));
    try {
      writeSystemLog({
        logType: 'trigger_manual',
        level: 'INFO',
        message: `${user.username} 手动触发信号生成`,
      });
      // 🔴 T85b ①（I-19）：手动触发同样按**用户的自选 ∪ 持仓**生成信号（PRD M4），
      //   不再只对硬编码的 sh600000。
      const signalSymbols = resolveSignalSymbols(SIGNAL_USER_ID);
      const result = await executeAllPlugins({ symbols: signalSymbols });
      // 数据口径：信号要落在**确有行情**的那天（算指标必须有数据）
      const tradeDate =
        (request.body as any)?.trade_date ?? (await resolveLatestQuoteDate()) ?? getTradeDate();
      let totalInserted = 0,
        totalSkipped = 0;
      for (const p of result.results) {
        if (p.status !== 'SUCCESS' || p.signals.length === 0) continue;
        // sub_category 读取侧用于判「风险信号」（NULL / 非 risk 即非风险），
        // 必须与 signalReplay 同口径经唯一归一口归一后再写。
        const persist = persistSignals(
          p.signals,
          p.pluginId,
          'monitor',
          tradeDate,
          SIGNAL_USER_ID,
          'live',
          normalizeSubCategory(p.subCategory, p.pluginId),
        );
        totalInserted += persist.inserted;
        totalSkipped += persist.skipped;
      }
      /**
       * 🔴 T156（2026-11-14 生产实测修复）：手动触发同样必须**定级 + 标冷却窗口**。
       *
       * 与 17:02 实时链路、回放链路**同一函数同一口径**（幂等，只写 3 列）。
       * 修复前：手动触发生成的信号 `grade` 恒为 NULL ⇒ 信号页分级默认档（强/中/弱）
       * 过滤掉全部行 ⇒ 生产实测两 Tab 全空。
       */
      const gradeResult = await assignSignalGrades(tradeDate, SIGNAL_USER_ID);
      const cooldownResult = await assignSignalCooldowns(tradeDate, SIGNAL_USER_ID);
      reply.send(
        ok({
          stats: result.stats,
          inserted: totalInserted,
          skipped: totalSkipped,
          trade_date: tradeDate,
          graded: gradeResult,
          cooldown_until: cooldownResult.cooldownUntil,
        }),
      );
    } catch (err) {
      reply.code(500).send(fail(500, 'INTERNAL_ERROR', String(err)));
    }
  });

  // 手动生成资产快照（最新行情日口径，与 17:02 cron 最后一步同函数同口径）
  //
  // 🔴 2026-12-16 生产复盘新增：当日行情更新失败/晚发布时，17:02 段的快照会写入
  //    前一行情日（或缺失），事后行情到位后没有入口重生成当日快照，仪表盘一直显示
  //    旧日期口径。本端点幂等：INSERT OR REPLACE 覆盖当日行，可反复点。
  // ⚠️ 只生成**最新行情日**一行（与 cron 同语义，持仓取当前全部记录）；
  //    历史缺失日用 POST /api/asset-stat/backfill（as-of 回放、只补不覆盖），不要用本端点冒充。
  app.post('/api/admin/asset-snapshot', async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'admin')
      return reply.code(403).send(fail(403, 'FORBIDDEN', defaultMessage('FORBIDDEN')));
    try {
      const tradeDate = (await resolveLatestQuoteDate()) ?? getTradeDate();
      writeSystemLog({
        logType: 'trigger_manual',
        level: 'INFO',
        message: `${user.username} 手动触发资产快照生成（快照日 ${tradeDate}）`,
        detail: JSON.stringify({ tradeDate }),
      });
      const snap = await insertAssetStatSnapshots(tradeDate);
      const row = ConfigStore.getInstance()
        .db.prepare(
          `SELECT trade_date, total_assets_price_yield, total_assets_actual_yield,
                  total_profit_price, total_profit_actual
           FROM user_asset_stat WHERE user_id = ? AND trade_date = ?`,
        )
        .get(user.sub, tradeDate) as
        | {
            trade_date: string;
            total_assets_price_yield: number;
            total_assets_actual_yield: number;
            total_profit_price: number;
            total_profit_actual: number;
          }
        | undefined;
      writeSystemLog({
        logType: 'trigger_manual',
        level: 'SUCCESS',
        message: `${user.username} 手动资产快照生成成功（${tradeDate}，inserted=${snap.inserted}）`,
        detail: JSON.stringify({ tradeDate, inserted: snap.inserted }),
      });
      reply.send(ok({ trade_date: tradeDate, inserted: snap.inserted, snapshot: row ?? null }));
    } catch (err) {
      const message = String(err);
      writeSystemLog({
        logType: 'trigger_manual',
        level: 'ERROR',
        message: `${user.username} 手动资产快照生成失败`,
        detail: message,
      });
      // 缺价硬拦（insertAssetStatSnapshots 拒绝按 0 市值估值）⇒ 行情不可用 503，
      // 消息原样带缺价标的清单，管理员据此判断是停牌/行情未发布还是分类问题。
      if (message.includes('无可用收盘价'))
        return reply.code(503).send(fail(503, 'MARKET_DATA_UNAVAILABLE', message));
      reply.code(500).send(fail(500, 'INTERNAL_ERROR', message));
    }
  });

  // 区间回放：按 [上次成功日, 最新行情日] 逐日补算信号（F 域）
  // body: { from?: 'YYYY-MM-DD', to?: 'YYYY-MM-DD', symbols?: string[], dry_run?: boolean }
  // 🔴 dry_run 默认 true（只算不写）；只影响**信号落库**，日常 17:02 / run-signal 两条链路行为不变。
  app.post('/api/admin/signal-replay', async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'admin')
      return reply.code(403).send(fail(403, 'FORBIDDEN', defaultMessage('FORBIDDEN')));
    const body = (request.body ?? {}) as {
      from?: unknown;
      to?: unknown;
      symbols?: unknown;
      dry_run?: unknown;
    };
    try {
      if (body.from !== undefined && typeof body.from !== 'string')
        return reply.code(400).send(fail(400, 'INVALID_PARAM', 'from 必须为 YYYY-MM-DD 字符串'));
      if (body.to !== undefined && typeof body.to !== 'string')
        return reply.code(400).send(fail(400, 'INVALID_PARAM', 'to 必须为 YYYY-MM-DD 字符串'));
      if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean')
        return reply.code(400).send(fail(400, 'INVALID_PARAM', 'dry_run 必须为布尔值'));

      writeSystemLog({
        logType: 'trigger_manual',
        level: 'INFO',
        message: `${user.username} 手动触发信号区间回放（dry_run=${body.dry_run ?? true}）`,
      });

      const result = await replaySignals({
        fromDate: body.from,
        toDate: body.to,
        symbols: Array.isArray(body.symbols)
          ? body.symbols.filter((s): s is string => typeof s === 'string')
          : undefined,
        dryRun: typeof body.dry_run === 'boolean' ? body.dry_run : true,
      });
      reply.send(ok(result));
    } catch (err) {
      if (err instanceof ReplayRangeTooLargeError)
        return reply.code(400).send(fail(400, 'RANGE_TOO_LARGE', err.message));
      if (err instanceof Error && /必须为 YYYY-MM-DD/.test(err.message))
        return reply.code(400).send(fail(400, 'INVALID_PARAM', err.message));
      reply.code(500).send(fail(500, 'INTERNAL_ERROR', String(err)));
    }
  });

  // system_log 分页查询
  app.get('/api/admin/system-log', async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'admin')
      return reply.code(403).send(fail(403, 'FORBIDDEN', defaultMessage('FORBIDDEN')));
    try {
      const q = request.query as Record<string, string | undefined>;
      const page = Math.max(1, parseInt(q.page ?? '1', 10));
      const pageSize = Math.min(200, Math.max(1, parseInt(q.page_size ?? '50', 10)));

      const db = ConfigStore.getInstance().db;
      const where: string[] = [];
      const params: any[] = [];
      if (q.log_type) {
        where.push('log_type = ?');
        params.push(q.log_type);
      }
      if (q.level) {
        where.push('level = ?');
        params.push(q.level);
      }
      // 🔴 Wave 7 卡 1 · 裁决 D-3：日期过滤是**区间**（起止两个 date 输入），不是单日等值。
      //   `log_date` 是 `YYYY-MM-DD` 定长格式 → 直接字符串比较即可（区间两端**闭区间**）。
      //   `trade_date` 是历史遗留的「单日等值」参数 → 保留，并折算成「起止同一天」的区间
      //   （语义与旧的 `log_date = ?` 完全等价，不破坏既有调用方）。
      const startDate = q.start_date ?? q.trade_date;
      const endDate = q.end_date ?? q.trade_date;
      if (startDate && endDate) {
        where.push('log_date BETWEEN ? AND ?');
        params.push(startDate, endDate);
      } else if (startDate) {
        where.push('log_date >= ?');
        params.push(startDate);
      } else if (endDate) {
        where.push('log_date <= ?');
        params.push(endDate);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const count = (
        db.prepare(`SELECT COUNT(*) AS c FROM system_log ${whereSql}`).get(...params) as { c: number }
      ).c;
      const rows = db
        .prepare(`SELECT * FROM system_log ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
        .all(...params, pageSize, (page - 1) * pageSize);

      reply.send(
        ok(rows, { pagination: { page, pageSize, total: count, totalPages: Math.ceil(count / pageSize) } }),
      );
    } catch (err) {
      reply.code(500).send(fail(500, 'INTERNAL_ERROR', String(err)));
    }
  });

  // Wave 7 卡 1 · I-13：系统日志的**降级记录**（SQLite 不可用时写入的兜底文件）
  //   - 仅 admin（与其它 admin 端点一致）
  //   - 只回读**尾部 N 行**，不回传整个文件
  //   - ⚠️ **响应体不含文件路径**（路径泄露 = 告诉攻击者去读哪个文件）
  app.get('/api/admin/system-log/fallback', async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'admin')
      return reply.code(403).send(fail(403, 'FORBIDDEN', defaultMessage('FORBIDDEN')));
    try {
      const tail = readFallbackLogTail(FALLBACK_TAIL_LINES);
      return reply.send(ok({ exists: tail.exists, lines: tail.lines }));
    } catch (err) {
      // ⚠️ **不回传 String(err)**：fs 的错误信息里含**绝对路径**（如 EACCES: ... '/var/log/...'）
      //   → 只在服务端日志留痕，响应里只给一句中文。
      console.error('[admin] 读取降级日志失败:', err);
      return reply.code(500).send(fail(500, 'INTERNAL_ERROR', '读取降级日志失败'));
    }
  });

  // T41: 列出所有用户
  app.get('/api/admin/users', async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'admin')
      return reply.code(403).send(fail(403, 'FORBIDDEN', defaultMessage('FORBIDDEN')));
    const db = ConfigStore.getInstance().db;
    const rows = db
      .prepare(`SELECT id, username, role, created_at FROM user_account ORDER BY id`)
      .all() as any[];
    return reply.send(ok(rows));
  });

  // T41 / UX-08：角色变更 —— 「升 admin」走**原子转移**（同一事务内「升目标 + 降自己」）
  //
  // 🔴 为什么不能再拆成两次请求：
  //   旧实现是「先拒绝升级（已有管理员），再拒绝降级自己」——两条规则叠成死锁，
  //   且任何「先降后升 / 先升后降」的两次调用都会出现「0 个 admin」或「2 个 admin」窗口。
  //   现在两条 UPDATE 包在 `db.transaction()` 里：任一步失败整体 ROLLBACK，
  //   事务内再校验**恰好 1 个 admin**，违反即抛错回滚。
  app.patch('/api/admin/role/:userId', async (request, reply) => {
    const operator = (request as any).user;
    if (operator.role !== 'admin')
      return reply.code(403).send(fail(403, 'FORBIDDEN', defaultMessage('FORBIDDEN')));
    // T90：路由改名 `/api/admin/users/:id/role` → `/api/admin/role/:userId` ⇒ 参数名同步
    const targetId = Number((request.params as any).userId);
    if (!Number.isInteger(targetId) || targetId <= 0)
      return reply.code(400).send(fail(400, 'PARAM_INVALID', 'userId 非法'));
    const { role } = request.body as { role: 'user' | 'admin' };
    if (!['user', 'admin'].includes(role))
      return reply.code(400).send(fail(400, 'PARAM_INVALID', 'role 非法'));

    const db = ConfigStore.getInstance().db;
    const target = db.prepare(`SELECT id, username, role FROM user_account WHERE id = ?`).get(targetId) as
      { id: number; username: string; role: string } | undefined;
    if (!target) return reply.code(404).send(fail(404, 'NOT_FOUND', '用户不存在'));

    // 降级自己 = 主动制造「0 个管理员」；转移语义下应走「把管理员交给别人」
    if (role === 'user' && targetId === operator.sub) {
      return reply
        .code(400)
        .send(fail(400, 'PARAM_INVALID', '不能直接降级当前登录账号，请使用「转移管理员」'));
    }

    const adminCount = (): number =>
      (db.prepare(`SELECT COUNT(*) AS cnt FROM user_account WHERE role = 'admin'`).get() as { cnt: number })
        .cnt;

    try {
      // 一个事务内完成两步：中途失败整体回滚，不留「0 个 / 2 个 admin」的中间态
      const transfer = db.transaction(() => {
        if (role === 'admin') {
          // ① 先把操作者自己降为普通用户（若其本就是 admin）
          db.prepare(`UPDATE user_account SET role = 'user' WHERE id = ? AND role = 'admin'`).run(
            operator.sub,
          );
          // ② 再把目标升为 admin
          db.prepare(`UPDATE user_account SET role = 'admin' WHERE id = ?`).run(targetId);
        } else {
          db.prepare(`UPDATE user_account SET role = 'user' WHERE id = ?`).run(targetId);
        }
        // 事务内不变量：任何时刻恰好 1 个 admin；不满足 → 抛错 → 整体 ROLLBACK
        if (adminCount() !== 1) throw new AdminCountInvariantError();
      });
      transfer();
    } catch (err) {
      if (err instanceof AdminCountInvariantError) {
        return reply.code(400).send(fail(400, 'PARAM_INVALID', '该操作会使管理员数量不为 1，已整体回滚'));
      }
      // ⚠️ 事务体里的意外错误：不向客户端暴露内部细节，但服务端必须留痕（不能吞）
      console.error('[admin] 角色变更失败，已回滚:', err);
      return reply.code(500).send(fail(500, 'INTERNAL_ERROR', defaultMessage('INTERNAL_ERROR')));
    }

    writeSystemLog({
      logType: 'trigger_manual',
      level: 'INFO',
      message:
        role === 'admin'
          ? `${operator.username} 将管理员转移给 ${target.username}（自己降为普通用户）`
          : `${operator.username} 将用户 ${target.username} 降级为普通用户`,
    });
    return reply.send(ok(null));
  });

  // G3a: 手动触发行情更新补跑（Requirements §5.1「管理员也可手动触发补跑」）
  app.post('/api/admin/rerun-quotes', async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'admin')
      return reply.code(403).send(fail(403, 'FORBIDDEN', defaultMessage('FORBIDDEN')));
    try {
      const { reason } = (request.body ?? {}) as { reason?: string };
      const { rerunQuoteUpdate } = await import('../services/quoteRerun.js');
      const targetDate = await resolveTargetTradeDate();
      const result = await rerunQuoteUpdate(reason?.trim() || `${user.username} 手动触发`, {
        date: targetDate ?? undefined,
      });
      writeSystemLog({
        logType: 'trigger_manual',
        level: result.effective === false ? 'WARN' : 'INFO',
        message: `${user.username} 手动触发行情补跑`,
        detail: JSON.stringify({
          status: result.status,
          method: result.method,
          effective: result.effective ?? null,
          date: targetDate,
        }),
      });
      // T165：另一写者持锁（quotes-update 退出 75）→ 409，等待定时/在跑更新完成
      if (result.busy) {
        return reply.code(409).send(fail(409, 'QUOTE_UPDATE_IN_PROGRESS', '行情更新进行中，请稍后再试'));
      }
      // 补跑成功后重跑一次校验，让管理员直接看到最新四色结果
      let checks: unknown = null;
      if (result.status === 'SUCCESS') {
        checks = await runAllChecks(targetDate ?? getTradeDate());
      }
      return reply.send(ok({ ...result, checks }));
    } catch (err) {
      return reply.code(500).send(fail(500, 'INTERNAL_ERROR', String(err)));
    }
  });

  // 强制刷新标的字典（部署后 / 字典快照过期时手动调用）
  app.post('/api/admin/symbol-dict/refresh', async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'admin')
      return reply.code(403).send(fail(403, 'FORBIDDEN', defaultMessage('FORBIDDEN')));
    try {
      const rows = await forceRefreshSymbolDict();
      writeSystemLog({
        logType: 'trigger_manual',
        level: rows > 0 ? 'INFO' : 'WARN',
        message: `${user.username} 强制刷新标的字典，同步 ${rows} 行`,
      });
      return reply.send(ok({ rows }));
    } catch (err) {
      writeSystemLog({
        logType: 'trigger_manual',
        level: 'ERROR',
        message: `${user.username} 强制刷新标的字典失败`,
        detail: String(err),
      });
      return reply.code(500).send(fail(500, 'INTERNAL_ERROR', String(err)));
    }
  });

  // T41: 手动触发备份
  app.post('/api/admin/backup', async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'admin')
      return reply.code(403).send(fail(403, 'FORBIDDEN', defaultMessage('FORBIDDEN')));
    try {
      const { runFullBackup } = await import('../services/backup.js');
      const result = await runFullBackup();
      writeSystemLog({
        logType: 'backup',
        level: 'SUCCESS',
        message: `${user.username} 手动触发备份`,
        detail: JSON.stringify({
          sqlite: result.sqlite.success,
          duckdb: result.duckdb.success,
          duckdb_skipped: result.duckdb.skipped === true,
        }),
      });
      return reply.send(ok(result));
    } catch (err) {
      return reply.code(500).send(fail(500, 'INTERNAL_ERROR', String(err)));
    }
  });

  // T41: 列出备份文件
  app.get('/api/admin/backups', async (request, reply) => {
    const user = (request as any).user;
    if (user.role !== 'admin')
      return reply.code(403).send(fail(403, 'FORBIDDEN', defaultMessage('FORBIDDEN')));
    const { BACKUP_DIR } = await import('../services/backup.js');
    const fs = await import('node:fs');
    const path = await import('node:path');
    try {
      if (!fs.existsSync(BACKUP_DIR)) return reply.send(ok([]));
      const entries = fs
        .readdirSync(BACKUP_DIR)
        .map((name: string) => {
          const full = path.join(BACKUP_DIR, name);
          const stat = fs.statSync(full);
          return { name, size: stat.size, modified: stat.mtime.toISOString() };
        })
        .sort((a: any, b: any) => b.modified.localeCompare(a.modified));
      return reply.send(ok(entries));
    } catch (err) {
      return reply.code(500).send(fail(500, 'INTERNAL_ERROR', String(err)));
    }
  });

  // T41 ⑤: 从备份恢复（二次确认 + system_log 留痕）
  app.post('/api/admin/backup/:file/restore', async (request, reply) => {
    const operator = (request as any).user;
    if (operator.role !== 'admin')
      return reply.code(403).send(fail(403, 'FORBIDDEN', defaultMessage('FORBIDDEN')));

    const { file } = request.params as { file: string };
    const body = (request.body ?? {}) as { confirm?: boolean };

    // 破坏性操作要求显式二次确认（AGENTS.md：减仓清仓类校验同理）
    if (body.confirm !== true) {
      return reply
        .code(400)
        .send(
          fail(
            400,
            'CONFIRM_REQUIRED',
            '恢复备份会覆盖当前业务库/纸面账本，请传 { "confirm": true } 二次确认',
          ),
        );
    }

    // PA-15：备份清单覆盖两类 SQLite（business.db / backtest.db，后者含 paper_* 账本），
    // 按文件名前缀分派到各自的恢复流程（各库独立的路径、白名单与校验）。
    const { restoreSQLiteBackup, restoreBacktestBackup } = await import('../services/backup.js');
    const name = decodeURIComponent(file);
    const result = name.startsWith('backtest.db.') ? restoreBacktestBackup(name) : restoreSQLiteBackup(name);
    if (!result.success) {
      return reply.code(400).send(fail(400, 'RESTORE_FAILED', result.error ?? '备份恢复失败'));
    }

    writeSystemLog({
      logType: 'trigger_manual',
      level: 'SUCCESS',
      message: `${operator.username} 从备份恢复 SQLite 库：${name}`,
      detail: `scope=${name.startsWith('backtest.db.') ? 'backtest' : 'business'} safety_backup=${result.safetyBackup ?? '无'}`,
    });

    return reply.send(ok({ file: name, safetyBackup: result.safetyBackup }));
  });
}
