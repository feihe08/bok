// Node 23 lacks Web Locks. Chrome provides the real cross-context implementation.
if (!navigator.locks) {
  const queues = new Map();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request(name, options, callback) {
      const run = typeof options === 'function' ? options : callback;
      const task = (queues.get(name) ?? Promise.resolve()).then(() => run({ name }));
      queues.set(name, task.catch(() => {}));
      return task;
    },
  } });
}
