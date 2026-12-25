import { describe, expect, it, vi } from 'vitest';
import type { ProjectSyncDelivery } from '@/shared/types';
import { installPerformanceMonitor, type PerformanceSample } from '@/shared/runtime/performance';
import { savedTextFixture } from '@/test/fixtures/write-result';
import { registerSaveWindow } from './project-sync.service';

type Receiver = (value: ProjectSyncDelivery | ArrayBuffer) => void;
const transport = vi.hoisted(() => ({ receive: null as Receiver | null }));
vi.unmock('@/services/project-sync.service');
vi.mock('@/shared/runtime/command.runtime', () => ({
  commandChannel: (receive: Receiver) => receive,
  invokeCommand: async (name: string, { channel }: { channel: Receiver }) => {
    expect(name).toBe('register_save_window');
    transport.receive = channel;
    channel({ kind: 'references', snapshot: { revision: 1, sources: [], order: [] }, event: null });
  },
}));

describe('native save delivery', () => {
  it.each([false, true])('keeps UTF-8 frames ordered with notifications and measures enabled=%s', async (enabled) => {
    const deliveries: ProjectSyncDelivery[] = [],
      samples: PerformanceSample[] = [];
    const stop = enabled ? installPerformanceMonitor((sample) => samples.push(sample)) : undefined;
    try {
      await registerSaveWindow((value) => deliveries.push(value));
      const result = savedTextFixture('M:/mod/file.txt', '原文\n"引号"');
      const saved = {
        kind: 'saved',
        requestId: 'native-1',
        event: { originWindowLabel: 'editor', modRoot: 'M:/mod', sessionId: 's', reason: 'save', result },
      } as const;
      const bytes = new Uint8Array(new TextEncoder().encode(JSON.stringify(saved)));
      const send = transport.receive!;
      const clock = vi.spyOn(performance, 'now');
      try {
        send(bytes.buffer);
        if (!enabled) expect(clock).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
      send({ kind: 'waiting', modRoot: 'M:/mod', waiting: false });
      send({ ...saved, requestId: 'preview-2' });
      expect(deliveries.map((item) => item.kind)).toEqual(['references', 'saved', 'waiting', 'saved']);
      expect(deliveries[1]).toEqual(saved);
      expect(samples).toHaveLength(Number(enabled));
      if (enabled) {
        expect(samples[0]).toMatchObject({
          category: 'stage',
          name: 'save.decode',
          fields: { request: 'native-1', changes: 1, bytes: bytes.byteLength, fileTextOmitted: 0 },
        });
        expect(JSON.stringify(samples)).not.toContain('原文');
      }
    } finally {
      stop?.();
    }
  });
  it('rejects damaged UTF-8 before notifying content owners', async () => {
    const receive = vi.fn();
    await registerSaveWindow(receive);
    expect(() => transport.receive!(new Uint8Array([255]).buffer)).toThrow();
    expect(receive).toHaveBeenCalledOnce();
  });
});
