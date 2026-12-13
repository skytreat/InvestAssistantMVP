import { resolveDuckDBPath } from '../db/duckdb.js';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { ConfigStore } from '../config/configStore.js';
import { DuckDBInstance } from '@duckdb/node-api';
import Database from 'better-sqlite3';
import { resolveBacktestDbPath } from './backtest/store/backtestDb.js';
import { PaperStore } from './paper/store.js';
import { writeSystemLog } from './logger.js';

/**
 * 备份（T30）：SQLite 恒常 + DuckDB 可配置开关（DEC-13）
 *
 * SQLite：better-sqlite3 db.backup(path) 热备份（零停机，AGENTS.md 推荐）
 * DuckDB：COPY <对象> TO parquet，对象清单见 QUOTE_BACKUP_OBJECTS（T100 覆盖面补齐：除权/日历/分类表一并导出）
 *   （本质 SELECT 导出，不写 DuckDB 本身，符合只读硬约束）
 *   - 服务器实测 v_stock_qfq 全量 821MB parquet 几秒跑完
 *
 * 保留策略：本地 /opt/invol/IA_Prod/backup/ 行情 7 天 / 业务 30 天，清理过期文件
 * OCI Object Storage rclone copyto：MVP 简化——备份到本地足够（用户手动跑 cron mount 后再扩）
 */

// 默认备份目录：用相对路径 data/backup（Windows 能跑；服务器部署时 export BACKUP_DIR=/opt/invol/IA_Prod/backup 覆盖）
export const BACKUP_DIR = process.env.BACKUP_DIR ?? path.resolve('data', 'backup');
// ⚠️ **分级保留期**（D-6 裁决 L2：b）—— Requirements §4.2 #13 / SDD §6.5：
//   行情数据（可重建）保留 7 天；业务数据（不可重建）保留 30 天。
//   之前的实现是统一 3 天，把唯一有业务意义的分级抹平了 —— 2026-10-22 修正。
export const QUOTE_RETENTION_DAYS = 7;
export const BUSINESS_RETENTION_DAYS = 30;

/**
 * DuckDB 行情备份对象清单（T100 覆盖面补齐，2026-12-13）：
 * 原实现只导出 `v_stock_qfq`，除权（raw_gbbq）/交易日历（raw_holidays）/标的分类
 * （raw_symbol_class）与 ETF 视图（v_etf_qfq）不在备份内 —— 行情库丢失时这几张表
 * 无法从备份恢复。逐对象导出、逐对象容错（见 backupDuckDB）。
 */
export const QUOTE_BACKUP_OBJECTS = [
  'v_stock_qfq',
  'v_etf_qfq',
  'raw_gbbq',
  'raw_holidays',
  'raw_symbol_class',
] as const;

/**
 * 行情库备份开关（DEC-13 / Requirements §4.2 #12-#13）
 *
 * 默认开启；**仅** `ENABLE_QUOTE_BACKUP=false` 关闭。
 * ⚠️ 必须**每次调用时**惰性读取：`--coverage` 会在 setupFiles 之前加载模块，
 *    模块顶层常量会固化成导入瞬间的环境（AGENTS.md「CI 三陷阱」#2）。
 * ⚠️ 只影响 DuckDB 行情库（可由 tdx2db 重建）；SQLite 业务库不可重建，
 *    备份恒常执行，不受本开关影响。
 */
export function isQuoteBackupEnabled(): boolean {
  return process.env.ENABLE_QUOTE_BACKUP !== 'false';
}

function _ensureBackupDir(): void {
  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }
}

function _date(): string {
  const d = new Date();
  const offset = 8 * 60; // UTC+8
  const local = new Date(d.getTime() + offset * 60 * 1000);
  return local.toISOString().slice(0, 10);
}

export function _retentionDaysFor(name: string): number {
  // 行情备份产物（parquet）：7 天；业务备份产物（SQLite VACUUM INTO）：30 天；
  // 其余文件（目录、未知扩展名）按业务的 30 天处理，宁可多留也不误删。
  if (name.endsWith('.parquet') && QUOTE_BACKUP_OBJECTS.some((obj) => name.startsWith(`${obj}.`))) {
    return QUOTE_RETENTION_DAYS;
  }
  return BUSINESS_RETENTION_DAYS;
}

export function _deleteOldBackups(): number {
  _ensureBackupDir();
  let deleted = 0;
  const entries = fs.readdirSync(BACKUP_DIR);
  for (const name of entries) {
    const full = path.join(BACKUP_DIR, name);
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      const cutoff = Date.now() - _retentionDaysFor(name) * 24 * 60 * 60 * 1000;
      if (stat.mtimeMs < cutoff) {
        fs.unlinkSync(full);
        deleted++;
      }
    } catch {
      /* 忽略 */
    }
  }
  return deleted;
}

/**
 * SQLite 热备份（better-sqlite3 db.backup）
 *
 * better-sqlite3 v13 起 db.backup() 变为 async，必须 await。
 * 参见 backup.js:33（backup 返回 Promise，内部 setImmediate 步进 transfer）。
 */
export async function backupSQLite(): Promise<{ success: boolean; size?: number; error?: string }> {
  try {
    _ensureBackupDir();
    const db = ConfigStore.getInstance().db;
    const out = path.join(BACKUP_DIR, `business.db.${_date()}`);
    await db.backup(out);
    const size = fs.statSync(out).size;
    writeSystemLog({
      logType: 'backup',
      level: 'INFO',
      message: `SQLite 备份成功`,
      detail: `file=${out} size=${size}`,
    });
    return { success: true, size };
  } catch (err: any) {
    writeSystemLog({ logType: 'backup', level: 'ERROR', message: `SQLite 备份失败`, detail: String(err) });
    return { success: false, error: String(err) };
  }
}

/**
 * DuckDB COPY TO parquet（本质 SELECT 导出，不写 DuckDB 本身）
 * Fastify 进程只有 SELECT 权限也能做，符合 AGENTS.md 硬约束
 */
export async function backupDuckDB(): Promise<{
  success: boolean;
  size?: number;
  skipped?: boolean;
  error?: string;
  /** 成功导出的对象名清单（T100 起多对象导出；全失败/关闭时为空） */
  exported?: string[];
  /** 导出失败的对象名清单（逐对象容错：部分失败不算整备份失败） */
  failed?: string[];
}> {
  // 关闭时：不建目录、不打开 DuckDB、不写 parquet，仅留一条 SKIP 日志。
  if (!isQuoteBackupEnabled()) {
    writeSystemLog({
      logType: 'backup',
      level: 'SKIP',
      message: 'DuckDB 备份已跳过（ENABLE_QUOTE_BACKUP=false）',
      detail: 'quote_backup=SKIP reason=config_disabled',
    });
    return { success: true, skipped: true };
  }

  try {
    _ensureBackupDir();
    // ⚠️ 必须复用 `db/duckdb.ts` 的解析器 —— 两处各读一遍 env 会在测试档位切换时口径不一
    const duckdbPath = resolveDuckDBPath();
    const date = _date();

    const inst = await DuckDBInstance.create(duckdbPath, { access_mode: 'READ_ONLY' });
    const conn = await inst.connect();
    // ⚠️ 备份期间 Fastify 也拿不到库（backup 与 tdx2db 都在写）⇒
    //    本函数在 direction A 的哨兵窗口内被调用时，必须先 close instance。
    //    此处 duckdb.ts 单例已 close（由 enterDuckDBWriteWindow 或手动 close），
    //    故这里创建的 instance 是独立的、短生命周期的只读 instance。
    // ⚠️ T100 多对象逐个容错：某对象不存在/导出失败只记 failed，不拖垮整夜备份；
    //    全部失败才算备份失败。对象名来自硬编码清单，无用户输入，无注入面。
    const exported: string[] = [];
    const failed: string[] = [];
    const failureDetails: string[] = [];
    let totalSize = 0;
    for (const obj of QUOTE_BACKUP_OBJECTS) {
      const out = path.join(BACKUP_DIR, `${obj}.${date}.parquet`);
      try {
        await conn.runAndReadAll(`COPY ${obj} TO '${out}' (FORMAT PARQUET)`);
        totalSize += fs.statSync(out).size;
        exported.push(obj);
      } catch (err: any) {
        failed.push(obj);
        failureDetails.push(`${obj}: ${String(err?.message ?? err).split('\n')[0]}`);
      }
    }

    if (exported.length === 0) {
      const error = `全部行情备份对象导出失败: ${failureDetails.join('; ')}`;
      writeSystemLog({ logType: 'backup', level: 'ERROR', message: `DuckDB 备份失败`, detail: error });
      return { success: false, error, exported, failed };
    }
    if (failed.length > 0) {
      writeSystemLog({
        logType: 'backup',
        level: 'WARN',
        message: `DuckDB 备份部分成功`,
        detail: `exported=${exported.join(',')} failed=${failureDetails.join('; ')} size=${totalSize}`,
      });
    } else {
      writeSystemLog({
        logType: 'backup',
        level: 'INFO',
        message: `DuckDB 备份成功`,
        detail: `objects=${exported.join(',')} size=${totalSize}`,
      });
    }
    return { success: true, size: totalSize, exported, failed };
  } catch (err: any) {
    writeSystemLog({ logType: 'backup', level: 'ERROR', message: `DuckDB 备份失败`, detail: String(err) });
    return { success: false, error: String(err) };
  }
}

/**
 * 回测 / 纸面账本库热备份（PA-15）
 *
 * 纸面账本（`paper_*`）与回测结果（`bt_*`）同库（D1：`data/backtest.db`）⇒ 一次备份两者全覆盖。
 * - 源库可能正被 `PaperStore` / `BacktestStore` 打开（WAL）：用 SQLite 在线备份 API，读已提交页，不加写锁；
 * - 这里**另开只读连接**（不复用 `PaperStore.getInstance()`：那会顺带建表写库，且备份不该依赖单例是否已初始化）；
 * - 文件不存在 ⇒ SKIP（从未跑过回测/纸面），不视为失败。
 */
export async function backupBacktestDb(): Promise<{
  success: boolean;
  size?: number;
  skipped?: boolean;
  error?: string;
}> {
  try {
    _ensureBackupDir();
    const dbPath = resolveBacktestDbPath();
    if (!fs.existsSync(dbPath)) {
      writeSystemLog({
        logType: 'backup',
        level: 'SKIP',
        message: '回测/纸面账本备份跳过（库文件不存在）',
        detail: `reason=not_exists path=${dbPath}`,
      });
      return { success: true, skipped: true };
    }
    const out = path.join(BACKUP_DIR, `backtest.db.${_date()}`);
    const src = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      await src.backup(out);
    } finally {
      src.close();
    }
    const size = fs.statSync(out).size;
    writeSystemLog({
      logType: 'backup',
      level: 'INFO',
      message: '回测/纸面账本备份成功',
      detail: `file=${out} size=${size}`,
    });
    return { success: true, size };
  } catch (err: any) {
    writeSystemLog({
      logType: 'backup',
      level: 'ERROR',
      message: '回测/纸面账本备份失败',
      detail: String(err),
    });
    return { success: false, error: String(err) };
  }
}

/**
 * OCI Object Storage 上传（MVP T30 降级逻辑）
 *
 * 前提：服务器上 rclone 已配置好 oci remote（rclone config create oci swift ...）
 *   - export ENABLE_OCI_BACKUP=true 开启
 *   - export OCI_REMOTE="oci:invest-assistant-backup" 可覆盖
 *   - export OCI_MAX_AGE=30d OCI 端对象保留期（rclone copyto --max-age 参数）
 *
 * 降级：
 *   - ENABLE_OCI_BACKUP 未设置 → 直接跳过
 *   - rclone 执行失败 → 写 WARN 日志，本地保留 3 天继续
 *   - backup 是独立 cron，不经过 pluginEngine 50ms 沙盒，execSync 阻塞没关系
 */
function _uploadToOCI(files: string[]): { success: boolean; uploaded: number; error?: string } {
  if (process.env.ENABLE_OCI_BACKUP !== 'true') {
    return { success: true, uploaded: 0 }; // 未开启 → 静默跳过
  }

  const remote = process.env.OCI_REMOTE ?? 'oci:invest-assistant-backup';
  let uploaded = 0;

  for (const file of files) {
    const basename = path.basename(file);
    try {
      execSync(`rclone copyto "${file}" "${remote}/${basename}"`, {
        encoding: 'utf-8',
        timeout: 120_000,
        stdio: 'pipe',
      });
      uploaded++;
      writeSystemLog({
        logType: 'backup',
        level: 'INFO',
        message: 'OCI 上传成功',
        detail: `file=${basename} remote=${remote}`,
      });
    } catch (err: any) {
      const msg = String(err?.stderr ?? err?.message ?? err);
      writeSystemLog({
        logType: 'backup',
        level: 'WARN',
        message: 'OCI 上传失败（本地备份保留）',
        detail: `file=${basename} error=${msg.slice(0, 200)}`,
      });
    }
  }

  return { success: true, uploaded };
}

/**
 * 一键备份（SQLite 恒常 + 回测/纸面账本恒常 + DuckDB 受 ENABLE_QUOTE_BACKUP 控制）+ 可选 OCI 上传
 */
export async function runFullBackup(): Promise<{
  sqlite: { success: boolean; size?: number };
  backtest: { success: boolean; size?: number; skipped?: boolean };
  duckdb: { success: boolean; size?: number; skipped?: boolean };
  cleanedFiles: number;
  ociUploaded?: number;
}> {
  const sqliteResult = await backupSQLite();
  const backtestResult = await backupBacktestDb();
  const duckdbResult = await backupDuckDB();
  const cleaned = _deleteOldBackups();

  // OCI 上传（MVP T30）
  let ociUploaded: number | undefined;
  try {
    const files: string[] = [];
    const date = _date();
    const sqlitePath = path.join(BACKUP_DIR, `business.db.${date}`);
    const backtestPath = path.join(BACKUP_DIR, `backtest.db.${date}`);
    if (fs.existsSync(sqlitePath)) files.push(sqlitePath);
    if (fs.existsSync(backtestPath)) files.push(backtestPath);
    // T100：行情 parquet 已扩为多对象（QUOTE_BACKUP_OBJECTS），全部一并上传
    for (const obj of QUOTE_BACKUP_OBJECTS) {
      const duckdbPath = path.join(BACKUP_DIR, `${obj}.${date}.parquet`);
      if (fs.existsSync(duckdbPath)) files.push(duckdbPath);
    }
    const ociResult = _uploadToOCI(files);
    ociUploaded = ociResult.uploaded;
  } catch {
    /* OCI 上传任何异常不影响主流程 */
  }

  return {
    sqlite: { success: sqliteResult.success, size: sqliteResult.size },
    backtest: {
      success: backtestResult.success,
      size: backtestResult.size,
      skipped: backtestResult.skipped,
    },
    duckdb: {
      success: duckdbResult.success,
      size: duckdbResult.size,
      skipped: duckdbResult.skipped,
    },
    cleanedFiles: cleaned,
    ociUploaded,
  };
}

/** 可恢复的 SQLite 业务库备份文件名（backupSQLite 产出的命名规范） */
const RESTORE_FILE_RE = /^business\.db\.\d{4}-\d{2}-\d{2}$/;

/** 可恢复的回测 / 纸面账本备份文件名（backupBacktestDb 产出的命名规范） */
const RESTORE_BACKTEST_FILE_RE = /^backtest\.db\.\d{4}-\d{2}-\d{2}$/;

/**
 * 从备份恢复回测 / 纸面账本库（PA-15）
 *
 * 与 `restoreSQLiteBackup` 同构（白名单 + 安全备份 + 断连替换 + 重开校验），差异：
 *   - 目标是 `resolveBacktestDbPath()`（D1：`data/backtest.db`），**不是**业务库；
 *   - 替换前先关闭 `PaperStore` 单例（Windows 上被打开的文件无法覆盖）；
 *   - 预校验备份内容含 `paper_account`，避免把回测库/别的库顶进纸面账本位置。
 */
export function restoreBacktestBackup(fileName: string): RestoreResult {
  if (!RESTORE_BACKTEST_FILE_RE.test(fileName)) {
    return { success: false, error: `文件名非法（仅接受 backtest.db.YYYY-MM-DD）：${fileName}` };
  }

  const backupRoot = path.resolve(BACKUP_DIR);
  const source = path.resolve(backupRoot, fileName);
  if (!source.startsWith(backupRoot + path.sep)) {
    return { success: false, error: '路径越界，拒绝恢复' };
  }
  if (!fs.existsSync(source)) {
    return { success: false, error: `备份文件不存在：${fileName}` };
  }

  const dbPath = resolveBacktestDbPath();
  const safetyName = `backtest.db.${_date()}.pre-restore-${Date.now()}`;
  const safetyPath = path.join(backupRoot, safetyName);

  try {
    // 1. 预校验：备份里必须真有纸面账本表（防止用回测库/坏文件覆盖当前账本）
    const probe = new Database(source, { readonly: true, fileMustExist: true });
    try {
      const has = probe
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='paper_account'`)
        .get() as { name: string } | undefined;
      if (!has) throw new Error('备份内容不完整，缺少 paper_account');
    } finally {
      probe.close();
    }

    // 2. 安全备份（当前账本 → pre-restore，恢复错了可回滚）
    fs.mkdirSync(backupRoot, { recursive: true });
    const hadCurrent = fs.existsSync(dbPath);
    if (hadCurrent) fs.copyFileSync(dbPath, safetyPath);

    // 3. 断连 → 替换 → 清 WAL 残留
    PaperStore.resetInstance();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.copyFileSync(source, dbPath);
    for (const suffix of ['-wal', '-shm']) {
      try {
        fs.unlinkSync(dbPath + suffix);
      } catch {
        /* 不存在即可 */
      }
    }

    // 4. 重开并校验（PaperStore 构造会跑建表 + 隔离校验；能读到行数即证明库可读）
    const store = PaperStore.getInstance();
    const count = (store.db.prepare('SELECT COUNT(*) AS c FROM paper_account').get() as { c: number }).c;
    writeSystemLog({
      logType: 'backup',
      level: 'SUCCESS',
      message: `回测/纸面账本备份恢复完成：${fileName}`,
      detail: `safety_backup=${hadCurrent ? safetyName : '无'} paper_accounts=${count}`,
    });

    return { success: true, safetyBackup: hadCurrent ? safetyName : undefined };
  } catch (err: any) {
    writeSystemLog({
      logType: 'backup',
      level: 'ERROR',
      message: `回测/纸面账本备份恢复失败：${fileName}`,
      detail: String(err),
    });
    return { success: false, error: String(err) };
  }
}

export interface RestoreResult {
  success: boolean;
  /** 恢复前的自动安全备份文件名（回滚用） */
  safetyBackup?: string;
  error?: string;
}

/**
 * 从备份恢复 SQLite 业务库（T41 ⑤ / SDD §5.6）
 *
 * 流程：
 *   1. 校验文件名（严格白名单正则 + 路径穿越防护）
 *   2. 先给当前库打一份 .pre-restore 安全备份（恢复错了还能滚回去）
 *   3. 关闭 ConfigStore 连接 → 替换库文件 → 删掉残留的 -wal/-shm
 *   4. 重开连接，确认新库可读（SELECT 1 + 关键表存在）
 *
 * ⚠️ DuckDB 行情层不参与恢复：它是可重建的派生数据（AGENTS.md 行情硬约束），
 *    恢复 SQLite 后由下一次 tdx2db 更新自然回到一致状态。
 */
export function restoreSQLiteBackup(fileName: string): RestoreResult {
  // 1. 文件名白名单 —— 挡掉 ../、绝对路径、parquet 等一切非备份产物
  if (!RESTORE_FILE_RE.test(fileName)) {
    return { success: false, error: `文件名非法（仅接受 business.db.YYYY-MM-DD）：${fileName}` };
  }

  const backupRoot = path.resolve(BACKUP_DIR);
  const source = path.resolve(backupRoot, fileName);
  // 二次确认没有跳出备份目录
  if (!source.startsWith(backupRoot + path.sep)) {
    return { success: false, error: '路径越界，拒绝恢复' };
  }
  if (!fs.existsSync(source)) {
    return { success: false, error: `备份文件不存在：${fileName}` };
  }

  const dbPath = ConfigStore.getInstance().getDbPath();
  const safetyName = `business.db.${_date()}.pre-restore-${Date.now()}`;
  const safetyPath = path.join(backupRoot, safetyName);

  try {
    // 2. 安全备份（同步备份，避免与后续断连竞争）
    fs.mkdirSync(backupRoot, { recursive: true });
    fs.copyFileSync(dbPath, safetyPath);

    // 3. 断连 → 替换 → 清 WAL 残留
    ConfigStore.resetInstance();
    fs.copyFileSync(source, dbPath);
    for (const suffix of ['-wal', '-shm']) {
      try {
        fs.unlinkSync(dbPath + suffix);
      } catch {
        /* 不存在即可 */
      }
    }

    // 4. 重开并校验新库
    const db = ConfigStore.getInstance().db;
    db.prepare('SELECT 1').get();
    const tables = (
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('user_account','user_trade_record')`,
        )
        .all() as { name: string }[]
    ).map((r) => r.name);
    if (tables.length !== 2) {
      throw new Error(
        `备份内容不完整，缺少关键表：${['user_account', 'user_trade_record'].filter((t) => !tables.includes(t)).join(', ')}`,
      );
    }

    const count = (db.prepare('SELECT COUNT(*) AS c FROM user_trade_record').get() as { c: number }).c;
    writeSystemLog({
      logType: 'backup',
      level: 'SUCCESS',
      message: `SQLite 备份恢复完成：${fileName}`,
      detail: `safety_backup=${safetyName} trade_records=${count}`,
    });

    return { success: true, safetyBackup: safetyName };
  } catch (err: any) {
    writeSystemLog({
      logType: 'backup',
      level: 'ERROR',
      message: `SQLite 备份恢复失败：${fileName}`,
      detail: String(err),
    });
    return { success: false, error: String(err) };
  }
}
