# 工作区运行态与持久化

## 定义

工作区模块管理已加载 Mod、页面上下文和工作区恢复。

## 参考

### 拥有

- `src-tauri/src/commands/workspace_persistence.rs`：工作区快照加载与保存 command。
- `src-tauri/src/services/workspace_persistence.rs`：工具私有快照读写与现存持久化工作区物理根查询。
- `src/app/components/LoadedModsPanel.vue`：已载入 Mod 及工作区动作展示。
- `src/app/components/ModNavigation.vue`：当前 Mod 的页面与业务导航。
- `src/app/components/ModTabsBar.vue`：Mod 页签选择、移除和右键引用操作。
- `src/app/components/OverviewPage.vue`：工作区概览、已载入 Mod 与游戏扫描组合。
- `src/app/components/workspace/`：工作区游戏与 Mod 概览、来源顺序、字段解释、文件历史及所属动作展示。
- `src/app/composables/use-main-window-shortcuts.ts`：主窗口保存与工作区历史命令装配。
- `src/app/composables/use-mod-navigation-panel.ts`：Mod 导航面板的宽窄布局、展开、焦点和监听释放。
- `src/app/composables/use-workspace-csv-editor-host.ts`：当前 CSV 完整目标、有效游戏根、持久列宽与实体定位交接。
- `src/app/composables/use-workspace-entity-relations.ts`：关联所需的来源范围、只读字段快照、本地草稿投影及失效交接。
- `src/app/composables/use-workspace-entity-search.ts`：当前项目与已载入项目的目录读取、草稿投影和失败重试。
- `src/app/composables/use-workspace-file-history-view-model.ts`：工作区历史页的读取寿命、菜单、确认及用户动作。
- `src/app/composables/use-workspace-json-editor-host.ts`：当前 JSON 页面目标、定位完成回执及已解析基础船体的导航交接。
- `src/app/composables/use-workspace-mod-creation.ts`：总览创建目的地、对话框状态及创建结果的工作区接纳。
- `src/app/composables/use-workspace-navigation-actions.ts`：导航输入提交、保存等待和存活草稿交接。
- `src/app/composables/use-workspace-shell-actions.ts`：主窗口工作区动作、当前窗口关闭与来源切换绑定、打开结果及失败反馈。
- `src/app/composables/use-workspace-shell-lifecycle.ts`：主窗口恢复、工作区持久化及保存事件生命周期。
- `src/domain/workspace/`：工作区项目身份、导航、概览及状态的纯投影。
- `src/orchestrators/workspace-core-source.orchestrator.ts`：原版来源切换，拥有关闭、设置提交交接、Mod 重开及最终快照的完整等待。
- `src/orchestrators/workspace-history.orchestrator.ts`：当前编辑面草稿历史选择、文件回放确认与展示交接。
- `src/orchestrators/workspace-lifecycle.orchestrator.ts`：生命周期，拥有关闭目标捕获、所属模块清理用例与工作区关闭。
- `src/orchestrators/workspace-navigation.orchestrator.ts`：页签与页面导航，同步跨 store 运行态。
- `src/orchestrators/workspace-opening.orchestrator.ts`：工作区目录识别分流、Mod 打开代次、清单接纳、编辑初始化及失败清理。
- `src/orchestrators/workspace-overview.orchestrator.ts`：正式游戏概览接纳与跳过的 Mod 目录核对。
- `src/orchestrators/workspace-persistence.orchestrator.ts`：workspace 快照保存与启动恢复。
- `src/services/workspace-state.service.ts`：workspace 持久化签名与协议装配。
- `src/stores/workspace.store.ts`：运行态，拥有当前 Mod、当前清单与 session 投影、全局页、Mod 页面上下文、概览、打开失败状态、列宽与持久化投影。

### 消费

- `src-tauri/src/app_data_dir.rs`：工作区快照持久化的工具私有目录解析。
- `src-tauri/src/models/workspace_persistence.rs`：工作区持久化 wire 契约。
- `src/app/components/FeedbackFileActions.vue`：消费窗口反馈交付的文件动作并渲染列表按钮。
- `src/app/components/ModOpeningFailureList.vue`：Mod 打开失败诊断与文件定位展示。
- `src/app/components/editors/common/LocationDialog.vue`：定位结果分页、键盘选择与滚动。
- `src/app/composables/csv-editor/`：CSV 页面上下文、输入交接与保存参与者装配。
- `src/app/composables/json-editor/json-editor-context.ts`：JSON 页面所需的目标、定位输入及具体宿主动作契约。
- `src/app/composables/use-app-feedback.ts`：窗口反馈的提供与消费入口。
- `src/app/composables/use-context-menu.ts`：窗口菜单状态、目标操作、事件生命周期与业务根登记。
- `src/app/composables/use-window-close-state.ts`：窗口操作锁、具名关闭请求、内容参与登记和卸载释放。
- `src/app/composables/use-window-shortcuts.ts`：窗口键盘监听、命中路由及关闭屏蔽。
- `src/domain/csv-editor/associated-spec-candidates.ts`：表格草稿、操作历史、关联规格及展示投影。
- `src/domain/json-composition.ts`：有序数组下标与字典键的路径解析。
- `src/domain/json-document.ts`：物理字段原文与行列位置。
- `src/domain/json-editor/json-document-definitions.ts`：活动文档的本地实体内容。
- `src/domain/misc-config.ts`：按杂项配置选择解析活动 CSV 目标。
- `src/domain/mod-creation/new-mod-template.ts`：模板与校验，拥有 ID/名称/版本规则与 mod-info 默认值。
- `src/domain/project/entity-definitions.ts`：实体内容的身份键。
- `src/domain/project/load-diagnostics.ts`：加载警告与打开失败的诊断投影。
- `src/domain/schema/`：实体与表格字段声明、来源、集合结构和物理引用规则。
- `src/orchestrators/core-assets.orchestrator.ts`：显式响应式根输入、根代次、共享 Promise、接纳与失败日志。
- `src/orchestrators/file-history-replay.orchestrator.ts`：明确目标的回放计划、复核及实际结果。
- `src/orchestrators/mod-creation.orchestrator.ts`：最小 Mod 骨架的实际创建结果。
- `src/orchestrators/project-sync.orchestrator.ts`：窗口内保存消费过程和内容维护者交接。
- `src/orchestrators/write-recovery.orchestrator.ts`：按目录交接后台中断核对和显式关闭时的释放。
- `src/services/code-editor.service.ts`：捕获正式项目身份并打开或聚焦独立代码窗口。
- `src/services/core-assets.service.ts`：Core 读取与缓存清理协议。
- `src/services/directory.service.ts`：目录识别与游戏概览扫描结果。
- `src/services/entity-query.service.ts`：按会话读取本地实体名称、ID、表及正式行键。
- `src/services/file-history.service.ts`：历史读取、清空与按条目回放能力包装。
- `src/services/java-project.service.ts`：工程窗口请求主窗口 Java 设置导航。
- `src/services/project-readiness.service.ts`：窗口内按 session 维护正式内容读取门控。
- `src/services/project-session.service.ts`：session 打开协议。
- `src/services/project-sync.service.ts`：所属同步命令与有序通道交付。
- `src/services/query-cache.service.ts`：类型化缓存实例、共享请求、即时读取、门控及失效通知。
- `src/services/resource-media.service.ts`：唯一持有媒体读取、合批、租约、响应式结果、闲置预算和失效。
- `src/shared/lib/starsector/rows.ts`：表格草稿的正式业务行判定。
- `src/shared/types/workspace-persistence.types.ts`：工作区保存请求、目录、Mod、扫描结果及列宽快照。
- `src/shared/types/workspace.types.ts`：工作区页面与 Mod 导航契约。
- `src/stores/core-assets.store.ts`：根与两类状态。
- `src/stores/csv-editor.store.ts`：表格运行态，拥有窗口行、选择、dirty、当前表与保存中状态；`initializeModTables` 按 session、Mod 和 manifest 一次建立表格状态与输入集合。
- `src/stores/draft-sessions.store.ts`：未保存工作注册表，按 `modRoot` 聚合会话登记与判定源。
- `src/stores/file-browser.store.ts`：按 session 隔离的目录、搜索、排序及两组浏览状态。
- `src/stores/file-history.store.ts`：带版本的历史摘要投影。
- `src/stores/json-editor.store.ts`：文档登记、每 session 类型选择记忆及当前文档动作。
- `src/stores/project-sync.store.ts`：当前待办、错误和项目等待状态。
- `src/stores/project.store.ts`：按 Mod 根查询正式清单与 session，当前项目投影消费原清单引用。
- `src/stores/save-command.store.ts`：文档保存句柄、进行中动作、等待与关闭交接登记。
- `src/windows/spec-editor.window.ts`：按所属项目身份打开规格窗口。
- `src/windows/text-editor.window.ts`：按真实源路径及行列打开使用位置。
- `src/windows/window-context.window.ts`：接收代码窗口交付的配置及实体定位请求。

### 关联

- `scripts/architecture/rules/modules/workspace/workspace-module-boundary.mjs`：workspace 边界规则。

## 边界

- 持久化根查询从单次快照交付现存 Mod 与游戏目录的规范路径，日志目录保护决策归日志模块。
- JSON 会话与 CSV 提供未保存判定，导航及关闭消费所属输入和保存句柄。
- JSON 文档运行态归所属模块，工作区宿主持有当前页面目标的只读投影、定位完成及基础船体导航动作。
- Mod 概览、文件历史和 JSON 编辑使用独立工作区视图，业务侧栏消费各自导航目标。
- Core 概览与 Mod 概览共用正式概览投影；Core 身份消费实际游戏根与 Core 根的路径对应关系。
- 代码分组位于项目导航末尾，Mod 与 Core 共用所属窗口入口，打开动作等待输入与保存交接并保留当前页面。
- Mod 页面上下文、概览与打开失败状态归本次运行，列宽和目录进入恢复快照。
- workspace store 拥有全局视图、Mod 页签、运行代次、页面上下文、概览、失败记录与列宽。
- 工作区按已就绪标签顺序生成会话序列，并从同一序列派生可引用来源。来源出现、变更及清空时，经项目同步发布来源及完整会话顺序。有来源时同步标签排序。来源持续为空时，排序只保留在工作区。
- 启动恢复重建 session 与运行态并保留用户当前页面，初始引导界面随工作区数据接纳显示总览。
- 导航编排按 Mod 根同步 project、tables、editor 和 history 运行态，并恢复所属页面。
- 持久化编排投影可恢复数据，Rust service 读写工具私有 workspace 文件。
- 文件浏览器模块拥有按 session 隔离的目录树与浏览状态，工作区拥有 file-browser 页面及项目页面记忆。
- 生命周期编排消费 Rust 实际释放结果，拥有所属 Mod 清理和前端缓存释放。
- 没有游戏概览时，原版条目随最后一个普通 Mod 共同进入关闭范围；会话按实际释放结果清理，加载中条目在关闭成功后撤销接纳权。
- 启动恢复以游戏目录或普通 Mod 为工作区依据；仅含原版条目且没有游戏目录的快照结束为空工作区，并由恢复收尾保存当前快照。
- 工作区打开动作持有捕获代次、共享 manifest 等待及迟到 session 清理，接纳成功建立的运行态。
- 来源切换拥有捕获的恢复快照及完整关闭等待；主窗口装配交付当前关闭动作，设置模块交付正式设置提交闭包。
- 历史命令消费当前可见编辑面的草稿动作，CSV 宿主交付统一历史入口，文件回放确认与 CSV 选择交接归工作区动作。

## 链路

### 加载 Mod 进入运行态

1. 工作区识别目录。若描述文件缺失或识别失败，仍用所选路径核对中断记录，保留原有目录诊断。游戏目录扫描只补查因描述文件缺失或损坏而未能列出的 Mod，排除已加载及正在单独打开的根。
2. 手动打开和启动恢复沿用同一清单加载入口。中断核对按根在后台顺序执行，清单和会话独立加载。打开失败清理加载状态时保留所属核对。
3. 手动打开激活目标页面，导航编排按 `modRoot` 同步 project、tables、editor 和 history 运行态。

### 移除 Mod

1. 用户发起移除，生命周期编排按会话请求主窗口和所属子窗口等待在途保存。
2. 发起窗口统一确认修改。保存失败时主窗口按实际目标恢复表格或 JSON 选择及问题定位。
3. 交接完成后执行所属模块清理用例并撤销目标 Mod 代次。
4. Rust 完成会话释放，前端在恢复展示和读取前按 releasedSessions 清理所属运行态、缓存和中断提示。
5. 页签移除后按存活页签决定回退视图。

### 关闭工作区

1. 用户发起关闭，捕获范围内全部窗口的修改并统一确认。
2. Rust 稳定会话范围并完成各窗口复核，再统一销毁，前端清理实际释放的 Mod 和所有中断提示。
3. 按捕获的游戏根批量失效核心缓存。
4. 清空概览与失败状态，未保留活动 Mod 时显示总览。

### 启动恢复

1. 启动时读取工具私有快照。
2. 恢复接纳游戏概览和 Core 根，重新打开仍属于该代次的 session 并水合运行态。
3. 恢复期间自动保存暂停；恢复结束后按所属窗口存活状态决定最终持久化，关闭等待覆盖最终保存及所属反馈。

### 原版来源切换

1. 主窗口的工作区动作实例捕获当前窗口关闭请求，设置持久化经该实例的 switchCoreSource 交付目标覆盖根及设置提交闭包。
2. 来源切换等待已登记动作及目录打开，验证目标根并捕获工作区快照，暂停自动保存。
3. 正式关闭流程接纳实际释放结果；取消或错误登记并等待最终快照收尾。
4. 关闭成功后登记完整任务，执行设置提交，并在结束时按捕获列表恢复工作区。
5. 单 Mod 重开错误等待所属移除动作后登记，完整任务在最终快照处理后结束。

### 持久化保存

1. 页签变化、列宽变化或加载列表变化触发投影保存。
2. 编排合并延迟期间的变化，串行将目录、Mod 列表与列宽投影按单文件变更集发布到 `workspace.json`。
3. 主窗口关闭等待在途写入并交付最新快照，写入失败后保留待保存值供重试。

## 规范

- 目录打开与工作区刷新必须共享所属在途动作并从实际等待派生展示；目录选择结束后呈现打开等待，工作区刷新由总览按钮与主窗口常驻提示共同消费，等待期间保留当前页面及其它可用操作。
- 已持久化工作区根查询必须在单次操作内读取一次现存快照并交付其现存记录根；严禁将结果表达为全部活跃会话范围。
- 同路径 JSON 组合查询必须消费引用来源层交付的有序来源，原版始终可引用，当前 Mod 只允许接纳前序可引用 Mod 的已保存内容。
- 工作区创建必须在提交时捕获工作区代次；实际创建结果独立交付，创建后的打开服从原工作区的接纳权。
- 创建后的打开必须以新加载结果判定成功；已加载冲突及打开失败交付所属窗口反馈，取消保留实际创建结果。
- loading 条目与 Mod 代次必须先于 session 请求登记；相同工作区、根、来源和代次的 manifest 请求共享所属等待。
- manifest 登记、编辑初始化与失败清理必须服从发起代次；移除或关闭后到达的 session 经正式关闭入口释放。
- CSV 与 JSON 历史动作必须分别返回已处理、输入拒绝或草稿耗尽；只有草稿耗尽才允许进入文件历史。
- 工作区历史动作必须捕获 Mod、session、页面、当前表及 JSON 页面；输入提交后的目标变化结束本次草稿分派。
- 新打开的 Mod 默认自动引用；自动状态按全部已就绪 Mod 正式清单的依赖 ID 匹配已就绪来源，全部已打开 Mod 共用按标签顺序排列的可引用来源。
- 引用设置以 `referenceable` 的 `true` 表示手动开启、`false` 表示手动关闭、字段缺省表示自动；手动设置优先于自动结果，保存只写入手动值，恢复按正式清单派生实际状态并保留标签顺序。
- 从已就绪 Mod 的标签右键查看引用信息，按命中项目列出声明依赖它的已加载项目、字段查找顺序和同路径 JSON 合并顺序。字段候选按本地、标签顺序中的其他可引用来源、可用原版依次匹配。同路径 JSON 按可用原版、前序可引用来源、本地依次组合，具体字段消费所属文件规则。
- 查看引用信息保留工作区页面和草稿，目标移除、替换或离开就绪状态时关闭面板。发布按序执行，只有最新请求可结束等待或标记失败。面板显示更新状态，顺序生效后展示两种顺序，失败时允许重新应用当前设置。
- 标签右键必须操作命中的 Mod，拖动在放下时提交顺序并保留当前页面、草稿和会话身份。
- Mod 标签菜单按引用开关、手动设置存在时的恢复自动引用、查看引用信息、分隔线、刷新的顺序展示；引用开关按实际状态写入手动值，恢复自动引用移除手动值；标签刷新读取该 Mod 信息、data 和 graphics，标签栏空白刷新只读取实际 Mod 标签的名称和版本。
- 工作区刷新复用总览刷新入口并更新游戏扫描和已打开项目，原版图标刷新按有效游戏根更新关联项目与原版来源；全部刷新保留页面、草稿、标签身份和顺序。
- 原版来源切换必须捕获游戏目录、Mod 列表与列宽，并复用正式关闭及恢复流程；切换期间暂停快照保存，结束后保存最终列表，重开失败按 Mod 登记。
- JSON 与 CSV 草稿必须随所属 session 保留；导航提交活动输入并等待保存，移除 session 按最新 dirty 确认放弃。
- Core 导航隐藏 Mod 信息入口；直接进入 Mod 信息页及恢复到该页时切换到 Core 概览。
- Mod 代次必须在注册时分配、移除时撤销，并且只允许保存在当前运行的内存中；恢复响应沿用捕获的代次。
- workspace 缺失返回空默认；损坏时报错且严禁立即用空态覆盖。
- 主窗口导航必须等待全部已登记保存及同步，连续请求只执行最新导航意图；输入失败保留原字段和焦点。
- 关闭工作区必须先捕获全部 session 并完成子窗口交接，再清理各 Mod 运行态；关闭范围由统一执行入口捕获并持有至所属关闭、移除或主窗口销毁动作结束，释放在同一入口完成。
- 列宽以结构化 `modRoot/table/column` 标识。
- 启动恢复期间必须暂停自动保存，恢复结束后恢复所属持久化。
- 来源切换与启动恢复必须将最终快照处理纳入实际关闭任务；切换任务在关闭准备完成后登记。
- 来源切换的成功、取消及关闭错误必须各完成一次最终快照；写盘错误交付正在等待该任务的关闭。
- 子窗口关闭取消或保存失败必须保留所属 Mod 运行态；主窗口关闭等待全部会话的窗口生命周期交接。
- 标题栏或 Ctrl+P 按已载入项目查找名称、ID、类别和 Mod 名称，当前项目优先、精确命中优先；表格结果合入本地草稿。打开结果前等待保存、提交当前输入并复核会话。
- 表格业务行、装配、皮肤、势力与实体搜索结果可查看配套记录、引用对象和使用位置。搜索交接保留关键词与选择。关系仅按已加载项目及可用原版的结构化 ID 字段和专用规则展开一层，保留物理文件中的分组、字典键、数组下标及同 ID 各处使用。
- 作者在主窗口查看本项目时合入表格和 JSON 本地草稿，跨项目解析按引用顺序读取已保存记录。未找到的引用、指向改名前 ID 的位置及同 ID 多个命中分别标明。来源发布等待或失败期间暂停关系交付。
- 表格字段解释按工作区当前查找顺序读取同 ID 的整行，描述记录同时匹配类型。当前项目合入草稿并保留已保存值，引用项目使用已发布记录。已有行中的空值和缺列使用本行的游戏读取规则。同一层多条命中时列出冲突。武器类别和船体等级从匹配的规格读取。
- 代码窗口返回配置时，主窗口通过现有导航边界等待保存并提交当前输入。按当前记录复核行键、规格来源路径和战役目录。杂项配置按文件种类定位，表格与配置页面定位字段，支持专项编辑的规格复用所属窗口；技能打开字段原文。
- 实体定位请求由工作区持有完整 session、Mod、种类、实体 ID、所属行键和可选字段路径。打开原版后等待引用顺序发布和本窗接纳，再以新会话复核行及对应字段。等待期间导航被替换或发布失败时结束本次定位。表格原文按稳定行键、ID、名称、描述类型及字段值复核后使用实际文本行列。规格使用位置按实际来源核对物理路径和字段原文位置，目标页面在读取、精确选择和聚焦后消费请求。导航离开或 session 变化释放请求。
- 本地整行覆盖移除只用于当前选中的同一业务行，预览首个确定的下一来源，确认后进入表格草稿历史。身份变更、冲突、外部更新、保存与表锁期间暂停移除。
- 导航、窗口关闭、Mod 移除及工作区关闭必须先重试所属待同步结果；失败保持当前编辑面，成功后重新判定 dirty。
- 工作区恢复必须同时核对工作区代次及窗口壳接纳权；关闭撤销所属代次，迟到快照严禁建立运行态，迟到 session 由目录打开 owner 清理。
- 当前 Mod 根唯一归工作区，当前清单与 session 由项目清单按根派生；清单替换或移除直接更新所属投影。
- 工作区快照必须写入工具私有目录，只允许保存可恢复的目录、Mod 与列宽投影，严禁保存活动页签、全局视图或旧侧栏展开态。
- 概览成功打开 Mod 后进入该 Mod 的概览页；恢复流程严禁作为页面导航入口。
- 游戏概览、ProjectSession 与 Mod 打开失败状态分离并按 `modRoot` 隔离；同一 Mod 只保留最新一条失败。
- 总览分别统计游戏目录中发现的 Mod 和打开失败的 Mod。卡片优先显示当前加载状态，尚未加载时按对应路径的失败记录区分读取失败与未打开。单独打开目录时按工作区中的实际项目数显示。
- 返回目标 Mod 的当前表必须保留搜索文本、搜索项与选择；切换该 Mod 的表清空搜索文本与选择并恢复默认搜索项；列宽按所属 Mod 与表恢复。
