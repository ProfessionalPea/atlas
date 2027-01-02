import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import AuthEntry from './AuthEntry.jsx'

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <AuthEntry />
  </StrictMode>,
)
