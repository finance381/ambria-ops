// Line icons for event types (Rate Card > Masters > Event Types).
//
// quote_event_types.icon now stores one of these keys. Older rows still hold
// an emoji there; for those (and for an empty icon) the icon is picked from
// the label instead, so nothing needs a data migration.
//
// Each icon is one SVG path string (several sub-paths joined) on a 24×24
// grid, drawn as a 2px round stroke, so QuoteCalculator's own <Ic> can draw
// them too.

export var EVENT_ICON_PATHS = {
  heart: 'M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7 7-7z',
  rings: 'M9 20a6 6 0 1 0 0-12 6 6 0 0 0 0 12z M15 16a6 6 0 1 0 0-12 6 6 0 0 0 0 12z',
  ring: 'M12 22a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z M12 9 9.5 5.5 12 2l2.5 3.5L12 9z',
  gem: 'M6 3h12l4 6-10 13L2 9l4-6z M11 3 8 9l4 13 4-13-3-6 M2 9h20',
  glass: 'M8 22h8 M7 10h10 M12 15v7 M12 15a5 5 0 0 0 5-5c0-2-.5-4-2-8H9c-1.5 4-2 6-2 8a5 5 0 0 0 5 5z',
  crown: 'M11.6 3.3a.5.5 0 0 1 .8 0l3 5.6a1 1 0 0 0 1.5.3l4.3-3.7a.5.5 0 0 1 .8.5l-2.8 10.3a1 1 0 0 1-1 .7H5.8a1 1 0 0 1-1-.7L2 6a.5.5 0 0 1 .8-.5l4.3 3.7a1 1 0 0 0 1.5-.3l3-5.6z M5 21h14',
  music: 'M9 18V5l12-2v13 M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M18 19a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  mic: 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z M19 10v2a7 7 0 0 1-14 0v-2 M12 19v3',
  party: 'M5.8 11.3 2 22l10.7-3.8 M4 3h.01 M22 8h.01 M15 2h.01 M22 20h.01 M22 2l-2.2.8a2.9 2.9 0 0 0-2 3.1c.1.9-.6 1.6-1.5 1.6h-.4c-.9 0-1.6.6-1.8 1.4L14 10 M22 13l-.8-.3c-.9-.3-1.8.2-2 1.1-.1.7-.7 1.2-1.4 1.2H17 M11 2l.3.8c.3.9-.2 1.8-1.1 2C9.5 4.9 9 5.5 9 6.2V7 M11 13c1.9 1.9 2.8 4.2 2 5-.8.8-3.1-.1-5-2-1.9-1.9-2.8-4.2-2-5 .8-.8 3.1.1 5 2z',
  sparkles: 'M9.9 15.5a2 2 0 0 0-1.4-1.4l-6.1-1.6a.5.5 0 0 1 0-1l6.1-1.6a2 2 0 0 0 1.4-1.4l1.6-6.1a.5.5 0 0 1 1 0l1.6 6.1a2 2 0 0 0 1.4 1.4l6.1 1.6a.5.5 0 0 1 0 1l-6.1 1.6a2 2 0 0 0-1.4 1.4l-1.6 6.1a.5.5 0 0 1-1 0l-1.6-6.1z M20 3v4 M22 5h-4 M4 17v2 M5 18H3',
  leaf: 'M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.5 19 2c1 2 2 4.2 2 8 0 5.5-4.8 10-10 10z M2 21c0-3 1.9-5.4 5.1-6C9.5 14.5 12 13 13 12',
  flower: 'M12 9a3 3 0 1 1 0-6 3 3 0 0 1 0 6z M12 21a3 3 0 1 1 0-6 3 3 0 0 1 0 6z M6 15a3 3 0 1 1 0-6 3 3 0 0 1 0 6z M18 15a3 3 0 1 1 0-6 3 3 0 0 1 0 6z M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M12 2v2 M12 20v2 M4.9 4.9l1.4 1.4 M17.7 17.7l1.4 1.4 M2 12h2 M20 12h2 M6.3 17.7l-1.4 1.4 M19.1 4.9l-1.4 1.4',
  moon: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z',
  flame: 'M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.4-.5-2-1-3-1.1-2.1-.2-4 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.2.4-2.3 1-3a2.5 2.5 0 0 0 2.5 2.5z',
  temple: 'M12 2v3 M10 3.5h4 M5 22V12l7-5 7 5v10 M2 22h20 M10 22v-4a2 2 0 0 1 4 0v4 M3 13l9-6.5 9 6.5',
  home: 'M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8 M3 10a2 2 0 0 1 .7-1.5l7-6a2 2 0 0 1 2.6 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  cake: 'M20 21v-8a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8 M4 16s.5-1 2-1 2.5 2 4 2 2.5-2 4-2 2.5 2 4 2 2-1 2-1 M2 21h20 M7 8v3 M12 8v3 M17 8v3 M7 4h.01 M12 4h.01 M17 4h.01',
  gift: 'M3 8h18v4H3z M12 8v13 M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7 M7.5 8a2.5 2.5 0 0 1 0-5C10 3 12 8 12 8s2-5 4.5-5a2.5 2.5 0 0 1 0 5',
  star: 'M11.5 2.3a.5.5 0 0 1 1 0l2.3 4.7a2 2 0 0 0 1.6 1.1l5.2.8a.5.5 0 0 1 .3.9l-3.8 3.7a2 2 0 0 0-.6 1.9l.9 5.2a.5.5 0 0 1-.8.6l-4.6-2.5a2 2 0 0 0-2 0l-4.6 2.5a.5.5 0 0 1-.8-.6l.9-5.2a2 2 0 0 0-.6-1.9L2.2 9.8a.5.5 0 0 1 .3-.9l5.2-.8a2 2 0 0 0 1.6-1.1z',
  tent: 'M3.5 21 14 3 M20.5 21 10 3 M15.5 21 12 15l-3.5 6 M2 21h20',
  utensils: 'M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2 M7 2v20 M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3z M21 15v7',
  coffee: 'M10 2v2 M14 2v2 M16 8a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1h14a4 4 0 1 1 0 8h-1 M6 2v2',
  briefcase: 'M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16 M4 6h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z',
  building: 'M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18z M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2 M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2 M10 6h4 M10 10h4 M10 14h4 M10 18h4',
  graduation: 'M21.4 10.9a1 1 0 0 0 0-1.8l-8.6-3.9a2 2 0 0 0-1.7 0L2.6 9.1a1 1 0 0 0 0 1.8l8.6 3.9a2 2 0 0 0 1.7 0z M22 10v6 M6 12.5V16a6 3 0 0 0 12 0v-3.5',
  users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M22 21v-2a4 4 0 0 0-3-3.9 M16 3.1a4 4 0 0 1 0 7.8',
  baby: 'M9 12h.01 M15 12h.01 M10 16c.5.3 1.2.5 2 .5s1.5-.2 2-.5 M19 6.3a9 9 0 0 1 1.8 3.9 2 2 0 0 1 0 3.6 9 9 0 0 1-17.6 0 2 2 0 0 1 0-3.6A9 9 0 0 1 12 3c2 0 3.5 1.1 3.5 2.5s-.9 2.5-2 2.5c-.8 0-1.5-.4-1.5-1',
  camera: 'M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z M12 16a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  calendar: 'M8 2v4 M16 2v4 M3 10h18 M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z M8 14h.01 M12 14h.01 M16 14h.01 M8 18h.01 M12 18h.01',
}

// [tile background, icon colour] per icon, so a list of event types reads
// at a glance instead of being a column of identical grey glyphs.
export var EVENT_ICON_TINTS = {
  heart: ['#FFE4E6', '#E11D48'], rings: ['#EDE9FE', '#7C3AED'], ring: ['#E0F2FE', '#0284C7'],
  gem: ['#CFFAFE', '#0891B2'], glass: ['#FEF3C7', '#B45309'], crown: ['#FEF9C3', '#A16207'],
  music: ['#F3E8FF', '#9333EA'], mic: ['#FCE7F3', '#DB2777'], party: ['#FAE8FF', '#C026D3'],
  sparkles: ['#FEF3C7', '#D97706'], leaf: ['#DCFCE7', '#16A34A'], flower: ['#FEF9C3', '#CA8A04'],
  sun: ['#FFEDD5', '#EA580C'], moon: ['#E0E7FF', '#4F46E5'], flame: ['#FFEDD5', '#EA580C'],
  temple: ['#FFEDD5', '#C2410C'], home: ['#CCFBF1', '#0D9488'], cake: ['#FCE7F3', '#DB2777'],
  gift: ['#FFE4E6', '#E11D48'], star: ['#FEF3C7', '#D97706'], tent: ['#CCFBF1', '#0F766E'],
  utensils: ['#D1FAE5', '#059669'], coffee: ['#F5EBE0', '#92400E'], briefcase: ['#E0E7FF', '#4338CA'],
  building: ['#E2E8F0', '#475569'], graduation: ['#DBEAFE', '#2563EB'], users: ['#CFFAFE', '#0E7490'],
  baby: ['#FCE7F3', '#EC4899'], camera: ['#E2E8F0', '#334155'], calendar: ['#E0E7FF', '#4F46E5'],
}

export var EVENT_ICON_KEYS = Object.keys(EVENT_ICON_PATHS)

// Order matters: the more specific names come first ("Ring Ceremony" is a
// ring, not an engagement; "Cocktail Party" is a glass, not a party).
var BY_LABEL = [
  [/ring/i, 'ring'],
  [/engage|sagai|roka|tilak|shagun/i, 'gem'],
  [/reception|cocktail/i, 'glass'],
  [/wedding|shaadi|marriage|vivah|phera/i, 'heart'],
  [/sangeet|ladies/i, 'music'],
  [/dj|music|night/i, 'mic'],
  [/mehendi|mehndi/i, 'leaf'],
  [/haldi/i, 'flower'],
  [/puja|pooja|havan|path|jagran|kirtan/i, 'flame'],
  [/griha|house|home/i, 'home'],
  [/birth/i, 'cake'],
  [/anniv/i, 'rings'],
  [/baby|shower|naming|mundan/i, 'baby'],
  [/corporate|conference|meet|office|seminar/i, 'briefcase'],
  [/lunch|dinner|brunch|breakfast|food/i, 'utensils'],
  [/kitty|party|celebrat|get.?together/i, 'party'],
]

export function isEventIconKey(v) {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(EVENT_ICON_PATHS, v)
}

// The icon to draw for an event type: its own key if it has one, otherwise
// a best guess from the label.
export function eventIconKey(icon, label) {
  if (isEventIconKey(icon)) return icon
  var l = label || ''
  for (var i = 0; i < BY_LABEL.length; i++) {
    if (BY_LABEL[i][0].test(l)) return BY_LABEL[i][1]
  }
  return 'sparkles'
}

export function eventIconTint(key) {
  return EVENT_ICON_TINTS[key] || ['#EEF2FF', '#4F46E5']
}

export function EventIcon({ name, size, color, strokeWidth, className }) {
  var d = EVENT_ICON_PATHS[name] || EVENT_ICON_PATHS.sparkles
  return (
    <svg width={size || 16} height={size || 16} viewBox="0 0 24 24" fill="none"
      stroke={color || 'currentColor'} strokeWidth={strokeWidth || 2}
      strokeLinecap="round" strokeLinejoin="round" className={className}
      style={{ flexShrink: 0, display: 'block' }} aria-hidden="true">
      <path d={d} />
    </svg>
  )
}
