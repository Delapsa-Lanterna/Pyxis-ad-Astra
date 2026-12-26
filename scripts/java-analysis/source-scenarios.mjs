import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Exercise plans against real unsaved working copies and compare the original disk inputs.
 * @param {import('./session.mjs').Session} session
 * @param {string} directory
 * @param {string} javaHome
 * @param {string} project
 * @param {string[]} classpath
 * @param {Record<string,string>} [inputs]
 */
export async function sourceScenarios(session, directory, javaHome, project, classpath, inputs = { 'Entry.java': 'class Entry {}' }) {
  const source = new Map();
  for (const [name, text] of Object.entries(inputs)) {
    const file = join(directory, name);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, text);
    source.set(file, text);
  }
  let revision = (await session.request('open', { project, sources: [directory], javaHome, classpath })).value.revision;
  const entry = join(directory, 'Entry.java');
  /** @param {string} text @param {string} [file] */
  async function update(text, file = entry) {
    revision = (
      await session.request('editorUpdate', {
        project,
        expectedRevision: revision,
        documents: [{ source: text, file, version: 0, edits: [] }],
      })
    ).value.revision;
    source.set(file, text);
  }
  /** @param {string} purpose @param {number} [offset] @param {Record<string,unknown>} [extra] */
  async function assist(purpose, offset = 0, extra = {}) {
    return (await session.request('assist', { project, revision, file: entry, purpose, offset, ...extra })).value;
  }
  /** @param {string} [file] @param {string} [purpose] @param {number} [offset] @param {string} [source] */
  async function inspect(file = entry, purpose = 'document', offset = 0, source) {
    return (await session.request('inspect', { project, revision, file, purpose, offset, source })).value;
  }
  /** @param {{files:{file:string,source:string,target?:string|null,edits:{from:number,to:number,text:string}[]}[],choices:unknown[],conflicts:string[]}} plan */
  async function accept(plan) {
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(plan.choices, []);
    assert.ok(plan.files.length);
    const documents = plan.files.map((file) => {
      let text = file.source;
      assert.equal(text, source.get(file.file));
      for (const edit of [...file.edits].reverse()) text = text.slice(0, edit.from) + edit.text + text.slice(edit.to);
      return { source: text, file: file.target ?? file.file, previousFile: file.target ? file.file : undefined, version: 0, edits: [] };
    });
    revision = (await session.request('editorUpdate', { project, expectedRevision: revision, documents })).value.revision;
    for (const doc of documents) {
      if (doc.previousFile) source.delete(doc.previousFile);
      source.set(doc.file, doc.source);
    }
    return String(source.get(documents.find((doc) => doc.previousFile === entry)?.file ?? entry));
  }
  async function close() {
    await session.request('close', { project });
    for (const [name, text] of Object.entries(inputs)) assert.equal(await readFile(join(directory, name), 'utf8'), text);
  }
  /** @param {string} purpose @param {string} [name] @param {string} [query] @param {number} [offset] */
  async function browse(purpose, name = '', query = '', offset = 0) {
    return (await session.request('browse', { project, revision, purpose, name, query, offset })).value;
  }
  return { entry, source, update, assist, inspect, accept, browse, close };
}
