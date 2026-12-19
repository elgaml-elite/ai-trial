/* الجمل — زرار المايك: الطالب يتكلم، الكلام يتحول نص، ويتبعت لوحده.
   Web Speech API (ar-EG) — مجاني، من غير سيرفر. لو المتصفح مش داعم، الزرار مبيظهرش خالص. */
(function () {
  'use strict';
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;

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
    + 'opacity:0;pointer-events:none;transition:opacity .2s}'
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

    var rec = null, listening = false, finalText = '';

    function reset() {
      listening = false;
      btn.classList.remove('rec');
      btn.title = 'اتكلم بدل ما تكتب';
      input.placeholder = input.getAttribute('data-ph') || input.placeholder;
    }

    function start() {
      try { rec = new SR(); } catch (e) { note('المايك مش متاح دلوقتي'); return; }
      rec.lang = 'ar-EG';
      rec.continuous = false;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      finalText = '';
      if (!input.getAttribute('data-ph')) input.setAttribute('data-ph', input.placeholder || '');

      rec.onstart = function () {
        listening = true;
        btn.classList.add('rec');
        btn.title = 'بيسمعك… اضغط توقف';
        input.placeholder = 'بتسمعك… اتكلم';
      };
      rec.onresult = function (ev) {
        var interim = '';
        for (var i = ev.resultIndex; i < ev.results.length; i++) {
          var r = ev.results[i];
          if (r.isFinal) finalText += r[0].transcript;
          else interim += r[0].transcript;
        }
        var shown = (finalText + ' ' + interim).replace(/\s+/g, ' ').trim();
        if (shown) input.value = shown;
      };
      rec.onerror = function (ev) {
        var e = ev && ev.error;
        if (e === 'no-speech' || e === 'aborted') note('مسمعتش حاجة، جرّب تاني');
        else if (e === 'not-allowed' || e === 'service-not-allowed') note('محتاج إذن المايك من المتصفح');
        else if (e === 'network') note('النت قطع عندنا، جرّب تاني');
        else note('مسمعتش حاجة، جرّب تاني');
      };
      rec.onend = function () {
        var t = String(finalText || '').replace(/\s+/g, ' ').trim();
        reset();
        if (!t) { if (input.value.trim() === '') note('مسمعتش حاجة، جرّب تاني'); return; }
        input.value = t;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        setTimeout(function () { send.click(); }, 120);
      };
      try { rec.start(); } catch (e) { note('المايك مش متاح دلوقتي'); reset(); }
    }

    btn.addEventListener('click', function (ev) {
      ev.preventDefault();
      if (listening) { try { rec.stop(); } catch (e) {} return; }
      start();
    });
    // Esc = إلغاء التسجيل
    document.addEventListener('keydown', function (ev) {
      if (listening && ev.key === 'Escape') { try { rec.abort(); } catch (e) {} reset(); }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
