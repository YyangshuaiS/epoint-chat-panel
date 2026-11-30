# 交接说明（新会话从这里开始）

> 生成于 2026-11-30 23:40，对应提交 `aa13120` 之后的未提交改动（面板背景修正）。
> 需求原文：`C:\Users\89516\dsh-workspace\epoint_msg\out\智能面板需求文档.md`
> 项目记忆（会自动加载）：`CLAUDE.md`　验收记录：`docs/VERIFY.md`

## 一、一句话状态

DSH 插件 `@local/epoint-chat-panel` 已开发完成、安装生效、在真实数据上跑通；面板已从浮层改为「主区域整页」，入口在对话标题栏左上与侧边栏「更多」菜单。当前待用户确认的只有外观细节与两处未实测路径。

## 二、交付物

| 位置 | 内容 |
|---|---|
| 本目录 | 插件源码（38 个文件，约 6500 行 JS），git 已初始化，共 9 次提交 |
| `~/.dsh/epoint-chat-panel/panel.db` | 本地库：446 会话 / 约 11.9 万条消息 / 112 MB |
| `~/.dsh/epoint-chat-panel/plugin.log` | Host 侧运行日志（诊断首选） |
| EpointMsg 客户端 `app.asar` | 已打发送补丁，备份为 `app.asar.bak.*` |
| `docs/*.png` | 用户提供的界面截图（未提交） |

## 三、已完成功能（对照需求 M0–M7）

- **M0/M2**：bundle 骨架、`cordis.patch.yml`、locale、icon、`docs/DETAIL.zh.md`；已通过 `plugin_manager` 安装，Host/Client 双端注册成功。
- **M1**：客户端 MCP 新增 `send_message`（工具定义 + 执行分支 + IPC 通道 + render 侧实现 + 发送白名单函数）；`scripts/patch-mcp` 提供 status / apply / revert / `--dry-run`，含 asar 结构校验。
- **M3**：token 解密（AES-256-CBC，内存中）、无状态 MCP 客户端、SQLite（`node:sqlite`）迁移、增量与历史续拉、消息类型渲染、发送者姓名补全（81%）。
- **M4**：消息整理（区间/类型/项目/关键词/仅我参与/仅未读 + 时间线 + MD/JSON/Excel 导出 + AI 摘要）、任务清单（按天 4-6 条、编辑、单日重生成、Excel/MD/JSON 导出、周末「加班」标记）。
- **M5**：规则 R1–R5 + 模型精炼 + 待办看板 + 四档忽略（有效期/原因可选）+ 恢复 + 忽略管理。
- **M6**：办理工作台（项目定位 → 三层文本检索 → 四段式草稿 → 人工确认发送）、审计页、Case 状态流转。
- **M7**：固定模板追问 + 四重闸门（系统账号/外部客户/敏感词/频次）+ 24 小时无效期。
- **F8**：审计覆盖发送、草稿、扫描、忽略、配置变更。

## 四、当前运行事实（接手时先复核）

- MCP 端口 `127.0.0.1:9527` 在监听；`status` 接口返回 `bridge.ok=true`；
- 模型 `commandcode / deepseek/deepseek-v4.1-flash` 可用，调用走低推理档；
- 发送补丁：三处均已生效，但 `status.js` 提示「可升级」（新版本补丁含白名单校验，当前装的是旧版）；
- 面板槽位：`main`（key=`epoint-chat-panel`）、`conversation.header.leading`、`sidebar.panellist.actions` 均已注册。

## 五、关键设计决策与原因

1. **Client 与 Host 通信走同源 HTTP**：Host 注册 `webServer.register({kind:'prefix', path:'/epoint-chat-panel/api', handler})`，面板 `fetch` POST。没走 Typert Remote，因为那需要代码生成；也没走 resource 路由（只支持 GET/HEAD）。
2. **存储用 `node:sqlite`**：Electron 44 内置，免原生编译；DSH 自己的 `session-query-sqlite` 也用它。
3. **面板用 `main` 槽位整页**：`layout.selectPanel(key)` 切换、`null` 回对话；比 `shell.overlay` 浮层更符合「进入完整界面」。
4. **三层上下文装配（L1/L2/L3）**：项目路径与 CLAUDE.md 索引只在 Host 内部用，不拼进提示词；草稿只允许引用检索结果里的 `文件:行号`，找不到就写「未在项目中找到」。
5. **代码检索是文本级**：自带 `walk` + 正则，12000 文件上限、主源码优先，单关键词约 0.6 秒。没接 codegraph（stdio MCP，接入成本高），如需 AST 级检索可后续接。

## 六、运维手册

```bash
# 1. 改了 Host 代码 → 重载插件（set_plugin false → true，target=include:epoint-chat-panel）
# 2. 改了 client.js → 浏览器刷新页面（F5）即可，Host 不用重载
# 3. 排查问题 → tail -40 ~/.dsh/epoint-chat-panel/plugin.log
# 4. 接口自检（注意必须带 x-epoint-panel 头）
curl -s -X POST http://127.0.0.1:<端口>/epoint-chat-panel/api \
  -H 'content-type: application/json' -H 'x-epoint-panel: 1' -d '{"op":"status"}'
# 5. 客户端补丁
node scripts/patch-mcp/status.js
node scripts/patch-mcp/apply.js --dry-run    # 演练，不动客户端
node scripts/patch-mcp/apply.js              # 需退出客户端；--force 自动结束
node scripts/patch-mcp/revert.js
```

Host 侧 op 一览见 `src/api/routes.js`（`status / sync / listConversations / listMessages / exportMessages / summarizeConversations / generateReport / latestReport / regenerateReportDay / updateReportItem / exportReport / scanTodos / listTodos / dismissTodo / restoreTodo / listSuppressions / deleteSuppression / createCase / analyzeCase / getCase / listCases / updateDraft / sendDraft / autoFollowup / listAudit / getSettings / updateSensitiveWords / patchStatus / llmProbe`）。

## 七、已知问题与待办

| 优先级 | 事项 | 说明 |
|---|---|---|
| 高 | **面板入口位置** | 用户希望入口在侧边栏左上（「插件/自动化任务/更多」那一组）。DSH 只开放了该列表的「更多」菜单（`sidebar.panellist.actions`），已把「通讯面板」放进「更多」；若要直接在列表里多一行，只能替换整个 `sidebar`（会顶掉自带工作区列表），需用户确认 |
| 高 | 面板背景 | 装了壁纸插件时 `--dsw-alias-bg-base` 被置为透明，导致面板透出壁纸。**刚改为 `--dsw-alias-bg-layer-1` 并上抬卡片/控件底色，尚未经用户确认** |
| 中 | 自动追问「放行」路径 | 只验证了拒绝路径（系统账号、外部客户），真发会打扰同事，需用户指定可接受会话 |
| 中 | 补丁升级 | 新版补丁加了 `isSendAllowed` 校验与标注去重；当前客户端是旧版，升级需再关一次客户端 |
| 低 | 面板首屏/视觉走查 | 需要用户在有界面的环境下确认布局与明暗主题 |
| 低 | 忽略粒度 | 实际只有「会话」级生效，其余三档语义未完全对齐（已在 VERIFY 记录） |
| 低 | 审计清理与日志轮转 | 尚无自动清理，长期使用需补 |
| 低 | 草稿 confidence 自检 | 需求 6.6 的 `confidence<0.7 建议追问` 未落地，目前只按「待确认项是否为空」提示 |

## 八、新会话建议开场

1. 读 `CLAUDE.md`（项目记忆）与本文；
2. 跑一次 `status.js` + `plugin.log` 确认环境没变；
3. 若用户提的是界面问题，先刷新页面再看 `docs/*.png` 里的对比截图；
4. 改 `client.js` 用长锚点或函数边界，脚本先规范化 CRLF；
5. 改完 `node --check`，Host 改动重载插件，Client 改动让用户刷新。
