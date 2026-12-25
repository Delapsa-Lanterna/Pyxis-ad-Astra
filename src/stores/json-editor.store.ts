import type { JsonDocumentRecord, JsonDocumentKind, ConfigDocumentTarget } from '@/domain/json-editor/json-document-definitions';
import type { RowData } from '@/shared/types';
import type { DocumentEditorActions } from '@/shared/runtime/document-editor';
import { defineStore } from 'pinia';
import { reactive, ref, shallowReactive, shallowRef, type Ref } from 'vue';

export type JsonSearchField = 'id-name' | 'id' | 'name';
const recentDocumentLimit = 64;

export interface JsonDocumentState {
  readonly binding: symbol;
  reclaimable: Readonly<Ref<boolean>>;
  target: Readonly<Ref<ConfigDocumentTarget | null>>;
  draftValue: Readonly<Ref<RowData>>;
  record: Readonly<Ref<JsonDocumentRecord>>;
  dirty: Readonly<Ref<boolean>>;
  sourceMissing: Readonly<Ref<boolean>>;
  sourceTarget: Readonly<Ref<ConfigDocumentTarget>>;
}
export const useJsonEditorStore = defineStore('json-editor', () => {
  const searches = new Map<string, { kind: JsonDocumentKind; text: string; field: JsonSearchField }>();
  function search(sessionId: string, kind: JsonDocumentKind) {
    if (searches.get(sessionId)?.kind !== kind) searches.set(sessionId, reactive({ kind, text: '', field: 'id-name' }));
    return searches.get(sessionId)!;
  }
  const selections = new Map<string, Ref<string | null>>();
  function selection(sessionId: string, kind: JsonDocumentKind) {
    const key = JSON.stringify([sessionId, kind]);
    if (!selections.has(key)) selections.set(key, ref(null));
    return selections.get(key)!;
  }
  const active = shallowRef<DocumentEditorActions<ConfigDocumentTarget> | null>(null);
  const recent = new Set<string>();
  const documents = shallowReactive(
    new Map<string, { sessionId: string; modRoot: string; value: { session: JsonDocumentState }; dispose: () => void }>(),
  );
  function setReclaimable(key: string, enabled: boolean) {
    recent.delete(key);
    if (!enabled) return;
    recent.add(key);
    if (recent.size > recentDocumentLimit) releaseDocument(recent.values().next().value!);
  }
  function retainDocument<T extends { session: JsonDocumentState }>(
    key: string,
    sessionId: string,
    modRoot: string,
    create: () => { value: T; dispose: () => void },
  ): T {
    const existing = documents.get(key);
    if (existing) {
      if (recent.has(key)) setReclaimable(key, true);
      return existing.value as T;
    }
    const document = create();
    documents.set(key, { sessionId, modRoot, ...document });
    setReclaimable(key, document.value.session.reclaimable.value);
    return document.value;
  }
  function releaseDocument(key: string) {
    const document = documents.get(key)!;
    recent.delete(key);
    documents.delete(key);
    document.dispose();
  }
  function documentStates(sessionId: string) {
    return [...documents.values()].filter((document) => document.sessionId === sessionId).map((document) => document.value.session);
  }
  function releaseEntity(sessionId: string, kind: string, id: string) {
    for (const [key, document] of documents) {
      const target = document.value.session.target.value;
      if (document.sessionId === sessionId && target?.kind === kind && target.id === id) releaseDocument(key);
    }
  }
  function rekeyDocument(previousKey: string, nextKey: string) {
    const document = documents.get(previousKey)!;
    recent.delete(previousKey);
    documents.delete(previousKey);
    documents.set(nextKey, document);
  }
  function releaseSession(sessionId: string) {
    searches.delete(sessionId);
    for (const key of selections.keys()) if ((JSON.parse(key) as string[])[0] === sessionId) selections.delete(key);
    if (active.value?.target.value?.sessionId === sessionId) active.value = null;
    for (const [key, document] of documents) if (document.sessionId === sessionId) releaseDocument(key);
  }
  function activate(editor: DocumentEditorActions<ConfigDocumentTarget>) {
    active.value = editor;
  }
  function deactivate(editor: DocumentEditorActions<ConfigDocumentTarget>) {
    if (active.value === editor) active.value = null;
  }
  return {
    active,
    documentStates,
    activate,
    deactivate,
    setReclaimable,
    retainDocument,
    rekeyDocument,
    selection,
    search,
    releaseEntity,
    releaseSession,
  };
});
