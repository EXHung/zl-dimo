// Interactive product tour: a dimmed overlay with a spotlight on a data-tour target, a coach-mark arrow and a step card.
// The card is a modal <dialog>, so the browser keeps focus inside it, makes the page inert and routes Escape here.
// Steps are plain data (see tours.mjs); the host supplies navigation, readiness and persistence.

const MARGIN = 12; // minimum distance between the card or spotlight and the viewport edge
const GAP = 44; // space between the spotlight and the card, where the arrow is drawn
const PAD = 8; // spotlight padding around the target
const MIN_LIT = 56; // smallest visible slice of a tall target worth lighting before docking the card

const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const isMac = /mac|iphone|ipad/iu.test(navigator.userAgentData?.platform || navigator.platform || '');
// Real modifier names for the current system: Ctrl/Alt on Windows, ⌘/⌥ on macOS.
export const keyLabels = isMac
  ? { mod: { chip: '⌘', text: 'Command ⌘' }, alt: { chip: '⌥', text: 'Option ⌥' }, shift: { chip: '⇧', text: 'Shift' } }
  : { mod: { chip: 'Ctrl', text: 'Ctrl' }, alt: { chip: 'Alt', text: 'Alt' }, shift: { chip: 'Shift', text: 'Shift' } };
const format = text => String(text ?? '').replace(/\{(mod|alt|shift)\}/gu, (_, key) => keyLabels[key].text);
const clamp = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high));
const snap = value => Math.round(value * devicePixelRatio) / devicePixelRatio;
const shown = node => node.isConnected && node.getClientRects().length > 0 &&
  (node.checkVisibility?.({ visibilityProperty: true }) ?? true);

const mascot = mood => '<div class="preflight-mascot tour-mascot" data-mood="' + mood + '"><div class="mascot-ring"></div>' +
  '<div class="mascot-body"><span class="mascot-handle"></span><span class="mascot-face"><i></i><i></i></span>' +
  '<span class="mascot-smile"></span></div><span class="mascot-spark s1">✦</span><span class="mascot-spark s2">✦</span>' +
  '<span class="mascot-spark s3">•</span></div>';
// Static illustrations only; nothing here comes from data.
const artwork = {
  mascot: mascot('guide'),
  done: mascot('ready'),
  notice: '<div class="tour-art-notice"><span>🔔<i></i></span><span>🏨<i></i></span><span>💰<i></i></span><span>📅<i></i></span></div>',
  files: '<div class="tour-art-files"><span>CSV</span><span>MD</span><span>JSON</span></div>',
};

const cardMarkup = '<div class="tour-head"><span class="tour-count"></span>' +
  '<span class="tour-progress" aria-hidden="true"><span class="tour-progress-fill"></span></span>' +
  '<button type="button" class="tour-skip" data-tour-action="skip" aria-label="Bỏ qua hướng dẫn">Bỏ qua</button></div>' +
  '<div class="tour-body"><div class="tour-art" aria-hidden="true"></div><h2 class="tour-title" id="tour-title"></h2>' +
  '<p class="tour-text" id="tour-text"></p><p class="tour-keys" hidden></p>' +
  '<p class="tour-missing" hidden>Phần này chưa hiển thị trên màn hình, có thể vì chưa có dữ liệu.</p></div>' +
  '<div class="tour-foot"><span class="tour-hint" aria-hidden="true">← → chuyển bước · Esc bỏ qua</span>' +
  '<div class="tour-buttons"><button type="button" class="button outline" data-tour-action="back">Quay lại</button>' +
  '<button type="button" class="button" data-tour-action="next" autofocus>Tiếp tục</button></div></div>' +
  '<p class="tour-live" aria-live="polite"></p>';

class TourSession {
  constructor(tour, steps, host, release) {
    Object.assign(this, { tour, steps, host, release });
    this.index = -1;
    this.run = 0;
    this.busy = false;
    this.alive = false;
    this.frame = 0;
    this.trackTimer = 0;
    this.refitTimer = 0;
    this.events = new AbortController();
  }

  open() {
    this.returnFocus = document.activeElement;
    this.spot = document.createElement('div');
    this.spot.className = 'tour-spot is-center tour-tracking';
    this.spot.setAttribute('aria-hidden', 'true');
    this.arrow = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.arrow.setAttribute('class', 'tour-arrow is-hidden');
    this.arrow.setAttribute('aria-hidden', 'true');
    this.arrow.setAttribute('focusable', 'false');
    const paths = ['tour-arrow-under', 'tour-arrow-under', 'tour-arrow-line', 'tour-arrow-head'].map(css => {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('class', css);
      this.arrow.append(path);
      return path;
    });
    [this.lineUnder, this.headUnder, this.line, this.head] = paths;
    this.dialog = document.createElement('dialog');
    this.dialog.className = 'tour-card tour-tracking';
    this.dialog.dataset.tourId = this.tour.id;
    this.dialog.setAttribute('aria-labelledby', 'tour-title');
    this.dialog.setAttribute('aria-describedby', 'tour-text');
    this.dialog.innerHTML = cardMarkup;
    const find = css => this.dialog.querySelector(css);
    Object.assign(this, {
      count: find('.tour-count'), fill: find('.tour-progress-fill'), skip: find('.tour-skip'), body: find('.tour-body'),
      art: find('.tour-art'), title: find('.tour-title'), text: find('.tour-text'), keys: find('.tour-keys'),
      missing: find('.tour-missing'), back: find('[data-tour-action="back"]'), next: find('[data-tour-action="next"]'),
      live: find('.tour-live'),
    });
    document.body.append(this.spot, this.arrow, this.dialog);
    this.alive = true;
    this.dialog.showModal();
    this.listen();
    if (!reduced()) this.spot.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
    void this.go(0);
  }

  listen() {
    const options = { signal: this.events.signal };
    const schedule = () => this.schedule();
    this.dialog.addEventListener('click', event => this.click(event), options);
    this.dialog.addEventListener('keydown', event => this.key(event), options);
    // Escape asks the dialog to cancel; treat it as skipping. A forced close (repeated Escape) ends the tour too.
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); this.end('dismissed'); }, options);
    this.dialog.addEventListener('close', () => this.end('dismissed'), options);
    addEventListener('resize', () => this.resized(), options);
    addEventListener('scroll', () => this.track(), { ...options, capture: true, passive: true });
    visualViewport?.addEventListener('resize', () => this.resized(), options);
    document.addEventListener('visibilitychange', schedule, options);
    // Re-measure whenever the page or the card changes size or content (re-rendered screens, opened details, fonts).
    this.resizeObserver = new ResizeObserver(schedule);
    this.resizeObserver.observe(document.documentElement);
    this.resizeObserver.observe(this.dialog);
    this.mutationObserver = new MutationObserver(records => {
      if (records.some(record => !this.owns(record.target))) this.schedule();
    });
    this.mutationObserver.observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open', 'class', 'aria-busy'],
    });
  }

  owns(node) {
    return node === this.spot || this.arrow.contains(node) || this.dialog.contains(node);
  }

  click(event) {
    const control = event.target.closest?.('[data-tour-action]');
    if (control) return this.act(control.dataset.tourAction);
    if (event.target !== this.dialog) return;
    const box = this.dialog.getBoundingClientRect();
    const outside = event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
    if (!outside) return;
    // A click on the dimmed page does nothing: keep the keyboard on the main button and nudge the card into view.
    this.next.focus({ preventScroll: true });
    if (!reduced()) this.dialog.animate([{ translate: '0' }, { translate: '-6px 0' }, { translate: '6px 0' }, { translate: '0' }],
      { duration: 260, easing: 'ease-in-out' });
  }

  key(event) {
    if (event.key === 'Tab') return this.wrapFocus(event);
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowRight' && this.index < this.steps.length - 1) { event.preventDefault(); this.act('next'); }
    if (event.key === 'ArrowLeft') { event.preventDefault(); this.act('back'); }
  }

  // Tab and Shift+Tab cycle through the card's buttons instead of leaving the page.
  wrapFocus(event) {
    const controls = [...this.dialog.querySelectorAll('button')].filter(button => !button.hidden && !button.disabled);
    if (!controls.length) return;
    const first = controls[0];
    const last = controls.at(-1);
    const current = document.activeElement;
    if (event.shiftKey && (current === first || !controls.includes(current))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (current === last || !controls.includes(current))) { event.preventDefault(); first.focus(); }
  }

  act(action) {
    if (action === 'skip') return this.end('dismissed');
    if (this.busy) return;
    if (action === 'next') {
      if (this.index >= this.steps.length - 1) return this.end('completed');
      return void this.go(this.index + 1);
    }
    if (action === 'back' && this.index > 0) return void this.go(this.index - 1);
  }

  async go(index) {
    const run = ++this.run;
    const step = this.steps[index];
    this.index = index;
    this.setBusy(true);
    try {
      if (step.view && this.host.currentView() !== step.view) await this.host.navigate(step.view);
      const target = step.target ? await this.waitFor(step, run) : null;
      if (run !== this.run) return;
      this.render(step, index, Boolean(step.target) && !target);
      if (target) await this.reveal(target, run);
      if (run !== this.run) return;
      this.layout(true);
      this.setBusy(false);
      this.next.focus({ preventScroll: true });
    } catch (error) {
      // Never leave the overlay behind: close the tour and report the fault.
      if (run === this.run) this.end('failed');
      globalThis.reportError?.(error);
    }
  }

  setBusy(busy) {
    this.busy = busy;
    this.dialog.setAttribute('aria-busy', String(busy));
  }

  resolve(step) {
    return [...document.querySelectorAll('[data-tour="' + CSS.escape(step.target) + '"]')]
      .find(node => !this.owns(node) && shown(node)) ?? null;
  }

  // Waits until the screen has rendered and the target is visible; gives up after a few seconds and shows the card alone.
  waitFor(step, run) {
    const deadline = performance.now() + (step.wait ?? 4000);
    return new Promise(done => {
      const check = () => {
        if (run !== this.run || !this.alive) return done(null);
        const ready = (!step.view || this.host.currentView() === step.view) && this.host.ready();
        const target = ready ? this.resolve(step) : null;
        if (target || performance.now() >= deadline) return done(target);
        setTimeout(check, 80);
      };
      check();
    });
  }

  render(step, index, missing) {
    const total = this.steps.length;
    const intro = step.kind === 'intro';
    const last = index === total - 1;
    this.dialog.dataset.step = String(index + 1);
    this.count.textContent = 'Bước ' + (index + 1) + '/' + total;
    this.fill.style.transform = 'scaleX(' + (index + 1) / total + ')';
    this.title.textContent = step.title;
    this.text.textContent = format(step.text);
    this.art.innerHTML = artwork[step.art] ?? '';
    this.art.hidden = !artwork[step.art];
    this.keys.replaceChildren(...(step.keys ?? []).flatMap((key, position) => {
      const chip = document.createElement('kbd');
      chip.textContent = keyLabels[key]?.chip ?? key;
      return position ? [document.createTextNode(' + '), chip] : [chip];
    }));
    this.keys.hidden = !step.keys?.length;
    this.missing.hidden = !missing;
    this.skip.hidden = intro;
    this.back.textContent = intro ? 'Bỏ qua hướng dẫn' : 'Quay lại';
    this.back.dataset.tourAction = intro ? 'skip' : 'back';
    this.back.hidden = !intro && index === 0;
    this.next.textContent = intro ? 'Bắt đầu hướng dẫn' : last ? 'Hoàn thành' : 'Tiếp tục';
    this.live.textContent = 'Bước ' + (index + 1) + ' trên ' + total + '. ' + step.title + '. ' + format(step.text);
    if (!reduced()) this.body.animate([{ opacity: 0, translate: '0 6px' }, { opacity: 1, translate: '0 0' }],
      { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }

  // Scrolls the target near the top of the window when it is off screen or leaves no room for the card.
  async reveal(target, run) {
    const height = document.documentElement.clientHeight;
    const box = target.getBoundingClientRect();
    const placed = this.place(this.lit(box));
    if (box.top >= MARGIN && box.bottom <= height - MARGIN && placed.side !== 'dock' && !placed.clipped) return;
    const top = Math.max(0, scrollY + box.top - MARGIN - PAD);
    if (Math.abs(top - scrollY) < 2) return;
    scrollTo({ top, behavior: reduced() ? 'instant' : 'smooth' });
    await this.settle(run);
  }

  settle(run) {
    return new Promise(done => {
      const started = performance.now();
      let last = scrollY;
      let still = 0;
      const check = () => {
        still = Math.abs(scrollY - last) < 0.5 ? still + 1 : 0;
        last = scrollY;
        if (still >= 2 || run !== this.run || performance.now() - started > 1000) return done();
        setTimeout(check, 50);
      };
      setTimeout(check, 50);
    });
  }

  // While the page scrolls the spotlight follows the target without easing, then smooth transitions return.
  track() {
    for (const node of [this.spot, this.arrow, this.dialog]) node.classList.add('tour-tracking');
    clearTimeout(this.trackTimer);
    this.trackTimer = setTimeout(() => {
      for (const node of [this.spot, this.arrow, this.dialog]) node.classList.remove('tour-tracking');
    }, 160);
    this.schedule();
  }

  // Window resized, maximised or restored: follow the target at once, then bring it back into view if it moved away.
  resized() {
    this.schedule();
    clearTimeout(this.refitTimer);
    this.refitTimer = setTimeout(() => {
      const step = this.steps[this.index];
      const target = this.alive && !this.busy && step?.target ? this.resolve(step) : null;
      if (target) void this.reveal(target, this.run).then(() => this.layout());
    }, 180);
  }

  schedule() {
    if (this.alive && !this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.layout(); });
  }

  viewport() {
    return { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
  }

  // Padded target box limited to the visible window, or null when the target is scrolled out of view.
  lit(box) {
    const { width, height } = this.viewport();
    const area = { left: Math.max(box.left - PAD, 4), top: Math.max(box.top - PAD, 4),
      right: Math.min(box.right + PAD, width - 4), bottom: Math.min(box.bottom + PAD, height - 4) };
    return area.right - area.left >= 8 && area.bottom - area.top >= 8 ? area : null;
  }

  // Picks a side with room for the whole card; tall targets keep their top lit with the card underneath.
  place(area, preferred) {
    const { width, height } = this.viewport();
    const cardWidth = this.dialog.offsetWidth;
    const cardHeight = this.dialog.offsetHeight;
    const centred = { side: 'center', x: (width - cardWidth) / 2, y: Math.max(MARGIN, (height - cardHeight) / 2) };
    if (!area) return centred;
    const across = x => clamp(x, MARGIN, width - MARGIN - cardWidth);
    const down = y => clamp(y, MARGIN, height - MARGIN - cardHeight);
    const middleX = (area.left + area.right) / 2;
    const middleY = (area.top + area.bottom) / 2;
    const fits = {
      bottom: () => height - area.bottom >= GAP + cardHeight + MARGIN && { x: across(middleX - cardWidth / 2), y: area.bottom + GAP },
      top: () => area.top >= GAP + cardHeight + MARGIN && { x: across(middleX - cardWidth / 2), y: area.top - GAP - cardHeight },
      right: () => width - area.right >= GAP + cardWidth + MARGIN && { x: area.right + GAP, y: down(middleY - cardHeight / 2) },
      left: () => area.left >= GAP + cardWidth + MARGIN && { x: area.left - GAP - cardWidth, y: down(middleY - cardHeight / 2) },
    };
    for (const side of new Set([preferred, 'bottom', 'top', 'right', 'left'].filter(Boolean))) {
      const spot = fits[side]?.();
      if (spot) return { side, area, ...spot };
    }
    const floor = height - MARGIN - cardHeight - GAP;
    if (floor - area.top >= MIN_LIT) {
      const clipped = { ...area, bottom: Math.min(area.bottom, floor) };
      return { side: 'bottom', clipped: true, area: clipped, x: across(middleX - cardWidth / 2), y: clipped.bottom + GAP };
    }
    // Not enough room anywhere (very small window): dock the card at the bottom.
    return { side: 'dock', area, x: across((width - cardWidth) / 2), y: down(height - MARGIN - cardHeight) };
  }

  layout(stepChanged = false) {
    if (!this.alive || this.index < 0) return;
    const step = this.steps[this.index];
    const target = step.target ? this.resolve(step) : null;
    const box = target?.getBoundingClientRect();
    const placed = this.place(box ? this.lit(box) : null, step.placement);
    const { width, height } = this.viewport();
    const lit = placed.side !== 'center';
    this.spot.classList.toggle('is-center', !lit);
    if (lit) {
      const { area } = placed;
      const radius = Math.min(24, (parseFloat(getComputedStyle(target).borderTopLeftRadius) || 0) + PAD);
      this.spot.style.transform = 'translate(' + snap(area.left) + 'px,' + snap(area.top) + 'px)';
      this.spot.style.width = snap(area.right - area.left) + 'px';
      this.spot.style.height = snap(area.bottom - area.top) + 'px';
      this.spot.style.borderRadius = radius + 'px';
    } else {
      this.spot.style.transform = 'translate(' + snap(width / 2) + 'px,' + snap(height / 2) + 'px)';
      this.spot.style.width = '0px';
      this.spot.style.height = '0px';
    }
    this.dialog.dataset.side = placed.side;
    this.dialog.style.transform = 'translate(' + snap(placed.x) + 'px,' + snap(placed.y) + 'px)';
    this.drawArrow(placed, stepChanged);
    if (!this.dialog.classList.contains('is-placed')) {
      this.dialog.classList.add('is-placed');
      if (!reduced()) this.dialog.animate([{ opacity: 0, translate: '0 8px' }, { opacity: 1, translate: '0 0' }],
        { duration: 240, easing: 'cubic-bezier(.2,.8,.2,1)' });
      requestAnimationFrame(() => {
        if (!this.alive) return;
        this.spot.classList.remove('tour-tracking');
        this.dialog.classList.remove('tour-tracking');
      });
    }
  }

  // Curved coach-mark arrow from the card edge to the spotlight edge, drawn in when the step changes.
  drawArrow(placed, animate) {
    const { side, area } = placed;
    if (!['bottom', 'top', 'right', 'left'].includes(side)) return this.arrow.classList.add('is-hidden');
    const cardWidth = this.dialog.offsetWidth;
    const cardHeight = this.dialog.offsetHeight;
    const vertical = side === 'bottom' || side === 'top';
    let start;
    let end;
    if (vertical) {
      const x = clamp((area.left + area.right) / 2, placed.x + 28, placed.x + cardWidth - 28);
      start = [x, side === 'bottom' ? placed.y - 6 : placed.y + cardHeight + 6];
      end = [clamp(x, area.left + 16, area.right - 16), side === 'bottom' ? area.bottom + 8 : area.top - 8];
    } else {
      const y = clamp((area.top + area.bottom) / 2, placed.y + 28, placed.y + cardHeight - 28);
      start = [side === 'right' ? placed.x - 6 : placed.x + cardWidth + 6, y];
      end = [side === 'right' ? area.right + 8 : area.left - 8, clamp(y, area.top + 16, area.bottom - 16)];
    }
    const dx = end[0] - start[0];
    const dy = end[1] - start[1];
    const length = Math.hypot(dx, dy);
    if (length < 14) return this.arrow.classList.add('is-hidden');
    const bow = Math.min(16, length * 0.35);
    const control = [(start[0] + end[0]) / 2 - dy / length * bow, (start[1] + end[1]) / 2 + dx / length * bow];
    const angle = Math.atan2(end[1] - control[1], end[0] - control[0]);
    const wing = turn => [end[0] - 10 * Math.cos(angle + turn), end[1] - 10 * Math.sin(angle + turn)];
    const point = ([x, y]) => snap(x) + ' ' + snap(y);
    const line = 'M' + point(start) + ' Q' + point(control) + ' ' + point(end);
    const head = 'M' + point(wing(-0.5)) + ' L' + point(end) + ' L' + point(wing(0.5));
    this.lineUnder.setAttribute('d', line);
    this.line.setAttribute('d', line);
    this.headUnder.setAttribute('d', head);
    this.head.setAttribute('d', head);
    this.arrow.classList.remove('is-hidden');
    if (!animate || reduced()) return;
    const total = this.line.getTotalLength();
    const draw = [{ strokeDasharray: total, strokeDashoffset: total }, { strokeDasharray: total, strokeDashoffset: 0 }];
    for (const path of [this.lineUnder, this.line]) path.animate(draw, { duration: 360, delay: 140, easing: 'ease-out', fill: 'backwards' });
    for (const path of [this.headUnder, this.head]) path.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, delay: 460, fill: 'backwards' });
  }

  end(status) {
    if (!this.alive) return;
    this.alive = false;
    this.run++;
    cancelAnimationFrame(this.frame);
    clearTimeout(this.trackTimer);
    clearTimeout(this.refitTimer);
    this.events.abort();
    this.resizeObserver?.disconnect();
    this.mutationObserver?.disconnect();
    if (this.dialog.open) this.dialog.close();
    this.dialog.remove();
    const leftovers = [this.spot, this.arrow];
    if (reduced()) for (const node of leftovers) node.remove();
    else {
      Promise.all(leftovers.map(node => node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, fill: 'forwards' }).finished))
        .catch(() => {}).finally(() => { for (const node of leftovers) node.remove(); });
    }
    this.release(this);
    this.host.onFinish?.({ tour: this.tour, status, step: this.index + 1, total: this.steps.length });
    const back = this.returnFocus;
    if (back?.isConnected && back !== document.body && typeof back.focus === 'function') back.focus({ preventScroll: true });
  }
}

// One tour at a time. host = { currentView(), navigate(view), ready(), onFinish({ tour, status, step, total }) }.
// status is 'completed', 'dismissed', 'replaced' (another tour started) or 'failed'.
export function createTour(host) {
  let session = null;
  return {
    get active() { return session !== null; },
    get current() { return session?.tour ?? null; },
    start(tour, { steps = tour.steps } = {}) {
      session?.end('replaced');
      if (!steps.length) return;
      session = new TourSession(tour, steps, host, finished => { if (session === finished) session = null; });
      session.open();
    },
    stop() { session?.end('replaced'); },
  };
}
