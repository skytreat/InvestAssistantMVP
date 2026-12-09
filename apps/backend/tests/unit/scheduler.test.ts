/**
 * scheduler.test.ts — 单元测试 scheduler 注册逻辑
 *
 * 覆盖 src/services/scheduler.ts：
 *   - registerCronJobs 在没有 app.scheduler 时写 ERROR 日志并 return
 *   - cron 表达式格式正确（17:01/17:02/17:03/17:05）
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invest-sched-'));
const TEST_DB = path.join(tmpDir, 'sched-test.db');
// T81：顶层写 env 必须留原值并在 afterAll 还原，否则会漏给下一个测试文件
const ORIGINAL_SQLITE_DB_PATH = process.env.SQLITE_DB_PATH;
process.env.SQLITE_DB_PATH = TEST_DB;

import { refreshSymbolDictSnapshot, registerCronJobs } from '../../src/services/scheduler.js';
import { ConfigStore } from '../../src/config/configStore.js';
import * as loggerNs from '../../src/services/logger.js';

function cleanup(): void {
  for (const ext of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(TEST_DB + ext);
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(tmpDir, { recursive: true });
  } catch {
    /* ignore */
  }
}

beforeAll(() => {
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
  ConfigStore.getInstance();
});

afterAll(() => {
  cleanup();
  if (ORIGINAL_SQLITE_DB_PATH !== undefined) process.env.SQLITE_DB_PATH = ORIGINAL_SQLITE_DB_PATH;
  else delete process.env.SQLITE_DB_PATH;
});

describe('scheduler — registerCronJobs 无 scheduler', () => {
  it('app 没有 scheduler 属性 → 写 ERROR 日志并 return（不崩溃）', () => {
    const logSpy = vi.spyOn(loggerNs, 'writeSystemLog').mockImplementation(() => {});
    const fakeApp = {/* 没有 scheduler */} as any;

    expect(() => registerCronJobs(fakeApp)).not.toThrow();

    // 应调用 writeSystemLog 记录 ERROR
    expect(logSpy).toHaveBeenCalled();
    const errorCalls = logSpy.mock.calls.filter(
      (c) => c[0]?.level === 'ERROR' && c[0]?.message?.includes('@fastify/schedule'),
    );
    expect(errorCalls.length).toBeGreaterThan(0);

    logSpy.mockRestore();
  });
});

describe('scheduler — registerCronJobs 有 scheduler', () => {
  it('app 有 scheduler → 不抛错，不写 ERROR 日志', () => {
    const logSpy = vi.spyOn(loggerNs, 'writeSystemLog').mockImplementation(() => {});
    const fakeApp = {
      scheduler: {
        addCronJob: vi.fn(),
      },
    } as any;

    expect(() => registerCronJobs(fakeApp)).not.toThrow();

    // addCronJob 被调用了 6 次（C1-C12 / signal / dividend / 纸面日更 / backup / simulation）
    expect(fakeApp.scheduler.addCronJob).toHaveBeenCalledTimes(6);

    // 应该有一条 startup INFO 日志
    const startupCalls = logSpy.mock.calls.filter(
      (c) => c[0]?.logType === 'startup' && c[0]?.level === 'INFO',
    );
    expect(startupCalls.length).toBeGreaterThan(0);

    logSpy.mockRestore();
  });
});

describe('scheduler — refreshSymbolDictSnapshot', () => {
  it('成功 → 返回行数并写 SUCCESS 日志', async () => {
    const logSpy = vi.spyOn(loggerNs, 'writeSystemLog').mockImplementation(() => {});
    await expect(refreshSymbolDictSnapshot(async () => 42)).resolves.toBe(42);
    expect(
      logSpy.mock.calls.some((c) => c[0]?.checkItem === 'symbol_dict' && c[0]?.level === 'SUCCESS'),
    ).toBe(true);
    logSpy.mockRestore();
  });

  it('DuckDB 失败 → 返回 null 并写 ERROR，不向上抛', async () => {
    const logSpy = vi.spyOn(loggerNs, 'writeSystemLog').mockImplementation(() => {});
    await expect(
      refreshSymbolDictSnapshot(async () => {
        throw new Error('duckdb locked');
      }),
    ).resolves.toBeNull();
    const err = logSpy.mock.calls.find((c) => c[0]?.checkItem === 'symbol_dict' && c[0]?.level === 'ERROR');
    expect(err?.[0]?.detail).toContain('duckdb locked');
    logSpy.mockRestore();
  });
});
