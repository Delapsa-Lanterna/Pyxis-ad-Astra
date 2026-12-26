import { onScopeDispose, ref, watch } from 'vue';
import { compositionPath, compositionPosition } from '@/domain/json-composition';
import { openCodeEditor } from '@/services/code-editor.service';
import type { AppFeedback, JsonComposition, ModSaveTarget, RowData } from '@/shared/types';
import { prepareCodeSave } from './code-save';

interface FormSource {
  owner: ModSaveTarget;
  path: string;
  savePath?: string;
  field: string[];
  dirty: boolean;
  local?: RowData;
  composition?: JsonComposition;
}

export function useFormSource(identity: () => string | null, read: (path: string[]) => FormSource, feedback: AppFeedback) {
  let field = '',
    revision = 0;
  const opening = ref(false);
  onScopeDispose(() => revision++);
  watch(
    identity,
    () => {
      revision++;
      field = '';
    },
    { flush: 'sync' },
  );
  function track(event: Event) {
    const focused = (event.target as Element).closest<HTMLElement>('[data-field-path]')?.dataset.fieldPath;
    if (focused) field = focused;
  }
  async function open() {
    const id = identity();
    if (!id || opening.value) return;
    const request = revision,
      keys = compositionPath(field);
    const first = read(keys);
    const { sessionId, modRoot } = first.owner;
    opening.value = true;
    try {
      if (
        !(await prepareCodeSave({ sessionId, modRoot }, { purpose: 'navigate', paths: [first.savePath ?? first.path] })) ||
        request !== revision
      )
        return;
      const target = read(keys);
      if (target.dirty || target.path !== first.path) {
        feedback.info('配置已变化，请重新定位原文');
        return;
      }
      const position =
        target.local && target.field.length
          ? compositionPosition(target.local, target.composition, target.field)
          : { source: null, path: target.field };
      if (!position) feedback.info('这个字段没有对应的原文，已选择当前配置文件');
      await openCodeEditor({
        sessionId,
        modRoot,
        files: [],
        configuration: { path: position?.source?.path ?? target.path, field: position?.path ?? [], readOnly: !!position?.source },
      });
    } catch (error) {
      if (request === revision) feedback.error(error, '打开配置原文失败', { paths: [first.path] });
    } finally {
      opening.value = false;
    }
  }
  return { track, open, opening };
}
