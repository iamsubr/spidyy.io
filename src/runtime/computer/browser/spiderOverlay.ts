// In-page crawler visualisation injected into the visible Spidyy tab. A procedural stick-figure
// spider walks over the real page; its feet plant on nearby links, every link it touches is boxed
// by its crawl status, extracted text is highlighted, and labels of relevant links pop out.
// It is purely a view: the Node-side TabCrawler decides what to visit from real frontier state.
// Lives in a closed shadow root with pointer-events:none so it never interferes with the page.

export const SPIDER_OVERLAY = String.raw`(() => {
  if (window.__spidyy && document.getElementById('__spidyy_host')) return true;
  const host = document.createElement('div');
  host.id = '__spidyy_host';
  host.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;overflow:visible;z-index:2147483647;pointer-events:none;';
  const root = host.attachShadow({ mode: 'closed' });
  (document.body || document.documentElement).appendChild(host);
  const cssText = [
    '.layer{position:absolute;left:0;top:0;width:0;height:0;pointer-events:none}',
    '.box{position:absolute;border:1.5px solid #4aa8ff;border-radius:2px;box-sizing:border-box;transition:opacity .6s;}',
    '.box.found{border-color:rgba(74,168,255,.85)}',
    '.box.relevant{border-color:#35d0ff;background:rgba(53,208,255,.28);box-shadow:0 0 0 2px rgba(53,208,255,.25)}',
    '.box.skip{border-color:rgba(150,150,170,.5);border-style:dashed}',
    '.box.blocked{border-color:#ff5c7a;background:rgba(255,92,122,.12)}',
    '.box.follow{border:2px solid #ff3fa4;background:rgba(255,63,164,.22);box-shadow:0 0 14px rgba(255,63,164,.6)}',
    '.box.extract{border:none;background:rgba(255,63,164,.16);border-left:3px solid #ff3fa4}',
    '.tag{position:absolute;white-space:nowrap;font-weight:600;padding:1px 6px;border-radius:3px;transition:transform 2.6s cubic-bezier(.2,.7,.2,1),opacity 2.6s ease-in;will-change:transform,opacity}',
    '.tag.c{background:#35d0ff;color:#06131c}',
    '.tag.p{background:#ff3fa4;color:#fff}',
    '.tag.o{background:transparent;color:#4aa8ff;text-shadow:0 0 6px rgba(0,0,0,.35)}',
    '.tag.b{background:#7c5cff;color:#fff}',
    '.cv{position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none}',
    '.hud{position:fixed;right:14px;top:14px;font:600 12px/1.35 -apple-system,Helvetica,sans-serif;color:#e8ecff;background:rgba(8,10,20,.86);border:1px solid rgba(74,168,255,.5);border-radius:10px;padding:8px 11px;min-width:190px;box-shadow:0 8px 24px rgba(0,0,0,.35);backdrop-filter:blur(6px)}',
    '.hud b{color:#35d0ff}.hud .s{color:#ff6fbd}.hud .m{color:#9aa3c0;font-weight:500;font-size:11px;margin-top:3px;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  ].join('');
  // Constructable stylesheets are not blocked by a page's CSP (works in the user's own Chrome too).
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    root.adoptedStyleSheets = [sheet];
  } catch (e) {
    const css = document.createElement('style');
    css.textContent = cssText;
    root.appendChild(css);
  }
  const layer = document.createElement('div'); layer.className = 'layer'; root.appendChild(layer);
  const cv = document.createElement('canvas'); cv.className = 'cv'; root.appendChild(cv);
  const hud = document.createElement('div'); hud.className = 'hud'; hud.innerHTML = '<b>Spidyy</b> · crawling'; root.appendChild(hud);
  const ctx = cv.getContext('2d');

  const R = 92, LEGS = 8, SCALE = 1.8;
  const sx = () => window.scrollX, sy = () => window.scrollY;
  const body = { x: sx() + innerWidth * 0.5, y: sy() + innerHeight * 0.35 };
  const target = { x: body.x, y: body.y };
  let speed = 0.12;
  // Body: a small irregular cluster of joints, like the reference.
  const core = [[0, 0], [-11, -6], [9, -9], [12, 6], [-6, 11], [2, -15], [-14, 5]].map(([a, b]) => [a * SCALE, b * SCALE]);
  const legs = [];
  for (let i = 0; i < LEGS; i++) {
    const a = (i / LEGS) * Math.PI * 2 + 0.2;
    legs.push({ a, foot: { x: body.x + Math.cos(a) * R, y: body.y + Math.sin(a) * R }, from: null, to: null, t: 1, bend: i % 2 ? 1 : -1 });
  }
  let anchors = [];
  const threads = [];
  let stepTurn = 0;

  function snap(ix, iy) {
    let best = null, bd = 60;
    for (const p of anchors) {
      const d = Math.hypot(p.x - ix, p.y - iy);
      if (d < bd) { bd = d; best = p; }
    }
    return best ? { x: best.x, y: best.y } : { x: ix, y: iy };
  }

  function update() {
    body.x += (target.x - body.x) * speed;
    body.y += (target.y - body.y) * speed;
    const moving = Math.hypot(target.x - body.x, target.y - body.y) > 2;
    // Alternate leg groups step, like a walking gait.
    legs.forEach((l, i) => {
      if (l.t < 1) {
        l.t = Math.min(1, l.t + 0.16);
        const e = l.t < 0.5 ? 2 * l.t * l.t : 1 - Math.pow(-2 * l.t + 2, 2) / 2;
        l.foot.x = l.from.x + (l.to.x - l.from.x) * e;
        l.foot.y = l.from.y + (l.to.y - l.from.y) * e - Math.sin(l.t * Math.PI) * 18;
        return;
      }
      const ix = body.x + Math.cos(l.a) * R * (1 + 0.12 * Math.sin(Date.now() / 400 + i));
      const iy = body.y + Math.sin(l.a) * R * 0.82;
      const d = Math.hypot(l.foot.x - ix, l.foot.y - iy);
      if ((d > 48 && (i % 2) === stepTurn) || d > 120) {
        l.from = { x: l.foot.x, y: l.foot.y };
        l.to = snap(ix, iy);
        l.t = 0;
      }
    });
    if (moving && Math.random() < 0.08) stepTurn = 1 - stepTurn;
  }

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== innerWidth * dpr || cv.height !== innerHeight * dpr) { cv.width = innerWidth * dpr; cv.height = innerHeight * dpr; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    const ox = -sx(), oy = -sy();
    const now = Date.now();
    // Silk threads to recently touched links.
    for (let i = threads.length - 1; i >= 0; i--) {
      const t = threads[i];
      const age = (now - t.at) / t.life;
      if (age >= 1) { threads.splice(i, 1); continue; }
      ctx.strokeStyle = t.color.replace('A', String(0.85 * (1 - age)));
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(body.x + ox, body.y + oy); ctx.lineTo(t.x + ox, t.y + oy); ctx.stroke();
    }
    // Legs: body → knee → foot.
    ctx.lineWidth = 2.4; ctx.strokeStyle = '#4aa8ff'; ctx.lineCap = 'round';
    for (const l of legs) {
      const mx = (body.x + l.foot.x) / 2, my = (body.y + l.foot.y) / 2;
      const dx = l.foot.x - body.x, dy = l.foot.y - body.y, len = Math.hypot(dx, dy) || 1;
      const kx = mx + (-dy / len) * 28 * l.bend, ky = my + (dx / len) * 28 * l.bend - 16;
      ctx.beginPath(); ctx.moveTo(body.x + ox, body.y + oy); ctx.lineTo(kx + ox, ky + oy); ctx.lineTo(l.foot.x + ox, l.foot.y + oy); ctx.stroke();
      ctx.fillStyle = '#ff4f9a';
      ctx.beginPath(); ctx.arc(kx + ox, ky + oy, 3.6, 0, 7); ctx.fill();
      ctx.beginPath(); ctx.arc(l.foot.x + ox, l.foot.y + oy, 3, 0, 7); ctx.fill();
    }
    // Body cluster.
    ctx.strokeStyle = '#4aa8ff'; ctx.lineWidth = 2.2;
    ctx.beginPath();
    for (let i = 1; i < core.length; i++) { ctx.moveTo(body.x + ox, body.y + oy); ctx.lineTo(body.x + core[i][0] + ox, body.y + core[i][1] + oy); }
    for (let i = 1; i < core.length; i++) { const n = core[i % (core.length - 1) + 1]; ctx.moveTo(body.x + core[i][0] + ox, body.y + core[i][1] + oy); ctx.lineTo(body.x + n[0] + ox, body.y + n[1] + oy); }
    ctx.stroke();
    ctx.fillStyle = '#ff4f9a';
    for (const c of core) { ctx.beginPath(); ctx.arc(body.x + c[0] + ox, body.y + c[1] + oy, c === core[0] ? 5.5 : 3.4, 0, 7); ctx.fill(); }
  }

  function loop() { update(); draw(); requestAnimationFrame(loop); }
  requestAnimationFrame(loop);

  const FONTS = ['Georgia, "Times New Roman", serif', 'ui-monospace, Menlo, monospace', '-apple-system, Helvetica, sans-serif'];
  function box(r, kind, life) {
    const b = document.createElement('div');
    b.className = 'box ' + kind;
    b.style.left = (r.x - 2) + 'px'; b.style.top = (r.y - 1) + 'px'; b.style.width = (r.w + 4) + 'px'; b.style.height = (r.h + 2) + 'px';
    layer.appendChild(b);
    if (layer.children.length > 260) layer.removeChild(layer.firstChild);
    if (life) setTimeout(() => { b.style.opacity = '0'; setTimeout(() => b.remove(), 700); }, life);
    return b;
  }
  function tag(r, text, cls, size) {
    const t = document.createElement('div');
    t.className = 'tag ' + cls;
    t.textContent = text;
    t.style.left = r.x + 'px'; t.style.top = (r.y - 4) + 'px';
    t.style.fontSize = size + 'px';
    t.style.fontFamily = FONTS[Math.floor(Math.random() * FONTS.length)];
    layer.appendChild(t);
    const dx = (Math.random() - 0.3) * 120, dy = -30 - Math.random() * 60, rot = (Math.random() - 0.5) * (Math.random() < 0.25 ? 70 : 10);
    requestAnimationFrame(() => requestAnimationFrame(() => { t.style.transform = 'translate(' + dx + 'px,' + dy + 'px) rotate(' + rot + 'deg)'; t.style.opacity = '0'; }));
    setTimeout(() => t.remove(), 2800);
  }
  function corners(r) {
    return [{ x: r.x, y: r.y + r.h }, { x: r.x + r.w, y: r.y + r.h }, { x: r.x, y: r.y }, { x: r.x + r.w, y: r.y }, { x: r.x + r.w / 2, y: r.y + r.h }];
  }

  function goTo(x, y) {
    target.x = x; target.y = y;
    // Long jump (e.g. after scrolling): re-enter from just above the target so it stays on screen.
    if (Math.abs(body.y - target.y) > innerHeight * 0.6 || body.y < sy() - 50 || body.y > sy() + innerHeight + 50) {
      const dx = body.x - target.x;
      body.x = target.x + Math.max(-140, Math.min(140, dx)); body.y = target.y - 140;
      for (const l of legs) { l.foot.x = body.x + Math.cos(l.a) * R; l.foot.y = body.y + Math.sin(l.a) * R * 0.82; l.t = 1; }
    }
  }

  window.__spidyy = {
    visit(it) {
      // Body walks to just beside the link; feet grab its corners.
      goTo(it.x + Math.min(it.w, 160) / 2, it.y + it.h / 2 + 24);
      // Legs reach out to neighbouring links: box them with their crawl status.
      (it.nearby || []).forEach((n, k) => setTimeout(() => {
        box(n, n.kind || 'found', n.kind === 'skip' ? 1800 : 0);
        anchors.push(...corners(n));
        threads.push({ x: n.x + n.w / 2, y: n.y + n.h / 2, at: Date.now(), life: 700, color: n.kind === 'relevant' ? 'rgba(53,208,255,A)' : 'rgba(74,168,255,A)' });
        if (n.kind === 'relevant' && Math.random() < 0.5) tag(n, (n.label || '').slice(0, 30), Math.random() < 0.5 ? 'c' : 'o', 15);
      }, 60 + k * 70));
      anchors = anchors.concat(corners(it)).slice(-60);
      const kind = it.kind || 'found';
      box(it, kind, kind === 'skip' ? 1800 : 0);
      const color = kind === 'relevant' ? 'rgba(53,208,255,A)' : kind === 'blocked' ? 'rgba(255,92,122,A)' : kind === 'follow' ? 'rgba(255,63,164,A)' : 'rgba(74,168,255,A)';
      threads.push({ x: it.x + it.w / 2, y: it.y + it.h / 2, at: Date.now(), life: kind === 'relevant' ? 1600 : 900, color });
      if (kind === 'relevant' || kind === 'follow') {
        const label = (it.label || '').slice(0, 40) || it.url;
        tag(it, label, kind === 'follow' ? 'p' : Math.random() < 0.5 ? 'c' : 'o', Math.round(16 + 20 * Math.min(1, it.score || 0.5)));
      } else if (Math.random() < 0.12 && it.label) {
        tag(it, it.label.slice(0, 26), 'o', 13);
      }
      return true;
    },
    extract(it) {
      goTo(it.x + Math.min(it.w, 400) * 0.6, it.y + Math.min(it.h, 160) / 2);
      anchors = anchors.concat(corners({ x: it.x, y: it.y, w: Math.min(it.w, 400), h: Math.min(it.h, 160) })).slice(-60);
      box(it, 'extract', 0);
      threads.push({ x: it.x + 8, y: it.y + it.h / 2, at: Date.now(), life: 1400, color: 'rgba(255,63,164,A)' });
      if (it.label) tag({ x: it.x + 10, y: it.y }, it.label.slice(0, 48), Math.random() < 0.5 ? 'p' : 'b', 15);
      return true;
    },
    moveTo(x, y) { goTo(x, y); return true; },
    hud(h) {
      hud.innerHTML = '<b>Spidyy</b> · <span class="s">' + (h.state || 'crawling') + '</span>' +
        '<div class="m">' + [h.page != null ? 'page ' + h.page : '', h.found != null ? h.found + ' links found' : '', h.queued != null ? h.queued + ' queued' : '', h.extracted != null ? h.extracted + ' extracted' : ''].filter(Boolean).join(' · ') + '</div>' +
        (h.note ? '<div class="m">' + String(h.note).replace(/[<>&]/g, '') + '</div>' : '');
      return true;
    },
    speed(v) { speed = v; return true; },
    bodyPos() { return { x: body.x, y: body.y }; },
    stats() { return { marks: layer.querySelectorAll('.box').length, extracts: layer.querySelectorAll('.box.extract').length }; },
  };
  return true;
})()`;

/** Collects link and text-block geometry (document coordinates) from the live page. */
export const COLLECT_GEOMETRY = String.raw`(() => {
  const links = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('a[href]')) {
    const href = a.href;
    if (!/^https?:/i.test(href)) continue;
    const r = a.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const key = href + '|' + Math.round(r.top + scrollY);
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ href, text: (a.innerText || a.getAttribute('aria-label') || a.title || '').replace(/\s+/g, ' ').trim().slice(0, 140), x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height });
    if (links.length >= 1500) break;
  }
  const blocks = [];
  for (const el of document.querySelectorAll('p, li, dd, blockquote, td, h2, h3')) {
    const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (t.length < 60 || t.length > 1400) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 8) continue;
    blocks.push({ text: t, x: r.left + scrollX, y: r.top + scrollY, w: Math.min(r.width, 900), h: r.height });
    if (blocks.length >= 500) break;
  }
  const body = (document.body ? document.body.innerText : '').slice(0, 4000).toLowerCase();
  return {
    links, blocks,
    docHeight: document.documentElement.scrollHeight, vh: innerHeight, vw: innerWidth,
    captcha: !!document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha') || /verify you are (a )?human|unusual traffic|are you a robot/.test(body),
  };
})()`;
