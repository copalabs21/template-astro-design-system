import type { AstroIntegration } from 'astro';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { globby } from 'globby';
import Beasties from 'beasties';
import { chromium, type Browser, type Page } from 'playwright-core';
import serverlessChromium, { setupLambdaEnvironment } from '@sparticuz/chromium';

export interface CriticalCssOptions {
  exclude?: string[];
  include?: string[];
  /** Screens used to decide what is above the fold. */
  viewports?: { width: number; height: number }[];
}

const ORIGIN = 'http://critical-css.local';
const STYLESHEET_LINK = /<link\b[^>]*\brel=["']?stylesheet\b[^>]*>/gi;

/**
 * Inlines the CSS of what is above the fold and loads the full stylesheet without blocking rendering.
 *
 * A headless browser finds the elements above the fold on each viewport,
 * then Beasties picks the CSS rules those elements use.
 */
export default function criticalCss(options: CriticalCssOptions = {}): AstroIntegration {
  const {
    exclude = [],
    include = ['**/*.html'],
    viewports = [
      { width: 430, height: 932 },
      { width: 1920, height: 1080 },
    ],
  } = options;
  let base = '/';

  return {
    name: 'critical-css',
    hooks: {
      'astro:config:done': ({ config }) => {
        base = config.base;
      },
      'astro:build:done': async ({ dir, logger }) => {
        const outDir = fileURLToPath(dir);
        const files = await globby([...include, ...exclude.map((p) => `!${p}`)], { cwd: outDir });

        let browser: Browser;
        try {
          browser = await launchBrowser();
        } catch (err) {
          logger.warn(`Skipped, the pages keep the regular stylesheet: no browser available. ${err}`);
          return;
        }

        const beasties = new Beasties({
          path: outDir,
          publicPath: base,
          preload: 'media',
          // Pages share stylesheets, so a page must never remove rules from the file.
          pruneSource: false,
          logLevel: 'warn',
        });

        try {
          // JavaScript is off: critical CSS has to match the HTML as it is delivered.
          const context = await browser.newContext({ javaScriptEnabled: false });
          const page = await context.newPage();
          await serveFromDisk(page, outDir, base);

          // One page at a time: Beasties keeps the current page's classes in module-level
          // state, so processing pages in parallel mixes up their critical CSS.
          let inlined = 0;
          for (const file of files) {
            const filePath = path.join(outDir, file);
            try {
              const html = await readFile(filePath, 'utf-8');
              const foldHtml = await getAboveTheFold(page, `${ORIGIN}/${encodeURI(file)}`, viewports);
              await writeFile(filePath, await inlineCriticalCss(beasties, html, foldHtml));
              inlined++;
            } catch (err) {
              logger.warn(`Skipped ${file}: ${err}`);
            }
          }
          logger.info(`Critical CSS inlined in ${inlined} of ${files.length} pages.`);
        } finally {
          await browser.close();
        }
      },
    },
  };
}

async function launchBrowser(): Promise<Browser> {
  if (process.platform === 'linux' && process.arch === 'x64') {
    // CI images such as Cloudflare Workers Builds have no browser and no root access to install
    // its system libraries. This package ships both, but only unpacks the libraries on AWS Lambda.
    process.env.AWS_LAMBDA_JS_RUNTIME ??= 'nodejs24.x';
    setupLambdaEnvironment(path.join(tmpdir(), 'al2023', 'lib'));
    return chromium.launch({
      executablePath: await serverlessChromium.executablePath(),
      args: serverlessChromium.args,
    });
  }
  // On a personal computer, use the installed browser.
  return chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch({ channel: 'msedge' }));
}

/** Serves the build output to the browser and blocks every external request. */
async function serveFromDisk(page: Page, outDir: string, base: string) {
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    let file = decodeURIComponent(url.pathname);
    if (route.request().resourceType() !== 'document' && file.startsWith(base)) file = file.slice(base.length);
    await route.fulfill({ path: path.join(outDir, file) }).catch(() => route.abort());
  });
}

/** Returns the page's HTML where only the elements above the fold keep their attributes. */
async function getAboveTheFold(page: Page, url: string, viewports: { width: number; height: number }[]) {
  await page.goto(url, { waitUntil: 'load' });

  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => {
      const seen = new Set<Element>();
      for (const el of document.querySelectorAll('html, body, body *')) {
        // Elements hidden with display: none have no box. They need their CSS to stay hidden.
        const isAboveTheFold = el.getClientRects().length
          ? el.getBoundingClientRect().top < window.innerHeight
          : !el.parentElement || seen.has(el.parentElement);
        if (isAboveTheFold) {
          seen.add(el);
          el.setAttribute('data-fold', '');
        }
      }
    });
  }

  return page.evaluate(() => {
    document.querySelectorAll('script, style, noscript').forEach((el) => el.remove());
    // Below the fold, keep the tags (selectors like :last-child depend on them) and drop the rest.
    for (const el of document.querySelectorAll('body *:not([data-fold])')) {
      for (const { name } of [...el.attributes]) el.removeAttribute(name);
    }
    // darkMode.astro sets data-theme on <html> in the browser. Without it, dark mode would flash
    // light. It goes on <body> here because Beasties doesn't match selectors against <html>.
    document.body.dataset.theme = 'dark';
    document.head.innerHTML = '';
    return document.documentElement.outerHTML;
  });
}

/** Replaces each stylesheet link with its critical rules plus a non-blocking link. */
async function inlineCriticalCss(beasties: Beasties, html: string, foldHtml: string) {
  const replacements: string[] = [];
  for (const [link] of html.matchAll(STYLESHEET_LINK)) {
    const result = await beasties.process(foldHtml.replace('<head></head>', () => `<head>${link}</head>`));
    replacements.push(result.match(/<head>([\s\S]*?)<\/head>/)?.[1] ?? link);
  }
  return html.replace(STYLESHEET_LINK, () => replacements.shift()!);
}
