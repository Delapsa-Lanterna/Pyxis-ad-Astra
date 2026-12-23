import type { InjectionKey, Ref } from 'vue';
import type { FieldEditorContext } from '@/domain/field-editor/field-editor-context';

import type { RowData } from '@/shared/types';

export interface SpecFieldContext extends FieldEditorContext {
  baseline?: RowData;
}
export const specSchemaContext: InjectionKey<Readonly<Ref<SpecFieldContext | null>>> = Symbol('spec-schema-context');
