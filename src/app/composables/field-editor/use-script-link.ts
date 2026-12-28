import { AppError } from '@/shared/lib/errors';
import { onScopeDispose, ref } from 'vue';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { openCodeEditor } from '@/services/code-editor.service';
import type { AppFeedback, CodeScriptRequest } from '@/shared/types';
import type { FieldEditorContext } from '@/domain/field-editor/field-editor-context';

type Owner = Pick<FieldEditorContext, 'sessionId' | 'modRoot'>;

export const scriptTemplates: ReadonlyMap<string, CodeScriptRequest['template']> = new Map<string, CodeScriptRequest['template']>([
  ['file.modPlugin', 'modPlugin'],
  ['statsScript', 'system'],
  ['aiScript', 'systemAI'],
  ['everyFrameEffect', 'weapon'],
  ['beamEffect', 'beam'],
  ['onHitEffect', 'onHit'],
  ['onFireEffect', 'onFire'],
]);

export function useScriptLink(feedback: AppFeedback = useAppFeedback()) {
  return ({ sessionId, modRoot }: Owner, javaType: string) => {
    void openCodeEditor({ sessionId, modRoot, files: [], javaType }).catch((error) => feedback.error(error, '打开 Java 类失败'));
  };
}

export function useScriptCreation(feedback: AppFeedback = useAppFeedback()) {
  const creating = ref(false);
  let disposed = false;
  onScopeDispose(() => {
    disposed = true;
  });
  async function create({ sessionId, modRoot }: Owner, script: CodeScriptRequest, accept: (name: string) => boolean) {
    if (creating.value || disposed) return;
    creating.value = true;
    try {
      const [created] = await openCodeEditor({ sessionId, modRoot, files: [], script });
      if (!created) return;
      if (created.diagnostic) throw created.diagnostic;
      if (!created.javaType) throw new AppError('脚本已创建，但未能取得类名。请检查脚本并手动关联');
      const name = created.javaType;
      if (disposed || !accept(name)) feedback.info('已创建 ' + name + '，原字段已变化，请手动关联', { paths: [created.path] });
      else feedback.success('已将 ' + name + ' 填入配置，保存后生效');
    } catch (error) {
      feedback.error(error, '创建并关联 Java 脚本失败');
    } finally {
      creating.value = false;
    }
  }
  return { creating, create };
}
