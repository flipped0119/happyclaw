# Fork Integration Patch Ledger (`fork/prod`)

本文档记录集成分支 `fork/prod` 相比上游 `riba2534/happyclaw`（`origin/main`）的全部增量改造与分流状态，供同步上游、拆分 PR 与重置集成分支时逐项核对，避免漏合或误回滚。

> 维护规则：本文件随 `fork/prod` 演进更新；仅登记代码模块、上游 PR/Issue 编号与同步步骤，不写入本机路径、内网地址、私人域名、真实人名或任何凭据。

## 1. 已提上游 PR 待合并

以下改动已提交上游 PR；上游合入后，下次同步 `origin/main` 时可直接由上游提交覆盖并从此表移除。

> 注：原 `#1048`、`#1053`、`#1055`、`#1060`、`#1062` 已随上游 `origin/main`（`f93f4ada`）合入并采用上游加固版，`#1049` 已由上游独立重写修复；原 `#1064`、`#1065`、`#1066` 已随上游 `origin/main`（`9fce3d89`，PR `#1067`）合入并采用上游加固版，均已从此表清出；`#1050`（HTTP `keepAliveTimeout` 65s）已由上游关闭未收，转入第 3 节仅留 `fork/prod`。

| 上游 PR | 关联 Issue | 主题                                                                                 | 主要涉及范围                                                                       | 当前状态         |
| ------- | ---------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ---------------- |
| `#1069` | `#1056`    | Web 侧栏工作区本地隐藏（可恢复）                                                     | `web/src/components/layout/sidebar/`、`web/src/stores/chat.ts`                     | 已提上游 PR 待审 |
| `#1070` | `#1052`    | 统一只读后台任务 Dock 与面板                                                         | `web/src/components/chat/BackgroundWorkDock.tsx`、`web/src/lib/background-work.ts` | 已提上游 PR 待审 |
| `#1072` | —          | `GET /api/groups/:jid/messages` 增量查询返回 `hasMoreAfter` 并修复 Web 端 >50 条截断 | `src/routes/groups.ts`、`web/src/stores/chat.ts`、`docs/API.md`                    | 已提上游 PR 待审 |
| `#1073` | —          | WS 无损续传（`gap: false`）跳过冗余的 `stream_snapshot` 全量推送                     | `src/web.ts`、`src/ws-resume-buffer.ts`、`docs/API.md`                             | 已提上游 PR 待审 |
| `#1074` | —          | Web 端接入 `/ws?resume=1` 断线续传并按 `gap` 决定是否触发 REST 全量对账              | `web/src/api/ws.ts`、`web/src/components/chat/ChatView.tsx`、`web/src/stores/`     | 已提上游 PR 待审 |

## 2. 已提上游 Issue / RFC 待对齐拆 PR

以下改动已在上游登记设计讨论或 Issue，均已获维护者拆 PR 路线图反馈，后续按模块拆分独立 PR 贡献上游。

| 上游 Issue | 主题                                                                              | Schema / 关键变更                                                                                                                                                                                                                         | 主要涉及范围                                                                                                                                                     | 状态                                  |
| ---------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `#1051`    | Workspace Memory Auto Dream 定期记忆整理                                          | Schema `v95`（`workspace_memory_dream_state`、`workspace_memory_dream_runs`）；按工作区 opt-in、模型覆盖与默认 propose 策略                                                                                                               | `src/memory-dream-*.ts`、`src/routes/memory.ts`、`web/src/features/workspace-memory/`                                                                            | 已获维护者拆 PR 路线图反馈            |
| `#1052`    | 统一后台任务面板 + `get_task_output` 实时输出 + Beautiful UI                      | 聚合 `local_bash` / 监视器 / 子代理 / 工作流；经 Runner IPC 读取 SDK 实时输出尾段与子代理轨迹；Worker 内联 Steer、预览弹窗与回调 Markdown 卡片                                                                                            | `src/routes/agents.ts`、`src/background-tasks.ts`、`container/agent-runner/`、`web/src/components/chat/BackgroundWorkDock.tsx`、`web/src/lib/background-work.ts` | 已获维护者拆 PR 路线图反馈            |
| `#1056`    | Web 侧栏工作区树渐进式收纳、注意力前置区、归档与自定义图标                        | Schema `v96`（`registered_groups.icon_emoji` 持久化，`PATCH /api/groups/:jid` 与 `GET /api/groups` 读写并平滑兼容旧 localStorage 偏好）；Top-N 折叠、进行中/未读置顶区、轻量归档与筛选                                                    | `src/schema-version.ts`、`src/db.ts`、`src/schemas.ts`、`src/routes/groups.ts`、`web/src/stores/chat.ts`、`web/src/components/layout/sidebar/`                   | 已获维护者拆 PR 路线图反馈            |
| `#1068`    | 原生 Apple APNs 推送（Direct HTTP/2 + 隐私脱敏）与可选 Live Activity 精简架构     | Schema `v99`（`apns_push_subscriptions` + `apns_devices`，保留 `work_items.version`）；Direct HTTP/2 持久连接池（含 `HTTPS_PROXY` + ALPN `h2`）、`APNS_HIDE_PREVIEW`、跨账号换号清旧行对齐 Web Push、7 天滚动明文租约与内存节流灵动岛推送 | `src/apns-http2-pool.ts`、`src/apns-push.ts`、`src/apns-push-store.ts`、`src/apns-fleet-aggregator.ts`、`src/apns-live-activity-pusher.ts`、`src/routes/push.ts` | 已提 RFC Issue 待维护者反馈拆 PR 边界 |
| `#1071`    | 消息增量拉取与切会话免全量重拉（变更水位线 + Fail-Closed 回退 + `/hydrate` 讨论） | 仅讨论中，尚未落库                                                                                                                                                                                                                        | `src/routes/groups.ts`、`web/src/stores/chat.ts`、`docs/API.md`                                                                                                  | 已提 RFC Issue 待维护者反馈方向       |

## 3. 仅留 `fork/prod` 的长期私有 / 基础设施补丁

以下能力用于私有部署与多端配套，上游已明确不合入或属于特定基础设施集成，同步上游时需长期保留。

| 补丁主题                                                            | 主要代码路径                                                                                                                                                             | 说明与上游背景                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 双槽蓝绿控制面（standby / promote / drain、跨槽事件总线与优雅切流） | `src/rollout.ts`、`src/rollout-event-bus.ts`                                                                                                                             | 支持双槽零中断升级与 WebSocket 1001 切换；上游 `#1031` / `#1039` 已关闭                                                                                                                                                                                                       |
| 原生 Apple APNs 连接池、Live Activity 与设备策略                    | `src/apns-http2-pool.ts`、`src/apns-push.ts`、`src/apns-push-store.ts`、`src/apns-fleet-aggregator.ts`、`src/apns-live-activity-pusher.ts`、`src/routes/push.ts`         | Schema `v99` 保留 `work_items.version`，将 APNs 归并到 `apns_devices` 与 `apns_push_subscriptions`。协议 v2 以会话和设备世代校验归属，明文预览采用 7 天滚动租约，快捷审批使用 V3 与版本 CAS。服务 `happyclaw-apple` 原生客户端的 Direct HTTP/2 持久连接池、灵动岛与小组件推送 |
| 第三方连接请求体压缩网关                                            | `src/request-compression-gateway/gateway.ts`、`src/request-compression-gateway/compression.ts`、`src/request-compression-gateway/runner-tokens.ts`                       | 进程内 `/gateway/compress` 转发，支持 `dcz` / `zstd` / `gzip` 协商降级与短命令牌；上游 `#959` / `#960` 已关闭                                                                                                                                                                 |
| HTTP Server `keepAliveTimeout` 65s 调优                             | `src/web.ts`                                                                                                                                                             | 适配前置反代 / 多端长连接复用；上游 `#1050` 已关闭未收                                                                                                                                                                                                                        |
| 大文件行数棘轮与 Worker 回报长度目标                                | `scripts/check-line-ratchet.mjs`、`scripts/line-ratchet-baseline.json`、`container/agent-runner/prompts/delegated-worker.md`、`container/agent-runner/src/work-tools.ts` | 超过 1500 行的文件相对上游的增量只降不升，接入 `make check`；`work_report.summary` 要求 3000 字以内（硬上限仍为 4000）                                                                                                                                                        |

## 4. 同步上游 / 重置 `fork/prod` 核对清单

每次基于最新 `origin/main` 同步或重建 `fork/prod` 前后，按顺序完成以下 4 项核对：

1. **逐条核对本台账（第 1–3 节）**：确认上游已合并的 PR 从第 1 节移出且不重复 cherry-pick；确认第 1 节未合并 PR、第 2 节 RFC 改造及第 3 节长期补丁全部完整保留，无遗漏文件或半截提交。
2. **核对数据库 Schema 版本与迁移连续性**：检查 `src/schema-version.ts` 的 `CURRENT_SCHEMA_VERSION` 与 `src/db.ts` 迁移逻辑，确保本分支新增版本（当前 `v99`，APNs 双表迁移保留有效订阅、未过期租约和设备世代高水位）在合入上游新 Schema 版本后无编号冲突，并同步更新 `tests/db-upgrade-safety.test.ts` 与各 `tests/schema-v*.test.ts`。
3. **核对跨仓 / 多端契约与公共类型**：确认 `shared/` 副本已执行 `make sync-types`；确认 `GET /api/groups`、`PATCH /api/groups/:jid`、APNs 推送、蓝绿控制面接口等面向 Web 与 `happyclaw-apple` 的字段与路由未回退。
4. **运行完整本地验证门槛后再推进集成树**：执行 `npm run typecheck`、Web 构建（`cd web && npx tsc --noEmit && npm run build`）、关键单测与迁移测试、`npm run docs:check` 以及格式检查，并同步刷新本文件。
