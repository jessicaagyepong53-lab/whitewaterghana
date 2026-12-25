(function () {
	'use strict';

	function easterSunday(year) {
		const a = year % 19;
		const b = Math.floor(year / 100);
		const c = year % 100;
		const d = Math.floor(b / 4);
		const e = b % 4;
		const f = Math.floor((b + 8) / 25);
		const g = Math.floor((b - f + 1) / 3);
		const h = (19 * a + b - d - g + 15) % 30;
		const i = Math.floor(c / 4);
		const k = c % 4;
		const l = (32 + 2 * e + 2 * i - h - k) % 7;
		const m = Math.floor((a + 11 * h + 22 * l) / 451);
		const month = Math.floor((h + l - 7 * m + 114) / 31) - 1;
		const day = ((h + l - 7 * m + 114) % 31) + 1;
		return new Date(year, month, day);
	}

	function seasonalThemeForDate(date) {
		const year = date.getFullYear();
		const month = date.getMonth();
		const day = date.getDate();
		const calendarDay = new Date(year, month, day).getTime();

		if ((month === 11 && day >= 30) || (month === 0 && day <= 2)) {
			return { name: 'new-year', symbol: '\u2726' };
		}
		if (month === 11 && day >= 20 && day <= 26) {
			return { name: 'christmas', symbol: '\u2744' };
		}
		if (month === 1 && day >= 12 && day <= 15) {
			return { name: 'valentines', symbol: '\u273f' };
		}

		const easter = easterSunday(year);
		const easterDay = new Date(year, easter.getMonth(), easter.getDate()).getTime();
		const goodFriday = new Date(year, easter.getMonth(), easter.getDate() - 2).getTime();
		const easterMonday = new Date(year, easter.getMonth(), easter.getDate() + 1).getTime();
		if (calendarDay >= goodFriday && calendarDay <= easterMonday) {
			return {
				name: 'easter',
				symbol: '\u271d',
				phase: calendarDay < easterDay ? 'good-friday' : 'resurrection',
			};
		}
		return null;
	}

	if (typeof module === 'object' && module.exports) {
		module.exports = seasonalThemeForDate;
	}

	if (typeof document === 'undefined' || !document.body) return;

	const script = document.currentScript;
	if (script && script.src && !document.querySelector('link[data-ww-seasonal-theme]')) {
		const stylesheet = document.createElement('link');
		stylesheet.rel = 'stylesheet';
		stylesheet.href = script.src.replace(/seasonal-theme\.js(?:\?.*)?$/, 'seasonal-theme.css?v=9');
		stylesheet.setAttribute('data-ww-seasonal-theme', '');
		document.head.appendChild(stylesheet);
	}

	let effectKey = '';
	let effectLayer = null;
	let typingTimeout = null;

	function addParticles(layer, count, symbol, sizeRange) {
		for (let i = 0; i < count; i += 1) {
			const particle = document.createElement('span');
			particle.className = 'ww-seasonal-particle';
			particle.textContent = symbol;
			particle.style.left = (((i * 47) % 97) + 1) + '%';
			particle.style.fontSize = (sizeRange[0] + (i % 3) * 2) + 'px';
			particle.style.animationDelay = -((i * 1.3) % 24) + 's';
			particle.style.animationDuration = (26 + (i % 4) * 2) + 's';
			particle.style.setProperty('--ww-drift', ((i % 2 ? 1 : -1) * (18 + i * 2)) + 'px');
			layer.appendChild(particle);
		}
	}

	function setSeasonalEffect(theme) {
		const nextKey = theme ? theme.name + (theme.phase ? '-' + theme.phase : '') : '';
		if (nextKey === effectKey) return;
		if (effectLayer) {
			effectLayer.remove();
			effectLayer = null;
			document.body.classList.remove('ww-seasonal-active');
		}
		effectKey = nextKey;
		if (!theme) return;

		effectLayer = document.createElement('div');
		effectLayer.className = 'ww-seasonal-effects ww-seasonal-effects--' + theme.name;
		effectLayer.setAttribute('aria-hidden', 'true');

		if (theme.name === 'christmas') {
			addParticles(effectLayer, 18, '\u2744', [8, 10]);
		} else if (theme.name === 'new-year') {
			addParticles(effectLayer, 7, '\u2726', [9, 13]);
		} else if (theme.name === 'valentines') {
			addParticles(effectLayer, 5, '\u273f', [10, 14]);
		} else if (theme.name === 'easter') {
			effectLayer.dataset.phase = theme.phase;
			const sunrise = document.createElement('span');
			sunrise.className = 'ww-easter-sunrise';
			const cross = document.createElement('span');
			cross.className = 'ww-easter-cross';
			cross.textContent = '\u271d';
			effectLayer.appendChild(sunrise);
			effectLayer.appendChild(cross);
		}

		document.body.classList.add('ww-seasonal-active');
		document.body.appendChild(effectLayer);
	}

	function updateSeasonalTheme() {
		const theme = seasonalThemeForDate(new Date());
		if (theme) {
			document.body.dataset.season = theme.name;
			document.body.dataset.seasonSymbol = theme.symbol;
			if (theme.phase) document.body.dataset.seasonPhase = theme.phase;
			else delete document.body.dataset.seasonPhase;
		} else {
			delete document.body.dataset.season;
			delete document.body.dataset.seasonSymbol;
			delete document.body.dataset.seasonPhase;
		}
		setSeasonalEffect(theme);
	}

	updateSeasonalTheme();
	function isTextEntryTarget(target) {
		if (!target || !target.tagName) return false;
		if (target.isContentEditable || target.tagName.toLowerCase() === 'textarea') return true;
		if (target.tagName.toLowerCase() !== 'input') return false;
		return !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']
			.includes((target.type || 'text').toLowerCase());
	}

	function pauseSeasonalEffectWhileTyping(event) {
		if (!effectLayer || !isTextEntryTarget(event.target)) return;
		if (event.type === 'keydown' && event.key !== 'Backspace' && event.key !== 'Delete' &&
			(event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey)) return;

		document.body.classList.add('ww-seasonal-typing');
		if (typingTimeout !== null) window.clearTimeout(typingTimeout);
		typingTimeout = window.setTimeout(function () {
			document.body.classList.remove('ww-seasonal-typing');
			typingTimeout = null;
		}, 1800);
	}

	['keydown', 'input', 'compositionstart'].forEach(function (eventName) {
		document.addEventListener(eventName, pauseSeasonalEffectWhileTyping, true);
	});
	window.setInterval(updateSeasonalTheme, 60 * 60 * 1000);
	document.addEventListener('visibilitychange', function () {
		if (!document.hidden) updateSeasonalTheme();
	});
})();
