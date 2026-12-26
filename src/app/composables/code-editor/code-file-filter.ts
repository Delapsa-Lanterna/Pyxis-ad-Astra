// Match each segment independently. User-entered globs never become regular expressions.
function segmentsMatch(
  items: readonly string[],
  patterns: readonly string[],
  many: string,
  accepts: (pattern: string, item: string) => boolean,
) {
  let i = 0,
    p = 0,
    wildcard = -1,
    next = 0;
  while (i < items.length) {
    if (patterns[p] === many) {
      wildcard = p++;
      next = i;
    } else if (p < patterns.length && accepts(patterns[p]!, items[i]!)) {
      p++;
      i++;
    } else if (wildcard >= 0) {
      p = wildcard + 1;
      i = ++next;
    } else return false;
  }
  while (patterns[p] === many) p++;
  return p === patterns.length;
}
function acceptSegment(pattern: string, name: string) {
  if (!pattern.includes('*') && !pattern.includes('?')) return pattern === name;
  return segmentsMatch(Array.from(name), Array.from(pattern), '*', (p, c) => p === '?' || p === c);
}
function patterns(input: string) {
  return input
    .split(/[,，;\n]/)
    .map((item) => item.trim().toLowerCase().replaceAll('\\', '/'))
    .filter(Boolean)
    .map((item) => {
      const folder = item.endsWith('/');
      const value = item
        .replace(/^\.?\//, '')
        .split('/')
        .filter(Boolean);
      if (folder) value.push('**');
      return value;
    });
}
export function codeFileFilter(include: string, exclude: string) {
  const allowed = patterns(include),
    denied = patterns(exclude);
  return (relative: string) => {
    const parts = relative.toLowerCase().split('/');
    const matches = (pattern: string[]) =>
      pattern.length === 1 ? parts.some((part) => acceptSegment(pattern[0]!, part)) : segmentsMatch(parts, pattern, '**', acceptSegment);
    return (!allowed.length || allowed.some(matches)) && !denied.some(matches);
  };
}
