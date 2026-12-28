<template>
  <div
    v-if="failedCount || blockedCount || committedCount || externalCount || sourceCount || scanningSources"
    class="ui-notice"
    role="status"
  >
    <div v-if="blockedCount">有 {{ blockedCount }} 项操作中断，请检查下方文件后重试。</div>
    <div v-if="committedCount">有 {{ committedCount }} 项操作已更改文件。重试只会继续未完成的步骤。</div>
    <div v-if="failedCount">文件已更改，{{ failedCount }} 项内容未能刷新。</div>
    <div v-if="externalCount">有 {{ externalCount }} 项外部修改未能显示。</div>
    <div v-if="sourceCount">未能跟踪 {{ sourceCount }} 个目录的文件变化。</div>
    <div v-if="scanningSources">正在重新检查 {{ scanningSources }} 个目录。</div>
    <div v-for="issue in issues" :key="issue.id">
      <div>{{ issue.path }}：{{ issue.message }}</div>
      <details>
        <summary>查看详情</summary>
        <pre class="ui-code">{{ issue.diagnostic }}</pre>
      </details>
    </div>
    <n-button size="small" :loading="retrying" @click="retry">重试</n-button>
  </div>
</template>
<script setup lang="ts">
import { useProjectSyncViewModel } from '@/app/composables/use-project-sync-view-model';
const { failedCount, externalCount, sourceCount, scanningSources, blockedCount, committedCount, issues, retrying, retry } =
  useProjectSyncViewModel();
</script>
