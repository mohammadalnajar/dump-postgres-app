import { defineConfig } from '@playwright/test'

/**
 * Tests in a real browser, against the real app and a real PostgreSQL server.
 * They use the built pages, so build first: npm run build && npm run test:e2e
 */
export default defineConfig({
  testDir: 'test/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  workers: process.env.CI ? 2 : 4,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: {
    baseURL: 'http://127.0.0.1:4180',
    locale: 'en-GB',
    timezoneId: 'Europe/Amsterdam',
    contextOptions: { reducedMotion: 'reduce' },
  },
  projects: [
    { name: 'sign in', testMatch: 'sign-in.setup.ts' },
    { name: 'pages', testMatch: 'pages.spec.ts', dependencies: ['sign in'] },
    {
      name: 'desktop',
      testMatch: 'flows.spec.ts',
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      name: 'phone',
      testMatch: 'flows.spec.ts',
      use: { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true, colorScheme: 'dark' },
    },
  ],
  webServer: {
    command: 'node test/e2e/server.ts',
    url: 'http://127.0.0.1:4179',
    reuseExistingServer: !process.env.CI,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
  },
})
