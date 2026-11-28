import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SCRIPT = path.join(REPO_ROOT, 'deploy', 'tdx2db-run.sh');

interface RunResult {
  status: number;
  count: number;
  stdout: string;
  stderr: string;
}

function runWrapper(opts: {
  successAt: number;
  attempts?: number;
  delaySec?: number;
  attemptTimeoutSec?: number;
  sleepSec?: number;
}): RunResult {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'invest-tdx2db-run-'));
  const fakeBin = path.join(tmp, 'tdx2db');
  const countFile = path.join(tmp, 'count');
  fs.writeFileSync(
    fakeBin,
    [
      '#!/usr/bin/env bash',
      'n=$(cat "$FAKE_COUNT_FILE" 2>/dev/null || echo 0)',
      'n=$((n + 1))',
      'echo "$n" > "$FAKE_COUNT_FILE"',
      'echo "fake tdx2db attempt $n"',
      'if [ -n "${FAKE_SLEEP_SEC:-}" ]; then sleep "$FAKE_SLEEP_SEC"; fi',
      'if [ "$n" -lt "$FAKE_SUCCESS_AT" ]; then exit 1; fi',
      'exit 0',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.chmodSync(fakeBin, 0o755);

  try {
    const result = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        TDX2DB_BIN: fakeBin,
        TDX2DB_DBURI: 'duckdb:///tmp/fake.duckdb',
        TDX2DB_ATTEMPTS: String(opts.attempts ?? 2),
        TDX2DB_RETRY_DELAY_SEC: String(opts.delaySec ?? 0),
        TDX2DB_ATTEMPT_TIMEOUT_SEC: String(opts.attemptTimeoutSec ?? 1800),
        FAKE_COUNT_FILE: countFile,
        FAKE_SUCCESS_AT: String(opts.successAt),
        FAKE_SLEEP_SEC: opts.sleepSec === undefined ? '' : String(opts.sleepSec),
      },
    });
    return {
      status: result.status ?? 1,
      count: Number(fs.readFileSync(countFile, 'utf8').trim()),
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const hasTimeoutCommand = spawnSync('bash', ['-c', 'command -v timeout']).status === 0;

describe.skipIf(process.platform === 'win32')('deploy/tdx2db-run.sh · 行情更新失败重试', () => {
  it('首次成功 → 只执行 1 次', () => {
    const result = runWrapper({ successAt: 1 });
    expect(result.status).toBe(0);
    expect(result.count).toBe(1);
    expect(result.stdout).toContain('第 1 次成功');
  });

  it('首次失败、第二次成功 → 自动重试并返回 0', () => {
    const result = runWrapper({ successAt: 2 });
    expect(result.status).toBe(0);
    expect(result.count).toBe(2);
    expect(result.stderr).toContain('第 1 次失败');
    expect(result.stdout).toContain('第 2 次成功');
  });

  it('全部尝试失败 → 返回 1，调用次数等于 TDX2DB_ATTEMPTS', () => {
    const result = runWrapper({ successAt: 99, attempts: 2 });
    expect(result.status).toBe(1);
    expect(result.count).toBe(2);
    expect(result.stderr).toContain('全部 2 次尝试均失败');
  });

  it('TDX2DB_ATTEMPTS=1 → 不重试', () => {
    const result = runWrapper({ successAt: 99, attempts: 1 });
    expect(result.status).toBe(1);
    expect(result.count).toBe(1);
  });

  it('TDX2DB_ATTEMPTS 非数字 → 回退为 2 次', () => {
    const result = runWrapper({ successAt: 2, attempts: Number.NaN as unknown as number });
    expect(result.status).toBe(0);
    expect(result.count).toBe(2);
  });

  it.skipIf(!hasTimeoutCommand)('单次尝试超时 → 按失败处理，不会挂死', () => {
    const result = runWrapper({
      successAt: 99,
      attempts: 1,
      attemptTimeoutSec: 1,
      sleepSec: 30,
    });
    expect(result.status).toBe(1);
    expect(result.count).toBe(1);
    expect(result.stderr).toContain('第 1 次失败（exit=124）');
  });
});
