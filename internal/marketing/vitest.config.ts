/// <reference types="vitest/config" />
import { getViteConfig } from 'astro/config';

// Astro's own Vite config, so a test can render a `.astro` component as the build does.
export default getViteConfig({});
