// Two-finger zoom is off across the app. iOS Safari ignores the viewport's
// minimum-scale and user-scalable while the fingers are down, so a pinch
// could shrink the whole app into a corner of the screen; cancelling only
// the pinch-out half was not enough, because once Safari has started a zoom
// (a pinch in) it owns the rest of that gesture and the way back out can no
// longer be cancelled. So the pinch is cancelled before it starts: on
// Safari's gesture events and on every two-finger touchmove. `touch-action:
// pan-x pan-y` on <html> (index.css) says the same thing to the browser
// itself. One-finger scrolling is untouched. Installed once, at the document.
export function initNoPinchOut() {
  if (typeof document === 'undefined') return
  function cancel(e) { if (e.cancelable) e.preventDefault() }
  document.addEventListener('gesturestart', cancel, { passive: false })
  document.addEventListener('gesturechange', cancel, { passive: false })
  document.addEventListener('touchmove', function (e) {
    if (e.touches.length >= 2) cancel(e)
  }, { passive: false })
}
