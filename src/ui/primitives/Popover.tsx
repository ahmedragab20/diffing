import { Popover as BasePopover } from '@base-ui-components/react/popover'
import type { PopoverRoot } from '@base-ui-components/react/popover'
import type { ReactElement, ReactNode } from 'react'

interface PopoverProps {
  trigger: ReactElement<Record<string, unknown>>
  children: ReactNode
  open?: boolean
  /**
   * Called when open state should change. Second arg is Base UI event details
   * (`reason`, `cancel()`, …) so callers can suppress dismiss (e.g. during a
   * resize drag that ends outside the panel).
   */
  onOpenChange?: (open: boolean, eventDetails: PopoverRoot.ChangeEventDetails) => void
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  className?: string
  ariaLabel?: string
  /** Element to receive focus on open (Base UI initialFocus). */
  initialFocus?: React.RefObject<HTMLElement | null>
}

/**
 * Anchored content panel on Base UI's Popover. Handles outside-click, Escape,
 * focus management and positioning, replacing the hand-rolled dropdown +
 * mousedown-outside listeners the toolbar used to carry.
 */
export function Popover({
  trigger,
  children,
  open,
  onOpenChange,
  side = 'bottom',
  align = 'end',
  className,
  ariaLabel,
  initialFocus,
}: PopoverProps) {
  return (
    <BasePopover.Root
      open={open}
      onOpenChange={(next, eventDetails) => {
        if (!next) {
          const modalOpen = Boolean(document.querySelector('.ui-modal-popup[data-open]'))
          if (modalOpen) {
            eventDetails?.cancel?.()
            eventDetails?.allowPropagation?.()
            return
          }
          if (eventDetails?.reason === 'escape-key' && eventDetails.event?.defaultPrevented) {
            eventDetails.cancel()
            return
          }
        }
        onOpenChange?.(next, eventDetails)
      }}
    >
      <BasePopover.Trigger render={trigger} />
      <BasePopover.Portal>
        <BasePopover.Positioner
          className="ui-popover-positioner"
          side={side}
          align={align}
          sideOffset={8}
          collisionPadding={8}
        >
          <BasePopover.Popup
            className={`ui-popover ${className ?? ''}`}
            aria-label={ariaLabel}
            initialFocus={initialFocus}
          >
            {children}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  )
}

export const PopoverClose = BasePopover.Close
