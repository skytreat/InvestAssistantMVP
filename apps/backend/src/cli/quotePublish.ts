import path from 'node:path';
import {
  checkFactorLag,
  DEFAULT_REQUIRED_OBJECTS,
  migrateToLive,
  publishSnapshot,
  resolveGenerationPath,
  resolvePrevPath,
  revertSnapshot,
  verifySnapshot,
  type PublishResult,
  type VerifyOptions,
  type VerifyResult,
} from '../db/quoteSnapshot.js';

/**
 * 行情快照运维 CLI（ADR-034）。
 *
 * 用法（生产由 /usr/local/bin/quotes-* 包装）：
 *   quotePublish verify     [--file <path>] [--expect-date YYYY-MM-DD]
 *   quotePublish publish    [--live <path>] [--serve <path>] [--prev <path>] [--generation <path>]
 *   quotePublish revert     [--serve <path>] [--prev <path>] [--generation <path>]
 *   quotePublish migrate    --source <serve> [--live <live>]
 *   quotePublish factor-lag [--live <path>]
 *     因子落后日线时退出 10（供 quotes-update 自愈重跑）；未落后退出 0；查询失败退出 1。
 *
 * 路径默认值：
 *   serve       DUCKDB_PATH，默认 /opt/invol/IA_Prod/quotes.duckdb
 *   live        QUOTES_LIVE_DB，否则 TDX2DB_DBURI（去 duckdb://），否则 serve 同目录 quotes.live.duckdb
 *   prev        QUOTES_PREV_DB，默认 <serve>.prev
 *   generation  DUCKDB_GENERATION_FILE，默认 <serve 同目录>/.quotes-generation
 */

interface ParsedArgs {
  command: string;
  values: Map<string, string>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const command = argv[0] ?? '';
  const values = new Map<string, string>();
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq >= 0) {
      values.set(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      values.set(key, next);
      i++;
    } else {
      values.set(key, '');
    }
  }
  return { command, values };
}

function envOr(values: Map<string, string>, key: string, envKey: string, fallback: string): string {
  const fromCli = values.get(key);
  if (fromCli) return fromCli;
  const fromEnv = process.env[envKey];
  return fromEnv && fromEnv.length > 0 ? fromEnv : fallback;
}

function resolveServePath(values: Map<string, string>): string {
  return envOr(values, 'serve', 'DUCKDB_PATH', '/opt/invol/IA_Prod/quotes.duckdb');
}

function resolveLivePath(values: Map<string, string>, servePath: string): string {
  const explicit = values.get('live') ?? process.env.QUOTES_LIVE_DB;
  if (explicit) return explicit;
  const uri = process.env.TDX2DB_DBURI;
  if (uri && uri.startsWith('duckdb://')) return uri.slice('duckdb://'.length);
  return path.join(path.dirname(servePath), 'quotes.live.duckdb');
}

function resolveGeneration(values: Map<string, string>, servePath: string): string {
  return envOr(values, 'generation', 'DUCKDB_GENERATION_FILE', resolveGenerationPath(servePath));
}

function resolvePrev(values: Map<string, string>, servePath: string): string {
  return envOr(values, 'prev', 'QUOTES_PREV_DB', resolvePrevPath(servePath));
}

function optionalNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function verifyOptions(values: Map<string, string>): VerifyOptions {
  const requiredRaw = values.get('required') ?? process.env.QUOTES_REQUIRED_OBJECTS;
  return {
    requiredObjects: requiredRaw
      ? requiredRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [...DEFAULT_REQUIRED_OBJECTS],
    dateTable: values.get('date-table') ?? process.env.QUOTES_DATE_TABLE,
    dateColumn: values.get('date-column') ?? process.env.QUOTES_DATE_COLUMN,
    expectDate: values.get('expect-date') ?? undefined,
    minRows: optionalNumber(values.get('min-rows') ?? process.env.QUOTES_MIN_ROWS),
    minBytes: optionalNumber(values.get('min-bytes') ?? process.env.QUOTES_MIN_BYTES),
  };
}

function printVerify(result: VerifyResult): void {
  for (const check of result.checks) {
    console.log(`${check.ok ? 'PASS' : 'FAIL'}  ${check.name}  ${check.detail}`);
  }
  console.log(
    JSON.stringify({
      ok: result.ok,
      maxDate: result.metrics.maxDate ?? null,
      rowCount: result.metrics.rows ?? null,
    }),
  );
}

function printPublish(result: PublishResult): void {
  console.log(
    `published serve=${result.servePath} prev=${result.prevPath} generation=${result.generationPath} maxDate=${result.maxDate ?? 'null'} rows=${result.rows ?? 'null'} bytes=${result.bytes}`,
  );
}

async function runVerify(values: Map<string, string>): Promise<number> {
  const file = values.get('file') ?? resolveServePath(values);
  const result = await verifySnapshot(file, verifyOptions(values));
  printVerify(result);
  return result.ok ? 0 : 1;
}

function resolveAutoRevert(values: Map<string, string>): boolean {
  if (values.has('no-auto-revert')) return false;
  const mode = (values.get('auto-revert-on') ?? process.env.QUOTES_AUTO_REVERT_ON ?? 'structural')
    .trim()
    .toLowerCase();
  return mode !== 'off' && mode !== 'none' && mode !== 'false' && mode !== '0';
}

async function runPublish(values: Map<string, string>): Promise<number> {
  const servePath = resolveServePath(values);
  const result = await publishSnapshot({
    livePath: resolveLivePath(values, servePath),
    servePath,
    prevPath: resolvePrev(values, servePath),
    generationPath: resolveGeneration(values, servePath),
    verify: verifyOptions(values),
    autoRevert: resolveAutoRevert(values),
  });
  printPublish(result);
  return 0;
}

async function runRevert(values: Map<string, string>): Promise<number> {
  const servePath = resolveServePath(values);
  const result = await revertSnapshot({
    servePath,
    prevPath: resolvePrev(values, servePath),
    generationPath: resolveGeneration(values, servePath),
  });
  console.log(
    `reverted serve=${result.servePath} prev=${result.prevPath} generation=${result.generationPath} generationId=${result.generation}`,
  );
  return 0;
}

async function runFactorLag(values: Map<string, string>): Promise<number> {
  const servePath = resolveServePath(values);
  const result = await checkFactorLag(resolveLivePath(values, servePath));
  console.log(JSON.stringify(result));
  return result.lagging ? 10 : 0;
}

async function runMigrate(values: Map<string, string>): Promise<number> {
  const servePath = resolveServePath(values);
  const source = values.get('source');
  if (!source) throw new Error('migrate 需要 --source <现有 serve 路径>');
  const result = await migrateToLive(source, resolveLivePath(values, servePath), {
    verify: verifyOptions(values),
  });
  console.log(
    `migrated source=${source} live=${result.livePath} maxDate=${result.maxDate ?? 'null'} rows=${result.rows ?? 'null'} bytes=${result.bytes}`,
  );
  return 0;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let code: number;
  switch (args.command) {
    case 'verify':
      code = await runVerify(args.values);
      break;
    case 'publish':
      code = await runPublish(args.values);
      break;
    case 'revert':
      code = await runRevert(args.values);
      break;
    case 'migrate':
      code = await runMigrate(args.values);
      break;
    case 'factor-lag':
      code = await runFactorLag(args.values);
      break;
    default:
      console.error(
        '用法：quotePublish <verify|publish|revert|migrate|factor-lag> [...]\n' +
          '  verify     [--file <path>] [--expect-date YYYY-MM-DD]\n' +
          '  publish    [--live <path>] [--serve <path>] [--no-auto-revert]\n' +
          '  revert     [--serve <path>]\n' +
          '  migrate    --source <serve> [--live <live>]\n' +
          '  factor-lag [--live <path>]   # 落后日线退出 10',
      );
      code = 2;
  }
  process.exitCode = code;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
