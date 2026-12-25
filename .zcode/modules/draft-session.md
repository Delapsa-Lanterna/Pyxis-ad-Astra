# 编辑会话原语

## 定义

编辑会话原语模块管理目标草稿、基线、输入、历史和未保存工作。

## 参考

### 拥有

- `src/app/composables/editors/use-object-field.ts`：共享编辑字段适配器，绑定所属草稿对象字段并交付提交回调。
- `src/app/composables/use-draft-session.ts`：通用 Draft Session 适配器，保持 Ref API。
- `src/app/composables/use-edit-action-context.ts`：保存连续性与异步编辑动作接纳。
- `src/app/composables/use-edit-target-draft-session.ts`：完整目标快照、读取票据、保存 Promise 与接纳上下文。
- `src/app/composables/use-field-input-actions.ts`：所属输入集合登记、活动输入提交与释放。
- `src/app/composables/use-snapshot-history.ts`：目标与基线代次绑定的文本和画布快照历史。
- `src/domain/edit-session.ts`：目标范围比较、基线与后续草稿接纳、编辑会话状态机及撤销双栈原语。
- `src/domain/json-document.ts`：精确文档基线、源格式、集合身份、局部编辑及实际写入结果的接纳。
- `src/stores/draft-sessions.store.ts`：未保存工作注册表，按 `modRoot` 聚合会话登记与判定源。
- `src/stores/save-command.store.ts`：文档保存句柄、进行中动作、等待与关闭交接登记。

### 消费

- `src/app/composables/use-app-feedback.ts`：窗口反馈的提供与消费入口。
- `src/domain/schema/game-number.ts`：游戏数字解释与修改位点的目标类型和格式准备。
- `src/shared/lib/paths.ts`：目标根与物理路径的规范化及目录包含判定。
- `src/shared/runtime/document-editor.ts`：CSV 与 JSON 的完整活动目标、输入、保存及历史结果契约。
- `src/shared/runtime/field-inputs.ts`：目标输入集合，拥有登记顺序、提交接纳、取消与释放。
- `src/shared/runtime/raw-field-input.ts`：原始文本输入，拥有原文、输入基线、转换与非法状态。
- `src/shared/types/edit-context.types.ts`：目标键、基线代次与交接类型。
- `src/shared/types/joint-edit.types.ts`：目标比较消费的 session、Mod 根与写入路径协议。
- `src/shared/types/write-commit.types.ts`：保存结果消费方交付的公共接纳任务契约。
- `src/stores/project-sync.store.ts`：当前待办、错误和项目等待状态。

### 装配

- `src/app/composables/json-editor/use-json-document-session.ts`：JSON 目标、输入、快照历史和保存登记的会话组合。
- `src/stores/csv-editor.store.ts`：CSV 操作历史消费通用双栈原语。

### 关联

- `src/shared/lib/stable-compare.ts`：结构化值的稳定序列化及相等判断。
- `src/shared/lib/starsector/value.ts`：JSON 复制、标量转换与 Mod 版本展示。
- `src/shared/types/json.types.ts`：JSON 业务值与输入形状契约。

## 边界

- JSON 原文解析、形状校验与格式化归共享纯模块，会话消费提交结果。
- 保存 owner 返回实际内容和版本，会话在同一快照动作中映射目标、基线和后续草稿。
- 后续草稿保留由编辑会话领域交付，接纳步骤通过公共任务契约交给所属执行者。
- 外部快照由会话直接接纳或暂存，确认与取消由所属交接动作完成。
- 快照历史绑定 `EditContext`，消费方负责业务身份映射与响应式容量输入。
- 控件提供无写入的校验结果，FieldInputs 交付原文错误及所属文档问题；文档完整性检查独立于控件挂载，目标释放清理所属登记。
- 控件拥有原文与转换错误，领域拥有字段形状和转换，`FieldInputs` 拥有提交顺序与接纳权。原文同步从当前字段值恢复输入基线、原文和有效状态，取消动作在同步后通知控件结束编辑。
- 完整文档检查责任由宿主显式登记，附加提醒登记保持所属检查范围；原文错误与独立提醒共同保留。
- 未保存注册表按 Mod 根聚合会话和 CSV 判定源，导航与关闭消费其判定入口。
- 编辑会话原语持有完整目标快照、base、draft、revision、dirty 与 `pending` external。
- 适配器提供 Ref API，目标会话接纳读取结果、保存句柄及实际持久化基线。

## 链路

### 文档目标编辑

1. 所属运行态为正式文档持有 Draft Session，ViewModel 展示选定会话。
2. 视图显式注入会话返回的 FieldInputs；表单双向赋值经适配器 setter 提交原语 draft，适配器投影 dirty。
3. 延迟提交控件登记原始输入，输入差异进入所属会话 dirty。
4. 主窗口存活期间按 `modRoot` 在注册表登记 dirty。
5. 保存先逐项提交输入，再捕获独立草稿与版本凭据。
6. 保存成功后以返回实体提交 base；请求期间的新草稿与原始输入保留。

### 外部更新接入

1. 外部读取通过所属通道捕获目标与 `ReadTicket`。
2. 接纳边界复核票据、提交身份与当前目标。
3. 无 dirty 时直接采用新 base。
4. 有 dirty 时外部版本仅暂存并提示可载入。
5. 用户确认放弃后替换 draft、取消所属原始输入并清除暂存。

### 未保存判定

1. 导航等待所属保存句柄并提交当前活动输入。
2. 页面导航交接活动身份，所属缓存与 store 保留草稿及历史。
3. 移除 Mod 或关闭工作区等待保存，随后查询最新未保存状态。
4. 注册表聚合 JSON 会话登记与 CSV 判定源，并向关闭保护交付实际 dirty。
5. 确认放弃后释放所属会话登记并继续销毁。

### 文本撤销栈

1. 文本编辑器以原语家族的撤销栈承载文本前后值。
2. undo/redo 通过栈操作返回目标文本。

## 规范

- dirty 统一由原语内部比较派生。
- 业务字典快照必须采用无原型对象保留全部自有 JSON 键；字段展示消费正式 JSON 格式化，严禁将原型属性作为业务值。
- 保存准备必须保留基线已有路径的读取凭据；新建或改名的独立目标追加目标凭据，同一物理文件的大小写变化消费原凭据。
- 保存准备必须在所属会话持有保存状态后执行；关联表的新版本只允许更新关联凭据，规格值与规格凭据保持同一读取来源。
- 保存动作必须覆盖输入准备、独立捕获与项目执行结果；同文档进行中请求复用唯一保存结果，内容接纳归所属消费过程。
- 保存提示覆盖当前文档的写入和本次请求的发起方接纳。接纳完成后按最新草稿和输入判断修改状态，保存参与者与关闭流程按写入结果等待。
- 保存期间刷新必须合并为一次后续权威读取；同值同版本刷新只允许原子更新元数据，值或版本变化推进基线代次。
- 保存请求必须捕获点击时的目标、活动输入和实际修改，确认消费捕获内容，后续草稿操作独立保留。
- 原始输入提交必须按登记顺序执行，每项成功后等待消费者投影；异步提交完成后复核目标和输入寿命，再接纳内容；失败保留原文、定位字段并以 `commit-field-inputs` 动作上抛一次错误。
- 字段删除只允许取消对应稳定身份的输入子树；明确基线替换必须取消所属集合输入。
- 快照接纳必须区分 `baseline`、`pending` 与 `obsolete`，保存只允许消费 `ready` 目标。
- 撤销栈 limit 必须由消费方显式提供；快照历史消费响应式 `editHistoryLimit`，容量变化立即裁剪最早的 undo 并保留 redo，领域原语只允许消费所属容量值。
- 快照历史在记录动作和交付撤销、重做结果时复制值。身份映射按动作前后分别返回独立快照，由历史栈直接持有；每项的嵌套字段与基线、草稿和其他历史项独立。
- 未完成字段输入必须参与 dirty、关闭确认和外部版本暂存；本地提交、保存、明确基线交接与释放撤销较早读取的值、错误与 loading 接纳权。
- 本地保存必须保留同一会话历史；目标加载、外部基线接纳与重置共同清理历史、活动动作、选择和预览。
- 注册表对外交付按 `modRoot` 的判定与登记能力。
- 目标、业务值、版本和元数据必须通过同一响应式快照发布；身份交接原子接纳基线并映射草稿，dirty 外部快照暂存。
- 关闭校验必须消费所属文档的内容快照比较入口，其余草稿核对捕获内容；参与者变化和后续输入必须使确认失效。
- 目标重叠由编辑会话领域规则比较相同 session、规范化 Mod 根及双向目录包含关系；保存注册与目标交接消费同一入口。
- 自有身份事务推进基线时必须保留编辑连续性；外部身份交接按正式身份映射快照历史并保留确认后的草稿与活动输入。
- 草稿只允许保存在所属编辑会话内，严禁直接持久化、query 或 write；对外判定必须消费未保存注册表。
