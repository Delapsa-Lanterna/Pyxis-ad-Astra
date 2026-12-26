import { sourceSymbols } from './code-symbols';
import { textSyntax } from '@/shared/runtime/text-syntax';
import { hasLongTextLine, readTextContent, displayOffset } from '@/shared/runtime/text-content';

self.onmessage = ({ data }: MessageEvent<{ files: { name: string; text: string }[]; limit: number }>) => {
  try {
    let remaining = data.limit;
    const result = data.files.map(({ name, text }) => {
      if (!remaining) return [];
      const content = readTextContent(text);
      if (hasLongTextLine(content.text)) return null;
      const symbols = sourceSymbols(content, textSyntax(name)).slice(0, remaining);
      remaining -= symbols.length;
      return symbols.map(({ name, range, kind }) => ({
        name,
        range,
        kind,
        line: content.text.lineAt(displayOffset(content, range.start)).number,
      }));
    });
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
