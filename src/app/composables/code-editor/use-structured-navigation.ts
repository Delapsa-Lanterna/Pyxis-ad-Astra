import { computed, ref, type Ref } from 'vue';
import { locateCodeRecord } from '@/services/code-editor.service';
import { AppError } from '@/shared/lib/errors';
import { sourceOffset } from '@/shared/runtime/text-content';
import { codeDocumentLocation, structuredEditorLabel } from './code-document-location';
import { prepareCodeSave } from './code-save';
import type { useCodeLanguage } from './use-code-language';
import type { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';

export function useStructuredNavigation(
  host: Pick<ReturnType<typeof useTextFiles>, 'active' | 'isDisposed' | 'modified'>,
  language: ReturnType<typeof useCodeLanguage>,
  overview: Readonly<Ref<boolean>>,
) {
  const busy = ref(false);
  const entry = computed<{ file: string; label: string } | undefined>((previous) => {
    if (overview.value) return;
    const doc = language.snapshot.value;
    if (!doc) return language.pending.value && previous?.file === language.input.value?.file ? previous : undefined;
    const label = structuredEditorLabel(doc);
    return label ? { file: doc.file, label } : undefined;
  });
  const button = computed(() => entry.value?.label);
  const title = computed(() => (button.value ? '在' + button.value + '编辑器中打开' : undefined));
  async function open() {
    const file = host.active.value;
    if (!file || busy.value || !button.value || file.document.composing) return;
    const path = file.path.value;
    const current = () => !host.isDisposed() && !overview.value && host.active.value === file && file.path.value === path;
    const content = file.document.content.value;
    const offset = sourceOffset(content, file.document.state.value.selection.main.head);
    const checkSource = () => {
      if (file.problem.value || file.pendingPath.value || file.session.hasPendingExternalValue.value)
        throw new AppError('请先处理当前文件的路径或外部变化');
    };
    busy.value = true;
    try {
      const doc = await language.read();
      if (!current() || !doc || doc.content !== content) return;
      checkSource();
      const location = codeDocumentLocation(doc, offset);
      if (!doc.readOnly) {
        const { sessionId, modRoot } = doc.root;
        if (!(await prepareCodeSave({ sessionId: sessionId!, modRoot }, { purpose: 'navigate', paths: [path] }))) return;
      }
      if (!current()) return;
      const accepted = await language.read();
      if (!current()) return;
      checkSource();
      if (!accepted || accepted.root.sessionId !== doc.root.sessionId || accepted.text !== doc.text || host.modified(file))
        throw new AppError('文件内容或来源已变化，请核对后重新定位');
      const target = await location.resolve();
      if (!current() || language.snapshot.value !== accepted) return;
      checkSource();
      await locateCodeRecord(accepted.root.sessionId, target, location.field);
    } finally {
      busy.value = false;
    }
  }
  return { button, title, busy, open };
}
