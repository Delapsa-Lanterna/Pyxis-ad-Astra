import { ref } from 'vue';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mountSetup } from '@/test/unit/mount-setup';
import type { AppFeedback, JsonComposition } from '@/shared/types';
import { useFormSource } from './use-form-source';

const mocks = vi.hoisted(() => ({ open: vi.fn(), prepare: vi.fn() }));
vi.mock('@/services/code-editor.service', () => ({ openCodeEditor: mocks.open }));
vi.mock('./code-save', () => ({ prepareCodeSave: mocks.prepare }));
const feedback = {
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  choose: vi.fn(),
  confirmDanger: vi.fn(),
  confirmWarning: vi.fn(),
} satisfies AppFeedback;
const owner = { sessionId: 's', modRoot: 'M:/mod' },
  path = 'M:/mod/a.ship';
const source = { source: 'core' as const, root: 'M:/core', path: 'M:/core/a.ship', relPath: 'a.ship' };
const composition: JsonComposition = {
  layers: [{ source, data: { slots: [{ id: 'core' }] }, replace: false, version: { path: source.path, fingerprint: '1' } }],
  excluded: [],
  replace: false,
};
beforeEach(() => vi.clearAllMocks());
describe('form field navigation', () => {
  it.each(['local', 'inherited', 'cancel', 'change', 'input', 'missing', 'failed', 'close'])(
    'opens only the accepted source on %s',
    async (reason) => {
      const id = ref('a'),
        dirty = ref(true);
      const { value, wrapper } = mountSetup(() =>
        useFormSource(
          () => id.value,
          (field) => ({ owner, path, field, dirty: dirty.value, composition, local: { slots: [{ id: 'local' }] } }),
          feedback,
        ),
      );
      const root = document.createElement('div');
      root.dataset.fieldPath = 'slots[' + (reason === 'inherited' ? 0 : reason === 'missing' ? 2 : 1) + '].id';
      root.addEventListener('focusin', value.track);
      root.dispatchEvent(new Event('focusin'));
      mocks.prepare.mockImplementationOnce(async () => {
        if (reason === 'close') wrapper.unmount();
        if (reason === 'change') {
          id.value = 'b';
          id.value = 'a';
        }
        if (reason === 'failed') throw new Error('save failed');
        dirty.value = reason === 'input';
        return reason !== 'cancel';
      });
      await Promise.all([value.open(), value.open()]);
      expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith(owner, { purpose: 'navigate', paths: [path] });
      if (['local', 'inherited', 'missing'].includes(reason))
        expect(mocks.open).toHaveBeenCalledExactlyOnceWith({
          ...owner,
          files: [],
          configuration: {
            field: reason === 'missing' ? [] : ['slots', '0', 'id'],
            path: reason === 'inherited' ? source.path : path,
            readOnly: reason === 'inherited',
          },
        });
      else expect(mocks.open).not.toHaveBeenCalled();
      expect(feedback.error).toHaveBeenCalledTimes(reason === 'failed' ? 1 : 0);
      expect(feedback.info).toHaveBeenCalledTimes(['input', 'missing'].includes(reason) ? 1 : 0);
      if (reason !== 'close') wrapper.unmount();
    },
  );
});
