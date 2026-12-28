import { dialogBody, dialogFiles, dialogSelect } from '@/shared/ui/dialog-content';
import { ref } from 'vue';
import type { EntityEditTarget, AppFeedback, EntityIdentityIntent, RowData, JsonComposition } from '@/shared/types';
import { entityContentIdField, trimmedEntityStringField } from '@/domain/project/entity-definitions';
import { composeJson } from '@/domain/json-composition';

interface EntityIdChange {
  target: EntityEditTarget;
  before: RowData;
  after: RowData;
  composition?: JsonComposition;
}
const entityNames = {
  faction: '势力',
  skin: '皮肤',
  variant: '装配',
  projectile: '弹体',
  ship: '舰船',
  weapon: '武器',
  system: '战术系统',
  skill: '技能',
  mission: '战役',
};
export function entityIdPresenceChanged({ target, before, after }: EntityIdChange) {
  const field = entityContentIdField(target.kind);
  return Boolean(trimmedEntityStringField(before, field)) !== Boolean(trimmedEntityStringField(after, field));
}
function baseSources(composition: JsonComposition | undefined, field: string) {
  return (composition?.layers ?? []).map(({ source, data }) =>
    dialogBody(
      source.source === 'core' ? '原版文件：' : '引用的 Mod：' + (source.reference?.modRoot ?? source.root),
      dialogFiles([source.path]),
      data[field] ? 'ID：' + String(data[field]) : '未填写 ID',
    ),
  );
}
export function entityChangeContent({ target, before, after, composition }: EntityIdChange) {
  const field = entityContentIdField(target.kind),
    previous = trimmedEntityStringField(before, field),
    next = trimmedEntityStringField(after, field),
    baseId = trimmedEntityStringField(composeJson({}, composition), field),
    effectiveId = after[field] === '' ? trimmedEntityStringField(composeJson({ [field]: '' }, composition), field) : baseId;
  const name = target.write.relPath.split('/').at(-1)!,
    stem = name.replace(/\.[^.]+$/, '');
  return dialogBody(
    next
      ? `将 ${field} 设为 ${next}。保存前需要填齐必填字段。`
      : after[field] === ''
        ? `将 ${field} 保存为空字符串。${baseId && !effectiveId ? '空字符串会覆盖 ID ' + baseId + '。' : ''}`
        : `从这份文件中删除 ID ${previous}。`,
    dialogFiles([target.write.path]),
    ...(!next
      ? [
          effectiveId ? `沿用 ID ${effectiveId}。` : `编辑器会用文件名 ${stem} 识别这份文件。`,
          '可省略必填字段。已填写的内容仍需符合类型和取值要求。',
        ]
      : []),
    '文件名为 ' + name + '。',
    ...baseSources(composition, field),
  );
}
export async function confirmEntityIdChanges(
  feedback: AppFeedback | undefined,
  changes: EntityIdChange[],
  additional: Array<ReturnType<typeof dialogBody> | (() => ReturnType<typeof dialogBody>)> = [],
  actionText = '保存',
): Promise<boolean> {
  const affected = [...new Map(changes.map((change) => [change.target.write.path, change])).values()].filter(entityIdPresenceChanged);
  if (!affected.length && !additional.length) return true;
  if (!feedback) return false;
  return (
    (await feedback.choose({
      title: '保存这些文件？',
      cancelText: '返回编辑',
      content: () =>
        dialogBody(...affected.map(entityChangeContent), ...additional.map((item) => (typeof item === 'function' ? item() : item))),
      choices: [{ label: actionText, value: 'save', type: 'warning' }],
    })) === 'save'
  );
}
/** Settles the captured identity and filename together before submitting the save. */
export async function chooseEntityFilename(
  feedback: AppFeedback | undefined,
  source: EntityEditTarget,
  intent: Pick<EntityIdentityIntent, 'nextId' | 'nextWrite' | 'filenameTaken' | 'inherits'>,
  content?: Omit<EntityIdChange, 'target'>,
): Promise<boolean | null> {
  const change = content && { ...content, target: source };
  const filenameChoice = source.state !== 'create' && source.id !== intent.nextId && (intent.filenameTaken || intent.inherits);
  if (!filenameChoice && (!change || !entityIdPresenceChanged(change))) return false;
  if (!feedback) return null;
  const field = entityContentIdField(source.kind),
    filenameId = source.write.relPath
      .split('/')
      .at(-1)!
      .replace(/\.[^.]+$/, '');
  const keptId = change ? String(composeJson(change.after, change.composition)[field] || filenameId) : intent.nextId;
  const registration =
    source.kind === 'faction'
      ? source.linkedRecord?.kind === 'index'
        ? ['同时更新当前 Mod 的 factions.csv。', '原路径：' + source.write.relPath, '保存后：' + intent.nextWrite.relPath]
        : ['将文件路径加入当前 Mod 的 factions.csv。']
      : [];
  const handling = ref(intent.filenameTaken ? 'keep' : 'rename');
  const choice = await feedback.choose({
    title: intent.filenameTaken ? '已有同名文件' : '保存' + entityNames[source.kind] + '修改？',
    cancelText: '返回编辑',
    content: () =>
      filenameChoice
        ? dialogBody(
            change && !trimmedEntityStringField(change.after, field)
              ? (change.after[field] === '' ? '将 ' + field + ' 保存为空字符串。' : '从当前文件中删除 ' + field + '。') +
                  '可省略必填字段。已填写的内容仍需符合类型和取值要求。'
              : '将 ID ' + source.id + ' 改为 ' + intent.nextId + '。',
            '当前文件：',
            dialogFiles([source.write.path]),
            ...(intent.filenameTaken
              ? ['以下文件已存在，保存时会保留它。', dialogFiles([intent.nextWrite.path])]
              : [
                  dialogSelect('文件名处理', handling, [
                    { label: '更改文件名', value: 'rename' },
                    { label: '保留文件名', value: 'keep' },
                  ]),
                ]),
            ...(handling.value === 'rename'
              ? [
                  '保存到：',
                  dialogFiles([intent.nextWrite.path]),
                  ...registration,
                  ...(intent.inherits ? ['原路径将恢复使用原版或其他 Mod 提供的内容。'] : []),
                  '保存前会按新路径检查必填字段。',
                ]
              : [
                  `文件名不变，${entityNames[source.kind]} ID 为 ${keptId}。`,
                  ...(intent.inherits ? ['同一路径下的原版或其他 Mod 文件仍会参与合并。'] : []),
                  ...(source.kind === 'faction' ? ['factions.csv 中的文件路径不变。'] : []),
                ]),
            ...baseSources(content?.composition, field),
          )
        : dialogBody(
            entityChangeContent({ ...change!, target: { ...source, write: intent.nextWrite } }),
            ...(source.write.path !== intent.nextWrite.path ? ['原文件：', dialogFiles([source.write.path]), ...registration] : []),
          ),
    choices: [{ label: '保存', value: 'save', type: 'warning' }],
  });
  return choice === 'save' ? Boolean(filenameChoice && handling.value === 'keep') : null;
}
