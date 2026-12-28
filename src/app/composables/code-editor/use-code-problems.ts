import { computed, shallowRef, type Ref } from 'vue';
import { createFsPathNormalizer } from '@/shared/lib/paths';
import { codeFileParent } from './use-code-file-actions';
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
  { value: 'directory', label: '当前目录' },
  { value: 'open', label: '已打开文件' },
  { value: 'project', label: 'Java 项目' },
] as const;
export const problemLabel = (issue: CodeProblem) =>
  (levels.find((item) => item.value === issue.severity)?.label ?? '提示') +
  ' · 行 ' +
  issue.line +
  (issue.column ? '，列 ' + issue.column : '') +
  ' · ' +
  issue.message;
function problemOrder() {
  const normalize = createFsPathNormalizer();
  return (a: Pick<CodeProblem, 'file' | 'start'>, b: Pick<CodeProblem, 'file' | 'start'>) => {
    if (a.file === b.file) return a.start - b.start;
    const left = normalize(a.file),
      right = normalize(b.file);
    return left < right ? -1 : left > right ? 1 : a.start - b.start;
  };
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
  const directory = computed(() => scope.value === 'directory');
  const scanDirectory = computed(() => {
    const file = active.value;
    return directory.value && !!file && analysis.registered(file) && !analysis.archives.has(file);
  });
  // A current project report includes unopened files. Fall back to live diagnostics when it expires so open tabs stay usable.
  const directoryReport = computed(() => (scanDirectory.value && !analysis.projectStale.value ? analysis.projectReport.value : undefined));
  const stale = (issue: CodeProblem) =>
    project.value ? analysis.projectStale.value : !directoryReport.value && analysis.staleFiles.value.has(issue.file);
  const scopeIssues = computed(() => {
    if (project.value) return analysis.projectReport.value?.diagnostics ?? [];
    if (scope.value === 'open') return all.value;
    const file = active.value?.path.value;
    if (!file) return [];
    if (!directory.value) return all.value.filter((entry) => entry.file === file);
    const normalize = createFsPathNormalizer();
    const parent = codeFileParent(normalize(file));
    const report = directoryReport.value;
    const issues = report ? report.diagnostics.concat(supplemental?.issues.value ?? []) : all.value;
    return issues.filter((entry) => codeFileParent(normalize(entry.file)) === parent);
  });
  const matches = computed(() => {
    const needle = query.value.trim().toLowerCase();
    return scopeIssues.value
      .filter(
        (issue) =>
          (!severity.value || issue.severity === severity.value) &&
          (!needle || issue.message.toLowerCase().includes(needle) || issue.file.toLowerCase().includes(needle)),
      )
      .sort(problemOrder());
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
      return '已检查 ' + analysis.projectReport.value.inspectedFiles + ' 份源码 · 仅 Java';
    }
    if (directory.value) {
      if (scanDirectory.value && analysis.scanning.value) return '正在检查 Java 源码';
      const coverage = directoryReport.value
        ? '当前目录 · Java 项目检查结果' + (supplemental?.issues.value.length ? '和当前配置' : '')
        : scanDirectory.value
          ? '当前目录中已打开的 Java 文件 · 刷新后可检查未打开的源码'
          : '当前目录中已分析的 Java 文件和当前配置';
      if (supplemental?.pending.value) return coverage + ' · 正在检查当前文件';
      if (!directoryReport.value && scopeIssues.value.some(stale)) return coverage + ' · 文件已变化，仍显示上次的诊断';
      return coverage;
    }
    const coverage = scope.value === 'open' ? '已打开的 Java 源码 · 配置仅检查当前文件' : '';
    const state = supplemental?.pending.value ? '正在检查当前文件' : scopeIssues.value.some(stale) ? '文件已变化，仍显示上次的诊断' : '';
    return [coverage, state].filter(Boolean).join(' · ');
  });
  const empty = computed(() => {
    const file = active.value;
    return project.value || !file || !analysis.supports(file) || analysis.status.value.includes('就绪')
      ? '当前范围内没有诊断'
      : analysis.status.value;
  });
  function refresh() {
    return project.value || scanDirectory.value ? analysis.scanProject() : (supplemental?.refresh?.() ?? analysis.refresh());
  }
  async function setScope(value: typeof scope.value) {
    scope.value = value;
    if ((project.value || scanDirectory.value) && (!analysis.projectReport.value || analysis.projectStale.value)) await refresh();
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
    const compare = problemOrder();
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
    scanDirectory,
    status,
    stale,
    setScope,
    refresh,
    locate,
    step,
  };
}
