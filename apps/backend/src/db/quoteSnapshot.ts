import fs from 'node:fs';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';

/**
 * 行情库只读快照发布（ADR-034）。
 *
 * 读写分离：tdx2db 只写 `quotes.live.duckdb`，读者只读 `quotes.duckdb` 快照。
 * 本模块被 `build` 后的 CLI（`dist/cli/quotePublish.js`）调用，**不属于 Fastify 进程**，
 * 因此允许以 READ_WRITE 方式创建快照文件；源库仍以 READ_ONLY 打开。
 *
 * ⚠️ 这里不用 `VACUUM INTO` —— 当前 DuckDB（@duckdb/node-api 1.5.x）不支持该语法，
 *    改用 `ATTACH <tmp> (READ_WRITE)` + `COPY FROM DATABASE <src> TO <tmp>`。
 *    实测会一并复制视图，且 DETACH 后不残留 `.wal`。
 */

export function resolvePrevPath(servePath: string): string {
  return `${servePath}.prev`;
}

export function resolveGenerationPath(servePath: string): string {
  return path.join(path.dirname(servePath), '.quotes-generation');
}

export const DEFAULT_REQUIRED_OBJECTS = [
  '_meta',
  'raw_kline_daily',
  'raw_adjust_factor',
  'raw_basic_daily',
  'raw_symbol_class',
  'v_stock_qfq',
  'v_etf_qfq',
];

export const DEFAULT_CRITICAL_TABLES = ['raw_kline_daily', 'raw_symbol_class'];

export interface VerifyCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface VerifyMetrics {
  maxDate?: string | null;
  factorMaxDate?: string | null;
  rows?: number | null;
  sizeBytes?: number;
}

export interface VerifyOptions {
  requiredObjects?: string[];
  criticalTables?: string[];
  expectDate?: string;
  dateTable?: string;
  dateColumn?: string;
  minRows?: number;
  minBytes?: number;
}

export interface VerifyResult {
  ok: boolean;
  checks: VerifyCheck[];
  metrics: VerifyMetrics;
}

export interface PublishOptions {
  livePath: string;
  servePath: string;
  prevPath?: string;
  generationPath?: string;
  verify?: VerifyOptions;
  /** 发布后结构探测硬失败时是否自动回退 .prev（ADR-034 T166，CLI 默认开启） */
  autoRevert?: boolean;
  autoRevertStatePath?: string;
  autoRevertCooldownMs?: number;
  /** 发布后探测注入点（测试用）；缺省为与发布前相同的结构校验 */
  postProbe?: (servePath: string) => Promise<VerifyResult>;
}

export interface RevertOptions {
  servePath: string;
  prevPath?: string;
  generationPath?: string;
}

export interface PublishResult {
  servePath: string;
  prevPath: string;
  generationPath: string;
  maxDate: string | null;
  rows: number | null;
  bytes: number;
  generation: string;
}

export interface RevertResult {
  servePath: string;
  prevPath: string;
  generationPath: string;
  generation: string;
}

export interface MigrateResult {
  livePath: string;
  maxDate: string | null;
  rows: number | null;
  bytes: number;
}

export interface FactorLagResult {
  klineMaxDate: string | null;
  factorMaxDate: string | null;
  lagging: boolean;
}

interface Connection {
  run(sql: string, params?: unknown[]): Promise<unknown>;
  runAndReadAll(
    sql: string,
    params?: unknown[],
  ): Promise<{ getRows(): unknown[][]; columnNames(): string[] }>;
  closeSync(): void;
}

interface Instance {
  connect(): Promise<Connection>;
  closeSync(): void;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function toNumber(value: unknown): number {
  if (typeof value === 'bigint') return Number(value);
  return Number(value);
}

function epochDaysToDateString(days: number): string {
  return new Date(days * 86_400_000).toISOString().slice(0, 10);
}

function normalizeDateValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'object') {
    const days = (value as { days?: number }).days;
    if (typeof days === 'number') return epochDaysToDateString(days);
  }
  return String(value);
}

function fsyncFile(filePath: string): void {
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDir(dirPath: string): void {
  try {
    const fd = fs.openSync(dirPath, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // 某些文件系统不允许对目录 fsync，忽略。
  }
}

/** 硬链接优先；跨文件系统（EXDEV 等）时回退到拷贝，避免发布因挂载点不同直接失败。 */
function linkOrCopySync(sourcePath: string, targetPath: string): void {
  try {
    fs.linkSync(sourcePath, targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EXDEV' || code === 'EPERM' || code === 'EOPNOTSUPP' || code === 'ENOTSUP') {
      fs.copyFileSync(sourcePath, targetPath);
      return;
    }
    throw err;
  }
}

function assertSafeDuckDbPath(filePath: string, label: string): void {
  if (/[\0\r\n]/.test(filePath)) {
    throw new Error(`${label} 包含非法字符（NUL/换行）：${JSON.stringify(filePath)}`);
  }
}

async function withConnection<T>(dbPath: string, fn: (conn: Connection) => Promise<T>): Promise<T> {
  const instance = (await DuckDBInstance.create(dbPath, {
    access_mode: 'READ_ONLY',
  })) as unknown as Instance;
  try {
    const conn = await instance.connect();
    try {
      return await fn(conn);
    } finally {
      conn.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

async function readSourceCatalogName(conn: Connection): Promise<string> {
  const result = await conn.runAndReadAll(
    "SELECT database_name FROM duckdb_databases() WHERE database_name NOT IN ('system', 'temp', 'memory')",
  );
  const rows = result.getRows();
  if (rows.length !== 1) {
    throw new Error(`无法识别源库 catalog（候选 ${rows.length} 个）`);
  }
  return String(rows[0][0]);
}

async function readMaxDate(conn: Connection, table: string, column: string): Promise<string | null> {
  const result = await conn.runAndReadAll(`SELECT max(${quoteIdent(column)}) FROM ${quoteIdent(table)}`);
  return normalizeDateValue(result.getRows()[0]?.[0]);
}

async function readRowCount(conn: Connection, table: string): Promise<number> {
  const result = await conn.runAndReadAll(`SELECT count(*) FROM ${quoteIdent(table)}`);
  return toNumber(result.getRows()[0]?.[0]);
}

/**
 * 检测复权因子是否落后日线（2026-12-11 事故自愈入口）。
 *
 * 上游 tdx2db 的补算规划（`workflow/plan.go`：`NeedFactor = NeedDaily || factorLatest.Before(basicLatest)`）
 * 在「日线已入库、basic/factor 同停前一日」的部分失败状态下会漏算因子并成功退出。
 * `deploy/quotes-update` 在 publish 前调用本函数，落后即限时重跑一次 tdx2db；
 * 仍落后则由 publish 结构门（factor-latest-date 等）硬拦。
 */
export async function checkFactorLag(
  livePath: string,
  options: { dateTable?: string; dateColumn?: string } = {},
): Promise<FactorLagResult> {
  const dateTable = options.dateTable ?? 'raw_kline_daily';
  const dateColumn = options.dateColumn ?? 'date';
  assertSafeDuckDbPath(livePath, '行情库路径');
  return withConnection(livePath, async (conn) => {
    const klineMaxDate = await readMaxDate(conn, dateTable, dateColumn);
    const factorMaxDate = await readMaxDate(conn, 'raw_adjust_factor', dateColumn);
    return {
      klineMaxDate,
      factorMaxDate,
      lagging: klineMaxDate !== null && factorMaxDate !== klineMaxDate,
    };
  });
}

/**
 * 把源库复制成目标快照文件（目标必须不存在）。
 * @returns 源库最新日期（与快照一致，用作发布后校验的期望值）
 */
export async function copySnapshotDatabase(
  sourcePath: string,
  targetPath: string,
  options: { dateTable?: string; dateColumn?: string } = {},
): Promise<{ maxDate: string | null; rows: number | null }> {
  const dateTable = options.dateTable ?? 'raw_kline_daily';
  const dateColumn = options.dateColumn ?? 'date';
  assertSafeDuckDbPath(sourcePath, '源库路径');
  assertSafeDuckDbPath(targetPath, '快照路径');
  fs.rmSync(targetPath, { force: true });
  fs.rmSync(`${targetPath}.wal`, { force: true });

  return withConnection(sourcePath, async (conn) => {
    const catalog = await readSourceCatalogName(conn);
    const maxDate = await readMaxDate(conn, dateTable, dateColumn);
    const rows = await readRowCount(conn, dateTable);
    await conn.run(`ATTACH '${escapeSqlLiteral(targetPath)}' AS __quotes_snapshot__ (READ_WRITE)`);
    try {
      await conn.run(`COPY FROM DATABASE ${quoteIdent(catalog)} TO __quotes_snapshot__`);
    } finally {
      try {
        await conn.run('DETACH __quotes_snapshot__');
      } catch {
        // 复制失败时 DETACH 也可能失败，交给调用方清理临时文件。
      }
    }
    return { maxDate, rows };
  });
}

export async function verifySnapshot(filePath: string, options: VerifyOptions = {}): Promise<VerifyResult> {
  const checks: VerifyCheck[] = [];
  const metrics: VerifyMetrics = {};
  const requiredObjects = options.requiredObjects ?? DEFAULT_REQUIRED_OBJECTS;
  const criticalTables = options.criticalTables ?? DEFAULT_CRITICAL_TABLES;
  const dateTable = options.dateTable ?? 'raw_kline_daily';
  const dateColumn = options.dateColumn ?? 'date';
  const add = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail });
  };

  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(filePath);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile() || stat.size === 0) {
    add('file-exists', false, `${filePath} 不存在或为空`);
    return { ok: false, checks, metrics };
  }
  metrics.sizeBytes = stat.size;
  add('file-exists', true, `${filePath}（${stat.size} bytes）`);

  const walPath = `${filePath}.wal`;
  const walExists = fs.existsSync(walPath);
  add('no-wal', !walExists, walExists ? `存在 ${walPath}` : '无 WAL');

  if (options.minBytes && options.minBytes > 0) {
    add('min-bytes', stat.size >= options.minBytes, `${stat.size} >= ${options.minBytes}`);
  }

  try {
    await withConnection(filePath, async (conn) => {
      const probe = await conn.runAndReadAll('SELECT 1 AS ok');
      add('open', probe.getRows().length === 1, 'READ_ONLY SELECT 1');

      const objectRows = await conn.runAndReadAll(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'main'",
      );
      const present = new Set(objectRows.getRows().map((row) => String(row[0])));
      const missing = requiredObjects.filter((name) => !present.has(name));
      add(
        'required-objects',
        missing.length === 0,
        missing.length > 0 ? `缺失: ${missing.join(', ')}` : `${requiredObjects.length} 个对象齐全`,
      );

      if (!present.has(dateTable)) {
        add('latest-date', false, `缺少 ${dateTable}`);
        return;
      }

      const maxDate = await readMaxDate(conn, dateTable, dateColumn);
      metrics.maxDate = maxDate;
      const latestOk = maxDate !== null && /^\d{4}-\d{2}-\d{2}$/.test(maxDate);
      add('latest-date', latestOk, `max(${dateTable}.${dateColumn}) = ${maxDate ?? 'null'}`);

      if (options.expectDate !== undefined) {
        add(
          'expected-date',
          maxDate === options.expectDate,
          `snapshot=${maxDate ?? 'null'} expected=${options.expectDate}`,
        );
      }

      if (latestOk && maxDate) {
        const dupResult = await conn.runAndReadAll(
          `SELECT count(*) - count(DISTINCT symbol) FROM ${quoteIdent(dateTable)} WHERE ${quoteIdent(dateColumn)} = CAST(? AS DATE)`,
          [maxDate],
        );
        const duplicates = toNumber(dupResult.getRows()[0]?.[0]);
        add(
          'no-duplicate-symbol',
          duplicates === 0,
          duplicates === 0 ? '最新交易日 symbol 无重复' : `最新交易日重复 ${duplicates} 行`,
        );

        // 复权因子最新日必须与日线最新日一致。2026-12-11 生产事故：tdx2db 第 1 次尝试超时被杀、
        // 重试走「补算 basic」路径未计算因子，当日因子整批缺行（0 行），而旧结构门只查表非空，
        // 污染快照照常发布，前复权价当日全市场失真（约 ÷latest_hfq）。因子是稠密日更表，
        // 最新日落后即当日复权必错——此处硬失败、保留旧快照，绝不能放行。
        if (!present.has('raw_adjust_factor')) {
          add('factor-latest-date', false, '对象不存在 raw_adjust_factor');
        } else {
          const factorMaxDate = await readMaxDate(conn, 'raw_adjust_factor', dateColumn);
          metrics.factorMaxDate = factorMaxDate;
          add(
            'factor-latest-date',
            factorMaxDate === maxDate,
            `max(raw_adjust_factor.${dateColumn}) = ${factorMaxDate ?? 'null'}（应为 ${maxDate}）`,
          );
        }

        // 单标的覆盖：全局最新日一致仍可能有个别标的当日缺行（缺行者当日 qfq 按 1/latest 失真）。
        // 口径：当日交易过、此前有因子历史、类为 stock/etf 的标的，当日因子行必须存在；
        // 无历史新上市标的的 COALESCE(1) 本就正确，豁免。类表缺失则本项与除权跳变项一并判失败。
        // 性能：真库（1.1GB、因子 2184 万行、日线 3000 万行）实测本项与除权跳变项各约 0.8s；
        // DuckDB 为列存扫描，无传统索引可加，无需限制日期范围。
        if (!present.has('raw_symbol_class')) {
          add('factor-coverage', false, '对象不存在 raw_symbol_class');
          add('factor-exdiv-jump', false, '对象不存在 raw_symbol_class');
        } else {
          const missingCount = await conn.runAndReadAll(
            `SELECT count(*) FROM ${quoteIdent(dateTable)} k
             INNER JOIN ${quoteIdent('raw_symbol_class')} sc
               ON sc.symbol = k.symbol AND sc.class IN ('stock', 'etf')
             WHERE k.${quoteIdent(dateColumn)} = CAST(? AS DATE)
               AND EXISTS (SELECT 1 FROM ${quoteIdent('raw_adjust_factor')} h
                           WHERE h.symbol = k.symbol AND h.${quoteIdent(dateColumn)} < CAST(? AS DATE))
               AND NOT EXISTS (SELECT 1 FROM ${quoteIdent('raw_adjust_factor')} f
                               WHERE f.symbol = k.symbol AND f.${quoteIdent(dateColumn)} = CAST(? AS DATE))`,
            [maxDate, maxDate, maxDate],
          );
          const missing = toNumber(missingCount.getRows()[0]?.[0]);
          if (missing === 0) {
            add('factor-coverage', true, '当日交易标的因子行齐全');
          } else {
            const sample = await conn.runAndReadAll(
              `SELECT k.symbol FROM ${quoteIdent(dateTable)} k
               INNER JOIN ${quoteIdent('raw_symbol_class')} sc
                 ON sc.symbol = k.symbol AND sc.class IN ('stock', 'etf')
               WHERE k.${quoteIdent(dateColumn)} = CAST(? AS DATE)
                 AND EXISTS (SELECT 1 FROM ${quoteIdent('raw_adjust_factor')} h
                             WHERE h.symbol = k.symbol AND h.${quoteIdent(dateColumn)} < CAST(? AS DATE))
                 AND NOT EXISTS (SELECT 1 FROM ${quoteIdent('raw_adjust_factor')} f
                                 WHERE f.symbol = k.symbol AND f.${quoteIdent(dateColumn)} = CAST(? AS DATE))
               ORDER BY k.symbol LIMIT 5`,
              [maxDate, maxDate, maxDate],
            );
            const examples = sample
              .getRows()
              .map((row) => String(row[0]))
              .join(', ');
            add('factor-coverage', false, `当日缺行 ${missing} 只（示例: ${examples}）`);
          }

          // 除权跳变：当日有除权事件（raw_gbbq category=1）的标的，因子比必须满足复权恒等式
          // F_new/F_old = 前收盘价×(1+每股转增)/(前收盘价−每股派现)（历史样本实测至机器精度）。
          // 行在但值没换时 max(date) 与覆盖检查都放行、历史整体错位一个除权倍数，故单独立项。
          if (!present.has('raw_gbbq')) {
            add('factor-exdiv-jump', false, '对象不存在 raw_gbbq');
          } else {
            const exRows = await conn.runAndReadAll(
              `WITH ex AS (
                 SELECT symbol, c1 / 10.0 AS div_ps, c3 / 10.0 AS tr_ps
                 FROM ${quoteIdent('raw_gbbq')}
                 WHERE category = 1 AND ${quoteIdent(dateColumn)} = CAST(? AS DATE)
               ),
               prevf AS (
                 SELECT symbol, argmax(hfq_factor, ${quoteIdent(dateColumn)}) AS pf
                 FROM ${quoteIdent('raw_adjust_factor')}
                 WHERE ${quoteIdent(dateColumn)} < CAST(? AS DATE) GROUP BY symbol
               ),
               prevc AS (
                 SELECT symbol, argmax(close, ${quoteIdent(dateColumn)}) AS pc
                 FROM ${quoteIdent(dateTable)}
                 WHERE ${quoteIdent(dateColumn)} < CAST(? AS DATE) GROUP BY symbol
               ),
               curf AS (
                 SELECT symbol, hfq_factor AS cf FROM ${quoteIdent('raw_adjust_factor')}
                 WHERE ${quoteIdent(dateColumn)} = CAST(? AS DATE)
               )
               SELECT e.symbol,
                      curf.cf,
                      CASE WHEN prevc.pc > e.div_ps
                           THEN prevf.pf * prevc.pc * (1 + e.tr_ps) / (prevc.pc - e.div_ps)
                      END AS expected
               FROM ex e
               INNER JOIN ${quoteIdent('raw_symbol_class')} sc
                 ON sc.symbol = e.symbol AND sc.class IN ('stock', 'etf')
               INNER JOIN ${quoteIdent(dateTable)} k
                 ON k.symbol = e.symbol AND k.${quoteIdent(dateColumn)} = CAST(? AS DATE)
               INNER JOIN prevf ON prevf.symbol = e.symbol
               INNER JOIN prevc ON prevc.symbol = e.symbol
               LEFT JOIN curf ON curf.symbol = e.symbol`,
              [maxDate, maxDate, maxDate, maxDate, maxDate],
            );
            const mismatches: string[] = [];
            let unjudged = 0;
            for (const row of exRows.getRows()) {
              const symbol = String(row[0]);
              const actual = row[1] === null || row[1] === undefined ? null : toNumber(row[1]);
              // expected 为 NULL = 前收 ≤ 派现（分母非正），恒等式无法判定：计数曝光而不是静默跳过
              if (row[2] === null || row[2] === undefined) {
                unjudged += 1;
                continue;
              }
              const expected = toNumber(row[2]);
              if (
                actual === null ||
                Math.abs(actual - expected) > Math.max(1e-6, Math.abs(expected) * 1e-6)
              ) {
                mismatches.push(symbol);
              }
            }
            const unjudgedNote =
              unjudged > 0 ? `；跳过 ${unjudged} 只（前收≤派现，恒等式无法判定，需人工核对）` : '';
            add(
              'factor-exdiv-jump',
              mismatches.length === 0,
              (mismatches.length === 0
                ? '当日除权标的因子跳变与恒等式一致'
                : `跳变不一致 ${mismatches.length} 只（示例: ${mismatches.slice(0, 5).join(', ')}）`) +
                unjudgedNote,
            );
          }
        }
      }

      for (const table of criticalTables) {
        if (!present.has(table)) {
          add(`non-empty:${table}`, false, '对象不存在');
          continue;
        }
        const count = await readRowCount(conn, table);
        if (table === dateTable) metrics.rows = count;
        add(`non-empty:${table}`, count > 0, `${count} 行`);
      }

      if (metrics.rows === undefined && present.has(dateTable)) {
        metrics.rows = await readRowCount(conn, dateTable);
      }
      if (options.minRows && options.minRows > 0) {
        add('min-rows', (metrics.rows ?? 0) >= options.minRows, `${metrics.rows ?? 0} >= ${options.minRows}`);
      }
    });
  } catch (err) {
    add('open', false, err instanceof Error ? err.message : String(err));
  }

  return { ok: checks.every((check) => check.ok), checks, metrics };
}

export interface GenerationMarker {
  generation: string;
  kind: 'publish' | 'revert';
  servePath: string;
  maxDate: string | null;
  rows: number | null;
  publishedAt: string;
}

function writeGeneration(
  generationPath: string,
  info: Omit<GenerationMarker, 'generation' | 'publishedAt'>,
): GenerationMarker {
  const marker: GenerationMarker = {
    generation: `${Date.now()}-${process.pid}`,
    ...info,
    publishedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(generationPath), { recursive: true });
  const tmp = `${generationPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(marker)}\n`, { mode: 0o600 });
  fsyncFile(tmp);
  fs.renameSync(tmp, generationPath);
  fsyncDir(path.dirname(generationPath));
  return marker;
}

export function resolveAutoRevertStatePath(servePath: string): string {
  return path.join(path.dirname(servePath), '.quotes-autorevert.json');
}

interface AutoRevertState {
  lastAutoRevertAt: string;
  reason: string;
}

function readAutoRevertState(statePath: string): AutoRevertState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Partial<AutoRevertState>;
    if (typeof parsed.lastAutoRevertAt === 'string') {
      return { lastAutoRevertAt: parsed.lastAutoRevertAt, reason: String(parsed.reason ?? '') };
    }
  } catch {
    // 无状态文件 / 内容损坏都视为从未回退
  }
  return null;
}

function writeAutoRevertState(statePath: string, state: AutoRevertState): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(state)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, statePath);
  fsyncDir(path.dirname(statePath));
}

/**
 * 从 live 派生 serve 快照并原子替换。
 * 调用方必须持有 `flock .quotes.live.lock`（见 deploy/quotes-update），
 * 保证复制期间没有 tdx2db 写入。
 */
export async function publishSnapshot(options: PublishOptions): Promise<PublishResult> {
  const livePath = path.resolve(options.livePath);
  const servePath = path.resolve(options.servePath);
  const prevPath = path.resolve(options.prevPath ?? resolvePrevPath(servePath));
  const generationPath = path.resolve(options.generationPath ?? resolveGenerationPath(servePath));

  if (livePath === servePath) {
    throw new Error('livePath 与 servePath 不能相同');
  }

  const dir = path.dirname(servePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.quotes-publish-${process.pid}-${Date.now()}.duckdb`);

  try {
    const source = await copySnapshotDatabase(livePath, tmpPath, {
      dateTable: options.verify?.dateTable,
      dateColumn: options.verify?.dateColumn,
    });
    fsyncFile(tmpPath);

    const verifyResult = await verifySnapshot(tmpPath, {
      ...options.verify,
      expectDate: options.verify?.expectDate ?? source.maxDate ?? undefined,
    });
    if (!verifyResult.ok) {
      const failures = verifyResult.checks
        .filter((check) => !check.ok)
        .map((check) => `${check.name}: ${check.detail}`)
        .join('; ');
      throw new Error(`快照结构校验失败: ${failures}`);
    }

    if (fs.existsSync(servePath)) {
      fs.rmSync(prevPath, { force: true });
      linkOrCopySync(servePath, prevPath);
      fsyncFile(prevPath);
    }

    fs.renameSync(tmpPath, servePath);
    fsyncFile(servePath);
    fsyncDir(dir);
    fs.chmodSync(servePath, 0o600);
    fs.rmSync(`${servePath}.wal`, { force: true });

    if (options.autoRevert) {
      const runProbe = (): Promise<VerifyResult> =>
        options.postProbe
          ? options.postProbe(servePath)
          : verifySnapshot(servePath, {
              ...options.verify,
              expectDate: options.verify?.expectDate ?? source.maxDate ?? undefined,
            });
      // 探测失败先重试一次（瞬时 IO 抖动不应触发回退）
      let probe = await runProbe();
      if (!probe.ok) probe = await runProbe();
      if (!probe.ok) {
        const failures = probe.checks
          .filter((check) => !check.ok)
          .map((check) => `${check.name}: ${check.detail}`)
          .join('; ');
        const statePath = path.resolve(options.autoRevertStatePath ?? resolveAutoRevertStatePath(servePath));
        const cooldownMs = options.autoRevertCooldownMs ?? 60 * 60 * 1000;
        const last = readAutoRevertState(statePath);
        const withinCooldown = last !== null && Date.now() - Date.parse(last.lastAutoRevertAt) < cooldownMs;
        if (fs.existsSync(prevPath) && !withinCooldown) {
          await revertSnapshot({ servePath, prevPath, generationPath });
          writeAutoRevertState(statePath, {
            lastAutoRevertAt: new Date().toISOString(),
            reason: failures,
          });
          throw new Error(`快照发布后结构探测失败，已自动回退到上一快照: ${failures}`);
        }
        if (withinCooldown && last !== null) {
          throw new Error(
            `快照发布后结构探测失败，且处于自动回退冷却期（上次 ${last.lastAutoRevertAt}），已保留现场待人工处理: ${failures}`,
          );
        }
        throw new Error(`快照发布后结构探测失败（无上一快照可回退）: ${failures}`);
      }
    }

    const marker = writeGeneration(generationPath, {
      kind: 'publish',
      servePath,
      maxDate: verifyResult.metrics.maxDate ?? null,
      rows: verifyResult.metrics.rows ?? null,
    });

    return {
      servePath,
      prevPath,
      generationPath,
      maxDate: marker.maxDate,
      rows: marker.rows,
      bytes: fs.statSync(servePath).size,
      generation: marker.generation,
    };
  } finally {
    fs.rmSync(tmpPath, { force: true });
    fs.rmSync(`${tmpPath}.wal`, { force: true });
  }
}

/** 原子回滚到上一份快照（`.prev` 硬链接）。 */
export async function revertSnapshot(options: RevertOptions): Promise<RevertResult> {
  const servePath = path.resolve(options.servePath);
  const prevPath = path.resolve(options.prevPath ?? resolvePrevPath(servePath));
  const generationPath = path.resolve(options.generationPath ?? resolveGenerationPath(servePath));

  if (!fs.existsSync(prevPath)) {
    throw new Error(`没有可回滚的快照: ${prevPath}`);
  }

  const dir = path.dirname(servePath);
  const rollbackPath = path.join(dir, `.quotes-rollback-${process.pid}-${Date.now()}.duckdb`);
  try {
    linkOrCopySync(prevPath, rollbackPath);
    fsyncFile(rollbackPath);
    fs.renameSync(rollbackPath, servePath);
    fsyncFile(servePath);
    fsyncDir(dir);
    fs.chmodSync(servePath, 0o600);
    fs.rmSync(`${servePath}.wal`, { force: true });

    const marker = writeGeneration(generationPath, {
      kind: 'revert',
      servePath,
      maxDate: null,
      rows: null,
    });
    return { servePath, prevPath, generationPath, generation: marker.generation };
  } finally {
    fs.rmSync(rollbackPath, { force: true });
  }
}

/**
 * 首次部署：从现有库派生 live（保留完整历史，不能空库重建）。
 * serve 原样保留，作为第一份快照。
 */
export async function migrateToLive(
  sourcePath: string,
  livePath: string,
  options: { dateTable?: string; dateColumn?: string; verify?: VerifyOptions } = {},
): Promise<MigrateResult> {
  if (path.resolve(sourcePath) === path.resolve(livePath)) {
    throw new Error('sourcePath 与 livePath 不能相同');
  }
  if (fs.existsSync(livePath)) {
    throw new Error(`live 已存在，拒绝覆盖: ${livePath}`);
  }
  fs.mkdirSync(path.dirname(livePath), { recursive: true });

  try {
    const source = await copySnapshotDatabase(sourcePath, livePath, options);
    fsyncFile(livePath);
    fsyncDir(path.dirname(livePath));

    const verifyResult = await verifySnapshot(livePath, {
      ...options.verify,
      expectDate: options.verify?.expectDate ?? source.maxDate ?? undefined,
    });
    if (!verifyResult.ok) {
      const failures = verifyResult.checks
        .filter((check) => !check.ok)
        .map((check) => `${check.name}: ${check.detail}`)
        .join('; ');
      throw new Error(`live 派生校验失败: ${failures}`);
    }

    return {
      livePath,
      maxDate: verifyResult.metrics.maxDate ?? source.maxDate,
      rows: verifyResult.metrics.rows ?? source.rows,
      bytes: fs.statSync(livePath).size,
    };
  } catch (err) {
    fs.rmSync(livePath, { force: true });
    fs.rmSync(`${livePath}.wal`, { force: true });
    throw err;
  }
}
