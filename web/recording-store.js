// Each media chunk and its part checkpoint commit in the same transaction.
const recordingStore = (() => {
  let opening;
  function open() {
    if (!opening) opening = new Promise((resolve, reject) => {
      const req = indexedDB.open('live-recorder-checkpoints', 1);
      req.onupgradeneeded = () => {
        for (const name of ['sessions', 'events', 'parts', 'chunks']) req.result.createObjectStore(name);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { opening = null; reject(req.error); };
    });
    return opening;
  }
  async function write(names, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(names, 'readwrite', { durability: 'strict' });
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error('本机存储写入中断'));
      try { fn(name => tx.objectStore(name)); }
      catch (error) { tx.abort(); reject(error); }
    });
  }
  async function read(name, method, key) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const req = db.transaction(name).objectStore(name)[method](key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  function prefix(...keys) { return IDBKeyRange.bound(keys, [...keys, []], false, true); }
  function meta(s) {
    return { id: s.id, platform: s.platform, name: s.name, startedAt: s.startedAt, endedAt: s.endedAt,
      status: s.status, regions: structuredClone(s.regions) };
  }
  return {
    meta,
    putMeta: row => write(['sessions'], store => store('sessions').put(row, row.id)),
    event: (id, index, kind, event) => write(['events'], store => store('events').add({kind, event}, [id, index])),
    chunk: (id, part, index, blob, info) => write(['parts', 'chunks'], store => {
      store('chunks').add(blob, [id, part, index]); store('parts').put(info, [id, part]);
    }),
    ids: () => read('sessions', 'getAllKeys'),
    session: id => read('sessions', 'get', id),
    events: id => read('events', 'getAll', prefix(id)),
    parts: id => read('parts', 'getAll', prefix(id)),
    async video(id, part) {
      const chunks = await read('chunks', 'getAll', prefix(id, part));
      if (!chunks.length) throw new Error('没有可导出的已保存视频块');
      return new Blob(chunks, {type: chunks[0].type || 'video/webm'});
    },
    remove: id => write(['sessions','events','parts','chunks'], store => {
      store('sessions').delete(id);
      for (const name of ['events','parts','chunks']) store(name).delete(prefix(id));
    })
  };
})();

function queueWrite(s, operation) {
  s.writes = s.writes.then(async () => {
    if (s.storageError) return;
    try { await operation(); }
    catch (error) {
      s.storageError = error.message || '本机存储空间不足或不可用';
      notify('本机保存中断，正在结束录制并下载可用数据', true);
      if (isLive(s)) void stopRecording(s);
    }
  });
}

function saveMeta(s) {
  const row = recordingStore.meta(s);
  queueWrite(s, () => recordingStore.putMeta(row));
}
function saveEvent(s, kind, event) {
  const index = ++s.eventIndex;
  queueWrite(s, () => recordingStore.event(s.id, index, kind, event));
}

// Web Locks are released by Chrome if the recording tab or browser dies.
async function ownSession(id) {
  let acquired, release;
  const ready = new Promise(resolve => { acquired = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  navigator.locks.request('live-recorder:' + id, {ifAvailable:true}, async lock => {
    acquired(lock ? release : null);
    if (lock) await held;
  }).catch(() => acquired(null));
  return ready;
}

async function restoreRecordings() {
  for (const id of await recordingStore.ids()) {
    if (sessions.has(id)) continue;
    const release = await ownSession(id);
    if (!release) continue;
    try {
      const saved = await recordingStore.session(id);
      if (!saved || sessions.has(id)) continue;
      const [rows, parts] = await Promise.all([recordingStore.events(id), recordingStore.parts(id)]);
      const s = { ...saved, samples: [], chat: [], markers: [], metrics: {}, parts, videoParts: parts.map(p => p.name),
        ocrEnabled: false, stopping: false, savedUntil: parts.at(-1)?.until || 0 };
      let last = s.startedAt + s.savedUntil;
      for (const {kind, event} of rows) {
        s[kind].push(event);
        last = Math.max(last, Date.parse(event.timestamp));
      }
      s.review = {};
      for (const sample of s.samples) {
        Object.assign(s.review, sample.review);
        for (const [key, value] of Object.entries(sample.values)) {
          if (value == null || !String(value).trim()) continue;
          s.metrics[key] = value; delete s.review[key];
        }
      }
      if (s.status !== 'stopped') { s.status = 'interrupted'; s.endedAt = last; }
      sessions.set(id, s);
    } finally { release(); }
  }
  if (!selected() && sessions.size) selectSession([...sessions.values()].sort((a,b) => b.startedAt-a.startedAt)[0].id);
  else render();
}

// Chrome's last timeslice can end in the middle of a WebM element after a crash.
// Keep all complete blocks; leave other container layouts untouched.
async function finishInterruptedWebM(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.length < 4 || new DataView(bytes.buffer).getUint32(0) !== 0x1a45dfa3) return blob;
  function integer(pos, isSize) {
    if (pos >= bytes.length) return null;
    let mask = 128, width = 1;
    while (width <= 8 && !(bytes[pos] & mask)) { width++; mask >>= 1; }
    if (width > (isSize ? 8 : 4)) return {invalid:true};
    if (pos + width > bytes.length) return null;
    let value = isSize ? bytes[pos] & (mask - 1) : bytes[pos];
    let unknown = isSize && value === mask - 1;
    for (let i = pos + 1; i < pos + width; i++) {
      value = value * 256 + bytes[i]; unknown = unknown && bytes[i] === 255;
    }
    return {width, value, unknown};
  }
  let offset = 0, openCluster = false, hasBlock = false;
  while (offset < bytes.length) {
    const tag = integer(offset, false);
    if (!tag) break;
    if (tag.invalid) return blob;
    const size = integer(offset + tag.width, true);
    if (!size) break;
    if (size.invalid) return blob;
    const payload = offset + tag.width + size.width;
    if (size.unknown) {
      if (tag.value === 0x1f43b675) openCluster = true;
      else if (tag.value !== 0x18538067) return blob;
      offset = payload;
    } else {
      const end = payload + size.value;
      if (end > bytes.length) break;
      if (openCluster && (tag.value === 0xa3 || tag.value === 0xa0)) hasBlock = true;
      offset = end;
    }
  }
  return hasBlock && offset < bytes.length ? blob.slice(0, offset, blob.type) : blob;
}
