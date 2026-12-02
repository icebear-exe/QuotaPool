// Buttons must stay visible in every theme. VS Code themes (and forks like Cursor or
// Antigravity) sometimes give buttons a colour that almost matches the background, or
// none at all. This checks the real colours after every theme change and, when a button
// would be hard to see, switches to safe colours (html.qp-btn-fix / html.qp-btn2-fix).

type RGBA = [number, number, number, number];

function parse(c: string): RGBA | null {
  const m = c.match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
}

function lum([r, g, b]: RGBA): number {
  const f = (v: number) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrast(a: RGBA, b: RGBA): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** A button colour laid over the page background (transparent buttons show the page). */
function over(fg: RGBA, bg: RGBA): RGBA {
  const a = fg[3];
  return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
}

function check(): void {
  const root = document.documentElement;
  const page = parse(getComputedStyle(document.body).backgroundColor) ?? [30, 30, 30, 1];
  const pageBg: RGBA = page[3] < 0.5 ? (document.body.classList.contains('vscode-light') ? [255, 255, 255, 1] : [30, 30, 30, 1]) : page;
  const probe = (cls: string): boolean => {
    const b = document.createElement('button');
    b.className = cls;
    b.textContent = 'x';
    b.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none';
    document.body.append(b);
    const s = getComputedStyle(b);
    const bg = over(parse(s.backgroundColor) ?? [0, 0, 0, 0], pageBg);
    const fg = over(parse(s.color) ?? [0, 0, 0, 1], bg);
    const border = parse(s.borderTopColor);
    b.remove();
    // Visible = the button stands out from the page (fill or border) and its label is readable.
    const shape = contrast(bg, pageBg) >= 1.4 || (!!border && border[3] > 0.4 && contrast(over(border, pageBg), pageBg) >= 2);
    return shape && contrast(fg, bg) >= 3;
  };
  // Measure the theme's own colours, without our fixes applied.
  root.classList.remove('qp-btn-fix', 'qp-btn2-fix');
  const primaryOk = probe('');
  const secondaryOk = probe('secondary');
  root.classList.toggle('qp-btn-fix', !primaryOk);
  root.classList.toggle('qp-btn2-fix', !secondaryOk);
}

/** Run once and again whenever VS Code changes the theme (it rewrites body classes and the CSS variables). */
export function keepButtonsVisible(): void {
  // setTimeout, not requestAnimationFrame: frames are paused while the panel is hidden.
  let t: ReturnType<typeof setTimeout> | null = null;
  const run = () => {
    if (t) clearTimeout(t);
    t = setTimeout(check, 30);
  };
  if (document.body) run();
  else document.addEventListener('DOMContentLoaded', run);
  const mo = new MutationObserver(run);
  // Only 'style' on <html>: our own fix classes live there and must not re-trigger this.
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
  if (document.body) mo.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-vscode-theme-id'] });
}
