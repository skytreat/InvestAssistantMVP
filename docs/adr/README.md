# 架构决策记录（ADR）

> 本目录记录**已做出的技术决策及其理由**。决策一旦接受即不可静默修改 ——
> 若需推翻，应新增一份 ADR 并标注「取代 ADR-NNN」。
>
> **决策的来源**：2026-10-17 所有者对 `code_implementation_plan_v2.md` §13.1 所列
> **13 项阻断级偏差**的逐项裁决（实施计划内记为 DEC-12）。
>
> **与实施计划的关系**：实施计划 §13 是**待办工作清单**（偏差登记 + 落地任务），
> 本目录是**决策归档**（结论 + 理由 + 代价）。二者不重复：plan 说「做什么」，ADR 说「为什么这么做」。

## 索引

| ADR | 标题 | 涵盖裁决 | 落地任务 |
|---|---|---|---|
| [ADR-001](ADR-001-frontend-backend-stack.md) | 前端与后端技术选型（指标库 / 图表库 / 测试框架版本） | DEC-1、DEC-3、DEC-11 | T51、T52、T61、T86 |
| [ADR-002](ADR-002-api-envelope-and-error-codes.md) | 统一响应封装与错误码契约 | B-9、B-10、I-2、I-15 | T84、T89a、T89b、T90 |
| [ADR-003](ADR-003-trade-dedup-semantics.md) | 交易记录去重语义 —— 追加而非拒绝 | B-11 | T87、T84 |
| [ADR-004](ADR-004-data-validation-integrity.md) | 数据校验完整性（C4/C5 实现 + 测试映射补齐） | B-1、B-2、B-4 | T85、T91 |
| [ADR-005](ADR-005-plugin-contract-and-timeout.md) | 插件契约字段、50ms 计时边界与热重载归属 | B-3、B-8、B-13 | T88、T93、T94 |
| [ADR-006](ADR-006-engineering-gates-and-wave-acceptance.md) | 工程门槛暂缓项与验收分层 | B-5、B-6 | T86、T86b、§12.7 Gate |
| [ADR-007](ADR-007-route-contract-and-candidate-migration.md) | 路由契约与候选池迁移语义 | B-7、B-12、I-1 | T90、T92 |
| [ADR-008](ADR-008-test-market-data-strategy.md) | 测试行情库策略 —— 迷你 DuckDB + 三档切换 + 两层开关 + 视图使用约束 | Wave 5 实施期性能诊断 | T60b、T60 剩余项、视图物化反模式修复 |
| [ADR-009](ADR-009-co1-permission-target.md) | CO1 数据文件权限目标口径 —— 专用服务账号（`nobody` 作废） | T78 最终审计（Wave 8 收口） | 部署时验证项（`docs/deploy.md` §2） |
| [ADR-010](ADR-010-dec7-frontend-core-adapter-copy.md) | DEC-6 / DEC-7 收口 —— 前端复制一份适配层，AGENTS.md 不修订 | T78 最终审计（Wave 8 收口） | 无新任务（Wave 5 已落地） |
| [ADR-011](ADR-011-dec8-macd-warmup-drift.md) | DEC-8 收口 —— 接受 MACD warm-up 瞬态漂移，不做数据订正 | T78 最终审计（Wave 8 收口） | 无新任务（口径归档） |
| [ADR-012](ADR-012-market-update-write-window.md) | 行情更新链路的跨进程写窗口协调协议 —— DuckDB 只读 + systemd 哨兵 + Node 惰性让锁 | §13.1 B-15、§13.2 I-34/I-35/I-36 | T99、T100、T102 |
| [ADR-013](ADR-013-broker-fact-layer-separation.md) | 券商流水事实层与业务记录层分离（三维度：进交易/进事实层/参与收益） | V3 §2.4.3 | T122-T129 |
| [ADR-014](ADR-014-cross-file-dedup-and-time-backfill.md) | 跨文件去重 + 成交时间回填（三级降级匹配） | V3 §2.9.4-2.9.5 | T124 |
| [ADR-015](ADR-015-fund-check-line-level-only.md) | 资金校验只做行内自洽，不做账户级闭合 | V3 §2.9.3 | T125 |
| [ADR-016](ADR-016-cash-like-asset-modeling.md) | 现金类资产建模（逆回购为债权、货币 ETF 不按百分比计收益） | V3 §3.5 | T120/T127/T132 |
| [ADR-017](ADR-017-v3-task-renumbering.md) | V3 任务编号整体顺延 T119~T137（解除与 v2 计划 T100~T111 的撞号） | 2026-10-24 实查 git 历史撞号 | plan_v3 全量 + traceability §7bis + ADR-013~016 关联行 |
| [ADR-018](ADR-018-noop-quote-rerun.md) | 校验 WARN/ERROR 不再自动补跑（tdx2db 增量语义下为空操作），补跑改为可测 | 2026-11-12 结构性证明（§13.2 I-37；消解 I-36 ④） | 本次修复：`scheduler.ts` / `quoteRerun.ts` / `routes/admin.ts` |
| [ADR-019](ADR-019-settings-strategy-merge.md) | 策略配置并入设置页（`/strategy/config` 删除，`/settings` 三 Tab），消除双份插件管理实现；**2026-11-13 增补：侧栏去掉「策略配置」别名入口**（只留「设置」，深链 `?tab=combos` 仍可用） | 2026-11-12 所有者裁决（PRD_v3 §4.1 / T148 偏差）；2026-11-13 增补裁决（NavLink `isActive` 双高亮） | 前端合并：`PluginManager` / `ComboSection` + 4 个测试文件；增补：`NAV_ITEMS` + `side-nav.test.tsx` |
| [ADR-020](ADR-020-industry-source-revived.md) | 重新启用行业数据源（板块表 2026-11-06 回填，tdx_research L1 口径；选股/持仓/仪表盘三处接线） | 2026-11-12 实测（I-22「0 行」结论失效） | `stockscan.ts` / `trade.ts` / `portfolioRisk.ts` + 前后端测试 |
| [ADR-021](ADR-021-signal-domain-position-source.md) | 信号标的域的「持仓」来源改为交易流水实时计算（不再依赖 `user_asset_rel` 派生关系） | 2026-11-12 生产事故（信号域恒空）→ §13.2 I-38 | `signalService.ts` + `t85b-signal-scope.test.ts` |
| [ADR-023](ADR-023-c8-update-duration-threshold.md) | C8「行情更新执行时长」阈值 120s → 1200s（按生产实测 571s 放宽） | 2026-11-13 生产实测（每天必 WARN）→ §13.2 I-40 | `validator.ts` + Requirements §7.1 + SDD §5.7/§12.5 |
| [ADR-024](ADR-024-benchmark-breakout-defensive.md) | 基准趋势破位 → 切防御（新策略语义；owner 选 B 采纳；Calmar 0.44→0.56，MDD −7.49pp，超额 +5.63→+4.55pp） | 2026-11-12 owner 签字（§13.16 根因 + §13.17 实测） | `strategies/dualmomentum/params.ts` / `index.ts` / `optimize/marketData.ts`（装载层共用收集）+ 新锚点 `final=2189713.16 / trades=4680` |
| [ADR-025](ADR-025-paper-fill-replay-fidelity.md) | 纸面回放补全成交回报（`onFill` 历史回放）—— 解除「纸面不得与回测互校」禁令；采纳 A1 路线（`paper_order` 加 `exit_reason` + 结算落库 + 决策回放喂 `onFill`） | 2026-11-13 owner 签字（§10.4 实施评估） | **待排期**（plan_v3 并行分支合并后补任务号）：`paper/decision.ts` / `paper/settle.ts` / `store/paperSchema.ts` |
| [ADR-031](ADR-031-tdx2db-retry-wrapper.md) | 行情更新失败自动重试（同一 systemd unit 内重试，重试耗尽才告警；webhook 发送也重试） | 2026-11-26 生产事故（上游 `tdx.com.cn` 连接被拒）→ owner 要求「加失败告警重试」 | `deploy/tdx2db-run.sh` / `tdx2db.service` / `deploy.sh` / `scheduler.ts` / `quoteUpdateStatus.ts` / `alert.ts` |
| [ADR-032](ADR-032-dualmomentum-data-quality-filters.md) | **跑赢档缺省补回 3 类数据质量/纪律过滤**（冷却/停牌/涨跌停；`enforceDataQuality` 缺省 true）；MA 趋势 + 日涨跌幅仍按 ADR-030 路线 A 旁路；实测 CAGR 10.57%→11.20%、超额 +4.55→+5.18pp、MDD 不变 | 2026-11-13 owner 决策（补 3 类是纯正向且修复「冷却不生效」） | `params.ts`（`enforceDataQuality` 缺省 true）/ `index.ts` 档 3 段 / 版本 `das-3.2→das-3.3` / 新锚点 `final=2290201.17 / trades=4617` |
| [ADR-033](ADR-033-simulation-backtest.md) | 模拟回测作为独立策略研究能力（固定起点多策略 + 17:15 日更；与 S5 信号复盘的边界） | 2026-12-09 owner 需求（新增模拟回测页面） | T160：`simulation_profile` / `runner.ts` / `routes/simulation.ts` / `Simulation.tsx` + 17:15 cron |
| [ADR-034](ADR-034-readonly-snapshot-atomic-swap.md) | **行情读写分离：只读快照 + 原子替换**（tdx2db 写 live、读者读快照、代际重载、flock 写者互斥、发布前校验门 + 自动回退）；**修订 ADR-012 并撤销其 §4「读写两份」否决** | 2026-12-11（远程 agent 查询需求 + 写窗口实测均值 30.3 分钟） | **✅ 已接受（2026-12-11）**；待排期：`deploy/quotes-update|publish|verify` / `db/duckdb.ts` 代际 watcher / `scheduler` 等待语义 / `quoteRerun` 统一入口 / 回滚演练 |
| [ADR-030](ADR-030-ma-filter-spec-conflict.md) | **跑赢档基线的过滤语义冲突登记**（MA 硬条件被旁路；`resolve` 回落造成伪对照与伪结论「基准软化零效果」）→ owner **裁决路线 A**（接受跑赢档放弃 MA 趋势过滤）；**3 类数据质量过滤的补回另见 ADR-032** | 2026-11-13 冲突登记（ADR-025 A1 验证暴露）；2026-11-13 owner 裁决 A | 已落地：注释/文档更正（PR #187）+ 修 `resolve`/重测 hard（PR #198）+ 裁决落档（PR #199）；行为补回见 ADR-032 |
| [ADR-022](ADR-022-dualmomentum-win-baseline.md) | DualMomentum 跑赢档成为正式基线（目标函数 = 跑赢 `sh510300`；7 项 opt-in 参数转缺省 + 重跑基线）；**2026-11-13 增补更正：§2.1 归因与 §4「可回退」承诺与实测不符（见 ADR-030 + 该 ADR §8）** | 2026-11-12 owner 签字（§13.10 纪律底线）；2026-11-13 增补更正（ADR-030） | 本次落地：`strategies/dualmomentum/params.ts`（`DUALMOMENTUM_DEFAULTS`）+ 新锚点 `final=2363029.30 / trades=4657` |
| [ADR-026](ADR-026-asset-class-incremental-classification.md) | asset_class 增量初判（新标的补齐 + 7 天冷却期改判 + 手工录入触发；生产默认 `execute` 回填） | 2026-11-13 owner 拍板「一次改好」→ §13.2 I-41 | `assetClass.ts` / `assetClassSync.ts` / `routes/trade.ts` / `cli/assetClassSync.ts` / `deploy/invest-assistant.service` + 回填步骤（`docs/deploy.md`） |
| [ADR-027](ADR-027-signal-group-tabs.md) | 信号页「持仓组/自选组」两 Tab + 组内轻量聚合 + 组合优先综合结论（不合成单条件）；已清仓历史信号两 Tab 不显（I-42 遗留） | 2026-11-13 owner 冻结口径（Requirements V3 §4.5 / PRD_v3 §4.2 / SDD_v3 §10.4.4 / T154+T155） | T154（本 PR）：`routes/signal.ts` scope 参数 + 前端两 Tab；T155 单独立项 |
| [ADR-028](ADR-028-user-asset-rel-hold-deprecation.md) | 废弃 `user_asset_rel` 中 `rel_type='hold'` 派生关系（`syncHoldRelation` 移除；除权持有人查询改为直读 `user_trade_record`） | 2026-11-14（ADR-021 落地后收口） | `routes/trade.ts` / `exDividendSync.ts` + 测试适配 |
| [ADR-029](ADR-029-signal-grade-wiring-and-default-grade-tab.md) | 信号定级接线补齐（实时/手动链路补 `assignSignalGrades`）+ 信号页分级默认档「强」→「全部」 | 2026-11-14 生产事故（信号页两 Tab 全空 vs 策略有效性页 38 条）+ owner 裁决 | T156：`scheduler.ts` / `routes/admin.ts` / `signalService.ts`（`computeSignalGrades`）/ `cli/assignSignalGrades.ts` + 前端 `Signals.tsx` |

**13 项阻断裁决覆盖情况**：B-1 ~ B-13 全部已裁决并归档（8 份 ADR）。

**实施期新增**：ADR-008 来自 Wave 5 实施期的性能诊断与 owner 裁决（非 §13.1 阻断项）。

**🔴 编号空间（2026-10-21 修正）**：Wave 8 收口后 `main` 已占用 **ADR-009 ~ ADR-012**（CO1 权限目标 / DEC-7 前端复制适配层 / DEC-8 MACD warm-up / 行情更新写窗口）。⇒ 本分支原拟用 ADR-009~012 的 4 份 V3 ADR **整体顺延为 ADR-013 ~ ADR-016**（见 `docs/audit/v3-spec-gate.md`）。2026-10-24 新增 **ADR-017**（V3 任务编号顺延，见其「被否决备选」）。

## 文档分层（各文档的职责边界）

| 层 | 文档 | 只管什么 | 明确不管什么 |
|---|---|---|---|
| L1 业务 | `docs/client/Requirements_simplified.md` | WHAT —— 业务规则唯一真相源 | 任何技术内容 |
| L2 体验 | `docs/client/PRD.md` | 用户可见行为与交互 | 技术实现 |
| L3 设计 | `docs/client/SDD.md` | **技术契约唯一权威**：API / DDL / 插件 / 验收标准 | 任务拆解 |
| L4 计划 | `docs/client/code_implementation_plan_v2.md` | 任务拆解 + 排期 + **偏差待办清单** + Wave Gate | **不重述技术契约** |
| 决策 | `docs/adr/`（本文档目录） | **为什么这么定** + 代价 | 具体怎么做 |
| 旁路 | `AGENTS.md` | agent 硬约束**摘要 + 指针** | 不复述细节 |
| 旁路 | `docs/coding-standards.md` | 编码风格 + 命名 | 不复述架构与验收 |

**真相源优先级**（冲突时从高到低）：
`Requirements_simplified` > `PRD` > `SDD` > 实施计划 > ADR

> ⚠️ 例外：**已接受 ADR 优先于 SDD 的旧表述** —— 出现分歧时应先按 ADR 更新 SDD
> （SDD 回写已于 2026-10-17 完成首轮，共 9 组）。

## 状态取值

| 状态 | 含义 |
|---|---|
| 提议中 | 已提出，未裁决 |
| ✅ 已接受 | 所有者已裁决，落地任务已派 |
| 已取代 | 被后续 ADR 推翻（需注明取代者）|
| 已废弃 | 时效性过期，不再适用 |
