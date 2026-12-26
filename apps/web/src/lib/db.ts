/**
 * Tiny promise wrapper over IndexedDB. Local-first: every flow, profile, run and version
 * lives on the device; sync (optional) uploads encrypted copies.
 */
import { announce } from "./tabs";

const DB_NAME = "autoflow";
const DB_VERSION = 1;
export const STORES = ["flows", "profiles", "runs", "versions", "kv"] as const;
export type StoreName = (typeof STORES)[number];

let dbp: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("flows")) db.createObjectStore("flows", { keyPath: "id" });
      if (!db.objectStoreNames.contains("profiles")) db.createObjectStore("profiles", { keyPath: "id" });
      if (!db.objectStoreNames.contains("runs")) {
        const s = db.createObjectStore("runs", { keyPath: "id" });
        s.createIndex("flowId", "flowId");
        s.createIndex("startedAt", "startedAt");
      }
      if (!db.objectStoreNames.contains("versions")) {
        const s = db.createObjectStore("versions", { keyPath: "key" });
        s.createIndex("flowId", "flowId");
      }
      if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("database is blocked by another tab"));
  });
  // The next call tries again instead of failing with the same error until the page is loaded anew.
  dbp.catch(() => (dbp = null));
  return dbp;
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(store: StoreName, mode: IDBTransactionMode): Promise<IDBObjectStore> {
  const db = await open();
  return db.transaction(store, mode).objectStore(store);
}

const writeErrors = new WeakSet<object>();
/** True for an error from a write that was not stored (main.tsx tells the user when no caller did). */
export const isWriteError = (e: unknown): boolean => !!e && typeof e === "object" && writeErrors.has(e);

/**
 * Runs one write and resolves only when its transaction has committed. A full disk
 * (QuotaExceededError) surfaces at commit time, after the request itself already succeeded, so
 * resolving on the request would report "saved" for data that was never stored.
 */
async function write(store: StoreName, op: (s: IDBObjectStore) => IDBRequest): Promise<void> {
  const d = await open();
  return new Promise((resolve, fail) => {
    const reject = (e: unknown) => {
      if (e && typeof e === "object") writeErrors.add(e);
      fail(e);
    };
    const t = d.transaction(store, "readwrite");
    t.oncomplete = () => resolve();
    t.onabort = () => reject(t.error ?? new DOMException("transaction aborted", "AbortError"));
    t.onerror = () => reject(t.error);
    try {
      op(t.objectStore(store));
    } catch (e) {
      reject(e);
    }
  });
}

export const db = {
  async all<T>(store: StoreName): Promise<T[]> {
    return wrap((await tx(store, "readonly")).getAll()) as Promise<T[]>;
  },
  async get<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> {
    return wrap((await tx(store, "readonly")).get(key)) as Promise<T | undefined>;
  },
  async put<T>(store: StoreName, value: T, key?: IDBValidKey): Promise<void> {
    await write(store, (s) => s.put(value, key));
    announce(store, key ?? ((value as { id?: string } | null)?.id));
  },
  async delete(store: StoreName, key: IDBValidKey): Promise<void> {
    await write(store, (s) => s.delete(key));
    announce(store, key);
  },
  async byIndex<T>(store: StoreName, index: string, value: IDBValidKey): Promise<T[]> {
    return wrap((await tx(store, "readonly")).index(index).getAll(value)) as Promise<T[]>;
  },
  async clear(store: StoreName): Promise<void> {
    await write(store, (s) => s.clear());
    announce(store, "");
  },
  /** The `limit` records with the highest `index` value, highest first — without reading the others. */
  async newest<T>(store: StoreName, index: string, limit: number, map: (v: T) => T = (v) => v): Promise<T[]> {
    const src = (await tx(store, "readonly")).index(index);
    return new Promise((resolve, reject) => {
      const out: T[] = [];
      const req = src.openCursor(null, "prev");
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const c = req.result;
        if (!c || out.length >= limit) return resolve(out);
        out.push(map(c.value as T));
        c.continue();
      };
    });
  },
  /** Every record whose `index` value is at most `value`, lowest first, in one read. */
  async upTo<T>(store: StoreName, index: string, value: IDBValidKey): Promise<T[]> {
    return wrap((await tx(store, "readonly")).index(index).getAll(IDBKeyRange.upperBound(value))) as Promise<T[]>;
  },
  /**
   * The same, one record at a time from the highest down and storing what `map` makes of it, for records too large to be
   * read together. The first `skip` of the whole index stay as they are (and are left out), and it ends after `limit`.
   */
  async shrink<T>(store: StoreName, index: string, value: IDBValidKey, skip: number, limit: number, map: (v: T) => T): Promise<T[]> {
    const d = await open();
    return new Promise((resolve, reject) => {
      const out: T[] = [];
      const t = d.transaction(store, "readwrite");
      const all = t.objectStore(store).index(index);
      t.oncomplete = () => resolve(out.reverse());
      t.onabort = t.onerror = () => reject(t.error);
      const above = all.count(IDBKeyRange.lowerBound(value, true));
      above.onsuccess = () => {
        let left = skip - above.result;
        const req = all.openCursor(IDBKeyRange.upperBound(value), "prev");
        req.onsuccess = () => {
          const c = req.result;
          if (!c || out.length >= limit) return;
          if (left-- > 0) return c.continue();
          const next = map(c.value as T);
          if (next !== c.value) c.update(next);
          out.push(next);
          c.continue();
        };
      };
    });
  },
  /** Deletes every record whose `index` value is below `value`, in one transaction (their contents are not read). */
  async deleteBelow(store: StoreName, index: string, value: IDBValidKey): Promise<void> {
    await write(store, (s) => {
      const req = s.index(index).openKeyCursor(IDBKeyRange.upperBound(value, true));
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        s.delete(c.primaryKey);
        c.continue();
      };
      return req;
    });
  },
  async clearAll(): Promise<void> {
    for (const s of STORES) await this.clear(s);
  },
};

export const kv = {
  get: <T>(key: string) => db.get<T>("kv", key),
  set: <T>(key: string, value: T) => db.put("kv", value, key),
  del: (key: string) => db.delete("kv", key),
};
