import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Cross-origin isolation lets the browser encrypt bids on several threads.
const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, headers },
  preview: { port: 4173, headers },
  build: { target: 'es2022' },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@zama-fhe/sdk', '@fhevm/sdk'] },
});
