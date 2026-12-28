import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { mountSetup } from '@/test/unit/mount-setup';
import { initializeSettingsStore, useSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { savedWriteFixture } from '@/test/fixtures/write-result';
import { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import { useTextFileBatch } from '@/app/composables/text-file-editing/use-text-file-batch';
import { writeTextContent } from '@/shared/runtime/text-document';
import type { JavaAssistance, TextBatchSave, WriteResult, AppFeedback } from '@/shared/types';

const owner = { sessionId: 'sample', modRoot: 'M:/sample' };
const sources = new Map([
  ['M:/sample/A.java', 'class A {}\r\n'],
  ['M:/sample/B.java', 'class B {A a;}\r\n'],
]);
const mocks = vi.hoisted(() => ({
  write: vi.fn<(input: TextBatchSave) => Promise<WriteResult>>(),
  choose: vi.fn<AppFeedback['choose']>(async () => 'discard'),
  wait: vi.fn(async () => {}),
}));
vi.mock('@/services/text-file-editing.service', () => ({
  loadTextFile: async (_session: string, _root: string, path: string) => ({
    path,
    text: sources.get(path)!,
    baseVersions: [{ path, fingerprint: 'fixture' }],
    entity: null,
  }),
  saveTextBatch: mocks.write,
}));
vi.mock('@/services/code-editor.service', () => ({ subscribeCodeEditor: async () => {}, finishCodeEditorOpen: async () => {} }));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ choose: mocks.choose, error: vi.fn() }) }));
vi.mock('@/orchestrators/window-identity.orchestrator', () => ({
  withFileTargets: async (_targets: unknown, action: () => Promise<unknown>) => action(),
}));
vi.mock('@/orchestrators/project-sync.orchestrator', async () => ({
  ...(await import('@/test/unit/project-changes')),
  settleSavedContent: mocks.wait,
}));
enableAutoUnmount(afterEach);
beforeEach(() => {
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  vi.clearAllMocks();
  mocks.write.mockImplementation(async (input) => {
    const result = savedWriteFixture();
    result.baseVersions = input.files.map((file) => ({ path: file.target ?? file.path, fingerprint: 'saved' }));
    result.changes = input.files.map((file) => ({
      kind: 'file',
      beforePath: file.path,
      afterPath: file.target ?? file.path,
      beforeExists: true,
      afterExists: true,
      afterText: file.text,
      beforeBinary: false,
      afterBinary: false,
      beforeFiles: [],
      afterFiles: [],
    }));
    return result;
  });
});
async function setup() {
  const mounted = mountSetup(() => {
    const host = useTextFiles(owner);
    return { host, batch: useTextFileBatch(host, owner) };
  });
  await mounted.value.host.ready;
  await mounted.value.host.openFiles([...sources.keys()].map((path) => ({ path })));
  return mounted.value;
}
function plan(): JavaAssistance {
  return {
    assistance: true,
    purpose: 'rename',
    project: 'sample',
    revision: 1,
    file: 'M:/sample/A.java',
    version: 1,
    argument: 0,
    candidates: [],
    choices: [],
    conflicts: [],
    files: [
      {
        file: 'M:/sample/A.java',
        version: 1,
        source: sources.get('M:/sample/A.java')!,
        target: 'M:/sample/Beacon.java',
        edits: [{ from: 6, to: 7, text: 'Beacon' }],
      },
      {
        file: 'M:/sample/B.java',
        version: 1,
        source: sources.get('M:/sample/B.java')!,
        target: null,
        edits: [{ from: 9, to: 10, text: 'Beacon' }],
      },
    ],
  };
}
it('shares the current save membership across a rename and replaces the revision when history changes', async () => {
  const { host, batch } = await setup();
  await batch.apply(plan(), async () => {});
  const [a, b] = host.documents;
  const original = a!.participant.editing.saveGroup()!;
  expect(b!.participant.editing.saveGroup()).toBe(original);
  expect(original.members).toHaveLength(2);
  expect(original.members[0]).toBe(a!.participant);
  expect(original.members[1]).toBe(b!.participant);
  b!.undo();
  expect(a!.participant.editing.saveGroup()!.revision).toBeGreaterThan(original.revision);
  b!.redo();
  expect(a!.participant.editing.saveGroup()).toBe(b!.participant.editing.saveGroup());
  await a!.save();
  expect(a!.participant.editing.saveGroup()).toBeUndefined();
  expect(b!.participant.editing.saveGroup()).toBeUndefined();
  expect(mocks.write).toHaveBeenCalledOnce();
});
it('accepts and undoes the entire multi-file edit, saves once and follows the file identity', async () => {
  const { host, batch } = await setup();
  await batch.apply(plan(), async () => {});
  const [a, b] = host.documents;
  expect(writeTextContent(a!.document.content.value)).toBe('class Beacon {}\r\n');
  expect(writeTextContent(b!.document.content.value)).toBe('class B {Beacon a;}\r\n');
  a!.undo();
  expect(writeTextContent(a!.document.content.value)).toBe(sources.get('M:/sample/A.java'));
  expect(writeTextContent(b!.document.content.value)).toBe(sources.get('M:/sample/B.java'));
  a!.redo();
  await Promise.all([a!.save(), b!.save()]);
  await flushPromises();
  expect(mocks.write).toHaveBeenCalledTimes(1);
  expect(a!.path.value).toBe('M:/sample/Beacon.java');
  expect(host.dirty.value).toBe(false);
  a!.undo();
  expect(host.dirty.value).toBe(true);
  await a!.save();
  await flushPromises();
  expect(mocks.write.mock.calls[1]![0].files[0]).toMatchObject({ path: 'M:/sample/Beacon.java', target: 'M:/sample/A.java' });
});
it('rejects changed sources and stale previews before mutating any document', async () => {
  const { host, batch } = await setup();
  host.documents[1]!.setText('later');
  await expect(batch.apply(plan(), async () => {})).rejects.toThrow(/B\.java.*重新生成预览/);
  expect(writeTextContent(host.documents[0]!.document.content.value)).toBe(sources.get('M:/sample/A.java'));
  host.documents[1]!.setText(sources.get('M:/sample/B.java')!);
  await expect(
    batch.apply(plan(), async () => {
      throw Error('stale');
    }),
  ).rejects.toThrow('stale');
  expect(host.dirty.value).toBe(false);
});
it('keeps the batch saving until the project queue finishes its delivery', async () => {
  const { host, batch } = await setup();
  await batch.apply(plan(), async () => {});
  let release!: () => void;
  mocks.wait.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        release = done;
      }),
  );
  const saving = host.documents[0]!.save();
  await flushPromises();
  expect(host.documents.every((document) => document.session.saving.value)).toBe(true);
  expect(() => host.documents[1]!.undo()).toThrow('正在保存');
  expect(host.documents[0]!.path.value).toBe('M:/sample/Beacon.java');
  release();
  await saving;
  expect(host.documents.every((document) => !document.session.saving.value)).toBe(true);
});
it('preserves input during one shared save and releases the group after discard', async () => {
  const { host, batch } = await setup();
  await batch.apply(plan(), async () => {});
  let done!: (result: WriteResult) => void;
  const original = mocks.write.getMockImplementation()!;
  mocks.write.mockImplementationOnce(
    (input) =>
      new Promise((resolve) => {
        done = resolve;
        void original(input).then((result) => {
          saved = result;
        });
      }),
  );
  let saved!: WriteResult;
  const saving = host.documents[0]!.save();
  await flushPromises();
  host.documents[1]!.setText('later');
  done(saved);
  await saving;
  await flushPromises();
  expect(writeTextContent(host.documents[1]!.document.content.value)).toBe('later');
  expect(host.dirty.value).toBe(true);
  await host.close(host.documents[1]!);
  expect(host.documents[0]!.group.value).toBeNull();
});

it('keeps independent saves separate and restores a saved operation as a new pending group', async () => {
  sources.set('M:/sample/Cedar.java', 'class Cedar {}');
  sources.set('M:/sample/Dune.java', 'class Dune {}');
  try {
    const { host, batch } = await setup();
    await batch.apply(plan(), async () => {});
    await host.documents[0]!.save();
    await batch.apply(
      {
        files: ['Cedar', 'Dune'].map((name) => ({
          file: `M:/sample/${name}.java`,
          source: sources.get(`M:/sample/${name}.java`)!,
          target: null,
          edits: [{ from: 0, to: 0, text: '// changed\n' }],
        })),
      },
      async () => {},
    );
    await host.documents[2]!.save();
    expect(mocks.write.mock.calls[1]![0].files.map((file) => file.path)).toEqual(['M:/sample/Cedar.java', 'M:/sample/Dune.java']);
    host.documents[0]!.undo();
    await host.documents[0]!.save();
    expect(mocks.write.mock.calls[2]![0].files.map((file) => file.path)).toEqual(['M:/sample/Beacon.java', 'M:/sample/B.java']);
  } finally {
    sources.delete('M:/sample/Cedar.java');
    sources.delete('M:/sample/Dune.java');
  }
});

it('saves the full closure of overlapping pending operations in one write', async () => {
  sources.set('M:/sample/Cedar.java', 'class Cedar {}');
  try {
    const { host, batch } = await setup();
    await batch.apply(plan(), async () => {});
    await batch.apply(
      {
        files: host.documents.slice(1).map((file) => ({
          file: file.path.value,
          source: writeTextContent(file.document.content.value),
          target: null,
          edits: [{ from: 0, to: 0, text: '// next\n' }],
        })),
      },
      async () => {},
    );
    await host.documents[2]!.save();
    expect(mocks.write).toHaveBeenCalledOnce();
    expect(mocks.write.mock.calls[0]![0].files.map((file) => file.path)).toEqual([
      'M:/sample/Cedar.java',
      'M:/sample/B.java',
      'M:/sample/A.java',
    ]);
    expect(host.dirty.value).toBe(false);
  } finally {
    sources.delete('M:/sample/Cedar.java');
  }
});

it('lists every discarded file and rechecks all associated drafts after confirmation', async () => {
  const { host, batch } = await setup();
  await batch.apply(plan(), async () => {});
  const [first, second] = host.documents;
  mocks.choose.mockImplementationOnce(async () => {
    first!.setText('continued input');
    return 'discard';
  });
  await host.close(second!);
  expect(host.documents).toHaveLength(2);
  expect(writeTextContent(first!.document.content.value)).toBe('continued input');
  await host.close(second!);
  const prompt = mocks.choose.mock.calls.at(-1)![0];
  expect(prompt.content).toContain(first!.path.value);
  expect(prompt.content).toContain('一起保存或放弃');
  expect(prompt.content).toContain('其他标签');
  expect(prompt.content).toContain(second!.path.value);
  expect(writeTextContent(first!.document.content.value)).toBe(sources.get('M:/sample/A.java'));
  expect(first!.group.value).toBeNull();
});

it('retains all drafts after a failed batch save and releases only the closed history boundary', async () => {
  const { host, batch } = await setup();
  await batch.apply(plan(), async () => {});
  mocks.write.mockRejectedValueOnce(new Error('sample write failure'));
  await expect(host.documents[0]!.save()).rejects.toThrow('sample write failure');
  expect(host.documents.every((file) => file.dirty.value && !file.session.saving.value)).toBe(true);
  await host.documents[0]!.save();
  const remaining = host.documents[1]!;
  remaining.setText('independent edit');
  await host.close(host.documents[0]!);
  expect(remaining.undo()).toBe(true);
  expect(writeTextContent(remaining.document.content.value)).toBe('class B {Beacon a;}\r\n');
  expect(() => remaining.undo()).toThrow('关联文件已关闭');
});

it('counts a batch as one native undo step without reviving older history', async () => {
  const { host, batch } = await setup();
  const first = host.documents[0]!;
  useSettingsStore().setEditHistoryLimit(1);
  first.setText('// draft\n' + sources.get(first.path.value));
  const change = plan();
  change.files[0]!.source = writeTextContent(first.document.content.value);
  change.files[0]!.edits = [{ from: 15, to: 16, text: 'Beacon' }];
  await batch.apply(change, async () => {});
  expect(first.undo()).toBe(true);
  expect(writeTextContent(first.document.content.value)).toBe(change.files[0]!.source);
  expect(first.undo()).toBe(false);
  expect(first.redo()).toBe(true);
  expect(host.documents.every((member) => writeTextContent(member.document.content.value).includes('Beacon'))).toBe(true);
});
it('opens a missing member once and refuses a read-only member before changing other files', async () => {
  const mounted = mountSetup(() => {
    const host = useTextFiles(owner);
    return { host, batch: useTextFileBatch(host, owner) };
  });
  const { host, batch } = mounted.value;
  await host.ready;
  await batch.apply(plan(), async () => {});
  expect(host.documents).toHaveLength(2);
  await host.openSnapshot('M:/sample/Readonly.java', 'class Readonly {}');
  const before = host.documents[0]!.document.content.value;
  await expect(
    batch.apply(
      {
        files: [
          { file: 'M:/sample/Readonly.java', source: 'class Readonly {}', target: null, edits: [{ from: 6, to: 14, text: 'Changed' }] },
        ],
      },
      async () => {},
    ),
  ).rejects.toThrow(/只读.*Readonly\.java/);
  expect(host.documents[0]!.document.content.value).toBe(before);
});

it('preserves a closed group boundary even when an older independent operation remains', async () => {
  const { host, batch } = await setup();
  const [first, second] = host.documents;
  await batch.apply(
    {
      files: [
        {
          file: first!.path.value,
          source: sources.get(first!.path.value)!,
          target: null,
          edits: [{ from: 0, to: 0, text: '// earlier\n' }],
        },
      ],
    },
    async () => {},
  );
  const change = plan();
  change.files[0]!.source = writeTextContent(first!.document.content.value);
  change.files[0]!.edits = [{ from: 17, to: 18, text: 'Beacon' }];
  await batch.apply(change, async () => {});
  await first!.save();
  await host.close(second!);
  const captured = first!.document.content.value;
  expect(() => first!.undo()).toThrow('关联文件已关闭');
  expect(first!.path.value).toBe('M:/sample/Beacon.java');
  expect(first!.document.content.value).toBe(captured);
});

it.each(['identity', 'version'])('rechecks the captured file %s before accepting a batch', async (kind) => {
  const { host, batch } = await setup();
  const first = host.documents[0]!,
    original = first.document.content.value;
  await expect(
    batch.apply(plan(), async () => {
      const snapshot = first.session.baselineSnapshot.value!;
      first.session.adoptIdentity(
        snapshot.target,
        {
          ...snapshot,
          target: kind === 'identity' ? { ...snapshot.target, path: 'M:/sample/Moved.java' } : snapshot.target,
          baseVersions: kind === 'version' ? [{ path: first.path.value, fingerprint: 'changed-version' }] : snapshot.baseVersions,
        },
        (draft) => draft,
        'identity',
      );
    }),
  ).rejects.toThrow(/A\.java.*重新生成预览/);
  expect(first.document.content.value).toBe(original);
  expect(host.documents[1]!.dirty.value).toBe(false);
});

it('keeps repeated history restoration in the same pending save association', async () => {
  const { host, batch } = await setup();
  await batch.apply(plan(), async () => {});
  const first = host.documents[0]!;
  for (let cycle = 0; cycle < 6000; cycle++) {
    first.undo();
    first.redo();
  }
  expect(first.group.value!.paths()).toHaveLength(2);
  await Promise.all(host.documents.map((file) => file.save()));
  expect(mocks.write).toHaveBeenCalledOnce();
  expect(mocks.write.mock.calls[0]![0].files).toHaveLength(2);
});

it('confirms associated dirty files when the selected member is clean', async () => {
  const { host, batch } = await setup();
  await batch.apply(plan(), async () => {});
  const first = host.documents[0]!;
  first.session.resetDraft();
  first.pendingPath.value = null;
  expect(first.dirty.value).toBe(false);
  mocks.choose.mockResolvedValueOnce(null);
  await host.close(first);
  expect(host.documents).toHaveLength(2);
  expect(mocks.choose.mock.calls[0]![0].content).toContain('M:/sample/B.java');
});

it('publishes the exact reviewed mix of UTF-16 offsets and line endings through undo, redo and save', async () => {
  const { host, batch } = await setup();
  const a = host.documents[0]!;
  const source = '\ufeff//星🪐\r\nclass A {\r   int x;\n}\r\n';
  a.setText(source);
  const insert = '// new\nclass A {\r\n  int y;\r';
  const edits = [
    { from: 0, to: 1, text: '' },
    { from: source.indexOf('class A'), to: source.indexOf('}'), text: insert },
  ];
  await batch.apply({ files: [{ file: a.path.value, source, target: null, edits }] }, async () => {});
  const result = '//星🪐\r\n' + insert + '}\r\n';
  const actual = () => writeTextContent(a.document.content.value);
  expect(actual()).toBe(result);
  expect(a.undo()).toBe(true);
  expect(actual()).toBe(source);
  expect(a.redo()).toBe(true);
  expect(actual()).toBe(result);
  await host.save(a);
  expect(mocks.write.mock.calls[0]![0].files[0]!.text).toBe(result);
});

it('rejects a range splitting CRLF before applying any earlier file of the same plan', async () => {
  const { host, batch } = await setup();
  const proposal = plan(),
    second = proposal.files[1]!;
  const between = second.source.indexOf('\n');
  second.edits = [{ from: between, to: between, text: 'broken' }];
  await expect(batch.apply(proposal, async () => {})).rejects.toThrow('修改范围');
  expect(host.documents.map((item) => writeTextContent(item.document.content.value))).toEqual([...sources.values()]);
  expect(host.documents.every((item) => !item.dirty.value && !item.pendingPath.value && !item.group.value)).toBe(true);
});

it('rechecks destination ownership after review and before changing either source', async () => {
  const { host, batch } = await setup();
  const proposal = plan();
  const target = 'M:/sample/tools/Beacon.java';
  proposal.files[0]!.target = target;
  sources.set(target, 'class Other {}');
  try {
    await expect(
      batch.apply(proposal, async () => {
        await host.openFiles([{ path: target }]);
      }),
    ).rejects.toThrow('目标路径已被其他文件占用');
    expect(host.documents.map((file) => file.path.value)).toEqual([...sources.keys()]);
    expect(host.dirty.value).toBe(false);
  } finally {
    sources.delete(target);
  }
});

it.each([0, 1])('groups package, call site and path after undo and redo when saving from member %i', async (index) => {
  const { host, batch } = await setup();
  const target = 'M:/sample/tools/A.java';
  const proposal = plan();
  proposal.files[0]!.target = target;
  proposal.files[0]!.edits = [{ from: 0, to: 0, text: 'package tools;\r\n' }];
  proposal.files[1]!.edits = [{ from: 0, to: 0, text: 'import tools.A;\r\n' }];
  await batch.apply(proposal, async () => {});
  const [a, b] = host.documents;
  expect(a!.path.value).toBe(target);
  b!.undo();
  expect(a!.path.value).toBe('M:/sample/A.java');
  expect(writeTextContent(b!.document.content.value)).toBe(sources.get('M:/sample/B.java'));
  a!.redo();
  await host.documents[index]!.save();
  await flushPromises();
  expect(mocks.write).toHaveBeenCalledTimes(1);
  const entries = [
    { path: 'M:/sample/A.java', target, text: 'package tools;\r\nclass A {}\r\n' },
    { path: 'M:/sample/B.java', target: null, text: 'import tools.A;\r\nclass B {A a;}\r\n' },
  ];
  expect(mocks.write.mock.calls[0]![0].files).toEqual([entries[index], entries[1 - index]]);
  expect(host.dirty.value).toBe(false);
});

it.each(['A', 'B'])('redoes the complete rename from %s after an unrelated batch and saves exactly those two files', async (name) => {
  const other = 'M:/sample/Notes.txt';
  sources.set(other, 'unchanged');
  try {
    const { host, batch } = await setup();
    const a = host.documents[0]!,
      b = host.documents[1]!,
      notes = host.documents[2]!;
    await batch.apply(plan(), async () => {});
    expect(b.undo()).toBe(true);
    await batch.apply(
      { files: [{ file: other, target: null, source: 'unchanged', edits: [{ from: 0, to: 9, text: 'changed' }] }] },
      async () => {},
    );
    const selected = name === 'A' ? a : b;
    expect(selected.redo()).toBe(true);
    await selected.save();
    expect(mocks.write).toHaveBeenCalledOnce();
    expect(mocks.write.mock.calls[0]![0].files).toHaveLength(2);
    expect(mocks.write.mock.calls[0]![0].files).toEqual(
      expect.arrayContaining([
        { path: 'M:/sample/A.java', target: 'M:/sample/Beacon.java', text: 'class Beacon {}\r\n' },
        { path: 'M:/sample/B.java', target: null, text: 'class B {Beacon a;}\r\n' },
      ]),
    );
    expect(a.path.value).toBe('M:/sample/Beacon.java');
    expect(notes.dirty.value).toBe(true);
    expect(writeTextContent(notes.document.content.value)).toBe('changed');
  } finally {
    sources.delete(other);
  }
});

it('keeps the last joint undo available per file when a different file reaches the history limit', async () => {
  const csv = 'M:/sample/data/weapons/weapon_data.csv',
    variant = 'M:/sample/data/variants/Sentry.variant';
  sources.set(csv, 'id,name\r\nold,Spark\r\n');
  sources.set(variant, '{"weapons":{"WS01":"old"}}');
  try {
    const { host, batch } = await setup();
    useSettingsStore().setEditHistoryLimit(1);
    const table = host.documents[2]!,
      loadout = host.documents[3]!;
    await batch.apply(
      {
        files: [
          { file: csv, target: null, source: sources.get(csv)!, edits: [{ from: 9, to: 12, text: 'new' }] },
          { file: variant, target: null, source: sources.get(variant)!, edits: [{ from: 20, to: 23, text: 'new' }] },
        ],
      },
      async () => {},
    );
    await batch.apply(plan(), async () => {});
    expect(loadout.undo()).toBe(true);
    expect(writeTextContent(table.document.content.value)).toBe('id,name\r\nold,Spark\r\n');
    expect(writeTextContent(loadout.document.content.value)).toBe('{"weapons":{"WS01":"old"}}');
    expect(table.dirty.value || loadout.dirty.value).toBe(false);
    expect(host.documents[0]!.path.value).toBe('M:/sample/Beacon.java');
    expect(table.redo()).toBe(true);
    await table.save();
    expect(mocks.write).toHaveBeenCalledOnce();
    expect(mocks.write.mock.calls[0]![0].files).toEqual([
      { path: csv, target: null, text: 'id,name\r\nnew,Spark\r\n' },
      { path: variant, target: null, text: '{"weapons":{"WS01":"new"}}' },
    ]);
  } finally {
    sources.delete(csv);
    sources.delete(variant);
  }
});

it('distinguishes a new local redo from an abandoned rename at the same cursor in history', async () => {
  const { host, batch } = await setup();
  const a = host.documents[0]!,
    b = host.documents[1]!;
  await batch.apply(plan(), async () => {});
  a.undo();
  a.setText('class A { int x; }\r\n');
  expect(a.undo()).toBe(true);
  expect(a.redo()).toBe(true);
  expect(writeTextContent(a.document.content.value)).toBe('class A { int x; }\r\n');
  expect(a.path.value).toBe('M:/sample/A.java');
  expect(writeTextContent(b.document.content.value)).toBe('class B {A a;}\r\n');
  expect(() => b.redo()).toThrow(/无法.*重做.*A\.java/);
  expect(writeTextContent(b.document.content.value)).toBe('class B {A a;}\r\n');
});

it('keeps both documents unchanged when the rename destination is opened before redo', async () => {
  const { host, batch } = await setup();
  const [a, b] = host.documents;
  await batch.apply(plan(), async () => {});
  expect(a!.undo()).toBe(true);
  const target = 'M:/sample/Beacon.java';
  await host.openSnapshot(target, 'class Other {}');
  expect(() => b!.redo()).toThrow('目标路径已被其他文件占用');
  expect(host.documents.map((d) => [d.path.value, writeTextContent(d.document.content.value)])).toEqual([
    ...sources.entries(),
    [target, 'class Other {}'],
  ]);
  expect(mocks.write).not.toHaveBeenCalled();
  await host.closeSnapshot(target);
  expect(b!.redo()).toBe(true);
  expect(a!.path.value).toBe(target);
  expect(writeTextContent(b!.document.content.value)).toBe('class B {Beacon a;}\r\n');
});

it('restores a path-only member together with an edited file even after saving the move', async () => {
  const { host, batch } = await setup();
  const [a, b] = host.documents;
  const move = plan();
  move.files[0]!.edits = [];
  move.files[0]!.target = 'M:/sample/other/A.java';
  move.files[1]!.edits = [{ from: 0, to: 0, text: '// Path: other/A.java\r\n' }];
  await batch.apply(move, async () => {});
  await b!.save();
  expect(a!.undo()).toBe(true);
  expect(a!.path.value).toBe('M:/sample/A.java');
  expect(writeTextContent(b!.document.content.value)).toBe('class B {A a;}\r\n');
  await a!.save();
  expect(mocks.write.mock.calls[1]![0].files).toEqual([
    { path: 'M:/sample/other/A.java', target: 'M:/sample/A.java', text: 'class A {}\r\n' },
    { path: 'M:/sample/B.java', target: null, text: 'class B {A a;}\r\n' },
  ]);
});
