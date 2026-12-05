// The Ambria mark: a solid white A crossed by a gold swoosh, on a deep
// navy-to-violet glass tile.
//
// Drawn rather than imported. The brand art exists as a raster app icon, and a
// PNG at this size (32px in the sidebar) would either be a blurry downscale or
// a second asset to keep in step with the first. A few paths and gradients
// cost nothing to download and stay sharp at any size -- and the tile can then
// take the same size prop as the mark inside it.
//
// Not an Icon: everything in that set inherits `currentColor`, and this needs
// several colours at once.

var TILE = 'linear-gradient(145deg, #1E1B4B 0%, #3730A3 48%, #6D28D9 100%)'
// An inner highlight along the top edge, a hairline ring and a soft violet
// glow underneath -- what makes a small rounded square read as a raised,
// lit object rather than a flat swatch.
var TILE_SHADOW = 'inset 0 1px 0 rgba(255,255,255,0.28), inset 0 0 0 1px rgba(167,139,250,0.45), 0 4px 14px -4px rgba(109,40,217,0.55)'
// The sheen: light falling across the top-left corner, stopping at 50% so it
// never fights the tile's own gradient.
var SHEEN = 'linear-gradient(160deg, rgba(255,255,255,0.22) 0%, rgba(255,255,255,0) 50%)'

function Logo({ size, className }) {
  var s = size || 32
  var glyph = Math.round(s * 0.74)
  return (
    <span
      aria-hidden="true"
      className={'relative shrink-0 inline-flex items-center justify-center overflow-hidden ' + (className || '')}
      // 28% rather than a fixed radius, so the corner curve stays in
      // proportion whatever size the tile is asked for.
      style={{ width: s, height: s, borderRadius: '28%', background: TILE, boxShadow: TILE_SHADOW }}
    >
      <span className="absolute inset-0" style={{ background: SHEEN }} />
      <svg viewBox="0 0 24 24" width={glyph} height={glyph} className="relative">
        <defs>
          <linearGradient id="ambria-logo-gold" x1="0" y1="1" x2="1" y2="0">
            <stop offset="0%" stopColor="#F59E0B" />
            <stop offset="100%" stopColor="#FDE68A" />
          </linearGradient>
          <linearGradient id="ambria-logo-a" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="100%" stopColor="#E0E7FF" />
          </linearGradient>
        </defs>
        {/* A solid A with a small triangular counter -- no crossbar: the
            swoosh is the crossbar, which is the whole idea of the mark. */}
        <path fillRule="evenodd" fill="url(#ambria-logo-a)"
          d="M10.55 4.1 Q12 2.9 13.45 4.1 L19.9 19.2 Q20.2 20.4 19 20.4 H16.9 Q16.1 20.4 15.8 19.7 L14.75 17.2 H9.25 L8.2 19.7 Q7.9 20.4 7.1 20.4 H5 Q3.8 20.4 4.1 19.2 Z
             M12 9.1 L10.4 13.4 H13.6 Z" />
        {/* the swoosh: a gold arc sweeping up through the A */}
        <path d="M3.2 16.6 C 8.4 15.6 14.6 12.4 21 8.2" stroke="url(#ambria-logo-gold)" strokeWidth="2.1"
          strokeLinecap="round" fill="none" />
      </svg>
    </span>
  )
}

export default Logo
