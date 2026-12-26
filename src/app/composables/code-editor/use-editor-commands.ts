import { computed, type Ref } from 'vue';
import type { useCodeEditorWindow } from './use-code-editor-window';
import { relativePathFromRoot } from '@/shared/lib/paths';
import type { useStructuredNavigation } from './use-structured-navigation';
import type { useCodeBuild } from './use-code-build';
import type { useCodeSplit } from './use-code-split';
import type { CodeChoice } from './quick-open';

export function useEditorCommands(
  host: ReturnType<typeof useCodeEditorWindow>,
  ui: {
    overview: Readonly<Ref<boolean>>;
    build: ReturnType<typeof useCodeBuild>;
    structured: ReturnType<typeof useStructuredNavigation>;
    show: (mode: string) => void;
    showOverview: () => Promise<void>;
    showApi: () => void;
    split: ReturnType<typeof useCodeSplit>;
    search: () => void;
    projectSearch: (replace: boolean) => void;
    text: Readonly<Ref<CodeChoice[]>>;
    rename: () => void;
    stepProblem: (backward: boolean) => void;
    checkProject: () => void;
    suggest: () => void;
    reopen: () => Promise<void>;
    tree: Ref<boolean>;
    outline: Ref<boolean>;
    panel: Ref<boolean>;
  },
) {
  return computed<CodeChoice[]>(() => {
    const file = ui.overview.value ? null : host.active.value;
    const commands: CodeChoice[] = [];
    function add(name: string, detail: string, hint: string, run: () => unknown) {
      commands.push({ name, detail, hint, keywords: detail + ' ' + hint, run });
    }
    add('快速打开文件', '文件', 'Ctrl+P', () => ui.show(''));
    add('查找项目符号', '导航', 'Ctrl+T', () => ui.show('#'));
    add('在项目中查找', '项目搜索', 'Ctrl+Shift+F', () => ui.projectSearch(false));
    add('在项目中替换', '项目搜索', 'Ctrl+Shift+H', () => ui.projectSearch(true));
    add('游戏 API 浏览器', 'Java', '', ui.showApi);
    add('打开代码总览', '工程与构建', '', ui.showOverview);
    if (ui.build.enabled.value && !host.engineering.busy.value) add('运行当前构建', '工程与构建', 'Ctrl+Shift+B', ui.build.execute);
    for (const item of ui.build.options.value) add(item.name, '工程与构建', '', item.run);
    add(ui.tree.value ? '收起项目树' : '展开项目树', '视图', '', () => {
      ui.tree.value = !ui.tree.value;
    });
    if (host.fileActions?.owner.value) {
      add('新建文件', '项目文件', '', () => host.fileActions.begin('createFile'));
      add('新建目录', '项目文件', '', () => host.fileActions.begin('createDirectory'));
      add('新建 Java 类型', '项目文件', '', () => host.fileActions.begin('java'));
    }
    add('刷新项目', '项目文件', '', () => host.project.refresh());
    if (host.closed.length) add('重新打开已关闭标签', '标签', 'Ctrl+Shift+T', ui.reopen);
    if (host.dirty.value) add('保存全部', '文件', 'Ctrl+Shift+S', host.saveAll);
    if (!file) return commands;
    if (ui.structured.title.value && !ui.structured.busy.value) add(ui.structured.title.value, '配置导航', '', ui.structured.open);
    const branch = host.project?.sourceFor(file.path.value);
    if (branch && !file.pendingPath.value) {
      const relative = relativePathFromRoot(branch.source.modRoot, file.path.value);
      for (const item of host.fileActions.menu(branch.source, relative, false)) add(item.label, '当前文件', '', item.run);
    }
    add(ui.split.reading.value ? '关闭对照栏' : '分栏对照', '视图', 'Ctrl+\\', ui.split.toggle);
    add('在右侧对照', '视图', '', () => ui.split.start(file, false));
    add('在下方对照', '视图', '', () => ui.split.start(file, true));
    if (ui.split.reading.value) add('与主栏交换', '视图', '', ui.split.exchange);
    add('跳转到行列', '导航', 'Ctrl+G', () => ui.show(':'));
    add('查找当前文件符号', '导航', 'Ctrl+Shift+O', () => ui.show('@'));
    if (host.analysis.back.value.length) add('后退', '导航', 'Alt+←', () => host.analysis.travel('back'));
    if (host.analysis.forward.value.length) add('前进', '导航', 'Alt+→', () => host.analysis.travel('forward'));
    add('下一条诊断', '诊断', 'F8', () => ui.stepProblem(false));
    add('上一条诊断', '诊断', 'Shift+F8', () => ui.stepProblem(true));
    if (host.analysis.scanAnchor.value) add('检查 Java 项目', '诊断', '', ui.checkProject);
    add('查找与替换', '当前文件', 'Ctrl+F', ui.search);
    add(ui.outline.value ? '收起大纲' : '展开大纲', '视图', '', () => {
      ui.outline.value = !ui.outline.value;
    });
    add(ui.panel.value ? '收起诊断与引用' : '展开诊断与引用', '视图', '', () => {
      ui.panel.value = !ui.panel.value;
    });
    add(host.pinned.has(file) ? '取消固定' : '固定标签', '标签', '', () => host.pin(file));
    add('关闭当前文件', '标签', 'Ctrl+W', () => host.close(file));
    add('关闭其他标签', '标签', '', () => host.closeFiles(host.documents.filter((f) => f !== file && !host.pinned.has(f))));
    add('关闭全部标签', '标签', '', () => host.closeFiles([...host.documents]));
    if (file.dirty.value) add('保存当前文件', '文件', 'Ctrl+S', () => host.save(file));
    if (host.analysis.canQuery.value) {
      for (const { purpose, label, key } of host.analysis.navigationActions)
        add(label, 'Java', key.replace('Mod', 'Ctrl').replaceAll('-', '+'), () => host.analysis.navigate(purpose));
      if (host.analysis.canEdit.value) {
        add('快速修复与生成', 'Java', 'Ctrl+.', ui.suggest);
        add('重命名符号', 'Java', 'F2', ui.rename);
        add('参数提示', 'Java', 'Ctrl+Shift+Space', () => host.actions.parameters());
        for (const item of host.actions.commands.value)
          add(item.label, 'Java', item.key.replace('Mod', 'Ctrl').replaceAll('-', '+'), () => host.actions.prepare(item.purpose));
      }
    }
    return commands.concat(ui.text.value);
  });
}
