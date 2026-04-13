import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Proxy API/WS calls to whichever server node the user picks.
    // The client lets the user choose the node; direct WS connections bypass this.
  },
});