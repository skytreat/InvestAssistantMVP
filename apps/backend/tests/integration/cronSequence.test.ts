/**
 * cronSequence.test.ts — SDD §12.5 F8 用例（`cron_sequence_trigger`）
 *
 * ## 被测对象：17:00 timer + 6 段 Fastify cron 收盘后自动化
 *
 * AGENTS.md「行情时间链」+ `docs/deploy.md`「17:00-17:05 Cron 链路」+ SDD §12.5 F8：
 *
 * | 时刻 | 段 | 实现载体 | 归属进程 |
 * |------|----|----------|----------|
 * | 17:00 | 行情更新 | `deploy/tdx2db-update.timer`（`OnCalendar=*-*-* 17:00:00`）→ `tdx2db` Go 二进制 | **systemd（Node 进程外）** |
 * | 17:01 | 数据校验 C1-C12 | Fastify `@fastify/schedule` cron `datacheck-c1-c12`（`1 17 * * 1-5`） | Node |
 * | 17:02 | 插件信号生成 | Fastify `@fastify/schedule` cron `signal-generate`（`2 17 * * 1-5`） | Node |
 * | 17:03 | 除权自动导入 | Fastify `@fastify/schedule` cron `dividend-import`（`3 17 * * 1-5`） | Node |
 * | 17:05 | 双库备份 | Fastify `@fastify/schedule` cron `backup`（`5 17 * * 1-5`） | Node |
 *
 * ## 为什么不真等 5 个时钟点
 *
 * 调度实现是 **`@fastify/schedule`（底层 `toad-scheduler` + `croner`）**，
 * `croner` 用 `setTimeout`（单次最长 30s 的检查窗口）+ `Date.now()` 递归排下一次执行
 * ⇒ **vitest fake timers 可控**（实测：拨到 17:01:00.000 精确触发）。
 *
 * 故本文件：
 *   - 用 `vi.setSystemTime()` 把系统时间拨到 16:59，再逐分钟 `advanceTimersByTimeAsync`，
 *     断言**每个时刻只触发该触发的那一段**（17:04 起是纸面账户日更，不再是空档）；
 *   - **不自造 mock 时钟机制** —— 直接用 cron 表达式 + fake timers 驱动**线上同一套**代码路径。
 *
 * ⚠️ 各段任务体都会打 DuckDB / 落文件 ⇒ 本文件把重依赖（含日志）`vi.mock` 成假实现，
 *    **只记录调用顺序**，不改变被测的调度逻辑本身；
 *    ⇒ 本文件**完全不碰数据库、不碰行情库**，与其他 integration 测试文件零耦合。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToadScheduler } from 'toad-scheduler';
import { execFileSync } from 'node:child_process';

/**
 * `fired` = 各段任务体的**实际调用顺序**记录；
 * `datacheckImpl` = 校验段的假实现（**自带记录副作用**）。
 *
 * ⚠️ 必须把「记录顺序」的副作用放在**默认实现**里（而不是某个用例临时覆盖的版本），
 *    否则一旦某个用例用 `mockImplementation`/`mockReset` 覆盖了它，
 *    后面 fake timers 用例里的「17:01 触发了校验段」断言就会随机假红（实测踩过）。
 */
const { fired, datacheckImpl } = vi.hoisted(() => {
  const fired: string[] = [];
  return {
    fired,
    datacheckImpl: async (): Promise<any[]> => {
      fired.push('datacheck');
      return [];
    },
  };
});

// ── 重依赖 mock：各段任务体 + 17:00 段的 Node 侧等价入口（自愈补跑）────────
// ⚠️ 假实现只做两件事：**记录调用顺序** + 返回形状正确的空结果。
//    调度逻辑（cron 表达式、注册顺序、触发时刻）**完全走线上同一套代码**。
vi.mock('../../src/services/logger.js', () => ({
  // ⚠️ 连日志也 mock 掉 —— 本文件**完全不碰数据库**（system_log 落库是别的用例的职责），
  //    ⇒ 既不污染开发库，也就不会与其他 integration 测试文件抢 ConfigStore 单例。
  writeSystemLog: vi.fn(),
}));
vi.mock('../../src/services/validator.js', () => ({
  runAllChecks: vi.fn(datacheckImpl),
  // T106：17:01 闸门先探「当日是否有行情数据」—— mock 成有数据，才能走到校验
  hasQuoteDataOn: vi.fn(async () => true),
}));
vi.mock('../../src/services/quoteUpdateStatus.js', () => ({
  // T105/T106：更新结果由 scheduler 读取；配置层测试不碰 systemd
  reportTdx2dbRunOutcome: vi.fn(async () => ({ state: 'SUCCESS' as const, message: 'mock 更新成功' })),
}));
vi.mock('../../src/services/pluginEngine.js', () => ({
  // S2 起 `paper/strategies` 会在模块加载期解析内置策略（`defineStrategy` 依赖本导出）
  deriveDefaultParams: vi.fn(() => ({})),
  executeAllPlugins: vi.fn(async () => {
    fired.push('signal');
    return {
      signals: [] as any[],
      stats: { total: 0, success: 0, timeout: 0, error: 0, skip: 0, noData: 0 },
      results: [] as any[],
    };
  }),
}));
vi.mock('../../src/services/exDividendSync.js', () => ({
  importDividendEvents: vi.fn(async () => {
    fired.push('dividend');
    return {
      symbol: '',
      eventsProcessed: 0,
      holdingsSkipped: 0,
      duplicatesSkipped: 0,
      importedDividend: 0,
      importedBonus: 0,
      errors: 0,
    };
  }),
}));
vi.mock('../../src/services/backup.js', () => ({
  runFullBackup: vi.fn(async () => {
    fired.push('backup');
    return {
      sqlite: { success: true },
      duckdb: { success: true },
      cleanedFiles: 0,
    };
  }),
}));
vi.mock('../../src/services/symbolDict.js', () => ({
  // 17:01 末尾会刷新标的字典；fake timers 下不能真开 DuckDB（会挂起整个队列）
  syncSymbolDict: vi.fn(async () => 1),
  ensureSymbolDict: vi.fn(async () => 1),
}));
vi.mock('../../src/services/marketData.js', () => ({
  resolveTargetTradeDate: vi.fn(async () => '2026-10-20'),
  resolveLatestQuoteDate: vi.fn(async () => '2026-10-20'),
}));
vi.mock('../../src/services/signalService.js', () => ({
  SIGNAL_USER_ID: 1,
  resolveSignalSymbols: vi.fn(() => [] as string[]),
  persistSignals: vi.fn(() => ({ inserted: 0, skipped: 0, errors: 0 })),
  getTradeDate: vi.fn(() => '2026-10-20'),
}));
vi.mock('../../src/services/assetStat.js', () => ({
  insertAssetStatSnapshots: vi.fn(async () => ({ inserted: 0 })),
}));
// PA-08：纸面决策模块（`paper/strategies` 在加载期会调 `deriveDefaultParams`），这里一并 mock
vi.mock('../../src/services/paper/store.js', () => ({
  PaperStore: { getInstance: vi.fn(() => ({ db: {} })) },
}));
// PA-10：17:04 纸面账户日更（结算 + 决策）—— 同样 mock 掉（本文件**不碰数据库**）
vi.mock('../../src/services/paper/settle.js', () => ({
  runPaperDailyStage: vi.fn(async () => {
    fired.push('paper');
    return {
      accounts: 0,
      settled: 0,
      decisions: 0,
      failed: 0,
      outcomes: [],
      settleOutcomes: [],
    };
  }),
}));
vi.mock('../../src/services/quoteRerun.js', () => ({
  rerunQuoteUpdate: vi.fn(async () => ({
    status: 'SUCCESS' as const,
    method: 'exec' as const,
    message: 'mock 补跑',
  })),
}));
// 17:15 模拟回测 —— 子进程/回测库全部 mock，仅记录触发（本文件不碰数据库）
vi.mock('../../src/services/simulation/runner.js', () => ({
  runScheduledSimulationProfiles: vi.fn(async () => {
    fired.push('simulation');
    return { total: 0, skipped: 0, succeeded: 0, failed: 0 };
  }),
}));

import { registerCronJobs, runDatacheckWithRerun } from '../../src/services/scheduler.js';
import { runAllChecks } from '../../src/services/validator.js';
import { rerunQuoteUpdate } from '../../src/services/quoteRerun.js';
import * as duckdbNs from '../../src/db/duckdb.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根目录（apps/backend/tests/integration → 上 4 层） */
const REPO_ROOT = path.resolve(__dirname, '../../../..');

/**
 * 把 cron 表达式（5 段标准格式 `分 时 日 月 周`）折算成「当天第几分钟」
 *
 * 只处理本项目实际用到的形态：`M H * * 1-5`（M/H 为单个整数）。
 */
function cronMinuteOfDay(expr: string): number {
  const m = /^(\d+)\s+(\d+)\s+\*\s+\*\s+1-5$/.exec(expr);
  if (!m) throw new Error(`未预期的 cron 表达式形态：${expr}`);
  return Number(m[2]) * 60 + Number(m[1]);
}

/** 读取 systemd timer 里的 OnCalendar 时刻（17:00 行情更新段的唯一触发点定义） */
function timerMinuteOfDay(): number {
  const timerPath = path.join(REPO_ROOT, 'deploy', 'tdx2db-update.timer');
  const content = fs.readFileSync(timerPath, 'utf-8');
  const m = /^OnCalendar=(?:Mon\.\.Fri )?\*-\*-\* (\d{2}):(\d{2}):(\d{2})(?: Asia\/Shanghai)?$/m.exec(
    content,
  );
  if (!m) throw new Error(`tdx2db-update.timer 里没找到 OnCalendar=... HH:MM:SS：\n${content}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 捕获 registerCronJobs 注册到 app.scheduler 上的全部 cron job */
function captureCronRegistrations(): { id: string; expr: string; timezone?: string }[] {
  const registered: { id: string; expr: string; timezone?: string }[] = [];
  const fakeApp = {
    scheduler: {
      addCronJob: vi.fn((job: any) => {
        registered.push({
          id: job.id,
          expr: job.schedule.cronExpression,
          timezone: job.schedule.timezone,
        });
      }),
    },
  } as any;
  registerCronJobs(fakeApp);
  return registered;
}

beforeEach(() => {
  fired.length = 0;
});

describe('cron_sequence_trigger — 运行层（仅真机，CI 跳过）', () => {
  // 🔴 T102：原 F8 用例只读 unit 文件内容，无法验证真实触发 ⇒ 假绿（G5.1 / T78 都中招）。
  //    本 describe 用 systemctl / journalctl 真机探针，CI 环境无 systemd ⇒ skip。
  // 🔴 2026-10-23 实测：GitHub Actions 上 `/run/systemd/system` **存在**，但 timer 未安装，
  //    旧守卫会把 CI 误判为真机并让 3 条探针 FAIL ⇒ 必须优先认 `CI` 环境变量。
  const isCi =
    Boolean(process.env.CI) || (!process.env.CI_SYSTEMD_AVAILABLE && !fs.existsSync('/run/systemd/system'));
  const itRun = isCi ? it.skip : it;

  itRun('cron_sequence_trigger (run): timer 已安装且 enabled', () => {
    const out = execFileSync('systemctl', ['is-enabled', 'tdx2db-update.timer'], { encoding: 'utf8' }).trim();
    expect(out).toBe('enabled');
  });

  itRun('cron_sequence_trigger (run): list-timers 显示下次触发', () => {
    const out = execFileSync('systemctl', ['list-timers', 'tdx2db-update.timer', '--no-pager'], {
      encoding: 'utf8',
    });
    expect(out).toMatch(/tdx2db-update\.timer/);
  });

  itRun('cron_sequence_trigger (run): journalctl 有成功触发记录', () => {
    const out = execFileSync('journalctl', ['-u', 'tdx2db.service', '--no-pager', '-n', '5'], {
      encoding: 'utf8',
    });
    expect(out).toMatch(/Finished tdx2db\.service/);
  });

  // T102 收口（2026-12-13）：原占位断言 `expect(true).toBe(true)` 已移除。
  // 反向验证（停真机 timer 后探针必须变红）无法在单测内安全执行（停/启生产调度
  // 不可逆自动化）⇒ 恒 skip 并登记于 tests/skip-allowlist.json；手工执行步骤与
  // 预期输出见 docs/deploy.md「T102 真机反向验证（手工 gate）」。CI 与真机均 skip，
  // 不再产生假绿（此前在真机上它恒 PASS，正是最危险的假绿形态）。
  it.skip('cron_sequence_trigger (run): 反向验证 —— 停掉 timer 后本 describe 全 FAIL', () => {
    // 手工 gate：按 deploy.md 步骤停 timer 后，上方三条真机探针必须 FAIL
    // （list-timers 无 NEXT、journalctl 无新记录），恢复后必须全 PASS。
  });
});

describe('cron_sequence_trigger — 6 段 Fastify cron 的触发时刻与顺序（配置层）', () => {
  it('cron_sequence_trigger: 17:00 行情更新段由 systemd timer 触发（Node 进程外的 tdx2db）', () => {
    const timerPath = path.join(REPO_ROOT, 'deploy', 'tdx2db-update.timer');
    const content = fs.readFileSync(timerPath, 'utf-8');
    // T108：17:00 北京时间（服务器系统时区是 UTC，必须显式指定时区）
    expect(content).toMatch(/^OnCalendar=Mon\.\.Fri \*-\*-\* 17:00:00 Asia\/Shanghai$/m);
    // 触发的是 tdx2db oneshot 服务（行情更新由 Go 二进制执行，Node 只读 DuckDB）
    expect(content).toMatch(/^Unit=tdx2db\.service$/m);
    const service = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'tdx2db.service'), 'utf-8');
    // ADR-034：17:00 段由 quotes-update 统一入口执行（flock 包住 tdx2db + publish）；
    // 重试仍由 tdx2db-run 负责，超时必须覆盖「2 次尝试 × 30min + 5min 间隔」。
    expect(service).toMatch(/^ExecStart=\/usr\/local\/bin\/quotes-update$/m);
    expect(service).toMatch(
      /^Environment=TDX2DB_DBURI=duckdb:\/\/\/opt\/invol\/IA_Prod\/quotes\.live\.duckdb$/m,
    );
    expect(service).toMatch(/^SuccessExitStatus=0 75$/m);
    expect(service).toMatch(/^TimeoutStartSec=6000$/m);
    expect(service).toMatch(/^Environment=TDX2DB_ATTEMPTS=2$/m);
    expect(service).toMatch(/^Environment=TDX2DB_RETRY_DELAY_SEC=300$/m);
    expect(service).toMatch(/^Environment=TDX2DB_ATTEMPT_TIMEOUT_SEC=1800$/m);
    const wrapper = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'tdx2db-run.sh'), 'utf-8');
    expect(wrapper).toMatch(/cron --dburi/);
    expect(wrapper).toMatch(/TDX2DB_ATTEMPT_TIMEOUT_SEC/);
    const update = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'quotes-update'), 'utf-8');
    expect(update).toMatch(/flock -n 9/);
    expect(update).toMatch(/tdx2db-run/);
    expect(update).toMatch(/quotes-publish/);
    // 因子落后自愈（2026-12-11 事故）：publish 前检测 factor-lag，落后则单次限时重跑
    expect(update).toMatch(/factor-lag/);
    expect(update).toMatch(/TDX2DB_ATTEMPTS=1/);
    expect(update).toMatch(/QUOTES_FACTOR_HEAL_TIMEOUT_SEC/);
    // 2026-12-16 实测：600s 连下载前置都跑不完（exit=124），自愈默认放宽到 1200s；
    // unit 的 TimeoutStartSec=6000 必须覆盖 2×1800 + 300 间隔 + 1200 自愈 = 5105s
    expect(update).toMatch(/QUOTES_FACTOR_HEAL_TIMEOUT_SEC:-1200/);
  });

  it('cron_sequence_trigger: 6 段 Fastify cron 的注册顺序 = 17:01 校验 / 17:02 信号 / 17:03 除权 / 17:04 纸面日更 / 17:05 备份 / 17:15 模拟回测', () => {
    const registered = captureCronRegistrations();
    expect(registered.map((r) => r.id)).toEqual([
      'datacheck-c1-c12',
      'signal-generate',
      'dividend-import',
      'paper-account-daily',
      'backup',
      'simulation-daily',
    ]);
    expect(registered.map((r) => r.expr)).toEqual([
      '1 17 * * 1-5',
      '2 17 * * 1-5',
      '3 17 * * 1-5',
      '4 17 * * 1-5',
      '5 17 * * 1-5',
      '15 17 * * 1-5',
    ]);
    // T108：所有 cron 必须显式使用北京时间，不能依赖服务器本地时区（Etc/UTC）
    expect(registered.map((r) => r.timezone)).toEqual([
      'Asia/Shanghai',
      'Asia/Shanghai',
      'Asia/Shanghai',
      'Asia/Shanghai',
      'Asia/Shanghai',
      'Asia/Shanghai',
    ]);
  });

  it('cron_sequence_trigger: 7 段时刻严格递增（17:00 < 17:01 < 17:02 < 17:03 < 17:04 < 17:05 < 17:15）', () => {
    const registered = captureCronRegistrations();
    const minutes = [timerMinuteOfDay(), ...registered.map((r) => cronMinuteOfDay(r.expr))];
    // 折算成当天第几分钟：17:00=1020, 17:01=1021, 17:02=1022, 17:03=1023, 17:04=1024, 17:05=1025, 17:15=1035
    expect(minutes).toEqual([1020, 1021, 1022, 1023, 1024, 1025, 1035]);
    for (let i = 1; i < minutes.length; i++) {
      expect(minutes[i], `第 ${i} 段必须晚于第 ${i - 1} 段`).toBeGreaterThan(minutes[i - 1]);
    }
  });
});

describe('cron_sequence_trigger — 六段按序实际触发（执行层，fake timers）', () => {
  it('cron_sequence_trigger: 拨钟到 17:00→17:15，各段在点触发且顺序正确', async () => {
    vi.useFakeTimers();
    try {
      // 2026-10-20 是**周二**（cron 表达式 `1-5` = 周一至周五 ⇒ 当天全部命中）
      // T108：cron 固定 Asia/Shanghai（UTC+8）⇒ 16:59 北京时间 = 08:59 UTC
      vi.setSystemTime(new Date('2026-10-20T08:59:00Z'));

      // ⚠️ 直接用 `toad-scheduler` 的 `ToadScheduler`（**不经过 Fastify 插件注册**）：
      //    `@fastify/schedule` 的装饰器就是 `new ToadScheduler()`，用同一个类即可；
      //    直接构造可避免把「Fastify 插件何时 ready」掺进本用例的时序，
      //    也避免 `registerCronJobs` 拿不到 `app.scheduler` 时**静默 return**
      //    （只写 ERROR 日志 → 后续时刻断言全假绿）。
      const scheduler = new ToadScheduler();
      registerCronJobs({ scheduler } as any);
      // 兜底：注册必须真的成功（否则后面的时刻断言毫无意义）
      expect(scheduler.getAllJobs().map((j) => j.id)).toEqual([
        'datacheck-c1-c12',
        'signal-generate',
        'dividend-import',
        'paper-account-daily',
        'backup',
        'simulation-daily',
      ]);

      // 17:00 —— 行情更新段（systemd timer，Node 进程外）⇒ Node 侧六段都还没到点
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(fired, '17:00 时 Node 侧的六段都未到点').toEqual([]);

      // 17:01 —— 数据校验
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(fired).toEqual(['datacheck']);

      // 17:02 —— 插件信号生成
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(fired).toEqual(['datacheck', 'signal']);

      // 17:03 —— 除权自动导入
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(fired).toEqual(['datacheck', 'signal', 'dividend']);

      // 17:04 —— 纸面账户日更（PA-08 影子决策）
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(fired, '17:04 应触发纸面日更').toEqual(['datacheck', 'signal', 'dividend', 'paper']);

      // 17:05 —— 双库备份
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(fired).toEqual(['datacheck', 'signal', 'dividend', 'paper', 'backup']);

      // 17:06 → 17:15 —— 中间空档不触发，17:15 模拟回测
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(fired, '17:06-17:14 空档不应触发').toEqual([
        'datacheck',
        'signal',
        'dividend',
        'paper',
        'backup',
      ]);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(fired).toEqual(['datacheck', 'signal', 'dividend', 'paper', 'backup', 'simulation']);

      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cron_sequence_trigger: 写窗口结束前五段都不执行，结束后按序执行', async () => {
    vi.useFakeTimers();
    let sentinelPresent = true;
    const sentinelSpy = vi
      .spyOn(duckdbNs, 'isDuckDBWriteSentinelPresent')
      .mockImplementation(() => sentinelPresent);
    const scheduler = new ToadScheduler();

    const flush = async (): Promise<void> => {
      for (let i = 0; i < 30; i++) await Promise.resolve();
    };

    try {
      vi.setSystemTime(new Date('2026-10-20T08:59:00Z'));
      registerCronJobs({ scheduler } as any);

      // 16:59 → 17:05：五段 Cron 都已到点，但 tdx2db 仍在写库
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      await flush();
      expect(fired, '写窗口内五段都不得执行').toEqual([]);

      // 模拟 tdx2db 完成（哨兵删除）
      sentinelPresent = false;
      await vi.advanceTimersByTimeAsync(1_000);
      await flush();

      // 队列按 校验 → 信号 → 除权 → 纸面日更 → 备份 放行
      expect(fired).toEqual(['datacheck', 'signal', 'dividend', 'paper', 'backup']);
    } finally {
      scheduler.stop();
      sentinelSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('cron_sequence_trigger: 17:01 校验发现 WARN/ERROR 时不再补跑（ADR-018：tdx2db 增量语义下为空跑）', async () => {
    // 进入 runDatacheckWithRerun 的前提是当天已有数据 ⇒ tdx2db cron 再跑一次不会改库。
    // 因此这里断言「不补跑」，唯一的有效补跑在「更新成功但无数据」分支。
    vi.mocked(runAllChecks).mockImplementationOnce(async () => [
      { checkId: 'C3', checkName: '行情条数', result: 'ERROR', detail: 'mock 缺数据' } as any,
    ]);
    const callsBefore = vi.mocked(runAllChecks).mock.calls.length;
    const rerunCallsBefore = vi.mocked(rerunQuoteUpdate).mock.calls.length;

    const result = await runDatacheckWithRerun('2026-10-20');

    expect(result.reran, '当日数据已存在时不得触发补跑').toBe(false);
    expect(result.rerunSkippedReason).toBe('noop-by-design');
    expect(
      vi.mocked(rerunQuoteUpdate).mock.calls.length - rerunCallsBefore,
      '不得再调 tdx2db（增量语义下必为空跑）',
    ).toBe(0);
    // 也不再二次校验（没有补跑就没有「补跑后结果」）
    expect(vi.mocked(runAllChecks).mock.calls.length - callsBefore).toBe(1);
  });
});
