# Wave 12 验收 —— 前端体验补强（T110-T111）

> **判定人**：复核 agent（事后复核落档）
> **日期**：2026-12-13
> **波次范围**：**T110** 系统日志显示日期+时间 + **T111** 前端显示数据库中最新行情日期
> **上游**：[`code_implementation_plan_v2.md`](../client/code_implementation_plan_v2.md) Wave 12 / G12（§12.7）
> **判定规则**：G12 主题标准——前端可直接看到数据时间口径，避免「拿旧数据当今天」；**只有 PASS / FAIL，无 COND**
> **基线**：`main` HEAD `ccd89be`（2026-12-13）
> **本波 commit**：`19fa6f9` T110（PR #38）/ `c1724ee` T111（PR #39），均已合入 `main`
>
> ⚠️ **落档性质说明**：本文件为 2026-12-13 事后补落档（原计划与实现同 PR 落档未执行）。判定依据为当前代码实测（测试重跑）+ 合入记录，不冒充同 PR 验收；日期与基线如上明示。

---

## 0. 判定结论

| 门槛 | 判定 | 实测依据（原始数据见 §1~§2） |
|---|---|---|
| **G12.1**（T110） | 系统日志时间列显示日期+时间：读 `created_at`、回退 `log_date` | ✅ **PASS** —— `admin-log-panel.test.tsx` 15/15（含 created_at 展示用例）；实现 `AdminLogPanel.tsx` |
| **G12.2**（T111） | `GET /api/market/latest-date` 可用：正常返回 `{date, quoteWriting:false}`；写窗口语义正确（不 502）；查询真实故障返回 502 `DB_UNAVAILABLE` 不静默 | ✅ **PASS** —— `marketLatestDate.test.ts` 4/4（正常/写窗口无数据/写窗口查询抛错/非写窗口查询抛错四分支） |
| **G12.3**（T111） | Dashboard 与 Admin 顶部展示最新行情日期 | ✅ **PASS** —— `Dashboard.tsx:367` / `Admin.tsx` 调 `/market/latest-date` 展示；`dashboard-alert-banner.test.tsx` 5/5（含该端点 mock 展示） |
| **G12.4** | 公开端点免鉴权不破坏鉴权面 | ✅ **PASS** —— 端点归类为公开只读（仅返回日期与写窗口状态，无业务数据）；集成测试经真实路由链路验证 |

### 0.1 G12 判定

```
✅ G12 = PASS（G12.1~G12.4 四条全过，0 COND）
```

> 连带：T111 由 ⚠️部分 改 ✅完成；Wave 12 行改 ✅完成（G12 PASS）。T110 状态不变（本就 ✅）。

---

## 1. G12.1 —— T110 系统日志日期+时间

- 实现：`AdminLogPanel.tsx` 时间列改读 `created_at`（回退 `log_date`），后端 `SELECT *` 已含 `created_at`，无后端改动。
- 测试（2026-12-13 重跑）：`apps/frontend/tests/unit/admin-log-panel.test.tsx` **15 passed**。
- 合入：`19fa6f9` feat(admin)（PR #38）。

## 2. G12.2/G12.3 —— T111 最新行情日期

- 实现：后端 `GET /api/market/latest-date`（`resolveLatestQuoteDate`，公开端点）；前端 `Dashboard.tsx:367`、`Admin.tsx` 顶部展示，写窗口时保留既有日期不覆盖（`Dashboard.tsx:375`）。
- 测试（2026-12-13 重跑）：
  - 后端 `apps/backend/tests/integration/marketLatestDate.test.ts` **4 passed** —— 正常路径、写窗口+`date=null`（返回 `quoteWriting:true` 不 502）、写窗口查询抛错 502、非写窗口查询抛错 502；
  - 前端 `dashboard-alert-banner.test.tsx` **5 passed**（含 `/market/latest-date` mock）。
- 合入：`c1724ee` feat(market)（PR #39）。

## 3. 备注

- 本波无 DDL、无新依赖；G12 通过不产生后续待办。
- 若未来改动 `AdminLogPanel` 时间列或 `/market/latest-date` 语义，须同步更新本落档的用例集（两测试文件即回归载体）。
