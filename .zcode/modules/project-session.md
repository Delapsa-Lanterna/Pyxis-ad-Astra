# 项目会话与正式内容

## 定义

项目会话与正式内容模块管理已打开 Mod 的生命周期、清单与正式内容的原子接纳。

## 参考

### 拥有

- `src-tauri/src/domain/entity_definitions.rs`：八种实体的目录、后缀、ID 字段及规格、表格关联登记。
- `src-tauri/src/domain/entity_identity.rs`：跨编辑器实体 ID、路径与来源范围纯规则。
- `src-tauri/src/services/project/definitions/`：实体来源定义、弹体读取与派生摘要。
- `src-tauri/src/services/project/invalidation.rs`：提交路径到会话正式内容、实体与资源失效的更新。
- `src-tauri/src/services/project/mod.rs`：会话生命周期、授权、内容更新、缓存配置与性能入口。
- `src-tauri/src/services/project/model.rs`：会话、引用视图、可编辑 CSV 行身份及表格业务元数据。
- `src-tauri/src/services/project/query/json_layers.rs`：同路径有序来源、匹配版本及正式来源组合读取。
- `src-tauri/src/services/project/query/mod.rs`：只读业务实现的服务层可见模块登记。
- `src-tauri/src/services/project/root.rs`：任务索引统计行为验证。
- `src-tauri/src/services/project/session.rs`：会话打开、关闭、内容更新与内部登记及就绪访问能力交付。
- `src-tauri/src/services/project/session/`：会话授权、就绪访问、CSV 正式内容、引用及来源版本管理。
- `src-tauri/src/services/project/test_support.rs`：项目测试工作区的会话、历史及 Core 缓存释放与异常退出验证。
- `src-tauri/src/services/project/versions.rs`：正式来源路径、已接纳版本投影、跨进程来源复核和摘要范围。
- `src-tauri/src/services/project/write/mod.rs`：写入业务实现登记及内部暂存入口。
- `src-tauri/src/services/project_session.rs`：游戏根与 Mod 根授权、来源输入准备及会话范围核对。
- `src/domain/project/entity-versions.ts`：保存目标版本捕获与关联表凭据交接。
- `src/domain/project/query-scopes.ts`：标准实体失效 scope 的种类、ID 与通配匹配。
- `src/services/project-readiness.service.ts`：窗口内按 session 维护正式内容读取门控。
- `src/services/project-session.service.ts`：session 打开协议。
- `src/stores/project.store.ts`：按 Mod 根管理全部 manifest、session 查询、表格写入目标与正式清单。

### 消费

- `schemas/settings-exclusions.json`：游戏设置的补充来源须跳过的字段名。
- `src-tauri/src/app_data_dir.rs`：持久化来源索引所属的工具私有目录解析。
- `src-tauri/src/domain/csv_column_order.rs`：从唯一 CSV schema 提取标准列并维护补列顺序。
- `src-tauri/src/domain/json_composition.rs`：正式来源组合消费的游戏 JSON 纯规则。
- `src-tauri/src/io/mod.rs`：底层文件、路径及 changeset 能力导出。
- `src-tauri/src/io/project_bridge.rs`：向授权项目的桌面进程发送一次经过约束的本地请求。
- `src-tauri/src/io/project_ownership.rs`：跨进程物理目录占用和进程内共享凭据。
- `src-tauri/src/io/write_recovery.rs`：核对请求在描述文件缺失时按授权物理目录查找本机记录。
- `src-tauri/src/models/collections.rs`：内容更新和失效范围的稳定去重追加。
- `src-tauri/src/models/file_content.rs`：精确文档、原始格式、物理 CSV 行格及完整写入请求。
- `src-tauri/src/models/file_value.rs`：64 位整数、浮点与 UTF-16 文字的精确值。
- `src-tauri/src/models/mod.rs`：正式模型登记及聚合导出。
- `src-tauri/src/models/project_identity.rs`：会话、实体、表、资源、目标及版本身份与 session 范围实现宏。
- `src-tauri/src/models/project_session.rs`：会话请求、清单、摘要与正式失效结果。
- `src-tauri/src/models/serde_fields.rs`：会话输入字段的空值转换与非空字符串归一化。
- `src-tauri/src/models/window.rs`：战役目录占用比较使用的 Windows 路径键。
- `src-tauri/src/parsers/alex_csv.rs`：game 公开入口所导出的 CSV 内容读取与简单写出实现。
- `src-tauri/src/parsers/game/`：游戏 JSON/CSV 的正式读取入口、文档方法、数值及文本格式能力。
- `src-tauri/src/parsers/tool_json.rs`：内嵌排除清单的标准 JSON 读取。
- `src-tauri/src/services/app_settings.rs`：正式快照、revision、串行写盘、目录回调结果接纳及装配传入的运行参数提交动作。
- `src-tauri/src/services/project/performance.rs`：ProjectSession 阶段计时。
- `src-tauri/src/services/project/sources/`：成套来源内容、版本与解析成果读取。
- `src/domain/project/entity-definitions.ts`：共享实体内容 ID 字段、可用 ID 规则与目标身份投影。
- `src/shared/types/project-identity.types.ts`：会话、实体、表、资源与文件版本身份的基础协议。
- `src/shared/types/project-session.types.ts`：会话请求、清单、摘要与正式失效结果。
- `src/shared/types/write-commit.types.ts`：公共保存回执、提交同步、行键映射与正式内容交付。

### 装配

- `src-tauri/src/services/mod.rs`：直接从所属实现交付正式业务函数入口。
- `src-tauri/src/services/project_sync.rs`：首次来源读取前的监听订阅及基线登记后的激活。
- `src/orchestrators/project-sync.orchestrator.ts`：窗口内投影接纳、缓存失效、提交恢复及通知装配。

### 关联

- `src-tauri/src/services/project/query/entities.rs`：实际实体详情与列表查询。
- `src-tauri/src/services/project/query/entity_targets.rs`：实体查询交付实际编辑目标、身份意图与版本范围。
- `src/services/entity-query.service.ts`：实体查询能力交接。
- `src/shared/lib/paths.ts`：文件系统、资源及游戏目录的路径纯规则。

## 边界

- session 注册表持有授权根与会话 handle，各会话状态分别加锁。
- 关闭移除登记，已取得 handle 的在途操作自然完成，后续操作以未知 session 拒绝。
- 前端 project store 持有全部 manifest 和正式清单，工作区按根查询，项目同步顺序交付完整正式内容。
- 势力及蓝图包提供 tags 元数据，来源变化参与全部相关表的失效。
- 后端 query 消费会话索引并返回只读结果，write 发布 changeset 和结构化内容更新。
- 正式会话内容不消费资源投影；资源与实体呈现消费正式内容及来源。
- 正式 CSV 定义、内容、稳定行身份、来源版本、缺失来源保留及实体计数归会话表格能力。表格草稿捕获登记键和路径，按实际输出预建行与来源，变更集成功后共同接纳。
- 实体列表以 EntityListEntry 交付种类、身份和内容，资源映射由所属消费者调用资源能力。
- 正式 JSON 来源按当前会话的原版、前序引用和本地内容组合，内容及来源版本由同一来源结果交付。
- 表格写入缓冲持有候选行和最终文本，实际变更集应用成功后由会话能力接纳正式状态。
- 媒体和查询等待按 session 释放，正式内容恢复归事务与提交同步入口。
- 持久化来源成果由来源读取交付，query 消费所属会话正式内容。
- 来源目录、实体记录和草稿资源由后端定义装配，配置变化交付实际资源范围，候选读取能力拥有配置候选的失效解释。
- 引用来源层消费工作区发布的标签顺序，为同路径文件组合交付当前会话之前的可引用来源，JSON 查询消费该序列。
- 根事务拥有写入租约，session 与缓存按固定锁序协作。
- Mod 来源的手动与自动刷新共用根级来源比较及正式接纳；目录批次与完整重扫核对现存文件及已登记缺失路径，按指纹差异确定刷新范围。
- 同批 Mod 来源刷新消费物理根批次的暂存字节、缺失版本与目录发现规则，重叠路径按父目录合并；条目通知交给资源与文件树消费者，全部内容候选完成后统一接纳。

## 链路

### 打开 ProjectSession

1. 工作区打开编排请求打开目标 Mod。
2. 后端计算 canonical root 并校验 Mod 结构。
3. 读取来源记录及匹配版本，构造完整索引、统计与诊断，采集业务文件及任务目录凭据并持久化来源成果。
4. 建立 session 与 manifest 并返回前端。
5. 前端 project store 注册 manifest 并水合活动运行态。

### 按需 query

1. 组件请求触发 ViewModel 调用所属实体、CSV、source、Hull 或资源能力。
2. 所属能力经 `command.runtime` 调用后端 session query。
3. 后端从懒加载缓存取数并返回实体与资源引用。
4. 前端写入按 session 隔离的查询缓存并驱动渲染。

### 写后失效

1. FIFO 事务写盘并登记文件历史与实际文件凭据。
2. 事务按路径归属定位已登记会话并构造受影响正式内容。
3. 保存工作在正式内容准备完成后返回完整结果并发布更新。
4. 前端按有序交付接纳历史及 manifest，先失效资源缓存再失效查询缓存。
5. 统一结果携带来源窗口、完整内容与保存或回放原因。

### 提交恢复

1. 已写盘保存工作持有尚未完成的正式内容登记。
2. 手动重试继续所属会话登记，已完成会话释放其执行位置。
3. 完整正式内容随保存结果发布并结束项目保存工作。
4. 消费者独立处理必要读取、错误和自身释放。

### 关闭 session

1. 项目同步请求注册表原子注销，注册表交付最后同根注销的已登记根。
2. 项目同步释放所属历史，再调用会话内容清理释放媒体并更新引用状态。
3. 在途操作自然完成；后续进入的未知 session 请求被拒绝。
4. 前端按生命周期清理用例移除对应缓存与状态。

## 规范

- 桌面打开须在读取前取得物理项目根的跨进程占用，同进程同根会话共享到最后释放。桌面协作按首次授权的物理根选择管道，接收方以登记的占用身份复核。发现目录被替换后，旧协作会话持续过期，须重新启动。
- 外部调用的目录授权须绑定实际项目根。仅中断核对可凭该根的本机记录在缺少描述文件时继续，常规项目会话仍执行原有校验。
- 外部读取会话显式授权项目和游戏根，独立读取不占用桌面写入权。项目、引用、游戏和 Core 目录分别核对物理身份。目录被其他目录、链接或普通文件替代后，会话持续过期直至重新打开。桌面允许仅依赖 Mod 的编辑在游戏或 Core 离线时继续。
- 保存接纳必须只刷新实际受影响表格的数量，规格数量消费受影响实体结果；同根会话共享本次字节及解析成果并分别保留稳定 CSV 行身份。
- 同根最后一次注销须按有效物理根捕获最新会话来源快照，登记锁外写入工具缓存。已过期来源跳过快照写入，Core 共享缓存按物理目录区分。缓存错误交付正式诊断，项目文件与历史维持实际提交状态。
- 会话注册表必须在同一锁内移除登记并核对同根剩余 session，历史释放由项目同步消费注销结果。外部写入保护覆盖已登记的上级项目编辑会话，登记新会话时核对各级父子项目的写入占用。文件及目录变更触及已登记的子项目时须拒绝发布，即使其描述文件已被移除。
- 表格路径、身份列、摘要来源与 Core 要求消费唯一正式表定义，正式表状态由项目会话维护。
- 实体定义分别登记默认目录与来源目录；默认目录用于新建目标，全部来源目录共同参与首次装载、刷新、版本捕获与实体失效。
- 引用来源必须来自已打开会话，来源快照在锁定接收方前取得，只读视图按引用范围版本共享，严禁交叉持有多个会话的可变锁。
- 引用视图排除接收会话自身。同一来源连续发布内容时，快照的 `retainedScope` 交付该会话保持的输入版本，其余会话使用本次发布版本。来源集合或标签顺序变化时全部会话采用新版本。
- 会话存活与内容就绪必须归会话登记维护，引用来源交付独立快照，会话读取先捕获引用快照再锁定接收方并交付就绪内容。
- 会话建立消费统一原版根解析结果；`manifest.starsectorRoot` 与 `coreAvailable` 表达该会话实际采用的原版来源及可用性。
- CSV 写后 refresh 按实际文本匹配变更前后文档，当前缓存与 changeset after 文本一致时沿用已接纳的记录、行身份和键分配序列。各会话按需为变更版本构造一次业务行，重新读取的外部版本按正式加载入口建立行身份。
- CSV 保存草稿与起始会话共享只读行字段，字段修改按行分离。表头、注释状态和共享字段保持原样时按原始行位置取物理记录。接纳以重新读取的实际表头与记录为准，表头及对应物理记录相同的行复用原业务字段，其余按正式读取规则投影。
- CSV 查询显式投影 `isComment` 与 `sourceRowIndex`；搜索消费 CsvSearchField，ID 归表注册的 entity_id_field，名称与标签分别归 name 与 tags。
- Core 弹体保留 Core 实际来源，同时声明当前 Mod 的覆盖创建目标；失效重建消费相同来源组合。
- ID 归属的实体视图、关联目标、来源目录、表计数、行预览与失效快照必须消费解析器 `isComment`；实体登记枚举非注释且实体 ID 非空的行，技能 ID 与任务名以 # 开头时按所属游戏加载规则跳过；物理记录及原文保留。
- Variant 与 Skin 的业务输出是文件内容；加载身份、文件目标、版本与资源分别归正式记录。
- detail、list 与编辑目标查询消费同一目标定义；规格目标承载实际来源、所属根、写入目标、加载身份及关联行。
- session 注册表只允许短暂访问句柄，锁序必须为根事务租约、session 状态与缓存；query 严禁写盘，write 更新现有会话正式内容。
- 会话 CSV 保存稳定行键、业务 data 与 `isComment`，Core 来源交付只读解析行。读取、计数、变更通知和写入按该行实际存在的最后一个同名格确定重复列的生效值，短行保留缺失格，后续字段扩展行宽时保留生效值和已有同名格的原文。表头变更按实际覆盖到变更列的有效实体通知。
- 会话根入口交付生命周期、授权、内容更新及缓存配置，查询、资源和业务保存函数由所属服务装配导出。
- 写后失效对无法解析的实体只发出该实体种类的 `id: null` scope，严禁阻断其它实体或扩大失效范围。
- 初始化、缓存恢复和失效重建必须消费同一所属来源构造；每次内容更新中的受影响族去重且各构造一次。查询失效按实体种类与 ID、资源来源与相对路径去重，保持首次出现顺序，候选来源和关联范围按种类共享。船体与涂装变化同时刷新装配候选的名称和贴图，装配身份仍归装配文件枚举。
- 多文件版本必须覆盖实际规格与所属 CSV、势力索引与授权规格、任务索引与任务目录；新建携带目标不存在凭据。
- 外部计划须核对会话已接纳的所有版本，并按打开时的发现规则检查项目与引用中新增的规格和战役成员。跨进程的来源摘要覆盖项目、引用、游戏及 Core 的物理目录身份，按重新打开时会加载的正式路径和有序引用计算，保留目录外的已登记势力、战役目录快照及配置来源。
- 会话启动必须采集 `mod_info.json`、登记表格、实际装载业务文件及任务完整目录的版本；补扫范围必须由所属内容、目录发现规则及明确编辑目标交付，图片内容必须沿资源读取流程接纳。
- 任务来源凭据必须共同覆盖目录、索引、描述文件和正文，明确确认的缺失文件参与目录内容核对。
- 已读取编辑目标必须归当前会话登记，外部来源缺失保留正式路径，已执行删除及改名释放原目标登记。
- 已写盘提交的正式内容恢复必须经所属 FIFO 根租约；正常 ready 结果只允许直接接纳，窗口交接重试继续尚未完成的处理。
- 已登记 session 必须保留至显式关闭；应用关闭占有新会话登记入口并等待已开始的建立动作；会话释放清理对应媒体缓存。
- 会话注销必须消费登记的项目身份并交付最后同根事实；内容释放由完整项目释放调用，目录缺失时保留释放依据。
- Mod 正式缓存、业务索引和 CSV 行身份必须按 session 隔离；同根物理读取批次共享带版本字节及匹配解析成果，各 session 分别接纳正式内容。
- 手动刷新必须按所属 Mod／Core 来源授权并保留 session 与 CSV 行身份；完整读取成功后更新正式内容和版本。
- 同根外部批次必须先完成全部候选内容再统一接纳；文件与父目录刷新共同保留已加载缺失 CSV 的完整内容和行身份。
- 正式内容 `pending` 期间的新查询必须返回 session.content_pending，当前草稿与展示保留。
- 正式内容构造必须先完成全部受影响索引、诊断、统计与版本，再原子发布；失败保留原正式内容并登记 `pending`。
- 来源指纹、缓存恢复与目录加载必须经同一根边界授权实际文件及父链；索引引用纳入源指纹与版本范围。JSON 组合批次一次捕获 Core 句柄、前序引用与各来源根，按父目录共享存在性判定，实际来源逐项复核路径授权。
- 编辑 query 必须随数据返回 `baseVersions`；派生信息刷新保留 CSV 行身份，内容刷新按实际写盘方向处理。
- 船体引用查询的指定 ID 结果包含内置武器槽目录，并按当前 Mod 优先、原版补集与皮肤继承规则计算。
- 规格失效按装载时的身份取值。装配使用非空白 `variantId`，其它规格的 ID 缺失、为空字符串或类型不符时使用去掉末尾扩展名的文件名。重命名的失效必须同时携带旧 ID 与新 ID。
