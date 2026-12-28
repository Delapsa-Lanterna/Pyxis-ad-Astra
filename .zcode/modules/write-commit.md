# 保存提交

## 定义

保存提交模块提供按项目顺序执行的文件事务、历史登记和未完成正式内容恢复。

## 参考

### 拥有

- `src-tauri/src/domain/save_edits.rs`：当前正式内容的字段修改应用。
- `src-tauri/src/services/write_transactions.rs`：根租约、实际写入结果、历史登记、回放及正式内容提交。
- `src-tauri/src/services/write_transactions/session_updates.rs`：已提交 changeset 的正式会话正式内容更新、pending 标记及重试交接。

### 消费

- `src-tauri/src/domain/document_edit.rs`：完整精确基线上的局部结构修改与保存请求准备。
- `src-tauri/src/io/file_changes.rs`：根写入租约和文件变更集应用。
- `src-tauri/src/io/mod.rs`：授权路径、同次字节与版本读取以及变更集能力。
- `src-tauri/src/models/document_identity.rs`：JSON 内容所属文档与配置类别。
- `src-tauri/src/models/file_content.rs`：精确文档、原始格式、物理 CSV 行格及完整写入请求。
- `src-tauri/src/models/joint_target.rs`：联合保存的业务根与目标类别。
- `src-tauri/src/models/json_write.rs`：JSON 原文保留及逐源确认选项。
- `src-tauri/src/models/project_identity.rs`：保存消费的会话、实体和版本身份。
- `src-tauri/src/models/save_action.rs`：保存请求与明确业务动作聚合。
- `src-tauri/src/models/write_commit.rs`：字段修改、实际结果及内容交付。
- `src-tauri/src/services/app_settings.rs`：正式快照、revision、串行写盘、目录回调结果接纳及装配传入的运行参数提交动作。
- `src-tauri/src/services/file_history.rs`：文件撤销重做。
- `src-tauri/src/services/file_history/records.rs`：按实际 Mod 根持有 changeset、双栈、revision、容量及回放交接。
- `src-tauri/src/services/project/mod.rs`：会话授权和正式结果。
- `src-tauri/src/services/project/performance.rs`：提交版本、历史、正式内容及身份交付的阶段计时。
- `src-tauri/src/services/project/query/entity_targets.rs`：实际编辑目标、身份意图及正式版本范围。
- `src-tauri/src/services/project/session.rs`：会话打开、关闭、内容更新与内部登记及就绪访问能力交付。
- `src/shared/lib/json-edits.ts`：所属保存请求消费的实际 JSON 字段差异。
- `src/shared/types/document-identity.types.ts`：JSON 文档来源与内容身份。
- `src/shared/types/joint-target.types.ts`：联合保存的根身份。
- `src/shared/types/json-write.types.ts`：JSON 原文保留与逐源确认输入。
- `src/shared/types/save-action.types.ts`：保存请求与业务动作输入。
- `src/shared/types/write-commit.types.ts`：前端实际保存结果和窗口交接类型。
- `src/stores/settings.store.ts`：settings 运行态，只持状态、setter 与派生值；初始快照经统一初始化入口注入。

### 装配

- `src-tauri/command-macros/`：正式保存命令接入。
- `src-tauri/src/commands/project_save.rs`：统一保存命令的完整请求入口。
- `src-tauri/src/services/project_save.rs`：完整保存请求的业务准备、事务执行及实际结果交付。
- `src/orchestrators/project-sync.orchestrator.ts`：保存结果的窗口消费。

## 边界

- 业务写入在所属事务内生成各文件的实际最终内容。
- 保存输入归发起编辑会话，捕获后的草稿操作保持独立。
- 保存请求消费公共 JSON 差异提取，正式结果与后续草稿合并消费编辑会话领域规则。
- 多文件修改共同交给一次历史登记和一个保存事件。
- 正式内容恢复持有实际写入范围及未完成状态。
- 文件历史独立持有配置范围内的撤销重做内容。
- 项目队列覆盖文件准备、来源确认、写入、失败恢复、历史和正式内容登记。

## 链路

### 保存

1. 保存入口捕获实际业务修改、完整目标和读取凭据。
2. 所属项目队列取得执行位置，准备当前正式内容。
3. 事务核对权限和磁盘凭据，业务写入完成文件变更集。
4. 文件历史登记实际写入，会话构建正式结果。
5. 项目同步顺序发布完整保存结果，保存调用返回项目执行结果。
6. 项目在发布结果后释放所属工作并执行后续请求。

### 恢复

1. 写入失败按相反顺序恢复本次已执行和部分执行的文件操作。
2. 恢复受阻保留尚未完成步骤及所属项目队列位置。
3. 文件发布完成后，临时目录清理、内容回执、文件版本、历史、会话更新、身份版本和窗口通知分别保留未完成步骤。恢复只继续当前步骤，磁盘变更和已完成登记保持有效。
4. 恢复保存前内容后结束失败请求。已发布内容完成登记后交付实际结果。后续请求按最终内容继续。

## 规范

- 事务版本复核必须建立独立字节捕获，内容渲染和 changeset 的 before 消费该次结果；写入及恢复结束清理所属捕获。
- 正式会话更新直接接纳实际 changeset，来源缓存由最后同根会话的关闭交付。
- 具有实体身份的改名按身份交接。普通文件和目录的保存与回放按实际方向将改名前后路径交给同根会话，保留仅大小写变化。上级项目会话按文件路径接纳子项目的文件、目录和实体路径变更。
- 项目文件保存与回放必须经过所属项目队列、根事务租约、路径授权及版本复核，并交付统一 `WriteResult`；组件、store 与 query 严禁直接写项目文件。
- 实际结果必须共同交付文件变化、行键、身份、历史及受影响会话；保存命令与需要文件正文的窗口回执按文件交付实际文本或二进制标记，单文件原文保存只在对应变更中交付一次正文，完整二进制快照归文件历史。省略文件正文的消息设置 `fileTextOmitted`，保留路径、存在状态、二进制标记及目录成员。
- 文件写入失败必须恢复本次修改，文本恢复保留原始字节、路径和存在状态。
- 已发布步骤的诊断通过 `committedStage` 指示当前处理位置，保留原错误码、位置和详情。重试按原请求继续，历史只登记一次。
- 保存请求必须归所属项目维护，接收窗口释放继续已接收请求。
- 来源重建必须明确确认缺失路径并消费本次捕获内容，确认后重新核对文件。
- 来源确认必须绑定所属请求、实际缺失路径及当前接收身份，接收方释放后向当前项目的可用接收方交接。
- 原文、待写内容、历史快照和现场恢复步骤按当前进程内工作寿命维护，完成或明确放弃后释放。跨进程只保留未结写入的核对元数据。
- 项目写入在版本、历史、会话及交付准备完成或整批恢复完成后清理核对记录。未能完成的提交或恢复保留核对依据，下一次写入前须明确确认当前磁盘结果。
- 草稿及草稿历史必须归所属会话，保存完成保留捕获后的独立修改。
