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
    timeoutMs: 45000,
    summaryTimeoutMs: 120000,
    fallbackMs: 6000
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
    if (opts.fallbackMs) CFG.fallbackMs = Number(opts.fallbackMs) || CFG.fallbackMs;
    if (opts.summaryTimeoutMs) CFG.summaryTimeoutMs = Number(opts.summaryTimeoutMs) || CFG.summaryTimeoutMs;
    return CFG;
  }

  function ready() { return !!(CFG.endpoint && CFG.token); }

  /** هل الطالب طالب تلخيص نطاق صفحات؟ (النوع ده بياخد وقت أطول ومفيش سباق مزوّدين عليه) */
  function isSummary(text) {
    var t = String(text || '');
    return /لخّص|لخص|تلخيص/.test(t) && /من\s*(?:ص(?:فحة|فحه)?\s*)?\d{1,3}\s*(?:ل|إلى|الي|حتى)\s*(?:ص(?:فحة|فحه)?\s*)?\d{1,3}/.test(t);
  }

  var MSG = {
    quota: 'وصلنا حدنا اليومي — جرّب تاني بكرة. وفي نفس الوقت تقدر تستخدم البحث والملخصات الجاهزة.',
    network: 'النت قطع عندنا. جرّب تاني بعد شوية.',
    server: 'في مشكلة عندنا دلوقتي. جرّب تاني بعد شوية.'
  };

  function fail(reason) {
    return { ok: false, answer: null, sources: [], cached: false, reason: reason, message: MSG[reason] || '' };
  }

  /**
   * send(text, opts) -> Promise<رد>
   * opts: { studentId, platformToken }
   * لو platformToken موجود، بيتبعت بدل التوكن الثابت (توكن موقّع قصير العمر لكل طالب).
   */
  /**
   * send(text, opts) -> Promise<رد>
   * opts: { studentId, platformToken }
   * لو platformToken موجود، بيتبعت بدل التوكن الثابت (توكن موقّع قصير العمر لكل طالب).
   *
   * سباق المزوّدين: بنبعت الطلب الأساسي (freemodel + Groq بالتوازي على السيرفر)، ولو ماوصلش
   * رد في CFG.fallbackMs بنبعت طلب تاني بـ provider=groq وناخد أول رد ناجح — فالطالب مايستناش
   * freemodel لو اتأخر. الطلب البديل مالوش حصة إضافية (fb:1).
   */
  function send(text, opts) {
    opts = opts || {};
    var q = String(text == null ? '' : text).trim();
    if (!q) return Promise.resolve(fail('empty'));
    if (!CFG.endpoint) return Promise.resolve(fail('server'));

    var base = { q: q, studentId: String(opts.studentId || sessionId()).slice(0, 40) };
    if (opts.platformToken) base.platformToken = String(opts.platformToken);
    else base.token = CFG.token;

    var summary = isSummary(q);
    var waitTimer = null;
    if (summary && typeof opts.onWait === 'function') {
      waitTimer = setTimeout(function () { try { opts.onWait('بيتلخص… ممكن ياخد لحد دقيقتين'); } catch (e) {} }, 4000);
    }

    return new Promise(function (resolve) {
      var settled = false;
      var fbTimer = null;

      function finish(res) {
        if (settled) return;
        settled = true;
        if (fbTimer) { clearTimeout(fbTimer); fbTimer = null; }
        if (shortTimer) { clearTimeout(shortTimer); shortTimer = null; }
        if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
        resolve(res);
      }

      var shortHold = null, shortTimer = null;
      // إجابة قصيرة أوي (زي «مش لاقي») مش تستاهل تكسب السباق — بنستنى شوية يمكن التاني يجيب إجابة أحسن.
      function accept(res) {
        if (!res.ok) { finish(res); return; }
        var len = String(res.answer || '').length;
        // التحية/الكلام العادي/رسالة «مشغولة» ردود نهائية — مش محتاجة تستنى ٥ ثواني زي «مش لاقي».
        var definitive = res.provider === 'smalltalk' || res.provider === 'busy' || res.busy || res.cached;
        if (!summary && len < 200 && !definitive) {
          if (!shortHold) {
            shortHold = res;
            shortTimer = setTimeout(function () { if (shortHold) finish(shortHold); }, 5000);
          }
          return;
        }
        finish(res);
      }

      function fire(body) {
        var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, summary ? CFG.summaryTimeoutMs : CFG.timeoutMs) : null;
        return fetch(CFG.endpoint, {
          method: 'POST',
          // text/plain مقصودة: بتخلي الطلب "simple" فمفيش preflight على Apps Script.
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(body),
          signal: ctrl ? ctrl.signal : undefined
        }).then(function (r) {
          if (timer) clearTimeout(timer);
          return r.json();
        }).catch(function () {
          if (timer) clearTimeout(timer);
          return { __netfail: true };
        });
      }

      function raceWith(provider) {
        if (settled) return;
        var b = {};
        for (var k in base) b[k] = base[k];
        b.provider = provider;
        b.fb = 1;
        fire(b).then(function (d) {
          var r = shape(d);
          if (r.ok) accept(r);
        });
      }

      // السؤال العادي: سباق فوري — OpenRouter (أسرع مزوّد) بيتبعت في نفس لحظة الطلب العادي،
      // وأول رد ناجح هو اللي بيتعرض. التلخيص مستثنى لأنه بياخد وقت ومحتاج التجميع الكامل.
      if (!summary) {
        raceWith('openrouter');
        fbTimer = setTimeout(function () { raceWith('groq'); }, 12000); // شبكة أمان أخيرة
      }

      fire(base).then(function (d) {
        var r = shape(d);
        if (r.ok) { accept(r); return; }
        if (r.reason === 'quota' || r.reason === 'bad_token') { finish(r); return; }
        raceWith('groq'); // الأساسي فشل بسرعة — نجرب مزوّد تاني على طول
      });
    });
  }

  /** يحوّل رد السيرفر لشكل الوحدة الموحّد. */
  function shape(d) {
    if (!d || d.__netfail) return fail('network');
    if (d.ok && d.answer) {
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
        provider: String(d.provider || ''),
        busy: !!d.busy,
        reason: null,
        message: ''
      };
    }
    if (d.error === 'quota') return fail('quota');
    if (d.error === 'bad_token') return fail('bad_token');
    if (d.grounded === false) {
      return { ok: true, answer: String(d.answer || ''), sources: [], cached: false, reason: 'not_in_material', message: '' };
    }
    return fail('server');
  }


  /**
   * الإفصاح للطالب: السؤال بيتبعت لمزوّدي موديل خارجيين (أكتر من واحد)، وممكن يحتفظوا بيه.
   * اعرض النص ده ظاهر في شاشة الشات (سطر صغير تحت خانة الكتابة أو فوقها).
   */
  var DISCLOSURE = 'سؤالك بيتبعت لمزوّدين موديل خارجيين وممكن يحتفظوا بيه — متكتبش بيانات شخصية أو أسرار.';

  /**
   * فلتر الرفع: دلوقتي الرفع واجهة بس (مفيش إرسال للسيرفر).
   * أي صورة/PDF بيتفلتر قبل أي إرسال، وأي حاجة فيها بيانات شخصية (أسماء، كارنيهات، وشوش) تترفض.
   */
  function screenUpload(file) {
    var name = String((file && file.name) || '');
    var type = String((file && file.type) || '');
    return {
      ok: false,
      reason: 'upload_disabled',
      message: 'الرفع مش مفعّل دلوقتي. ولما يتفعّل، أي صورة أو PDF فيه بيانات شخصية (اسم، كارنيه، وش) هيترفض.',
      filename: name,
      mimetype: type
    };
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

  global.Elgaml = { configure: configure, send: send, ready: ready, formatSources: formatSources, DISCLOSURE: DISCLOSURE, screenUpload: screenUpload, isSummary: isSummary };
})(window);
