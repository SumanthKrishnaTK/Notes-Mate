// Notes Library server - no external packages needed (Node.js 16+).
// Run:  node server.js     then open http://localhost:3000

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const UPLOAD_DIR = path.join(ROOT, 'uploads');
const DATA_DIR = path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'notes.json');

const MAX_FILES = 10;
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB per file
const MAX_BODY = MAX_FILES * MAX_FILE_SIZE + 1024 * 1024;

const TYPES = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain; charset=utf-8'
};
const VIEWABLE = new Set(['.pdf', '.txt']); // opened in the browser; others download

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- storage ----------
function loadNotes() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) {
    return [];
  }
}

function saveNotes(notes) {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(notes, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

// ---------- helpers ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function cleanName(name) {
  return path
    .basename(String(name || 'file'))
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .slice(0, 150);
}

function publicNote(note) {
  return {
    id: note.id,
    title: note.title,
    description: note.description,
    createdAt: note.createdAt,
    files: note.files.map((f, i) => ({
      name: f.name,
      size: f.size,
      ext: f.ext.slice(1),
      viewable: VIEWABLE.has(f.ext),
      url: '/files/' + note.id + '/' + i
    }))
  };
}

// Minimal multipart/form-data parser
function parseMultipart(buf, boundary) {
  const delim = Buffer.from('--' + boundary);
  const parts = [];
  let pos = buf.indexOf(delim);
  if (pos === -1) return parts;

  while (true) {
    pos += delim.length;
    if (buf.slice(pos, pos + 2).toString() === '--') break; // closing boundary
    pos += 2; // skip CRLF after boundary

    const headerEnd = buf.indexOf('\r\n\r\n', pos);
    if (headerEnd === -1) break;
    const headerText = buf.slice(pos, headerEnd).toString('utf8');
    const next = buf.indexOf(delim, headerEnd + 4);
    if (next === -1) break;

    const data = buf.slice(headerEnd + 4, next - 2); // drop trailing CRLF
    const nameMatch = /name="([^"]*)"/i.exec(headerText);
    const fileMatch = /filename="([^"]*)"/i.exec(headerText);

    parts.push({
      name: nameMatch ? nameMatch[1] : '',
      filename: fileMatch ? fileMatch[1] : null,
      data
    });
    pos = next;
  }
  return parts;
}

function readBody(req, res, limit, cb) {
  const chunks = [];
  let size = 0;
  let aborted = false;

  req.on('data', (chunk) => {
    if (aborted) return;
    size += chunk.length;
    if (size > limit) {
      aborted = true;
      sendJson(res, 413, { error: 'Upload is too large.' });
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (!aborted) cb(Buffer.concat(chunks));
  });
  req.on('error', () => {});
}

// ---------- routes ----------
function handleUpload(req, res) {
  const wantsJson = (req.headers.accept || '').includes('application/json');
  const fail = (status, msg) =>
    wantsJson ? sendJson(res, status, { error: msg }) : sendText(res, status, msg);

  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(req.headers['content-type'] || '');
  if (!match) return fail(400, 'Expected a multipart form upload.');
  const boundary = match[1] || match[2];

  readBody(req, res, MAX_BODY, (body) => {
    const parts = parseMultipart(body, boundary);
    const field = (n) => {
      const p = parts.find((x) => x.name === n && x.filename === null);
      return p ? p.data.toString('utf8').trim() : '';
    };

    const title = field('title');
    const description = field('description');
    const uploads = parts.filter((p) => p.name === 'notes' && p.filename);

    if (!title) return fail(400, 'Please enter a note title.');
    if (title.length > 120) return fail(400, 'Title is too long (max 120 characters).');
    if (description.length > 1000) return fail(400, 'Description is too long (max 1000 characters).');
    if (!uploads.length) return fail(400, 'Please choose at least one file.');
    if (uploads.length > MAX_FILES) return fail(400, 'You can upload at most ' + MAX_FILES + ' files.');

    for (const f of uploads) {
      const ext = path.extname(f.filename).toLowerCase();
      if (!TYPES[ext]) return fail(400, '"' + cleanName(f.filename) + '" is not a supported file type.');
      if (f.data.length === 0) return fail(400, '"' + cleanName(f.filename) + '" is empty.');
      if (f.data.length > MAX_FILE_SIZE) return fail(400, '"' + cleanName(f.filename) + '" is larger than 10 MB.');
      if (ext === '.pdf' && f.data.slice(0, 4).toString('latin1') !== '%PDF') {
        return fail(400, '"' + cleanName(f.filename) + '" does not look like a valid PDF.');
      }
    }

    const id = crypto.randomBytes(6).toString('hex');
    const dir = path.join(UPLOAD_DIR, id);
    fs.mkdirSync(dir, { recursive: true });

    const files = uploads.map((f, i) => {
      const ext = path.extname(f.filename).toLowerCase();
      fs.writeFileSync(path.join(dir, i + ext), f.data);
      return { name: cleanName(f.filename), size: f.data.length, ext };
    });

    const note = { id, title, description, createdAt: new Date().toISOString(), files };
    const notes = loadNotes();
    notes.push(note);
    saveNotes(notes);

    if (wantsJson) return sendJson(res, 201, publicNote(note));
    res.writeHead(303, { Location: '/' });
    res.end();
  });
}

function handleFile(req, res, url, id, index) {
  const note = loadNotes().find((n) => n.id === id);
  const file = note && note.files[index];
  if (!file) return sendText(res, 404, 'File not found.');

  const filePath = path.join(UPLOAD_DIR, id, index + file.ext);
  if (!fs.existsSync(filePath)) return sendText(res, 404, 'File not found.');

  const download = url.searchParams.get('download') === '1' || !VIEWABLE.has(file.ext);
  res.writeHead(200, {
    'Content-Type': TYPES[file.ext],
    'Content-Length': file.size,
    'Content-Disposition':
      (download ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(file.name),
    'X-Content-Type-Options': 'nosniff'
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (req.method === 'GET' && url.pathname === '/api/notes') {
    const notes = loadNotes().slice().reverse().map(publicNote); // newest first
    return sendJson(res, 200, notes);
  }

  if (req.method === 'POST' && url.pathname === '/upload') {
    return handleUpload(req, res);
  }

  const fileRoute = /^\/files\/([a-f0-9]{12})\/(\d{1,2})$/.exec(url.pathname);
  if (req.method === 'GET' && fileRoute) {
    return handleFile(req, res, url, fileRoute[1], Number(fileRoute[2]));
  }

  sendText(res, 404, 'Not found.');
});

server.listen(PORT, () => {
  console.log('Notes Library running at http://localhost:' + PORT);
});
