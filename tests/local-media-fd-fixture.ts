export const FD_BUDGET_HELPERS = `
    function installFdBudget(budget, configPath, hooks = {}) {
      let openFds = 0;
      let trackBudget = false;
      const realCreateServer = net.createServer;
      mock.method(net, 'createServer', function(...args) {
        const server = realCreateServer.apply(this, args);
        const realListen = server.listen.bind(server);
        const realClose = server.close.bind(server);
        let listening = false;
        server.listen = function(...listenArgs) {
          if (trackBudget && openFds >= budget) {
            queueMicrotask(() => {
              server.emit('error', Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
            });
            return server;
          }
          const cb = typeof listenArgs.at(-1) === 'function' ? listenArgs.pop() : undefined;
          return realListen(...listenArgs, () => { listening = true; openFds += 1; cb?.(); });
        };
        server.close = function(cb) {
          return realClose(err => {
            if (listening) { listening = false; openFds -= 1; }
            cb?.(err);
          });
        };
        return server;
      });
      const realOpen = fs.open;
      mock.method(fs, 'open', async function(target, flags, ...rest) {
        if (hooks.beforeOpen) await hooks.beforeOpen(target, openFds, trackBudget);
        if (trackBudget && openFds >= budget) {
          throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
        }
        openFds += 1;
        try {
          const handle = await realOpen.call(this, target, flags, ...rest);
          hooks.afterOpen?.(target, handle);
          const realClose = handle.close.bind(handle);
          let closed = false;
          handle.close = async () => {
            try { return await realClose(); } finally {
              if (!closed) { closed = true; openFds -= 1; }
            }
          };
          return handle;
        } catch (error) {
          openFds -= 1;
          throw error;
        }
      });
      const realReadFileSync = fsSync.readFileSync;
      mock.method(fsSync, 'readFileSync', function(target, ...rest) {
        if (trackBudget && target === configPath && openFds >= budget) {
          throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
        }
        return realReadFileSync.call(this, target, ...rest);
      });
      syncBuiltinESMExports();
      return {
        get openFds() { return openFds; },
        get tracking() { return trackBudget; },
        setTrack(v) { trackBudget = v; },
      };
    }
`;
