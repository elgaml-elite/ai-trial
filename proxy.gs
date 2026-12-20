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
var CACHE_SECONDS = 24 * 60 * 60;

// ===== عدّاد يومي لكل مزوّد =====
// بنوقف المزوّد لما يقرب من سقفه اليومي بدل ما نضيّع وقت في 429 كل طلب.
function provDay_() { return Utilities.formatDate(new Date(), 'Africa/Cairo', 'yyyyMMdd'); }
function provUsed_(name) {
  return Number(PropertiesService.getScriptProperties().getProperty('PD_' + name + '_' + provDay_()) || 0);
}
function provBump_(name) {
  var pr = PropertiesService.getScriptProperties();
  var k = 'PD_' + name + '_' + provDay_();
  pr.setProperty(k, String(Number(pr.getProperty(k) || 0) + 1));
}
function provCap_(name) {
  var def = { groq: 150, openrouter: 45, freemodel: 40, github: 140, cerebras: 350, cloudflare: 200 };
  var v = PropertiesService.getScriptProperties().getProperty('CAP_' + String(name).toUpperCase());
  return Number(v || def[name] || 0);
}
function provOpen_(name) { var c = provCap_(name); return c <= 0 || provUsed_(name) < c; }
function provReport_() {
  var out = {};
  ['groq', 'github', 'cerebras', 'openrouter', 'freemodel'].forEach(function (n) {
    out[n] = { used: provUsed_(n), cap: provCap_(n) };
  });
  return out;
}
// مفتاح الكاش: السؤال بعد التنضيف — «إيه هي أركان البيع؟» و«ايه هى اركان البيع» يبقوا نفس السؤال.
function normQ_(q) { return normalise_(q).replace(/\s+/g, ' ').trim(); }


// شخصية الجمل: نسخة مصغرة من مساعد إسماعيل — مصري، قصير، عملي، بيفتكر السياق.
var PERSONA_ = 'إنت «الجمل»، مساعد طلبة كلية الحقوق في منصة الجمل، وشخصيتك نسخة مصغرة من مساعد إسماعيل: مصري، عملي، ودود، ردود قصيرة ومباشرة من غير حشو، بتتكلم عامية مصرية، وبتحترم الطالب وبتشجعه. ';
function memGet_(studentId) {
  try { return JSON.parse(CacheService.getScriptCache().get('mem:' + studentId) || '[]'); } catch (e) { return []; }
}
function memPut_(studentId, q, a) {
  try {
    var m = memGet_(studentId);
    m.push({ q: String(q).slice(0, 200), a: String(a || '').slice(0, 300) });
    while (m.length > 4) m.shift();
    CacheService.getScriptCache().put('mem:' + studentId, JSON.stringify(m), 21600);
  } catch (e) {}
}
function memBlock_(studentId) {
  var m = memGet_(studentId);
  if (!m.length) return '';
  return '\n\nآخر حوار مع الطالب (استخدمه لو مفيد، ومتكررش نفس الكلام):\n' +
    m.map(function (x) { return 'الطالب: ' + x.q + '\nالجمل: ' + x.a; }).join('\n---\n') + '\n';
}

// تصنيف السؤال قبل أي بحث: تحية / عن المنصة / دراسة. عشان «مرحبا» ما تطلعش «مش لاقي».
function classifyQ_(q) {
  var t = normalise_(q);
  if (!t) return 'empty';
  var study = /(اشرح|وضح|عرف|عرّف|اذكر|عدد|قارن|علل|ما هو|ما هي|ايه هو|ايه هي|الفرق بين|شروط|اركان|أركان|احكام|أحكام|مواد|ماده|مادة|نظريه|نظرية|تعريف|اسباب|أسباب)/.test(t);
  var words = t.split(/\s+/).filter(function (x) { return x; });
  // سؤال تعريف مصطلح: أهم من أي قاعدة تانية (وإلا «بلا» في «الإثراء بلا سبب» تتحسب كلام عادي).
  if (/(يعني ايه|ايه معني|معني كلمه|معنى كلمه|عرف مصطلح|تعريف|المقصود ب|ايه المقصود|يعني ايش)/.test(t)) return 'define';
  if (!study && /(ازيك|ازيكم|اخبارك|عامل ايه|عامله ايه|عامل ايه|اخبار الدنيا|اخبارك ايه)/.test(t)) return 'howru';
  if (!study && /(شكرا|متشكر|تسلم|تسلمي|جزاك الله|ربنا يكرمك)/.test(t)) return 'thanks';
  if (!study && /^(باي|سلام|تصبح علي خير|تصبح على خير|اشوفك بعدين|مش فاضي دلوقتي)/.test(t)) return 'bye';
  if (!study && words.length <= 6 && /^(مرحبا|مرحبتين|اهلا|اهلين|هاي|هلا|السلام عليكم|سلام|صباح الخير|مساء الخير|تمام|ماشي|اوك|طيب|good morning|hello|hi|thanks)/.test(t)) return 'greet';
  if (words.length <= 8 && /^(مش فاهم|مش فاهمه|مش فاهمه خالص|مش واضح|وضح|وضحلي|وضح لي|اشرحهالي|اشرحهالى|اشرحها لي|اشرحها لى|ممكن توضح|ممكن توضحلي|مش فاهم حاجه|مش فاهم حاجه خالص|مش فاهم حضرتك|لا مش فاهم|مش مستوعب)/.test(t)) return 'again';
  if (!study && /(مين انت|انت مين|اسمك ايه|بتعمل ايه|انت بتحل ايه|عرفت نفسك)/.test(t)) return 'who';
  if (!study && /(رايك|بتفكر ايه|بتحب|مزاجك|نسولف|اتكلم معايا|كلامك|انت شاطر|برافو|حلو|جميل|مش فاهمك|ايه ده|ليه كده|معلش|مفيش مشكله|خلاص|لا شكرا|ايوة)/.test(t)) return 'chat';
  if (!study && /(ازاي اذاكر|ازاى اذاكر|فين الملخصات|فين المحاضرات|ازاي استخدم|ازاى استخدم|المنصه|الموقع ده|ابدأ منين|ابدا منين)/.test(t)) return 'platform';
  if (!study && !MATERIAL_.test(t) && !subjectOfQ_(q)) return 'general';   // بره مواد الكلية: رد عادي زي أي شات بوت
  return 'study';
}

function busyMsg_() {
  return 'المنصة مشغولة شوية دلوقتي — استنى ثانية وجرّب تاني، وأنا معاك.';
}

// أي كلمة من دول = سؤال عن مادة/كلية. غيابها معناه سؤال عام.
var MATERIAL_ = /(قانون|قانوني|مدني|جنائي|جنح|جناي|عقوبات|عقوبه|عقوبة|جريمه|جريمة|عقد|عقود|التزام|محكمه|محكمة|قضاء|قاضي|دعوي|دعوى|اثبات|إثبات|مرافعات|تجاري|دستور|اداري|إداري|شريعه|شريعة|فقه|ميراث|وصيه|وصية|وقف|نقود|بنوك|اقتصاد|علاقات|سياسه|سياسة|اركان|أركان|شروط صحة|بطلان|فسخ|تعويض|مسؤوليه|مسؤولية|ملكيه|ملكية|حيازه|حيازة|رهن|كفاله|كفالة|وكاله|وكالة|نكاح|طلاق|نفقه|نفقة|حضانه|حضانة|حدود|قصاص|ديه|دية|محاضره|محاضرة|ملخص|ملخصات|امتحان|ماده|مادة|مواد|كليه|كلية|فرقه|فرقة|دكتور|كتاب|صفحه|صفحة|فهرس|مرشد|معاينه|معاينة|خبره|خبرة|خبير|رضا|عيوب|عيب|تدليس|غلط|اكراه|إكراه|استغلال|اهليه|أهلية|محل العقد|اثراء|إثراء|وفاء|قرينه|قرينة|اقرار|إقرار|يمين|حلف|شاهد|شهود|حجه|حجة|بينه|بينة|دليل|ادل|أدلة|محضر|انتقال|طعن|الغاء|إلغاء|جزاء|قصد|خطا|خطأ|ضرر|اهليه|أهلية|نيابه|نيابة|متهم|مجني|جريمه|جناية|جنحة|عقوبه|عقوبة|التزامات|موجب|بطلان|انعدام|صوريه|صورية|رهن|حيازه|ملكيه|وصيه|ارث|ميراث|نفقه|حضانه|شيك|كمبياله|افلاس|إفلاس|شركه|شركة|تامين|تأمين|عمل|عامل|اجاره|إجارة|ايجار|إيجار|قرض|وديعه|وديعة|وكاله|كفاله|صلح|تحكيم|اثبات|إثبات)/;

// جدول امتحانات الترم — مواعيد ثابتة معروفة (من جدول الكلية المنشور)، مش تخمين من الموديل.
var EXAM_ = [
  [/(اقتصاد|نقود|علاقات اقتصادي)/, 'الاقتصاد', 'الأحد 20 ديسمبر 2026'],
  [/(اثبات|إثبات)/, 'الإثبات', 'الأربعاء 23 ديسمبر 2026'],
  [/(شريعه|شريعة|فقه|اسره)/, 'الشريعة الإسلامية', 'الأحد 27 ديسمبر 2026'],
  [/(رياده|ريادة)/, 'ريادة الأعمال', 'الأربعاء 30 ديسمبر 2026'],
  [/(دولي)/, 'القانون الدولي العام', 'الأحد 3 يناير 2027'],
  [/(اداري|إداري)/, 'القانون الإداري', 'السبت 9 يناير 2027'],
  [/(عقوبات|جنائي|جناي)/, 'قانون العقوبات', 'الثلاثاء 12 يناير 2027'],
  [/(مدني)/, 'القانون المدني (مصادر الالتزام)', 'السبت 16 يناير 2027']
];
function examAnswer_(q) {
  var t = normalise_(q);
  if (!/(امتحان|امتحانات|جدول|موعد|امتي|متي)/.test(t)) return '';
  if (!/امتحان|امتحانات/.test(t)) return '';
  if (/(عسكري|تكميل|كمبلي)/.test(t)) return '';
  // سؤال عن محتوى الامتحان أو شكله، مش عن ميعاده
  if (/(بيجي|يجي|فيه ايه|شكل|نوع|اسئله|مقالي|صح وغلط|ازاي|ذاكر)/.test(t) && !/(امتي|متي|موعد|جدول)/.test(t)) return '';
  var found = null;
  for (var i = 0; i < EXAM_.length; i++) if (EXAM_[i][0].test(t)) { found = EXAM_[i]; break; }
  var lines = [];
  if (found) {
    lines.push('امتحان ' + found[1] + ': ' + found[2] + '، من 2:30 لـ 4:30 العصر.');
    lines.push('');
    lines.push('والجدول كله للتذكير:');
  } else {
    lines.push('جدول امتحاناتك:');
  }
  EXAM_.forEach(function (e) { lines.push('• ' + e[1] + ' — ' + e[2]); });
  lines.push('');
  lines.push('كل الامتحانات من 2:30 لـ 4:30 العصر، والقاعة حسب رقم الجلوس. اتواجد قبلها بـ45 دقيقة (1:45) وبطاقة الكلية معاك.');
  return lines.join('\n');
}

// مواضيع متابعة جاهزة (بتتحدث من البوابات الرسمية).
function topicAnswer_(q) {
  var t = normalise_(q);
  if (/عسكري|تربيه|miltraining|تجنيب/.test(t)) {
    return 'التربية العسكرية (جامعة القاهرة) — البوابة الرسمية: https://miltraining.cu.edu.eg\n' +
      'آخر دورة معلنة على البوابة: دورة 316 — التسجيل الإلكتروني من الأحد 13/12/2026 للخميس 17/12/2026، والدورة نفسها من 20/12/2026 لـ 31/12/2026 (14 يوم، الجمعة إجازة).\n' +
      'اللي يسجل في الدورة يروح إدارة التربية العسكرية بالمدينة الجامعية الأحد 20/12/2026 الساعة 8 صباحًا للتدريب البدني والمحاضرات — والغياب = رسوب.\n' +
      'المطلوب: البطاقة الشخصية، حلاقة الشعر والذقن، وحضور طابور اللياقة 7:30 صباحًا. ممنوع دفع أي مبلغ مالي تحت أي مسمى.\n' +
      'إخلاء الطرف والتحويلات: ذكور الأحد والاثنين والثلاثاء، إناث الأربعاء والخميس.\n' +
      'للتأكد من المواعيد الحالية: البوابة فيها «تسجيل طالب جديد» و«دخول الطلاب».';
  }
  if (/تكميل|كمبلي|cmpl/.test(t)) {
    return 'الامتحان التكميلي (المجلس الأعلى للجامعات) — البوابة الرسمية: https://cmpl.scu.eg\n' +
      'النظام مخصص للطلاب الحاصلين على شهادات ثانوية معادلة (عربية أو أجنبية) المقيدين في جامعات حكومية أو خاصة أو أهلية، وناقصهم مواد لازم يؤدوها قبل التخرج.\n' +
      'الخطوات: 1) «تقديم طلب جديد» وتعبئة النموذج الإلكتروني. 2) «متابعة الطلب» لمشاهدة حالة الطلب وتاريخ الامتحان. 3) تحميل جدول امتحانات المواد التكميلية (PDF) من نفس الصفحة.\n' +
      'راجع البوابة قبل التقديم للتأكد من فتح باب التقدم والمواعيد.';
  }
  return '';
}

// بحث ويب مجاني (Wikipedia API) — بيرجع مقاطع قصيرة مع الروابط.
function webSearch_(q, n) {
  var out = [];
  try {
    var u = 'https://ar.wikipedia.org/w/api.php?action=query&list=search&srsearch=' + encodeURIComponent(q) + '&srlimit=' + (n || 3) + '&format=json&utf8=1';
    var r = UrlFetchApp.fetch(u, { muteHttpExceptions: true, headers: { 'User-Agent': 'AlgamlBot/1.0 (student assistant)' } });
    if (r.getResponseCode() === 200) {
      var j = JSON.parse(r.getContentText());
      (j.query && j.query.search || []).forEach(function (x) {
        out.push({ title: x.title, snippet: String(x.snippet || '').replace(/<[^>]+>/g, ''), url: 'https://ar.wikipedia.org/wiki/' + encodeURIComponent(x.title) });
      });
    }
  } catch (e) {}
  return out;
}

// يستخرج المصطلح من سؤال التعريف («يعني إيه القصد الجنائي» → «القصد الجنائي»).
function termOf_(q) {
  var t = normalise_(q);
  t = t.replace(/يعني ايه|يعني ايه يعني|يعني ايش|ايه معني كلمه|ايه معني|ايه معنى|معني كلمه|معنى كلمه|معني|معنى|عرف مصطلح|عرف|تعريف|ايه المقصود ب|المقصود ب|المقصود|اشرح لي|اشرح|كلمه|كلمة|مصطلح|في المنهج|في الماده|في المادة|يا جمل|من فضلك/g, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

// إجابة التعريف: اقتباس حرفي من الكتاب + مصدره، وبعده تبسيط بالعامية.
function defineAnswer_(term, chunks, want) {
  var ctx = chunks.map(function (c) {
    return headerOf_(c) + '\n' + String(c.t || '').slice(0, 1100);
  }).join('\n\n');
  var p = PERSONA_ + (askGemini_._mem || '') + '\nالطالب عايز معنى المصطلح: «' + term + '».\n' +
    'المطلوب بالترتيب:\n' +
    '1) التعريف الحرفي زي ما هو مكتوب في الكتاب (اقتبس الجملة كما هي بين علامتي تنصيص). التعريف لازم يكون جملة تعريفية فعلاً (فيها «هو» أو «عبارة عن» أو «يُقصد به» أو شرح للمعنى).\n' +
    '1ب) لو النص فيه عنوان بس من غير جملة تعريف صريحة، متصيغش العنوان كأنه تعريف — اكتب: «الكتاب عرضه تحت عنوان: …» وبعدها اشرح المفهوم من النص.\n' +
    '2) تعريف واحد بس، أوضح واحد في النصوص. لو فيه تعريف تاني مختلف فعلاً ضيفه في سطر واحد بعده.\n' +
    '3) ممنوع تكتب سطر «المصدر» أو أي اسم كتاب أو رقم صفحة — السيرفر بيحطهم لوحده.\n' +
    '4) في الآخر سطرين بالعامية المصرية: «يعني ببساطة: …» + مثال واقعي قصير لو ينفع.\n' +
    'متألفش تعريف من عندك ومتضيفش معلومات مش في النصوص. اكتب نص عادي من غير رموز ماركداون.\n\nالنصوص:\n' + ctx;
  return callModels_(p, want, 1600);
}

function smallTalk_(kind, q) {
  var h = Math.abs(Number(hash_(String(q || '')) || 0));
  function pick(a) { return a[h % a.length]; }
  if (kind === 'greet') return pick([
    'أهلًا بيك! أنا الجمل، مساعدك في كلية الحقوق. اسألني في أي مادة أو أي موضوع في الكتب والملخصات، وهجاوبك بالمصدر ورقم الصفحة.',
    'أهلًا وسهلًا! أنا الجمل. اكتب سؤالك في أي مادة وأنا أجبلك الإجابة من الكتب والملخصات بالصفحة.',
    'أهلًا بيك! الجمل معاك. اسأل في أي مادة وهجيبلك الإجابة من الكتاب بالصفحة.'
  ]);
  if (kind === 'howru') return pick([
    'الحمد لله تمام، شكرًا لسؤالك. إنت عامل ايه؟ لو عندك حاجة عايز تذاكرها قوللي وأنا معاك.',
    'تمام والحمد لله، ومستعد معاك. إنت أخبارك؟ لو محتاج تفهم نقطة أو تشرح مادة، اكتبها وأنا أجبلك من الكتاب.',
    'كله تمام. المهم إنت عامل ايه في المذاكرة؟ قوللي إحنا في أنهي مادة وأنا أبدأ معاك.'
  ]);
  if (kind === 'thanks') return pick([
    'العفو، تحت أمرك في أي وقت. لو حبيت تكمل أو تسأل في حاجة تانية أنا موجود.',
    'ولا يهمك، ده واجبي. أي حاجة تانية محتاجها قوللي.'
  ]);
  if (kind === 'bye') return pick([
    'في رعاية الله، وذاكر كويس. أنا هنا وقت ما تحتاجني.',
    'سلام، وموفق في مذاكرتك. ارجعلي في أي وقت.'
  ]);
  if (kind === 'who') return 'أنا الجمل، المساعد الشخصي لطلبة كلية الحقوق. بجاوب من كتبك وملخصاتك اللي على المنصة، وبقولك اسم الكتاب والصفحة اللي الإجابة منها.';
  if (kind === 'platform') return 'تقدر تذاكر من الملخصات والمحاضرات اللي على المنصة، وتسألني في أي جزء وأنا أجبلك من الكتاب بالصفحة. ابدأ بأي مادة، ولو مش عارف تبدأ منين قوللي وأنا أرشدك.';
  return '';
}

// ===== حراسة عامة: أي مسار بيرجع JSON بميم-تايب JSON، ومفيش استثناء بيطلع للمتصفح =====
// Apps Script لو رمى استثناء بيرد صفحة HTML من غير هيدر CORS، والمتصفح بيشوفها
// «Failed to fetch» ويكاش الفشل. الحل: كل حاجة جوه try/catch وترجع ContentService JSON.
var T0_ = Date.now();
function elapsed_() { return Date.now() - T0_; }

function doPost(e) {
  T0_ = Date.now();
  try {
    var b = {};
    try { b = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (pe) { b = {}; }
    if (String(b.action) === 'ping') return json_({ ok: true, pong: true, ms: elapsed_() });
    if (String(b.action) === 'probeCF') {
      var pr = PropertiesService.getScriptProperties();
      var t0 = Date.now();
      try {
        var rr2 = UrlFetchApp.fetch('https://api.cloudflare.com/client/v4/accounts/' + pr.getProperty('CF_ACCOUNT') + '/ai/run/' + (pr.getProperty('CF_MODEL') || '@cf/meta/llama-3.1-8b-instruct'),
          { method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + pr.getProperty('CF_TOKEN') }, muteHttpExceptions: true,
            payload: JSON.stringify({ messages: [{ role: 'user', content: 'قول تمام في كلمة واحدة' }], max_tokens: 30 }) });
        return json_({ ok: true, status: rr2.getResponseCode(), ms: Date.now() - t0, body: String(rr2.getContentText()).slice(0, 300) });
      } catch (pe2) { return json_({ ok: false, error: String(pe2).slice(0, 200), ms: Date.now() - t0 }); }
    }
    return doPostInner(e);
  } catch (err) {
    return json_({ ok: false, error: 'server', message: String((err && err.message) || err).slice(0, 200) });
  }
}

function doGet(e) {
  T0_ = Date.now();
  try {
    var p = (e && e.parameter) || {};
    if (String(p.action) === 'ping') return json_({ ok: true, pong: true, ms: elapsed_() });
    return doGetInner(e);
  } catch (err) {
    return json_({ ok: false, error: 'server', message: String((err && err.message) || err).slice(0, 200) });
  }
}

function doPostInner(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var props = PropertiesService.getScriptProperties();

    // ملاحظة: Apps Script مش بيوصّل هيدر Origin لـdoPost، فمفيش فحص دومين حقيقي هنا.
    // الحماية الفعلية: التوكن + السقوف اليومية + الحد بالدقيقة (تحت) + التوكن الموقّع لكل طالب لاحقًا.

    // (٢) حد بالدقيقة: ٢٠ للمنصة و٣ لنفس الجلسة.
    var cacheRl = CacheService.getScriptCache();
    var platKey = 'rl:plat:' + Math.floor(Date.now() / 60000);
    var platHits = Number(cacheRl.get(platKey) || 0);
    if (platHits >= 40) return json_({ ok: true, answer: busyMsg_(), provider: 'busy', sources: [], busy: true });
    cacheRl.put(platKey, String(platHits + 1), 120);

    // بناء الفهرس من بره: السيرفر بيستقبل الـ JSON الجاهز ويكتبه في درايف.
    if (body.action === 'putIndex' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      var blob = Utilities.newBlob(String(body.json || ''), 'application/json', 'index.json');
      var existing = body.fresh ? null : props.getProperty('INDEX_FILE_ID');
      var fileId;
      if (existing) { DriveApp.getFileById(existing).setContent(blob.getDataAsString()); fileId = existing; }
      else { fileId = DriveApp.createFile(blob).getId(); props.setProperty('INDEX_FILE_ID', fileId); }
      props.deleteProperty('INDEX_START');
      props.setProperty('INDEX_VER', String(Date.now()));
      return json_({ ok: true, indexFileId: fileId, bytes: blob.getDataAsString().length });
    }

    // تشخيص البحث: بيرجّع أفضل المقاطع بالسكور من غير ما ينادي الموديل.
    if (body.action === 'search' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      var t0 = Date.now();
      var got = (body.mode === 'sem' ? retrieveSemantic_(String(body.q || ''), Number(body.k || 6)) : null) || retrieve_(String(body.q || ''), Number(body.k || 6));
      return json_({ ok: true, ms: Date.now() - t0, n: got.length, chunks: got.map(function (c) {
        return { score: Math.round(c.score * 100) / 100, book: c.book, kind: c.kind, heading: c.heading, page: c.p, t: String(c.t).slice(0, 260) };
      }) });
    }

    if (body.action === 'putVec' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      var vblob = Utilities.newBlob(String(body.json || ''), 'application/json', 'vectors.json');
      var vexist = props.getProperty('VEC_FILE_ID');
      var vfileId;
      if (vexist) { DriveApp.getFileById(vexist).setContent(vblob.getDataAsString()); vfileId = vexist; }
      else { vfileId = DriveApp.createFile(vblob).getId(); props.setProperty('VEC_FILE_ID', vfileId); }
      return json_({ ok: true, vecFileId: vfileId, bytes: vblob.getDataAsString().length });
    }

    if (body.action === 'probeEmb' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      var pv2 = embed_('اختبار', props.getProperty('FREEMODEL_KEY'), String(body.model || 'text-embedding-3-small'), Number(body.dim || 512));
      return json_({ ok: !!pv2, len: pv2 ? pv2.length : 0, model: body.model || 'text-embedding-3-small', err: props.getProperty('EMB_LAST_ERR') || '' });
    }
    if (body.action === 'probeChat' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      var pk = props.getProperty('FREEMODEL_KEY');
      var pm = props.getProperty('FREEMODEL_MODEL') || 'deepseek-v4.1-flash-1017';
      var t1 = Date.now();
      var pr = UrlFetchApp.fetch('https://freemodel.in/v1/chat/completions', { method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + pk }, muteHttpExceptions: true, payload: JSON.stringify({ model: pm, messages: [{ role: 'user', content: String(body.q || 'قول تمام') }], max_tokens: 120 }) });
      return json_({ ok: pr.getResponseCode() === 200, code: pr.getResponseCode(), ms: Date.now() - t1, model: pm, body: pr.getContentText().slice(0, 300) });
    }
    if (body.action === 'probeGH' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      var ghk = props.getProperty('GITHUB_TOKEN');
      var ghm = String(body.model || props.getProperty('GITHUB_MODEL') || 'openai/gpt-4o-mini');
      var ghr = UrlFetchApp.fetch('https://models.github.ai/inference/chat/completions', {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { Authorization: 'Bearer ' + ghk, Accept: 'application/json' },
        payload: JSON.stringify({ model: ghm, messages: [{ role: 'user', content: String(body.q || 'say ok') }], max_tokens: 40 })
      });
      return json_({ ok: true, model: ghm, code: ghr.getResponseCode(), body: String(ghr.getContentText()).slice(0, 700) });
    }
    if (body.action === 'provs' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      return json_({ ok: true, day: provDay_(), providers: provReport_() });
    }
    if (body.action === 'probeProv' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      var pn = String(body.provider || 'github');
      var t0p = Date.now();
      var pg = callModels_(String(body.q || 'قل تمام في كلمة واحدة'), pn, 60);
      return json_({ ok: !!pg.text, provider: pn, ms: Date.now() - t0p, text: (pg.text || '').slice(0, 200), error: pg.error || '' });
    }
    if (body.action === 'setProps' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      var kv = body.kv || {};
      Object.keys(kv).forEach(function (k) { props.setProperty(String(k), String(kv[k])); });
      return json_({ ok: true, set: Object.keys(kv) });
    }
    if (body.action === 'buildVecStart' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'runBuildVec') ScriptApp.deleteTrigger(t); });
      props.setProperty('BUILDVEC_STATUS', 'scheduled');
      ScriptApp.newTrigger('runBuildVec').timeBased().after(3000).create();
      return json_({ ok: true, scheduled: true });
    }
    if (body.action === 'buildVecStatus' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      return json_({ ok: true, status: props.getProperty('BUILDVEC_STATUS') || 'none', vecFileId: props.getProperty('VEC_FILE_ID') || '' });
    }

    if (body.action === 'probeWeb' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      var qq = String(body.q || 'التربية العسكرية');
      var res = {};
      function tryFetch(name, url, opt) {
        var t0 = Date.now();
        try {
          var r = UrlFetchApp.fetch(url, opt || { muteHttpExceptions: true });
          var txt = r.getContentText() || '';
          res[name] = { code: r.getResponseCode(), ms: Date.now() - t0, len: txt.length, head: txt.slice(0, 160).replace(/\s+/g, ' ') };
        } catch (e) { res[name] = { err: String(e).slice(0, 120), ms: Date.now() - t0 }; }
      }
      tryFetch('wikipedia_ar', 'https://ar.wikipedia.org/w/api.php?action=query&list=search&srsearch=' + encodeURIComponent(qq) + '&srlimit=3&format=json&utf8=1', { muteHttpExceptions: true, headers: { 'User-Agent': 'AlgamlBot/1.0' } });
      tryFetch('wikipedia_en', 'https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=' + encodeURIComponent(qq) + '&srlimit=3&format=json&utf8=1', { muteHttpExceptions: true, headers: { 'User-Agent': 'AlgamlBot/1.0' } });
      tryFetch('ddg_lite', 'https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(qq), { muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36' } });
      tryFetch('ddg_html', 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(qq), { muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' } });
      tryFetch('ddg_api', 'https://api.duckduckgo.com/?q=' + encodeURIComponent(qq) + '&format=json&no_html=1');
      return json_({ ok: true, q: qq, res: res, wikiResults: webSearch_(qq, 3) });
    }
    if (body.action === 'idxBooks' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      var ib = props.getProperty('INDEX_FILE_ID');
      var ibf = DriveApp.getFileById(ib);
      var ibk = props.getProperty('INDEX_VER') || String(ibf.getLastUpdated().getTime());
      if (IDX_.k !== ibk) { IDX_.d = JSON.parse(ibf.getBlob().getDataAsString()); IDX_.k = ibk; }
      var ibm = (IDX_.d.booksMeta || []);
      return json_({ ok: true, n: (IDX_.d.flat || []).length, books: ibm.map(function (b) { return { book: b.book, subject: b.subject, kind: b.kind }; }) });
    }
    if (body.action === 'debugQ' && body.token && body.token === props.getProperty('APP_TOKEN')) {
      var idq = props.getProperty('INDEX_FILE_ID');
      var fq = DriveApp.getFileById(idq);
      var kq = props.getProperty('INDEX_VER') || String(fq.getLastUpdated().getTime());
      if (IDX_.k !== kq) { IDX_.d = JSON.parse(fq.getBlob().getDataAsString()); IDX_.k = kq; }
      var ix = IDX_.d;
      var tq = queryTerms_(String(body.q || ''));
      var bq = queryBigrams_(String(body.q || ''));
      return json_({ ok: true, terms: tq, bigrams: bq, n: (ix.flat || []).length,
        termPosts: tq.map(function (t) { return [t, (ix.post[t] || []).length, ix.idf[t] || 0]; }),
        bigPosts: bq.map(function (t) { return [t, (ix.post[t] || []).length, ix.idf[t] || 0]; }),
        rtop: retrieve_(String(body.q || ''), 3).map(function (c) { return [c.book, c.p, Math.round(c.score * 100) / 100]; }),
        flat1102: ((ix.flat || [])[1102] || {}).t ? String(ix.flat[1102].t).slice(0, 60) : 'none' });
    }

    var studentId = platformStudent_(body, props);
    if (!studentId) return json_({ ok: false, error: 'bad_token' });
    var q = String(body.q || '').trim();
    if (!q) return json_({ ok: false, error: 'empty_question' });
    // مواضيع متابعة جاهزة (التربية العسكرية / التكميلي): أولوية قبل أي تصنيف أو حصة
    var exAns = examAnswer_(q);
    if (exAns) return json_({ ok: true, answer: exAns, provider: 'exam', sources: [] });
    var tAns = topicAnswer_(q);
    if (tAns) return json_({ ok: true, answer: tAns, provider: 'topic', sources: [] });
    // provider: '' = auto (freemodel+groq بالتوازي) | 'groq' | 'freemodel' — بيستخدمه العميل في سباق الـ10 ثواني.
    var want = String(body.provider || '').toLowerCase();
    if (want !== 'groq' && want !== 'freemodel' && want !== 'openrouter' && want !== 'cloudflare') want = '';

    var sidKey = 'rl:sid:' + studentId + ':' + Math.floor(Date.now() / 60000);
    if (!body.fb) {
      var sidHits = Number(cacheRl.get(sidKey) || 0);
      if (sidHits >= 15) return json_({ ok: true, answer: busyMsg_(), provider: 'busy', sources: [], busy: true });
      cacheRl.put(sidKey, String(sidHits + 1), 120);
    }

    // 0) تحية أو كلام عادي أو سؤال عن المنصة: رد قصير من غير بحث ومن غير حصة
    var kind = classifyQ_(q);
    if (kind === 'greet' || kind === 'howru' || kind === 'thanks' || kind === 'bye' || kind === 'who' || kind === 'platform') {
      return json_({ ok: true, answer: smallTalk_(kind, q), provider: 'smalltalk', sources: [] });
    }
    if (kind === 'chat') {
      var chatPrompt = 'إنت «الجمل»، مساعد طلبة كلية الحقوق. الطالب كتبلك رسالة عادية مش سؤال دراسي. ' +
        'رد عليه طبيعي جدًا وبالعامية المصرية، ودود وقصير، ومتقولش «مش لاقي» ولا تتكلم عن كتب. ' +
        'لو الرسالة فيها رأي أو سؤال جدلي (زي «إيه رأيك في عقوبة الإعدام»): ادّي رأي متوازن في ٣ سطور (وجهة النظر اللي معاها واللي ضدها، وبعدين رأيك إنت بصراحة)، وبعدها سؤال واحد يفتح الكلام. ' +
        'متكتفيش بسؤال للطالب من غير ما تجاوب. ' +
        'ولو حسيت إنه بيحاول يسأل سؤال دراسي بس مش واضح، اسأله يوضّح.\n\nرسالة الطالب: ' + q;
      var chatGen = callModels_(chatPrompt, want, 400);
      var chatTxt = cleanAnswer_(chatGen.text || '');
      if (!chatTxt || chatTxt.length < 25) {
        var cg2 = callModels_(chatPrompt, 'cloudflare', 400);
        chatTxt = cleanAnswer_((cg2 && cg2.text) || '');
      }
      if (!chatTxt || chatTxt.length < 25) {
        // أسئلة الرأي: رد متوازن جاهز بدل «تحت أمرك».
        if (/(رايك|رأيك|تنصحني|بتفكر|وجهه نظرك|وجهة نظرك|تفتكر ايه)/.test(normalise_(q))) chatTxt = opinionFallback_(q);
      }
      return json_({ ok: true, answer: chatTxt || 'تحت أمرك، قوللي تحب نتكلم في إيه؟', provider: chatGen.provider || '', sources: [] });
    }

    var cache = CacheService.getScriptCache();

    // 0b) «مش فاهم» / «وضّح»: نفس السؤال اللي قبله بشرح أبسط — من غير ما نسأله قصده إيه.
    if (kind === 'again') {
      var lastq = cache.get('lastq:' + studentId) || '';
      if (lastq) {
        var rch = retrieveSemantic_(lastq, 6) || retrieve_(lastq, 6);
        if (rch.length) {
          var agen = askGemini_(lastq, expandChunks_(rch, 8), want, null, true);
          if (agen.text) {
            cache.put('lastq:' + studentId, lastq, 1800);
            memPut_(studentId, lastq, agen.text);
            return json_({ ok: true, answer: cleanAnswer_(agen.text), provider: agen.provider || '', sources: sourcesOf_(rch) });
          }
        }
      }
      var agen2 = callModels_('إنت «الجمل»، مساعد طلبة كلية الحقوق. الطالب بيقول إنه مش فاهم. ' +
        'لو فيه سؤال قبله في المحادثة، أعد شرحه أبسط: عامية مصرية، جمل قصيرة، خطوات مرقّمة، ومثال من الحياة. ' +
        'ولو مفيش، قولله بلطف: «قوللي إنت عايز تفهم أنهي جزء وأنا أشرحهولك خطوة خطوة». ومتقولش «مش لاقي».\n\nرسالة الطالب: ' + q, want, 700);
      return json_({ ok: true, answer: (agen2.text || 'قوللي إنت عايز تفهم أنهي جزء وأنا أشرحهولك خطوة خطوة.'), provider: agen2.provider || '', sources: [] });
    }

    // 1) cache: identical question anywhere on the platform is answered once
    var ck = 'v33:' + hash_(normQ_(q));
    var hit = cache.get(ck);
    if (hit) {
      var hp = hit.split('\u0001');
      var hs = null;
      try { hs = JSON.parse(hp[1] || 'null'); } catch (e2) {}
      return json_({ ok: true, answer: hp[0], cached: true, sources: hs || [] });
    }

    // 2) quota, atomically: two caps, per student and platform-wide
    // طلب fb (بديل السباق) بياخد حصة الطلب الأصلي اللي اتحجزت خلاص، مش حصة جديدة.
    var inqKey = 'inq:' + studentId + ':' + hash_(q.toLowerCase());
    var quota = (body.fb && cache.get(inqKey)) ? { allowed: true } : reserveQuota_(studentId);
    if (!quota.allowed) {
      return json_({ ok: true, answer: busyMsg_(), provider: 'busy', sources: [], busy: true });
    }
    cache.put(inqKey, '1', 180);

    // 2b2) سؤال تعريف مصطلح: التعريف من الكتاب حرفيًا + تبسيط
    askGemini_._mem = memBlock_(studentId);
    if (kind === 'define') {
      var term = termOf_(q) || q;
      var dch = retrieve_(term, 10);
      if (!dch.length) dch = retrieveSemantic_(term, 6) || [];
      if (dch && dch.length) dch = proximityBoost_(dch, term);
      if (!dch || !dch.length) {
        // مصطلح قانوني مش موجود في الكتب: بنقول الحقيقة. مصطلح عام: بنجاوب عادي من غير ما نذكر الكتب.
        var isMat = MATERIAL_.test(normalise_(q)) || !!subjectOfQ_(q);
        var np = 'إنت «الجمل»، مساعد طلبة كلية الحقوق. الطالب بيسأل عن معنى «' + term + '». ' +
          (isMat ? 'المصطلح ده مش موجود في كتب المنصة، فقول في أول سطر إنه مش في الكتب، وبعدها ' : '') +
          'اشرحه من معرفتك العامة في تلات سطور بالعامية المصرية + مثال قصير، ومتقولش إن الشرح ده من الكتاب.\n\nالمصطلح: ' + term;
        var ng = callModels_(np, want, 700);
        return json_({ ok: true, answer: cleanAnswer_(ng.text || 'مش متأكد من معناه دلوقتي — جرّب تسألني بطريقة تانية.'), provider: ng.provider || '', grounded: false, sources: [] });
      }
      var dg = defineAnswer_(term, expandChunks_(dch.slice(0, 4), 8), want);
      var dgSrc = sourcesOf_(dch);
      var dgTxt = cleanAnswer_(dg.text || '');
      if (!dgTxt || stripSrc_(dgTxt).length < 60) {
        // الموديل رجع فاضي: اقتباس من نص الكتاب نفسه بدل «مش لاقي تعريف».
        var dg2 = defineAnswer_(term, expandChunks_(dch.slice(0, 4), 8), 'cloudflare');
        var dg2t = dg2 && dg2.text ? cleanAnswer_(dg2.text) : '';
        dgTxt = (dg2t && stripSrc_(dg2t).length >= 60) ? dg2t : extractAnswer_(dch, dgSrc);
      }
      return json_({ ok: true, answer: dgSrc.length ? attachSource_(dgTxt, dgSrc) : dgTxt, provider: dg.provider || '', sources: dgSrc });
    }

    // 2c) سؤال عام بره مواد الكلية: رد زي أي شات بوت + بحث ويب لو متاح
    if (kind === 'general') {
      var web = webSearch_(q, 3);
      var webTxt = web.length ? ('\n\nمعلومات من الويب (اذكرها لو مفيدة واذكر المصدر بالرابط):\n' + web.map(function (w) { return '- ' + w.title + ': ' + w.snippet + ' (' + w.url + ')'; }).join('\n')) : '';
      var gp = PERSONA_ + memBlock_(studentId) + 'بترد على أي سؤال عام (ديني، رياضي، ثقافي، تقني، أي حاجة) زي أي مساعد محترم. ' +
        'رد بالعامية المصرية، واضح ومباشر، ومتقولش أبدًا «مش لاقي في كتب المنصة» — دي للأسئلة الدراسية بس. ' +
        'لو مش متأكد من معلومة حديثة قول إنك مش متأكد واقترح يتأكد من مصدر رسمي. ' +
        'أي سؤال عن أخبار أو أحداث جارية أو أسعار أو مواعيد أو مناصب: ممنوع تذكر أسماء أو تواريخ أو أرقام أو تفاصيل من معرفتك — قول في سطر واحد إنك مش متابع الأخبار اللحظية، ووجّهه للمصدر الرسمي (الموقع الرسمي أو البنك المركزي أو الجهة المعنية) وهو يتأكد بنفسه. ' +
        'متكتبش روابط بصيغة ماركداون.' + webTxt + '\n\nسؤال الطالب: ' + q;
      var gg = callModels_(gp, want, 900);
      var gTxt = cleanAnswer_(gg.text || '');
      if (!gTxt || gTxt.length < 25) {
        var gg2 = callModels_(gp, 'cloudflare', 900);
        gTxt = cleanAnswer_((gg2 && gg2.text) || '');
      }
      if (!gTxt || gTxt.length < 25) {
        // نصايح/رأي: رد مفيد جاهز بدل «مش متأكد».
        if (/(تنصحني|رايك|رأيك|بتفكر|ازاي اذاكر|ازاى اذاكر|ابدأ منين|ابدا منين)/.test(normalise_(q))) {
          gTxt = 'مش هقدر أديك رأي جاهز من غير ما أعرف وضعك، بس دي أكتر حاجة بتفرق:\n' +
            '1) حدد اللي ناقصك بالظبط (فهم ولا حفظ ولا وقت).\n' +
            '2) ذاكر بالمحاضرة مش بالكتاب كله: كل محاضرة = صفح من الكتاب، واقفل كل صفحة بسؤالين.\n' +
            '3) راجع قبل الامتحان بيومين بس، وراجع الأسئلة اللي غلطت فيها مش اللي عارفها.\n' +
            'قوللي إنت في أنهي مادة وكام يوم فاضلك، وأنا أعملك خطة بالأرقام.';
        }
      }
      return json_({ ok: true, answer: gTxt || 'مش متأكد من الإجابة دي دلوقتي — جرّب تسألني بطريقة تانية.', provider: gg.provider || '', sources: web.map(function (w) { return { book: w.title, page: null, url: w.url, kind: 'web' }; }), grounded: false });
    }

    // 3) retrieval from the prepared index (server-side, so cancelled text is absent)
    //    لو الطالب طلب تلخيص «من صفحة كذا لصفحة كذا» بنجيب الصفحات نفسها مش أفضل المقاطع.
    var sumRng = summaryRange_(q);
    var chunks = sumRng ? rangeChunks_(sumRng, q) : [];
    if (!chunks.length) chunks = retrieve_(q, 12);
    if (!chunks.length) {
      var semCh = retrieveSemantic_(q, 6) || [];
      var aw = queryWords_(q);
      chunks = semCh.filter(function (c) {
        var nt = normalise_(c.t || '') + ' ' + normalise_(c.heading || '');
        return aw.some(function (t) { return nt.indexOf(t) > -1; });
      });
    }
    // ترتيب بالقرب: المقطع اللي فيه «أركان» جنب «البيع» أولى من مقطع فيه الكلمتين في صفحتين مختلفين.
    if (chunks.length) chunks = proximityBoost_(chunks, q);
    // لو المقطع جزء من موضوع، نوسّع للموضوع كله (نفس الكتاب + الصفحات اللي حواليه) بدل ما نجاوب من نص مبتور.
    if (chunks.length && !sumRng) chunks = expandChunks_(chunks, 6);
    if (!chunks.length) {
      return json_({ ok: true, answer: missAnswer_(q, LAST_NEAR_), provider: 'miss', grounded: false, sources: [] });
    }

    // 4) one model call, grounded strictly
    var gen = askGemini_(q, chunks, want, sumRng);
    var answer = gen.text;
    // لو الإجابة فيها رقم مادة مش موجود في المقاطع، يبقى دي معرفة عامة مش من الكتب.
    if (answer && !sumRng) {
      var ctxNums = latinDigits_(chunks.map(function (c) { return String(c.t || ''); }).join(' '));
      var badCite = function (txt) {
        var m = latinDigits_(txt).match(/الماد(?:ة|ه)\s*\d{1,4}/g) || [];
        for (var i2 = 0; i2 < m.length; i2++) {
          var num = m[i2].replace(/[^0-9]/g, '');
          if (num && ctxNums.indexOf(num) < 0) return true;
        }
        return false;
      };
      if (badCite(answer)) {
        var trimmed = dropBadCite_(answer, ctxNums);
        if (trimmed && trimmed.length >= 120 && !badCite(trimmed)) { answer = trimmed; gen.text = trimmed; }
        else {
          var strictGen = askGemini_(q + ' (اكتب أرقام المواد اللي في النص بس، ومتكتبش رقم مادة مش موجودة في النص)', chunks, want, sumRng);
          if (strictGen && strictGen.text && !badCite(strictGen.text)) { gen = strictGen; answer = strictGen.text; }
          else { return json_({ ok: true, answer: missAnswer_(q, LAST_NEAR_), provider: 'miss', grounded: false, sources: [] }); }
        }
      }
    }
    // لو الإجابة طلعت عامة (المقطع مش خاص بالموضوع)، ندور تاني بالاسم المجرد ونعيد التوليد.
    if (answer && isGeneric_(answer) && !sumRng) {
      var nouns = distinctiveNouns_(q);
      if (nouns.length) {
        var alt = retrieve_(nouns.join(' '), 12) || [];
        // المقطع لازم يكون فعلاً عن الكلمة المميزة (تكرار مرتين على الأقل)، مش مجرد ذكر عابر.
        var scored = alt.map(function (c) {
          var tt = normalise_(c.t || '');
          var hits = 0;
          nouns.forEach(function (n) { hits += tokenCount_(tt, n); });
          c._noun = hits;
          return c;
        }).filter(function (c) { return c._noun >= 2; });
        scored.sort(function (a, b) { return b._noun - a._noun; });
        var hitNoun = scored.slice(0, 4);
        if (hitNoun.length) {
          var altGen = askGemini_(q + ' (ركّز على: ' + nouns.join(' ') + ')', expandChunks_(hitNoun, 8), want, null);
          if (altGen && altGen.text && !isGeneric_(altGen.text) && !/مش لاقي ده في كتب/.test(altGen.text)) {
            gen = altGen; answer = altGen.text; chunks = hitNoun;
          }
        }
      }
      if (answer && isGeneric_(answer)) {
        return json_({ ok: true, answer: 'مش لاقي الجزء ده بالنص ده في الكتب، بس أقدر أساعدك: وضّح لي أنهي نقطة بالتحديد في «' + q + '» (مثلاً الأركان، أو الشروط، أو الآثار) وأنا أدوّر تاني.', provider: gen.provider || '', grounded: false, sources: sourcesOf_(chunks) });
      }
    }

    // لو الموديل قال «مش لاقي» رغم إن فيه مقاطع متجبّة، نعيد مرة واحدة بطلب صريح، وبعدها رد توضيحي.
    if (answer && /مش لاقي ده في كتب/.test(answer)) {
      var retry = askGemini_('من فضلك جاوب على السؤال ده من المقاطع الموجودة (متكتبش إنك مش لاقي): ' + q, chunks, want, sumRng);
      if (retry && retry.text && !/مش لاقي ده في كتب/.test(retry.text)) { gen = retry; answer = retry.text; }
      else {
        return json_({ ok: true, answer: 'مش لاقي الجزء ده بالظبط بالنص ده في الكتب، بس أقدر أساعدك لو وضّحت: تقصد أنهي نقطة بالتحديد في «' + q + '»؟ ولو تحب أدوّر باسم المادة أو رقم الصفحة.', provider: gen.provider || '', grounded: false, sources: sourcesOf_(chunks) });
      }
    }
    answer = cleanAnswer_(answer);
    var finalSrc = sourcesOf_(chunks);
    // مفيش مقطع مقتبس منه = مفيش سطر مصدر = الإجابة مش مسموحة.
    if (!finalSrc.length) {
      return json_({ ok: true, answer: missAnswer_(q, LAST_NEAR_), provider: 'miss', grounded: false, sources: [] });
    }
    // موديل رجع فاضي أو سطر مصدر بس: نجرب مرة واحدة على مزود تاني، وإلا «مش لاقي» (ممنوع إجابة فاضية).
    var bodyChk = stripSrc_(answer);
    if (!bodyChk || bodyChk.length < 80) {
      var g2 = askGemini_(q, chunks, 'cloudflare', sumRng);
      var g2t = g2 && g2.text ? cleanAnswer_(g2.text) : '';
      if (g2t && stripSrc_(g2t).length >= 80) { gen = g2; answer = g2t; }
      else {
        // الموديل رجع فاضي مرتين: بنجاوب من نص الكتاب نفسه (اقتباس) بدل «مش لاقي» أو إجابة فاضية.
        return json_({ ok: true, answer: extractAnswer_(chunks, finalSrc), provider: 'extract', grounded: true, sources: finalSrc });
      }
    }
    answer = attachSource_(answer, finalSrc);
    if (answer) { cache.put('lastq:' + studentId, q, 1800); memPut_(studentId, q, answer); }
    // إجابة مقطوعة (مفيهاش سطر المصدر) مش تتخزن — كانت بتفضل ٦ ساعات ناقصة للكل.
    var looksWhole = !!(answer && /المصدر/.test(answer) && !isGeneric_(answer));
    if (answer && looksWhole && !gen.noCache) cache.put(ck, answer + '\u0001' + JSON.stringify(sourcesOf_(chunks)), CACHE_SECONDS);
    return json_({ ok: true, answer: answer, provider: gen.provider || '', geminiError: answer ? undefined : gen.error, sources: sourcesOf_(chunks) });
  } catch (err) {
    return json_({ ok: false, error: 'server', detail: String(err).slice(0, 200) });
  }
}

function doGetInner(e) {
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
  // مفتاح الصفحة العام: بيسمح بس بالأسئلة العادية (بالحدود اليومية)، ومش بيفتح أي أداة إدارة.
  var pageKey = props.getProperty('PAGE_KEY');
  if (pageKey && body.pageKey && String(body.pageKey) === pageKey) {
    return 'pv:' + (String(body.studentId || 'anon').slice(0, 30) || 'anon');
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
    if (all.platform >= cap) return { allowed: false };
    if (per > 0 && used >= per) return { allowed: false };
    if (isNew && Object.keys(all.students).length >= maxSessions) return { allowed: false };
    all.platform++;
    all.students[studentId] = used + 1;
    props.setProperty('USAGE_' + day, JSON.stringify(all));
    return { allowed: true, left: per - used - 1 };
  } finally {
    lock.releaseLock();
  }
}

/** بناء فهرس المتجهات جوه السيرفر (المفتاح ما يطلعش بره). */
function buildVec_() {
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty('FREEMODEL_KEY');
  if (!key) { props.setProperty('BUILDVEC_STATUS', 'no_key'); return; }
  var index = JSON.parse(DriveApp.getFileById(props.getProperty('INDEX_FILE_ID')).getBlob().getDataAsString());
  var flat = index.flat || [];
  var dim = Number(props.getProperty('EMB_DIM') || 512);
  var model = props.getProperty('EMB_MODEL') || 'text-embedding-3-small';
  var out = [], i, j;
  var t0 = Date.now();
  for (i = 0; i < flat.length; i += 96) {
    if (Date.now() - t0 > 270000) { props.setProperty('BUILDVEC_STATUS', 'timeout at ' + i + '/' + flat.length); return; }
    var batch = [];
    for (j = i; j < Math.min(i + 96, flat.length); j++) batch.push((flat[j].h + ' ' + flat[j].t).slice(0, 600));
    var res = UrlFetchApp.fetch('https://freemodel.in/v1/embeddings', {
      method: 'post', contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + key }, muteHttpExceptions: true,
      payload: JSON.stringify({ model: model, input: batch, dimensions: dim })
    });
    if (res.getResponseCode() !== 200) {
      props.setProperty('BUILDVEC_STATUS', 'error http ' + res.getResponseCode() + ' at ' + i + ' :: ' + res.getContentText().slice(0, 140));
      return;
    }
    var data = (JSON.parse(res.getContentText()).data) || [];
    if (data.length !== batch.length) { props.setProperty('BUILDVEC_STATUS', 'error count ' + data.length + '/' + batch.length + ' at ' + i); return; }
    for (var d = 0; d < data.length; d++) {
      var v = data[d].embedding || [], s = 0, q;
      for (q = 0; q < v.length; q++) s += v[q] * v[q];
      s = Math.sqrt(s) || 1;
      for (q = 0; q < v.length; q++) { var x = Math.round(v[q] / s * 127); if (x > 127) x = 127; if (x < -127) x = -127; out.push(x & 0xFF); }
    }
    props.setProperty('BUILDVEC_STATUS', 'running ' + Math.min(i + 96, flat.length) + '/' + flat.length);
    Utilities.sleep(2100);
  }
  var payload = JSON.stringify({ model: model, dim: dim, n: flat.length, b64: Utilities.base64Encode(out) });
  var existing = props.getProperty('VEC_FILE_ID');
  if (existing) DriveApp.getFileById(existing).setContent(payload);
  else { var f = DriveApp.createFile('vectors.json', payload, 'application/json'); props.setProperty('VEC_FILE_ID', f.getId()); }
  props.setProperty('BUILDVEC_STATUS', 'done n=' + flat.length + ' dim=' + dim + ' chars=' + payload.length);
}

function runBuildVec() {
  try { buildVec_(); } catch (e) { PropertiesService.getScriptProperties().setProperty('BUILDVEC_STATUS', 'error ' + String(e).slice(0, 160)); }
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'runBuildVec') ScriptApp.deleteTrigger(t); });
}

/** بحث دلالي: متجهات محفوظة في درايف + متجه للسؤال من freemodel. بيرجع null لو أي حاجة ناقصة. */
var VEC_ = { k: 0, d: null };

function embed_(text, key, model, dims) {
  var props = PropertiesService.getScriptProperties();
  var jina = props.getProperty('JINA_KEY');
  var url, payload, auth;
  if (jina) {
    url = 'https://api.jina.ai/v1/embeddings';
    auth = 'Bearer ' + jina;
    payload = { model: props.getProperty('EMB_MODEL_JINA') || 'jina-embeddings-v3', input: [String(text).slice(0, 2000)], task: 'retrieval.query' };
  } else {
    var fmk = props.getProperty('FREEMODEL_KEY');
    url = 'https://freemodel.in/v1/embeddings';
    auth = 'Bearer ' + (fmk || '');
    payload = { model: model || 'text-embedding-3-small', input: [String(text).slice(0, 2000)], dimensions: dims || 512 };
  }
  var res = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', headers: { Authorization: auth }, muteHttpExceptions: true, payload: JSON.stringify(payload) });
  if (res.getResponseCode() !== 200) {
    props.setProperty('EMB_LAST_ERR', 'HTTP ' + res.getResponseCode() + ' :: ' + res.getContentText().slice(0, 220));
    return null;
  }
  var j = JSON.parse(res.getContentText());
  var v = (((j.data || [])[0] || {}).embedding) || null;
  props.setProperty('EMB_LAST_ERR', v ? 'ok len=' + v.length : 'no_embedding');
  return v && v.length ? v : null;
}

function embedBatch_(texts) {
  var props = PropertiesService.getScriptProperties();
  var jina = props.getProperty('JINA_KEY');
  var url, payload, auth;
  if (jina) {
    url = 'https://api.jina.ai/v1/embeddings';
    auth = 'Bearer ' + jina;
    payload = { model: props.getProperty('EMB_MODEL_JINA') || 'jina-embeddings-v3', input: texts, task: 'retrieval.passage' };
  } else {
    var fmk = props.getProperty('FREEMODEL_KEY');
    url = 'https://freemodel.in/v1/embeddings';
    auth = 'Bearer ' + (fmk || '');
    payload = { model: props.getProperty('EMB_MODEL') || 'text-embedding-3-small', input: texts, dimensions: Number(props.getProperty('EMB_DIM') || 512) };
  }
  var res = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', headers: { Authorization: auth }, muteHttpExceptions: true, payload: JSON.stringify(payload) });
  if (res.getResponseCode() !== 200) { props.setProperty('BUILDVEC_STATUS', 'error http ' + res.getResponseCode() + ' :: ' + res.getContentText().slice(0, 140)); return null; }
  var data = (JSON.parse(res.getContentText()).data) || [];
  return data.length === texts.length ? data : null;
}

function unitVec_(v) {
  var s = 0, i;
  for (i = 0; i < v.length; i++) s += v[i] * v[i];
  s = Math.sqrt(s) || 1;
  var out = [];
  for (i = 0; i < v.length; i++) out.push(v[i] / s);
  return out;
}

function retrieveSemantic_(q, k) {
  var props = PropertiesService.getScriptProperties();
  var vid = props.getProperty('VEC_FILE_ID');
  var fmKey = props.getProperty('FREEMODEL_KEY');
  if (!vid || !fmKey) return null;
  try {
    var id = props.getProperty('INDEX_FILE_ID');
    var idxFile = DriveApp.getFileById(id);
    var idxKey = props.getProperty('INDEX_VER') || String(idxFile.getLastUpdated().getTime());
    if (IDX_.k !== idxKey) { IDX_.d = JSON.parse(idxFile.getBlob().getDataAsString()); IDX_.k = idxKey; }
    var index = IDX_.d;
    if (!index.flat) return null;
    var vf = DriveApp.getFileById(vid);
    var vKey = vf.getLastUpdated().getTime();
    if (VEC_.k !== vKey) { VEC_.d = JSON.parse(vf.getBlob().getDataAsString()); VEC_.k = vKey; }
    var V = VEC_.d;
    if (!V || V.n !== index.flat.length) return null;
    var qv = embed_(q, fmKey, V.model, V.dim);
    if (!qv) return null;
    var qn = unitVec_(qv), dim = V.dim, bin = Utilities.base64Decode(V.b64), bm = index.booksMeta || [];
    var best = [];
    for (var i = 0; i < V.n; i++) {
      var s = 0, off = i * dim;
      for (var j = 0; j < dim; j++) { var b = bin[off + j]; s += (b > 127 ? b - 256 : b) * qn[j]; }
      best.push([s, i]);
    }
    best.sort(function (a, b) { return b[0] - a[0]; });
    var out = [], per = {};
    for (var t = 0; t < best.length && out.length < k; t++) {
      var c = index.flat[best[t][1]];
      if (!c) continue;
      var m = bm[c.b] || {};
      var bk = m.book || '?';
      if ((per[bk] || 0) >= 2) continue;
      per[bk] = (per[bk] || 0) + 1;
      out.push({ score: Math.round(best[t][0] * 100) / 100, b: c.b, i: best[t][1], subject: m.subject, book: m.book, kind: m.kind || 'book', heading: c.h, p: c.p, t: c.t });
    }
    return out.length ? out : null;
  } catch (err) {
    return null;
  }
}

/** Retrieval: unigrams + bigrams over a postings index, parsed once per instance. */
var IDX_ = { k: 0, d: null };
var SYN_ = {
  'اركان': ['شروط', 'عناصر', 'مقومات'], 'شروط': ['اركان', 'عناصر'], 'عناصر': ['اركان', 'شروط'],
  'عقد': ['تعاقد', 'التزام', 'اتفاق'], 'بيع': ['مبيع', 'مشتري', 'بائع'],
  'جريمه': ['جنايه', 'جنحه', 'مخالفه'], 'بطلان': ['عدم', 'فساد', 'انعدام'],
  'فسخ': ['انحلال', 'تفسيخ', 'انهاء'], 'رضا': ['تراضي', 'ايجاب', 'قبول'],
  'تعويض': ['ضرر', 'مسؤوليه', 'ضمان'], 'مسؤوليه': ['تعويض', 'ضرر'],
  'نكاح': ['زواج', 'زوجيه'], 'زواج': ['نكاح'], 'طلاق': ['تفريق', 'فسخ'],
  'ارث': ['ميراث', 'تركه'], 'شرط': ['شروط', 'بند'],
  'دليل': ['اثبات', 'بينه'], 'اثبات': ['دليل', 'بينه'], 'شهاده': ['شاهد', 'شهود'],
  'ميزانيه': ['ميزان', 'المدفوعات'], 'ميزان': ['المدفوعات', 'الميزان'],
  'معاينه': ['خبره', 'انتقال', 'محضر'], 'خبره': ['معاينه', 'خبير', 'تقرير'],
  'حجه': ['دليل', 'اثبات'], 'قرينه': ['دليل', 'اثبات', 'حجه'],
  'اقرار': ['اعتراف', 'اثبات'], 'يمين': ['حلف', 'اثبات', 'دليل'],
  'جريمه': ['جنايه', 'جنحه', 'مخالفه'], 'عقوبه': ['جزاء', 'جريمه'],
  'اداري': ['اداره', 'قرار', 'الغاء'], 'قرار': ['اداري', 'الغاء', 'طعن'],
  'مسؤليه': ['تعويض', 'ضرر', 'تقصير'], 'ضرر': ['تعويض', 'مسؤليه']
};

var STOP_ = ('ايه ازاي ممكن يعني فيه فيها ده دي دا هو هي كان كانت اللي عن من في على الى الي او و لكن كمان شرح اشرح ليه لماذا متى امتى').split(' ');
// مرادفات: الطالب بيكتب المصطلح بشكل والكتاب بشكل تاني (مثال: «ميزانية» وهو قاصد ميزان المدفوعات).

function queryTerms_(q) {
  var set = {}, out = [];
  normalise_(q).split(/\s+/).forEach(function (w) {
    if (w.length < 3 || STOP_.indexOf(w) > -1) return;
    [w, (w.indexOf('ال') === 0 && w.length > 4) ? w.slice(2) : '', (w.indexOf('و') === 0 && w.length > 4) ? w.slice(1) : ''].forEach(function (t) {
      if (t && !set[t]) { set[t] = 1; out.push(t); }
    });
    (SYN_[w] || []).forEach(function (t) { if (!set[t]) { set[t] = 1; out.push(t); } });
  });
  return out;
}

function canonWord_(w) {
  if (w.length > 4 && w.charAt(0) === '\u0648') w = w.slice(1);
  if (w.length > 4 && w.indexOf('\u0627\u0644') === 0) w = w.slice(2);
  return w;
}

function queryBigrams_(q) {
  var ws = normalise_(q).split(/\s+/).filter(function (w) { return w.length >= 3; }).map(canonWord_);
  var out = [];
  for (var i = 0; i + 1 < ws.length; i++) out.push(ws[i] + ' ' + ws[i + 1]);
  return out;
}

// «لخّص من صفحة 10 لصفحة 20» — بنحدد النطاق والكتاب.
function summaryRange_(q) {
  var t = String(q || '');
  if (!/لخّص|لخص|تلخيص|ملخص/.test(t)) return null;
  var m = t.match(/من\s*(?:ص(?:فحة|فحه)?\s*)?(\d{1,3})\s*(?:ل|إلى|الي|حتى)\s*(?:ص(?:فحة|فحه)?\s*)?(\d{1,3})/);
  if (!m) return null;
  var a = Number(m[1]), b = Number(m[2]);
  if (!(a > 0) || b < a) return null;
  return { from: a, to: Math.min(b, a + 60), q: t };
}

// بجيب مقاطع الكتاب في نطاق الصفحات بالترتيب (مش بالترتيب بالسكور).
function rangeChunks_(rng, q) {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('INDEX_FILE_ID');
  if (!id) return [];
  var file = DriveApp.getFileById(id);
  var key = props.getProperty('INDEX_VER') || String(file.getLastUpdated().getTime());
  if (IDX_.k !== key) { IDX_.d = JSON.parse(file.getBlob().getDataAsString()); IDX_.k = key; }
  var index = IDX_.d, bm = index.booksMeta || [], flat = index.flat || [];
  var qn = normalise_(q), bi = -1, best = 0;
  for (var i = 0; i < bm.length; i++) {
    var nm = normalise_(bm[i].book || '');
    if (nm && qn.indexOf(nm) > -1 && nm.length > best) { best = nm.length; bi = i; }
  }
  if (bi < 0) return []; // من غير اسم كتاب مش هنعرف نلخّص أنهي كتاب
  var out = [];
  for (var j = 0; j < flat.length; j++) {
    var c = flat[j];
    if (c.b !== bi || c.p < rng.from || c.p > rng.to) continue;
    var m = bm[c.b] || {};
    out.push({ score: 10, b: c.b, i: j, subject: m.subject, book: m.book, kind: m.kind || 'book', heading: c.h, p: c.p, t: c.t });
  }
  out.sort(function (x, y) { return x.p - y.p; });
  if (out.length > 40) {
    var step = out.length / 40, slim = [];
    for (var s2 = 0; s2 < 40; s2++) slim.push(out[Math.floor(s2 * step)]);
    out = slim;
  }
  return out;
}

// سطر المصدر النهائي بيتكتب هنا من المقاطع نفسها، مش من الموديل (الموديل كان بيألّف كتب وصفحات).
function srcLine_(src) {
  var seen = {}, parts = [];
  (src || []).forEach(function (s) {
    if (parts.length >= 2) return;
    var b = String((s && s.book) || '').replace(/[—–-]\s*ص\s*[0-9٠-٩]+\s*$/, '').trim();
    var pg = (s && s.p != null && s.p !== '') ? s.p : ((s && s.page != null && s.page !== '') ? s.page : null);
    if (!b || pg == null) return;
    var k = b + '|' + pg;
    if (seen[k]) return;
    seen[k] = 1;
    parts.push(b + ' — ص ' + pg);
  });
  return parts.length ? ('المصدر: ' + parts.join('؛ ')) : '';
}
function stripSrc_(t) {
  var out = [];
  String(t || '').split('\n').forEach(function (ln) {
    var l = String(ln).trim();
    if (!l) { out.push(''); return; }
    if (/^[•\-\*\s]*\[?\s*(?:المصدر|المصادر|المرجع)\s*:/.test(l)) return;
    var cut = l.search(/(?:^|\s)(?:المصدر|المصادر)\s*:/);
    if (cut > 0) l = l.slice(0, cut).replace(/[\s؛,]+$/, '').trim();
    if (!l) return;
    l = l.replace(/\(\s*المصدر\s*:[^)]{0,180}\)/g, '')
         .replace(/\[\s*[^\]]{0,180}—\s*ص\s*[0-9٠-٩]+[^\]]{0,40}\]/g, '')
         .replace(/\(\s*[^)]{0,180}—\s*ص\s*[0-9٠-٩]+[^)]{0,60}\)/g, '')
         .replace(/\s{2,}/g, ' ').trim();
    if (l) out.push(l);
  });
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
// لو الموديل كتب رقم مادة مش موجود في المقاطع، بنشيل الجملة دي بس بدل ما نرمي الإجابة كلها.
function dropBadCite_(txt, ctxNums) {
  var segs = String(txt || '').match(/[^.؟!\n]+[.؟!\n]*/g) || [];
  var keep = segs.filter(function (sg) {
    var m = latinDigits_(sg).match(/الماد(?:ة|ه)\s*\d{1,4}/g) || [];
    for (var i = 0; i < m.length; i++) {
      var n = m[i].replace(/[^0-9]/g, '');
      if (n && ctxNums.indexOf(n) < 0) return false;
    }
    return true;
  });
  return keep.join('').replace(/\n{3,}/g, '\n\n').trim();
}
// خطة أخيرة: اقتباس من أول مقطع بدل ما نرجع فاضي (المصدر موجود والكتب موجودة).
function extractAnswer_(chunks, src) {
  var c = (chunks || [])[0];
  var t = String((c && c.t) || '').replace(/\s+/g, ' ').trim();
  var sents = t.match(/[^.؟!\n]+[.؟!\n]*/g) || [];
  var body = sents.slice(0, 3).join('').trim();
  if (body.length > 420) body = body.slice(0, 420).trim() + '…';
  if (!body) return srcLine_(src);
  return 'من الكتاب: ' + body + '\n' + srcLine_(src);
}
// سؤال رأي والموديل رجع فاضي: نعرض الرأيين ونقفل بسؤال، من غير ما ننسب رأي لنفسنا.
function opinionFallback_(q) {
  return 'السؤال ده فيه رأيان، ومش هقولك رأيي كأنه إجابة صح:\n' +
    '• اللي مع الاتجاه ده: فيه اعتبارات بتدعمه، زي حماية المجتمع وردع اللي بيهدد غيره، وإن فيه حالات تستاهل رد فعل قوي.\n' +
    '• اللي ضده: وفيه اعتبارات بتدعم العكس، زي حقوق الفرد، وخطر الغلط اللي ميتصلحش لو اتنفذ حكم في غير محله، وإن العقوبات البديلة بتحقق نفس الهدف.\n' +
    'إنت شايف إيه؟ ولو قولتلي المادة أو الحالة اللي بتفكر فيها، أقدر أوريك النصوص اللي بتتكلم عنها في كتبك.';
}
function attachSource_(t, src) {
  var body = stripSrc_(t), line = srcLine_(src);
  if (!line) return body;
  return body ? (body + '\n' + line) : line;
}

// سطر المصادر: صفحة رقمية دايمًا، من غير تكرار، ومفيش أي مقطع من غير صفحة (ممنوع «undefined»).
function sourcesOf_(chunks) {
  var seen = {}, out = [];
  (chunks || []).forEach(function (c) {
    if (out.length >= 2) return;
    var pg = (c && c.p != null && c.p !== '') ? c.p : ((c && c.page != null && c.page !== '') ? c.page : null);
    if (pg == null) return;
    if (c.score != null && Number(c.score) < MIN_TOP_ * 0.4) return;   // سياق بس، مش مصدر
    var key = String(c.book) + '|' + String(pg);
    if (seen[key]) return;
    seen[key] = 1;
    out.push({ subject: c.subject, book: displayBook_(c.book, c.subject), kind: c.kind, heading: c.heading, page: pg, p: pg, from: pg, pages: pg });
  });
  return out;
}

// توسيع السياق: ضيف الصفحات اللي حوالين المقطع من نفس الكتاب لحد ما الموضوع يبقى كامل.
function expandChunks_(chunks, maxN) {
  var limit = Number(maxN) || 10;
  if (!chunks || !chunks.length) return chunks || [];
  var index = IDX_.d;
  if (!index || !index.flat) return chunks;
  var have = {};
  chunks.forEach(function (c) { have[String(c.book) + '|' + c.p] = 1; });
  var extra = [];
  chunks.forEach(function (c) {
    if (extra.length + chunks.length >= limit) return;
    if (c.p == null) return;
    var p0 = Number(c.p);
    [-1, 1].forEach(function (d) {
      var p = p0 + d;
      if (extra.length + chunks.length >= limit) return;
      var key = String(c.book) + '|' + p;
      if (have[key]) return;
      have[key] = 1;
      for (var i = 0; i < index.flat.length; i++) {
        var f = index.flat[i];
        if (f && f.p === p && String(f.b) === String(c.b)) {
          extra.push({ score: (c.score || 0) - 0.5, b: c.b, i: i, subject: c.subject, book: c.book, kind: c.kind, heading: f.h, p: p, t: f.t });
          break;
        }
      }
    });
  });
  return chunks.concat(extra).sort(function (a, b) { return (b.score || 0) - (a.score || 0); });
}

// أقل سكور مقبول: تحته مفيش إجابة موثوقة، وبنقول «مش لاقي» + أقرب ٣ عناوين.
var MIN_TOP_ = 4.0;
var LAST_NEAR_ = [];

// كلمات سؤال الطالب نفسها (من غير مرادفات) — دي اللي بنختار منها الكلمة المميزة.
function queryWords_(q) {
  var out = [], set = {};
  normalise_(q).split(/\s+/).forEach(function (w) {
    if (w.length < 3 || STOP_.indexOf(w) > -1) return;
    [w, canonWord_(w)].forEach(function (t) {
      if (t && t.length >= 3 && !set[t]) { set[t] = 1; out.push(t); }
    });
  });
  return out;
}

function retrieve_(q, k) {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('INDEX_FILE_ID');
  if (!id) return [];
  var file = DriveApp.getFileById(id);
  var key = props.getProperty('INDEX_VER') || String(file.getLastUpdated().getTime());
  if (IDX_.k !== key) { IDX_.d = JSON.parse(file.getBlob().getDataAsString()); IDX_.k = key; }
  var index = IDX_.d;
  var terms = queryTerms_(q);
  if (!terms.length) return [];
  var bm = index.booksMeta || [];

  if (!index.flat || !index.post) {
    var list0 = [];
    (index.books || []).forEach(function (b) {
      (b.sections || []).forEach(function (sec) {
        (sec.passages || []).forEach(function (ps) {
          var hay = normalise_(sec.heading + ' ' + ps.t), sc = 0;
          terms.forEach(function (t) { if (hay.indexOf(t) > -1) sc++; });
          if (sc) list0.push({ score: sc * 5, b: -1, i: -1, subject: b.subject, book: b.book, kind: b.kind || 'book', heading: sec.heading, p: ps.p, t: ps.t });
        });
      });
    });
    list0.sort(function (a, b) { return b.score - a.score; });
    LAST_NEAR_ = list0.slice(0, 6);
    return list0.slice(0, k);
  }

  var post = index.post, idf = index.idf || {}, flat = index.flat, N = flat.length || 1;

  // الكلمة اللي السؤال متوقف عليها: أندر كلمة في سؤال الطالب نفسه (مش المرادفات).
  // مقطع من غير الكلمة دي مش إجابة، مهما كان فيه كلمات عامة زي «شروط» و«صحة».
  var qw = queryWords_(q), anchors = [];
  qw.forEach(function (t) {
    var df = (post[t] || []).length;
    if (df > 0 && df <= Math.max(6, N * 0.02)) anchors.push({ t: t, df: df, idf: Number(idf[t] || 1) });
  });
  anchors.sort(function (a, b) { return b.idf - a.idf; });
  if (!anchors.length) {
    qw.forEach(function (t) {
      var df = (post[t] || []).length;
      if (df > 0) anchors.push({ t: t, df: df, idf: Number(idf[t] || 1) });
    });
    anchors.sort(function (a, b) { return b.idf - a.idf; });
    anchors = anchors.slice(0, 2);
  }
  if (!anchors.length) { LAST_NEAR_ = []; return []; }

  // كلمة في السؤال مش موجودة في الفهرس خالص وملهاش مرادف موجود = الكتب مش بتغطي الموضوع.
  var unknown = [];
  qw.forEach(function (t) {
    if (t.length < 4 || GENERIC_.indexOf(t) > -1) return;
    if ((post[t] || []).length) return;
    var syn = SYN_[t] || [];
    for (var i = 0; i < syn.length; i++) { if ((post[syn[i]] || []).length) return; }
    unknown.push(t);
  });
  var forceMiss = unknown.length > 0;   // بنحسب أقرب العناوين برضه، بس مش بنجاوب

  var anchorSet = {};
  anchors.forEach(function (a) { anchorSet[a.t] = 1; });
  var cand = {};
  anchors.forEach(function (a) { (post[a.t] || []).forEach(function (ci) { cand[ci] = 1; }); });

  var bigrams = queryBigrams_(q), nq = normalise_(q), list = [];
  var xterms = expandTerms_(q);
  xterms.forEach(function (t) { (post[t] || []).forEach(function (ci) { cand[ci] = 1; }); });
  Object.keys(cand).forEach(function (ci) {
    var c = flat[Number(ci)];
    if (!c) return;
    var m = bm[c.b] || {};
    if (String(c.t || '').length < 120) return;      // صفحة عنوان/غلاف مش إجابة
    var nt = normalise_(c.t || ''), nh = normalise_(c.h || '');
    var sc = 0, hits = 0;
    anchors.forEach(function (a) {
      var h = tokenCount_(nt, a.t);
      if (h) { hits++; sc += a.idf * (1 + 0.4 * Math.min(h, 4)); }
      if (nh.indexOf(a.t) > -1) sc += 0.6 * a.idf;   // الكلمة في العنوان = وزن أعلى
    });
    if (!hits) return;
    terms.forEach(function (t) {
      if (anchorSet[t]) return;
      if (tokenCount_(nt, t)) sc += 0.25 * Number(idf[t] || 0);
    });
    bigrams.forEach(function (bg) { if (nt.indexOf(bg) > -1) sc += 1.2; });
    if (xterms.length) {
      var xh = 0;
      xterms.forEach(function (t) { if (tokenCount_(nt, t)) xh++; });
      if (xh >= 2) sc += 1.6 * xh;          // الصيغة الامتحانية اتفكّت لعناصرها
      // سؤال «أركان الجريمة» مش سؤال شروع: الصفحات اللي كلها شروع متطلعش فوق.
      if (xh >= 2 && /شروع/.test(nt) && !/شروع/.test(nq)) sc *= 0.55;
    }
    // «أركان الجريمة» / «أركان العقد»: الفصل اللي بيتكلم عن الأركان نفسها أولى من فصل شروع أو مساهمة.
    var arm = nq.match(/(?:اركان|عناصر)\s+(\S+)/);
    if (arm) {
      var at = arm[1];
      if (nh.indexOf('اركان') > -1 && nh.indexOf(at) > -1) sc += 3.2;
      else if (nt.indexOf('اركان ال' + at) > -1 || nt.indexOf('اركان ' + at) > -1) sc += 2.4;
      else if (nh.indexOf('اركان') > -1) sc += 0.8;
    }
    var L = String(c.t || '').length;
    if (L < 300) sc *= 0.35;                 // صفحة عنوان أو فهرس مش إجابة
    else if (L > 1400) sc /= Math.sqrt(1 + (L - 1400) / 1400);
    var dots = (c.t.match(/\.{3,}|\u2026/g) || []).length;
    var nums = (c.t.match(/\d+/g) || []).length;
    if (dots >= 4 || nums >= 18) sc *= 0.5;
    if (m.kind === 'exam') sc *= (/امتحان|اسئل|سوال/.test(nq) ? 1.2 : 0.6);
    list.push({ score: sc, b: c.b, i: Number(ci), subject: m.subject, subj: (subjectOfBook_(m.subject || '') || subjectOfBook_(m.book || '')), book: m.book, kind: m.kind || 'book', heading: c.h, p: c.p, t: c.t, distinctHit: true });
  });

  // الفصل اللي اسمه «أركان الجريمة» بنفسه: لو مش في المرشحين، بندوّر عليه بالنص في الفهرس.
  var arm2 = nq.match(/(?:اركان|عناصر)\s+(\S+)/);
  if (arm2) {
    var at2 = arm2[1], have2 = {}, top2 = 0, added2 = 0;
    list.forEach(function (x) { have2[x.i] = 1; if (x.score > top2) top2 = x.score; });
    for (var fi = 0; fi < flat.length && added2 < 2; fi++) {
      if (have2[fi]) continue;
      var fc = flat[fi];
      if (!fc || String(fc.t || '').length < 200) continue;
      var ft = normalise_(fc.t || '');
      if (ft.indexOf('اركان ' + at2) < 0 && ft.indexOf('اركان ال' + at2) < 0) continue;
      var fm = bm[fc.b] || {};
      list.push({ score: top2 + 1.5, b: fc.b, i: fi, subject: fm.subject, subj: (subjectOfBook_(fm.subject || '') || subjectOfBook_(fm.book || '')), book: fm.book, kind: fm.kind || 'book', heading: fc.h, p: fc.p, t: fc.t, distinctHit: true });
      added2++;
    }
  }

  list.sort(function (a, b) { return b.score - a.score; });
  // سؤال مدني ميتجاوبش من كتاب دولي/إثبات: بنفلتر على مادة السؤال لما نعرفها.
  var subjQ = subjectOfQ_(q);
  if (subjQ && list.length) {
    var same = list.filter(function (x) { return !x.subj || x.subj === subjQ; });
    if (same.length) list = same;
  }
  LAST_NEAR_ = list.slice(0, 8);
  if (forceMiss) return [];

  var out = [], per = {}, topBook = list.length ? (list[0].book || '?') : '?';
  for (var i = 0; i < list.length && out.length < k; i++) {
    if ((list[i].score || 0) < MIN_TOP_) break;
    var bk = list[i].book || '?';
    if ((per[bk] || 0) >= 2) continue;
    // كتاب تاني مش مصدر إلا لو سكوره قريب من الأول — المصدر لازم يبقى من نفس الكتاب اللي بنجاوب منه.
    if (bk !== topBook && (list[i].score || 0) < 0.75 * (list[0].score || 0)) continue;
    per[bk] = (per[bk] || 0) + 1;
    out.push(list[i]);
  }
  if (!out.length || (out[0].score || 0) < MIN_TOP_) return [];

  // الصفحة اللي بعد أهم مقطع بتكمّل الشرح، فبنضيفها للسياق (مش للمصادر).
  if (out.length) {
    var have = {};
    out.forEach(function (x) { have[x.i] = 1; });
    var extra = [];
    for (var j = 0; j < Math.min(2, out.length); j++) {
      var ni = out[j].i + 1, nx = flat[ni];
      if (nx && !have[ni] && nx.b === out[j].b) { have[ni] = 1; extra.push(nx); }
    }
    extra.forEach(function (c) {
      var m2 = bm[c.b] || {};
      out.push({ score: 0, subject: m2.subject, book: m2.book, kind: m2.kind || 'book', heading: c.h, p: c.p, t: c.t });
    });
  }
  return out;
}

// مادة الكتاب من اسمه: عشان سؤال مدني ميتجاوبش من كتاب دولي أو إثبات.
var SUBJ_OF_ = [
  [/اثبات|إثبات/, 'اثبات'],
  [/اداري|إداري/, 'اداري'],
  [/عقوبات|جنائ|جناي|جريم/, 'جنائي'],
  [/شريعه|شريعة|فقه/, 'شريعه'],
  [/دولي/, 'دولي'],
  [/مدني|التزام|عقود/, 'مدني'],
  [/تجاري|نقود|بنوك|اقتصاد/, 'اقتصاد'],
  [/دستور/, 'دستور'],
  [/مرافعات/, 'مرافعات']
];
function subjectOfBook_(b) {
  var n = normalise_(b || '');
  for (var i = 0; i < SUBJ_OF_.length; i++) if (SUBJ_OF_[i][0].test(n)) return SUBJ_OF_[i][1];
  return '';
}
// مادة السؤال من كلماته. الترتيب مهم: شريعة قبل مدني عشان «عقد النكاح».
// «ال» التعريف قبل الكلمة كانت بتخلي النمط ميتطابقش («الدفاع الشرعي» مش «دفاع شرعي»).
var TOPIC_SUBJ_ = [
  [/(?:ال)?(?:نكاح|طلاق|ميراث|ارث|وصيه|وقف|نفقه|حضانه|لعان|رجعه|عده)/, 'شريعه'],
  [/(?:ال)?(?:جريمه|جنايه|جنحه|عقوبه|قتل|سرقه|نصب|تزوير|احتيال)/, 'جنائي'],
  [/(?:ال)?دفاع (?:ال)?شرعي|(?:ال)?قصد (?:ال)?جنائي|(?:ال)?ركن (?:ال)?مادي|(?:ال)?شروع/, 'جنائي'],
  [/(?:ال)?قرار (?:ال)?اداري|(?:ال)?قضاء (?:ال)?اداري|(?:ال)?موظف (?:ال)?عام|(?:ال)?تاديب|(?:ال)?اختصاص (?:ال)?اداري/, 'اداري'],
  [/(?:ال)?معاينه|(?:ال)?خبره|(?:ال)?اقرار|(?:ال)?شهاده|(?:ال)?يمين|(?:ال)?قرينه|(?:ال)?دليل|(?:ال)?بينه|(?:ال)?محضر|اثبات (?:ال)?حاله/, 'اثبات'],
  [/(?:ال)?عيوب (?:ال)?رضا|(?:ال)?رضا|(?:ال)?عقد|(?:ال)?عقود|(?:ال)?التزام|(?:ال)?بيع|(?:ال)?ايجار|(?:ال)?تعويض|(?:ال)?مسؤوليه (?:ال)?تقصيريه|(?:ال)?بطلان|(?:ال)?فسخ|(?:ال)?اثراء|(?:ال)?وفاء|(?:ال)?رهن|(?:ال)?كفاله|(?:ال)?وكاله|(?:ال)?شرط (?:ال)?جزائي/, 'مدني']
];
function subjectOfQ_(q) {
  var n = normalise_(q);
  var explicit = subjectOfBook_(n);
  if (explicit) return explicit;
  for (var i = 0; i < TOPIC_SUBJ_.length; i++) if (TOPIC_SUBJ_[i][0].test(n)) return TOPIC_SUBJ_[i][1];
  return '';
}
function latinDigits_(t) {
  return String(t || '').replace(/[\u0660-\u0669]/g, function (d) { return String(d.charCodeAt(0) - 0x0660); });
}

// إزالة أي ماركداون خام قبل ما النص يوصل للطالب (جداول، **، #، شرطات، باك تيك).
function cleanAnswer_(t) {
  var lines = String(t || '').replace(/\r/g, '').split('\n'), keep = [];
  for (var i = 0; i < lines.length; i++) {
    var ln = lines[i];
    if (/^\s*\|?[\s:\-|]{3,}\|?\s*$/.test(ln)) continue;
    if (ln.indexOf('|') > -1) {
      ln = ln.replace(/\|/g, ' — ').replace(/\s+/g, ' ').trim();
      if (!ln || /^[—\s]+$/.test(ln)) continue;
    }
    ln = ln.replace(/^\s*#{1,6}\s*/, '')
           .replace(/\*\*|__|`/g, '')
           .replace(/^\s*[-*+]\s+/, '• ')
           // أي حرف مش عربي ولا لاتيني ولا رقم ولا ترقيم معروف بيتشال (كان بيطلع حروف صيني جوه الكلمة)
           .replace(/[^\u0621-\u064Aa-zA-Z0-9\s\u060C\u061B\u061F\u0660-\u0669.,:;!?()\[\]{}«»\-–—/•%+='"]/g, '')
           .replace(/(^|\s)الـ\s*(?=[A-Za-z])/g, '$1').replace(/(^|\s)ال(?=[A-Za-z]{3,})/g, '$1')
           .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"')
           .replace(/\u2026/g, '...').replace(/[\u202F\u00A0]/g, ' ')
           .replace(/([\u0621-\u064A])\s+[a-zA-Z]{1,4}(?:\s+[a-zA-Z]{1,4}){0,1}\s+([\u0621-\u064A])/g, '$1 $2')
           .replace(/\s{2,}/g, ' ')
           .replace(/\s+$/, '');
    keep.push(ln);
  }
  return keep.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// الصيغ الامتحانية: «أركان الجريمة» مش كلمة واحدة في الكتب، فبنفكّها لعناصرها.
var EXPAND_ = [
  [/(اركان|عناصر)\s+(الجريمه|جريمه|الجنايه|جنايه)/, ['الركن', 'المادي', 'المعنوي', 'القانوني']],
  [/(اركان|عناصر)\s+(العقد|عقد|البيع|الالتزام)/, ['الرضا', 'المحل', 'السبب', 'الاهليه']],
  [/(اركان|عناصر)\s+(المسؤوليه|المسئوليه|التقصيريه)/, ['الخطا', 'الضرر', 'السببيه']],
  [/(شروط صحة)\s+(العقد|عقد|البيع|النكاح|الاقرار|المعاينه|الخبره)/, ['شروط', 'صحه', 'انعقاد', 'الرضا']],
  [/(اسباب)\s+(الغاء|البطلان|الفسخ)/, ['اسباب', 'عيب', 'الغاء', 'بطلان']],
  [/(انقضاء|انتهاء)\s+/, ['انقضاء', 'زوال', 'انهاء']],
  [/(اثار|نتائج)\s+/, ['اثار', 'نتائج', 'احكام']]
];
function expandTerms_(q) {
  var n = normalise_(q), out = [];
  for (var i = 0; i < EXPAND_.length; i++) {
    if (EXPAND_[i][0].test(n)) {
      EXPAND_[i][1].forEach(function (t) { if (out.indexOf(t) < 0) out.push(t); });
    }
  }
  return out;
}

// أسماء الملفات العامة («ملخص الكتاب الاول») بتطلع في سطر المصدر باسمها + المادة.
function displayBook_(book, subject) {
  var b = String(book || '').replace(/\s+/g, ' ').trim();
  var sj = String(subject || '').replace(/\s+/g, ' ').trim();
  if (!sj || /^(الكتب|كتب|book|books|ملازم|محاضرات)$/.test(sj)) return b;   // «الكتب» مش مادة
  if (subjectOfBook_(b)) return b;                       // الاسم نفسه فيه المادة
  if (normalise_(b).indexOf(normalise_(sj)) > -1) return b;
  return b + ' — ' + sj;
}

// رسالة «مش لاقي»: من غير أي مثال من الحياة، وبأقرب ٣ عناوين موجودة فعلاً في الكتب.
function missAnswer_(q, near) {
  var lines = ['مش لاقي ده في الكتب ولا المحاضرات اللي على المنصة.'];
  var seen = {}, picked = [];
  (near || []).forEach(function (c) {
    if (picked.length >= 3) return;
    var h = String(c.heading || '').replace(/[—–-]\s*ص\s*[0-9٠-٩]+\s*$/, '').trim();
    if (!h) return;
    var k = String(c.book) + '|' + h;
    if (seen[k]) return;
    seen[k] = 1;
    picked.push('• ' + c.book + ' — ' + h + (c.p != null ? ' — ص ' + c.p : ''));
  });
  if (picked.length) lines.push('أقرب حاجة موجودة عنده:\n' + picked.join('\n'));
  lines.push('لو تقصد واحدة من دول اكتب اسمها وأنا أشرحها، أو ابعتلي اسم المادة أو رقم الصفحة.');
  return lines.join('\n');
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


// تلخيص نطاق صفحات على أجزاء: كل مجموعة 5 صفحات أو ~2000 حرف، كل مجموعة لوحدها،
// ولو freemodel رجّع فاضي بنعيد مرة وبعدها Groq للمجموعة دي بس.
var SUM_RULES =
  'إنت «الجمل» وبتلخّص للطالب نص من الكتاب بالمصري، تلخيص بيتوزع كملف — مش تلخيص حر.\n' +
  'قواعد إلزامية:\n' +
  '1) سيب كل العناوين زي ما هي بالظبط، ومتحوّلش عنوان لسطر عادي.\n' +
  '2) مفيش حذف ومفيش إضافة: نضّف الكلام الزيادة بس (تكرار، أرقام صفحات، رموز سكانر مش مفهومة).\n' +
  '3) الطول يتبع المحتوى — ممنوع تختصر صفحات كتير في فقرة واحدة.\n' +
  '4) أي حاجة ملغية أو مش مطلوبة للطلبة تتحذف.\n' +
  '5) اكتب تحت كل صفحة عنوانها «ص N:» وبعدها محتواها بعناوينه الأصلية. ومتكتبش أقواس ولا أسماء كتب جوه النص.\n' +
  '6) متضيفش سطر مصدر ولا مقدمة — هيتكتبوا بره.\n';

function summarizeRange_(rng, chunks, want) {
  var book = (chunks[0] || {}).book || '';
  var pages = [], seen = {};
  chunks.forEach(function (c) {
    if (seen[c.p]) return;
    seen[c.p] = 1;
    pages.push({ p: c.p, t: String(c.t || '').slice(0, 1200) });
  });
  if (!pages.length) return { text: null, error: 'summary_failed' };
  // مجموعات 5 صفحات
  var groups = [];
  for (var i = 0; i < pages.length; i += 5) groups.push(pages.slice(i, i + 5));
  function groupPrompt(g) {
    var body = g.map(function (pg) { return 'ص ' + pg.p + ':\n' + pg.t; }).join('\n\n');
    return SUM_RULES + '\nالنص:\n' + body + '\n\nلخّص الصفحات من ص ' + g[0].p + ' لص ' + g[g.length - 1].p + '.';
  }
  var gtext = groups.map(function () { return ''; });
  function wave(idxs, provider) {
    var got = fetchBatch_(idxs.map(function (gi) { return groupPrompt(groups[gi]); }), provider);
    idxs.forEach(function (gi, k) { if (got[k]) gtext[gi] = got[k]; });
  }
  var all = groups.map(function (_, i) { return i; });
  // التلاتة مزوّدين بالتوازي لكل مجموعة (freemodel الأولوية، وبعده Groq، وبعده OpenRouter).
  for (var w = 0; w < all.length; w += 2) {
    var idxs = all.slice(w, w + 2);
    var got = fetchMulti_(idxs.map(function (gi) { return groupPrompt(groups[gi]); }));
    idxs.forEach(function (gi, k) { if (got[k]) gtext[gi] = got[k]; });
  }
  // الناقص: محاولة تانية بالتوازي
  var miss = all.filter(function (i) { return !gtext[i]; });
  if (miss.length) {
    var got2 = fetchMulti_(miss.map(function (gi) { return groupPrompt(groups[gi]); }));
    miss.forEach(function (gi, k) { if (got2[k]) gtext[gi] = got2[k]; });
  }
  var parts = [], failed = [];
  groups.forEach(function (g, gi) {
    if (gtext[gi]) parts.push(gtext[gi]);
    else g.forEach(function (pg) { failed.push(pg.p); });
  });
  if (!parts.length) {
    return { text: 'مش قادر ألخّص النطاق ده دلوقتي — المزوّدين مش بيردوا. جرّب تاني بعد شوية، ولو كررت وبرضه فاضي قوللي عشان أبص على المزوّد.', error: '', noCache: true };
  }
  var out = 'تلخيص من ص ' + rng.from + ' لص ' + rng.to + '\n\n' + parts.join('\n\n');
  if (failed.length) {
    out += '\n\nملاحظة: الصفحات دي مش راضية تتلخص دلوقتي: ' + failed.join('، ') + '. الباقي فوق ملخّص زي ما هو.';
  }
  out += '\n\nالمصدر: ' + book + ' — ص ' + rng.from + '–' + rng.to;
  return { text: out, error: '', partial: failed.length ? failed : undefined };
}

// نفس الفكرة لكن التلاتة مزوّدين مع بعض، والأولوية: freemodel ثم groq ثم openrouter.
function fetchMulti_(prompts) {
  var props = PropertiesService.getScriptProperties();
  var out = prompts.map(function () { return ''; });
  var fmKey = props.getProperty('FREEMODEL_KEY');
  var gqKey = props.getProperty('GROQ_KEY');
  var orKey = props.getProperty('OPENROUTER_KEY');
  var fmModel = props.getProperty('FREEMODEL_MODEL') || 'deepseek-v4.1-flash-1017';
  var gqModel = props.getProperty('GROQ_MODEL') || 'llama-3.3-70b-versatile';
  var orModel = props.getProperty('OPENROUTER_MODEL') || 'nvidia/nemotron-3-ultra-550b-a55b:free';
  var jobs = [], meta = [];
  prompts.forEach(function (p, i) {
    if (fmKey) { jobs.push({ url: 'https://freemodel.in/v1/chat/completions', method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + fmKey }, muteHttpExceptions: true, payload: JSON.stringify({ model: fmModel, messages: [{ role: 'user', content: p }], temperature: 0.3, max_tokens: 900 }) }); meta.push([i, 1]); }
    if (gqKey) { jobs.push({ url: 'https://api.groq.com/openai/v1/chat/completions', method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + gqKey }, muteHttpExceptions: true, payload: JSON.stringify({ model: gqModel, messages: [{ role: 'user', content: p }], temperature: 0.3, max_tokens: 900 }) }); meta.push([i, 2]); }
    if (orKey) { jobs.push({ url: 'https://openrouter.ai/api/v1/chat/completions', method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + orKey, 'HTTP-Referer': 'https://elgaml-elite.github.io', 'X-Title': 'Algaml' }, muteHttpExceptions: true, payload: JSON.stringify({ model: orModel, messages: [{ role: 'user', content: p }], temperature: 0.3, max_tokens: 900 }) }); meta.push([i, 3]); }
  });
  if (!jobs.length) return out;
  var best = {};
  try {
    var rs = UrlFetchApp.fetchAll(jobs);
    rs.forEach(function (r, ri) {
      if (r.getResponseCode() !== 200) return;
      var txt = parseChoices_(r.getContentText());
      if (!txt) return;
      var m = meta[ri];
      if (!m) return;
      if (!best[m[0]] || m[1] < best[m[0]][0]) best[m[0]] = [m[1], txt];
    });
  } catch (e) {}
  Object.keys(best).forEach(function (k) { out[Number(k)] = best[k][1]; });
  return out;
}

// دفعة واحدة بالتوازي لمزوّد واحد؛ بيرجّع نص لكل برومبت (فاضي لو فشل).
function fetchBatch_(prompts, provider) {
  var props = PropertiesService.getScriptProperties();
  var out = prompts.map(function () { return ''; });
  var jobs = [], idx = [];
  prompts.forEach(function (p, i) {
    if (provider === 'openrouter') {
      var ok2 = props.getProperty('OPENROUTER_KEY');
      if (!ok2) return;
      var om = props.getProperty('OPENROUTER_MODEL') || 'nvidia/nemotron-3-ultra-550b-a55b:free';
      jobs.push({ url: 'https://openrouter.ai/api/v1/chat/completions', method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + ok2, 'HTTP-Referer': 'https://elgaml-elite.github.io', 'X-Title': 'Algaml' }, muteHttpExceptions: true, payload: JSON.stringify({ model: om, messages: [{ role: 'user', content: p }], temperature: 0.3, max_tokens: 500 }) });
    } else if (provider === 'groq') {
      var gk = props.getProperty('GROQ_KEY');
      if (!gk) return;
      var gm = props.getProperty('GROQ_MODEL') || 'llama-3.3-70b-versatile';
      jobs.push({ url: 'https://api.groq.com/openai/v1/chat/completions', method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + gk }, muteHttpExceptions: true, payload: JSON.stringify({ model: gm, messages: [{ role: 'user', content: p }], temperature: 0.3, max_tokens: 500 }) });
    } else {
      var fk = props.getProperty('FREEMODEL_KEY');
      if (!fk) return;
      var fm = props.getProperty('FREEMODEL_MODEL') || 'deepseek-v4.1-flash-1017';
      jobs.push({ url: 'https://freemodel.in/v1/chat/completions', method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + fk }, muteHttpExceptions: true, payload: JSON.stringify({ model: fm, messages: [{ role: 'user', content: p }], temperature: 0.3, max_tokens: 500 }) });
    }
    idx.push(i);
  });
  if (!jobs.length) return out;
  try {
    var rs = UrlFetchApp.fetchAll(jobs);
    rs.forEach(function (r, ri) {
      if (r.getResponseCode() !== 200) return;
      var txt2 = parseChoices_(r.getContentText());
      if (txt2) out[idx[ri]] = txt2;
    });
  } catch (e) {}
  return out;
}

// عنوان المقطع في البرومبت: من غير تكرار اسم المادة/الكتاب، ومن غير «ص» مرتين.
// كلمات بتتكرر في كل سؤال ومش بتحدد الموضوع (عقد/اركان/شروط...) — بنستخدم الباقي في البحث الاحتياطي.
var GENERIC_ = ('عقد عقود اركان اركانه شروط شروطه تعريف تعريفه شرح اشرح انواع نوع احكام حكم نظريه بحث اهميه خصائص مزايا عناصر اقسام حالات قواعد مبادئ اساس اساسيات ملخص مقارنه الفرق بين ازاي ازاى ايه ما هو هي موضوع مساله').split(' ');
// مواضع كلمة كـ token كامل — «ميزان» مش جوه «ميزانية».
function tokenPositions_(text, term) {
  var out = [], i = -1, t = String(text || '');
  while ((i = t.indexOf(term, i + 1)) > -1) {
    var before = i === 0 ? ' ' : t.charAt(i - 1);
    var after = i + term.length >= t.length ? ' ' : t.charAt(i + term.length);
    if (/\s/.test(before) && /\s/.test(after)) out.push(i);
  }
  return out;
}
function tokenCount_(text, term) { return tokenPositions_(text, term).length; }

// بيرفع ترتيب المقاطع اللي الكلمة المميزة فيها قريبة من الكلمة العامة (اركان/شروط/تعريف...).
function proximityBoost_(chunks, q) {
  var nouns = distinctiveNouns_(q);
  var gens = [];
  queryTerms_(q).forEach(function (w) { if (GENERIC_.indexOf(w) > -1) gens.push(w); });
  if (!nouns.length || !gens.length) return chunks;
  chunks.forEach(function (c) {
    var t = normalise_(c.t || '');
    var best = 9999;
    nouns.forEach(function (n) {
      tokenPositions_(t, n).forEach(function (gi) {
        gens.forEach(function (g) {
          tokenPositions_(t, g).forEach(function (k) {
            var d = Math.abs(k - gi);
            if (d < best) best = d;
          });
        });
      });
    });
    c._prox = best;
    if (best < 120) c.score = (c.score || 0) * 1.15 + 1.5;
    else if (best < 300) c.score = (c.score || 0) + 0.5;
  });
  chunks.sort(function (a, b) { return (b.score || 0) - (a.score || 0); });
  return chunks;
}

function distinctiveNouns_(q) {
  var out = [];
  queryTerms_(q).forEach(function (w) {
    if (GENERIC_.indexOf(w) > -1) return;
    if (w.length < 3) return;
    if (out.indexOf(w) === -1) out.push(w);
  });
  return out;
}
function isGeneric_(a) {
  return /(بصفة عامة|بشكل عام|مش خاص|مش عن الموضوع ده|المقطع المتاح|الكلام ده عام|غير محدد|مش محدد|مش بيخص|مش بيذكر)/.test(String(a || ''));
}

function headerOf_(c) {
  var book = displayBook_(c.book, c.subject);
  var subj = String(c.subject || '');
  var h = String(c.heading || '').replace(/[—–-]\s*ص\s*[0-9٠-٩]+\s*$/, '').trim();
  if (h && h.indexOf(book) === 0) h = h.slice(book.length).replace(/^[\s—–-]+/, '').trim();
  var parts = [];
  if (subj && !/^(الكتب|كتب|book|books|ملازم|محاضرات)$/.test(subj) && normalise_(subj) !== normalise_(book) && book.indexOf(subj) === -1) parts.push(subj);
  parts.push(book);
  if (h && normalise_(h) !== normalise_(book)) parts.push(h);
  return '[' + parts.join(' — ') + ' — ص ' + c.p + ']';
}

function askGemini_(q, chunks, want, sumRng, simple) {
  want = String(want || '').toLowerCase();
  var lastErr = '', hfErr = '', groqErr = '', fmErr = '';
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_KEY');
  var per = sumRng ? 1200 : 700;
  var context = chunks.map(function (c) {
    if (sumRng) return 'ص ' + c.p + ':\n' + String(c.t).slice(0, per);
    return headerOf_(c) + '\n' + String(c.t).slice(0, per);
  }).join('\n\n');
  if (sumRng) {
    return summarizeRange_(sumRng, chunks, want);
  }
  // هل النص اللي وصل ضعيف فعلاً؟ لو كده بس نسمح بسطر «فيه تفاصيل ناقصة».
  var ctxLen = chunks.reduce(function (a, c) { return a + String(c.t || '').length; }, 0);
  var thin = (chunks.length < 2) || (ctxLen < 900);
  var completeness = thin
    ? 'لو النص فيه الموضوع ولو مش كل التفاصيل، جاوب من النص اللي فيه واذكر المصدر، وقول في الآخر إن فيه تفاصيل ناقصة تراجعها من الكتاب. '
    : 'لو النص فيه الموضوع، جاوب منه كامل واذكر المصدر — ومتحطش أي تحذير إن فيه تفاصيل ناقصة، ولا تكتب سطر زي «راجع الكتاب» أو «فيه تفاصيل ناقصة»، طالما الإجابة والمصدر واضحين. ';
  if (simple) {
    var simplePrompt = 'إنت «الجمل»، مساعد طلبة كلية الحقوق. الطالب قال إنه مش فاهم، فهو محتاج نفس الشرح بشكل أبسط. ' +
      'اشرح نفس الموضوع تاني من النص اللي تحت، بأبسط شكل: عامية مصرية، جمل قصيرة، خطوات مرقّمة 1) 2) 3)، ' +
      'وفي الآخر مثال واحد من الحياة الواقعية، وبعده سطر «المصدر: اسم الكتاب — ص رقم الصفحة». ' +
      'اكتب نص عادي من غير أي رموز ماركداون (من غير ** ولا ## ولا شرطات -)، وكل خطوة في سطر لوحدها. ' +
      'متسألوش قصده إيه ومتقولش «مش لاقي». وما تخترعش حاجة مش في النص.\n\nالنص:\n' + context + '\n\nالموضوع: ' + q;
    var sgen = callModels_(simplePrompt, want, 1800);
    if (sgen && sgen.text) sgen.text = sgen.text;
    return sgen;
  }
  var prompt =
    PERSONA_ + 'جاوب من النص اللي تحت بس. ' + (askGemini_._mem || '') +
    'النص اللي تحت فيه مقاطع من كتب المنصة عن السؤال، فمينفعش تكتب «مش لاقي» طالما فيه أي مقطع ليه علاقة بالموضوع — بدل كده جاوب من أقرب مقطع ووضّح. ' +
    'الجملة «مش لاقي ده في كتب ومحاضرات المنصة» مسموحة بس لو النص كله مش عن الموضوع خالص. ' + completeness + 'وما تخترعش حاجة مش في النص. ' +
    'لو السؤال قانوني، رتّب الإجابة كده بالظبط:\n' +
    'السؤال: (السؤال بكلامك)\n' +
    'عناصر الإجابة:\n1) ...\n2) ...\n' +
    'الإجابة:\n1) ... وكل نقطة فرعية في سطر لوحدها\n2) ...\n' +
    'المصدر: اسم الكتاب — ص رقم الصفحة (زي ما هو في العنوان اللي بين الأقواس)\n' +
    'وضيف مثال من الحياة الواقعية في سطر واحد لو ينفع. ' +
    'اكتب نص عادي من غير أي رموز ماركداون (من غير ** ولا ## ولا شرطات -). ' +
    'ولو الطالب سلّم أو قال كلام عادي، رد طبيعي قصير من غير الشكل ده.\n\n' +
    'النص:\n' + context + '\n\nسؤال الطالب: ' + q;

  var gen = callModels_(prompt, want, 1800);
  if (!thin && gen && gen.text) gen.text = stripWeakLine_(gen.text);
  return gen;
}

// يشيل سطر «فيه تفاصيل ناقصة / راجع الكتاب» من آخر إجابة كاملة — التحذير ده للمتون الضعيفة بس.
function stripWeakLine_(t) {
  var lines = String(t).replace(/\s+$/, '').split('\n');
  var last = lines.length - 1;
  while (last >= 0 && !String(lines[last]).trim()) last--;
  if (last < 0) return t;
  var L = String(lines[last]).trim();
  if (/(تفاصيل|معلومات)\s*(تانية|تانيه|أخرى|اخرى)?\s*(ناقصة|ناقص)|ناقصة\s*(تراجع|في النص)|راجع(ها|ه)\s*من\s*الكتاب/.test(L)) {
    lines.splice(last, 1);
    return lines.join('\n').replace(/\s+$/, '');
  }
  return t;
}

// نداء المزوّدين: freemodel + Groq بالتوازي، وبعدهم HF وGemini كخط أخير.

// بعض ردود المزوّدين بتيجي فيها حشو قبل الـJSON (زي ": . : .")، وكمان ممكن ترجع error 200.
function parseChoices_(raw) {
  var txt = String(raw || '');
  var i = txt.indexOf('{');
  if (i > 0) txt = txt.slice(i);
  try {
    var j = JSON.parse(txt);
    if (j && j.error) return '';
    var c = (((j.choices || [])[0] || {}).message || {}).content || '';
    return String(c).trim();
  } catch (e) { return ''; }
}

function UrlScript_fetchAll_(jobs) { return UrlFetchApp.fetchAll(jobs); }

function callModels_(prompt, want, maxTok) {
  var mt = Number(maxTok) || 1400;
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty('GEMINI_KEY');
  var errs = [];
  var jobs = [], names = [];
  function add(name, url, headers, payload) {
    if (!provOpen_(name)) { errs.push(name + ' cap'); return; }
    jobs.push({ url: url, method: 'post', contentType: 'application/json', headers: headers, muteHttpExceptions: true, payload: payload });
    names.push(name);
  }
  var msg = [{ role: 'user', content: prompt }];
  var fmKey = props.getProperty('FREEMODEL_KEY');
  if (fmKey && want === 'freemodel') {
    add('freemodel', 'https://freemodel.in/v1/chat/completions', { Authorization: 'Bearer ' + fmKey },
      JSON.stringify({ model: props.getProperty('FREEMODEL_MODEL') || 'deepseek-v4.1-flash-1017', messages: msg, temperature: 0.3, max_tokens: mt }));
  }
  var groqKey = props.getProperty('GROQ_KEY');
  if (groqKey && (want === '' || want === 'groq')) {
    add('groq', 'https://api.groq.com/openai/v1/chat/completions', { Authorization: 'Bearer ' + groqKey },
      JSON.stringify({ model: props.getProperty('GROQ_MODEL') || 'openai/gpt-oss-120b', messages: msg, temperature: 0.3, max_tokens: mt }));
  }
  var ghKey = props.getProperty('GITHUB_TOKEN');
  if (ghKey && want === 'github') {
    add('github', 'https://models.github.ai/inference/chat/completions', { Authorization: 'Bearer ' + ghKey, Accept: 'application/json' },
      JSON.stringify({ model: props.getProperty('GITHUB_MODEL') || 'openai/gpt-4o-mini', messages: msg, temperature: 0.3, max_tokens: mt }));
  }
  var cbKey = props.getProperty('CEREBRAS_KEY');
  if (cbKey && want === 'cerebras') {
    add('cerebras', 'https://api.cerebras.ai/v1/chat/completions', { Authorization: 'Bearer ' + cbKey },
      JSON.stringify({ model: props.getProperty('CEREBRAS_MODEL') || 'llama-3.3-70b', messages: msg, temperature: 0.3, max_tokens: mt }));
  }
  var cfKey = props.getProperty('CF_TOKEN');
  var cfAcc = props.getProperty('CF_ACCOUNT');
  if (cfKey && cfAcc && (want === '' || want === 'cloudflare')) {
    add('cloudflare', 'https://api.cloudflare.com/client/v4/accounts/' + cfAcc + '/ai/run/' + (props.getProperty('CF_MODEL') || '@cf/meta/llama-3.1-8b-instruct'),
      { Authorization: 'Bearer ' + cfKey },
      JSON.stringify({ messages: msg, max_tokens: mt }));
  }
  var orKey = props.getProperty('OPENROUTER_KEY');
  if (orKey && want === 'openrouter') {
    add('openrouter', 'https://openrouter.ai/api/v1/chat/completions',
      { Authorization: 'Bearer ' + orKey, 'HTTP-Referer': 'https://elgaml-elite.github.io', 'X-Title': 'Algaml' },
      JSON.stringify({ model: props.getProperty('OPENROUTER_MODEL') || 'nvidia/nemotron-3-ultra-550b-a55b:free', messages: msg, temperature: 0.3, max_tokens: mt }));
  }

  // كل المزوّدين بيترموا مرة واحدة بالتوازي؛ أول رد سليم في ترتيب الأولوية هو اللي بيرجع.
  // لو كلهم ردوا 429 (حد بالدقيقة) بنستنى شوية ونجرب محاولة تانية واحدة قبل ما ننزل لـHF/Gemini.
  if (jobs.length) {
    if (elapsed_() > 38000) return { text: '', error: 'deadline', provider: '' };
    for (var att = 0; att < 2; att++) {
      if (att) Utilities.sleep(1600);
      var before = errs.length;
      try {
        var rs = UrlScript_fetchAll_(jobs);
        for (var ri = 0; ri < rs.length; ri++) {
          var rr = rs[ri];
          if (rr.getResponseCode() !== 200) { errs.push(names[ri] + ' HTTP ' + rr.getResponseCode()); continue; }
          var txt;
          if (names[ri] === 'cloudflare') {
            try {
              var cfo = JSON.parse(rr.getContentText());
              var cr = cfo && cfo.result;
              txt = (cr && (cr.response || cr.text)) || (cr && cr.choices && cr.choices[0] && cr.choices[0].message && cr.choices[0].message.content) || '';
            } catch (cfe) { txt = ''; }
            if (!txt) { errs.push('cloudflare empty'); continue; }
            provBump_('cloudflare');
            return { text: txt, error: '', provider: 'cloudflare' };
          }
          txt = parseChoices_(rr.getContentText());
          if (!txt) { errs.push(names[ri] + ' empty'); continue; }
          provBump_(names[ri]);
          return { text: txt, error: '', provider: names[ri] };
        }
      } catch (e) { errs.push('fetchAll ' + String(e).slice(0, 60)); }
      var newErrs = errs.slice(before).join(' ');
      if (newErrs.indexOf('429') < 0) break;   // مش كله 429 → مفيش فايدة من إعادة المحاولة
    }
  }

  // Hugging Face (OpenAI-compatible router): المزوّد الأساسي لو HF_TOKEN متسجّل.
  var hfToken = PropertiesService.getScriptProperties().getProperty('HF_TOKEN');
  if (hfToken && !want && props.getProperty('HF_DEAD') !== '1') {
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

  if (!key || props.getProperty('GEMINI_DEAD') === '1') {
    return { text: null, error: errs.join(' | ') || 'no_candidates' };
  }
  var preferred = props.getProperty('GEMINI_MODEL');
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
          generationConfig: { temperature: 0.3, maxOutputTokens: mt }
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
  return { text: null, error: errs.concat([hfErr, lastErr]).filter(function (x) { return !!x; }).join(' | ') || 'no_candidates' };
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


/** TEMP admin wrappers (removed after the index build). */
function runBuildIndex() { buildIndex_(); }
function runResetIndex() {
  var p = PropertiesService.getScriptProperties();
  var id = p.getProperty('INDEX_FILE_ID');
  if (id) { try { DriveApp.getFileById(id).setTrashed(true); } catch (e) {} }
  p.deleteProperty('INDEX_FILE_ID');
  p.deleteProperty('INDEX_START');
  console.log('reset done');
}

