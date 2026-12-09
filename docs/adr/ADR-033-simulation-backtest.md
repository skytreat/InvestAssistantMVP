# ADR-033：模拟回测作为独立策略研究能力（固定起点多策略 + 17:15 日更）

- **状态**：✅ 已接受（2026-12-09 owner 需求）
- **决策来源**：owner 要求新增多策略模拟回测页面；与 V3 §5.2「S5 采用信号复盘」的边界需显式归档
- **关联文档**：Requirements V3 §5.4；PRD_v3 §4.4；SDD_v3 §9.10 / §11.3；plan_v3 V3.16（T160）

## 1. 背景

V3 已有两类「策略结果」能力：

1. **S5 策略有效性评估**：只基于**真实产生的历史信号**与真实后续行情，不做模拟成交（Requirements §5.2）。
2. **纸面账户**：单用户单活账户、单策略/版本/费用快照，只有账户级净值与订单，缺 CAGR / Sharpe / Calmar / alpha / beta / 月度收益 / 交易回合 / 归因，且不允许历史回填。

owner 需要的是第三类：**多个内置策略 × 固定起点 × 每日滚动到最新交易日**的研究型模拟回测。它既不能替代 S5（口径不同），也不适合塞进纸面账户（账户模型与指标能力不足）。

## 2. 决策

新增**独立的模拟回测能力**，不改写 S5、纸面账户与业务账本：

1. **数据**：新增 `backtest.db.simulation_profile`，一个内置策略一条 profile；复用既有 `bt_run / bt_equity / bt_trade / bt_round_trip / bt_skipped / bt_attribution / bt_metric`。
2. **口径**：每条 profile 固定 `start_date`（内置 wufu-rotation / dualmomentum 均为 `2023-01-03`）与固定初始资金；每日 `end_date = min(最新行情日, 今天)`，不允许用户自选区间。
3. **覆盖而非累积**：每条 profile 使用确定性 `run_id = sim-<profile-id>`，每日以 `--run-id ... --replace-existing` 覆盖同一 run；`simulation_profile.latest_run_id` 指向该 run，且**不加外键**（避免删除旧 run 被反向阻塞）。
4. **调度**：17:15（Asia/Shanghai，周一至周五）在 17:01-17:05 校验/信号/除权/纸面日更/备份链路之后串行执行；若 tdx2db 写窗口仍未结束，沿用既有等待与 `pipelineBlocked` 语义。
5. **执行隔离**：回测是同步 CPU 计算（约 65s/策略），由父进程 spawn 回测 CLI 子进程执行，避免阻塞 Fastify 事件循环；父进程独占 profile 状态（running/success/failed），启动时把遗留 running 恢复为 failed。
6. **并发**：同一时刻只允许一个模拟回测任务；手动触发冲突返回 409 `SIMULATION_BUSY`，不静默排队。
7. **跳过**：非强制触发且 `latest_run_id` 已存在、`last_end_date` 已等于目标 `end_date` 时直接返回 skipped，不启动子进程。
8. **权限**：读取接口所有登录用户可用；手动触发仅 admin。模拟回测结果仅供研究，不进入 S5 结论、不写业务账本、不下单。
9. **可观测**：新增 `system_log.log_type='simulation'`；失败必须落 `simulation_profile.status='failed'` 与 `last_error`，不得伪造 success。

## 3. 代价与约束

- 每日新增约 2 次回测 CPU 开销（每个启用 profile 一次，当前约 65s/次）；启用更多 profile 会线性增长。
- 回测结果只保留每条 profile 的**最新一次**，历史日快照不保留（需要历史对比时应另建归档，不在本决策范围）。
- 行情库不可用或无法解析最新交易日时，手动触发返回 503，定时任务记失败/跳过，不补跑历史。
- 子进程继承父进程环境变量；生产必须确保 `DUCKDB_PATH` / `BACKTEST_DB_PATH` 在父进程正确设置。
- 当前只有内置 profile，用户不能自建/改参数；开放自定义 profile 需另行评估唯一性、资源上限与权限。

## 4. 被否决的备选

| 方案 | 否决理由 |
|---|---|
| 复用纸面账户 | 单活账户、单策略、无多策略对比与完整回测指标；且纸面账户有「不可回填」硬约束 |
| 在 Fastify 进程内直接 `runBacktest` | 同步 CPU 约 65s，会阻塞 API 与定时任务；超时/失败也难以隔离 |
| 每天写一个新 `run_id` | `bt_*` 与页面结果无限累积，前端需自行挑最新，且历史对比语义不清 |
| 扩展 S5 为模拟成交 | 直接违反 Requirements §5.2；S5 的真实信号口径不可被模拟结果替代 |
| 把模拟回测并入 17:05 备份之前 | 备份应先完成；且 17:15 留出校验/信号/除权/纸面日更的串行余量 |

## 5. 落地与验证

- 后端：`simulation_profile` 种子/状态机、回测 CLI 确定性 run_id、runner 子进程、17:15 cron、三个 API。
- 前端：`/simulation` 列表/详情、净值+回撤、周期收益、成交明细、admin 触发、5s 轮询。
- 测试：`simulationStore.test.ts` / `simulationRunner.test.ts` / `simulation-api.test.ts` / `simulation-page.test.tsx`，并更新 `cronSequence.test.ts` / `scheduler.test.ts` / `side-nav.test.tsx`。
- 文档：Requirements V3 §5.4、PRD_v3 §4.4、SDD_v3 §9.10 / §11.3、plan_v3 V3.16、deploy.md 与 AGENTS.md 时间链。
