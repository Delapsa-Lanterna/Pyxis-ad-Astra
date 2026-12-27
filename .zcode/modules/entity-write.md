# 实体文件写入与身份联动

## 定义

实体文件写入与身份联动模块构造实体内容并完成实体文件及关联身份的实际修改。

## 参考

### 拥有

- `src-tauri/src/domain/entity_construction.rs`：规格构造与武器内容校验。
- `src-tauri/src/services/project/write/entity_write.rs`：业务模块登记和正式能力接口。
- `src-tauri/src/services/project/write/entity_write/`：实体内容、关联规格准备与复核、描述、父引用、单文件和势力索引写入。
- `src/domain/entity-write/`：前端规格、装配和皮肤构造及分支补全。
- `src/orchestrators/entity-write.orchestrator.ts`：实体 ID 修改后的文件名选择。

### 消费

- `schemas/spec-defaults.json`：实体规格及嵌套对象的初始内容模板和武器分支评分字段。
- `src-tauri/src/domain/csv_column_order.rs`：从唯一 CSV schema 提取标准列并维护补列顺序。
- `src-tauri/src/domain/document_edit.rs`：精确基线、目标格式与局部结构修改。
- `src-tauri/src/domain/entity_definitions.rs`：八种实体的目录、后缀、ID 字段及规格、表格关联登记。
- `src-tauri/src/domain/entity_identity.rs`：跨编辑器实体 ID、路径与来源范围纯规则。
- `src-tauri/src/domain/json_composition.rs`：游戏 JSON 合并、排除字段及整体覆盖组合。
- `src-tauri/src/domain/save_edits.rs`：当前正式内容的字段修改应用。
- `src-tauri/src/domain/schema.rs`：字段完整性、分支、类型和条件校验。
- `src-tauri/src/domain/variant_modules.rs`：装配模块的共同格式规则。
- `src-tauri/src/io/`：授权路径、JSON 原文渲染与同根变更集。
- `src-tauri/src/models/file_content.rs`：精确文档、原始格式、物理 CSV 行格及完整写入请求。
- `src-tauri/src/models/file_value.rs`：64 位整数、浮点与 UTF-16 文字的精确值。
- `src-tauri/src/parsers/game/`：游戏 JSON/CSV 的正式读取入口、文档方法、数值及文本格式能力。
- `src-tauri/src/services/project/definitions/entity_definitions.rs`：实体来源、读取准备、刷新与摘要的登记规则。
- `src-tauri/src/services/project/model.rs`：会话、引用视图、可编辑 CSV 行身份及表格业务元数据。
- `src-tauri/src/services/project/query/entities.rs`：按实际来源装配详情与列表。
- `src-tauri/src/services/project/query/entity_targets.rs`：实际编辑目标、身份意图及正式版本范围。
- `src-tauri/src/services/project/query/json_layers.rs`：会话所属的正式有序 JSON 来源组合与版本。
- `src-tauri/src/services/project/query/skin_engines.rs`：按有效船体和皮肤父链解析引擎槽，并检查候选对现有皮肤的影响。
- `src-tauri/src/services/project/session/`：会话授权、就绪访问、CSV 正式内容、引用及来源版本管理。
- `src-tauri/src/services/project/sources/`：授权来源发现、带版本读取、Core 共享成果及规格文档装载。
- `src/domain/json-composition.ts`：前端内容组合、来源定位、稀疏编辑及覆盖撤销。
- `src/shared/types/project-identity.types.ts`：实体、目标和版本身份协议。

### 装配

- `src-tauri/src/services/mod.rs`：业务能力的直接导出。
- `src-tauri/src/services/project_save.rs`：所属项目队列和事务分派。

## 边界

- 关联规格准备持有同批次实际来源、目标、问题与匹配版本，写入消费确认后的选择及同一组凭据。
- 实体写入持有实际内容、文件路径、关联表、描述、父引用及身份结果。
- 所属编辑动作决定本次提交的内容及明确关联动作。
- 项目会话持有正式表格、稳定行身份和来源版本。
- 保存事务持有根租约、版本核对、历史及失败恢复。
- 项目同步持有结果发布和接收方交付。
- 规格、文本、JSON 和联合编辑消费同一实体写入能力并维护所属草稿。

## 链路

### 实体写入

1. 保存动作捕获正式目标、版本、内容及文件名选择。
2. 项目保存队列准备当前内容，事务核对所属版本。
3. 实体能力暂存主文件、关联表、描述、索引及父引用。
4. 局部输出和内存重读核对完成后应用同根变更集。
5. 成功后接纳正式表格状态，返回实际内容及身份结果。
6. 事务登记历史和正式内容，项目同步发布实际结果。

## 规范

- 同次保存的本地 ID、文件名和势力 CSV 登记必须共同确认；文件名处理通过下拉选择并只展示所选结果，保存按钮统一，空字符串单独说明覆盖后果。
- 支持缺省身份的规格必须按本地 ID 有无选择局部覆盖或组合内容的完整性校验；缺省与空字符串身份保留所属本地形态。
- 本地 ID 有无变化必须统一确认文件、字段、完整性要求、基础身份、文件名与关联身份；确认绑定同次捕获内容，状态一致直接沿用所属保存流程。
- 已有本地实体的保存、重命名及删除必须沿用实际来源路径，重命名保留来源目录；新建实体使用所属定义的默认目录。
- 实体及关联文件必须共同进入所属同根变更集。
- 暂存交付候选内容和身份。规格、装配和涂装回执直接使用暂存文档生成，正式表格接纳发生在变更集应用成功后。
- 实体暂存的原文格式必须消费已复核的当前本地文件，缺失来源重建消费所属会话已保留的完整原文。
- 单文件与联合暂存必须消费共同的有效内容、字段及皮肤引擎索引检查；联合检查消费已准备来源图中的组合内容，JSON 替换意图由所属写入批次交付。
- Variant 与 Skin 的常规保存共同消费实体目标、来源组合、改名检查与暂存能力，返回实际内容和身份。
- 关联武器按光束和实弹各自非空字段数量选择初始分支，数值零计入，数量相同时采用实弹。桌面和结构化操作共用评分字段。
- CSV 关联覆盖必须优先采用 ID 匹配的本地、原版或引用原文件，缺少有效原内容才允许模板创建；读取已有目标保留目标文件原文及说明，CSV 内容独立保存。
- CSV 关联选择必须绑定实际来源、目标及同次读取版本，确认后变化结束提交；覆盖与本地旧文件移除共同支持一次撤销，外部来源只允许读取。
- 修改 ID 必须默认同时改名；同路径继承变化提供更改文件名与保留文件名选择，目标文件名已占用时只允许保留文件名，取消结束本次写入。
- 桌面和外部入口的表格关联改名共用外部规格改名的校验，按原路径的基线核对新路径的生效内容。每份来源在基线中只组合一次。保留原值未变的已有问题，新增问题阻断整批保存。关联读取与覆盖均核对生效身份。桌面新建的默认模板允许后续补全，外部提案按完整规格检查。
- 势力文件改名在同一变更集更新已有本地登记或新增所属本地登记。
- 外部计划按身份与路径共同核对覆盖。战役登记按 Windows 目录归属检查所有来源，审阅保留各条登记的原始 ID。战役登记、关联规格、表格登记及实际移动的同类别说明须列明受影响来源，覆盖须逐项明确允许。删除或移动本地文件时，只有当前组合顺序实际采用的来源可以接替它。
- CSV 驱动的规格 ID 只读：舰船 `hullId`、武器与战术系统 `id`；弹体、装配、皮肤、势力与战役允许在编辑器内修改 ID。
- 整体取代保存必须将文件相对路径追加到本 Mod `mod_info.json` 的 `replace`，并与实体文件共同进入同根 changeset。
- 描述改名必须共同核对实体种类、描述类别、原身份及目标冲突。舰船改名按原路径组合后的生效规格判定默认说明。仅当原规格和本次写入均未声明 `descriptionId` 时，旧 ID 对应的 `SHIP` 说明随舰船改名。显式引用由字段编辑动作维护。
- 描述 ID 占用诊断必须交付所属 CSV 文件与 ID 字段，有本地原记录时共同交付稳定行键；错误包装保留原始码与位置。
