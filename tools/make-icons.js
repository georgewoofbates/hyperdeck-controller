#!/usr/bin/env node
'use strict';

/**
 * Render build/icon.svg to the PNGs electron-builder and the window use.
 * Requires Playwright with Chromium: `npx playwright install chromium` if needed.
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.join(__dirname, '..');
const svg = fs.readFileSync(path.join(root, 'build', 'icon.svg'), 'utf8');

const outputs = [
  { file: path.join(root, 'build', 'icon.png'), size: 1024 },
  { file: path.join(root, 'src', 'renderer', 'assets', 'icon.png'), size: 256 },
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const { file, size } of outputs) {
      const page = await browser.newPage({ viewport: { width: size, height: size } });
      await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      await page.screenshot({ path: file, omitBackground: true });
      await page.close();
      console.log(`wrote ${path.relative(root, file)} (${size}px)`);
    }
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
