import { watch } from 'vue';
import { writeTextContent } from '@/shared/runtime/text-document';
import { errorDiagnosticOf } from '@/shared/lib/errors';
import type { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import type { useCodeCatalog } from './use-code-catalog';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';

export function useCodeSnapshots(
  host: ReturnType<typeof useTextFiles>,
  catalog: ReturnType<typeof useCodeCatalog>,
  analysis: Pick<ReturnType<typeof useJavaEditor>, 'supports'>,
) {
  watch(catalog.generation, async (generation, _, onCleanup) => {
    let current = true;
    onCleanup(() => {
      current = false;
    });
    for (const file of [...host.documents]) {
      if (!current || catalog.generation.value !== generation) return;
      if (!file.readOnly || analysis.supports(file) || !host.documents.includes(file)) continue;
      const path = file.path.value;
      if (!catalog.reference(path)) {
        await host.closeSnapshot(path);
        continue;
      }
      try {
        const source = await catalog.readReference(path);
        if (current && host.documents.includes(file) && catalog.generation.value === generation) {
          if (source !== writeTextContent(file.document.content.value)) file.acceptSnapshot(source);
          file.problem.value = null;
        }
      } catch (error) {
        if (current && host.documents.includes(file) && catalog.generation.value === generation)
          file.problem.value = errorDiagnosticOf(error);
      }
    }
  });
}
