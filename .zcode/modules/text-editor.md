# 文本编辑器

## 定义

文本编辑器模块在独立窗口提供已授权文本文件的编辑与错误恢复。

## 参考

### 拥有

- `src-tauri/src/commands/text_editor.rs`：明确实体身份跟随的命令边界。
- `src-tauri/src/services/text_editor.rs`：文本转码及明确实体身份跟随。
- `src/app/TextEditorContent.vue`：窗口内容，装配文本视图、行号、快捷键与外部文本呈现。
- `src/app/composables/editors/use-text-editor-view-model.ts`：独立窗口、加载反馈、错误恢复、定位与身份跟随。
- `src/services/text-editor.service.ts`：转码和实体身份跟随的类型化传输。
- `src/windows/text-editor.window.ts`：消费完整文件请求并交付常规与恢复模式窗口身份。

### 消费

- `src-tauri/src/domain/document_edit.rs`：明确身份交接时的局部字段写入。
- `src-tauri/src/domain/entity_definitions.rs`：八种实体的目录、后缀、ID 字段及规格、表格关联登记。
- `src-tauri/src/domain/schema.rs`：字段解释、业务校验及修改值的目标格式。
- `src-tauri/src/io/mod.rs`：授权路径、同次字节与版本读取以及变更集能力。
- `src-tauri/src/models/file_content.rs`：精确文档、原始格式、物理 CSV 行格及完整写入请求。
- `src-tauri/src/models/file_value.rs`：64 位整数、浮点与 UTF-16 文字的精确值。
- `src-tauri/src/models/text_editor.rs`：转码与身份跟随请求协议。
- `src-tauri/src/parsers/game/`：游戏 JSON/CSV 的正式读取入口、文档方法、数值及文本格式能力。
- `src-tauri/src/services/project/query/entity_targets.rs`：实际编辑目标、身份意图及正式版本范围。
- `src-tauri/src/services/project/session.rs`：会话打开、关闭、内容更新与内部登记及就绪访问能力交付。
- `src-tauri/src/services/project/write/entity_write.rs`：已识别实体文本的身份及关联写入。
- `src-tauri/src/services/text_file_editing.rs`：正式文本读取、原文写入及来源版本。
- `src/app/composables/text-file-editing/use-text-file-state.ts`：共同文件草稿、文本历史和输入状态。
- `src/app/composables/use-app-feedback.ts`：窗口反馈的提供与消费入口。
- `src/app/composables/use-context-menu.ts`：窗口菜单状态、目标操作、事件生命周期与业务根登记。
- `src/app/composables/use-field-input-actions.ts`：所属输入集合登记、活动输入提交与释放。
- `src/app/composables/use-managed-window-requests.ts`：组件作用域内请求接纳及释放适配。
- `src/app/composables/use-window-close-state.ts`：窗口内容关闭登记及操作锁。
- `src/app/composables/use-window-shortcuts.ts`：统一窗口按键监听、菜单优先、关闭屏蔽及卸载释放。
- `src/domain/project-sync/committed-text.ts`：从正式回执及变更集提取所属路径的完整文本。
- `src/domain/project/entity-versions.ts`：保存目标版本捕获与关联表凭据交接。
- `src/orchestrators/project-sync.orchestrator.ts`：窗口内保存消费过程和内容维护者交接。
- `src/orchestrators/window-identity.orchestrator.ts`：正式文件身份预约及窗口交接。
- `src/services/text-file-editing.service.ts`：文本加载及单文件保存的正式入口。
- `src/services/window.service.ts`：窗口 command 的类型化签名与参数装配。
- `src/shared/runtime/text-document.ts`：不可变文本、原始换行、历史、当前文件搜索及按文件启用的语言能力。
- `src/shared/types/text-editor.types.ts`：转码与身份跟随请求协议。
- `src/shared/types/text-file-editing.types.ts`：共同读取及保存协议。
- `src/shared/types/write-commit.types.ts`：公共保存回执、提交同步、行键映射与正式内容交付。
- `src/shared/ui/TextEditorSurface.vue`：文本输入、可视行号、错误行和滚动定位。
- `src/stores/project-sync.store.ts`：当前待办、错误和项目等待状态。
- `src/stores/save-command.store.ts`：文档保存句柄、进行中动作、等待与关闭交接登记。
- `src/stores/settings.store.ts`：settings 运行态，只持状态、setter 与派生值；初始快照经统一初始化入口注入。
- `src/windows/current.window.ts`：当前窗口生命周期，提供关闭请求、关闭监听、最小化、最大化、拖拽、重载与显示。
- `src/windows/managed.window.ts`：请求交付，等待所属请求的终结回执。
- `src/windows/window-context.window.ts`：只读上下文、请求监听接纳及上下文版本的前端运行态。

### 装配

- `src/app/TextEditorApp.vue`：窗口根，装配唯一窗口壳与文本编辑器内容。
- `src/app/app-feedback-assembly.ts`：授权错误位置的文件打开、转码和保存回执交接。

## 边界

- 关闭守卫消费草稿、输入和保存等待，窗口请求层拥有复用与聚焦上下文。
- 后端拥有路径、父链与文本读写授权，反馈层消费结构化 location 和恢复目标。
- 常规窗口以 session、Mod 根和 path 为身份，恢复窗口消费无 session 的授权 recovery 目标。
- 恢复保存消费无 session 能力并更新实际受影响会话正式内容，其工具历史保持恢复模式语义。
- 文件浏览器交付内容判定后的正式打开目标，文本窗口拥有所属草稿、历史与保存。
- 文本 ViewModel 拥有 Draft Session、读取、保存、外部文本暂存和行列定位。
- 文本与历史由公共文档适配维护，窗口组件装配所属视图与快捷键。
- 纯文本保存作用于用户提交的完整文字，明确身份跟随由独立动作定位并修改身份值。
- 转码能力按用户选择的源编码解码，receipt 经正式提交接纳。

## 链路

### 打开常规编辑窗口

1. 业务调用点以 `sessionId + modRoot + path` 发起窗口请求。
2. 窗口请求组装身份、标题与上下文并打开 managed window。
3. 窗口请求初始化文本 Draft Session；首次打开加载文件，重复打开等待保存后刷新磁盘文本并保留未保存草稿。
4. 按目标行列滚动并聚焦文本域。

### 编辑与保存

1. 用户在文本域输入，文本 Draft Session 记录 dirty。
2. 用户点击保存或 Ctrl+S 进入保存编排。正文组词期间 Ctrl+S 保留当前文件的保存请求，输入完成后捕获全文。
3. 保存经文件 service 到后端校验并写盘。
4. 会话以实际提交文本和返回版本接纳基线，保留后续输入与文本历史。
5. 完整 receipt 进入统一接纳入口，按 ready 或 `pending` 处理会话正式内容并发送提交通知。
6. 同步失败呈现已写盘状态与同步错误，等待交接结束。

### 外部文本同步

1. 统一提交事件按实际 after 路径和快照投影当前文件文本与所属版本。文件删除时保留最后正文并显示已删除，文件恢复时清除提示。
2. dirty 窗口将文本暂存为外部版本并呈现提示。
3. 用户确认载入后替换文本域内容。

### 错误恢复编辑

1. 错误提示与概览列表消费窗口反馈统一交付的文件动作。
2. 以 recovery 模式打开无 session 窗口，身份为 `modRoot + path`。
3. 保存走无 session 文件写入能力并仅写当前文件。
4. 恢复 receipt 以 nullable session 身份同步实际受影响的已登记会话，工具历史保持所属模式。

### 转码为 UTF-8

1. 反馈层仅在 `text.invalid_utf8` 且目标属于授权会话或恢复目标时提供独立转码动作。读取失败时，窗口工具栏末尾的重试按钮在通知显示期间仍须可点击。
2. 确认前说明原文件会被替换。项目内转码可从文件历史撤销，恢复窗口转码不登记文件历史，须提示先备份。用户选择源编码，后端按所选 GBK／GB18030 或 Windows-1252 解码。
3. 后端重新读取磁盘字节并按所选源编码完整解码，将所得文字编码为 UTF-8。
4. 解码成功经 changeset 链路写回，所属 receipt 进入统一提交接纳与窗口通知。

## 规范

- 跟随身份必须区分原新路径变化与同路径 ID 变化，确认说明文本保留及身份映射；外部载入交付当前文件的实际路径。
- 局部文件身份必须在内容缺省 ID 时从实际文件名推断，原始文本保存保留局部内容；文本保存按原路径写入提交文本，严禁改名或联动关联记录，保存后的身份变化按外部修改接纳。
- 原样替换保留草稿快照。视图与快照按正文内容核对，行尾映射随草稿版本单独保留。后续增量编辑、选区映射和代码辅助以实际内容为准。
- 只读对照以原文档内容为唯一来源，按同一事务映射自己的选区和行尾，查找、折叠与滚动独立于原文档。对照关闭时释放同步监听及阅读状态。
- 交接视图时保留所属文档的滚动快照、视口起始行、行内纵向偏移和横向位置。重配扩展改变文档高度时，按原可见行锚点恢复。当前视图容纳不下原偏移或已到达底部时，保留交接前的纵向位置至滚动或编辑。外部恢复的位置等待视图取得尺寸后接纳，显式行列定位优先。
- 保存期间文本域必须保持可编辑，后续文本按实际写盘基线计算 dirty；保存捕获等待组词提交、分隔前后输入并保留较早历史。
- 保存解析失败必须保留原文并定位行列；未完成文本跟随改名时保持待交接身份，文本可解析后接纳新路径、ID 与基线。
- 外部文本载入必须在 dirty 时确认放弃，确认绑定发起时的完整目标；接纳后清理文本历史。
- 读取失败重试必须复用当前窗口、文档与监听，并在读取成功后接纳文本及定位。
- 可靠的纯文本路径改名必须交接完整窗口目标，确认跟随保留文本草稿及所属历史，当前读取成功接纳已修复的初载来源。上级项目窗口按自身会话和项目根跟随子项目文件，实体身份归属发布项目。
- 已识别规格读取必须共同返回文本、正式 `EntityTargetSnapshot` 与所属版本范围；文本修改 ID 消费结构化保存的同一身份事务。
- 恢复入口只允许消费后端结构化 recovery 目标；恢复保存只允许写当前文件，必须使用无 session 能力，严禁登记文件历史。
- 文本事务必须完整写入提交原文并允许语法错误，明确外部身份跟随仅修改解析定位的 ID 值范围。
- 文本内容变化必须只经所属保存事件消费过程处理；回执文本、目标与所需实体凭据充分时直接接纳，信息不足时读取一次。
- 多行输入、超过 20,000 个 UTF-16 字符的直接输入、主选区端点位于超长行的直接输入共同使用编辑器的输入处理器与历史。单选区下先接纳尚未送达的浏览器选区，多光标沿用编辑器选区集合。全部选区在同一正文事务中完成修改，采用文档现有的输入换行规则。组词期间、浏览器指定其他替换区间或不可取消的输入由原生编辑流程处理。文本域必须完整保留换行与空白，严禁规范化输入内容；转码按用户选择的源编码执行，严禁自动探测。
- 文本窗口必须登记所属文件及实体关联的版本范围；联合准备消费原文输入、保存等待与正式文本保存，错误保留原文。
- 窗口复用必须经正式请求接纳最新行列并重读文件，文本、历史和 dirty 继续由原文本会话拥有；磁盘差异经外部版本接纳流程处理。
- 错误恢复窗口必须以 nullable session 身份发布完整提交结果；恢复入口消费后端返回的实际关联会话集合。
- 正文按文件名启用 Java、游戏 JSON、CSV、Gradle、Kotlin、Properties、XML 或日志的高亮和所属编辑能力；搜索替换只处理当前文档并进入所属历史与保存流程。查找和替换输入在组词完成后交付文本，组词按键由输入法处理。
- 主动请求的补全列表打开后立即接收方向键、Tab 和 Enter。连续输入触发的自动建议沿用 CodeMirror 的防误触时间。
- 悬停说明、参数提示与补全列表使用所属分栏的正文可视区域，工具栏与其他分栏保持可操作。正文或选区变化时收起悬停说明。补全说明使用候选列表外的可用空间。侧面不足时按实际余量排列到列表上方或下方，超出空间的说明可滚动。
- 已审阅的范围修改使用原始 UTF-16 坐标，范围边界必须落在可表示的正文位置。修改及其撤销、重做共同携带提交的换行序列。行尾历史只保存分隔符映射、首选换行和一致性标记，正文由编辑事务还原。关联步骤的标识随原生撤销、重做事务传递，由文本文件编辑模块统一提交。
- 正文支持多光标、矩形选区、逐项追加和选中全部匹配。选区查找固定启用时的范围，范围随正文修改映射，清空后保持零匹配。查找、定位与替换共同使用该范围，替换全部须按当前匹配数确认，文本、范围或查询变化撤销确认。
- 单行超过 20,000 个 UTF-16 字符时必须提示轻量显示并暂停所属语法功能，内容恢复后重新启用。
