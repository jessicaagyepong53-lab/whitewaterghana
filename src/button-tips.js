/* Hover / keyboard-focus explanations for the admin and month buttons.
   Works for buttons that already exist AND buttons added later by other scripts
   (for example "Delete Month"), because it watches the page for new buttons. */
(function () {
  'use strict';

  var TIPS = [
    {
      match: function (el, text) { return el.id === 'new-month-btn' || el.id === 'inv-new-month-btn' || /^new month$/.test(text); },
      tip: 'New Month: starts a fresh month so entries can be recorded for it. The new month then appears in the month list on every page. This also happens automatically when a new month begins.'
    },
    {
      match: function (el, text) { return /^delete month$/.test(text); },
      tip: 'Delete Month: removes the month selected in the list, together with its records. If the month contains data you will be asked to confirm first. CEO and Manager only.'
    },
    {
      match: function (el, text) { return el.id === 'repair-month-btn' || /^repair current month$/.test(text); },
      tip: 'Repair Current Month: re-checks this month\u2019s invoices, sales orders and totals so the figures agree with each other. Use it if Total Revenue, Pending or the invoice count looks wrong. CEO and Manager only.'
    },
    {
      match: function (el, text) { return el.id === 'purge-sales-btn' || /^purge all sales & invoices$/.test(text); },
      tip: 'Purge All Sales & Invoices: DANGER. Permanently deletes every sales order and invoice in all months and resets customer balances to zero. It cannot be undone and you must type PURGE to confirm. CEO only.'
    }
  ];

  function cleanText(el) { return (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase(); }

  function apply(root) {
    var buttons = (root || document).querySelectorAll('button, a.btn-secondary');
    for (var i = 0; i < buttons.length; i++) {
      var el = buttons[i];
      if (el.hasAttribute('data-tip')) continue;
      var text = cleanText(el);
      for (var j = 0; j < TIPS.length; j++) {
        if (TIPS[j].match(el, text)) {
          el.setAttribute('data-tip', TIPS[j].tip);
          el.removeAttribute('title'); // avoid a second, plain browser tooltip
          break;
        }
      }
    }
  }

  /* One floating tooltip, so it is never clipped by a container. */
  var box = document.createElement('div');
  box.id = 'ww-tip';
  box.setAttribute('role', 'tooltip');
  box.style.cssText = 'position:fixed;z-index:100000;display:none;max-width:280px;padding:9px 12px;border-radius:8px;' +
    'background:#0f172a;color:#fff;font:500 12.5px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;' +
    'box-shadow:0 6px 18px rgba(2,6,23,.35);pointer-events:none;';

  function show(el) {
    box.textContent = el.getAttribute('data-tip');
    box.style.display = 'block';
    var r = el.getBoundingClientRect();
    var w = box.offsetWidth, h = box.offsetHeight, gap = 8;
    var left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8);
    var top = r.bottom + gap;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - gap);
    box.style.left = left + 'px';
    box.style.top = top + 'px';
  }
  function hide() { box.style.display = 'none'; }

  function target(e) { return e.target && e.target.closest ? e.target.closest('[data-tip]') : null; }
  document.addEventListener('mouseover', function (e) { var t = target(e); if (t) show(t); });
  document.addEventListener('mouseout', function (e) { if (target(e)) hide(); });
  document.addEventListener('focusin', function (e) { var t = target(e); if (t) show(t); });
  document.addEventListener('focusout', hide);
  document.addEventListener('click', hide, true);
  window.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);

  function start() {
    document.body.appendChild(box);
    apply(document);
    var timer = null;
    new MutationObserver(function () {
      clearTimeout(timer);
      timer = setTimeout(function () { apply(document); }, 150);
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
