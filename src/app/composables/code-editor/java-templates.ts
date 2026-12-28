import { javaLanguage } from '@codemirror/lang-java';
import { closestRootForPath, relativePathFromRoot, pathBasename } from '@/shared/lib/paths';
import { AppError } from '@/shared/lib/errors';

export const gameTemplates = [
  { value: 'modPlugin', label: 'Mod 主插件' },
  { value: 'hullmod', label: '船体插件' },
  { value: 'system', label: '舰船系统脚本' },
  { value: 'weapon', label: '武器逐帧效果' },
  { value: 'beam', label: '光束效果' },
  { value: 'onHit', label: '弹体命中效果' },
  { value: 'onFire', label: '弹体发射效果' },
  { value: 'combat', label: '战斗插件' },
  { value: 'campaign', label: '战役监听器' },
  { value: 'systemAI', label: '舰船系统 AI' },
] as const;
export type GameTemplate = (typeof gameTemplates)[number]['value'];
export const javaTemplates = [
  { value: 'class', label: '类' },
  { value: 'interface', label: '接口' },
  { value: 'enum', label: '枚举' },
  ...gameTemplates,
] as const;
export type JavaTemplate = (typeof javaTemplates)[number]['value'];

const reserved = new Set(
  'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null _'.split(
    ' ',
  ),
);
export function javaTarget(target: string, roots: string[]) {
  const root = closestRootForPath(roots, target);
  if (!root) throw new AppError('请选择 Java 源码目录下的路径。可以在代码总览的工程配置中设置源码目录');
  const parts = relativePathFromRoot(root, target)
    .replace(/\.java$/u, '')
    .split('/');
  if (parts.some((part) => !/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(part) || reserved.has(part)))
    throw new AppError('包名和类型名需为有效的 Java 标识符，请用 / 分隔目录');
  const name = parts.pop()!;
  if (['var', 'yield', 'record', 'sealed', 'permits'].includes(name)) throw new AppError('请输入可用的 Java 类型名');
  return { name, parts, qualified: [...parts, name].join('.') };
}

export function javaTemplate(target: string, roots: string[], kind: Exclude<JavaTemplate, GameTemplate>) {
  const { name, parts } = javaTarget(target, roots);
  return (parts.length ? 'package ' + parts.join('.') + ';\n\n' : '') + 'public ' + kind + ' ' + name + ' {\n\n}\n';
}

// Use the declared package, including for files outside a source root.
export function javaDeclarations(text: string) {
  const tree = javaLanguage.parser.parse(text),
    declaration = tree.topNode.getChild('PackageDeclaration'),
    node = declaration?.getChild('ScopedIdentifier') ?? declaration?.getChild('Identifier');
  const parts: string[] = [];
  if (node)
    tree.iterate({
      from: node.from,
      to: node.to,
      enter(child) {
        if (child.name === 'Identifier') parts.push(text.slice(child.from, child.to));
      },
    });
  const names: string[] = [];
  for (let child = tree.topNode.firstChild; child; child = child.nextSibling) {
    const name = child.getChild(child.name === 'AnnotationTypeDeclaration' ? 'Identifier' : 'Definition');
    if (name) names.push(text.slice(name.from, name.to));
  }
  return { parts, names };
}

export function javaQualifiedName(file: string, text: string) {
  const { parts, names } = javaDeclarations(text);
  const base = pathBasename(file).replace(/\.java$/iu, '');
  const selected = names.includes(base) ? base : names.length === 1 ? names[0] : undefined;
  if (!selected) throw new AppError('无法确定当前文件的顶层 Java 类型');
  return [...parts, selected].join('.');
}
