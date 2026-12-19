/**
 * elgaml-client.js — وحدة واحدة صغيرة للتعامل مع سيرفر «الجمل».
 *
 * الاستخدام في أي صفحة:
 *   <script src="elgaml-client.js"></script>
 *   Elgaml.configure({ endpoint: 'https://script.google.com/macros/s/.../exec', token: '...' });
 *   Elgaml.send('إيه شروط صحة عقد البيع؟', { studentId: currentUser.id })
 *     .then(function (res) { console.log(res.answer, res.sources); });
 *
 * شكل الرد اللي بترجعه الوحدة دايمًا (object واحد، مش exception):
 *   {
 *     ok: true,
 *     answer: 'نص الإجابة كامل، جاهز للعرض كما هو (فيه سطور جديدة \\n)',
 *     sources: [ { subject, book, kind, heading, page } ],   // kind: summary | lecture | book
 *     cached: true|false,
 *     reason: null
 *   }
 * أو عند الفشل:
 *   { ok: false, answer: null, sources: [], cached: false, reason: 'quota'|'network'|'server'|'bad_token'|'empty' }
 *
 * ملاحظة للتصميم: النص الراجع في answer جاهز كما هو — فيه التنسيق (السؤال / عناصر الإجابة /
 * الإجابة / المصدر) والسطر الأخير للتنبيه لو النص مصدره OCR. اعرضه مع الحفاظ على \\n.
 */
(function (global) {
  'use strict';

  var CFG = {
    endpoint: '',
    token: '',
    timeoutMs: 45000
  };

  var SID_KEY = 'egSid';

  function sessionId() {
    var sid = null;
    try { sid = global.localStorage.getItem(SID_KEY); } catch (e) {}
    if (!sid) {
      sid = 's' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
      try { global.localStorage.setItem(SID_KEY, sid); } catch (e) {}
    }
    return sid;
  }

  function configure(opts) {
    opts = opts || {};
    if (opts.endpoint) CFG.endpoint = String(opts.endpoint);
    if (opts.token) CFG.token = String(opts.token);
    if (opts.timeoutMs) CFG.timeoutMs = Number(opts.timeoutMs) || CFG.timeoutMs;
    return CFG;
  }

  function ready() { return !!(CFG.endpoint && CFG.token); }

  function fail(reason) {
    return { ok: false, answer: null, sources: [], cached: false, reason: reason };
  }

  /**
   * send(text, opts) -> Promise<رد>
   * opts: { studentId, platformToken }
   * لو platformToken موجود، بيتبعت بدل التوكن الثابت (توكن موقّع قصير العمر لكل طالب).
   */
  function send(text, opts) {
    opts = opts || {};
    var q = String(text == null ? '' : text).trim();
    if (!q) return Promise.resolve(fail('empty'));
    if (!CFG.endpoint) return Promise.resolve(fail('server'));

    var body = { q: q, studentId: String(opts.studentId || sessionId()).slice(0, 40) };
    if (opts.platformToken) body.platformToken = String(opts.platformToken);
    else body.token = CFG.token;

    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, CFG.timeoutMs) : null;

    return fetch(CFG.endpoint, {
      method: 'POST',
      // text/plain مقصودة: بتخلي الطلب "simple" فمفيش preflight على Apps Script.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      if (timer) clearTimeout(timer);
      return r.json();
    }).then(function (d) {
      if (d && d.ok && d.answer) {
        return {
          ok: true,
          answer: String(d.answer),
          sources: (d.sources || []).map(function (s) {
            return {
              subject: s.subject || '',
              book: s.book || '',
              kind: s.kind || 'book',
              heading: s.heading || '',
              page: s.page || null
            };
          }),
          cached: !!d.cached,
          reason: null
        };
      }
      if (d && d.error === 'quota') return fail('quota');
      if (d && d.error === 'bad_token') return fail('bad_token');
      if (d && d.grounded === false) {
        // مفيش حاجة في الفهرس عن السؤال
        return { ok: true, answer: String(d.answer || ''), sources: [], cached: false, reason: 'not_in_material' };
      }
      return fail('server');
    }).catch(function () {
      if (timer) clearTimeout(timer);
      return fail('network');
    });
  }

  /** سطر المصادر جاهز للعرض تحت الإجابة (اختياري — الإجابة نفسها فيها المصدر بالفعل). */
  function formatSources(sources) {
    if (!sources || !sources.length) return '';
    var seen = {}, parts = [];
    sources.forEach(function (s) {
      var label = s.book + (s.page ? ' — ص ' + s.page : '');
      if (!seen[label]) { seen[label] = 1; parts.push(label); }
    });
    return 'المصدر: ' + parts.join(' | ');
  }

  global.Elgaml = { configure: configure, send: send, ready: ready, formatSources: formatSources };
})(window);
