import { invokeCommand } from '@/shared/runtime/command.runtime';
import { listenAppEvent, type AppEventHandler, type AppEventErrorHandler } from '@/shared/runtime/event.runtime';
import { createReadOwner } from '@/shared/runtime/read-request';
import { normalizeFsPath } from '@/shared/lib/paths';
import type { WriteRecoveryQuery, WriteRecoveryStatus } from '@/shared/types';

export function readWriteRecovery(modRoot: string, input: WriteRecoveryQuery = {}): Promise<WriteRecoveryStatus> {
  return invokeCommand('recovery_status', { modRoot, input });
}

export function acknowledgeWriteRecovery(modRoot: string, reviewId: string): Promise<WriteRecoveryStatus> {
  return invokeCommand('recovery_acknowledge', { modRoot, input: { reviewId, confirm: true } });
}

export function listenWriteRecoveryAcknowledged(handler: AppEventHandler<string>, onError: AppEventErrorHandler) {
  return listenAppEvent('write-recovery-acknowledged', handler, onError);
}

export function createWriteRecoveryChecks() {
  const owner = createReadOwner();
  let tail: Promise<void> | null = null;
  // A review can hash an entire directory. Serialize background I/O without delaying project reads or interactive reviews.
  function enqueue(modRoot: string, signal: AbortSignal, current: () => boolean) {
    const previous = tail;
    const request = (async () => {
      if (previous) await previous;
      if (signal.aborted || !current()) return null;
      return readWriteRecovery(modRoot);
    })();
    const done = () => {
      if (tail === completion) tail = null;
    };
    const completion = request.then(done, done);
    tail = completion;
    return request;
  }

  function check(modRoot: string, current: () => boolean, ready: (status: WriteRecoveryStatus) => void, failed: (error: unknown) => void) {
    return owner.consume(normalizeFsPath(modRoot), { modRoot }, (signal) => enqueue(modRoot, signal, current), {
      ready: (status) => {
        if (status && current()) ready(status);
      },
      error: (error) => {
        if (current()) failed(error);
      },
    });
  }

  function release(modRoot?: string) {
    owner.revoke('project', modRoot === undefined ? undefined : normalizeFsPath(modRoot));
  }

  return { check, release };
}
