import { computed, shallowRef, watch } from 'vue';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { locateCodeRecord } from '@/services/code-editor.service';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import { AppError, errorDiagnosticOf } from '@/shared/lib/errors';
import type { ScriptUse } from './code-script-uses';
import { scanInputs, type ScanHost } from './use-code-scan';

export function gameRecordFile(file: string) {
  return /\.(?:ship|skin|variant|wpn|proj|skill|system|faction|csv)$/i.test(file);
}

function configurationFile(file: string) {
  return /\.(?:wpn|proj|skill|system|csv|json)$/i.test(file);
}

/** The references panel and API browser share one index. Release authored drafts with the last reader. */
export function useCodeConfiguration(host: ScanHost) {
  const owner = useQueryReadOwner();
  const readers = shallowRef(0);
  const index = shallowRef<Map<string, ScriptUse[]>>();
  const pending = shallowRef(false);
  const problems = shallowRef<string[]>([]);
  const inputs = scanInputs(host, configurationFile);
  const active = computed(() => (readers.value > 0 ? inputs.value : null));
  let timer: ReturnType<typeof setTimeout> | undefined;
  function refresh() {
    clearTimeout(timer);
    owner.revoke();
    const sources = host.project.sources.value;
    index.value = undefined;
    pending.value = !!active.value && !!sources;
    problems.value = [];
    if (!active.value || !sources) return;
    owner.schedule(
      'scripts',
      () =>
        void owner.consume(
          'scripts',
          sources,
          async (signal) => {
            const { collectScriptUses } = await import('./code-configuration');
            return collectScriptUses(host, sources, signal, configurationFile);
          },
          {
            ready(result) {
              index.value = result.byName;
              problems.value = result.problems;
            },
            error(error) {
              problems.value = [errorDiagnosticOf(error).message];
            },
            settled() {
              pending.value = false;
            },
          },
        ),
    );
  }
  watch(
    active,
    (next, previous, onCleanup) => {
      if (!next || !previous) refresh();
      else {
        owner.revoke();
        index.value = undefined;
        problems.value = [];
        pending.value = true;
        timer = setTimeout(refresh, 160);
        onCleanup(() => clearTimeout(timer));
      }
    },
    { flush: 'sync' },
  );
  function retain() {
    readers.value++;
    return () => {
      readers.value--;
    };
  }
  return { index, pending, problems, retain, refresh };
}

export async function locateConfiguration(record: ScriptUse['record'], field: string, visit: ReturnType<typeof useJavaEditor>['visit']) {
  if (record.draft) {
    const range = record.draft.range(field);
    if (!range) throw new AppError('原文已变化，请重新查找字段 ' + field);
    await visit({ file: record.draft.file, range });
  } else await locateCodeRecord(record.source.sessionId, record.target, field);
}
