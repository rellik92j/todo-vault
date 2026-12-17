/**
 * Click handlers that send an anchor's open through `openTarget`, and only
 * through it (TV-45).
 *
 * The anchor stays an anchor for what it gives for free — the hover cursor,
 * the URL in the status bar, a title — but neither a click nor a middle-click
 * is left to the browser. Each one is cancelled, kept from bubbling, and
 * handed to `open`, which calls main's `openTarget`, where core's
 * `classifyOpen` holds the scheme allowlist.
 *
 * Why both. A default left alone becomes a new-window request that only the
 * desktop's `setWindowOpenHandler` filters; a host embedding this renderer
 * would not have it. A click left to bubble reaches any anchor handler such a
 * host adds (a VS Code webview has one), and the link opens twice. The window
 * handler stays in main as a second line, not the first.
 *
 * Middle-click arrives as `auxclick` with `button` 1. Other buttons (the right
 * one, the side ones) are left alone, so the context menu still works.
 */

/** The slice of a mouse event these handlers read and call. */
export interface OpenEvent {
  button: number;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface OpenHandlers {
  onClick(event: OpenEvent): void;
  onAuxClick(event: OpenEvent): void;
}

const MIDDLE_BUTTON = 1;

export function openThrough(open: () => void): OpenHandlers {
  const take = (event: OpenEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    open();
  };
  return {
    onClick: take,
    onAuxClick: (event) => {
      if (event.button === MIDDLE_BUTTON) take(event);
    },
  };
}
