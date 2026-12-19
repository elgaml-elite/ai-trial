/* الجمل — زرار المايك (toggle): دوسة تفتح التسجيل ويفضل مفتوح، ودوسة تاني تقفله.
   النص بيتجمّع في خانة الكتابة بس — مفيش إرسال أوتوماتيك. Web Speech API بـ ar-EG. */
(function () {
  'use strict';
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return; // المتصفح مش داعم → الزرار مبيظهرش

  var STYLE = ''
    + '#micBtn{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;border-radius:50%;'
    + 'border:1px solid rgba(201,154,46,.55);background:rgba(255,255,255,.06);color:#C99A2E;cursor:pointer;'
    + 'transition:background .15s,color .15s,transform .15s;margin-inline-end:6px;flex:0 0 auto}'
    + '#micBtn:hover{background:rgba(201,154,46,.16)}'
    + '#micBtn:focus-visible{outline:2px solid #C99A2E;outline-offset:2px}'
    + '#micBtn.rec{background:#C0392B;border-color:#C0392B;color:#fff;animation:micPulse 1.1s infinite}'
    + '@keyframes micPulse{0%{box-shadow:0 0 0 0 rgba(192,57,43,.55)}70%{box-shadow:0 0 0 12px rgba(192,57,43,0)}100%{box-shadow:0 0 0 0 rgba(192,57,43,0)}}'
    + '#micNote{position:fixed;bottom:86px;left:50%;transform:translateX(-50%);background:rgba(20,30,25,.92);color:#fff;'
    + 'font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:8px 14px;border-radius:14px;z-index:9999;'
    + 'opacity:0;pointer-events:none;transition:opacity .2s;max-width:88vw;text-align:center}'
    + '#micNote.on{opacity:1}';

  function style() {
    if (document.getElementById('micStyle')) return;
    var s = document.createElement('style');
    s.id = 'micStyle';
    s.textContent = STYLE;
    document.head.appendChild(s);
  }

  function note(text) {
    var n = document.getElementById('micNote');
    if (!n) { n = document.createElement('div'); n.id = 'micNote'; document.body.appendChild(n); }
    n.textContent = text;
    n.classList.add('on');
    clearTimeout(note._t);
    note._t = setTimeout(function () { n.classList.remove('on'); }, 2600);
  }

  function mount() {
    var input = document.getElementById('input');
    var send = document.getElementById('sendBtn');
    if (!input || !send) { setTimeout(mount, 700); return; }
    if (document.getElementById('micBtn')) return;
    style();

    var btn = document.createElement('button');
    btn.id = 'micBtn';
    btn.type = 'button';
    btn.title = 'اتكلم بدل ما تكتب';
    btn.setAttribute('aria-label', 'تسجيل بالصوت');
    btn.innerHTML = '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
      + '<path d="M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z"/><path d="M19 11a7 7 0 0 1-14 0"/><path d="M12 18v3"/></svg>';
    send.parentNode.insertBefore(btn, send);

    var rec = null;
    var listening = false;   // الطالب فاتح المايك (بين ما بين فترات إعادة التشغيل)
    var baseText = '';       // اللي كان مكتوب قبل ما يفتح المايك
    var finals = [];         // الجمل النهائية في الجلسة دي
    var interim = '';        // اللي لسه بيتكلم
    var basePh = null;

    function paint() {
      var parts = [];
      if (baseText) parts.push(baseText);
      if (finals.length) parts.push(finals.join(' '));
      if (interim) parts.push(interim);
      input.value = parts.join(' ').replace(/\s+/g, ' ').trim();
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function uiOn() {
      btn.classList.add('rec');
      btn.title = 'بيسمعك… اضغط توقف';
      if (basePh === null) basePh = input.placeholder || '';
      input.placeholder = 'بتسمعك… اتكلم براحتك، واضغط المايك تاني لما تخلص';
    }

    function uiOff() {
      btn.classList.remove('rec');
      btn.title = 'اتكلم بدل ما تكتب';
      if (basePh !== null) input.placeholder = basePh;
    }

    function stop() {
      listening = false;
      uiOff();
      try { if (rec) rec.stop(); } catch (e) {}
    }

    function start() {
      baseText = String(input.value || '').trim();
      finals = [];
      interim = '';
      listening = true;
      uiOn();
      run();
    }

    function run() {
      try { rec = new SR(); } catch (e) { listening = false; uiOff(); note('المايك مش متاح دلوقتي'); return; }
      rec.lang = 'ar-EG';
      rec.continuous = true;      // يفضل مفتوح لحد ما يدوس تاني
      rec.interimResults = true;
      rec.maxAlternatives = 1;

      rec.onresult = function (ev) {
        interim = '';
        for (var i = ev.resultIndex; i < ev.results.length; i++) {
          var r = ev.results[i];
          var txt = String(r[0].transcript || '').replace(/\s+/g, ' ').trim();
          if (r.isFinal) { if (txt) finals.push(txt); }
          else interim += ' ' + txt;
        }
        paint();
      };
      rec.onerror = function (ev) {
        var e = ev && ev.error;
        if (e === 'no-speech') { interim = ''; return; } // مفيش كلام لسه — سيب المايك مفتوح
        if (e === 'aborted') return;
        if (e === 'not-allowed' || e === 'service-not-allowed') { stop(); note('محتاج إذن المايك من المتصفح'); return; }
        if (e === 'audio-capture') { stop(); note('مفيش مايك متاح على الجهاز ده'); return; }
        if (e === 'network') { stop(); note('النت قطع عندنا، جرّب تاني'); return; }
        stop(); note('مسمعتش حاجة، جرّب تاني');
      };
      rec.onend = function () {
        // Chrome بيقفل الجلسة لوحده بعد سكوت — طالما الطالب مفتوح، نرجّع نشغّلها تاني.
        if (listening) { setTimeout(function () { if (listening) { try { run(); } catch (e) {} } }, 250); return; }
        interim = '';
        paint();
        if (!input.value.trim()) note('مسمعتش حاجة، جرّب تاني');
      };
      try { rec.start(); } catch (e) { listening = false; uiOff(); note('المايك مش متاح دلوقتي'); }
    }

    btn.addEventListener('click', function (ev) {
      ev.preventDefault();
      if (listening) { stop(); return; }
      start();
    });

    document.addEventListener('keydown', function (ev) {
      if (listening && ev.key === 'Escape') { listening = false; uiOff(); try { rec.abort(); } catch (e) {} }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
