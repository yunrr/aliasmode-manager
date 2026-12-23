import React from 'react'
import { createRoot } from 'react-dom/client'
import { RendererEntry } from './Entry'
import './styles.css'

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Renderer root element is missing')

const root = createRoot(rootElement)
if (import.meta.env.MODE === 'synthetic-preview') {
  void import('./PreviewEntry').then(({ PreviewEntry }) => root.render(<React.StrictMode><PreviewEntry /></React.StrictMode>))
} else {
  root.render(<React.StrictMode><RendererEntry /></React.StrictMode>)
}
