/* ============================================================
   미니툴 · 계산기 임베드 공통 모듈 (2026-12)
   1) 임베드 모드: ?embed=1 이거나 다른 사이트의 iframe 안이면
      <html class="mt-embed"> 를 붙이고 하단에 Powered by 배지를 넣습니다.
   2) 일반 모드: 공유 버튼 옆에 '블로그·웹에 담기' 버튼을 붙이고,
      클릭하면 iframe 코드를 복사한 뒤 코드 패널을 보여 줍니다.
   ============================================================ */
(function () {
  'use strict';

  var doc = document;
  var root = doc.documentElement;

  /* ---------- 1. 임베드 모드 판별 ---------- */
  var flag = null;
  try {
    flag = new URLSearchParams(window.location.search).get('embed');
  } catch (e) { flag = null; }

  var framed = false;
  try { framed = window.self !== window.top; } catch (e) { framed = true; }

  var embedMode = flag === '1' || (flag !== '0' && framed);
  if (embedMode) root.className += (root.className ? ' ' : '') + 'mt-embed';

  function onReady(fn) {
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', fn);
    else fn();
  }

  function canonicalBase() {
    var link = doc.querySelector('link[rel="canonical"]');
    var base = link && link.href ? link.href : window.location.origin + window.location.pathname;
    base = base.split('#')[0].split('?')[0];
    if (base.charAt(base.length - 1) !== '/') base += '/';
    return base;
  }

  /* ---------- 2. 임베드 모드: Powered by 배지 ---------- */
  function mountBadge() {
    if (doc.querySelector('.mt-powered')) return;
    var a = doc.createElement('a');
    a.className = 'mt-powered';
    a.href = 'https://minitool.kr/';
    a.target = '_blank';
    a.rel = 'noopener';
    a.setAttribute('aria-label', '미니툴(minitool.kr)에서 만든 무료 계산기');
    a.innerHTML = '<span class="mt-powered-bolt" aria-hidden="true">⚡</span> Powered by <b>minitool.kr</b>';
    (doc.body || root).appendChild(a);
  }

  /* ---------- 3. 일반 모드: 임베드 코드 버튼 ---------- */
  function escapeAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function legacyCopy(text) {
    var ta = doc.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    doc.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = doc.execCommand('copy'); } catch (e) { ok = false; }
    doc.body.removeChild(ta);
    return ok;
  }

  function copyText(text, done) {
    if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(
        function () { done(true); },
        function () { done(legacyCopy(text)); }
      );
    } else {
      done(legacyCopy(text));
    }
  }

  function mountEmbedUI() {
    var share = doc.querySelector('.mt-x-share');
    if (!share || share.getAttribute('data-mt-embed') === '1') return;
    share.setAttribute('data-mt-embed', '1');

    var base = canonicalBase();
    var embedUrl = base + '?embed=1';
    var pageTitle = (doc.title || '미니툴 계산기').replace(/\s*\|\s*미니툴\s*$/, '').trim();
    function buildSnippet(h) {
      return '<iframe src="' + embedUrl + '" width="100%" height="' + h + '" '
        + 'style="border:0;border-radius:16px;overflow:hidden;" loading="lazy" '
        + 'title="' + escapeAttr(pageTitle) + '"></iframe>';
    }

    var defaultHeight = 680;

    var panel = doc.createElement('div');
    panel.className = 'mt-embed-panel';
    panel.id = 'mtEmbedPanel';
    panel.hidden = true;
    panel.innerHTML =
      '<div class="mt-embed-head">'
      + '<p class="mt-embed-title">이 계산기를 내 블로그·홈페이지에 담기</p>'
      + '<button type="button" class="mt-embed-x" data-mt-embed-close aria-label="임베드 코드 패널 닫기">✕</button>'
      + '</div>'
      + '<p class="mt-embed-desc">아래 코드를 HTML 편집 화면에 붙여 넣으면 설치 없이 바로 계산되는 미니툴이 들어갑니다. '
      + '<a href="' + embedUrl + '" target="_blank" rel="noopener">임베드 화면 미리보기</a>'
      + '<br>티스토리·워드프레스·개인 홈페이지에서 잘 동작하고, iframe을 막는 편집기(네이버 블로그 등)에서는 붙지 않을 수 있어요.</p>'
      + '<div class="mt-embed-size"><label for="mtEmbedH">높이</label>'
      + '<input type="number" id="mtEmbedH" value="' + defaultHeight + '" min="320" max="3000" step="20" inputmode="numeric">'
      + '<span>px</span><span class="mt-embed-sizehint">길면 1,200~2,000px로 늘리면 한 번에 보여요</span></div>'
      + '<textarea class="mt-embed-code" readonly spellcheck="false" aria-label="임베드 코드"></textarea>'
      + '<div class="mt-embed-actions">'
      + '<button type="button" class="mt-x-btn pri" data-mt-embed-copy>📋 코드 복사</button>'
      + '<a class="mt-x-btn" href="' + embedUrl + '" target="_blank" rel="noopener">새 창 미리보기</a>'
      + '<span class="mt-embed-msg" role="status" aria-live="polite"></span>'
      + '</div>';
    var code = panel.querySelector('.mt-embed-code');
    var heightInput = panel.querySelector('#mtEmbedH');
    code.value = buildSnippet(defaultHeight);

    function currentSnippet() {
      var h = parseInt(heightInput.value, 10);
      if (!isFinite(h)) h = defaultHeight;
      h = Math.max(320, Math.min(3000, h));
      return buildSnippet(h);
    }
    heightInput.addEventListener('input', function () {
      code.value = currentSnippet();
      panelMsg.textContent = '';
    });
    heightInput.addEventListener('blur', function () {
      var h = parseInt(heightInput.value, 10);
      heightInput.value = isFinite(h) ? Math.max(320, Math.min(3000, h)) : defaultHeight;
      code.value = currentSnippet();
    });

    var btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'mt-x-btn';
    btn.setAttribute('data-mt-embed-open', '');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', 'mtEmbedPanel');
    btn.innerHTML = '<span class="mt-embed-ico" aria-hidden="true">&lt;/&gt;</span> 블로그·웹에 담기';

    var msg = share.querySelector('.mt-x-msg');
    if (msg) share.insertBefore(btn, msg); else share.appendChild(btn);
    share.parentNode.insertBefore(panel, share.nextSibling);

    var panelMsg = panel.querySelector('.mt-embed-msg');
    var copyBtn = panel.querySelector('[data-mt-embed-copy]');
    var flashTimer = null;

    function say(text) {
      panelMsg.textContent = text;
      clearTimeout(flashTimer);
      flashTimer = setTimeout(function () { panelMsg.textContent = ''; }, 3200);
    }

    function copySnippet() {
      var snippet = currentSnippet();
      code.value = snippet;
      copyText(snippet, function (ok) {
        if (ok) {
          say('임베드 코드를 복사했어요. 붙여 넣을 곳에 그대로 넣으면 됩니다.');
        } else {
          var ta = panel.querySelector('.mt-embed-code');
          ta.focus();
          ta.select();
          say('코드를 선택했어요. Ctrl+C(맥은 ⌘C)로 복사해 주세요.');
        }
      });
    }

    function openPanel() {
      panel.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      copySnippet();
    }

    function closePanel() {
      panel.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    }

    btn.addEventListener('click', function () {
      if (panel.hidden) openPanel(); else closePanel();
    });
    copyBtn.addEventListener('click', copySnippet);
    panel.querySelector('[data-mt-embed-close]').addEventListener('click', closePanel);
    doc.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !panel.hidden) closePanel();
    });
  }

  onReady(function () {
    if (embedMode) mountBadge();
    else mountEmbedUI();
  });
})();
