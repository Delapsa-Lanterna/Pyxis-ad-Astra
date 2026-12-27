# 实体查询

## 定义

实体查询模块交付实体详情、列表、物理记录检索与比较、字段来源、引用关系、图片使用位置、实际编辑目标与身份意图。

## 参考

### 拥有

- `src-tauri/src/commands/entity_query.rs`：实体、目标及身份意图查询 command。
- `src-tauri/src/services/project/query/entities.rs`：按实际来源装配详情与列表。
- `src-tauri/src/services/project/query/entity_presentation.rs`：实体是否参与组合的判定及对外内容、目标和资源呈现装配。
- `src-tauri/src/services/project/query/entity_records.rs`：按业务身份遍历已授权的物理记录，交付编辑器字段投影与原文定位。
- `src-tauri/src/services/project/query/entity_targets.rs`：实际编辑目标、身份意图及正式版本范围。
- `src-tauri/src/services/project/query/external_records.rs`：外部实体类别、来源选择、过滤、排序、统计、分页、批量读取与字段比较。
- `src-tauri/src/services/project/query/external_records/numeric.rs`：复用字段数值解析，按整数精度或有限浮点值比较与汇总。
- `src-tauri/src/services/project/query/external_records/page.rs`：外部查询的版本游标、响应字节预算和完整 JSON 分块。
- `src-tauri/src/services/project/query/relations.rs`：字段来源、实体引用与影响、图片检查与使用位置的查询入口。
- `src-tauri/src/services/project/query/relations/`：来源层定位、结构化引用提取、依赖遍历与图片元数据及按需内容读取。
- `src-tauri/src/services/project/query/skin_engines.rs`：按有效船体和皮肤父链解析引擎槽，并检查候选对现有皮肤的影响。
- `src/services/entity-query.service.ts`：实体定位目录、实体字段投影、详情、列表、目标及身份意图的查询定义与失效选择。

### 消费

- `src-tauri/src/domain/csv_column_order.rs`：各业务表的正式列定义与字段来源。
- `src-tauri/src/domain/entity_definitions.rs`：八种实体的目录、后缀、ID 字段及规格、表格关联登记。
- `src-tauri/src/domain/entity_identity.rs`：跨编辑器实体 ID、路径与来源范围纯规则。
- `src-tauri/src/domain/json_composition.rs`：正式 JSON 来源的游戏合并规则。
- `src-tauri/src/domain/schema.rs`：实体与文件字段定义的对应关系。
- `src-tauri/src/io/mod.rs`：授权路径、同次字节与版本读取以及变更集能力。
- `src-tauri/src/models/entity_query.rs`：实体详情、列表请求及返回记录。
- `src-tauri/src/models/file_content.rs`：精确文档、原始格式、物理 CSV 行格及完整写入请求。
- `src-tauri/src/models/file_value.rs`：文本物理位置及 UTF-16 列。
- `src-tauri/src/parsers/field_schema.rs`：已解析嵌套引用的字段定义。
- `src-tauri/src/parsers/game/`：游戏 JSON/CSV 的正式读取入口、文档方法、数值及文本格式能力。
- `src-tauri/src/services/project/definitions/entity_definitions.rs`：实体来源、读取准备、刷新与摘要的登记规则。
- `src-tauri/src/services/project/model.rs`：会话、引用视图、可编辑 CSV 行身份及表格业务元数据。
- `src-tauri/src/services/project/query/json_layers.rs`：会话所属的正式有序 JSON 来源和版本。
- `src-tauri/src/services/project/resources/entity_references.rs`：详情、列表资源映射及实际资源来源。
- `src-tauri/src/services/project/resources/mod.rs`：授权图片引用构造与资源读取批次。
- `src-tauri/src/services/project/resources/resource_identity.rs`：实体呈现按正式来源接纳资源集合的引用身份。
- `src-tauri/src/services/project/resources/sprites.rs`：图片类型、授权来源选择与实际媒体读取。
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
- 外部查询消费正式会话的表格、规格与引用快照，业务表登记和对应规格分别投影。来源身份使用来源类别、Mod ID、授权根内的相对路径和适用的行键。
- 引用查询覆盖已保存的结构化记录、字段声明和专用的游戏引用规则。交付范围标明 Java、自由文本和派生资源等未分析的内容。
- 实体列表一次准备实际来源和关联记录，前端业务 mapper 交付所属可写快照。
- EntityListEntry 交付正式列表内容，查询按资源产品和批量目标共同装配 EntityData。
- 实体查询拥有参数、返回和失效规则，会话缓存拥有共享请求和就绪结果。
- 实际规格身份索引按当前 Mod、引用及原版优先级合并，存在性与业务登记行分别表达。物理候选覆盖已授权的全部来源，组合校验先按可参与组合的来源选择路径，再读取同路径的内容。
- 引擎槽检查沿组合后的皮肤父链回到基础船体，再依次移除槽位并核对变动索引。缺失父引用和循环引用交付字段问题。
- 实际编辑目标与身份意图通过实时查询交付，详情与列表消费各自缓存。
- 读取接纳归正式票据，资源引用按实体来源由所属资源能力构造。

## 链路

### 查询

1. 消费者捕获 session、实体种类与 ID。
2. 正式查询定义固定参数、返回、加载与失效规则。
3. 会话读取捕获参数快照并经 command 调用对应 Rust query。
4. 消费者按票据接纳只读记录或交接独立可写快照。

### 外部实体查询

1. 外部入口交付已授权会话和结构化参数，实体查询按请求类型校验类别、字段、来源选择和读取范围。
2. 会话提供有序来源，物理记录读取按业务身份排除注释和无效标识，按选定来源投影请求字段。
3. 检索按筛选结果统计、排序并截取当前页，批量读取按请求 ID 顺序交付记录与缺失清单，比较按请求字段顺序交付差异。

### 字段来源与关系

1. 查询从已授权会话读取表格、规格和当前可见的来源层。
2. 字段解释按整行选择或同路径 JSON 组合定位生效值。关系查询按字段声明提取物理位置，按作者可见的来源顺序解析目标。
3. 直接关系交付配套记录、引用和使用位置。影响查询按反向依赖的最短距离逐层展开。
4. 图片检查按实际来源读取已授权媒体并返回元数据，显式请求内容时复用同一份已核对来源的图片数据。图片引用查询按同一来源选择规则匹配声明的图片路径。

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
- 外部检索的有效来源必须按本地、有序引用、原版的优先级逐个 ID 选取，先确定来源再筛选，保留首个命中来源中的同 ID 业务行。全部来源模式按相同顺序保留各层已接纳的记录，指定来源只允许使用该会话已授权的内容。表格保留重复业务行，装配和皮肤沿用项目来源索引在各层首次接纳的同 ID 文件。
- 业务表的规格关联、定位目录和外部查询按原文匹配 ID，包括首尾空白。外部查询保留 CSV 原始字段值和 JSON 值类型。批量读取省略缺失字段，逻辑身份补入的 `id` 由 `inferredFields` 标明。比较以物理存在性和投影值分别判别，区分推断身份、字段缺失、显式空值与空字符串，每侧身份必须唯一。
- `eq` 和 `ne` 的字符串条件匹配原文，数字条件和大小比较共用正式字段数字语法。排序与统计保留整数精度，混合比较按浮点数实际值判断，含浮点数的求和使用双精度，超出 JSON 整数或有限浮点范围时报错。
- 直接引用与影响分析可以共用同一调用方持有的一份物理索引。查询逐次核对当前授权会话、来源版本、正式行身份、有序引用快照及原版目录的缓存代次，任一不同即重建。跨层同路径的引用每次从物理字段重新确定生效位置，分页仍按当次请求与来源版本绑定。
- 物理文件来源中的 `compositionScope` 区分引用 Mod 在当前项目之前或之后。两者均可查询，只有前置引用与原版参与本地同路径组合。 有引用时外部校验按 `sourceScope` 列出前置与后置来源，只有后置引用提供的规格由 `excludedSources` 定位。
- 战役校验按原文选择登记行，按去除首尾空白后的 ID 定位描述目录。目录占用按 Windows 路径比较键合并大小写、尾点及尾空格差异。目录非法或多行指向同一目录时，按物理行键报告问题并列明冲突行。
- 字段解释必须保留获选 CSV 行中的缺列与空字符串差异，同一来源重复命中时交付候选及歧义状态。JSON 数组中的生效下标必须映射到所属来源的物理下标。
- 直接引用必须保留同一 ID 在不同数组项、字典键和物理行的全部位置，分别标明缺失和重复目标。反向影响按物理记录去重，配套规格与登记行共用依赖层级，交付数量与深度边界。
- 船体与皮肤的 `descriptionId` 指向舰船说明，装配 `sModdedBuiltIns` 指向船体插件。直接引用按原文匹配 ID，专用逗号列表按各项去除首尾空白。多层同路径文件保留被覆盖的位置并标明 `active`，生效条目附 `effectivePath`，合并指令按正式组合规则识别。
- 图片检查仅消费授权根内的图片相对路径，通过正式资源批次取得内容。外部结果交付相对来源、媒体类型、字节数、指纹及从 PNG、JPEG 或 GIF 头部读取的画布尺寸。图片缺失与头部无效分别诊断，缺失图片保留已写入的引用位置。舰船与弹体的自定义引擎按内联样式声明逐槽返回图片字段。
- `asset_inspect` 默认仅返回元数据。`includeContent: true` 可取得头部有效且原始大小不超过 1 MiB 的图片的 `contentBase64`。超限时保留元数据，`resource.content_too_large` 诊断同时提供实际字节数与上限。
- 分页必须保持相同排序值的来源顺序，统计覆盖筛选命中的全部记录。游标按操作、参数、授权根、当前项目在引用中的位置、引用修订、内容版本和下一页位置核对。字段来源按命中的原版文件和实际参与组合的各层版本核对。跨进程读取同一有效版本时可继续翻页。续读的目标或指定来源消失、唯一身份产生歧义时返回 `entity.stale_cursor`，首次查询保留对应的身份诊断。文件读取和访问错误按原始原因交付。
- 实体检索、批量读取、字段比较、字段来源、引用、影响和图片引用按实际 JSON 序列化字节数限制单页至 256 KiB。用原请求附上 `cursor` 继续读取，`nextCursor` 为空时结束。影响查询的 `depthLimited` 独立于页数，越过深度边界时末页仍标记 `truncated`。
- 检索与引用按记录分页，双向引用先返回出向再返回入向。批量读取按物理记录、缺失 ID 的顺序交付，比较按请求字段顺序分页并以 `comparedFields` 标明本页字段。指定单个 ID 和字段即可独立读取大值。
- 单条记录、单个比较字段、字段来源或响应头超过预算时，按 `chunk.offsetBytes` 依次拼接 `chunk.text`，收到 `chunk.totalBytes` 个 UTF-8 字节后解析该页 JSON。分块期间游标额外绑定本页原文，每块沿用外层 `nextCursor` 交接下一块或下一页。
