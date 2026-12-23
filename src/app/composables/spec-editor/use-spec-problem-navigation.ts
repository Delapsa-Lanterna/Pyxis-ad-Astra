import { onScopeDispose, provide, type InjectionKey, type Ref } from 'vue';
import type { FieldProblem } from '@/shared/types';
import { specFieldLocations, type SpecFieldLocation, type SpecSection } from '@/domain/spec-editor/spec-fields';
import type { useEditorDocument } from '@/app/composables/editors/use-editor-document';
import { scrollEditorTarget } from '@/app/components/editors/common/editor-collapse';
import { useAppFeedback } from '@/app/composables/use-app-feedback';

export const specFieldNavigationKey: InjectionKey<{
  locations: () => ReturnType<typeof specFieldLocations>;
  locate: (field: SpecFieldLocation) => void;
}> = Symbol('spec-field-navigation');
export const specProblemNavigationKey: InjectionKey<(issue: FieldProblem) => void> = Symbol('spec-problem-navigation');
export function useSpecProblemNavigation(options: {
  root: Readonly<Ref<HTMLElement | null>>;
  document: ReturnType<typeof useEditorDocument>;
  expanded: Ref<(string | number)[]>;
  sections: () => SpecSection[];
  custom?: () => SpecFieldLocation[];
  prepare?: (path: string) => string | undefined;
}) {
  let revision = 0;
  const feedback = useAppFeedback();
  onScopeDispose(() => revision++);
  function locate(path: string, invalid: boolean, sectionName?: string) {
    const captured = ++revision,
      accepts = options.document.captureActionContext();
    const current = () => captured === revision && accepts();
    const reveal = () => {
      if (!current()) return;
      const parts = path.replace(/\["([^"]+)"\]/g, '.$1');
      const sections = options.sections();
      const prepared = options.prepare?.(path);
      const section =
        sectionName ??
        sections.find(
          (section) =>
            section.name === prepared ||
            section.fields.some((field) => parts === field.key || parts.startsWith(field.key + '.') || parts.startsWith(field.key + '[')),
        )?.name ??
        sections[0]!.name;
      options.expanded.value = [section];
      const paths = [path, parts, ...Array.from(parts.matchAll(/[.[]/g), (match) => parts.slice(0, match.index)).reverse()];
      const selectors = [...new Set(paths)].map(
        (path) => (sectionName ? '.n-collapse-item--active ' : '') + '[data-field-path="' + CSS.escape(path) + '"]',
      );
      selectors.push('.n-collapse-item--active');
      void scrollEditorTarget(options.root.value!, selectors, current)
        .then((target) => {
          if (!sectionName || !target || !current()) return;
          target
            .querySelector<HTMLElement>('input:not([disabled]),textarea:not([disabled]),button:not([disabled]),[tabindex="0"]')
            ?.focus({ preventScroll: true });
        })
        .catch((error: unknown) => feedback.error(error));
    };
    if (invalid) reveal();
    else void options.document.run(reveal);
  }
  provide(specProblemNavigationKey, (issue) => locate(issue.path, issue.code === 'field.input_invalid'));
  provide(specFieldNavigationKey, {
    locations: () => specFieldLocations(options.sections(), options.custom?.() ?? []),
    locate: ({ path, section }) => locate(path, false, section),
  });
}
