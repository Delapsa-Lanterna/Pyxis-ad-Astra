import { errorDiagnosticOf } from '@/shared/lib/errors';
import { finishCodeEditorOpen, subscribeCodeEditor } from '@/services/code-editor.service';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import type { CodeEditorDelivery, CodeScriptRequest, CodeEditorResult } from '@/shared/types';
import type { TextFiles } from '@/app/composables/text-file-editing/text-files';

export function useCodeFileRequests(
  host: TextFiles,
  ready: Promise<unknown>,
  openType: (name: string) => Promise<void>,
  createScript: (request: CodeScriptRequest) => Promise<CodeEditorResult[]>,
  openConfiguration: (request: NonNullable<CodeEditorDelivery['configuration']>) => Promise<void>,
) {
  const feedback = useAppFeedback(),
    deliveries = new Set<string>();
  return ready.then(async () => {
    if (host.isDisposed()) return;
    await subscribeCodeEditor((message) => {
      if (host.isDisposed() || deliveries.has(message.key)) return;
      deliveries.add(message.key);
      void host
        .openFiles(message.files)
        .then(async (results) => {
          if (!host.isDisposed() && message.script) return createScript(message.script);
          if (!host.isDisposed() && message.configuration) await openConfiguration(message.configuration);
          if (!host.isDisposed() && message.javaType) await openType(message.javaType);
          return results;
        })
        .then(
          async (results) => {
            if (!host.isDisposed()) await finishCodeEditorOpen(message.key, results);
          },
          async (error) => {
            if (!host.isDisposed()) await finishCodeEditorOpen(message.key, [], errorDiagnosticOf(error));
          },
        )
        .catch((error) => {
          if (!host.isDisposed()) feedback.error(error, '打开文件失败');
        })
        .finally(() => deliveries.delete(message.key));
    });
  });
}
