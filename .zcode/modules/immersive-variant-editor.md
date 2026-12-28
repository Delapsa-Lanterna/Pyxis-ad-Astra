# 沉浸式装配编辑器

## 定义

沉浸式装配编辑器模块提供装备、插件、武器组和模块导航的联合编辑。

## 参考

### 拥有

- `src/app/components/immersive/ImmersiveFilterGroup.vue`：装配候选筛选分组。
- `src/app/components/immersive/ImmersiveFilterToggle.vue`：装配候选筛选开关。
- `src/app/components/immersive/ImmersiveGameFrame.vue`：装配场景与候选的游戏外观容器。
- `src/app/components/immersive/ImmersiveResourceIcon.vue`：装配候选资源图标。
- `src/app/components/immersive/ImmersiveSquareToggle.vue`：装配开关控件。
- `src/app/components/immersive/ImmersiveTooltipFrame.vue`：装配候选悬浮信息容器。
- `src/app/components/immersive/variant/`：装配、候选、插件及武器组交互组件。
- `src/app/composables/immersive-editor/variant/`：装配动作、候选目录及候选详情读取。
- `src/app/composables/use-immersive-hover.ts`：装配候选悬浮目标、延时与释放。
- `src/assets/immersive/controls/`：装配控件的本地回退资产。
- `src/domain/immersive/variant/`：预算、装备、插件、筛选和分组纯规则。

### 消费

- `src/app/components/immersive/ImmersiveFallbackIcon.vue`：伤害类型、插件与甲板的共用缺省图标。
- `src/app/components/immersive/ImmersiveHullScene.vue`：船体场景的媒体、导航与绘制装配。
- `src/app/components/immersive/ImmersiveHullThumbnail.vue`：通过正式船体绘制交付静态成品。
- `src/app/components/immersive/ImmersivePanelRow.vue`：共同字段行及标签排布。
- `src/app/components/immersive/ImmersiveSection.vue`：候选比较区的分组标题。
- `src/app/components/immersive/ImmersiveText.vue`：沉浸式文本片段与字体角色展示。
- `src/app/components/immersive/ImmersiveWeaponIcon.vue`：武器图层与已装载导弹的缓存图标展示。
- `src/app/components/immersive/immersive-render-context.ts`：只读与编辑展示契约。
- `src/app/components/immersive/ship/ShipImmersivePanel.vue`：舰船内容与静态贴图展示组件。
- `src/app/components/immersive/weapon/WeaponImmersivePanel.vue`：武器内容与弹体及开火预览事件入口。
- `src/app/components/immersive/wing/WingImmersivePanel.vue`：战机联队内容及来源字段展示。
- `src/app/components/media/ResourceThumbnail.vue`：授权图片与配置选项消费的缩略图展示。
- `src/app/composables/immersive-editor/use-immersive-editor-runtime.ts`：联合会话、历史、字段与关联读取运行态。
- `src/app/composables/immersive-editor/use-immersive-thumbnails.ts`：交付武器与船体缩略图的实际绘制参数、依赖和成品需求。
- `src/app/composables/use-app-feedback.ts`：窗口反馈的提供与消费入口。
- `src/app/composables/use-original-fonts.ts`：窗口字体运行态、读取票据、逐项接纳、日志与响应式测量。
- `src/app/composables/use-resource-media-registry.ts`：持有集合差量、业务引用、媒体租约与所属反馈。
- `src/app/composables/use-resource-thumbnail.ts`：交付普通缩略图需求与静态成品展示生命周期。
- `src/app/composables/use-thumbnail-preload.ts`：可见优先与邻近预读队列的资源集合消费。
- `src/app/composables/use-visible-resource-media.ts`：可视区媒体解析。
- `src/domain/fonts/`：FNT 解析、字体类型、样式、分段排布与墨迹范围计算。
- `src/domain/immersive/appearance.ts`：沉浸式缩放、主题与颜色投影。
- `src/domain/immersive/design-type.ts`：设计类型名称及颜色规则。
- `src/domain/immersive/fields.ts`：字段规则、数值投影与具名关联查询输入契约。
- `src/domain/immersive/font-roles.ts`：沉浸式文本角色到字体样式的投影。
- `src/domain/immersive/hull-fields.ts`：船体基础与皮肤字段的统一读取、计算与输入投影。
- `src/domain/immersive/hull-scene.ts`：有效船体、装备层序、坐标与编队投影。
- `src/domain/immersive/ship/ship-panel.ts`：舰船来源、后勤、战斗、装备投影及系统与防御关联查询输入投影。
- `src/domain/immersive/source-records.ts`：可编辑来源与装配记录选择。
- `src/domain/immersive/weapon-icon.ts`：挂载颜色与形状纯投影。
- `src/domain/immersive/weapon/`：武器字段、统计与关联查询的纯投影。
- `src/domain/immersive/wing/wing-panel.ts`：技术信息、来源绑定与编队输入投影。
- `src/domain/joint-edit.ts`：联合写入范围提取、身份映射、草稿重接与冲突选择投影。
- `src/domain/joint-variant.ts`：按装配原文与组合层还原数字槽位的键序和整体取代时的幅能数值类型。
- `src/domain/schema/`：字段与列资产加载、游戏数字解释、来源声明、校验及目标格式准备。
- `src/orchestrators/project-sync.orchestrator.ts`：窗口内保存消费过程和内容维护者交接。
- `src/services/joint-edit.service.ts`：三个 command 的类型化协议装配。
- `src/shared/lib/starsector/java-map.ts`：按键碰撞、树化与扩容还原游戏映射的遍历顺序。
- `src/shared/lib/starsector/variant-modules.ts`：Variant 模块字段的对象/数组读取与写回、原版槽位映射顺序。
- `src/shared/runtime/app-log-queue.ts`：候选实际挂载、隐藏、恢复及释放的详细记录。
- `src/shared/runtime/retained-list.ts`：候选按身份保留当前视口及上下各一屏。滚动按最新位置优先挂载可见行，包含首尾的局部行；每批至多一屏，组件更新后按帧内耗时决定是否继续。键盘定位先接纳目标再移交焦点。
- `src/shared/runtime/use-layout-frame.ts`：候选尺寸与位置测量的帧合并及作用域释放。
- `src/test/fixtures/joint-edit/variant-joint-edit.ts`：装配、模块与装备来源的测试构造。

## 边界

- 装配面板按种类各持有一份武器、联队与插件目录，选择器和已装详情消费同一份目录。独立选择器与模块的分来源目录自行持有读取。插件选择器打开和关闭时，同一统计区在面板和对话框间交接，关闭后恢复统计区滚动位置并聚焦可见的添加按钮。
- 候选运行态拥有目录、详情、媒体及所属读取。联队条目按装配 ID 共用预览，数量、阵型、来源和版本各自独立。
- 共同运行态拥有联合会话、草稿、历史及保存。
- 场景消费共用船体与装备投影，安装和卸下归装配动作。
- 武器组拥有独立临时值，通过输入终结交付一次会话动作。
- 装配内容消费舰船、武器和战机联队的只读信息入口。
- 装配实现拥有模块导航、确认意图和在途装备动作。

## 链路

### 选择与装备

1. 用户操作实际槽位、甲板或插件入口，先交接活动输入。
2. 所属目录提供摘要，悬停或焦点读取独立详情。
3. 动作核对兼容性与来源，确认后交付一次联合草稿及历史。
4. 保存经共同会话和正式事务提交实际修改集合。

### 模块与清空

1. 导航捕获实际模块并提交所属输入。
2. 清空捕获根与递归模块的实际记录和共享影响。
3. 确认后原子更新当前草稿集合并登记一次历史。
4. 取消、来源变化或释放结束所属请求接纳。

## 规范

- 装配面板的工具、操作组、战机甲板、舰船属性及插件列表留白与船体场景共用悬停、点击、快捷安装和卸下目标。控件、说明、滚动条及对话层保留各自的交互。可滚动区域优先处理滚轮，右键平移结束时保留装备。
- 武器、模块及战机选择器打开和切换目标时取得焦点。Esc 优先收起当前详情，再取消选择器。焦点仍在选择器内时，关闭后交还本次发起入口。
- 装配候选详情只响应实际来源依赖变化，目录按所属武器、联队、插件或模块类型接纳变化；普通字段保存直接消费实际联合结果。联队目录就绪时，独立装配写入按实际战机装配 ID 及来源路径匹配，包含尚未解析的联队引用。目录读取中、来源切换、目录改名及装配身份不明确时按完整依赖范围刷新。
- 强制装备确认必须逐项交付原装备、候选、槽位、来源和完整诊断；清空展开全部装配及共享对象，武器组冲突通过下拉选择所用分组并支持展开查看其余完整内容。
- 候选卡直接消费目录摘要，完整详情由悬停或焦点按独立通道读取；当前装备与详情绑定实际非空 ID，Ctrl 比较使用独立只读投影，按两侧同名、有效且单位相同的指标显示当前值、候选值及差值。窄窗口纵向排列两份详情。候选列表两侧空间不足时，详情在当前行上方或下方较宽裕的一侧滚动展示，当前行保留完整点击范围。
- 候选图像必须由列表管理可见与邻近集合；候选首次进入可视区及上下各一个视口的提前量时挂载，窗口图片运行态保留已接纳解码和成品，重新可见同步消费当前来源的就绪结果，选择器关闭或目录身份切换时释放所属实例、活跃引用与等待。
- 候选目录按 Mod 优先、Core 补集读取，搜索和筛选消费排序后的完整目录；三类候选默认按 OP 降序，同成本保持相对顺序，缺失成本保留诊断并置于末尾。
- 「居中」旁的「杂项」浮层提供 SYSTEM 槽位、SYSTEM 武器及候选来源设置。
- 装配窗口的「候选来源」按原版、本 MOD、各引用 MOD 的顺序默认全选，引用列表包含当前会话的全部实际引用。选择跨槽位、模块和候选栏保留，新增引用默认选中。武器、战机联队、模块及插件按生效候选的来源筛选，空选择产生空列表。原版项目中原版根下的候选归入原版。已装项目、手填 ID 和快捷重复安装使用完整装配和目录。
- 搜索及手填 ID 在组词期间保留选择器、原文及输入焦点。强制安装与手填 ID 必须共用 ViewModel 动作；确认接纳核对捕获目标、草稿、输入及候选版本，取消保留当前装备和选择器，成功登记一次历史。模块切换的保存确认暂时隐藏所属选择器，返回时保留目标槽位、筛选和手填原文并恢复焦点。
- 武器与战机候选选择后必须由当前编辑窗口分别记住，模块切换保留；Shift + 左键对兼容且预算充足的武器槽位或战机甲板直接安装并登记一次联合历史。
- 最近选择不满足武器槽位兼容或装配点数时必须保留选择、不修改草稿且不展开选择器；反馈提示普通点击目标以在选择器中继续安装，右下角分别展示已记住的武器与战机提示及名称。
- 插件选择器在并排空间不足时，表格显示全部四列，舰船信息在表格下方滚动查看，详情避开当前操作行。
- 插件两组筛选必须按目录去重计数，组内取并集、组间取交集；普通点击单选当前项，Ctrl／Shift 切换多选，取消最后一项恢复全选。
- 插件目录消费 `hidden`、`hiddenEverywhere`、设计类型与 `uiTags`，缺失设计类型采用 Common；普通插件按护卫舰、驱逐舰、巡洋舰和主力舰分别读取 `cost_frigate`、`cost_dest`、`cost_cruiser` 和 `cost_capital`，战机和默认船体固定为 2 点。已加载的费用按原版 `JSONObject.getInt` 解释，候选显示、排序、余额提示和已装预算共同消费。预览保留 CSV 原文，费用编辑和保存执行整数检查。安装状态来自实际装配集合。
- 插件静态详情消费 `desc`、`short`、`sModDesc`，脚本参数使用明确占位；安装与类别转换更新所属草稿并保持选择器。
- 普通、永久与 S 插件动作必须共同调整 `hullMods`、`permaMods` 和 `sMods` 的包含关系；`sModdedBuiltIns` 只允许展示已有强化状态。
- 当前窗口的「显示 SYSTEM 武器」默认关闭。所有武器槽位的候选仅在开启时纳入 CSV `hints` 或规格 `aiHints` 中有完整 `SYSTEM` 标记的武器。筛选优先消费 `mountTypeOverride`，类型排和尺寸排各取并集、两排取交集，空选择产生空列表。
- 武器归组必须消费全部已装与有效内置武器，每个槽位属于一个组。船体重复声明的槽位按末项参与挂载、清空和持续幅能计算。重复指定的槽位按最后一组显示选中、高亮、模式与持续幅能，替换和移动只调整目标槽位的归属。Shift 批量按相同武器 ID 与挂载匹配。
- 武器筛选初值消费当前槽位的类型和尺寸规则，SYSTEM 槽位默认显示全类型及不超过槽位的尺寸。候选卡、当前装备卡与安装动作共用兼容检查。普通槽位核对有效类型、尺寸、指定挂载限制和 SYSTEM 标记，SYSTEM 槽位核对尺寸。强制安装显式呈现槽位、候选、来源与原因。
- 武器组必须建立独立七组临时值与比较基线，保留空组及未知组字段；相等提交保持会话相等，调整确认或保存登记一次联合历史，取消恢复打开前分组。
- 清空必须保留内置装备、内置 S 强化、名称、船体及模块引用与未知字段；确认期间目标、模块集合、草稿或原文变化结束请求并保留最新内容。
- 清空必须捕获当前装配及递归模块并按实际记录键去重，确认展示实际文件与共享影响；可编辑装备、插件与幅能分配形成一条联合历史。
- 装配可编辑集合、字段角色、清空范围与手填确认由当前生效的根和模块引用图确定。移除继承对象中的模块且合并后槽位仍会生效时，保留其余内容并进入整体取代确认。同一模块共享实际记录键、草稿与版本，模块导航提交活动输入并保留全部所属草稿。
- 数字槽位按物理键序进入原版槽位映射，模块数组的多键项以原版首项生效。展示、选择、替换和移除共用生效槽位，安装到被忽略的同名槽位时追加独立项。删除前项或继续修改装备后，槽位集合相同的多条记录按保留的装备 ID 和物理顺序逐条匹配，预览与保存沿用各自键序。
- 装配基础船体统计只允许查看来源。基础 CSV 按游戏列规则读取，皮肤覆写使用实际 JSON 来源。悬停基础值和装配预算时展示生效路径、字段原文、适用的数字读取结果与公式。预算计入可编辑武器、非内置战机联队、普通插件及幅能分配，内置装备和永久插件按零 OP 计费。已有记录的武器和联队费用使用原版可选读取，缺省按 0 计算，缺失记录与无效原文分别诊断。候选、比较、已装费用和快速安装共用每种装备的原版成本。
- 装配点数按原版顺序累计。武器按原版槽位映射顺序计入，每个非内置槽位使用最后一次指定的武器。重复指定、空武器 ID 和缺失槽位按实际分组位置诊断。缺失槽位的最后一件武器仍计入费用，画布只显示有效槽位。每件武器和每支联队按单精度相加后转为整数，再用 32 位有符号整数累加普通插件、幅能分配并计算剩余点数。溢出保留原版回绕值与诊断，进度条以 0 为下限，超预算按剩余点数判断。幅能分配按已加载的 JSON 数值类型逐项转换，整数取低 32 位，浮点与文字向零截断并限定范围。
- 装配字段身份必须表达根与模块槽位角色，改名共同映射记录键、输入、历史与导航；保存期间新增输入和草稿按实际基线保留。
- 装配容量与耗散消费有效船体基础值及配置 `fluxPerCapacitor`、`dissipationPerVent`；超预算、超船体级别上限、不兼容和缺失引用提供定位诊断并允许保存。
- 幅能容量和耗散的基础值、分配数量及单项增量按原版单精度参与计算。乘出加成和加回基础值时分别舍入到单精度。继承分配保留有效数字类型，单精度溢出时提示对应字段。装配面板、输入框和继承提示展示长整数原值。常规装配保留原版排列，幅能数值与两侧步进按钮保持同组，放不下时先让派生统计换行，仍放不下时标签单独占一行，后续内容避让完整数值。步进操作仅在起始值和结果都可精确表达时提交，否则提示手动输入有效整数。
- 幅能寄存器和耗散通道加减按钮必须单击调整 1、长按连续调整；按住 Shift 缩短重复间隔。首次增加超过船体等级基础上限时必须确认，授权在当前窗口共享并允许两项继续增加；取消结束当前长按。
- 装配武器替换必须保留所属组，新增进入首组；战机联队卸下保留甲板索引。
- 战机甲板保留声明数量、内置联队和装配文件中的全部位置，费用和诊断覆盖所有已装联队。尾部空位每批开放 64 个，按原顺序每列四个，最多同时展示三列，横向滚动时按需挂载。浏览和展开只改变可见范围，右键点击空甲板时保留原文和历史，安装时按实际索引补齐空位。
- 当前窗口的「允许编辑 SYSTEM 槽位」默认关闭。开启后显示 SYSTEM 槽位轮廓，允许槽位交互和武器组调整；关闭时清空装配保留 SYSTEM 武器及其分组。装配在 SYSTEM 槽位安装非内置武器时产生可定位的保存警告。
- 船体和生效皮肤的内置武器通过槽位打开只读详情，槽位锁定安装和卸下。装配使用相同武器 ID 的条目用于分组，使用不同 ID 的条目以原武器组位置报告错误并阻断保存。清空装配保留有效的内置武器分组。
- 整舰武器幅能及来源明细共同消费实际类型为战斗武器的装备集合，装饰装备通过武器类型判定。
