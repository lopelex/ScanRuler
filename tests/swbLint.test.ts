// SPDX-License-Identifier: AGPL-3.0-only
// The macro checker: the macros ScanRuler writes pass it, and each kind of
// fault it is there for — in VBA's grammar, in the macro's own procedures,
// in the SolidWorks calls — is caught, on the line it is on.

import { describe, expect, it } from 'vitest'
import { SolidWorksMacro } from '../src/core/solidworks'
import { buildDatumsMacro, type DatumElement } from '../src/core/solidworksDatums'
import { lintSwb } from './swbLint'

const NO_STATS = { sigma: 0, usedPoints: 0, regionSize: 0 }

const ELEMENTS: DatumElement[] = [
  {
    name: 'Plane 1',
    fit: { kind: 'plane', center: [5, -8, 2], normal: [0, -1, 0], basisU: [1, 0, 0], basisV: [0, 0, 1], extentU: 7, extentV: 3, ...NO_STATS },
  },
  { name: 'Bore 1', fit: { kind: 'cylinder', center: [0, 0, 10], axis: [0, 0, 1], radius: 4, length: 20, coverage: 360, ...NO_STATS } },
  { name: 'Circle 1', fit: { kind: 'circle', center: [10, 1, 7], normal: [0, 0, 1], radius: 4, ...NO_STATS } },
  { name: 'Point 1', fit: { kind: 'point', center: [-1.5, 4, 2], ...NO_STATS } },
]

const CRLF = (lines: string[]) => lines.join('\r\n') + '\r\n'

/** A small macro in the writers' shape, every check's base. */
const BASE = CRLF([
  "' A test macro",
  'Dim swApp As Object',
  'Dim Part As Object',
  'Dim feat As Object',
  'Dim n As Long',
  '',
  'Sub main()',
  '    Set swApp = Application.SldWorks',
  '    Set Part = swApp.ActiveDoc',
  '    If Part Is Nothing Then',
  '        MsgBox "No part."',
  '        Exit Sub',
  '    End If',
  '    On Error GoTo Fail0',
  '    Part.ClearSelection2 True',
  '    Set feat = Part.FeatureManager.FeatureExtrusion3(True, False, False, 0, 0, 0.006, 0, False, False, False, False, 0, 0, False, False, False, False, False, True, True, 0, 0, False)',
  '    Part.SketchAddConstraints "sgHORIZONTAL2D"',
  '    n = Twice(n)',
  '    Need Not feat Is Nothing, "no feature"',
  '    GoTo Done0',
  'Fail0:',
  '    MsgBox Err.Description',
  '    Resume Done0',
  'Done0:',
  '    On Error GoTo 0',
  'End Sub',
  '',
  'Function Twice(k As Long) As Long',
  '    Twice = 2 * k',
  'End Function',
  '',
  'Sub Need(cond As Boolean, what As String)',
  '    If Not cond Then Err.Raise 1001, , what',
  'End Sub',
])

/** The checker's messages on a macro with one line swapped. */
function lint(from: string, to: string): string[] {
  expect(BASE, from).toContain(from)
  return lintSwb(BASE.replace(from, to)).map((i) => `${i.line}: ${i.message}`)
}

describe('the macro checker', () => {
  it('passes the macros ScanRuler writes', () => {
    expect(lintSwb(BASE)).toEqual([])
    for (const upY of [true, false]) expect(lintSwb(buildDatumsMacro(ELEMENTS, upY, 'scan.stl').text)).toEqual([])
    expect(lintSwb(new SolidWorksMacro('Test').step('First', ['Dim x As Long', 'x = 1']).text())).toEqual([])
  })

  it('finds blocks that do not close', () => {
    expect(lint('    End If\r\n', '')).toContain('10: If is not closed before the end of main')
    expect(lint('End Function', 'End Sub')).toContain('30: End Sub closes Function Twice')
    expect(lint('    End If', '    End If\r\n    Next')).toContain('14: Next closes nothing')
    expect(lint('        Exit Sub', '        Exit Function')).toContain('12: Exit Function inside Sub main')
  })

  it('finds what VBA would not read', () => {
    expect(lint('MsgBox "No part."', 'MsgBox "No part.')).toContain('11: a string is not closed')
    expect(lint('Twice = 2 * k', 'Twice = = 2 * k')).toContain('29: two operators in a row: Twice = = 2 * k')
    expect(lint('Twice = 2 * k', 'Twice = (2 * k')).toContain('29: unbalanced parentheses: Twice = (2 * k')
    expect(lint('Twice = 2 * k', 'Twice = 2 *')).toContain('29: the statement ends in an operator: Twice = 2 *')
    expect(lint('Set feat = Part', 'feat = Part.Something + Part')).toEqual(['16: .Something is not in the SolidWorks API table'])
  })

  it('finds jumps, names and declarations that are wrong', () => {
    expect(lint('GoTo Done0', 'GoTo Done1')).toContain('20: jumps to Done1, which main has not')
    expect(lint('Dim n As Long', 'Dim n As Long, feat As Object')).toContain('5: feat declared twice')
    expect(lint('n = Twice(n)', 'n = Twice(m)')).toContain('18: m is neither declared nor defined')
    expect(lint('n = Twice(n)', 'n = Thrice(n)')).toContain('18: Thrice is neither declared nor defined')
    expect(lint('n = Twice(n)', 'n = Twice(n, 2)')).toContain('18: Twice takes 1 arguments, given 2')
    expect(lint(', "no feature"', '')).toContain('19: Need takes 2 arguments, given 1')
  })

  it('finds a ByRef argument of another type, which VBA will not compile', () => {
    expect(lint('Dim n As Long', 'Dim n As Integer')).toContain('18: Twice takes k ByRef As long, given n As integer')
    // An expression goes as a copy, converted.
    expect(lint('n = Twice(n)', 'n = Twice(n + 0)')).toEqual([])
  })

  it('holds the SolidWorks calls against the API', () => {
    expect(lint('Part.ClearSelection2 True', 'Part.ClearSelectoin2 True')).toEqual(['15: .ClearSelectoin2 is not in the SolidWorks API table'])
    expect(lint('Part.ClearSelection2 True', 'Part.ClearSelection2 1')).toEqual(['15: .ClearSelection2 argument 1 wants a Boolean, given 1'])
    expect(lint('Part.ClearSelection2 True', 'Part.ClearSelection2')).toEqual(['15: .ClearSelection2 takes 1 arguments, given 0'])
    expect(lint('False, False, 0, 0, 0.006', 'False, False, 0, 0.006')).toEqual(['16: .FeatureExtrusion3 takes 23 arguments, given 22'])
    expect(lint('False, False, 0, 0, 0.006', 'False, False, 8, 0, 0.006')).toEqual([
      '16: .FeatureExtrusion3 argument 4 is 8, not one of 0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11',
    ])
    expect(lint('False, False, 0, 0, 0.006', 'False, False, 0.5, 0, 0.006')).toEqual([
      '16: .FeatureExtrusion3 argument 4 wants a whole number, given 0.5',
    ])
    expect(lint('"sgHORIZONTAL2D"', '"sgHORIZONTAL"')).toEqual([])
    expect(lint('"sgHORIZONTAL2D"', '"sgLEVEL"')).toEqual(['17: sgLEVEL is no sketch relation SolidWorks knows'])
    expect(lint('Err.Raise 1001, , what', 'Err.Raise , , what')).toEqual(['33: .Raise argument 1 is left out'])
  })

  it('finds what the Basic editor would read wrongly from the file', () => {
    expect(lintSwb(BASE.replace('\r\nDim feat', '\nDim feat')).map((i) => i.message)).toEqual(['a line ends without CRLF'])
    expect(lintSwb(BASE.slice(0, -2)).map((i) => i.message)).toEqual(['the last line has no CRLF'])
    expect(lint('"No part."', '"No part — 中."')).toEqual(['11: U+4E2D is not in Windows-1252'])
  })
})
