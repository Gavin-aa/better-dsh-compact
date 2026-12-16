// better-dsh-compact — browser half.
//
// One control: a small pill in the composer tool row (`conversation.input.left`)
// that shows and flips whether this session compacts automatically. The flag
// lives on the Host (`~/.dsh/better-compact-sessions.json`) and is reached
// through the bundle's own route: GET reads, POST writes. The engine reads the
// same store on every automatic pass, so a click applies to the next step.
//
// Loaded by dsh-client-modules as the package's `./client` export: the id must
// equal package.json's name, and the factory may only `require('react')`.
window.__ModuleLoader__.load({
  id: 'better-dsh-compact',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const ENDPOINT = '/api/better-compact/switch'

    /** @returns {Promise<boolean>} whether automatic compaction is on for this session. */
    async function readSwitch(sessionId, signal) {
      const response = await fetch(`${ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        cache: 'no-store',
        signal,
      })
      const data = await response.json().catch(() => null)
      if (!response.ok || data === null || data.ok !== true) {
        throw new Error((data && data.error) || `HTTP ${response.status}`)
      }
      return data.auto === true
    }

    /** @returns {Promise<boolean>} the value the Host actually saved. */
    async function writeSwitch(sessionId, auto) {
      const response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ sessionId, auto }),
      })
      const data = await response.json().catch(() => null)
      if (!response.ok || data === null || data.ok !== true) {
        throw new Error((data && data.error) || `HTTP ${response.status}`)
      }
      return data.auto === true
    }

    const BUTTON_BASE = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '6px',
      height: '28px',
      padding: '0 10px 0 8px',
      border: 'none',
      borderRadius: '999px',
      flex: 'none',
      fontFamily: 'inherit',
      fontSize: '12px',
      fontWeight: 500,
      lineHeight: '18px',
      whiteSpace: 'nowrap',
      transition: 'background-color .1s',
    }

    /**
     * @param {{ sessionId?: string }} props - standard slot props; only the session matters.
     */
    function AutoCompactSwitch(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const [auto, setAuto] = useState(null) // null while the first read is in flight
      const [busy, setBusy] = useState(false)
      const [hover, setHover] = useState(false)
      const [problem, setProblem] = useState(null)
      const sessionRef = useRef(sessionId)
      sessionRef.current = sessionId

      useEffect(() => {
        if (sessionId === '') return undefined
        const controller = new AbortController()
        setAuto(null)
        setBusy(false)
        setProblem(null)
        readSwitch(sessionId, controller.signal).then(
          (value) => { if (!controller.signal.aborted) setAuto(value) },
          (error) => { if (!controller.signal.aborted) setProblem(error instanceof Error ? error.message : String(error)) },
        )
        return () => controller.abort()
      }, [sessionId])

      const onToggle = useCallback(() => {
        if (auto === null || busy) return
        const wanted = !auto
        setBusy(true)
        writeSwitch(sessionId, wanted).then(
          (saved) => {
            if (sessionRef.current !== sessionId) return
            setAuto(saved)
            setProblem(null)
          },
          (error) => {
            if (sessionRef.current !== sessionId) return
            setProblem(error instanceof Error ? error.message : String(error))
          },
        ).finally(() => {
          if (sessionRef.current === sessionId) setBusy(false)
        })
      }, [auto, busy, sessionId])

      if (sessionId === '') return null

      const loading = auto === null && problem === null
      const unavailable = auto === null && problem !== null
      const failed = auto !== null && problem !== null
      const on = auto === true
      const disabled = loading || busy || unavailable
      const stateWord = loading ? '…' : unavailable ? '不可用' : failed ? '重试' : on ? '开' : '关'
      const title = loading
        ? '正在读取本会话的自动压缩设置…'
        : unavailable
          ? `读不到本会话的自动压缩设置：${problem}。确认 DSH 版本与插件路由是否加载。`
          : failed
            ? `保存失败：${problem}。这个会话目前仍是「${on ? '开' : '关'}」，点击重试。`
            : on
              ? '自动压缩已开启：上下文到 30% 会先询问是否现在压缩，可附一句给摘要器的备注（最多等 60 秒）。点击关闭本会话的自动压缩。'
              : '自动压缩已关闭：到 30% 不会自动压缩，也不会询问；只用 /better-compact [备注] 手动压缩。点击开启。'

      const buttonStyle = Object.assign({}, BUTTON_BASE, {
        background: hover && !disabled
          ? 'var(--dsw-alias-interactive-bg-hover-solid, rgba(128, 128, 128, 0.22))'
          : 'var(--dsw-specific-selector, rgba(128, 128, 128, 0.12))',
        color: auto === true && !failed && !unavailable
          ? 'var(--dsw-alias-label-primary, currentColor)'
          : 'var(--dsw-alias-label-secondary, currentColor)',
        cursor: disabled ? 'default' : 'pointer',
        opacity: loading || unavailable ? 0.6 : 1,
      })

      const glyph = h('svg', {
        width: 22,
        height: 14,
        viewBox: '0 0 22 14',
        'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      },
      h('rect', {
        x: 1,
        y: 1,
        width: 20,
        height: 12,
        rx: 6,
        fill: on ? 'var(--dsw-alias-button-info-fill, #4d6bfe)' : 'none',
        stroke: on ? 'none' : 'currentColor',
        strokeOpacity: 0.55,
        strokeWidth: 1.2,
      }),
      h('circle', {
        cx: on ? 15 : 7,
        cy: 7,
        r: 3.8,
        fill: on ? '#ffffff' : 'currentColor',
        fillOpacity: on ? 1 : 0.7,
      }))

      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': on,
        'aria-label': unavailable
          ? '自动压缩：读取失败，不可用'
          : failed
            ? `自动压缩：当前${on ? '开' : '关'}，保存失败，点击重试`
            : `自动压缩：${stateWord}`,
        'aria-busy': busy || loading,
        'data-better-compact-switch': loading ? 'loading' : unavailable ? 'unavailable' : failed ? 'error' : on ? 'on' : 'off',
        title,
        disabled,
        onClick: onToggle,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: buttonStyle,
      },
      glyph,
      h('span', null, '自动压缩'),
      h('span', { style: { fontWeight: 600, opacity: 0.9 } }, stateWord))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'better-compact-auto',
          order: 50,
        }, AutoCompactSwitch))
      },
    }
  },
})
