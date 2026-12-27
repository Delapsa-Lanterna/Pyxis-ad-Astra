# 修改计划

## 定义

修改计划把已授权的本地操作编排为可复核的文件变更。命令行、MCP 和桌面协作使用同一套准备、应用和核对流程。

## 参考

### 拥有

- `src-tauri/src/services/project_save/change_plan.rs`：操作审阅、计划身份、写入占用、提交与实际结果复核。
- `src-tauri/src/services/project_save/change_plan/inspection.rs`：按已审阅文件读取发布前后的分段内容及目录成员。

### 消费

- `src-tauri/src/errors.rs`：提交阶段、业务诊断及正式错误。
- `src-tauri/src/io/file_changes.rs`：实际候选文件及发布动作。
- `src-tauri/src/io/file_versions.rs`：目录与文件的内容核对。
- `src-tauri/src/io/mod.rs`：受限文件读取、项目占用和内容摘要。
- `src-tauri/src/io/paths.rs`：物理路径到项目相对路径的转换。
- `src-tauri/src/io/project_ownership.rs`：提交期间的独占项目租约。
- `src-tauri/src/models/file_changes.rs`：变更类型和文件快照。
- `src-tauri/src/models/java_project.rs`：已审阅的部署请求。
- `src-tauri/src/models/project_identity.rs`：路径比较与实体身份。
- `src-tauri/src/models/project_session.rs`：已打开的项目清单。
- `src-tauri/src/models/write_commit.rs`：写入结果及身份更新。
- `src-tauri/src/services/java_project/deployment.rs`：正式构建产物的部署。
- `src-tauri/src/services/project/mod.rs`：公开项目会话的查询入口。
- `src-tauri/src/services/project/session.rs`：取得已接纳的项目清单。
- `src-tauri/src/services/project_save.rs`：组合业务候选、接入同根队列、复核审阅来源和写后同步。
- `src-tauri/src/services/write_transactions.rs`：提交、版本更新和文件历史。

### 装配

- `src-tauri/src/services/mod.rs`：对应用入口交付审阅、写入及核对能力。

## 边界

- 项目范围来自已打开的正式会话。
- 审阅输入为本地目标、操作参数和调用方见到的原值或版本。
- 业务模块解释字段、身份、关联文件和文本位置。
- 计划身份绑定当前程序版本、实际目录、来源状态、审阅内容和候选文件。
- 磁盘发布和历史登记归属既有写入事务。

## 链路

### 审阅、应用与核对

1. 按请求顺序准备候选，收集逐项变动及各文件的相对路径和内容摘要。
2. 返回计划标识与变动清单，保留文件缺失、改名和目录的区别。
3. 应用时取得项目租约，在同根队列内重新准备全部候选并比对计划标识。
4. 按最终候选的原路径、目标路径和目录范围确认窗口接纳能力。确认结束后复核目录占用、会话身份、当前来源和取消状态，按一个文件变更集写入并提交。
5. 通过回执检查实际文件及改名前路径，将已提交结果交给打开的会话和引用方。

## 规范

- 一次计划只允许写入一个项目，引用和 Core 作为读取来源。
- 改动路径或目录快照中出现独立子 Mod 时，须按子项目单独操作。改名、关联文件和显式删除均按实际候选复核删除授权。
- 审阅必须复用实际写入的渲染和校验，保留调用方操作顺序。
- 查看内容与应用共用计划标识复核。查看时仅在重新准备出的候选中匹配文件路径，用文件清单中的新路径选择改名前后任一侧。返回关联操作下标、存在状态、内容和摘要。由整份覆盖引入的 Mod 描述文件变动同时标明触发覆盖的操作。
- 文件页的偏移以字节计，截断点保留完整 UTF-8 字符，非文本内容按页独立编码为 Base64。目录页以排序后的条目下标计，逐项交付成员名、目录标记与文件摘要，选择文件成员可以读取原始内容。后续页使用同一计划和返回的下一偏移。
- 计划标识只用于复核，写入权限在实际调用时独立判定。请求对象的键顺序可随客户端改变，操作数组顺序、实际渲染字节和审阅内容必须一致。
- 写入后须区分提交阶段、内容复核与通知交付，避免重复发布。
- 部署目标已与确认的产物一致时，以当前文件的前后摘要和独立读取结果交付 `unchanged`，保留文件及历史。
- 独立复核失败仍向已打开的窗口交付已提交变更，并向调用方报告回执阶段。
- 独立核对只接受项目内的相对路径和明确的前后摘要，缺失用 null 表示。改名按磁盘上的实际名称复核大小写，十六进制摘要按数值比较。
