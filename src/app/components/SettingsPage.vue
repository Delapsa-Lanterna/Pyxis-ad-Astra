<template>
  <div class="page-content">
    <header class="page-header">
      <div class="page-identity">
        <h1 class="page-title">设置</h1>
        <p class="page-description">配置工作区资源、界面外观与编辑偏好。</p>
      </div>
    </header>
    <section class="panel-card ui-layout-shrink ui-control-border ui-content-surface ui-layout-grid ui-layout-stretch">
      <h3 class="panel-section-title">工作区资源</h3>
      <FieldRow label="Starsector 安装路径"
        ><div class="ui-field-actions ui-layout-stretch action-group">
          <n-input :value="settings.starsectorRoot ?? ''" size="small" placeholder="自动查找或手动选择" readonly />
          <n-button size="small" @click="pickStarsectorRoot">选择目录</n-button>
          <n-button v-if="settings.starsectorRoot" size="small" quaternary @click="changeStarsectorRoot(null)">清除</n-button>
        </div>
        <template #hint>
          <FieldHints
            :description="
              settings.starsectorRoot
                ? '已设置 ' + settings.starsectorRoot
                : '默认使用工作区的游戏目录。单独打开 Mod 时，会从它所在的位置查找游戏。手动指定后，所有 Mod 都会使用这里的原版文件。切换目录会重新打开已加载的 Mod。'
            "
          /> </template
      ></FieldRow>
      <FieldRow label="监听文件变化">
        <n-switch class="tool-switch" :value="settings.watchFileChanges" @update:value="settings.setWatchFileChanges" />
        <template #hint><FieldHints description="监听工作区文件的外部变化，并自动更新已打开的内容。" /></template>
      </FieldRow>
    </section>
    <section class="panel-card ui-layout-shrink ui-control-border ui-content-surface ui-layout-grid ui-layout-stretch">
      <h3 class="panel-section-title">外观</h3>
      <FieldRow label="主题明暗"
        ><n-switch class="tool-switch" :value="settings.isDark" @update:value="settings.toggleTheme">
          <template #checked>暗色</template>
          <template #unchecked>浅色</template>
        </n-switch></FieldRow
      >
      <FieldRow label="主题色"
        ><div class="color-picker-palette ui-layout-grid ui-layout-shrink">
          <div class="color-picker-palette-options ui-layout-row ui-layout-center">
            <button
              v-for="preset in ACCENT_PRESETS"
              :key="preset.value"
              class="color-picker-palette-button ui-button ui-layout-grid ui-control-pointer ui-control-reset ui-control-border ui-content-surface"
              :class="{ active: settings.accent === preset.value }"
              type="button"
              :title="preset.name"
              @click="settings.setAccent(preset.value)"
            >
              <span class="color-picker-palette-swatch ui-control-border" :style="{ backgroundColor: preset.hex }" />
            </button>
            <div
              class="color-picker-palette-custom ui-control-row ui-layout-grid ui-layout-center ui-control-border ui-content-surface"
              :class="{ active: settings.accent === 'custom' }"
            >
              <button
                class="color-picker-palette-label ui-button ui-control-button ui-text-normal ui-control-reset ui-text-soft ui-text-small"
                type="button"
                @click="settings.setAccent('custom')"
              >
                自定义
              </button>
              <ColorPicker
                :model-value="customAccentDraft"
                class="color-picker-palette-input"
                channels="rgb"
                output="hex-rgb"
                :allow-text-input="true"
                @click="settings.setAccent('custom')"
                @update:model-value="applyCustomAccent"
              />
            </div>
          </div>
          <FieldHints v-if="!customAccentValid" description="自定义主题色必须是 #RRGGBB。" /></div
      ></FieldRow>
    </section>
    <section class="panel-card ui-layout-shrink ui-control-border ui-content-surface ui-layout-grid ui-layout-stretch">
      <h3 class="panel-section-title">字体</h3>
      <FieldRow v-for="(row, key) in FONT_FIELDS" :key="key" :label="row[0]"
        ><div class="ui-field-actions ui-layout-stretch action-group">
          <n-select
            :value="settings[key] ?? ''"
            :options="fontOptions"
            :loading="fontsLoading"
            filterable
            size="small"
            @update:value="settings[row[2]]($event || null)"
          />
        </div>
        <template #hint><FieldHints :description="row[1]" /></template
      ></FieldRow>

      <FieldRow label="沉浸式编辑器字体"
        ><n-switch class="tool-switch" :value="settings.immersiveGameFont" @update:value="settings.setImmersiveGameFont" /><template #hint
          ><FieldHints
            description="优先从指定目录加载字体，再尝试游戏原版字体，最后使用界面字体。位图字体缺字时，以英文问号代替。" /></template
      ></FieldRow>
      <FieldRow label="沉浸式字体路径">
        <div class="ui-field-actions ui-layout-stretch action-group">
          <n-input :value="settings.immersiveFontDirectory ?? ''" size="small" placeholder="使用游戏原版字体目录" readonly />
          <n-button size="small" @click="pickImmersiveFontDirectory">选择目录</n-button>
          <n-button v-if="settings.immersiveFontDirectory" size="small" quaternary @click="settings.setImmersiveFontDirectory(null)"
            >清除</n-button
          >
        </div>
        <template #hint><FieldHints description="请选择存放 .fnt 文件和配套图片的文件夹，文件名须与游戏中的一致。" /></template>
      </FieldRow>
    </section>
    <section class="panel-card ui-layout-shrink ui-control-border ui-content-surface ui-layout-grid ui-layout-stretch">
      <h3 class="panel-section-title">编辑</h3>
      <FieldRow label="引用字段输入方式"
        ><n-switch
          class="tool-switch"
          :value="settings.editMode === 'smart'"
          @update:value="settings.setEditMode($event ? 'smart' : 'plain')"
        >
          <template #checked>增强控件</template>
          <template #unchecked>纯文本</template> </n-switch
        ><template #hint
          ><FieldHints description="选择增强控件时，可以从列表中选择武器、图片等。选择纯文本时，直接填写 ID 或路径。" /></template
      ></FieldRow>
      <FieldRow label="展开字段说明">
        <n-switch class="tool-switch" :value="settings.expandFieldDescriptions" @update:value="settings.setExpandFieldDescriptions" />
        <template #hint>
          <FieldHints description="开启后在字段旁显示说明。关闭后，鼠标悬停时才显示。" />
        </template>
      </FieldRow>
      <FieldRow label="允许编辑原版">
        <n-switch class="tool-switch" :value="settings.allowCoreEditing" @update:value="settings.setAllowCoreEditing" />
        <template #hint>
          <FieldHints description="允许写入 Starsector 原版内容。" warning="修改原版文件可能影响游戏运行，操作前请备份并谨慎修改。" />
        </template>
      </FieldRow>
      <FieldRow label="忽略编辑警告">
        <n-switch class="tool-switch" :value="settings.ignoreEditorWarnings" @update:value="settings.setIgnoreEditorWarnings" />
        <template #hint><FieldHints description="隐藏编辑警告，并跳过保存前的警告确认。" /></template>
      </FieldRow>
      <FieldRow label="保留 JSON 格式"
        ><n-switch class="tool-switch" :value="settings.preserveStructure" @update:value="settings.setPreserveStructure" /><template #hint
          ><FieldHints description="只调整修改的部分，保留其他位置的空格、制表符、换行和注释。" /></template
      ></FieldRow>
    </section>
    <section class="settings-cache-panel panel-card ui-layout-shrink ui-control-border ui-content-surface ui-layout-grid ui-layout-stretch">
      <h3 class="panel-section-title">缓存限制</h3>
      <h4 class="panel-section-title">撤销与历史</h4>
      <FieldHints description="分别设置保存文件和编辑草稿时可以撤销多少步。" />
      <FieldRow v-for="(row, key) in HISTORY_FIELDS" :key="key" :label="row[0]"
        ><n-input-number
          class="ui-field-number"
          :value="settings[key]"
          :min="1"
          :max="MAX_HISTORY_LIMIT"
          :step="1"
          :precision="0"
          @update:value="settings[row[2]]($event ?? settings[key])" /><template #hint><FieldHints :description="row[1]" /></template
      ></FieldRow>
      <h4 class="panel-section-title">图片与媒体</h4>
      <FieldHints description="设为 0 时，图片用完即释放。空间不足时优先清理最久未使用的图片。" />
      <FieldRow v-for="(row, key) in MEDIA_CACHES" :key="key" :label="row[0]">
        <div class="action-group">
          <label v-for="unit in ['entries', 'MiB'] as const" :key="unit" class="action-group">
            <n-input-number
              class="ui-field-number"
              :value="settings.cacheLimits[key][unit]"
              :min="0"
              :max="unit === 'MiB' ? 4096 : 65536"
              :precision="0"
              :step="1"
              @update:value="settings.setCacheLimit(key, unit, $event ?? settings.cacheLimits[key][unit])"
            />{{ unit === 'entries' ? '条' : 'MiB' }}
          </label>
        </div>
        <template #hint><FieldHints :description="row[1]" /></template>
      </FieldRow>
      <h4 class="panel-section-title">查询结果</h4>
      <FieldHints description="缓存查询结果可减少重复加载。设为 0 时不保留结果。" />
      <div class="settings-query-grid ui-layout-grid">
        <FieldRow v-for="(row, key) in QUERY_CACHES" :key="key" :label="row[0]">
          <label class="action-group"
            ><n-input-number
              class="ui-field-number"
              :value="settings.cacheLimits.queries[key]"
              :min="0"
              :max="65536"
              :precision="0"
              :step="1"
              @update:value="settings.setCacheLimit('queries', key, $event ?? settings.cacheLimits.queries[key])"
            />条</label
          >
          <template #hint><FieldHints :description="row[1]" /></template>
        </FieldRow>
        <FieldRow label="字体字形">
          <label class="action-group"
            ><n-input-number
              class="ui-field-number"
              :value="settings.cacheLimits.fonts.glyphEntriesPerPage"
              :min="0"
              :max="65536"
              :precision="0"
              :step="1"
              @update:value="
                settings.setCacheLimit('fonts', 'glyphEntriesPerPage', $event ?? settings.cacheLimits.fonts.glyphEntriesPerPage)
              "
            />条／图集</label
          >
          <template #hint><FieldHints description="每张原版字体图集可以缓存的彩色字形数量。正在显示的文字不计入上限。" /></template>
        </FieldRow>
      </div>
    </section>
    <section class="panel-card ui-layout-shrink ui-control-border ui-content-surface ui-layout-grid ui-layout-stretch">
      <h3 class="panel-section-title">提示时长</h3>
      <FieldHints description="单位为秒，范围 0–3600。0 表示持续显示。修改后对新出现的提示生效。" />
      <FieldRow v-for="(label, level) in TOAST_LEVELS" :key="level" :label="label">
        <label class="action-group">
          <n-input-number
            class="ui-field-number"
            :value="settings.toastDurations[level]"
            :min="0"
            :max="MAX_TOAST_DURATION"
            :step="1"
            :precision="0"
            @update:value="settings.setToastDuration(level, $event ?? settings.toastDurations[level])"
          />秒
        </label>
      </FieldRow>
      <FieldRow label="显示原版提示">
        <div class="action-group" role="group" aria-label="显示原版提示级别">
          <n-button
            v-for="(label, level) in TOAST_LEVELS"
            :key="level"
            size="small"
            :type="level"
            :tertiary="!settings.showCoreFeedback[level]"
            :aria-pressed="settings.showCoreFeedback[level]"
            @click="settings.setShowCoreFeedback(level, !settings.showCoreFeedback[level])"
            >{{ label }}</n-button
          >
        </div>
        <template #hint
          ><FieldHints description="只操作原版文件时，按所选级别显示提示。操作涉及 Mod 文件时，显示全部提示。警告和错误仍记入日志。"
        /></template>
      </FieldRow>
    </section>
    <section class="panel-card ui-layout-shrink ui-control-border ui-content-surface ui-layout-grid ui-layout-stretch">
      <h3 class="panel-section-title">配置文件</h3>
      <FieldRow label="日志输出目录"
        ><div class="ui-field-actions ui-layout-stretch action-group">
          <n-input :value="logDirectory" size="small" readonly />
          <n-button size="small" @click="pickLogDirectory">选择目录</n-button>
          <n-button v-if="settings.logDirectory" size="small" quaternary @click="restoreDefaultLogDirectory">恢复默认</n-button>
        </div></FieldRow
      >
      <FieldRow label="日志级别"
        ><div class="ui-field-actions ui-layout-stretch action-group">
          <n-select :value="settings.logLevel" :options="LOG_LEVEL_OPTIONS" size="small" @update:value="updateLogLevel" /></div
      ></FieldRow>
      <FieldRow v-for="(row, key) in LOG_FIELDS" :key="key" :label="row[0]"
        ><n-input-number
          class="ui-field-number"
          :value="settings[key]"
          :min="1"
          :max="row[2]"
          :step="1"
          :precision="0"
          @update:value="settings[row[3]]($event ?? settings[key])" /><template #hint><FieldHints :description="row[1]" /></template
      ></FieldRow>

      <FieldRow readonly label="当前日志大小"
        ><strong class="ui-emphasis">{{ formattedLogSize }}</strong></FieldRow
      >
      <FieldRow readonly label="日志状态"
        ><span
          >{{
            applicationLogError || logStatus?.recording === 'stopped'
              ? '本次运行已停止记录'
              : logStatus?.recording === 'active'
                ? '正在记录'
                : logStatus
                  ? '尚未开始记录'
                  : '尚未获取日志状态'
          }}{{ logStatus ? ` · ${logStatus.level.toUpperCase()} · 待写 ${logStatus.pending} 条` : '' }}</span
        ></FieldRow
      >
      <div class="ui-field-actions action-group">
        <n-button size="small" @click="openConfigFolderAction">打开配置目录</n-button>
        <n-button size="small" @click="refreshLogStatus">刷新日志状态</n-button>
        <n-button size="small" type="error" secondary @click="confirmResetSettings">恢复默认设置</n-button>
        <n-button size="small" type="error" secondary @click="confirmClearLog">清空日志</n-button>
      </div>
      <FieldHints
        :description="`${logPathHint}${logStatus?.dropped ? ` 未写入 ${logStatus.dropped} 条。` : ''}`"
        :warning="applicationLogError || logStatus?.lastError || ''"
      />
    </section>
    <slot name="java-analysis" />
    <section class="settings-debug-panel panel-card ui-layout-shrink ui-control-border ui-content-surface ui-layout-grid ui-layout-stretch">
      <h3 class="panel-section-title">性能调试</h3>
      <FieldRow label="性能监视">
        <n-switch class="tool-switch" :value="settings.performanceMonitorEnabled" @update:value="settings.setPerformanceMonitorEnabled" />
        <template #hint><FieldHints description="默认关闭，修改后重启应用生效。开启后自动采集，报告手动导出。" /></template>
      </FieldRow>
      <FieldRow readonly label="本次运行"
        ><span
          >{{ !monitorStatus ? '尚未获取状态' : monitorStatus.enabled ? '已开启' : '已关闭'
          }}{{ monitorStatus && monitorStatus.enabled !== settings.performanceMonitorEnabled ? ' (重启后生效)' : '' }}</span
        ></FieldRow
      >
      <FieldRow label="详细录制时长">
        <n-input-number
          v-model:value="traceSeconds"
          size="small"
          :min="1"
          :max="60"
          :step="1"
          :disabled="!monitorStatus?.enabled || !monitorStatus.traceAvailable || traceBusy"
        />
        <template #hint><FieldHints description="可录制 1–60 秒，默认 15 秒。" /></template>
      </FieldRow>
      <div class="action-group">
        <n-button size="small" @click="monitorAction('status')">刷新状态</n-button>
        <n-button size="small" :disabled="!monitorStatus?.enabled || traceBusy" @click="monitorAction('reset')">重新采集</n-button>
        <n-button size="small" :disabled="!monitorStatus?.enabled || traceBusy" @click="monitorAction('export')">导出报告</n-button>
        <n-button
          size="small"
          :disabled="!monitorStatus?.enabled || !monitorStatus.traceAvailable || traceBusy"
          @click="monitorAction('traceStart')"
          >开始录制</n-button
        >
        <n-button size="small" :disabled="monitorStatus?.traceState !== 'recording'" @click="monitorAction('traceStop')">结束录制</n-button>
      </div>
      <FieldHints
        :description="
          monitorStatus
            ? `已记录 ${monitorStatus.records} 条，已覆盖 ${monitorStatus.overwritten} 条旧记录。详细录制：${monitorStatus.traceAvailable ? TRACE_STATES[monitorStatus.traceState] : '当前系统不支持'}${monitorStatus.path ? `。报告位置：${monitorStatus.path}` : ''}`
            : ''
        "
        :warning="performanceMonitorError || monitorStatus?.traceError"
      />
    </section>
  </div>
</template>

<script setup lang="ts">
import FieldRow from '@/shared/ui/FieldRow.vue';
import FieldHints from '@/shared/ui/FieldHints.vue';
import { computed, onMounted, ref, watch } from 'vue';
import type { JsonValue, LogLevel } from '@/shared/types';
import { useSettingsStore } from '@/stores/settings.store';
import { MAX_HISTORY_LIMIT, MAX_LOG_ROTATION_SIZE_MIB, MAX_LOG_BACKUP_COUNT, MAX_TOAST_DURATION } from '@/domain/settings/rules';
import { ACCENT_PRESETS } from '@/domain/settings/theme';
import ColorPicker from '@/shared/ui/ColorPicker.vue';
import { useSettingsViewModel } from '@/app/composables/settings/use-settings-view-model';
import type { SettingsSourceChange } from '@/orchestrators/settings-persistence.orchestrator';
import type { CacheLimits } from '@/shared/types';

const props = defineProps<{ changeSource: SettingsSourceChange }>();

const TRACE_STATES = {
  idle: '未录制',
  starting: '正在准备',
  recording: '正在录制',
  finishing: '正在结束录制',
  ready: '录制完成',
  failed: '录制失败',
};
const TOAST_LEVELS = { success: '成功', info: '信息', warning: '警告', error: '错误' } as const;
const MEDIA_CACHES = {
  mediaData: ['媒体数据', '每个窗口保留的图片数据，可减少重复读取与传输。'],
  decodedImages: ['解码图片', '每个窗口保留的已解码原图，可减少重复解码。'],
  thumbnails: ['缩略图与预览图', '每个窗口缓存的缩略图和已绘制的静态预览图。'],
  backendMedia: ['共享图片缓存', '各窗口共享已读取的图片，减少重复读取和编码。'],
} satisfies Record<Exclude<keyof CacheLimits, 'queries' | 'fonts'>, [string, string]>;
const QUERY_CACHES = {
  'joint-edit-catalog': ['联合编辑列表', '保留可选项列表，减少重复加载。'],
  'joint-edit-candidate': ['联合编辑候选', '保留选项的详细信息，便于切换和预览。'],
  'csv-table-window': ['CSV 表格索引', '保留表头和行索引，便于再次打开表格。'],
  'csv-source-options': ['CSV 来源选项', '保留下拉框的来源选项，减少重复查询。'],
  'csv-row-preview': ['CSV 行预览', '保留行详情，便于再次查看。'],
  'hull-references': ['船体引用', '保留船体名称和引用选项。'],
  'entity-detail': ['条目详情', '保留规格或配置详情，便于重复访问。'],
  'entity-list': ['条目列表', '保留规格或配置列表，便于切换页面。'],
} satisfies Record<keyof CacheLimits['queries'], [string, string]>;

const LOG_LEVEL_OPTIONS: { label: string; value: LogLevel }[] = [
  { label: '详细 (DEBUG)', value: 'debug' },
  { label: '常规 (INFO)', value: 'info' },
  { label: '警告 (WARNING)', value: 'warning' },
  { label: '错误 (ERROR)', value: 'error' },
];
const FONT_FIELDS = {
  interfaceFont: ['界面字体', '选择本机已安装字体。默认字体组合为 Inter、Segoe UI、Microsoft YaHei。', 'setInterfaceFont'],
  fieldFont: [
    '字段字体',
    '用于字段键、路径、ID、代码及悬浮提示。默认字体组合为 Cascadia Mono、Consolas、Courier New、Microsoft YaHei UI、Microsoft YaHei。',
    'setFieldFont',
  ],
  textEditorFont: [
    '文本编辑器字体',
    '用于文本编辑器和代码编辑器的主编辑区。默认字体组合为 Cascadia Mono、Consolas、Courier New、Microsoft YaHei UI、Microsoft YaHei。',
    'setTextEditorFont',
  ],
  canvasEditorFont: ['画布编辑器字体', '用于画布内的文字。默认使用系统 sans-serif 字体。', 'setCanvasEditorFont'],
} as const;
const HISTORY_FIELDS = {
  fileHistoryLimit: ['文件保存历史步数', '每个 Mod 独立记录保存历史。超出新上限时，会立即删除最早的撤销记录。', 'setFileHistoryLimit'],
  editHistoryLimit: ['编辑撤销步数', '各表格和编辑器独立记录修改。超出新上限时，会立即删除最早的撤销记录。', 'setEditHistoryLimit'],
} as const;
const LOG_FIELDS = {
  logRotationSizeMiB: [
    '日志多大时备份 (MiB)',
    '达到这个大小后，下次写日志时会先备份当前文件，再新建日志文件。',
    MAX_LOG_ROTATION_SIZE_MIB,
    'setLogRotationSizeMiB',
  ],
  logBackupCount: ['日志备份份数', '减少份数后，下次备份时会删除多余的旧备份。', MAX_LOG_BACKUP_COUNT, 'setLogBackupCount'],
} as const;

function updateLogLevel(value: string) {
  const level = LOG_LEVEL_OPTIONS.find((option) => option.value === value);
  if (level) settings.setLogLevel(level.value);
}

const settings = useSettingsStore();
const customAccentDraft = ref(settings.customAccent);
const customAccentValid = ref(true);
const {
  fontOptions,
  fontsLoading,
  loadSystemFonts,
  formattedLogSize,
  logDirectory,
  logPathHint,
  logStatus,
  applicationLogError,
  pickLogDirectory,
  pickStarsectorRoot,
  changeStarsectorRoot,
  pickImmersiveFontDirectory,
  refreshLogStatus,
  openConfigFolderAction,
  restoreDefaultLogDirectory,
  confirmResetSettings,
  confirmClearLog,
  monitorStatus,
  monitorAction,
  traceSeconds,
  performanceMonitorError,
} = useSettingsViewModel(props.changeSource, () => {
  customAccentDraft.value = settings.customAccent;
  customAccentValid.value = true;
});
const traceBusy = computed(() => ['starting', 'recording', 'finishing'].includes(monitorStatus.value?.traceState ?? ''));

onMounted(() => {
  void loadSystemFonts();
  void refreshLogStatus();
  void monitorAction('status');
});

watch(
  () => settings.customAccent,
  (value) => {
    customAccentDraft.value = value;
    customAccentValid.value = true;
  },
);

function applyCustomAccent(value: JsonValue | number[] = customAccentDraft.value) {
  if (typeof value !== 'string') return;
  customAccentDraft.value = value;
  const applied = settings.setCustomAccent(value);
  customAccentValid.value = applied;
}
</script>
