import { computed, ref, shallowRef, watch } from 'vue';
import type { JavaApiEntry, JavaBrowse, JavaBrowseRequest } from '@/shared/types';
import type { useJavaEditor } from './use-java-editor';
import { errorDiagnosticOf } from '@/shared/lib/errors';

export type ApiScope = 'apiTypes' | 'apiMethods' | 'apiPackages';
type Selection = { name: string; member?: JavaApiEntry; offset: number };
export function useApiBrowser(analysis: Pick<ReturnType<typeof useJavaEditor>, 'browse' | 'sourceEpoch'>, visible: () => boolean) {
  const term = ref(''),
    folder = ref(''),
    scope = ref<ApiScope>('apiTypes'),
    offset = ref(0);
  const pending = ref(false),
    problem = ref(''),
    retry = ref(0);
  const history = shallowRef<Selection[]>([]);
  const selected = computed(() => history.value.at(-1));
  const details = shallowRef<JavaBrowse>(),
    page = shallowRef<JavaBrowse>();
  const ready = ref(false),
    retained = ref(false);
  function search(mode = scope.value, query = term.value, base = folder.value) {
    scope.value = mode;
    term.value = query;
    folder.value = base;
    offset.value = 0;
    history.value = [];
  }
  function follow(name: string, member?: JavaApiEntry) {
    history.value = [...history.value.slice(-39), { name, member, offset: 0 }];
  }
  function choose(item: JavaApiEntry) {
    if (item.kind === 'package') search('apiTypes', '', item.typeName + '.');
    else follow(item.typeName, item.kind === 'field' || item.kind === 'method' ? item : undefined);
  }
  function back() {
    history.value = history.value.slice(0, -1);
  }
  function turn(delta: number) {
    const item = selected.value;
    if (item) history.value = [...history.value.slice(0, -1), { ...item, offset: item.offset + delta }];
    else offset.value += delta;
  }
  const refresh = () => retry.value++;
  const request = computed<JavaBrowseRequest>(() => ({
    purpose: scope.value,
    name: folder.value,
    query: term.value.trim(),
    offset: offset.value,
  }));
  watch(
    [visible, request, selected, retry, analysis.sourceEpoch],
    ([show, query, item], previous, cleanup) => {
      retained.value = (ready.value || retained.value) && query === previous[1] && item === previous[2];
      ready.value = false;
      pending.value = false;
      if (!show) return;
      let live = true;
      const current = () => live;
      async function load() {
        try {
          const data = await analysis.browse(
            item ? { purpose: item.member ? 'member' : 'type', name: item.name, query: item.member?.key } : query,
            current,
          );
          if (!live) return;
          if (!data) {
            problem.value = '源码已变化，请刷新';
            return;
          }
          let list: JavaBrowse | null = data;
          if (item) {
            list = null;
            if (data.total && !item.member) {
              list = await analysis.browse({ purpose: 'members', name: item.name, offset: item.offset }, current);
              if (!live) return;
              if (list?.revision !== data.revision) {
                problem.value = '源码已变化，请刷新';
                return;
              }
            }
          }
          details.value = item ? data : undefined;
          page.value = list ?? undefined;
          ready.value = true;
        } catch (error) {
          if (live) problem.value = errorDiagnosticOf(error).message;
        } finally {
          if (live) pending.value = false;
        }
      }
      problem.value = '';
      pending.value = true;
      const delay = previous[1]?.query !== query.query ? 120 : previous[4] !== analysis.sourceEpoch.value ? 300 : 0;
      const timer = setTimeout(() => void load(), delay);
      cleanup(() => {
        live = false;
        clearTimeout(timer);
      });
    },
    { immediate: true },
  );
  return {
    term,
    folder,
    scope,
    offset,
    selected,
    pending,
    ready,
    retained,
    details,
    page,
    problem,
    refresh,
    turn,
    search,
    choose,
    follow,
    back,
  };
}
