// SPDX-License-Identifier: AGPL-3.0-only
// A checker for the SolidWorks macros (.swb) ScanRuler writes, so that a
// macro that would not compile or would call SolidWorks wrongly fails a test
// here and not in the user's SolidWorks. It is no VBA parser: it knows the
// shape of what the macro writers emit — procedures, block statements, one
// statement or a single-line If per line, labels and GoTo — and checks what
// the Basic editor would refuse (an unclosed block, a missing label, a
// duplicate or undeclared name, a procedure called with the wrong arguments
// or a ByRef argument of another type) and what SolidWorks would take
// wrongly (a member it has not, the wrong number or kind of arguments, an
// enum value it does not know), against the table in solidworksApi.ts.

import { SKETCH_CONSTRAINTS, SOLIDWORKS_API } from './solidworksApi'

export interface SwbIssue {
  line: number
  message: string
}

interface Param {
  name: string
  type: string
  byRef: boolean
  optional: boolean
}

interface Proc {
  kind: 'sub' | 'function'
  name: string
  params: Param[]
  line: number
}

interface Scope {
  proc: Proc
  vars: Map<string, string>
  labels: Map<string, number>
  jumps: { label: string; line: number }[]
  blocks: { kind: string; line: number }[]
}

const KEYWORDS = new Set(
  (
    'and as byref byval call case const dim do each else elseif empty end error exit explicit false for ' +
    'function goto if in is let like loop me mod new next not nothing null on option optional or preserve ' +
    'private public redim resume select set static step sub then to true until wend while with xor'
  ).split(' '),
)

/** What VBA itself provides: functions, objects and constants. */
const BUILTINS = new Set(
  (
    'abs application array atn cbool cdbl chr cint clng cos createobject cstr cvar err exp fix format int instr instrrev isarray kill ' +
    'iif isempty isnull isnumeric isobject join lbound lcase left len log mid msgbox now replace right round sgn sin ' +
    'space split sqr str tan trim typename ubound ucase val vartype vbcrlf vblf'
  ).split(' '),
)

/** SolidWorks' own constants, by name, from its constant type library —
 *  which SolidWorks references for a macro it runs. Only those whose
 *  numbers are not known here; every other is written as its number. */
const SW_CONSTANTS = new Set(['swfmsweep', 'swfmsweepcut'])

/** The Windows-1252 characters above Latin-1's that the code page has. */
const CP1252_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ')

const IDENT = /[A-Za-z_]\w*/y

export function lintSwb(text: string): SwbIssue[] {
  const issues: SwbIssue[] = []
  const report = (line: number, message: string): void => {
    issues.push({ line, message })
  }

  checkFile(text, report)
  const lines = logicalLines(text, report)
  const procs = collectProcs(lines, report)

  const moduleVars = new Map<string, string>()
  let scope = null as Scope | null

  for (const { no, code } of lines) {
    let rest = code.trim()
    if (!rest) continue
    const label = /^([A-Za-z_]\w*):(?!=)\s*(.*)$/.exec(rest)
    if (label && !KEYWORDS.has(label[1].toLowerCase())) {
      if (!scope) report(no, `label ${label[1]} outside a procedure`)
      else if (scope.labels.has(label[1].toLowerCase())) report(no, `label ${label[1]} twice in ${scope.proc.name}`)
      else scope.labels.set(label[1].toLowerCase(), no)
      rest = label[2]
      if (!rest) continue
    }
    for (const s of splitTop(rest, ':')) statement(s.trim(), no)
  }
  if (scope) report(lines.at(-1)?.no ?? 0, `${scope.proc.name} is not closed`)
  return issues

  function statement(s: string, no: number): void {
    if (!s) return
    if (!balanced(s)) return report(no, `unbalanced parentheses: ${s}`)
    if (/(^|[^<>])=\s*=|[+*/&^]\s*[*/&^=]|(^|[^<>=])\s*=\s*[*/&^]/.test(s)) report(no, `two operators in a row: ${s}`)
    if (/([+\-*/&^=<>,]|\b(?:And|Or|Not|Mod))\s*$/i.test(s)) report(no, `the statement ends in an operator: ${s}`)

    const words = s.split(/\s+/)
    const w0 = words[0].toLowerCase()
    const w1 = (words[1] ?? '').toLowerCase()

    // Procedures.
    const head = /^(?:(?:private|public)\s+)?(sub|function)\s+([A-Za-z_]\w*)/i.exec(s)
    if (head) {
      const proc = procs.get(head[2].toLowerCase())
      if (scope) report(no, `${head[2]} starts inside ${scope.proc.name}`)
      if (!proc) return
      scope = { proc, vars: new Map(), labels: new Map(), jumps: [], blocks: [] }
      for (const p of proc.params) scope.vars.set(p.name.toLowerCase(), p.type)
      if (proc.kind === 'function') scope.vars.set(proc.name.toLowerCase(), 'function')
      return
    }
    if (w0 === 'end' && (w1 === 'sub' || w1 === 'function')) {
      if (!scope) return report(no, `End ${words[1]} without a procedure`)
      if (scope.proc.kind !== w1) report(no, `End ${words[1]} closes ${scope.proc.kind === 'sub' ? 'Sub' : 'Function'} ${scope.proc.name}`)
      for (const b of scope.blocks) report(b.line, `${b.kind} is not closed before the end of ${scope.proc.name}`)
      for (const j of scope.jumps) {
        if (!scope.labels.has(j.label.toLowerCase())) report(j.line, `jumps to ${j.label}, which ${scope.proc.name} has not`)
      }
      scope = null
      return
    }

    // Declarations.
    if (w0 === 'attribute' || w0 === 'option') {
      if (scope) report(no, `${words[0]} inside a procedure`)
      return
    }
    if (w0 === 'dim' || w0 === 'const' || w0 === 'static' || (!scope && (w0 === 'private' || w0 === 'public'))) {
      declare(s.slice(words[0].length), no)
      return
    }
    if (!scope) return report(no, `a statement outside a procedure: ${s}`)
    const sc: Scope = scope
    if (w0 === 'redim') {
      const m = /^redim\s+(?:preserve\s+)?([A-Za-z_]\w*)\s*\((.*)\)\s*(?:as\s+(\w+))?$/i.exec(s)
      if (!m) return report(no, `ReDim of what: ${s}`)
      if (!lookup(m[1])) sc.vars.set(m[1].toLowerCase(), `${(m[3] ?? 'variant').toLowerCase()}()`)
      expression(m[2], no)
      return
    }

    // Blocks.
    const open = (kind: string): void => {
      sc.blocks.push({ kind, line: no })
    }
    const close = (kind: string, closer: string) => {
      const top = sc.blocks.at(-1)
      if (top?.kind !== kind) return report(no, `${closer} closes ${top ? `the ${top.kind} of line ${top.line}` : 'nothing'}`)
      sc.blocks.pop()
    }
    if (w0 === 'if' || w0 === 'elseif') {
      const then = /\bthen\b/i.exec(s)
      if (!then) return report(no, `${words[0]} without Then: ${s}`)
      expression(s.slice(words[0].length, then.index), no)
      const after = s.slice(then.index + 4).trim()
      if (w0 === 'elseif') {
        if (sc.blocks.at(-1)?.kind !== 'If') report(no, 'ElseIf outside an If block')
        if (after) report(no, 'ElseIf with a statement after Then')
        return
      }
      if (!after) return open('If')
      for (const part of splitWord(after, 'else')) statement(part.trim(), no)
      return
    }
    if (w0 === 'else') {
      if (sc.blocks.at(-1)?.kind !== 'If') report(no, 'Else outside an If block')
      if (words.length > 1) report(no, `Else with a statement after it: ${s}`)
      return
    }
    if (w0 === 'end' && w1 === 'if') return close('If', 'End If')
    if (w0 === 'end' && w1 === 'with') return close('With', 'End With')
    if (w0 === 'end' && w1 === 'select') return close('Select', 'End Select')
    if (w0 === 'for') {
      open('For')
      const m = /^for\s+(?:each\s+)?([A-Za-z_]\w*)\s*(?:=|\s+in\s+)(.*)$/i.exec(s)
      if (!m) return report(no, `For of what: ${s}`)
      expression(m[1], no)
      expression(m[2].replace(/\b(?:to|step)\b/gi, ','), no)
      return
    }
    if (w0 === 'next') return close('For', 'Next')
    if (w0 === 'do') {
      open('Do')
      expression(s.slice(2).replace(/^\s*(?:while|until)\b/i, ''), no)
      return
    }
    if (w0 === 'loop') {
      close('Do', 'Loop')
      expression(s.slice(4).replace(/^\s*(?:while|until)\b/i, ''), no)
      return
    }
    if (w0 === 'while') {
      open('While')
      expression(s.slice(5), no)
      return
    }
    if (w0 === 'wend') return close('While', 'Wend')
    if (w0 === 'with') {
      open('With')
      expression(s.slice(4), no)
      return
    }
    if (w0 === 'select' && w1 === 'case') {
      open('Select')
      expression(s.slice(s.toLowerCase().indexOf('case') + 4), no)
      return
    }
    if (w0 === 'case') {
      if (sc.blocks.at(-1)?.kind !== 'Select') report(no, 'Case outside a Select Case')
      if (!/^case\s+else$/i.test(s)) expression(s.slice(4).replace(/\b(?:is|to)\b/gi, ','), no)
      return
    }

    // Jumps.
    if (w0 === 'exit') {
      const of = { sub: 'sub', function: 'function', for: 'For', do: 'Do' }[w1]
      if (!of) return report(no, `Exit of what: ${s}`)
      if (of === 'sub' || of === 'function') {
        if (sc.proc.kind !== of) report(no, `Exit ${words[1]} inside ${sc.proc.kind === 'sub' ? 'Sub' : 'Function'} ${sc.proc.name}`)
      } else if (!sc.blocks.some((b) => b.kind === of)) report(no, `Exit ${words[1]} outside a ${of} loop`)
      return
    }
    const jump = /^(?:on\s+error\s+)?goto\s+([A-Za-z_]\w*|0)$/i.exec(s) ?? /^resume\s+([A-Za-z_]\w*|0)$/i.exec(s)
    if (jump) {
      const target = jump[1].toLowerCase()
      if (target !== '0' && target !== 'next') sc.jumps.push({ label: jump[1], line: no })
      return
    }
    if (/^on\s+error\s+resume\s+next$/i.test(s) || /^resume$/i.test(s)) return
    if (/^(?:on|goto|resume)\b/i.test(s)) return report(no, `a jump not understood: ${s}`)
    if (w0 === 'end' && words.length === 1) return

    // A call or an assignment.
    let body = s.replace(/^(?:set|let)\s+/i, '')
    const call = /^call\s+/i.test(body)
    if (call) body = body.replace(/^call\s+/i, '')
    const end = chainEnd(body)
    if (end < 0) return report(no, `a statement not understood: ${s}`)
    const after = body.slice(end).trim()
    if (after.startsWith('=')) {
      if (call) report(no, `Call with an assignment: ${s}`)
      expression(body.slice(0, end), no, true)
      expression(after.slice(1), no)
      return
    }
    if (/^set\s+/i.test(s)) return report(no, `Set without =: ${s}`)
    // A statement call, `Name a, b` or `obj.Member a, b`: the arguments as
    // if bracketed, so that they are checked as any other call's.
    expression(after ? `${body.slice(0, end)}(${after})` : `${body.slice(0, end)}()`, no)
  }

  /** `Dim a As T, b() As T` (or Const), each name into the scope it is in. */
  function declare(list: string, no: number): void {
    const vars = scope ? scope.vars : moduleVars
    for (const d of splitTop(list, ',')) {
      const m = /^\s*(?:withevents\s+)?([A-Za-z_]\w*)\s*(\([^)]*\))?\s*(?:as\s+(?:new\s+)?([\w.]+))?\s*(?:=\s*(.*))?$/i.exec(d)
      if (!m) {
        report(no, `a declaration not understood: ${d.trim()}`)
        continue
      }
      const name = m[1].toLowerCase()
      if (vars.has(name) || (!scope && procs.has(name))) report(no, `${m[1]} declared twice`)
      vars.set(name, `${(m[3] ?? 'variant').toLowerCase()}${m[2] ? '()' : ''}`)
      if (m[4]) expression(m[4], no)
    }
  }

  function lookup(name: string): string | undefined {
    const k = name.toLowerCase()
    return scope?.vars.get(k) ?? moduleVars.get(k)
  }

  /** Every name and call in an expression, checked. `target` is the left
   *  side of an assignment, whose last member is set, not called. */
  function expression(e: string, no: number, target = false): void {
    for (let i = 0; i < e.length; ) {
      const c = e[i]
      if (/[0-9]/.test(c)) {
        const n = /\d*\.?\d+(?:e[+-]?\d+)?[#!&%@]?/iy
        n.lastIndex = i
        i = n.exec(e) ? n.lastIndex : i + 1
        continue
      }
      IDENT.lastIndex = i
      const id = IDENT.exec(e)
      if (!id || (i > 0 && /\w/.test(e[i - 1]))) {
        i++
        continue
      }
      const name = id[0]
      const lower = name.toLowerCase()
      let j = IDENT.lastIndex
      const member = i > 0 && e[i - 1] === '.'
      let args: string[] | null = null
      let k = j
      while (k < e.length && e[k] === ' ') k++
      // `f (x)` with a space is a bracketed argument in VBA, not a call's
      // brackets, but the macros never write it; take it as the brackets.
      if (e[k] === '(') {
        const close = matching(e, k)
        args = splitTop(e.slice(k + 1, close), ',')
        if (args.length === 1 && args[0].trim() === '') args = []
        j = close + 1
        for (const a of args) expression(a, no)
      }
      if (member) memberCall(name, args, no, target && j >= e.trimEnd().length)
      else if (KEYWORDS.has(lower) || /^[#!&%@]/.test(e[j] ?? '')) {
        // A keyword, or a typed literal's suffix.
      } else if (lookup(name) !== undefined) {
        // A variable, or an array element.
      } else if (procs.has(lower)) procCall(procs.get(lower)!, args ?? [], no)
      else if (!BUILTINS.has(lower) && !SW_CONSTANTS.has(lower)) report(no, `${name} is neither declared nor defined`)
      i = j
    }
  }

  function memberCall(name: string, args: string[] | null, no: number, assigned: boolean): void {
    const api = SOLIDWORKS_API[name]
    if (!api) return report(no, `.${name} is not in the SolidWorks API table`)
    const given = args ?? []
    if (assigned && args === null) return
    const shapes = Array.isArray(api.args) ? api.args : [api.args]
    const fits = shapes.filter((shape) => given.length <= shape.length && given.length >= (api.min ?? shape.length))
    if (!fits.length) {
      return report(no, `.${name} takes ${shapes.map((x) => x.length).join(' or ')} arguments, given ${given.length}`)
    }
    const problems = fits.map((shape) => argumentProblems(name, shape, given, api))
    const best = problems.find((p) => p.length === 0) ?? problems[0]
    for (const p of best) report(no, p)
  }

  function argumentProblems(name: string, shape: string, given: string[], api: (typeof SOLIDWORKS_API)[string]): string[] {
    const out: string[] = []
    given.forEach((raw, k) => {
      const a = raw.trim()
      const kind = shape[k]
      const what = `.${name} argument ${k + 1}`
      if (a === '') {
        if (k < (api.min ?? shape.length)) out.push(`${what} is left out`)
        return
      }
      const lit = literal(a)
      if (!lit) return
      if (kind === 'b' && lit !== 'bool') out.push(`${what} wants a Boolean, given ${a}`)
      if ((kind === 'i' || kind === 'd') && lit !== 'int' && lit !== 'real') out.push(`${what} wants a number, given ${a}`)
      if (kind === 'i' && lit === 'real') out.push(`${what} wants a whole number, given ${a}`)
      if (kind === 's' && lit !== 'string') out.push(`${what} wants a String, given ${a}`)
      if (lit === 'int') {
        const v = Number(a)
        const values = api.values?.[k]
        if (values && !values.includes(v)) out.push(`${what} is ${v}, not one of ${values.join(', ')}`)
        const flags = api.flags?.[k]
        if (flags !== undefined && (v < 0 || (v & ~flags) !== 0)) out.push(`${what} sets flags ${v} has not`)
      }
    })
    return out
  }

  function procCall(proc: Proc, args: string[], no: number): void {
    const max = proc.params.length
    const min = proc.params.filter((p) => !p.optional).length
    if (args.length < min || args.length > max) {
      return report(no, `${proc.name} takes ${min === max ? max : `${min} to ${max}`} arguments, given ${args.length}`)
    }
    args.forEach((raw, k) => {
      const p = proc.params[k]
      if (!p.byRef || p.type === 'variant') return
      // A variable passed ByRef must be of the parameter's type, or VBA
      // refuses to compile ("ByRef argument type mismatch"); an expression
      // is passed as a copy and converted.
      const m = /^([A-Za-z_]\w*)(\s*\(.*\))?$/.exec(raw.trim())
      if (!m) return
      let type = lookup(m[1])
      if (type === undefined || type === 'function') return
      if (m[2]) {
        if (!type.endsWith('()')) return
        type = type.slice(0, -2)
      }
      if (type !== p.type) report(no, `${proc.name} takes ${p.name} ByRef As ${p.type}, given ${m[1]} As ${type}`)
    })
  }
}

/** The text with comments taken off, strings kept, and lines joined where
 *  they go on (` _`), each with the number of the line it starts on. */
function logicalLines(text: string, report: (line: number, message: string) => void): { no: number; code: string }[] {
  const out: { no: number; code: string }[] = []
  let pending: { no: number; code: string } | null = null
  text.split(/\r?\n/).forEach((raw, i) => {
    const no = i + 1
    let code = ''
    let inString = false
    for (let k = 0; k < raw.length; k++) {
      const c = raw[k]
      if (c === '"') inString = !inString
      else if (!inString && c === "'") break
      code += c
    }
    if (inString) report(no, 'a string is not closed')
    const constants = [...code.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1].replace(/""/g, '"'))
    for (const c of constants) {
      if (/^sg[A-Z0-9_]+$/.test(c) && !SKETCH_CONSTRAINTS.has(c)) report(no, `${c} is no sketch relation SolidWorks knows`)
    }
    // Each string as an empty one: what is in it is no code.
    code = code.replace(/"(?:[^"]|"")*"/g, '""')
    if (/^rem\b/i.test(code.trim())) code = ''
    const goesOn = /\s_$/.test(code)
    if (goesOn) code = code.slice(0, -1)
    if (pending) pending.code += ' ' + code
    else pending = { no, code }
    if (!goesOn) {
      out.push(pending)
      pending = null
    }
  })
  if (pending) out.push(pending)
  return out
}

function collectProcs(lines: { no: number; code: string }[], report: (line: number, message: string) => void): Map<string, Proc> {
  const procs = new Map<string, Proc>()
  for (const { no, code } of lines) {
    const m = /^\s*(?:(?:private|public)\s+)?(sub|function)\s+([A-Za-z_]\w*)\s*\((.*)\)\s*(?:as\s+[\w.]+(?:\(\))?)?\s*$/i.exec(code)
    if (!m) {
      if (/^\s*(?:(?:private|public)\s+)?(?:sub|function)\b/i.test(code)) report(no, `a procedure heading not understood: ${code.trim()}`)
      continue
    }
    const params: Param[] = []
    for (const p of m[3].trim() ? splitTop(m[3], ',') : []) {
      const q = /^\s*(optional\s+)?(byval\s+|byref\s+)?([A-Za-z_]\w*)(\(\))?\s*(?:as\s+([\w.]+))?\s*(?:=.*)?$/i.exec(p)
      if (!q) {
        report(no, `a parameter not understood: ${p.trim()}`)
        continue
      }
      params.push({
        name: q[3],
        type: `${(q[5] ?? 'variant').toLowerCase()}${q[4] ? '()' : ''}`,
        byRef: !/byval/i.test(q[2] ?? ''),
        optional: !!q[1],
      })
    }
    const key = m[2].toLowerCase()
    if (procs.has(key)) report(no, `${m[2]} is defined twice`)
    else procs.set(key, { kind: m[1].toLowerCase() as Proc['kind'], name: m[2], params, line: no })
  }
  return procs
}

/** CRLF line ends, a CRLF at the end, and nothing Windows-1252 lacks. */
function checkFile(text: string, report: (line: number, message: string) => void): void {
  const lineOf = (at: number) => text.slice(0, at).split('\n').length
  const bare = /\r(?!\n)|(?<!\r)\n/.exec(text)
  if (bare) report(lineOf(bare.index), 'a line ends without CRLF')
  if (text.length && !text.endsWith('\r\n')) report(lineOf(text.length), 'the last line has no CRLF')
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    const ok = c === 9 || c === 10 || c === 13 || (c >= 0x20 && c < 0x7f) || (c >= 0xa0 && c <= 0xff) || CP1252_EXTRA.has(text[i])
    if (!ok) report(lineOf(i), `U+${c.toString(16).toUpperCase().padStart(4, '0')} is not in Windows-1252`)
  }
}

/** Where the name or member chain a statement starts with ends:
 *  `a`, `a(1).b.c(2, 3)`; -1 when it starts with none. */
function chainEnd(s: string): number {
  let i = 0
  for (;;) {
    IDENT.lastIndex = i
    if (!IDENT.exec(s)) return -1
    i = IDENT.lastIndex
    while (s[i] === '(') i = matching(s, i) + 1
    if (s[i] !== '.') return i
    i++
  }
}

/** The index of the bracket that closes the one at `open`. */
function matching(s: string, open: number): number {
  let depth = 0
  for (let i = open; i < s.length; i++) {
    if (s[i] === '"') {
      i = s.indexOf('"', i + 1)
      if (i < 0) break
    } else if (s[i] === '(') depth++
    else if (s[i] === ')' && --depth === 0) return i
  }
  return s.length
}

function balanced(s: string): boolean {
  let depth = 0
  for (const c of s.replace(/""/g, '')) {
    if (c === '(') depth++
    else if (c === ')' && --depth < 0) return false
  }
  return depth === 0
}

/** Split at a separator outside brackets (strings are empty by now). */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = []
  let depth = 0
  let from = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '(') depth++
    else if (c === ')') depth--
    else if (c === sep && depth === 0) {
      out.push(s.slice(from, i))
      from = i + 1
    }
  }
  out.push(s.slice(from))
  return out
}

/** Split a single-line If's statements at its Else. */
function splitWord(s: string, word: string): string[] {
  const out: string[] = []
  let depth = 0
  let from = 0
  const re = new RegExp(`^${word}\\b`, 'i')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '(') depth++
    else if (c === ')') depth--
    else if (depth === 0 && (i === 0 || /\s/.test(s[i - 1])) && re.test(s.slice(i))) {
      out.push(s.slice(from, i))
      from = i + word.length
    }
  }
  out.push(s.slice(from))
  return out
}

/** The kind of a literal argument, or null for an expression. */
function literal(a: string): 'bool' | 'int' | 'real' | 'string' | 'nothing' | null {
  if (/^(true|false)$/i.test(a)) return 'bool'
  if (/^-?\d+$/.test(a)) return 'int'
  if (/^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(a)) return 'real'
  if (a === '""') return 'string'
  if (/^nothing$/i.test(a)) return 'nothing'
  return null
}
