import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv, type Plugin } from 'vite'

/**
 * Build-mode split (the owner, 2026-12-27): VITE_APP_MODE=admin builds
 * the separate Admin deployment (panel at "/", CRYPTONIXX Admin
 * app, noindex). Default/user builds are the user website with no
 * Admin Panel route or chunk at all.
 */
// In the admin repo the mode is committed in `.env.production`, so
// read it via loadEnv as well as process.env (Vercel env vars win).
const fileEnv = loadEnv(process.env.NODE_ENV ?? 'production', process.cwd(), '')
const isAdminMode = (process.env.VITE_APP_MODE ?? fileEnv.VITE_APP_MODE) === 'admin'

function adminIndexHtml(): Plugin {
  return {
    name: 'cryptonixx-admin-index-html',
    transformIndexHtml(html) {
      if (!isAdminMode) return html
      return html
        .replace('/manifest.webmanifest', '/manifest-admin.webmanifest')
        .replace(
          '<meta id="apple-app-title" name="apple-mobile-web-app-title" content="CRYPTONIXX" />',
          '<meta id="apple-app-title" name="apple-mobile-web-app-title" content="CRYPTONIXX Admin" />',
        )
        .replace(
          /<title>[^<]*<\/title>/,
          '<title>CRYPTONIXX Admin</title>',
        )
        .replace(
          '<meta name="robots" content="index, follow" />',
          '<meta name="robots" content="noindex, nofollow" />',
        )
        .replaceAll(
          'https://cryptonixx.vercel.app/',
          'https://cryptonixx-admin.vercel.app/',
        )
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), adminIndexHtml()],
  build: {
    rollupOptions: {
      output: {
        /**
         * Vendor chunks (low-end support, 2026-12-21): Firebase,
         * React and the chart library change far less often than
         * app code, so as separate hashed chunks they stay in the
         * phone's cache across deploys — repeat entry only
         * re-downloads/parses the small app chunks.
         */
        manualChunks(id) {
          if (id.includes('node_modules/firebase') || id.includes('node_modules/@firebase')) {
            return 'firebase'
          }
          if (id.includes('node_modules/lightweight-charts')) return 'charts'
          if (
            id.includes('node_modules/react/') ||
            id.includes('node_modules/react-dom/') ||
            id.includes('node_modules/scheduler/')
          ) {
            return 'react'
          }
          return undefined
        },
      },
    },
  },
})
