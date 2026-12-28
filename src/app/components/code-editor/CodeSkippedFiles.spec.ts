import { expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import CodeSkippedFiles from './CodeSkippedFiles.vue';

it('shows each skipped path once across the size and binary boundary and resets on a new search', async () => {
  const paths = (root: string, count: number) => Array.from({ length: count }, (_, i) => root + '/source ' + i);
  const large = paths('M:/mod', 31),
    binary = paths('M:/ref', 30);
  const wrapper = mount(CodeSkippedFiles, {
    props: { progress: { large, binary, processed: 61, problems: [] } },
    global: { stubs: { NButton: { template: '<button><slot/></button>' } } },
  });
  const rows = () => wrapper.findAll('p').map((line) => line.text());
  const next = () => wrapper.get('button[aria-label="未搜索文件下一页"]');
  try {
    expect(wrapper.get('summary').text()).toBe('未搜索 61 份文件');
    const all = rows();
    expect(all.length).toBe(30);
    await next().trigger('click');
    all.push(...rows());
    await next().trigger('click');
    expect(rows()).toHaveLength(1);
    expect(next().attributes('disabled')).toBeDefined();
    all.push(...rows());
    expect(all).toEqual([...large.map((path) => path + ' · 超过 4 MiB'), ...binary.map((path) => path + ' · 二进制文件')]);
    await wrapper.setProps({ progress: { large: [], binary: ['D:/new.wav'], processed: 1, problems: [] } });
    expect(rows()).toEqual(['D:/new.wav · 二进制文件']);
    expect(wrapper.find('button').exists()).toBe(false);
  } finally {
    wrapper.unmount();
  }
});
