import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { MenuSurface } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  clampContextMenuPosition,
  type TreeContextActionId,
  type TreeContextMenuEntry,
} from './tree-actions.ts'
import css from './SidebarTree.module.css'

export interface TreeContextMenuProps {
  readonly open: boolean
  readonly openMode?: 'pointer' | 'keyboard'
  readonly point: { readonly x: number; readonly y: number } | null
  readonly items: readonly TreeContextMenuEntry[]
  readonly ariaLabel: string
  readonly returnFocusTo?: HTMLElement | null
  readonly onSelect: (actionId: TreeContextActionId) => void
  readonly onClose: () => void
}

const DEFAULT_MENU_WIDTH = 188
const DEFAULT_MENU_HEIGHT = 240

/**
 * Floating right-click context menu portaled to `document.body` using DSH's translucent {@link MenuSurface}.
 * Clamps within viewport bounds, supports keyboard arrow/Home/End/Escape navigation, and dismisses on outside pointer, scroll, or blur.
 */
export function TreeContextMenu({
  open,
  openMode = 'pointer',
  point,
  items,
  ariaLabel,
  returnFocusTo = null,
  onSelect,
  onClose,
}: TreeContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [position, setPosition] = useState<{ readonly left: number; readonly top: number }>(() => {
    if (point === null) return { left: 0, top: 0 }
    if (typeof window === 'undefined') return { left: point.x, top: point.y }
    return clampContextMenuPosition(
      point,
      { width: DEFAULT_MENU_WIDTH, height: DEFAULT_MENU_HEIGHT },
      { width: window.innerWidth, height: window.innerHeight },
    )
  })

  useLayoutEffect(() => {
    if (!open || point === null || typeof window === 'undefined') return
    const el = menuRef.current
    const rect = el?.getBoundingClientRect()
    const width = rect !== undefined && rect.width > 0 ? rect.width : DEFAULT_MENU_WIDTH
    const height = rect !== undefined && rect.height > 0 ? rect.height : DEFAULT_MENU_HEIGHT
    setPosition(
      clampContextMenuPosition(
        point,
        { width, height },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    )
  }, [open, point, items])

  useEffect(() => {
    if (!open) return
    if (openMode === 'keyboard') {
      const firstBtn = menuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
      firstBtn?.focus({ preventScroll: true })
      return
    }
    menuRef.current?.focus({ preventScroll: true })
  }, [open, openMode, point])

  useEffect(() => {
    if (!open || typeof window === 'undefined' || typeof document === 'undefined') return

    const handlePointerDown = (event: PointerEvent | MouseEvent) => {
      const target = event.target as Node | null
      if (target !== null && menuRef.current?.contains(target)) return
      onClose()
    }

    const handleScroll = (event: Event) => {
      const target = event.target as Node | null
      if (target !== null && menuRef.current?.contains(target)) return
      onClose()
    }

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose()
      if (returnFocusTo !== null && returnFocusTo.isConnected) {
        returnFocusTo.focus({ preventScroll: true })
      }
    }

    const handleDismiss = () => onClose()

    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('scroll', handleScroll, true)
    document.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('resize', handleDismiss)
    window.addEventListener('blur', handleDismiss)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('scroll', handleScroll, true)
      document.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('resize', handleDismiss)
      window.removeEventListener('blur', handleDismiss)
    }
  }, [open, onClose, returnFocusTo])

  if (!open || point === null || typeof document === 'undefined') return null

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? [],
    )
    if (buttons.length === 0) return
    const active = document.activeElement as HTMLButtonElement | null
    const currentIndex = active !== null ? buttons.indexOf(active) : -1

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % buttons.length
      buttons[nextIndex]?.focus({ preventScroll: true })
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      const prevIndex = currentIndex <= 0 ? buttons.length - 1 : currentIndex - 1
      buttons[prevIndex]?.focus({ preventScroll: true })
    } else if (event.key === 'Home') {
      event.preventDefault()
      buttons[0]?.focus({ preventScroll: true })
    } else if (event.key === 'End') {
      event.preventDefault()
      buttons[buttons.length - 1]?.focus({ preventScroll: true })
    } else if (event.key === 'Tab') {
      event.preventDefault()
      onClose()
    }
  }

  return createPortal(
    <MenuSurface
      ref={menuRef}
      compact
      tabIndex={-1}
      role="menu"
      aria-label={ariaLabel}
      className={css.contextMenu}
      style={{ left: `${position.left}px`, top: `${position.top}px` }}
      onKeyDown={handleMenuKeyDown}
      onContextMenu={e => e.preventDefault()}
    >
      {items.map((entry) => {
        if (entry.type === 'separator') {
          return <div key={entry.id} role="separator" className={css.contextMenuSeparator} />
        }
        return (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            disabled={entry.disabled}
            className={`${css.contextMenuItem} ${entry.danger === true ? css.contextMenuItemDanger : ''}`}
            onClick={() => {
              onClose()
              onSelect(entry.id)
            }}
          >
            {entry.label}
          </button>
        )
      })}
    </MenuSurface>,
    document.body,
  )
}
