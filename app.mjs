import { scan, imported, send, archive, undo } from './files.mjs';
import { locales, message } from './words.mjs?v=0.1.1';

const $ = id => document.getElementById(id);
const supported = typeof window.showDirectoryPicker === 'function';
let language = 'ko';
try {
  const saved = localStorage.getItem('inbox-sort-language');
  if (locales.includes(saved)) language = saved;
} catch { /* private mode */ }

let source = null;
let importedFolder = '';
let connected = false;
let items = [];
let visible = [];
let selected = new Set();
let favorites = [];
let history = [];
let busy = false;
let status = ['ready'];
let errors = [];
const t = (key, ...args) => message(language, key, ...args);

function controls() {
  const count = selected.size;
  $('count').textContent = t('count', visible.length, count);
  $('select-all').checked = count > 0 && count === visible.length;
  $('select-all').indeterminate = count > 0 && count < visible.length;
  $('select-all').disabled = busy || !visible.length;
  $('open-folder').disabled = !supported || busy;
  $('open-downloads').disabled = busy;
  $('open-files').disabled = busy;
  $('refresh').disabled = !source || busy;
  $('kind').disabled = $('search').disabled = busy;
  $('newest').disabled = !items.length || busy;
  $('trash').disabled = !source || !count || busy;
  $('add-favorite').disabled = !supported || favorites.length === 9 || busy;
  $('other-target').disabled = !supported || !count || busy;
  $('undo').disabled = !history.length || busy;
  $('details').hidden = !errors.length || busy;
  $('status').textContent = t(...status);
  for (const button of $('favorites').querySelectorAll('.favorite-send')) button.disabled = !count || busy;
  for (const button of $('favorites').querySelectorAll('.favorite-remove')) button.disabled = busy;
  for (const box of $('rows').querySelectorAll('input')) box.disabled = busy;
}

function textNode(tag, value, className) {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
}

function renderFavorites() {
  $('favorites').replaceChildren();
  if (!favorites.length) $('favorites').append(textNode('p', t('favoriteNone')));
  favorites.forEach((folder, index) => {
    const row = document.createElement('div');
    row.className = 'favorite';
    const target = textNode('button', '', 'favorite-send');
    target.append(textNode('kbd', index + 1), textNode('strong', folder.name));
    target.onclick = () => moveTo(folder);
    const remove = textNode('button', '×', 'quiet favorite-remove');
    remove.setAttribute('aria-label', t('removeFavorite', folder.name));
    remove.onclick = () => {
      favorites = favorites.filter(item => item !== folder);
      renderFavorites();
      controls();
      $('add-favorite').focus();
    };
    row.append(target, remove);
    $('favorites').append(row);
  });
}

function renderRows() {
  const query = $('search').value.trim().toLocaleLowerCase(language);
  const kind = $('kind').value;
  visible = items.filter(row => (kind === 'all' || row.type === kind) && row.name.toLocaleLowerCase(language).includes(query));
  selected = new Set(visible.filter(row => selected.has(row)));
  const date = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' });
  const fragment = document.createDocumentFragment();
  for (const row of visible) {
    const tr = document.createElement('tr');
    tr.classList.toggle('selected', selected.has(row));
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selected.has(row);
    checkbox.setAttribute('aria-label', row.name);
    checkbox.onchange = () => {
      if (checkbox.checked) selected.add(row);
      else selected.delete(row);
      tr.classList.toggle('selected', checkbox.checked);
      controls();
    };
    const boxCell = document.createElement('td');
    boxCell.append(checkbox);
    const nameCell = document.createElement('td');
    const extension = /\.([a-z0-9]{1,5})$/i.exec(row.name)?.[1] ?? 'FILE';
    nameCell.append(textNode('span', extension.toUpperCase(), 'badge ' + row.type), document.createTextNode(row.name));
    nameCell.title = row.name;
    nameCell.onclick = () => { if (!busy) checkbox.click(); };
    const time = textNode('td', date.format(row.lastModified), 'time');
    time.title = time.textContent;
    const amount = row.size < 1024 ? row.size + ' B' :
      row.size < 1024 ** 2 ? (row.size / 1024).toFixed(1) + ' KB' :
      row.size < 1024 ** 3 ? (row.size / 1024 ** 2).toFixed(1) + ' MB' : (row.size / 1024 ** 3).toFixed(1) + ' GB';
    tr.append(boxCell, nameCell, time, textNode('td', amount, 'size'));
    fragment.append(tr);
  }
  $('rows').replaceChildren(fragment);
  $('empty').hidden = !!visible.length;
  $('empty-title').textContent = t(connected ? 'nothing' : 'emptyTitle');
  $('empty-detail').textContent = connected ? (items.length ? t('filtered') : '') : t('emptyDetail');
  controls();
}

function render() {
  $('source-name').textContent = source?.name ?? (importedFolder ? t('folderReadOnly', importedFolder) : t(connected ? 'imported' : 'sourceNone'));
  $('mode').textContent = t(connected && !source ? 'copyMode' : 'moveMode');
  renderFavorites();
  renderRows();
}

function translate() {
  document.documentElement.lang = language;
  document.title = t('title') + ' | Roky Studio';
  document.querySelectorAll('[data-t]').forEach(node => node.textContent = t(node.dataset.t));
  document.querySelectorAll('[data-placeholder]').forEach(node => node.placeholder = t(node.dataset.placeholder));
  document.querySelectorAll('[data-label]').forEach(node => node.setAttribute('aria-label', t(node.dataset.label)));
  $('compatibility').hidden = supported;
  render();
}

async function action(operation) {
  if (busy) return;
  busy = true;
  status = ['busy'];
  errors = [];
  controls();
  try { await operation(); }
  catch { status = ['operationError']; }
  finally { busy = false; render(); }
}

async function choose(id, startIn) {
  if (!supported) return null;
  try { return await window.showDirectoryPicker({ id, mode: 'readwrite', ...(startIn && { startIn }) }); }
  catch (error) {
    if (id === 'inbox-source' || error.name !== 'AbortError') status = ['pickerError'];
    return null;
  }
}

function pickNewest() {
  $('search').value = '';
  $('kind').value = 'all';
  selected = items.length ? new Set([items[0]]) : new Set();
  renderRows();
}

async function reload() {
  if (!source) return;
  const before = new Map([...selected].map(row => [row.name, row]));
  items = await scan(source);
  selected = new Set(items.filter(row => row.size === before.get(row.name)?.size &&
    row.lastModified === before.get(row.name)?.lastModified));
}

$('open-folder').onclick = () => action(async () => {
  const folder = await choose('inbox-source', source ?? 'downloads');
  if (!folder) return;
  const files = await scan(folder);
  source = folder;
  importedFolder = '';
  connected = true;
  items = files;
  pickNewest();
  status = ['ready'];
});

function loadImports(files, folder = '') {
  source = null;
  importedFolder = folder;
  connected = true;
  items = imported(files);
  pickNewest();
  errors = [];
  status = ['ready'];
  render();
}

$('open-downloads').onclick = () => $('input-downloads').click();
$('input-downloads').onchange = event => {
  if (busy) return;
  const files = Array.from(event.target.files);
  const folder = files[0]?.webkitRelativePath.split('/')[0] ?? '';
  event.target.value = '';
  if (!folder) return;
  const directFiles = files.filter(file => file.webkitRelativePath === folder + '/' + file.name);
  loadImports(directFiles, folder);
};
$('open-files').onclick = () => $('input-files').click();
$('input-files').onchange = event => {
  if (!event.target.files.length || busy) return;
  loadImports(event.target.files);
  event.target.value = '';
};

$('add-favorite').onclick = () => action(async () => {
  const folder = await choose('inbox-favorite');
  if (!folder) return;
  if (source && await source.isSameEntry(folder)) { status = ['sameFolder']; return; }
  for (const saved of favorites) {
    if (await saved.isSameEntry(folder)) { status = ['duplicate']; return; }
  }
  favorites.push(folder);
  status = ['ready'];
});

async function sendSelection(folder) {
  const result = await send([...selected], source, folder);
  if (result.records.length) history = result.records;
  if (!source && result.count) selected.clear();
  status = [source ? 'moved' : 'copied', result.count, result.errors.length];
  errors = result.errors;
  await reload();
}

const moveTo = folder => action(() => sendSelection(folder));
$('other-target').onclick = () => action(async () => {
  const folder = await choose('inbox-target');
  if (folder) await sendSelection(folder);
});

$('refresh').onclick = () => action(async () => { await reload(); status = ['ready']; });
$('newest').onclick = pickNewest;
$('search').oninput = renderRows;
$('kind').onchange = renderRows;
$('select-all').onchange = event => {
  selected = event.target.checked ? new Set(visible) : new Set();
  renderRows();
};

const dialog = $('dialog');
function showDialog(title, text, { details = '', ask = false, support = false } = {}) {
  if (dialog.open) return;
  $('dialog-title').textContent = title;
  $('dialog-text').textContent = text;
  $('dialog-details').hidden = !details;
  $('dialog-details').textContent = details;
  $('dialog-close').textContent = t(ask ? 'cancel' : 'close');
  $('dialog-confirm').hidden = !ask;
  $('support-buttons').hidden = !support;
  $('copy-status').textContent = '';
  dialog.returnValue = 'cancel';
  dialog.showModal();
}
$('trash').onclick = () => {
  const folder = source;
  const rows = [...selected];
  if (!folder || !rows.length) return;
  showDialog(t('trash'), t('trashConfirm', rows.length), { ask: true });
  dialog.addEventListener('close', () => {
    if (dialog.returnValue !== 'confirm') return;
    action(async () => {
      const result = await archive(rows, folder);
      if (result.records.length) history = result.records;
      status = ['archived', result.count, result.errors.length];
      errors = result.errors;
      await reload();
    });
  }, { once: true });
};
$('undo').onclick = () => action(async () => {
  const result = await undo(history);
  history = result.records;
  status = ['restored', result.count, result.errors.length];
  errors = result.errors;
  await reload();
});

$('details').onclick = () => showDialog(t('details'), t(...status), {
  details: errors.map(([name, reason]) => name + ' — ' + t(reason)).join('\n'),
});
$('updates').onclick = () => showDialog(t('updates'), t('release'));
$('support').onclick = () => showDialog(t('support'), t('supportText'), { support: true });
$('copy-bank').onclick = async () => {
  try { await navigator.clipboard.writeText('3333071025774'); $('copy-status').textContent = t('copiedBank'); }
  catch { $('copy-status').textContent = t('copyBankFailed') + ' 3333071025774'; }
};
$('language').value = language;
$('language').onchange = event => {
  language = event.target.value;
  try { localStorage.setItem('inbox-sort-language', language); } catch { /* private mode */ }
  translate();
};
document.addEventListener('keydown', event => {
  if (busy || dialog.open || event.repeat || event.target.matches('input:not([type=checkbox]), select')) return;
  if (event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'z' && history.length) {
    event.preventDefault();
    $('undo').click();
  }
  if (!event.ctrlKey && !event.altKey && !event.metaKey && /^[1-9]$/.test(event.key)) {
    const folder = favorites[Number(event.key) - 1];
    if (folder && selected.size) { event.preventDefault(); moveTo(folder); }
  }
});
translate();
