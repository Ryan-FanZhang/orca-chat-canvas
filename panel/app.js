'use strict'
// Session Map panel: draws the cards the worker sends on a pannable, zoomable canvas.
// Talks to Orca only through window.orca (plugin.request / plugin.on / host.call / on).

;(function () {
  var COL_W = 260
  var ROW_H = 132
  var CARD_W = 230
  var CARD_H = 104
  var TOP = 30
  var AGENTS = {
    claude: { label: 'Claude', resume: 'claude --resume ' },
    copilot: { label: 'Copilot', resume: 'copilot --resume ' }
  }
  var agentOf = function (s) { return AGENTS[s && s.agent] || AGENTS.claude }

  var $ = function (id) { return document.getElementById(id) }
  var stage = $('stage')
  var world = $('world')
  var edgesEl = $('edges')
  var cardsEl = $('cards')
  var emptyEl = $('empty')

  var state = {
    scope: 'workspace',
    context: null,
    data: null, // { sessions, cards, workspace, scope }
    sessionById: {},
    cardById: {},
    layout: null,
    view: { x: 16, y: 8, k: 1 },
    focus: null, // sessionId
    selected: null,
    fitted: false
  }

  if (!window.orca || !orca.plugin) {
    showEmpty('这个面板需要在 Orca 里打开（找不到 window.orca）。')
    return
  }

  // ------------------------------------------------------------------------------------------
  // Data

  // Orca validates plugin.request input as strict JSON: a field set to undefined (an optional
  // workspaceId from workspace.readContext, say) fails the whole call with invalid_params.
  function request(name, input, opts) {
    return orca.plugin.request(name, JSON.parse(JSON.stringify(input || {})), opts)
  }

  var loading = false
  var again = false
  function load(opts) {
    if (loading) { again = true; return }
    loading = true
    var input = { scope: state.scope }
    if (state.scope === 'workspace' && state.context) {
      if (state.context.workspaceId) input.workspaceId = state.context.workspaceId
      input.hint = { displayName: state.context.displayName || '', branch: state.context.branch || '' }
    }
    setSub('读取会话…')
    request('map.load', input, { timeoutMs: 60000 }).then(
      function (res) {
        var data = res && res.output !== undefined ? res.output : res
        state.data = data
        index()
        render(opts && opts.refit)
      },
      function (err) {
        showEmpty('读取失败：' + (err && (err.code || '') + ' ' + (err.message || err)))
        setSub('')
      }
    ).then(function () {
      loading = false
      if (again) { again = false; load() }
    })
  }

  function index() {
    state.sessionById = {}
    state.cardById = {}
    state.data.sessions.forEach(function (s, i) {
      s.hue = hueOf(s.id)
      state.sessionById[s.id] = s
    })
    state.data.cards.forEach(function (c) { c.kids = []; state.cardById[c.id] = c })
    state.data.cards.forEach(function (c) {
      var p = c.p && state.cardById[c.p]
      if (p) p.kids.push(c)
    })
    if (state.focus && !state.sessionById[state.focus]) state.focus = null
    if (state.selected && !state.cardById[state.selected]) state.selected = null
  }

  // ------------------------------------------------------------------------------------------
  // Layout: git-graph style. A card's first child of the same session continues its column;
  // every other child (a rewind branch or a forked session) opens a new column.

  function layout() {
    var cards = state.data.cards
    var byTs = function (a, b) { return String(a.ts).localeCompare(String(b.ts)) }
    var roots = cards.filter(function (c) { return !c.p || !state.cardById[c.p] })
    roots.sort(function (a, b) {
      var sa = state.sessionById[a.s] || {}
      var sb = state.sessionById[b.s] || {}
      return String(sa.cwd || '').localeCompare(String(sb.cwd || '')) || byTs(a, b)
    })
    var next = 0
    var maxRow = 0
    var pos = {}
    // Depth-first. The first child keeps its parent's column; a branch gets a new column only
    // when it is reached, so it sits to the right of everything its main line produced.
    var stack = []
    for (var r = roots.length - 1; r >= 0; r--) stack.push({ c: roots[r], col: null, row: 0 })
    while (stack.length) {
      var item = stack.pop()
      if (item.col === null) item.col = next++
      pos[item.c.id] = { col: item.col, row: item.row }
      if (item.row > maxRow) maxRow = item.row
      var parent = item.c
      var kids = parent.kids.slice().sort(function (a, b) {
        return (a.s === parent.s ? 0 : 1) - (b.s === parent.s ? 0 : 1) || byTs(a, b)
      })
      for (var i = kids.length - 1; i >= 0; i--) {
        stack.push({ c: kids[i], col: i === 0 ? item.col : null, row: item.row + 1 })
      }
    }
    var cols = next
    Object.keys(pos).forEach(function (id) {
      pos[id].x = pos[id].col * COL_W
      pos[id].y = TOP + pos[id].row * ROW_H
    })
    return { pos: pos, width: Math.max(1, cols) * COL_W, height: TOP + (maxRow + 1) * ROW_H }
  }

  // ------------------------------------------------------------------------------------------
  // Render

  function render(refit) {
    var data = state.data
    if (!data || !data.cards.length) {
      cardsEl.textContent = ''
      edgesEl.textContent = ''
      var where = state.scope === 'workspace' && data && data.workspace ? '这个工作区' : '会话目录'
      showEmpty(where + '里还没有 Claude Code 或 Copilot 会话。')
      setSubFromData()
      renderSessions()
      return
    }
    emptyEl.hidden = true
    state.layout = layout()
    var pos = state.layout.pos
    var inFocus = focusSet()

    // Cards and lane titles
    var frag = document.createDocumentFragment()
    var titled = {}
    data.cards.slice().sort(function (a, b) { return String(a.ts).localeCompare(String(b.ts)) }).forEach(function (c) {
      var p = pos[c.id]
      var s = state.sessionById[c.s] || { hue: 'hsl(0 0% 60%)', title: '' }
      var dim = inFocus && !inFocus[c.s]
      if (!titled[c.s]) {
        titled[c.s] = true
        var t = el('div', 'lane-title' + (dim ? ' dim' : ''))
        t.appendChild(el('span', 'badge agent-' + (s.agent || 'claude'), agentOf(s).label))
        t.appendChild(document.createTextNode(' ' + s.title))
        t.style.left = p.x + 'px'
        t.style.top = p.y - 24 + 'px'
        t.style.setProperty('--hue', s.hue)
        t.title = s.title + (s.cwd ? '\n' + s.cwd : '')
        t.addEventListener('click', function () { setFocus(c.s) })
        frag.appendChild(t)
      }
      var card = el('div', 'card' + (dim ? ' dim' : '') + (state.selected === c.id ? ' selected' : ''))
      card.dataset.id = c.id
      card.style.left = p.x + 'px'
      card.style.top = p.y + 'px'
      card.style.setProperty('--hue', s.hue)
      card.setAttribute('role', 'button')
      card.setAttribute('aria-label', c.q)
      var meta = el('div', 'meta')
      meta.appendChild(el('span', '', timeLabel(c.ts)))
      if (c.tools) meta.appendChild(el('span', 'tools', String(c.tools)))
      card.appendChild(meta)
      card.appendChild(el('div', 'q', c.q))
      if (c.a) card.appendChild(el('div', 'a', c.a))
      frag.appendChild(card)
    })
    cardsEl.textContent = ''
    cardsEl.appendChild(frag)

    // Edges
    var NS = 'http://www.w3.org/2000/svg'
    edgesEl.textContent = ''
    edgesEl.setAttribute('width', state.layout.width)
    edgesEl.setAttribute('height', state.layout.height)
    data.cards.forEach(function (c) {
      var parent = c.p && state.cardById[c.p]
      if (!parent) return
      var a = pos[parent.id]
      var b = pos[c.id]
      var x1 = a.x + CARD_W / 2
      var y1 = a.y + CARD_H
      var x2 = b.x + CARD_W / 2
      var y2 = b.y - (parent.s !== c.s ? 26 : 0)
      var d = x1 === x2
        ? 'M' + x1 + ' ' + y1 + 'V' + y2
        : 'M' + x1 + ' ' + y1 + 'C' + x1 + ' ' + (y1 + 40) + ' ' + x2 + ' ' + (y2 - 40) + ' ' + x2 + ' ' + y2
      var path = document.createElementNS(NS, 'path')
      path.setAttribute('d', d)
      var cls = []
      if (parent.s !== c.s) cls.push('fork')
      if (inFocus && !(inFocus[c.s] && inFocus[parent.s])) cls.push('dim')
      if (cls.length) path.setAttribute('class', cls.join(' '))
      edgesEl.appendChild(path)
    })

    setSubFromData()
    renderSessions()
    if (refit || !state.fitted) { initialView(); state.fitted = true } else applyView()
  }

  function renderSessions() {
    var list = $('session-list')
    list.textContent = ''
    if (!state.data) return
    state.data.sessions.slice().sort(function (a, b) { return String(b.lastTs).localeCompare(String(a.lastTs)) }).forEach(function (s) {
      var li = el('li', state.focus === s.id ? 'active' : '')
      li.tabIndex = 0
      var dot = el('span', 'dot')
      dot.style.setProperty('--hue', s.hue)
      li.appendChild(dot)
      var name = el('span', 'title')
      name.appendChild(el('span', 'badge agent-' + (s.agent || 'claude'), agentOf(s).label))
      name.appendChild(document.createTextNode(' ' + s.title))
      li.appendChild(name)
      li.appendChild(el('span', 'count', s.cardCount + ' 张'))
      var info = timeLabel(s.lastTs) + (s.branch ? ' · ' + s.branch : '') + (s.forkedFrom ? ' · 分叉自「' + titleOf(s.forkedFrom.sessionId) + '」' : '')
      li.appendChild(el('span', 'info', info))
      li.title = s.cwd || ''
      var go = function () { setFocus(s.id); $('sessions').hidden = true }
      li.addEventListener('click', go)
      li.addEventListener('keydown', function (e) { if (e.key === 'Enter') go() })
      list.appendChild(li)
    })
  }

  function setSubFromData() {
    var d = state.data
    if (!d) return
    var head = d.scope === 'workspace' && d.workspace ? '工作区 ' + d.workspace.name : state.scope === 'workspace' ? '没有聚焦的工作区，显示全部' : '全部会话'
    var tail = d.sessions.length + ' 个会话 · ' + d.cards.length + ' 张卡片' + (d.trimmed ? ' · 回答预览已省略（数据过大）' : '')
    setSub(head + ' · ' + tail + (state.focus ? ' · 聚焦：' + titleOf(state.focus) : ''))
  }

  // ------------------------------------------------------------------------------------------
  // Focus: one session plus every session forked from it, the rest dimmed.

  function focusSet() {
    if (!state.focus) return null
    var set = {}
    set[state.focus] = true
    var grew = true
    while (grew) {
      grew = false
      state.data.sessions.forEach(function (s) {
        if (!set[s.id] && s.forkedFrom && set[s.forkedFrom.sessionId]) { set[s.id] = true; grew = true }
      })
    }
    return set
  }

  function setFocus(id) {
    state.focus = state.focus === id ? null : id
    render(false)
    if (state.focus) {
      var first = state.data.cards.filter(function (c) { return c.s === id }).sort(function (a, b) { return String(a.ts).localeCompare(String(b.ts)) })[0]
      if (first) centerOn(first.id, false)
    }
  }

  // ------------------------------------------------------------------------------------------
  // Detail

  var detailToken = 0
  function select(id) {
    state.selected = id
    Array.prototype.forEach.call(cardsEl.querySelectorAll('.card.selected'), function (n) { n.classList.remove('selected') })
    var node = cardsEl.querySelector('.card[data-id="' + cssEscape(id) + '"]')
    if (node) node.classList.add('selected')
    var c = state.cardById[id]
    var s = state.sessionById[c.s] || {}
    $('detail').hidden = false
    $('detail-dot').style.setProperty('--hue', s.hue)
    $('detail-title').textContent = '[' + agentOf(s).label + '] ' + (s.title || c.s)
    $('detail-meta').textContent = timeLabel(c.ts)
    $('detail-prompt').textContent = c.q
    $('detail-answer').textContent = c.a || '…'
    $('detail-status').textContent = ''
    var token = ++detailToken
    request('card.detail', { id: id }, { timeoutMs: 30000 }).then(function (res) {
      if (token !== detailToken) return
      var d = res && res.output !== undefined ? res.output : res
      if (!d) return
      $('detail-prompt').textContent = d.prompt
      $('detail-answer').textContent = d.answer || '（没有文字回答）'
      $('detail-meta').textContent = [new Date(d.ts).toLocaleString(), d.model, d.tools ? d.tools + ' 次工具调用' : '', d.truncated ? '回答已截断' : ''].filter(Boolean).join(' · ')
    }, function (err) {
      if (token === detailToken) $('detail-status').textContent = '详情读取失败：' + (err && err.code)
    })
  }

  $('btn-close-detail').addEventListener('click', function () {
    $('detail').hidden = true
    state.selected = null
    Array.prototype.forEach.call(cardsEl.querySelectorAll('.card.selected'), function (n) { n.classList.remove('selected') })
  })

  $('btn-open').addEventListener('click', function () {
    var c = state.cardById[state.selected]
    if (!c) return
    var status = $('detail-status')
    status.textContent = '正在打开…'
    request('session.open', { sessionId: c.s }, { timeoutMs: 30000 }).then(function (res) {
      var r = res && res.output !== undefined ? res.output : res
      if (r && r.ok) status.textContent = r.action === 'focused' ? '已切到正在运行的会话' : '已在新终端里恢复会话'
      else status.textContent = (r && r.reason ? r.reason : '打开失败') + (r && r.command ? '，可手动运行：' + r.command : '')
    }, function (err) {
      status.textContent = '打开失败：' + (err && (err.code || err.message))
    })
  })

  $('btn-copy').addEventListener('click', function () {
    var c = state.cardById[state.selected]
    if (!c) return
    // navigator.clipboard is refused in Orca's plugin frames; execCommand works inside a click.
    var ta = document.createElement('textarea')
    ta.value = agentOf(state.sessionById[c.s]).resume + c.s
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    var ok = false
    try { ok = document.execCommand('copy') } catch (e) {}
    document.body.removeChild(ta)
    $('detail-status').textContent = ok ? '已复制：' + ta.value : ta.value
  })

  // ------------------------------------------------------------------------------------------
  // Pan and zoom

  function applyView() {
    var v = state.view
    world.style.transform = 'translate(' + v.x + 'px,' + v.y + 'px) scale(' + v.k + ')'
  }

  function fit() {
    if (!state.layout) return
    var w = stage.clientWidth
    var h = stage.clientHeight
    var k = Math.min(1, (w - 24) / state.layout.width, (h - 24) / state.layout.height)
    k = Math.max(0.2, k)
    state.view = { k: k, x: Math.max(12, (w - state.layout.width * k) / 2), y: 12 }
    applyView()
  }

  function initialView() {
    if (!state.layout) return
    var w = stage.clientWidth
    var h = stage.clientHeight
    var k = Math.min(1, (w - 24) / state.layout.width, (h - 24) / state.layout.height)
    if (k >= 0.6) { fit(); return }
    // Too big to read when fitted: open on the newest card instead.
    var newest = state.data.cards.reduce(function (m, c) { return !m || String(c.ts) > String(m.ts) ? c : m }, null)
    state.view.k = 0.85
    centerOn(newest.id, true)
  }

  function centerOn(id, keepScale) {
    var p = state.layout && state.layout.pos[id]
    if (!p) return
    var k = keepScale ? state.view.k : Math.max(state.view.k, 0.7)
    state.view = {
      k: k,
      x: stage.clientWidth / 2 - (p.x + CARD_W / 2) * k,
      y: stage.clientHeight / 2 - (p.y + CARD_H / 2) * k
    }
    applyView()
  }

  function zoomAt(factor, cx, cy) {
    var v = state.view
    var k = Math.min(1.6, Math.max(0.2, v.k * factor))
    v.x = cx - (cx - v.x) * (k / v.k)
    v.y = cy - (cy - v.y) * (k / v.k)
    v.k = k
    applyView()
  }

  stage.addEventListener('wheel', function (e) {
    e.preventDefault()
    var r = stage.getBoundingClientRect()
    if (e.ctrlKey || e.metaKey) {
      zoomAt(Math.exp(-e.deltaY * 0.0025), e.clientX - r.left, e.clientY - r.top)
    } else {
      state.view.x -= e.shiftKey ? e.deltaY : e.deltaX
      state.view.y -= e.shiftKey ? 0 : e.deltaY
      applyView()
    }
  }, { passive: false })

  var drag = null
  stage.addEventListener('pointerdown', function (e) {
    if (e.button !== 0) return
    stage.focus({ preventScroll: true })
    drag = { x: e.clientX, y: e.clientY, vx: state.view.x, vy: state.view.y, moved: false, target: e.target }
    stage.setPointerCapture(e.pointerId)
  })
  stage.addEventListener('pointermove', function (e) {
    if (!drag) return
    var dx = e.clientX - drag.x
    var dy = e.clientY - drag.y
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) { drag.moved = true; stage.classList.add('dragging') }
    if (drag.moved) {
      state.view.x = drag.vx + dx
      state.view.y = drag.vy + dy
      applyView()
    }
  })
  stage.addEventListener('pointerup', function () {
    if (!drag) return
    var d = drag
    drag = null
    stage.classList.remove('dragging')
    if (d.moved) return
    var card = d.target.closest && d.target.closest('.card')
    if (card) select(card.dataset.id)
  })

  stage.addEventListener('keydown', function (e) {
    var r = stage.getBoundingClientRect()
    if (e.key === '+' || e.key === '=') zoomAt(1.15, r.width / 2, r.height / 2)
    else if (e.key === '-') zoomAt(1 / 1.15, r.width / 2, r.height / 2)
    else if (e.key === '0') fit()
    else if (e.key === 'ArrowLeft') { state.view.x += 60; applyView() }
    else if (e.key === 'ArrowRight') { state.view.x -= 60; applyView() }
    else if (e.key === 'ArrowUp') { state.view.y += 60; applyView() }
    else if (e.key === 'ArrowDown') { state.view.y -= 60; applyView() }
    else return
    e.preventDefault()
  })

  // ------------------------------------------------------------------------------------------
  // Toolbar

  Array.prototype.forEach.call(document.querySelectorAll('.scope button'), function (b) {
    b.addEventListener('click', function () {
      if (state.scope === b.dataset.scope) return
      state.scope = b.dataset.scope
      Array.prototype.forEach.call(document.querySelectorAll('.scope button'), function (x) {
        x.setAttribute('aria-selected', String(x === b))
      })
      state.focus = null
      load({ refit: true })
    })
  })
  $('btn-fit').addEventListener('click', fit)
  $('btn-refresh').addEventListener('click', function () { load() })
  $('btn-sessions').addEventListener('click', function () { $('sessions').hidden = !$('sessions').hidden })
  $('btn-clear-focus').addEventListener('click', function () { state.focus = null; render(false); $('sessions').hidden = true })

  // ------------------------------------------------------------------------------------------
  // Helpers

  function el(tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }
  function showEmpty(msg) { emptyEl.textContent = msg; emptyEl.hidden = false }
  function setSub(t) { $('sub').textContent = t }
  function titleOf(id) { var s = state.sessionById[id]; return s ? s.title : id.slice(0, 8) }
  function cssEscape(s) { return window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/"/g, '\\"') }
  function hueOf(id) {
    var h = 0
    for (var i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
    return 'hsl(' + (h % 360) + ' 65% 62%)'
  }
  function timeLabel(ts) {
    if (!ts) return ''
    var d = new Date(ts)
    var diff = (Date.now() - d.getTime()) / 1000
    if (diff < 60) return '刚刚'
    if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前'
    if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前'
    if (diff < 86400 * 7) return Math.floor(diff / 86400) + ' 天前'
    return (d.getMonth() + 1) + '月' + d.getDate() + '日'
  }

  // ------------------------------------------------------------------------------------------
  // Start: follow the focused workspace, refresh when agents change.

  function readContext() {
    if (!orca.host || !orca.host.has || !orca.host.has('workspace.readContext')) return Promise.resolve(null)
    return orca.host.call('workspace.readContext', {}).then(function (c) { return c }, function () { return null })
  }

  readContext().then(function (ctx) {
    state.context = ctx
    load({ refit: true })
  })

  if (orca.on) {
    try {
      orca.on('workspace.changed', function (e) {
        var ctx = e && 'context' in e ? e.context : e
        var before = state.context && state.context.workspaceId
        state.context = ctx || null
        if (state.scope === 'workspace' && before !== (ctx && ctx.workspaceId)) { state.focus = null; load({ refit: true }) }
      })
    } catch (e) {}
  }
  var reloadTimer = null
  orca.plugin.on('map.changed', function () {
    clearTimeout(reloadTimer)
    reloadTimer = setTimeout(function () { load() }, 300)
  })
  window.addEventListener('resize', function () { if (!state.fitted) initialView() })
})()
