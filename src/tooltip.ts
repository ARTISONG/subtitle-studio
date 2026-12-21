// Lightweight tooltips for every element with data-tip (icons have no visible label).
export function initTooltips() {
  const tip = document.getElementById('tip')!;
  let cur: HTMLElement | null = null;
  let timer: number | undefined;
  const hide = () => {
    clearTimeout(timer);
    cur = null;
    tip.classList.add('hidden');
  };
  const show = (el: HTMLElement) => {
    // modal dialogs live in the top layer, so the tooltip must be inside them to be visible
    const host = el.closest('dialog[open]') ?? document.body;
    if (tip.parentElement !== host) host.appendChild(tip);
    tip.textContent = el.dataset.tip ?? '';
    tip.classList.remove('hidden');
    const r = el.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    let x = r.left + r.width / 2 - t.width / 2;
    x = Math.max(6, Math.min(window.innerWidth - t.width - 6, x));
    let y = r.bottom + 8;
    if (y + t.height > window.innerHeight - 6) y = r.top - t.height - 8;
    tip.style.left = `${x}px`;
    tip.style.top = `${y}px`;
  };
  document.addEventListener('pointerover', (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-tip]');
    if (el === cur) return;
    hide();
    if (!el || !el.dataset.tip) return;
    cur = el;
    timer = window.setTimeout(() => cur === el && show(el), 250);
  });
  document.addEventListener('pointerdown', hide, true);
  window.addEventListener('blur', hide);
  // keyboard users get the tooltip on focus
  document.addEventListener('focusin', (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-tip]');
    if (el && (e.target as HTMLElement).matches(':focus-visible')) {
      cur = el;
      show(el);
    }
  });
  document.addEventListener('focusout', hide);
  // tooltips also serve as accessible names for icon-only controls
  const label = () =>
    document.querySelectorAll<HTMLElement>('[data-tip]').forEach((el) => {
      if (!el.getAttribute('aria-label')) el.setAttribute('aria-label', el.dataset.tip!);
    });
  label();
  new MutationObserver(label).observe(document.body, { childList: true, subtree: true });
}
