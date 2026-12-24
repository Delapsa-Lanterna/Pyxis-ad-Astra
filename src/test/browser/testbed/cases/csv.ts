import { nextTick } from 'vue';
import { settleSavedContent } from '@/orchestrators/project-sync.orchestrator';
import { useProjectSyncStore } from '@/stores/project-sync.store';
import { recordAssertion } from './operations';
import type { createBrowserHost } from '../../host';
import type { Assertion } from '../../contracts';
import { settled, until } from '../../timing';

export async function exerciseCsv(
  host: ReturnType<typeof createBrowserHost>,
  element: HTMLElement,
  assertions: Assertion[],
  metrics: Record<string, number>,
) {
  const activate = performance.now();
  element
    .querySelector<HTMLElement>('.csv-grid-row[data-row-key="ships:row:1"] [data-column-key="name"]')!
    .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  await until(() => Boolean(document.querySelector('.csv-cell-editor input,.csv-cell-text-editor textarea')), 'CSV 活动输入');
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>('.csv-cell-editor input,.csv-cell-text-editor textarea')!;
  metrics.activate = performance.now() - activate;
  const value = input.value + '_audit',
    began = performance.now();
  Object.getOwnPropertyDescriptor(
    input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
    'value',
  )!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await nextTick();
  input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
  await settled();
  metrics.input = performance.now() - began;
  const commit = host.model.saveCount,
    saved = performance.now();
  await host.save();
  metrics.save = performance.now() - saved;
  await settleSavedContent(host.model.manifest.modRoot);
  metrics.saveAccepted = performance.now() - saved;
  const table = host.tables.getCsvModState(host.model.manifest.modRoot)!.documents.ships;
  recordAssertion(assertions, '保存回执', host.model.saveCount - commit, 1);
  recordAssertion(assertions, '保存值', String(host.model.rows[1]!.data.name), value);
  recordAssertion(assertions, '保存后待接纳任务', useProjectSyncStore().pending.length, 0);
  recordAssertion(assertions, '当前表已接纳保存值', String(table.baselineRows['ships:row:1']!.data.name), value);
  await host.open(host.model, host.model.monitor.enabled);
  await settled();
  await until(() => element.textContent!.includes(value), 'CSV 保存后重新读取');
  recordAssertion(assertions, '重新打开显示保存值', element.textContent!.includes(value), true);
}
