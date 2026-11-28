// Renders promo.html frame by frame in headless Chrome.
//   PAGE=promo.html node render.js <outDir> [fps=30] [onlyTimes comma-separated]
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
(async () => {
  const out = process.argv[2];
  const fps = Number(process.argv[3] || 30);
  const only = process.argv[4] ? process.argv[4].split(',').map(Number) : null;
  fs.mkdirSync(out, { recursive: true });
  let browser;
  try { browser = await chromium.launch({ channel: 'chrome' }); } catch { browser = await chromium.launch(); }
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  await page.goto('file://' + path.join(__dirname, process.env.PAGE || 'promo.html') + '?capture');
  await page.evaluate(() => window.__ready);
  await page.evaluate(() => document.fonts.ready);
  const canvas = page.locator('#c');
  const duration = await page.evaluate(() => window.__duration || 20);
  const times = only || Array.from({ length: Math.round(duration * fps) }, (_, i) => i / fps);
  for (let i = 0; i < times.length; i++) {
    await page.evaluate((t) => window.__render(t), times[i]);
    await canvas.screenshot({ path: path.join(out, `frame_${String(i).padStart(4, '0')}.png`) });
  }
  await browser.close();
  console.log(`rendered ${times.length} frames`);
})().catch((e) => { console.error(e); process.exit(1); });
