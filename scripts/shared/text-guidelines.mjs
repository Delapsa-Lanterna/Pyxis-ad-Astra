import ts from 'typescript';
import { parse } from '@vue/compiler-dom';
import { stripRustCommentsAndStrings, stripRustTestBlocks } from './rust-source.mjs';

const CJK_LATIN_BOUNDARY = /\p{Script=Han}([^\S\r\n]*)(?=[A-Za-z])|[A-Za-z]([^\S\r\n]*)(?=\p{Script=Han})/gu;
const MASK_CHAR = '\uE000';
const BANNED_PUNCTUATION = /[“”‘’（）]/gu;
const TEXT_EXTENSIONS = new Set(['.css', '.html', '.js', '.json', '.md', '.mjs', '.rs', '.toml', '.ts', '.vue']);
const TEST_PATH =
  /(?:^|\/)(?:test|tests|testdata|test_support|__tests__|__snapshots__|\.vitest)(?:\/|$)|(?:^|\/)(?:test_support|tests?)\.[^.]+$|_tests?\.rs$|(?:\.spec|\.test|\.check)\.[^.]+$/;

/** @typedef {{ rel: string, text: string }} TextFile */
/** @typedef {{ start: number, text: string, strictOuter?: boolean }} TextCandidate */

/** @param {string} rel @param {string} extension */
export function isTextGuidelineFile(rel, extension) {
  return TEXT_EXTENSIONS.has(extension) && !rel.startsWith('scripts/') && !TEST_PATH.test(rel);
}

/** @param {TextFile[]} files @returns {string[]} */
export function checkTextGuidelines(files) {
  /** @type {string[]} */
  const failures = [];
  for (const file of files) {
    const extension = file.rel.slice(file.rel.lastIndexOf('.'));
    if (!isTextGuidelineFile(file.rel, extension)) continue;
    const text = extension === '.rs' ? stripRustTestBlocks(stripRustCommentsAndStrings(file.text), file.text) : file.text;
    for (const candidate of extractCandidates(file.rel, text)) scanCandidate(file.rel, file.text, candidate, failures);
  }
  return failures;
}

/** @param {string} rel @param {string} text @returns {TextCandidate[]} */
function extractCandidates(rel, text) {
  const extension = rel.slice(rel.lastIndexOf('.'));
  if (extension === '.md') return [{ start: 0, text: text.replace(/```[\s\S]*?```|`[^`]*`/g, mask), strictOuter: true }];
  if (extension === '.json') return jsonValueCandidates(text);
  if (extension === '.vue' || extension === '.html') return markupCandidates(text, extension === '.vue');
  if (extension === '.ts' || extension === '.js' || extension === '.mjs') return scriptCandidates(text);
  return quotedCandidates(text);
}

/** @param {string} text @returns {TextCandidate[]} */
function jsonValueCandidates(text) {
  const candidates = [];
  const visibleKey =
    /^(?:label|description|title|name|displayName|message|text|content|placeholder|alt|ariaLabel|heading|summary|hint|error|warning|success|actionText)$/u;
  for (const match of text.matchAll(/"([^"\\]+)"\s*:\s*"((?:\\.|[^"\\])*)"/gu)) {
    const start = match.index ?? 0;
    candidates.push({
      start: start + match[0].length - 1 - /** @type {string} */ (match[2]).length,
      text: maskEscapes(/** @type {string} */ (match[2])),
      strictOuter: visibleKey.test(/** @type {string} */ (match[1])),
    });
  }
  return candidates;
}

/** @param {string} text @param {number} [base] @returns {TextCandidate[]} */
function scriptCandidates(text, base = 0) {
  if (!/[\p{Script=Han}“”‘’（）]/u.test(text)) return [];
  const source = ts.createSourceFile('visible.ts', text, ts.ScriptTarget.Latest, true);
  /** @type {TextCandidate[]} */
  const candidates = [];
  /** @param {import('typescript').Node} node */
  function visit(node) {
    if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) {
      // A set of characters used by the line breaker is data, even when it contains restricted punctuation.
      if (ts.isStringLiteral(node) && /^[\p{P}\p{S}]+$/u.test(node.text)) {
        const call = node.parent;
        const owner = ts.isCallExpression(call) && call.expression.getText(source) === 'Array.from' ? call.parent : call;
        if (ts.isNewExpression(owner) && owner.expression.getText(source) === 'Set') return;
      }
      const start = node.getStart(source) + 1;
      const end = node.end - (node.kind === ts.SyntaxKind.TemplateHead || node.kind === ts.SyntaxKind.TemplateMiddle ? 2 : 1);
      candidates.push({ start: base + start, text: maskEscapes(text.slice(start, end)) });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return candidates;
}

/** @param {string} text @param {boolean} sfc @returns {TextCandidate[]} */
function markupCandidates(text, sfc) {
  /** @type {TextCandidate[]} */
  const candidates = [];
  /** @param {import('@vue/compiler-dom').RootNode | import('@vue/compiler-dom').TemplateChildNode} node */
  function visit(node) {
    if (node.type === 2) candidates.push({ start: node.loc.start.offset, text: node.loc.source, strictOuter: true });
    if (node.type === 5) candidates.push(...scriptCandidates(node.content.loc.source, node.content.loc.start.offset));
    if (node.type === 1) {
      if (node.tag === 'style') return;
      if (node.tag === 'script') {
        for (const child of node.children) candidates.push(...scriptCandidates(child.loc.source, child.loc.start.offset));
        return;
      }
      for (const prop of node.props) {
        if (prop.type === 7 && prop.exp) candidates.push(...scriptCandidates(prop.exp.loc.source, prop.exp.loc.start.offset));
        if (prop.type !== 6 || !prop.value) continue;
        const { source, start } = prop.value.loc;
        const quoted = /^['"]/u.test(source);
        candidates.push({ start: start.offset + Number(quoted), text: quoted ? source.slice(1, -1) : source, strictOuter: true });
      }
    }
    if (node.type === 0 || node.type === 1) for (const child of node.children) visit(child);
  }
  visit(parse(text, { parseMode: sfc ? 'sfc' : 'html' }));
  return candidates;
}

/** @param {string} text @returns {TextCandidate[]} */
function quotedCandidates(text) {
  const candidates = [];
  const pattern = /(?:r#+"([\s\S]*?)"#+|`(?:\\.|[^`\\])*`|'(?:\\.|[^'\\\r\n])'|"(?:\\.|[^"\\])*")/gu;
  for (const match of text.matchAll(pattern)) {
    const raw = match[0];
    const rawString = raw.startsWith('r');
    const prefix = rawString ? raw.indexOf('"') + 1 : 1;
    const suffix = rawString ? (raw.match(/"#*$/u)?.[0].length ?? 0) : 1;
    let content = raw.slice(prefix, raw.length - suffix);
    if (raw.startsWith('`')) content = content.replace(/\$\{[\s\S]*?\}/g, mask);
    if (!rawString) content = maskEscapes(content);
    candidates.push({ start: (match.index ?? 0) + prefix, text: content });
  }
  return candidates;
}

/** @param {string} rel @param {string} source @param {TextCandidate} candidate @param {string[]} failures */
function scanCandidate(rel, source, candidate, failures) {
  let previous = '';
  let start = 0;
  for (const end of candidate.text.matchAll(/[。！？\n\r]/gu)) {
    const stop = end.index + 1;
    const sentence = candidate.text.slice(start, stop).trimStart();
    if (sentence === previous && /\p{Script=Han}/u.test(sentence) && !sentence.includes(MASK_CHAR))
      report(rel, source, candidate.start + stop - sentence.length, 'text.repeated-sentence', '相邻两句完全相同，请删除重复提示', failures);
    previous = sentence;
    start = stop;
  }
  for (const match of candidate.text.matchAll(BANNED_PUNCTUATION)) {
    report(
      rel,
      source,
      candidate.start + (match.index ?? 0),
      'text.punctuation',
      `中文标点 ${match[0]} 不允许出现在可见文字中，改为对应英文标点`,
      failures,
    );
  }
  for (const match of candidate.text.matchAll(CJK_LATIN_BOUNDARY)) {
    if ((match[1] ?? match[2]) === ' ') continue;
    report(
      rel,
      source,
      candidate.start + (match.index ?? 0),
      'text.cjk-latin-space',
      'CJK 字符与英文字符序列之间必须有一个 ASCII 空格',
      failures,
    );
  }
  const checkOuterSpace = candidate.strictOuter || /\p{Script=Han}/u.test(candidate.text);
  if (!checkOuterSpace) return;
  const quoteOpen = new Map();
  for (let index = 0; index < candidate.text.length; index += 1) {
    const character = candidate.text.charAt(index);
    const apostrophe =
      character === "'" && /[A-Za-z0-9]/u.test(candidate.text[index - 1] ?? '') && /[A-Za-z0-9]/u.test(candidate.text[index + 1] ?? '');
    if (!['"', "'", '(', ')'].includes(character) || apostrophe) continue;
    if (character === '(' && isFunctionCallOpening(candidate.text, index)) continue;
    const opening = character === '(' || ((character === '"' || character === "'") && !quoteOpen.get(character));
    const direction = opening ? -1 : 1;
    if (character === '"' || character === "'") quoteOpen.set(character, !quoteOpen.get(character));
    if (!outerSpaceIsValid(candidate.text, index, direction))
      report(rel, source, candidate.start + index, 'text.outer-space', '英文引号或圆括号与相邻文字之间必须有一个 ASCII 空格', failures);
  }
}

/** @param {string} text @param {number} index */
function isFunctionCallOpening(text, index) {
  return /(?:^|[^A-Za-z0-9_$-])[A-Za-z_$][A-Za-z0-9_$-]*$/u.test(text.slice(0, index));
}

/** @param {string} text */
function maskEscapes(text) {
  // Keep the source offsets of escaped quotes and the width of an escaped tab.
  return text.replace(/\\[\s\S]/gu, (escape) => {
    if (escape === '\\t') return '\t\t';
    return /^\\["']$/u.test(escape) ? escape : mask(escape);
  });
}

/** @param {string} value */
function mask(value) {
  return MASK_CHAR.repeat(value.length);
}

/** @param {string} text @param {number} index @param {number} direction */
function outerSpaceIsValid(text, index, direction) {
  if (direction === -1 && text[index - 1] === '\\') index -= 1;
  let next = index + direction;
  while (/[^\S\r\n]/u.test(text[next] ?? '')) next += direction;
  const adjacent = text[next];
  if (adjacent === undefined || /[\r\n\p{P}\p{S}]/u.test(adjacent)) return true;
  return next === index + 2 * direction && text[index + direction] === ' ';
}

/** @param {string} rel @param {string} source @param {number} offset @param {string} rule @param {string} message @param {string[]} failures */
function report(rel, source, offset, rule, message, failures) {
  const prefix = source.slice(0, offset);
  failures.push(`${rel}:${prefix.split('\n').length}:${prefix.slice(prefix.lastIndexOf('\n') + 1).length + 1} ${rule}: ${message}`);
}
