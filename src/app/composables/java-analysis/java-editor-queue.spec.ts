import { expect, it } from 'vitest';
import { createJavaQueue } from './java-editor-queue';

it('honours source and lifecycle barriers, preserves FIFO ties and keeps running after a query fails', async () => {
  const queue = createJavaQueue();
  const calls: string[] = [];
  const schedule = (action: string, priority: number) =>
    queue.serialize(async () => {
      calls.push(action);
      if (action === 'hover') throw Error('hover failed');
    }, priority);
  const scan = queue.serialize(async () => {
    calls.push('first');
    await queue.yieldQueries();
    calls.push('last');
  });
  const hover = expect(schedule('hover', 1)).rejects.toThrow('hover failed');
  const requests = [schedule('a', 2), schedule('b', 2), schedule('update', 0), schedule('completion', 3)];
  await queue.settle();
  await Promise.all([scan, hover, ...requests]);
  expect(calls).toEqual(['first', 'a', 'b', 'hover', 'last', 'update', 'completion']);
});
