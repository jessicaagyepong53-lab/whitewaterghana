/* Short action descriptions for buttons, including controls added dynamically. */
(function () {
  'use strict';

  var TIPS = [
    {
      match: function (el, text) { return el.id === 'new-month-btn' || el.id === 'inv-new-month-btn' || /^new month$/.test(text); },
      tip: 'Start a new month for recording transactions.'
    },
    {
      match: function (el, text) { return /^delete month$/.test(text); },
      tip: 'Delete the selected month and its records.'
    },
    {
      match: function (el, text) { return el.id === 'repair-month-btn' || /^repair current month$/.test(text); },
      tip: 'Recalculate this month\u2019s invoice totals and counts.'
    },
    {
      match: function (el, text) { return el.id === 'purge-sales-btn' || /^purge all sales & invoices$/.test(text); },
      tip: 'Permanently delete all sales orders and invoices.'
    }
  ];

  function cleanText(el) {
    return (el.textContent || '')
      .replace(/\s+/g, ' ')
      .replace(/^[+×\s]+|[+×\s]+$/g, '')
      .trim()
      .toLowerCase();
  }

  function buttonContext(el) {
    var container = el.closest('[role="dialog"], .modal, .inv-modal-overlay, .inv-modal, form');
    var heading = container ? container.querySelector('h1, h2, h3, h4, [data-modal-title]') : null;
    return heading ? String(heading.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  function describeButton(el, text) {
    var classes = typeof el.className === 'string' ? el.className : '';
    if (/(^|\s)tab-btn(\s|$)/.test(classes) && text) return 'Show the ' + text + ' section.';
    if (/(^|\s)ww-user-trigger(\s|$)/.test(classes)) return 'Open the account menu.';
    if (/(^|\s)ww-user-menu-item(\s|$)/.test(classes) && /^(log out|logout)$/i.test(text)) return 'Sign out of the system.';
    if (/(^|\s)ww-user-menu-item(\s|$)/.test(classes) && /^profile$/i.test(text)) return 'Open your account profile.';
    if (el.id === 'ai-assistant-toggle') return 'Open or close the AI assistant.';
    if (el.id === 'purge-confirm-btn') return 'Permanently delete all sales orders and invoices.';

    var title = String(el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
    var label = String(text || '').replace(/\s+/g, ' ').trim();
    if (!label) label = String(el.value || '').trim();
    var hasExplicitLabel = !!(label || title);
    if (!label || (title && label.toLowerCase() === title.toLowerCase())) label = title || label;
    if (!label) label = String(el.id || '').replace(/(?:-?btn|-?button)$/i, '').replace(/[-_]+/g, ' ').trim();
    if (!label) return 'Perform this action.';
    if (/^(add|create|new)$/i.test(label)) {
      var context = buttonContext(el).replace(/^(add|create|new)\s+/i, '').trim();
      if (context) return 'Create a new ' + context.toLowerCase() + '.';
    }

    var rules = [
      [/^(save|save changes|update|submit)$/i, 'Save the current changes.'],
      [/^(cancel|discard)$/i, 'Cancel without saving.'],
      [/^(close|dismiss|×|x)$/i, 'Close this window or panel.'],
      [/^(add|create|new)$/i, 'Create a new record.'],
      [/^(edit|modify)$/i, 'Edit this record.'],
      [/^(delete|remove)$/i, 'Delete this record.'],
      [/^(print)$/i, 'Print the current record or report.'],
      [/^(export|download)$/i, 'Download the selected information.'],
      [/^(import|upload)$/i, 'Upload information into the system.'],
      [/^(refresh|reload)$/i, 'Refresh the information on this page.'],
      [/^(search|find)$/i, 'Search the available records.'],
      [/^(filter|apply filters)$/i, 'Filter the records shown on this page.'],
      [/^(clear|reset)$/i, 'Clear the current form or filter.'],
      [/^(back|previous)$/i, 'Return to the previous step.'],
      [/^(next|continue)$/i, 'Continue to the next step.'],
      [/^(confirm|yes)$/i, 'Confirm this action.'],
      [/^(copy)$/i, 'Copy this value.'],
      [/^(send)$/i, 'Send this information.'],
      [/^(approve)$/i, 'Approve this item.'],
      [/^(reject|deny)$/i, 'Reject this item.'],
      [/^(reverse)$/i, 'Create a reversal for this transaction.'],
      [/^(generate)$/i, 'Generate the selected report.'],
      [/^(reconcile)$/i, 'Compare recorded and actual balances.'],
      [/^(sign in|log in|login)$/i, 'Sign in to your account.'],
      [/^(show password|hide password)$/i, 'Show or hide your password.'],
      [/^(log out|logout)$/i, 'Sign out of the system.'],
      [/^(profile)$/i, 'Open your account profile.'],
      [/^(invoices)$/i, 'Show the invoice register.'],
      [/^(approvals queue)$/i, 'Show items awaiting approval.'],
      [/^(sales orders)$/i, 'Show recorded sales orders.'],
      [/^(online orders)$/i, 'Show incoming online orders.']
    ];
    for (var i = 0; i < rules.length; i++) {
      if (rules[i][0].test(label)) return rules[i][1];
    }

    var match = /^(add|create|new|edit|delete|remove|view|open|print|download|export|import|upload|approve|reject|reverse|generate|reconcile|refresh|reset|clear|save|submit|send|show|hide|start|stop|activate|deactivate|toggle)\s+(.+)$/i.exec(label);
    if (match) {
      var action = match[1].toLowerCase();
      var subject = match[2].replace(/[.!?]+$/, '').trim().toLowerCase();
      var descriptions = {
        add: 'Add ' + subject + ' to the system.',
        create: 'Create a new ' + subject + '.',
        new: 'Start a new ' + subject + '.',
        edit: 'Edit ' + subject + '.',
        delete: 'Delete ' + subject + '.',
        remove: 'Remove ' + subject + '.',
        view: 'Open ' + subject + '.',
        open: 'Open ' + subject + '.',
        print: 'Print ' + subject + '.',
        download: 'Download ' + subject + '.',
        export: 'Export ' + subject + '.',
        import: 'Import ' + subject + '.',
        upload: 'Upload ' + subject + '.',
        approve: 'Approve ' + subject + '.',
        reject: 'Reject ' + subject + '.',
        reverse: 'Create a reversal for ' + subject + '.',
        generate: 'Generate ' + subject + '.',
        reconcile: 'Reconcile ' + subject + '.',
        refresh: 'Refresh ' + subject + '.',
        reset: 'Reset ' + subject + '.',
        clear: 'Clear ' + subject + '.'
      };
      descriptions.save = 'Save ' + subject + '.';
      descriptions.submit = 'Submit ' + subject + '.';
      descriptions.send = 'Send ' + subject + '.';
      descriptions.show = 'Show ' + subject + '.';
      descriptions.hide = 'Hide ' + subject + '.';
      descriptions.start = 'Start ' + subject + '.';
      descriptions.stop = 'Stop ' + subject + '.';
      descriptions.activate = 'Activate ' + subject + '.';
      descriptions.deactivate = 'Deactivate ' + subject + '.';
      descriptions.toggle = 'Turn ' + subject + ' on or off.';
      return descriptions[action];
    }
    if (!hasExplicitLabel) {
      var idAction = String(el.id || '').toLowerCase();
      if (/(^|[-_])(close|dismiss)([-_]|$)/.test(idAction)) return 'Close this window or panel.';
      if (/(^|[-_])(cancel|discard)([-_]|$)/.test(idAction)) return 'Cancel without saving.';
      if (/(^|[-_])(save|submit)([-_]|$)/.test(idAction)) return 'Save the current changes.';
      if (/(^|[-_])(delete|remove)([-_]|$)/.test(idAction)) return 'Delete this record.';
      if (/(^|[-_])(edit|modify)([-_]|$)/.test(idAction)) return 'Edit this record.';
      if (/(^|[-_])(add|create|new)([-_]|$)/.test(idAction)) return 'Create a new record.';
    }
    var shortLabel = label.length > 90 ? label.slice(0, 87) + '...' : label;
    return 'Open the ' + shortLabel.toLowerCase() + ' section.';
  }

  function apply(root) {
    var buttons = (root || document).querySelectorAll('button, input[type="button"], input[type="submit"], input[type="reset"], [role="button"], a[class*="btn"]');
    for (var i = 0; i < buttons.length; i++) {
      var el = buttons[i];
      if (el.hasAttribute('data-tip')) continue;
      var text = cleanText(el);
      var tip = '';
      for (var j = 0; j < TIPS.length; j++) {
        if (TIPS[j].match(el, text)) {
          tip = TIPS[j].tip;
          break;
        }
      }
      if (!tip) tip = describeButton(el, text);
      el.setAttribute('data-tip', tip);
      if (!el.hasAttribute('aria-label') && !text) {
        var accessibleLabel = String(el.value || el.getAttribute('title') || tip).trim();
        el.setAttribute('aria-label', accessibleLabel);
      }
      el.removeAttribute('title');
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
