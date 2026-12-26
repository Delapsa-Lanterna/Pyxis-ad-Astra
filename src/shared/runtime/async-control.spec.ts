import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref, shallowRef, type Component } from 'vue';
import { defineAsyncControl, useControlReadiness } from './async-control';

enableAutoUnmount(afterEach);

const Tree = defineComponent({
  setup(_, { expose }) {
    expose({ scrollTo: vi.fn() });
    return () => h('div');
  },
});

function open(control: Component, track = true) {
  const tree = shallowRef<{ scrollTo: (options: { top: number }) => void } | null>(null);
  const label = ref('first');
  const errorHandler = vi.fn();
  const ready = vi.fn();
  let wait!: () => Promise<void>;
  const wrapper = mount(
    {
      setup() {
        if (track) wait = useControlReadiness();
        return () => h(control, { ref: tree, title: label.value });
      },
    },
    { global: { config: { errorHandler } } },
  );
  const complete = track ? wait().then(() => ready(tree.value)) : undefined;
  return { wrapper, tree, label, ready, complete, errorHandler };
}

describe('asynchronous control handoff', () => {
  it('keeps the file tree ref empty until it can scroll, including outside a form', async () => {
    let finish!: (component: Component) => void;
    const load = vi.fn(
      () =>
        new Promise<Component>((resolve) => {
          finish = resolve;
        }),
    );
    const control = defineAsyncControl(load);
    const browser = open(control, false);
    await nextTick();
    expect(browser.tree.value).toBeNull();
    finish(Tree);
    await flushPromises();
    const tree = browser.tree.value!;
    tree.scrollTo({ top: 120 });
    expect(tree.scrollTo).toHaveBeenCalledWith({ top: 120 });
    browser.wrapper.unmount();
    expect(browser.tree.value).toBeNull();
    const cached = open(control);
    await cached.complete;
    expect(cached.ready.mock.calls[0]?.[0]).toBe(cached.tree.value);
    expect(cached.tree.value?.scrollTo).toBeTypeOf('function');
    expect(load).toHaveBeenCalledOnce();
  });

  it('waits for each mounted child through prop changes and releases only the departing form', async () => {
    let finish!: (component: Component) => void;
    const control = defineAsyncControl(
      () =>
        new Promise<Component>((resolve) => {
          finish = resolve;
        }),
    );
    const first = open(control);
    const second = open(control);
    second.label.value = 'changed';
    await flushPromises();
    expect(first.ready).not.toHaveBeenCalled();
    expect(second.ready).not.toHaveBeenCalled();
    first.wrapper.unmount();
    await first.complete;
    expect(first.ready).toHaveBeenCalledWith(null);
    expect(second.ready).not.toHaveBeenCalled();
    finish(Tree);
    second.label.value = 'last';
    const third = open(control);
    await Promise.all([second.complete, third.complete]);
    for (const form of [second, third]) {
      expect(form.ready).toHaveBeenCalledOnce();
      expect(form.ready.mock.calls[0]?.[0]).toBe(form.tree.value);
      expect(form.tree.value?.scrollTo).toBeTypeOf('function');
    }
    expect(second.wrapper.get('div').attributes('title')).toBe('last');
  });

  it('releases all waiting forms on a rejected import and reports the original error to Vue', async () => {
    const error = new Error('control import failed');
    const control = defineAsyncControl(() => Promise.reject(error));
    const forms = [open(control), open(control)];
    await flushPromises();
    for (const form of forms) {
      expect(form.errorHandler.mock.calls[0]?.[0]).toBe(error);
      expect(form.ready).toHaveBeenCalledWith(null);
      expect(form.tree.value).toBeNull();
      await form.complete;
    }
  });
});
