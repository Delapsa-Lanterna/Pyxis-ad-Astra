// Lifecycle and source changes are ordering barriers. A document sweep can yield
// between JVM calls, but a query must never overtake an earlier source update.
export function createJavaQueue() {
  const pending: { priority: number; run: () => Promise<void> }[] = [];
  let running: Promise<void> | undefined;
  async function drain() {
    while (pending.length) await pending.shift()!.run();
    running = undefined;
  }
  function serialize<T>(action: () => Promise<T>, priority = 0) {
    return new Promise<T>((resolve, reject) => {
      let index = pending.length;
      while (index && pending[index - 1]!.priority && pending[index - 1]!.priority < priority) index--;
      pending.splice(index, 0, {
        priority,
        async run() {
          try {
            resolve(await action());
          } catch (error) {
            reject(error);
          }
        },
      });
      running ??= Promise.resolve().then(drain);
    });
  }
  return {
    serialize,
    async yieldQueries() {
      while (pending[0]?.priority) await pending.shift()!.run();
    },
    async settle() {
      while (running) await running;
    },
  };
}
