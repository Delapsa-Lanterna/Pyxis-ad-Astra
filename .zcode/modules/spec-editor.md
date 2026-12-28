# Spec 编辑器基础

## 定义

Spec 编辑器基础模块提供规格窗口宿主、共同输入契约和业务实现交接。

## 参考

### 拥有

- `src-tauri/src/commands/spec_editor.rs`：规格保存及外部规格导入 command。
- `src-tauri/src/services/spec_editor.rs`：正式外部规格导入及保存链路的测试适配。
- `src/app/components/spec-editor/SpecFieldList.vue`：同构字段、默认值展示和辅助动作事件。
- `src/app/components/spec-editor/SpecFieldSearch.vue`：规格检查器的字段检索、范围选择及定位。
- `src/app/components/spec-editor/SpecPointTail.vue`：坐标数组末尾单独横坐标的提示及纵坐标补填。
- `src/app/components/spec-editor/SpecProblems.vue`：固定顶部红黄框及全部问题计数。
- `src/app/composables/spec-editor/spec-editor.types.ts`：目标、响应式输入及规格定义契约。
- `src/app/composables/spec-editor/spec-schema-context.ts`：同一规格目标的字段来源与动作历史交付。
- `src/app/composables/spec-editor/use-spec-editor-draft-images.ts`：草稿图像读取及接纳。
- `src/app/composables/spec-editor/use-spec-editor-window-view-model.ts`：四类规格目标会话、保存、身份与外部基线接纳。
- `src/app/composables/spec-editor/use-spec-problem-navigation.ts`：规格问题定位、所属分组展开与有效请求滚动交接。
- `src/app/composables/spec-editor/use-spec-problems.ts`：会话问题聚合、原文优先级、失败保留及共享展示。
- `src/domain/editors/lib/game-spec-enums.ts`：弹体、导弹与战术系统分支的游戏枚举。
- `src/domain/spec-editor/spec-editor-definitions.ts`：窗口名称和尺寸的纯定义。
- `src/domain/spec-editor/spec-fields.ts`：字段声明、嵌套路径定位及字段更新。
- `src/domain/spec-editor/spec-schemas.ts`：正式完整字段定义消费及当前分支装配。
- `src/domain/spec-editor/spec-validation.ts`：已保存规格的坐标与内置武器问题和当前变动对照。
- `src/orchestrators/spec-editor-identity.orchestrator.ts`：规格身份意图、冲突聚焦及规格窗口身份交接。
- `src/services/spec-editor.service.ts`：规格保存、导入及身份意图交接。
- `src/windows/spec-editor.window.ts`：四类规格的身份、尺寸与结构化窗口请求。

### 消费

- `src-tauri/src/domain/entity_definitions.rs`：八种实体的目录、后缀、ID 字段及规格、表格关联登记。
- `src-tauri/src/models/file_content.rs`：精确文档、原始格式、物理 CSV 行格及完整写入请求。
- `src-tauri/src/models/spec_editor.rs`：规格种类、武器分支、保存及外部导入请求协议。
- `src-tauri/src/parsers/game/`：游戏 JSON/CSV 的正式读取入口、文档方法、数值及文本格式能力。
- `src/app/components/editors/common/EditorCollapse.vue`：共同分组的展开列表交接。
- `src/app/components/editors/common/EditorCollapseItem.vue`：共同分组的标题、辅助动作与保留输入的内容展示。
- `src/app/components/editors/common/EditorFooter.vue`：编辑与预览共用的说明及操作插槽。
- `src/app/components/editors/common/EditorHeader.vue`：编辑与预览共用的标题、dirty、外部基线及动作插槽。
- `src/app/components/editors/common/EditorInspector.vue`：编辑与预览共用的属性区标题及独立滚动容器。
- `src/app/components/editors/common/LocationDialog.vue`：定位结果分页、键盘选择与滚动。
- `src/app/components/field-editor/SchemaScalarInput.vue`：补齐纵坐标时提交完整的数值输入。
- `src/app/components/field-editor/SchemaValueInput.vue`：声明来源的规格引用字段控件。
- `src/app/composables/editors/use-editor-document.ts`：工作值、动作起点、提交快照、字段与手势边界及历史交接。
- `src/app/composables/use-app-feedback.ts`：窗口反馈的提供与消费入口。
- `src/app/composables/use-edit-target-draft-session.ts`：完整目标快照、读取票据、保存 Promise 与接纳上下文。
- `src/app/composables/use-field-input-actions.ts`：所属输入集合登记、活动输入提交与释放。
- `src/app/composables/use-window-shortcuts.ts`：规格窗口按键监听和弹窗命令调度。
- `src/domain/edit-session.ts`：编辑会话与撤销栈原语，拥有 base/draft/dirty/revision/pending external 状态机与双栈状态工厂。
- `src/domain/editors/lib/editor-constants.ts`：吸附步长与选项常量。
- `src/domain/entity-write/spec-construction.ts`：规格与嵌套对象初始内容。
- `src/domain/field-editor/field-editor-context.ts`：编辑上下文、候选展示和 CSV 选项索引。
- `src/domain/json-composition.ts`：前端内容组合、来源定位、稀疏编辑及覆盖撤销。
- `src/domain/json-document.ts`：精确文件基线、集合身份、局部修改、历史及实际写出结果的接纳。
- `src/domain/project/entity-definitions.ts`：实体内容 ID 字段及字符串 ID 提取。
- `src/domain/project/entity-versions.ts`：保存目标版本捕获与关联表凭据交接。
- `src/domain/schema/`：字段与列资产加载、游戏数字解释、来源声明、校验及目标格式准备。
- `src/orchestrators/entity-write.orchestrator.ts`：实体保存的文件名选择。
- `src/orchestrators/project-sync.orchestrator.ts`：窗口内保存消费过程和内容维护者交接。
- `src/orchestrators/window-identity.orchestrator.ts`：按规格身份意图预约文本路径和规格编辑目标。
- `src/orchestrators/window-target-focus.orchestrator.ts`：冲突目标、已加载路径与规格或文本窗口聚焦的动作。
- `src/services/entity-query.service.ts`：四类查询定义、正式请求与实体失效选择。
- `src/services/source-catalog.service.ts`：规格字段的正式候选目录读取。
- `src/services/window.service.ts`：窗口 command 的类型化签名与参数装配。
- `src/shared/runtime/dialog.runtime.ts`：目录、文件、规格与图片的原生选择适配。
- `src/shared/runtime/editor-problems.ts`：原文与文档问题去重、保存失败保留及共同聚合。
- `src/shared/types/spec-editor.types.ts`：规格种类、分支、保存及导入请求与窗口业务读取投影。
- `src/shared/ui/EditorProblems.vue`：红黄分级、完整问题列表及条数展示。
- `src/shared/ui/FieldLabel.vue`：显式名称、字段键与完整路径的共同标签。
- `src/shared/ui/FieldRow.vue`：字段、集合、说明与辅助动作的共同展示。
- `src/stores/project-sync.store.ts`：当前待办、错误和项目等待状态。
- `src/stores/save-command.store.ts`：文档保存句柄、进行中动作、等待与关闭交接登记。
- `src/stores/settings.store.ts`：编辑警告的展示与保存确认偏好。
- `src/windows/current.window.ts`：当前窗口生命周期，提供关闭请求、关闭监听、最小化、最大化、拖拽、重载与显示。
- `src/windows/managed.window.ts`：请求交付，等待所属请求的终结回执。
- `src/windows/window-context.window.ts`：只读上下文、请求监听接纳及上下文版本的前端运行态。

### 装配

- `src-tauri/src/services/mod.rs`：直接从所属实现交付正式业务函数入口。
- `src/app/SpecEditorApp.vue`：规格窗口根，消费统一窗口壳。
- `src/app/SpecEditorContent.vue`：四类规格组件、窗口会话、依赖与跨窗口动作装配。
- `src/app/composables/spec-editor-assembly.ts`：四类查询、定义选择及依赖装配入口。

## 边界

- 业务实现拥有字段、领域动作、场景与所属展示状态。
- 图像读取消费目标、草稿及编辑上下文，拥有读取票据和结果。
- 图片及自定义纹理字段消费 schema 的图片类型、目录声明及共同字段输入，任务与会话上下文交给实际图片字段。
- 基础契约表达规格目标、响应式输入和读取定义。
- 应用装配选择四类业务定义、组件及依赖读取。
- 窗口会话拥有目标、版本、dirty、保存及外部基线。
- 编辑文档拥有工作值、动作起点和历史边界。
- 字段控件通过所属编辑器动作更新有效工作值，窗口会话将有效工作值的修改转换为本地草稿；字段查询上下文交付来源目录及目标身份。

## 链路

### 打开与依赖

1. 窗口请求交付所属 session、Mod、种类与 ID。
2. 应用装配选择业务读取定义并建立规格会话。
3. 会话接纳正式目标、版本和规格，业务依赖消费当前草稿与上下文。
4. 对应组件和 ViewModel 接纳规格并建立所属交互。

### 编辑与交接

1. 字段和画布动作经编辑文档发布所属草稿。
2. 保存提交活动输入并消费正式身份准备与事务。
3. 实际写盘内容交接基线，后续编辑保留所属历史。
4. 外部内容经会话接纳或暂存。重置按当前基线恢复字段和画布，清空动作及历史，保留待载入的外部版本。
5. 跟随改名时先完成窗口目标交接，再按新文件接纳历史和后续编辑，清除旧目标的暂存版本。窗口释放所属输入与读取。

## 规范

- 保存提醒必须逐项交付字段、当前值和完整原因；缺失规格确认通过下拉选择默认内容或导入来源并交付正式路径和实际类型，主按钮执行当前选择，内容沿所属会话接纳。
- 支持组合的规格按本次本地身份共同交付字段标记、输入规则与保存问题；本地无 ID 时允许顶层和嵌套必填内容缺省。
- 整体取代期间，预览和保存使用同一份完整内容，取代路径从提交时的文档版本提取。正式接纳后继续编辑只提交新的改动。
- 四类规格检查必须直接向共同字段规则交付完整或局部内容，已提供字段的类型检查保持独立于展示条件，问题直接使用 FieldProblem。
- 规格保存必须消费实体写入的统一 ID 状态变化确认；确认后提交同次捕获内容，并保留后续输入。
- 从画布或检查器删除时按所选项的原始位置移除，成对删除从后往前处理。删除继承的数组项采用整体取代，删除本地项保留其余项原文和来源。
- 规格窗口按编辑动作统一记录精确文档历史。字段原文、画布投影和关联修改纳入同一次撤销，回放从文档恢复工作值。编辑容量变化立即裁剪旧撤销记录并保留重做记录。
- 局部规格草稿必须保留本地内容，归一化、画布与依赖预览消费合并后的展示内容；字段提交只允许写入实际修改的本地路径。
- 保存必须在共同会话入口检查全部错误；按钮保持可点击，内容错误拒绝保存并提示解决顶部错误；编辑警告确认由当前设置控制，确认目标、内容与问题变化重新检查。
- 可选字段的展示默认值必须保持读取性质；恢复默认删除所属键，嵌套更新保留其它业务字段。
- 四类实现消费共同目标、保存及外部接纳协议；内容变化只经所属保存事件消费过程交付，目标与凭据匹配的规格回执直接接纳或暂存。
- 规格窗口查找字段或 Ctrl+F 按当前分支、分组、字段键、名称和说明检索，筛选修改、本地定义及可见问题时消费本地草稿、正式基线、活动输入及问题集合。定位经文档动作提交活动输入，复核当前上下文并展开所属分组和画布目标。窗口请求可携带字段路径，等待保存完成后复用当前草稿，展开并聚焦对应字段。请求缺少精确目标时向调用方交付错误。
- 原文动作以最近聚焦或按下的字段为准。当前窗口接纳保存后按组合层和真实数组下标选择物理文件，继承字段在代码窗口只读查看。
- 四类编辑器经 SpecProblems 消费公共问题展示并经公共问题聚合消费各自规则；阻断错误先于按当前设置显示的当前文件提醒固定在检查器顶部，问题区至多占用检查器高度的百分之四十，两组各自滚动并保留逐项定位。
- 字段声明来源时消费字段模式的查询与控件，直属与嵌套引用共同取得所属目标及文档上下文，刷新覆盖引用目录的 Mod 与 Core 路径。
- 字段必填标签与缺失阻断必须以游戏加载实现中缺失即失败的读取为依据；条件必读字段按当前内容决定标签与检查，共同消费所属 schema 声明。
- 规格窗口身份必须包含 session、Mod、种类和 ID，身份接纳共同更新窗口与会话。
- 顶部、保存与字段必须消费同一问题结果并按错误码与字段路径去重，同字段原文错误优先；写入及同步失败进入红框，再次保存重试所属步骤，成功清除对应失败。
