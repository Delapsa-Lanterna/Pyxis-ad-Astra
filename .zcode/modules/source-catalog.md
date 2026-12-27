# 来源候选目录

## 定义

来源候选目录模块按项目来源交付字段引用、实体、配置、图片及标签模板的候选目录。

## 参考

### 拥有

- `src-tauri/src/commands/source_catalog.rs`：字段候选与图片目录查询 command。
- `src-tauri/src/services/project/query/source_catalog.rs`：候选查询的所属职责模块登记。
- `src-tauri/src/services/project/query/source_catalog/`：值候选、图片目录、来源分组与标签元数据查询。
- `src/services/source-catalog.service.ts`：正式查询参数、缓存身份、实时图片读取和所属失效。

### 消费

- `schemas/value-catalogs/`：消费 schema 所引用的取值名称、说明及数字模板。
- `src-tauri/src/domain/entity_definitions.rs`：实体与表格的对应关系及游戏身份跳过规则。
- `src-tauri/src/domain/schema_sources.rs`：配置字段来源的相对路径及对象分组声明。
- `src-tauri/src/domain/value_catalogs.rs`：消费按字段可用值及顺序装配的 CSV 取值目录。
- `src-tauri/src/models/source_catalog.rs`：候选请求、选项、来源分组及模板的公共协议。
- `src-tauri/src/services/project/definitions/entity_definitions.rs`：实体来源和列表定义。
- `src-tauri/src/services/project/model.rs`：会话内容、EntityListEntry、表格定义及引用视图。
- `src-tauri/src/services/project/query/entities.rs`：当前 Mod、引用与原版的实际规格身份索引。
- `src-tauri/src/services/project/resources/`：候选名称、船体引用与授权图片投影。
- `src-tauri/src/services/project/session/`：会话就绪、正式行、引用快照与稳定身份。
- `src-tauri/src/services/project/sources/`：对应来源的内容、版本、Core 文档及配置读取。
- `src/domain/schema/schema-source-definitions.ts`：候选读取的字段来源名称、配置路径及 CSV 来源语法。
- `src/services/query-cache.service.ts`：候选读取的会话缓存、实时请求与读取就绪门控。
- `src/shared/lib/paths.ts`：图片候选目录与来源变化的规范路径范围匹配。
- `src/shared/types/source-catalog.types.ts`：候选请求、选项、来源分组和模板协议。

### 装配

- `src-tauri/src/commands/mod.rs`：正式 command 登记及导出。
- `src-tauri/src/services/mod.rs`：直接从实际查询实现导出正式能力。
- `src-tauri/src/services/project/query/mod.rs`：只读业务实现登记。

## 边界

- 字段定义与列序由定义能力维护，控件由字段编辑维护，目录读取交付当前项目实际可用候选。
- 候选查询拥有范围、来源优先级、去重、分组、标签与资源投影。
- 会话拥有授权根、正式内容及引用顺序，候选查询消费捕获的就绪状态。
- 通用查询框架拥有共享任务与缓存，业务查询定义拥有身份和失效条件。
- 取值目录按字段 schema 的引用、固定值或推荐值及模板顺序交付标签，动态蓝图标签来自实际项目内容。
- 候选查询与表格校验共同消费字段来源声明中的名称、配置路径和查询范围匹配，目录按会话与实际资源变化判定失效。
- 图片目录读取捕获所属根并执行路径授权，只交付实际路径元数据。

## 链路

### 候选读取

1. 消费者捕获 session 与 source 或明确目录范围。
2. 类型化服务选择候选缓存或实时图片请求，经原 command 交付后端。
3. 后端捕获引用、取得就绪会话并读取实际表格、实体、配置或图片来源。
4. 目录按本地、标签顺序中的可引用 Mod、原版分组并去重，装配名称、资源与标签模板。
5. 消费者按所属票据接纳结果，项目资源变化经目录判定失效，字段刷新与缓存共同结束所属等待并重读。

## 规范

- 目录必须按本地、有序引用 Mod、原版的优先级去重；来源身份、完整候选值及实际顺序保留。
- CSV 来源消费正式非注释记录及所属业务身份规则。ID 按原文保留非空值，关联独立规格的 ID 候选与引用检查共用实际规格身份索引，非 ID 多值按原分隔规则交付。
- 装配候选按装配文件分组，名称与缩略图在组内共享船体解析，沿同一来源顺序读取船体与涂装。装配归属与图片实际来源分别保留，原版组按原版船体解析。
- 授权图片必须通过正式资源能力投影，图片目录查询只允许返回路径元数据。
- 取值名称和数字模板必须消费字段引用的作用域目录，候选中的目录值及数字模板必须按所属 schema 声明排序，动态标签消费实际来源内容。
- 候选失效必须共同消费正式 query scope 与配置资源范围，缓存和字段刷新调用同一判定，实时读取沿所属框架结束等待。
- Bundled schema 的 `config:` 来源必须属于正式配置目录登记，声音、设计类型、船体样式与引擎样式按当前 Mod 优先和原版补全交付候选。
- 原版 tags、hints 与 UI 标签按 Starsector 版本及完整表列 source 查询；数字规则通过独立模板选项交付默认输入值与有效上限，选择填入标签自定义输入，并经所属 FieldInputs 提交；具体数字说明来自匹配的来源规则。
- 图片候选按声明目录及子目录查询当前 Mod、有序引用与原版，同路径采用首次命中，任务图片按当前任务目录交付相对路径。逐层补全只读取直接子项，子目录以斜线结尾，图片路径元数据附带实际来源的授权引用，图片内容由媒体服务交付。
- 图片候选失效必须消费实际目录、任务范围、父目录及会话身份，字段重读与在途失效复用同一判定。
