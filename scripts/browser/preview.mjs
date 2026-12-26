import { parseArgs } from 'node:util';
import { runBrowser } from './runtime.mjs';
import { verifyBrowserUI } from './preview/cases/ui.mjs';
import { verifyEditors } from './preview/cases/editors.mjs';
import { verifyWeaponPreview } from './preview/cases/weapon-preview.mjs';
import { verifyJavaAnalysis } from './preview/cases/java-analysis.mjs';
import { verifyJavaQueries } from './preview/cases/java-queries.mjs';
import { verifySourceActions } from './preview/cases/source-actions.mjs';
import { verifyCodeWorkspace } from './preview/cases/code-workspace.mjs';
import { verifyCodeReading } from './preview/cases/code-reading.mjs';
import { verifyGameLog } from './preview/cases/game-log.mjs';
import { verifyJavaProject } from './preview/cases/java-project.mjs';

const { values } = parseArgs({
  options: { scene: { type: 'string', default: 'all' }, url: { type: 'string' }, output: { type: 'string' } },
});
await runBrowser('preview', values, async ({ browser, newPage, artifacts }) => {
  const checks = /** @type {import('../shared/test-report.mjs').TestCheck[]} */ ([]);
  const errors = /** @type {string[]} */ ([]);
  const scenes = [
    { id: 'java-project', run: verifyJavaProject },
    { id: 'code-reading', run: verifyCodeReading },
    { id: 'game-log', run: verifyGameLog },
    { id: 'code-workspace', run: verifyCodeWorkspace },
    { id: 'workspace', run: null },
    { id: 'editors', run: verifyEditors },
    { id: 'weapon-preview', run: verifyWeaponPreview },
    { id: 'java-analysis', run: verifyJavaAnalysis },
    { id: 'java-queries', run: verifyJavaQueries },
    { id: 'source-actions', run: verifySourceActions },
  ];
  const selected = scenes.filter((scene) => values.scene === 'all' || values.scene === scene.id);
  if (!selected.length) throw Error('Unknown preview scene: ' + values.scene);
  for (const scene of selected) {
    try {
      const { page } = await newPage();
      if (!scene.run) {
        await verifyBrowserUI(page, artifacts + '/workspace', { checks, errors });
        continue;
      }
      for (const check of await scene.run(page, artifacts)) checks.push({ name: scene.id + ': ' + JSON.stringify(check), pass: true });
    } catch (error) {
      const message = scene.id + ': ' + (error instanceof Error ? (error.stack ?? error.message) : String(error));
      errors.push(message);
      checks.push({ name: message, pass: false });
    } finally {
      for (const context of browser.contexts())
        try {
          await context.close();
        } catch (error) {
          errors.push(scene.id + ' context release: ' + String(error));
        }
    }
  }
  return { checks, runs: [], errors };
});
