import { inject, nextTick, onScopeDispose, provide, type InjectionKey, type Ref } from 'vue';
import { AppError } from '@/shared/lib/errors';
import type { FieldProblem } from '@/shared/types';
import { specFieldLocations, specFieldPath, type SpecFieldLocation, type SpecSection } from '@/domain/spec-editor/spec-fields';
import type { useEditorDocument } from '@/app/composables/editors/use-editor-document';
import { scrollEditorTarget } from '@/app/components/editors/common/editor-collapse';
import { useAppFeedback } from '@/app/composables/use-app-feedback';

type RevealField = (path: string) => Promise<void>;
type WindowLocator = { reveal?: RevealField; openCode: () => Promise<void> };
const windowLocator: InjectionKey<WindowLocator> = Symbol('spec-window-field');
export function provideSpecFieldLocator(openCode: WindowLocator['openCode']) {
  const current: WindowLocator = { openCode };
  provide(windowLocator, current);
  return async (path: string) => {
    await nextTick();
    if (!current.reveal) throw new AppError('规格尚未加载，无法定位字段 ' + path);
    await current.reveal(path);
  };
}

export const specFieldNavigationKey: InjectionKey<{
  openCode?: WindowLocator['openCode'];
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
  async function locate(path: string, invalid: boolean, sectionName?: string, exact = false) {
    const captured = ++revision,
      accepts = options.document.captureActionContext();
    const current = () => captured === revision && accepts();
    let pending: Promise<void> | undefined;
    const reveal = () => {
      if (!current()) return;
      const parts = specFieldPath(path);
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
      const paths = [path, parts].concat(
        exact ? [] : Array.from(parts.matchAll(/[.[]/g), (match) => parts.slice(0, match.index)).reverse(),
      );
      const selectors = [...new Set(paths)].map(
        (path) => (sectionName ? '.n-collapse-item--active ' : '') + '[data-field-path="' + CSS.escape(path) + '"]',
      );
      if (!exact) selectors.push('.n-collapse-item--active');
      pending = scrollEditorTarget(options.root.value!, selectors, current).then((target) => {
        if (exact && (!target || !current())) throw new AppError('当前页面找不到这个字段 ' + path);
        if ((!sectionName && !exact) || !target || !current()) return;
        const control = target.querySelector<HTMLElement>(
          'input:not([disabled]),textarea:not([disabled]),select:not([disabled]),button:not([disabled]),[tabindex="0"]',
        );
        // A read-only identity still needs a keyboard destination without changing the tab sequence.
        if (!control) target.tabIndex = -1;
        (control ?? target).focus({ preventScroll: true });
      });
    };
    if (invalid) reveal();
    else await options.document.run(reveal);
    if (exact && !pending) throw new AppError('请先完成当前输入，再定位 ' + path);
    await pending;
  }
  const scope = inject(windowLocator, null);
  const locations = () => specFieldLocations(options.sections(), options.custom?.() ?? []);
  if (scope) {
    const reveal: RevealField = (path) => locate(path, false, locations().find((item) => item.path === path)?.section, true);
    scope.reveal = reveal;
    onScopeDispose(() => {
      if (scope.reveal === reveal) delete scope.reveal;
    });
  }
  provide(specProblemNavigationKey, (issue) => {
    void locate(issue.path, issue.code === 'field.input_invalid').catch((error) => feedback.error(error));
  });
  provide(specFieldNavigationKey, {
    locations,
    openCode: scope?.openCode,
    locate: ({ path, section }) => {
      void locate(path, false, section).catch((error) => feedback.error(error));
    },
  });
}
