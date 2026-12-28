<template>
  <n-modal
    :show="true"
    preset="dialog"
    title="核对中断写入"
    :show-icon="false"
    class="app-dialog"
    :closable="busy !== 'acknowledging'"
    :mask-closable="busy !== 'acknowledging'"
    :close-on-esc="busy !== 'acknowledging'"
    @update:show="!$event && close()"
  >
    <div class="dialog-body ui-text-small">
      <p>
        <code class="ui-code">{{ modRoot }}</code>
      </p>
      <div class="action-group">
        <n-button size="small" :disabled="!!busy" :loading="busy === 'reading'" @click="refresh">刷新</n-button>
        <span v-if="page" class="ui-text-soft"
          >{{ operations[page.operation]
          }}<template v-if="page.startedAtMs !== null"> · {{ new Date(page.startedAtMs).toLocaleString() }}</template></span
        >
      </div>
      <p v-if="problem" role="alert">{{ problem }}</p>
      <template v-if="page">
        <p v-if="changed" class="ui-notice" role="alert">文件或记录已变化，请重新核对当前结果。</p>
        <p v-if="page.operation === 'unsupported'" role="alert">当前版本无法读取该记录。请使用兼容的星界罗盘版本核对后再继续写入。</p>
        <template v-else-if="page.operation === 'damaged'">
          <p role="alert">中断记录损坏，无法列出受影响的文件。请先自行检查这个 Mod 的内容。</p>
          <p>清除后将无法再次查看这条记录。确认只会解除写入暂停，保留当前文件，也保留原件和暂存内容。</p>
        </template>
        <template v-else>
          <p>这个 Mod 暂停写入，仍可查看文件。确认只会解除写入暂停，保留当前文件，也保留原件和暂存内容。需要补写的内容请另行提交。</p>
          <div class="action-group" role="status">
            <strong>共 {{ page.summary.total }} 项</strong>
            <span v-for="(label, state) in states" :key="state">{{ label }} {{ page.summary[state] }}</span>
          </div>
          <div v-if="previous.length || page.nextOffset !== null" class="action-group">
            <n-button size="tiny" :disabled="!!busy || !previous.length" @click="back">上一页</n-button>
            <span>第 {{ page.offset + 1 }} 至 {{ page.offset + page.files.length }} 项</span>
            <n-button size="tiny" :disabled="!!busy || page.nextOffset === null" @click="next">下一页</n-button>
          </div>
          <ol
            :key="page.reviewId + ':' + page.offset"
            :start="page.offset + 1"
            class="recovery-files ui-content-scroll ui-control-border"
            tabindex="0"
            aria-label="中断写入的文件和目录"
          >
            <li v-for="file in page.files" :key="file.index">
              <strong>{{ states[file.state] }}</strong>
              <span v-if="file.directory"> · 目录</span>
              <p v-if="file.oldPath">
                原路径 <code class="ui-code">{{ file.oldPath }}</code>
              </p>
              <p>
                <template v-if="file.oldPath">新路径 </template><code class="ui-code">{{ file.path }}</code>
              </p>
              <p v-if="file.originalPath">
                移交的原件 <code class="ui-code">{{ file.originalPath }}</code>
              </p>
              <p v-if="file.stagedPath">
                暂存位置 <code class="ui-code">{{ file.stagedPath }}</code>
              </p>
              <p v-if="file.reason">
                {{ commandErrorCopy(file.reason) }} <code class="ui-code ui-text-muted">{{ file.reason }}</code>
              </p>
              <details v-if="file.beforeHash || file.afterHash || file.actualHash || file.oldActualHash">
                <summary>查看校验值</summary>
                <p v-if="file.beforeHash">
                  写入前 <code class="ui-code">{{ file.beforeHash }}</code>
                </p>
                <p v-if="file.afterHash">
                  计划写入 <code class="ui-code">{{ file.afterHash }}</code>
                </p>
                <p v-if="file.actualHash">
                  当前 <code class="ui-code">{{ file.actualHash }}</code>
                </p>
                <p v-if="file.oldActualHash">
                  原路径当前 <code class="ui-code">{{ file.oldActualHash }}</code>
                </p>
              </details>
            </li>
          </ol>
        </template>
      </template>
    </div>
    <template #action>
      <div class="action-group">
        <n-button :disabled="busy === 'acknowledging'" @click="close">暂不处理</n-button>
        <n-button
          v-if="page && page.operation !== 'unsupported'"
          :type="page.operation === 'damaged' ? 'error' : 'primary'"
          :disabled="!!busy"
          :loading="busy === 'acknowledging'"
          @click="confirm"
          >{{ page.operation === 'damaged' ? '清除损坏记录并允许写入' : '已核对，允许写入' }}</n-button
        >
      </div>
    </template>
  </n-modal>
</template>
<script setup lang="ts">
import { useWriteRecoveryReview } from '@/app/composables/use-write-recovery';
import { commandErrorCopy } from '@/shared/lib/error-messages';

const props = defineProps<{ modRoot: string }>();
const { page, previous, changed, problem, busy, refresh, next, back, close, confirm } = useWriteRecoveryReview(props.modRoot);
const operations = { write: '写入', undo: '撤销', redo: '重做', damaged: '记录损坏', unsupported: '记录版本不兼容' };
const states = {
  after: '已写入',
  before: '未写入',
  unchanged: '内容相同',
  changed: '已有其他改动',
  intermediate: '中间状态',
  unknown: '无法判断',
};
</script>
