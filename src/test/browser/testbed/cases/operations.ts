import { frame, settled, until } from '../../timing';
import type { Assertion } from '../../contracts';
export const recordAssertion = (assertions: Assertion[], name: string, actual: Assertion['actual'], expected: Assertion['expected']) => {
  assertions.push({ name, actual, expected, pass: actual === expected });
};
export async function scrollList(
  element: HTMLElement,
  count: number,
  rowHeight: number,
  selector: string,
  metrics: Record<string, number>,
  assertions: Assertion[],
) {
  const first = element.querySelector<HTMLElement>(selector)!;
  const identity = (row: HTMLElement) => row.dataset.rowKey ?? row.dataset.entryId!;
  const key = identity(first),
    text = first.textContent!;
  const header = first.dataset.rowKey ? rowHeight : 0;
  const page = Math.ceil(element.clientHeight / rowHeight);
  const seen = new Set<string>();
  let peak = 0;
  async function scroll(top: number) {
    element.scrollTop = top;
    element.dispatchEvent(new Event('scroll'));
    await settled();
    // The list can need several frames to deliver the entire viewport after a jump.
    await until(() => {
      const start = Math.floor(element.scrollTop / rowHeight);
      const end = Math.min(count, Math.ceil((element.scrollTop + element.clientHeight - header) / rowHeight));
      const origin = element.getBoundingClientRect().top + element.clientTop - element.scrollTop + header;
      const nodes = element.querySelectorAll<HTMLElement>(selector);
      peak = Math.max(peak, nodes.length);
      let expected = start;
      for (const row of nodes) {
        const index = Math.round((row.getBoundingClientRect().top - origin) / rowHeight);
        if (index === expected && index < end) {
          seen.add(identity(row));
          expected++;
        }
      }
      return expected === end;
    }, '列表可视行 ' + element.scrollTop);
    await frame();
  }
  // Overlapping windows must keep the node. A distant window must release it and restore its document identity on return.
  await scroll(element.clientHeight / 2);
  await scroll(0);
  recordAssertion(assertions, '返回后首行节点保留', first === element.querySelector(selector), true);
  const bottom = Math.max(0, element.scrollHeight - element.clientHeight);
  const outside = Math.floor(bottom / rowHeight) > page;
  const start = performance.now();
  await scroll(bottom / 2);
  await scroll(bottom);
  recordAssertion(assertions, '首行按预读范围驻留', element.contains(first), !outside);
  await scroll(0);
  await scroll(bottom);
  await scroll(0);
  metrics.roundTrip = performance.now() - start;
  const returned = element.querySelector<HTMLElement>(selector)!;
  metrics.firstNodeRetained = Number(first === returned);
  recordAssertion(assertions, '远距离往返节点寿命', metrics.firstNodeRetained, Number(!outside));
  recordAssertion(assertions, '首行身份恢复', identity(returned), key);
  recordAssertion(assertions, '首行内容恢复', returned.textContent!, text);
  const traversal = performance.now();
  seen.clear();
  const step = Math.max(1, Math.floor((element.clientHeight - header) / rowHeight)) * rowHeight;
  for (let top = 0; top < bottom; top += step) await scroll(top);
  await scroll(bottom);
  await scroll(0);
  metrics.traverse = performance.now() - traversal;
  metrics.mountedRows = element.querySelectorAll(selector).length;
  metrics.peakRows = peak;
  metrics.visited = seen.size;
  recordAssertion(assertions, '遍历所有记录身份', seen.size, count);
  recordAssertion(assertions, '挂载上限为可视区和上下预读行', peak <= page * 3 + 1, true);
}
