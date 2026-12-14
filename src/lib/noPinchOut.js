// iOS Safari ignores the viewport's minimum-scale while the fingers are
// down: a pinch-out shrinks the whole app into a corner of the screen (and
// from a page already zoomed in it goes straight past 1x), springing back
// only on release. Safari reports the pinch's scale relative to where it
// started on both its gesture events and its two-finger touchmoves, so the
// zoom a pinch would land on is the starting zoom times that; anything that
// would go below 1x is cancelled on both. Zooming in, and back out to 1x,
// still work. Other browsers never set event.scale, so this does nothing
// there. Installed once, at the document.
export function initNoPinchOut() {
  if (typeof document === 'undefined') return
  var startScale = 1
  function current() { return window.visualViewport ? window.visualViewport.scale : 1 }
  function wouldShrink(scale) { return typeof scale === 'number' && startScale * scale < 0.999 }

  document.addEventListener('touchstart', function (e) {
    if (e.touches.length >= 2) startScale = current()
  }, { passive: true })
  document.addEventListener('touchmove', function (e) {
    if (e.touches.length >= 2 && wouldShrink(e.scale)) e.preventDefault()
  }, { passive: false })
  document.addEventListener('gesturestart', function (e) {
    startScale = current()
    if (wouldShrink(e.scale)) e.preventDefault()
  }, { passive: false })
  document.addEventListener('gesturechange', function (e) {
    if (wouldShrink(e.scale)) e.preventDefault()
  }, { passive: false })
}
