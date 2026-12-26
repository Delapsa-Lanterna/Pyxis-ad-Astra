import { EditorState } from '@codemirror/state';
import { gutterLineClass } from '@codemirror/view';
import { it, expect } from 'vitest';
import { readTextContent } from '@/shared/runtime/text-document';
import { codeDiagnosticMarks } from './code-diagnostics';
it('marks CRLF lines by highest severity, including empty spans while bounding the rail', () => {
  const content = readTextContent('//🪐\r\n' + 'a\r\n'.repeat(2000));
  const diagnostics = Array.from({ length: 2000 }, (_, index) => ({
    file: 'test',
    version: 1,
    start: 6 + index * 3,
    end: 7 + index * 3,
    line: index + 2,
    message: 'warning',
    severity: 'warning',
  }));
  diagnostics.push({ ...diagnostics[0]!, end: 6, severity: 'error' });
  const marks = codeDiagnosticMarks(content, diagnostics);
  expect(marks.rail).toHaveLength(201);
  expect(marks.rail[0]).toEqual({ at: 0, error: true });
  const state = EditorState.create({ doc: content.text, extensions: marks.extensions });
  const lines = state.facet(gutterLineClass)[0]!;
  expect(lines.size).toBe(2000);
  expect(lines.iter().from).toBe(5);
  expect(lines.iter().value?.elementClass).toBe('code-line-error');
});
