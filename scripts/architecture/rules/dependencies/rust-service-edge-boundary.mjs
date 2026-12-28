import { defineRule } from '../../diagnostics.mjs';

const allowedServiceEdges = new Set([
  'java_project -> project',
  'java_project -> system_open',
  'project_save -> java_project',
  'java_project -> app_settings',
  'java_analysis -> java_project',
  'code_editor -> java_project',
  'code_editor -> system_open',
  'project_save -> code_editor',
  'app_lifecycle -> java_project',
  'project_sync -> java_project',
  'app_lifecycle -> windows',
  'app_lifecycle -> project',
  'app_lifecycle -> project_sync',
  'app_lifecycle -> app_log',
  'app_lifecycle -> file_history',
  'app_lifecycle -> performance_monitor',
  'app_lifecycle -> java_analysis',
  'app_config -> system_open',
  'app_log -> app_settings',
  'app_log -> system_open',
  'app_lifecycle -> workspace_persistence',
  'project_session -> app_settings',
  'project_session -> project',
  'project_sync -> windows',
  'project_sync -> project',
  'project_sync -> project_session',
  'project_sync -> source_watch',
  'project_sync -> file_history',
  'project_sync -> java_analysis',
  'java_analysis -> project',
  'java_analysis -> app_settings',
  'java_analysis -> system_open',
  'text_editor -> project',
  'text_editor -> text_file_editing',
  'text_file_editing -> project',
  'config_entity -> project',
  'json_file -> project',
  'misc_config -> project',
  'windows -> project',
  'code_editor -> windows',
  'code_editor -> project',
  'code_editor -> java_analysis',
  'directory_opening -> project',
  'mod_creation -> project',
  'write_transactions -> app_settings',
  'write_transactions -> file_history',
  'write_transactions -> project',
  'project_save -> project',
  'project_save -> project_sync',
  'project_save -> write_transactions',
  'project_save -> text_editor',
  'project_save -> text_file_editing',
  'project_save -> config_entity',
  'project_save -> json_file',
  'project_save -> misc_config',
  'json_file -> config_entity',
]);

export const rustServiceEdgeBoundaryRule = defineRule(
  'rust-service-edge-boundary',
  '.zcode/overview.md#Rust',
  import.meta.url,
  (context, report) => {
    for (const file of context.rust) {
      const from = topLevelServiceModule(file.rel);
      if (!from) continue;
      const rejected = new Set();
      for (const edge of file.rust.references) {
        const parts = edge.target;
        if (parts[0] !== 'services' || parts.length < 2) continue;
        const to = parts[1];
        const descriptor =
          file.rel === 'src-tauri/src/services/write_recovery.rs' && parts.join('::') === 'services::project_session::require_descriptor';
        const historyScope =
          file.rel === 'src-tauri/src/services/file_history.rs' &&
          parts.join('::') === 'services::project::ensure_project_session_mod_root';
        const deployHistory =
          file.rel === 'src-tauri/src/services/java_project/deployment.rs' &&
          ['services::file_history::file_writes', 'services::file_history::previous_file'].includes(parts.join('::'));
        if (descriptor || historyScope || deployHistory || to === from || allowedServiceEdges.has(from + ' -> ' + to) || rejected.has(to))
          continue;
        report(file, edge, 'backend service ' + from + ' must not depend on service ' + to, {
          target: 'crate::' + parts.join('::'),
          expected: from,
        });
        rejected.add(to);
      }
    }
  },
);

/** @param {string} rel @returns {string | null} */
function topLevelServiceModule(rel) {
  const match = /^src-tauri\/src\/services\/([^/]+?)(?:\.rs|\/)/.exec(rel);
  if (!match) return null;
  return ['project', 'mod'].includes(/** @type {string} */ (match[1])) ? null : /** @type {string} */ (match[1]);
}
