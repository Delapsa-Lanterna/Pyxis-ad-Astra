/** Last source entry starting at or before the raw UTF-16 cursor. */
export function precedingIndex(length: number, at: number, start: (index: number) => number) {
  let low = 0,
    high = length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (start(middle) <= at) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}
