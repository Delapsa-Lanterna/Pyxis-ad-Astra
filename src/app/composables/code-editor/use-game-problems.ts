import { shallowRef, watch, type Ref } from 'vue';
import { errorDiagnosticOf } from '@/shared/lib/errors';
import { displayOffset, type TextContent } from '@/shared/runtime/text-document';
import type { CodeProblem } from './use-code-problems';
import type { useGameCatalog } from './use-game-catalog';
import type { GameValue } from './code-game-completion';
import { catalogKey, gameChoiceProblem, gameKey, gameLabel } from './code-game-catalog';

type Catalog = ReturnType<typeof useGameCatalog>;
export interface GameCheck extends GameValue {
  range: { start: number; end: number };
}
export interface GameCheckSource {
  file: string;
  version: number;
  content: TextContent;
  references: GameCheck[];
}
export function sourceIssue(
  source: Omit<GameCheckSource, 'references'>,
  range: GameCheck['range'],
  severity: string,
  message: string,
): CodeProblem {
  const { file, version, content } = source;
  const position = displayOffset(content, range.start);
  const line = content.text.lineAt(position);
  return { file, version, ...range, line: line.number, column: position - line.from + 1, severity, message };
}

export async function checkGameReferences(source: GameCheckSource, read: Catalog['read'], current: () => boolean) {
  const groups = new Map<string, GameCheck[]>();
  const issues: CodeProblem[] = [];
  for (const item of source.references) {
    if (!item.value || item.method === 'doesVariantExist') continue;
    // The image directory is authoritative only for its supported file formats.
    if (item.target === 'texture' && !/\.(?:png|jpg|jpeg|gif)$/.test(item.value)) continue;
    const key = catalogKey(item.target, item.value);
    if (key === null) continue;
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  const pending = groups.values();
  async function check() {
    while (current()) {
      const list = pending.next().value;
      if (!list) return;
      const first = list[0]!;
      const { target } = first;
      const label = gameLabel(target);
      try {
        const data = await read(target, first.value);
        if (!current() || !data) continue;
        if (!data.complete) {
          if (data.problems.length)
            issues.push(sourceIssue(source, first.range, 'info', label + '引用检查不完整 · ' + data.problems.join('\n')));
          continue;
        }
        for (const item of list) {
          const id = gameKey(target, item.value);
          const choice = data.choices.get(id);
          if (choice) {
            const problem = gameChoiceProblem(item.method, choice);
            if (problem) issues.push(sourceIssue(source, item.range, 'warning', problem));
          } else if (!data.unlisted?.has(id)) {
            issues.push(sourceIssue(source, item.range, 'warning', '当前来源中找不到' + label + ' · ' + item.value));
          }
        }
      } catch (error) {
        if (current()) issues.push(sourceIssue(source, first.range, 'info', label + '引用检查失败 · ' + errorDiagnosticOf(error).message));
      }
    }
  }
  // Requests share the same catalogs with foreground completion. Drop unstarted work on every edit.
  await Promise.all([check(), check()]);
  return issues.sort((a, b) => a.start - b.start);
}

export function useGameProblems(catalog: Catalog, source: Readonly<Ref<GameCheckSource | undefined>>) {
  const issues = shallowRef<CodeProblem[]>([]);
  const pending = shallowRef(false);
  watch(
    [source, catalog.inputs],
    ([document], _, onCleanup) => {
      issues.value = [];
      pending.value = false;
      if (!document?.references.length) return;
      let current = true;
      onCleanup(() => {
        current = false;
      });
      pending.value = true;
      void checkGameReferences(document, catalog.read, () => current).then((result) => {
        if (current) {
          issues.value = result;
          pending.value = false;
        }
      });
    },
    { immediate: true },
  );
  return { issues, pending };
}
