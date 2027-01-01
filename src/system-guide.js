(function (root, factory) {
	const guide = factory();
	if (typeof module === 'object' && module.exports) module.exports = guide;
	else root.WWSystemGuide = guide;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
	'use strict';

	const STAFF_STEPS = [
		{
			title: 'Welcome to your workspace',
			page: '',
			steps: [
				'This walkthrough covers the pages available to your role.',
				'Use the sidebar to open a module, then use its tabs to find the task you need.',
				'The controls you see can depend on the edit rights assigned to your account.',
			],
		},
		{
			title: 'Inventory & Stock',
			page: 'inventory',
			steps: [
				'Choose the month you are working in before adding a dated record.',
				'Open Raw Materials, Finished Products, Equipment, or Customers to find that record type.',
				'Choose the relevant Add button, enter the actual details, review them, and save.',
				'If you cannot edit or remove a record, do not work around the restriction; ask your supervisor or manager.',
			],
		},
		{
			title: 'Sales & Invoicing',
			page: 'invoices',
			steps: [
				'Select the correct month before recording sales.',
				'Use Add Sales Order for a confirmed order and Add Invoice to prepare a customer invoice.',
				'Enter the customer, date, items, quantity, price, payment details, and any vehicle details shown on the form.',
				'An invoice awaiting approval is not yet approved. Check its status before telling a customer it is final.',
			],
		},
		{
			title: 'Purchase & Vendors',
			page: 'vendors',
			steps: [
				'Open Suppliers to find or add the supplier and their payment terms.',
				'Open Purchase Orders and choose Add Purchase Order.',
				'Enter the supplier, items, quantities, unit costs, and expected date; review before saving.',
				'Open purchase orders feed the Accounts Payable view, so avoid duplicate orders.',
			],
		},
		{
			title: 'Your permissions',
			page: '',
			steps: [
				'New staff and supervisor accounts are normally add-only.',
				'Edit or delete controls appear only when that right has been granted to your account.',
				'Where the system offers an approval request, include a clear reason and wait for the decision.',
				'Never use another person’s login or share your password to complete a restricted action.',
			],
		},
		{
			title: 'Button help',
			page: '',
			steps: [
				'Hover over a button, or move keyboard focus to it, to see a short description of its action.',
				'Use Cancel to leave a form without saving; use Save only after reviewing the entered details.',
				'If a button is hidden or access is denied, contact your supervisor or manager rather than trying another route.',
			],
		},
	];

	const MANAGEMENT_STEPS = [
		{
			title: 'Welcome to the management workspace',
			page: '',
			steps: [
				'Your role has access to the management modules shown in the sidebar.',
				'Use this walkthrough to move from daily monitoring to approvals, records, and review.',
				'Some sensitive operations are restricted to the CEO even when a Manager can access the module.',
			],
		},
		{
			title: 'Dashboard',
			page: 'dashboard',
			steps: [
				'Start here for the current operating snapshot, stock alerts, sales indicators, and recent activity.',
				'Use the dashboard to identify items needing attention, then open the owning module to investigate.',
				'Confirm the reporting period before comparing figures.',
			],
		},
		{
			title: 'Inventory & Stock',
			page: 'inventory',
			steps: [
				'Choose the year and month, then review Raw Materials, Finished Products, Equipment, and Customers.',
				'Use Add or Edit for supported records; verify units, dates, locations, and source evidence.',
				'For a posted or material stock correction, record the reason and follow the approval controls shown by the system.',
			],
		},
		{
			title: 'Sales & Invoicing',
			page: 'invoices',
			steps: [
				'Choose the correct sales month before adding or reviewing orders and invoices.',
				'Open the invoice detail by selecting a row; verify customer, amount, payment, and status.',
				'Use the Approvals Queue tab to review invoices submitted for approval and check their history.',
				'Do not treat a pending invoice as approved or paid.',
			],
		},
		{
			title: 'Purchase & Vendors',
			page: 'vendors',
			steps: [
				'Review supplier contacts and payment terms in Suppliers.',
				'Review purchase order items, amounts, expected dates, and status in Purchase Orders.',
				'Open orders flow into Accounts Payable; investigate duplicates and unmatched payments.',
			],
		},
		{
			title: 'Accounting & Reconciliation',
			page: 'accounting',
			steps: [
				'Use the General Ledger for posted accounting entries and Cashbook for cash activity.',
				'Use the Reconciliation tab to compare a bank or MoMo statement closing balance with its mapped Asset account.',
				'Explain differences and resubmissions in the note; each reconciliation submission is retained in history.',
				'Review Trial Balance and period status before closing. A report that shows an imbalance needs accountant review.',
			],
		},
		{
			title: 'Production',
			page: 'production',
			steps: [
				'Review product and production-batch records and enter actual quantities and costs.',
				'Check batch profitability and cost breakdowns against source documents.',
				'Correct errors through the available approval or reversal workflow, not by concealing the original record.',
			],
		},
		{
			title: 'Reports & Analytics',
			page: 'reports',
			steps: [
				'Choose All Time, Per Year, or Per Month. For a month, select both Year and Month.',
				'Use the ledger Profit or Loss, Trial Balance, and Statement of Financial Position downloads when reviewing posted ledger data.',
				'The Operational Profit Estimate uses mixed operational sources and is not a ledger financial statement.',
				'Ledger reports exclude records not posted to the General Ledger; resolve any imbalance before relying on them.',
			],
		},
		{
			title: 'Record Vault',
			page: 'vault',
			steps: [
				'Use folders to organize supporting documents such as invoices, receipts, and approvals.',
				'Check the document belongs to the correct period and transaction before linking or storing it.',
				'Follow the organisation’s retention and access rules for confidential records.',
			],
		},
		{
			title: 'Approval Queue',
			page: 'approvals',
			steps: [
				'Review who submitted each request, the module, timestamp, reason, and proposed change.',
				'Approve only when authority and supporting evidence are adequate; otherwise reject or request clarification.',
				'Use the Sales & Invoicing Approvals Queue for invoice approval status and the Approval Queue for other pending requests.',
			],
		},
		{
			title: 'Users, access, and company accounts',
			page: 'users',
			steps: [
				'Use User Management to review assigned roles and individual edit/delete rights.',
				'Grant only the access needed for the employee’s duties; review permissions when responsibilities change.',
				'Company Accounts stores the organisation’s bank and MoMo account details used by the reconciliation workflow.',
				'Some particularly sensitive actions are CEO-only. The system will deny those actions to Managers.',
			],
		},
	];

	function getTour(role) {
		const normalizedRole = String(role || '').trim().toLowerCase();
		const management = normalizedRole === 'ceo' || normalizedRole === 'manager';
		return {
			role: management ? normalizedRole : (normalizedRole === 'supervisor' ? 'supervisor' : 'staff'),
			roleLabel: management
				? (normalizedRole === 'ceo' ? 'CEO' : 'Manager')
				: (normalizedRole === 'supervisor' ? 'Supervisor' : 'Staff'),
			title: management ? 'Management walkthrough' : 'Staff & Supervisor walkthrough',
			steps: (management ? MANAGEMENT_STEPS : STAFF_STEPS).map((step) => ({
				title: step.title,
				page: step.page,
				steps: step.steps.slice(),
			})),
		};
	}

	function mount(options) {
		if (typeof document === 'undefined' || !document.body || document.getElementById('ww-guide-launch')) return;
		const role = String(options && options.role || window.__wwCurrentUser?.role || window.__wwUserRole || localStorage.getItem('ww_user_role') || 'staff');
		const tour = getTour(role);
		const style = document.createElement('style');
		style.id = 'ww-guide-styles';
		style.textContent = [
			'#ww-guide-launch{position:fixed;left:18px;right:auto;bottom:18px;z-index:9996;border:0;border-radius:999px;padding:12px 18px;background:#1a56db;color:#fff;font:600 14px system-ui;box-shadow:0 6px 20px #0f172a40;cursor:pointer}',
			'#ww-guide-overlay{position:fixed;inset:0;z-index:99990;background:#0f172a99;display:none;align-items:center;justify-content:center;padding:16px}',
			'#ww-guide-dialog{background:#fff;color:#0f172a;width:min(720px,100%);max-height:min(86vh,760px);overflow:auto;border-radius:16px;box-shadow:0 20px 70px #02061766;font:15px/1.55 system-ui,-apple-system,Segoe UI,sans-serif}',
			'#ww-guide-dialog header{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;padding:20px 22px 12px;border-bottom:1px solid #e2e8f0}',
			'#ww-guide-dialog h2,#ww-guide-dialog h3{margin:0;color:#0f172a}',
			'#ww-guide-dialog header p{margin:4px 0 0;color:#475569;font-size:13px}',
			'#ww-guide-close{border:0;background:#f1f5f9;border-radius:8px;padding:8px 11px;font-size:18px;cursor:pointer}',
			'#ww-guide-progress{height:6px;background:#e2e8f0;margin:16px 22px 0;border-radius:8px;overflow:hidden}',
			'#ww-guide-progress span{display:block;height:100%;background:#1a56db;width:0;transition:width .2s}',
			'#ww-guide-content{padding:18px 24px 12px}',
			'#ww-guide-content ol{padding-left:22px}',
			'#ww-guide-content li{margin:10px 0}',
			'#ww-guide-page-link{display:inline-block;margin-top:8px;color:#1d4ed8;font-weight:600}',
			'#ww-guide-footer{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:14px 22px 20px;border-top:1px solid #e2e8f0}',
			'#ww-guide-footer button{border:0;border-radius:8px;padding:10px 15px;background:#1a56db;color:#fff;font-weight:600;cursor:pointer}',
			'#ww-guide-footer button:disabled{background:#cbd5e1;color:#64748b;cursor:not-allowed}',
			'#ww-guide-count{color:#64748b;font-size:13px}',
			'@media(max-width:600px){#ww-guide-launch{left:12px;right:auto;bottom:12px}#ww-guide-dialog header,#ww-guide-content,#ww-guide-footer{padding-left:16px;padding-right:16px}}',
		].join('');
		document.head.appendChild(style);

		const launch = document.createElement('button');
		launch.id = 'ww-guide-launch';
		launch.type = 'button';
		launch.textContent = 'System Guide';
		launch.setAttribute('aria-haspopup', 'dialog');
		document.body.appendChild(launch);

		const overlay = document.createElement('div');
		overlay.id = 'ww-guide-overlay';
		overlay.innerHTML = '<section id="ww-guide-dialog" role="dialog" aria-modal="true" aria-labelledby="ww-guide-title"><header><div><h2 id="ww-guide-title"></h2><p id="ww-guide-role"></p></div><button id="ww-guide-close" type="button" aria-label="Close walkthrough">&times;</button></header><div id="ww-guide-progress" role="progressbar" aria-valuemin="1" aria-valuemax="1" aria-valuenow="1"><span></span></div><div id="ww-guide-content"></div><footer id="ww-guide-footer"><button id="ww-guide-prev" type="button">Previous</button><span id="ww-guide-count"></span><button id="ww-guide-next" type="button">Next</button></footer></section>';
		document.body.appendChild(overlay);

		const title = document.getElementById('ww-guide-title');
		const roleLabel = document.getElementById('ww-guide-role');
		const content = document.getElementById('ww-guide-content');
		const progress = document.querySelector('#ww-guide-progress span');
		const progressBar = document.getElementById('ww-guide-progress');
		const count = document.getElementById('ww-guide-count');
		const previous = document.getElementById('ww-guide-prev');
		const next = document.getElementById('ww-guide-next');
		let currentStep = 0;
		let priorFocus = null;

		title.textContent = tour.title;
		roleLabel.textContent = `Signed in as ${tour.roleLabel}. Button descriptions are available by hovering or keyboard-focusing buttons.`;

		function renderStep() {
			const step = tour.steps[currentStep];
			const list = document.createElement('ol');
			step.steps.forEach((text) => {
				const item = document.createElement('li');
				item.textContent = text;
				list.appendChild(item);
			});
			content.replaceChildren();
			const heading = document.createElement('h3');
			heading.textContent = step.title;
			content.appendChild(heading);
			content.appendChild(list);
			if (step.page) {
				const link = document.createElement('a');
				link.id = 'ww-guide-page-link';
				link.href = `${window.location.pathname.includes('/pages/') ? '' : 'pages/'}${step.page}.html`;
				link.textContent = `Open ${step.title}`;
				content.appendChild(link);
			}
			previous.disabled = currentStep === 0;
			next.textContent = currentStep === tour.steps.length - 1 ? 'Finish' : 'Next';
			count.textContent = `Step ${currentStep + 1} of ${tour.steps.length}`;
			progress.style.width = `${((currentStep + 1) / tour.steps.length) * 100}%`;
			progressBar.setAttribute('aria-valuemax', String(tour.steps.length));
			progressBar.setAttribute('aria-valuenow', String(currentStep + 1));
		}

		function close() {
			overlay.style.display = 'none';
			if (priorFocus && typeof priorFocus.focus === 'function') priorFocus.focus();
		}
		launch.addEventListener('click', () => {
			priorFocus = document.activeElement;
			currentStep = 0;
			renderStep();
			overlay.style.display = 'flex';
			document.getElementById('ww-guide-close').focus();
		});
		document.getElementById('ww-guide-close').addEventListener('click', close);
		overlay.addEventListener('click', (event) => {
			if (event.target === overlay) close();
		});
		document.addEventListener('keydown', (event) => {
			if (overlay.style.display !== 'flex') return;
			if (event.key === 'Escape') close();
			if (event.key === 'ArrowRight' && currentStep < tour.steps.length - 1) {
				currentStep += 1;
				renderStep();
			}
			if (event.key === 'ArrowLeft' && currentStep > 0) {
				currentStep -= 1;
				renderStep();
			}
		});
		previous.addEventListener('click', () => {
			if (currentStep === 0) return;
			currentStep -= 1;
			renderStep();
		});
		next.addEventListener('click', () => {
			if (currentStep < tour.steps.length - 1) {
				currentStep += 1;
				renderStep();
				return;
			}
			close();
		});
	}

	return { getTour, mount };
}));
