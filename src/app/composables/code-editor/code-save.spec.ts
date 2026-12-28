import { vi, expect, it } from 'vitest';
import { requestWindowSave } from '@/services/window.service';
import { settleSavedContent } from '@/orchestrators/project-sync.orchestrator';
import { pendingCodePaths, prepareCodeSave } from './code-save';

vi.mock('@/services/window.service', () => ({ requestWindowSave: vi.fn() }));
vi.mock('@/orchestrators/project-sync.orchestrator', () => ({ settleSavedContent: vi.fn() }));

const target = { sessionId: 'a', modRoot: 'M:/a' };
const paths = ['M:/a/file'];
const request = vi.mocked(requestWindowSave);

it('keeps file ownership checks separate from saving', async () => {
  request.mockResolvedValueOnce({ kind: 'paths', paths });
  expect(await pendingCodePaths(target)).toEqual(paths);
  expect(request).toHaveBeenCalledWith('main', { target, action: { kind: 'pendingPaths' } });
  request.mockResolvedValueOnce({ kind: 'participants', participants: [] });
  await expect(pendingCodePaths(target)).rejects.toThrow('主窗口未返回待保存的文件列表');
});

it('requires a successful preparation followed by a local content handoff', async () => {
  const preparation = { purpose: 'navigate' as const, paths };
  const run = () => prepareCodeSave(target, preparation);
  const item = { label: 'file', paths, diagnostic: null };
  request.mockResolvedValueOnce({ kind: 'results', items: [{ ...item, status: 'cancelled' }] });
  expect(await run()).toBe(false);
  expect(request).toHaveBeenLastCalledWith('main', { target, action: { kind: 'prepare', preparation } });
  request.mockResolvedValueOnce({ kind: 'results', items: [{ ...item, status: 'failed' }] });
  await expect(run()).rejects.toThrow('未能保存当前修改');
  request.mockResolvedValueOnce({ kind: 'paths', paths });
  await expect(run()).rejects.toThrow('主窗口未返回保存结果');
  expect(settleSavedContent).not.toHaveBeenCalled();
  request.mockResolvedValueOnce({ kind: 'results', items: [{ ...item, status: 'saved' }] });
  expect(await run()).toBe(true);
  expect(settleSavedContent).toHaveBeenCalledExactlyOnceWith('M:/a');
  vi.mocked(settleSavedContent).mockRejectedValueOnce(new Error('handoff failed'));
  request.mockResolvedValueOnce({ kind: 'results', items: [] });
  await expect(run()).rejects.toThrow('handoff failed');
});
