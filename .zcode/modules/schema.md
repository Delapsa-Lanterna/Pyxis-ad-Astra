# 字段定义与校验

## 定义

字段定义与校验模块维护字段、来源、CSV 列及其声明顺序，并交付资产解析和纯值规则。

## 参考

### 拥有

- `schemas/config-field-sources.json`：配置候选来源名称、相对路径和对象分组。
- `schemas/csv/`：CSV 列 schema 资产。
- `schemas/custom-entities.schema.json`：自定义星图实体字段和动态属性的字段模式资产。
- `schemas/default-ship-roles.schema.json`：默认舰船角色组及装配权重的字段模式资产。
- `schemas/engine-styles.schema.json`：引擎样式的固定属性与新建初值。
- `schemas/faction.schema.json`：势力字段模式资产。
- `schemas/game-settings.schema.json`：设计类型颜色与按分组编辑的游戏设置。
- `schemas/hull-styles.schema.json`：船体样式的固定属性与新建初值。
- `schemas/mission.schema.json`：任务字段模式资产。
- `schemas/mod-info.schema.json`：Mod 信息字段模式资产。
- `schemas/nexerelin-faction.schema.json`：势力争霸的可玩性、市场权重、外交关系与扩展字段。
- `schemas/planets.schema.json`：星球规格字段和动态属性的字段模式资产。
- `schemas/settings-exclusions.json`：同路径游戏设置组合时排除的字段名。
- `schemas/ship-roles.schema.json`：舰船角色分配、备用角色及动态装配权重的共享字段模式。
- `schemas/skill.schema.json`：技能规格、效果组和嵌套脚本声明。
- `schemas/skin-hull-fields.json`：舰船标量属性与皮肤覆盖字段的映射资产。
- `schemas/skin.schema.json`：皮肤字段模式资产。
- `schemas/sounds.schema.json`：音效数组、声音组对象及音乐目录字段。
- `schemas/spec-defaults.json`：规格及嵌套对象的初始内容模板和武器分支评分字段。
- `schemas/spec-projectile.schema.json`：弹体、导弹及内部对象的字段与分支声明。
- `schemas/spec-ship.schema.json`：舰船、槽位及引擎的字段与内部对象声明。
- `schemas/spec-system.schema.json`：战术系统字段、默认值及条件分组声明。
- `schemas/spec-weapon.schema.json`：武器字段及前后端共同消费的保存约束。
- `schemas/strings.schema.json`：分组字符串与根级文本的文件表单。
- `schemas/value-catalogs/`：按取值作用域维护固定值、已知标签的名称、说明与数字模板。
- `schemas/variant.schema.json`：装配字段模式资产。
- `src-tauri/src/domain/csv_column_order.rs`：CSV 资产注册、逐列约束投影、标准列与补列顺序。
- `src-tauri/src/domain/schema.rs`：实体种类对应的字段定义、路径解析、完整性、分支、类型、条件校验及字段数值比较。
- `src-tauri/src/domain/schema/`：CSV 逐列类型、选项、引用来源与原文值检查，游戏 JSON 整数与双精度读取。
- `src-tauri/src/domain/schema_sources.rs`：配置字段来源声明的原生读取。
- `src-tauri/src/domain/value_catalogs.rs`：按 CSV 字段声明装配取值目录、名称、说明与数字模板。
- `src/domain/schema/`：字段与列资产加载、来源声明、值及结构纯规则。

### 消费

- `src-tauri/build.rs`：字段资产的编译期索引。
- `src-tauri/src/models/file_content.rs`：精确文档、原始格式、物理 CSV 行格及完整写入请求。
- `src-tauri/src/models/file_value.rs`：64 位整数、浮点与 UTF-16 文字的精确值。
- `src-tauri/src/parsers/field_schema.rs`：内嵌字段资产的严格读取。
- `src-tauri/src/parsers/game/`：游戏 JSON/CSV 的正式读取入口、文档方法、数值及文本格式能力。
- `src/shared/lib/input-number.ts`：完整浮点及安全整数解析。
- `src/shared/lib/paths.ts`：路径标签纯投影。
- `src/shared/lib/starsector/tables.ts`：表格身份列、配套规格和描述类别。
- `src/shared/lib/starsector/value.ts`：JSON 值复制。
- `src/shared/types/core-assets.types.ts`：发现字段协议。
- `src/shared/types/entity-query.types.ts`：物理实体类别。
- `src/shared/types/json.types.ts`：JSON 数据形状。
- `src/shared/types/project-session.types.ts`：字段来源对应的查询范围和变更资源。
- `src/shared/types/spec-editor.types.ts`：规格文件类别。
- `src/shared/types/tables.types.ts`：正式表键。

## 边界

- 资产与加载器维护字段、来源、版本及形状，CSV 列顺序来自所属资产。
- 注册入口展开字段引用并交付唯一完整定义，前后端共同解释结构约束与局部内容。
- CSV 原文解释交付空值、有效原文与解释值或错误，字段输入与检查共同消费。CSV 数值解释按表、列及关联规格交付原版读取结果、取值规则和单件装配费用，区分有效、缺省、读取失败、需要条件、跳过和规则未确认。原文与保存检查独立。
- 来源声明提供可解释的名称和配置路径，实际候选由来源目录查询。固定 JSON 来源按项目内完整相对路径匹配定义，带实体占位的路径由对应实体解析。
- 值规则按字段定义解释类型、条件、初值、结构更新和路径。
- Core 字段合并消费已经取得的发现记录，交付补全后的定义。
- 字段遍历先按实际值选择字段分支，再交付已声明的嵌套属性、数组下标、条目数组和字典键值，保留完整物理路径与保留键规则。消费整值的规则可在所属字段结束递归。
- 实体引用按来源声明识别身份列，统一交付引用所需字段和物理使用位置。装配、描述、模拟对手和特殊物品按游戏记录类型解释目标。
- JSON 字符串字段的 `script` 与 CSV 列的同名标记交付 Java 类名语义，包含设置字典的值和技能效果组内的具体字段。
- CSV schema 的 validation 分组交付整数列、必填值、必读列、脚本列与数值提醒边界，加载器将分组声明投影到列定义。
- CSV 列的 `description` 交付字段纯文本说明，`summary` 交付字段速览选择，注册表按列声明顺序交付。
- 项目会话、实体构造、保存校验和字段编辑消费同一套定义。

## 链路

### 定义加载

1. 配置和 CSV 注册表读取所属资产，解析版本、字段形状及来源名称。
2. 已注册定义按 ID 或正式表键交付同一对象，Core 发现字段按声明合并。
3. 消费者按定义解释值、来源、约束和字段结构。

### 标准列与校验

1. 正式表头回退和表格排序读取所属 schema 的 columns 顺序。
2. 浏览器和原生注册表将分组约束投影到各列，字段说明、类型检查和标准列顺序消费同一份列定义。
3. 实体的字段说明和内容校验按实体种类取得已展开引用的文件定义。

## 规范

- JSON 与 Spec 文档必须共同消费字段类型、结构与必填问题投影，文档遍历沿正式字段路径交付问题，原始业务内容保持所属形态。
- `array-of-entries` 数组每项只允许一个键值，校验必须逐项保留原始下标和字典键。重复槽位的每次声明独立接受检查。
- 字段变更对照按问题路径、代码、消息和该位置实际值识别未修改的既有问题。路径解析区分字典键与数组下标，含点号或方括号的字典键使用 JSON 引号。
- 外部配置读取与字段修改共用非根 JSON Pointer 解析，键名中的波浪号与斜杠分别按 `~0` 和 `~1` 解码。
- 问题按物理字段路径、错误码和消息去重。同一字段位于多个展示分组时同一错误只交付一次。
- `coordinate` 指定坐标结构。`point` 为一个横纵坐标对，`points` 为成对排列的坐标，`axis` 为列表中的单个数值。坐标必须在原版单精度有限范围内。船体碰撞轮廓允许省略或为空，武器槽、起降口与炮口必须检查每一个点，数字键对象不能代替数组。炮口为空时提示至少需要一个发射点，已有横坐标时优先提示补齐纵坐标。
- `builtInWeapons` 的每个键必须能定位到其对应的武器槽。改名与删除必须按最终文档同时检查两者，旧的断链与不完整坐标可原样保留。
- 同一字段必须使用唯一的解析方式和类型规则，输入、校验与保存共同消费所属正式声明和解析入口。
- 字段校验、用途提醒与数值检索共用十进制、十六进制和可选类型后缀的有限值读取，十进制数表示整数时，原文比较保留完整数字，带小数点和指数的等值写法使用同一整数。写入条件复用检索比较，统计范围见[实体查询](entity-query.md)。游戏数值读取复用数字字面值规则，按原版处理特殊值与溢出。JSON 整数读取对长整型取低 32 位，对浮点和数值文本先按双精度读取再向零截断，越界取端点。
- 已提供的 null 必须按字段实际类型检查，局部内容只允许省略所属必填字段。
- CSV 数值解释使用原版各表装载器的整数转换、单精度存储、缺省值和显式下限。武器区分光束与弹体，舰船的修复速率缺省值依赖舰体等级。未确认的列保留原文。装配费用与装配编辑共用单精度取整规则。设置倍率、脚本和装配加成属于装载后的计算。
- 完整文档必须按正式字段路径检查适用声明中的缺失必填值，局部覆盖只检查已提供值，数值项与数组下标沿同一字段规则定位。
- 规格文档按所属定义检查船体武器槽与内置装备、船体及弹体引擎、弹体爆炸效果、武器特效和发射点。槽位 ID 重复问题定位到重复项。整份船体变更按修改前后的槽位 ID 集合核对内置武器。撤去已有内置武器的槽位并启用另一条未挂载的内置武器记录时，报告目标键冲突。单独删除槽位时保留其他键。编辑按相同路径和值保留未改动的旧问题，新建时检查完整候选。改名按原路径和目标路径各自的来源比较。整体取代与改名分别按修改前后的本地 ID 确定必填范围。
- 完整势力允许省略整个舰队学说；提供学说时必读 warships、carriers、phaseShips、officerQuality、shipQuality 和 numShips，显式对象的可选值采用原版读取默认值。
- CSV 标准列及顺序必须唯一来自各表 schema 的 columns 声明，严禁新增独立列序资产或第二份手工列清单；正式表头回退和展示排序消费该声明。
- CSV 列键必须在表内唯一；validation 的各项声明引用本表列键，integer、warningMin 和 warningMax 引用 number 控件列。
- CSV 字段说明在对应列填写 `description` 字符串，换行作为正文保留；进入字段速览在对应列填写 `summary: true`，展示顺序消费列定义顺序。
- CSV 类型检查必须消费列控件、整数声明、固定选项与必填规则；数字完整、有限，整数字段位于 32 位有符号整数范围，布尔字段采用游戏接受的 true 或 false；类型错误交付阻断问题，数值用途提醒独立交付警告。已保存数值的游戏整数投影独立于字段校验，按双精度读取后向零截断，越界取对应的 32 位端点，NaN 取零，无法读取的文字保留无效状态。
- Bundled JSON schema 以 `schemas/*.schema.json` 文件登记，文件名与资产 ID 一致；前端注册与 Rust 编译期索引消费同一目录。
- Bundled schema 注册时必须校验每个 `csv:` source 的表名属于正式 CSV 表注册表或实体注册表的 source 声明，无效 source 阻止注册。
- `root` 定义独立文件内容，`nested`、`valueSchema` 与 `item` 分别定义固定属性、可命名条目与列表元素，`operations` 限定结构动作。
- `variants` 分支继承所属字段的键与名称，版本对象的数字与字符串部分保留原类型。
- 字段默认与数组项默认由所属 schema 消费语义决定；完整规格新建消费所属格式的共享模板构造。
- 对象键、条目数量、互斥字段及条件必填必须分别消费 `keySchema`、`minEntries`、`minEntriesWhenComplete`、`maxEntries`、`exclusiveKeys` 与 `requiredWhen`；完整内容采用完整态最小条数，局部内容采用普通最小条数，结构动作共同消费有效约束。
- 嵌套字段与键值输出必须保留自有业务键；字段路径读取只允许消费自有属性，构造可写字典采用无原型对象。
- 字段定义及来源声明必须只消费本模块纯规则和公共契约，严禁依赖字段编辑运行态、业务查询或保存协调。
- 配置字段来源必须从同一份配置来源资产读取名称、项目内路径和可选对象分组，候选读取与失效判定共同消费该声明。
- Spec 字段、分组、取值与保存约束必须声明在 schemas 资产；定义、嵌套与分支的来源共同校验，展示条件支持当前文档路径、正数判断与任一分支。
- 静态字段定义合并必须消费当前 Core 根的发现结果，发现失败时保留静态 schema。
- CSV 和配置中的 `tags`、`hints` 字段及舰船皮肤的增删操作必须遵守[固定字段名](../text-guidelines.md#固定字段名)。
- 取值目录必须按语义作用域拆分，字段通过 `optionCatalog` 引用；固定可用值及顺序由 `options` 声明，开放标签推荐值及模板顺序分别由 `suggestions` 与 `optionPatterns` 声明；目录只维护值的名称、说明及模板内容。
- 必填文字的键存在要求与内容非空要求必须分别解释，`allowEmptyString` 允许必填文字保留显式空字符串，省略仍服从完整性校验。
- `preserveIndices` 声明按固定位置解释的数组，删除动作必须将原位置恢复为条目初值并保留后续位置。
