import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';

const root = document.getElementById('root');

// Reset body styles
Object.assign(document.body.style, {
  margin:     '0',
  padding:    '0',
  background: '#13131e',
  height:     '100vh',
  overflow:   'hidden',
});

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>
);