import { watch } from 'vue';
import type { CompletionContext } from '@codemirror/autocomplete';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useResourceMediaRegistry } from '@/app/composables/use-resource-media-registry';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import { revealCodePath } from '@/services/code-editor.service';
import { AppError, errorDiagnosticOf } from '@/shared/lib/errors';
import { gameKey, gameLabel, recordIdentity, type GameChoice, type GameCatalog, type GameTarget } from './code-game-catalog';
import type { FieldTarget } from './code-field-target';
import { describeChoice, gameOptions, gamePrefix, type GameValue } from './code-game-completion';
import { useGameCatalog } from './use-game-catalog';
import { locateConfiguration } from './use-code-configuration';
import type { ScanHost } from './use-code-scan';

export function useGameAssistance(host: ScanHost, visit: ReturnType<typeof useJavaEditor>['visit']) {
  const catalog = useGameCatalog(host);
  const feedback = useAppFeedback();
  const media = useResourceMediaRegistry({
    onError: (error, context) => feedback.error(error, '读取候选图片失败', context),
    onFailures: (items, context) =>
      feedback.error(new AppError('图片不可用：' + items.map((item) => item.relPath).join('、')), '候选预览', context),
  });
  let sequence = 0;
  function card(session: string, target: GameTarget, item: GameChoice, method?: string) {
    const dom = document.createElement('div');
    dom.className = 'code-game-info';
    dom.textContent = describeChoice(target, item, method);
    const resource = item.resource;
    if (!resource) return { dom };
    const image = document.createElement('img');
    image.alt = item.label;
    image.hidden = true;
    const size = document.createElement('div');
    size.textContent = '读取图片…';
    image.onload = () => {
      image.hidden = false;
      size.textContent = image.naturalWidth + ' × ' + image.naturalHeight;
    };
    image.onerror = () => {
      image.hidden = true;
      size.textContent = '无法解码图片';
    };
    const id = 'game-' + ++sequence;
    dom.prepend(image);
    dom.append(size);
    const stop = watch(
      () => media.dataUrl(session, resource),
      (url) => {
        if (url) image.src = url;
        else {
          image.hidden = true;
          size.textContent = '等待图片';
        }
      },
      { immediate: true },
    );
    let active = true;
    void media.replaceCollection(session, id, [resource]).then(() => {
      if (active && !media.dataUrl(session, resource)) size.textContent = '图片不可用';
    });
    return {
      dom,
      destroy() {
        active = false;
        stop();
        image.onload = image.onerror = null;
        void media.releaseCollection(id);
      },
    };
  }

  function missing(data: GameCatalog, { target, value }: GameValue) {
    return [
      gameLabel(target) + ' · ' + value,
      data.unlisted?.has(value) ? '配置存在，但未列入可用候选' : data.complete ? '当前来源中找不到该项' : '当前来源不完整，无法确认',
      ...data.problems,
    ].join('\n');
  }
  async function preview(item: GameValue) {
    if (!item.value) return null;
    const { target, value } = item;
    try {
      const data = await catalog.read(target, value);
      if (!data) return null;
      const choice = data.choices.get(gameKey(target, value));
      return choice
        ? () => card(data.sessionId, target, choice, data.complete ? item.method : undefined)
        : () => message(missing(data, item));
    } catch (error) {
      return () => message(errorDiagnosticOf(error).message);
    }
  }
  function message(detail: string) {
    const dom = document.createElement('div');
    dom.textContent = detail;
    return { dom };
  }
  async function open(item: GameValue, current: () => boolean) {
    const { target, value } = item;
    const data = await catalog.read(target, value);
    if (!current()) return;
    if (!data) throw new AppError('来源已变化或路径无效，请重新定位');
    const choice = data.choices.get(gameKey(target, value));
    if (!choice) throw new AppError(missing(data, item));
    if (target === 'texture') return revealCodePath(choice.owner.sessionId, choice.id);
    if (!choice.record) throw new AppError('找不到对应的配置记录：' + value);
    await locateConfiguration(choice.record, recordIdentity(choice.record), visit);
  }

  async function complete(
    context: CompletionContext,
    game: GameValue,
    from: number,
    to: number,
    field?: FieldTarget,
    live: () => boolean = () => true,
  ) {
    const { target, value } = game;
    const prefix = field?.prefix ?? gamePrefix(context, value, from, to);
    const inputs = catalog.inputs.value;
    const current = () => catalog.inputs.value === inputs && live();
    try {
      const data = await catalog.read(target, prefix);
      if (!data || context.aborted || !current()) return null;
      return gameOptions(
        context,
        data,
        game,
        prefix,
        from,
        to,
        (item) => card(data.sessionId, target, item),
        current,
        field?.encode ?? ((id) => JSON.stringify(id).slice(1, -1)),
        field?.omit,
      );
    } catch (error) {
      if (!context.aborted && current()) feedback.error(error, '读取' + gameLabel(target) + '候选失败');
      return null;
    }
  }
  return { catalog, complete, open, preview };
}
