<template>
  <section class="panel-card ui-layout-shrink ui-control-border ui-content-surface ui-layout-grid ui-layout-stretch">
    <h3 class="panel-section-title">Java 分析</h3>
    <FieldRow readonly label="分析组件"
      ><span v-if="snapshot?.installation === 'installed'">已安装版本 JDT {{ snapshot.jdtVersion }}</span
      ><span v-else
        >{{ installation
        }}<template v-if="snapshot">
          · 目标版本 JDT {{ snapshot.jdtVersion }} · 下载大小 {{ fileSize(snapshot.downloadBytes) }}</template
        ></span
      ></FieldRow
    >
    <FieldRow v-if="snapshot?.installedBytes" readonly label="安装占用"
      ><span>{{ fileSize(snapshot.installedBytes) }}</span></FieldRow
    >
    <FieldRow label="安装位置"
      ><div class="ui-field-actions ui-layout-stretch action-group">
        <n-input :value="snapshot?.installationPath ?? ''" size="small" readonly />
        <n-button size="small" :disabled="busy || inUse" @click="pickInstallationDirectory">选择目录</n-button>
      </div></FieldRow
    >
    <FieldRow readonly label="暂存文件"
      ><span
        >{{ fileSize(snapshot?.stagedBytes ?? 0) }}<template v-if="snapshot?.stagedBytes"> · 重试时会继续使用已校验的文件</template></span
      ></FieldRow
    >
    <FieldRow label="Java 路径"
      ><div class="ui-field-actions ui-layout-stretch action-group">
        <n-input class="ui-code" :value="customPath ?? ''" placeholder="默认使用游戏自带的 Java" size="small" readonly />
        <n-button size="small" :disabled="busy" @click="pickJava">选择文件</n-button>
        <n-button v-if="customPath" size="small" quaternary :disabled="busy" @click="restoreAutomatic">清除</n-button>
      </div>
      <template #hint
        ><FieldHints
          :description="
            customPath
              ? '清除自定义路径后，编辑器会使用游戏自带的 Java。'
              : '手动选择时需要 Java 17 或更高版本。要在编辑器中手动编译，请选择完整 JDK 中的 java.exe。'
          " /></template
    ></FieldRow>
    <FieldRow readonly label="运行状态"
      ><span>{{ snapshot?.instances ?? 0 }} 个 JVM · {{ snapshot?.projects ?? 0 }} 个项目</span></FieldRow
    >
    <FieldRow readonly label="当前操作"
      ><span
        >{{ phase }}<template v-if="snapshot?.queued"> · 排队 {{ snapshot.queued }} 项</template
        ><template v-if="snapshot?.progress">
          · {{ snapshot.progress.filesDone }}/{{ snapshot.progress.filesTotal }} 个文件 ·
          {{ fileSize(snapshot.progress.completedBytes) }}/{{ fileSize(snapshot.progress.totalBytes) }}</template
        ></span
      ></FieldRow
    >
    <FieldRow v-if="snapshot?.active && snapshot.progress" readonly label="进度"
      ><n-progress
        type="line"
        :percentage="Math.min(100, (snapshot.progress.completedBytes / Math.max(1, snapshot.progress.totalBytes)) * 100)"
        :show-indicator="false"
    /></FieldRow>
    <div class="ui-field-actions action-group">
      <n-button size="small" type="primary" :disabled="busy || inUse" @click="download">{{ installAction }}</n-button>
      <n-button size="small" :disabled="busy || !javaPath || snapshot?.installation !== 'installed'" @click="test">环境自检</n-button>
      <n-button size="small" :disabled="busy" @click="refresh">刷新状态</n-button>
      <n-button
        v-if="snapshot?.active && ['download', 'probe', 'test'].includes(snapshot.action?.kind ?? '')"
        size="small"
        :disabled="snapshot.phase === 'cancelling'"
        @click="cancel"
        >取消操作</n-button
      >
      <n-button size="small" @click="openDirectory(false)">打开安装目录</n-button>
      <n-button size="small" @click="openDirectory(true)">打开日志目录</n-button>
    </div>
    <div class="ui-field-actions action-group">
      <n-button size="small" type="error" secondary :disabled="busy || !inUse" @click="dangerous('stop')">停止全部分析</n-button>
      <n-button size="small" type="error" secondary :disabled="busy || inUse || !removable" @click="dangerous('remove')">移除组件</n-button>
    </div>
    <FieldHints description="下载中断后会保留已校验的文件。修复或移除正在使用的组件前，请先停止全部分析。" :warning="problem" />
    <details v-if="snapshot?.error" class="ui-text-wrap ui-text-small">
      <summary>查看错误详情</summary>
      <pre class="ui-code ui-text-wrap">{{ snapshot.error }}</pre>
    </details>
    <FieldHints
      v-if="snapshot?.environment"
      :description="`最近检查：Java ${snapshot.environment.version} · ${snapshot.environment.milliseconds.toFixed(0)} ms · ${snapshot.environment.released ? '测试进程已退出' : '正在运行'}`"
    />
  </section>
</template>

<script setup lang="ts">
import { fileSize } from '@/shared/lib/file-size';
import FieldRow from '@/shared/ui/FieldRow.vue';
import FieldHints from '@/shared/ui/FieldHints.vue';
import { useJavaComponentManagement } from '@/app/composables/java-analysis/use-java-component-management';
const props = defineProps<{ sessionId: string | null; gameRoot: string | null }>();
const {
  snapshot,
  javaPath,
  customPath,
  phase,
  problem,
  installation,
  installAction,
  removable,
  busy,
  inUse,
  pickInstallationDirectory,
  pickJava,
  restoreAutomatic,
  cancel,
  openDirectory,
  dangerous,
  refresh,
  download,
  test,
} = useJavaComponentManagement(() => [props.sessionId, props.gameRoot]);
</script>
