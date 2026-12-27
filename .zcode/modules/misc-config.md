# 杂项配置

## 定义

杂项配置模块提供已登记配置文件的目录、独立读取、创建、保存和删除能力。

## 参考

### 拥有

- `src-tauri/src/commands/misc_config.rs`：会话范围校验、根事务及正式提交。
- `src-tauri/src/domain/misc_config.rs`：文件种类、固定路径、内容校验与完整音效的索引检查。
- `src-tauri/src/services/misc_config.rs`：完整目录、逐文件读取、外部配置检查、JSON 渲染与文件变更集。
- `src/domain/misc-config.ts`：文件种类、顺序、用途、路径、schema 与初始内容。
- `src/services/misc-config.service.ts`：读取票据、路径失效和写入协议包装。

### 消费

- `schemas/custom-entities.schema.json`：自定义星图实体字段和动态属性的共同校验依据。
- `schemas/default-ship-roles.schema.json`：默认舰船角色组及装配权重的共同校验依据。
- `schemas/engine-styles.schema.json`：引擎样式字段、初值及前后端共同校验依据。
- `schemas/game-settings.schema.json`：设计类型颜色及游戏设置各分组的字段定义。
- `schemas/hull-styles.schema.json`：船体样式字段、初值及前后端共同校验依据。
- `schemas/mod-info.schema.json`：外部配置检查中的 Mod 描述文件定义和校验规则。
- `schemas/planets.schema.json`：星球规格字段和动态属性的共同校验依据。
- `schemas/sounds.schema.json`：音效、声音组与音乐格式及字段定义。
- `schemas/strings.schema.json`：文本分组及文本内容的校验依据。
- `src-tauri/src/domain/json_composition.rs`：游戏同路径 JSON 合并规则。
- `src-tauri/src/domain/save_edits.rs`：当前正式内容的字段修改应用。
- `src-tauri/src/domain/schema.rs`：字段结构、条件必填及分支约束校验。
- `src-tauri/src/io/`：路径授权、版本、JSON 原文保留与文件变更集。
- `src-tauri/src/models/document_identity.rs`：配置文件类别与文档来源身份。
- `src-tauri/src/models/file_content.rs`：精确文档、原始格式、物理 CSV 行格及完整写入请求。
- `src-tauri/src/models/file_value.rs`：64 位整数、浮点与 UTF-16 文字的精确值。
- `src-tauri/src/models/json_composition.rs`：有序 JSON 来源层和整体替代声明。
- `src-tauri/src/models/misc_config.rs`：配置查询记录、保存与删除协议。
- `src-tauri/src/models/project_identity.rs`：来源引用的会话身份及所属相对路径。
- `src-tauri/src/models/project_session.rs`：已授权根和本地 Mod 描述文件。
- `src-tauri/src/parsers/field_schema.rs`：内嵌字段资产读取。
- `src-tauri/src/parsers/game/`：游戏 JSON/CSV 的正式读取入口、文档方法、数值及文本格式能力。
- `src-tauri/src/services/project/query/external_records/page.rs`：配置检查结果的字节分段与会话来源绑定。
- `src-tauri/src/services/project/query/json_layers.rs`：会话所属的正式有序 JSON 来源组合与版本。
- `src-tauri/src/services/project/session.rs`：会话打开、关闭、内容更新与内部登记及就绪访问能力交付。
- `src-tauri/src/services/project/sources/core.rs`：按根共享 Core 产品、只读 CSV、单飞读取及缓存释放。
- `src-tauri/src/services/project/write/entity_write/replace_paths.rs`：同次保存对 Mod 整体取代列表的局部写入。
- `src-tauri/src/services/project_session.rs`：游戏根与 Mod 根授权、来源输入准备及会话范围核对。
- `src-tauri/src/services/write_transactions.rs`：根事务、版本校验、历史及提交同步。
- `src/services/query-cache.service.ts`：所属会话的实时读取与失效。
- `src/shared/types/misc-config.types.ts`：前后端对应的类型化文件协议。

### 装配

- `src/app/composables/json-editor/json-document-capabilities.ts`：文件表单、创建和保存能力装配。
- `src/domain/workspace/mod-navigation.ts`：描述文本下方的杂项配置入口。

## 边界

- JSON 文档会话拥有文件草稿、活动输入、撤销重做与保存登记。
- 后端提供全部登记文件的存在状态、所属错误与所选文件的内容和版本。
- 字段模式拥有各文件的独立内容定义、展示排列和集合编辑。
- 文件登记拥有可编辑种类、路径、schema、初始内容及所属校验规则；JSON 文档模块维护固定 file 源的包装。
- 杂项配置服务拥有目录、逐文件读取与变更集。
- 根事务拥有写入授权、文件历史、投影和回执。

## 链路

### 读取与编辑

1. 导航激活所属 session 与 Mod 的杂项配置页面。
2. `query_misc_config_files` 交付全部登记项、存在状态与所属检查错误，中栏按登记顺序显示并恢复选择。
3. 所选已有文件通过 `query_misc_config_file` 独立读取路径、JSON 值与版本；缺文件在右侧提供创建，错误在右侧提供重试与文件修复。
4. JSON 文档会话直接接纳本次内容与版本，消费所属文件投影与 schema，字段动作更新草稿，保存提交所属输入并捕获文档快照。

### 外部配置检查

1. `config_inspect` 无参数时列出 Mod 描述文件和全部登记的 JSON 配置，提供本地存在状态、相对路径、写入目标及字段读取示例。
2. 指定 `kind` 后返回字段定义、本地值、生效值、来源层与整份生效内容的校验结果。Mod 描述文件仅取本地内容，配置按游戏规则合并原版、前置引用和本地文件。本地缺失时仍可检查继承内容，全部缺失时校验状态为空。
3. 可选 `pointer` 使用与字段计划共用的非根 JSON Pointer。查询区分字段缺失与显式空值，生效字段标出获选来源与物理路径，组合数组的下标跟随所属文件。读取保留可定位的字段问题，来源仅交付相对路径和 Mod ID。
4. 超过单页字节预算的结果按 [实体查询](entity-query.md) 的分段规则交付。继续读取时保留原参数，来源或内容变化后重新查询。

### 写入与回放

1. 新建准备缺失文件版本；保存和删除消费已读文件版本。
2. command 开始所属根事务，校验版本及文件种类对应的路径。
3. 服务渲染内容或删除文件，经变更集与正式提交登记文件历史。
4. 文档接纳实际保存基线，提交同步按实际路径刷新查询与列表。
5. 文件历史回放重新授权路径、核对版本并沿同一失效入口刷新。

## 规范

- 公开请求必须按文件种类选择后端登记路径，严禁接收任意文件路径。
- 创建必须取得目标不存在的版本凭据，初始内容消费所属文件定义；创建和主动删除保留文件条目及选择。
- 已访问来源删除时必须保留草稿，并消费 JSON 来源缺失提示与重建动作。
- 当前登记按 `strings`、`engineStyles`、`hullStyles`、`sounds`、`settings`、`customEntities`、`planets`、`defaultShipRoles` 排序，路径与表单消费所属定义。出生点表 corvus_spawnpoints.csv 排在 JSON 文件之后，表格操作使用 CSV 文档会话。
- 文件身份由独立目标表达，JSON 内容保留文件自身字段。
- 杂项配置表单直接展示当前 Mod 文件及草稿，文档状态由所属保存状态与来源完整性表达。
- 新增文件种类分别登记用途、文件名、路径、表单、初始内容与内容校验，模块请求保持文件种类身份。
- 样式与声音的读取、来源恢复及保存必须按游戏同路径合并结果校验已提供内容，实际交付和写盘保留所属文件的局部形态。
- 样式新增必须采用已登记的完整初值并检查保留名称；读取和保存保留合法局部覆盖及未知字段。
- 缺失文件只允许通过创建动作建立正式文档与版本。
- 船体样式的声音组引用与声音组的船体样式规则消费字段来源目录，设计类型颜色名称交付所属引用字段。
- 表单与后端内容校验必须共同消费所属资产的 `root` 定义；表单复用字段模式的固定属性、可命名条目、列表、额外字段与编辑模式规则。
- 配置一级对象分别展示为可折叠分组，设置的 `designTypeColors`、`graphics` 与 `plugins` 作为保留分组，其余值服从所属 schema 的 allowExtraFields 声明；Smart 模式只允许显式开放的扩展区展示且空内容保留入口，已登记字段使用所属控件。
- 音乐单文件与文件列表必须按互斥字段提交。常规保存、创建计划和字段计划共用配置完整性判断和声音选择索引检查。声明替换或存在合并来源时，按完整内容和合并后音频列表的实际长度校验。
- 音效数组、声音组对象及音乐目录按实际结构编辑，音频文件名消费所属 Mod 根或音乐来源的路径含义。
- 声音完整内容必须包含至少一个顶层条目，音乐目录及音乐文件列表必须满足所属非空约束，音效文件键允许显式空字符串。
- 游戏来源或整体替代确定完整内容时，保存必须检查合并后的必读结构、条目数量及音频索引，局部读取保持必填缺省语义。
