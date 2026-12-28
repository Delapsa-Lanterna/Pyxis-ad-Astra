# 项目保存调度

## 定义

项目保存调度模块协调 Mod 保存批次及完整保存请求的业务准备、排队执行与实际结果返回。

## 参考

### 拥有

- `src-tauri/src/commands/project_save.rs`：发起窗口与完整保存请求的 command 入口。
- `src-tauri/src/services/project/write/plan_sources.rs`：同根操作路由、混合候选和有序来源摘要。
- `src-tauri/src/services/project/write/planned_entities.rs`：结构化实体操作的候选变更、身份与逐项审阅。
- `src-tauri/src/services/project/write/planned_entities/`：实体操作范围、目标与关联来源选择、索引和表格写入准备。
- `src-tauri/src/services/project_save.rs`：完整请求捕获、业务动作准备、执行与结果交接。
- `src/orchestrators/mod-save.orchestrator.ts`：当前 Mod 的跨窗口参与者捕获、保存批次、请求合并与结果汇总。

### 消费

- `src-tauri/src/domain/document_edit.rs`：局部修改和原文结构保持。
- `src-tauri/src/domain/entity_construction.rs`：武器分支推断与关联规格创建参数。
- `src-tauri/src/domain/entity_definitions.rs`：文件、表格与身份字段登记。
- `src-tauri/src/domain/entity_identity.rs`：文件身份和改名目标规则。
- `src-tauri/src/domain/json_composition.rs`：按目标路径组合有序来源。
- `src-tauri/src/domain/misc_config.rs`：固定配置文件和字段校验。
- `src-tauri/src/domain/schema.rs`：候选内容与原内容的字段检查。
- `src-tauri/src/domain/schema/`：表格列类型和身份检查。
- `src-tauri/src/io/mod.rs`：同根候选变更、版本和授权文件读取。
- `src-tauri/src/io/project_ownership.rs`：审阅时核对项目、引用、游戏与 Core 的物理目录身份。
- `src-tauri/src/models/config_entity.rs`：战役与势力的已登记实体保存和删除参数。
- `src-tauri/src/models/file_content.rs`：结构化文件原文和写入请求。
- `src-tauri/src/models/json_composition.rs`：目标的有效组合来源。
- `src-tauri/src/models/json_write.rs`：规格文件名和原文保持选项。
- `src-tauri/src/models/project_identity.rs`：表格、规格、实际来源和关联身份。
- `src-tauri/src/models/save_action.rs`：保存请求及封闭业务动作。
- `src-tauri/src/models/table_save.rs`：行补丁及关联规格操作。
- `src-tauri/src/parsers/field_schema.rs`：实体文件的已展开字段定义。
- `src-tauri/src/services/code_editor.rs`：按实际发起窗口核对所属项目身份。
- `src-tauri/src/services/code_editor/files.rs`：代码窗口所属文件操作的范围与确认版本复核、文件及目录快照交付。
- `src-tauri/src/services/code_editor/headless/edits.rs`：受限文本和目录操作的审阅与候选文件。
- `src-tauri/src/services/java_project/deployment.rs`：成功 Java 产物的授权、指纹核对与二进制修改。
- `src-tauri/src/services/json_file.rs`：Variant 与 Skin 文件保存及身份操作。
- `src-tauri/src/services/misc_config.rs`：已登记配置文件的实际保存与删除。
- `src-tauri/src/services/project/model.rs`：项目快照、登记表路径和行身份。
- `src-tauri/src/services/project/performance.rs`：保存排队、业务准备及文件执行的阶段计时。
- `src-tauri/src/services/project/query/csv_validation/`：候选表格及关联规格的保存前校验。
- `src-tauri/src/services/project/query/entities.rs`：本地、引用和原版规格的身份及路径。
- `src-tauri/src/services/project/query/entity_targets.rs`：正式目标、版本与改名意图。
- `src-tauri/src/services/project/query/external_records.rs`：对外记录名称和物理种类。
- `src-tauri/src/services/project/query/skin_engines.rs`：按有效船体和皮肤父链解析引擎槽，并检查候选对现有皮肤的影响。
- `src-tauri/src/services/project/session.rs`：会话打开、关闭、内容更新与内部登记及就绪访问能力交付。
- `src-tauri/src/services/project/session/`：会话授权、就绪访问、CSV 正式内容、引用及来源版本管理。
- `src-tauri/src/services/project/sources/`：原版表格与引用记录。
- `src-tauri/src/services/project/versions.rs`：已接纳来源的版本投影。
- `src-tauri/src/services/project/write/config_entity.rs`：Mod 信息和索引配置的正式保存准备及写入。
- `src-tauri/src/services/project/write/csv_patch.rs`：CSV patch、关联规格、行键及同根 changeset 装配。
- `src-tauri/src/services/project/write/entity_write/`：实体内容、关联规格准备与复核、描述、父引用、单文件和势力索引写入。
- `src-tauri/src/services/project/write/faction_identity.rs`：势力索引及势力争霸的关联保存与删除。
- `src-tauri/src/services/project/write/joint_edit.rs`：联合当前来源图准备、身份与修改接纳及实际保存。
- `src-tauri/src/services/project/write/json_recovery.rs`：缺失基线渲染、必要索引修复和实际 changeset。
- `src-tauri/src/services/project/write/planned_csv.rs`：按列类型接纳字段输入。
- `src-tauri/src/services/project/write/planned_json.rs`：局部 JSON 文档读取。
- `src-tauri/src/services/project/write/planned_json/`：唯一物理文件、组合来源及版本检查。
- `src-tauri/src/services/project_sync.rs`：项目队列、来源确认、恢复等待和结果发布。
- `src-tauri/src/services/text_editor.rs`：明确源编码的文本转码。
- `src-tauri/src/services/text_file_editing.rs`：文本来源准备、单文件原文与同根文本批次的实际写入。
- `src-tauri/src/services/write_transactions.rs`：根租约、版本核对、实际提交及文件回放。
- `src/services/window.service.ts`：保存接收登记、目标拥有窗口查询、请求与代次绑定回执。
- `src/stores/project.store.ts`：捕获 Mod 的正式 session 与清单复核。
- `src/stores/save-command.store.ts`：文档保存参与者、输入、所属请求与等待。
- `src/stores/workspace.store.ts`：主窗口当前 Mod 选择。
- `src/windows/current.window.ts`：当前原生窗口 label。
- `src/windows/window-context.window.ts`：子窗口实际所属项目身份。

### 装配

- `src-tauri/src/commands/mod.rs`：正式保存 command 登记。
- `src-tauri/src/services/mod.rs`：业务准备与写入能力导出。
- `src/app/composables/use-app-close-participant.ts`：关闭范围内的本地保存分组、清单和失败定位。
- `src/app/composables/use-app-lifecycle-assembly.ts`：保存协调实例、窗口快捷键与作用域释放装配。

## 边界

- Mod 保存协调持有批次队列、参与者快照与在途请求，具体文档由所属编辑会话保存。
- 完整保存请求归发起编辑会话，项目保存调度持有捕获请求至实际执行结果返回。
- 业务内容准备归所属编辑模块，调度消费明确业务入口。
- 项目同步持有 FIFO、来源确认、失败等待与结果发布状态。
- 窗口按保存参与者独立跟踪请求，重复提交共用该次结果。查询等待状态只关联所属参与者，登记释放后保留尚未完成的请求至其结束。
- 文件事务持有根租约、版本核对、历史及已写盘正式内容恢复。
- 引用来源通知消费已完成提交结果，通知诊断归正式诊断入口。

## 链路

### Mod 保存批次

1. 主窗口捕获当前 Mod 清单，子窗口捕获所属项目身份，并向主窗口交付批次请求。
2. 主窗口合并同目标批次，按窗口和文档目标捕获实际保存参与者。
3. 所属窗口复核捕获身份、等待已有保存、提交输入并执行文档保存。
4. 发起窗口按实际保存、取消及失败结果汇总，按捕获会话定位失败文件与行列。重试将仍有效的失败项交回主窗口串行执行，按原位置更新结果。
5. `recovery.pending` 按诊断中的实际 Mod 根合并核对入口，独立于文件定位和失败重试。用户选择目录后，结果框交还焦点，再打开该目录的核对界面。
6. 批次结束移除在途记录，窗口作用域释放所属代次的保存接收登记。

### 关闭保存

1. 窗口按关闭范围捕获有修改的文档和关联文本组，仅向发起方交付显示名称和全部路径。
2. 本地组复用 Mod 保存的等待、内容与目标复核、输入提交和文档保存，优先处理仍有字段输入的文档。每个关联组只提交一次。
3. 每次关闭按当前修改重新生成清单，部分成功后保留成功结果，并将失败路径交还对应文档。

### 保存请求

1. command 交付发起窗口及完整保存请求。
2. 调度捕获实际项目根、session 和动作原因并登记项目队列。
3. 队首工作取得执行位置并交接前序身份与版本。
4. 所属业务准备当前正式内容，事务取得根租约并核对凭据。
5. 所属业务交付实际写入结果，事务完成历史及正式内容登记。
6. 同步发布实际结果并释放队首，调度返回结果及交付引用来源更新。

### 结构化实体变更

1. 按记录种类和本地 ID 确定目标，创建时补齐身份字段，改名时核对新身份和目标文件名。配置文件按登记键选取固定路径。
2. 同表的字段修改和行操作共用一份草稿，统一渲染。舰船、武器、战术系统和技能可选择读取或覆盖关联规格，删除行时可明确指定同时移除本地规格。
3. 规格改名沿用原目录及桌面端的关联表、描述和父装配处理。战役交接清单、目录和 Java 包名，势力交接本地索引及势力争霸配置。
4. 在独立会话快照上检查整批候选表格、有效规格及依赖它们的既有记录，逐项列出变更前后身份、文件路径、关联来源及覆盖范围。移除本地规格时核对恢复生效的来源。全部操作通过后，将候选交给所属计划统一核对并提交。

## 规范

- Mod 批次必须捕获 session 与根；同目标重复请求复用在途任务，不同目标按捕获顺序执行。
- 跨窗口参与者必须绑定窗口、接收代次、句柄编号、目标键与文件范围；执行前复核登记、目标与关闭状态，接收释放按原代次交还。
- 关联文档只捕获一次，确认必须覆盖每个成员的内容与输入，执行时共同复核成员范围与关联代次，一个关联集合交付一项结果。
- 重试只消费本批次的文档失败项，已保存与已取消结果沿用原回执；文档所属窗口重新等待保存、提交输入并复核当前修改。
- 主窗口按项目汇总本窗未提交输入、未保存修改、保存队列和正在保存的关联路径。文件操作查询仅交付路径，保留输入、草稿与保存登记。
- 构建、配置同步与编辑器切换分别按项目、构建配置、目标文件范围提交各窗口输入并捕获内容。关联文本以整组列入发起窗口的保存确认。确认与保存期间的新修改结束本次准备，完成、取消或确认交付失败时释放捕获内容。
- 结构化删除必须明确确认。战役和势力必须选择仅移除登记或同时删除目标。覆盖已有内容和切换关联文件时移除原文件，必须由对应操作逐项授权。
- 同一批中的文件和目录以物理路径核对，关联动作与显式操作的目标冲突必须在提交前结束整批准备。
- 保存动作由封闭请求类型穷尽分派，具体编辑规则归所属业务入口。
- 保存请求必须消费捕获的根、session、修改与发起窗口，等待覆盖所属项目执行。
- 实际文件修改必须经正式事务入口，文件回放与来源刷新消费各自正式流程。
- 结果必须由实际提交决定，引用通知失败保留提交结果并交付诊断。
- 项目队列必须覆盖来源确认、业务准备、文件执行、失败恢复、历史及正式内容登记。
- 文本批次必须在同次根事务内核对全部来源并提交文件内容与改名，交付一次文件历史和实际版本集合。
- 文件操作和 Java 产物部署先核对发起代码窗口与项目归属，再由业务服务在根事务内复核完整预览。排队期间的前序提交保留用户原有确认依据。
