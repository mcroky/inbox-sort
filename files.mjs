const PARTIAL = /\.(?:crdownload|part|partial|download|tmp)$/i;
const TYPES = {
  pdf: /\.pdf$/i,
  image: /\.(?:png|jpe?g|gif|webp|bmp|svg|tiff?|heic|heif|avif|ico)$/i,
  archive: /\.(?:zip|7z|rar|tar|gz|bz2|xz|tgz)$/i,
  document: /\.(?:txt|md|csv|rtf|docx?|xlsx?|pptx?|hwp[x]?|od[tsp])$/i,
};

export const TRASH = 'InboxSort Trash';
const CHUNK = 1024 * 1024;
const missing = error => error?.name === 'NotFoundError';
const matchingStamp = (a, b) => a.size === b.size && a.lastModified === b.lastModified;

function entry(file, handle = null) {
  return { name: file.name, size: file.size, lastModified: file.lastModified,
    type: Object.keys(TYPES).find(type => TYPES[type].test(file.name)) ?? 'other',
    handle, file: handle ? null : file };
}

const latestFirst = (a, b) => b.lastModified - a.lastModified || a.name.localeCompare(b.name);
export const imported = files => Array.from(files)
  .filter(file => !PARTIAL.test(file.name)).map(file => entry(file)).sort(latestFirst);

export async function scan(folder) {
  const rows = [];
  for await (const handle of folder.values()) {
    if (handle.kind !== 'file' || PARTIAL.test(handle.name)) continue;
    try { rows.push(entry(await handle.getFile(), handle)); }
    catch (error) { if (!missing(error) && error.name !== 'NotReadableError') throw error; }
  }
  return rows.sort(latestFirst);
}

async function equalBytes(a, b) {
  if (a.size !== b.size) return false;
  for (let offset = 0; offset < a.size; offset += CHUNK) {
    const [left, right] = await Promise.all([
      a.slice(offset, offset + CHUNK).arrayBuffer(), b.slice(offset, offset + CHUNK).arrayBuffer(),
    ]);
    const bytes = new Uint8Array(right);
    if (new Uint8Array(left).some((value, index) => value !== bytes[index])) return false;
  }
  return true;
}

async function occupied(folder, name) {
  try { await folder.getFileHandle(name); return true; }
  catch (error) {
    if (error.name === 'TypeMismatchError') return true;
    if (!missing(error)) throw error;
  }
  return false;
}

async function copyFile(row, source, destination) {
  let output;
  let verified = false;
  try {
    if (await occupied(destination, row.name)) return { problem: 'collision' };
    const original = row.handle ? await row.handle.getFile() : row.file;
    if (!matchingStamp(original, row)) return { problem: 'changed' };
    output = await destination.getFileHandle(row.name, { create: true });
    if ((await output.getFile()).size) return { problem: 'collision' };
    const writable = await output.createWritable({ mode: 'exclusive' });
    try {
      await writable.write(original);
      await writable.close();
    } catch (error) {
      try { await writable.abort(); } catch { /* already closed */ }
      throw error;
    }
    const written = await output.getFile();
    if (!await equalBytes(original, written)) return { problem: 'unverified' };
    verified = true;
    if (!source) return { copied: true };
    const current = await source.getFileHandle(row.name);
    if (!await current.isSameEntry(row.handle) || !matchingStamp(await current.getFile(), row)) {
      return { problem: 'originalKept' };
    }
    if (!matchingStamp(await output.getFile(), written)) return { problem: 'unverified' };
    await source.removeEntry(row.name);
    return { record: { source, destination, row: entry(written, output) } };
  } catch (error) {
    return { problem: verified ? 'originalKept' : output ? 'unverified' : missing(error) ? 'missing' : 'fileError' };
  }
}

async function withLock(task) {
  return navigator.locks?.request ? navigator.locks.request('inbox-sort-file-operations', task) : task();
}

export async function send(rows, source, destination) {
  return withLock(async () => {
    if (source && await source.isSameEntry(destination)) return { count: 0, records: [], errors: rows.map(row => [row.name, 'sameFolder']) };
    return run(rows, row => copyFile(row, source, destination));
  });
}

export async function archive(rows, source) {
  return withLock(async () => {
    const root = await source.getDirectoryHandle(TRASH, { create: true });
    const batch = await root.getDirectoryHandle(crypto.randomUUID(), { create: true });
    return run(rows, row => copyFile(row, source, batch));
  });
}

export async function undo(records) {
  return withLock(async () => {
    const remaining = [];
    const byRow = new Map(records.map(record => [record.row, record]));
    const result = await run([...byRow.keys()], async row => {
      const record = byRow.get(row);
      const result = await copyFile(row, record.destination, record.source);
      if (!result.record) remaining.push(record);
      return result;
    });
    return { ...result, records: remaining };
  });
}

async function run(rows, transfer) {
  const records = [];
  const errors = [];
  let count = 0;
  for (const row of rows) {
    const result = await transfer(row);
    if (result.problem) errors.push([row.name, result.problem]);
    else count++;
    if (result.record) records.push(result.record);
  }
  return { count, records, errors };
}
