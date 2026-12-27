// A minimal in-memory stand-in for the browser's `indexedDB`, covering
// only what tracker/js/offline-queue.js actually calls: opening one
// database with one object store (keyPath, no indexes), and
// add/put/get/getAll/delete on it. Real pages use the browser's own
// indexedDB — this exists purely so offline_queue.test.mjs and
// offline_capture_snag.test.mjs can run under Node/jsdom, neither of
// which implements IndexedDB, without adding a new npm dependency.
//
// Call createFakeIndexedDB() once per test for full isolation; pass
// the result as `idbFactory` to every offline-queue.js call in that
// test (they all share one factory instance, same as a real page
// sharing one browser-provided indexedDB across calls).

function makeRequest() {
  return { onsuccess: null, onerror: null, result: undefined, error: null };
}

function createStore(keyPath, data) {
  return {
    add(value) {
      const request = makeRequest();
      const key = value[keyPath];
      queueMicrotask(() => {
        if (data.has(key)) {
          request.error = Object.assign(new Error(`Key already exists: ${key}`), { name: "ConstraintError" });
          request.onerror?.();
        } else {
          data.set(key, value);
          request.result = key;
          request.onsuccess?.();
        }
      });
      return request;
    },
    put(value) {
      const request = makeRequest();
      const key = value[keyPath];
      queueMicrotask(() => {
        data.set(key, value);
        request.result = key;
        request.onsuccess?.();
      });
      return request;
    },
    get(key) {
      const request = makeRequest();
      queueMicrotask(() => {
        request.result = data.get(key);
        request.onsuccess?.();
      });
      return request;
    },
    getAll() {
      const request = makeRequest();
      queueMicrotask(() => {
        request.result = Array.from(data.values());
        request.onsuccess?.();
      });
      return request;
    },
    delete(key) {
      const request = makeRequest();
      queueMicrotask(() => {
        data.delete(key);
        request.result = undefined;
        request.onsuccess?.();
      });
      return request;
    },
  };
}

export function createFakeIndexedDB() {
  const databases = new Map(); // name -> { stores: Map<storeName, { keyPath, data: Map }> }

  return {
    open(name) {
      const request = makeRequest();
      let entry = databases.get(name);
      const isNew = !entry;
      if (isNew) {
        entry = { stores: new Map() };
        databases.set(name, entry);
      }
      const db = {
        objectStoreNames: { contains: (storeName) => entry.stores.has(storeName) },
        createObjectStore(storeName, { keyPath }) {
          const storeData = new Map();
          entry.stores.set(storeName, { keyPath, data: storeData });
          return createStore(keyPath, storeData);
        },
        transaction(storeName) {
          const storeEntry = entry.stores.get(storeName);
          const store = createStore(storeEntry.keyPath, storeEntry.data);
          return { objectStore: () => store };
        },
        close() {},
      };
      queueMicrotask(() => {
        request.result = db;
        if (isNew) request.onupgradeneeded?.({ target: request });
        request.onsuccess?.();
      });
      return request;
    },
  };
}

// A factory whose .open() always rejects — for the "indexedDB
// unavailable/blocked" graceful-degradation case.
export function createBlockedIndexedDB() {
  return {
    open() {
      const request = makeRequest();
      queueMicrotask(() => {
        request.onblocked?.();
      });
      return request;
    },
  };
}
