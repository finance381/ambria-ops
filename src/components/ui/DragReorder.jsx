import { useState, useId } from 'react'

// Drag-to-reorder for a plain list, by a grip handle on each row. Uses
// pointer events (not HTML5 drag-and-drop) so it works the same with a mouse
// and a finger. Usage:
//   var dr = useDragReorder(function (from, to) { ...move item from -> to... })
//   <div {...dr.rowProps(idx)}>  <DragHandle {...dr.handleProps(idx)} />  <DropLine edge={dr.dropEdge(idx)} />
// Indexes are whatever the caller uses for the row; onMove gets them back.
export function useDragReorder(onMove) {
  var group = useId()
  var [drag, setDrag] = useState(null) // { from, over }

  function rowProps(idx) {
    return { 'data-drag-group': group, 'data-drag-idx': idx }
  }

  function handleProps(idx, disabled) {
    return {
      disabled: !!disabled,
      dragging: !!drag,
      onPointerDown: function (e) {
        if (disabled) return
        e.preventDefault()
        if (e.currentTarget.setPointerCapture) e.currentTarget.setPointerCapture(e.pointerId)
        setDrag({ from: idx, over: idx })
      },
      onPointerMove: function (e) {
        if (!drag) return
        var el = document.elementFromPoint(e.clientX, e.clientY)
        var row = el && el.closest('[data-drag-idx]')
        if (!row || row.getAttribute('data-drag-group') !== group) return
        var i = Number(row.getAttribute('data-drag-idx'))
        if (i !== drag.over) setDrag({ from: drag.from, over: i })
      },
      onPointerUp: function () {
        if (drag && drag.from !== drag.over) onMove(drag.from, drag.over)
        setDrag(null)
      },
      onPointerCancel: function () { setDrag(null) },
    }
  }

  return {
    drag: drag,
    rowProps: rowProps,
    handleProps: handleProps,
    isDragged: function (idx) { return !!drag && drag.from === idx },
    // Where the drop marker goes on this row: 'top', 'bottom' or null.
    dropEdge: function (idx) {
      if (!drag || drag.over !== idx || drag.over === drag.from) return null
      return drag.over > drag.from ? 'bottom' : 'top'
    },
  }
}

// Moves one item of an array to a new position (returns a new array).
export function moveItem(arr, from, to) {
  var out = arr.slice()
  var item = out.splice(from, 1)[0]
  out.splice(to, 0, item)
  return out
}

export function DragHandle({ disabled, dragging, label, title, className, ...rest }) {
  return (
    <button type="button" aria-label={label || 'Drag to reorder'} title={title || (disabled ? 'Reorder unavailable' : 'Drag to reorder')}
      disabled={disabled} {...rest}
      className={'w-7 h-8 shrink-0 rounded-md flex items-center justify-center text-slate-400 touch-none select-none ' +
        (disabled ? 'opacity-30 cursor-not-allowed' : 'hover:text-slate-600 hover:bg-slate-100 ' + (dragging ? 'cursor-grabbing' : 'cursor-grab')) +
        (className ? ' ' + className : '')}>
      <svg width="12" height="16" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true">
        <circle cx="3" cy="3" r="1.4" /><circle cx="9" cy="3" r="1.4" />
        <circle cx="3" cy="8" r="1.4" /><circle cx="9" cy="8" r="1.4" />
        <circle cx="3" cy="13" r="1.4" /><circle cx="9" cy="13" r="1.4" />
      </svg>
    </button>
  )
}

// The blue line showing where a dragged row will land. Its row needs `relative`.
export function DropLine({ edge }) {
  if (!edge) return null
  return <span aria-hidden="true" className={'pointer-events-none absolute left-2 right-2 h-0.5 rounded-full bg-indigo-500 ' + (edge === 'bottom' ? 'bottom-0' : 'top-0')} />
}
