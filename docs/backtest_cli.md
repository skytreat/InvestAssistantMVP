# 回测 CLI 命令参考

> 适用范围：`apps/backend/src/services/backtest/` 下的所有命令行入口（研究用，生产后端不暴露这些能力）。
> 权威契约见 `docs/client/SDD.md` §5/§12；策略口径见 `docs/client/wufu_rotation_strategy.md` / `docs/client/dualmomentum_strategy.md`。
> 本文只写「怎么跑」，不复述指标定义与业务规则。

## 1. 入口总览

| 入口 | 命令 | 用途 | 写库 |
|---|---|---|---|
| M2 回测 | `cli.ts run …` | 单区间回测（buy-and-hold / wufu-rotation / dualmomentum） | `data/backtest.db`（可关） |
| M4 寻优 | `cli.ts sweep …` | wufu 两折 walk-forward 参数寻优（固定 2023-01-01~2025-12-31） | 同上（`bt_trial` 等） |
| M1 时点名录 | `cli.ts --as-of …`（默认子命令） | 导出某日池子快照（fixed/weak/dynamic/all） | 否（`--out` 写 JSON） |
| DM 基线/扫描 | `optimize/dmSweep.ts` | 双动量官方基线自证（`--check-baseline`）与一维敏感度（`--stage0`） | 否（`--out` 写 jsonl） |
| DM 诊断 | `optimize/dmDiagnose.ts` | 双动量 L1 逐层过滤诊断 | 否（写 `data/dm-diagnose/`） |

所有入口**只读 DuckDB 行情库**；业务/回测结果写 SQLite（`data/backtest.db`，与行情层隔离）。

## 2. 运行前置

在仓库根目录执行。PowerShell 示例：

```powershell
# 行情库（缺省 <repo>/data/quotes.duckdb；显式设置更稳）
$env:DUCKDB_PATH = 'D:/workspace/InvestAssistantMVP/data/quotes.duckdb'
```

| 环境变量 | 缺省 | 说明 |
|---|---|---|
| `DUCKDB_PATH` | `<repo>/data/quotes.duckdb` | 行情库路径（只读） |
| `BACKTEST_DB_PATH` | `SQLITE_DB_PATH` 同目录的 `backtest.db`，再缺省 `<repo>/data/backtest.db` | 回测库路径（可被 `--db` 覆盖） |
| `BACKTEST_WRITE_WINDOW_GUARD=off` | 守卫开 | 逃生阀：绕过 17:00–17:10 写窗口拦截（仅限人工确认后补跑） |

**写窗口守卫**：工作日 17:00–17:10（Asia/Shanghai）是 tdx2db 行情写入 + 纸面日更窗口，`run` / `sweep` 直接拒绝启动；请错峰或设逃生阀。

⚠️ `tsx` 脚本**不加载** `.env.local`（只有 `node --env-file` 的后端进程加载），环境变量必须在当前 shell 显式设置。

## 3. `run` 参数说明（M2 回测）

```
npx tsx apps/backend/src/services/backtest/cli.ts run --start <YYYY-MM-DD> --end <YYYY-MM-DD> [选项]
```

| 参数 | 缺省 | 说明 |
|---|---|---|
| `--start` / `--end` | 必填 | `YYYY-MM-DD`，start ≤ end |
| `--strategy` | `buy-and-hold` | `buy-and-hold` / `wufu-rotation` / `dualmomentum`；**wufu-rotation 必须配 `--universe dynamic`** |
| `--symbol` | `sh510300` | buy-and-hold 标的（也作为动态面板的 extraSymbol 装载） |
| `--weight` | `1` | buy-and-hold 单标的权重，[0,1] |
| `--rebalance` | 关 | buy-and-hold 再平衡开关 |
| `--cash` | `100000` | 初始资金（>0） |
| `--risk-free-rate` | `0` | **年化无风险利率，-1~1；用于 Sharpe / Sortino 指标计算**（别名 `--risk-free`；不影响策略行为与成交） |
| `--universe` | `fixed` | `fixed` / `weak` / `dynamic`（时点池） |
| `--indexes` | — | `sh000300,sh000510,sz399101,sz399006`；仅 dynamic 可用。wufu 不传则自动载四走弱期指数，dualmomentum 自动载 sh000300 |
| `--price` | `open` | 成交价：`open` / `close` |
| `--benchmark` | `sh510300` | 基准；**dualmomentum 未显式传时自动用 `sh000300`**（市场过滤与超额基准，DAS §2.1） |
| `--divisor` | `20000` | 时点池流动性除数 |
| `--top-n` | `300` | 时点池规模 |
| `--params` | `{}` | 策略参数 JSON 覆盖（wufu / dualmomentum；字段以策略 `paramSchema` 为准）。⚠️ dualmomentum 的 `benchmarkGateMode`/`scoreMode` 传 `hard`/`and` 会被静默回落 `soft`/`scored`（ADR-030，待裁决）。`wufu-rotation` 与 `dualmomentum` 均支持执行层费用字段 `commissionRate / minCommission / slippageRate（兼容 slippage）/ lotSize / stampDutyRate / transferFeeRate / etfExemptTax`；统一走 `extractTradeRuleOverrides`，`slippageRate` 优先于 `slippage`。 |
| `--stamp-duty-rate` | `0` | 印花税率（仅卖出，0~0.1）；`wufu-rotation` / `dualmomentum` 可用 `--params.stampDutyRate` 覆盖，也可显式传本 flag（显式 flag 优先于 params） |
| `--transfer-fee-rate` | `0` | 过户费率（双边，0~0.1）；同上 |
| `--no-missing-bar` | 缺省生效 | 缺省把「缺 bar」当停牌跳过；加此参关闭该处理 |
| `--no-zero-volume` | 缺省生效 | 缺省把「零成交」当停牌跳过；加此参关闭该处理 |
| `--run-id <id>` | 随机 UUID | 指定确定性 run_id（仅限 `[A-Za-z0-9._:-]`、1–128 字符）；生产模拟回测用 `sim-<profile>` 固定 id |
| `--replace-existing` | 关 | 同 `--run-id` 已存在时先删除旧 run 再写入；不加则主键冲突报错。**仅与 `--run-id` 搭配使用** |
| `--db <path>` / `--no-db` | 默认回测库 | 指定落库路径；`--no-db` 纯内存跑不落库 |

### 输出

控制台按序打印：策略@版本与区间 → 初始/期末/累计/年化 → 最大回撤（比率/峰谷日/金额）→ **`无风险利率=x.xx%（年化）/ 年化波动 / Sharpe / Sortino / Calmar`** → 成交/跳过/平仓回合/胜率 → 年化换手/平均风险暴露 → 归因（毛额恒等式 + year/branch_tag/exit_reason + Top10）→ `PRECLOSE_MISSING` 告警（如有）→ `已写入回测库（run_id=…）`。

落库表（`data/backtest.db`）：`bt_run`（元数据）/ `bt_equity`（逐日净值）/ `bt_trade` / `bt_round_trip` / `bt_attribution` / `bt_metric`（全部指标键值，含 `sharpeRatio`、`sortinoRatio`）。

查已落库指标：

```sql
SELECT metric_key, value_num FROM bt_metric WHERE run_id = '<run_id>' ORDER BY metric_key;
```

## 4. `run` 示例

```powershell
$env:DUCKDB_PATH = 'D:/workspace/InvestAssistantMVP/data/quotes.duckdb'

# ① 五福轮动·全区间（动态时点池；不落库）
npx tsx apps/backend/src/services/backtest/cli.ts run --strategy wufu-rotation --universe dynamic `
  --start 2023-01-03 --end 2026-11-06 --cash 100000 --no-db

# ② 五福轮动·OOS 段 + 2% 无风险利率（Sharpe/Sortino 按 rf=0.02 计算）
npx tsx apps/backend/src/services/backtest/cli.ts run --strategy wufu-rotation --universe dynamic `
  --start 2023-01-03 --end 2025-12-31 --cash 100000 --risk-free-rate 0.02 --no-db

# ③ 双动量·自定义区间（注意口径差异，见 §6 注意 ①）
npx tsx apps/backend/src/services/backtest/cli.ts run --strategy dualmomentum `
  --start 2023-01-03 --end 2025-12-31 --cash 1000000 --no-db

# ④ 双动量·策略参数覆盖（例：收紧 WSM 上限）
npx tsx apps/backend/src/services/backtest/cli.ts run --strategy dualmomentum `
  --start 2019-01-02 --end 2026-11-06 --cash 1000000 `
  --params '{"wsmMax":3}' --no-db

# ⑤ 买入持有·基准对照（结果落默认库，拿到 run_id 可查 bt_metric）
npx tsx apps/backend/src/services/backtest/cli.ts run --strategy buy-and-hold `
  --symbol sh510300 --start 2024-01-02 --end 2024-12-31 --cash 100000

# ⑥ 确定性 run_id + 覆盖（模拟回测每日重跑用；同 id 旧结果会被替换）
npx tsx apps/backend/src/services/backtest/cli.ts run --strategy wufu-rotation --universe dynamic `
  --start 2023-01-03 --end 2025-12-31 --cash 500000 `
  --params '{"commissionRate":0.00006,"minCommission":0.2,"slippageRate":0.0015}' `
  --run-id sim-wufu-rotation --replace-existing
```

## 5. 其余入口

### 5.1 `sweep`（M4 wufu walk-forward 寻优）

```
npx tsx apps/backend/src/services/backtest/cli.ts sweep --sweep-id <id> [选项]
```

| 参数 | 缺省 | 说明 |
|---|---|---|
| `--sweep-id` | 必填 | 寻优批次 id（`bt_trial.sweep_id`） |
| `--seed` | `20261107` | 试次随机种子（整数） |
| `--mode` | `full` | `pilot`（通路验证，`--coarse` 必须 ≤50）/ `coarse` / `full` |
| `--coarse` | `200` | 粗搜试次数 |
| `--fine` | `120` | 细搜试次数 |
| `--max-minutes` | 不限 | 超时提前停止 |
| `--max-heap-mb` | `2500` | 堆峰值熔断（≥512） |
| `--cash` | `100000` | 每次试次初始资金 |
| `--db` / `--report` | 默认回测库 / 不出报告 | 落库路径 / JSON 报告输出路径 |

- 固定窗口 2023-01-01~2025-12-31，两折扩张式 walk-forward（折1 训 2023 测 2024；折2 训 2023-24 测 2025），改折分等于改验收口径。
- 进程缺 `--expose-gc` 时自动重开自身（透传 execArgv），无需手工设 `NODE_OPTIONS`。
- 汇总打印：样本外 CAGR 分布 → 训练段最优试次的 `Sharpe / Sortino / Calmar / 年化波动` 与分折 → 稳定性曲面 → 多重检验披露。
- 写 `bt_run` / `bt_trial` / `bt_metric`（`metrics_json` 含 `oosMeanSharpe` / `oosMeanSortino` / `oosMeanCalmar` / `oosMeanVolatility`）。

```powershell
npx tsx apps/backend/src/services/backtest/cli.ts sweep --sweep-id m4-v52-rerun --mode pilot --coarse 10 --fine 0
```

### 5.2 `dmSweep.ts`（双动量官方基线与一维扫描）

```powershell
# 基线自证（默认参数；不写库；与 ADR-024 锚点对齐）
npx tsx apps/backend/src/services/backtest/optimize/dmSweep.ts --check-baseline
# → BASELINE final=… cum=… cagr=… mdd=… vol=… sharpe=… sortino=… calmar=… trades=… equityDays=…

# 一维敏感度（15 个维度；分片可并行；结果 append 到 jsonl）
npx tsx apps/backend/src/services/backtest/optimize/dmSweep.ts --stage0 --shard 0 --shards 2
npx tsx apps/backend/src/services/backtest/optimize/dmSweep.ts --stage0 --shard 1 --shards 2 --out data/dm-sweep/trials.jsonl
```

固定常量：窗口 2019-01-02~2026-11-06、初始 1,000,000、warmup 61、超额基准 `sh510300`。stage0 输出每试次 `cagr/mdd/vol/sharpe/sortino/calmar/expo/trades` + 一维曲线。

### 5.3 `dmDiagnose.ts`（双动量 L1 诊断）

```powershell
npx tsx apps/backend/src/services/backtest/optimize/dmDiagnose.ts
```

无参数。先做**基线自证**（`final`/`trades` 与锚点不符直接抛错拒跑），再输出 L1 逐层 leave-one-out 统计、空仓归因、档 1-4 对照组与相关性/IC；产物写 `data/dm-diagnose/diagnose.json`。

### 5.4 M1 时点名录（默认子命令）

```powershell
npx tsx apps/backend/src/services/backtest/cli.ts --as-of 2026-10-12 --pool dynamic --out ./tmp/m1-universe
```

| 参数 | 缺省 | 说明 |
|---|---|---|
| `--as-of` | 必填 | 快照日（按 T-1 口径解析） |
| `--pool` | `all` | `fixed` / `dynamic` / `weak` / `all` |
| `--out` | 不写 | JSON 输出目录 |
| `--divisor` / `--top-n` / `--panel-days` | `20000` / `300` / `30` | 池子口径 |
| `--no-missing-bar` / `--no-zero-volume` | 缺省生效 | 停牌判定开关（同 §3） |

## 6. 注意事项

① **双动量 CLI 自定义区间 ≠ 官方基线**：`cli.ts run --strategy dualmomentum` 不传 `cashInterestRate`（引擎缺省 0，闲置现金不计息）⇒ 区间/参数不同时 CLI 结果与当前基线锚点（final=2921811.32 / cagr=14.65% / mdd=17.50% / trades=4619）不可直接互比。**基线复现只用 `dmSweep --check-baseline`。**（固定面板现已按本次已解析参数装载防御债券 `sh511260` 与池扩展标的，2026-12 修复——此前缺载会把防御买单误判为停牌 `suspended/missing-bar`、退化成切现金；收集逻辑与 sweep 共用 `dualMomentumPanelExtraSymbols`。）

② **ADR-030（待裁决）**：双动量缺省实际跑 research 档 L1 路径，旁路 MA 硬条件等 6 条过滤；`hard`/`and` 传参被静默回落。裁决前不要把「显式传 hard」当有效对照。

③ **Sharpe/Sortino 的 rf**：由 `--risk-free-rate` 控制（缺省 0）；只影响指标计算，不影响成交；`bt_run` 未落 rf 列，只有指标值落 `bt_metric`。

④ **写窗口**：工作日 17:00–17:10（Asia/Shanghai）禁止 `run`/`sweep`；`dmSweep`/`dmDiagnose`/M1 不写回测库，不受守卫拦截。

⑤ **DuckDB 文件锁**：后端进程或测试持有 `DUCKDB_PATH` 独占锁时，回测会报 `Could not set lock on file`——先停占用进程，这是环境冲突不是代码回归。

## 7. 相关文档

- 策略口径：`docs/client/wufu_rotation_strategy.md`、`docs/client/dualmomentum_strategy.md`
- 决策：`docs/adr/ADR-024-benchmark-breakout-defensive.md`（当前 DM 锚点）、`docs/adr/ADR-030-ma-filter-spec-conflict.md`（过滤语义冲突登记）
- 行情层结构：`docs/tdx2db_schema.md`；测试行情库三档：`docs/adr/ADR-008-test-market-data-strategy.md`
- 审计记录：`docs/audit/`（各波重跑报告含实测指标快照）
