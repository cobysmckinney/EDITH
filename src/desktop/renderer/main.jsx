import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.jsx';
import '../style.css';
import { watchTyping } from './focus-policy.js';

// A prompt must not take focus from someone who is typing.
watchTyping(window);
createRoot(document.getElementById('root')).render(<App />);
