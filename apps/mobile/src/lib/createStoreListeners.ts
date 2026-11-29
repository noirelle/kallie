export interface StoreListeners<TArgs extends unknown[] = []> {
  subscribe: (listener: (...args: TArgs) => void) => () => void;
  notify: (...args: TArgs) => void;
  size: () => number;
  clear: () => void;
}

/**
 * Lightweight isolated subscriber registry for reactive stores and repositories.
 */
export function createStoreListeners<TArgs extends unknown[] = []>(): StoreListeners<TArgs> {
  const listeners = new Set<(...args: TArgs) => void>();

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    notify(...args) {
      listeners.forEach((fn) => {
        try {
          fn(...args);
        } catch {
          // Isolate subscriber errors so other listeners still run
        }
      });
    },

    size() {
      return listeners.size;
    },

    clear() {
      listeners.clear();
    },
  };
}
