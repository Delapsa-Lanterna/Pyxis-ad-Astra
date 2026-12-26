import {
  pickedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionInfo,
} from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { normalizeRelPath } from '@/shared/lib/paths';
import { gameLabel, type GameCatalog, type GameChoice, type GameTarget } from './code-game-catalog';

export interface GameValue {
  target: GameTarget;
  value: string;
}

export function describeChoice(target: GameTarget, item: GameChoice) {
  const record = item.record;
  const label = item.label === item.id ? item.id : item.label + ' · ' + item.id;
  return [
    gameLabel(target) + ' · ' + label,
    item.summary,
    '来源 · ' + item.owner.label,
    record ? (item.owner === record.source ? '' : record.source.label + ' · ') + record.relative + (record.draft ? ' · 本窗草稿' : '') : '',
    item.covered.length ? '覆盖 · ' + item.covered.join('、') : '',
  ]
    .filter(Boolean)
    .join('\n');
}

// A cursor inside the literal filters by the prefix but replaces the entire value.
export function gamePrefix(context: CompletionContext, value: string, from: number, to: number) {
  return context.pos === to ? value : context.state.sliceDoc(from, context.pos).replace(/\\(["\\])/g, '$1');
}

export function gameOptions(
  context: CompletionContext,
  catalog: GameCatalog,
  target: GameTarget,
  prefix: string,
  from: number,
  to: number,
  info: (item: GameChoice) => CompletionInfo,
  current: () => boolean,
  encode: (id: string) => string,
): CompletionResult | null {
  const texture = target === 'texture';
  const needle = (texture ? normalizeRelPath(prefix).split('/').at(-1)! : prefix).toLowerCase();
  const ranked: GameChoice[][] = [[], [], [], []];
  for (const item of catalog.choices.values()) {
    const label = texture ? item.id.replace(/\/$/, '').split('/').at(-1)! : item.id;
    const id = label.toLowerCase();
    const name = item.label.toLowerCase();
    const rank =
      !needle || id === needle
        ? 0
        : id.startsWith(needle)
          ? 1
          : name.startsWith(needle)
            ? 2
            : id.includes(needle) || name.includes(needle) || item.owner.label.toLowerCase().includes(needle)
              ? 3
              : -1;
    if (rank >= 0) ranked[rank]!.push(item);
  }
  const options: Completion[] = [];
  for (const list of ranked)
    for (const item of list) {
      const folder = texture && item.id.endsWith('/');
      options.push({
        label: item.id,
        displayLabel: texture ? item.id.replace(/.*\/([^/]+\/?)$/, '$1') : item.id,
        detail: [!texture && item.label !== item.id ? item.label : '', item.summary, item.owner.label].filter(Boolean).join(' · '),
        type: texture ? (folder ? 'folder' : 'file') : 'constant',
        info: () => (current() ? info(item) : null),
        apply(view, selected, start, end) {
          if (!current() || view.state.doc !== context.state.doc || view.state.readOnly) return;
          const insert = encode(item.id);
          view.dispatch({
            changes: { from: start, to: end, insert },
            selection: { anchor: start + insert.length },
            annotations: [pickedCompletion.of(selected), isolateHistory.of('full')],
            scrollIntoView: true,
            userEvent: 'input.complete',
          });
        },
      });
    }
  return options.length ? { from, to, options, filter: false } : null;
}
