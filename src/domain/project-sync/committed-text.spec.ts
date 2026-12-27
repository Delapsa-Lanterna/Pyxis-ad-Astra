import { describe, expect, it } from 'vitest';
import type { CommittedFileChange } from '@/shared/types';
import { savedTextFixture, savedWriteFixture, sessionUpdateFixture } from '@/test/fixtures/write-result';
import { committedFileText } from './committed-text';

describe('saved text results', () => {
  it('projects directory replay text using the actual after paths and contents', async () => {
    const receipt = savedWriteFixture();
    receipt.sessionUpdates = [sessionUpdateFixture('s1', 'M:/mod')];
    const directory: CommittedFileChange = {
      kind: 'directory',
      beforePath: 'M:/mod/old',
      afterPath: 'M:/mod/next',
      beforeExists: true,
      beforeBinary: false,
      beforeFiles: ['gone.txt'],
      afterExists: true,
      afterText: null,
      afterBinary: false,
      afterFiles: [
        { relPath: 'new.txt', text: 'after', binary: false },
        { relPath: 'image.png', text: null, binary: true },
      ],
    };
    receipt.changes = [directory];
    expect(committedFileText(receipt, 'M:/mod/next/gone.txt')).toBeNull();
    expect(committedFileText(receipt, 'M:/mod/next/new.txt')).toBe('after');
    expect(committedFileText(receipt, 'M:/mod/next/image.png')).toBeUndefined();
    receipt.fileTextOmitted = true;
    directory.afterFiles[0]!.text = null;
    expect(committedFileText(receipt, 'M:/mod/next/new.txt')).toBeUndefined();
    expect(committedFileText(receipt, 'M:/mod/next/gone.txt')).toBeUndefined();
  });
  it('projects recovery writes to their actual registered text-session scope', async () => {
    const receipt = savedTextFixture('M:/mod/notes.txt', 'recovered');
    receipt.sessionUpdates = [sessionUpdateFixture('s1', 'M:/mod')];
    expect(committedFileText(receipt, 'M:/mod/notes.txt')).toBe('recovered');
    receipt.changes[0]!.afterText = '';
    expect(committedFileText(receipt, 'M:/mod/notes.txt')).toBe('');
    receipt.fileTextOmitted = true;
    receipt.changes[0]!.afterText = null;
    expect(committedFileText(receipt, 'M:/mod/notes.txt')).toBeUndefined();
  });
});
