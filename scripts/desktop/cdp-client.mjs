import { within } from '../shared/test-deadline.mjs';

/** Connects to an existing WebView target without enabling network response retention.
 * @param {string} endpoint @param {number} [timeout]
 */
export async function connectDesktopCdp(endpoint, timeout = 180000) {
  const targets = await within('desktop CDP discovery', Math.min(timeout, 15000), async (signal) => {
    const response = await fetch(endpoint + '/json/list', { signal });
    if (!response.ok) throw Error('Desktop CDP discovery: HTTP ' + response.status);
    return /** @type {{url:string,webSocketDebuggerUrl:string}[]} */ (await response.json());
  });
  const target = targets.find((item) => item.url.startsWith('http://tauri.localhost'));
  if (!target) throw Error('Desktop WebView target is unavailable');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  let sequence = 0;
  /** @type {Map<number,{resolve:(value:unknown)=>void,reject:(error:Error)=>void}>} */
  const pending = new Map();
  /** @type {Map<string,Set<(params:Record<string,unknown>)=>void>>} */
  const listeners = new Map();
  /** @type {Error|undefined} */
  let failure;
  let ended = false;
  /** @param {Error} reason */
  function stop(reason) {
    failure ??= reason;
    for (const work of pending.values()) work.reject(failure);
    pending.clear();
    listeners.clear();
  }
  const closed = new Promise((done) =>
    socket.addEventListener(
      'close',
      () => {
        ended = true;
        stop(Error('Desktop CDP connection closed'));
        done(undefined);
      },
      { once: true },
    ),
  );
  socket.addEventListener('error', () => stop(Error('Desktop CDP connection failed')));
  socket.addEventListener('message', ({ data }) => {
    try {
      const message = JSON.parse(String(data));
      if (message.id) {
        const work = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) work?.reject(Error(JSON.stringify(message.error)));
        else work?.resolve(message.result);
      } else for (const listener of listeners.get(message.method) ?? []) listener(message.params);
    } catch (error) {
      stop(error instanceof Error ? error : Error(String(error)));
      socket.close();
    }
  });
  try {
    await within(
      'desktop CDP connection',
      Math.min(timeout, 15000),
      () =>
        new Promise((done, reject) => {
          socket.addEventListener('open', () => done(undefined), { once: true });
          socket.addEventListener('error', () => reject(Error('Desktop CDP connection failed')), { once: true });
          socket.addEventListener('close', () => reject(Error('Desktop CDP closed before opening')), { once: true });
        }),
    );
  } catch (error) {
    if (!ended) socket.close();
    throw error;
  }

  /** @template T @param {string} method @param {object} [params] @returns {Promise<T>} */
  async function send(method, params = {}) {
    if (failure) throw failure;
    const id = ++sequence;
    try {
      return await within(
        'CDP ' + method,
        timeout,
        () =>
          new Promise((resolve, reject) => {
            pending.set(id, { resolve: (value) => resolve(/** @type {T} */ (value)), reject });
            socket.send(JSON.stringify({ id, method, params }));
          }),
      );
    } finally {
      pending.delete(id);
    }
  }
  return {
    send,
    /** @param {string} method @param {(params:Record<string,unknown>)=>void} listener */
    on(method, listener) {
      const owned = listeners.get(method) ?? new Set();
      owned.add(listener);
      listeners.set(method, owned);
    },
    /** @template T @param {string} expression @returns {Promise<T>} */
    async evaluate(expression) {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      const reply = /** @type {{result:{value:T},exceptionDetails?:unknown}} */ (result);
      if (reply.exceptionDetails) throw Error(JSON.stringify(reply.exceptionDetails));
      return reply.result.value;
    },
    async close() {
      if (!ended) socket.close();
      await within('CDP close', Math.min(timeout, 5000), () => closed);
    },
  };
}
