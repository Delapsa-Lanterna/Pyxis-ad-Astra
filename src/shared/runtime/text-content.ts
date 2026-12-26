import { Text } from '@codemirror/state';

export interface TextContent {
  readonly text: Text;
  readonly endings: Text;
  readonly newline: string;
  readonly uniform: boolean;
}
export const separators: Record<string, string> = { l: '\n', c: '\r\n', r: '\r' };
export const codeFor = (newline: string) => (newline === '\r\n' ? 'c' : newline === '\r' ? 'r' : 'l');
export function readTextContent(source: string): TextContent {
  const endings = source.match(/\r\n|\r|\n/g) ?? [],
    newline = endings[0] ?? '\n';
  return {
    text: Text.of(source.split(/\r\n|\r|\n/)),
    endings: Text.of([endings.map(codeFor).join('')]),
    newline,
    uniform: endings.every((ending) => ending === newline),
  };
}
export function writeTextContent(value: TextContent): string {
  if (value.uniform) return value.text.sliceString(0, value.text.length, value.newline);
  const endings = value.endings.toString(),
    parts: string[] = [];
  let index = 0;
  for (const line of value.text.iterLines()) {
    parts.push(line);
    if (index < endings.length) parts.push(separators[endings[index]!]!);
    index++;
  }
  return parts.join('');
}
export const sameTextContent = (left: TextContent, right: TextContent) =>
  left === right || (left.text.eq(right.text) && left.endings.eq(right.endings));
// JDT counts both CRLF code units; CodeMirror stores each line separator as one.
const newlineOffsets = new WeakMap<Text, Uint32Array>();
export function sourceOffset(value: TextContent, offset: number): number {
  if (value.uniform) return offset + (value.newline === '\r\n' ? value.text.lineAt(offset).number - 1 : 0);
  let counts = newlineOffsets.get(value.endings);
  if (!counts) {
    counts = new Uint32Array(value.endings.length + 1);
    let index = 0;
    for (const chunk of value.endings.iter())
      for (const ending of chunk) {
        counts[index + 1] = counts[index]! + Number(ending === 'c');
        index++;
      }
    newlineOffsets.set(value.endings, counts);
  }
  return offset + counts[value.text.lineAt(offset).number - 1]!;
}
export function displayOffset(value: TextContent, offset: number): number {
  let low = 0,
    high = value.text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (sourceOffset(value, middle) <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}
export function sourceSlice(value: TextContent, from: number, to: number): string {
  return writeTextContent({
    ...value,
    text: value.text.slice(from, to),
    endings: value.endings.slice(value.text.lineAt(from).number - 1, value.text.lineAt(to).number - 1),
  });
}

export const longLineLimit = 20000;
const longLines = new WeakMap<Text, boolean>();
export function hasLongTextLine(text: Text): boolean {
  if (text.length <= longLineLimit) return false;
  const cached = longLines.get(text);
  if (cached !== undefined) return cached;
  // Immutable children share complete lines, so edits revisit only changed branches.
  const found = text.children ? text.children.some(hasLongTextLine) : [...text.iterLines()].some((line) => line.length > longLineLimit);
  longLines.set(text, found);
  return found;
}
