<template>
  <n-modal
    :show="true"
    preset="dialog"
    title="检查文件"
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
        <p v-if="changed" class="ui-notice" role="alert">检查期间文件或记录有变化，请重新检查。</p>
        <p v-if="page.operation === 'unsupported'" role="alert">当前版本无法读取上次的操作记录。请使用兼容的星界罗盘版本。</p>
        <template v-else-if="page.operation === 'damaged'">
          <p role="alert">上次操作的记录已损坏，无法列出受影响的文件。请先检查这个 Mod 的文件。</p>
          <p>清除后可以继续保存，不会更改文件。清除的记录无法找回。</p>
        </template>
        <template v-else>
          <p>上次操作中断。请检查哪些修改需要重新保存。确认后可以继续保存，不会更改文件。</p>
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
            aria-label="上次操作涉及的文件和文件夹"
          >
            <li v-for="file in page.files" :key="file.index">
              <strong>{{ outcome(file) }}</strong>
              <span v-if="file.directory"> · 文件夹</span>
              <p v-if="file.oldPath">
                原路径 <code class="ui-code">{{ file.oldPath }}</code>
              </p>
              <p>
                <template v-if="file.oldPath">新路径 </template><code class="ui-code">{{ file.path }}</code>
              </p>
              <p v-if="file.originalPath">
                {{ file.directory ? '原文件夹现在位于' : '原文件现在位于' }} <code class="ui-code">{{ file.originalPath }}</code>
              </p>
              <p v-if="file.stagedPath">
                {{ file.directory ? '临时文件夹' : '临时文件' }} <code class="ui-code">{{ file.stagedPath }}</code>
              </p>
              <p v-if="file.reason">{{ commandErrorCopy(file.reason) ?? '无法检查这一项，请查看详情。' }}</p>
              <details v-if="file.reason || file.beforeHash || file.afterHash || file.actualHash || file.oldActualHash">
                <summary>查看详情</summary>
                <p v-if="file.reason">
                  原因代码 <code class="ui-code">{{ file.reason }}</code>
                </p>
                <p v-if="file.beforeHash">
                  操作前的校验值 <code class="ui-code">{{ file.beforeHash }}</code>
                </p>
                <p v-if="file.afterHash">
                  预期校验值 <code class="ui-code">{{ file.afterHash }}</code>
                </p>
                <p v-if="file.actualHash">
                  当前校验值 <code class="ui-code">{{ file.actualHash }}</code>
                </p>
                <p v-if="file.oldActualHash">
                  原路径下的校验值 <code class="ui-code">{{ file.oldActualHash }}</code>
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
          >{{ page.operation === 'damaged' ? '清除记录并恢复保存' : '我已检查，恢复保存' }}</n-button
        >
      </div>
    </template>
  </n-modal>
</template>
<script setup lang="ts">
import { useWriteRecoveryReview } from '@/app/composables/use-write-recovery';
import { commandErrorCopy } from '@/shared/lib/error-messages';
import type { WriteRecoveryFile } from '@/shared/types';

const props = defineProps<{ modRoot: string }>();
const { page, previous, changed, problem, busy, refresh, next, back, close, confirm } = useWriteRecoveryReview(props.modRoot);
const operations = { write: '修改文件', undo: '撤销', redo: '重做', damaged: '记录损坏', unsupported: '记录版本不兼容' };
const states = {
  after: '符合预期',
  before: '保持原状',
  unchanged: '前后相同',
  changed: '已有其他改动',
  intermediate: '只完成了一部分',
  unknown: '无法判断',
};

function outcome(file: WriteRecoveryFile) {
  if (file.state !== 'before' && file.state !== 'after') return states[file.state];
  const done = file.state === 'after';
  if (file.afterHash === null) return done ? '已删除' : '未删除';
  if (file.beforeHash === null) return done ? '已创建' : '未创建';
  if (file.oldPath) {
    if (!done) return '仍在原路径';
    const change =
      file.path.slice(0, file.path.lastIndexOf('/') + 1) === file.oldPath.slice(0, file.oldPath.lastIndexOf('/') + 1)
        ? '已改名'
        : '已移至新路径';
    return file.beforeHash === file.afterHash ? change : change + '，内容已更新';
  }
  return done ? '已更新' : '未更新';
}
</script>
