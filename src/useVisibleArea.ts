import { useEffect, type RefObject } from 'react'

/**
 * Keeps the element within the part of the page that is actually on screen. An
 * on-screen keyboard shrinks only the visual viewport on iOS (and on Android by
 * default), so neither `vh` nor `dvh` keeps a dialog clear of it.
 */
export function useVisibleArea(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const viewport = window.visualViewport
    const el = ref.current
    if (!viewport || !el) return
    const fit = () => {
      el.style.top = `${viewport.offsetTop}px`
      el.style.height = `${viewport.height}px`
    }
    fit()
    viewport.addEventListener('resize', fit)
    viewport.addEventListener('scroll', fit)
    return () => {
      viewport.removeEventListener('resize', fit)
      viewport.removeEventListener('scroll', fit)
    }
  }, [ref])
}
