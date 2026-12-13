/**
 * backup.test.ts — 单元测试 src/services/backup.ts
 *
 * 覆盖：
 *   1. _deleteOldBackups：超过 RETENTION_DAYS 的文件被删除，过期阈值边界
 *   2. backupSQLite 成功路径：返回 { success: true, size } 且 writeSystemLog 调 INFO
 *   3. backupSQLite 失败降级：db.backup 抛错 → 返回 { success: false, error } 且 writeSystemLog 调 ERROR
 *   4. **backup_restore_duckdb**（SDD §12.5 F11）：真跑 DuckDB 备份 → 恢复 → COUNT(*) 一致
 *   5. **backup_restore_sqlite**（SDD §12.5 F10）：真跑 SQLite 备份 → 破坏数据 → 恢复 → 逐行一致
 *
 * 关键：backup.ts 顶层有 `const BACKUP_DIR = process.env.BACKUP_DIR ?? path.resolve('data', 'backup')`
 *       必须在 backup.ts 被 evaluate 之前设好 env，因此用动态 import + top-level await 保证时序。
 *       ConfigStore 构造是惰性的，静态 import 没问题。
 *
 * ⚠️ **隔离铁律**：本文件的 SQLite 库、备份目录、DuckDB 文件**全部在 mkdtemp 临时目录**里，
 *    绝不读写 `data/quotes.duckdb`（1.2GB 真实行情库）与 `data/business.db`。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { DuckDBInstance } from '@duckdb/node-api';

// === 必须在 backup.ts 被加载前设好 env ===
const TMP_DIR = mkdtempSync(path.join(os.tmpdir(), 'invest-backup-'));
const TEST_BACKUP_DIR = path.join(TMP_DIR, 'backup');
const TEST_DB = path.join(TMP_DIR, 'backup-test.db');
/** F11 用：临时 DuckDB（被备份对象）—— 绝不碰 data/quotes.duckdb */
const TEST_DUCKDB = path.join(TMP_DIR, 'quotes-test.duckdb');
/** F11 用：GZIP 导出专用源库（backupDuckDB 内部不关 instance，会锁住 TEST_DUCKDB） */
const TEST_DUCKDB_GZIP = path.join(TMP_DIR, 'quotes-gzip-source.duckdb');
/** T100 多对象导出用：含全部 5 个备份对象的临时 DuckDB（独立文件，避免与 F11 源库锁冲突） */
const TEST_DUCKDB_MULTI = path.join(TMP_DIR, 'quotes-multi.duckdb');
/** T100 部分容错用：仅含 v_stock_qfq 的临时 DuckDB */
const TEST_DUCKDB_SPARSE = path.join(TMP_DIR, 'quotes-sparse.duckdb');
/** F11 用：恢复目标 DuckDB */
const RESTORE_DUCKDB = path.join(TMP_DIR, 'quotes-restored.duckdb');
const ORIGINAL_SQLITE_DB_PATH = process.env.SQLITE_DB_PATH;
const ORIGINAL_BACKUP_DIR = process.env.BACKUP_DIR;
const ORIGINAL_DUCKDB_PATH = process.env.DUCKDB_PATH;

process.env.SQLITE_DB_PATH = TEST_DB;
process.env.BACKUP_DIR = TEST_BACKUP_DIR;
process.env.DUCKDB_PATH = TEST_DUCKDB;

// 静态 import ConfigStore —— 构造惰性，getInstance 首次调用才 new，此时 env 已设好
import { ConfigStore } from '../../src/config/configStore.js';

// 静态 import logger 命名空间，用于 spyOn writeSystemLog
import * as loggerNs from '../../src/services/logger.js';

// 动态 import backup.js —— 此时 env 已设，backup.ts 内 BACKUP_DIR 会正确读到 TEST_BACKUP_DIR
const backupMod = await import('../../src/services/backup.js');
const {
  backupSQLite,
  backupDuckDB,
  runFullBackup,
  isQuoteBackupEnabled,
  _deleteOldBackups,
  _retentionDaysFor,
  QUOTE_BACKUP_OBJECTS,
  restoreSQLiteBackup,
} = backupMod;

// ================================================================

/** 清理测试 db 及其 WAL / SHM 附属文件 */
function cleanupTestDb(): void {
  for (const ext of ['', '-wal', '-shm', '-journal']) {
    const p = TEST_DB + ext;
    try {
      fs.unlinkSync(p);
    } catch {
      /* 文件被占用或不存在，忽略 */
    }
  }
}

/** 清空备份临时目录 */
function cleanupBackupDir(): void {
  if (!fs.existsSync(TEST_BACKUP_DIR)) return;
  for (const name of fs.readdirSync(TEST_BACKUP_DIR)) {
    try {
      fs.unlinkSync(path.join(TEST_BACKUP_DIR, name));
    } catch {
      /* 忽略 */
    }
  }
}

describe('backup — _deleteOldBackups & backupSQLite', () => {
  beforeAll(() => {
    // 确保 data 目录存在
    const dir = path.dirname(TEST_DB);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    // 清干净（防止上一次跑的残留）
    cleanupTestDb();
    cleanupBackupDir();
    if (!fs.existsSync(TEST_BACKUP_DIR)) {
      fs.mkdirSync(TEST_BACKUP_DIR, { recursive: true });
    }

    // 触发 ConfigStore 初始化（首次 getInstance 会读 SQLITE_DB_PATH，创建 .db 文件 + DDL）
    // ⚠️ 先 resetInstance：vitest 开了 sequence.shuffle，文件内两个 describe 的执行顺序不固定，
    //    另一个 describe 的 afterAll 可能已经把连接 close 掉了 —— 不重开会报
    //    "The database connection is not open"。
    ConfigStore.resetInstance();
    ConfigStore.getInstance();
  });

  afterAll(() => {
    // 关闭 db 连接（Windows 上打开的文件无法 unlink）
    try {
      const store = ConfigStore.getInstance();
      (store.db as any).close();
    } catch {
      /* 忽略 */
    }

    cleanupTestDb();
    cleanupBackupDir();
    try {
      fs.rmdirSync(TEST_BACKUP_DIR);
    } catch {
      /* 非空或不存在，忽略 */
    }

    // 还原环境变量
    if (ORIGINAL_SQLITE_DB_PATH !== undefined) {
      process.env.SQLITE_DB_PATH = ORIGINAL_SQLITE_DB_PATH;
    } else {
      delete process.env.SQLITE_DB_PATH;
    }
    if (ORIGINAL_BACKUP_DIR !== undefined) {
      process.env.BACKUP_DIR = ORIGINAL_BACKUP_DIR;
    } else {
      delete process.env.BACKUP_DIR;
    }
    if (ORIGINAL_DUCKDB_PATH !== undefined) {
      process.env.DUCKDB_PATH = ORIGINAL_DUCKDB_PATH;
    } else {
      delete process.env.DUCKDB_PATH;
    }

    vi.restoreAllMocks();
  });

  // ---------------------------------------------------------
  // 1. _deleteOldBackups 单元测试
  // ---------------------------------------------------------
  describe('_deleteOldBackups — 过期文件清理', () => {
    it('3 个文件（2 天前 / 4 天前 / 今天）→ 只删 4 天前的 → deleted=1', () => {
      // 先清目录
      cleanupBackupDir();

      const now = Date.now();
      const twoDaysAgo = new Date(now - 2 * 24 * 60 * 60 * 1000);
      const eightDaysAgo = new Date(now - 8 * 24 * 60 * 60 * 1000);
      const today = new Date(now);

      const file2 = path.join(TEST_BACKUP_DIR, 'v_stock_qfq.2days.parquet');
      const file4 = path.join(TEST_BACKUP_DIR, 'v_stock_qfq.8days.parquet');
      const file0 = path.join(TEST_BACKUP_DIR, 'v_stock_qfq.today.parquet');

      fs.writeFileSync(file2, '2days');
      fs.writeFileSync(file4, '4days');
      fs.writeFileSync(file0, 'today');

      fs.utimesSync(file2, twoDaysAgo, twoDaysAgo);
      fs.utimesSync(file4, eightDaysAgo, eightDaysAgo);
      fs.utimesSync(file0, today, today);

      const deleted = _deleteOldBackups();

      expect(deleted).toBe(1);

      // 8 天前的被删除（行情保留期 7 天，8 > 7）
      expect(fs.existsSync(file4)).toBe(false);
      // 2 天前的保留（RETENTION_DAYS=3，2 < 3）
      expect(fs.existsSync(file2)).toBe(true);
      // 今天的保留
      expect(fs.existsSync(file0)).toBe(true);
    });

    it('目录为空 → deleted=0', () => {
      cleanupBackupDir();
      const deleted = _deleteOldBackups();
      expect(deleted).toBe(0);
    });

    it('目录中全是过期文件 → 全部删除', () => {
      cleanupBackupDir();
      const now = Date.now();
      const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000);
      const fortyDaysAgo = new Date(now - 40 * 24 * 60 * 60 * 1000);

      // 业务产物（SQLite 备份）→ 30 天阈值 ⇒ 10 天前仍保留
      for (let i = 0; i < 3; i++) {
        const full = path.join(TEST_BACKUP_DIR, `business.${i}.db`);
        fs.writeFileSync(full, 'old');
        fs.utimesSync(full, tenDaysAgo, tenDaysAgo);
      }
      // 行情产物（parquet）→ 7 天阈值 ⇒ 10 天前被删
      for (let i = 0; i < 2; i++) {
        const full = path.join(TEST_BACKUP_DIR, `v_stock_qfq.old${i}.parquet`);
        fs.writeFileSync(full, 'old');
        fs.utimesSync(full, tenDaysAgo, tenDaysAgo);
      }
      // 业务产物 → 30 天阈值 ⇒ 40 天前被删
      const stale = path.join(TEST_BACKUP_DIR, 'business.stale.db');
      fs.writeFileSync(stale, 'stale');
      fs.utimesSync(stale, fortyDaysAgo, fortyDaysAgo);

      const deleted = _deleteOldBackups();
      // 2 个行情 parquet（7 天阈值）+ 1 个 40 天前的业务 db（30 天阈值）= 3
      expect(deleted).toBe(3);
      // 3 个 10 天前的业务 db 仍保留
      expect(fs.readdirSync(TEST_BACKUP_DIR).length).toBe(3);
    });
  });

  // ---------------------------------------------------------
  // 2. backupSQLite 成功路径
  // ---------------------------------------------------------
  describe('backupSQLite — 成功路径', () => {
    it('正常备份 → 返回 { success: true, size: number } 且 writeSystemLog 调 INFO', async () => {
      cleanupBackupDir();
      vi.restoreAllMocks();

      const logSpy = vi.spyOn(loggerNs, 'writeSystemLog');
      const result = await backupSQLite();

      expect(result.success).toBe(true);
      expect(typeof result.size).toBe('number');
      expect(result.size!).toBeGreaterThanOrEqual(0);
      expect(result.error).toBeUndefined();

      // writeSystemLog 应被调一次，level=INFO，logType=backup
      expect(logSpy).toHaveBeenCalled();
      const callArgs = logSpy.mock.calls.map((c) => c[0]);
      const backupInfoCalls = callArgs.filter((arg) => arg?.logType === 'backup' && arg?.level === 'INFO');
      expect(backupInfoCalls.length).toBeGreaterThanOrEqual(1);

      vi.restoreAllMocks();
    });
  });

  // ---------------------------------------------------------
  // 3. backupSQLite 失败降级（catch 分支）
  // ---------------------------------------------------------
  describe('backupSQLite — 失败降级', () => {
    it('db.backup 抛 Error("disk full") → 返回 { success: false, error: "disk full" }', async () => {
      vi.restoreAllMocks();

      // mock db.backup 抛错（db.backup 在 better-sqlite3 v13 起是 async，这里用 async throw 模拟）
      const db = ConfigStore.getInstance().db;
      vi.spyOn(db, 'backup').mockImplementation(async () => {
        throw new Error('disk full');
      });

      const logSpy = vi.spyOn(loggerNs, 'writeSystemLog');

      const result = await backupSQLite();

      expect(result.success).toBe(false);
      expect(result.error).toContain('disk full');
      expect(result.size).toBeUndefined();

      // writeSystemLog 应被调一次，level=ERROR，logType=backup
      expect(logSpy).toHaveBeenCalled();
      const callArgs = logSpy.mock.calls.map((c) => c[0]);
      const backupErrorCalls = callArgs.filter((arg) => arg?.logType === 'backup' && arg?.level === 'ERROR');
      expect(backupErrorCalls.length).toBeGreaterThanOrEqual(1);
      expect(backupErrorCalls[0]?.message).toContain('备份失败');

      vi.restoreAllMocks();
    });

    it('db.backup 抛非 Error 对象也能返回降级结果', async () => {
      vi.restoreAllMocks();

      const db = ConfigStore.getInstance().db;
      vi.spyOn(db, 'backup').mockImplementation(async () => {
        // 故意抛非 Error 的普通对象，验证备份失败时 String(err) 兜底不抛异常
        // eslint-disable-next-line no-throw-literal
        throw { code: 'EACCES', msg: 'permission denied' };
      });

      const logSpy = vi.spyOn(loggerNs, 'writeSystemLog');

      const result = await backupSQLite();

      expect(result.success).toBe(false);
      expect(typeof result.error).toBe('string'); // String(err) 对任何类型都安全
      expect(result.size).toBeUndefined();

      // 确保 ERROR 日志也被写了
      const callArgs = logSpy.mock.calls.map((c) => c[0]);
      const backupErrorCalls = callArgs.filter((arg) => arg?.logType === 'backup' && arg?.level === 'ERROR');
      expect(backupErrorCalls.length).toBeGreaterThanOrEqual(1);

      vi.restoreAllMocks();
    });
  });
});

// ================================================================
// G10 · ENABLE_QUOTE_BACKUP（DEC-13 / Requirements §4.2 #12-#13）
//
// 契约：默认 true；仅字面量 'false' 关闭；关闭时 DuckDB 不打开、不写 parquet，
//       SQLite 业务库备份恒常执行；未设置 / 'true' 与现状一致。
// ⚠️ 反向验证：若实现忽略开关（仍打开 DuckDB / 仍产 parquet），本组用例必须 FAIL。
// ================================================================
describe('ENABLE_QUOTE_BACKUP — 行情库备份开关', () => {
  const ORIGINAL_ENABLE_QUOTE_BACKUP = process.env.ENABLE_QUOTE_BACKUP;

  afterEach(() => {
    if (ORIGINAL_ENABLE_QUOTE_BACKUP !== undefined) {
      process.env.ENABLE_QUOTE_BACKUP = ORIGINAL_ENABLE_QUOTE_BACKUP;
    } else {
      delete process.env.ENABLE_QUOTE_BACKUP;
    }
    if (ORIGINAL_DUCKDB_PATH !== undefined) process.env.DUCKDB_PATH = ORIGINAL_DUCKDB_PATH;
    else delete process.env.DUCKDB_PATH;
  });

  it('默认开启：未设置 / true → true；仅 false → false', () => {
    delete process.env.ENABLE_QUOTE_BACKUP;
    expect(isQuoteBackupEnabled()).toBe(true);

    process.env.ENABLE_QUOTE_BACKUP = 'true';
    expect(isQuoteBackupEnabled()).toBe(true);

    process.env.ENABLE_QUOTE_BACKUP = 'false';
    expect(isQuoteBackupEnabled()).toBe(false);

    // 其他值不关闭（默认开启语义）
    process.env.ENABLE_QUOTE_BACKUP = '0';
    expect(isQuoteBackupEnabled()).toBe(true);
  });

  it('false：backupDuckDB 返回 skipped，且不打开 DuckDB / 不产 parquet', async () => {
    process.env.ENABLE_QUOTE_BACKUP = 'false';
    // 指向不存在的路径：一旦实现真的打开 DuckDB，READ_ONLY 会失败或留下文件
    const sentinel = path.join(TMP_DIR, `quote-backup-disabled-${Date.now()}.duckdb`);
    process.env.DUCKDB_PATH = sentinel;

    fs.mkdirSync(TEST_BACKUP_DIR, { recursive: true });
    const parquetBefore = new Set(
      fs.readdirSync(TEST_BACKUP_DIR).filter((name) => name.endsWith('.parquet')),
    );

    const logSpy = vi.spyOn(loggerNs, 'writeSystemLog').mockImplementation(() => {});
    try {
      const result = await backupDuckDB();

      expect(result).toEqual({ success: true, skipped: true });
      expect(fs.existsSync(sentinel), '关闭时不得打开/创建 DuckDB 文件').toBe(false);

      const parquetAfter = fs.readdirSync(TEST_BACKUP_DIR).filter((name) => name.endsWith('.parquet'));
      expect(parquetAfter.filter((name) => !parquetBefore.has(name))).toEqual([]);

      const skipLog = logSpy.mock.calls
        .map((c) => c[0])
        .find((arg) => arg?.logType === 'backup' && arg?.message?.includes('跳过'));
      expect(skipLog).toBeDefined();
      expect(skipLog?.level).not.toBe('ERROR');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('false：runFullBackup 仍备份 SQLite，DuckDB 标记 skipped', async () => {
    process.env.ENABLE_QUOTE_BACKUP = 'false';
    const sentinel = path.join(TMP_DIR, `quote-backup-full-${Date.now()}.duckdb`);
    process.env.DUCKDB_PATH = sentinel;

    ConfigStore.resetInstance();
    ConfigStore.getInstance();

    fs.mkdirSync(TEST_BACKUP_DIR, { recursive: true });
    const parquetBefore = new Set(
      fs.readdirSync(TEST_BACKUP_DIR).filter((name) => name.endsWith('.parquet')),
    );

    const result = await runFullBackup();

    // SQLite 业务库不可重建 ⇒ 开关不得影响其备份
    expect(result.sqlite.success).toBe(true);
    expect(
      fs.readdirSync(TEST_BACKUP_DIR).some((name) => BACKUP_FILE_RE.test(name)),
      'SQLite 备份产物 business.db.YYYY-MM-DD 必须存在',
    ).toBe(true);

    // 行情库跳过
    expect(result.duckdb).toEqual({ success: true, skipped: true });
    expect(fs.existsSync(sentinel)).toBe(false);
    const parquetAfter = fs.readdirSync(TEST_BACKUP_DIR).filter((name) => name.endsWith('.parquet'));
    expect(parquetAfter.filter((name) => !parquetBefore.has(name))).toEqual([]);
  });
});

// ================================================================
// F11 · backup_restore_duckdb（SDD §12.5 验收项 F11）
//
// 通过标准：「`COPY TO PARQUET GZIP` → `COPY FROM` 恢复 → COUNT(*) 一致」
//
// ⚠️ 隔离铁律：
//   - 被备份对象是**临时目录里新建的一次性 DuckDB**（含 raw_daily 表 + v_stock_qfq 视图），
//     绝不读写 `data/quotes.duckdb`（1.2GB 真实行情库）；
//   - 备份产物写到临时 BACKUP_DIR，不落仓库；
//   - 恢复目标是另一个临时 DuckDB 文件。
//   - 本用例**真跑** COPY TO / COPY FROM / COUNT(*)，不做 mock。
// ================================================================

const DUCKDB_DDL = `CREATE TABLE raw_daily (
    symbol VARCHAR, date DATE, open DOUBLE, high DOUBLE, low DOUBLE,
    close DOUBLE, volume BIGINT, amount DOUBLE)`;

const DUCKDB_ROWS: Array<{ symbol: string; date: string; close: number }> = [
  { symbol: 'sh600001', date: '2026-10-12', close: 10.5 },
  { symbol: 'sh600002', date: '2026-10-12', close: 20.25 },
  { symbol: 'sh600003', date: '2026-10-12', close: 30.75 },
  { symbol: 'sh600001', date: '2026-10-09', close: 10.1 },
  { symbol: 'sh600002', date: '2026-10-09', close: 19.8 },
  { symbol: 'sh600003', date: '2026-10-09', close: 30.2 },
];

/** 造临时 DuckDB（表 + v_stock_qfq 视图）并写入 6 行，返回行数 */
async function createTempDuckDB(file: string): Promise<number> {
  const inst = await DuckDBInstance.create(file);
  const conn = await inst.connect();
  try {
    await conn.runAndReadAll(DUCKDB_DDL);
    await conn.runAndReadAll(`CREATE VIEW v_stock_qfq AS SELECT * FROM raw_daily`);
    for (const r of DUCKDB_ROWS) {
      await conn.runAndReadAll(
        `INSERT INTO raw_daily VALUES ('${r.symbol}', DATE '${r.date}', ` +
          `${r.close}, ${r.close * 1.01}, ${r.close * 0.99}, ${r.close}, 1000000, ${r.close * 1000000})`,
      );
    }
    const res = await conn.runAndReadAll('SELECT COUNT(*) AS c FROM v_stock_qfq');
    return Number(res.getRows()[0][0]);
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

/** 从 parquet 恢复到目标 DuckDB（`COPY ... FROM`），返回恢复后的行数 */
async function restoreFromParquet(parquetPath: string, targetFile: string): Promise<number> {
  const inst = await DuckDBInstance.create(targetFile);
  const conn = await inst.connect();
  try {
    await conn.runAndReadAll(`DROP TABLE IF EXISTS v_stock_qfq`);
    await conn.runAndReadAll(DUCKDB_DDL.replace('raw_daily', 'v_stock_qfq'));
    await conn.runAndReadAll(`COPY v_stock_qfq FROM '${parquetPath}' (FORMAT PARQUET)`);
    const res = await conn.runAndReadAll('SELECT COUNT(*) AS c FROM v_stock_qfq');
    return Number(res.getRows()[0][0]);
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

/** 在临时 DuckDB 上执行 COPY TO PARQUET GZIP，返回产物路径 */
async function copyToParquetGzip(sourceFile: string, outFile: string): Promise<string> {
  const inst = await DuckDBInstance.create(sourceFile);
  const conn = await inst.connect();
  try {
    await conn.runAndReadAll(`COPY v_stock_qfq TO '${outFile}' (FORMAT PARQUET, COMPRESSION GZIP)`);
    return outFile;
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

describe('backup_restore_duckdb — SDD §12.5 F11（DuckDB 行情层备份恢复）', () => {
  let sourceCount = 0;
  let parquetPath = '';

  beforeAll(async () => {
    // 0. 强制指向临时行情库 + 临时 SQLite
    //    （上一个 describe 的 afterAll 已把 env 还原成原值：
    //      若不重设，backupDuckDB 会去读真实的 data/quotes.duckdb —— 违反隔离铁律）
    process.env.DUCKDB_PATH = TEST_DUCKDB;
    process.env.SQLITE_DB_PATH = TEST_DB;
    expect(process.env.DUCKDB_PATH).toBe(TEST_DUCKDB);

    // 重新打开临时 SQLite（上一个 describe 已把连接 close 掉），保证备份日志能落库
    ConfigStore.resetInstance();
    ConfigStore.getInstance();

    // 1. 造临时行情库（被备份对象）
    sourceCount = await createTempDuckDB(TEST_DUCKDB);
    expect(sourceCount).toBe(DUCKDB_ROWS.length);

    // 1b. GZIP 导出专用源库（独立文件：backupDuckDB 不关 instance，会锁住 TEST_DUCKDB）
    expect(await createTempDuckDB(TEST_DUCKDB_GZIP)).toBe(DUCKDB_ROWS.length);

    // 2. 走真实备份实现（services/backup.ts → backupDuckDB，COPY v_stock_qfq TO parquet）
    cleanupBackupDir();
    const result = await backupDuckDB();
    expect(result.success, `DuckDB 备份失败: ${result.error ?? ''}`).toBe(true);
    expect(typeof result.size).toBe('number');
    expect(result.size!).toBeGreaterThan(0);

    // 3. 找到备份产物
    const files = fs.readdirSync(TEST_BACKUP_DIR).filter((f) => f.endsWith('.parquet'));
    expect(files, '备份目录里应产生 parquet 产物').toHaveLength(1);
    parquetPath = path.join(TEST_BACKUP_DIR, files[0]);
    expect(fs.existsSync(parquetPath)).toBe(true);
    expect(fs.statSync(parquetPath).size).toBeGreaterThan(0);
  }, 60000);

  afterAll(() => {
    // 还原 env
    if (ORIGINAL_DUCKDB_PATH !== undefined) {
      process.env.DUCKDB_PATH = ORIGINAL_DUCKDB_PATH;
    } else {
      delete process.env.DUCKDB_PATH;
    }
    if (ORIGINAL_SQLITE_DB_PATH !== undefined) {
      process.env.SQLITE_DB_PATH = ORIGINAL_SQLITE_DB_PATH;
    } else {
      delete process.env.SQLITE_DB_PATH;
    }
    // ⚠️ 这里**不**关闭 ConfigStore 连接、**不**删临时目录：
    //    vitest 开了 sequence.shuffle，本 describe 可能排在另一个 describe 前面，
    //    关连接/删目录会让后续 describe 的用例报 "database connection is not open"。
    //    统一由文件末尾的根级 afterAll 收尾。
  });

  it('backup_restore_duckdb：COPY TO parquet → COPY FROM 恢复 → COUNT(*) 与源库一致', async () => {
    const restoredCount = await restoreFromParquet(parquetPath, RESTORE_DUCKDB);
    expect(restoredCount).toBe(sourceCount);
    expect(restoredCount).toBe(6);
  }, 60000);

  it('backup_restore_duckdb：SDD 指定的 COPY TO PARQUET GZIP → 恢复 → COUNT(*) 一致', async () => {
    const gzipPath = path.join(TMP_DIR, 'v_stock_qfq.gzip.parquet');
    await copyToParquetGzip(TEST_DUCKDB_GZIP, gzipPath);
    expect(fs.existsSync(gzipPath)).toBe(true);
    expect(fs.statSync(gzipPath).size).toBeGreaterThan(0);

    const restoredCount = await restoreFromParquet(gzipPath, RESTORE_DUCKDB);
    expect(restoredCount).toBe(sourceCount);
    expect(restoredCount).toBe(6);
  }, 60000);

  it('恢复出来的数据内容与源库一致（symbol / date / close 抽样比对）', async () => {
    // ⚠️ 自带恢复步骤：vitest 开了 sequence.shuffle，用例顺序不固定，
    //    本用例不能依赖前两个用例已经恢复过 RESTORE_DUCKDB。
    const contentTarget = path.join(TMP_DIR, 'quotes-restored-content.duckdb');
    const restoredCount = await restoreFromParquet(parquetPath, contentTarget);
    expect(restoredCount).toBe(sourceCount);

    const inst = await DuckDBInstance.create(contentTarget);
    const conn = await inst.connect();
    try {
      const res = await conn.runAndReadAll(
        `SELECT symbol, date, close FROM v_stock_qfq ORDER BY symbol, date`,
      );
      const rows = res.getRows().map((r) => ({
        symbol: String(r[0]),
        date: String(r[1]),
        close: Number(r[2]),
      }));
      expect(rows).toHaveLength(6);
      expect(rows[0]).toEqual({ symbol: 'sh600001', date: '2026-10-09', close: 10.1 });
      expect(rows[5]).toEqual({ symbol: 'sh600003', date: '2026-10-12', close: 30.75 });
    } finally {
      conn.closeSync();
      inst.closeSync();
    }
  }, 60000);

  it('备份产物落在临时 BACKUP_DIR，且不触碰真实行情库 data/quotes.duckdb', () => {
    expect(parquetPath.startsWith(TEST_BACKUP_DIR)).toBe(true);
    expect(path.resolve(parquetPath)).not.toContain(path.join('data', 'quotes.duckdb'));
    // 被备份的确实是临时文件
    expect(process.env.DUCKDB_PATH).toBe(TEST_DUCKDB);
    expect(TEST_DUCKDB.startsWith(TMP_DIR)).toBe(true);
  });
});

// ================================================================
// F10 · backup_restore_sqlite（SDD §12.5 F10 —— SQLite 业务层备份恢复）
//
// 通过标准：「造库 → 备份 → 破坏数据 → 恢复 → 逐行一致」
//
// ⚠️ 隔离铁律：
//   - 业务库是**临时目录里新建的一次性 SQLite**（RESTORE_DB），绝不动 data/business.db；
//   - 备份目录是临时 BACKUP_DIR，不落仓库；
//   - 恢复是**破坏性**操作（覆盖库文件 + 重建 ConfigStore 单例）⇒ 必须整套跑在临时库上。
//   - 本用例**真跑** backupSQLite / restoreSQLiteBackup，不 mock（AGENTS.md「注释不是规格」的取证要求）。
//
// ⚠️ 为什么用**独立**的 RESTORE_DB（而不是复用 TEST_DB）：
//   `restoreSQLiteBackup` 会**替换库文件**并重建 ConfigStore 单例 —— 若复用 TEST_DB，
//   会污染同文件其它 describe（它们断言的是 TEST_DB 里的内容）；
//   且 vitest 开了 sequence.shuffle，describe 顺序不固定 ⇒ 污染不可预测。
// ================================================================

/** F10 用：恢复场景的独立临时业务库 */
const RESTORE_DB = path.join(TMP_DIR, 'restore-test.db');

/** backupSQLite 产物的文件名形态（= restoreSQLiteBackup 的白名单正则） */
const BACKUP_FILE_RE = /^business\.db\.\d{4}-\d{2}-\d{2}$/;

/** 交易记录快照行（用于「逐行一致」比对） */
interface TradeSnapshotRow {
  id: number;
  user_id: number;
  asset_code: string;
  trade_type: string;
  trade_date: string;
  trade_time: string;
  quantity: number;
  price: number;
  fee: number;
  remark: string | null;
}

/** 读取全部交易记录（按 id 排序，保证比对顺序稳定） */
function readTradeRows(db: any): TradeSnapshotRow[] {
  return db
    .prepare(
      `SELECT id, user_id, asset_code, trade_type, trade_date, trade_time,
              quantity, price, fee, remark
         FROM user_trade_record
        ORDER BY id`,
    )
    .all() as TradeSnapshotRow[];
}

/**
 * 只清理「白名单形态」的 SQLite 备份文件
 *
 * ⚠️ **不能**用 cleanupBackupDir()：那会把 DuckDB describe 的 parquet 产物一起删掉
 *    （vitest 开了 sequence.shuffle，删除时机不可控）⇒ 只按文件名形态精确删。
 */
function cleanupSqliteBackupFiles(): void {
  if (!fs.existsSync(TEST_BACKUP_DIR)) return;
  for (const name of fs.readdirSync(TEST_BACKUP_DIR)) {
    if (!BACKUP_FILE_RE.test(name)) continue;
    try {
      fs.unlinkSync(path.join(TEST_BACKUP_DIR, name));
    } catch {
      /* ignore */
    }
  }
}

describe('backup_restore_sqlite — SDD §12.5 F10（SQLite 业务层备份恢复）', () => {
  it('造库 → 备份 → 删改数据 → 恢复 → 逐行一致（COUNT(*) + 关键行内容）', async () => {
    // ── 0. 隔离：切到临时业务库（绝不碰 data/business.db）
    //    ⚠️ 必须在**用例体内**改 env：tests/setup.ts 的 afterEach 会把 env 还原成文件级基线，
    //       若放在 beforeAll 里，同 describe 的第二个用例就会看到被还原后的路径。
    const origSqlitePath = process.env.SQLITE_DB_PATH;
    process.env.SQLITE_DB_PATH = RESTORE_DB;
    ConfigStore.resetInstance();

    try {
      const db = ConfigStore.getInstance().db;

      // ── 1. 造一个「有内容」的库
      db.prepare('INSERT INTO user_account (username, password_hash, role) VALUES (?, ?, ?)').run(
        'restore_admin',
        'hash-for-restore-test',
        'admin',
      );
      const userId = (
        db.prepare('SELECT id FROM user_account WHERE username = ?').get('restore_admin') as {
          id: number;
        }
      ).id;

      const insertTrade = db.prepare(
        `INSERT INTO user_trade_record
           (user_id, asset_code, trade_type, trade_date, trade_time, quantity, price, fee, remark)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertTrade.run(userId, 'sh600001', 'buy', '2026-10-20', '09:30:00', 1000, 10.5, 5.25, '备份基线-1');
      insertTrade.run(userId, 'sh600002', 'add', '2026-10-20', '10:00:00', 2000, 20, 3, '备份基线-2');
      insertTrade.run(userId, 'sh600003', 'dividend', '2026-10-20', '15:00:00', 0, 0, 0, '备份基线-3');

      // 备份时点的快照（恢复后要逐行等于它）
      const snapshot = readTradeRows(db);
      expect(snapshot).toHaveLength(3);
      const snapshotCount = (db.prepare('SELECT COUNT(*) AS c FROM user_trade_record').get() as { c: number })
        .c;
      expect(snapshotCount).toBe(3);

      // ── 2. 备份（真跑 better-sqlite3 的 db.backup 热备份）
      cleanupSqliteBackupFiles();
      const backupResult = await backupSQLite();
      expect(backupResult.success, backupResult.error).toBe(true);
      expect(typeof backupResult.size).toBe('number');

      const backupFiles = fs.readdirSync(TEST_BACKUP_DIR).filter((name) => BACKUP_FILE_RE.test(name));
      expect(backupFiles, '备份产物必须落在临时 BACKUP_DIR 且符合白名单形态').toHaveLength(1);
      const backupFile = backupFiles[0];
      const backupPath = path.join(TEST_BACKUP_DIR, backupFile);
      expect(fs.statSync(backupPath).size).toBeGreaterThan(0);
      // 隔离断言：被备份/被恢复的库都在临时目录里
      expect(RESTORE_DB.startsWith(TMP_DIR)).toBe(true);

      // ── 3. 破坏数据：改 1 行 + 删 2 行 + 插 1 行（行数也变了 ⇒ COUNT 断言有意义）
      db.prepare('UPDATE user_trade_record SET price = ?, remark = ? WHERE asset_code = ?').run(
        999.99,
        '已被改坏',
        'sh600001',
      );
      db.prepare('DELETE FROM user_trade_record WHERE asset_code IN (?, ?)').run('sh600002', 'sh600003');
      insertTrade.run(userId, 'sh600009', 'buy', '2026-10-21', '09:35:00', 500, 33.3, 1.1, '恢复后应消失');

      const damaged = readTradeRows(db);
      expect(damaged).toHaveLength(2); // 3 - 2 + 1
      expect(damaged).not.toEqual(snapshot); // 破坏确实生效（否则恢复断言是假绿）

      // ── 4. 恢复（真跑 restoreSQLiteBackup —— 破坏性：覆盖库文件 + 重建 ConfigStore 单例）
      const restoreResult = restoreSQLiteBackup(backupFile);
      expect(restoreResult.success, restoreResult.error).toBe(true);
      expect(restoreResult.safetyBackup).toMatch(/^business\.db\.\d{4}-\d{2}-\d{2}\.pre-restore-/);
      expect(fs.existsSync(path.join(TEST_BACKUP_DIR, restoreResult.safetyBackup!))).toBe(true);

      // ⚠️ 恢复后 ConfigStore 单例已被重建 ⇒ 必须重新取连接（旧句柄已关闭）
      const restoredDb = ConfigStore.getInstance().db;

      // ── 5. 断言：恢复后数据与备份时逐行一致
      const restored = readTradeRows(restoredDb);
      const restoredCount = (
        restoredDb.prepare('SELECT COUNT(*) AS c FROM user_trade_record').get() as { c: number }
      ).c;
      expect(restoredCount).toBe(snapshotCount);
      expect(restored).toHaveLength(snapshot.length);
      expect(restored).toEqual(snapshot); // 逐行一致（含 id / price / fee / remark / trade_time）

      // 关键行内容
      const first = restored.find((r) => r.asset_code === 'sh600001');
      expect(first).toBeDefined();
      expect(first).toMatchObject({
        trade_type: 'buy',
        trade_date: '2026-10-20',
        trade_time: '09:30:00',
        quantity: 1000,
        price: 10.5,
        fee: 5.25,
        remark: '备份基线-1',
      });
      // 被删掉的行回到了备份时的状态
      expect(restored.find((r) => r.asset_code === 'sh600003')).toBeDefined();
      // 破坏时插入的行不该存在
      expect(restored.find((r) => r.asset_code === 'sh600009')).toBeUndefined();

      // 用户表也一并恢复（restoreSQLiteBackup 本身校验过两张关键表存在）
      const accountCount = (
        restoredDb.prepare('SELECT COUNT(*) AS c FROM user_account').get() as { c: number }
      ).c;
      expect(accountCount).toBe(1);

      // 恢复动作留痕（log_type='backup' + level='SUCCESS'）
      const restoreLog = restoredDb
        .prepare("SELECT COUNT(*) AS c FROM system_log WHERE log_type = 'backup' AND level = 'SUCCESS'")
        .get() as { c: number };
      expect(restoreLog.c).toBeGreaterThanOrEqual(1);
    } finally {
      // 还原 env + 关掉连接（把单例交还给下一个 describe）
      if (origSqlitePath !== undefined) process.env.SQLITE_DB_PATH = origSqlitePath;
      else delete process.env.SQLITE_DB_PATH;
      ConfigStore.resetInstance();
    }
  }, 60_000);

  it('白名单：非 business.db.YYYY-MM-DD 形态的文件名一律拒绝恢复（且不碰库文件）', () => {
    const illegal = [
      'business.db', // 缺日期
      'business.db.20261021', // 日期没连字符
      'business.db.2026-10-21.parquet', // 多余后缀
      'v_stock_qfq.2026-10-21.parquet', // 不是 SQLite 备份产物
      '../business.db.2020-01-01', // 路径穿越
      '/etc/passwd', // 绝对路径
    ];
    for (const bad of illegal) {
      const r = restoreSQLiteBackup(bad);
      expect(r.success, `文件名 ${bad} 必须被拒绝`).toBe(false);
      expect(r.error).toContain('文件名非法');
    }

    // 形态合法但文件不存在 → 报「不存在」（不是「非法」）
    const missing = restoreSQLiteBackup('business.db.2000-01-01');
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('备份文件不存在');
  });
});

// ================================================================
// T100 · 行情备份覆盖面（QUOTE_BACKUP_OBJECTS 多对象导出）
//
// 背景：原实现只导出 v_stock_qfq，raw_gbbq/raw_holidays/raw_symbol_class/v_etf_qfq
// 不在备份内（Wave 10 前言遗留①）。本组真跑多对象临时库 → backupDuckDB →
// 逐对象产物存在 + raw_gbbq 往返恢复行数一致；并验证逐对象容错与保留期放行。
// ================================================================

async function createMultiObjectDuckDB(file: string): Promise<Record<string, number>> {
  const inst = await DuckDBInstance.create(file);
  const conn = await inst.connect();
  try {
    await conn.runAndReadAll(DUCKDB_DDL);
    await conn.runAndReadAll(`CREATE VIEW v_stock_qfq AS SELECT * FROM raw_daily`);
    await conn.runAndReadAll(`CREATE VIEW v_etf_qfq AS SELECT * FROM raw_daily`);
    await conn.runAndReadAll(`CREATE TABLE raw_gbbq (symbol VARCHAR, ex_date DATE, bonus_ratio DOUBLE)`);
    await conn.runAndReadAll(`CREATE TABLE raw_holidays (date DATE, name VARCHAR)`);
    await conn.runAndReadAll(`CREATE TABLE raw_symbol_class (symbol VARCHAR, class VARCHAR)`);
    for (const r of DUCKDB_ROWS) {
      await conn.runAndReadAll(
        `INSERT INTO raw_daily VALUES ('${r.symbol}', DATE '${r.date}', ` +
          `${r.close}, ${r.close * 1.01}, ${r.close * 0.99}, ${r.close}, 1000000, ${r.close * 1000000})`,
      );
    }
    await conn.runAndReadAll(
      `INSERT INTO raw_gbbq VALUES ('sh600001', DATE '2026-06-20', 0.3), ('sh600002', DATE '2026-06-21', 0.2)`,
    );
    await conn.runAndReadAll(`INSERT INTO raw_holidays VALUES (DATE '2026-10-01', '国庆')`);
    await conn.runAndReadAll(
      `INSERT INTO raw_symbol_class VALUES ('sh600001', 'stock'), ('sh510300', 'etf')`,
    );
    const counts: Record<string, number> = {};
    for (const obj of QUOTE_BACKUP_OBJECTS) {
      const res = await conn.runAndReadAll(`SELECT COUNT(*) AS c FROM ${obj}`);
      counts[obj] = Number(res.getRows()[0][0]);
    }
    return counts;
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

describe('T100 行情备份覆盖面 — QUOTE_BACKUP_OBJECTS 多对象导出', () => {
  let sourceCounts: Record<string, number> = {};
  let result: Awaited<ReturnType<typeof backupDuckDB>>;

  beforeAll(async () => {
    process.env.DUCKDB_PATH = TEST_DUCKDB_MULTI;
    process.env.SQLITE_DB_PATH = TEST_DB;
    ConfigStore.resetInstance();
    ConfigStore.getInstance();

    sourceCounts = await createMultiObjectDuckDB(TEST_DUCKDB_MULTI);
    cleanupBackupDir();
    result = await backupDuckDB();
  }, 60000);

  afterAll(() => {
    if (ORIGINAL_DUCKDB_PATH !== undefined) {
      process.env.DUCKDB_PATH = ORIGINAL_DUCKDB_PATH;
    } else {
      delete process.env.DUCKDB_PATH;
    }
    if (ORIGINAL_SQLITE_DB_PATH !== undefined) {
      process.env.SQLITE_DB_PATH = ORIGINAL_SQLITE_DB_PATH;
    } else {
      delete process.env.SQLITE_DB_PATH;
    }
  });

  it('全部 5 个对象都导出：exported 完整、failed 为空、产物逐个存在', () => {
    expect(result.success, `DuckDB 多对象备份失败: ${result.error ?? ''}`).toBe(true);
    expect(result.size!).toBeGreaterThan(0);
    expect(result.exported).toEqual([...QUOTE_BACKUP_OBJECTS]);
    expect(result.failed).toEqual([]);

    const files = fs.readdirSync(TEST_BACKUP_DIR).filter((f) => f.endsWith('.parquet'));
    expect(files).toHaveLength(QUOTE_BACKUP_OBJECTS.length);
    for (const obj of QUOTE_BACKUP_OBJECTS) {
      const hit = files.find((f) => f.startsWith(`${obj}.`));
      expect(hit, `${obj} 应产出 parquet`).toBeDefined();
      expect(fs.statSync(path.join(TEST_BACKUP_DIR, hit!)).size).toBeGreaterThan(0);
    }
  });

  it('raw_gbbq 往返恢复：COPY FROM 恢复后行数与源库一致', async () => {
    const files = fs.readdirSync(TEST_BACKUP_DIR);
    const parquet = path.join(
      TEST_BACKUP_DIR,
      files.find((f) => f.startsWith('raw_gbbq.'))!,
    );
    const target = path.join(TMP_DIR, 'quotes-multi-restored.duckdb');
    const inst = await DuckDBInstance.create(target);
    const conn = await inst.connect();
    try {
      await conn.runAndReadAll(`CREATE TABLE raw_gbbq (symbol VARCHAR, ex_date DATE, bonus_ratio DOUBLE)`);
      await conn.runAndReadAll(`COPY raw_gbbq FROM '${parquet}' (FORMAT PARQUET)`);
      const res = await conn.runAndReadAll('SELECT COUNT(*) AS c FROM raw_gbbq');
      expect(Number(res.getRows()[0][0])).toBe(sourceCounts['raw_gbbq']);
      expect(sourceCounts['raw_gbbq']).toBe(2);
    } finally {
      conn.closeSync();
      inst.closeSync();
    }
  }, 60000);

  it('逐对象容错：源库仅含 v_stock_qfq 时部分成功不算整备份失败', async () => {
    await createTempDuckDB(TEST_DUCKDB_SPARSE);
    process.env.DUCKDB_PATH = TEST_DUCKDB_SPARSE;
    try {
      const r = await backupDuckDB();
      expect(r.success).toBe(true);
      expect(r.exported).toEqual(['v_stock_qfq']);
      expect(r.failed).toEqual(
        expect.arrayContaining(['v_etf_qfq', 'raw_gbbq', 'raw_holidays', 'raw_symbol_class']),
      );
    } finally {
      process.env.DUCKDB_PATH = TEST_DUCKDB_MULTI;
    }
  }, 60000);

  it('保留期：全部行情 parquet 对象名按 7 天，业务产物仍 30 天', () => {
    for (const obj of QUOTE_BACKUP_OBJECTS) {
      expect(_retentionDaysFor(`${obj}.2026-01-01.parquet`)).toBe(7);
    }
    expect(_retentionDaysFor('business.db.2026-01-01')).toBe(30);
  });
});

// ---------------------------------------------------------------------------
// 文件级收尾（根级 afterAll）：所有 describe 跑完之后才关连接 / 删临时目录
// ⚠️ vitest 开了 sequence.shuffle，describe 之间顺序不固定 —— 清理必须放在根级，
//    否则先跑的 describe 会把后续 describe 的依赖（SQLite 连接 / 临时 DuckDB）删掉。
// ---------------------------------------------------------------------------
afterAll(() => {
  try {
    (ConfigStore.getInstance().db as any).close();
  } catch {
    /* ignore */
  }
  try {
    rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});
