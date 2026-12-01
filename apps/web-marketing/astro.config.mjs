// @ts-check

import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import { isSitemapPage, marketing } from '@internal/marketing/integration';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'astro/config';

// yozz.app: the landing page, the blog at /blog and the policies, served as assets by the
// yozz-marketing Worker (../worker-web-marketing). The app is its own origin, mail.yozz.app.
export default defineConfig({
  site: 'https://yozz.app',
  trailingSlash: 'never',
  build: { format: 'file' },
  // A fenced block is the terminal's ink box (BlogPost.astro); Shiki's inline colours would override it.
  markdown: { syntaxHighlight: false },
  integrations: [mdx(), sitemap({ filter: isSitemapPage }), marketing()],
  vite: {
    plugins: [tailwindcss()],
    // Nothing inlined: the site's CSP (public/_headers) runs no inline script, and
    // Astro inlines a small one unless this is 0.
    build: { assetsInlineLimit: 0 },
  },
});
