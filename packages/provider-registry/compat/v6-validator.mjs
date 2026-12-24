/* eslint-disable */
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
  return e.map((e) => le(e)).join(t)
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
function h(e, t, n, r) {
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
function te(e, t) {
  for (let n of Reflect.ownKeys(t)) {
    let r = Object.getOwnPropertyDescriptor(t, n)
    r.enumerable && (r.get ? m(e, n, () => t[n]) : ee(e, n, r.value))
  }
}
function g(...e) {
  let t = {}
  for (let n of e) {
    let e = Object.getOwnPropertyDescriptors(n)
    Object.assign(t, e)
  }
  return Object.defineProperties({}, t)
}
function ne(e) {
  return JSON.stringify(e)
}
function re(e) {
  return e
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, ``)
    .replace(/[\s_-]+/g, `-`)
    .replace(/^-+|-+$/g, ``)
}
const ie = `captureStackTrace` in Error ? Error.captureStackTrace : (...e) => {}
function ae(e) {
  return typeof e == `object` && !!e && !Array.isArray(e)
}
const oe = /* @__PURE__*/ s(() => {
  if (O.jitless || (typeof navigator < `u` && navigator?.userAgent?.includes(`Cloudflare`))) return !1
  try {
    return (Function(``), !0)
  } catch {
    return !1
  }
})
function _(e) {
  if (ae(e) === !1) return !1
  let t = e.constructor
  if (t === void 0 || typeof t != `function`) return !0
  let n = t.prototype
  return ae(n) !== !1 && Object.prototype.hasOwnProperty.call(n, `isPrototypeOf`) !== !1
}
function se(e) {
  return _(e) ? { ...e } : Array.isArray(e) ? [...e] : e instanceof Map ? new Map(e) : e instanceof Set ? new Set(e) : e
}
const ce = /* @__PURE__*/ new Set([`string`, `number`, `symbol`])
function v(e) {
  return e.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`)
}
function y(e, t, n) {
  let r = new e._zod.constr(t ?? e._zod.def)
  return ((!t || n?.parent) && (r._zod.parent = e), r)
}
function b(e) {
  let t = e
  if (!t) return {}
  if (typeof t == `string`) return { error: () => t }
  if (t?.message !== void 0) {
    if (t?.error !== void 0) throw Error('Cannot specify both `message` and `error` params')
    t.error = t.message
  }
  return (delete t.message, typeof t.error == `string` ? { ...t, error: () => t.error } : t)
}
function le(e) {
  return typeof e == `bigint` ? e.toString() + `n` : typeof e == `string` ? `"${e}"` : `${e}`
}
function ue(e) {
  return Object.keys(e).filter((t) => e[t]._zod.optin !== void 0 && e[t]._zod.optout === `optional`)
}
const de = {
    safeint: [-(2 ** 53 - 1), 2 ** 53 - 1],
    int32: [-0x80000000, 0x7fffffff],
    uint32: [0, 0xffffffff],
    float32: [-34028234663852886e22, 34028234663852886e22],
    float64: [-Number.MAX_VALUE, Number.MAX_VALUE]
  },
  fe = {
    int64: [/* @__PURE__*/ BigInt(`-9223372036854775808`), /* @__PURE__*/ BigInt(`9223372036854775807`)],
    uint64: [/* @__PURE__*/ BigInt(0), /* @__PURE__*/ BigInt(`18446744073709551615`)]
  }
function pe(e, t) {
  let n = e._zod.def,
    r = n.checks
  if (r && r.length > 0) throw Error(`.pick() cannot be used on object schemas containing refinements`)
  let i = {}
  return (h(i, e, me(e, t)), y(e, g(n, { shape: i, checks: [] })))
}
function me(e, t) {
  let n = p(e),
    r = []
  for (let e of Reflect.ownKeys(t)) {
    if (!Object.getOwnPropertyDescriptor(n, e)?.enumerable) throw Error(`Unrecognized key: "${String(e)}"`)
    t[e] && r.push(e)
  }
  return r
}
function he(e, t) {
  let n = e._zod.def,
    r = n.checks
  if (r && r.length > 0) throw Error(`.omit() cannot be used on object schemas containing refinements`)
  let i = new Set(me(e, t)),
    a = {}
  return (
    h(
      a,
      e,
      Reflect.ownKeys(p(e)).filter((e) => !i.has(e))
    ),
    y(e, g(n, { shape: a, checks: [] }))
  )
}
function ge(e, t) {
  if (!_(t)) throw Error(`Invalid input to extend: expected a plain object`)
  let n = e._zod.def.checks
  if (n && n.length > 0) {
    let n = p(e)
    for (let e of Reflect.ownKeys(t))
      if (Object.getOwnPropertyDescriptor(n, e) !== void 0)
        throw Error('Cannot overwrite keys on object schemas containing refinements. Use `.safeExtend()` instead.')
  }
  return y(e, g(e._zod.def, { shape: _e(e, t) }))
}
function _e(e, t) {
  let n = {}
  return (h(n, e, Reflect.ownKeys(p(e))), te(n, t), n)
}
function ve(e, t) {
  if (!_(t)) throw Error(`Invalid input to safeExtend: expected a plain object`)
  return y(e, g(e._zod.def, { shape: _e(e, t) }))
}
function ye(e, t) {
  if (!t?._zod?.def)
    throw Error('Invalid input to merge: expected an object schema. To merge a plain shape, use `.extend()`.')
  if (e._zod.def.checks?.length)
    throw Error(`.merge() cannot be used on object schemas containing refinements. Use .safeExtend() instead.`)
  let n = {}
  return (
    h(n, e, Reflect.ownKeys(p(e))),
    h(n, t, Reflect.ownKeys(p(t))),
    y(
      e,
      g(e._zod.def, {
        shape: n,
        get catchall() {
          return t._zod.def.catchall
        },
        checks: t._zod.def.checks ?? []
      })
    )
  )
}
function be(e, t, n, r = `partial`) {
  let i = t._zod.def.checks
  if (i && i.length > 0) throw Error(`.${r}() cannot be used on object schemas containing refinements`)
  let a = n ? new Set(me(t, n)) : void 0,
    o = {}
  return (
    h(o, t, Reflect.ownKeys(p(t)), e && ((t, n) => (a && !a.has(n) ? t : new e({ type: `optional`, innerType: t })))),
    y(t, g(t._zod.def, { shape: o, checks: [] }))
  )
}
function xe(e, t, n) {
  let r = n ? new Set(me(t, n)) : void 0,
    i = {}
  return (
    h(i, t, Reflect.ownKeys(p(t)), (t, n) => (r && !r.has(n) ? t : new e({ type: `nonoptional`, innerType: t }))),
    y(t, g(t._zod.def, { shape: i }))
  )
}
function x(e, t = 0) {
  if (e.aborted === !0) return !0
  for (let n = t; n < e.issues.length; n++) if (e.issues[n]?.continue !== !0) return !0
  return !1
}
function Se(e, t = 0) {
  if (e.aborted === !0) return !0
  for (let n = t; n < e.issues.length; n++) if (e.issues[n]?.continue === !1) return !0
  return !1
}
function S(e, t) {
  return t.map((t) => {
    var n
    return ((n = t).path ?? (n.path = []), t.path.unshift(e), t)
  })
}
function Ce(e) {
  return typeof e == `string` ? e : e?.message
}
function we(e) {
  let t = []
  for (let n of e ?? []) {
    let e = n._zod.def
    if (!/_(length|size)$|_equals$/.test(e.check)) break
    let r = e.maximum ?? e.length ?? e.size
    r >= 0 && t.push([r, n])
  }
  return t
}
function Te(e, t, n) {
  var r
  for (let i = t; i < e.length; i++) (r = e[i]).schema ?? (r.schema = n)
}
function C(e, t, n) {
  var r
  let i = e.inst?._zod?.traits
  i?.has(`$ZodType`) && (i.has(`$ZodCheck`) ? ((r = e).schema ?? (r.schema = e.inst)) : (e.schema = e.inst))
  let a = e.schema === e.inst ? void 0 : e.schema?._zod.def?.error,
    o = e.message
      ? e.message
      : (Ce(e.inst?._zod.def?.error?.(e)) ??
        Ce(a?.(e)) ??
        Ce(t?.error?.(e)) ??
        Ce(n.customError?.(e)) ??
        Ce(n.localeError?.(e)) ??
        `Invalid input`),
    s = {}
  for (let t of Object.keys(e))
    t !== `inst` && t !== `schema` && t !== `continue` && t !== `input` && t !== `__proto__` && (s[t] = e[t])
  return ((s.path ??= []), (s.message = o), t?.reportInput && (s.input = e.input), s)
}
const Ee = /[\uD800-\uDBFF]/
function De(e) {
  let t = e.length
  if (!Ee.test(e)) return t
  let n = t
  for (let r = 0; r < t - 1; r++)
    (e.charCodeAt(r) & 64512) == 55296 && (e.charCodeAt(r + 1) & 64512) == 56320 && (n--, r++)
  return n
}
function Oe(e) {
  return Array.isArray(e) ? `array` : typeof e == `string` ? `string` : `unknown`
}
function ke(e) {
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
function Ae(...e) {
  let [t, n, r] = e
  return typeof t == `string` ? { message: t, code: `custom`, input: n, inst: r } : { ...t }
}
function je(e, t) {
  for (let n in t) {
    let r = Object.getOwnPropertyDescriptor(t, n)
    r.get ? Object.defineProperty(e, n, { ...r, enumerable: !1 }) : Pe(e, n, r.value)
  }
}
function w(e, t, n, r = !0) {
  return (Object.defineProperty(e, t, { configurable: !0, writable: !0, enumerable: r, value: n }), n)
}
function Me(e, t, n) {
  return w(e, t, n, !1)
} /* @__NO_SIDE_EFFECTS__ */
function Ne(e, t) {
  for (let n in e) {
    let r = e[n]
    Object.defineProperty(t, n, {
      configurable: !0,
      enumerable: !0,
      get() {
        return w(this, n, r(this))
      },
      set(e) {
        w(this, n, e)
      }
    })
  }
  return t
}
function Pe(e, t, n) {
  Object.defineProperty(e, t, {
    configurable: !0,
    get() {
      return this == null ? n : w(this, t, n.bind(this))
    },
    set(e) {
      w(this, t, e)
    }
  })
}
function Fe(e, t) {
  let n = Object.getPrototypeOf(e)
  return t in n ? void 0 : n
}
let Ie,
  Le = !1
const Re = {
  configurable: !0,
  get() {
    Le = !0
  }
}
function T(e, t, n) {
  let r = Object.getPrototypeOf(e._zod)
  t in r && Ie !== e._zod
    ? (Ie = void 0)
    : ((Ie = e._zod),
      Object.defineProperty(r, t, {
        configurable: !0,
        get() {
          Object.defineProperty(this, t, Re)
          let e = Le
          Le = !1
          try {
            let r = n(this)
            return (
              Le ? delete this[t] : Object.defineProperty(this, t, { configurable: !0, writable: !0, value: r }),
              (Le ||= e),
              r
            )
          } catch (n) {
            throw (delete this[t], (Le ||= e), n)
          }
        },
        set(e) {
          Object.defineProperty(this, t, { configurable: !0, writable: !0, value: e })
        }
      }))
}
function ze(e, t, n, r) {
  let i = Fe(e, t)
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
function Be(e) {
  let t = () => e
  return ((t[`~constantCatch`] = !0), t)
}
var Ve
const He = /*@__PURE__*/ Object.freeze({ status: `aborted` }),
  Ue = { value: void 0, enumerable: !1 }
let We = `captureStackTrace` in Error ? Error : null
function Ge(e) {
  let t = We
  if (t) {
    let n = t.stackTraceLimit
    if (typeof n == `number`) {
      try {
        t.stackTraceLimit = 0
      } catch {
        return ((We = null), new e())
      }
      try {
        return new e()
      } finally {
        t.stackTraceLimit = n
      }
    }
  }
  return new e()
} /* @__NO_SIDE_EFFECTS__ */
function E(e, t, n, r) {
  let i = {}
  function a(e) {
    ;((this.def = e), (this.constr = d), (this.traits = /* @__PURE__ */ new Set()))
  }
  a.prototype = i
  let o = n,
    s = o && /* @__PURE__ */ new WeakSet()
  function c(n, r) {
    if (!n._zod) {
      Ue.value = new a(r)
      try {
        Object.defineProperty(n, '_zod', Ue)
      } finally {
        Ue.value = void 0
      }
    } else if (n._zod.traits.has(e)) return
    if ((n._zod.traits.add(e), t(n, r), s)) {
      let e = Object.getPrototypeOf(n),
        t = n._zod.constr.prototype,
        r = e
      for (; r && r !== t;) r = Object.getPrototypeOf(r)
      let i = r ?? e
      s.has(i) || (s.add(i), je(i, o))
    }
    let i = d.prototype
    for (let e in i) Object.prototype.hasOwnProperty.call(i, e) && (e in n || (n[e] = i[e].bind(n)))
  }
  let l = r?.Parent ?? Object
  class u extends l {}
  Object.defineProperty(u, 'name', { value: e })
  function d(e) {
    let t = r?.Parent ? Ge(u) : this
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
var D = class extends Error {
    constructor() {
      super(`Encountered Promise during synchronous parse. Use .parseAsync() instead.`)
    }
  },
  Ke = class extends Error {
    constructor(e) {
      ;(super(`Encountered unidirectional transform during encode: ${e}`), (this.name = `ZodEncodeError`))
    }
  }
;(Ve = globalThis).__zod_globalConfig ?? (Ve.__zod_globalConfig = {})
const O = globalThis.__zod_globalConfig
function k(e) {
  return (e && Object.assign(O, e), O)
}
function qe() {
  let e = this._zod
  return ((e.message ??= JSON.stringify(e.def, a, 2)), e.message)
}
function Je(e) {
  this._zod.message = e
}
const Ye = { get: qe, set: Je, enumerable: !0, configurable: !0 },
  Xe = { value: void 0, enumerable: !1 },
  Ze = /* @__PURE__ */ new WeakSet([Object.prototype, Error.prototype]),
  Qe = /* @__PURE__ */ E(`$ZodError`, (e, t) => {
    ;((e.name = `$ZodError`),
      (Xe.value = t),
      Object.defineProperty(e, 'issues', Xe),
      (Xe.value = void 0),
      Object.defineProperty(e, 'message', Ye))
    let n = Object.getPrototypeOf(e)
    Ze.has(n) ||
      (Ze.add(n),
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
  })
function $e(e, t, n) {
  return (
    Object.prototype.hasOwnProperty.call(e, t) ||
      (t === `__proto__`
        ? Object.defineProperty(e, t, { value: n(), writable: !0, enumerable: !0, configurable: !0 })
        : (e[t] = n())),
    e[t]
  )
}
function et(e, t = (e) => e.message) {
  let n = {},
    r = []
  for (let i of e.issues) i.path.length > 0 ? $e(n, i.path[0], () => []).push(t(i)) : r.push(t(i))
  return { formErrors: r, fieldErrors: n }
}
function tt(e, t = (e) => e.message) {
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
function nt(e, t) {
  return { callee: t?.callee ?? e, Err: t?.Err }
}
const rt = (e) => {
    let t = (n, r, i, a) => {
      let o = i ? { ...i, async: !1 } : { async: !1 },
        s = n._zod.run({ value: r, issues: [] }, o)
      if (s instanceof Promise) throw new D()
      if (s.issues.length) {
        let n = new (a?.Err ?? e)(s.issues.map((e) => C(e, o, k())))
        throw (ie(n, a?.callee ?? t), n)
      }
      return s.value
    }
    return t
  },
  it = (e) => {
    let t = async (n, r, i, a) => {
      let o = i ? { ...i, async: !0 } : { async: !0 },
        s = n._zod.run({ value: r, issues: [] }, o)
      if ((s instanceof Promise && (s = await s), s.issues.length)) {
        let n = new (a?.Err ?? e)(s.issues.map((e) => C(e, o, k())))
        throw (ie(n, a?.callee ?? t), n)
      }
      return s.value
    }
    return t
  },
  at = (e) => (t, n, r) => {
    let i = r ? { ...r, async: !1 } : { async: !1 },
      a = t._zod.run({ value: n, issues: [] }, i)
    if (a instanceof Promise) throw new D()
    return a.issues.length ? ot(e, a.issues, i) : { success: !0, data: a.value }
  }
function ot(e, t, n) {
  let r
  return {
    success: !1,
    get error() {
      return (r || ((r = new e(t.map((e) => C(e, n, k())))), (t = void 0), (n = void 0)), r)
    },
    set error(e) {
      ;((r = e), (t = void 0), (n = void 0))
    }
  }
}
const st = (e) => async (t, n, r) => {
    let i = r ? { ...r, async: !0 } : { async: !0 },
      a = t._zod.run({ value: n, issues: [] }, i)
    return (
      a instanceof Promise && (a = await a), a.issues.length ? ot(e, a.issues, i) : { success: !0, data: a.value }
    )
  },
  ct = /* @__PURE__ */ Symbol.for(`zod.compile.invalid`),
  lt = /* @__PURE__ */ Symbol.for(`zod.compile.fallback`),
  ut = (e, t, n) => {
    let r = e._zod.bag.validator
    if (r !== void 0) {
      if (r(t) !== ct) return !0
      if (r.definite === !0 && n === void 0) return !1
    }
    return dt(e, t, n)
  }
function dt(e, t, n) {
  let r = n ? { ...n, async: !1, abortEarly: !0 } : { async: !1, abortEarly: !0 },
    i = e._zod.bag.fallbackRun,
    a
  if (
    (i ? ((r[lt] = !0), (a = i({ value: t, issues: [] }, r))) : (a = e._zod.run({ value: t, issues: [] }, r)),
    a instanceof Promise)
  )
    throw new D()
  return a.issues.length === 0
}
const ft = async (e, t, n) => {
    let r = n ? { ...n, async: !0, abortEarly: !0 } : { async: !0, abortEarly: !0 },
      i = e._zod.run({ value: t, issues: [] }, r)
    return (i instanceof Promise && (i = await i), i.issues.length === 0)
  },
  pt = (e) => {
    let t = rt(e),
      n = (e, r, i, a) => {
        let o = i ? { ...i, direction: `backward` } : { direction: `backward` }
        return t(e, r, o, nt(n, a))
      }
    return n
  },
  mt = (e) => {
    let t = rt(e),
      n = (e, r, i, a) => t(e, r, i, nt(n, a))
    return n
  },
  ht = (e) => {
    let t = it(e),
      n = async (e, r, i, a) => {
        let o = i ? { ...i, direction: `backward` } : { direction: `backward` }
        return await t(e, r, o, nt(n, a))
      }
    return n
  },
  gt = (e) => {
    let t = it(e),
      n = async (e, r, i, a) => await t(e, r, i, nt(n, a))
    return n
  },
  _t = (e) => (t, n, r) => {
    let i = r ? { ...r, direction: `backward` } : { direction: `backward` }
    return at(e)(t, n, i)
  },
  vt = (e) => (t, n, r) => at(e)(t, n, r),
  yt = (e) => async (t, n, r) => {
    let i = r ? { ...r, direction: `backward` } : { direction: `backward` }
    return st(e)(t, n, i)
  },
  bt = (e) => async (t, n, r) => st(e)(t, n, r),
  xt = /^[cC][0-9a-z]{6,}$/,
  St = /^[0-9a-z]+$/,
  Ct = /^[0-7][0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{25}$/,
  wt = /^[0-9a-vA-V]{20}$/,
  Tt = /^[A-Za-z0-9]{27}$/,
  Et = /^[a-zA-Z0-9_-]{21}$/
function Dt(e) {
  return RegExp(`^[a-zA-Z0-9_-]{${e}}$`)
}
const Ot = /^P(?:(\d+W)|(?!.*W)(?=\d|T\d)(\d+Y)?(\d+M)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+([.,]\d+)?S)?)?)$/,
  kt = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/,
  At = (e) =>
    e
      ? RegExp(`^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-${e}[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})$`)
      : /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/,
  jt = /^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/
function Mt() {
  return /* @__PURE__ */ RegExp(
    `^(?=[\\s\\S]*[\\p{Extended_Pictographic}\\p{Regional_Indicator}\\u20E3])[\\p{Extended_Pictographic}\\p{Emoji_Component}]+$`,
    `u`
  )
}
const Nt =
    /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/,
  Pt =
    /^(([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:))$/,
  Ft =
    /^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\/([0-9]|[1-2][0-9]|3[0-2])$/,
  It =
    /^(([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:))\/(12[0-8]|1[01][0-9]|[1-9]?[0-9])$/,
  Lt = /^$|^(?:[0-9a-zA-Z+/]{4})*(?:(?:[0-9a-zA-Z+/]{2}==)|(?:[0-9a-zA-Z+/]{3}=))?$/,
  Rt = /^(?:[A-Za-z0-9_-]{4})*(?:[A-Za-z0-9_-]{2,3})?$/,
  zt = /^https?$/,
  Bt = /^\+[1-9]\d{6,14}$/,
  Vt = `(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))`
function Ht(e) {
  return RegExp(`^${e}$`)
}
const Ut = /*@__PURE__*/ Ht(Vt)
function Wt(e) {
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
function Gt(e) {
  return RegExp(`^${Wt(e)}$`)
}
function Kt(e) {
  let t = [`Z`]
  e.offset && t.push(`([+-](?:[01]\\d|2[0-3]):[0-5]\\d)`)
  let n = `${Wt({ precision: e.precision, seconds: !0 })}(?:${t.join(`|`)})`,
    r = e.local ? `${n}|${Wt({ precision: e.precision })}` : n
  return RegExp(`^${Vt}T(?:${r})$`)
}
const qt = /^[\s\S]{0,}$/,
  Jt = /^-?\d+$/,
  Yt = /^-?\d+(?:\.\d+)?$/,
  Xt = /^(?:true|false)$/i,
  Zt = /^[^A-Z]*$/,
  Qt = /^[^a-z]*$/,
  A = /*@__PURE__*/ E(`$ZodCheck`, (e, t) => {
    var n
    ;((e._zod ??= {}), (e._zod.def = t), (n = e._zod).onattach ?? (n.onattach = []))
  }),
  $t = (e) => {
    let t = e.value
    return !c(t) && t.length !== void 0
  },
  en = { number: `number`, bigint: `bigint`, object: `date` },
  tn = /*@__PURE__*/ E(`$ZodCheckLessThan`, (e, t) => {
    A.init(e, t)
    let n = en[typeof t.value]
    e._zod.check = (r) => {
      ;(t.inclusive ? r.value <= t.value : r.value < t.value) ||
        r.issues.push({
          origin: en[typeof r.value] ?? n,
          code: `too_big`,
          maximum: typeof t.value == `object` ? t.value.getTime() : t.value,
          input: r.value,
          inclusive: t.inclusive,
          inst: e,
          continue: !t.abort
        })
    }
  }),
  nn = /*@__PURE__*/ E(`$ZodCheckGreaterThan`, (e, t) => {
    A.init(e, t)
    let n = en[typeof t.value]
    e._zod.check = (r) => {
      ;(t.inclusive ? r.value >= t.value : r.value > t.value) ||
        r.issues.push({
          origin: en[typeof r.value] ?? n,
          code: `too_small`,
          minimum: typeof t.value == `object` ? t.value.getTime() : t.value,
          input: r.value,
          inclusive: t.inclusive,
          inst: e,
          continue: !t.abort
        })
    }
  }),
  rn = /*@__PURE__*/ E(`$ZodCheckMultipleOf`, (e, t) => {
    ;(A.init(e, t),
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
  an = /*@__PURE__*/ E(`$ZodCheckNumberFormat`, (e, t) => {
    ;(A.init(e, t), (t.format = t.format || `float64`))
    let n = t.format?.includes(`int`),
      r = n ? `int` : `number`,
      [i, a] = de[t.format]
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
  on = /*@__PURE__*/ E(`$ZodCheckMaxLength`, (e, t) => {
    var n
    ;(A.init(e, t),
      (n = e._zod.def).when ?? (n.when = $t),
      (e._zod.check = (n) => {
        let r = n.value,
          i = r.length
        if ((typeof r == `string` && i > t.maximum ? De(r) : i) <= t.maximum) return
        let a = Oe(r)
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
  sn = /*@__PURE__*/ E(`$ZodCheckMinLength`, (e, t) => {
    var n
    ;(A.init(e, t),
      (n = e._zod.def).when ?? (n.when = $t),
      (e._zod.check = (n) => {
        let r = n.value,
          i = r.length
        if ((typeof r == `string` && i >= t.minimum && i < t.minimum * 2 ? De(r) : i) >= t.minimum) return
        let a = Oe(r)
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
  cn = /*@__PURE__*/ E(`$ZodCheckLengthEquals`, (e, t) => {
    var n
    ;(A.init(e, t),
      (n = e._zod.def).when ?? (n.when = $t),
      (e._zod.check = (n) => {
        let r = n.value,
          i = r.length,
          a = typeof r == `string` && i >= t.length && i <= t.length * 2 ? De(r) : i
        if (a === t.length) return
        let o = Oe(r),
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
  ln = /*@__PURE__*/ E(`$ZodCheckStringFormat`, (e, t) => {
    var n, r
    ;(A.init(e, t),
      t.pattern
        ? ((n = e._zod).check ??
          (n.check = (n) => {
            ;((t.pattern.lastIndex = 0),
              t.pattern.test(n.value) ||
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
  un = /*@__PURE__*/ E(`$ZodCheckRegex`, (e, t) => {
    ;(ln.init(e, t),
      (e._zod.check = (n) => {
        ;((t.pattern.lastIndex = 0),
          t.pattern.test(n.value) ||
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
  dn = /*@__PURE__*/ E(`$ZodCheckLowerCase`, (e, t) => {
    ;((t.pattern ??= Zt), ln.init(e, t))
  }),
  fn = /*@__PURE__*/ E(`$ZodCheckUpperCase`, (e, t) => {
    ;((t.pattern ??= Qt), ln.init(e, t))
  }),
  pn = /*@__PURE__*/ E(`$ZodCheckIncludes`, (e, t) => {
    A.init(e, t)
    let n = v(t.includes)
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
  mn = /*@__PURE__*/ E(`$ZodCheckStartsWith`, (e, t) => {
    A.init(e, t)
    let n = RegExp(`^${v(t.prefix)}.*`)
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
  hn = /*@__PURE__*/ E(`$ZodCheckEndsWith`, (e, t) => {
    A.init(e, t)
    let n = RegExp(`.*${v(t.suffix)}$`)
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
  gn = /*@__PURE__*/ E(`$ZodCheckOverwrite`, (e, t) => {
    ;(A.init(e, t),
      (e._zod.check = (e) => {
        e.value = t.tx(e.value)
      }))
  })
var _n = class {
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
const vn = { major: 4, minor: 6, patch: 6 },
  j = /*@__PURE__*/ E(
    `$ZodType`,
    (e, t) => {
      var n
      ;((e ??= {}), (e._zod.def = t), (e._zod.bag = e._zod.bag || {}), (e._zod.version = vn))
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
            let i = x(t),
              a
            for (let o of n) {
              if (o._zod.def.when) {
                if (Se(t) || !o._zod.def.when(t)) continue
              } else if (i) continue
              let n = t.issues.length,
                s = o._zod.check(t)
              if (s instanceof Promise && r?.async === !1) throw new D()
              if (a || s instanceof Promise)
                a = (a ?? Promise.resolve()).then(async () => {
                  ;(await s, t.issues.length !== n && (Te(t.issues, n, e), (i ||= x(t, n))))
                })
              else {
                if (t.issues.length === n) continue
                ;(Te(t.issues, n, e), (i ||= x(t, n)))
              }
            }
            return a ? a.then(() => t) : t
          },
          n = (n, r, a) => {
            if (x(n)) return ((n.aborted = !0), n)
            let o = t(r, i, a)
            if (o instanceof Promise) {
              if (a.async === !1) throw new D()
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
            if (a.async === !1) throw new D()
            return o.then((e) => t(e, i, a))
          }
          return t(o, i, a)
        }
      }
    },
    {
      get '~standard'() {
        return Me(this, `~standard`, xn(this))
      },
      set '~standard'(e) {
        w(this, `~standard`, e)
      }
    }
  ),
  yn = (e, t) => (e.issues.length ? { issues: e.issues.map((e) => C(e, t, k())) } : { value: e.value })
async function bn(e, t) {
  let n = { async: !0 }
  return yn(await e._zod.run({ value: t, issues: [] }, n), n)
}
function xn(e) {
  return {
    validate: (t) => {
      let n = { async: !1 }
      try {
        let r = e._zod.run({ value: t, issues: [] }, n)
        if (!(r instanceof Promise)) return yn(r, n)
      } catch {}
      return bn(e, t)
    },
    vendor: `zod`,
    version: 1
  }
}
const Sn = /*@__PURE__*/ E(`$ZodString`, (e, t) => {
    ;(j.init(e, t),
      (e._zod.pattern = t.pattern ?? qt),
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
  M = /*@__PURE__*/ E(`$ZodStringFormat`, (e, t) => {
    ;(ln.init(e, t), Sn.init(e, t))
  }),
  Cn = /*@__PURE__*/ E(`$ZodGUID`, (e, t) => {
    ;((t.pattern ??= kt), M.init(e, t))
  }),
  wn = /*@__PURE__*/ E(`$ZodUUID`, (e, t) => {
    if (t.version) {
      let e = { v1: 1, v2: 2, v3: 3, v4: 4, v5: 5, v6: 6, v7: 7, v8: 8 }[t.version]
      if (e === void 0) throw Error(`Invalid UUID version: "${t.version}"`)
      t.pattern ??= At(e)
    } else t.pattern ??= At()
    M.init(e, t)
  }),
  Tn = /*@__PURE__*/ E(`$ZodEmail`, (e, t) => {
    ;((t.pattern ??= jt), M.init(e, t))
  })
function En(e) {
  try {
    return typeof URL < `u` && typeof URL.canParse == `function` ? URL.canParse(e) : (new URL(e), !0)
  } catch {
    return !1
  }
}
function Dn(e, t) {
  return !(`normalize` in t) && !(`hostname` in t) && !(`protocol` in t) ? En(e) || 2 : On(e, t)
}
function On(e, t) {
  if (!t.normalize && t.protocol?.source === zt.source && !/^https?:\/\//i.test(e)) return 1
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
const kn = /[\t\n\r]/g
function An(e) {
  return e.replace(kn, ``)
}
function jn(e, t) {
  return ((t.lastIndex = 0), t.test(e.hostname))
}
function Mn(e, t) {
  return ((t.lastIndex = 0), t.test(e.protocol.endsWith(`:`) ? e.protocol.slice(0, -1) : e.protocol))
}
const Nn = /*@__PURE__*/ E(`$ZodURL`, (e, t) => {
    ;(M.init(e, t),
      (e._zod.check = (n) => {
        try {
          let r = n.value.trim(),
            i = Dn(r, t)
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
            n.value = An(r)
            return
          }
          ;(t.hostname &&
            !jn(i, t.hostname) &&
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
              !Mn(i, t.protocol) &&
              n.issues.push({
                code: `invalid_format`,
                format: `url`,
                note: `Invalid protocol`,
                pattern: t.protocol.source,
                input: n.value,
                inst: e,
                continue: !t.abort
              }),
            (n.value = t.normalize ? i.href : An(r)))
          return
        } catch {
          n.issues.push({ code: `invalid_format`, format: `url`, input: n.value, inst: e, continue: !t.abort })
        }
      }))
  }),
  Pn = /*@__PURE__*/ E(`$ZodEmoji`, (e, t) => {
    ;((t.pattern ??= Mt()), M.init(e, t))
  }),
  Fn = /*@__PURE__*/ E(`$ZodNanoID`, (e, t) => {
    if (t.length !== void 0 && (!Number.isInteger(t.length) || t.length < 1))
      throw Error(`Invalid nanoid length: ${t.length}`)
    ;((t.pattern ??= t.length === void 0 ? Et : Dt(t.length)), M.init(e, t))
  }),
  In = /*@__PURE__*/ E(`$ZodCUID`, (e, t) => {
    ;((t.pattern ??= xt), M.init(e, t))
  }),
  Ln = /*@__PURE__*/ E(`$ZodCUID2`, (e, t) => {
    ;((t.pattern ??= St), M.init(e, t))
  }),
  Rn = /*@__PURE__*/ E(`$ZodULID`, (e, t) => {
    ;((t.pattern ??= Ct), M.init(e, t))
  }),
  zn = /*@__PURE__*/ E(`$ZodXID`, (e, t) => {
    ;((t.pattern ??= wt), M.init(e, t))
  }),
  Bn = /*@__PURE__*/ E(`$ZodKSUID`, (e, t) => {
    ;((t.pattern ??= Tt), M.init(e, t))
  }),
  Vn = /*@__PURE__*/ E(`$ZodISODateTime`, (e, t) => {
    ;((t.pattern ??= Kt(t)), M.init(e, t))
  }),
  Hn = /*@__PURE__*/ E(`$ZodISODate`, (e, t) => {
    ;((t.pattern ??= Ut), M.init(e, t))
  }),
  Un = /*@__PURE__*/ E(`$ZodISOTime`, (e, t) => {
    ;((t.pattern ??= Gt(t)), M.init(e, t))
  }),
  Wn = /*@__PURE__*/ E(`$ZodISODuration`, (e, t) => {
    ;((t.pattern ??= Ot), M.init(e, t))
  }),
  Gn = /*@__PURE__*/ E(`$ZodIPv4`, (e, t) => {
    ;((t.pattern ??= Nt), M.init(e, t))
  }),
  Kn = /^[0-9a-fA-F:.]+$/
function qn(e) {
  return Kn.test(e) ? En(`http://[${e}]`) : !1
}
const Jn = /*@__PURE__*/ E(`$ZodIPv6`, (e, t) => {
    ;((t.pattern ??= Pt),
      M.init(e, t),
      (e._zod.check = (n) => {
        qn(n.value) ||
          n.issues.push({ code: `invalid_format`, format: `ipv6`, input: n.value, inst: e, continue: !t.abort })
      }))
  }),
  Yn = /*@__PURE__*/ E(`$ZodCIDRv4`, (e, t) => {
    ;((t.pattern ??= Ft), M.init(e, t))
  })
function Xn(e) {
  let t = e.split(`/`)
  if (t.length !== 2) return !1
  let [n, r] = t
  if (!r) return !1
  let i = Number(r)
  return `${i}` !== r || i < 0 || i > 128 ? !1 : qn(n)
}
const Zn = /*@__PURE__*/ E(`$ZodCIDRv6`, (e, t) => {
  ;((t.pattern ??= It),
    M.init(e, t),
    (e._zod.check = (n) => {
      Xn(n.value) ||
        n.issues.push({ code: `invalid_format`, format: `cidrv6`, input: n.value, inst: e, continue: !t.abort })
    }))
})
function Qn(e) {
  if (e === ``) return !0
  if (/\s/.test(e) || e.length % 4 != 0) return !1
  try {
    return (atob(e), !0)
  } catch {
    return !1
  }
}
const $n = /^[0-9a-zA-Z+/]*={0,2}$/,
  er = /*@__PURE__*/ E(`$ZodBase64`, (e, t) => {
    ;((t.pattern ??= $n),
      M.init(e, t),
      (e._zod.check = (n) => {
        Qn(n.value) ||
          n.issues.push({ code: `invalid_format`, format: `base64`, input: n.value, inst: e, continue: !t.abort })
      }))
  }),
  tr = /^[A-Za-z0-9_-]*$/
function nr(e) {
  if (!tr.test(e)) return !1
  let t = e.replace(/[-_]/g, (e) => (e === `-` ? `+` : `/`))
  return Qn(t.padEnd(Math.ceil(t.length / 4) * 4, `=`))
}
const rr = /*@__PURE__*/ E(`$ZodBase64URL`, (e, t) => {
    ;((t.pattern ??= tr),
      M.init(e, t),
      (e._zod.check = (n) => {
        nr(n.value) ||
          n.issues.push({ code: `invalid_format`, format: `base64url`, input: n.value, inst: e, continue: !t.abort })
      }))
  }),
  ir = /*@__PURE__*/ E(`$ZodE164`, (e, t) => {
    ;((t.pattern ??= Bt), M.init(e, t))
  })
function ar(e, t = null) {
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
const or = /*@__PURE__*/ E(`$ZodJWT`, (e, t) => {
    ;(M.init(e, t),
      (e._zod.check = (n) => {
        ar(n.value, t.alg) ||
          n.issues.push({ code: `invalid_format`, format: `jwt`, input: n.value, inst: e, continue: !t.abort })
      }))
  }),
  sr = /*@__PURE__*/ E(`$ZodNumber`, (e, t) => {
    ;(j.init(e, t),
      (e._zod.pattern = Yt),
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
  cr = /*@__PURE__*/ E(`$ZodNumberFormat`, (e, t) => {
    ;(an.init(e, t), sr.init(e, t))
  }),
  lr = /*@__PURE__*/ E(`$ZodBoolean`, (e, t) => {
    ;(j.init(e, t),
      (e._zod.pattern = Xt),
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
  ur = /*@__PURE__*/ E(`$ZodUnknown`, (e, t) => {
    ;(j.init(e, t), (e._zod.parse = (e) => e))
  }),
  dr = /*@__PURE__*/ E(`$ZodNever`, (e, t) => {
    ;(j.init(e, t),
      (e._zod.parse = (t, n) => (
        t.issues.push({ expected: `never`, code: `invalid_type`, input: t.value, inst: e }),
        t
      )))
  })
function fr(e, t) {
  let n = we(e._zod.def.checks)
  if (!n.length) return
  let r = Math.min(...n.map((e) => e[0])),
    i = e._zod.parse
  e._zod.parse = (n, a) => {
    let o = t(n.value)
    if (o > r && !a?.skipChecks && a?.direction !== `backward`) {
      for (let [t, r] of we(e._zod.def.checks))
        if (o > t && r._zod.def.when(n)) {
          let t = n.issues.length
          return (r._zod.check(n), (n.issues[t].continue = !1), Te(n.issues, t, e), n)
        }
    }
    return i(n, a)
  }
}
const pr = (e) => (Array.isArray(e) ? e.length : -1)
function mr(e, t, n) {
  ;(e.issues.length && t.issues.push(...S(n, e.issues)), (t.value[n] = e.value))
}
const hr = /*@__PURE__*/ E(`$ZodArray`, (e, t) => {
  j.init(e, t)
  let n = O.memoizer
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
        if (c instanceof Promise) o.push(c.then((t) => mr(t, r, e)))
        else if ((mr(c, r, e), s && c.issues.length !== 0 && x(c))) break
      }
      return o.length ? Promise.all(o).then(() => r) : r
    }),
    fr(e, pr))
})
function gr(e, t, n, r, i, a) {
  let o = n in r,
    s = a === `optional`
  if (o || !s || i !== `optional`) {
    if (e.issues.length) {
      if (i !== void 0 && s && !o) return
      t.issues.push(...S(n, e.issues))
    }
    !o && i === void 0
      ? e.issues.length || t.issues.push({ code: `invalid_type`, expected: `nonoptional`, input: void 0, path: [n] })
      : e.value === void 0
        ? (o || (i === `defaulted` && !s)) && (t.value[n] = void 0)
        : (t.value[n] = e.value)
  }
}
const _r = []
function vr(e) {
  let t = Object.keys(e.shape),
    n = Object.getOwnPropertySymbols(e.shape),
    r = n.length ? n : _r,
    i = r.length ? [...t, ...r] : t
  for (let t of i)
    if (!e.shape?.[t]?._zod?.traits?.has(`$ZodType`))
      throw Error(`Invalid element at key "${String(t)}": expected a Zod schema`)
  let a = ue(e.shape)
  return { ...e, allKeys: i, symbolKeys: r, keySet: new Set(t), numKeys: t.length, optionalKeys: new Set(a) }
}
function yr(e, t, n, r, i, a, o) {
  let s = [],
    c = i.keySet,
    l = i.catchall._zod,
    u = l.def.type,
    d = l.optin,
    f = l.optout,
    p = 0
  for (let i in t) {
    if (o && n.issues.length !== p) {
      if (x(n, p)) break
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
    a instanceof Promise ? e.push(a.then((e) => gr(e, n, i, t, d, f))) : gr(a, n, i, t, d, f)
  }
  return (
    s.length && n.issues.push({ code: `unrecognized_keys`, keys: s, input: t, inst: a, continue: !0 }),
    e.length ? Promise.all(e).then(() => n) : n
  )
}
const br = /*@__PURE__*/ E(`$ZodObject`, (e, t) => {
    j.init(e, t)
    let n = Object.getOwnPropertyDescriptor(t, `shape`),
      r = n?.get ? n.get.raw : (t.shape ?? {})
    if (r) {
      let e = () => {
        let n = { ...r }
        return (Object.defineProperty(t, 'shape', { value: n }), (e.raw = n), n)
      }
      ;((e.raw = r), Object.defineProperty(t, 'shape', { get: e }))
    }
    let i = s(() => vr(t))
    T(e, `propValues`, (e) => {
      let t = e.def.shape,
        n = {}
      for (let e in t) {
        let r = t[e]._zod
        if (r.values) {
          Object.prototype.hasOwnProperty.call(n, e) || d(n, e, /* @__PURE__ */ new Set())
          for (let t of r.values) n[e].add(t)
          r.optin !== void 0 && n[e].add(void 0)
        }
      }
      return n
    })
    let a = ae,
      o = t.catchall,
      c,
      l = O.memoizer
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
            if (x(t, f)) break
            f = t.issues.length
          }
          if (e === `__proto__`) continue
          let i = u[e],
            a = i._zod.optin,
            o = i._zod.optout,
            c = i._zod.run({ value: r[e], issues: [] }, n)
          c instanceof Promise ? s.push(c.then((n) => gr(n, t, e, r, a, o))) : gr(c, t, e, r, a, o)
        }
        return o ? yr(s, r, t, n, i.value, e, d === !0) : s.length ? Promise.all(s).then(() => t) : t
      }))
  }),
  xr = /*@__PURE__*/ E(`$ZodObjectJIT`, (e, t) => {
    br.init(e, t)
    let n = e._zod.parse,
      r = s(() => vr(t)),
      i = O.memoizer,
      a = (t) => {
        let n = r.value,
          a = n.symbolKeys,
          o = new _n([`payload`, `ctx`], { shape: t, inst: e, memo: i, syms: a }),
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
            r = typeof e == `symbol` ? `syms[${a.indexOf(e)}]` : ne(e),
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
      c = ae,
      l = !O.jitless,
      u = l && oe.value,
      d = t.catchall,
      f
    e._zod.parse = (i, s) => {
      f ??= r.value
      let p = i.value
      return c(p)
        ? l && u && s?.async === !1 && s.jitless !== !0
          ? ((o ||= a(t.shape)), (i = o(i, s)), d ? yr([], p, i, s, f, e, s?.abortEarly === !0) : i)
          : n(i, s)
        : (i.issues.push({ expected: `object`, code: `invalid_type`, input: p, inst: e }), i)
    }
  })
function Sr(e, t, n, r) {
  for (let n of e) if (n.issues.length === 0) return ((t.value = n.value), t)
  let i = e.filter((e) => !x(e))
  return i.length === 1
    ? ((t.value = i[0].value), i[0])
    : (t.issues.push({
        code: `invalid_union`,
        input: t.value,
        inst: n,
        errors: e.map((e) => e.issues.map((e) => C(e, r, k())))
      }),
      t)
}
const Cr = /*@__PURE__*/ E(`$ZodUnion`, (e, t) => {
  ;(j.init(e, t),
    T(e, `optin`, (e) =>
      e.def.options.some((e) => e._zod.optin === `defaulted`)
        ? `defaulted`
        : e.def.options.some((e) => e._zod.optin !== void 0)
          ? `optional`
          : void 0
    ),
    T(e, `optout`, (e) => (e.def.options.some((e) => e._zod.optout === `optional`) ? `optional` : void 0)),
    T(e, `values`, (e) => {
      if (e.def.options.every((e) => e._zod.values))
        return new Set(e.def.options.flatMap((e) => Array.from(e._zod.values)))
    }),
    T(e, `pattern`, (e) => {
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
    return a ? Promise.all(o).then((t) => Sr(t, r, e, i)) : Sr(o, r, e, i)
  }
})
function wr(e) {
  let t = /* @__PURE__ */ new Map()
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
const Tr = /*@__PURE__*/ E(`$ZodDiscriminatedUnion`, (e, t) => {
    ;((t.inclusive = !1), Cr.init(e, t))
    let n = e._zod.parse
    ;(T(e, `propValues`, (e) => {
      let t = {},
        n = 0
      for (let r of e.def.options) {
        let i = r._zod.propValues
        if (!i || Object.keys(i).length === 0)
          throw Error(`Invalid discriminated union option at index "${e.def.options.indexOf(r)}"`)
        i[e.def.discriminator]?.has(void 0) && n++
        for (let [e, n] of Object.entries(i)) {
          Object.prototype.hasOwnProperty.call(t, e) || d(t, e, /* @__PURE__ */ new Set())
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
    let r = s(() => wr(t))
    e._zod.parse = (i, a) => {
      let o = i.value
      if (!ae(o)) return (i.issues.push({ code: `invalid_type`, expected: `object`, input: o, inst: e }), i)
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
  Er = /*@__PURE__*/ E(`$ZodIntersection`, (e, t) => {
    ;(j.init(e, t),
      (e._zod.parse = (e, n) => {
        let r = e.value,
          i = t.left._zod.run({ value: r, issues: [] }, n),
          a = t.right._zod.run({ value: r, issues: [] }, n)
        return i instanceof Promise || a instanceof Promise
          ? Promise.all([i, a]).then(([t, n]) => Or(e, t, n))
          : Or(e, i, a)
      }))
  })
function Dr(e, t) {
  if (e === t || (e instanceof Date && t instanceof Date && +e == +t)) return { valid: !0, data: e }
  if (_(e) && _(t)) {
    let n = Object.keys(t),
      r = Object.keys(e).filter((e) => n.indexOf(e) !== -1),
      i = { ...e, ...t }
    Object.prototype.hasOwnProperty.call(i, `__proto__`) && delete i.__proto__
    for (let n of r) {
      if (n === `__proto__`) continue
      let r = Dr(e[n], t[n])
      if (!r.valid) return { valid: !1, mergeErrorPath: [n, ...r.mergeErrorPath] }
      i[n] = r.data
    }
    return { valid: !0, data: i }
  }
  if (Array.isArray(e) && Array.isArray(t)) {
    if (e.length !== t.length) return { valid: !1, mergeErrorPath: [] }
    let n = []
    for (let r = 0; r < e.length; r++) {
      let i = Dr(e[r], t[r])
      if (!i.valid) return { valid: !1, mergeErrorPath: [r, ...i.mergeErrorPath] }
      n.push(i.data)
    }
    return { valid: !0, data: n }
  }
  return { valid: !1, mergeErrorPath: [] }
}
function Or(e, t, n) {
  let r = /* @__PURE__ */ new Map(),
    i,
    a = /* @__PURE__ */ new Map(),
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
  let c = Dr(t.value, n.value)
  if (!c.valid) {
    if (x(e)) return e
    throw Error(`Unmergable intersection. Error path: ${JSON.stringify(c.mergeErrorPath)}`)
  }
  return ((e.value = c.data), e)
}
const kr = /*@__PURE__*/ E(`$ZodRecord`, (e, t) => {
    j.init(e, t)
    let n = O.memoizer
    ;(n?.attach(e),
      (e._zod.parse = (r, i) => {
        let a = r.value
        if (!_(a)) return (r.issues.push({ expected: `record`, code: `invalid_type`, input: a, inst: e }), r)
        let o = [],
          s = t.keyType._zod.values
        if (s && !t.partial) {
          r.value = n ? n.alloc(e, r, {}, i) : {}
          let c = /* @__PURE__ */ new Set()
          for (let n of s)
            if (typeof n == `string` || typeof n == `number` || typeof n == `symbol`) {
              if ((c.add(typeof n == `number` ? n.toString() : n), n === `__proto__`)) continue
              let s = t.keyType._zod.run({ value: n, issues: [] }, i)
              if (s instanceof Promise) throw Error(`Async schemas not supported in object keys currently`)
              if (s.issues.length) {
                r.issues.push({
                  code: `invalid_key`,
                  origin: `record`,
                  issues: s.issues.map((e) => C(e, i, k())),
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
                      ;(e.issues.length && r.issues.push(...S(n, e.issues)), (r.value[l] = e.value))
                    })
                  )
                : (u.issues.length && r.issues.push(...S(n, u.issues)), (r.value[l] = u.value))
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
            if (typeof n == `string` && Yt.test(n) && l.issues.length) {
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
                      issues: l.issues.map((e) => C(e, i, k())),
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
                    ;(e.issues.length && r.issues.push(...S(n, e.issues)), (r.value[u] = e.value))
                  })
                )
              : (d.issues.length && r.issues.push(...S(n, d.issues)), (r.value[u] = d.value))
          }
          c && c.length > 0 && r.issues.push({ code: `unrecognized_keys`, input: a, inst: e, keys: c, continue: !0 })
        }
        return o.length ? Promise.all(o).then(() => r) : r
      }))
  }),
  Ar = /*@__PURE__*/ E(`$ZodEnum`, (e, t) => {
    j.init(e, t)
    let n = r(t.entries),
      i = new Set(n)
    ;((e._zod.values = i),
      T(e, `pattern`, (e) => {
        let t = r(e.def.entries).filter((e) => ce.has(typeof e))
        return RegExp(t.length ? `^(${t.map((e) => v(e.toString())).join(`|`)})$` : `^[^\\s\\S]$`)
      }),
      (e._zod.parse = (t, r) => {
        let a = t.value
        return (i.has(a) || t.issues.push({ code: `invalid_value`, values: n, input: a, inst: e }), t)
      }))
  }),
  jr = /*@__PURE__*/ E(`$ZodLiteral`, (e, t) => {
    j.init(e, t)
    let n = new Set(t.values)
    ;((e._zod.values = n),
      T(e, `pattern`, (e) => {
        let t = e.def.values
        return RegExp(
          t.length
            ? `^(${t.map((e) => (typeof e == `string` ? v(e) : e ? v(e.toString()) : String(e))).join(`|`)})$`
            : `^[^\\s\\S]$`
        )
      }),
      (e._zod.parse = (r, i) => {
        let a = r.value
        return (n.has(a) || r.issues.push({ code: `invalid_value`, values: t.values, input: a, inst: e }), r)
      }))
  }),
  Mr = /*@__PURE__*/ E(`$ZodTransform`, (e, t) => {
    ;(j.init(e, t),
      (e._zod.optin = `optional`),
      O.memoizer?.guard(e),
      (e._zod.parse = (n, r) => {
        if (r.direction === `backward`) throw new Ke(e.constructor.name)
        let i = t.transform(n.value, n)
        if (r.async) return (i instanceof Promise ? i : Promise.resolve(i)).then((e) => ((n.value = e), n))
        if (i instanceof Promise) throw new D()
        return ((n.value = i), n)
      }))
  })
function Nr(e, t) {
  return ((e.value = t.issues.length ? void 0 : t.value), e)
}
const Pr = /*@__PURE__*/ E(`$ZodOptional`, (e, t) => {
    ;(j.init(e, t),
      T(e, `optin`, (e) => (e.def.innerType._zod.optin === `defaulted` ? `defaulted` : `optional`)),
      (e._zod.optout = `optional`),
      T(e, `values`, (e) => {
        let t = e.def.innerType._zod.values
        return t ? /* @__PURE__ */ new Set([...t, void 0]) : void 0
      }),
      T(e, `pattern`, (e) => {
        let t = e.def.innerType._zod.pattern
        return t ? RegExp(`^(${l(t.source)})?$`) : void 0
      }),
      (e._zod.parse = (e, n) => {
        if (e.value === void 0) {
          if (t.innerType._zod.optin !== `defaulted`) return e
          let r = t.innerType._zod.run({ value: e.value, issues: [] }, n)
          return r instanceof Promise ? r.then((t) => Nr(e, t)) : Nr(e, r)
        }
        return t.innerType._zod.run(e, n)
      }))
  }),
  Fr = /*@__PURE__*/ E(`$ZodExactOptional`, (e, t) => {
    ;(Pr.init(e, t),
      T(e, `values`, (e) => e.def.innerType._zod.values),
      T(e, `pattern`, (e) => e.def.innerType._zod.pattern),
      (e._zod.parse = (e, n) => t.innerType._zod.run(e, n)))
  }),
  Ir = /*@__PURE__*/ E(`$ZodNullable`, (e, t) => {
    ;(j.init(e, t),
      T(e, `optin`, (e) => e.def.innerType._zod.optin),
      T(e, `optout`, (e) => e.def.innerType._zod.optout),
      T(e, `pattern`, (e) => {
        let t = e.def.innerType._zod.pattern
        return t ? RegExp(`^(${l(t.source)}|null)$`) : void 0
      }),
      T(e, `values`, (e) =>
        e.def.innerType._zod.values ? /* @__PURE__ */ new Set([...e.def.innerType._zod.values, null]) : void 0
      ),
      (e._zod.parse = (e, n) => (e.value === null ? e : t.innerType._zod.run(e, n))))
  }),
  Lr = /*@__PURE__*/ E(`$ZodDefault`, (e, t) => {
    ;(j.init(e, t),
      (e._zod.optin = `defaulted`),
      T(e, `values`, (e) => e.def.innerType._zod.values),
      (e._zod.parse = (e, n) => {
        if (n.direction === `backward`) return t.innerType._zod.run(e, n)
        if (e.value === void 0) return ((e.value = t.defaultValue), e)
        let r = t.innerType._zod.run(e, n)
        return r instanceof Promise ? r.then((e) => Rr(e, t)) : Rr(r, t)
      }))
  })
function Rr(e, t) {
  return (e.value === void 0 && (e.value = t.defaultValue), e)
}
const zr = /*@__PURE__*/ E(`$ZodPrefault`, (e, t) => {
    ;(j.init(e, t),
      (e._zod.optin = `defaulted`),
      T(e, `values`, (e) => e.def.innerType._zod.values),
      (e._zod.parse = (e, n) => (
        n.direction === `backward` || (e.value === void 0 && (e.value = t.defaultValue)),
        t.innerType._zod.run(e, n)
      )))
  }),
  Br = /*@__PURE__*/ E(`$ZodNonOptional`, (e, t) => {
    ;(j.init(e, t),
      T(e, `values`, (e) => {
        let t = e.def.innerType._zod.values
        return t ? new Set([...t].filter((e) => e !== void 0)) : void 0
      }),
      (e._zod.parse = (n, r) => {
        let i = t.innerType._zod.run(n, r)
        return i instanceof Promise ? i.then((t) => Vr(t, e)) : Vr(i, e)
      }))
  })
function Vr(e, t) {
  return (
    !e.issues.length &&
      e.value === void 0 &&
      e.issues.push({ code: `invalid_type`, expected: `nonoptional`, input: e.value, inst: t }),
    e
  )
}
function Hr(e, t, n, r) {
  return t.issues.length
    ? ((e.value = n.catchValue({
        ...t,
        value: e.value,
        error: { issues: t.issues.map((e) => C(e, r, k())) },
        input: e.value
      })),
      e)
    : ((e.value = t.value), t.memo && (e.memo = !0), e)
}
const Ur = /*@__PURE__*/ E(`$ZodCatch`, (e, t) => {
    ;(j.init(e, t),
      T(e, `optin`, (e) => (e.def.innerType._zod.optin === `defaulted` ? `defaulted` : `optional`)),
      T(e, `optout`, (e) => e.def.innerType._zod.optout),
      T(e, `values`, (e) => e.def.innerType._zod.values),
      (e._zod.parse = (e, n) => {
        if (n.direction === `backward`) return t.innerType._zod.run(e, n)
        let r = t.innerType._zod.run({ value: e.value, issues: [] }, n)
        return r instanceof Promise ? r.then((r) => Hr(e, r, t, n)) : Hr(e, r, t, n)
      }))
  }),
  Wr = /*@__PURE__*/ E(`$ZodPipe`, (e, t) => {
    ;(j.init(e, t),
      T(e, `values`, (e) => e.def.in._zod.values),
      T(e, `optin`, (e) => e.def.in._zod.optin),
      T(e, `optout`, (e) => e.def.out._zod.optout),
      T(e, `propValues`, (e) => e.def.in._zod.propValues),
      (e._zod.parse = (e, n) => {
        if (n.direction === `backward`) {
          let r = t.out._zod.run(e, n)
          return r instanceof Promise ? r.then((e) => Gr(e, t.in, n)) : Gr(r, t.in, n)
        }
        let r = t.in._zod.run(e, n)
        return r instanceof Promise ? r.then((e) => Gr(e, t.out, n)) : Gr(r, t.out, n)
      }))
  })
function Gr(e, t, n) {
  return e.issues.some((e) => e.code !== `unrecognized_keys`)
    ? ((e.aborted = !0), e)
    : t._zod.run({ value: e.value, issues: e.issues }, n)
}
const Kr = /*@__PURE__*/ E(`$ZodReadonly`, (e, t) => {
  ;(j.init(e, t),
    T(e, `propValues`, (e) => e.def.innerType._zod.propValues),
    T(e, `values`, (e) => e.def.innerType._zod.values),
    T(e, `optin`, (e) => e.def.innerType?._zod?.optin),
    T(e, `optout`, (e) => e.def.innerType?._zod?.optout),
    (e._zod.parse = (e, n) => {
      if (n.direction === `backward`) return t.innerType._zod.run(e, n)
      let r = t.innerType._zod.run(e, n)
      return r instanceof Promise ? r.then(qr) : qr(r)
    }))
})
function qr(e) {
  return (e.memo || (e.value = Object.freeze(e.value)), e)
}
const Jr = /*@__PURE__*/ E(`$ZodCustom`, (e, t) => {
  ;(A.init(e, t),
    j.init(e, t),
    (e._zod.parse = (e, t) => e),
    (e._zod.check = (n) => {
      let r = n.value,
        i = t.fn(r)
      if (i instanceof Promise) return i.then((t) => Yr(t, n, r, e))
      Yr(i, n, r, e)
    }))
})
function Yr(e, t, n, r) {
  if (!e) {
    let e = { code: `custom`, input: n, inst: r, path: [...(r._zod.def.path ?? [])], continue: !r._zod.def.abort }
    ;(r._zod.def.params && (e.params = r._zod.def.params), t.issues.push(Ae(e)))
  }
}
var Xr = class extends Error {
  constructor() {
    ;(super(`Cannot parse a reference cycle that closes through a transform`), (this.name = `ZodCyclicError`))
  }
}
const Zr = `~memo`,
  Qr = []
function $r(e) {
  return typeof e == `object` && !!e
}
function ei(e) {
  return e.map((e) => (e.path ? { ...e, path: e.path.slice() } : { ...e }))
}
const ti = /*@__PURE__*/ new WeakMap()
function ni(e, t, n) {
  let r = ti.get(e)
  if (r !== void 0) return r ? 2 : 0
  if (t.has(e)) return 2
  t.add(e)
  let i = 0,
    a = (e) => {
      if (i !== 2 && e?._zod) {
        let r = ni(e, t, n)
        r > i && (i = r)
      }
    },
    o = (e, r) => {
      let i = 0
      for (let a of Reflect.ownKeys(e)) {
        let o = Object.getOwnPropertyDescriptor(e, a)
        if (r && !o.enumerable) continue
        let s = o.get ? 1 : o.value?._zod ? ni(o.value, t, n) : 0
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
      s(r ? ni(r, t, !1) : 1)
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
        if (n && typeof n == `object`) {
          if (n._zod) a(n)
          else if (Array.isArray(n)) for (let e of n) a(e)
        }
      }
  }
  return (t.delete(e), ri(e, i))
}
function ri(e, t) {
  return (t !== 1 && ti.set(e, t === 2), t)
}
function ii(e, t) {
  let n = e.buckets.get(t)
  return (n || ((n = /* @__PURE__ */ new WeakMap()), e.buckets.set(t, n)), n)
}
let ai
const oi = [],
  si = {
    alloc(e, t, n) {
      let r = ai
      if (!r) return n
      ai = void 0
      let i = { value: n, issues: null }
      return (r.set(t.value, i), oi.push(i), n)
    },
    guard(e) {
      var t
      ;((t = e._zod).deferred ?? (t.deferred = []),
        e._zod.deferred.push(() => {
          let t = e._zod.parse,
            n = (e, n) => {
              if (n.direction !== `backward` && li(n, e.value)) throw new Xr()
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
                let i = ni(e, /* @__PURE__ */ new Set(), !1)
                if (i === 0) return ((e._zod.parse = t), e._zod.run === o && (e._zod.run = t), t(s, c))
                i === 2 || r ? (n = !0) : (r = !0)
              }
              let l = s.value
              if (!$r(l)) return t(s, c)
              let u = c[Zr]
              u || ((u = { buckets: /* @__PURE__ */ new WeakMap(), backEdges: void 0 }), (c[Zr] = u))
              let d
              i === c ? (d = a) : ((d = ii(u, e)), (i = c), (a = d))
              let f = d.get(l)
              if (f)
                return (
                  (s.value = f.value),
                  f.issues
                    ? f.issues.length && s.issues.push(...ei(f.issues))
                    : ((s.memo = !0),
                      u.backEdges ?? (u.backEdges = /* @__PURE__ */ new WeakSet()),
                      u.backEdges.add(f.value)),
                  s
                )
              ai = d
              let p = oi.length,
                m = t(s, c)
              ai = void 0
              let ee = oi.length > p ? oi.pop() : void 0
              return m instanceof Promise
                ? m.then((e) => (ee && (ee.issues = e.issues.length ? ei(e.issues) : Qr), e))
                : (ee && (ee.issues = m.issues.length ? ei(m.issues) : Qr), m)
            }
          ;((e._zod.parse = o), e._zod.run === t && (e._zod.run = o))
        }))
    }
  }
function ci() {
  return si
}
function li(e, t) {
  let n = e[Zr]?.backEdges
  return n !== void 0 && $r(t) && n.has(t)
}
const ui = () => {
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
        return `Invalid input: expected ${a(e.expected)}, received ${a(ke(e.input), e.input)}`
      case `invalid_value`:
        return e.values.length === 1
          ? `Invalid input: expected ${le(e.values[0])}`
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
function di() {
  return { localeError: ui() }
}
var fi,
  pi = class {
    constructor() {
      ;((this._map = /* @__PURE__ */ new WeakMap()), (this._idmap = /* @__PURE__ */ new Map()))
    }
    add(e, ...t) {
      let n = t[0]
      return (this._map.set(e, n), n && typeof n == `object` && `id` in n && this._idmap.set(n.id, e), this)
    }
    clear() {
      return ((this._map = /* @__PURE__ */ new WeakMap()), (this._idmap = /* @__PURE__ */ new Map()), this)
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
function mi() {
  return new pi()
}
;(fi = globalThis).__zod_globalRegistry ?? (fi.__zod_globalRegistry = mi())
const hi = globalThis.__zod_globalRegistry
function gi(e) {
  return ((e.checks &&= [...e.checks]), e)
} // @__NO_SIDE_EFFECTS__
function _i(e, t) {
  return new e(gi({ type: `string`, ...b(t) }))
} // @__NO_SIDE_EFFECTS__
function vi(e, t) {
  return new e({ type: `string`, format: `email`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function yi(e, t) {
  return new e({ type: `string`, format: `guid`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function bi(e, t) {
  return new e({ type: `string`, format: `uuid`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function xi(e, t) {
  return new e({ type: `string`, format: `uuid`, check: `string_format`, abort: !1, version: `v4`, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Si(e, t) {
  return new e({ type: `string`, format: `uuid`, check: `string_format`, abort: !1, version: `v6`, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Ci(e, t) {
  return new e({ type: `string`, format: `uuid`, check: `string_format`, abort: !1, version: `v7`, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function wi(e, t) {
  return new e({ type: `string`, format: `url`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Ti(e, t) {
  return new e({ type: `string`, format: `emoji`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Ei(e, t) {
  return new e({ type: `string`, format: `nanoid`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Di(e, t) {
  return new e({ type: `string`, format: `cuid`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Oi(e, t) {
  return new e({ type: `string`, format: `cuid2`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function ki(e, t) {
  return new e({ type: `string`, format: `ulid`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Ai(e, t) {
  return new e({ type: `string`, format: `xid`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function ji(e, t) {
  return new e({ type: `string`, format: `ksuid`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Mi(e, t) {
  return new e({ type: `string`, format: `ipv4`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Ni(e, t) {
  return new e({ type: `string`, format: `ipv6`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Pi(e, t) {
  return new e({ type: `string`, format: `cidrv4`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Fi(e, t) {
  return new e({ type: `string`, format: `cidrv6`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Ii(e, t) {
  return new e({ type: `string`, format: `base64`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Li(e, t) {
  return new e({ type: `string`, format: `base64url`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Ri(e, t) {
  return new e({ type: `string`, format: `e164`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function zi(e, t) {
  return new e({ type: `string`, format: `jwt`, check: `string_format`, abort: !1, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Bi(e, t) {
  return new e({
    type: `string`,
    format: `datetime`,
    check: `string_format`,
    offset: !1,
    local: !1,
    precision: null,
    ...b(t)
  })
} // @__NO_SIDE_EFFECTS__
function Vi(e, t) {
  return new e({ type: `string`, format: `date`, check: `string_format`, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Hi(e, t) {
  return new e({ type: `string`, format: `time`, check: `string_format`, precision: null, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Ui(e, t) {
  return new e({ type: `string`, format: `duration`, check: `string_format`, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Wi(e, t) {
  return new e(gi({ type: `number`, checks: [], ...b(t) }))
} // @__NO_SIDE_EFFECTS__
function Gi(e, t) {
  return new e({ type: `number`, check: `number_format`, abort: !1, format: `safeint`, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Ki(e, t) {
  return new e({ type: `number`, check: `number_format`, abort: !1, format: `int32`, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function qi(e, t) {
  return new e({ type: `boolean`, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Ji(e) {
  return new e({ type: `unknown` })
} // @__NO_SIDE_EFFECTS__
function Yi(e, t) {
  return new e({ type: `never`, ...b(t) })
} // @__NO_SIDE_EFFECTS__
function Xi(e, t) {
  return new tn({ check: `less_than`, ...b(t), value: e, inclusive: !1 })
} // @__NO_SIDE_EFFECTS__
function Zi(e, t) {
  return new tn({ check: `less_than`, ...b(t), value: e, inclusive: !0 })
} // @__NO_SIDE_EFFECTS__
function Qi(e, t) {
  return new nn({ check: `greater_than`, ...b(t), value: e, inclusive: !1 })
} // @__NO_SIDE_EFFECTS__
function $i(e, t) {
  return new nn({ check: `greater_than`, ...b(t), value: e, inclusive: !0 })
} // @__NO_SIDE_EFFECTS__
function ea(e, t) {
  return new rn({ check: `multiple_of`, ...b(t), value: e })
} // @__NO_SIDE_EFFECTS__
function ta(e, t) {
  return new on({ check: `max_length`, ...b(t), maximum: e })
} // @__NO_SIDE_EFFECTS__
function na(e, t) {
  return new sn({ check: `min_length`, ...b(t), minimum: e })
} // @__NO_SIDE_EFFECTS__
function ra(e, t) {
  return new cn({ check: `length_equals`, ...b(t), length: e })
} // @__NO_SIDE_EFFECTS__
function ia(e, t) {
  return new un({ check: `string_format`, format: `regex`, ...b(t), pattern: e })
} // @__NO_SIDE_EFFECTS__
function aa(e) {
  return new dn({ check: `string_format`, format: `lowercase`, ...b(e) })
} // @__NO_SIDE_EFFECTS__
function oa(e) {
  return new fn({ check: `string_format`, format: `uppercase`, ...b(e) })
} // @__NO_SIDE_EFFECTS__
function sa(e, t) {
  return new pn({ check: `string_format`, format: `includes`, ...b(t), includes: e })
} // @__NO_SIDE_EFFECTS__
function ca(e, t) {
  return new mn({ check: `string_format`, format: `starts_with`, ...b(t), prefix: e })
} // @__NO_SIDE_EFFECTS__
function la(e, t) {
  return new hn({ check: `string_format`, format: `ends_with`, ...b(t), suffix: e })
} // @__NO_SIDE_EFFECTS__
function ua(e) {
  return new gn({ check: `overwrite`, tx: e })
} // @__NO_SIDE_EFFECTS__
function da(e) {
  return /* @__PURE__ */ ua((t) => t.normalize(e))
} // @__NO_SIDE_EFFECTS__
function fa() {
  return /* @__PURE__ */ ua((e) => e.trim())
} // @__NO_SIDE_EFFECTS__
function pa() {
  return /* @__PURE__ */ ua((e) => e.toLowerCase())
} // @__NO_SIDE_EFFECTS__
function ma() {
  return /* @__PURE__ */ ua((e) => e.toUpperCase())
} // @__NO_SIDE_EFFECTS__
function ha() {
  return /* @__PURE__ */ ua((e) => re(e))
} // @__NO_SIDE_EFFECTS__
function ga(e, t, n) {
  return new e({ type: `array`, element: t, ...b(n) })
} // @__NO_SIDE_EFFECTS__
function _a(e, t, n) {
  return new e({ type: `custom`, check: `custom`, fn: t, ...b(n) })
} // @__NO_SIDE_EFFECTS__
function va(e, t) {
  let n = /* @__PURE__ */ ya(
    (t) => (
      (t.addIssue = (e) => {
        if (typeof e == `string`) t.issues.push(Ae(e, t.value, n._zod.def))
        else {
          let r = e
          ;(r.fatal && (r.continue = !1),
            (r.code ??= `custom`),
            `input` in r || (r.input = t.value),
            (r.inst ??= n),
            (r.continue ??= !n._zod.def.abort),
            t.issues.push(Ae(r)))
        }
      }),
      e(t.value, t)
    ),
    t
  )
  return n
} // @__NO_SIDE_EFFECTS__
function ya(e, t) {
  let n = new A({ check: `custom`, ...b(t) })
  return ((n._zod.check = e), n)
}
function ba(e, ...t) {
  for (let n of t) for (let t of Reflect.ownKeys(n)) Object.prototype.propertyIsEnumerable.call(n, t) && d(e, t, n[t])
  return e
}
function xa(e) {
  let t = e?.target ?? `draft-2020-12`
  return (
    t === `draft-4` && (t = `draft-04`),
    t === `draft-7` && (t = `draft-07`),
    {
      processors: e.processors ?? {},
      metadataRegistry: e?.metadata ?? hi,
      target: t,
      unrepresentable: e?.unrepresentable ?? `throw`,
      override: e?.override ?? (() => {}),
      io: e?.io ?? `output`,
      counter: 0,
      seen: /* @__PURE__ */ new Map(),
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
function N(e, t, n, r, i) {
  let a =
    typeof t.unrepresentable == `function`
      ? t.unrepresentable({ zodSchema: e, path: r.path, message: i })
      : t.unrepresentable
  if (a === `any`) return !1
  if (a === void 0 || a === `throw`) throw Error(i)
  return (Object.assign(n, a), !0)
}
function P(e, t, n = { path: [], schemaPath: [] }) {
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
    a && ((o.ref ||= a), P(a, t, r), (t.seen.get(a).isParent = !0))
  }
  let c = t.metadataRegistry.get(e)
  return (
    c && ba(o.schema, c),
    t.io === `input` && F(e) && (delete o.schema.examples, delete o.schema.default),
    t.io === `input` && `_prefault` in o.schema && ((r = o.schema).default ?? (r.default = o.schema._prefault)),
    delete o.schema._prefault,
    t.seen.get(e).schema
  )
}
function Sa(e) {
  return e.replace(/~/g, `~0`).replace(/\//g, `~1`)
}
function Ca(e, t) {
  let n = e.seen.get(t)
  if (!n) throw Error(`Unprocessed schema. This is a bug in Zod.`)
  if (e.external && e.sharedDefsExtractedFor === e.external) return
  let r = /* @__PURE__ */ new Map()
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
        return ((t[1].defId = a), { defId: a, ref: `${i(`__shared`)}#/${r}/${Sa(a)}` })
      }
      let i = `#/${r}/`
      if (t[1] === n && !t[1].schema.id) return { ref: `#` }
      let a = t[1].schema.id ?? `__schema${e.counter++}`
      return { defId: a, ref: i + Sa(a) }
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
    if (t === n[0]) a(n)
    else {
      if (e.external) {
        let r = e.external.registry.get(n[0])?.id
        if (t !== n[0] && r) {
          a(n)
          continue
        }
      }
      ;(e.metadataRegistry.get(n[0])?.id || r.cycle || (r.count > 1 && e.reused === `ref`)) && a(n)
    }
  }
  e.external && (e.sharedDefsExtractedFor = e.external)
}
function wa(e) {
  let t = e.anyOf
  if (!Array.isArray(t) || t.length === 0 || e.type !== void 0) return
  let n = []
  for (let e of t) {
    if (!e || typeof e != `object`) return
    wa(e)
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
const Ta = /* @__PURE__ */ new Set([`type`, `properties`, `required`, `additionalProperties`]),
  Ea = [`oneOf`, `anyOf`]
function Da(e) {
  let t = e.additionalProperties
  return t === void 0 || t === !1 || typeof t != `object` || !t ? null : Object.keys(t).length ? t : null
}
function Oa(e) {
  let t = []
  for (let n of e) {
    if (typeof n != `object` || n.type !== `object`) return null
    for (let e in n) if (!Ta.has(e)) return null
    t.push(n)
  }
  let n = {},
    r = /* @__PURE__ */ new Set()
  for (let e of t) {
    for (let r in e.properties) {
      if (Object.prototype.hasOwnProperty.call(n, r)) continue
      let e = []
      for (let n of t) {
        let t = n.properties?.[r] ?? Da(n)
        t != null && (e.some((e) => JSON.stringify(e) === JSON.stringify(t)) || e.push(t))
      }
      d(n, r, e.length === 1 ? e[0] : (Oa(e) ?? { allOf: e }))
    }
    for (let t of e.required ?? []) r.add(t)
  }
  let i = { type: `object`, properties: n }
  if ((r.size && (i.required = [...r]), t.every((e) => e.additionalProperties === !1))) i.additionalProperties = !1
  else {
    let e = []
    for (let n of t) {
      let t = Da(n)
      t && !e.some((e) => JSON.stringify(e) === JSON.stringify(t)) && e.push(t)
    }
    e.length === 1 ? (i.additionalProperties = e[0]) : e.length > 1 && (i.additionalProperties = { allOf: e })
  }
  return i
}
function ka(e) {
  let t = e.allOf
  if (!Array.isArray(t) || t.length < 2) return
  for (let t of Ta) if (t in e) return
  let n = t.filter((e) => Ea.some((t) => Array.isArray(e[t]))),
    r = null
  if (!n.length) r = Oa(t)
  else {
    let e = n[0],
      i = Ea.find((t) => Array.isArray(e[t]))
    if (Object.keys(e).length !== 1) return
    let a = t.filter((t) => t !== e),
      o = e[i].map((e) => Oa([...a, e]))
    if (o.some((e) => !e)) return
    r = { [i]: o }
  }
  r && (delete e.allOf, ba(e, r))
}
function Aa(e, t) {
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
          : ba(i, s),
        ba(i, a),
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
    if (e.target !== `openapi-3.0`) for (let t of e.seen.entries()) wa(t[1].def ?? t[1].schema)
    for (let t of e.deferred) t()
    if (e.intersections.length) {
      let t = /* @__PURE__ */ new Map()
      for (let n of e.seen.values())
        for (let e of [n.schema, n.def]) {
          let n = e?.allOf
          if (!Array.isArray(n)) continue
          let r = t.get(n)
          r ? r.push(e) : t.set(n, [e])
        }
      for (let n of e.intersections) for (let e of t.get(n) ?? []) ka(e)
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
  ba(i, n.defId ? n.schema : (n.def ?? n.schema))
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
          jsonSchema: { input: Ma(t, `input`, e.processors), output: Ma(t, `output`, e.processors) }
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
function F(e, t) {
  let n = t ?? { seen: /* @__PURE__ */ new Set() }
  if (n.seen.has(e)) return !1
  n.seen.add(e)
  let r = e._zod.def
  if (r.type === `transform`) return !0
  if (r.type === `array`) return F(r.element, n)
  if (r.type === `set`) return F(r.valueType, n)
  if (r.type === `lazy`) return F(r.getter(), n)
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
    return F(r.innerType, n)
  if (r.type === `intersection`) return F(r.left, n) || F(r.right, n)
  if (r.type === `record` || r.type === `map`) return F(r.keyType, n) || F(r.valueType, n)
  if (r.type === `pipe`) return e._zod.traits.has(`$ZodCodec`) ? !0 : F(r.in, n) || F(r.out, n)
  if (r.type === `object`) {
    for (let e in r.shape) if (F(r.shape[e], n)) return !0
    return !1
  }
  if (r.type === `union`) {
    for (let e of r.options) if (F(e, n)) return !0
    return !1
  }
  if (r.type === `tuple`) {
    for (let e of r.items) if (F(e, n)) return !0
    return !!(r.rest && F(r.rest, n))
  }
  return !1
}
const ja =
    (e, t = {}) =>
    (n) => {
      let r = xa({ ...n, processors: t })
      return (P(e, r), Ca(r, e), Aa(r, e))
    },
  Ma =
    (e, t, n = {}) =>
    (r) => {
      let { libraryOptions: i, target: a } = r ?? {},
        o = xa({ ...(i ?? {}), target: a, io: t, processors: n })
      return (P(e, o), Ca(o, e), Aa(o, e))
    },
  Na = (e, t, n) => {
    ;(e[t] === void 0 || n > e[t]) && (e[t] = n)
  },
  Pa = (e, t, n) => {
    ;(e[t] === void 0 || n < e[t]) && (e[t] = n)
  },
  Fa = (e, t) => {
    ;(Na(e, `minimum`, t), Pa(e, `maximum`, t))
  },
  Ia = (e, t) => {
    ;((e.multipleOf ??= []), e.multipleOf.includes(t) || e.multipleOf.push(t))
  },
  La = (e, t) => {
    ;((e.patterns ??= /* @__PURE__ */ new Set()), e.patterns.add(t))
  },
  Ra = (e, t) => {
    e.mime = e.mime ? e.mime.filter((e) => t.includes(e)) : [...t]
  },
  za = (e, t) => {
    ;((e.format = t), t.includes(`int`) && (e.isInt = !0))
  },
  Ba = (e, t) => Na(e, `minimum`, t.minimum),
  Va = (e, t) => Pa(e, `maximum`, t.maximum),
  Ha = (e) => (t, n) => {
    za(t, n.format)
    let [r, i] = e[n.format]
    ;(Na(t, `minimum`, r), Pa(t, `maximum`, i))
  },
  Ua = {
    greater_than: (e, t) => Na(e, t.inclusive ? `minimum` : `exclusiveMinimum`, t.value),
    less_than: (e, t) => Pa(e, t.inclusive ? `maximum` : `exclusiveMaximum`, t.value),
    multiple_of: (e, t) => Ia(e, t.value),
    number_format: Ha(de),
    bigint_format: Ha(fe),
    min_length: Ba,
    max_length: Va,
    length_equals: (e, t) => Fa(e, t.length),
    min_size: Ba,
    max_size: Va,
    size_equals: (e, t) => Fa(e, t.size),
    string_format: (e, t) => {
      ;(za(e, t.format),
        t.pattern && La(e, t.pattern),
        (t.format === `base64` || t.format === `base64url`) && (e.contentEncoding = t.format),
        (t.local || t.precision === -1) && (e.laxFormat = !0))
    },
    mime_type: (e, t) => Ra(e, t.mime)
  }
function I(e) {
  let t = {},
    n = e._zod.def,
    r = e._zod.traits.has(`$ZodCheck`) ? [e, ...(n.checks ?? [])] : (n.checks ?? [])
  for (let e of r) Ua[e._zod.def.check]?.(t, e._zod.def)
  let i = e._zod.bag
  ;(i.minimum !== void 0 && Na(t, `minimum`, i.minimum),
    i.exclusiveMinimum !== void 0 && Na(t, `exclusiveMinimum`, i.exclusiveMinimum),
    i.maximum !== void 0 && Pa(t, `maximum`, i.maximum),
    i.exclusiveMaximum !== void 0 && Pa(t, `exclusiveMaximum`, i.exclusiveMaximum),
    i.multipleOf !== void 0 && Ia(t, i.multipleOf),
    i.format !== void 0 && ((t.format ??= i.format), i.format.includes(`int`) && (t.isInt = !0)),
    i.mime && Ra(t, i.mime))
  for (let e of i.patterns ?? []) La(t, e)
  return t
}
const Wa = { guid: `uuid`, url: `uri`, datetime: `date-time`, json_string: `json-string`, regex: `` },
  Ga = /* @__PURE__ */ new Map([
    [$n, Lt],
    [tr, Rt]
  ]),
  Ka = (e) => Ga.get(e) ?? e,
  qa = (e, t, n, r) => {
    let i = n
    i.type = `string`
    let { minimum: a, maximum: o, format: s, patterns: c, contentEncoding: l, laxFormat: u } = I(e)
    if (
      (typeof a == `number` && (i.minLength = a),
      typeof o == `number` && (i.maxLength = o),
      s && ((i.format = Wa[s] ?? s), i.format === `` && delete i.format, (s === `time` || u) && delete i.format),
      l && (i.contentEncoding = l),
      c && c.size > 0)
    ) {
      let e = [...c].map(Ka)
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
  Ja = (e, t, n, r) => {
    let i = n,
      { minimum: a, maximum: o, multipleOf: s, exclusiveMaximum: c, exclusiveMinimum: l, isInt: u } = I(e)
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
      let n = /* @__PURE__ */ new Set()
      for (let a of s)
        Number.isFinite(a) && a !== 0
          ? n.add(Math.abs(a))
          : N(e, t, i, r, `A multipleOf divisor of ${a} cannot be represented in JSON Schema`)
      let [a, ...o] = n
      ;(a !== void 0 && (i.multipleOf = a),
        o.length && (i.allOf = [...(i.allOf ?? []), ...o.map((e) => ({ multipleOf: e }))]))
    }
  },
  Ya = (e, t, n, r) => {
    n.type = `boolean`
  },
  Xa = (e, t, n, r) => {
    n.not = {}
  },
  Za = (e, t, n, i) => {
    let a = r(e._zod.def.entries)
    a.length === 0
      ? (n.not = {})
      : (a.every((e) => typeof e == `number`) && (n.type = `number`),
        a.every((e) => typeof e == `string`) && (n.type = `string`),
        (n.enum = a))
  },
  Qa = (e, t, n, r) => {
    let i = e._zod.def
    if (i.values.length === 0) {
      n.not = {}
      return
    }
    let a = []
    for (let o of i.values)
      if (o === void 0) {
        if (N(e, t, n, r, 'Literal `undefined` cannot be represented in JSON Schema')) return
      } else if (typeof o == `bigint`) {
        if (N(e, t, n, r, `BigInt literals cannot be represented in JSON Schema`)) return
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
  $a = (e, t, n, r) => {
    N(e, t, n, r, `Custom types cannot be represented in JSON Schema`)
  },
  eo = (e, t, n, r) => {
    N(e, t, n, r, `Transforms cannot be represented in JSON Schema`)
  },
  to = (e, t, n, r) => {
    let i = n,
      a = e._zod.def,
      { minimum: o, maximum: s } = I(e)
    ;(typeof o == `number` && (i.minItems = o),
      typeof s == `number` && (i.maxItems = s),
      (i.type = `array`),
      (i.items = P(a.element, t, { ...r, path: [...r.path, `items`] })))
  }
function no(e) {
  let t = e._zod.def
  return t.type === `pipe` && t.in._zod.traits.has(`$ZodTransform`)
    ? no(t.out)
    : t.type === `catch`
      ? no(t.innerType)
      : e._zod.optin
}
const ro = (e, t, n, r) => {
    let i = n,
      a = e._zod.def,
      o = a.shape
    if (Object.getOwnPropertySymbols(o).length && N(e, t, i, r, `Symbol keys cannot be represented in JSON Schema`))
      return
    ;((i.type = `object`), (i.properties = {}))
    for (let e in o) d(i.properties, e, P(o[e], t, { ...r, path: [...r.path, `properties`, e] }))
    let s = []
    for (let e of Object.keys(o)) {
      let n = a.shape[e]
      ;(t.io === `input` ? no(n) === void 0 : n._zod.optout === void 0) && s.push(e)
    }
    ;(s.length > 0 && (i.required = s),
      a.catchall?._zod.def.type === `never`
        ? (i.additionalProperties = !1)
        : a.catchall
          ? a.catchall &&
            (i.additionalProperties = P(a.catchall, t, { ...r, path: [...r.path, `additionalProperties`] }))
          : t.io === `output` && (i.additionalProperties = !1))
  },
  io = (e, t, n, r) => {
    let i = e._zod.def,
      a = i.inclusive === !1,
      o = i.options.map((e, n) => P(e, t, { ...r, path: [...r.path, a ? `oneOf` : `anyOf`, n] }))
    a ? (n.oneOf = o) : (n.anyOf = o)
  },
  ao = (e, t, n, r) => {
    let i = e._zod.def,
      a = P(i.left, t, { ...r, path: [...r.path, `allOf`, 0] }),
      o = P(i.right, t, { ...r, path: [...r.path, `allOf`, 1] }),
      s = (e) => `allOf` in e && Object.keys(e).length === 1,
      c = [...(s(a) ? a.allOf : [a]), ...(s(o) ? o.allOf : [o])]
    ;((n.allOf = c), t.intersections.push(c))
  }
function oo(e, t, n) {
  if (t.$ref) {
    if (n.has(t)) return t
    n.add(t)
    let r = e.get(t)?.def
    if (!r) return t
    let i = oo(e, r, n)
    return i === r ? t : i
  }
  for (let r of [`anyOf`, `oneOf`]) {
    let i = t[r]
    if (!Array.isArray(i)) continue
    let a = i.map((t) => oo(e, t, n))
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
    i && ((p.type = `string`), a || (p.pattern = (r.includes(`number`) ? Yt : Jt).source)),
    p
  )
}
const so = /* @__PURE__ */ new WeakMap()
function co(e) {
  let t = /* @__PURE__ */ new Map()
  for (let n of e.seen.values()) n.def && !t.has(n.schema) && t.set(n.schema, n)
  let n = /* @__PURE__ */ new Map()
  for (let r of so.get(e) ?? []) {
    let i = e.seen.get(r),
      a = (i?.def ?? i?.schema)?.propertyNames
    if (!a || a === !0 || n.has(a)) continue
    let o = oo(t, a, /* @__PURE__ */ new Set())
    o !== a && n.set(a, o)
  }
  if (n.size)
    for (let t of e.seen.values())
      for (let e of [t.schema, t.def]) {
        let t = e && n.get(e.propertyNames)
        t && (e.propertyNames = t)
      }
}
const lo = (e, t, n, r) => {
    let i = n,
      a = e._zod.def
    i.type = `object`
    let o = a.keyType,
      s = I(o).patterns
    if (a.mode === `loose` && s && s.size > 0) {
      let e = P(a.valueType, t, { ...r, path: [...r.path, `patternProperties`, `*`] })
      i.patternProperties = {}
      for (let t of s) d(i.patternProperties, Ka(t).source, e)
    } else {
      if (t.target === `draft-07` || t.target === `draft-2020-12`) {
        i.propertyNames = P(a.keyType, t, { ...r, path: [...r.path, `propertyNames`] })
        let n = so.get(t)
        ;(n || ((n = []), so.set(t, n), t.deferred.push(() => co(t))), n.push(e))
      }
      i.additionalProperties = P(a.valueType, t, { ...r, path: [...r.path, `additionalProperties`] })
    }
    let c = o._zod.values,
      l = t.io === `input` && no(a.valueType) !== void 0
    if (c && !a.partial && !l) {
      let e = [...c].filter((e) => typeof e == `string` || typeof e == `number`)
      e.length > 0 && (i.required = e.map(String))
    }
  },
  uo = (e, t, n, r) => {
    let i = e._zod.def,
      a = P(i.innerType, t, r),
      o = t.seen.get(e)
    t.target === `openapi-3.0` ? ((o.ref = i.innerType), (n.nullable = !0)) : (n.anyOf = [a, { type: `null` }])
  },
  fo = (e, t, n, r) => {
    let i = e._zod.def
    P(i.innerType, t, r)
    let a = t.seen.get(e)
    a.ref = i.innerType
  },
  po = Symbol()
function mo(e, t, n, r, i) {
  let a = !1,
    o = JSON.stringify(e, (e, t) => (typeof t == `bigint` ? ((a = !0), null) : t))
  return a ? (N(t, n, r, i, `BigInt defaults cannot be represented in JSON Schema`), po) : JSON.parse(o)
}
const ho = (e, t, n, r) => {
    let i = e._zod.def
    P(i.innerType, t, r)
    let a = t.seen.get(e)
    a.ref = i.innerType
    let o = mo(i.defaultValue, e, t, n, r)
    o !== po && (n.default = o)
  },
  go = (e, t, n, r) => {
    let i = e._zod.def
    P(i.innerType, t, r)
    let a = t.seen.get(e)
    if (((a.ref = i.innerType), t.io !== `input`)) return
    let o = mo(i.defaultValue, e, t, n, r)
    o !== po && (n._prefault = o)
  },
  _o = (e, t, n, r) => {
    let i = e._zod.def
    P(i.innerType, t, r)
    let a = t.seen.get(e)
    a.ref = i.innerType
    let o
    try {
      o = i.catchValue(void 0)
    } catch {
      N(e, t, n, r, `Dynamic catch values are not supported in JSON Schema`)
      return
    }
    n.default = o
  },
  vo = (e, t, n, r) => {
    let i = e._zod.def,
      a = i.in._zod.traits.has(`$ZodTransform`),
      o = t.io === `input` ? (a ? i.out : i.in) : i.out
    P(o, t, r)
    let s = t.seen.get(e)
    s.ref = o
  },
  yo = (e, t, n, r) => {
    let i = e._zod.def
    P(i.innerType, t, r)
    let a = t.seen.get(e)
    ;((a.ref = i.innerType), (n.readOnly = !0))
  },
  bo = (e, t, n, r) => {
    let i = e._zod.def
    P(i.innerType, t, r)
    let a = t.seen.get(e)
    a.ref = i.innerType
  },
  xo = /* @__PURE__ */ new WeakSet([Object.prototype, Error.prototype])
function So(e, t, n) {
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
const L = /*@__PURE__*/ E(
    `ZodError`,
    (e, t) => {
      ;(Qe.init(e, t), (e.name = `ZodError`))
      let n = Object.getPrototypeOf(e)
      xo.has(n) ||
        (xo.add(n),
        So(n, `format`, (e) => (t) => tt(e, t)),
        So(n, `flatten`, (e) => (t) => et(e, t)),
        So(n, `addIssue`, (e) => (t) => {
          ;(e.issues.push(t), (e.message = JSON.stringify(e.issues, a, 2)))
        }),
        So(n, `addIssues`, (e) => (t) => {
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
    void 0,
    { Parent: Error }
  ),
  Co = /* @__PURE__ */ rt(L),
  wo = /* @__PURE__ */ it(L),
  To = /* @__PURE__ */ at(L),
  Eo = /* @__PURE__ */ st(L),
  Do = /* @__PURE__ */ pt(L),
  Oo = /* @__PURE__ */ mt(L),
  ko = /* @__PURE__ */ ht(L),
  Ao = /* @__PURE__ */ gt(L),
  jo = /* @__PURE__ */ _t(L),
  Mo = /* @__PURE__ */ vt(L),
  No = /* @__PURE__ */ yt(L),
  Po = /* @__PURE__ */ bt(L)
function Fo() {
  O.localeError || k(di())
}
function Io() {
  O.memoizer || k({ memoizer: ci() })
}
const R = /*@__PURE__*/ E(`ZodType`, (e, t) => (Fo(), j.init(e, t), (e.def = t), (e.type = t.type), e), {
    check(...e) {
      let t = this.def
      return this.clone(
        g(t, {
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
      return y(this, e, t)
    },
    brand() {
      return this
    },
    register(e, t) {
      return (e.add(this, t), this)
    },
    refine(e, t) {
      return this.check(Xs(e, t))
    },
    superRefine(e, t) {
      return this.check(Zs(e, t))
    },
    overwrite(e) {
      return this.check(/* @__PURE__ */ ua(e))
    },
    optional() {
      return Ms(this)
    },
    exactOptional() {
      return Ps(this)
    },
    nullable() {
      return Is(this)
    },
    nullish() {
      return Ms(Is(this))
    },
    nonoptional(e) {
      return Hs(this, e)
    },
    array() {
      return W(this)
    },
    or(e) {
      return K([this, e])
    },
    and(e) {
      return Cs(this, e)
    },
    transform(e) {
      return Ks(this, As(e))
    },
    default(e) {
      return Rs(this, e)
    },
    prefault(e) {
      return Bs(this, e)
    },
    catch(e) {
      return Ws(this, e)
    },
    pipe(e) {
      return Ks(this, e)
    },
    readonly() {
      return Js(this)
    },
    describe(e) {
      let t = this.clone()
      return (hi.add(t, { description: e }), t)
    },
    meta(...e) {
      if (e.length === 0) return hi.get(this)
      let t = this.clone()
      return (hi.add(t, e[0]), t)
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
      return Me(this, `~standard`, {
        ...xn(this),
        jsonSchema: { input: Ma(this, `input`), output: Ma(this, `output`) }
      })
    },
    set '~standard'(e) {
      w(this, `~standard`, e)
    },
    parse: function e(t, n) {
      return Co(this, t, n, { callee: e })
    },
    parseAsync: async function e(t, n) {
      return await wo(this, t, n, { callee: e })
    },
    safeParse(e, t) {
      return To(this, e, t)
    },
    async safeParseAsync(e, t) {
      return Eo(this, e, t)
    },
    get spa() {
      return this?.safeParseAsync
    },
    set spa(e) {
      w(this, `spa`, e)
    },
    validate(e, t) {
      return ut(this, e, t)
    },
    validateAsync(e, t) {
      return ft(this, e, t)
    },
    encode: function e(t, n) {
      return Do(this, t, n, { callee: e })
    },
    decode: function e(t, n) {
      return Oo(this, t, n, { callee: e })
    },
    encodeAsync: async function e(t, n) {
      return await ko(this, t, n, { callee: e })
    },
    decodeAsync: async function e(t, n) {
      return await Ao(this, t, n, { callee: e })
    },
    safeEncode(e, t) {
      return jo(this, e, t)
    },
    safeDecode(e, t) {
      return Mo(this, e, t)
    },
    async safeEncodeAsync(e, t) {
      return No(this, e, t)
    },
    async safeDecodeAsync(e, t) {
      return Po(this, e, t)
    },
    toJSONSchema(e) {
      return ja(this, {})(e)
    },
    get description() {
      return hi.get(this)?.description
    },
    get _def() {
      return this._zod.def
    }
  }),
  Lo = /*@__PURE__*/ E(
    `_ZodString`,
    (e, t) => {
      ;(Sn.init(e, t), R.init(e, t), (e._zod.processJSONSchema = (t, n, r) => qa(e, t, n, r)))
    },
    /*@__PURE__*/ Ne(
      {
        format: (e) => I(e).format ?? null,
        minLength: (e) => I(e).minimum ?? null,
        maxLength: (e) => I(e).maximum ?? null
      },
      {
        regex(...e) {
          return this.check(/* @__PURE__ */ ia(...e))
        },
        includes(...e) {
          return this.check(/* @__PURE__ */ sa(...e))
        },
        startsWith(...e) {
          return this.check(/* @__PURE__ */ ca(...e))
        },
        endsWith(...e) {
          return this.check(/* @__PURE__ */ la(...e))
        },
        min(...e) {
          return this.check(/* @__PURE__ */ na(...e))
        },
        max(...e) {
          return this.check(/* @__PURE__ */ ta(...e))
        },
        length(...e) {
          return this.check(/* @__PURE__ */ ra(...e))
        },
        nonempty(...e) {
          return this.check(/* @__PURE__ */ na(1, ...e))
        },
        lowercase(e) {
          return this.check(/* @__PURE__ */ aa(e))
        },
        uppercase(e) {
          return this.check(/* @__PURE__ */ oa(e))
        },
        trim() {
          return this.check(/* @__PURE__ */ fa())
        },
        normalize(...e) {
          return this.check(/* @__PURE__ */ da(...e))
        },
        toLowerCase() {
          return this.check(/* @__PURE__ */ pa())
        },
        toUpperCase() {
          return this.check(/* @__PURE__ */ ma())
        },
        slugify() {
          return this.check(/* @__PURE__ */ ha())
        }
      }
    )
  ),
  Ro = /*@__PURE__*/ E(
    `ZodString`,
    (e, t) => {
      ;(Sn.init(e, t), Lo.init(e, t))
    },
    {
      email(e) {
        return this.check(/* @__PURE__ */ vi(Uo, e))
      },
      url(e) {
        return this.check(/* @__PURE__ */ wi(Ko, e))
      },
      jwt(e) {
        return this.check(/* @__PURE__ */ zi(ss, e))
      },
      emoji(e) {
        return this.check(/* @__PURE__ */ Ti(qo, e))
      },
      guid(e) {
        return this.check(/* @__PURE__ */ yi(Wo, e))
      },
      uuid(e) {
        return this.check(/* @__PURE__ */ bi(Go, e))
      },
      uuidv4(e) {
        return this.check(/* @__PURE__ */ xi(Go, e))
      },
      uuidv6(e) {
        return this.check(/* @__PURE__ */ Si(Go, e))
      },
      uuidv7(e) {
        return this.check(/* @__PURE__ */ Ci(Go, e))
      },
      nanoid(e) {
        return this.check(/* @__PURE__ */ Ei(Jo, e))
      },
      cuid(e) {
        return this.check(/* @__PURE__ */ Di(Yo, e))
      },
      cuid2(e) {
        return this.check(/* @__PURE__ */ Oi(Xo, e))
      },
      ulid(e) {
        return this.check(/* @__PURE__ */ ki(Zo, e))
      },
      base64(e) {
        return this.check(/* @__PURE__ */ Ii(is, e))
      },
      base64url(e) {
        return this.check(/* @__PURE__ */ Li(as, e))
      },
      xid(e) {
        return this.check(/* @__PURE__ */ Ai(Qo, e))
      },
      ksuid(e) {
        return this.check(/* @__PURE__ */ ji($o, e))
      },
      ipv4(e) {
        return this.check(/* @__PURE__ */ Mi(es, e))
      },
      ipv6(e) {
        return this.check(/* @__PURE__ */ Ni(ts, e))
      },
      cidrv4(e) {
        return this.check(/* @__PURE__ */ Pi(ns, e))
      },
      cidrv6(e) {
        return this.check(/* @__PURE__ */ Fi(rs, e))
      },
      e164(e) {
        return this.check(/* @__PURE__ */ Ri(os, e))
      },
      datetime(e) {
        return this.check(/* @__PURE__ */ Bi(zo, e))
      },
      date(e) {
        return this.check(/* @__PURE__ */ Vi(Bo, e))
      },
      time(e) {
        return this.check(/* @__PURE__ */ Hi(Vo, e))
      },
      duration(e) {
        return this.check(/* @__PURE__ */ Ui(Ho, e))
      }
    }
  )
function z(e) {
  return /* @__PURE__ */ _i(Ro, e)
}
const B = /*@__PURE__*/ E(`ZodStringFormat`, (e, t) => {
    ;(M.init(e, t), Lo.init(e, t))
  }),
  zo = /*@__PURE__*/ E(`ZodISODateTime`, (e, t) => {
    ;(Vn.init(e, t), B.init(e, t))
  }),
  Bo = /*@__PURE__*/ E(`ZodISODate`, (e, t) => {
    ;(Hn.init(e, t), B.init(e, t))
  }),
  Vo = /*@__PURE__*/ E(`ZodISOTime`, (e, t) => {
    ;(Un.init(e, t), B.init(e, t))
  }),
  Ho = /*@__PURE__*/ E(`ZodISODuration`, (e, t) => {
    ;(Wn.init(e, t), B.init(e, t))
  }),
  Uo = /*@__PURE__*/ E(`ZodEmail`, (e, t) => {
    ;(Tn.init(e, t), B.init(e, t))
  }),
  Wo = /*@__PURE__*/ E(`ZodGUID`, (e, t) => {
    ;(Cn.init(e, t), B.init(e, t))
  }),
  Go = /*@__PURE__*/ E(`ZodUUID`, (e, t) => {
    ;(wn.init(e, t), B.init(e, t))
  }),
  Ko = /*@__PURE__*/ E(`ZodURL`, (e, t) => {
    ;(Nn.init(e, t), B.init(e, t))
  })
function V(e) {
  return /* @__PURE__ */ wi(Ko, e)
}
const qo = /*@__PURE__*/ E(`ZodEmoji`, (e, t) => {
    ;(Pn.init(e, t), B.init(e, t))
  }),
  Jo = /*@__PURE__*/ E(`ZodNanoID`, (e, t) => {
    ;(Fn.init(e, t), B.init(e, t))
  }),
  Yo = /*@__PURE__*/ E(`ZodCUID`, (e, t) => {
    ;(In.init(e, t), B.init(e, t))
  }),
  Xo = /*@__PURE__*/ E(`ZodCUID2`, (e, t) => {
    ;(Ln.init(e, t), B.init(e, t))
  }),
  Zo = /*@__PURE__*/ E(`ZodULID`, (e, t) => {
    ;(Rn.init(e, t), B.init(e, t))
  }),
  Qo = /*@__PURE__*/ E(`ZodXID`, (e, t) => {
    ;(zn.init(e, t), B.init(e, t))
  }),
  $o = /*@__PURE__*/ E(`ZodKSUID`, (e, t) => {
    ;(Bn.init(e, t), B.init(e, t))
  }),
  es = /*@__PURE__*/ E(`ZodIPv4`, (e, t) => {
    ;(Gn.init(e, t), B.init(e, t))
  }),
  ts = /*@__PURE__*/ E(`ZodIPv6`, (e, t) => {
    ;(Jn.init(e, t), B.init(e, t))
  }),
  ns = /*@__PURE__*/ E(`ZodCIDRv4`, (e, t) => {
    ;(Yn.init(e, t), B.init(e, t))
  }),
  rs = /*@__PURE__*/ E(`ZodCIDRv6`, (e, t) => {
    ;(Zn.init(e, t), B.init(e, t))
  }),
  is = /*@__PURE__*/ E(`ZodBase64`, (e, t) => {
    ;(er.init(e, t), B.init(e, t))
  }),
  as = /*@__PURE__*/ E(`ZodBase64URL`, (e, t) => {
    ;(rr.init(e, t), B.init(e, t))
  }),
  os = /*@__PURE__*/ E(`ZodE164`, (e, t) => {
    ;(ir.init(e, t), B.init(e, t))
  }),
  ss = /*@__PURE__*/ E(`ZodJWT`, (e, t) => {
    ;(or.init(e, t), B.init(e, t))
  }),
  cs = /*@__PURE__*/ E(
    `ZodNumber`,
    (e, t) => {
      ;(sr.init(e, t), R.init(e, t), (e._zod.processJSONSchema = (t, n, r) => Ja(e, t, n, r)), (e.isFinite = !0))
    },
    /*@__PURE__*/ Ne(
      {
        minValue: (e) => {
          let { minimum: t, exclusiveMinimum: n } = I(e)
          return Math.max(t ?? -1 / 0, n ?? -1 / 0)
        },
        maxValue: (e) => {
          let { maximum: t, exclusiveMaximum: n } = I(e)
          return Math.min(t ?? 1 / 0, n ?? 1 / 0)
        },
        isInt: (e) => {
          let { isInt: t, multipleOf: n } = I(e)
          return !!t || !!n?.some(Number.isSafeInteger)
        },
        format: (e) => I(e).format ?? null
      },
      {
        gt(e, t) {
          return this.check(/* @__PURE__ */ Qi(e, t))
        },
        gte(e, t) {
          return this.check(/* @__PURE__ */ $i(e, t))
        },
        min(e, t) {
          return this.check(/* @__PURE__ */ $i(e, t))
        },
        lt(e, t) {
          return this.check(/* @__PURE__ */ Xi(e, t))
        },
        lte(e, t) {
          return this.check(/* @__PURE__ */ Zi(e, t))
        },
        max(e, t) {
          return this.check(/* @__PURE__ */ Zi(e, t))
        },
        int(e) {
          return this.check(us(e))
        },
        safe(e) {
          return this.check(us(e))
        },
        positive(e) {
          return this.check(/* @__PURE__ */ Qi(0, e))
        },
        nonnegative(e) {
          return this.check(/* @__PURE__ */ $i(0, e))
        },
        negative(e) {
          return this.check(/* @__PURE__ */ Xi(0, e))
        },
        nonpositive(e) {
          return this.check(/* @__PURE__ */ Zi(0, e))
        },
        multipleOf(e, t) {
          return this.check(/* @__PURE__ */ ea(e, t))
        },
        step(e, t) {
          return this.check(/* @__PURE__ */ ea(e, t))
        },
        finite() {
          return this
        }
      }
    )
  )
function H(e) {
  return /* @__PURE__ */ Wi(cs, e)
}
const ls = /*@__PURE__*/ E(`ZodNumberFormat`, (e, t) => {
  ;(cr.init(e, t), cs.init(e, t))
})
function us(e) {
  return /* @__PURE__ */ Gi(ls, e)
}
function ds(e) {
  return /* @__PURE__ */ Ki(ls, e)
}
const fs = /*@__PURE__*/ E(`ZodBoolean`, (e, t) => {
  ;(lr.init(e, t), R.init(e, t), (e._zod.processJSONSchema = (t, n, r) => Ya(e, t, n, r)))
})
function U(e) {
  return /* @__PURE__ */ qi(fs, e)
}
const ps = /*@__PURE__*/ E(`ZodUnknown`, (e, t) => {
  ;(ur.init(e, t), R.init(e, t), (e._zod.processJSONSchema = (e, t, n) => void 0))
})
function ms() {
  return /* @__PURE__ */ Ji(ps)
}
const hs = /*@__PURE__*/ E(`ZodNever`, (e, t) => {
  ;(dr.init(e, t), R.init(e, t), (e._zod.processJSONSchema = (t, n, r) => Xa(e, t, n, r)))
})
function gs(e) {
  return /* @__PURE__ */ Yi(hs, e)
}
const _s = /*@__PURE__*/ E(
  `ZodArray`,
  (e, t) => {
    ;(Io(),
      hr.init(e, t),
      R.init(e, t),
      (e._zod.processJSONSchema = (t, n, r) => to(e, t, n, r)),
      (e.element = t.element))
  },
  {
    min(e, t) {
      return this.check(/* @__PURE__ */ na(e, t))
    },
    nonempty(e) {
      return this.check(/* @__PURE__ */ na(1, e))
    },
    max(e, t) {
      return this.check(/* @__PURE__ */ ta(e, t))
    },
    length(e, t) {
      return this.check(/* @__PURE__ */ ra(e, t))
    },
    unwrap() {
      return this.element
    }
  }
)
function W(e, t) {
  return /* @__PURE__ */ ga(_s, e, t)
}
const vs = /*@__PURE__*/ E(
  `ZodObject`,
  (e, t) => {
    ;(Io(),
      xr.init(e, t),
      R.init(e, t),
      (e._zod.processJSONSchema = (t, n, r) => ro(e, t, n, r)),
      ze(e, `shape`, (e) => e._zod.def.shape, !1))
  },
  {
    keyof() {
      return J(Object.keys(this._zod.def.shape))
    },
    catchall(e) {
      return this.clone(g(this._zod.def, { catchall: e }))
    },
    passthrough() {
      return this.clone(g(this._zod.def, { catchall: ms() }))
    },
    loose() {
      return this.clone(g(this._zod.def, { catchall: ms() }))
    },
    strict() {
      return this.clone(g(this._zod.def, { catchall: gs() }))
    },
    strip() {
      return this.clone(g(this._zod.def, { catchall: void 0 }))
    },
    extend(e) {
      return ge(this, e)
    },
    safeExtend(e) {
      return ve(this, e)
    },
    merge(e) {
      return ye(this, e)
    },
    pick(e) {
      return pe(this, e)
    },
    omit(e) {
      return he(this, e)
    },
    partial(...e) {
      return be(js, this, e[0])
    },
    exactPartial(...e) {
      return be(Ns, this, e[0], `exactPartial`)
    },
    required(...e) {
      return xe(Vs, this, e[0])
    }
  }
)
function G(e, t) {
  let n = { type: `object`, shape: e ?? {}, ...b(t) }
  return new vs(n)
}
function ys(e, t) {
  return new vs({ type: `object`, shape: e, catchall: ms(), ...b(t) })
}
const bs = /*@__PURE__*/ E(`ZodUnion`, (e, t) => {
  ;(Cr.init(e, t), R.init(e, t), (e._zod.processJSONSchema = (t, n, r) => io(e, t, n, r)), (e.options = t.options))
})
function K(e, t) {
  return new bs({ type: `union`, options: e, ...b(t) })
}
const xs = /*@__PURE__*/ E(`ZodDiscriminatedUnion`, (e, t) => {
  ;(bs.init(e, t), Tr.init(e, t))
})
function q(e, t, n) {
  return new xs({ type: `union`, options: t, discriminator: e, ...b(n) })
}
const Ss = /*@__PURE__*/ E(`ZodIntersection`, (e, t) => {
  ;(Er.init(e, t), R.init(e, t), (e._zod.processJSONSchema = (t, n, r) => ao(e, t, n, r)))
})
function Cs(e, t) {
  return new Ss({ type: `intersection`, left: e, right: t })
}
const ws = /*@__PURE__*/ E(`ZodRecord`, (e, t) => {
  ;(Io(),
    kr.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => lo(e, t, n, r)),
    (e.keyType = t.keyType),
    (e.valueType = t.valueType))
})
function Ts(e, t, n) {
  return !t || !t._zod
    ? new ws({ type: `record`, keyType: z(), valueType: e, ...b(t) })
    : new ws({ type: `record`, keyType: e, valueType: t, ...b(n) })
}
function Es(e, t, n) {
  return new ws({ type: `record`, keyType: e, valueType: t, ...b(n), partial: !0 })
}
const Ds = /*@__PURE__*/ E(`ZodEnum`, (e, t) => {
  ;(Ar.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => Za(e, t, n, r)),
    (e.enum = t.entries),
    (e.options = [...e._zod.values]))
  let n = new Set(Object.keys(t.entries))
  ;((e.extract = (e, r) => {
    let i = {}
    for (let r of e)
      if (n.has(r)) i[r] = t.entries[r]
      else throw Error(`Key ${r} not found in enum`)
    return new Ds({ ...t, checks: [], ...b(r), entries: i })
  }),
    (e.exclude = (e, r) => {
      let i = { ...t.entries }
      for (let t of e)
        if (n.has(t)) delete i[t]
        else throw Error(`Key ${t} not found in enum`)
      return new Ds({ ...t, checks: [], ...b(r), entries: i })
    }))
})
function J(e, t) {
  let n = Array.isArray(e) ? Object.fromEntries(e.map((e) => [e, e])) : e
  return new Ds({ type: `enum`, entries: n, ...b(t) })
}
const Os = /*@__PURE__*/ E(`ZodLiteral`, (e, t) => {
  ;(jr.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => Qa(e, t, n, r)),
    (e.values = new Set(t.values)),
    Object.defineProperty(e, 'value', {
      get() {
        if (t.values.length > 1)
          throw Error('This schema contains multiple valid literal values. Use `.values` instead.')
        return t.values[0]
      }
    }))
})
function Y(e, t) {
  return new Os({ type: `literal`, values: Array.isArray(e) ? e : [e], ...b(t) })
}
const ks = /*@__PURE__*/ E(`ZodTransform`, (e, t) => {
  ;(Io(),
    Mr.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => eo(e, t, n, r)),
    (e._zod.parse = (n, r) => {
      if (r.direction === `backward`) throw new Ke(e.constructor.name)
      n.addIssue = (r) => {
        if (typeof r == `string`) n.issues.push(Ae(r, n.value, t))
        else {
          let t = r
          ;(t.fatal && (t.continue = !1),
            (t.code ??= `custom`),
            `input` in t || (t.input = n.value),
            (t.inst ??= e),
            n.issues.push(Ae(t)))
        }
      }
      let i = t.transform(n.value, n)
      return i instanceof Promise ? i.then((e) => ((n.value = e), n)) : ((n.value = i), n)
    }))
})
function As(e) {
  return new ks({ type: `transform`, transform: e })
}
const js = /*@__PURE__*/ E(`ZodOptional`, (e, t) => {
  ;(Pr.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => bo(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType))
})
function Ms(e) {
  return new js({ type: `optional`, innerType: e })
}
const Ns = /*@__PURE__*/ E(`ZodExactOptional`, (e, t) => {
  ;(Fr.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => bo(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType))
})
function Ps(e) {
  return new Ns({ type: `optional`, innerType: e })
}
const Fs = /*@__PURE__*/ E(`ZodNullable`, (e, t) => {
  ;(Ir.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => uo(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType))
})
function Is(e) {
  return new Fs({ type: `nullable`, innerType: e })
}
const Ls = /*@__PURE__*/ E(`ZodDefault`, (e, t) => {
  ;(Lr.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => ho(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType),
    (e.removeDefault = e.unwrap))
})
function Rs(e, t) {
  return new Ls({
    type: `default`,
    innerType: e,
    get defaultValue() {
      return typeof t == `function` ? t() : se(t)
    }
  })
}
const zs = /*@__PURE__*/ E(`ZodPrefault`, (e, t) => {
  ;(zr.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => go(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType))
})
function Bs(e, t) {
  return new zs({
    type: `prefault`,
    innerType: e,
    get defaultValue() {
      return typeof t == `function` ? t() : se(t)
    }
  })
}
const Vs = /*@__PURE__*/ E(`ZodNonOptional`, (e, t) => {
  ;(Br.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => fo(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType))
})
function Hs(e, t) {
  return new Vs({ type: `nonoptional`, innerType: e, ...b(t) })
}
const Us = /*@__PURE__*/ E(`ZodCatch`, (e, t) => {
  ;(Ur.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => _o(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType),
    (e.removeCatch = e.unwrap))
})
function Ws(e, t) {
  return new Us({ type: `catch`, innerType: e, catchValue: typeof t == `function` ? t : Be(t) })
}
const Gs = /*@__PURE__*/ E(`ZodPipe`, (e, t) => {
  ;(Wr.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => vo(e, t, n, r)),
    (e.in = t.in),
    (e.out = t.out))
})
function Ks(e, t) {
  return new Gs({ type: `pipe`, in: e, out: t })
}
const qs = /*@__PURE__*/ E(`ZodReadonly`, (e, t) => {
  ;(Kr.init(e, t),
    R.init(e, t),
    (e._zod.processJSONSchema = (t, n, r) => yo(e, t, n, r)),
    (e.unwrap = () => e._zod.def.innerType))
})
function Js(e) {
  return new qs({ type: `readonly`, innerType: e })
}
const Ys = /*@__PURE__*/ E(`ZodCustom`, (e, t) => {
  ;(Jr.init(e, t), R.init(e, t), (e._zod.processJSONSchema = (t, n, r) => $a(e, t, n, r)))
})
function Xs(e, t = {}) {
  return /* @__PURE__ */ _a(Ys, e, t)
}
function Zs(e, t) {
  return /* @__PURE__ */ va(e, t)
}
const Qs = [`models.json`, `providers.json`, `provider-models.json`, `local-models.json`, `local-runtimes.json`]
G({
  minAppVersion: z().min(1),
  sourceAppVersion: z().min(1),
  revision: H().int().nonnegative(),
  schemaVersion: H().int(),
  files: Ts(z(), z())
})
const $s = G({
    key: z().optional(),
    relPath: z().refine(
      (e) =>
        e.toLowerCase().endsWith(`.gguf`) && !/[\\:]/.test(e) && e.split(`/`).every((e) => e && e !== `.` && e !== `..`)
    ),
    sha256: z().regex(/^[a-f0-9]{64}$/),
    sizeBytes: us().positive(),
    sources: W(
      G({
        source: J([`huggingface`, `hf-mirror`, `modelscope`]),
        repo: z().trim().min(1),
        revision: z().min(1).default(`main`),
        remoteFile: z().min(1).optional()
      })
    ).min(1)
  }),
  ec = `ryzen-hybrid-bridge`
function tc(e, t) {
  return `https://github.com/lianshuang-photo/ryzen-hybrid-bridge/releases/download/v${e}/ryzen-hybrid-bridge-${t}.tgz`
}
const nc = $s.extend({ relPath: z().regex(/^(?:model\.gguf|npu(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)+)$/) }),
  rc = G({
    version: z().regex(/^\d+\.\d+\.\d+$/),
    sha256: $s.shape.sha256,
    sizeBytes: $s.shape.sizeBytes,
    target: J([`linux-x64`, `win32-x64`])
  }),
  ic = J([`Qwen3.5-4B-NPU2`, `Qwen3.5-9B-Acc16-NPU2`]).optional(),
  ac = G({
    format: Y(`gguf`),
    engine: Y(ec),
    architecture: gs().optional(),
    xclbin: ic,
    template: Y(`qwen3.5`).optional(),
    runtime: rc.extend({
      url: z().regex(
        /^https:\/\/github\.com\/lianshuang-photo\/ryzen-hybrid-bridge\/releases\/download\/v\d+\.\d+\.\d+\/[\w.-]+\.tgz$/
      )
    }),
    files: W(nc).min(1)
  }),
  oc = G({
    format: Y(`engine-v1`),
    engine: Y(`external`),
    plugin: rc.extend({ id: Y(`ryzen`), xclbin: ic }),
    files: ac.shape.files
  }).transform(({ plugin: e, files: t }) => ({
    engine: ec,
    format: `gguf`,
    ...(e.xclbin && { xclbin: e.xclbin }),
    runtime: { ...rc.parse(e), url: tc(e.version, e.target) },
    files: t
  })),
  sc = ac.shape.runtime
    .extend({ engine: ac.shape.engine })
    .refine(
      (e) => e.url.includes(`/v` + e.version + `/`) && e.url.endsWith(`-` + e.target + `.tgz`),
      `Runtime asset must match version and target`
    ),
  cc = [
    {
      distribution: K([ac, oc])
        .and(G({ contextWindow: H().max(32768), inputModalities: W(Y(`text`)), functionCall: Y(!1).optional() }))
        .refine(
          (e) =>
            e.files.some((e) => e.relPath === `model.gguf`) &&
            !!e.xclbin == e.files.length > 1 &&
            (e.xclbin || e.runtime.version !== `0.1.0`),
          `Expected a text-only GGUF with a GPU-capable runtime or matching NPU weights and kernel`
        )
        .transform((e) => ({
          ...e,
          files: e.files.map((e) => ({ ...e, key: e.relPath === `model.gguf` ? `weights` : e.relPath }))
        })),
      archive: sc,
      id: ec,
      version: `0.1.2`,
      archiveUrl: tc,
      platforms: [
        {
          target: `linux-x64`,
          sizeBytes: 0x6911f93,
          sha256: `5dec97eb676226f5d2a73c30bc7287c6dba383eaa013f7d0fd1a945b913d72b0`
        },
        {
          target: `win32-x64`,
          sizeBytes: 70387649,
          sha256: `0f1774a275e612239d773f599efe11ada75ce3214e69e69ffe9a8d46b5696a17`
        }
      ]
    }
  ],
  lc = cc.flatMap(({ id: e, version: t, archiveUrl: n, platforms: r }) =>
    r.map((r) => ({ engine: e, ...r, version: t, url: n(t, r.target) }))
  )
function uc(e, t, n) {
  return e.engine === t && e.version.startsWith(n + `.`)
}
function dc(e) {
  return cc.some((t) => t.id === e)
}
const fc = K(cc.map((e) => e.distribution)),
  pc = K(cc.map((e) => e.archive)),
  mc = z()
    .regex(/^[a-z0-9][a-z0-9._-]{0,127}$/)
    .refine((e) => !e.includes(`..`)),
  hc = K([z().min(1), Ts(z(), z())]),
  gc = G({
    id: mc,
    fit: J([`recommended`, `runnable`, `not_recommended`, `unverified`]).nullish(),
    priority: H().optional(),
    contextSize: ds().positive().optional(),
    reason: hc.optional()
  }),
  _c = G({ spdx: z(), url: z() }),
  vc = G({ url: z(), revision: z() }),
  yc = /* @__PURE__ */ new Set([
    `model.safetensors`,
    `chat_template.jinja`,
    `config.json`,
    `model.safetensors.index.json`,
    `preprocessor_config.json`,
    `processor_config.json`,
    `tokenizer.json`,
    `tokenizer_config.json`
  ]),
  bc = $s.extend({ relPath: z().refine((e) => yc.has(e)) }),
  xc = K([
    fc,
    G({ format: Y(`safetensors`), engine: Y(`mlx`), architecture: Y(`qwen3_5`), files: W(bc).length(yc.size) }),
    G({
      format: Y(`gguf`),
      engine: J([`llama-server`, `node-llama-cpp`]).optional(),
      architecture: gs().optional(),
      files: W($s).min(1)
    })
  ]),
  Sc = G({ contextWindow: ds().positive(), inputModalities: W(J([`text`, `image`, `video`, `audio`])).min(1) }),
  Cc = gc
    .extend({
      preset: U().optional(),
      modelId: z().min(1),
      name: hc,
      summary: hc.optional(),
      vendor: z().optional(),
      quant: z().optional(),
      repoLinks: W(z()).optional(),
      group: z().min(1),
      ...Sc.shape,
      functionCall: U().optional(),
      thinkingToggle: U().optional(),
      tunedFor: J([`amd`, `nvidia`, `intel`, `apple`]).nullish(),
      sampling: G({
        temperature: H().nonnegative(),
        topP: H().min(0).max(1),
        topK: ds().nonnegative(),
        presencePenalty: H()
      }).default({ temperature: 0.7, topP: 0.9, topK: 40, presencePenalty: 0 }),
      provenance: G({ license: _c, upstream: vc, conversion: vc.extend({ license: _c }).optional() }).optional()
    })
    .and(xc)
    .transform((e, t) => {
      if (new Set(e.files.map((e) => e.relPath.toLowerCase())).size !== e.files.length)
        return (t.addIssue({ code: `custom`, path: [`files`], message: `Expected distinct model files` }), He)
      let n = e.files.map((e) => {
          let t = e.sources.map((t) => ({ ...t, remoteFile: t.remoteFile ?? e.relPath }))
          return { ...e, sources: [t[0], ...t.slice(1)] }
        }),
        r = Math.min(e.contextSize ?? 32768, e.contextWindow),
        i = e.repoLinks?.length ? e.repoLinks : [...new Set(n.flatMap((e) => e.sources.map((e) => e.repo)))]
      if (`runtime` in e)
        return { ...e, contextSize: r, repoLinks: i, files: e.files.map((e, t) => ({ ...e, sources: n[t].sources })) }
      if (e.format === `safetensors`)
        return e.inputModalities.some((e) => e !== `text` && e !== `image`)
          ? (t.addIssue({
              code: `custom`,
              path: [`inputModalities`],
              message: `MLX Qwen3.5 supports text and image input`
            }),
            He)
          : {
              ...e,
              contextSize: r,
              repoLinks: i,
              files: n.map((e) => ({ ...e, key: e.relPath === `model.safetensors` ? `weights` : e.relPath }))
            }
      let a = 0,
        o = n.map((e) => {
          let t =
            e.key === `projector` || /mmproj/i.test(e.relPath) ? `projector` : ++a === 1 ? `weights` : `weights-${a}`
          return { ...e, key: t }
        }),
        s = n.length - a
      if (!a || s > 1 || (!s && e.inputModalities.some((e) => e !== `text`)))
        return (
          t.addIssue({
            code: `custom`,
            path: [`files`],
            message: `Expected weights and a single projector for media input`
          }),
          He
        )
      if (s && e.engine === `node-llama-cpp`)
        return (t.addIssue({ code: `custom`, path: [`engine`], message: `A projector requires llama-server` }), He)
      let c = e.engine ?? (s ? `llama-server` : `node-llama-cpp`)
      return { ...e, files: o, engine: c, contextSize: r, repoLinks: i }
    }),
  wc = z()
    .min(1)
    .refine((e) => {
      try {
        return (new RegExp(e), !0)
      } catch {
        return !1
      }
    }),
  Tc = G({
    profileId: z().min(1),
    label: hc.optional(),
    match: G({
      platform: z().optional(),
      arch: z().optional(),
      cpuPattern: wc.optional(),
      gpuPattern: wc.optional(),
      minRamGB: H().nonnegative().optional(),
      maxRamGB: H().nonnegative().optional(),
      minVramGB: H().nonnegative().optional(),
      maxVramGB: H().nonnegative().optional()
    }),
    models: W(gc)
  }),
  Ec = G({ target: z(), compatible: z().regex(/^\d+\.\d+$/) }),
  Dc = G({
    version: z().min(1),
    engineRuntimes: W(ys({ engine: z() }))
      .transform((e) => e.filter((e) => dc(e.engine)))
      .pipe(W(pc))
      .default([])
  }).refine(
    ({ engineRuntimes: e }) => new Set(e.map((e) => e.engine + `/` + e.target)).size === e.length,
    `Duplicate engine runtime`
  )
function Oc(e = lc) {
  return G({
    version: z().min(1),
    models: W(Cc.refine((e) => !(`runtime` in e))),
    engineModels: W(ys({ engine: z(), runtime: ms().optional() }))
      .transform((t, n) => {
        let r = []
        for (let i of t) {
          if (i.engine !== `external` && !dc(i.engine)) continue
          let t = Ec.safeParse(i.runtime),
            a = t.success ? e.find((e) => e.target === t.data.target && uc(e, i.engine, t.data.compatible)) : void 0
          if (t.success && !a) continue
          let o = Cc.safeParse(a ? { ...i, runtime: a } : i)
          if (!o.success || !(`runtime` in o.data))
            return (n.addIssue({ code: `custom`, message: `Invalid engine release` }), He)
          r.push(o.data)
        }
        return r
      })
      .optional(),
    officialProfiles: W(Tc)
  }).refine(({ models: e, engineModels: t = [], officialProfiles: n }) => {
    let r = new Set(e.map((e) => e.id))
    return (
      /* @__PURE__ */ new Set([...r, ...t.map((e) => e.id)]).size === e.length + t.length &&
      new Set(n.map((e) => e.profileId)).size === n.length &&
      n.every((e) => e.models.every((e) => r.has(e.id)))
    )
  }, `Duplicate release/profile or unknown recommended release`)
}
const kc = Oc(),
  X = {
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
  Ac = {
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
  jc = { WEB_SEARCH: `web-search`, URL_CONTEXT: `url-context` },
  Mc = { ALL_CHAT_MODELS: `all-chat-models`, MODEL_DEPENDENT: `model-dependent` },
  Nc = {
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
  Pc = { TEXT: `text`, IMAGE: `image`, AUDIO: `audio`, VIDEO: `video`, VECTOR: `vector` },
  Fc = { USD: `USD`, CNY: `CNY` },
  Ic = {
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
function Z(e) {
  return Object.values(e)
}
const Lc = J(Z(X)),
  Rc = z().min(1),
  zc = z().min(1),
  Bc = z().min(1),
  Vc = G({ min: H(), max: H() }).refine((e) => e.min <= e.max, { message: `min must be less than or equal to max` })
G({ min: z(), max: z() })
const Hc = J(Z(Fc)).optional(),
  Q = G({ perMillionTokens: H().nonnegative().nullable(), currency: Hc }),
  Uc = Ts(z(), ms()).optional()
function $(e, { min: t } = {}) {
  let n = W(ms()).transform((t) =>
    t.reduce((t, n) => {
      let r = e.safeParse(n)
      return (r.success && t.push(r.data), t)
    }, [])
  )
  return t === void 0 ? n : n.refine((e) => e.length >= t, { message: `expected at least ${t} recognized value(s)` })
}
const Wc = J(Z(Pc)),
  Gc = J(Z(Ac)),
  Kc = J(Z(Nc)),
  qc = G({ min: H().nonnegative().optional(), max: H().positive().optional(), default: H().nonnegative().optional() })
    .refine((e) => (e.min == null) == (e.max == null), { message: `min and max must be both present or both absent` })
    .refine((e) => e.min == null || e.max == null || e.min <= e.max, {
      message: `min must be less than or equal to max`
    }),
  Jc = J(Z(Ic)),
  Yc = q(`kind`, [
    G({ kind: Y(`effort`), values: $(Jc, { min: 1 }), default: Jc.optional() }),
    G({ kind: Y(`budget`), min: H().nonnegative(), max: H().positive(), default: H().nonnegative().optional() }),
    G({ kind: Y(`toggle`), default: U().optional() })
  ]),
  Xc = J([`effort`, `budget`, `adaptive-always`, `adaptive-between-tools`])
G({
  pattern: z().refine(
    (e) => {
      try {
        return (new RegExp(e, `i`), !0)
      } catch {
        return !1
      }
    },
    { message: `pattern must be a valid regular expression` }
  ),
  effort: $(Jc, { min: 1 }).optional(),
  toggle: U().optional(),
  budget: G({ min: H().nonnegative(), max: H().positive() })
    .refine((e) => e.min <= e.max, { message: `budget min must be <= max` })
    .optional(),
  template: Y(!0).optional(),
  wireDialect: Xc.optional()
}).refine(
  (e) =>
    e.template !== !0 || e.effort !== void 0 || e.toggle !== void 0 || e.budget !== void 0 || e.wireDialect !== void 0,
  { message: `a template rule with no knobs declares nothing — drop it or make it a profile` }
)
const Zc = G({
    controls: $(Yc).optional(),
    thinkingTokenLimits: qc.optional(),
    supportedEfforts: $(Jc).optional(),
    defaultEffort: Jc.optional(),
    wireDialect: Xc.optional()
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
  Qc = J([`generate`, `edit`, `remix`, `upscale`, `merge`]),
  $c = G({ type: Y(`switch`), default: U().optional() }),
  el = G({
    type: Y(`enum`),
    options: W(z()).min(1),
    default: z().optional(),
    render: J([`select`, `chips`]).optional(),
    columns: H().int().positive().optional()
  }),
  tl = G({ type: Y(`range`), min: H(), max: H(), default: H().optional(), step: H().optional() }).refine(
    (e) => e.min <= e.max,
    { message: `min must be ≤ max` }
  ),
  nl = G({
    type: Y(`range`),
    min: H().int(),
    max: H().int(),
    default: H().int().optional(),
    step: H().int().positive().default(1)
  }).refine((e) => e.min <= e.max, { message: `min must be ≤ max` }),
  rl = q(`type`, [
    $c,
    el,
    tl,
    G({ type: Y(`size`), minSide: H(), maxSide: H(), pairedEnumKey: z().optional() }),
    G({ type: Y(`text`), multiline: U().optional() })
  ]),
  il = [Nc.NUM_IMAGES, Nc.MAX_IMAGES, Nc.NUM_INFERENCE_STEPS, Nc.SAFETY_TOLERANCE, Nc.OUTPUT_COMPRESSION],
  al = G({
    modes: Es(
      Qc,
      G({
        supports: Es(Kc, rl).transform((e, t) => {
          let n = { ...e }
          for (let r of il) {
            let i = e[r]
            if (i === void 0) continue
            let a = nl.safeParse(i)
            if (a.success) n[r] = a.data
            else for (let e of a.error.issues) t.addIssue({ ...e, path: [r, ...e.path] })
          }
          return n
        }),
        maxInputImages: H().int().positive().optional(),
        vendorTransport: G({
          endpoint: z().regex(/^\/(?!\/)/, `vendor transport endpoint must be a root-relative path, not a URL`),
          isSync: U().optional()
        }).optional(),
        requirePrompt: U().optional()
      })
    )
  }),
  ol = G({
    temperature: G({ supported: U(), range: Vc.optional() }).default({ supported: !0 }),
    topP: G({ supported: U(), range: Vc.optional() }).default({ supported: !0 }),
    topK: G({ supported: U(), range: Vc.optional() }).default({ supported: !1 }),
    frequencyPenalty: U().default(!0),
    presencePenalty: U().default(!0),
    maxTokens: U().default(!0),
    stopSequences: U().default(!0),
    systemMessage: U().default(!0)
  }),
  sl = G({
    input: Q,
    output: Q,
    cacheRead: Q.optional(),
    cacheWrite: Q.optional(),
    inputTokenTiers: W(
      G({
        minInputTokens: H().int().positive().refine(Number.isSafeInteger),
        input: Q,
        output: Q,
        cacheRead: Q.optional(),
        cacheWrite: Q.optional()
      })
    ).optional(),
    perImage: G({ price: H(), currency: Hc, unit: J([`image`, `pixel`]).optional() }).optional(),
    perMinute: G({ price: H(), currency: Hc }).optional()
  })
function cl(e, t) {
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
    r = n[0]?.rate.currency ?? Fc.USD
  for (let { rate: e, path: i } of n)
    (e.currency ?? Fc.USD) !== r &&
      t.addIssue({ code: `custom`, path: [...i, `currency`], message: `pricing currencies must match` })
}
const ll = sl.superRefine(cl),
  ul = sl.partial().superRefine(cl),
  dl = G({
    id: Rc,
    name: z(),
    description: z().optional(),
    capabilities: $(Gc)
      .refine((e) => new Set(e).size === e.length, { message: `Capabilities must be unique` })
      .optional(),
    inputModalities: $(Wc)
      .refine((e) => new Set(e).size === e.length, { message: `Input modalities must be unique` })
      .optional(),
    outputModalities: $(Wc)
      .refine((e) => new Set(e).size === e.length, { message: `Output modalities must be unique` })
      .optional(),
    endpointTypes: $(Lc).optional(),
    contextWindow: H().optional(),
    maxOutputTokens: H().optional(),
    maxInputTokens: H().optional(),
    pricing: ll.optional(),
    reasoning: Zc.optional(),
    parameterSupport: ol.optional(),
    imageGeneration: al.optional(),
    family: z().optional(),
    ownedBy: z().optional(),
    openWeights: U().optional(),
    metadata: Uc
  }),
  fl = G({ version: Bc, models: $(dl) }),
  pl = {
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
  ml = J(
    /* @__PURE__ */ `reasoningEffort,reasoningSummary,reasoning_effort,reasoning.effort,reasoning.enabled,reasoning.exclude,reasoning.max_tokens,thinking.type,thinking.budget_tokens,thinking.budgetTokens,thinking.display,effort,sendReasoning,enable_thinking,thinking_budget,incremental_output,disable_reasoning,reasoning_budget,chat_template_kwargs.enable_thinking,chat_template_kwargs.thinking,chat_template_kwargs.thinking_mode,chat_template_kwargs.thinking_budget,extra_body.google.thinking_config.thinking_budget,extra_body.google.thinking_config.include_thoughts,extra_body.thinking.type,extra_body.thinking_budget,extra_body.reasoning_effort,thinkingConfig.includeThoughts,thinkingConfig.thinkingBudget,thinkingConfig.thinkingLevel,reasoningConfig.type,reasoningConfig.budgetTokens,reasoningConfig.maxReasoningEffort,think`.split(
      `,`
    )
  ),
  hl = J(Z(Ic)),
  gl = G({
    target: ml,
    value: q(`source`, [
      G({ source: Y(`literal`), value: K([z(), H(), U()]) }),
      G({ source: Y(`effort`) }),
      G({ source: Y(`budget`) }),
      G({ source: Y(`assistant-summary`) })
    ])
  }),
  _l = G({
    target: ml,
    value: q(`source`, [
      G({ source: Y(`literal`), value: K([z(), H(), U()]) }),
      G({ source: Y(`effort`) }),
      G({ source: Y(`assistant-summary`) })
    ])
  }),
  vl = G({
    min: H().nonnegative().optional(),
    autoValue: H().optional(),
    clampToMaxTokens: U().optional(),
    missing: q(`type`, [
      G({ type: Y(`omit-value`) }),
      G({ type: Y(`omit-mode`) }),
      G({ type: Y(`fallback`), value: H() })
    ])
  }),
  yl = Es(hl, hl).optional(),
  bl = K([
    G({ operations: W(_l).min(1), effortMap: yl }),
    G({
      operations: W(gl)
        .min(1)
        .refine((e) => e.some((e) => e.value.source === `budget`), {
          message: `reasoning budget mode must contain a budget operation`
        }),
      effortMap: yl,
      budget: vl
    })
  ]),
  xl = G({
    disabled: Y(!0).optional(),
    default: bl.optional(),
    off: bl.optional(),
    auto: bl.optional(),
    effort: bl.optional()
  }).refine((e) => e.disabled === !0 || e.default || e.off || e.auto || e.effort, {
    message: `reasoning wire profile must declare a mode or be disabled`
  })
G({ wire: xl, budgetWire: xl.optional(), alwaysOnWire: xl.optional(), betweenToolsWire: xl.optional() })
const Sl = Z(X),
  Cl = J([`global`, `cn`]),
  wl = J([`openai-priority`, `claude-code`]),
  Tl = J([`standard`, `auto`, `fast`, `flex`]),
  El = W(Tl)
    .min(1)
    .refine((e) => new Set(e).size === e.length, { message: `service tier options must be unique` })
    .refine((e) => e.includes(`standard`), { message: `service tier options must include standard` }),
  Dl = G({
    default: Tl,
    options: El,
    wire: G({
      delivery: q(`type`, [
        G({ type: Y(`provider-option`), key: z().min(1) }),
        G({ type: Y(`request-body`), key: z().min(1) })
      ]),
      values: Es(Tl, z().min(1))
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
  Ol = G({
    id: J(Z(jc)),
    modelScope: J(Z(Mc)).default(Mc.MODEL_DEPENDENT),
    endpointTypes: $(Lc).optional(),
    vendors: $(J(Object.keys(pl))).optional()
  }),
  kl = (e) => G({ type: Y(e), wire: xl.optional() }),
  Al = q(`type`, [kl(`openai-chat`), kl(`openai-responses`), kl(`anthropic`), kl(`gemini`), kl(`ollama`), kl(`none`)])
Al.options.map((e) => e.shape.type.value)
const jl = G({
    website: G({
      billing: V().optional(),
      official: V().optional(),
      docs: V().optional(),
      apiKey: V().optional(),
      models: V().optional()
    })
  }),
  Ml = G({ streamOptions: U().optional(), developerRole: U().optional(), reasoningSummary: U().optional() }),
  Nl = G({
    baseUrl: V().optional(),
    modelsApiUrls: G({
      default: V().optional(),
      embedding: V().optional(),
      image: V().optional(),
      reranker: V().optional()
    }).optional(),
    reasoningFormat: Al.optional(),
    adapterFamily: z().optional(),
    dialect: Ml.optional(),
    requestControls: G({ serviceTier: Dl.optional() }).optional()
  }),
  Pl = G({
    version: Bc,
    providers: $(
      G({
        id: zc,
        presetProviderId: zc.optional(),
        name: z(),
        availableInEditions: $(Cl, { min: 1 }).optional(),
        description: z().optional(),
        endpointConfigs: Ts(
          z().refine((e) => Sl.includes(e), {
            message: `Invalid endpoint type key, must be one of: ${Z(X).join(`, `)}`
          }),
          Nl
        ).optional(),
        defaultChatEndpoint: Lc.nullable().default(null),
        modelListSource: J([`api`, `registry`]).default(`api`),
        supplementModelsFromRegistry: U().optional(),
        modelResolution: q(`source`, [
          G({ source: Y(`catalog`) }),
          G({
            source: Y(`provider`),
            defaults: dl
              .pick({
                capabilities: !0,
                inputModalities: !0,
                outputModalities: !0,
                endpointTypes: !0,
                imageGeneration: !0
              })
              .required({ capabilities: !0, inputModalities: !0, outputModalities: !0, endpointTypes: !0 })
              .extend({ supportsStreaming: U() })
          })
        ]).optional(),
        authMethods: $(J([`api-key`, `oauth`, `external-cli`])).optional(),
        authOptional: U().default(!1),
        serverTools: $(Ol).default([]),
        reportsActualCost: U().default(!1),
        reportedCostCurrency: Hc,
        fastMode: G({ transport: wl, serviceTier: z().optional() }).optional(),
        metadata: Uc.and(jl)
      }).refine((e) => (e.endpointConfigs && e.defaultChatEndpoint ? e.defaultChatEndpoint in e.endpointConfigs : !0), {
        message: `defaultChatEndpoint must exist as a key in endpointConfigs`
      })
    )
  }),
  Fl = G({ add: $(Gc).optional(), remove: $(Gc).optional(), force: $(Gc).optional() }),
  Il = J([
    X.OPENAI_RESPONSES,
    X.OPENAI_CHAT_COMPLETIONS,
    X.ANTHROPIC_MESSAGES,
    X.GOOGLE_GENERATE_CONTENT,
    X.OLLAMA_CHAT,
    X.OLLAMA_GENERATE,
    X.OPENAI_TEXT_COMPLETIONS
  ]),
  Ll = G({ support: Zc.optional(), wire: xl.optional() }).refine((e) => e.support || e.wire, {
    message: `provider-model reasoning contract must declare support or wire`
  }),
  Rl = {
    'local-models.json': kc,
    'local-runtimes.json': Dc,
    'models.json': fl,
    'providers.json': Pl,
    'provider-models.json': G({
      version: Bc,
      overrides: $(
        G({
          providerId: zc,
          modelId: Rc,
          apiModelId: z().optional(),
          modelVariants: W(z().min(1)).optional(),
          capabilities: Fl.optional(),
          limits: G({
            contextWindow: H().optional(),
            maxOutputTokens: H().optional(),
            maxInputTokens: H().optional()
          }).optional(),
          pricing: ul.optional(),
          reasoningContracts: Es(Il, Ll).optional(),
          supportsFastMode: U().optional(),
          requestControls: G({ serviceTier: G({ options: El }).optional() }).optional(),
          parameterSupport: ol.partial().optional(),
          endpointTypes: $(Lc).optional(),
          inputModalities: $(Wc).optional(),
          outputModalities: $(Wc).optional(),
          name: z().optional(),
          description: z().optional(),
          family: z().optional(),
          ownedBy: z().optional(),
          imageGeneration: al.optional(),
          disabled: U().optional(),
          replaceWith: Rc.optional(),
          reason: z().optional()
        })
      )
    })
  },
  zl = 6
function Bl(e) {
  return e && typeof e == `object` && `issues` in e
    ? JSON.stringify(e.issues)
    : e instanceof Error
      ? e.message
      : String(e)
}
function Vl(e, t) {
  Rl[e].parse(t)
}
function Hl(n) {
  for (let r of Qs)
    try {
      Vl(r, JSON.parse(e(t.join(n, r), `utf8`)))
    } catch (e) {
      throw Error(`${r} is not compatible with registry schema v6: ${Bl(e)}`)
    }
}
if (process.argv[1] && t.resolve(process.argv[1]) === n(import.meta.url)) {
  let e = process.argv[2]
  if (!e) (console.error(`Usage: node vN-validator.mjs <catalog-data-directory>`), (process.exitCode = 1))
  else
    try {
      ;(Hl(t.resolve(e)), console.log(`Catalog is compatible with frozen registry schema v6`))
    } catch (e) {
      ;(console.error(e instanceof Error ? e.message : e), (process.exitCode = 1))
    }
}
export { zl as schemaVersion, Hl as validateCatalogDirectory, Vl as validateCatalogFile }
