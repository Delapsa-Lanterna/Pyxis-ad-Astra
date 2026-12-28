import { normalizeFsPath } from '@/shared/lib/paths';
import type { GameOverviewData } from '@/shared/types';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { probeWriteRecovery } from '@/orchestrators/write-recovery.orchestrator';

export function acceptGameOverview(overview: GameOverviewData, activate = true, openingRoot?: string) {
  const workspace = useWorkspaceStore();
  workspace.setGameOverview(overview, activate);
  if (!overview.warnings.length) return;

  // Only fresh scan results can authorize a check. Persisted warnings can outlive their original roots.
  const accepted = workspace.gameOverview;
  const seen = new Set(Array.from(workspace.mods.keys(), normalizeFsPath));
  if (openingRoot) seen.add(normalizeFsPath(openingRoot));
  for (const warning of overview.warnings) {
    if (warning.code === 'scan.mod_id_duplicate') continue;
    const root = warning.code === 'scan.mod_info_missing' ? warning.path : warning.editTarget?.modRoot;
    if (!root) continue;
    const key = normalizeFsPath(root);
    if (seen.has(key)) continue;
    seen.add(key);
    void probeWriteRecovery(root, () => workspace.gameOverview === accepted && !workspace.isModImported(root));
  }
}
