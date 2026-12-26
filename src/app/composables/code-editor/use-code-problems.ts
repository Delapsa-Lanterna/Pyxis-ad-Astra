import { computed, shallowRef, type Ref } from 'vue';
import { sourceOffset } from '@/shared/runtime/text-document';
import type { JavaInspection } from '@/shared/types';
import type { TextFile } from '@/app/composables/text-file-editing/use-text-file';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';

export type CodeProblem = JavaInspection['diagnostics'][number];
export const levels = [
  { value: 'error', label: '错误' },
  { value: 'warning', label: '警告' },
  { value: 'info', label: '提示' },
] as const;
export const problemScopes = [
  { value: 'current', label: '当前文件' },
  { value: 'open', label: '已打开文件' },
  { value: 'project', label: 'Java 项目' },
] as const;
export const problemLabel = (issue: CodeProblem) =>
  (levels.find((item) => item.value === issue.severity)?.label ?? '提示') +
  ' · 行 ' +
  issue.line +
  (issue.column ? ', 列 ' + issue.column : '') +
  ' · ' +
  issue.message;
function compare(a: Pick<CodeProblem, 'file' | 'start'>, b: Pick<CodeProblem, 'file' | 'start'>) {
  return a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start;
}
export function useCodeProblems(
  active: Readonly<Ref<TextFile | null>>,
  analysis: ReturnType<typeof useJavaEditor>,
  supplemental?: { issues: Readonly<Ref<CodeProblem[]>>; pending: Readonly<Ref<boolean>>; refresh?: () => Promise<void> },
) {
  const scope = shallowRef<(typeof problemScopes)[number]['value']>('open');
  const severity = shallowRef(''),
    query = shallowRef(''),
    selected = shallowRef<CodeProblem>();
  const all = computed(() =>
    supplemental?.issues.value.length ? [...analysis.diagnostics.value, ...supplemental.issues.value] : analysis.diagnostics.value,
  );
  const project = computed(() => scope.value === 'project');
  const stale = (issue: CodeProblem) => (project.value ? analysis.projectStale.value : analysis.staleFiles.value.has(issue.file));
  const scopeIssues = computed(() => {
    if (project.value) return analysis.projectReport.value?.diagnostics ?? [];
    if (scope.value === 'current') return all.value.filter((entry) => entry.file === active.value?.path.value);
    return all.value;
  });
  const matches = computed(() => {
    const needle = query.value.trim().toLowerCase();
    return scopeIssues.value
      .filter(
        (issue) =>
          (!severity.value || issue.severity === severity.value) &&
          (!needle || issue.message.toLowerCase().includes(needle) || issue.file.toLowerCase().includes(needle)),
      )
      .sort(compare);
  });
  const counts = computed(() => {
    const byFile = new Map<string, Map<string, number>>();
    for (const issue of all.value) {
      if (analysis.staleFiles.value.has(issue.file) || (issue.severity !== 'error' && issue.severity !== 'warning')) continue;
      let total = byFile.get(issue.file);
      if (!total) byFile.set(issue.file, (total = new Map()));
      total.set(issue.severity, (total.get(issue.severity) ?? 0) + 1);
    }
    return byFile;
  });
  const status = computed(() => {
    if (project.value) {
      if (analysis.scanning.value) return '正在检查 Java 源码';
      if (analysis.projectStale.value) return '源码已变化，请重新检查项目';
      if (!analysis.projectReport.value) return '打开分析范围内的 Java 文件后检查项目';
      return '已检查 ' + analysis.projectReport.value.inspectedFiles + ' 份源码';
    }
    if (supplemental?.pending.value) return '正在检查当前文件';
    if (analysis.staleFiles.value.size) return '上次诊断 · 待更新';
    return '';
  });
  const empty = computed(() => {
    const file = active.value;
    return project.value || !file || !analysis.supports(file) || analysis.status.value.includes('就绪')
      ? '当前范围内没有诊断'
      : analysis.status.value;
  });
  function refresh() {
    return project.value ? analysis.scanProject() : (supplemental?.refresh?.() ?? analysis.refresh());
  }
  async function setScope(value: typeof scope.value) {
    scope.value = value;
    if (project.value && (!analysis.projectReport.value || analysis.projectStale.value)) await refresh();
  }
  async function locate(issue: CodeProblem) {
    if (stale(issue)) return;
    await analysis.visit({ file: issue.file, range: { start: issue.start, end: issue.end } });
    selected.value = issue;
  }
  async function step(backward: boolean) {
    const file = active.value;
    if (!file) return;
    const entries = matches.value.filter((issue) => !stale(issue));
    const position = {
      file: file.path.value,
      start: sourceOffset(file.document.content.value, file.document.state.value.selection.main.head),
    };
    const last = selected.value;
    const index = last && !compare(last, position) ? entries.indexOf(last) : -1;
    const next =
      index >= 0
        ? entries[(index + entries.length + (backward ? -1 : 1)) % entries.length]
        : backward
          ? (entries.findLast((issue) => compare(issue, position) < 0) ?? entries.at(-1))
          : (entries.find((issue) => compare(issue, position) > 0) ?? entries[0]);
    if (next) await locate(next);
  }
  return {
    all,
    empty,
    scope,
    severity,
    query,
    selected,
    matches,
    scopeIssues,
    counts,
    project,
    status,
    stale,
    setScope,
    refresh,
    locate,
    step,
  };
}
