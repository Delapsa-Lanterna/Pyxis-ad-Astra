import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { openCodeEditor } from '@/services/code-editor.service';
import type { AppFeedback } from '@/shared/types';
import type { FieldEditorContext } from '@/domain/field-editor/field-editor-context';

export function useScriptLink(feedback: AppFeedback = useAppFeedback()) {
  return ({ sessionId, modRoot }: Pick<FieldEditorContext, 'sessionId' | 'modRoot'>, javaType: string) => {
    void openCodeEditor({ sessionId, modRoot, files: [], javaType }).catch((error) => feedback.error(error, '打开 Java 类失败'));
  };
}
