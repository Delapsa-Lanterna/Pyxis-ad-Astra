import { computed, ref, shallowRef } from 'vue';
import { indentUnit } from '@codemirror/language';
import { sourceOffset } from '@/shared/runtime/text-document';
import { AppError } from '@/shared/lib/errors';
import type { JavaAssistance, JavaEditPurpose, TextFileEdits } from '@/shared/types';
import type { JavaEditorFiles } from './java-editor-files';
import type { useJavaEditor } from './use-java-editor';

const conflictLabels: Record<string, string> = {
  binary_override_contract: '该方法实现了依赖库中的方法约定，无法共同改名',
  field_name_collision: '所属类型已存在同名字段',
  inherited_field_collision: '继承关系中存在同名字段',
  local_name_collision: '变量作用范围内已存在同名变量',
  record_component_collision: '记录类型已存在同名成员',
  method_signature_collision: '所属类型已存在同名且参数相同的方法',
  type_file_collision: '目标源码文件已存在',
  method_binding_changed: '修改会改变已有调用的方法选择',
  edit_compilation_changed: '修改会引入新的编译错误，请检查类型选择与源码',
  edit_comments_changed: '修改会影响原有注释，请手动调整导入',
  import_name_conflict: '同名类型已存在，请在源码中使用完整限定名',
  no_import_at_cursor: '请将光标放在需要导入的类型或静态调用的类名上',
  no_matching_member: '当前位置没有可生成的成员，请检查所属类型、已有实现和字段修饰符',
  format_unavailable: '当前范围无法格式化，请检查语法与选区',
};

const labels: Record<JavaEditPurpose, string> = {
  addOverride: '添加 @Override',
  constructor: '生成构造器',
  getters: '生成 Getter',
  setters: '生成 Setter',
  implement: '实现抽象方法',
  rename: '重命名符号',
  imports: '整理导入',
  quickImport: '导入光标处的类型',
  unusedImports: '清理未使用的导入',
  format: '格式化 Java 代码',
  removeBom: '移除 Java 文件开头的 BOM',
};

export function useJavaEdits(
  host: JavaEditorFiles,
  analysis: ReturnType<typeof useJavaEditor>,
  applyEdits: (plan: TextFileEdits, validate: () => Promise<unknown>) => Promise<void>,
  prepared: () => void,
) {
  const plan = shallowRef<JavaAssistance | null>(null),
    name = shallowRef(''),
    choices = ref<Record<string, string>>({});
  const applying = shallowRef(false),
    preparing = shallowRef(false);
  const epoch = shallowRef(0),
    origin = shallowRef<JavaEditorFiles['active']['value']>(null);
  const stale = computed(
    () => !!plan.value && (epoch.value !== analysis.sourceEpoch.value || !origin.value || !host.documents.includes(origin.value)),
  );
  const conflicts = computed(() => plan.value?.conflicts.map((code) => conflictLabels[code] ?? code) ?? []);
  const complete = computed(() => plan.value?.choices.every((item) => item.candidates.includes(choices.value[item.name] ?? '')));
  const canApply = computed(
    () =>
      !!plan.value?.files.length &&
      !plan.value.conflicts.length &&
      !plan.value.choices.length &&
      !stale.value &&
      !applying.value &&
      !preparing.value,
  );
  const bom = computed(() => host.active.value?.document.content.value.text.sliceString(0, 1) === '\uFEFF');
  const keys = [
    { purpose: 'imports' as const, key: 'Mod-Alt-o' },
    { purpose: 'format' as const, key: 'Mod-Alt-l' },
  ];
  const commands = computed(() => {
    const file = host.active.value;
    if (!file || file.readOnly || !analysis.supports(file)) return [];
    const items: { purpose: JavaEditPurpose; key: string; label: string }[] = [];
    function add(purpose: JavaEditPurpose) {
      items.push({ purpose, key: keys.find((item) => item.purpose === purpose)?.key ?? '', label: labels[purpose] });
    }
    add('imports');
    add('quickImport');
    add('unusedImports');
    if (!file.document.lightweight.value) add('format');
    add('addOverride');
    add('implement');
    add('constructor');
    add('getters');
    add('setters');
    if (bom.value) add('removeBom');
    return items;
  });
  async function suggestions() {
    const file = host.active.value;
    if (!file || file.readOnly || !analysis.supports(file)) return [];
    const selection = file.document.state.value.selection;
    const epoch = analysis.sourceEpoch.value;
    const current = () =>
      host.active.value === file && file.document.state.value.selection.eq(selection) && analysis.sourceEpoch.value === epoch;
    const result = await analysis.assist('actions', selection.main.from, null, {}, 0, current);
    return (result?.actions ?? []).map((purpose) => ({
      name: labels[purpose],
      detail: '快速修复与生成',
      run: () => {
        if (!current()) throw new AppError('源码或光标已变化，请重新选择操作');
        return prepare(purpose);
      },
    }));
  }
  let intent = 0,
    position = 0;
  function cancel() {
    if (applying.value) return;
    intent++;
    preparing.value = false;
    plan.value = null;
    origin.value = null;
    choices.value = {};
  }
  async function prepare(purpose: JavaEditPurpose, accept = false) {
    const file = host.active.value;
    if (!file || file.readOnly || applying.value) return;
    if (accept) {
      if (stale.value || !complete.value || origin.value !== file) throw new AppError('请返回预览来源并重新选择导入');
    } else {
      cancel();
      position = file.document.state.value.selection.main.from;
    }
    const options: Record<string, string> = { ...choices.value };
    const state = file.document.state.value;
    if (['format', 'constructor', 'implement', 'getters', 'setters'].includes(purpose)) {
      const unit = state.facet(indentUnit);
      options.indent = unit === '\t' ? 'tab' : String(unit.length);
    }
    if (purpose === 'format') {
      if (state.selection.ranges.length > 1) throw new AppError('请选中一段连续的 Java 代码');
      if (!state.selection.main.empty) options.end = String(sourceOffset(file.document.content.value, state.selection.main.to));
    }
    const token = ++intent;
    const revision = analysis.sourceEpoch.value;
    const current = () => token === intent && revision === analysis.sourceEpoch.value;
    preparing.value = true;
    try {
      const result = await analysis.assist(purpose, position, purpose === 'rename' ? name.value : null, options, 0, current);
      if (result && current()) {
        epoch.value = revision;
        origin.value = file;
        plan.value = result;
        prepared();
      }
    } finally {
      if (token === intent) preparing.value = false;
    }
  }
  function confirmImports() {
    return prepare(plan.value!.purpose === 'quickImport' ? 'quickImport' : 'imports', true);
  }
  async function apply() {
    const captured = plan.value;
    if (!canApply.value || !captured) return;
    applying.value = true;
    try {
      await applyEdits({ files: captured.files }, async () => {
        const checked = await analysis.assist('validate', undefined, null, {}, captured.revision);
        if (!checked || stale.value) throw new AppError('预览来源已变化，请重新生成修改', { action: 'code-refactor' });
      });
      plan.value = null;
      origin.value = null;
      choices.value = {};
    } finally {
      applying.value = false;
    }
  }
  return {
    plan,
    name,
    choices,
    commands,
    keys,
    suggestions,
    stale,
    complete,
    canApply,
    applying,
    preparing,
    prepare,
    confirmImports,
    apply,
    cancel,
    conflicts,
    title: computed(() => (plan.value ? labels[plan.value.purpose as JavaEditPurpose] : '')),
    chooseImport: (key: string, value: string) => {
      choices.value[key] = value;
    },
  };
}
