// SPDX-License-Identifier: Apache-2.0
import '@fontsource-variable/inter';
import '@fontsource/fira-code';
import { invariant } from '@ambrosio/kernel';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';
import './styles/index.css';

const rootElement = document.getElementById('root');
invariant(rootElement !== null, 'Root element #root is missing from index.html');

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
