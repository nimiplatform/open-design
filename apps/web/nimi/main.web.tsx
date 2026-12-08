import React from 'react';
import { createRoot } from 'react-dom/client';
import { OpenDesignCompanion } from './companion';
import './styles.css';
import './companion.css';

const language = navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
document.documentElement.lang = language;
const root = createRoot(document.getElementById('root')!);
root.render(<OpenDesignCompanion />);
if (import.meta.hot) import.meta.hot.dispose(() => { root.unmount(); });
