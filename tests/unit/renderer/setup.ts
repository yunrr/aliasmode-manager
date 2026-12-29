import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach, vi } from 'vitest'

Object.defineProperty(window, 'matchMedia', { writable: true, value: vi.fn().mockImplementation((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() })) })
class MockResizeObserver { observe() {} unobserve() {} disconnect() {} }
vi.stubGlobal('ResizeObserver', MockResizeObserver)
Element.prototype.scrollTo = vi.fn()
Element.prototype.scrollIntoView = vi.fn()
// jsdom has no layout; preserve the real virtualizer and provide its viewport geometry.
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return this.classList.contains('catalog-scroll') ? 420 : this.classList.contains('node-scroll') ? 350 : 0 } })
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return this.classList.contains('catalog-scroll') ? 820 : this.classList.contains('node-scroll') ? 700 : 0 } })
afterEach(() => { cleanup(); window.localStorage.clear(); vi.clearAllMocks() })
