import { RangeSet } from '@codemirror/state';
import { Decoration, EditorView, gutterLineClass, GutterMarker } from '@codemirror/view';
import { displayOffset, type TextContent } from '@/shared/runtime/text-document';
import type { CodeProblem } from './use-code-problems';

class LineProblem extends GutterMarker {
  constructor(override readonly elementClass: string) {
    super();
  }
}
const markers = [new LineProblem('code-line-warning'), new LineProblem('code-line-error')];
export function codeDiagnosticMarks(content: TextContent, diagnostics: CodeProblem[]) {
  const lines = new Map<number, number>(),
    positions = new Map<number, number>();
  const marks = [];
  for (const issue of diagnostics) {
    const from = displayOffset(content, issue.start),
      to = displayOffset(content, issue.end);
    if (to > from)
      marks.push(Decoration.mark({ class: 'code-diagnostic-' + issue.severity, attributes: { title: issue.message } }).range(from, to));
    if (issue.severity !== 'error' && issue.severity !== 'warning') continue;
    const line = content.text.lineAt(from);
    const rank = issue.severity === 'error' ? 1 : 0;
    lines.set(line.from, Math.max(lines.get(line.from) ?? 0, rank));
    // Limit the rail independently of the number of errors in a generated file.
    const position = Math.round((200 * (line.number - 1)) / Math.max(1, content.text.lines - 1));
    positions.set(position, Math.max(positions.get(position) ?? 0, rank));
  }
  return {
    extensions: [
      EditorView.decorations.of(Decoration.set(marks, true)),
      gutterLineClass.of(
        RangeSet.of(
          [...lines].map(([from, rank]) => markers[rank]!.range(from)),
          true,
        ),
      ),
    ],
    rail: [...positions].map(([bucket, rank]) => ({ at: bucket / 2, error: rank === 1 })),
  };
}
