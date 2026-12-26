'use strict';

// Keeps every recording on the device from its first second. While it records, each
// piece the browser hands over (about one a second) is written to IndexedDB, so a
// crash, a dead battery or a closed tab loses at most the last pieces. A recording
// stays there until it's deleted.
//
// A take: { id, startedAt, name, mimeType, width, height, voice, seconds, bytes, done }.
// `done` stays false if the recording never got to its end.
const takes = (() => {
  let opening = null;

  function open() {
    opening ||= new Promise((resolve, reject) => {
      const request = indexedDB.open('key-light', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('takes', { keyPath: 'id' });
        request.result.createObjectStore('pieces', { keyPath: ['id', 'index'] });
      };
      request.onsuccess = () => {
        const db = request.result;
        // Safari can drop the connection of a page that was in the background.
        db.onclose = () => { opening = null; };
        db.onversionchange = () => { db.close(); opening = null; };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    }).catch((err) => {
      opening = null;
      throw err;
    });
    return opening;
  }

  // Runs `work` in one transaction and resolves once it's on the disk, not just in
  // the browser's memory.
  async function transact(mode, work, retry = true) {
    const db = await open();
    let transaction;
    try {
      transaction = db.transaction(['takes', 'pieces'], mode, { durability: 'strict' });
    } catch (err) {
      if (!retry) throw err;
      opening = null; // The connection was gone: open another.
      return transact(mode, work, false);
    }
    return new Promise((resolve, reject) => {
      const request = work(transaction.objectStore('takes'), transaction.objectStore('pieces'));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onabort = () => reject(transaction.error || new Error('Storage refused the write'));
    });
  }

  const everyPiece = (id) => IDBKeyRange.bound([id, 0], [id, Infinity]);

  // Other tabs can tell a take that's still recording from one that was cut short.
  const lockName = (id) => `key-light-take-${id}`;

  // Starts a take. Returns write(blob, seconds) and finish(seconds), which save in the
  // order they're called and report the first failure to `onError`. After one, the
  // pieces already saved stay.
  function record(take, onError) {
    let index = 0;
    let bytes = 0;
    let failed = false;
    let release = () => {};
    navigator.locks?.request(lockName(take.id), () => new Promise((resolve) => { release = resolve; })).catch(() => {});

    let queue = Promise.resolve();
    const enqueue = (work) => {
      queue = queue.then(() => (failed ? null : work())).catch((err) => {
        failed = true;
        console.error(err);
        onError(err);
      });
      return queue;
    };

    enqueue(() => transact('readwrite', (all) => all.put({ ...take, seconds: 0, bytes: 0, done: false })));
    return {
      // Buffers, because Safari has lost blobs kept in IndexedDB.
      write: (blob, seconds) => enqueue(async () => {
        const data = await blob.arrayBuffer();
        bytes += data.byteLength;
        await transact('readwrite', (all, pieces) => {
          pieces.put({ id: take.id, index: index++, data });
          all.put({ ...take, seconds, bytes, done: false });
        });
      }),
      finish: (seconds) => enqueue(() => transact('readwrite', (all) => {
        all.put({ ...take, seconds, bytes, done: true });
      })).finally(() => release()).then(() => !failed),
    };
  }

  // Newest first, without the ones another tab is recording right now.
  async function list() {
    const all = await transact('readonly', (store) => store.getAll());
    const { held = [] } = await navigator.locks?.query().catch(() => ({})) || {};
    const busy = new Set(held.map((lock) => lock.name));
    return all.filter((take) => !busy.has(lockName(take.id)) && take.bytes > 0).sort((a, b) => b.id - a.id);
  }

  // The recording as a file. Pieces are read a few at a time, so a long one doesn't
  // need its size twice in memory.
  async function file(take) {
    const parts = [];
    for (let from = 0; ; from += 8) {
      const range = IDBKeyRange.bound([take.id, from], [take.id, from + 7]);
      const pieces = await transact('readonly', (_, store) => store.getAll(range));
      if (!pieces.length) break;
      parts.push(new Blob(pieces.map((piece) => piece.data)));
    }
    return new File(parts, take.name, { type: take.mimeType.split(';')[0] });
  }

  const update = (take) => transact('readwrite', (all) => { all.put(take); });

  const remove = (id) => transact('readwrite', (all, pieces) => {
    all.delete(id);
    pieces.delete(everyPiece(id));
  });

  // Bytes the browser will still let us write, or null when it won't say.
  async function space() {
    try {
      const { quota, usage } = await navigator.storage.estimate();
      return quota - usage;
    } catch {
      return null;
    }
  }

  // Asks the browser not to clear the recordings when the device runs low on space.
  const persist = () => navigator.storage?.persist?.().catch(() => false);

  return { record, list, file, update, remove, space, persist };
})();
