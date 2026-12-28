import { ref, watch, type Ref } from 'vue';
import { prepareJsonSourceRecovery } from '@/services/json-recovery.service';
import { recreateJsonSources } from '@/services/json-recovery.service';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { createJsonDocument } from '@/domain/json-document';
import { jsonRecoveryValue, jsonDocumentOrigin, type ConfigDocumentTarget } from '@/domain/json-editor/json-document-definitions';
import type { JsonDocumentSnapshot, JsonDocumentWriter } from './json-document-capabilities';
import type { DocumentSaveResult } from '@/shared/runtime/document-editor';
import type { AppFeedback, JsonRecoveryPlan } from '@/shared/types';

export function useJsonSourceRecovery(options: {
  feedback: AppFeedback;
  session: {
    currentTarget: Readonly<Ref<ConfigDocumentTarget | null>>;
    currentTargetKey: Readonly<Ref<string | null>>;
    baselineSnapshot: Readonly<Ref<JsonDocumentSnapshot>>;
  };
  active: Readonly<Ref<boolean>>;
  save: (write: JsonDocumentWriter) => Promise<DocumentSaveResult>;
}) {
  const { session, feedback } = options,
    reads = useQueryReadOwner();
  const reading = ref(0);
  async function refresh(accept?: (value: JsonRecoveryPlan) => void): Promise<JsonRecoveryPlan | null> {
    let plan: JsonRecoveryPlan | null = null;
    const target = session.currentTarget.value!;
    const request = { sessionId: target.sessionId, modRoot: target.modRoot, origin: jsonDocumentOrigin(target) };
    reading.value++;
    try {
      await reads.consume('recovery', request, (signal) => prepareJsonSourceRecovery(request, signal), {
        ready: (value) => {
          plan = value;
          accept?.(value);
        },
      });
      return plan;
    } finally {
      reading.value--;
    }
  }
  async function recreate() {
    try {
      return (
        (
          await options.save(async (_target, _draft, _versions, _original, _capture, request) => {
            const prepared = await refresh();
            if (!prepared?.missingPaths.length) return;
            const items = prepared.missingPaths.map((path) => {
              if (path === 'data/missions/mission_list.csv' || path === 'data/world/factions/factions.csv')
                return (prepared.currentSources.index ? '补回列表中的记录' : '重新创建列表文件，只补回当前这一项') + '\n' + path;
              return '重新创建文件\n' + path;
            });
            const choice = await feedback.choose({
              title: '补回缺失内容？',
              content: '将使用上次读取的内容。未保存的修改会留在编辑器中，需要另行保存。\n\n' + items.join('\n\n'),
              choices: [{ label: '补回', value: 'recreate', type: 'primary' }],
              cancelText: '返回编辑',
            });
            if (choice !== 'recreate') return;
            const baseline = session.baselineSnapshot.value;
            const key = baseline.target.kind === 'mission' ? 'descriptor' : 'file';
            const result = await recreateJsonSources(
              {
                ...prepared.request,
                plan: prepared,
                baseline: baseline.value,
                originals: { [key]: baseline.meta.document },
                documents: { [key]: createJsonDocument(baseline.meta.document).capture('expanded').request },
              },
              request,
            );
            const actual = result.content!.value;
            return {
              ...baseline,
              value: jsonRecoveryValue(baseline.target, actual, baseline.value),
              baseVersions: result.baseVersions,
              requestId: result.requestId,
              meta: {
                ...baseline.meta,
                document: actual.documents[key]!,
                nexerelin: actual.documents.nexerelin,
                receipt: result,
                resources: actual.resourceRefs,
                composition: actual.composition ?? undefined,
                recovery: actual,
              },
            };
          })
        ).status === 'saved'
      );
    } catch (error) {
      feedback.error(error, '补回缺失内容失败');
      return false;
    }
  }
  watch(
    options.active,
    (enabled) => {
      if (!enabled) reads.revoke();
    },
    { flush: 'sync' },
  );
  watch(session.currentTargetKey, () => reads.revoke(), { flush: 'sync' });
  return { refresh, recreate, reading };
}
