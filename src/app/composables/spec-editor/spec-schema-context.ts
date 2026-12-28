import { provide, type InjectionKey, type Ref } from 'vue';
import { editorActionHistory, type EditorActionHistory } from '../editors/use-editor-document';
import type { FieldEditorContext } from '@/domain/field-editor/field-editor-context';

import type { RowData } from '@/shared/types';

export interface SpecFieldContext extends FieldEditorContext {
  baseline?: RowData;
}
type SpecSchemaContext = Readonly<Ref<SpecFieldContext | null>>;
export const specSchemaContext: InjectionKey<SpecSchemaContext> = Symbol('spec-schema-context');

export function provideSpecEditorContext(schema: SpecSchemaContext, history: EditorActionHistory) {
  provide(specSchemaContext, schema);
  provide(editorActionHistory, history);
}
