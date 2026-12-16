import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { writeSystemLog } from './logger.js';
import {
  enterDuckDBWriteWindow,
  isDuckDBSnapshotMode,
  queryDuckDB,
  resolveDuckDBPath,
} from '../db/duckdb.js';

/**
 * 行情更新补跑（G3a — SDD §5.1 Step 3；触发条件已按 ADR-018 收窄）
 *
 * ⚠️ **ADR-018：不要再用它实现「校验 WARN/ERROR → 自动补跑」。**
 * tdx2db `cron` 是增量语义（当日已入库即跳过），而 17:01 校验只在
 * `hasQuoteDataOn(date)=true` 时执行 ⇒ 此时补跑必然空跑。唯一有效的补跑是
 * `runScheduledDatacheck()` 中「tdx2db 报成功但当天无数据」那一支。
 *
 * 每次补跑（含管理员手动触发）会在前后各取一次当日行情指纹，
 * 用 `effective` 明确回答「这次补跑到底有没有改动数据」，避免日志撒谎。
 *
 * 实现方式对齐 SDD §5.1 Step 3 + ADR-034 T165：统一走 quotes-update（flock 互斥）。
 * 降级顺序：
 *   1. quotes-update（二进制存在时；与 17:00 定时共享 flock，退出 75 表示更新中）
 *   2. systemd-run --wait（服务器 systemd 环境，最准）
 *   3. systemctl start tdx2db.service（无 systemd-run 权限时，异步 + 轮询）
 *   4. 直接 exec tdx2db 二进制（本地开发 / 无 systemd 环境）
 * 三种都不可用（本地开发没装 tdx2db）→ 返回 SKIP，不抛错、不阻塞主流程
 *
 * ⚠️ 只调外部 Go 二进制，Node 侧仍对 DuckDB 只有 SELECT 权限（AGENTS.md 硬约束）
 */

const execFileAsync = promisify(execFile);

/** 单次补跑超时（SDD：5 分钟） */
const RERUN_TIMEOUT_MS = Number(process.env.TDX2DB_RERUN_TIMEOUT_MS ?? 300_000);

/** systemctl 补跑的轮询上限（对齐 tdx2db.service 的 TimeoutStartSec=6000：2 次主尝试 + 间隔 + 因子自愈 1200s，最坏 ~5105s，再留余量取 6600s） */
const RERUN_SYSTEMCTL_TIMEOUT_MS = Number(process.env.TDX2DB_RERUN_SYSTEMCTL_TIMEOUT_MS ?? 6_600_000);

/** 补跑后等待落库稳定的最长时间 */
const RETRY_SETTLE_MS = Number(process.env.TDX2DB_RERUN_SETTLE_MS ?? 3_000);

/** tdx2db 二进制路径（服务器 deploy.sh 装到 /usr/local/bin） */
const TDX2DB_BIN = process.env.TDX2DB_BIN ?? '/usr/local/bin/tdx2db';

/** 是否跳过 systemd-run（默认跳过；polkit 认证在此部署环境永远失败） */
function shouldSkipSystemdRun(): boolean {
  return (process.env.TDX2DB_SKIP_SYSTEMD_RUN ?? '1') === '1';
}

/** quotes-update 入口路径（调用时读 env，便于测试指向可执行桩） */
function resolveQuotesUpdateBin(): string {
  return process.env.QUOTES_UPDATE_BIN ?? '/usr/local/bin/quotes-update';
}

/**
 * 更新目标 DuckDB URI（调用时求值）。
 * - 显式 TDX2DB_DBURI 优先（生产 systemd unit 指向 live）；
 * - 快照模式且未显式设置时写 live（读者读 serve，不能直写 serve）；
 * - 旧模式写 serve（与 deploy 前行为一致）。
 */
function resolveUpdateDbUri(): string {
  if (process.env.TDX2DB_DBURI) return process.env.TDX2DB_DBURI;
  const servePath = resolveDuckDBPath();
  if (isDuckDBSnapshotMode()) {
    return `duckdb:///${path.join(path.dirname(servePath), 'quotes.live.duckdb')}`;
  }
  return `duckdb:///${servePath}`;
}

export interface RerunOptions {
  /** 补跑针对的交易日；提供时会在补跑前后各取一次当日行情指纹（ADR-018） */
  date?: string;
}

/** 当日行情指纹：三张带日期的原始表，用于判定补跑是否真的改了数据 */
export interface QuoteFingerprint {
  klineRows: number;
  klineHash: string | null;
  basicRows: number;
  basicHash: string | null;
  factorRows: number;
  factorHash: string | null;
}

export interface RerunResult {
  status: 'SUCCESS' | 'FAIL' | 'SKIP';
  method: 'quotes-update' | 'systemd-run' | 'systemctl' | 'exec' | 'none';
  exitCode?: number;
  message: string;
  /** quotes-update 退出 75（另一写者持锁）时为 true，上层映射为 HTTP 409 */
  busy?: boolean;
  /** true=数据有变化；false=空跑/已是最新；null=未采集（未传 date 或查询失败） */
  effective?: boolean | null;
  before?: QuoteFingerprint | null;
  after?: QuoteFingerprint | null;
}

const FINGERPRINT_SQL = `SELECT
  (SELECT COUNT(*) FROM raw_kline_daily WHERE date = ?) AS kline_rows,
  (SELECT CAST(COALESCE(SUM(CAST(hash(symbol || '|' || CAST(close AS VARCHAR) || '|' || CAST(volume AS VARCHAR)) AS HUGEINT)), 0) AS VARCHAR)
     FROM raw_kline_daily WHERE date = ?) AS kline_hash,
  (SELECT COUNT(*) FROM raw_basic_daily WHERE date = ?) AS basic_rows,
  (SELECT CAST(COALESCE(SUM(CAST(hash(symbol || '|' || CAST(close AS VARCHAR) || '|' || CAST(totalmv AS VARCHAR)) AS HUGEINT)), 0) AS VARCHAR)
     FROM raw_basic_daily WHERE date = ?) AS basic_hash,
  (SELECT COUNT(*) FROM raw_adjust_factor WHERE date = ?) AS factor_rows,
  (SELECT CAST(COALESCE(SUM(CAST(hash(symbol || '|' || CAST(hfq_factor AS VARCHAR)) AS HUGEINT)), 0) AS VARCHAR)
     FROM raw_adjust_factor WHERE date = ?) AS factor_hash`;

/**
 * 读取某交易日的行情指纹（只读，失败不影响补跑主流程）。
 *
 * 需要三张表**同时**可用；任一缺失（如 CI 迷你库）则返回 null，
 * 上层记录 `effective=null`，不把「采集失败」误判为「空跑」。
 */
export async function readQuoteFingerprint(date: string): Promise<QuoteFingerprint | null> {
  try {
    const rows = await queryDuckDB<{
      kline_rows: number;
      kline_hash: string | null;
      basic_rows: number;
      basic_hash: string | null;
      factor_rows: number;
      factor_hash: string | null;
    }>(FINGERPRINT_SQL, [date, date, date, date, date, date]);
    const r = rows[0];
    if (!r) return null;
    return {
      klineRows: Number(r.kline_rows),
      klineHash: r.kline_hash ?? null,
      basicRows: Number(r.basic_rows),
      basicHash: r.basic_hash ?? null,
      factorRows: Number(r.factor_rows),
      factorHash: r.factor_hash ?? null,
    };
  } catch (err) {
    writeSystemLog({
      logType: 'tdx2db_update',
      level: 'INFO',
      message: `补跑指纹采集失败（不影响补跑）：${date}`,
      detail: String(err).slice(0, 300),
    });
    return null;
  }
}

function sameFingerprint(a: QuoteFingerprint, b: QuoteFingerprint): boolean {
  return (
    a.klineRows === b.klineRows &&
    a.klineHash === b.klineHash &&
    a.basicRows === b.basicRows &&
    a.basicHash === b.basicHash &&
    a.factorRows === b.factorRows &&
    a.factorHash === b.factorHash
  );
}

async function _trySystemdRun(): Promise<RerunResult | null> {
  try {
    const { stdout, stderr } = await execFileAsync(
      'systemd-run',
      ['--wait', '--quiet', '--collect', 'tdx2db', 'cron', '--dburi', resolveUpdateDbUri()],
      { timeout: RERUN_TIMEOUT_MS },
    );
    const text = `${stdout}${stderr}`.trim();
    writeSystemLog({
      logType: 'tdx2db_update',
      level: 'SUCCESS',
      message: 'tdx2db 补跑 exit_code=0（systemd-run）',
      detail: text.slice(0, 500) || undefined,
    });
    return { status: 'SUCCESS', method: 'systemd-run', exitCode: 0, message: text || 'systemd-run 补跑成功' };
  } catch (err: any) {
    // systemd-run 不存在 / 无权限 / tdx2db 失败 → 交给下一级
    writeSystemLog({
      logType: 'tdx2db_update',
      level: 'INFO',
      message: 'systemd-run 不可用，降级到 systemctl',
      detail: String(err?.stderr || err?.stdout || err).slice(0, 500),
    });
    return null;
  }
}

/**
 * 统一入口：quotes-update（flock 包住 tdx2db 写 live + publish 派生 serve）。
 *
 * - 二进制不存在（未部署）→ 返回 null，降级到下一级；
 * - 退出 75 → 另一写者（定时或并发补跑）持锁，返回 busy FAIL（不降级，避免假成功）；
 * - 其他非 0 → FAIL 终态（tdx2db 已实际失败，再换通道重试只会重复跑）；
 * - 成功 → SUCCESS，后续指纹在 serve 快照上采集（快照已由 publish 更新）。
 */
async function _tryQuotesUpdate(): Promise<RerunResult | null> {
  const bin = resolveQuotesUpdateBin();
  if (!fs.existsSync(bin)) return null;
  try {
    const { stdout, stderr } = await execFileAsync(bin, [], {
      timeout: RERUN_SYSTEMCTL_TIMEOUT_MS,
    });
    const text = `${stdout}${stderr}`.trim();
    writeSystemLog({
      logType: 'tdx2db_update',
      level: 'SUCCESS',
      message: 'tdx2db 补跑 exit_code=0（quotes-update）',
      detail: text.slice(0, 500) || undefined,
    });
    return {
      status: 'SUCCESS',
      method: 'quotes-update',
      exitCode: 0,
      message: text || 'quotes-update 补跑成功',
    };
  } catch (err: any) {
    const code = err?.code;
    // 二进制刚被删除等竞态仍按不可用降级
    if (code === 'ENOENT') {
      writeSystemLog({
        logType: 'tdx2db_update',
        level: 'INFO',
        message: 'quotes-update 不可用，降级到下一通道',
        detail: String(err?.stderr || err?.stdout || err).slice(0, 500),
      });
      return null;
    }
    if (code === 75) {
      writeSystemLog({
        logType: 'tdx2db_update',
        level: 'WARN',
        message: '行情更新进行中（quotes-update 锁被占用），本次补跑跳过',
        detail: String(err?.stderr || err?.stdout || err).slice(0, 500),
      });
      return {
        status: 'FAIL',
        method: 'quotes-update',
        exitCode: 75,
        busy: true,
        message: '行情更新进行中，请稍后再试',
      };
    }
    writeSystemLog({
      logType: 'tdx2db_update',
      level: 'ERROR',
      message: 'quotes-update 补跑失败',
      detail: String(err?.stderr || err?.stdout || err).slice(0, 500),
    });
    return {
      status: 'FAIL',
      method: 'quotes-update',
      exitCode: typeof code === 'number' ? code : undefined,
      message: String(err?.stderr || err?.stdout || err).slice(0, 300),
    };
  }
}

async function _trySystemctl(): Promise<RerunResult | null> {
  try {
    await execFileAsync('systemctl', ['start', 'tdx2db.service'], { timeout: 30_000 });
    // 异步启动，轮询等待 oneshot 结束
    const deadline = Date.now() + RERUN_SYSTEMCTL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3_000));
      const { stdout } = await execFileAsync(
        'systemctl',
        ['show', 'tdx2db.service', '-p', 'ActiveState', '-p', 'ExecMainStatus', '--value'],
        { timeout: 10_000 },
      ).catch(() => ({ stdout: '' }));
      const lines = String(stdout)
        .trim()
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.includes('inactive') || lines.includes('failed')) {
        const statusLine = lines.find((l) => /^\d+$/.test(l)) ?? '0';
        const exitCode = Number(statusLine);
        const ok = exitCode === 0;
        writeSystemLog({
          logType: 'tdx2db_update',
          level: ok ? 'SUCCESS' : 'ERROR',
          message: `tdx2db 补跑（systemctl）${ok ? 'exit_code=0' : '失败'}`,
          detail: `exit_code=${exitCode}`,
        });
        return {
          status: ok ? 'SUCCESS' : 'FAIL',
          method: 'systemctl',
          exitCode,
          message: `exit_code=${exitCode}`,
        };
      }
    }
    writeSystemLog({
      logType: 'tdx2db_update',
      level: 'ERROR',
      message: 'systemctl 补跑超时（超过 5 分钟）',
    });
    return { status: 'FAIL', method: 'systemctl', message: 'timeout' };
  } catch (err: any) {
    writeSystemLog({
      logType: 'tdx2db_update',
      level: 'WARN',
      message: 'systemctl 补跑降级失败，尝试直接 exec',
      detail: String(err?.stderr || err?.stdout || err).slice(0, 500),
    });
    return null;
  }
}

async function _tryDirectExec(): Promise<RerunResult | null> {
  // 写窗口由 rerunQuoteUpdate 在入口按模式统一进入（旧模式全链路让锁；
  // 快照模式不进入，读者读 serve、更新写 live）。本函数不再单独进窗口，避免双重进入抛错。
  try {
    const { stdout, stderr } = await execFileAsync(TDX2DB_BIN, ['cron', '--dburi', resolveUpdateDbUri()], {
      timeout: RERUN_TIMEOUT_MS,
    });
    const text = `${stdout}${stderr}`.trim();
    writeSystemLog({
      logType: 'tdx2db_update',
      level: 'SUCCESS',
      message: 'tdx2db 补跑 exit_code=0（直接 exec）',
      detail: text.slice(0, 500) || undefined,
    });
    return { status: 'SUCCESS', method: 'exec', exitCode: 0, message: text || 'exec 补跑成功' };
  } catch (err: any) {
    // 二进制不存在（ENOENT）是最常见的本地开发场景，不算错误
    const code = err?.code;
    const level = code === 'ENOENT' ? 'INFO' : 'WARN';
    writeSystemLog({
      logType: 'tdx2db_update',
      level,
      message:
        code === 'ENOENT'
          ? 'tdx2db 二进制不存在，跳过补跑（本地开发环境正常现象）'
          : 'tdx2db 直接 exec 补跑失败',
      detail: String(err?.stderr || err?.stdout || err).slice(0, 500),
    });
    return null;
  }
}

/**
 * 触发一次行情更新补跑（降级链 quotes-update → systemd-run → systemctl → exec → SKIP）
 *
 * 传入 `opts.date` 时，补跑前后各采集一次当日行情指纹，结果见 `effective`：
 *   - true  → 数据确有变化
 *   - false → 空跑（tdx2db 增量语义下当日已入库，ADR-018）
 *   - null  → 未采集（未传 date / 采集失败）
 *
 * 补跑成功后等 RETRY_SETTLE_MS 让 DuckDB 落盘稳定，再由调用方重新校验。
 */
export async function rerunQuoteUpdate(reason: string, opts: RerunOptions = {}): Promise<RerunResult> {
  const before = opts.date ? await readQuoteFingerprint(opts.date) : null;

  writeSystemLog({
    logType: 'tdx2db_update',
    level: 'WARN',
    message: `触发行情更新补跑（原因：${reason}）`,
    detail: `dburi=${resolveUpdateDbUri()}${opts.date ? ` date=${opts.date}` : ''}`,
  });

  // ADR-034 T165 + 旧模式回归修复：
  // - 快照模式：更新写 live、读者读 serve，不同文件，不进写窗口（补跑期间查询不中断）；
  // - 旧模式（未拆分）：quotes-update 回退直写 serve，且直连二进制执行不写哨兵，
  //   若不在入口进写窗口，Fastify 持有的 serve instance 会挡住 tdx2db 文件锁。
  //   故旧模式在整条降级链外层统一进写窗口（systemctl 路径有哨兵兜底，双重让锁无害）。
  // busy（锁被占用）是终态 FAIL：继续降级会重复触发同一写者或误报成功。
  let releaseWriteWindow: (() => void) | null = null;
  if (!isDuckDBSnapshotMode()) {
    try {
      releaseWriteWindow = await enterDuckDBWriteWindow();
    } catch (err) {
      writeSystemLog({
        logType: 'tdx2db_update',
        level: 'WARN',
        message: '进入 DuckDB 写窗口失败，本次补跑中止',
        detail: String(err).slice(0, 300),
      });
      return {
        status: 'FAIL',
        method: 'none',
        message: 'enter write window failed',
        effective: null,
        before,
      };
    }
  }

  let result: RerunResult | null;
  try {
    result =
      (await _tryQuotesUpdate()) ??
      (shouldSkipSystemdRun() ? null : await _trySystemdRun()) ??
      (await _trySystemctl()) ??
      (await _tryDirectExec());
  } finally {
    if (releaseWriteWindow) releaseWriteWindow();
  }

  if (result) {
    if (result.status === 'SUCCESS') {
      await new Promise((r) => setTimeout(r, RETRY_SETTLE_MS));
      const after = opts.date ? await readQuoteFingerprint(opts.date) : null;
      const effective = before && after ? !sameFingerprint(before, after) : null;
      writeSystemLog({
        logType: 'tdx2db_update',
        level: effective === false ? 'WARN' : 'INFO',
        message:
          effective === null
            ? '补跑结束：未采集数据指纹，无法判定是否空跑'
            : effective
              ? '补跑结束：当日行情数据有变化'
              : '补跑结束：当日行情数据无变化（空跑）',
        detail: JSON.stringify({ effective, before, after }),
      });
      return { ...result, effective, before, after };
    }
    return { ...result, effective: null, before };
  }

  writeSystemLog({
    logType: 'tdx2db_update',
    level: 'SKIP',
    message: '补跑不可用（无 systemd 且无 tdx2db 二进制），保持现状继续主流程',
  });
  return { status: 'SKIP', method: 'none', message: '补跑通道不可用', effective: null, before };
}
