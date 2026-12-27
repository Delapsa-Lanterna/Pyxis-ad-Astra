import { setTextScope, textSearchScope, withinTextScope } from '@/shared/runtime/text-search-scope';
import { EditorView, runScopeHandlers, type Panel } from '@codemirror/view';
import {
  SearchQuery,
  getSearchQuery,
  setSearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  selectMatches,
  replaceNext,
  replaceAll,
} from '@codemirror/search';

function icon(path: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'ui-control-icon');
  const shape = document.createElementNS(svg.namespaceURI, 'path');
  shape.setAttribute('d', path);
  svg.append(shape);
  return svg;
}
export function textFoldMarker(open: boolean) {
  const marker = document.createElement('span');
  marker.className = 'text-fold-marker';
  marker.title = open ? '折叠代码' : '展开代码';
  marker.append(icon(open ? 'm4 6 4 4 4-4' : 'm6 4 4 4-4 4'));
  return marker;
}
export function textFoldPlaceholder(view: EditorView, unfold: (event: MouseEvent) => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cm-foldPlaceholder';
  button.title = view.state.phrase('unfold');
  button.setAttribute('aria-label', view.state.phrase('folded code'));
  button.append(icon('M4 3H2v10h2m8-10h2v10h-2M6 8h4'));
  button.onclick = unfold;
  return button;
}

export function createTextSearchPanel(view: EditorView): Panel {
  const dom = document.createElement('div');
  dom.className = 'cm-search';
  let query = getSearchQuery(view.state);
  const field = (name: string, label: string) => {
    const input = document.createElement('input');
    input.name = name;
    input.className = 'cm-textfield';
    input.placeholder = input.ariaLabel = view.state.phrase(label);
    input.oninput = (event) => {
      if (!(event instanceof InputEvent && event.isComposing)) commit();
    };
    input.addEventListener('compositionend', commit);
    return input;
  };
  const search = field('search', 'Find'),
    replace = field('replace', 'Replace');
  search.setAttribute('main-field', 'true');
  const row = (className: string) => {
    const element = document.createElement('div');
    element.className = className;
    dom.append(element);
    return element;
  };
  const button = (name: string, label: string, action: (view: EditorView) => boolean) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.name = name;
    element.className = 'cm-button';
    element.textContent = view.state.phrase(label);
    element.onclick = () => action(view);
    return element;
  };
  const findRow = row('text-search-row');
  const next = button('next', 'next', findNext),
    previous = button('prev', 'previous', findPrevious),
    select = button('select', 'all', selectMatches);
  for (const [control, path] of [
    [next, 'M8 2v12m-5-5 5 5 5-5'],
    [previous, 'M8 14V2m-5 5 5-5 5 5'],
    [select, 'M2 6V2h4m4 0h4v4m0 4v4h-4m-4 0H2v-4M5 6h6M5 10h6'],
  ] as const) {
    const label = document.createElement('span');
    label.textContent = control.textContent;
    control.ariaLabel = control.title = label.textContent!;
    control.replaceChildren(icon(path), label);
  }
  findRow.append(search, next, previous, select);
  const close = button('close', 'close', closeSearchPanel);
  close.classList.add('ui-control-center');
  close.ariaLabel = close.textContent;
  close.replaceChildren(icon('m4 4 8 8m0-8-8 8'));
  findRow.append(close);
  const replaceRow = row('text-search-row');
  const all = button('replaceAll', 'replace all', confirmAll),
    replaceOne = button('replace', 'replace', replaceNext);
  replaceRow.append(replace, replaceOne, all);
  const options = row('text-search-options');
  const check = (name: string, label: string) => {
    const input = document.createElement('input'),
      wrapper = document.createElement('label');
    input.type = 'checkbox';
    input.name = name;
    input.onchange = commit;
    wrapper.append(input, view.state.phrase(label));
    options.append(wrapper);
    return input;
  };
  const sensitive = check('case', 'match case'),
    regexp = check('re', 'regexp'),
    word = check('word', 'by word');
  const selected = check('selection', '仅在选区中');
  const count = document.createElement('output');
  count.setAttribute('aria-label', '匹配数');
  options.append(count);
  let confirming = false,
    pending: ReturnType<typeof setTimeout> | undefined;
  let total = 0;
  const starts: number[] = [];
  function cancel() {
    confirming = false;
    all.textContent = view.state.phrase('replace all');
  }
  function confirmAll() {
    if (!confirming) {
      confirming = true;
      all.textContent = '确认替换 ' + total + ' 处';
      return true;
    }
    cancel();
    return replaceAll(view);
  }
  function report() {
    const main = view.state.selection.main;
    const index = starts.indexOf(main.from);
    const current = index >= 0 && main.to === ends[index];
    count.textContent = total ? (current ? index + 1 + ' / ' + total : '共 ' + total + ' 处') : '没有匹配结果';
  }
  const ends: number[] = [];
  function measure() {
    clearTimeout(pending);
    pending = undefined;
    starts.length = ends.length = total = 0;
    cancel();
    all.disabled = select.disabled = true;
    next.disabled = previous.disabled = replaceOne.disabled = !query.valid;
    if (!query.valid) {
      count.textContent = query.search ? '正则表达式无效' : '';
      return;
    }
    const cursor = query.getCursor(view.state);
    const advance = () => {
      const began = performance.now();
      for (;;) {
        const match = cursor.next();
        if (match.done) {
          pending = undefined;
          select.disabled = !total || total > 1000;
          select.title = total > 1000 ? '选择全部最多支持 1,000 处匹配' : view.state.phrase('all');
          all.disabled = !total;
          next.disabled = previous.disabled = replaceOne.disabled = !total;
          report();
          return;
        }
        if (total < 10000) {
          starts.push(match.value.from);
          ends.push(match.value.to);
        }
        total++;
        if (total % 256 === 0 && performance.now() - began >= 4) {
          pending = setTimeout(advance, 0);
          return;
        }
      }
    };
    count.textContent = '统计中…';
    if (view.state.doc.length > 65536) pending = setTimeout(advance, 100);
    else advance();
  }
  function selectionStatus() {
    selected.checked = !!view.state.field(textSearchScope);
    selected.disabled = !selected.checked && !view.state.selection.ranges.some((range) => !range.empty);
  }
  function commit() {
    const next = new SearchQuery({
      search: search.value,
      replace: replace.value,
      caseSensitive: sensitive.checked,
      regexp: regexp.checked,
      wholeWord: word.checked,
      test: selected.checked ? withinTextScope : undefined,
    });
    const scope = view.state.field(textSearchScope);
    const target = selected.checked ? (scope ?? view.state.selection) : null;
    if (!next.eq(query) || scope !== target) view.dispatch({ effects: [setSearchQuery.of(next), setTextScope.of(target)] });
  }
  function sync() {
    query = getSearchQuery(view.state);
    search.value = query.search;
    replace.value = query.replace;
    sensitive.checked = query.caseSensitive;
    regexp.checked = query.regexp;
    word.checked = query.wholeWord;
    search.setAttribute('aria-invalid', String(query.search !== '' && !query.valid));
    replaceRow.hidden = view.state.readOnly;
  }
  dom.onkeydown = (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && confirming) {
      cancel();
      event.preventDefault();
      event.stopPropagation();
      search.focus();
      return;
    }
    if (runScopeHandlers(view, event, 'search-panel')) event.preventDefault();
    else if (event.key === 'Enter' && (event.target === search || event.target === replace)) {
      event.preventDefault();
      if (event.target === search) (event.shiftKey ? findPrevious : findNext)(view);
      else if (event.target === replace) replaceNext(view);
    }
  };
  sync();
  selectionStatus();
  measure();
  return {
    destroy: () => clearTimeout(pending),
    dom,
    top: true,
    mount: () => search.select(),
    update: (update) => {
      const changed = !getSearchQuery(update.state).eq(query) || update.state.readOnly !== update.startState.readOnly;
      const scopeChanged = update.state.field(textSearchScope) !== update.startState.field(textSearchScope);
      if (changed) sync();
      if (changed || scopeChanged || update.selectionSet) selectionStatus();
      if (changed || scopeChanged || update.docChanged) measure();
      else if (update.selectionSet && !pending && query.valid) report();
    },
  };
}
