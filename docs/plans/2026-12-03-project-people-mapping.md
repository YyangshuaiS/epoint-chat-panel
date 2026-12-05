# 人员 → 项目归属与办理时代码排查（2026-12-03）

## 需求

> 新增一个功能，能够根据人员判断是哪个项目的事情，办理的时候可以直接从对应项目的代码里排查问题。
> 增加设置：项目配置对应人员，这个人员私聊或者包含这个人员的群聊发的问题，都默认是这个项目的问题。

## 设计

### 配置

项目注册表 `projects[]` 每项新增 `members`（字符串数组或对象数组）：

```json
[
  {
    "id": "huaian",
    "name": "淮安",
    "aliases": ["淮安"],
    "keywords": ["E3208000", "HAYX"],
    "repoProject": "E:/workspace/huaianCS",
    "repoProvince": "E:/workspace/jiangsu",
    "repoProduct": "E:/BZBCODE/7.1.40.5/SubSys",
    "members": ["张三", "李四", { "userId": "u_abc123", "name": "王五", "aliases": ["王工"] }]
  }
]
```

- 字符串：姓名或别名或 userId 都行（自动判断：含中文按姓名，纯字母数字且长度 ≥6 视为 userId）。
- 对象：`{ userId, name, aliases }`，最精确，`aliases` 会被一并命中。
- 新增开关 `projectByMember`（设置页「按人员归属项目」，默认开）；关掉后只按文本关键词认项目。

### 判定顺序（`src/engine/project-people.js`）

1. 私聊：会话 `target_id`（对方 userId）或会话标题（对方姓名）命中 members；
2. 群聊：当前消息发送者命中 members；
3. 群聊：会话内出现过发言的成员命中 members（`messages.sender_id` 反推，会话级 60 秒缓存）；
4. 文本：`aliases` / `keywords` / 项目名匹配（原有逻辑）；
5. 都没有：交给模型判断（原有逻辑）。

人员命中时记 `projectSource='member'`，并锁死项目：`createTodo` 忽略模型返回的项目，
`mergeTodo` 会把文本/模型判错的项目纠正过来（已是 member 归属的不覆盖）。

### 办理侧

`CaseRunner.resolveProjectFor()` 统一给 case 定位项目（人员 > 事项已有 member 归属 > 文本），
`buildSessionCard` 会告诉模型「归属依据：按人员 X 归属（配置事实，不要改判）」，
三层代码检索范围随之确定。

面板「内部诊断 → 项目代码排查」直接调用新 op `codeSearch` 在该项目代码里检索，
不依赖是否已生成草稿。

### 存量数据

插件启动时 `ItemEngine.backfillProjectByPeople()` 对活跃事项按人员配置幂等纠正项目归属，
写一条 `project.reassigned` 事件；不动 `version`（不让已有草稿失效）与 `updated_at`（不改列表排序）。

### Schema

v4 迁移给 `todos` 增加 `project_source`、`project_member`（迁移前照例自动备份）。

### 设置页可编辑（同日补充）

用户要求「做成个可配置修改的功能」，因此人员配置不再只靠手改 JSON：

- `getSettings` 新增 `memberBindings`（一行一个成员：`projectId/projectName/userId/name/label/aliases`）；
- 新增 op `saveMemberBindings({ bindings })`：整份列表提交 → Host 按项目归组、去重、校验未知项目与空人员 → 写回 `projects[].members`（纯姓名存字符串，带 userId/别名存对象）→ 持久化 `runtimeConfig` → 审计 `settings.projectMembers` → 调用 `backfillProjectByPeople()` 重算存量事项；
- 设置页新增「人员与项目」卡片：按项目分组展示人员、可删除、可新增（项目下拉 + 姓名/userId + 别名）、独立保存与撤销、显示未保存标记；
- 与「项目映射」JSON 是同一份数据，两种改法等价，不会出现两份配置。

## 改动清单

| 文件 | 改动 |
|---|---|
| `src/config.js` | `DEFAULT_PROJECTS.members`、`projectByMember` 默认值与白名单字段、`normalizeMembers`、项目映射 help |
| `src/engine/project-people.js` | **新增**：成员归一化、索引、会话成员推断、三层判定 |
| `src/engine/item-engine.js` | prepare 用人员判定、模型锁定、建卡/合并写 `project_source/project_member`、启动回填 |
| `src/engine/todo.js` | `decorate` 返回 `projectSource/projectMember` |
| `src/case/runner.js` | `resolveProjectFor` 取代 `locateProject`、归属依据进入模型卡片、缺项目提示 |
| `src/store/db.js` | v4 迁移 |
| `src/api/routes.js` | 新 op `codeSearch`、`getSettings/publicConfig` 带 members |
| `index.js` | 启动回填调用、`project_locate` 工具支持 `conversationId` 按人员判定 |
| `client.js` | 事项详情展示「按人员 · X」、内部诊断新增「项目代码排查」、设置页说明 |
| `scripts/selftest-project-people.mjs` | **新增**：51 项断言 |
| `scripts/selftest-member-config.mjs` | **新增**：34 项断言（绑定读写/去重/校验/回填/审计/JSON 等价） |

## 验证

```bash
node scripts/selftest-project-people.mjs   # 51 项全绿
node scripts/selftest-member-config.mjs    # 34 项全绿（设置页人员配置接口）
# 回归：selftest-items / flow / report / llm / immediate / config 全绿
node -e "import('./index.js').then(m=>console.log(typeof m.apply))"  # 模块链可加载
```

## 已知限制

- 「包含某人的群聊」只能用本地消息证明：该人从没在这个群发过言时无法识别，会退回文本关键词。
- 群成员推断每次查 `messages` 的 `DISTINCT sender_id`，有 60 秒会话缓存；超大群首轮会稍慢。
- 设置页仍是 JSON 编辑 `projects`（与原有项目映射一致），没有单独的人员图形编辑器。
