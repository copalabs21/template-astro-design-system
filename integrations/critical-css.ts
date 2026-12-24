import type { AstroIntegration } from 'astro';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { globby } from 'globby';
import Beasties, { type Options as BeastiesOptions } from 'beasties';

export interface CriticalCssOptions {
  exclude?: string[];
  include?: string[];
  beastiesOptions?: BeastiesOptions;
}

/**
 * Inlines the CSS each page uses and loads the full stylesheet without blocking rendering.
 */
export default function criticalCss(options: CriticalCssOptions = {}): AstroIntegration {
  const { exclude = [], include = ['**/*.html'], beastiesOptions = {} } = options;
  let base = '/';

  return {
    name: 'critical-css',
    hooks: {
      'astro:config:done': ({ config }) => {
        base = config.base;
      },
      'astro:build:done': async ({ dir, logger }) => {
        const cwd = fileURLToPath(dir);
        const files = await globby([...include, ...exclude.map((p) => `!${p}`)], { cwd, absolute: true });

        const beasties = new Beasties({
          path: cwd,
          publicPath: base,
          preload: 'media',
          // Pages share stylesheets, so a page must never remove rules from the file.
          pruneSource: false,
          // Keep Astro's own <style> tags as they are, and in their original order.
          reduceInlineStyles: false,
          mergeStylesheets: false,
          // darkMode.astro sets data-theme in the browser, so it is absent from the built HTML.
          // Without these rules, dark mode flashes light until the full CSS loads.
          allowRules: [/data-theme/],
          logLevel: 'warn',
          ...beastiesOptions,
        });

        // One page at a time: Beasties keeps the current page's classes in module-level
        // state, so processing pages in parallel mixes up their critical CSS.
        let inlined = 0;
        for (const file of files) {
          try {
            const html = await readFile(file, 'utf-8');
            await writeFile(file, await beasties.process(html));
            inlined++;
          } catch (err) {
            logger.warn(`Skipped ${file.replace(cwd, '')}: ${err instanceof Error ? err.message : err}`);
          }
        }
        logger.info(`Critical CSS inlined in ${inlined} of ${files.length} pages.`);
      },
    },
  };
}
