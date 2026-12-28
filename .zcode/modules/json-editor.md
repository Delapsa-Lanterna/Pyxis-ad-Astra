# JSON 文档编辑

## 定义

JSON 文档编辑模块提供 Mod 信息、势力、战役、装配、舰船皮肤与杂项配置的表单、草稿、历史、身份交接和保存。

## 参考

### 拥有

- `src-tauri/src/commands/json_file.rs`：装配与皮肤的保存、创建、删除及会话来源核对。
- `src-tauri/src/commands/json_recovery.rs`：来源重建准备、事务版本复核与 changeset 提交。
- `src-tauri/src/services/json_file.rs`：装配与皮肤文件查询、保存、创建、删除和重命名。
- `src-tauri/src/services/project/query/json_recovery.rs`：按已读取原目标重新授权来源、索引及版本。
- `src-tauri/src/services/project/write/config_entity.rs`：Mod 信息、势力和战役的完整保存准备及实际内容交付。
- `src-tauri/src/services/project/write/config_entity/`：战役目录内 Java 包声明、类型引用、原始编码及改名范围。
- `src-tauri/src/services/project/write/faction_identity.rs`：势力索引、实际规格目标及保存删除。
- `src-tauri/src/services/project/write/json_recovery.rs`：缺失基线渲染、必要索引修复和实际 changeset。
- `src-tauri/src/services/project/write/nexerelin.rs`：势力争霸的逐势力 JSON、势力登记及改名联动。
- `src-tauri/src/services/project/write/planned_json.rs`：本地 JSON 字段计划、候选校验与逐文件预览。
- `src-tauri/src/services/project/write/planned_json/`：字段定位、正式目标与局部文档渲染。
- `src/app/components/json-editor/`：六类 JSON 编辑页面、列表、表单与主窗口生命周期验证。
- `src/app/composables/json-editor/`：页面身份、目标会话、列表选择、输入、资源和保存装配。
- `src/domain/json-editor/`：独立文件与索引配置的内容规则、默认值、记录投影和装配模块转换。
- `src/orchestrators/json-save.orchestrator.ts`：带身份选择和目标预约的配置保存与创建编排。
- `src/services/json-entity.service.ts`：Mod 信息、势力与战役写入、身份准备和草稿资源查询。
- `src/services/json-file.service.ts`：装配与皮肤的保存、创建和删除能力包装。
- `src/services/json-recovery.service.ts`：重建准备与正式提交的 IPC 包装。
- `src/services/json-resource.service.ts`：配置资源 service。
- `src/stores/json-editor.store.ts`：文档登记、每 session 类型选择记忆及当前文档动作。

### 消费

- `src-tauri/src/domain/document_edit.rs`：完整精确内容、源对应关系及局部结构编辑的纯规则。
- `src-tauri/src/domain/entity_definitions.rs`：八种实体的目录、后缀、ID 字段及规格、表格关联登记。
- `src-tauri/src/domain/entity_identity.rs`：实体 ID、路径及来源边界纯规则。
- `src-tauri/src/domain/json_composition.rs`：有序来源的合并结果与稀疏覆盖内容。
- `src-tauri/src/domain/misc_config.rs`：文件种类、固定路径与所属内容校验。
- `src-tauri/src/domain/save_edits.rs`：当前正式内容的字段修改应用。
- `src-tauri/src/domain/schema.rs`：保存时消费的字段内容与结构校验。
- `src-tauri/src/io/faction_index.rs`：势力索引引用的所属根授权。
- `src-tauri/src/io/mod.rs`：授权路径、同次字节与版本读取以及变更集能力。
- `src-tauri/src/models/config_entity.rs`：Mod 信息与索引实体请求、刷新内容及势力索引结构。
- `src-tauri/src/models/document_identity.rs`：配置文件种类与文档身份。
- `src-tauri/src/models/file_content.rs`：精确文档、原始格式、物理 CSV 行格及完整写入请求。
- `src-tauri/src/models/file_value.rs`：64 位整数、浮点与 UTF-16 文字的精确值。
- `src-tauri/src/models/json_composition.rs`：文件名缺省身份及来源合并层。
- `src-tauri/src/models/json_file.rs`：JSON 文件写入与删除请求协议。
- `src-tauri/src/models/json_recovery.rs`：来源重建请求、计划和版本协议。
- `src-tauri/src/models/project_identity.rs`：本地实体目标及来源版本。
- `src-tauri/src/models/window.rs`：同一计划内的 Windows 路径比较键。
- `src-tauri/src/parsers/field_schema.rs`：逐势力争霸配置保存使用的内嵌字段定义。
- `src-tauri/src/parsers/game/`：游戏 JSON/CSV 的正式读取入口、文档方法、数值及文本格式能力。
- `src-tauri/src/services/project/model.rs`：会话持有的完整内容、来源和版本。
- `src-tauri/src/services/project/query/csv_window.rs`：CSV 窗口行、搜索与单行预览查询。
- `src-tauri/src/services/project/query/entities.rs`：按实际来源装配详情与列表。
- `src-tauri/src/services/project/query/entity_presentation.rs`：实体是否参与组合的判定及对外内容、目标和资源呈现装配。
- `src-tauri/src/services/project/query/entity_targets.rs`：实际编辑目标、身份意图及正式版本范围。
- `src-tauri/src/services/project/query/external_records.rs`：外部文件记录种类与实体种类对应关系。
- `src-tauri/src/services/project/query/json_layers.rs`：会话所属的正式有序 JSON 来源组合与版本。
- `src-tauri/src/services/project/session.rs`：会话打开、关闭、内容更新与内部登记及就绪访问能力交付。
- `src-tauri/src/services/project/session/`：会话授权、就绪访问、CSV 正式内容、引用及来源版本管理。
- `src-tauri/src/services/project/sources/`：授权来源发现、带版本读取、Core 共享成果及规格文档装载。
- `src-tauri/src/services/project/write/entity_write.rs`：Variant、Skin、势力及关联文件的实际写入。
- `src-tauri/src/services/project/write/entity_write/`：实体内容构造、关联规格、描述、索引及父引用的写入准备。
- `src/app/components/field-editor/SchemaFormRenderer.vue`：schema 字段表单展示。
- `src/app/components/media/ResourceThumbnail.vue`：授权图片与配置选项消费的缩略图展示。
- `src/app/composables/code-editor/use-form-source.ts`：字段来源、保存协调和代码窗口定位。
- `src/app/composables/field-editor/use-field-source-options.ts`：来源读取、路径选择、输入模式、行身份及选项媒体寿命。
- `src/app/composables/use-app-feedback.ts`：窗口反馈的提供与消费入口。
- `src/app/composables/use-context-menu.ts`：窗口菜单状态、目标操作、事件生命周期与业务根登记。
- `src/app/composables/use-core-schema.ts`：配置 schema 与当前 Core 字段的响应式合并门面。
- `src/app/composables/use-edit-target-draft-session.ts`：目标快照、草稿、保存与外部版本交接。
- `src/app/composables/use-field-input-actions.ts`：字段输入提交、取消与外部版本确认。
- `src/app/composables/use-query-read-owner.ts`：所属读取票据与读取生命周期。
- `src/app/composables/use-snapshot-history.ts`：按 EditContext 绑定的前后值撤销历史。
- `src/app/composables/use-visible-resource-media.ts`：可视区媒体解析。
- `src/domain/entity-write/spec-construction.ts`：装配与皮肤的正式初始内容。
- `src/domain/field-editor/`：字段上下文、候选选项及 CSV 来源的纯投影。
- `src/domain/json-composition.ts`：前端内容组合、来源定位、稀疏编辑及覆盖撤销。
- `src/domain/json-document.ts`：精确文件基线、集合身份、局部修改、历史及实际写出结果的接纳。
- `src/domain/misc-config.ts`：配置文件登记、顺序、路径、schema 与初始值。
- `src/domain/project/entity-definitions.ts`：实体内容 ID、通用 ID 规则与重命名身份投影。
- `src/domain/project/entity-versions.ts`：目标版本凭据与改名目标凭据交接。
- `src/domain/schema/`：字段与列资产加载、游戏数字解释、来源声明、校验及目标格式准备。
- `src/orchestrators/csv-save.orchestrator.ts`：杂项 CSV 创建时读取缺失版本并提交标准表头。
- `src/orchestrators/entity-write.orchestrator.ts`：实体保存的文件名选择。
- `src/orchestrators/immersive-editor.orchestrator.ts`：装配沉浸式编辑器打开动作。
- `src/orchestrators/project-sync.orchestrator.ts`：提交 receipt 接纳、来源刷新及跨窗口通知。
- `src/orchestrators/window-identity.orchestrator.ts`：已准备文件身份的预约和原生窗口身份交接。
- `src/orchestrators/window-target-focus.orchestrator.ts`：冲突目标、已加载路径与规格或文本窗口聚焦的动作。
- `src/services/entity-query.service.ts`：实体列表、详情、正式目标和身份意图查询。
- `src/services/hull-reference.service.ts`：船体名称、Hull 引用和内置武器槽查询。
- `src/services/misc-config.service.ts`：读取票据、路径失效和写入协议包装。
- `src/services/query-cache.service.ts`：实体与引用查询失效订阅、来源恢复的即时读取。
- `src/services/resource-media.service.ts`：唯一持有媒体读取、合批、租约、响应式结果、闲置预算和失效。
- `src/services/resource-reference.service.ts`：草稿资源查询与授权相对引用解析能力。
- `src/services/source-catalog.service.ts`：文档宿主的正式字段候选目录读取。
- `src/services/window.service.ts`：窗口 command 的类型化签名与参数装配。
- `src/shared/lib/starsector/variant-modules.ts`：装配模块格式及引用修改。
- `src/shared/runtime/document-editor.ts`：活动文档的输入、保存与历史动作契约。
- `src/shared/types/config-entity.types.ts`：Mod 信息与索引实体保存请求、刷新内容及编辑投影契约。
- `src/shared/types/json-composition.types.ts`：有序来源、版本及整体覆盖契约。
- `src/shared/types/json-file.types.ts`：JSON 文件命令协议和编辑文件投影。
- `src/shared/types/json-recovery.types.ts`：前后端对应的来源重建协议。
- `src/shared/types/project-identity.types.ts`：实体目标与版本凭据协议。
- `src/shared/types/write-commit.types.ts`：公共保存回执、提交同步、行键映射与正式内容交付。
- `src/stores/csv-editor.store.ts`：杂项 CSV 的草稿、输入与表格选择。
- `src/stores/draft-sessions.store.ts`：按 Mod 根登记未保存草稿。
- `src/stores/project-sync.store.ts`：当前待办、错误和项目等待状态。
- `src/stores/project.store.ts`：指定 Mod 的正式清单与 session 查询，异步动作消费捕获目标。
- `src/stores/save-command.store.ts`：保存等待、活动保存动作和目标交接状态。
- `src/stores/settings.store.ts`：JSON 写入方式、编辑警告展示与编辑历史容量设置。

### 装配

- `src-tauri/src/services/mod.rs`：后端正式业务函数入口。
- `src/app/AppContent.vue`：按工作区宿主交付的目标直接懒挂载对应 JSON 页面。
- `src/app/composables/use-workspace-json-editor-host.ts`：页面目标、定位完成及实际工作区导航的宿主实现。
- `src/orchestrators/workspace-history.orchestrator.ts`：主窗口活动 JSON 草稿撤销与重做分派。

## 边界

- JSON 保存编排拥有 Mod 信息、势力、战役、装配与皮肤的写动作和 receipt 交接。
- JSON 文档会话拥有 base、draft、dirty、活动输入、外部基线和对象快照历史。
- 文档领域统一解释本地包装、有效内容与局部覆盖条件，会话、视图和保存消费同一投影。
- JSON 保存编排直接交付具有准确内容类型的 WriteResult，文档接纳消费同次内容、身份和版本。
- 原文动作定位最近聚焦或按下的字段。表单按文档类型去除包装根，保留文件自身的同名键。战役区分登记行、描述和正文，势力区分主文件与配套配置，按主文件协调保存后交付实际目标。
- JSON 页面消费完整宿主目标、定位请求及具体动作。字段定位按请求身份选择条目，等待完整文档和表单挂载，复核当前文档后交付焦点。Mod 信息与势力的文件字段按表单根补齐路径，已带 `file` 根的路径直接交付。每份保留文档拥有独立 effectScope，登记表按编辑状态和最近使用顺序管理。
- 共同列表与文档宿主装配 JSON 页面，类型定义与能力提供 schema、内容转换、排序、媒体及关联文件规则。
- 文档类型定义提供所属逻辑文档的身份字段并消费正式实体 ID 规则，独立文件定义提供装配与皮肤的标题、排序及引用差异。
- Mod 信息与杂项配置按固定文档身份接纳保存回执。文件内的 Mod ID 和字典键属于业务内容。实体文件按保存后的身份交接。
- 索引配置适配拥有势力索引、战役目录和 Mod 信息内容，索引与目标文件共同进入所属事务。
- 编辑 store 持有文档登记表与当前动作；每份文档运行态拥有基线、草稿、快照历史、恢复与保存登记。

## 链路

### 页面与草稿

1. 主窗口按宿主交付的 session、Mod 根与页面目标建立共同 JSON 页面。
2. 页面读取正式记录，列表通过独立标识关联文档摘要。文档改名时标识保持，回收后按正式目标重新读取。
3. 表单字段提交进入 JSON 文档会话并登记对象快照历史。
4. 导航等待全部保存及同步并提交活动输入；离开页面释放视图、读取及媒体。
5. 返回页面恢复选择与文档运行态，滚动回顶部并采用 schema 默认展开；外部差异进入所属待载入版本。
6. session 释放销毁全部所属页面、草稿、保存登记和历史。

### 保存与身份交接

1. 保存入队捕获文档与 session，轮到时提交所属输入、读取最新草稿和版本并捕获独立提交快照。
2. JSON 保存编排准备身份与版本，消费完整文档、目标格式和对应业务服务。
3. Rust command 在统一事务中复核目标、版本及索引，并提交实际变更集。
4. 文档会话接纳实际基线，保存期间的新输入与草稿保留。
5. receipt 交给项目同步更新文件历史、清单、缓存与窗口。

### 字段变更计划

1. 在私有会话快照上按本地实体 ID、Mod ID 或登记的配置种类取得唯一目标，核对来源版本及授权路径。
2. `set_field` 以 JSON Pointer 指定非根字段，按组合生效值核对 `expected`，字段缺失单独使用 `expectedMissing: true`。战役分别使用 `/descriptor/...` 与 `/text/content`。
3. 同一文档的独立修改合并校验，原文草稿只更新所属节点。实体身份与 Mod 的 `replace` 列表由所属专用动作管理。
4. 稀疏覆盖无法表达变更时，同文件各项均声明 `allowReplace: true` 才能转为整体替代，预览按请求顺序标出整体替代与附加的 `mod_info.json`。同批 Mod 信息编辑与替代列表共用一份文档。
5. 全部候选通过后按物理路径各交付一次变更，提交协调方持有写入授权、最终版本复核与接纳。

### 撤销与重做

1. 主窗口历史命令提交活动 JSON 输入并复核当前身份。
2. 对应快照栈存在条目时更新草稿，空栈交给当前 Mod 的文件历史。
3. 输入拒绝或身份失效结束当前历史动作。

### 来源重建

1. 文档运行态核对原目标来源及必要索引，接纳缺失清单、现存内容和版本凭据。
2. 用户确认具体恢复路径和完整基线内容，正式目标交接准备所属物理范围。
3. command 在 FIFO 事务内复核计划，write 采用最后保存基线重建缺失文件及必要索引。
4. 文档先接纳已恢复版本并保留草稿，再暂存现存文件的外部差异。
5. 回执经项目同步完成后反馈；同步失败保留回执并由原保存句柄重试。

## 规范

- 势力页按势力 ID 展示本地势力争霸 JSON。配置和本地登记在同一变更集中保存、改名与回放，已有本地登记、已接入引用来源的登记及内置势力身份用于判定是否需要补行。
- 文档问题必须复用所属输入集合与共同字段规则，按有效内容汇总全部字段，保存确认检查独立提交快照；问题定位清除字段筛选，展开所属分组并聚焦当前文档的既有控件，草稿与历史沿原会话交接。
- 列表读取等待必须绑定所属加载任务并保留已有条目，失败在列表区域交付同一读取动作的重试；列表选择交接呈现实际等待目标并消费现有导航顺序与页面寿命。
- 删除确认必须按正式索引关联区分移除登记与删除文件，删除来源通过下拉选择并同步更新正文和单个确认按钮；来源重建说明采用最后保存内容并保留草稿与输入。
- 来源完整性必须按正式目标的本地索引关联判定；索引版本参与保存复核，目录来源只允许恢复其实际缺失的本地文件。
- 势力与皮肤的缺省或空字符串 ID 重建必须消费正式文件名身份规则，并完整保留局部内容。
- 支持缺省身份的组合文件必须按本次本地 ID 状态交付局部覆盖校验条件；本地无 ID 时允许顶层及嵌套必填字段缺省。
- 组合实体文档的状态标签必须区分待组合文件与具有本地身份的完整定义，并按本地身份表达状态。
- 本地 ID 有无变化必须消费实体写入的统一确认；确认与保存消费同次捕获内容。
- JSON 文件改名成功必须按实际目标重新接纳组合来源；保留文件名继续消费原路径的组合关系。
- 改名后的组合来源查询属于保存回执接纳。查询失败仅从接纳步骤恢复，必须保留写入后的继续编辑和撤销边界。
- 战役改名在同一事务中更新索引、目录及所含 Java 源码的包声明和可确认的本地类型引用。UTF-8 和可无损往返的 GBK 保留原编码、布局、字段访问、注释、字面量与其他包。包声明和明确的导入按本地声明迁移。正文中的限定名可能被同名变量、继承成员或匿名类遮蔽，或标识符中含无法辨认的特殊字符时，在写入前交付文件位置和原因。
- 战役提案的 `javaEdits` 按目录成员和位置列出实际改动，`startByte` 和 `endByte` 对应原始文件从零开始的左闭右开字节区间。
- Faction 与 Mission 索引消费 `CsvRow` 的 data 和 `isComment`；保存回执的 `indexRows` 保留两者，实体选择只允许消费非注释的正式 ID 行。
- 多条有效登记指向同一目录时，必须拒绝战役保存、删除和字段修改。新建和改名检查目标目录及已有登记，拒绝 Windows 保留名和尾点。唯一登记含首尾空白时，在桌面按原 ID 保存其他字段须保留登记原文。
- Faction 的本地改名必须由编辑会话先接纳目标与实际基线，再共同更新列表及选择，保存期间的新输入保持原控件与所属会话。
- JSON 保存成功反馈必须在写盘及同步完成后发出一次；待同步回执由文档生命周期持有并仅重试同步。
- JSON 文档按 session、Mod 根、种类及正式目标绑定身份。活动文档、未提交输入、草稿、撤销或重做历史、待接纳外部版本、缺失来源、关闭准备、来源读取、保存及身份交接中的文档保留完整运行态。
- 每个窗口为其余干净文档保留最近使用的 64 份。超出时按使用顺序释放最久未使用的文档作用域、输入、读取、保存登记及监听器。选择记忆独立保留至所属 session 释放。
- 已访问文档在活动及停用时均按当前设置立即裁剪最早的撤销记录并保留重做记录。JSON 本地保存必须保留文档快照历史；保存后撤销更新内存草稿并按实际写盘基线重算 dirty。
- Mission 与 Faction 的写入职责分别归任务目录 owner 与势力身份 owner；修改 ID 按所属格式执行完整改名。
- Mission 列表消费索引顺序并按索引记录展示名称，所选项完成所属详情读取后建立文档；Faction 消费 ID 排序。
- Mission 的本地改名必须由实际保存记录共同交接草稿基线、列表与选择；保存回调保留所属版本。
- Variant 改名涉及的主文件、父装配引用、版本校验与 receipt 必须共同进入同一根事务。
- 业务 JSON 的顶层键、嵌套字典键与数组对象键必须完整保留；运行时身份、版本与资源投影由实体记录承载。
- 保存 Mod 信息、势力、装配与皮肤必须校验已提供对象的所属字段结构；新增依赖与武器组交付有效初值并拒绝缺失的必填内容。
- 保存入口必须在点击时捕获所属输入与独立修改，所属队列将捕获修改应用到当前正式内容；请求期间的新编辑保留，base 更新为实际写盘内容，dirty 按该 base 与当前 draft 比较。
- 列表名称与 ID 必须消费已提交草稿并显示未保存状态；列表与文档按身份索引关联并复用未变化摘要，正式身份及排序消费所属领域规则。
- 列表筛选必须提交所属输入并复核页面身份，按 ID、显示名称或两者忽略大小写包含匹配，杂项配置按文件名匹配 ID；筛选保留当前文档，搜索状态按 session 隔离，同页返回保留，切换页面种类重置，session 释放清理。
- 创建与删除的列表刷新必须由动作 owner 执行一次；写入期间所属失效合并到动作接纳。
- 创建与改名必须在 FIFO 事务中复核源版本、关联索引及目标不存在凭据；源与下一目标分别表达。
- 初载与删除当前项后选择所属展示排序的首项；空列表采用空选择；删除其他项保留当前选择。
- 势力创建由正式构造器提供 logo、displayNameWithArticle、names、portraits 和 RGBA color，并使用游戏 UI 颜色字段。
- 势力加载身份优先消费规格字符串 id，缺省时消费实际文件名；目录文件与索引引用共同参与发现，读写及删除消费同一授权路径。
- 局部 JSON 草稿必须只持有实际本地内容，引用来源变化更新组合展示并保留本地草稿及活动输入。
- 势力索引修改必须保留表头、行位置与业务列，只允许更新所属 ID 和引用字段。
- 原版编辑权限必须消费持久化 `AppSettings.allowCoreEditing` 和完整设置镜像，缺省为关闭。
- 同 session 刷新必须共同接纳内容和版本凭据；dirty 草稿共同暂存外部内容与凭据，载入外部版本共同交接。
- 改名由所属文档接收。干净文档及后台文档接纳正式身份，活动文档有草稿时确认保留编辑并跟随。新文件交接以实际内容为准，保留本地修改、未提交输入与草稿历史。
- 外部删除当前 dirty 目标时必须保留编辑面并呈现删除提示；确认放弃后交接到所属首项。
- 已访问文档的全部或部分来源缺失时必须保留列表项、缺失标记与重新创建入口；明确删除合并来源、索引和放弃草稿的一次确认并释放缓存。
- 文档缓存身份包含 session、Mod 根、种类及实际正式目标；选择记忆按 session 与文档种类隔离。
- 杂项配置按登记顺序保持全部文件条目及 session 选择，缺文件在右侧创建；正式文档消费所属文件投影、schema、内容与版本。
- 来源恢复必须在当前会话与引用代次就绪后共同交付同一字节快照的内容、版本、来源组合及所属资源引用，索引关联复用本次解析结果。返回页面、来源失效及重建接纳直接消费恢复结果。相同本地版本只更新来源组合与资源，来源撤销同步清除；后台实体复用同类列表刷新，保留本地输入、草稿、历史及保存回执。
- 来源重建覆盖 Mod 信息、Variant、Skin、Faction 文件及必要索引、Mission descriptor、正文及必要索引行与已登记杂项配置文件。
- 来源重建必须重新授权原目标并核对准备与事务内版本，缺失来源采用最后保存基线、原路径和原身份。
- 普通保存遇到已读取来源缺失时必须确认实际缺失路径，并使用本次捕获内容完成重建及保存。
- 皮肤引擎槽修改必须按基础船体及继承皮肤的移除顺序校验整数索引，越界修改在写盘前拒绝。
- 结构化 JSON 保存必须使用设置快照选择原结构或展开布局，未修改值保留源写法，表达失败交付具体位置及原因。
- 表单双向绑定必须经统一 Draft Session setter 提交；保存动作返回已保存、无需保存或已取消；已保存结果携带正式回执；校验拒绝与保存取消时严禁提交成功基线或触发保存成功回调。
- 装配武器组新增必须由明确槽位选择触发；主动选择其它组已有槽位携带原武器调组，并在一次草稿历史中交付。
- 配置保存的传输内容消费 `IndexedConfigEntityRefresh`；编辑数据由所属投影共同接纳回执版本。
- 重命名必须同时更新索引行、实体文件与文件名，并保持 history 可回放。
- 字段删除、撤销重做与保存捕获必须保持本地内容和精确结构一致，组合展示按现行来源派生，来源值保持所属来源归属。
- 局部与完整实体保存必须对实际合并内容执行对应完整性校验；杂项配置的字段问题必须按实际来源与整体替代状态检查有效内容。
- 整体替代只读取提交时捕获的文档根意图。写入内容、格式对应关系与结构编辑共同保留作者的全部精确值，替代路径独立交付所属保存选项。
