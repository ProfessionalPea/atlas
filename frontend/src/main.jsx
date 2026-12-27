import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { MotionConfig } from 'framer-motion'
import './index.css'
import './modal-scroll-lock.css'
import App from './App.jsx'
import { AtlasFeedbackProvider } from './AtlasFeedback.jsx'

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <AtlasFeedbackProvider>
        <App />
      </AtlasFeedbackProvider>
    </MotionConfig>
  </StrictMode>,
)
