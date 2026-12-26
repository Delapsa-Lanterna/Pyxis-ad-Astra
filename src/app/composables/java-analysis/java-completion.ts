import {
  pickedCompletion,
  snippet,
  snippetCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import type { Text } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import type { JavaAssistance } from '@/shared/types';
import { displayOffset, type TextContent } from '@/shared/runtime/text-document';

type Item = JavaAssistance['candidates'][number];
const templates = [
  ['fori', '计数循环', 'for (int #{1:i} = 0; #{1:i} < #{2:count}; #{1:i}++) {\n\t#{0}\n}'],
  ['foreach', '遍历集合', 'for (#{1:Type} #{2:item} : #{3:items}) {\n\t#{0}\n}'],
  ['if', '条件判断', 'if (#{1:condition}) {\n\t#{0}\n}'],
  ['while', '条件循环', 'while (#{1:condition}) {\n\t#{0}\n}'],
  ['try', '异常处理', 'try {\n\t#{1}\n} catch (#{2:Exception} #{3:error}) {\n\t#{0}\n}'],
  ['sout', '打印一行', 'System.out.println(#{1:value});#{0}'],
  ['psvm', '程序入口', 'public static void main(String[] args) {\n\t#{0}\n}'],
  ['psf', '公开静态常量', 'public static final #{1:Type} #{2:NAME} = #{3:value};#{0}'],
] as const;
const snippets = templates.map(([label, detail, text]) => snippetCompletion(text, { label, type: 'snippet', detail, boost: 16 }));

function parameters(item: Item) {
  return item.parameters?.map((type, index) => ({ type, name: item.names?.[index] || 'arg' + index })) ?? [];
}
function option(item: Item, content: TextContent): Completion {
  const params = parameters(item);
  const call = params.length && item.kind === 'method' && item.text.endsWith('()');
  const detail = item.kind === 'method' && item.owner ? item.detail + ' · ' + item.owner : item.detail;
  const imports = item.imports?.map((edit) => ({
    from: displayOffset(content, edit.from),
    to: displayOffset(content, edit.to),
    insert: edit.text,
  }));
  const completion: Completion = {
    label: item.label,
    detail: detail + (imports?.length ? ' · 自动导入' : ''),
    type: item.kind,
    boost: Math.min(95, item.relevance - 45),
  };
  if (call) {
    const body = params.map(({ name }, index) => '#{' + (index + 1) + ':' + name + '}').join(', ');
    completion.apply = snippet(item.text.slice(0, -1) + body + ')#{0}');
  } else if (imports?.length) {
    completion.apply = (view, selected, from, to) => {
      const changes = view.state.changes([...imports, { from, to, insert: item.text }]);
      view.dispatch({
        changes,
        selection: { anchor: changes.mapPos(to, 1) },
        annotations: [pickedCompletion.of(selected), isolateHistory.of('full')],
        scrollIntoView: true,
        userEvent: 'input.complete',
      });
    };
  } else completion.apply = item.text;
  return completion;
}

export function javaOptions(context: CompletionContext, content: TextContent, items: Item[]): CompletionResult | null {
  const prefix = context.matchBefore(/[\p{ID_Continue}$]+$/u);
  const word = prefix?.from ?? context.pos;
  const member = word > 0 && context.state.sliceDoc(word - 1, word) === '.';
  const choices = items.filter((item) => item.from >= 0 && item.to >= item.from);
  const from = choices.length ? displayOffset(content, choices[0]!.from) : word;
  const to = choices.length ? displayOffset(content, choices[0]!.to) : context.pos;
  const options = choices.map((item) => option(item, content));
  if (!member && from === word && (context.explicit || prefix?.text))
    for (const entry of snippets) if (entry.label.startsWith(prefix?.text ?? '')) options.push(entry);
  if (!options.length) return null;
  return {
    from,
    to,
    options,
    validFor: /^[\p{ID_Continue}$]*$/u,
    map(current, changes) {
      // Import offsets remain valid while the user narrows the same identifier.
      return changes.touchesRange(0, Math.max(0, from - 1)) ? null : current;
    },
  };
}
// An unfinished quote or block comment can be recovered as a Java identifier. Carry just
// the multiline lexical state across immutable Text children, including after a local edit.
type Mode = '' | '/*' | '"""';
const ends = new WeakMap<Text, Map<Mode, Mode>>();
function scan(line: string, start: Mode) {
  let mode: string = start;
  let quote = -1;
  for (let index = 0; index < line.length; index++) {
    const c = line[index]!;
    if (mode === '/*') {
      const end = line.indexOf('*/', index);
      if (end < 0) break;
      index = end + 1;
      mode = '';
    } else if (mode) {
      if (c === '\\') index++;
      else if (line.startsWith(mode, index)) {
        index += mode.length - 1;
        mode = '';
        quote = -1;
      }
    } else if (c === '/' && line[index + 1] === '/') return { mode: '//', quote: -1 };
    else if (c === '/' && line[index + 1] === '*') {
      mode = '/*';
      index++;
    } else if (c === '"' && line.startsWith('"""', index)) {
      mode = '"""';
      index += 2;
    } else if (c === '"' || c === "'") {
      mode = c;
      if (c === '"') quote = index;
    }
  }
  return { mode, quote };
}
function endMode(text: Text, initial: Mode): Mode {
  const cache = ends.get(text) ?? new Map<Mode, Mode>();
  const cached = cache.get(initial);
  if (cached !== undefined) return cached;
  let state = initial;
  if (text.children) for (const child of text.children) state = endMode(child, state);
  else
    for (const line of text.iterLines()) {
      const { mode } = scan(line, state);
      state = mode === '/*' || mode === '"""' ? mode : '';
    }
  cache.set(initial, state);
  ends.set(text, cache);
  return state;
}
export function javaContextAt(doc: Text, position: number) {
  const line = doc.lineAt(position);
  const start = line.from ? endMode(doc.slice(0, line.from - 1), '') : '';
  const { mode, quote } = scan(line.text.slice(0, position - line.from), start);
  return { mode, quote: quote < 0 ? -1 : line.from + quote };
}
export function javaCodeAt(context: CompletionContext, location = javaContextAt(context.state.doc, context.pos)) {
  return (context.explicit || !!context.matchBefore(/[\p{ID_Continue}$.]+$/u)) && !location.mode;
}

export function parameterHint(result: Pick<JavaAssistance, 'argument' | 'candidates'>) {
  const dom = document.createElement('div');
  dom.className = 'code-signature code-parameters';
  const active = result.argument;
  dom.append('参数 ' + (active + 1));
  for (const item of result.candidates) {
    const row = document.createElement('div');
    const params = parameters(item);
    if (!item.parameters) row.textContent = item.label + ' ' + item.detail;
    else {
      row.append((item.owner ? item.owner + '.' : '') + item.label + '(');
      params.forEach(({ name, type }, index) => {
        if (index) row.append(', ');
        const part = document.createElement(index === active ? 'strong' : 'span');
        part.textContent = type + ' ' + name;
        row.append(part);
      });
      row.append(')');
    }
    dom.append(row);
  }
  return dom;
}
