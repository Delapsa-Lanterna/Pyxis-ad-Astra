import { beforeEach, describe, expect, it, vi } from 'vitest';
import { errorCodeOf } from '@/shared/lib/errors';
import { acknowledgeWriteRecovery, listenWriteRecoveryAcknowledged, readWriteRecovery } from './write-recovery.service';

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc.invoke }));
vi.mock('@/shared/runtime/event.runtime', () => ({ listenAppEvent: ipc.listen }));

const modRoot = 'M:/sample project';
beforeEach(() => vi.resetAllMocks());

describe('write interruption transport', () => {
  it('passes an absolute root without a session and binds later pages to the reviewed result', async () => {
    const first = { pending: true, reviewId: 'first', nextOffset: 2 };
    ipc.invoke.mockResolvedValueOnce(first).mockResolvedValueOnce({ pending: false });
    await expect(readWriteRecovery(modRoot)).resolves.toBe(first);
    expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('recovery_status', { modRoot, input: {} });
    const input = { reviewId: first.reviewId, offset: first.nextOffset, limit: 2 };
    await expect(readWriteRecovery(modRoot, input)).resolves.toEqual({ pending: false });
    expect(ipc.invoke).toHaveBeenLastCalledWith('recovery_status', { modRoot, input });
  });

  it('sends the explicit decision for a single review without resubmitting any files', async () => {
    ipc.invoke.mockResolvedValueOnce({ pending: false });
    await expect(acknowledgeWriteRecovery(modRoot, 'seen')).resolves.toEqual({ pending: false });
    expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('recovery_acknowledge', { modRoot, input: { reviewId: 'seen', confirm: true } });
  });

  it.each(['recovery.stale', 'project.busy', 'recovery.storage'])('preserves %s for the review owner', async (code) => {
    ipc.invoke.mockRejectedValue({ code, message: 'detail', location: null });
    await expect(readWriteRecovery(modRoot).catch(errorCodeOf)).resolves.toBe(code);
    await expect(acknowledgeWriteRecovery(modRoot, 'old').catch(errorCodeOf)).resolves.toBe(code);
    expect(ipc.invoke).toHaveBeenCalledTimes(2);
  });

  it('delivers only acknowledgement events through the shared event lifetime', async () => {
    const receive = vi.fn(),
      error = vi.fn(),
      release = vi.fn();
    ipc.listen.mockResolvedValueOnce(release);
    const dispose = await listenWriteRecoveryAcknowledged(receive, error);
    expect(ipc.listen).toHaveBeenCalledExactlyOnceWith('write-recovery-acknowledged', receive, error);
    dispose();
    expect(release).toHaveBeenCalledOnce();
  });
});
