<template>
  <main ref="editor" class="code-editor ui-content-contained ui-layout-grid ui-text-normal" :inert="Boolean(closing)">
    <TextFileTabs
      :files="documents"
      :tabs="host"
      @reopen="run(reopen)"
      :active="showOverview ? null : active"
      :label="label"
      @activate="activate"
      @compare="
        (file, stacked) => {
          overview = false;
          split.start(file, stacked);
        }
      "
      @close="(file) => run(() => close(file))"
      @move="host.move"
    >
      <template #readonly="{ file }">{{ analysis.archives.get(file)?.label ?? '引用，只读' }}</template>
      <template #issues="{ file }">
        <span
          v-for="[level, count] of problems.counts.value.get(file.path.value)"
          :key="level"
          class="ui-control-row ui-text-small"
          :class="level === 'error' ? 'code-error' : 'code-warning'"
          :title="count + (level === 'error' ? ' 个错误' : ' 个警告')"
          aria-hidden="true"
        >
          <svg class="code-tool-icon ui-control-icon" viewBox="0 0 16 16" stroke-width="1.5">
            <path v-if="level === 'error'" d="M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13M5.5 5.5l5 5m0-5-5 5" />
            <path v-else d="M8 1 15 14H1ZM8 6v3m0 1.5v1.5" />
          </svg>
          {{ count }}
        </span>
      </template>
      <template #leading>
        <button
          class="mod-tabs-overview ui-button ui-control-button ui-text-muted ui-layout-grid ui-control-reset"
          :class="{ active: showOverview }"
          :aria-pressed="showOverview"
          title="打开代码总览"
          aria-label="打开代码总览"
          @click="run(openOverview)"
        >
          <svg class="mod-tabs-overview-icon ui-control-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>
        <CodeToolButton label="快速打开 (Ctrl+P)" path="M2 3h12v10H2zM4 6l2 2-2 2m4 0h4" @click="showPalette()" />
        <CodeToolButton
          label="项目搜索 (Ctrl+Shift+F)"
          :pressed="searchShown"
          path="M10 6a4 4 0 1 1-8 0 4 4 0 1 1 8 0zm-1 3 5 5M2 14h5"
          @click="searchShown ? closeSearch() : projectSearch(false)"
        />
        <n-button
          size="tiny"
          quaternary
          aria-label="游戏 API 浏览器"
          title="游戏 API 浏览器"
          :aria-pressed="apiShown"
          :type="apiShown ? 'primary' : 'default'"
          @click="apiShown ? closeSearch() : showApi()"
          >API</n-button
        >
      </template>
    </TextFileTabs>
    <CodeFileDialog v-if="project" :actions="host.fileActions" />
    <CodePalette ref="palette" :host="host" :commands="commands" :overview="showOverview" @focus="focusWorkspace" />
    <header class="code-editor-header ui-control-row">
      <span v-if="showOverview || !active" class="code-editor-path ui-text-path ui-text-truncate">{{
        showOverview ? '代码总览' : '请选择要打开的文件'
      }}</span>
      <button
        v-else
        class="code-editor-path ui-control-reset ui-control-button ui-text-path ui-text-truncate"
        :title="active.path.value"
        aria-label="查找当前文件符号 (Ctrl+Shift+O)"
        dir="rtl"
        @click="showPalette('@')"
      >
        <bdi dir="ltr"
          >{{ displayPath }}<template v-if="breadcrumb"> › {{ breadcrumb }}</template></bdi
        >
      </button>
      <span v-if="!showOverview && active?.readOnly" class="code-readonly ui-text-truncate" :title="archive?.origin">{{
        archive ? archive.label + ' · ' + pathBasename(archive.origin) : '引用，只读'
      }}</span>
      <CodeToolButton
        v-if="!showOverview"
        label="后退 (Alt+←)"
        path="M14 8H2m5-5L2 8l5 5"
        :disabled="!analysis.back.value.length"
        @click="run(() => analysis.travel('back'))"
      />
      <CodeToolButton
        v-if="!showOverview"
        label="前进 (Alt+→)"
        path="M2 8h12m-5-5 5 5-5 5"
        :disabled="!analysis.forward.value.length"
        @click="run(() => analysis.travel('forward'))"
      />
      <div class="code-editor-regions ui-control-row">
        <CodeToolButton
          :label="treeShown ? '收起项目树' : '展开项目树'"
          :pressed="treeShown"
          path="M2 2h12v12H2zM6 2v12M4 5v6"
          @click="treeShown = !treeShown"
        />
        <CodeToolButton
          v-if="!showOverview"
          :label="outlineShown ? '收起大纲' : '展开大纲'"
          :pressed="outlineShown"
          path="M2 2h12v12H2zM10 2v12m2-9v6"
          @click="outlineShown = !outlineShown"
        />
        <CodeToolButton
          v-if="!showOverview"
          :title="`${panel ? '收起' : '展开'}诊断与引用 (${problems.matches.value.length})`"
          label="诊断与引用"
          :pressed="panel"
          path="M2 2h12v12H2zM2 10h12m-9 2h6"
          @click="panel = !panel"
        />
        <CodeToolButton
          v-if="!showOverview"
          :pressed="!!reading"
          :label="reading ? '关闭对照栏 (Ctrl+\\)' : '分栏对照 (Ctrl+\\)'"
          path="M2 2h12v12H2zM8 2v12"
          @click="split.toggle"
        />
      </div>
      <div class="ui-control-row">
        <template v-if="!showOverview && build.enabled.value">
          <n-button
            size="tiny"
            quaternary
            :loading="host.engineering.busy.value"
            aria-label="运行当前构建 (Ctrl+Shift+B)"
            title="运行当前构建 (Ctrl+Shift+B)"
            @click="build.execute"
            >构建</n-button
          >
          <n-popover v-model:show="buildMenu" trigger="click" placement="bottom-end" :show-arrow="false">
            <template #trigger><CodeToolButton label="任务、输出与部署" path="m4 6 4 4 4-4" :pressed="buildMenu" /></template>
            <div class="ui-layout-grid ui-layout-stretch">
              <n-button
                v-for="item of build.options.value"
                :key="item.name"
                size="small"
                quaternary
                @click="
                  buildMenu = false;
                  run(async () => item.run());
                "
                >{{ item.name }}</n-button
              >
            </div>
          </n-popover>
        </template>
        <n-button
          v-if="structured.button.value"
          :title="structured.title.value"
          :aria-label="structured.title.value"
          size="tiny"
          quaternary
          :loading="structured.busy.value"
          @click="run(structured.open)"
          >{{ structured.button.value }}</n-button
        >
        <CodeToolButton
          v-if="!showOverview"
          label="查找与替换"
          path="M10.5 6.5a4 4 0 1 1-8 0 4 4 0 0 1 8 0zm-.5 3.5 4 4"
          :disabled="!active"
          @click="surface?.search()"
        />
        <CodeToolButton
          v-if="!showOverview"
          label="保存"
          path="M3 2h8l3 3v9H2V2zm2 0v4h5V2M5 14V9h6v5"
          :disabled="!active?.dirty.value"
          @click="run(() => save())"
        />
        <CodeToolButton label="保存全部" path="M5 2h7l2 2v8H4V2zm2 0v3h3V2M7 12V8h4v4M2 5v9h9" :disabled="!dirty" @click="run(saveAll)" />
        <n-popover
          v-model:show="javaTools"
          v-if="!showOverview && active && analysis.supports(active)"
          trigger="click"
          placement="bottom-end"
          :show-arrow="false"
        >
          <template #trigger
            ><CodeToolButton label="Java 操作" :pressed="javaTools" path="m5 4-4 4 4 4m6-8 4 4-4 4M9 2 7 14" :disabled="!javaReady"
          /></template>
          <div class="code-java-tools ui-content-column">
            <div class="code-java-group ui-layout-grid" role="group" aria-label="导航与查找">
              <n-button
                quaternary
                v-for="item in analysis.navigationActions"
                :key="item.purpose"
                size="small"
                :disabled="!javaReady"
                :title="item.key.replace('Mod', 'Ctrl').replaceAll('-', '+')"
                @click="runJavaTool(() => analysis.navigate(item.purpose))"
                >{{ item.label }}</n-button
              >
            </div>
            <div class="code-java-group ui-layout-grid" role="group" aria-label="修改与生成">
              <n-button quaternary size="small" :disabled="!javaReady || !analysis.canEdit.value" title="Ctrl+." @click="suggest"
                >快速修复与生成</n-button
              >
              <n-button
                quaternary
                size="small"
                :disabled="!javaReady || !analysis.canEdit.value"
                @click="runJavaTool(() => actions.parameters())"
                >参数提示</n-button
              >
              <n-button
                quaternary
                v-for="item of actions.commands.value"
                :key="item.purpose"
                size="small"
                :disabled="!javaReady || actions.preparing.value"
                :title="item.key.replace('Mod', 'Ctrl').replaceAll('-', '+')"
                @click="runJavaTool(() => actions.prepare(item.purpose))"
                >{{ item.label }}</n-button
              >
            </div>
            <div class="code-java-rename ui-control-row">
              <n-input
                v-model:value="actions.name.value"
                ref="renameInput"
                @keydown.enter="
                  (event: KeyboardEvent) => {
                    if (!event.isComposing && actions.name.value) run(() => actions.prepare('rename'));
                  }
                "
                size="small"
                placeholder="新名称"
                :disabled="!javaReady || !analysis.canEdit.value"
                :input-props="{ 'aria-label': '重命名的新名称' }"
              />
              <n-button
                secondary
                type="primary"
                size="small"
                :disabled="!javaReady || !analysis.canEdit.value || !actions.name.value"
                @click="run(() => actions.prepare('rename'))"
                >预览重命名</n-button
              >
            </div>
          </div>
        </n-popover>
      </div>
    </header>
    <div v-if="!showOverview && active && (active.session.hasPendingExternalValue.value || active.problem.value)">
      <div v-if="active.session.hasPendingExternalValue.value" class="ui-notice" role="status">
        外部文本已更新。未保存的修改仍在这里。<n-button size="small" @click="loadExternal(active)">载入外部文本</n-button>
      </div>
      <div v-if="active.problem.value" class="ui-notice" role="status">{{ formatError(active.problem.value) }}</div>
    </div>
    <CodeWorkspaceLayout
      ref="layout"
      v-model:tree="treeShown"
      v-model:ratio="ratio"
      :compare="!!reading"
      :vertical="vertical"
      v-model:outline="outlineShown"
      :active="Boolean(active)"
      :searching="searchShown || apiShown"
      :results="panel"
      :overview="showOverview"
    >
      <template #tree
        ><CodeProjectTree
          v-if="project"
          v-show="!searchShown && !apiShown"
          :project="project"
          v-model:follow="follow"
          :files="host.fileActions"
          :active-path="treeShown && !searchShown && !apiShown && !showOverview ? active?.path.value : undefined"
        />
        <JavaApiBrowser :visible="apiShown" :analysis="analysis" @close="closeSearch" @focus="focusWorkspace">
          <template #configuration="{ typeName }"
            ><CodeConfigurationUses :name="typeName" :analysis="analysis" :catalog="configuration"
          /></template>
        </JavaApiBrowser>
        <CodeSearch v-if="project" ref="finder" :visible="searchShown" :host="host" @close="closeSearch" @focus="focusWorkspace" />
      </template>
      <template #outline="{ restoreTop }">
        <CodeOutline
          v-if="outlineShown && active"
          :heading="outlineNames[syntax]"
          :restore-top="restoreTop"
          :entries="symbols"
          :stale="outlineStale"
          :status="outlineStatus"
          :offset="activeOffset"
          :file="active.path.value"
          :refresh="semantic ? analysis.refresh : active.readOnly ? undefined : host.refresh"
          @locate="locateSymbol"
          @references="(range) => run(() => analysis.navigate('references', displayOffset(active!.document.content.value, range.start)))"
        />
      </template>
      <template #text>
        <div v-if="active" class="code-text-area ui-layout-row ui-layout-stack ui-layout-contained">
          <p v-if="!active.readOnly && active.path.value.endsWith('.java') && !analysis.supports(active)" class="ui-notice" role="status">
            这个文件不在 Java 分析的源码目录中。当前范围：{{ project?.analysisRoots.value.join('，') || '尚未设置源码目录' }}
          </p>
          <TextEditorSurface
            class="ui-content-fill"
            ref="surface"
            :document="active.document"
            :disabled="active.readOnly"
            :undo="() => run(async () => active?.undo())"
            :redo="() => run(async () => active?.redo())"
            :extensions="extensions"
            line-numbers
            @position="position = $event"
          />
          <div v-if="marks?.rail.length" aria-hidden="true" class="code-diagnostic-rail">
            <i
              v-for="item of marks.rail"
              :key="item.at"
              :class="item.error ? 'code-error' : 'code-warning'"
              :style="{ top: item.at + '%' }"
            />
          </div></div
      ></template>
      <template #comparison="{ stacked, wide }">
        <CodeComparison
          v-if="reading"
          :key="reading.key"
          ref="comparison"
          :file="reading.file"
          :label="label(reading.file)"
          :position="reading.position"
          :options="textView.options"
          :vertical="stacked"
          :wide="wide"
          @exchange="run(split.exchange)"
          @flip="vertical = !vertical"
          @close="split.close"
        />
      </template>
      <template #results
        ><JavaEditorPanels
          ref="results"
          v-model:selected="category"
          :project-tools="build.enabled.value"
          :issue-count="problems.matches.value.length"
          :refresh-issues="problems.refresh"
          v-show="panel"
          :panel="panel"
          :analysis="analysis"
          :actions="actions"
          @close="panel = false"
          @open="panel = true"
          ><template #diagnostics><CodeProblems :problems="problems" :analysis="analysis" @step="stepProblem" /></template
          ><template #configuration="{ typeName }"
            ><CodeConfigurationUses :name="typeName" :analysis="analysis" :catalog="configuration"
          /></template>
          <template #log><CodeGameLog :host="host" :visible="!showOverview" :links="liveLogLinks" /></template>
          <template #project="{ view }">
            <JavaProjectTasks v-if="view === 'output'" :project="host.engineering" compact />
            <JavaBuildPanel v-else :visible="!showOverview" :project="host.engineering" :section="view" /> </template></JavaEditorPanels
      ></template>
      <template #overview
        ><CodeOverview
          :visible="showOverview"
          :files="documents"
          :sources="project?.sources.value ?? null"
          :status="analysis.status.value"
          :engineering="host.engineering"
          :diagnostics="problems.all.value"
      /></template>
    </CodeWorkspaceLayout>
    <footer class="code-editor-status ui-control-row ui-text-muted ui-text-small">
      <span role="status" class="ui-text-truncate" :title="fileStatus">{{ fileStatus }}</span>
      <n-button v-if="analysisProblem" size="tiny" :disabled="analysis.isStarting()" @click="run(analysis.start)">重试分析</n-button>
      <CodeViewTools
        v-if="active && !showOverview"
        v-model:show="viewShown"
        :view="textView"
        :lightweight="active.document.lightweight.value"
      />
      <span
        >{{ documents.length }} 个文件<template v-if="active && !showOverview">
          · {{ documentStatus }} · 行 {{ position.line }}，列 {{ position.column
          }}<template v-if="selectionInfo"> · {{ selectionInfo }}</template></template
        ></span
      >
    </footer>
    <div v-if="analysisProblem" class="ui-notice ui-text-wrap" role="alert">{{ analysisProblem }}</div>
  </main>
</template>
<script setup lang="ts">
import { formatError } from '@/shared/lib/errors';
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { Prec } from '@codemirror/state';
import { keymap, type EditorView } from '@codemirror/view';
import type { InputInst } from 'naive-ui/es/input';
import type { CodeLayout, CodePanel } from '@/shared/types';
import { useCodeSplit } from '@/app/composables/code-editor/use-code-split';
import CodeComparison from './CodeComparison.vue';
import { useCodeView } from '@/app/composables/code-editor/use-code-view';
import CodeViewTools from './CodeViewTools.vue';
import CodePalette from './CodePalette.vue';
import CodeProblems from './CodeProblems.vue';
import CodeGameLog from './CodeGameLog.vue';
import { gameLogLinks } from '@/app/composables/code-editor/game-log-links';
import CodeConfigurationUses from './CodeConfigurationUses.vue';
import { useCodeConfiguration } from '@/app/composables/code-editor/use-code-configuration';
import { codeFieldExtensions } from '@/app/composables/code-editor/code-field-extensions';
import { useStructuredNavigation } from '@/app/composables/code-editor/use-structured-navigation';
import { useGameProblems } from '@/app/composables/code-editor/use-game-problems';
import { useCodeProblems } from '@/app/composables/code-editor/use-code-problems';
import { codeDiagnosticMarks } from '@/app/composables/code-editor/code-diagnostics';
import { useEditorCommands } from '@/app/composables/code-editor/use-editor-commands';
import { indentUnit } from '@codemirror/language';
import { syntaxLabels } from '@/shared/runtime/text-syntax';
import { javaBreadcrumb, outlineNames, sourceSymbols, type CodeSymbol } from '@/app/composables/code-editor/code-symbols';
import { closestRootForPath, pathBasename, relativePathFromRoot } from '@/shared/lib/paths';
import { newlineLabel, sourceOffset, displayOffset, type TextContent } from '@/shared/runtime/text-document';
import { useCodeEditorWindow } from '@/app/composables/code-editor/use-code-editor-window';
import type { TextFile } from '@/app/composables/text-file-editing/use-text-file';
import TextEditorSurface from '@/shared/ui/TextEditorSurface.vue';
import CodeSearch from './CodeSearch.vue';
import CodeFileDialog from './CodeFileDialog.vue';
import CodeProjectTree from './CodeProjectTree.vue';
import CodeWorkspaceLayout from './CodeWorkspaceLayout.vue';
import CodeOverview from './CodeOverview.vue';
import CodeToolButton from './CodeToolButton.vue';
import TextFileTabs from '@/app/components/text-file-editing/TextFileTabs.vue';
import CodeOutline from './CodeOutline.vue';
import JavaApiBrowser from '@/app/components/java-analysis/JavaApiBrowser.vue';
import { useCodeBuild } from '@/app/composables/code-editor/use-code-build';
import JavaBuildPanel from '@/app/components/java-project/JavaBuildPanel.vue';
import JavaProjectTasks from '@/app/components/java-project/JavaProjectTasks.vue';
import JavaEditorPanels from '@/app/components/java-analysis/JavaEditorPanels.vue';
import { useWindowShortcuts } from '@/app/composables/use-window-shortcuts';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { closeCurrentWindow } from '@/windows/current.window';
import { useContextMenuScope } from '@/app/composables/use-context-menu';

const surface = useTemplateRef<InstanceType<typeof TextEditorSurface>>('surface');
const layout = useTemplateRef<InstanceType<typeof CodeWorkspaceLayout>>('layout');
const follow = ref(true),
  category = ref<CodePanel>('diagnostics');
const host = useCodeEditorWindow(() => surface.value?.editorView(), { capture: captureLayout, restore: restoreLayout });
const { documents, active, location, dirty, label, close, save, saveAll, loadExternal, closing, analysis, actions, project } = host;
const archive = computed(() => active.value && analysis.archives.get(active.value));
const comparison = useTemplateRef<InstanceType<typeof CodeComparison>>('comparison');
const split = useCodeSplit(host, {
  editor: () => surface.value?.editorView(),
  comparison: () => comparison.value?.capture(),
  restore: () => surface.value?.restorePosition(),
  vertical: () => layout.value!.stackComparison,
  focus: () => void nextTick(focusWorkspace),
});
const { reading, ratio, vertical } = split;
const panel = ref(false);
const results = useTemplateRef<InstanceType<typeof JavaEditorPanels>>('results');
const language = host.language;
const gameChecks = useGameProblems(host.game.catalog, language.checks);
const problems = useCodeProblems(active, analysis, {
  issues: computed(() => [...language.issues.value, ...gameChecks.issues.value]),
  pending: computed(() => language.pending.value || gameChecks.pending.value),
  refresh: async () => {
    if (language.input.value) {
      host.game.catalog.clear();
      await language.refresh();
    } else await analysis.refresh();
  },
});
const configuration = useCodeConfiguration(host);
const marks = computed(() => {
  const file = active.value,
    issues = (analysis.current.value || language.input.value) && problems.all.value.filter((item) => item.file === file?.path.value);
  return file && issues?.length ? codeDiagnosticMarks(file.document.content.value, issues) : null;
});
function stepProblem(backward: boolean) {
  results.value?.diagnostics();
  run(async () => {
    await problems.step(backward);
    await nextTick();
    focusWorkspace();
  });
}
function checkProject() {
  results.value?.diagnostics();
  run(async () => problems.setScope('project'));
}
const overview = ref(false);
const javaTools = ref(false),
  buildMenu = ref(false);
watch([actions.plan, actions.prompt], ([plan, prompt]) => {
  if (plan || prompt) javaTools.value = false;
});
const showOverview = computed(() => overview.value || !active.value);
const build = useCodeBuild(host, showOverview, (view) => results.value?.reveal(view));
const structured = useStructuredNavigation(host, language, showOverview);
const treeShown = ref(true),
  outlineShown = ref(false);
const finder = useTemplateRef<InstanceType<typeof CodeSearch>>('finder');
const searchShown = ref(false),
  apiShown = ref(false);
let restoreTree = true;
watch(treeShown, (shown) => {
  if (!shown) searchShown.value = apiShown.value = false;
});
function openSide(api: boolean) {
  if (!apiShown.value && !searchShown.value) restoreTree = treeShown.value;
  treeShown.value = true;
  apiShown.value = api;
  searchShown.value = !api;
  javaTools.value = false;
  if (palette.value?.shown) palette.value.close();
}
function showApi() {
  openSide(true);
}
function projectSearch(replace: boolean) {
  openSide(false);
  const state = !showOverview.value ? active.value?.document.state.value : undefined;
  const selection = state?.selection.main;
  const term =
    state && selection && !selection.empty && selection.to - selection.from <= 512
      ? state.sliceDoc(selection.from, selection.to)
      : undefined;
  finder.value?.open(replace, term?.includes('\n') ? undefined : term);
}
function closeSearch() {
  searchShown.value = apiShown.value = false;
  treeShown.value = restoreTree;
  focusWorkspace();
}
const javaReady = analysis.canQuery;
const activeOffset = computed(() =>
  active.value ? sourceOffset(active.value.document.content.value, active.value.document.state.value.selection.main.head) : 0,
);
const syntax = computed(() => active.value?.document.syntax.value ?? 'plain');
const displayPath = computed(() => {
  const file = active.value;
  if (!file) return '';
  const path = file.path.value;
  const root =
    project &&
    closestRootForPath(
      project.catalog.roots.value.map((source) => source.modRoot),
      path,
    );
  return root ? relativePathFromRoot(root, path).replaceAll('\\', '/') : label(file);
});
const breadcrumb = computed(() => (syntax.value === 'java' && active.value ? javaBreadcrumb(active.value.document.state.value) : ''));
const semantic = computed(() => !!active.value && analysis.supports(active.value));
const analysisProblem = computed(() => (apiShown.value || semantic.value || showOverview.value) && analysis.problem.value);
const palette = useTemplateRef<InstanceType<typeof CodePalette>>('palette');
const renameInput = useTemplateRef<InputInst>('renameInput');
let focusingRename = false;
function rename() {
  if (!javaReady.value || showOverview.value || !analysis.canEdit.value) return;
  const view = surface.value?.editorView();
  const range = view?.state.wordAt(view.state.selection.main.head);
  actions.name.value = range ? view!.state.sliceDoc(range.from, range.to) : '';
  if (renameInput.value) {
    renameInput.value.select();
  } else {
    focusingRename = true;
    javaTools.value = true;
  }
}
watch(renameInput, (input) => {
  if (input && focusingRename) {
    focusingRename = false;
    input.select();
  }
});
function runJavaTool(action: () => Promise<unknown>) {
  javaTools.value = false;
  focusWorkspace();
  run(action);
}
function suggest() {
  javaTools.value = false;
  if (palette.value) run(palette.value.suggest);
}
function showPalette(prefix = '') {
  javaTools.value = false;
  palette.value?.show(prefix);
}
const viewShown = ref(false);
const textView = useCodeView(
  () => active.value,
  () => surface.value?.editorView(),
);
const selectionInfo = computed(() => {
  const ranges = active.value?.document.state.value.selection.ranges;
  if (!ranges) return '';
  if (ranges.length > 1) return ranges.length + ' 个光标';
  const selected = ranges[0]!.to - ranges[0]!.from;
  return selected ? '选中 ' + selected : '';
});
const commands = useEditorCommands(host, {
  build,
  split,
  structured,
  text: textView.commands,
  stepProblem,
  checkProject,
  suggest,
  overview: showOverview,
  show: showPalette,
  showOverview: openOverview,
  search: () => surface.value?.search(),
  projectSearch,
  showApi,
  rename,
  reopen,
  tree: treeShown,
  outline: outlineShown,
  panel,
});
const jumpKey = Prec.highest(
  keymap.of([
    ...(['back', 'forward'] as const).map((direction) => ({
      key: direction === 'back' ? 'Alt-ArrowLeft' : 'Alt-ArrowRight',
      run: (view: EditorView) => {
        if (view.composing) return false;
        run(() => analysis.travel(direction));
        return true;
      },
    })),
    {
      key: 'Mod-g',
      run: (view) => {
        if (view.composing) return false;
        showPalette(':');
        return true;
      },
    },
  ]),
);
const fieldExtensions = codeFieldExtensions(language, host.game, analysis, (error) => feedback.error(error, '配置字段操作失败'));
function logLinks(live: boolean) {
  return gameLogLinks(live, (frame, current) => {
    const origin = active.value;
    run(() =>
      analysis.openType(frame.name, () => current() && !host.isDisposed() && !showOverview.value && origin === active.value, frame),
    );
  });
}
const liveLogLinks = logLinks(true),
  fileLogLinks = logLinks(false);
const extensions = computed(() => [
  jumpKey,
  textView.extensions.value,
  ...(syntax.value === 'log' ? [fileLogLinks] : []),
  ...(syntax.value === 'json' || syntax.value === 'csv' ? [fieldExtensions] : []),
  ...(marks.value?.extensions ?? []),
  ...(semantic.value ? [analysis.extensions.value] : []),
  ...(analysis.canEdit.value ? [actions.extensions.value] : []),
]);
const documentStatus = computed(() => {
  const file = active.value;
  if (!file || file.readOnly) return '只读';
  if (file.session.savingStatus.value) return '保存中';
  if (file.problem.value?.code === 'text.missing') return file.dirty.value ? '磁盘上找不到文件 · 未保存' : '磁盘上找不到文件';
  if (file.problem.value) return '读取失败';
  return file.dirty.value ? '未保存' : '已保存';
});
const fileStatus = computed(() => {
  const file = active.value;
  if (!file || showOverview.value) return analysis.status.value;
  const content = file.document.content.value;
  const encoding = content.text.sliceString(0, 1) === '\uFEFF' ? 'UTF-8 BOM' : 'UTF-8';
  const unit = file.document.state.value.facet(indentUnit);
  const target = semantic.value && host.engineering?.snapshot.value?.target;
  const counts = problems.counts.value.get(file.path.value);
  const errors = counts?.get('error'),
    warnings = counts?.get('warning');
  return [
    semantic.value
      ? analysis.script(file)
        ? '独立脚本，仅导航 · ' + analysis.status.value
        : analysis.status.value
      : syntaxLabels[syntax.value],
    ...(target ? ['目标 Java ' + target] : []),
    ...(errors ? [errors + ' 个错误'] : []),
    ...(warnings ? [warnings + ' 个警告'] : []),
    encoding,
    newlineLabel(content),
    unit === '\t' ? 'Tab' : unit.length + ' 空格',
  ].join(' · ');
});
const localOutline = shallowRef<{ content: TextContent; entries: CodeSymbol[] }>();
const useSemantic = computed(() => semantic.value && !analysis.problem.value);
watch(
  [active, syntax, useSemantic, outlineShown, () => active.value?.document.content.value],
  ([file, mode, analyzed, shown, content], previous, onCleanup) => {
    if (!file || !shown || analyzed || !content || file.document.lightweight.value) {
      localOutline.value = undefined;
      return;
    }
    const render = () => {
      localOutline.value = { content, entries: sourceSymbols(content, mode) };
    };
    if (localOutline.value && previous[0] === file && previous[1] === mode) {
      const timer = setTimeout(render, 150);
      onCleanup(() => clearTimeout(timer));
    } else render();
  },
);
const symbols = computed(() => (useSemantic.value ? analysis.displayed.value?.outline : localOutline.value?.entries) ?? []);
const outlineStale = computed(() =>
  useSemantic.value
    ? !!analysis.displayed.value && !analysis.current.value
    : !!localOutline.value && localOutline.value.content !== active.value?.document.content.value,
);
const outlineStatus = computed(() =>
  useSemantic.value
    ? analysis.current.value
      ? '当前文件没有类或方法'
      : analysis.status.value
    : active.value?.document.lightweight.value
      ? '文件中有超长行，已暂停显示大纲'
      : '当前文件没有可定位的条目',
);
function locateSymbol(range: CodeSymbol['range']) {
  const file = active.value;
  if (!file || outlineStale.value) return;
  run(() => analysis.visit({ file: file.path.value, range }));
}

const feedback = useAppFeedback();
function restoreLayout(saved: CodeLayout, files: (TextFile | undefined)[]) {
  split.restore(saved.split, files);
  layout.value!.restore(saved);
  follow.value = saved.follow;
  overview.value = saved.overview;
  Object.assign(textView.options, saved.view);
  restoreTree = saved.tree;
  apiShown.value = saved.side === 'api';
  searchShown.value = saved.side === 'search';
  if (saved.panel) {
    panel.value = true;
    category.value = saved.panel;
    if (['tasks', 'output', 'deploy'].includes(saved.panel)) {
      void host.engineering.ready.then(() => {
        if (!host.isDisposed() && category.value === saved.panel && !build.enabled.value) category.value = 'diagnostics';
      });
    }
  }
}
function captureLayout(indexes: ReadonlyMap<TextFile, number>) {
  return {
    ...layout.value!.capture(),
    side: apiShown.value ? ('api' as const) : searchShown.value ? ('search' as const) : ('files' as const),
    tree: treeShown.value,
    outline: outlineShown.value,
    panel: panel.value ? category.value : null,
    overview: showOverview.value,
    follow: follow.value,
    view: { ...textView.options },
    split: split.capture(indexes),
  };
}
watch(showOverview, (shown) => {
  const current = surface.value?.editorView();
  if (shown && current && active.value) active.value.document.captureScroll(current);
  if (shown) comparison.value?.capture();
});
watch(problems.matches, () => layout.value?.revealPosition(), { flush: 'post' });
const editor = useTemplateRef<HTMLElement>('editor');
useContextMenuScope({
  identity: () => active.value?.path.value ?? '',
  canRefresh: (target) => Boolean(!showOverview.value && active.value && !active.value.readOnly && target.closest('.code-text-area')),
  refresh: (current) => host.refresh(current),
});
const position = ref({ line: 1, column: 1 });
function activate(document: TextFile) {
  overview.value = false;
  active.value = document;
  void nextTick(() => surface.value?.focus());
}
async function openOverview() {
  await active.value?.document.waitForInput();
  javaTools.value = false;
  overview.value = true;
  await nextTick();
  focusWorkspace();
}
function run(action: () => Promise<unknown>) {
  void action().catch((error) => feedback.error(error, '代码编辑器操作失败'));
}
watch(
  [active, location, surface],
  ([file, request, view], [previous, previousRequest, previousView]) => {
    // A split may mount after the file opens. Preserve any focus the user moved elsewhere in the meantime.
    if (view && !previousView && file === previous && request === previousRequest && document.activeElement !== document.body) return;
    javaTools.value = false;
    viewShown.value = false;
    if (request !== previousRequest) overview.value = false;
    if (host.preview.value === active.value && document.activeElement?.closest('.file-browser-tree')) return;
    if (view && !showOverview.value)
      void nextTick(() => {
        if (view === surface.value && !showOverview.value && !closing?.value) view.focus();
      });
  },
  { flush: 'post' },
);
async function reopen() {
  const file = host.closed.at(-1);
  if (!file) return;
  if (file.readOnly) {
    await analysis.visit({ file: file.path, line: file.line, column: file.column });
    return;
  }
  const [result] = await host.openFiles([{ path: file.path, line: file.line, column: file.column }]);
  if (result?.diagnostic) feedback.error(result.diagnostic, '重新打开文件失败');
}
function secondaryFocus() {
  return document.activeElement?.closest('.code-reading-pane');
}
let cycle: TextFile[] = [];
// Hold the visit order for each Ctrl+Tab cycle. Reset on open or close so a drag only reorders the tab strip.
watch(
  () => documents.length,
  () => {
    cycle = [];
  },
  { flush: 'sync' },
);
function shortcut(event: KeyboardEvent) {
  if (event.key === 'Control' || event.key === 'Meta') cycle = [];
  const key = event.key.toLowerCase();
  if (secondaryFocus()) {
    if (key === 'f2' || ((event.ctrlKey || event.metaKey) && !event.shiftKey && ['s', 'z', 'y', '.'].includes(key))) return true;
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && key === 'w') {
      if (!event.repeat) {
        if (document.activeElement?.closest('.code-comparison')) split.close();
        else escape();
      }
      return true;
    }
  }
  if (
    (key === '.' || event.code === 'Period') &&
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    !showOverview.value &&
    !palette.value?.shown &&
    javaReady.value &&
    analysis.canEdit.value &&
    !document.activeElement?.closest('input, textarea, select')
  ) {
    if (!event.repeat) suggest();
    return true;
  }
  if (key === 'f8' && !event.altKey && !event.ctrlKey && !event.metaKey && !palette.value?.shown && !showOverview.value) {
    if (!event.repeat) stepProblem(event.shiftKey);
    return true;
  }
  if (
    key === 'f2' &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !palette.value?.shown &&
    !document.activeElement?.closest('input, textarea, select')
  ) {
    if (!event.repeat) rename();
    return true;
  }
  if (
    !showOverview.value &&
    !palette.value?.shown &&
    !document.activeElement?.closest('input, textarea, select') &&
    !secondaryFocus() &&
    textView.shortcut(event)
  )
    return true;
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
  if (
    key === '\\' &&
    !event.shiftKey &&
    !showOverview.value &&
    !palette.value?.shown &&
    !document.activeElement?.closest('input, textarea, select')
  ) {
    if (!event.repeat) split.toggle();
    return true;
  }
  if (key === 'b' && event.shiftKey && build.enabled.value && !palette.value?.shown) {
    if (!event.repeat) void build.execute();
    return true;
  }
  if (key === 't' && !event.shiftKey) {
    if (!event.repeat) showPalette('#');
    return true;
  }
  if (key === 'p' || (!showOverview.value && ((key === 'o' && event.shiftKey) || (key === 'g' && !event.shiftKey)))) {
    if (!event.repeat) showPalette(key === 'p' ? (event.shiftKey ? '>' : '') : key === 'o' ? '@' : ':');
    return true;
  }
  if (palette.value?.shown) return ['w', 'tab', 'pageup', 'pagedown', 's'].includes(key) || (key === 't' && event.shiftKey);
  if (key === 'tab' || key === 'pageup' || key === 'pagedown') {
    if (!documents.length) return true;
    if (key === 'tab' && !cycle.length) {
      const recent = new Set(host.recent.value);
      cycle = [...recent, ...documents.filter((file) => !recent.has(file))];
    }
    const order = key === 'tab' ? cycle : documents;
    const index = active.value ? order.indexOf(active.value) : -1;
    const direction = key === 'pageup' || (key === 'tab' && event.shiftKey) ? -1 : 1;
    activate(order[showOverview.value ? 0 : (index + order.length + direction) % order.length]!);
    return true;
  }
  if (key === 'w' && !event.shiftKey) {
    const file = active.value;
    if (file && !showOverview.value && !event.repeat && !javaTools.value) run(() => close(file));
    return true;
  }
  if (key === 't' && event.shiftKey) {
    if (!event.repeat) run(reopen);
    return true;
  }
  return false;
}
function focusWorkspace() {
  if (showOverview.value) editor.value?.querySelector<HTMLElement>('.code-overview')?.focus({ preventScroll: true });
  else surface.value?.focus();
}
function escape() {
  const focused = document.activeElement;
  if (viewShown.value) viewShown.value = false;
  else if (javaTools.value) javaTools.value = false;
  else if (buildMenu.value) buildMenu.value = false;
  else if (focused?.closest('[data-java-refactor]')) actions.cancel();
  else if (focused?.closest('.code-project-tools')) project?.setSearch('');
  else if (focused?.closest('input, textarea, select')) focused.closest<HTMLElement>('input, textarea, select')!.blur();
  else if (focused?.closest('.code-comparison')) split.close();
  else if (!showOverview.value && actions.dismissSignature()) return;
  else if (searchShown.value || apiShown.value) closeSearch();
  else if (!showOverview.value && panel.value) panel.value = false;
  else if (!showOverview.value && reading.value) split.close();
  else {
    run(closeCurrentWindow);
    return;
  }
  focusWorkspace();
}
// CodeMirror can resolve a shifted letter as its unshifted search key, e.g. with Caps Lock.
useWindowShortcuts({
  priority(event) {
    if (
      !event.shiftKey ||
      !(event.ctrlKey || event.metaKey) ||
      event.altKey ||
      !(event.target instanceof HTMLElement) ||
      !editor.value?.contains(event.target)
    )
      return false;
    const key = event.key.toLowerCase();
    if (key !== 'f' && key !== 'h') return false;
    if (!event.repeat) projectSearch(key === 'h');
    return true;
  },
});
useWindowShortcuts({
  shortcut,
  textTarget: () => (showOverview.value ? undefined : surface.value?.editorView()?.contentDOM),
  commands: {
    save: () => {
      if (!showOverview.value && !document.activeElement?.closest('input, textarea, select')) run(() => save());
    },
    saveMod: () => run(saveAll),
    close: escape,
    undo: () => {
      if (showOverview.value) return;
      run(async () => active.value?.undo());
      void nextTick(() => surface.value?.focus());
    },
    redo: () => {
      if (showOverview.value) return;
      run(async () => active.value?.redo());
      void nextTick(() => surface.value?.focus());
    },
  },
});
</script>
