import { createWriteRecoveryChecks } from '@/services/write-recovery.service';
import { recordLogBestEffort } from '@/services/app-log.service';
import { errorDiagnosticOf, formatError } from '@/shared/lib/errors';
import { normalizeFsPath } from '@/shared/lib/paths';
import { useWriteRecoveryStore } from '@/stores/write-recovery.store';

const probes = new WeakMap<ReturnType<typeof useWriteRecoveryStore>, ReturnType<typeof createWriteRecoveryChecks>>();

export function releaseWriteRecovery(modRoot?: string, store = useWriteRecoveryStore()) {
  probes.get(store)?.release(modRoot);
  if (modRoot === undefined) store.clear();
  else store.remove(modRoot);
}

export async function probeWriteRecovery(modRoot: string, accepts: () => boolean = () => true, store = useWriteRecoveryStore()) {
  const key = normalizeFsPath(modRoot);
  const checks = probes.get(store) ?? createWriteRecoveryChecks();
  probes.set(store, checks);
  const notice = store.notices.get(key);
  await checks.check(
    modRoot,
    () => accepts() && store.notices.get(key) === notice && store.selectedKey !== key,
    (status) => store.accept(modRoot, status),
    (error) => {
      const { code, message } = errorDiagnosticOf(error);
      // Directory detection owns the ordinary errors for a missing or invalid root.
      if (notice || code === 'recovery.storage' || code === 'project.busy') store.reportProblem(modRoot, formatError(error));
      recordLogBestEffort({ level: 'warning', code, message, path: modRoot, line: null, fields: { action: 'recovery_status' } });
    },
  );
}
