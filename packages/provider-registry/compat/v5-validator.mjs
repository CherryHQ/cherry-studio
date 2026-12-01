 
// AUTO-GENERATED compatibility contract. Never edit or replace this file.
import { readFileSync as e } from 'node:fs'
import t from 'node:path'
import { fileURLToPath as n } from 'node:url'
function r(e) {
  let t = Object.values(e).filter((e) => typeof e == `number`)
  return Object.entries(e)
    .filter(([e, n]) => t.indexOf(+e) === -1)
    .map(([e, t]) => t)
}
function i(e, t = `|`) {
  return e.map((e) => fe(e)).join(t)
}
function a(e, t) {
  return typeof t == `bigint` ? t.toString() : t
}
var o = class {
  constructor(e) {
    ;((this._getter = e), (this._value = void 0))
  }
  get value() {
    let e = this._getter
    return (e !== void 0 && ((this._value = e()), (this._getter = void 0)), this._value)
  }
}
function s(e) {
  return new o(e)
}
function c(e) {
  return e == null
}
function l(e) {
  let t = +!!e.startsWith(`^`),
    n = e.endsWith(`$`) ? e.length - 1 : e.length
  return e.slice(t, n)
}
function u(e, t) {
  let n = e / t,
    r = Math.round(n),
    i = 4 * 2 ** -52 * Math.max(Math.abs(n), 1)
  return Math.abs(n - r) < i ? 0 : n - r
}
function d(e, t, n) {
  Object.defineProperty(e, t, { value: n, writable: !0, enumerable: !0, configurable: !0 })
}
function f(e) {
  let t = Object.getOwnPropertyDescriptor(e, `shape`)
  return t?.get ? t.get.raw : t?.value
}
function p(e) {
  return f(e._zod.def) ?? e._zod.def.shape
}
function m(e, t, n) {
  Object.defineProperty(e, t, {
    get() {
      let e = n()
      return (d(this, t, e), e)
    },
    enumerable: !0,
    configurable: !0
  })
}
function ee(e, t, n) {
  t in e ? d(e, t, n) : (e[t] = n)
}
function te(e, t, n, r) {
  let i = p(t)
  for (let a of n) {
    let n = Object.getOwnPropertyDescriptor(i, a)
    n.enumerable &&
      (n.get
        ? m(e, a, () => {
            let e = t._zod.def.shape[a]
            return r ? r(e, a) : e
          })
        : ee(e, a, r ? r(n.value, a) : n.value))
  }
}
function ne(e, t) {
  for (let n of Reflect.ownKeys(t)) {
    let r = Object.getOwnPropertyDescriptor(t, n)
    r.enumerable && (r.get ? m(e, n, () => t[n]) : ee(e, n, r.value))
  }
}
function h(...e) {
  let t = {}
  for (let n of e) {
    let e = Object.getOwnPropertyDescriptors(n)
    Object.assign(t, e)
  }
  return Object.defineProperties({}, t)
}
function re(e) {
  return JSON.stringify(e)
}
function ie(e) {
  return e
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, ``)
    .replace(/[\s_-]+/g, `-`)
    .replace(/^-+|-+$/g, ``)
}
const ae = `captureStackTrace` in Error ? Error.captureStackTrace : (...e) => {}
function oe(e) {
  return typeof e == `object` && !!e && !Array.isArray(e)
}
const se = s(() => {
  if (T.jitless || (typeof navigator < `u` && navigator?.userAgent?.includes(`Cloudflare`))) return !1
  try {
    return (Function(``), !0)
  } catch {
    return !1
  }
})
function ce(e) {
  if (oe(e) === !1) return !1
  let t = e.constructor
  if (t === void 0 || typeof t != `function`) return !0
  let n = t.prototype
  return oe(n) !== !1 && Object.prototype.hasOwnProperty.call(n, `isPrototypeOf`) !== !1
}
function le(e) {
  return ce(e)
    ? { ...e }
    : Array.isArray(e)
      ? [...e]
      : e instanceof Map
        ? new Map(e)
        : e instanceof Set
          ? new Set(e)
          : e
}
const ue = new Set([`string`, `number`, `symbol`]),
  de = new Set([`string`, `number`, `bigint`, `boolean`, `symbol`, `undefined`])
function g(e) {
  return e.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`)
}
function _(e, t, n) {
  let r = new e._zod.constr(t ?? e._zod.def)
  return ((!t || n?.parent) && (r._zod.parent = e), r)
}
function v(e) {
  let t = e
  if (!t) return {}
  if (typeof t == `string`) return { error: () => t }
  if (t?.message !== void 0) {
    if (t?.error !== void 0) throw Error('Cannot specify both `message` and `error` params')
    t.error = t.message
  }
  return (delete t.message, typeof t.error == `string` ? { ...t, error: () => t.error } : t)
}
function fe(e) {
  return typeof e == `bigint` ? e.toString() + `n` : typeof e == `string` ? `"${e}"` : `${e}`
}
function pe(e) {
  return Object.keys(e).filter((t) => e[t]._zod.optin !== void 0 && e[t]._zod.optout === `optional`)
}
const me = {
    safeint: [-(2 ** 53 - 1), 2 ** 53 - 1],
    int32: [-2147483648, 2147483647],
    uint32: [0, 4294967295],
    float32: [-34028234663852886e22, 34028234663852886e22],
    float64: [-Number.MAX_VALUE, Number.MAX_VALUE]
  },
  he = {
    int64: [BigInt(`-9223372036854775808`), BigInt(`9223372036854775807`)],
    uint64: [BigInt(0), BigInt(`18446744073709551615`)]
  }
function ge(e, t) {
  let n = e._zod.def,
    r = n.checks
  if (r && r.length > 0) throw Error(`.pick() cannot be used on object schemas containing refinements`)
  let i = {}
  return (te(i, e, _e(e, t)), _(e, h(n, { shape: i, checks: [] })))
}
function _e(e, t) {
  let n = p(e),
    r = []
  for (let e of Reflect.ownKeys(t)) {
    if (!Object.getOwnPropertyDescriptor(n, e)?.enumerable) throw Error(`Unrecognized key: "${String(e)}"`)
    t[e] && r.push(e)
  }
  return r
}
function ve(e, t) {
  let n = e._zod.def,
    r = n.checks
  if (r && r.length > 0) throw Error(`.omit() cannot be used on object schemas containing refinements`)
  let i = new Set(_e(e, t)),
    a = {}
  return (
    te(
      a,
      e,
      Reflect.ownKeys(p(e)).filter((e) => !i.has(e))
    ),
    _(e, h(n, { shape: a, checks: [] }))
  )
}
function ye(e, t) {
  if (!ce(t)) throw Error(`Invalid input to extend: expected a plain object`)
  let n = e._zod.def.checks
  if (n && n.length > 0) {
    let n = p(e)
    for (let e of Reflect.ownKeys(t))
      if (Object.getOwnPropertyDescriptor(n, e) !== void 0)
        throw Error('Cannot overwrite keys on object schemas containing refinements. Use `.safeExtend()` instead.')
  }
  return _(e, h(e._zod.def, { shape: be(e, t) }))
}
function be(e, t) {
  let n = {}
  return (te(n, e, Reflect.ownKeys(p(e))), ne(n, t), n)
}
function xe(e, t) {
  if (!ce(t)) throw Error(`Invalid input to safeExtend: expected a plain object`)
  return _(e, h(e._zod.def, { shape: be(e, t) }))
}
function Se(e, t) {
  if (!t?._zod?.def)
    throw Error('Invalid input to merge: expected an object schema. To merge a plain shape, use `.extend()`.')
  if (e._zod.def.checks?.length)
    throw Error(`.merge() cannot be used on object schemas containing refinements. Use .safeExtend() instead.`)
  let n = {}
  return (
    te(n, e, Reflect.ownKeys(p(e))),
    te(n, t, Reflect.ownKeys(p(t))),
    _(
      e,
      h(e._zod.def, {
        shape: n,
        get catchall() {
          return t._zod.def.catchall
        },
        checks: t._zod.def.checks ?? []
      })
    )
  )
}
function Ce(e, t, n, r = `partial`) {
  let i = t._zod.def.checks
  if (i && i.length > 0) throw Error(`.${r}() cannot be used on object schemas containing refinements`)
  let a = n ? new Set(_e(t, n)) : void 0,
    o = {}
  return (
    te(o, t, Reflect.ownKeys(p(t)), e && ((t, n) => (a && !a.has(n) ? t : new e({ type: `optional`, innerType: t })))),
    _(t, h(t._zod.def, { shape: o, checks: [] }))
  )
}
function we(e, t, n) {
  let r = n ? new Set(_e(t, n)) : void 0,
    i = {}
  return (
    te(i, t, Reflect.ownKeys(p(t)), (t, n) => (r && !r.has(n) ? t : new e({ type: `nonoptional`, innerType: t }))),
    _(t, h(t._zod.def, { shape: i }))
  )
}
function y(e, t = 0) {
  if (e.aborted === !0) return !0
  for (let n = t; n < e.issues.length; n++) if (e.issues[n]?.continue !== !0) return !0
  return !1
}
function Te(e, t = 0) {
  if (e.aborted === !0) return !0
  for (let n = t; n < e.issues.length; n++) if (e.issues[n]?.continue === !1) return !0
  return !1
}
function Ee(e, t) {
  return t.map((t) => {
    var n
    return ((n = t).path ?? (n.path = []), t.path.unshift(e), t)
  })
}
function De(e) {
  return typeof e == `string` ? e : e?.message
}
function Oe(e) {
  let t = []
  for (let n of e ?? []) {
    let e = n._zod.def
    if (!/_(length|size)$|_equals$/.test(e.check)) break
    let r = e.maximum ?? e.length ?? e.size
    r >= 0 && t.push([r, n])
  }
  return t
}
function ke(e, t, n) {
  var r
  for (let i = t; i < e.length; i++) (r = e[i]).schema ?? (r.schema = n)
}
function b(e, t, n) {
  var r
  let i = e.inst?._zod?.traits
  i?.has(`$ZodType`) && (i.has(`$ZodCheck`) ? ((r = e).schema ?? (r.schema = e.inst)) : (e.schema = e.inst))
  let a = e.schema === e.inst ? void 0 : e.schema?._zod.def?.error,
    o = e.message
      ? e.message
      : (De(e.inst?._zod.def?.error?.(e)) ??
        De(a?.(e)) ??
        De(t?.error?.(e)) ??
        De(n.customError?.(e)) ??
        De(n.localeError?.(e)) ??
        `Invalid input`),
    s = {}
  for (let t of Object.keys(e))
    t !== `inst` && t !== `schema` && t !== `continue` && t !== `input` && t !== `__proto__` && (s[t] = e[t])
  return ((s.path ??= []), (s.message = o), t?.reportInput && (s.input = e.input), s)
}
const Ae = /[\uD800-\uDBFF]/
function je(e) {
  let t = e.length
  if (!Ae.test(e)) return t
  let n = t
  for (let r = 0; r < t - 1; r++)
    (e.charCodeAt(r) & 64512) == 55296 && (e.charCodeAt(r + 1) & 64512) == 56320 && (n--, r++)
  return n
}
function Me(e) {
  return Array.isArray(e) ? `array` : typeof e == `string` ? `string` : `unknown`
}
function Ne(e) {
  let t = typeof e
  switch (t) {
    case `number`:
      return Number.isNaN(e) ? `nan` : `number`
    case `object`: {
      if (e === null) return `null`
      if (Array.isArray(e)) return `array`
      let t = e
      if (t && Object.getPrototypeOf(t) !== Object.prototype && `constructor` in t && t.constructor)
        return t.constructor.name
    }
  }
  return t
}
function Pe(...e) {
  let [t, n, r] = e
  return typeof t == `string` ? { message: t, code: `custom`, input: n, inst: r } : { ...t }
}
function Fe(e, t) {
  for (let n in t) {
    let r = Object.getOwnPropertyDescriptor(t, n)
    r.get ? Object.defineProperty(e, n, { ...r, enumerable: !1 }) : Re(e, n, r.value)
  }
}
function x(e, t, n, r = !0) {
  return (Object.defineProperty(e, t, { configurable: !0, writable: !0, enumerable: r, value: n }), n)
}
function Ie(e, t, n) {
  return x(e, t, n, !1)
}
function Le(e, t) {
  for (let n in e) {
    let r = e[n]
    Object.defineProperty(t, n, {
      configurable: !0,
      enumerable: !0,
      get() {
        return x(this, n, r(this))
      },
      set(e) {
        x(this, n, e)
      }
    })
  }
  return t
}
function Re(e, t, n) {
  Object.defineProperty(e, t, {
    configurable: !0,
    get() {
      return this == null ? n : x(this, t, n.bind(this))
    },
    set(e) {
      x(this, t, e)
    }
  })
}
function ze(e, t) {
  let n = Object.getPrototypeOf(e)
  return t in n ? void 0 : n
}
let Be,
  Ve = !1
const He = {
  configurable: !0,
  get() {
    Ve = !0
  }
}
function S(e, t, n) {
  let r = Object.getPrototypeOf(e._zod)
  if (t in r && Be !== e._zod) {
    Be = void 0
    return
  }
  ;((Be = e._zod),
    Object.defineProperty(r, t, {
      configurable: !0,
      get() {
        Object.defineProperty(this, t, He)
        let e = Ve
        Ve = !1
        try {
          let r = n(this)
          return (
            Ve ? delete this[t] : Object.defineProperty(this, t, { configurable: !0, writable: !0, value: r }),
            (Ve ||= e),
            r
          )
        } catch (n) {
          throw (delete this[t], (Ve ||= e), n)
        }
      },
      set(e) {
        Object.defineProperty(this, t, { configurable: !0, writable: !0, value: e })
      }
    }))
}
function Ue(e, t, n, r) {
  let i = ze(e, t)
  i &&
    Object.defineProperty(i, t, {
      configurable: !0,
      get() {
        let e = { configurable: !0, writable: !0, enumerable: r, value: void 0 }
        return (Object.defineProperty(this, t, e), (e.value = n(this)), Object.defineProperty(this, t, e), e.value)
      },
      set(e) {
        Object.defineProperty(this, t, { configurable: !0, writable: !0, enumerable: r, value: e })
      }
    })
}
function We(e) {
  let t = () => e
  return ((t[`~constantCatch`] = !0), t)
}
var Ge
const Ke = { value: void 0, enumerable: !1 }
let qe = `captureStackTrace` in Error ? Error : null
function Je(e) {
  let t = qe
  if (t) {
    let n = t.stackTraceLimit
    if (typeof n == `number`) {
      try {
        t.stackTraceLimit = 0
      } catch {
        return ((qe = null), new e())
      }
      try {
        return new e()
      } finally {
        t.stackTraceLimit = n
      }
    }
  }
  return new e()
}
function C(e, t, n, r) {
  let i = {}
  function a(e) {
    ;((this.def = e), (this.constr = d), (this.traits = new Set()))
  }
  a.prototype = i
  let o = n,
    s = o && new WeakSet()
  function c(n, r) {
    if (!n._zod) {
      Ke.value = new a(r)
      try {
        Object.defineProperty(n, '_zod', Ke)
      } finally {
        Ke.value = void 0
      }
    } else if (n._zod.traits.has(e)) return
    if ((n._zod.traits.add(e), t(n, r), s)) {
      let e = Object.getPrototypeOf(n),
        t = n._zod.constr.prototype,
        r = e
      for (; r && r !== t;) r = Object.getPrototypeOf(r)
      let i = r ?? e
      s.has(i) || (s.add(i), Fe(i, o))
    }
    let i = d.prototype
    for (let e in i) Object.prototype.hasOwnProperty.call(i, e) && (e in n || (n[e] = i[e].bind(n)))
  }
  let l = r?.Parent ?? Object
  class u extends l {}
  Object.defineProperty(u, 'name', { value: e })
  function d(e) {
    let t = r?.Parent ? Je(u) : this
    c(t, e)
    let n = t._zod.deferred
    if (n) {
      for (let e of n) e()
      t._zod.deferred = void 0
    }
    let i = globalThis.__zod_globalConfig?.postProcessor
    return (i && i(t), t)
  }
  return (
    Object.defineProperty(d, 'init', { value: c }),
    Object.defineProperty(d, Symbol.hasInstance, {
      value: (t) => (r?.Parent && t instanceof r.Parent ? !0 : t?._zod?.traits?.has(e))
    }),
    Object.defineProperty(d, 'name', { value: e }),
    d
  )
}
var w = class extends Error {
    constructor() {
      super(`Encountered Promise during synchronous parse. Use .parseAsync() instead.`)
    }
  },
  Ye = class extends Error {
    constructor(e) {
      ;(super(`Encountered unidirectional transform during encode: ${e}`), (this.name = `ZodEncodeError`))
    }
  }
;(Ge = globalThis).__zod_globalConfig ?? (Ge.__zod_globalConfig = {})
const T = globalThis.__zod_globalConfig
function E(e) {
  return (e && Object.assign(T, e), T)
}
function Xe() {
  let e = this._zod
  return ((e.message ??= JSON.stringify(e.def, a, 2)), e.message)
}
function Ze(e) {
  this._zod.message = e
}
const Qe = { get: Xe, set: Ze, enumerable: !0, configurable: !0 },
  $e = { value: void 0, enumerable: !1 },
  et = new WeakSet([Object.prototype, Error.prototype]),
  tt = (e, t) => {
    ;((e.name = `$ZodError`),
      ($e.value = t),
      Object.defineProperty(e, 'issues', $e),
      ($e.value = void 0),
      Object.defineProperty(e, 'message', Qe))
    let n = Object.getPrototypeOf(e)
    et.has(n) ||
      (et.add(n),
      Object.defineProperty(n, 'toString', {
        configurable: !0,
        enumerable: !1,
        get() {
          let e = () => this.message
          return (Object.defineProperty(this, 'toString', { value: e, configurable: !0, writable: !0 }), e)
        },
        set(e) {
          Object.defineProperty(this, 'toString', { value: e, configurable: !0, writable: !0 })
        }
      }))
  },
  nt = C(`$ZodError`, tt)
C(`$ZodError`, tt, void 0, { Parent: Error })
function rt(e, t, n) {
  return (
    Object.prototype.hasOwnProperty.call(e, t) ||
      (t === `__proto__`
        ? Object.defineProperty(e, t, { value: n(), writable: !0, enumerable: !0, configurable: !0 })
        : (e[t] = n())),
    e[t]
  )
}
function it(e, t = (e) => e.message) {
  let n = {},
    r = []
  for (let i of e.issues) i.path.length > 0 ? rt(n, i.path[0], () => []).push(t(i)) : r.push(t(i))
  return { formErrors: r, fieldErrors: n }
}
function at(e, t = (e) => e.message) {
  let n = { _errors: [] },
    r = (e, i = []) => {
      for (let a of e.issues)
        if (a.code === `invalid_union` && a.errors.length) a.errors.map((e) => r({ issues: e }, [...i, ...a.path]))
        else if (a.code === `invalid_key`) r({ issues: a.issues }, [...i, ...a.path])
        else if (a.code === `invalid_element`) r({ issues: a.issues }, [...i, ...a.path])
        else {
          let e = [...i, ...a.path]
          if (e.length === 0) n._errors.push(t(a))
          else {
            let r = n,
              i = 0
            for (; i < e.length;) {
              let n = e[i],
                o = i === e.length - 1
              if (n === `_errors`) {
                ;(o && r._errors.push(t(a)), i++)
                continue
              }
              Object.prototype.hasOwnProperty.call(r, n) ||
                Object.defineProperty(r, n, { value: { _errors: [] }, enumerable: !0, writable: !0, configurable: !0 })
              let s = r[n]
              ;(o && s._errors.push(t(a)), (r = s), i++)
            }
          }
        }
    }
  return (r(e), n)
}
function ot(e, t) {
  return { callee: t?.callee ?? e, Err: t?.Err }
}
const st = (e) => {
    let t = (n, r, i, a) => {
      let o = i ? { ...i, async: !1 } : { async: !1 },
        s = n._zod.run({ value: r, issues: [] }, o)
      if (s instanceof Promise) throw new w()
      if (s.issues.length) {
        let n = new (a?.Err ?? e)(s.issues.map((e) => b(e, o, E())))
        throw (ae(n, a?.callee ?? t), n)
      }
      return s.value
    }
    return t
  },
  ct = (e) => {
    let t = async (n, r, i, a) => {
      let o = i ? { ...i, async: !0 } : { async: !0 },
        s = n._zod.run({ value: r, issues: [] }, o)
      if ((s instanceof Promise && (s = await s), s.issues.length)) {
        let n = new (a?.Err ?? e)(s.issues.map((e) => b(e, o, E())))
        throw (ae(n, a?.callee ?? t), n)
      }
      return s.value
    }
    return t
  },
  lt = (e) => (t, n, r) => {
    let i = r ? { ...r, async: !1 } : { async: !1 },
      a = t._zod.run({ value: n, issues: [] }, i)
    if (a instanceof Promise) throw new w()
    return a.issues.length ? ut(e, a.issues, i) : { success: !0, data: a.value }
  }
function ut(e, t, n) {
  let r
  return {
    success: !1,
    get error() {
      return (r || ((r = new e(t.map((e) => b(e, n, E())))), (t = void 0), (n = void 0)), r)
    },
    set error(e) {
      ;((r = e), (t = void 0), (n = void 0))
    }
  }
}
const dt = (e) => async (t, n, r) => {
    let i = r ? { ...r, async: !0 } : { async: !0 },
      a = t._zod.run({ value: n, issues: [] }, i)
    return (
      a instanceof Promise && (a = await a), a.issues.length ? ut(e, a.issues, i) : { success: !0, data: a.value }
    )
  },
  ft = Symbol.for(`zod.compile.invalid`),
  pt = Symbol.for(`zod.compile.fallback`),
  mt = (e, t, n) => {
    let r = e._zod.bag.validator
    if (r !== void 0) {
      if (r(t) !== ft) return !0
      if (r.definite === !0 && n === void 0) return !1
    }
    return ht(e, t, n)
  }
function ht(e, t, n) {
  let r = n ? { ...n, async: !1, abortEarly: !0 } : { async: !1, abortEarly: !0 },
    i = e._zod.bag.fallbackRun,
    a
  if (
    (i ? ((r[pt] = !0), (a = i({ value: t, issues: [] }, r))) : (a = e._zod.run({ value: t, issues: [] }, r)),
    a instanceof Promise)
  )
    throw new w()
  return a.issues.length === 0
}
const gt = async (e, t, n) => {
    let r = n ? { ...n, async: !0, abortEarly: !0 } : { async: !0, abortEarly: !0 },
      i = e._zod.run({ value: t, issues: [] }, r)
    return (i instanceof Promise && (i = await i), i.issues.length === 0)
  },
  _t = (e) => {
    let t = st(e),
      n = (e, r, i, a) => {
        let o = i ? { ...i, direction: `backward` } : { direction: `backward` }
        return t(e, r, o, ot(n, a))
      }
    return n
  },
  vt = (e) => {
    let t = st(e),
      n = (e, r, i, a) => t(e, r, i, ot(n, a))
    return n
  },
  yt = (e) => {
    let t = ct(e),
      n = async (e, r, i, a) => {
        let o = i ? { ...i, direction: `backward` } : { direction: `backward` }
        return await t(e, r, o, ot(n, a))
      }
    return n
  },
  bt = (e) => {
    let t = ct(e),
      n = async (e, r, i, a) => await t(e, r, i, ot(n, a))
    return n
  },
  xt = (e) => (t, n, r) => {
    let i = r ? { ...r, direction: `backward` } : { direction: `backward` }
    return lt(e)(t, n, i)
  },
  St = (e) => (t, n, r) => lt(e)(t, n, r),
  Ct = (e) => async (t, n, r) => {
    let i = r ? { ...r, direction: `backward` } : { direction: `backward` }
    return dt(e)(t, n, i)
  },
  wt = (e) => async (t, n, r) => dt(e)(t, n, r),
  Tt = /^[cC][0-9a-z]{6,}$/,
  Et = /^[0-9a-z]+$/,
  Dt = /^[0-7][0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{25}$/,
  Ot = /^[0-9a-vA-V]{20}$/,
  kt = /^[A-Za-z0-9]{27}$/,
  At = /^[a-zA-Z0-9_-]{21}$/
function jt(e) {
  return RegExp(`^[a-zA-Z0-9_-]{${e}}$`)
}
const Mt = /^P(?:(\d+W)|(?!.*W)(?=\d|T\d)(\d+Y)?(\d+M)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+([.,]\d+)?S)?)?)$/,
  Nt = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/,
  Pt = (e) =>
    e
      ? RegExp(`^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-${e}[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})$`)
      : /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/,
  Ft = /^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/
function It() {
  return RegExp(
    `^(?=[\\s\\S]*[\\p{Extended_Pictographic}\\p{Regional_Indicator}\\u20E3])[\\p{Extended_Pictographic}\\p{Emoji_Component}]+$`,
    `u`
  )
}
const Lt =
    /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/,
  Rt =
    /^(([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:))$/,
  zt =
    /^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\/([0-9]|[1-2][0-9]|3[0-2])$/,
  Bt =
    /^(([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:))\/(12[0-8]|1[01][0-9]|[1-9]?[0-9])$/,
  Vt = /^$|^(?:[0-9a-zA-Z+/]{4})*(?:(?:[0-9a-zA-Z+/]{2}==)|(?:[0-9a-zA-Z+/]{3}=))?$/,
  Ht = /^(?:[A-Za-z0-9_-]{4})*(?:[A-Za-z0-9_-]{2,3})?$/,
  Ut = /^https?$/,
  Wt = /^\+[1-9]\d{6,14}$/,
  Gt = `(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))`
function Kt(e) {
  return RegExp(`^${e}$`)
}
const qt = Kt(Gt)
function Jt(e) {
  let t = `(?:[01]\\d|2[0-3]):[0-5]\\d`
  return typeof e.precision == `number`
    ? e.precision === -1
      ? `${t}`
      : e.precision === 0
        ? `${t}:[0-5]\\d`
        : `${t}:[0-5]\\d\\.\\d{${e.precision}}`
    : e.seconds
      ? `${t}:[0-5]\\d(?:\\.\\d+)?`
      : `${t}(?::[0-5]\\d(?:\\.\\d+)?)?`
}
function Yt(e) {
  return RegExp(`^${Jt(e)}$`)
}
function Xt(e) {
  let t = [`Z`]
  e.offset && t.push(`([+-](?:[01]\\d|2[0-3]):[0-5]\\d)`)
  let n = `${Jt({ precision: e.precision, seconds: !0 })}(?:${t.join(`|`)})`,
    r = e.local ? `${n}|${Jt({ precision: e.precision })}` : n
  return RegExp(`^${Gt}T(?:${r})$`)
}
const Zt = /^[\s\S]{0,}$/,
  Qt = (e) => {
    let t = e ? `[\\s\\S]{${e?.minimum ?? 0},${e?.maximum ?? ``}}` : `[\\s\\S]*`
    return RegExp(`^${t}$`)
  },
  $t = /^-?\d+$/,
  en = /^-?\d+(?:\.\d+)?$/,
  tn = /^(?:true|false)$/i,
  nn = /^[^A-Z]*$/,
  rn = /^[^a-z]*$/,
  D = C(`$ZodCheck`, (e, t) => {
    var n
    ;((e._zod ??= {}), (e._zod.def = t), (n = e._zod).onattach ?? (n.onattach = []))
  }),
  an = (e) => {
    let t = e.value
    return !c(t) && t.length !== void 0
  },
  on = { number: `number`, bigint: `bigint`, object: `date` },
  sn = C(`$ZodCheckLessThan`, (e, t) => {
    D.init(e, t)
    let n = on[typeof t.value]
    e._zod.check = (r) => {
      ;(t.inclusive ? r.value <= t.value : r.value < t.value) ||
        r.issues.push({
          origin: on[typeof r.value] ?? n,
          code: `too_big`,
          maximum: typeof t.value == `object` ? t.value.getTime() : t.value,
          input: r.value,
          inclusive: t.inclusive,
          inst: e,
          continue: !t.abort
        })
    }
  }),
  cn = C(`$ZodCheckGreaterThan`, (e, t) => {
    D.init(e, t)
    let n = on[typeof t.value]
    e._zod.check = (r) => {
      ;(t.inclusive ? r.value >= t.value : r.value > t.value) ||
        r.issues.push({
          origin: on[typeof r.value] ?? n,
          code: `too_small`,
          minimum: typeof t.value == `object` ? t.value.getTime() : t.value,
          input: r.value,
          inclusive: t.inclusive,
          inst: e,
          continue: !t.abort
        })
    }
  }),
  ln = C(`$ZodCheckMultipleOf`, (e, t) => {
    ;(D.init(e, t),
      (e._zod.check = (n) => {
        if (typeof n.value != typeof t.value) throw Error(`Cannot mix number and bigint in multiple_of check.`)
        ;(typeof n.value == `bigint`
          ? t.value !== BigInt(0) && n.value % t.value === BigInt(0)
          : u(n.value, t.value) === 0) ||
          n.issues.push({
            origin: typeof n.value,
            code: `not_multiple_of`,
            divisor: t.value,
            input: n.value,
            inst: e,
            continue: !t.abort
          })
      }))
  }),
  un = C(`$ZodCheckNumberFormat`, (e, t) => {
    ;(D.init(e, t), (t.format = t.format || `float64`))
    let n = t.format?.includes(`int`),
      r = n ? `int` : `number`,
      [i, a] = me[t.format]
    e._zod.check = (o) => {
      let s = o.value
      if (n) {
        if (!Number.isInteger(s)) {
          o.issues.push({ expected: r, format: t.format, code: `invalid_type`, continue: !1, input: s, inst: e })
          return
        }
        if (!Number.isSafeInteger(s)) {
          s > 0
            ? o.issues.push({
                input: s,
                code: `too_big`,
                maximum: 2 ** 53 - 1,
                note: `Integers must be within the safe integer range.`,
                inst: e,
                origin: r,
                inclusive: !0,
                continue: !t.abort
              })
            : o.issues.push({
                input: s,
                code: `too_small`,
                minimum: -(2 ** 53 - 1),
                note: `Integers must be within the safe integer range.`,
                inst: e,
                origin: r,
                inclusive: !0,
                continue: !t.abort
              })
          return
        }
      }
      ;(s < i &&
        o.issues.push({
          origin: `number`,
          input: s,
          code: `too_small`,
          minimum: i,
          inclusive: !0,
          inst: e,
          continue: !t.abort
        }),
        s > a &&
          o.issues.push({
            origin: `number`,
            input: s,
            code: `too_big`,
            maximum: a,
            inclusive: !0,
            inst: e,
            continue: !t.abort
          }))
    }
  }),
  dn = C(`$ZodCheckMaxLength`, (e, t) => {
    var n
    ;(D.init(e, t),
      (n = e._zod.def).when ?? (n.when = an),
      (e._zod.check = (n) => {
        let r = n.value,
          i = r.length
        if ((typeof r == `string` && i > t.maximum ? je(r) : i) <= t.maximum) return
        let a = Me(r)
        n.issues.push({
          origin: a,
          code: `too_big`,
          maximum: t.maximum,
          inclusive: !0,
          input: r,
          inst: e,
          continue: !t.abort
        })
      }))
  }),
  fn = C(`$ZodCheckMinLength`, (e, t) => {
    var n
    ;(D.init(e, t),
      (n = e._zod.def).when ?? (n.when = an),
      (e._zod.check = (n) => {
        let r = n.value,
          i = r.length
        if ((typeof r == `string` && i >= t.minimum && i < t.minimum * 2 ? je(r) : i) >= t.minimum) return
        let a = Me(r)
        n.issues.push({
          origin: a,
          code: `too_small`,
          minimum: t.minimum,
          inclusive: !0,
          input: r,
          inst: e,
          continue: !t.abort
        })
      }))
  }),
  pn = C(`$ZodCheckLengthEquals`, (e, t) => {
    var n
    ;(D.init(e, t),
      (n = e._zod.def).when ?? (n.when = an),
      (e._zod.check = (n) => {
        let r = n.value,
          i = r.length,
          a = typeof r == `string` && i >= t.length && i <= t.length * 2 ? je(r) : i
        if (a === t.length) return
        let o = Me(r),
          s = a > t.length
        n.issues.push({
          origin: o,
          ...(s ? { code: `too_big`, maximum: t.length } : { code: `too_small`, minimum: t.length }),
          inclusive: !0,
          exact: !0,
          input: n.value,
          inst: e,
          continue: !t.abort
        })
      }))
  }),
  mn = C(`$ZodCheckStringFormat`, (e, t) => {
    var n, r
    ;(D.init(e, t),
      t.pattern
        ? ((n = e._zod).check ??
          (n.check = (n) => {
            ;((t.pattern.lastIndex = 0),
              !t.pattern.test(n.value) &&
                n.issues.push({
                  origin: `string`,
                  code: `invalid_format`,
                  format: t.format,
                  input: n.value,
                  ...(t.pattern ? { pattern: t.pattern.toString() } : {}),
                  inst: e,
                  continue: !t.abort
                }))
          }))
        : ((r = e._zod).check ?? (r.check = () => {})))
  }),
  hn = C(`$ZodCheckRegex`, (e, t) => {
    ;(mn.init(e, t),
      (e._zod.check = (n) => {
        ;((t.pattern.lastIndex = 0),
          !t.pattern.test(n.value) &&
            n.issues.push({
              origin: `string`,
              code: `invalid_format`,
              format: `regex`,
              input: n.value,
              pattern: t.pattern.toString(),
              inst: e,
              continue: !t.abort
            }))
      }))
  }),
  gn = C(`$ZodCheckLowerCase`, (e, t) => {
    ;((t.pattern ??= nn), mn.init(e, t))
  }),
  _n = C(`$ZodCheckUpperCase`, (e, t) => {
    ;((t.pattern ??= rn), mn.init(e, t))
  }),
  vn = C(`$ZodCheckIncludes`, (e, t) => {
    D.init(e, t)
    let n = g(t.includes)
    ;((t.pattern = new RegExp(typeof t.position == `number` ? `^.{${t.position},}${n}` : n)),
      (e._zod.check = (n) => {
        n.value.includes(t.includes, t.position) ||
          n.issues.push({
            origin: `string`,
            code: `invalid_format`,
            format: `includes`,
            includes: t.includes,
            input: n.value,
            inst: e,
            continue: !t.abort
          })
      }))
  }),
  yn = C(`$ZodCheckStartsWith`, (e, t) => {
    D.init(e, t)
    let n = RegExp(`^${g(t.prefix)}.*`)
    ;((t.pattern ??= n),
      (e._zod.check = (n) => {
        n.value.startsWith(t.prefix) ||
          n.issues.push({
            origin: `string`,
            code: `invalid_format`,
            format: `starts_with`,
            prefix: t.prefix,
            input: n.value,
            inst: e,
            continue: !t.abort
          })
      }))
  }),
  bn = C(`$ZodCheckEndsWith`, (e, t) => {
    D.init(e, t)
    let n = RegExp(`.*${g(t.suffix)}$`)
    ;((t.pattern ??= n),
      (e._zod.check = (n) => {
        n.value.endsWith(t.suffix) ||
          n.issues.push({
            origin: `string`,
            code: `invalid_format`,
            format: `ends_with`,
            suffix: t.suffix,
            input: n.value,
            inst: e,
            continue: !t.abort
          })
      }))
  }),
  xn = C(`$ZodCheckOverwrite`, (e, t) => {
    ;(D.init(e, t),
      (e._zod.check = (e) => {
        e.value = t.tx(e.value)
      }))
  })
var Sn = class {
  constructor(e = [], t = {}) {
    ;((this.content = []), (this.indent = 0), (this.args = e), (this.closed = t))
  }
  indented(e) {
    this.indent += 1
    try {
      e(this)
    } finally {
      --this.indent
    }
  }
  write(e) {
    if (typeof e == `function`) {
      ;(e(this, { execution: `sync` }), e(this, { execution: `async` }))
      return
    }
    let t = e
        .split(`
`)
        .filter((e) => e),
      n = Math.min(...t.map((e) => e.length - e.trimStart().length)),
      r = t.map((e) => e.slice(n)).map((e) => ` `.repeat(this.indent * 2) + e)
    for (let e of r) this.content.push(e)
  }
  compile() {
    let e = Function,
      t = this?.content ?? [``]
    return new e(
      ...Object.keys(this.closed),
      `return function (${this.args.join(`, `)}) {\n${t.join(`
`)}\n};`
    )(...Object.values(this.closed))
  }
}
const Cn = { major: 4, minor: 6, patch: 6 },
  O = C(
    `$ZodType`,
    (e, t) => {
      var n
      ;((e ??= {}), (e._zod.def = t), (e._zod.bag = e._zod.bag || {}), (e._zod.version = Cn))
      let r = e._zod.def.checks,
        i = e._zod.traits.has(`$ZodCheck`) ? [e, ...(r ?? [])] : r?.length ? [...r] : []
      for (let t of i) for (let n of t._zod.onattach) n(e)
      if (i.length === 0)
        ((n = e._zod).deferred ?? (n.deferred = []),
          e._zod.deferred?.push(() => {
            e._zod.run = e._zod.parse
          }))
      else {
        let t = (t, n, r) => {
            if (t.memo) return t
            let i = y(t),
              a
            for (let o of n) {
              if (o._zod.def.when) {
                if (Te(t) || !o._zod.def.when(t)) continue
              } else if (i) continue
              let n = t.issues.length,
                s = o._zod.check(t)
              if (s instanceof Promise && r?.async === !1) throw new w()
              if (a || s instanceof Promise)
                a = (a ?? Promise.resolve()).then(async () => {
                  ;(await s, t.issues.length !== n && (ke(t.issues, n, e), (i ||= y(t, n))))
                })
              else {
                if (t.issues.length === n) continue
                ;(ke(t.issues, n, e), (i ||= y(t, n)))
              }
            }
            return a ? a.then(() => t) : t
          },
          n = (n, r, a) => {
            if (y(n)) return ((n.aborted = !0), n)
            let o = t(r, i, a)
            if (o instanceof Promise) {
              if (a.async === !1) throw new w()
              return o.then((t) => e._zod.parse(t, a))
            }
            return e._zod.parse(o, a)
          }
        e._zod.run = (r, a) => {
          if (a.skipChecks) return e._zod.parse(r, a)
          if (a.direction === `backward`) {
            let t = e._zod.parse({ value: r.value, issues: [] }, { ...a, skipChecks: !0 })
            return t instanceof Promise ? t.then((e) => n(e, r, a)) : n(t, r, a)
          }
          let o = e._zod.parse(r, a)
          if (o instanceof Promise) {
            if (a.async === !1) throw new w()
            return o.then((e) => t(e, i, a))
          }
          return t(o, i, a)
        }
      }
    },
    {
      get '~standard'() {
        return Ie(this, `~standard`, En(this))
      },
      set '~standard'(e) {
        x(this, `~standard`, e)
      }
    }
  ),
  wn = (e, t) => (e.issues.length ? { issues: e.issues.map((e) => b(e, t, E())) } : { value: e.value })
async function Tn(e, t) {
  let n = { async: !0 }
  return wn(await e._zod.run({ value: t, issues: [] }, n), n)
}
function En(e) {
  return {
    validate: (t) => {
      let n = { async: !1 }
      try {
        let r = e._zod.run({ value: t, issues: [] }, n)
        if (!(r instanceof Promise)) return wn(r, n)
      } catch {}
      return Tn(e, t)
    },
    vendor: `zod`,
    version: 1
  }
}
const Dn = C(`$ZodString`, (e, t) => {
    ;(O.init(e, t),
      (e._zod.pattern = t.pattern ?? Zt),
      (e._zod.parse = (n, r) => {
        if (t.coerce)
          try {
            n.value = String(n.value)
          } catch {}
        return (
          typeof n.value == `string` ||
            n.issues.push({ expected: `string`, code: `invalid_type`, input: n.value, inst: e }),
          n
        )
      }))
  }),
  k = C(`$ZodStringFormat`, (e, t) => {
    ;(mn.init(e, t), Dn.init(e, t))
  }),
  On = C(`$ZodGUID`, (e, t) => {
    ;((t.pattern ??= Nt), k.init(e, t))
  }),
  kn = C(`$ZodUUID`, (e, t) => {
    if (t.version) {
      let e = { v1: 1, v2: 2, v3: 3, v4: 4, v5: 5, v6: 6, v7: 7, v8: 8 }[t.version]
      if (e === void 0) throw Error(`Invalid UUID version: "${t.version}"`)
      t.pattern ??= Pt(e)
    } else t.pattern ??= Pt()
    k.init(e, t)
  }),
  An = C(`$ZodEmail`, (e, t) => {
    ;((t.pattern ??= Ft), k.init(e, t))
  })
function jn(e) {
  try {
    return typeof URL < `u` && typeof URL.canParse == `function` ? URL.canParse(e) : (new URL(e), !0)
  } catch {
    return !1
  }
}
function Mn(e, t) {
  return !(`normalize` in t) && !(`hostname` in t) && !(`protocol` in t) ? jn(e) || 2 : Nn(e, t)
}
function Nn(e, t) {
  if (!t.normalize && t.protocol?.source === Ut.source && !/^https?:\/\//i.test(e)) return 1
  try {
    if (typeof URL < `u`) {
      let t = URL
      if (typeof t.parse == `function`) return t.parse(e) ?? 2
    }
    return new URL(e)
  } catch {
    return 2
  }
}
const Pn = /[\t\n\r]/g
function Fn(e) {
  return e.replace(Pn, ``)
}
function In(e, t) {
  return ((t.lastIndex = 0), t.test(e.hostname))
}
function Ln(e, t) {
  return ((t.lastIndex = 0), t.test(e.protocol.endsWith(`:`) ? e.protocol.slice(0, -1) : e.protocol))
}
const Rn = C(`$ZodURL`, (e, t) => {
    ;(k.init(e, t),
      (e._zod.check = (n) => {
        try {
          let r = n.value.trim(),
            i = Mn(r, t)
          if (i === 1) {
            n.issues.push({
              code: `invalid_format`,
              format: `url`,
              note: `Invalid URL format`,
              input: n.value,
              inst: e,
              continue: !t.abort
            })
            return
          }
          if (i === 2) {
            n.issues.push({ code: `invalid_format`, format: `url`, input: n.value, inst: e, continue: !t.abort })
            return
          }
          if (i === !0) {
            n.value = Fn(r)
            return
          }
          ;(t.hostname &&
            !In(i, t.hostname) &&
            n.issues.push({
              code: `invalid_format`,
              format: `url`,
              note: `Invalid hostname`,
              pattern: t.hostname.source,
              input: n.value,
              inst: e,
              continue: !t.abort
            }),
            t.protocol &&
              !Ln(i, t.protocol) &&
              n.issues.push({
                code: `invalid_format`,
                format: `url`,
                note: `Invalid protocol`,
                pattern: t.protocol.source,
                input: n.value,
                inst: e,
                continue: !t.abort
              }),
            (n.value = t.normalize ? i.href : Fn(r)))
          return
        } catch {
          n.issues.push({ code: `invalid_format`, format: `url`, input: n.value, inst: e, continue: !t.abort })
        }
      }))
  }),
  zn = C(`$ZodEmoji`, (e, t) => {
    ;((t.pattern ??= It()), k.init(e, t))
  }),
  Bn = C(`$ZodNanoID`, (e, t) => {
    if (t.length !== void 0 && (!Number.isInteger(t.length) || t.length < 1))
      throw Error(`Invalid nanoid length: ${t.length}`)
    ;((t.pattern ??= t.length === void 0 ? At : jt(t.length)), k.init(e, t))
  }),
  Vn = C(`$ZodCUID`, (e, t) => {
    ;((t.pattern ??= Tt), k.init(e, t))
  }),
  Hn = C(`$ZodCUID2`, (e, t) => {
    ;((t.pattern ??= Et), k.init(e, t))
  }),
  Un = C(`$ZodULID`, (e, t) => {
    ;((t.pattern ??= Dt), k.init(e, t))
  }),
  Wn = C(`$ZodXID`, (e, t) => {
    ;((t.pattern ??= Ot), k.init(e, t))
  }),
  Gn = C(`$ZodKSUID`, (e, t) => {
    ;((t.pattern ??= kt), k.init(e, t))
  }),
  Kn = C(`$ZodISODateTime`, (e, t) => {
    ;((t.pattern ??= Xt(t)), k.init(e, t))
  }),
  qn = C(`$ZodISODate`, (e, t) => {
    ;((t.pattern ??= qt), k.init(e, t))
  }),
  Jn = C(`$ZodISOTime`, (e, t) => {
    ;((t.pattern ??= Yt(t)), k.init(e, t))
  }),
  Yn = C(`$ZodISODuration`, (e, t) => {
    ;((t.pattern ??= Mt), k.init(e, t))
  }),
  Xn = C(`$ZodIPv4`, (e, t) => {
    ;((t.pattern ??= Lt), k.init(e, t))
  }),
  Zn = /^[0-9a-fA-F:.]+$/
function Qn(e) {
  return Zn.test(e) ? jn(`http://[${e}]`) : !1
}
const $n = C(`$ZodIPv6`, (e, t) => {
    ;((t.pattern ??= Rt),
      k.init(e, t),
      (e._zod.check = (n) => {
        Qn(n.value) ||
          n.issues.push({ code: `invalid_format`, format: `ipv6`, input: n.value, inst: e, continue: !t.abort })
      }))
  }),
  er = C(`$ZodCIDRv4`, (e, t) => {
    ;((t.pattern ??= zt), k.init(e, t))
  })
function tr(e) {
  let t = e.split(`/`)
  if (t.length !== 2) return !1
  let [n, r] = t
  if (!r) return !1
  let i = Number(r)
  return `${i}` !== r || i < 0 || i > 128 ? !1 : Qn(n)
}
const nr = C(`$ZodCIDRv6`, (e, t) => {
  ;((t.pattern ??= Bt),
    k.init(e, t),
    (e._zod.check = (n) => {
      tr(n.value) ||
        n.issues.push({ code: `invalid_format`, format: `cidrv6`, input: n.value, inst: e, continue: !t.abort })
    }))
})
function rr(e) {
  if (e === ``) return !0
  if (/\s/.test(e) || e.length % 4 != 0) return !1
  try {
    return (atob(e), !0)
  } catch {
    return !1
  }
}
const ir = /^[0-9a-zA-Z+/]*={0,2}$/,
  ar = C(`$ZodBase64`, (e, t) => {
    ;((t.pattern ??= ir),
      k.init(e, t),
      (e._zod.check = (n) => {
        rr(n.value) ||
          n.issues.push({ code: `invalid_format`, format: `base64`, input: n.value, inst: e, continue: !t.abort })
      }))
  }),
  or = /^[A-Za-z0-9_-]*$/
function sr(e) {
  if (!or.test(e)) return !1
  let t = e.replace(/[-_]/g, (e) => (e === `-` ? `+` : `/`))
  return rr(t.padEnd(Math.ceil(t.length / 4) * 4, `=`))
}
const cr = C(`$ZodBase64URL`, (e, t) => {
    ;((t.pattern ??= or),
      k.init(e, t),
      (e._zod.check = (n) => {
        sr(n.value) ||
          n.issues.push({ code: `invalid_format`, format: `base64url`, input: n.value, inst: e, continue: !t.abort })
      }))
  }),
  lr = C(`$ZodE164`, (e, t) => {
    ;((t.pattern ??= Wt), k.init(e, t))
  })
function ur(e, t = null) {
  try {
    let n = e.split(`.`)
    if (n.length !== 3) return !1
    let [r] = n
    if (!r) return !1
    let i = JSON.parse(atob(r))
    return !((`typ` in i && i?.typ !== `JWT`) || !i.alg || (t && (!(`alg` in i) || i.alg !== t)))
  } catch {
    return !1
  }
}
const dr = C(`$ZodJWT`, (e, t) => {
    ;(k.init(e, t),
      (e._zod.check = (n) => {
        ur(n.value, t.alg) ||
          n.issues.push({ code: `invalid_format`, format: `jwt`, input: n.value, inst: e, continue: !t.abort })
      }))
  }),
  fr = C(`$ZodNumber`, (e, t) => {
    ;(O.init(e, t),
      (e._zod.pattern = en),
      (e._zod.parse = (n, r) => {
        if (t.coerce)
          try {
            n.value = Number(n.value)
          } catch {}
        let i = n.value
        if (typeof i == `number` && !Number.isNaN(i) && Number.isFinite(i)) return n
        let a = typeof i == `number` ? (Number.isNaN(i) ? `NaN` : Number.isFinite(i) ? void 0 : String(i)) : void 0
        return (
          n.issues.push({ expected: `number`, code: `invalid_type`, input: i, inst: e, ...(a ? { received: a } : {}) }),
          n
        )
      }))
  }),
  pr = C(`$ZodNumberFormat`, (e, t) => {
    ;(un.init(e, t), fr.init(e, t))
  }),
  mr = C(`$ZodBoolean`, (e, t) => {
    ;(O.init(e, t),
      (e._zod.pattern = tn),
      (e._zod.parse = (n, r) => {
        if (t.coerce)
          try {
            n.value = !!n.value
          } catch {}
        let i = n.value
        return (
          typeof i == `boolean` || n.issues.push({ expected: `boolean`, code: `invalid_type`, input: i, inst: e }), n
        )
      }))
  }),
  hr = C(`$ZodUnknown`, (e, t) => {
    ;(O.init(e, t), (e._zod.parse = (e) => e))
  }),
  gr = C(`$ZodNever`, (e, t) => {
    ;(O.init(e, t),
      (e._zod.parse = (t, n) => (
        t.issues.push({ expected: `never`, code: `invalid_type`, input: t.value, inst: e }),
        t
      )))
  })
function _r(e, t) {
  let n = Oe(e._zod.def.checks)
  if (!n.length) return
  let r = Math.min(...n.map((e) => e[0])),
    i = e._zod.parse
  e._zod.parse = (n, a) => {
    let o = t(n.value)
    if (o > r && !a?.skipChecks && a?.direction !== `backward`) {
      for (let [t, r] of Oe(e._zod.def.checks))
        if (o > t && r._zod.def.when(n)) {
          let t = n.issues.length
          return (r._zod.check(n), (n.issues[t].continue = !1), ke(n.issues, t, e), n)
        }
    }
    return i(n, a)
  }
}
const vr = (e) => (Array.isArray(e) ? e.length : -1)
function yr(e, t, n) {
  ;(e.issues.length && t.issues.push(...Ee(n, e.issues)), (t.value[n] = e.value))
}
const br = C(`$ZodArray`, (e, t) => {
  O.init(e, t)
  let n = T.memoizer
  ;(n?.attach(e),
    (e._zod.parse = (r, i) => {
      let a = r.value
      if (!Array.isArray(a)) return (r.issues.push({ expected: `array`, code: `invalid_type`, input: a, inst: e }), r)
      r.value = n ? n.alloc(e, r, Array(a.length), i) : Array(a.length)
      let o = [],
        s = i?.abortEarly
      for (let e = 0; e < a.length; e++) {
        let n = a[e],
          c = t.element._zod.run({ value: n, issues: [] }, i)
        if (c instanceof Promise) o.push(c.then((t) => yr(t, r, e)))
        else if ((yr(c, r, e), s && c.issues.length !== 0 && y(c))) break
      }
      return o.length ? Promise.all(o).then(() => r) : r
    }),
    _r(e, vr))
})
function xr(e, t, n, r, i, a) {
  let o = n in r,
    s = a === `optional`
  if (!(!o && s && i === `optional`)) {
    if (e.issues.length) {
      if (i !== void 0 && s && !o) return
      t.issues.push(...Ee(n, e.issues))
    }
    if (!o && i === void 0) {
      e.issues.length || t.issues.push({ code: `invalid_type`, expected: `nonoptional`, input: void 0, path: [n] })
      return
    }
    e.value === void 0 ? (o || (i === `defaulted` && !s)) && (t.value[n] = void 0) : (t.value[n] = e.value)
  }
}
const Sr = []
function Cr(e) {
  let t = Object.keys(e.shape),
    n = Object.getOwnPropertySymbols(e.shape),
    r = n.length ? n : Sr,
    i = r.length ? [...t, ...r] : t
  for (let t of i)
    if (!e.shape?.[t]?._zod?.traits?.has(`$ZodType`))
      throw Error(`Invalid element at key "${String(t)}": expected a Zod schema`)
  let a = pe(e.shape)
  return { ...e, allKeys: i, symbolKeys: r, keySet: new Set(t), numKeys: t.length, optionalKeys: new Set(a) }
}
function wr(e, t, n, r, i, a, o) {
  let s = [],
    c = i.keySet,
    l = i.catchall._zod,
    u = l.def.type,
    d = l.optin,
    f = l.optout,
    p = 0
  for (let i in t) {
    if (o && n.issues.length !== p) {
      if (y(n, p)) break
      p = n.issues.length
    }
    if (c.has(i)) continue
    if (i === `__proto__`) {
      u === `never` && s.push(i)
      continue
    }
    if (u === `never`) {
      s.push(i)
      continue
    }
    let a = l.run({ value: t[i], issues: [] }, r)
    a instanceof Promise ? e.push(a.then((e) => xr(e, n, i, t, d, f))) : xr(a, n, i, t, d, f)
  }
  return (
    s.length && n.issues.push({ code: `unrecognized_keys`, keys: s, input: t, inst: a, continue: !0 }),
    e.length ? Promise.all(e).then(() => n) : n
  )
}
const Tr = C(`$ZodObject`, (e, t) => {
    O.init(e, t)
    let n = Object.getOwnPropertyDescriptor(t, `shape`),
      r = n?.get ? n.get.raw : (t.shape ?? {})
    if (r) {
      let e = () => {
        let n = { ...r }
        return (Object.defineProperty(t, 'shape', { value: n }), (e.raw = n), n)
      }
      ;((e.raw = r), Object.defineProperty(t, 'shape', { get: e }))
    }
    let i = s(() => Cr(t))
    S(e, `propValues`, (e) => {
      let t = e.def.shape,
        n = {}
      for (let e in t) {
        let r = t[e]._zod
        if (r.values) {
          Object.prototype.hasOwnProperty.call(n, e) || d(n, e, new Set())
          for (let t of r.values) n[e].add(t)
          r.optin !== void 0 && n[e].add(void 0)
        }
      }
      return n
    })
    let a = oe,
      o = t.catchall,
      c,
      l = T.memoizer
    ;(l?.attach(e),
      (e._zod.parse = (t, n) => {
        c ??= i.value
        let r = t.value
        if (!a(r)) return (t.issues.push({ expected: `object`, code: `invalid_type`, input: r, inst: e }), t)
        t.value = l ? l.alloc(e, t, {}, n) : {}
        let s = [],
          u = c.shape,
          d = n?.abortEarly,
          f = t.issues.length
        for (let e of c.allKeys) {
          if (d && t.issues.length !== f) {
            if (y(t, f)) break
            f = t.issues.length
          }
          if (e === `__proto__`) continue
          let i = u[e],
            a = i._zod.optin,
            o = i._zod.optout,
            c = i._zod.run({ value: r[e], issues: [] }, n)
          c instanceof Promise ? s.push(c.then((n) => xr(n, t, e, r, a, o))) : xr(c, t, e, r, a, o)
        }
        return o ? wr(s, r, t, n, i.value, e, d === !0) : s.length ? Promise.all(s).then(() => t) : t
      }))
  }),
  Er = C(`$ZodObjectJIT`, (e, t) => {
    Tr.init(e, t)
    let n = e._zod.parse,
      r = s(() => Cr(t)),
      i = T.memoizer,
      a = (t) => {
        let n = r.value,
          a = n.symbolKeys,
          o = new Sn([`payload`, `ctx`], { shape: t, inst: e, memo: i, syms: a }),
          s = (e) => `shape[${e}]._zod.run({ value: input[${e}], issues: [] }, ctx)`,
          c = (e, t) => `
          let ${e}_ab = false;
          for (let i = 0; i < ${e}.issues.length; i++) {
            const iss = ${e}.issues[i];
            iss.path = iss.path ? [${t}, ...iss.path] : [${t}];
            payload.issues.push(iss);
            if (iss.continue !== true) ${e}_ab = true;
          }
          if (${e}_ab && ctx && ctx.abortEarly) {
            payload.value = newResult;
            return payload;
          }`
        o.write(`const input = payload.value;`)
        let l = Object.create(null),
          u = 0
        for (let e of n.allKeys) l[e] = `key_${u++}`
        o.write(i ? `const newResult = memo.alloc(inst, payload, {}, ctx);` : `const newResult = {};`)
        for (let e of n.allKeys) {
          if (e === `__proto__`) continue
          let n = l[e],
            r = typeof e == `symbol` ? `syms[${a.indexOf(e)}]` : re(e),
            i = `${r} in input`,
            u = t[e],
            d = u?._zod?.optin,
            f = d !== void 0,
            p = u?._zod?.optout === `optional`
          if ((o.write(`const ${n} = ${s(r)};`), f && p)) {
            let e = d === `optional` ? `${n}_present` : `${n}.value !== undefined || ${n}_present`
            o.write(`
        const ${n}_present = ${i};
        if (!${n}.issues.length || ${n}_present) {
          if (${n}.issues.length) {${c(n, r)}
          }

          if (${e}) {
            newResult[${r}] = ${n}.value;
          }
        }

      `)
          } else
            f
              ? (o.write(`
        if (${n}.issues.length) {${c(n, r)}
        }
      `),
                d === `defaulted`
                  ? o.write(`newResult[${r}] = ${n}.value;`)
                  : o.write(`
        if (${n}.value !== undefined || ${i}) {
          newResult[${r}] = ${n}.value;
        }
      `))
              : o.write(`
        const ${n}_present = ${i};
        if (${n}.issues.length) {${c(n, r)}
        }
        if (!${n}_present && !${n}.issues.length) {
          payload.issues.push({
            code: "invalid_type",
            expected: "nonoptional",
            input: undefined,
            path: [${r}]
          });
          if (ctx && ctx.abortEarly) {
            payload.value = newResult;
            return payload;
          }
        }

        if (${n}_present) {
          newResult[${r}] = ${n}.value;
        }

      `)
        }
        return (o.write(`payload.value = newResult;`), o.write(`return payload;`), o.compile())
      },
      o,
      c = oe,
      l = !T.jitless,
      u = l && se.value,
      d = t.catchall,
      f
    e._zod.parse = (i, s) => {
      f ??= r.value
      let p = i.value
      return c(p)
        ? l && u && s?.async === !1 && s.jitless !== !0
          ? ((o ||= a(t.shape)), (i = o(i, s)), d ? wr([], p, i, s, f, e, s?.abortEarly === !0) : i)
          : n(i, s)
        : (i.issues.push({ expected: `object`, code: `invalid_type`, input: p, inst: e }), i)
    }
  })
function Dr(e, t, n, r) {
  for (let n of e) if (n.issues.length === 0) return ((t.value = n.value), t)
  let i = e.filter((e) => !y(e))
  return i.length === 1
    ? ((t.value = i[0].value), i[0])
    : (t.issues.push({
        code: `invalid_union`,
        input: t.value,
        inst: n,
        errors: e.map((e) => e.issues.map((e) => b(e, r, E())))
      }),
      t)
}
const Or = C(`$ZodUnion`, (e, t) => {
  ;(O.init(e, t),
    S(e, `optin`, (e) =>
      e.def.options.some((e) => e._zod.optin === `defaulted`)
        ? `defaulted`
        : e.def.options.some((e) => e._zod.optin !== void 0)
          ? `optional`
          : void 0
    ),
    S(e, `optout`, (e) => (e.def.options.some((e) => e._zod.optout === `optional`) ? `optional` : void 0)),
    S(e, `values`, (e) => {
      if (e.def.options.every((e) => e._zod.values))
        return new Set(e.def.options.flatMap((e) => Array.from(e._zod.values)))
    }),
    S(e, `pattern`, (e) => {
      if (e.def.options.every((e) => e._zod.pattern)) {
        let t = e.def.options.map((e) => e._zod.pattern)
        return RegExp(`^(${t.map((e) => l(e.source)).join(`|`)})$`)
      }
    }))
  let n = t.options.length === 1 ? t.options[0]._zod.run : null
  e._zod.parse = (r, i) => {
    if (n) return n(r, i)
    let a = !1,
      o = []
    for (let e of t.options) {
      let t = e._zod.run({ value: r.value, issues: [] }, i)
      if (t instanceof Promise) (o.push(t), (a = !0))
      else {
        if (t.issues.length === 0) return t
        o.push(t)
      }
    }
    return a ? Promise.all(o).then((t) => Dr(t, r, e, i)) : Dr(o, r, e, i)
  }
})
function kr(e) {
  let t = new Map()
  for (let n of e.options) {
    let r = n._zod.propValues?.[e.discriminator]
    if (!r || r.size === 0) throw Error(`Invalid discriminated union option at index "${e.options.indexOf(n)}"`)
    for (let e of r)
      if (t.has(e)) {
        if (e !== void 0) throw Error(`Duplicate discriminator value "${String(e)}"`)
        t.set(e, null)
      } else t.set(e, n)
  }
  return t
}
const Ar = C(`$ZodDiscriminatedUnion`, (e, t) => {
    ;((t.inclusive = !1), Or.init(e, t))
    let n = e._zod.parse
    ;(S(e, `propValues`, (e) => {
      let t = {},
        n = 0
      for (let r of e.def.options) {
        let i = r._zod.propValues
        if (!i || Object.keys(i).length === 0)
          throw Error(`Invalid discriminated union option at index "${e.def.options.indexOf(r)}"`)
        i[e.def.discriminator]?.has(void 0) && n++
        for (let [e, n] of Object.entries(i)) {
          Object.prototype.hasOwnProperty.call(t, e) || d(t, e, new Set())
          for (let r of n) t[e].add(r)
        }
      }
      return (!e.def.unionFallback && n > 1 && t[e.def.discriminator]?.delete(void 0), t)
    }),
      t.options.forEach((e, n) => {
        let r = f(e._zod.def)
        if (r && !Object.prototype.hasOwnProperty.call(r, t.discriminator))
          throw Error(`Invalid discriminated union option at index "${n}"`)
      }))
    let r = s(() => kr(t))
    e._zod.parse = (i, a) => {
      let o = i.value
      if (!oe(o)) return (i.issues.push({ code: `invalid_type`, expected: `object`, input: o, inst: e }), i)
      let s = o?.[t.discriminator],
        c = r.value.get(s)
      return c && (s !== void 0 || a.direction !== `backward`)
        ? c._zod.run(i, a)
        : t.unionFallback || a.direction === `backward`
          ? n(i, a)
          : (i.issues.push({
              code: `invalid_union`,
              errors: [],
              note: `No matching discriminator`,
              discriminator: t.discriminator,
              options: Array.from(r.value.keys()).filter((e) => r.value.get(e) !== null),
              input: o,
              path: [t.discriminator],
              inst: e
            }),
            i)
    }
  }),
  jr = C(`$ZodIntersection`, (e, t) => {
    ;(O.init(e, t),
      (e._zod.parse = (e, n) => {
        let r = e.value,
          i = t.left._zod.run({ value: r, issues: [] }, n),
          a = t.right._zod.run({ value: r, issues: [] }, n)
        return i instanceof Promise || a instanceof Promise
          ? Promise.all([i, a]).then(([t, n]) => Nr(e, t, n))
          : Nr(e, i, a)
      }))
  })
function Mr(e, t) {
  if (e === t || (e instanceof Date && t instanceof Date && +e == +t)) return { valid: !0, data: e }
  if (ce(e) && ce(t)) {
    let n = Object.keys(t),
      r = Object.keys(e).filter((e) => n.indexOf(e) !== -1),
      i = { ...e, ...t }
    Object.prototype.hasOwnProperty.call(i, `__proto__`) && delete i.__proto__
    for (let n of r) {
      if (n === `__proto__`) continue
      let r = Mr(e[n], t[n])
      if (!r.valid) return { valid: !1, mergeErrorPath: [n, ...r.mergeErrorPath] }
      i[n] = r.data
    }
    return { valid: !0, data: i }
  }
  if (Array.isArray(e) && Array.isArray(t)) {
    if (e.length !== t.length) return { valid: !1, mergeErrorPath: [] }
    let n = []
    for (let r = 0; r < e.length; r++) {
      let i = e[r],
        a = t[r],
        o = Mr(i, a)
      if (!o.valid) return { valid: !1, mergeErrorPath: [r, ...o.mergeErrorPath] }
      n.push(o.data)
    }
    return { valid: !0, data: n }
  }
  return { valid: !1, mergeErrorPath: [] }
}
function Nr(e, t, n) {
  let r = new Map(),
    i,
    a = new Map(),
    o = (e, t) => {
      let n
      if (e.code === `unrecognized_keys` && !e.path?.length) ((i ??= e), (n = e.keys))
      else if (e.code === `invalid_key` && e.origin === `record` && e.path?.length === 1) {
        let t = String(e.path[0])
        ;(a.has(t) || a.set(t, e), (n = [t]))
      } else return !1
      for (let e of n) (r.has(e) || r.set(e, {}), (r.get(e)[t] = !0))
      return !0
    }
  for (let n of t.issues) o(n, `l`) || e.issues.push(n)
  for (let t of n.issues) o(t, `r`) || e.issues.push(t)
  let s = [...r].filter(([, e]) => e.l && e.r).map(([e]) => e)
  if (s.length) {
    let t = i ? s.filter((e) => i.keys.includes(e)) : []
    t.length && e.issues.push({ ...i, keys: t })
    for (let n of s) !t.includes(n) && a.has(n) && e.issues.push(a.get(n))
  }
  let c = Mr(t.value, n.value)
  if (!c.valid) {
    if (y(e)) return e
    throw Error(`Unmergable intersection. Error path: ${JSON.stringify(c.mergeErrorPath)}`)
  }
  return ((e.value = c.data), e)
}
const Pr = C(`$ZodRecord`, (e, t) => {
    O.init(e, t)
    let n = T.memoizer
    ;(n?.attach(e),
      (e._zod.parse = (r, i) => {
        let a = r.value
        if (!ce(a)) return (r.issues.push({ expected: `record`, code: `invalid_type`, input: a, inst: e }), r)
        let o = [],
          s = t.keyType._zod.values
        if (s && !t.partial) {
          r.value = n ? n.alloc(e, r, {}, i) : {}
          let c = new Set()
          for (let n of s)
            if (typeof n == `string` || typeof n == `number` || typeof n == `symbol`) {
              if ((c.add(typeof n == `number` ? n.toString() : n), n === `__proto__`)) continue
              let s = t.keyType._zod.run({ value: n, issues: [] }, i)
              if (s instanceof Promise) throw Error(`Async schemas not supported in object keys currently`)
              if (s.issues.length) {
                r.issues.push({
                  code: `invalid_key`,
                  origin: `record`,
                  issues: s.issues.map((e) => b(e, i, E())),
                  input: n,
                  path: [n],
                  inst: e
                })
                continue
              }
              let l = s.value
              if (l === `__proto__`) continue
              let u = t.valueType._zod.run({ value: a[n], issues: [] }, i)
              u instanceof Promise
                ? o.push(
                    u.then((e) => {
                      ;(e.issues.length && r.issues.push(...Ee(n, e.issues)), (r.value[l] = e.value))
                    })
                  )
                : (u.issues.length && r.issues.push(...Ee(n, u.issues)), (r.value[l] = u.value))
            }
          let l
          for (let e in a)
            if (!c.has(e)) {
              if (t.mode === `loose`) {
                if (e === `__proto__`) continue
                r.value[e] = a[e]
              } else ((l ??= []), l.push(e))
            }
          l && l.length > 0 && r.issues.push({ code: `unrecognized_keys`, input: a, inst: e, keys: l, continue: !0 })
        } else {
          r.value = n ? n.alloc(e, r, {}, i) : {}
          let c
          for (let n of Reflect.ownKeys(a)) {
            if (n === `__proto__` || !Object.prototype.propertyIsEnumerable.call(a, n)) continue
            let l = t.keyType._zod.run({ value: n, issues: [] }, i)
            if (l instanceof Promise) throw Error(`Async schemas not supported in object keys currently`)
            if (typeof n == `string` && en.test(n) && l.issues.length) {
              let e = t.keyType._zod.run({ value: Number(n), issues: [] }, i)
              if (e instanceof Promise) throw Error(`Async schemas not supported in object keys currently`)
              e.issues.length === 0 && (l = e)
            }
            if (l.issues.length) {
              t.mode === `loose`
                ? (r.value[n] = a[n])
                : s
                  ? ((c ??= []), c.push(n))
                  : r.issues.push({
                      code: `invalid_key`,
                      origin: `record`,
                      issues: l.issues.map((e) => b(e, i, E())),
                      input: n,
                      path: [n],
                      inst: e
                    })
              continue
            }
            let u = l.value
            if (u === `__proto__`) continue
            let d = t.valueType._zod.run({ value: a[n], issues: [] }, i)
            d instanceof Promise
              ? o.push(
                  d.then((e) => {
                    ;(e.issues.length && r.issues.push(...Ee(n, e.issues)), (r.value[u] = e.value))
                  })
                )
              : (d.issues.length && r.issues.push(...Ee(n, d.issues)), (r.value[u] = d.value))
          }
          c && c.length > 0 && r.issues.push({ code: `unrecognized_keys`, input: a, inst: e, keys: c, continue: !0 })
        }
        return o.length ? Promise.all(o).then(() => r) : r
      }))
  }),
  Fr = C(`$ZodEnum`, (e, t) => {
    O.init(e, t)
    let n = r(t.entries),
      i = new Set(n)
    ;((e._zod.values = i),
      S(e, `pattern`, (e) => {
        let t = r(e.def.entries).filter((e) => ue.has(typeof e))
        return RegExp(t.length ? `^(${t.map((e) => g(e.toString())).join(`|`)})$` : `^[^\\s\\S]$`)
      }),
      (e._zod.parse = (t, r) => {
        let a = t.value
        return (i.has(a) || t.issues.push({ code: `invalid_value`, values: n, input: a, inst: e }), t)
      }))
  }),
  Ir = C(`$ZodLiteral`, (e, t) => {
    O.init(e, t)
    let n = new Set(t.values)
    ;((e._zod.values = n),
      S(e, `pattern`, (e) => {
        let t = e.def.values
        return RegExp(
          t.length
            ? `^(${t.map((e) => (typeof e == `string` ? g(e) : e ? g(e.toString()) : String(e))).join(`|`)})$`
            : `^[^\\s\\S]$`
        )
      }),
      (e._zod.parse = (r, i) => {
        let a = r.value
        return (n.has(a) || r.issues.push({ code: `invalid_value`, values: t.values, input: a, inst: e }), r)
      }))
  }),
  Lr = C(`$ZodTransform`, (e, t) => {
    ;(O.init(e, t),
      (e._zod.optin = `optional`),
      T.memoizer?.guard(e),
      (e._zod.parse = (n, r) => {
        if (r.direction === `backward`) throw new Ye(e.constructor.name)
        let i = t.transform(n.value, n)
        if (r.async) return (i instanceof Promise ? i : Promise.resolve(i)).then((e) => ((n.value = e), n))
        if (i instanceof Promise) throw new w()
        return ((n.value = i), n)
      }))
  })
function Rr(e, t) {
  return ((e.value = t.issues.length ? void 0 : t.value), e)
}
const zr = C(`$ZodOptional`, (e, t) => {
    ;(O.init(e, t),
      S(e, `optin`, (e) => (e.def.innerType._zod.optin === `defaulted` ? `defaulted` : `optional`)),
      (e._zod.optout = `optional`),
      S(e, `values`, (e) => {
        let t = e.def.innerType._zod.values
        return t ? new Set([...t, void 0]) : void 0
      }),
      S(e, `pattern`, (e) => {
        let t = e.def.innerType._zod.pattern
        return t ? RegExp(`^(${l(t.source)})?$`) : void 0
      }),
      (e._zod.parse = (e, n) => {
        if (e.value === void 0) {
          if (t.innerType._zod.optin !== `defaulted`) return e
          let r = t.innerType._zod.run({ value: e.value, issues: [] }, n)
          return r instanceof Promise ? r.then((t) => Rr(e, t)) : Rr(e, r)
        }
        return t.innerType._zod.run(e, n)
      }))
  }),
  Br = C(`$ZodExactOptional`, (e, t) => {
    ;(zr.init(e, t),
      S(e, `values`, (e) => e.def.innerType._zod.values),
      S(e, `pattern`, (e) => e.def.innerType._zod.pattern),
      (e._zod.parse = (e, n) => t.innerType._zod.run(e, n)))
  }),
  Vr = C(`$ZodNullable`, (e, t) => {
    ;(O.init(e, t),
      S(e, `optin`, (e) => e.def.innerType._zod.optin),
      S(e, `optout`, (e) => e.def.innerType._zod.optout),
      S(e, `pattern`, (e) => {
        let t = e.def.innerType._zod.pattern
        return t ? RegExp(`^(${l(t.source)}|null)$`) : void 0
      }),
      S(e, `values`, (e) => (e.def.innerType._zod.values ? new Set([...e.def.innerType._zod.values, null]) : void 0)),
      (e._zod.parse = (e, n) => (e.value === null ? e : t.innerType._zod.run(e, n))))
  }),
  Hr = C(`$ZodDefault`, (e, t) => {
    ;(O.init(e, t),
      (e._zod.optin = `defaulted`),
      S(e, `values`, (e) => e.def.innerType._zod.values),
      (e._zod.parse = (e, n) => {
        if (n.direction === `backward`) return t.innerType._zod.run(e, n)
        if (e.value === void 0) return ((e.value = t.defaultValue), e)
        let r = t.innerType._zod.run(e, n)
        return r instanceof Promise ? r.then((e) => Ur(e, t)) : Ur(r, t)
      }))
  })
function Ur(e, t) {
  return (e.value === void 0 && (e.value = t.defaultValue), e)
}
const Wr = C(`$ZodPrefault`, (e, t) => {
    ;(O.init(e, t),
      (e._zod.optin = `defaulted`),
      S(e, `values`, (e) => e.def.innerType._zod.values),
      (e._zod.parse = (e, n) => (
        n.direction === `backward` || (e.value === void 0 && (e.value = t.defaultValue)),
        t.innerType._zod.run(e, n)
      )))
  }),
  Gr = C(`$ZodNonOptional`, (e, t) => {
    ;(O.init(e, t),
      S(e, `values`, (e) => {
        let t = e.def.innerType._zod.values
        return t ? new Set([...t].filter((e) => e !== void 0)) : void 0
      }),
      (e._zod.parse = (n, r) => {
        let i = t.innerType._zod.run(n, r)
        return i instanceof Promise ? i.then((t) => Kr(t, e)) : Kr(i, e)
      }))
  })
function Kr(e, t) {
  return (
    !e.issues.length &&
      e.value === void 0 &&
      e.issues.push({ code: `invalid_type`, expected: `nonoptional`, input: e.value, inst: t }),
    e
  )
}
function qr(e, t, n, r) {
  return t.issues.length
    ? ((e.value = n.catchValue({
        ...t,
        value: e.value,
        error: { issues: t.issues.map((e) => b(e, r, E())) },
        input: e.value
      })),
      e)
    : ((e.value = t.value), t.memo && (e.memo = !0), e)
}
const Jr = C(`$ZodCatch`, (e, t) => {
    ;(O.init(e, t),
      S(e, `optin`, (e) => (e.def.innerType._zod.optin === `defaulted` ? `defaulted` : `optional`)),
      S(e, `optout`, (e) => e.def.innerType._zod.optout),
      S(e, `values`, (e) => e.def.innerType._zod.values),
      (e._zod.parse = (e, n) => {
        if (n.direction === `backward`) return t.innerType._zod.run(e, n)
        let r = t.innerType._zod.run({ value: e.value, issues: [] }, n)
        return r instanceof Promise ? r.then((r) => qr(e, r, t, n)) : qr(e, r, t, n)
      }))
  }),
  Yr = C(`$ZodPipe`, (e, t) => {
    ;(O.init(e, t),
      S(e, `values`, (e) => e.def.in._zod.values),
      S(e, `optin`, (e) => e.def.in._zod.optin),
      S(e, `optout`, (e) => e.def.out._zod.optout),
      S(e, `propValues`, (e) => e.def.in._zod.propValues),
      (e._zod.parse = (e, n) => {
        if (n.direction === `backward`) {
          let r = t.out._zod.run(e, n)
          return r instanceof Promise ? r.then((e) => Xr(e, t.in, n)) : Xr(r, t.in, n)
        }
        let r = t.in._zod.run(e, n)
        return r instanceof Promise ? r.then((e) => Xr(e, t.out, n)) : Xr(r, t.out, n)
      }))
  })
function Xr(e, t, n) {
  return e.issues.some((e) => e.code !== `unrecognized_keys`)
    ? ((e.aborted = !0), e)
    : t._zod.run({ value: e.value, issues: e.issues }, n)
}
const Zr = C(`$ZodPreprocess`, (e, t) => {
    Yr.init(e, t)
  }),
  Qr = C(`$ZodReadonly`, (e, t) => {
    ;(O.init(e, t),
      S(e, `propValues`, (e) => e.def.innerType._zod.propValues),
      S(e, `values`, (e) => e.def.innerType._zod.values),
      S(e, `optin`, (e) => e.def.innerType?._zod?.optin),
      S(e, `optout`, (e) => e.def.innerType?._zod?.optout),
      (e._zod.parse = (e, n) => {
        if (n.direction === `backward`) return t.innerType._zod.run(e, n)
        let r = t.innerType._zod.run(e, n)
        return r instanceof Promise ? r.then($r) : $r(r)
      }))
  })
function $r(e) {
  return (e.memo || (e.value = Object.freeze(e.value)), e)
}
function ei(e) {
  let t = e._zod.def,
    n = t.pattern,
    r = !!t.format?.includes(`int`),
    i,
    a
  for (let e of t.checks ?? []) {
    let t = e._zod.def
    ;(t.pattern && (n = t.pattern), (r ||= !!t.format?.includes(`int`)))
    let o = t.minimum ?? t.length,
      s = t.maximum ?? t.length
    ;(o !== void 0 && (i === void 0 || o > i) && (i = o), s !== void 0 && (a === void 0 || s < a) && (a = s))
  }
  if (n) return n.source
  if (i !== void 0 && a !== void 0 && i > a) return `(?!)`
  if (i !== void 0 || a !== void 0) return Qt({ minimum: i, maximum: a }).source
  let o = e._zod.pattern
  return (r && o === en ? $t : o)?.source
}
function ti(e) {
  let t = e._zod.def,
    n = e._zod.pattern?.source,
    r = t.innerType ?? e._zod.innerType
  if (r) {
    let e = r._zod.pattern?.source,
      t = ti(r)
    return n && e && t && t !== e ? n.replace(l(e), () => l(t)) : n
  }
  if (t.options) {
    let e = t.options.map(ti)
    if (e.every(Boolean)) return `^(${e.map((e) => l(e)).join(`|`)})$`
  }
  return ei(e)
}
const ni = C(`$ZodTemplateLiteral`, (e, t) => {
    O.init(e, t)
    let n = []
    for (let e of t.parts)
      if (typeof e == `object` && e) {
        let t = ti(e)
        if (!t) throw Error(`Invalid template literal part, no pattern found: ${[...e._zod.traits].shift()}`)
        n.push(l(t))
      } else if (e === null || de.has(typeof e)) n.push(g(`${e}`))
      else throw Error(`Invalid template literal part: ${e}`)
    ;((e._zod.pattern = RegExp(`^${n.join(``)}$`)),
      (e._zod.parse = (n, r) =>
        typeof n.value == `string`
          ? ((e._zod.pattern.lastIndex = 0),
            e._zod.pattern.test(n.value) ||
              n.issues.push({
                input: n.value,
                inst: e,
                code: `invalid_format`,
                format: t.format ?? `template_literal`,
                pattern: e._zod.pattern.source
              }),
            n)
          : (n.issues.push({ input: n.value, inst: e, expected: `string`, code: `invalid_type` }), n)))
  }),
  ri = C(`$ZodCustom`, (e, t) => {
    ;(D.init(e, t),
      O.init(e, t),
      (e._zod.parse = (e, t) => e),
      (e._zod.check = (n) => {
        let r = n.value,
          i = t.fn(r)
        if (i instanceof Promise) return i.then((t) => ii(t, n, r, e))
        ii(i, n, r, e)
      }))
  })
function ii(e, t, n, r) {
  if (!e) {
    let e = { code: `custom`, input: n, inst: r, path: [...(r._zod.def.path ?? [])], continue: !r._zod.def.abort }
    ;(r._zod.def.params && (e.params = r._zod.def.params), t.issues.push(Pe(e)))
  }
}
var ai = class extends Error {
  constructor() {
    ;(super(`Cannot parse a reference cycle that closes through a transform`), (this.name = `ZodCyclicError`))
  }
}
const oi = `~memo`,
  si = []
function ci(e) {
  return typeof e == `object` && !!e
}
function li(e) {
  return e.map((e) => (e.path ? { ...e, path: e.path.slice() } : { ...e }))
}
const ui = new WeakMap()
function di(e, t, n) {
  let r = ui.get(e)
  if (r !== void 0) return r ? 2 : 0
  if (t.has(e)) return 2
  t.add(e)
  let i = 0,
    a = (e) => {
      if (i !== 2 && e?._zod) {
        let r = di(e, t, n)
        r > i && (i = r)
      }
    },
    o = (e, r) => {
      let i = 0
      for (let a of Reflect.ownKeys(e)) {
        let o = Object.getOwnPropertyDescriptor(e, a)
        if (r && !o.enumerable) continue
        let s = o.get ? 1 : o.value?._zod ? di(o.value, t, n) : 0
        s > i && (i = s)
      }
      return i
    },
    s = (e) => {
      e > i && (i = e)
    },
    c = e._zod.def
  switch (c.type) {
    case `object`: {
      let e = f(c)
      ;(s(e ? o(e, !0) : 1), a(c.catchall))
      break
    }
    case `array`:
      a(c.element)
      break
    case `tuple`:
      for (let e of c.items) a(e)
      a(c.rest)
      break
    case `record`:
    case `map`:
      ;(a(c.keyType), a(c.valueType))
      break
    case `set`:
      a(c.valueType)
      break
    case `union`:
      for (let e of c.options) a(e)
      break
    case `intersection`:
      ;(a(c.left), a(c.right))
      break
    case `optional`:
    case `nullable`:
    case `default`:
    case `prefault`:
    case `catch`:
    case `readonly`:
    case `nonoptional`:
    case `promise`:
    case `success`:
      a(c.innerType)
      break
    case `pipe`:
      ;(a(c.in), a(c.out))
      break
    case `function`:
      ;(a(c.input), a(c.output))
      break
    case `lazy`: {
      let r = c._cachedInner ?? (n ? e._zod.innerType : void 0)
      s(r ? di(r, t, !1) : 1)
      break
    }
    case `template_literal`:
    case `string`:
    case `number`:
    case `int`:
    case `boolean`:
    case `bigint`:
    case `symbol`:
    case `undefined`:
    case `null`:
    case `void`:
    case `never`:
    case `any`:
    case `unknown`:
    case `date`:
    case `nan`:
    case `enum`:
    case `literal`:
    case `file`:
    case `transform`:
    case `custom`:
      break
    default:
      for (let e in c) {
        let t = Object.getOwnPropertyDescriptor(c, e)
        if (!t || t.get) continue
        let n = t.value
        if (!(!n || typeof n != `object`)) {
          if (n._zod) a(n)
          else if (Array.isArray(n)) for (let e of n) a(e)
        }
      }
  }
  return (t.delete(e), fi(e, i))
}
function fi(e, t) {
  return (t !== 1 && ui.set(e, t === 2), t)
}
function pi(e, t) {
  let n = e.buckets.get(t)
  return (n || ((n = new WeakMap()), e.buckets.set(t, n)), n)
}
let mi
const hi = [],
  gi = {
    alloc(e, t, n) {
      let r = mi
      if (!r) return n
      mi = void 0
      let i = { value: n, issues: null }
      return (r.set(t.value, i), hi.push(i), n)
    },
    guard(e) {
      var t
      ;((t = e._zod).deferred ?? (t.deferred = []),
        e._zod.deferred.push(() => {
          let t = e._zod.parse,
            n = (e, n) => {
              if (n.direction !== `backward` && vi(n, e.value)) throw new ai()
              return t(e, n)
            }
          ;((e._zod.parse = n), e._zod.run === t && (e._zod.run = n))
        }))
    },
    attach(e) {
      var t
      let n,
        r = !1,
        i,
        a
      ;((t = e._zod).deferred ?? (t.deferred = []),
        e._zod.deferred.push(() => {
          let t = e._zod.parse,
            o = (s, c) => {
              if (n === void 0) {
                let i = di(e, new Set(), !1)
                if (i === 0) return ((e._zod.parse = t), e._zod.run === o && (e._zod.run = t), t(s, c))
                i === 2 || r ? (n = !0) : (r = !0)
              }
              let l = s.value
              if (!ci(l)) return t(s, c)
              let u = c[oi]
              u || ((u = { buckets: new WeakMap(), backEdges: void 0 }), (c[oi] = u))
              let d
              i === c ? (d = a) : ((d = pi(u, e)), (i = c), (a = d))
              let f = d.get(l)
              if (f)
                return (
                  (s.value = f.value),
                  f.issues
                    ? f.issues.length && s.issues.push(...li(f.issues))
                    : ((s.memo = !0), u.backEdges ?? (u.backEdges = new WeakSet()), u.backEdges.add(f.value)),
                  s
                )
              mi = d
              let p = hi.length,
                m = t(s, c)
              mi = void 0
              let ee = hi.length > p ? hi.pop() : void 0
              return m instanceof Promise
                ? m.then((e) => (ee && (ee.issues = e.issues.length ? li(e.issues) : si), e))
                : (ee && (ee.issues = m.issues.length ? li(m.issues) : si), m)
            }
          ;((e._zod.parse = o), e._zod.run === t && (e._zod.run = o))
        }))
    }
  }
function _i() {
  return gi
}
function vi(e, t) {
  let n = e[oi]?.backEdges
  return n !== void 0 && ci(t) && n.has(t)
}
const yi = () => {
  let e = {
    string: { unit: `characters`, verb: `to have` },
    file: { unit: `bytes`, verb: `to have` },
    array: { unit: `items`, verb: `to have` },
    set: { unit: `items`, verb: `to have` },
    map: { unit: `entries`, verb: `to have` }
  }
  function t(t) {
    return e[t] ?? null
  }
  let n = {
      regex: `input`,
      email: `email address`,
      url: `URL`,
      emoji: `emoji`,
      uuid: `UUID`,
      uuidv4: `UUIDv4`,
      uuidv6: `UUIDv6`,
      nanoid: `nanoid`,
      guid: `GUID`,
      cuid: `cuid`,
      cuid2: `cuid2`,
      ulid: `ULID`,
      xid: `XID`,
      ksuid: `KSUID`,
      datetime: `ISO datetime`,
      date: `ISO date`,
      time: `ISO time`,
      duration: `ISO duration`,
      ipv4: `IPv4 address`,
      ipv6: `IPv6 address`,
      mac: `MAC address`,
      cidrv4: `IPv4 range`,
      cidrv6: `IPv6 range`,
      base64: `base64-encoded string`,
      base64url: `base64url-encoded string`,
      json_string: `JSON string`,
      e164: `E.164 number`,
      currency_code: `currency code`,
      credit_card: `credit card number`,
      iban: `IBAN`,
      jwt: `JWT`,
      template_literal: `input`
    },
    r = { nan: `NaN` }
  function a(e, t) {
    return e === `number` && typeof t == `number` && !Number.isFinite(t) ? String(t) : (r[e] ?? e)
  }
  return (e) => {
    switch (e.code) {
      case `invalid_type`:
        return `Invalid input: expected ${a(e.expected)}, received ${a(Ne(e.input), e.input)}`
      case `invalid_value`:
        return e.values.length === 1
          ? `Invalid input: expected ${fe(e.values[0])}`
          : `Invalid option: expected one of ${i(e.values, `|`)}`
      case `too_big`: {
        let n = e.exact ? `exactly ` : e.inclusive ? `<=` : `<`,
          r = t(e.origin)
        return r
          ? `Too big: expected ${e.origin ?? `value`} to have ${n}${e.maximum.toString()} ${r.unit ?? `elements`}`
          : `Too big: expected ${e.origin ?? `value`} to be ${n}${e.maximum.toString()}`
      }
      case `too_small`: {
        let n = e.exact ? `exactly ` : e.inclusive ? `>=` : `>`,
          r = t(e.origin)
        return r
          ? `Too small: expected ${e.origin} to have ${n}${e.minimum.toString()} ${r.unit}`
          : `Too small: expected ${e.origin} to be ${n}${e.minimum.toString()}`
      }
      case `invalid_format`: {
        let t = e
        return t.format === `starts_with`
          ? `Invalid string: must start with "${t.prefix}"`
          : t.format === `ends_with`
            ? `Invalid string: must end with "${t.suffix}"`
            : t.format === `includes`
              ? `Invalid string: must include "${t.includes}"`
              : t.format === `regex`
                ? `Invalid string: must match pattern ${t.pattern}`
                : `Invalid ${n[t.format] ?? e.format}`
      }
      case `not_multiple_of`:
        return `Invalid number: must be a multiple of ${e.divisor}`
      case `unrecognized_keys`:
        return `Unrecognized key${e.keys.length > 1 ? `s` : ``}: ${i(e.keys, `, `)}`
      case `invalid_key`:
        return `Invalid key in ${e.origin}`
      case `invalid_union`:
        return e.options && Array.isArray(e.options) && e.options.length > 0
          ? `Invalid discriminator value. Expected ${e.options.map((e) => `'${e}'`).join(` | `)}`
          : e.inclusive === !1
            ? `Invalid input: more than one option matched`
            : `Invalid input`
      case `invalid_element`:
        return `Invalid value in ${e.origin}`
      default:
        return `Invalid input`
    }
  }
}
function bi() {
  return { localeError: yi() }
}
var xi,
  Si = class {
    constructor() {
      ;((this._map = new WeakMap()), (this._idmap = new Map()))
    }
    add(e, ...t) {
      let n = t[0]
      return (this._map.set(e, n), n && typeof n == `object` && `id` in n && this._idmap.set(n.id, e), this)
    }
    clear() {
      return ((this._map = new WeakMap()), (this._idmap = new Map()), this)
    }
    remove(e) {
      let t = this._map.get(e)
      return (t && typeof t == `object` && `id` in t && this._idmap.delete(t.id), this._map.delete(e), this)
    }
    get(e) {
      let t = e._zod.parent
      if (t) {
        let n = { ...(this.get(t) ?? {}) }
        delete n.id
        let r = { ...n, ...this._map.get(e) }
        return Object.keys(r).length ? r : void 0
      }
      return this._map.get(e)
    }
    has(e) {
      return this._map.has(e)
    }
  }
function Ci() {
  return new Si()
}
;(xi = globalThis).__zod_globalRegistry ?? (xi.__zod_globalRegistry = Ci())
const wi = globalThis.__zod_globalRegistry
function Ti(e) {
  return ((e.checks &&= [...e.checks]), e)
}
function Ei(e, t) {
  return new e(Ti({ type: `string`, ...v(t) }))
}
function Di(e, t) {
  return new e({ type: `string`, format: `email`, check: `string_format`, abort: !1, ...v(t) })
}
function Oi(e, t) {
  return new e({ type: `string`, format: `guid`, check: `string_format`, abort: !1, ...v(t) })
}
function ki(e, t) {
  return new e({ type: `string`, format: `uuid`, check: `string_format`, abort: !1, ...v(t) })
}
function Ai(e, t) {
  return new e({ type: `string`, format: `uuid`, check: `string_format`, abort: !1, version: `v4`, ...v(t) })
}
function ji(e, t) {
  return new e({ type: `string`, format: `uuid`, check: `string_format`, abort: !1, version: `v6`, ...v(t) })
}
function Mi(e, t) {
  return new e({ type: `string`, format: `uuid`, check: `string_format`, abort: !1, version: `v7`, ...v(t) })
}
function Ni(e, t) {
  return new e({ type: `string`, format: `url`, check: `string_format`, abort: !1, ...v(t) })
}
function Pi(e, t) {
  return new e({ type: `string`, format: `emoji`, check: `string_format`, abort: !1, ...v(t) })
}
function Fi(e, t) {
  return new e({ type: `string`, format: `nanoid`, check: `string_format`, abort: !1, ...v(t) })
}
function Ii(e, t) {
  return new e({ type: `string`, format: `cuid`, check: `string_format`, abort: !1, ...v(t) })
}
function Li(e, t) {
  return new e({ type: `string`, format: `cuid2`, check: `string_format`, abort: !1, ...v(t) })
}
function Ri(e, t) {
  return new e({ type: `string`, format: `ulid`, check: `string_format`, abort: !1, ...v(t) })
}
function zi(e, t) {
  return new e({ type: `string`, format: `xid`, check: `string_format`, abort: !1, ...v(t) })
}
function Bi(e, t) {
  return new e({ type: `string`, format: `ksuid`, check: `string_format`, abort: !1, ...v(t) })
}
function Vi(e, t) {
  return new e({ type: `string`, format: `ipv4`, check: `string_format`, abort: !1, ...v(t) })
}
function Hi(e, t) {
  return new e({ type: `string`, format: `ipv6`, check: `string_format`, abort: !1, ...v(t) })
}
function Ui(e, t) {
  return new e({ type: `string`, format: `cidrv4`, check: `string_format`, abort: !1, ...v(t) })
}
function Wi(e, t) {
  return new e({ type: `string`, format: `cidrv6`, check: `string_format`, abort: !1, ...v(t) })
}
function Gi(e, t) {
  return new e({ type: `string`, format: `base64`, check: `string_format`, abort: !1, ...v(t) })
}
function Ki(e, t) {
  return new e({ type: `string`, format: `base64url`, check: `string_format`, abort: !1, ...v(t) })
}
function qi(e, t) {
  return new e({ type: `string`, format: `e164`, check: `string_format`, abort: !1, ...v(t) })
}
function Ji(e, t) {
  return new e({ type: `string`, format: `jwt`, check: `string_format`, abort: !1, ...v(t) })
}
function Yi(e, t) {
  return new e({
    type: `string`,
    format: `datetime`,
    check: `string_format`,
    offset: !1,
    local: !1,
    precision: null,
    ...v(t)
  })
}
function Xi(e, t) {
  return new e({ type: `string`, format: `date`, check: `string_format`, ...v(t) })
}
function Zi(e, t) {
  return new e({ type: `string`, format: `time`, check: `string_format`, precision: null, ...v(t) })
}
function Qi(e, t) {
  return new e({ type: `string`, format: `duration`, check: `string_format`, ...v(t) })
}
function $i(e, t) {
  return new e(Ti({ type: `number`, checks: [], ...v(t) }))
}
function ea(e, t) {
  return new e({ type: `number`, check: `number_format`, abort: !1, format: `safeint`, ...v(t) })
}
function ta(e, t) {
  return new e({ type: `boolean`, ...v(t) })
}
function na(e) {
  return new e({ type: `unknown` })
}
function ra(e, t) {
  return new e({ type: `never`, ...v(t) })
}
function ia(e, t) {
  return new sn({ check: `less_than`, ...v(t), value: e, inclusive: !1 })
}
function aa(e, t) {
  return new sn({ check: `less_than`, ...v(t), value: e, inclusive: !0 })
}
function oa(e, t) {
  return new cn({ check: `greater_than`, ...v(t), value: e, inclusive: !1 })
}
function sa(e, t) {
  return new cn({ check: `greater_than`, ...v(t), value: e, inclusive: !0 })
}
function ca(e, t) {
  return new ln({ check: `multiple_of`, ...v(t), value: e })
}
function la(e, t) {
  return new dn({ check: `max_length`, ...v(t), maximum: e })
}
function ua(e, t) {
  return new fn({ check: `min_length`, ...v(t), minimum: e })
}
function da(e, t) {
  return new pn({ check: `length_equals`, ...v(t), length: e })
}
function fa(e, t) {
  return new hn({ check: `string_format`, format: `regex`, ...v(t), pattern: e })
}
function pa(e) {
  return new gn({ check: `string_format`, format: `lowercase`, ...v(e) })
}
function ma(e) {
  return new _n({ check: `string_format`, format: `uppercase`, ...v(e) })
}
function ha(e, t) {
  return new vn({ check: `string_format`, format: `includes`, ...v(t), includes: e })
}
function ga(e, t) {
  return new yn({ check: `string_format`, format: `starts_with`, ...v(t), prefix: e })
}
function _a(e, t) {
  return new bn({ check: `string_format`, format: `ends_with`, ...v(t), suffix: e })
}
function va(e) {
  return new xn({ check: `overwrite`, tx: e })
}
function ya(e) {
  return va((t) => t.normalize(e))
}
function ba() {
  return va((e) => e.trim())
}
function xa() {
  return va((e) => e.toLowerCase())
}
function Sa() {
  return va((e) => e.toUpperCase())
}
function Ca() {
  return va((e) => ie(e))
}
function wa(e, t, n) {
  return new e({ type: `array`, element: t, ...v(n) })
}
function Ta(e, t, n) {
  return new e({ type: `custom`, check: `custom`, fn: t, ...v(n) })
}
function Ea(e, t) {
  let n = Da(
    (t) => (
      (t.addIssue = (e) => {
        if (typeof e == `string`) t.issues.push(Pe(e, t.value, n._zod.def))
        else {
          let r = e
          ;(r.fatal && (r.continue = !1),
            (r.code ??= `custom`),
            `input` in r || (r.input = t.value),
            (r.inst ??= n),
            (r.continue ??= !n._zod.def.abort),
            t.issues.push(Pe(r)))
        }
      }),
      e(t.value, t)
    ),
    t
  )
  return n
}
function Da(e, t) {
  let n = new D({ check: `custom`, ...v(t) })
  return ((n._zod.check = e), n)
}
function Oa(e, ...t) {
  for (let n of t) for (let t of Reflect.ownKeys(n)) Object.prototype.propertyIsEnumerable.call(n, t) && d(e, t, n[t])
  return e
}
function ka(e) {
  let t = e?.target ?? `draft-2020-12`
  return (
    t === `draft-4` && (t = `draft-04`),
    t === `draft-7` && (t = `draft-07`),
    {
      processors: e.processors ?? {},
      metadataRegistry: e?.metadata ?? wi,
      target: t,
      unrepresentable: e?.unrepresentable ?? `throw`,
      override: e?.override ?? (() => {}),
      io: e?.io ?? `output`,
      counter: 0,
      seen: new Map(),
      sharedDefsExtractedFor: void 0,
      sharedEmitDoneFor: void 0,
      cycles: e?.cycles ?? `ref`,
      reused: e?.reused ?? `inline`,
      intersections: [],
      deferred: [],
      external: e?.external ?? void 0
    }
  )
}
function A(e, t, n, r, i) {
  let a =
    typeof t.unrepresentable == `function`
      ? t.unrepresentable({ zodSchema: e, path: r.path, message: i })
      : t.unrepresentable
  if (a === `any`) return !1
  if (a === void 0 || a === `throw`) throw Error(i)
  return (Object.assign(n, a), !0)
}
function j(e, t, n = { path: [], schemaPath: [] }) {
  var r
  let i = e._zod.def,
    a = t.seen.get(e)
  if (a) return (a.count++, n.schemaPath.includes(e) && (a.cycle = n.path), a.schema)
  let o = { schema: {}, count: 1, cycle: void 0, path: n.path }
  ;(t.seen.set(e, o), (t.sharedDefsExtractedFor = void 0), (t.sharedEmitDoneFor = void 0))
  let s = e._zod.toJSONSchema?.()
  if (s) o.schema = s
  else {
    let r = { ...n, schemaPath: [...n.schemaPath, e], path: n.path }
    if (e._zod.processJSONSchema) e._zod.processJSONSchema(t, o.schema, r)
    else {
      let n = o.schema,
        a = t.processors[i.type]
      if (!a) throw Error(`[toJSONSchema]: Non-representable type encountered: ${i.type}`)
      a(e, t, n, r)
    }
    let a = e._zod.parent
    a && ((o.ref ||= a), j(a, t, r), (t.seen.get(a).isParent = !0))
  }
  let c = t.metadataRegistry.get(e)
  return (
    c && Oa(o.schema, c),
    t.io === `input` && M(e) && (delete o.schema.examples, delete o.schema.default),
    t.io === `input` && `_prefault` in o.schema && ((r = o.schema).default ?? (r.default = o.schema._prefault)),
    delete o.schema._prefault,
    t.seen.get(e).schema
  )
}
function Aa(e) {
  return e.replace(/~/g, `~0`).replace(/\//g, `~1`)
}
function ja(e, t) {
  let n = e.seen.get(t)
  if (!n) throw Error(`Unprocessed schema. This is a bug in Zod.`)
  if (e.external && e.sharedDefsExtractedFor === e.external) return
  let r = new Map()
  for (let t of e.seen.entries()) {
    let n = e.metadataRegistry.get(t[0])?.id
    if (n) {
      let e = r.get(n)
      if (e && e !== t[0])
        throw Error(
          `Duplicate schema id "${n}" detected during JSON Schema conversion. Two different schemas cannot share the same id when converted together.`
        )
      r.set(n, t[0])
    }
  }
  let i = (t) => {
      let r = e.target === `draft-2020-12` ? `$defs` : `definitions`
      if (e.external) {
        let n = e.external.registry.get(t[0])?.id,
          i = e.external.uri ?? ((e) => e)
        if (n) return { ref: i(n) }
        let a = t[1].defId ?? t[1].schema.id ?? `schema${e.counter++}`
        return ((t[1].defId = a), { defId: a, ref: `${i(`__shared`)}#/${r}/${Aa(a)}` })
      }
      let i = `#/${r}/`
      if (t[1] === n && !t[1].schema.id) return { ref: `#` }
      let a = t[1].schema.id ?? `__schema${e.counter++}`
      return { defId: a, ref: i + Aa(a) }
    },
    a = (e) => {
      if (e[1].schema.$ref) return
      let t = e[1],
        { ref: n, defId: r } = i(e)
      ;((t.def = { ...t.schema }), r && (t.defId = r))
      let a = t.schema
      for (let e in a) delete a[e]
      a.$ref = n
    }
  if (e.cycles === `throw`)
    for (let t of e.seen.entries()) {
      let e = t[1]
      if (e.cycle)
        throw Error(`Cycle detected: #/${e.cycle?.join(`/`)}/<root>

Set the \`cycles\` parameter to \`"ref"\` to resolve cyclical schemas with defs.`)
    }
  for (let n of e.seen.entries()) {
    let r = n[1]
    if (t === n[0]) {
      a(n)
      continue
    }
    if (e.external) {
      let r = e.external.registry.get(n[0])?.id
      if (t !== n[0] && r) {
        a(n)
        continue
      }
    }
    if (e.metadataRegistry.get(n[0])?.id) {
      a(n)
      continue
    }
    if (r.cycle) {
      a(n)
      continue
    }
    r.count > 1 && e.reused === `ref` && a(n)
  }
  e.external && (e.sharedDefsExtractedFor = e.external)
}
function Ma(e) {
  let t = e.anyOf
  if (!Array.isArray(t) || t.length === 0 || e.type !== void 0) return
  let n = []
  for (let e of t) {
    if (!e || typeof e != `object`) return
    Ma(e)
    let t = Object.keys(e)
    if (t.length !== 1 || t[0] !== `type`) return
    let r = e.type
    for (let e of Array.isArray(r) ? r : [r]) {
      if (typeof e != `string`) return
      n.includes(e) || n.push(e)
    }
  }
  ;(delete e.anyOf, (e.type = n.length === 1 ? n[0] : n))
}
const Na = new Set([`type`, `properties`, `required`, `additionalProperties`]),
  Pa = [`oneOf`, `anyOf`]
function Fa(e) {
  let t = e.additionalProperties
  return t === void 0 || t === !1 || typeof t != `object` || !t ? null : Object.keys(t).length ? t : null
}
function Ia(e) {
  let t = []
  for (let n of e) {
    if (typeof n != `object` || n.type !== `object`) return null
    for (let e in n) if (!Na.has(e)) return null
    t.push(n)
  }
  let n = {},
    r = new Set()
  for (let e of t) {
    for (let r in e.properties) {
      if (Object.prototype.hasOwnProperty.call(n, r)) continue
      let e = []
      for (let n of t) {
        let t = n.properties?.[r] ?? Fa(n)
        t != null && (e.some((e) => JSON.stringify(e) === JSON.stringify(t)) || e.push(t))
      }
      d(n, r, e.length === 1 ? e[0] : (Ia(e) ?? { allOf: e }))
    }
    for (let t of e.required ?? []) r.add(t)
  }
  let i = { type: `object`, properties: n }
  if ((r.size && (i.required = [...r]), t.every((e) => e.additionalProperties === !1))) i.additionalProperties = !1
  else {
    let e = []
    for (let n of t) {
      let t = Fa(n)
      t && !e.some((e) => JSON.stringify(e) === JSON.stringify(t)) && e.push(t)
    }
    e.length === 1 ? (i.additionalProperties = e[0]) : e.length > 1 && (i.additionalProperties = { allOf: e })
  }
  return i
}
function La(e) {
  let t = e.allOf
  if (!Array.isArray(t) || t.length < 2) return
  for (let t of Na) if (t in e) return
  let n = t.filter((e) => Pa.some((t) => Array.isArray(e[t]))),
    r = null
  if (!n.length) r = Ia(t)
  else {
    let e = n[0],
      i = Pa.find((t) => Array.isArray(e[t]))
    if (Object.keys(e).length !== 1) return
    let a = t.filter((t) => t !== e),
      o = e[i].map((e) => Ia([...a, e]))
    if (o.some((e) => !e)) return
    r = { [i]: o }
  }
  r && (delete e.allOf, Oa(e, r))
}
function Ra(e, t) {
  let n = e.seen.get(t)
  if (!n) throw Error(`Unprocessed schema. This is a bug in Zod.`)
  let r = (t) => {
    let n = e.seen.get(t)
    if (n.ref === null) return
    let i = n.def ?? n.schema,
      a = { ...i },
      o = n.ref
    if (((n.ref = null), o)) {
      r(o)
      let n = e.seen.get(o),
        s = n.schema
      if (
        (s.$ref && (e.target === `draft-07` || e.target === `draft-04` || e.target === `openapi-3.0`)
          ? ((i.allOf = i.allOf ?? []), i.allOf.push(s))
          : Oa(i, s),
        Oa(i, a),
        t._zod.parent === o)
      )
        for (let e in i) e !== `$ref` && e !== `allOf` && (e in a || delete i[e])
      if (s.$ref && n.def)
        for (let e in i)
          e !== `$ref` &&
            e !== `allOf` &&
            e in n.def &&
            JSON.stringify(i[e]) === JSON.stringify(n.def[e]) &&
            delete i[e]
    }
    let s = t._zod.parent
    if (s && s !== o) {
      r(s)
      let t = e.seen.get(s)
      if (t?.schema.$ref && ((i.$ref = t.schema.$ref), t.def))
        for (let e in i)
          e !== `$ref` &&
            e !== `allOf` &&
            e in t.def &&
            JSON.stringify(i[e]) === JSON.stringify(t.def[e]) &&
            delete i[e]
    }
    e.override({ zodSchema: t, jsonSchema: i, path: n.path ?? [] })
  }
  if (!e.external || e.sharedEmitDoneFor !== e.external) {
    for (let t of [...e.seen.entries()].reverse()) r(t[0])
    if (e.target !== `openapi-3.0`) for (let t of e.seen.entries()) Ma(t[1].def ?? t[1].schema)
    for (let t of e.deferred) t()
    if (e.intersections.length) {
      let t = new Map()
      for (let n of e.seen.values())
        for (let e of [n.schema, n.def]) {
          let n = e?.allOf
          if (!Array.isArray(n)) continue
          let r = t.get(n)
          r ? r.push(e) : t.set(n, [e])
        }
      for (let n of e.intersections) for (let e of t.get(n) ?? []) La(e)
    }
  }
  let i = {}
  if (
    (e.target === `draft-2020-12`
      ? (i.$schema = `https://json-schema.org/draft/2020-12/schema`)
      : e.target === `draft-07`
        ? (i.$schema = `http://json-schema.org/draft-07/schema#`)
        : e.target === `draft-04`
          ? (i.$schema = `http://json-schema.org/draft-04/schema#`)
          : e.target,
    e.external?.uri)
  ) {
    let n = e.external.registry.get(t)?.id
    if (!n) throw Error('Schema is missing an `id` property')
    i.$id = e.external.uri(n)
  }
  Oa(i, n.defId ? n.schema : (n.def ?? n.schema))
  let a = e.metadataRegistry.get(t)?.id
  a !== void 0 && i.id === a && delete i.id
  let o = e.external?.defs ?? {}
  if (!e.external || e.sharedEmitDoneFor !== e.external)
    for (let t of e.seen.entries()) {
      let e = t[1]
      e.def && e.defId && (e.def.id === e.defId && delete e.def.id, d(o, e.defId, e.def))
    }
  ;(e.external && (e.sharedEmitDoneFor = e.external),
    e.external || (Object.keys(o).length > 0 && (e.target === `draft-2020-12` ? (i.$defs = o) : (i.definitions = o))))
  try {
    let n = JSON.parse(JSON.stringify(i))
    return (
      Object.defineProperty(n, '~standard', {
        value: {
          ...t[`~standard`],
          jsonSchema: { input: Ba(t, `input`, e.processors), output: Ba(t, `output`, e.processors) }
        },
        enumerable: !1,
        writable: !1
      }),
      n
    )
  } catch {
    throw Error(`Error converting schema to JSON.`)
  }
}
function M(e, t) {
  let n = t ?? { seen: new Set() }
  if (n.seen.has(e)) return !1
  n.seen.add(e)
  let r = e._zod.def
  if (r.type === `transform`) return !0
  if (r.type === `array`) return M(r.element, n)
  if (r.type === `set`) return M(r.valueType, n)
  if (r.type === `lazy`) return M(r.getter(), n)
  if (
    r.type === `promise` ||
    r.type === `optional` ||
    r.type === `nonoptional` ||
    r.type === `nullable` ||
    r.type === `readonly` ||
    r.type === 'default' ||
    r.type === `prefault` ||
    r.type === `catch`
  )
    return M(r.innerType, n)
  if (r.type === `intersection`) return M(r.left, n) || M(r.right, n)
  if (r.type === `record` || r.type === `map`) return M(r.keyType, n) || M(r.valueType, n)
  if (r.type === `pipe`) return e._zod.traits.has(`$ZodCodec`) ? !0 : M(r.in, n) || M(r.out, n)
  if (r.type === `object`) {
    for (let e in r.shape) if (M(r.shape[e], n)) return !0
    return !1
  }
  if (r.type === `union`) {
    for (let e of r.options) if (M(e, n)) return !0
    return !1
  }
  if (r.type === `tuple`) {
    for (let e of r.items) if (M(e, n)) return !0
    return !!(r.rest && M(r.rest, n))
  }
  return !1
}
const za =
    (e, t = {}) =>
    (n) => {
      let r = ka({ ...n, processors: t })
      return (j(e, r), ja(r, e), Ra(r, e))
    },
  Ba =
    (e, t, n = {}) =>
    (r) => {
      let { libraryOptions: i, target: a } = r ?? {},
        o = ka({ ...(i ?? {}), target: a, io: t, processors: n })
      return (j(e, o), ja(o, e), Ra(o, e))
    },
  Va = (e, t, n) => {
    ;(e[t] === void 0 || n > e[t]) && (e[t] = n)
  },
  Ha = (e, t, n) => {
    ;(e[t] === void 0 || n < e[t]) && (e[t] = n)
  },
  Ua = (e, t) => {
    ;(Va(e, `minimum`, t), Ha(e, `maximum`, t))
  },
  Wa = (e, t) => {
    ;((e.multipleOf ??= []), e.multipleOf.includes(t) || e.multipleOf.push(t))
  },
  Ga = (e, t) => {
    ;((e.patterns ??= new Set()), e.patterns.add(t))
  },
  Ka = (e, t) => {
    e.mime = e.mime ? e.mime.filter((e) => t.includes(e)) : [...t]
  },
  qa = (e, t) => {
    ;((e.format = t), t.includes(`int`) && (e.isInt = !0))
  },
  Ja = (e, t) => Va(e, `minimum`, t.minimum),
  Ya = (e, t) => Ha(e, `maximum`, t.maximum),
  Xa = (e) => (t, n) => {
    qa(t, n.format)
    let [r, i] = e[n.format]
    ;(Va(t, `minimum`, r), Ha(t, `maximum`, i))
  },
  Za = {
    greater_than: (e, t) => Va(e, t.inclusive ? `minimum` : `exclusiveMinimum`, t.value),
    less_than: (e, t) => Ha(e, t.inclusive ? `maximum` : `exclusiveMaximum`, t.value),
    multiple_of: (e, t) => Wa(e, t.value),
    number_format: Xa(me),
    bigint_format: Xa(he),
    min_length: Ja,
    max_length: Ya,
    length_equals: (e, t) => Ua(e, t.length),
    min_size: Ja,
    max_size: Ya,
    size_equals: (e, t) => Ua(e, t.size),
    string_format: (e, t) => {
      ;(qa(e, t.format),
        t.pattern && Ga(e, t.pattern),
        (t.format === `base64` || t.format === `base64url`) && (e.contentEncoding = t.format),
        (t.local || t.precision === -1) && (e.laxFormat = !0))
    },
    mime_type: (e, t) => Ka(e, t.mime)
  }
function N(e) {
  let t = {},
    n = e._zod.def,
    r = e._zod.traits.has(`$ZodCheck`) ? [e, ...(n.checks ?? [])] : (n.checks ?? [])
  for (let e of r) Za[e._zod.def.check]?.(t, e._zod.def)
  let i = e._zod.bag
  ;(i.minimum !== void 0 && Va(t, `minimum`, i.minimum),
    i.exclusiveMinimum !== void 0 && Va(t, `exclusiveMinimum`, i.exclusiveMinimum),
    i.maximum !== void 0 && Ha(t, `maximum`, i.maximum),
    i.exclusiveMaximum !== void 0 && Ha(t, `exclusiveMaximum`, i.exclusiveMaximum),
    i.multipleOf !== void 0 && Wa(t, i.multipleOf),
    i.format !== void 0 && ((t.format ??= i.format), i.format.includes(`int`) && (t.isInt = !0)),
    i.mime && Ka(t, i.mime))
  for (let e of i.patterns ?? []) Ga(t, e)
  return t
}
const Qa = { guid: `uuid`, url: `uri`, datetime: `date-time`, json_string: `json-string`, regex: `` },
  $a = new Map([
    [ir, Vt],
    [or, Ht]
  ]),
  eo = (e) => $a.get(e) ?? e,
  to = (e, t, n, r) => {
    let i = n
    i.type = `string`
    let { minimum: a, maximum: o, format: s, patterns: c, contentEncoding: l, laxFormat: u } = N(e)
    if (
      (typeof a == `number` && (i.minLength = a),
      typeof o == `number` && (i.maxLength = o),
      s && ((i.format = Qa[s] ?? s), i.format === `` && delete i.format, (s === `time` || u) && delete i.format),
      l && (i.contentEncoding = l),
      c && c.size > 0)
    ) {
      let e = [...c].map(eo)
      e.length === 1
        ? (i.pattern = e[0].source)
        : e.length > 1 &&
          (i.allOf = [
            ...e.map((e) => ({
              ...(t.target === `draft-07` || t.target === `draft-04` || t.target === `openapi-3.0`
                ? { type: `string` }
                : {}),
              pattern: e.source
            }))
          ])
    }
  },
  no = (e, t, n, r) => {
    let i = n,
      { minimum: a, maximum: o, multipleOf: s, exclusiveMaximum: c, exclusiveMinimum: l, isInt: u } = N(e)
    i.type = u ? `integer` : `number`
    let d = typeof l == `number` && l >= (a ?? -1 / 0),
      f = typeof c == `number` && c <= (o ?? 1 / 0),
      p = t.target === `draft-04` || t.target === `openapi-3.0`
    if (
      (d
        ? p
          ? ((i.minimum = l), (i.exclusiveMinimum = !0))
          : (i.exclusiveMinimum = l)
        : typeof a == `number` && (i.minimum = a),
      f
        ? p
          ? ((i.maximum = c), (i.exclusiveMaximum = !0))
          : (i.exclusiveMaximum = c)
        : typeof o == `number` && (i.maximum = o),
      s)
    ) {
      let n = new Set()
      for (let a of s)
        Number.isFinite(a) && a !== 0
          ? n.add(Math.abs(a))
          : A(e, t, i, r, `A multipleOf divisor of ${a} cannot be represented in JSON Schema`)
      let [a, ...o] = n
      ;(a !== void 0 && (i.multipleOf = a),
        o.length && (i.allOf = [...(i.allOf ?? []), ...o.map((e) => ({ multipleOf: e }))]))
    }
  },
  ro = (e, t, n, r) => {
    n.type = `boolean`
  },
  io = (e, t, n, r) => {
    n.not = {}
  },
  ao = (e, t, n, i) => {
    let a = e._zod.def,
      o = r(a.entries)
    if (o.length === 0) {
      n.not = {}
      return
    }
    ;(o.every((e) => typeof e == `number`) && (n.type = `number`),
      o.every((e) => typeof e == `string`) && (n.type = `string`),
      (n.enum = o))
  },
  oo = (e, t, n, r) => {
    let i = e._zod.def
    if (i.values.length === 0) {
      n.not = {}
      return
    }
    let a = []
    for (let o of i.values)
      if (o === void 0) {
        if (A(e, t, n, r, 'Literal `undefined` cannot be represented in JSON Schema')) return
      } else if (typeof o == `bigint`) {
        if (A(e, t, n, r, `BigInt literals cannot be represented in JSON Schema`)) return
        a.push(Number(o))
      } else a.push(o)
    if (a.length !== 0) {
      if (a.length === 1) {
        let e = a[0]
        ;((n.type = e === null ? `null` : typeof e),
          t.target === `draft-04` || t.target === `openapi-3.0` ? (n.enum = [e]) : (n.const = e))
      } else
        (a.every((e) => typeof e == `number`) && (n.type = `number`),
          a.every((e) => typeof e == `string`) && (n.type = `string`),
          a.every((e) => typeof e == `boolean`) && (n.type = `boolean`),
          a.every((e) => e === null) && (n.type = `null`),
          (n.enum = a))
    }
  },
  so = (e, t, n, r) => {
    let i = n,
      a = e._zod.pattern
    if (!a) throw Error(`Pattern not found in template literal`)
    ;((i.type = `string`), (i.pattern = a.source))
  },
  co = (e, t, n, r) => {
    A(e, t, n, r, `Custom types cannot be represented in JSON Schema`)
  },
  lo = (e, t, n, r) => {
    A(e, t, n, r, `Transforms cannot be represented in JSON Schema`)
  },
  uo = (e, t, n, r) => {
    let i = n,
      a = e._zod.def,
      { minimum: o, maximum: s } = N(e)
    ;(typeof o == `number` && (i.minItems = o),
      typeof s == `number` && (i.maxItems = s),
      (i.type = `array`),
      (i.items = j(a.element, t, { ...r, path: [...r.path, `items`] })))
  }
function fo(e) {
  let t = e._zod.def
  return t.type === `pipe` && t.in._zod.traits.has(`$ZodTransform`)
    ? fo(t.out)
    : t.type === `catch`
      ? fo(t.innerType)
      : e._zod.optin
}
const po = (e, t, n, r) => {
    let i = n,
      a = e._zod.def,
      o = a.shape
    if (Object.getOwnPropertySymbols(o).length && A(e, t, i, r, `Symbol keys cannot be represented in JSON Schema`))
      return
    ;((i.type = `object`), (i.properties = {}))
    for (let e in o) d(i.properties, e, j(o[e], t, { ...r, path: [...r.path, `properties`, e] }))
    let s = []
    for (let e of Object.keys(o)) {
      let n = a.shape[e]
      ;(t.io === `input` ? fo(n) === void 0 : n._zod.optout === void 0) && s.push(e)
    }
    ;(s.length > 0 && (i.required = s),
      a.catchall?._zod.def.type === `never`
        ? (i.additionalProperties = !1)
        : a.catchall
          ? a.catchall &&
            (i.additionalProperties = j(a.catchall, t, { ...r, path: [...r.path, `additionalProperties`] }))
          : t.io === `output` && (i.additionalProperties = !1))
  },
  mo = (e, t, n, r) => {
    let i = e._zod.def,
      a = i.inclusive === !1,
      o = i.options.map((e, n) => j(e, t, { ...r, path: [...r.path, a ? `oneOf` : `anyOf`, n] }))
    a ? (n.oneOf = o) : (n.anyOf = o)
  },
  ho = (e, t, n, r) => {
    let i = e._zod.def,
      a = j(i.left, t, { ...r, path: [...r.path, `allOf`, 0] }),
      o = j(i.right, t, { ...r, path: [...r.path, `allOf`, 1] }),
      s = (e) => `allOf` in e && Object.keys(e).length === 1,
      c = [...(s(a) ? a.allOf : [a]), ...(s(o) ? o.allOf : [o])]
    ;((n.allOf = c), t.intersections.push(c))
  }
function go(e, t, n) {
  if (t.$ref) {
    if (n.has(t)) return t
    n.add(t)
    let r = e.get(t)?.def
    if (!r) return t
    let i = go(e, r, n)
    return i === r ? t : i
  }
  for (let r of [`anyOf`, `oneOf`]) {
    let i = t[r]
    if (!Array.isArray(i)) continue
    let a = i.map((t) => go(e, t, n))
    a.some((e, t) => e !== i[t]) && (t = { ...t, [r]: a })
  }
  let r = Array.isArray(t.type) ? t.type : [t.type],
    i = !r.includes(`string`) && r.some((e) => e === `number` || e === `integer`),
    a = t.enum ?? (t.const === void 0 ? void 0 : [t.const])
  if (!i && !a?.some((e) => typeof e == `number`)) return t
  let { minimum: o, maximum: s, exclusiveMinimum: c, exclusiveMaximum: l, multipleOf: u, format: d, id: f, ...p } = t
  return (
    p.enum
      ? (p.enum = p.enum.map((e) => (typeof e == `number` ? String(e) : e)))
      : typeof p.const == `number` && (p.const = String(p.const)),
    i ? ((p.type = `string`), a || (p.pattern = (r.includes(`number`) ? en : $t).source), p) : p
  )
}
const _o = new WeakMap()
function vo(e) {
  let t = new Map()
  for (let n of e.seen.values()) n.def && !t.has(n.schema) && t.set(n.schema, n)
  let n = new Map()
  for (let r of _o.get(e) ?? []) {
    let i = e.seen.get(r),
      a = (i?.def ?? i?.schema)?.propertyNames
    if (!a || a === !0 || n.has(a)) continue
    let o = go(t, a, new Set())
    o !== a && n.set(a, o)
  }
  if (n.size)
    for (let t of e.seen.values())
      for (let e of [t.schema, t.def]) {
        let t = e && n.get(e.propertyNames)
        t && (e.propertyNames = t)
      }
}
const yo = (e, t, n, r) => {
    let i = n,
      a = e._zod.def
    i.type = `object`
    let o = a.keyType,
      s = N(o).patterns
    if (a.mode === `loose` && s && s.size > 0) {
      let e = j(a.valueType, t, { ...r, path: [...r.path, `patternProperties`, `*`] })
      i.patternProperties = {}
      for (let t of s) d(i.patternProperties, eo(t).source, e)
    } else {
      if (t.target === `draft-07` || t.target === `draft-2020-12`) {
        i.propertyNames = j(a.keyType, t, { ...r, path: [...r.path, `propertyNames`] })
        let n = _o.get(t)
        ;(n || ((n = []), _o.set(t, n), t.deferred.push(() => vo(t))), n.push(e))
      }
      i.additionalProperties = j(a.valueType, t, { ...r, path: [...r.path, `additionalProperties`] })
    }
    let c = o._zod.values,
      l = t.io === `input` && fo(a.valueType) !== void 0
    if (c && !a.partial && !l) {
      let e = [...c].filter((e) => typeof e == `string` || typeof e == `number`)
      e.length > 0 && (i.required = e.map(String))
    }
  },
  bo = (e, t, n, r) => {
    let i = e._zod.def,
      a = j(i.innerType, t, r),
      o = t.seen.get(e)
    t.target === `openapi-3.0` ? ((o.ref = i.innerType), (n.nullable = !0)) : (n.anyOf = [a, { type: `null` }])
  },
  xo = (e, t, n, r) => {
    let i = e._zod.def
    j(i.innerType, t, r)
    let a = t.seen.get(e)
    a.ref = i.innerType
  },
  So = Symbol()
function Co(e, t, n, r, i) {
  let a = !1,
    o = JSON.stringify(e, (e, t) => (typeof t == `bigint` ? ((a = !0), null) : t))
  return a ? (A(t, n, r, i, `BigInt defaults cannot be represented in JSON Schema`), So) : JSON.parse(o)
}
const wo = (e, t, n, r) => {
    let i = e._zod.def
    j(i.innerType, t, r)
    let a = t.seen.get(e)
    a.ref = i.innerType
    let o = Co(i.defaultValue, e, t, n, r)
    o !== So && (n.default = o)
  },
  To = (e, t, n, r) => {
    let i = e._zod.def
    j(i.innerType, t, r)
    let a = t.seen.get(e)
    if (((a.ref = i.innerType), t.io !== `input`)) return
    let o = Co(i.defaultValue, e, t, n, r)
    o !== So && (n._prefault = o)
  },
  Eo = (e, t, n, r) => {
    let i = e._zod.def
    j(i.innerType, t, r)
    let a = t.seen.get(e)
    a.ref = i.innerType
    let o
    try {
      o = i.catchValue(void 0)
    } catch {
      A(e, t, n, r, `Dynamic catch values are not supported in JSON Schema`)
      return
    }
    n.default = o
  },
  Do = (e, t, n, r) => {
    let i = e._zod.def,
      a = i.in._zod.traits.has(`$ZodTransform`),
      o = t.io === `input` ? (a ? i.out : i.in) : i.out
    j(o, t, r)
    let s = t.seen.get(e)
    s.ref = o
  },
  Oo = (e, t, n, r) => {
    let i = e._zod.def
    j(i.innerType, t, r)
    let a = t.seen.get(e)
    ;((a.ref = i.innerType), (n.readOnly = !0))
  },
  ko = (e, t, n, r) => {
    let i = e._zod.def
    j(i.innerType, t, r)
    let a = t.seen.get(e)
    a.ref = i.innerType
  },
  Ao = new WeakSet([Object.prototype, Error.prototype])
function jo(e, t, n) {
  Object.defineProperty(e, t, {
    configurable: !0,
    enumerable: !1,
    get() {
      let e = n(this)
      return (Object.defineProperty(this, t, { value: e, configurable: !0, writable: !0 }), e)
    },
    set(e) {
      Object.defineProperty(this, t, { value: e, configurable: !0, writable: !0 })
    }
  })
}
const Mo = (e, t) => {
    ;(nt.init(e, t), (e.name = `ZodError`))
    let n = Object.getPrototypeOf(e)
    Ao.has(n) ||
      (Ao.add(n),
      jo(n, `format`, (e) => (t) => at(e, t)),
      jo(n, `flatten`, (e) => (t) => it(e, t)),
      jo(n, `addIssue`, (e) => (t) => {
        ;(e.issues.push(t), (e.message = JSON.stringify(e.issues, a, 2)))
      }),
      jo(n, `addIssues`, (e) => (t) => {
        ;(e.issues.push(...t), (e.message = JSON.stringify(e.issues, a, 2)))
      }),
      Object.defineProperty(n, 'isEmpty', {
        configurable: !0,
        enumerable: !1,
        get() {
          return this.issues.length === 0
        }
      }))
  },
  No = C(`ZodError`, Mo),
  P = C(`ZodError`, Mo, void 0, { Parent: Error }),
  Po = st(P),
  Fo = ct(P),
  Io = lt(P),
  Lo = dt(P),
  Ro = _t(P),
  zo = vt(P),
  Bo = yt(P),
  Vo = bt(P),
  Ho = xt(P),
  Uo = St(P),
  Wo = Ct(P),
  Go = wt(P)
function Ko() {
  T.localeError || E(bi())
}
function qo() {
  T.memoizer || E({ memoizer: _i() })
}
const F = C(`ZodType`, (e, t) => (Ko(), O.init(e, t), (e.def = t), (e.type = t.type), e), {
    check(...e) {
      let t = this.def
      return this.clone(
        h(t, {
          checks: [
            ...(t.checks ?? []),
            ...e.map((e) =>
              typeof e == `function` ? { _zod: { check: e, def: { check: `custom` }, onattach: [] } } : e
            )
          ]
        }),
        { parent: !0 }
      )
    },
    with(...e) {
      return this.check(...e)
    },
    clone(e, t) {
      return _(this, e, t)
    },
    brand() {
      return this
    },
    register(e, t) {
      return (e.add(this, t), this)
    },
    refine(e, t) {
      return this.check(lc(e, t))
    },
    superRefine(e, t) {
      return this.check(uc(e, t))
    },
    overwrite(e) {
      return this.check(va(e))
    },
    optional() {
      return Hs(this)
    },
    exactOptional() {
      return Ws(this)
    },
    nullable() {
      return Ks(this)
    },
    nullish() {
      return Hs(Ks(this))
    },
    nonoptional(e) {
      return Qs(this, e)
    },
    array() {
      return V(this)
    },
    or(e) {
      return As([this, e])
    },
    and(e) {
      return Ns(this, e)
    },
    transform(e) {
      return nc(this, Bs(e))
    },
    default(e) {
      return Js(this, e)
    },
    prefault(e) {
      return Xs(this, e)
    },
    catch(e) {
      return ec(this, e)
    },
    pipe(e) {
      return nc(this, e)
    },
    readonly() {
      return ac(this)
    },
    describe(e) {
      let t = this.clone()
      return (wi.add(t, { description: e }), t)
    },
    meta(...e) {
      if (e.length === 0) return wi.get(this)
      let t = this.clone()
      return (wi.add(t, e[0]), t)
    },
    isOptional() {
      return this.safeParse(void 0).success
    },
    isNullable() {
      return this.safeParse(null).success
    },
    apply(e, ...t) {
      return t.length === 0 ? e(this) : e(this, ...t)
    },
    get '~standard'() {
      return Ie(this, `~standard`, {
        ...En(this),
        jsonSchema: { input: Ba(this, `input`), output: Ba(this, `output`) }
      })
    },
    set '~standard'(e) {
      x(this, `~standard`, e)
    },
    parse: function e(t, n) {
      return Po(this, t, n, { callee: e })
    },
    parseAsync: async function e(t, n) {
      return await Fo(this, t, n, { callee: e })
    },
    safeParse(e, t) {
      return Io(this, e, t)
    },
    async safeParseAsync(e, t) {
      return Lo(this, e, t)
    },
    get spa() {
      return this?.safeParseAsync
    },
    set spa(e) {
      x(this, `spa`, e)
    },
    validate(e, t) {
      return mt(this, e, t)
    },
    validateAsync(e, t) {
      return gt(this, e, t)
    },
    encode: function e(t, n) {
      return Ro(this, t, n, { callee: e })
    },
    decode: function e(t, n) {
      return zo(this, t, n, { callee: e })
    },
    encodeAsync: async function e(t, n) {
      return await Bo(this, t, n, { callee: e })
    },
    decodeAsync: async function e(t, n) {
      return await Vo(this, t, n, { callee: e })
    },
    safeEncode(e, t) {
      return Ho(this, e, t)
    },
    safeDecode(e, t) {
      return Uo(this, e, t)
    },
    async safeEncodeAsync(e, t) {
      return Wo(this, e, t)
    },
    async safeDecodeAsync(e, t) {
      return Go(this, e, t)
    },
    toJSONSchema(e) {
      return za(this, {})(e)
    },
    get description() {
      return wi.get(this)?.description
    },
    get _def() {
      return this._zod.def
    }
  }),
  Jo = C(
    `_ZodString`,
    (e, t) => {
      ;(Dn.init(e, t), F.init(e, t), (e._zod.processJSONSchema = (t, n, r) => to(e, t, n, r)))
    },
    Le(
      {
        format: (e) => N(e).format ?? null,
        minLength: (e) => N(e).minimum ?? null,
        maxLength: (e) => N(e).maximum ?? null
      },
      {
        regex(...e) {
          return this.check(fa(...e))
        },
        includes(...e) {
          return this.check(ha(...e))
        },
        startsWith(...e) {
          return this.check(ga(...e))
        },
        endsWith(...e) {
          return this.check(_a(...e))
        },
        min(...e) {
          return this.check(ua(...e))
        },
        max(...e) {
          return this.check(la(...e))
        },
        length(...e) {
          return this.check(da(...e))
        },
        nonempty(...e) {
          return this.check(ua(1, ...e))
        },
        lowercase(e) {
          return this.check(pa(e))
        },
        uppercase(e) {
          return this.check(ma(e))
        },
        trim() {
          return this.check(ba())
        },
        normalize(...e) {
          return this.check(ya(...e))
        },
        toLowerCase() {
          return this.check(xa())
        },
        toUpperCase() {
          return this.check(Sa())
        },
        slugify() {
          return this.check(Ca())
        }
      }
    )
  ),
  Yo = C(
    `ZodString`,
    (e, t) => {
      ;(Dn.init(e, t), Jo.init(e, t))
    },
    {
      email(e) {
        return this.check(Di(es, e))
      },
      url(e) {
        return this.check(Ni(rs, e))
      },
      jwt(e) {
        return this.check(Ji(vs, e))
      },
      emoji(e) {
        return this.check(Pi(is, e))
      },
      guid(e) {
        return this.check(Oi(ts, e))
      },
      uuid(e) {
        return this.check(ki(ns, e))
      },
      uuidv4(e) {
        return this.check(Ai(ns, e))
      },
      uuidv6(e) {
        return this.check(ji(ns, e))
      },
      uuidv7(e) {
        return this.check(Mi(ns, e))
      },
      nanoid(e) {
        return this.check(Fi(as, e))
      },
      cuid(e) {
        return this.check(Ii(os, e))
      },
      cuid2(e) {
        return this.check(Li(ss, e))
      },
      ulid(e) {
        return this.check(Ri(cs, e))
      },
      base64(e) {
        return this.check(Gi(hs, e))
      },
      base64url(e) {
        return this.check(Ki(gs, e))
      },
      xid(e) {
        return this.check(zi(ls, e))
      },
      ksuid(e) {
        return this.check(Bi(us, e))
      },
      ipv4(e) {
        return this.check(Vi(ds, e))
      },
      ipv6(e) {
        return this.check(Hi(fs, e))
      },
      cidrv4(e) {
        return this.check(Ui(ps, e))
      },
      cidrv6(e) {
        return this.check(Wi(ms, e))
      },
      e164(e) {
        return this.check(qi(_s, e))
      },
      datetime(e) {
        return this.check(Yi(Xo, e))
      },
      date(e) {
        return this.check(Xi(Zo, e))
      },
      time(e) {
        return this.check(Zi(Qo, e))
      },
      duration(e) {
        return this.check(Qi($o, e))
      }
    }
  )
function I(e) {
  return Ei(Yo, e)
}
const L = C(`ZodStringFormat`, (e, t) => {
    ;(k.init(e, t), Jo.init(e, t))
  }),
  Xo = C(`ZodISODateTime`, (e, t) => {
    ;(Kn.init(e, t), L.init(e, t))
  }),
  Zo = C(`ZodISODate`, (e, t) => {
    ;(qn.init(e, t), L.init(e, t))
  }),
  Qo = C(`ZodISOTime`, (e, t) => {
    ;(Jn.init(e, t), L.init(e, t))
  }),
  $o = C(`ZodISODuration`, (e, t) => {
    ;(Yn.init(e, t), L.init(e, t))
  }),
  es = C(`ZodEmail`, (e, t) => {
    ;(An.init(e, t), L.init(e, t))
  }),
  ts = C(`ZodGUID`, (e, t) => {
    ;(On.init(e, t), L.init(e, t))
  }),
  ns = C(`ZodUUID`, (e, t) => {
    ;(kn.init(e, t), L.init(e, t))
  }),
  rs = C(`ZodURL`, (e, t) => {
    ;(Rn.init(e, t), L.init(e, t))
  })
function R(e) {
  return Ni(rs, e)
}
const is = C(`ZodEmoji`, (e, t) => {
    ;(zn.init(e, t), L.init(e, t))
  }),
  as = C(`ZodNanoID`, (e, t) => {
    ;(Bn.init(e, t), L.init(e, t))
  }),
  os = C(`ZodCUID`, (e, t) => {
    ;(Vn.init(e, t), L.init(e, t))
  }),
  ss = C(`ZodCUID2`, (e, t) => {
    ;(Hn.init(e, t), L.init(e, t))
  }),
  cs = C(`ZodULID`, (e, t) => {
    ;(Un.init(e, t), L.init(e, t))
  }),
  ls = C(`ZodXID`, (e, t) => {
    ;(Wn.init(e, t), L.init(e, t))
  }),
  us = C(`ZodKSUID`, (e, t) => {
    ;(Gn.init(e, t), L.init(e, t))
  }),
  ds = C(`ZodIPv4`, (e, t) => {
    ;(Xn.init(e, t), L.init(e, t))
  }),
  fs = C(`ZodIPv6`, (e, t) => {
    ;($n.init(e, t), L.init(e, t))
  }),
  ps = C(`ZodCIDRv4`, (e, t) => {
    ;(er.init(e, t), L.init(e, t))
  }),
  ms = C(`ZodCIDRv6`, (e, t) => {
    ;(nr.init(e, t), L.init(e, t))
  }),
  hs = C(`ZodBase64`, (e, t) => {
    ;(ar.init(e, t), L.init(e, t))
  }),
  gs = C(`ZodBase64URL`, (e, t) => {
    ;(cr.init(e, t), L.init(e, t))
  }),
  _s = C(`ZodE164`, (e, t) => {
    ;(lr.init(e, t), L.init(e, t))
  }),
  vs = C(`ZodJWT`, (e, t) => {
    ;(dr.init(e, t), L.init(e, t))
  }),
  ys = C(
    `ZodNumber`,
    (e, t) => {
      ;(fr.init(e, t), F.init(e, t), (e._zod.processJSONSchema = (t, n, r) => no(e, t, n, r)), (e.isFinite = !0))
    },
    Le(
      {
        minValue: (e) => {
          let { minimum: t, exclusiveMinimum: n } = N(e)
          return Math.max(t ?? -1 / 0, n ?? -1 / 0)
        },
        maxValue: (e) => {
          let { maximum: t, exclusiveMaximum: n } = N(e)
          return Math.min(t ?? 1 / 0, n ?? 1 / 0)
        },
        isInt: (e) => {
          let { isInt: t, multipleOf: n } = N(e)
          return !!t || !!n?.some(Number.isSafeInteger)
        },
        format: (e) => N(e).format ?? null
      },
      {
        gt(e, t) {
          return this.check(oa(e, t))
        },
        gte(e, t) {
          return this.check(sa(e, t))
        },
        min(e, t) {
          return this.check(sa(e, t))
        },
        lt(e, t) {
          return this.check(ia(e, t))
        },
        lte(e, t) {
          return this.check(aa(e, t))
        },
        max(e, t) {
          return this.check(aa(e, t))
        },
        int(e) {
          return this.check(xs(e))
        },
        safe(e) {
          return this.check(xs(e))
        },
        positive(e) {
          return this.check(oa(0, e))
        },
        nonnegative(e) {
          return this.check(sa(0, e))
        },
        negative(e) {
          return this.check(ia(0, e))
        },
        nonpositive(e) {
          return this.check(aa(0, e))
        },
        multipleOf(e, t) {
          return this.check(ca(e, t))
        },
        step(e, t) {
          return this.check(ca(e, t))
        },
        finite() {
          return this
        }
      }
    )
  )
function z(e) {
  return $i(ys, e)
}
const bs = C(`ZodNumberFormat`, (e, t) => {
  ;(pr.init(e, t), ys.init(e, t))
})
function xs(e) {
  return ea(bs, e)
}
const Ss = C(`ZodBoolean`, (e, t) => {
  ;(mr.init(e, t), F.init(e, t), (e._zod.processJSONSchema = (t, n, r) => ro(e, t, n, r)))
})
function B(e) {
  return ta(Ss, e)
}
const Cs = C(`ZodUnknown`, (e, t) => {
  ;(hr.init(e, t), F.init(e, t), (e._zod.processJSONSchema = (e, t, n) => void 0))
})
function ws() {
  return na(Cs)
}
const Ts = C(`ZodNever`, (e, t) => {
  ;(gr.init(e, t), F.init(e, t), (e._zod.processJSONSchema = (t, n, r) => io(e, t, n, r)))
})
function Es(e) {
  return ra(Ts, e)
}
const Ds = C(
  `ZodArray`,
  (e, t) => {
    ;(qo(),
      br.init(e, t),
      F.init(e, t),
      (e._zod.processJSONSchema = (t, n, r) => uo(e, t, n, r)),
      (e.element = t.element))
  },
  {
    min(e, t) {
      return this.check(ua(e, t))
    },
    nonempty(e) {
      return this.check(ua(1, e))
    },
    max(e, t) {
      return this.check(la(e, t))
    },
    length(e, t) {
      return this.check(da(e, t))
    },
    unwrap() {
      return this.element
    }
  }
)
function V(e, t) {
  return wa(Ds, e, t)
}
const Os = C(
  `ZodObject`,
  (e, t) => {
    ;(qo(),
      Er.init(e, t),
      F.init(e, t),
      (e._zod.processJSONSchema = (t, n, r) => po(e, t, n, r)),
      Ue(e, `shape`, (e) => e._zod.def.shape, !1))
  },
  {
    keyof() {
      return G(Object.keys(this._zod.def.shape))
    },
    catchall(e) {
      return this.clone(h(this._zod.def, { catchall: e }))
    },
    passthrough() {
      return this.clone(h(this._zod.def, { catchall: ws() }))
    },
    loose() {
      return this.clone(h(this._zod.def, { catchall: ws() }))
    },
    strict() {
      return this.clone(h(this._zod.def, { catchall: Es() }))
    },
    strip() {
      return this.clone(h(this._zod.def, { catchall: void 0 }))
    },
    extend(e) {
      return ye(this, e)
    },
    safeExtend(e) {
      return xe(this, e)
    },
    merge(e) {
      return Se(this, e)
    },
    pick(e) {
      return ge(this, e)
    },
    omit(e) {
      return ve(this, e)
    },
    partial(...e) {
      return Ce(Vs, this, e[0])
    },
    exactPartial(...e) {
      return Ce(Us, this, e[0], `exactPartial`)
    },
    required(...e) {
      return we(Zs, this, e[0])
    }
  }
)
function H(e, t) {
  let n = { type: `object`, shape: e ?? {}, ...v(t) }
  return new Os(n)
}
function U(e, t) {
  return new Os({ type: `object`, shape: e, catchall: Es(), ...v(t) })
}
const ks = C(`ZodUnion`, (e, t) => {
  ;(Or.init(e, t), F.init(e, t), (e._zod.processJSONSchema = (t, n, r) => mo(e, t, n, r)), (e.options = t.options))
})
function As(e, t) {
  return new ks({ type: `union`, options: e, ...v(t) })
}
const js = C(`ZodDiscriminatedUnion`, (e, t) => {
  ;(ks.init(e, t), Ar.init(e, t))
})
function W(e, t, n) {
  return new js({ type: `union`, options: t, discriminator: e, ...v(n) })
}
const Ms = C(`ZodIntersection`, (e, t) => {
  ;(jr.init(e, t), F.init(e, t), (e._zod.processJSONSchema = (t, n, r) => ho(e, t, n, r)))
})
function Ns(e, t) {
  return new Ms({ type: `intersection`, left: e, right: t })
}
const Ps = C(`ZodRecord`, (e, t) => {
  ;(qo(),
    Pr.init(e, t),
    F.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => yo(e, t, n, r)),
    (e.keyType = t.keyType),
    (e.valueType = t.valueType))
})
function Fs(e, t, n) {
  return !t || !t._zod
    ? new Ps({ type: `record`, keyType: I(), valueType: e, ...v(t) })
    : new Ps({ type: `record`, keyType: e, valueType: t, ...v(n) })
}
function Is(e, t, n) {
  return new Ps({ type: `record`, keyType: e, valueType: t, ...v(n), partial: !0 })
}
const Ls = C(`ZodEnum`, (e, t) => {
  ;(Fr.init(e, t),
    F.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => ao(e, t, n, r)),
    (e.enum = t.entries),
    (e.options = [...e._zod.values]))
  let n = new Set(Object.keys(t.entries))
  ;((e.extract = (e, r) => {
    let i = {}
    for (let r of e)
      if (n.has(r)) i[r] = t.entries[r]
      else throw Error(`Key ${r} not found in enum`)
    return new Ls({ ...t, checks: [], ...v(r), entries: i })
  }),
    (e.exclude = (e, r) => {
      let i = { ...t.entries }
      for (let t of e)
        if (n.has(t)) delete i[t]
        else throw Error(`Key ${t} not found in enum`)
      return new Ls({ ...t, checks: [], ...v(r), entries: i })
    }))
})
function G(e, t) {
  let n = Array.isArray(e) ? Object.fromEntries(e.map((e) => [e, e])) : e
  return new Ls({ type: `enum`, entries: n, ...v(t) })
}
const Rs = C(`ZodLiteral`, (e, t) => {
  ;(Ir.init(e, t),
    F.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => oo(e, t, n, r)),
    (e.values = new Set(t.values)),
    Object.defineProperty(e, 'value', {
      get() {
        if (t.values.length > 1)
          throw Error('This schema contains multiple valid literal values. Use `.values` instead.')
        return t.values[0]
      }
    }))
})
function K(e, t) {
  return new Rs({ type: `literal`, values: Array.isArray(e) ? e : [e], ...v(t) })
}
const zs = C(`ZodTransform`, (e, t) => {
  ;(qo(),
    Lr.init(e, t),
    F.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => lo(e, t, n, r)),
    (e._zod.parse = (n, r) => {
      if (r.direction === `backward`) throw new Ye(e.constructor.name)
      n.addIssue = (r) => {
        if (typeof r == `string`) n.issues.push(Pe(r, n.value, t))
        else {
          let t = r
          ;(t.fatal && (t.continue = !1),
            (t.code ??= `custom`),
            `input` in t || (t.input = n.value),
            (t.inst ??= e),
            n.issues.push(Pe(t)))
        }
      }
      let i = t.transform(n.value, n)
      return i instanceof Promise ? i.then((e) => ((n.value = e), n)) : ((n.value = i), n)
    }))
})
function Bs(e) {
  return new zs({ type: `transform`, transform: e })
}
const Vs = C(`ZodOptional`, (e, t) => {
  ;(zr.init(e, t),
    F.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => ko(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType))
})
function Hs(e) {
  return new Vs({ type: `optional`, innerType: e })
}
const Us = C(`ZodExactOptional`, (e, t) => {
  ;(Br.init(e, t),
    F.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => ko(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType))
})
function Ws(e) {
  return new Us({ type: `optional`, innerType: e })
}
const Gs = C(`ZodNullable`, (e, t) => {
  ;(Vr.init(e, t),
    F.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => bo(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType))
})
function Ks(e) {
  return new Gs({ type: `nullable`, innerType: e })
}
const qs = C(`ZodDefault`, (e, t) => {
  ;(Hr.init(e, t),
    F.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => wo(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType),
    (e.removeDefault = e.unwrap))
})
function Js(e, t) {
  return new qs({
    type: `default`,
    innerType: e,
    get defaultValue() {
      return typeof t == `function` ? t() : le(t)
    }
  })
}
const Ys = C(`ZodPrefault`, (e, t) => {
  ;(Wr.init(e, t),
    F.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => To(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType))
})
function Xs(e, t) {
  return new Ys({
    type: `prefault`,
    innerType: e,
    get defaultValue() {
      return typeof t == `function` ? t() : le(t)
    }
  })
}
const Zs = C(`ZodNonOptional`, (e, t) => {
  ;(Gr.init(e, t),
    F.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => xo(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType))
})
function Qs(e, t) {
  return new Zs({ type: `nonoptional`, innerType: e, ...v(t) })
}
const $s = C(`ZodCatch`, (e, t) => {
  ;(Jr.init(e, t),
    F.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => Eo(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType),
    (e.removeCatch = e.unwrap))
})
function ec(e, t) {
  return new $s({ type: `catch`, innerType: e, catchValue: typeof t == `function` ? t : We(t) })
}
const tc = C(`ZodPipe`, (e, t) => {
  ;(Yr.init(e, t),
    F.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => Do(e, t, n, r)),
    (e.in = t.in),
    (e.out = t.out))
})
function nc(e, t) {
  return new tc({ type: `pipe`, in: e, out: t })
}
const rc = C(`ZodPreprocess`, (e, t) => {
    ;(tc.init(e, t), Zr.init(e, t))
  }),
  ic = C(`ZodReadonly`, (e, t) => {
    ;(Qr.init(e, t),
      F.init(e, t),
      (e._zod.processJSONSchema = (t, n, r) => Oo(e, t, n, r)),
      (e.unwrap = () => e._zod.def.innerType))
  })
function ac(e) {
  return new ic({ type: `readonly`, innerType: e })
}
const oc = C(`ZodTemplateLiteral`, (e, t) => {
  ;(ni.init(e, t), F.init(e, t), (e._zod.processJSONSchema = (t, n, r) => so(e, t, n, r)))
})
function sc(e, t) {
  return new oc({ type: `template_literal`, parts: e, ...v(t) })
}
const cc = C(`ZodCustom`, (e, t) => {
  ;(ri.init(e, t), F.init(e, t), (e._zod.processJSONSchema = (t, n, r) => co(e, t, n, r)))
})
function lc(e, t = {}) {
  return Ta(cc, e, t)
}
function uc(e, t) {
  return Ea(e, t)
}
function dc(e, t) {
  return new rc({ type: `pipe`, in: Bs(e), out: t })
}
const q = {
    ANTHROPIC_MESSAGES: `anthropic-messages`,
    GOOGLE_GENERATE_CONTENT: `google-generate-content`,
    JINA_RERANK: `jina-rerank`,
    OLLAMA_CHAT: `ollama-chat`,
    OLLAMA_GENERATE: `ollama-generate`,
    OPENAI_AUDIO_TRANSCRIPTION: `openai-audio-transcription`,
    OPENAI_AUDIO_TRANSLATION: `openai-audio-translation`,
    OPENAI_CHAT_COMPLETIONS: `openai-chat-completions`,
    OPENAI_EMBEDDINGS: `openai-embeddings`,
    OPENAI_IMAGE_EDIT: `openai-image-edit`,
    OPENAI_IMAGE_GENERATION: `openai-image-generation`,
    OPENAI_RESPONSES: `openai-responses`,
    OPENAI_TEXT_COMPLETIONS: `openai-text-completions`,
    OPENAI_TEXT_TO_SPEECH: `openai-text-to-speech`,
    OPENAI_VIDEO_GENERATION: `openai-video-generation`
  },
  fc = {
    FUNCTION_CALL: `function-call`,
    REASONING: `reasoning`,
    IMAGE_RECOGNITION: `image-recognition`,
    IMAGE_GENERATION: `image-generation`,
    AUDIO_RECOGNITION: `audio-recognition`,
    AUDIO_GENERATION: `audio-generation`,
    EMBEDDING: `embedding`,
    RERANK: `rerank`,
    AUDIO_TRANSCRIPT: `audio-transcript`,
    VIDEO_RECOGNITION: `video-recognition`,
    VIDEO_GENERATION: `video-generation`,
    STRUCTURED_OUTPUT: `structured-output`,
    FILE_INPUT: `file-input`,
    CODE_EXECUTION: `code-execution`,
    FILE_SEARCH: `file-search`,
    COMPUTER_USE: `computer-use`
  },
  pc = { WEB_SEARCH: `web-search`, URL_CONTEXT: `url-context` },
  mc = { ALL_CHAT_MODELS: `all-chat-models`, MODEL_DEPENDENT: `model-dependent` },
  hc = {
    ADD_WATERMARK: `addWatermark`,
    ASPECT_RATIO: `aspectRatio`,
    BACKGROUND: `background`,
    BOTTOM_SCALE: `bottomScale`,
    CFG: `cfg`,
    COMPLEXITY: `complexity`,
    CUSTOM_SIZE: `customSize`,
    DETAIL: `detail`,
    ENABLE_INTERLEAVE: `enableInterleave`,
    FRAME_COUNT: `frameCount`,
    FRAME_DURATION_MS: `frameDurationMs`,
    FUNCTION: `function`,
    GUIDANCE_SCALE: `guidanceScale`,
    IMAGE_RESOLUTION: `imageResolution`,
    IMAGE_WEIGHT: `imageWeight`,
    IS_SKETCH: `isSketch`,
    LEFT_SCALE: `leftScale`,
    MAGIC_PROMPT_OPTION: `magicPromptOption`,
    MAX_IMAGES: `maxImages`,
    MODERATION: `moderation`,
    NEGATIVE_PROMPT: `negativePrompt`,
    NUM_IMAGES: `numImages`,
    NUM_INFERENCE_STEPS: `numInferenceSteps`,
    OUTPUT_FORMAT: `outputFormat`,
    OUTPUT_COMPRESSION: `outputCompression`,
    PERSON_GENERATION: `personGeneration`,
    PROMPT_ENHANCEMENT: `promptEnhancement`,
    PROMPT_EXTEND: `promptExtend`,
    QUALITY: `quality`,
    RESOLUTION: `resolution`,
    REF_MODE: `refMode`,
    REF_STRENGTH: `refStrength`,
    RENDERING_SPEED: `renderingSpeed`,
    RESEMBLANCE: `resemblance`,
    RIGHT_SCALE: `rightScale`,
    SAFETY_TOLERANCE: `safetyTolerance`,
    SEED: `seed`,
    SEQUENTIAL_IMAGE_GENERATION: `sequentialImageGeneration`,
    SIZE: `size`,
    SOURCE_LANG: `sourceLang`,
    STRENGTH: `strength`,
    STYLE: `style`,
    STYLE_TYPE: `styleType`,
    TARGET_LANG: `targetLang`,
    THINKING_MODE: `thinkingMode`,
    TOP_SCALE: `topScale`,
    UPSCALE_FACTOR: `upscaleFactor`
  },
  gc = { TEXT: `text`, IMAGE: `image`, AUDIO: `audio`, VIDEO: `video`, VECTOR: `vector` },
  _c = { USD: `USD`, CNY: `CNY` },
  vc = {
    NONE: `none`,
    MINIMAL: `minimal`,
    LOW: `low`,
    MEDIUM: `medium`,
    HIGH: `high`,
    XHIGH: `xhigh`,
    MAX: `max`,
    ULTRA: `ultra`,
    AUTO: `auto`
  }
function J(e) {
  return Object.values(e)
}
const yc = G(J(q)),
  bc = I().min(1),
  xc = I().min(1),
  Sc = I().min(1),
  Cc = H({ min: z(), max: z() }).refine((e) => e.min <= e.max, { message: `min must be less than or equal to max` })
H({ min: I(), max: I() })
const wc = G(J(_c)).optional(),
  Y = H({ perMillionTokens: z().nonnegative().nullable(), currency: wc }),
  Tc = Fs(I(), ws()).optional()
function X(e, { min: t } = {}) {
  let n = V(ws()).transform((t) =>
    t.reduce((t, n) => {
      let r = e.safeParse(n)
      return (r.success && t.push(r.data), t)
    }, [])
  )
  return t === void 0 ? n : n.refine((e) => e.length >= t, { message: `expected at least ${t} recognized value(s)` })
}
function Ec(e) {
  if (e == null) return
  if (typeof e == `number` || typeof e != `string`) return e
  let t = e.trim()
  if (!t) return
  let n = Number(t)
  return Number.isFinite(n) ? n : e
}
const Z = I().optional(),
  Dc = B().optional(),
  Q = z().optional(),
  $ = z().int().optional(),
  Oc = As([
    sc([z(), `:`, z()]).refine(
      (e) =>
        /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(e) &&
        e.split(`:`).every((e) => Number.isFinite(Number(e)) && Number(e) > 0),
      `Expected a positive width:height ratio`
    ),
    K(`auto`)
  ]),
  kc = {
    addWatermark: { schema: Dc, wire: `watermark` },
    aspectRatio: { schema: Oc.optional() },
    background: { schema: Z },
    bottomScale: { schema: Q },
    cfg: { schema: Q },
    complexity: { schema: Z },
    customSize: { schema: Z },
    detail: { schema: Q },
    enableInterleave: { schema: Dc },
    frameCount: { schema: $ },
    frameDurationMs: { schema: $ },
    function: { schema: Z },
    guidanceScale: { schema: Q },
    imageResolution: { schema: Z, wire: `size` },
    imageWeight: { schema: Q },
    isSketch: { schema: Dc },
    leftScale: { schema: Q },
    magicPromptOption: { schema: Dc },
    maxImages: { schema: $ },
    moderation: { schema: Z },
    negativePrompt: { schema: Z },
    numImages: { schema: $ },
    numInferenceSteps: { schema: $ },
    outputFormat: { schema: Z },
    outputCompression: { schema: $ },
    personGeneration: { schema: Z },
    promptEnhancement: { schema: Dc },
    promptExtend: { schema: Dc },
    quality: { schema: Z },
    resolution: { schema: Z },
    refMode: { schema: Z },
    refStrength: { schema: Q },
    renderingSpeed: { schema: Z },
    resemblance: { schema: Q },
    rightScale: { schema: Q },
    safetyTolerance: { schema: $ },
    seed: { schema: $ },
    sequentialImageGeneration: { schema: Z },
    size: { schema: Z },
    sourceLang: { schema: Z },
    strength: { schema: Q },
    style: { schema: Z },
    styleType: { schema: Z },
    targetLang: { schema: Z },
    thinkingMode: { schema: Dc },
    topScale: { schema: Q },
    upscaleFactor: { schema: Q }
  }
function Ac(e) {
  return e.unwrap() instanceof ys ? dc(Ec, e) : e
}
;(H(Object.fromEntries(Object.entries(kc).map(([e, t]) => [e, Ac(t.schema)]))), Object.keys(kc))
const jc = G(J(gc)),
  Mc = G(J(fc)),
  Nc = G(J(hc)),
  Pc = H({ min: z().nonnegative().optional(), max: z().positive().optional(), default: z().nonnegative().optional() })
    .refine((e) => (e.min == null) == (e.max == null), { message: `min and max must be both present or both absent` })
    .refine((e) => e.min == null || e.max == null || e.min <= e.max, {
      message: `min must be less than or equal to max`
    }),
  Fc = G(J(vc)),
  Ic = W(`kind`, [
    H({ kind: K(`effort`), values: X(Fc, { min: 1 }), default: Fc.optional() }),
    H({ kind: K(`budget`), min: z().nonnegative(), max: z().positive(), default: z().nonnegative().optional() }),
    H({ kind: K(`toggle`), default: B().optional() })
  ]),
  Lc = G([`effort`, `budget`, `adaptive-always`, `adaptive-between-tools`])
H({
  pattern: I().refine(
    (e) => {
      try {
        return (new RegExp(e, `i`), !0)
      } catch {
        return !1
      }
    },
    { message: `pattern must be a valid regular expression` }
  ),
  effort: X(Fc, { min: 1 }).optional(),
  toggle: B().optional(),
  budget: H({ min: z().nonnegative(), max: z().positive() })
    .refine((e) => e.min <= e.max, { message: `budget min must be <= max` })
    .optional(),
  template: K(!0).optional(),
  wireDialect: Lc.optional()
}).refine(
  (e) =>
    e.template !== !0 || e.effort !== void 0 || e.toggle !== void 0 || e.budget !== void 0 || e.wireDialect !== void 0,
  { message: `a template rule with no knobs declares nothing — drop it or make it a profile` }
)
const Rc = H({
    controls: X(Ic).optional(),
    thinkingTokenLimits: Pc.optional(),
    supportedEfforts: X(Fc).optional(),
    defaultEffort: Fc.optional(),
    wireDialect: Lc.optional()
  }).superRefine((e, t) => {
    let n = (e.controls ?? []).map((e) => e.kind)
    new Set(n).size !== n.length && t.addIssue({ code: `custom`, message: `at most one reasoning control per kind` })
    for (let n of e.controls ?? [])
      (n.kind === `effort` &&
        n.default != null &&
        !n.values.includes(n.default) &&
        t.addIssue({ code: `custom`, message: `effort default must be a member of values` }),
        n.kind === `budget` &&
          (n.min > n.max || (n.default != null && (n.default < n.min || n.default > n.max))) &&
          t.addIssue({ code: `custom`, message: `budget range must satisfy min <= default <= max` }))
  }),
  zc = G([`generate`, `remix`, `upscale`]),
  Bc = H({ type: K(`switch`), default: B().optional() }),
  Vc = H({
    type: K(`enum`),
    options: V(I()).min(1),
    default: I().optional(),
    render: G([`select`, `chips`]).optional(),
    columns: z().int().positive().optional()
  }),
  Hc = H({ type: K(`range`), min: z(), max: z(), default: z().optional(), step: z().optional() }).refine(
    (e) => e.min <= e.max,
    { message: `min must be ≤ max` }
  ),
  Uc = H({
    type: K(`range`),
    min: z().int(),
    max: z().int(),
    default: z().int().optional(),
    step: z().int().positive().default(1)
  }).refine((e) => e.min <= e.max, { message: `min must be ≤ max` }),
  Wc = W(`type`, [
    Bc,
    Vc,
    Hc,
    H({ type: K(`size`), minSide: z(), maxSide: z(), pairedEnumKey: I().optional() }),
    H({ type: K(`text`), multiline: B().optional() })
  ]),
  Gc = Vc.extend({ options: V(kc.aspectRatio.schema.unwrap()).min(1), default: kc.aspectRatio.schema }).refine(
    (e) => e.default === void 0 || e.options.includes(e.default),
    { path: [`default`], message: `Aspect ratio default must be a declared option` }
  )
function Kc(e, t) {
  if (e == null) return
  let n = Gc.safeParse(e)
  if (!n.success) for (let e of n.error.issues) t.addIssue({ ...e, path: [`aspectRatio`, ...e.path] })
}
const qc = [hc.NUM_IMAGES, hc.MAX_IMAGES, hc.NUM_INFERENCE_STEPS, hc.SAFETY_TOLERANCE, hc.OUTPUT_COMPRESSION],
  Jc = Is(Nc, Wc)
    .superRefine((e, t) => Kc(e.aspectRatio, t))
    .transform((e, t) => {
      let n = { ...e }
      for (let r of qc) {
        let i = e[r]
        if (i === void 0) continue
        let a = Uc.safeParse(i)
        if (a.success) n[r] = a.data
        else for (let e of a.error.issues) t.addIssue({ ...e, path: [r, ...e.path] })
      }
      return n
    }),
  Yc = U({
    min: z().int().nonnegative(),
    max: W(`kind`, [U({ kind: K(`known`), value: z().int().nonnegative() }), U({ kind: K(`unknown`) })])
  }),
  Xc = U({
    images: Yc,
    prompt: G([`required`, `optional`]),
    mask: G([`supported`, `unsupported`, `unknown`]),
    mediaTypes: W(`kind`, [U({ kind: K(`known`), values: V(I().regex(/^image\//)).min(1) }), U({ kind: K(`unknown`) })])
  }),
  Zc = W(`kind`, [
    U({ kind: K(`sdk`) }),
    U({
      kind: K(`custom`),
      endpoint: I().regex(/^\/(?!\/)/, `image endpoint must be a root-relative path`),
      isSync: B()
    })
  ]),
  Qc = U({ supports: Jc, inputs: Xc, protocol: Zc.optional() }).superRefine(({ inputs: e }, t) => {
    e.images.max.kind === `known` &&
      e.images.min > e.images.max.value &&
      t.addIssue({ code: `custom`, path: [`inputs`, `images`], message: `minimum image count exceeds maximum` })
  }),
  $c = U({
    supports: Is(Nc, Wc.nullable())
      .superRefine((e, t) => Kc(e.aspectRatio, t))
      .optional(),
    inputs: Xc.partial().extend({ images: Yc.partial().optional() }).optional(),
    protocol: Zc.nullable().optional()
  })
function el(e, t) {
  let n = { ...e.supports }
  for (let e of Nc.options) {
    let r = t.supports?.[e]
    r === null ? delete n[e] : r !== void 0 && (n[e] = r)
  }
  let r = t.protocol === void 0 ? e.protocol : t.protocol
  return Qc.parse({
    supports: n,
    inputs: { ...e.inputs, ...t.inputs, images: { ...e.inputs.images, ...t.inputs?.images } },
    ...(r == null ? {} : { protocol: r })
  })
}
const tl = $c.extend({ withImages: $c.nullable().optional(), operations: Is(zc, $c.nullable()).optional() }),
  nl = U({
    ...Qc.shape,
    withImages: $c.nullable().optional(),
    operations: Is(zc, $c.nullable()).optional()
  }).superRefine((e, t) => {
    let n = Qc.safeParse({ supports: e.supports, inputs: e.inputs, protocol: e.protocol })
    if (!n.success) {
      for (let e of n.error.issues) t.addIssue({ ...e })
      return
    }
    let r
    if (e.withImages)
      try {
        r = el(n.data, e.withImages)
      } catch (e) {
        if (!(e instanceof No)) throw e
        for (let n of e.issues) t.addIssue({ ...n, path: [`withImages`, ...n.path] })
      }
    for (let i of zc.options) {
      let a = e.operations?.[i]
      if (a == null) continue
      let o = i === `generate` && r ? [n.data, r] : [n.data]
      for (let e of o)
        try {
          el(e, a)
        } catch (e) {
          if (!(e instanceof No)) throw e
          for (let n of e.issues) t.addIssue({ ...n, path: [`operations`, i, ...n.path] })
        }
    }
  }),
  rl = H({
    temperature: H({ supported: B(), range: Cc.optional() }).default({ supported: !0 }),
    topP: H({ supported: B(), range: Cc.optional() }).default({ supported: !0 }),
    topK: H({ supported: B(), range: Cc.optional() }).default({ supported: !1 }),
    frequencyPenalty: B().default(!0),
    presencePenalty: B().default(!0),
    maxTokens: B().default(!0),
    stopSequences: B().default(!0),
    systemMessage: B().default(!0)
  }),
  il = H({
    input: Y,
    output: Y,
    cacheRead: Y.optional(),
    cacheWrite: Y.optional(),
    inputTokenTiers: V(
      H({
        minInputTokens: z().int().positive().refine(Number.isSafeInteger),
        input: Y,
        output: Y,
        cacheRead: Y.optional(),
        cacheWrite: Y.optional()
      })
    ).optional(),
    perImage: H({ price: z(), currency: wc, unit: G([`image`, `pixel`]).optional() }).optional(),
    perMinute: H({ price: z(), currency: wc }).optional()
  })
function al(e, t) {
  for (let n = 1; n < (e.inputTokenTiers?.length ?? 0); n++)
    e.inputTokenTiers[n].minInputTokens <= e.inputTokenTiers[n - 1].minInputTokens &&
      t.addIssue({
        code: `custom`,
        path: [`inputTokenTiers`, n, `minInputTokens`],
        message: `minInputTokens must be strictly increasing`
      })
  if (!e.inputTokenTiers?.length) return
  let n = [
      ...(e.input ? [{ rate: e.input, path: [`input`] }] : []),
      ...(e.output ? [{ rate: e.output, path: [`output`] }] : []),
      ...(e.cacheRead ? [{ rate: e.cacheRead, path: [`cacheRead`] }] : []),
      ...(e.cacheWrite ? [{ rate: e.cacheWrite, path: [`cacheWrite`] }] : []),
      ...e.inputTokenTiers.flatMap((e, t) => [
        { rate: e.input, path: [`inputTokenTiers`, t, `input`] },
        { rate: e.output, path: [`inputTokenTiers`, t, `output`] },
        ...(e.cacheRead ? [{ rate: e.cacheRead, path: [`inputTokenTiers`, t, `cacheRead`] }] : []),
        ...(e.cacheWrite ? [{ rate: e.cacheWrite, path: [`inputTokenTiers`, t, `cacheWrite`] }] : [])
      ])
    ],
    r = n[0]?.rate.currency ?? _c.USD
  for (let { rate: e, path: i } of n)
    (e.currency ?? _c.USD) !== r &&
      t.addIssue({ code: `custom`, path: [...i, `currency`], message: `pricing currencies must match` })
}
const ol = il.superRefine(al),
  sl = il.partial().superRefine(al),
  cl = H({
    id: bc,
    name: I(),
    description: I().optional(),
    capabilities: X(Mc)
      .refine((e) => new Set(e).size === e.length, { message: `Capabilities must be unique` })
      .optional(),
    inputModalities: X(jc)
      .refine((e) => new Set(e).size === e.length, { message: `Input modalities must be unique` })
      .optional(),
    outputModalities: X(jc)
      .refine((e) => new Set(e).size === e.length, { message: `Output modalities must be unique` })
      .optional(),
    endpointTypes: X(yc).optional(),
    contextWindow: z().optional(),
    maxOutputTokens: z().optional(),
    maxInputTokens: z().optional(),
    pricing: ol.optional(),
    reasoning: Rc.optional(),
    parameterSupport: rl.optional(),
    imageGeneration: nl.optional(),
    family: I().optional(),
    ownedBy: I().optional(),
    openWeights: B().optional(),
    metadata: Tc
  }),
  ll = H({ version: Sc, models: X(cl) }),
  ul = {
    anthropic: /^(?:anthropic\.)?claude/i,
    gemini: /^(?:gemini|palm|veo|imagen|learnlm|lyria)/i,
    gemma: /^gemma(?:[-:\d]|$)/i,
    grok: /^grok/i,
    openai: /\bgpt\b|^o[134]|^chatgpt|^codex|^davinci|^babbage|^dall-e|^text-moderation|^text-embedding-(?:3|ada)/i,
    qwen: /^qwen|^qwq|^qvq|^tongyi/i,
    doubao: /^(?:doubao|skylark|seed|seedance|seedream|ep-)/i,
    hunyuan: /^(?:hunyuan|hy-|hy\d)/i,
    kimi: /^(?:kimi|moonshot|k3(?:[-_.]|$))/i,
    deepseek: /^deepseek/i,
    perplexity: /^sonar/i,
    baichuan: /^baichuan/i,
    mimo: /^mimo-/i,
    ling: /^(?:ling|ring)-/i,
    minimax: /^(?:minimax|abab)/i,
    step: /^step-/i,
    zhipu: /^(?:glm|chatglm|cogview|cogvideo|codegeex)/i,
    mistral: /^(?:open-|labs-)?(?:mistral|pixtral|codestral|ministral|voxtral|devstral|mixtral|magistral)/i
  },
  dl = G(
    `reasoningEffort,reasoningSummary,reasoning_effort,reasoning.effort,reasoning.enabled,reasoning.exclude,reasoning.max_tokens,thinking.type,thinking.budget_tokens,thinking.budgetTokens,thinking.display,effort,sendReasoning,enable_thinking,thinking_budget,incremental_output,disable_reasoning,reasoning_budget,chat_template_kwargs.enable_thinking,chat_template_kwargs.thinking,chat_template_kwargs.thinking_mode,chat_template_kwargs.thinking_budget,extra_body.google.thinking_config.thinking_budget,extra_body.google.thinking_config.include_thoughts,extra_body.thinking.type,extra_body.thinking_budget,extra_body.reasoning_effort,thinkingConfig.includeThoughts,thinkingConfig.thinkingBudget,thinkingConfig.thinkingLevel,reasoningConfig.type,reasoningConfig.budgetTokens,reasoningConfig.maxReasoningEffort,think`.split(
      `,`
    )
  ),
  fl = G(J(vc)),
  pl = H({
    target: dl,
    value: W(`source`, [
      H({ source: K(`literal`), value: As([I(), z(), B()]) }),
      H({ source: K(`effort`) }),
      H({ source: K(`budget`) }),
      H({ source: K(`assistant-summary`) })
    ])
  }),
  ml = H({
    target: dl,
    value: W(`source`, [
      H({ source: K(`literal`), value: As([I(), z(), B()]) }),
      H({ source: K(`effort`) }),
      H({ source: K(`assistant-summary`) })
    ])
  }),
  hl = H({
    min: z().nonnegative().optional(),
    autoValue: z().optional(),
    clampToMaxTokens: B().optional(),
    missing: W(`type`, [
      H({ type: K(`omit-value`) }),
      H({ type: K(`omit-mode`) }),
      H({ type: K(`fallback`), value: z() })
    ])
  }),
  gl = Is(fl, fl).optional(),
  _l = As([
    H({ operations: V(ml).min(1), effortMap: gl }),
    H({
      operations: V(pl)
        .min(1)
        .refine((e) => e.some((e) => e.value.source === `budget`), {
          message: `reasoning budget mode must contain a budget operation`
        }),
      effortMap: gl,
      budget: hl
    })
  ]),
  vl = H({
    disabled: K(!0).optional(),
    default: _l.optional(),
    off: _l.optional(),
    auto: _l.optional(),
    effort: _l.optional()
  }).refine((e) => e.disabled === !0 || e.default || e.off || e.auto || e.effort, {
    message: `reasoning wire profile must declare a mode or be disabled`
  })
H({ wire: vl, budgetWire: vl.optional(), alwaysOnWire: vl.optional(), betweenToolsWire: vl.optional() })
const yl = J(q),
  bl = G([`global`, `cn`]),
  xl = G([`openai-priority`, `claude-code`]),
  Sl = G([`standard`, `auto`, `fast`, `flex`]),
  Cl = V(Sl)
    .min(1)
    .refine((e) => new Set(e).size === e.length, { message: `service tier options must be unique` })
    .refine((e) => e.includes(`standard`), { message: `service tier options must include standard` }),
  wl = H({
    default: Sl,
    options: Cl,
    wire: H({
      delivery: W(`type`, [
        H({ type: K(`provider-option`), key: I().min(1) }),
        H({ type: K(`request-body`), key: I().min(1) })
      ]),
      values: Is(Sl, I().min(1))
    })
  }).superRefine((e, t) => {
    e.options.includes(e.default) ||
      t.addIssue({ code: `custom`, message: `service tier default must be one of its options`, path: [`default`] })
    for (let n of e.options)
      e.wire.values[n] ||
        t.addIssue({
          code: `custom`,
          message: `service tier option '${n}' must have a wire value`,
          path: [`wire`, `values`, n]
        })
  }),
  Tl = H({
    id: G(J(pc)),
    modelScope: G(J(mc)).default(mc.MODEL_DEPENDENT),
    endpointTypes: X(yc).optional(),
    vendors: X(G(Object.keys(ul))).optional()
  }),
  El = (e) => H({ type: K(e), wire: vl.optional() }),
  Dl = W(`type`, [El(`openai-chat`), El(`openai-responses`), El(`anthropic`), El(`gemini`), El(`ollama`), El(`none`)])
Dl.options.map((e) => e.shape.type.value)
const Ol = H({
    website: H({
      billing: R().optional(),
      official: R().optional(),
      docs: R().optional(),
      apiKey: R().optional(),
      models: R().optional()
    })
  }),
  kl = H({ streamOptions: B().optional(), developerRole: B().optional(), reasoningSummary: B().optional() }),
  Al = H({
    baseUrl: R().optional(),
    modelsApiUrls: H({
      default: R().optional(),
      embedding: R().optional(),
      image: R().optional(),
      reranker: R().optional()
    }).optional(),
    reasoningFormat: Dl.optional(),
    adapterFamily: I().optional(),
    dialect: kl.optional(),
    requestControls: H({ serviceTier: wl.optional() }).optional()
  }),
  jl = H({
    version: Sc,
    providers: X(
      H({
        id: xc,
        presetProviderId: xc.optional(),
        name: I(),
        availableInEditions: X(bl, { min: 1 }).optional(),
        description: I().optional(),
        endpointConfigs: Fs(
          I().refine((e) => yl.includes(e), {
            message: `Invalid endpoint type key, must be one of: ${J(q).join(`, `)}`
          }),
          Al
        ).optional(),
        defaultChatEndpoint: yc.nullable().default(null),
        modelListSource: G([`api`, `registry`]).default(`api`),
        supplementModelsFromRegistry: B().optional(),
        modelResolution: W(`source`, [
          H({ source: K(`catalog`) }),
          H({
            source: K(`provider`),
            defaults: cl
              .pick({
                capabilities: !0,
                inputModalities: !0,
                outputModalities: !0,
                endpointTypes: !0,
                imageGeneration: !0
              })
              .required({ capabilities: !0, inputModalities: !0, outputModalities: !0, endpointTypes: !0 })
              .extend({ supportsStreaming: B() })
          })
        ]).optional(),
        authMethods: X(G([`api-key`, `oauth`, `external-cli`])).optional(),
        authOptional: B().default(!1),
        serverTools: X(Tl).default([]),
        reportsActualCost: B().default(!1),
        reportedCostCurrency: wc,
        fastMode: H({ transport: xl, serviceTier: I().optional() }).optional(),
        metadata: Tc.and(Ol)
      }).refine((e) => (e.endpointConfigs && e.defaultChatEndpoint ? e.defaultChatEndpoint in e.endpointConfigs : !0), {
        message: `defaultChatEndpoint must exist as a key in endpointConfigs`
      })
    )
  }),
  Ml = H({ add: X(Mc).optional(), remove: X(Mc).optional(), force: X(Mc).optional() }),
  Nl = G([
    q.OPENAI_RESPONSES,
    q.OPENAI_CHAT_COMPLETIONS,
    q.ANTHROPIC_MESSAGES,
    q.GOOGLE_GENERATE_CONTENT,
    q.OLLAMA_CHAT,
    q.OLLAMA_GENERATE,
    q.OPENAI_TEXT_COMPLETIONS
  ]),
  Pl = H({ support: Rc.optional(), wire: vl.optional() }).refine((e) => e.support || e.wire, {
    message: `provider-model reasoning contract must declare support or wire`
  }),
  Fl = H({
    providerId: xc,
    modelId: bc,
    apiModelId: I().optional(),
    modelVariants: V(I().min(1)).optional(),
    capabilities: Ml.optional(),
    limits: H({
      contextWindow: z().optional(),
      maxOutputTokens: z().optional(),
      maxInputTokens: z().optional()
    }).optional(),
    pricing: sl.optional(),
    reasoningContracts: Is(Nl, Pl).optional(),
    supportsFastMode: B().optional(),
    requestControls: H({ serviceTier: H({ options: Cl }).optional() }).optional(),
    parameterSupport: rl.partial().optional(),
    endpointTypes: X(yc).optional(),
    inputModalities: X(jc).optional(),
    outputModalities: X(jc).optional(),
    name: I().optional(),
    description: I().optional(),
    family: I().optional(),
    ownedBy: I().optional(),
    imageGeneration: tl.optional(),
    disabled: B().optional(),
    replaceWith: bc.optional(),
    reason: I().optional()
  }),
  Il = H({ version: Sc, overrides: X(Fl) })
function Ll(e, t) {
  return t === null
    ? null
    : {
        ...e,
        ...t,
        supports: { ...e?.supports, ...t.supports },
        inputs: { ...e?.inputs, ...t.inputs, images: { ...e?.inputs?.images, ...t.inputs?.images } }
      }
}
function Rl(e, t) {
  let n = e?.imageGeneration,
    r = t?.imageGeneration
  if (r === void 0) return n
  if (n === void 0) {
    let e = nl.parse({ ...r, supports: {}, protocol: r.protocol ?? void 0 })
    return nl.parse({ ...e, ...el(e, r) })
  }
  let i = el(n, r),
    a = { ...n.operations }
  for (let e of zc.options) {
    let t = r.operations?.[e]
    t !== void 0 && (a[e] = Ll(a[e], t))
  }
  return nl.parse({
    ...i,
    withImages: r.withImages === void 0 ? n.withImages : Ll(n.withImages, r.withImages),
    operations: a
  })
}
function zl(e, t) {
  let n = new Map(e.map((e) => [e.id, e]))
  for (let e of t)
    try {
      Rl(n.get(e.modelId) ?? null, e)
    } catch (t) {
      let n = t instanceof Error ? t.message : String(t)
      throw Error(`Invalid image capability for ${e.providerId}/${e.modelId}: ${n}`, { cause: t })
    }
}
const Bl = {
    'models.json': ll.extend({ models: V(cl.pick({ imageGeneration: !0 }).loose()) }).transform((e) => ll.parse(e)),
    'providers.json': jl,
    'provider-models.json': Il.extend({ overrides: V(Fl.pick({ imageGeneration: !0 }).loose()) }).transform((e) =>
      Il.parse(e)
    )
  },
  Vl = 5
function Hl(e) {
  return e && typeof e == `object` && `issues` in e
    ? JSON.stringify(e.issues)
    : e instanceof Error
      ? e.message
      : String(e)
}
function Ul(e, t) {
  Bl[e].parse(t)
}
function Wl(n) {
  function r(r, i) {
    try {
      return i.parse(JSON.parse(e(t.join(n, r), `utf8`)))
    } catch (e) {
      throw Error(`${r} is not compatible with registry schema v5: ${Hl(e)}`)
    }
  }
  let { models: i } = r(`models.json`, Bl[`models.json`])
  r(`providers.json`, Bl[`providers.json`])
  let { overrides: a } = r(`provider-models.json`, Bl[`provider-models.json`])
  zl(i, a)
}
if (process.argv[1] && t.resolve(process.argv[1]) === n(import.meta.url)) {
  let e = process.argv[2]
  if (!e) (console.error(`Usage: node vN-validator.mjs <catalog-data-directory>`), (process.exitCode = 1))
  else
    try {
      ;(Wl(t.resolve(e)), console.log(`Catalog is compatible with frozen registry schema v5`))
    } catch (e) {
      ;(console.error(e instanceof Error ? e.message : e), (process.exitCode = 1))
    }
}
export { Vl as schemaVersion, Wl as validateCatalogDirectory, Ul as validateCatalogFile }
