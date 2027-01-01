import { Dialog } from '@base-ui-components/react/dialog'
import { useRef, type ReactNode } from 'react'

interface ModalProps {
  open: boolean
  onClose: () => void
  /** Size/look class applied to the popup (e.g. "shortcuts-modal"). */
  className?: string
  /** Accessible label when the popup has no visible heading. */
  ariaLabel?: string
  /** Where keyboard focus lands on open; defaults to Base UI's behaviour. */
  initialFocus?: React.RefObject<HTMLElement | null>
  /** Key handler on the popup (e.g. command-palette arrow / enter nav). */
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>
  /** Use alertdialog for decisions that need an explicit acknowledgement. */
  role?: 'dialog' | 'alertdialog'
  /** Announces an in-progress operation without replacing the dialog content. */
  ariaBusy?: boolean
  children: ReactNode
}

/**
 * Bare modal surface built on Base UI's Dialog. Provides backdrop, focus trap,
 * scroll lock and Escape-to-close for free; callers render their own header /
 * body markup inside. This replaces the hand-rolled overlay + stopPropagation +
 * manual Escape listener pattern that each modal used to duplicate.
 */
export function Modal({
  open,
  onClose,
  className,
  ariaLabel,
  initialFocus,
  onKeyDown,
  role = 'dialog',
  ariaBusy,
  children,
}: ModalProps) {
  const popupRef = useRef<HTMLDivElement>(null)

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next, details) => {
        if (!next) {
          if (details?.reason === 'escape-key' && details.event?.defaultPrevented) {
            details.cancel()
            return
          }
          const popup = popupRef.current
          const modals = document.querySelectorAll('.ui-modal-popup[data-open]')
          if (popup && modals.length > 0 && modals[modals.length - 1] !== popup) {
            details?.cancel?.()
            details?.allowPropagation?.()
            return
          }
          onClose()
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="ui-modal-backdrop" />
        <Dialog.Popup
          ref={popupRef}
          className={`ui-modal-popup ${className ?? ''}`}
          aria-label={ariaLabel}
          initialFocus={initialFocus}
          onKeyDown={onKeyDown}
          role={role}
          aria-busy={ariaBusy || undefined}
        >
          {children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
