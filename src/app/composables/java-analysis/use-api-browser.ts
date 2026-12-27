import { computed, ref, shallowRef, watch } from 'vue';
import type { JavaApiEntry, JavaBrowse, JavaBrowseRequest } from '@/shared/types';
import type { useJavaEditor } from './use-java-editor';
import { formatError } from '@/shared/lib/errors';

export type ApiScope = 'apiTypes' | 'apiMethods' | 'apiPackages';
type Selection = { name: string; member?: JavaApiEntry; offset: number };
export function useApiBrowser(
  analysis: Pick<ReturnType<typeof useJavaEditor>, 'browse' | 'browseEpoch' | 'ensureStarted' | 'isStarting'>,
  visible: () => boolean,
) {
  const term = ref(''),
    folder = ref(''),
    scope = ref<ApiScope>('apiTypes'),
    offset = ref(0);
  const loading = ref(false),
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
  // Starting analysis invalidates source projections. Only opening the panel or
  // requesting a refresh may start it, never the invalidation itself.
  watch(
    [visible, retry],
    ([show, attempt], previous) => {
      if (show) void analysis.ensureStarted(!!previous[0] && previous[1] !== attempt);
    },
    { immediate: true },
  );
  const pending = computed(() => visible() && (analysis.isStarting() || loading.value));
  watch(
    [visible, request, selected, retry, analysis.browseEpoch],
    ([show, query, item, , epoch], previous, cleanup) => {
      retained.value = epoch !== null && (ready.value || retained.value) && query === previous[1] && item === previous[2];
      ready.value = false;
      loading.value = false;
      problem.value = '';
      if (!show || epoch === null) return;
      let live = true;
      const current = () => live && analysis.browseEpoch.value === epoch;
      async function load() {
        try {
          const data = await analysis.browse(
            item ? { purpose: item.member ? 'member' : 'type', name: item.name, query: item.member?.key } : query,
            current,
          );
          if (!current()) return;
          if (!data) {
            problem.value = '源码已变化，请刷新';
            return;
          }
          let list: JavaBrowse | null = data;
          if (item) {
            list = null;
            if (data.total && !item.member) {
              list = await analysis.browse({ purpose: 'members', name: item.name, offset: item.offset }, current);
              if (!current()) return;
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
          if (current()) problem.value = formatError(error);
        } finally {
          if (live) loading.value = false;
        }
      }
      loading.value = true;
      const delay = !previous[0] || previous[4] === null ? 0 : previous[1]?.query !== query.query ? 120 : previous[4] !== epoch ? 300 : 0;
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
