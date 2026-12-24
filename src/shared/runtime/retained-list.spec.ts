import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { h, nextTick, ref, shallowReactive } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRetainedList } from './retained-list';
import { appLogQueue } from './app-log-queue';
import type { AppLogEntry } from '@/shared/types';
interface Item {
  id: string;
  value: string;
}
let wrapper: VueWrapper,
  time = 0;
const frames = new Map<number, FrameRequestCallback>();
beforeEach(() => {
  frames.clear();
  time = 0;
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++next, callback);
    return next;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
});
afterEach(() => {
  wrapper?.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function flush() {
  await nextTick();
  while (frames.size) {
    const pending = [...frames];
    frames.clear();
    for (const [, callback] of pending) callback((time += 16));
    await flushPromises();
  }
  await nextTick();
}
function fixture(maxBatchSize = Infinity, rowHeight = 24) {
  const keys = ref(Array.from({ length: 200 }, (_, index) => String(index)));
  const records = shallowReactive(new Map(keys.value.map((id) => [id, shallowReactive({ id, value: id })])));
  const resolve = vi.fn((key: string) => records.get(key));
  let list!: ReturnType<typeof useRetainedList<Item>>;
  wrapper = mount(
    {
      setup() {
        list = useRetainedList(
          () => keys.value,
          resolve,
          (item) => item.id,
          rowHeight,
          maxBatchSize,
        );
        return () =>
          h(
            'section',
            list.entries.value.map((view) =>
              view.kind === 'gap'
                ? h('div', { key: view.key })
                : h('input', {
                    key: view.key,
                    'data-id': view.item.id,
                    style: view.hidden ? 'display:none' : undefined,
                    value: view.item.value,
                    onVnodeMounted: () => {
                      time++;
                    },
                    onInput: (event: Event) => {
                      view.item.value = (event.target as HTMLInputElement).value;
                    },
                  }),
            ),
          );
      },
    },
    { attachTo: document.body },
  );
  const scroll = (index: number) => list.setViewportMetrics({ clientHeight: 120, scrollTop: index * 24 });
  return { keys, records, list, scroll, resolve };
}
describe('retained list lifecycle', () => {
  it('records range changes, hiding and owner release while releasing filtered nodes', async () => {
    const records: AppLogEntry[] = [];
    appLogQueue.install(async (entries) => {
      records.push(...entries);
    }, vi.fn());
    appLogQueue.setLevel('debug');
    try {
      const own = fixture();
      own.scroll(0);
      await flush();
      const first = wrapper.get('[data-id="0"]').element;
      const original = [...own.keys.value];
      own.keys.value = ['100'];
      await flush();
      own.keys.value = original;
      await flush();
      expect(wrapper.get('[data-id="0"]').element).not.toBe(first);
      wrapper.unmount();
      await appLogQueue.flush();
      for (const code of ['list.range_changed', 'list.item_hidden', 'list.released'])
        expect(records.some((record) => record.code === code)).toBe(true);
      expect(new Set(records.map((record) => record.fields?.listId)).size).toBe(1);
    } finally {
      appLogQueue.setLevel('info');
    }
  });
  it('keeps unloaded space before measurement and respects custom row heights and partial rows', async () => {
    const own = fixture(Infinity, 10);
    await flush();
    expect(own.list.entries.value).toEqual([{ kind: 'gap', key: 'gap:0', height: 2000 }]);
    own.list.setViewportMetrics({ clientHeight: 50, scrollTop: 123 });
    await flush();
    expect([own.list.firstVisibleIndex.value, own.list.lastVisibleIndex.value]).toEqual([12, 18]);
    expect([own.list.startIndex.value, own.list.endIndex.value]).toEqual([7, 23]);
    expect(own.list.entries.value.at(0)).toMatchObject({ kind: 'gap', height: 70 });
    expect(own.list.entries.value.at(-1)).toMatchObject({ kind: 'gap', height: 1770 });
    expect(wrapper.findAll('input')).toHaveLength(16);
  });
  it('resolves a full window once per delivery and drops removed records', async () => {
    const own = fixture();
    own.records.clear();
    own.list.setViewportMetrics({ clientHeight: 720, scrollTop: 2400 });
    await flush();
    expect(await own.list.ensure(100)).toBe(false);
    own.resolve.mockClear();
    for (let index = 70; index < 160; index++) {
      const id = String(index);
      own.records.set(id, { id, value: 'item-' + id });
    }
    await nextTick();
    expect(own.resolve).toHaveBeenCalledTimes(90);
    expect(frames.size).toBe(1);
    await flush();
    expect(wrapper.findAll('input')).toHaveLength(90);
    expect(wrapper.get<HTMLInputElement>('[data-id="100"]').element.value).toBe('item-100');
    own.records.delete('100');
    await flush();
    expect(wrapper.find('[data-id="100"]').exists()).toBe(false);
    expect(own.list.activeItems.value).toHaveLength(89);
    own.keys.value = [];
    await flush();
    expect([own.list.startIndex.value, own.list.endIndex.value]).toEqual([0, 0]);
    expect(own.list.entries.value).toEqual([]);
  });
  it('applies only the latest viewport before the pending batch in the same frame', async () => {
    vi.spyOn(performance, 'now').mockImplementation(() => time);
    const own = fixture(4);
    own.scroll(0);
    await nextTick();
    const skipped = vi.fn(() => own.scroll(45));
    const latest = vi.fn(() => own.scroll(100));
    own.list.scheduleViewport(skipped);
    own.list.scheduleViewport(latest);
    expect(frames.size).toBe(1);
    const [id, callback] = [...frames][0]!;
    frames.delete(id);
    callback((time += 16));
    await flushPromises();
    expect(skipped).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledOnce();
    expect(own.list.activeItems.value.map((item) => item.id)).toEqual(['100', '101', '102', '103']);
    expect(wrapper.find('[data-id="0"]').exists()).toBe(false);
    await flush();
    expect(wrapper.findAll('input')).toHaveLength(15);
  });
  it('fills the visible rows together before preloading adjacent screens, including a partial jump', async () => {
    vi.spyOn(performance, 'now').mockImplementation(() => time);
    const own = fixture(Infinity, 36);
    async function advance() {
      const [id, callback] = [...frames][0]!;
      frames.delete(id);
      callback((time += 16));
      await flushPromises();
    }
    const mounted = () => wrapper.findAll('input').map((item) => item.attributes('data-id'));
    own.list.setViewportMetrics({ clientHeight: 684, scrollTop: 0 });
    await nextTick();
    await advance();
    expect(mounted()).toEqual(own.keys.value.slice(0, 19));
    expect(frames.size).toBe(1);
    own.list.scheduleViewport(() => own.list.setViewportMetrics({ clientHeight: 684, scrollTop: 100 * 36 + 1 }));
    await advance();
    expect(mounted()).toEqual(own.keys.value.slice(100, 120));
    expect(frames.size).toBe(1);
    await flush();
    expect(mounted()).toEqual(own.keys.value.slice(81, 139));
  });
  it('ends scheduled viewport reads on reset and disposal', async () => {
    const own = fixture(4);
    const update = vi.fn(() => own.scroll(45));
    own.list.scheduleViewport(update);
    own.list.reset();
    await flush();
    expect(update).not.toHaveBeenCalled();
    expect(own.list.activeItems.value).toEqual([]);
    own.list.scheduleViewport(() => own.scroll(20));
    await flush();
    expect(wrapper.find('[data-id="20"]').exists()).toBe(true);
    own.list.scheduleViewport(update);
    wrapper.unmount();
    await flush();
    expect(update).not.toHaveBeenCalled();
    expect(frames.size).toBe(0);
  });
  it('yields between bounded updates and completes its requested viewport', async () => {
    vi.spyOn(performance, 'now').mockImplementation(() => time);
    const own = fixture(4);
    own.list.setViewportMetrics({ clientHeight: 720, scrollTop: 0 });
    await nextTick();
    const [id, callback] = [...frames][0]!;
    frames.delete(id);
    callback((time += 16));
    await flushPromises();
    expect(wrapper.findAll('input').length).toBeGreaterThan(0);
    expect(wrapper.findAll('input').length).toBeLessThanOrEqual(4);
    expect(frames.size).toBeGreaterThan(0);
    await flush();
    expect(wrapper.findAll('input')).toHaveLength(60);
  });
  it('bounds residence across every row and restores document values after remounting', async () => {
    const own = fixture();
    own.scroll(0);
    await flush();
    const first = wrapper.get<HTMLInputElement>('[data-id="0"]');
    first.element.focus();
    await first.setValue('original input');
    own.scroll(100);
    await flush();
    expect(wrapper.find('[data-id="0"]').exists()).toBe(false);
    for (let index = 0; index < 200; index += 5) {
      own.scroll(index);
      await flush();
      expect(wrapper.findAll('input').length).toBeLessThanOrEqual(15);
    }
    own.scroll(0);
    await flush();
    expect(wrapper.get<HTMLInputElement>('[data-id="0"]').element.value).toBe('original input');
    expect(own.list.entries.value.filter((entry) => entry.kind === 'item').length).toBeLessThan(40);
  });
  it('prepares the last requested range when the viewport jumps before mounting', async () => {
    const own = fixture();
    own.scroll(0);
    own.scroll(100);
    own.scroll(180);
    await flush();
    expect(wrapper.find('[data-id="180"]').exists()).toBe(true);
    expect(wrapper.find('[data-id="0"]').exists()).toBe(false);
    expect(wrapper.find('[data-id="100"]').exists()).toBe(false);
  });
  it('mounts a record when its identity resolves after the viewport request', async () => {
    const own = fixture();
    own.records.delete('0');
    own.scroll(0);
    await flush();
    expect(wrapper.find('[data-id="0"]').exists()).toBe(false);
    own.records.set('0', shallowReactive({ id: '0', value: 'Ready' }));
    await flush();
    expect(wrapper.get<HTMLInputElement>('[data-id="0"]').element.value).toBe('Ready');
  });
  it('releases filtered nodes and restores their document values', async () => {
    const own = fixture();
    own.scroll(0);
    await flush();
    const first = wrapper.get('[data-id="0"]').element;
    const keys = [...own.keys.value];
    own.keys.value = ['100'];
    await flush();
    expect(wrapper.find('[data-id="0"]').exists()).toBe(false);
    own.keys.value = keys;
    await flush();
    expect(wrapper.get('[data-id="0"]').element).not.toBe(first);
    expect(wrapper.get('[data-id="0"]').isVisible()).toBe(true);
  });
  it('preserves the rendered identity when a temporary record receives its saved key', async () => {
    const own = fixture();
    own.scroll(0);
    await flush();
    const first = wrapper.get('[data-id="0"]').element,
      record = own.records.get('0')!;
    own.records.delete('0');
    record.id = 'saved';
    own.records.set('saved', record);
    own.keys.value[0] = 'saved';
    await flush();
    expect(wrapper.get('[data-id="saved"]').element).toBe(first);
    expect(wrapper.findAll('[data-id="saved"]')).toHaveLength(1);
  });
  it('ensures a keyboard target before it receives focus', async () => {
    const own = fixture();
    await own.list.ensure(199);
    const last = wrapper.get<HTMLInputElement>('[data-id="199"]');
    last.element.focus();
    expect(document.activeElement).toBe(last.element);
  });
  it('releases pending mounting and activity when its owner unmounts', async () => {
    const own = fixture();
    own.scroll(100);
    wrapper.unmount();
    await flush();
    expect(frames.size).toBe(0);
    expect(own.list.activeItems.value).toEqual([]);
  });
});
