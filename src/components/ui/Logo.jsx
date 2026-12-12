import logoMark from '../../assets/ambria-logo.png'

// The Ambria mark: the brand's purple ribbon A with its gold swoosh, used as
// the actual artwork (cropped, 256px PNG with transparency) so it matches the
// brand exactly instead of being a redrawn approximation.
//
// It sits on a white tile: the sidebar is a deep navy, and the purple mark on
// navy has too little contrast to read at 32px. The tile keeps the size prop
// working the same as before for every caller.
function Logo({ size, className }) {
  var s = size || 32
  return (
    <span
      aria-hidden="true"
      className={'relative shrink-0 inline-flex items-center justify-center bg-white ' + (className || '')}
      // 24% rather than a fixed radius, so the corner curve stays in
      // proportion whatever size the tile is asked for.
      style={{ width: s, height: s, borderRadius: '24%', boxShadow: '0 0 0 1px rgba(255,255,255,0.6), 0 1px 3px rgba(15,23,42,0.35)' }}
    >
      <img src={logoMark} alt="" width={Math.round(s * 0.78)} height={Math.round(s * 0.78)} draggable="false"
        style={{ width: Math.round(s * 0.78), height: Math.round(s * 0.78), objectFit: 'contain' }} />
    </span>
  )
}

export default Logo
