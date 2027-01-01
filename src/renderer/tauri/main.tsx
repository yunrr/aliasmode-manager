import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../styles.css'
import { TauriEntry } from './Entry'

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Renderer root element is missing')

createRoot(rootElement).render(<StrictMode><TauriEntry /></StrictMode>)
