import type { Ref } from 'vue';
import type { TextContent, TextDocument } from '@/shared/runtime/text-document';
import type { TextFileOpen, TextFileOpenResult } from '@/shared/types';

type SourceSnapshot = { target: { path: string }; value: TextContent };
export interface JavaEditorFile {
  path: Readonly<Ref<string>>;
  readOnly: boolean;
  acceptSnapshot: (source: string) => void;
  document: Pick<TextDocument, 'content' | 'state' | 'transaction' | 'waitForInput' | 'locate' | 'lightweight'>;
  session: { baselineSnapshot: Readonly<Ref<SourceSnapshot | null>>; pendingSnapshot: Readonly<Ref<SourceSnapshot | null>> };
}
export interface JavaEditorFiles {
  documents: readonly JavaEditorFile[];
  active: Readonly<Ref<JavaEditorFile | null>>;
  isDisposed: () => boolean;
  activate: (path: string, temporary?: boolean) => void;
  openFiles: (files: TextFileOpen[]) => Promise<TextFileOpenResult[]>;
  openSnapshot: (path: string, source: string, temporary?: boolean) => Promise<JavaEditorFile | null>;
  closeSnapshot: (path: string) => Promise<void>;
}
