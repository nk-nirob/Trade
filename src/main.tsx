import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { startServerClockSync } from './services/serverClock'

// Measure the device clock against the server immediately, so phone,
// tablet and desktop agree on "now" (and therefore on the live
// candle and its closing time) even when a device clock is skewed.
startServerClockSync()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
