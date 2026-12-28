import { computed, ref, shallowRef } from 'vue';
import { indentUnit } from '@codemirror/language';
import { sourceOffset } from '@/shared/runtime/text-document';
import { AppError } from '@/shared/lib/errors';
import type { JavaAssistance, JavaEditPurpose, TextFileEdits } from '@/shared/types';
import type { JavaEditorFiles } from './java-editor-files';
import type { useJavaEditor } from './use-java-editor';

const conflictLabels: Record<string, string> = {
  binary_override_contract: '这个方法覆写了依赖库中的方法。无法同时修改库中的声明，请保留原名',
  field_name_collision: '所属类型已存在同名字段',
  inherited_field_collision: '继承关系中存在同名字段',
  local_name_collision: '变量作用范围内已存在同名变量',
  record_component_collision: '记录类型已存在同名成员',
  method_signature_collision: '所属类型中已有同名且参数类型相同的方法',
  type_file_collision: '目标源码文件已存在',
  rename_binding: '改名后，现有引用会指向其他字段或类型',
  rename_override: '改名会改变父类或接口中的方法覆写关系',
  method_binding_changed: '修改后，现有调用会指向另一个方法',
  edit_compilation_changed: '修改会引入新的编译错误，请检查类型选择与源码',
  edit_comments_changed: '修改会影响原有注释，请手动调整',
  extract_selection: '请选择一段完整的表达式，提取方法也可选中同一代码块内连续的语句',
  extract_order: '提取为局部变量可能改变求值顺序，请选择完整的表达式或改用提取方法',
  extract_flow: '选中的代码会修改外部变量或改变执行流程，请缩小选区或把赋值留在原方法中',
  extract_output: '选区外仍在使用这里声明的变量。请把声明留在原方法中',
  invalid_identifier: '请输入有效的 Java 标识符',
  move_package_name: '请输入有效的目标包名，例如 data.scripts.weapons',
  move_top_level: '请打开与文件同名且只声明一个顶层类型的 Java 文件',
  move_same_package: '当前类型已在该包中',
  move_package_path: '请先在同一个源码目录下创建目标包，核对包名和大小写',
  move_visibility: '移动会引入编译错误，请检查包内可见性和相关导入',
  move_binding: '移动可能改变类型、成员或覆写关系，请先检查同名类型与继承关系',
  signature_target: '请把光标放在当前工程的方法名上。方法至少需要两个固定参数',
  signature_order: '请保留所有参数，每个参数只能出现一次',
  signature_effect: '调整参数可能改变求值顺序，请先把调用处的实参提取为局部变量',
  signature_override: '调整会影响继承关系，请检查父类与实现类中的同名方法',
  signature_reference: '代码中使用了方法引用，请检查对应的函数式接口并改用显式调用',
  signature_comments: '参数或实参中有注释，请先核对它们与各参数的对应关系',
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
  changeSignature: '调整方法参数顺序',
  moveType: '移动当前类型到包',
  extractLocal: '提取局部变量',
  extractMethod: '提取方法',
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
  const prompt = shallowRef<{ purpose: JavaEditPurpose; label: string; hint: string; options: Record<string, string> }>();
  const input = shallowRef('');
  const applying = shallowRef(false),
    preparing = shallowRef(false);
  const epoch = shallowRef(0),
    origin = shallowRef<JavaEditorFiles['active']['value']>(null);
  const stale = computed(
    () =>
      (!!plan.value || !!prompt.value) &&
      (epoch.value !== analysis.sourceEpoch.value || !origin.value || !host.documents.includes(origin.value)),
  );
  const canSubmit = computed(
    () => !!prompt.value && !!input.value.trim() && !stale.value && host.active.value === origin.value && !preparing.value,
  );
  const conflicts = computed(() => plan.value?.conflicts.map((code) => conflictLabels[code] ?? code) ?? []);
  const complete = computed(() => plan.value?.choices.every((item) => item.candidates.includes(choices.value[item.name] ?? '')));
  const order = shallowRef<number[]>([]);
  const canReorder = computed(
    () => !stale.value && !preparing.value && origin.value === host.active.value && order.value.some((id, index) => id !== index),
  );
  function moveParameter(index: number, step: -1 | 1) {
    const updated = order.value.slice();
    const [id] = updated.splice(index, 1);
    updated.splice(index + step, 0, id!);
    order.value = updated;
  }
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
    { purpose: 'extractLocal' as const, key: 'Mod-Alt-v' },
    { purpose: 'extractMethod' as const, key: 'Mod-Alt-m' },
  ];
  const commands = computed(() => {
    const file = host.active.value;
    if (!file || !analysis.canEdit.value) return [];
    const items: { purpose: JavaEditPurpose; key: string; label: string }[] = [];
    function add(purpose: JavaEditPurpose) {
      items.push({ purpose, key: keys.find((item) => item.purpose === purpose)?.key ?? '', label: labels[purpose] });
    }
    add('imports');
    add('quickImport');
    add('unusedImports');
    if (!file.document.lightweight.value) add('format');
    if (file.document.state.value.selection.ranges.length === 1 && !file.document.state.value.selection.main.empty) {
      add('extractLocal');
      add('extractMethod');
    }
    add('changeSignature');
    add('moveType');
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
    if (!file || !analysis.canEdit.value) return [];
    const selection = file.document.state.value.selection;
    const epoch = analysis.sourceEpoch.value;
    const current = () =>
      host.active.value === file && file.document.state.value.selection.eq(selection) && analysis.sourceEpoch.value === epoch;
    const options: Record<string, string> = {};
    if (!selection.main.empty && selection.ranges.length === 1)
      options.end = String(sourceOffset(file.document.content.value, selection.main.to));
    const result = await analysis.assist('actions', selection.main.from, null, options, 0, current);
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
    prompt.value = undefined;
    input.value = '';
    preparing.value = false;
    plan.value = null;
    order.value = [];
    origin.value = null;
    choices.value = {};
  }
  async function prepare(purpose: JavaEditPurpose, accept = false) {
    const file = host.active.value;
    if (!file || file.readOnly || applying.value) return;
    const extracting = purpose === 'extractLocal' || purpose === 'extractMethod';
    if (accept) {
      if (stale.value || origin.value !== file || (prompt.value ? !canSubmit.value : !complete.value))
        throw new AppError('源码或工程已变化，请返回原文件重新预览');
    } else {
      cancel();
      position = file.document.state.value.selection.main.from;
    }
    const options: Record<string, string> = { ...choices.value };
    if (accept && purpose === 'changeSignature') {
      if (!canReorder.value) throw new AppError('请先调整参数顺序');
      options.order = order.value.join(',');
    }
    const state = file.document.state.value;
    if (extracting || ['format', 'constructor', 'implement', 'getters', 'setters'].includes(purpose)) {
      const unit = state.facet(indentUnit);
      options.indent = unit === '\t' ? 'tab' : String(unit.length);
    }
    if (purpose === 'format' || extracting) {
      if (state.selection.ranges.length > 1) throw new AppError('请选中一段连续的 Java 代码');
      if (!state.selection.main.empty) options.end = String(sourceOffset(file.document.content.value, state.selection.main.to));
    }
    if ((extracting || purpose === 'moveType') && !accept) {
      if (extracting && !options.end) throw new AppError('请先选中需要提取的代码');
      epoch.value = analysis.sourceEpoch.value;
      origin.value = file;
      prompt.value = {
        purpose,
        label: labels[purpose],
        hint: purpose === 'moveType' ? '目标包名' : purpose === 'extractLocal' ? '局部变量名' : '方法名',
        options,
      };
      prepared();
      return;
    }
    const token = ++intent;
    const revision = analysis.sourceEpoch.value;
    const current = () => token === intent && revision === analysis.sourceEpoch.value;
    preparing.value = true;
    try {
      const identifier = prompt.value ? input.value.trim() : purpose === 'rename' ? name.value : null;
      const result = await analysis.assist(purpose, position, identifier, prompt.value?.options ?? options, 0, current);
      if (result && current()) {
        epoch.value = revision;
        origin.value = file;
        if (!result.conflicts.length) prompt.value = undefined;
        order.value = result.parameters?.map((_, index) => index) ?? [];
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
        if (!checked || stale.value) throw new AppError('源码或工程已变化，请重新预览', { action: 'code-refactor' });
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
    prompt,
    input,
    updateInput: (value: string) => {
      input.value = value;
    },
    canSubmit,
    submit: () => prepare(prompt.value!.purpose, true),
    name,
    choices,
    commands,
    keys,
    suggestions,
    order,
    moveParameter,
    canReorder,
    reorder: () => prepare('changeSignature', true),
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
