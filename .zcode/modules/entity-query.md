# 实体查询

## 定义

实体查询模块交付实体详情、列表、实际编辑目标与身份意图。

## 参考

### 拥有

- `src-tauri/src/commands/entity_query.rs`：实体、目标及身份意图查询 command。
- `src-tauri/src/services/project/query/entities.rs`：按实际来源装配详情与列表。
- `src-tauri/src/services/project/query/entity_presentation.rs`：实体是否参与组合的判定及对外内容、目标和资源呈现装配。
- `src-tauri/src/services/project/query/entity_records.rs`：本地或原版的按列、字段和 ID 投影。
- `src-tauri/src/services/project/query/entity_targets.rs`：实际编辑目标、身份意图及正式版本范围。
- `src/services/entity-query.service.ts`：实体定位目录、实体字段投影、详情、列表、目标及身份意图的查询定义与失效选择。

### 消费

- `src-tauri/src/domain/entity_definitions.rs`：八种实体的目录、后缀、ID 字段及规格、表格关联登记。
- `src-tauri/src/domain/entity_identity.rs`：跨编辑器实体 ID、路径与来源范围纯规则。
- `src-tauri/src/domain/json_composition.rs`：正式 JSON 来源的游戏合并规则。
- `src-tauri/src/io/mod.rs`：授权路径、同次字节与版本读取以及变更集能力。
- `src-tauri/src/models/entity_query.rs`：实体详情、列表请求及返回记录。
- `src-tauri/src/models/file_content.rs`：精确文档、原始格式、物理 CSV 行格及完整写入请求。
- `src-tauri/src/models/file_value.rs`：文本物理位置及 UTF-16 列。
- `src-tauri/src/parsers/game/`：游戏 JSON/CSV 的正式读取入口、文档方法、数值及文本格式能力。
- `src-tauri/src/services/project/definitions/entity_definitions.rs`：实体来源、读取准备、刷新与摘要的登记规则。
- `src-tauri/src/services/project/model.rs`：会话、引用视图、可编辑 CSV 行身份及表格业务元数据。
- `src-tauri/src/services/project/query/json_layers.rs`：会话所属的正式有序 JSON 来源和版本。
- `src-tauri/src/services/project/resources/entity_references.rs`：详情、列表资源映射及实际资源来源。
- `src-tauri/src/services/project/resources/resource_identity.rs`：实体呈现按正式来源接纳资源集合的引用身份。
- `src-tauri/src/services/project/session/`：会话授权、就绪访问、CSV 正式内容、引用及来源版本管理。
- `src-tauri/src/services/project/sources/`：各类原版规格与已授权来源文档。
- `src-tauri/src/services/project/versions.rs`：会话已接纳来源的路径凭据投影。
- `src/domain/project/query-scopes.ts`：标准实体失效 scope 匹配。
- `src/services/query-cache.service.ts`：会话缓存、实时请求与失效通知。
- `src/shared/types/entity-query.types.ts`：与 Rust 对应的实体请求与返回协议。
- `src/shared/types/project-identity.types.ts`：实体、目标、版本及身份意图协议。

### 装配

- `src-tauri/src/services/mod.rs`：直接从所属实现交付正式业务函数入口。

## 边界

- 后端按登记的实体种类和实际来源交付只读内容、目标与版本。
- 实体定位目录按会话交付本地业务表行、皮肤、装配、势力、战役和弹体的名称与身份；表行包含所属表和正式行键，按表格和实体变化失效。
- 实体字段投影按需读取单个已就绪项目的本地或原版物理记录，仅交付身份、名称及选定字段，保留同 ID 的多条业务行和嵌套值。表行使用本地正式行键或原版来源序号，规格、装配、皮肤和势力使用文件身份及相对路径。此读取独立于编辑目标登记、图片解析和快速定位目录。
- 显式请求本地行键和投影列的原文位置时，使用已接纳的物理记录与该行实际存在的最后一个同名格，交付原文字面量及文本行列。缺失格和未打开的原版来源只提供字段投影。
- 实体列表一次准备实际来源和关联记录，前端业务 mapper 交付所属可写快照。
- EntityListEntry 交付正式列表内容，查询按资源产品和批量目标共同装配 EntityData。
- 实体查询拥有参数、返回和失效规则，会话缓存拥有共享请求和就绪结果。
- 实际规格身份索引按当前 Mod、引用及原版优先级合并，候选筛选与 CSV 规格校验共用该索引，存在性与业务登记行分别表达。
- 实际编辑目标与身份意图通过实时查询交付，详情与列表消费各自缓存。
- 读取接纳归正式票据，资源引用按实体来源由所属资源能力构造。

## 链路

### 查询

1. 消费者捕获 session、实体种类与 ID。
2. 正式查询定义固定参数、返回、加载与失效规则。
3. 会话读取捕获参数快照并经 command 调用对应 Rust query。
4. 消费者按票据接纳只读记录或交接独立可写快照。

### 失效

1. 项目同步交付标准失效 scope。
2. 实体种类及 ID 匹配结束所属详情、列表或目标读取。
3. 身份意图共同核对源与目标 ID，消费者按所属通道重读。

## 规范

- 合并预览必须按原版、前序可引用 Mod、本地内容的顺序计算；实体列表只允许展示本地文件。
- 查询必须分别交付本地内容与已保存的引用来源；本地缺省 ID 从文件名推断，游戏身份从合并结果读取。
- 同路径合并必须消费游戏的数组追加、首项清空标记、颜色与音乐数组、类型冲突、replace 声明及设置字段排除规则；补充层标量保留写入类型。
- 是否参与同路径组合由 `entity_composition` 统一判定：本 Mod 来源且经游戏 `readJSON` 加载的实体文件参与组合，装配包含在内；`loadJSON` 读取的 `mod_info.json` 与战役 `descriptor.json` 不参与。
- 实体列表必须在一次查询内装配来源和关联记录，严禁逐实体重读索引或目标。武器与技能按有效注册行顺序保留重复记录，再补充独立规格；详情借用注册行，仅复制命中的内容。列表按批复用组合来源根，同一实体只装配一次资源，成功后统一登记可恢复的编辑目标。
- 同类实体的批量详情、关联规格准备、提交前核对、提交或回放后的身份版本查询，各自按会话内的同一次读取共用一份目标索引；写入前后的索引各自建立。详情复用单实体的内容、来源组合与资源装配。整表校验按批捕获正式会话，在会话锁外装配规格，返回前重新核对就绪状态、来源版本及引用代次。
- 实体失效必须核对种类及 ID，空 ID scope 作用于所属种类。
- 实体请求与返回必须在两端对应，实际目标、身份意图与版本由所属后端正式查询或准备入口交付；前端严禁通过扫描或拼接路径构造实体目标。
- 来源内容与版本必须共同接纳，任务正文读取共同更新所属目录凭据。
