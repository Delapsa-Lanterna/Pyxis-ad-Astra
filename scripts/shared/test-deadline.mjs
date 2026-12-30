/** Bound the observation itself as well as the delay between observations.
 * @template T @param {string} label @param {number} milliseconds @param {(signal:AbortSignal)=>Promise<T>} operation
 */
export async function within(label, milliseconds, operation) {
  const controller = new AbortController();
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  /** @type {Promise<never>} */
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Error('Timed out waiting for: ' + label + ' (' + milliseconds + ' ms)');
      reject(error);
      controller.abort(error);
    }, milliseconds);
  });
  try {
    return await Promise.race([deadline, operation(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}
