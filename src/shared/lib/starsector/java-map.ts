// Java HashMap enumerates bucket chains. Long chains become red-black trees,
// moving the root to the front and inserting each new key after its tree parent.
type Side = 'left' | 'right';
interface Node {
  index: number;
  hash: number;
  key: string;
  parent?: Node;
  left?: Node;
  right?: Node;
  red?: boolean;
}
interface Bin {
  chain: Node[];
  tree?: boolean;
}

const opposite = (side: Side) => (side === 'left' ? 'right' : 'left');

function rotate(root: Node, pivot: Node, side: Side): Node {
  const other = opposite(side);
  const next = pivot[other]!;
  const child = next[side];
  pivot[other] = child;
  if (child) child.parent = pivot;
  const parent = pivot.parent;
  next.parent = parent;
  if (parent) parent[parent.left === pivot ? 'left' : 'right'] = next;
  else root = next;
  next[side] = pivot;
  pivot.parent = next;
  return root;
}

function balance(root: Node, node: Node): Node {
  node.red = true;
  while (node.parent?.red) {
    let parent: Node = node.parent;
    const grand = parent.parent!;
    const side = grand.left === parent ? 'left' : 'right';
    const uncle = grand[opposite(side)];
    if (uncle?.red) {
      parent.red = uncle.red = false;
      grand.red = true;
      node = grand;
      continue;
    }
    if (parent[opposite(side)] === node) {
      root = rotate(root, parent, side);
      node = parent;
      parent = node.parent!;
    }
    parent.red = false;
    grand.red = true;
    root = rotate(root, grand, opposite(side));
    break;
  }
  root.red = false;
  return root;
}

function insert(root: Node, node: Node, chain?: Node[]): Node {
  let parent = root;
  for (;;) {
    const side: Side = node.hash < parent.hash || (node.hash === parent.hash && node.key < parent.key) ? 'left' : 'right';
    const next = parent[side];
    if (next) parent = next;
    else {
      if (chain) chain.splice(chain.indexOf(parent) + 1, 0, node);
      parent[side] = node;
      node.parent = parent;
      return balance(root, node);
    }
  }
}

function front(bin: Bin, root: Node) {
  if (bin.chain[0] !== root) {
    bin.chain.splice(bin.chain.indexOf(root), 1);
    bin.chain.unshift(root);
  }
}

function treeify(bin: Bin) {
  let root = bin.chain[0]!;
  for (const node of bin.chain) {
    node.left = node.right = node.parent = undefined;
    node.red = false;
    if (node !== root) root = insert(root, node);
  }
  bin.tree = true;
  front(bin, root);
}

function resize(bins: Bin[]): Bin[] {
  const size = bins.length;
  const result: Bin[] = new Array(size * 2);
  bins.forEach((bin, index) => {
    for (const node of bin.chain) {
      const target = node.hash & (result.length - 1);
      (result[target] ??= { chain: [] }).chain.push(node);
    }
    if (!bin.tree) return;
    const low = result[index],
      high = result[index + size];
    for (const half of [low, high]) {
      if (!half || half.chain.length <= 6) continue;
      if (low && high) treeify(half);
      else half.tree = true;
    }
  });
  return result;
}

/** Iterates unique String keys inserted into an initially empty Java HashMap. */
export function javaMapEntries<T>(entries: Array<[string, T]>): Array<[string, T]> {
  if (entries.length < 2) return entries;
  let bins: Bin[] = new Array(16);
  for (const [index, [key]] of entries.entries()) {
    let hash = 0;
    for (let i = 0; i < key.length; i++) hash = (Math.imul(hash, 31) + key.charCodeAt(i)) | 0;
    hash ^= hash >>> 16;
    const node: Node = { index, hash, key };
    const bin: Bin = (bins[hash & (bins.length - 1)] ??= { chain: [] });
    if (bin.tree) {
      const root = insert(bin.chain[0]!, node, bin.chain);
      front(bin, root);
    } else {
      bin.chain.push(node);
      if (bin.chain.length >= 9) {
        if (bins.length < 64) bins = resize(bins);
        else treeify(bin);
      }
    }
    if (index + 1 > bins.length * 0.75) bins = resize(bins);
  }
  return bins.flatMap((bin) => bin.chain.map((node) => entries[node.index]!));
}
