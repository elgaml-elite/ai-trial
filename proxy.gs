/**
 * «الجمل» — AI proxy for the platform
 *
 * Purpose: the chat page calls this web app; the Gemini key never leaves
 * Script Properties, so it is never in the public static site.
 *
 * DEPLOY (needs Esmail's own «السماح» click on the OAuth consent):
 *  1. script.google.com (signed in as esmailelgaml2) → New project → paste this file.
 *  2. Project Settings → Script properties, add:
 *       GEMINI_KEY            = his API key from AI Studio
 *       APP_TOKEN             = a long random string the page sends with each call
 *       DAILY_PLATFORM_CAP    = 600      (requests for the whole platform per day)
 *       DAILY_STUDENT_CAP     = 2        (requests per student per day)
 *       INDEX_FILE_ID         = Drive id of the knowledge-base JSON (see buildIndex_)
 *       BOOKS_FOLDER_ID       = Drive id of the folder that holds the book PDFs
 *       INDEX_MAX_BOOKS       = 0        (0 = كل الكتب؛ حط 1 لتجربة سريعة)
 *       CANCELLED_RANGES      = []       (optional: [{subject,from,to}] للمحاضرات الملغية)
 *  3. Deploy → New deployment → Web app → Execute as: me → Who has access: anyone.
 *     Copy the /exec URL into the page as ENDPOINT.
 *  4. Run buildIndex_ once after adding books (it writes INDEX_FILE_ID's JSON).
 *     Apps Script hides names ending in _ from the run menu, so add a temporary
 *     wrapper: function runBuildIndex() { buildIndex_(); } — run it, then delete it.
 *
 * Knowledge base shape (built once, NOT per request):
 *   { "books": [ { "subject":"المدني", "book":"القانون المدني", "lecture":"م10",
 *                  "chunks":[ {"p":45,"t":"..."}, ... ] } ] }
 * Cancelled material is dropped here, at build time, so the model never sees it.
 */

// Model names are tried in order: if the first is retired or unavailable, the next runs.
var GEMINI_MODELS = ['gemini-2.0-flash-lite', 'gemini-1.5-flash', 'gemini-flash-latest'];
var CACHE_SECONDS = 6 * 60 * 60;

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var props = PropertiesService.getScriptProperties();

    // بناء الفهرس من بره: السيرفر بيستقبل الـ JSON الجاهز ويكتبه في درايف.
    if (body.action === 'putIndex' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      var blob = Utilities.newBlob(String(body.json || ''), 'application/json', 'index.json');
      var existing = props.getProperty('INDEX_FILE_ID');
      var fileId;
      if (existing) { DriveApp.getFileById(existing).setContent(blob.getDataAsString()); fileId = existing; }
      else { fileId = DriveApp.createFile(blob).getId(); props.setProperty('INDEX_FILE_ID', fileId); }
      props.deleteProperty('INDEX_START');
      return json_({ ok: true, indexFileId: fileId, bytes: blob.getDataAsString().length });
    }

    var studentId = platformStudent_(body, props);
    if (!studentId) return json_({ ok: false, error: 'bad_token' });
    var q = String(body.q || '').trim();
    if (!q) return json_({ ok: false, error: 'empty_question' });

    // 1) cache: identical question anywhere on the platform is answered once
    var cache = CacheService.getScriptCache();
    var ck = 'a:' + hash_(q.toLowerCase());
    var hit = cache.get(ck);
    if (hit) return json_({ ok: true, answer: hit, cached: true });

    // 2) quota, atomically: two caps, per student and platform-wide
    var quota = reserveQuota_(studentId);
    if (!quota.allowed) {
      return json_({ ok: false, error: 'quota', fallback: 'search_and_ready_summaries' });
    }

    // 3) retrieval from the prepared index (server-side, so cancelled text is absent)
    var chunks = retrieve_(q, 6);
    if (!chunks.length) {
      return json_({ ok: true, answer: 'مش لاقي الموضوع ده في كتب ومحاضرات المنصة.', grounded: false });
    }

    // 4) one model call, grounded strictly
    var gen = askGemini_(q, chunks);
    var answer = gen.text;
    if (answer) cache.put(ck, answer, CACHE_SECONDS);
    return json_({ ok: true, answer: answer, geminiError: answer ? undefined : gen.error, sources: chunks.map(function (c) {
      return { subject: c.subject, book: c.book, kind: c.kind, heading: c.heading, page: c.p };
    }) });
  } catch (err) {
    return json_({ ok: false, error: 'server', detail: String(err).slice(0, 200) });
  }
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  var props = PropertiesService.getScriptProperties();
  if (p.token && p.token === props.getProperty('APP_TOKEN')) {
    // أدوات بناء الفهرس: قائمة الكتب، وتنزيل بايتات PDF واحدة واحدة.
    if (p.action === 'list') {
      var out = listBooks_(props).map(function (b) { return { id: b.file.getId(), name: b.name, folder: b.folder, bytes: b.file.getSize() }; });
      return json_({ ok: true, books: out });
    }
    if (p.action === 'find') {
      // مجلدات بالاسم (بحث في درايف كله) — لبناء فهرس الملخصات والملازم.
      var found = [];
      var it = DriveApp.getFoldersByName(String(p.name || ''));
      while (it.hasNext()) {
        var fd = it.next();
        found.push({ id: fd.getId(), name: fd.getName(), path: (fd.getParents().hasNext() ? fd.getParents().next().getName() : '') });
      }
      return json_({ ok: true, folders: found });
    }
    if (p.action === 'ls' && p.id) {
      var fo = DriveApp.getFolderById(p.id);
      var out = [];
      var fl = fo.getFiles();
      while (fl.hasNext()) {
        var fi = fl.next();
        out.push({ id: fi.getId(), name: fi.getName(), mime: String(fi.getMimeType()), bytes: fi.getSize() });
      }
      var subs = [];
      var sf = fo.getFolders();
      while (sf.hasNext()) { var s = sf.next(); subs.push({ id: s.getId(), name: s.getName() }); }
      return json_({ ok: true, name: fo.getName(), files: out, folders: subs });
    }
    if (p.action === 'file' && p.id) {
      var f = DriveApp.getFileById(p.id);
      return json_({ ok: true, name: f.getName(), b64: Utilities.base64Encode(f.getBlob().getBytes()) });
    }
  }
  return json_({ ok: true, service: 'elgaml-ai-proxy', version: 2 });
}

/**
 * توكن المنصة: sid.exp.sig
 *   sig = base64(HMAC-SHA256(sid + '|' + exp, PLATFORM_SECRET)) بحروف آمنة في الرابط.
 * المنصة (بعد ما نوصّلها) بتوقّع توكن قصير العمر لكل طالب متحقق منه، والسيرفر هنا بيتحقق منه
 * بدل التوكن الثابت. لو STRICT_PLATFORM_TOKEN=1 مفيش توكن ثابت خالص.
 */
function platformStudent_(body, props) {
  var strict = props.getProperty('STRICT_PLATFORM_TOKEN') === '1';
  if (body.token && body.token === props.getProperty('APP_TOKEN') && !strict) {
    return String(body.studentId || '').slice(0, 40) || 'anon';
  }
  var secret = props.getProperty('PLATFORM_SECRET');
  var tok = String(body.platformToken || '');
  if (!secret || !tok) return null;
  var parts = tok.split('.');
  if (parts.length !== 3) return null;
  var sid = parts[0], exp = Number(parts[1]);
  if (!sid || !exp || exp * 1000 < Date.now()) return null;
  var sig = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(sid + '|' + exp, secret)).replace(/=+$/, '');
  if (sig !== parts[2]) return null;
  return sid.slice(0, 40);
}

/** Reserve one request. LockService makes the counters race-free under bursts. */
function reserveQuota_(studentId) {
  var props = PropertiesService.getScriptProperties();
  var day = Utilities.formatDate(new Date(), 'Africa/Cairo', 'yyyy-MM-dd');
  var lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    var all = JSON.parse(props.getProperty('USAGE_' + day) || '{"platform":0,"students":{}}');
    var cap = Number(props.getProperty('DAILY_PLATFORM_CAP') || 600);
    var per = Number(props.getProperty('DAILY_STUDENT_CAP') || 2);
    var used = Number(all.students[studentId] || 0);
    // سقف عدد الجلسات في اليوم: التوكن في الصفحة عمليًا عام، فحد يقدر يلفّ على studentId جديدة.
    var maxSessions = Number(props.getProperty('MAX_SESSIONS_PER_DAY') || 120);
    var isNew = !all.students[studentId];
    if (all.platform >= cap || used >= per) return { allowed: false };
    if (isNew && Object.keys(all.students).length >= maxSessions) return { allowed: false };
    all.platform++;
    all.students[studentId] = used + 1;
    props.setProperty('USAGE_' + day, JSON.stringify(all));
    return { allowed: true, left: per - used - 1 };
  } finally {
    lock.releaseLock();
  }
}

/** Small keyword scorer over the prepared index (headings + page passages). */
function retrieve_(q, k) {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('INDEX_FILE_ID');
  if (!id) return [];
  var index = JSON.parse(DriveApp.getFileById(id).getBlob().getDataAsString());
  var terms = normalise_(q).split(/\s+/).filter(function (t) { return t.length > 2; });
  var scored = [];
  (index.books || []).forEach(function (b) {
    (b.sections || []).forEach(function (sec) {
      (sec.passages || []).forEach(function (ps) {
        var hay = normalise_(sec.heading + ' ' + ps.t);
        var score = 0;
        terms.forEach(function (t) { if (hay.indexOf(t) > -1) score++; });
        if (score) {
          // الملخصات والملازم النصية أولى من OCR الكتب: وزن أعلى لنفس عدد الكلمات المطابقة.
          var w = b.kind === 'summary' ? 1.8 : (b.kind === 'lecture' ? 1.3 : 1);
          scored.push({
            score: score * w, subject: b.subject, book: b.book, kind: b.kind || 'book',
            heading: sec.heading, p: ps.p, t: ps.t
          });
        }
      });
    });
  });
  scored.sort(function (a, b) { return b.score - a.score; });
  return scored.slice(0, k);
}

function normalise_(t) {
  return String(t || '')
    .replace(/[\u064B-\u0652\u0670]/g, '')
    .replace(/[\u0623\u0625\u0622]/g, '\u0627')
    .replace(/\u0649/g, '\u064A')
    .replace(/\u0629/g, '\u0647')
    .replace(/[^\u0621-\u064Aa-zA-Z0-9\s]/g, ' ')
    .toLowerCase();
}

function askGemini_(q, chunks) {
  var lastErr = '', hfErr = '';
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_KEY');
  if (!key) return { text: null, error: 'no_key' };
  var context = chunks.map(function (c) {
    return '[' + c.subject + ' — ' + c.book + ' — ' + (c.heading || '') + ' — ص ' + c.p + ']\n' + c.t;
  }).join('\n\n');
  var prompt =
    'إنت «الجمل»، مساعد طلبة كلية الحقوق. جاوب بالمصري وبس من النص اللي تحت. ' +
    'لو الإجابة مش في النص قول بالحرف: «مش لاقي ده في كتب ومحاضرات المنصة» وما تخترعش حاجة. ' +
    'لو الطالب طلب إجابة امتحان، رتّبها: عناصر الإجابة، وبعدين شرح كل عنصر، وبعدين تلخيص.\n\n' +
    'النص:\n' + context + '\n\nسؤال الطالب: ' + q;

  // Hugging Face (OpenAI-compatible router): المزوّد الأساسي لو HF_TOKEN متسجّل.
  var hfToken = PropertiesService.getScriptProperties().getProperty('HF_TOKEN');
  if (hfToken) {
    var hfModel = PropertiesService.getScriptProperties().getProperty('HF_MODEL') || 'Qwen/Qwen2.5-7B-Instruct';
    var hf = UrlFetchApp.fetch('https://router.huggingface.co/v1/chat/completions', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + hfToken },
      muteHttpExceptions: true,
      payload: JSON.stringify({
        model: hfModel,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
        max_tokens: 1200
      })
    });
    if (hf.getResponseCode() === 200) {
      var hj = JSON.parse(hf.getContentText());
      var ht = (((hj.choices || [])[0] || {}).message || {}).content || '';
      if (String(ht).trim()) return { text: String(ht).trim(), error: '', provider: 'hf' };
      hfErr = 'hf empty';
    } else {
      hfErr = 'hf HTTP ' + hf.getResponseCode() + ' ' + hf.getContentText().slice(0, 200);
    }
  }

  var preferred = PropertiesService.getScriptProperties().getProperty('GEMINI_MODEL');
  var models = preferred ? [preferred].concat(GEMINI_MODELS) : GEMINI_MODELS;

  for (var i = 0; i < models.length; i++) {
    var res = UrlFetchApp.fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' + models[i] +
      ':generateContent?key=' + encodeURIComponent(key),
      {
        method: 'post',
        contentType: 'application/json',
        muteHttpExceptions: true,
        headers: { 'x-goog-api-key': key },
        payload: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 1200 }
        })
      }
    );
    if (res.getResponseCode() !== 200) {           // model retired or unavailable: try the next
      lastErr = models[i] + ' HTTP ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 160);
      continue;
    }
    var data = JSON.parse(res.getContentText());
    var parts = (data.candidates && data.candidates[0] && data.candidates[0].content &&
                 data.candidates[0].content.parts) || [];
    var text = parts.map(function (p) { return p.text || ''; }).join('').trim();
    if (text) return { text: text, error: '' };
  }
  return { text: null, error: [hfErr, lastErr].filter(function (x) { return !!x; }).join(' | ') || 'no_candidates' };
}

/**
 * One-off: build the chunk index from Drive PDFs.
 * Structure per ChatGPT's review: chunks follow the book's own headings, and each
 * heading owns page-level child passages, so an answer can name the section, the book
 * and the page. Cancelled ranges are dropped here, before anything is indexed.
 */
function buildIndex_() {
  var props = PropertiesService.getScriptProperties();
  var cancelled = JSON.parse(props.getProperty('CANCELLED_RANGES') || '[]'); // [{subject,from,to}]
  var perRun = Number(props.getProperty('INDEX_MAX_BOOKS') || 0);   // كتب في التشغيل الواحد، 0 = لحد ما الوقت يخلص
  var books = listBooks_(props);
  var start = Number(props.getProperty('INDEX_START') || 0);
  if (start >= books.length) {
    console.log('خلصنا كل الكتب (' + books.length + '). صفّر INDEX_START عشان تعيد البناء من الأول.');
    return;
  }
  var index = { books: [] };
  var id = props.getProperty('INDEX_FILE_ID');
  if (id && start > 0) index = JSON.parse(DriveApp.getFileById(id).getBlob().getDataAsString());

  // Apps Script kills a run at 6 دقايق، فبنقف قبل كده ونكمّل من INDEX_START في التشغيل اللي بعده.
  var deadline = Date.now() + 4.5 * 60 * 1000;
  var i = start, done = 0;
  while (i < books.length && Date.now() < deadline && (!perRun || done < perRun)) {
    var f = books[i];
    try {
      var pages = pdfPages_(f.file);
      var sections = pages.length ? sectionise_(pages, f.folder, cancelled) : [];
      index.books.push({ subject: f.folder, book: f.name, sections: sections });
      console.log('BOOK ' + f.folder + ' / ' + f.name + ' | pages=' + pages.length + ' | sections=' + sections.length);
    } catch (err) {
      // كتاب واحد بيفشل ميقفش البناء كله
      index.books.push({ subject: f.folder, book: f.name, sections: [], error: String(err).slice(0, 120) });
      console.log('FAILED ' + f.name + ': ' + String(err).slice(0, 160));
    }
    i++; done++;
    writeIndex_(props, index);
  }
  props.setProperty('INDEX_START', String(i));
  console.log('التشغيل ده خلّص ' + done + ' كتاب. المؤشر ' + i + ' من ' + books.length + '.');
}

/** كل PDFs في فولدر الكتب: بالمُعرّف لو BOOKS_FOLDER_ID متسجّل، وإلا بالاسم. */
function listBooks_(props) {
  var folders = [];
  var fid = props.getProperty('BOOKS_FOLDER_ID');
  if (fid) { try { folders.push(DriveApp.getFolderById(fid)); } catch (err) {} }
  if (!folders.length) { var it = DriveApp.getFoldersByName('كتب'); while (it.hasNext()) folders.push(it.next()); }
  var books = [];
  folders.forEach(function (folder) {
    var files = folder.getFilesByType(MimeType.PDF);
    while (files.hasNext()) {
      var f = files.next();
      books.push({ folder: folder.getName(), name: f.getName().replace(/\.pdf$/i, ''), file: f });
    }
  });
  return books;
}

function writeIndex_(props, index) {
  var blob = Utilities.newBlob(JSON.stringify(index), 'application/json', 'index.json');
  var id = props.getProperty('INDEX_FILE_ID');
  if (id) DriveApp.getFileById(id).setContent(blob.getDataAsString());
  else props.setProperty('INDEX_FILE_ID', DriveApp.createFile(blob).getId());
}

/** Group pages into sections that start at a heading; page numbers always survive. */
function sectionise_(pages, subject, cancelled) {
  var sections = [], current = null;
  pages.forEach(function (pg) {
    var cut = (cancelled || []).some(function (r) {
      return r.subject === subject && pg.n >= r.from && pg.n <= r.to;
    });
    if (cut) return;
    var clean = pg.text.replace(/\s+/g, ' ').trim();
    if (clean.length < 40) return;

    var heading = headingOf_(pg.text);
    if (heading || !current) {
      current = { heading: heading || ('مادة ' + subject + ' — ص ' + pg.n), from: pg.n, to: pg.n, passages: [] };
      sections.push(current);
    }
    current.to = pg.n;
    current.passages.push({ p: pg.n, t: clean });
  });
  return sections;
}

/** A heading is a short, standalone first line that does not end in a full stop. */
function headingOf_(pageText) {
  var first = (pageText.split('\n')[0] || '').replace(/\s+/g, ' ').trim();
  if (first.length >= 6 && first.length <= 80 && !/[.؛]$/.test(first)) return first;
  return '';
}

function pdfPages_(file) {
  // Drive REST with the script's own OAuth token: no advanced service, no paid OCR.
  var token = ScriptApp.getOAuthToken();
  var docId = convertToDoc_(file, token);
  var res = UrlFetchApp.fetch(
    'https://www.googleapis.com/drive/v3/files/' + docId + '/export?mimeType=text/plain',
    { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true }
  );
  DriveApp.getFileById(docId).setTrashed(true);
  if (res.getResponseCode() !== 200) {
    console.log('export failed for ' + file.getName() + ': ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 160));
    return [];
  }
  // تحويل درايف بيعمل OCR كويس لكن بيرمي حدود الصفحات (لا form feeds ولا page breaks)،
  // فبنقسّم النص نوافذ ~1800 حرف عند نهاية جملة، وبنرقّمها بالترتيب.
  var text = res.getContentText().replace(/\r/g, '');
  var out = [], i = 0, n = 1;
  while (i < text.length) {
    var end = Math.min(text.length, i + 1800);
    if (end < text.length) {
      var a = text.lastIndexOf('.', end), b = text.lastIndexOf('؟', end), c = text.lastIndexOf('!', end);
      var cut = Math.max(a, b, c);
      if (cut > i + 600) end = cut + 1;
    }
    out.push({ n: n, text: text.slice(i, end) });
    i = end; n++;
  }
  return out;
}

function convertToDoc_(file, token) {
  // multipart upload: الميتاداتا بتقول إن الهدف Google Doc، فدرايف بيحوّل الـ PDF ويطلّع طبقة النص.
  var meta = { name: file.getName() + '.txt', mimeType: 'application/vnd.google-apps.document' };
  var res = UrlFetchApp.fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
    {
      method: 'post',
      headers: { Authorization: 'Bearer ' + token },
      payload: {
        metadata: Utilities.newBlob(JSON.stringify(meta), 'application/json'),
        media: Utilities.newBlob(file.getBlob().getBytes(), 'application/pdf', file.getName())
      },
      muteHttpExceptions: true
    }
  );
  if (res.getResponseCode() !== 200) {
    throw new Error('convert failed: ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 200));
  }
  return JSON.parse(res.getContentText()).id;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function hash_(s) {
  var h = 0;
  for (var i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0; }
  return String(h >>> 0);
}
