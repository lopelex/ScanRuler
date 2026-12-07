// SPDX-License-Identifier: AGPL-3.0-only
// The feature list written as a SolidWorks macro: which of SolidWorks'
// planes a sketch goes on, with the part turned Y up and without; the
// points in the part's frame, turned and in metres; a sketch taken as it
// is where SolidWorks reads the same regions from it, and a sketch of the
// picked regions where it would not; a revolve about a centre line; and
// the STEP bodies opened from the first feature that cannot be said in
// SolidWorks' terms on.

import { describe, expect, it } from 'vitest'
import type { WorldAxis } from '../../../src/core/section/frame'
import type { Vec2 } from '../../../src/core/flat/types'
import type { Constraint, SketchEntity } from '../core/sketch'
import type { ExtrudeExtent, ExtrudeFeature, FaceRef, Feature, ResolveContext, RevolveFeature, SketchFeature } from '../core/features'
import type { FeaturePicks, FeatureResult } from '../core/buildTypes'
import { findRegions } from '../core/regions'
import { resolvePlaneFrame } from '../core/resolve'
import { macroBytes } from '../../../src/core/solidworks'
import { defaultRegions, solidWorksFeatures, type SolidWorksInput } from '../core/solidworksFeatures'
import { lintSwb } from '../../../tests/swbLint'

const ctx: ResolveContext = { sections: [], elements: [], modelCenter: [0, 0, 0] }

function sketch(id: number, name: string, axis: WorldAxis, offset: number, entities: SketchEntity[], constraints: Constraint[] = []): SketchFeature {
  const plane = { kind: 'world' as const, axis, offset }
  const frame = resolvePlaneFrame(plane, ctx)!
  return { id, kind: 'sketch', name, plane, frame, sketch: { entities, constraints, nextId: 100 }, visible: true }
}

/** A rectangle's four sides from corner `a` to corner `b`, ids from `id`,
 *  joined at the corners and level and upright. */
function rectangle(id: number, a: Vec2, b: Vec2): { entities: SketchEntity[]; constraints: Constraint[] } {
  const c: Vec2[] = [a, [b[0], a[1]], b, [a[0], b[1]]]
  const entities: SketchEntity[] = c.map((p, i) => ({ id: id + i, kind: 'line', a: p, b: c[(i + 1) % 4] }))
  const constraints: Constraint[] = [
    ...c.map((_, i): Constraint => ({ id: id + 10 + i, kind: 'coincident', p: { entity: id + i, at: 'b' }, q: { entity: id + ((i + 1) % 4), at: 'a' } })),
    { id: id + 20, kind: 'horizontal', entity: id },
    { id: id + 21, kind: 'vertical', entity: id + 1 },
    { id: id + 22, kind: 'length', entity: id, value: Math.abs(b[0] - a[0]) },
  ]
  return { entities, constraints }
}

const regionsOf = (s: SketchFeature) => findRegions(s.sketch)

function extrude(id: number, s: SketchFeature, extent: ExtrudeExtent, op: ExtrudeFeature['op'], regions = regionsOf(s).map((r) => r.key)): ExtrudeFeature {
  return { id, kind: 'extrude', name: `Extrude ${id}`, sketchId: s.id, regions, extent, op, visible: true }
}

/** The macro of these features, which every test also holds against the
 *  macro checker: whatever a test builds must compile and call SolidWorks
 *  as its API says. */
function translate(features: Feature[], upY = true, more: Partial<SolidWorksInput> = {}) {
  const t = solidWorksFeatures({ features, ctx, regionsOf, upY, stepName: 'part-bodies.step', volume: 1000, ...more })
  expect(lintSwb(t.macro)).toEqual([])
  return t
}

/** The lines of the macro step labelled so. */
function stepOf(macro: string, label: string): string {
  const at = macro.indexOf(`    ' ${label}\r\n`)
  expect(at, label).toBeGreaterThanOrEqual(0)
  return macro.slice(at, macro.indexOf('Done', at))
}

describe('the planes a sketch goes on', () => {
  const on = (axis: WorldAxis, upY: boolean) => {
    const s = sketch(1, 'S', axis, 0, [{ id: 1, kind: 'circle', c: [0, 0], r: 5 }])
    return stepOf(translate([s], upY).macro, 'Sketch S')
  }
  it('takes ScanRuler XY to Top and XZ to Front with Y up', () => {
    expect(on('z', true)).toContain('StdPlane(1).Select2(False, 0)')
    expect(on('y', true)).toContain('StdPlane(0).Select2(False, 0)')
    expect(on('x', true)).toContain('StdPlane(2).Select2(False, 0)')
  })
  it('takes XY to Front and XZ to Top when not turned', () => {
    expect(on('z', false)).toContain('StdPlane(0).Select2(False, 0)')
    expect(on('y', false)).toContain('StdPlane(1).Select2(False, 0)')
    expect(on('x', false)).toContain('StdPlane(2).Select2(False, 0)')
  })
  it('lays an offset plane through three points, turned and in metres', () => {
    const s = sketch(1, 'High', 'z', 20, [{ id: 1, kind: 'circle', c: [3, 4], r: 5 }])
    const t = translate([s], true)
    const plane = stepOf(t.macro, 'Plane for High')
    // Z = 20 in ScanRuler is Y = 0.02 in SolidWorks.
    expect(plane).toContain('CreatePoint(0, 0.02, 0)')
    expect(plane).toContain('InsertRefPlane(4, 0, 4, 0, 4, 0)')
    // The circle's centre: sheet (3, 4) on the XY plane at Z 20 is part
    // (3, 4, 20), SolidWorks (0.003, 0.02, -0.004).
    expect(stepOf(t.macro, 'Sketch High')).toContain('SkCircle(xf2, 0.003, 0.02, -0.004, 0.005)')
    expect(translate([s], false).macro).toContain('SkCircle(xf2, 0.003, 0.004, 0.02, 0.005)')
  })
})

describe('a plate with a hole', () => {
  const rect = rectangle(1, [-20, -10], [20, 10])
  const plate = sketch(1, 'Plate', 'z', 0, [...rect.entities, { id: 5, kind: 'circle', c: [8, 0], r: 3 }], rect.constraints)
  const regions = regionsOf(plate)
  const outer = regions.find((r) => r.holes.length === 1)!

  it('reads which regions SolidWorks takes from the sketch untold', () => {
    expect(regions.length).toBe(2)
    expect([...defaultRegions(plate.sketch, regions)!]).toEqual([outer.key])
  })

  it('extrudes the sketch itself when the plate around the hole is picked, and cuts through all', () => {
    const bore = sketch(3, 'Bore', 'z', 0, [{ id: 1, kind: 'circle', c: [-8, 0], r: 2 }])
    const t = translate([plate, extrude(2, plate, { kind: 'distance', from: 0, to: 6 }, 'new', [outer.key]), bore, extrude(4, bore, { kind: 'toLast', from: 0 }, 'cut')])
    expect(t.untranslated).toEqual([])
    expect(t.fallbackAt).toBeNull()
    expect(t.translated.map((r) => r.kind)).toEqual(['sketch', 'extrude', 'sketch', 'extrude'])
    const sk = stepOf(t.macro, 'Sketch Plate')
    // Every point is a point of the part, turned: sheet (-20, -10) on the
    // XY plane is SolidWorks (-0.02, 0, 0.01).
    expect(sk).toContain('SkLine(xf1, -0.02, 0, 0.01, 0.02, 0, 0.01)')
    expect(sk).toContain('SkCircle(xf1, 0.008, 0, 0, 0.003)')
    expect(sk).toContain('HVOn(e1(1), xf1, 1, 0, 0)')
    expect(sk).toContain('HVOn(e1(2), xf1, 0, 0, -1)')
    expect(sk).toContain('RelOn("sgMERGEPOINTS"')
    expect(sk).toContain('DimOn(e1(1), Nothing,')
    expect(sk).toContain(', 0.04)')
    const ex = stepOf(t.macro, 'Extrude 2')
    expect(ex).toContain('SelSketch(sk1)')
    // The bore is cut through all along ScanRuler's +Z: a cut runs against
    // its sketch's normal in SolidWorks, so the sign is turned.
    expect(t.macro).toMatch(/flip = SkDir\(xf\d+, 0, 1, 0\) \* -1 < 0\r\n\s*Set feat = Part\.FeatureManager\.FeatureCut4\(True, False, flip, 1,/)
    // SolidWorks 2025's MathUtility made every point the origin: the macro
    // works the sketch transform out itself.
    expect(t.macro).not.toMatch(/GetMathUtility/)
    expect(t.macro).toContain('Function XfMul(')
    // A user's macro has no debug log in it.
    expect(t.macro).not.toMatch(/\bDbg/)
    // The way up is ScanRuler's +Z, SolidWorks' +Y.
    expect(ex).toContain('flip = SkDir(xf1, 0, 1, 0) * 1 < 0')
    expect(ex).toMatch(/FeatureExtrusion3\(True, False, flip, 0, 0, 0\.006, 0, .*, False, True, True, 0, 0, False\)/)
    const cut = stepOf(t.macro, 'Extrude 4')
    expect(cut).toMatch(/FeatureCut4\(True, False, flip, 1, 0, 0, 0,/)
    expect(t.macro).toContain('VolumeOf(Part)')
    expect(t.macro).toContain('Format(Abs(v - 1000) / 1000 * 100')
  })

  it('logs each step, its error and the points it computes when asked to debug', () => {
    const t = translate([plate, extrude(2, plate, { kind: 'distance', from: 0, to: 6 }, 'new', [outer.key])], true, { debug: { file: 'part-debug.txt', info: ['dev export'] } })
    expect(t.macro).toContain('Dim dbgPath As String')
    expect(t.macro).toContain('Dbg "dev export"')
    expect(t.macro).toContain('Dbg "== " & "Sketch Plate"')
    expect(t.macro).toMatch(/Dbg "   FAILED: error " & Err\.Number/)
    expect(t.macro).toContain('Dbg "   SkPt "')
    expect(t.macro).toContain('Sub Dbg(s As String)')
    expect(t.macro).toContain('Function DbgArr(a As Variant) As String')
  })

  it('logs the part\'s volume beside ScanRuler\'s after each feature when asked to debug', () => {
    const features = [plate, extrude(2, plate, { kind: 'distance', from: 0, to: 6 }, 'new', [outer.key])]
    const results = { 2: { id: 2, status: 'ok', picks: { volume: 1234.5 } } } as unknown as Record<number, FeatureResult>
    const t = translate(features, true, { results, debug: { file: 'part-debug.txt', info: [] } })
    expect(stepOf(t.macro, 'Extrude 2')).toContain('DbgVolume 1234.5')
    expect(t.macro).toContain('Sub DbgVolume(ByVal want As Double)')
    // A user's macro has neither.
    expect(translate(features, true, { results }).macro).not.toContain('DbgVolume')
  })

  it('draws the picked regions alone when SolidWorks would take others', () => {
    const disc = regions.find((r) => r.holes.length === 0)!
    const t = translate([plate, extrude(2, plate, { kind: 'distance', from: -2, to: 5 }, 'new', [disc.key])])
    const profile = stepOf(t.macro, 'Sketch Extrude 2 profile')
    expect(profile).toContain('SkCircle(xf2, 0.008, 0, 0, 0.003)')
    expect(profile).not.toContain('SkLine')
    const ex = stepOf(t.macro, 'Extrude 2')
    expect(ex).toContain('SelSketch(sk2)')
    // Both ways, unequal: which is direction 1 is the sketch's to say.
    expect(ex).toContain('d1 = 0.005: d2 = 0.002')
    expect(ex).toContain('d1 = 0.002: d2 = 0.005')
    expect(ex).toContain('FeatureExtrusion3(False, False, False, 0, 0, d1, d2,')
    // The plate's own sketch, taken by nothing, is put out of sight.
    expect(stepOf(t.macro, 'Hide the sketches no feature took')).toContain('HideFeature sk1')
    // Every plane hidden at the end, by BlankRefGeom: BlankSketch left them showing.
    expect(stepOf(t.macro, 'Hide the planes')).toContain('HidePlanes')
    expect(t.macro).toContain('If f.GetTypeName2 = "RefPlane" Then Part.BlankRefGeom Else Part.BlankSketch')
  })

  it('moves the profile to where an extrusion starts off its plane', () => {
    const t = translate([plate, extrude(2, plate, { kind: 'distance', from: 3, to: 8 }, 'new', [outer.key])])
    expect(stepOf(t.macro, 'Plane for Extrude 2 profile')).toContain('CreatePoint(0, 0.003, 0)')
    expect(stepOf(t.macro, 'Extrude 2')).toMatch(/FeatureExtrusion3\(True, False, flip, 0, 0, 0\.005, 0,/)
  })

  it('drafts a tapered extrude, inward where it narrows and outward where it widens', () => {
    const rect = rectangle(1, [0, 0], [10, 10])
    const s = sketch(1, 'Base', 'z', 0, rect.entities, rect.constraints)
    const boss = { ...extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), draftDeg: 10 }
    const pocket = { ...extrude(3, s, { kind: 'distance', from: 0, to: 2 }, 'cut'), draftDeg: -45 }
    const t = translate([s, boss, pocket])
    expect(t.fallbackAt).toBeNull()
    // Dchk1, Dchk2, Ddir1 (True = outward), Ddir2, Dang1, Dang2 in radians.
    expect(stepOf(t.macro, 'Extrude 2')).toMatch(/FeatureExtrusion3\(True, False, flip, 0, 0, 0\.005, 0, True, False, False, False, 0\.1745329\d*, 0,/)
    expect(stepOf(t.macro, 'Extrude 3')).toMatch(/FeatureCut4\(True, False, flip, 0, 0, 0\.002, 0, True, False, True, False, 0\.7853981\d*, 0,/)
    expect(t.translated.find((r) => r.feature === 'Extrude 2')!.as).toBe('an extrude, blind, drafted 10.00° in')
  })

  it('drafts both ways from the sketch plane, a mid plane too, as the taper leans', () => {
    const rect = rectangle(1, [0, 0], [10, 10])
    const s = sketch(1, 'Base', 'z', 0, rect.entities, rect.constraints)
    const t = translate([s, { ...extrude(2, s, { kind: 'distance', from: -3, to: 3 }, 'new'), draftDeg: 5 }])
    const ex = stepOf(t.macro, 'Extrude 2')
    expect(ex).not.toContain(', 6, 0,')
    expect(ex).toMatch(/FeatureExtrusion3\(False, False, False, 0, 0, d1, d2, True, True, False, False, 0\.0872664\d*, 0\.0872664\d*,/)
  })
})

describe('a sweep', () => {
  // A tube as the handle of a fridge bracket: a circle on Z = 60, swept
  // down, across and up along a route with bends.
  const tube = () => sketch(1, 'Tube section', 'z', 60, [{ id: 1, kind: 'circle', c: [65, -92], r: 5 }])
  const route = { points: [[65, -92, 60], [65, -92, -1.6], [-66, -90, -1.6], [-66, -90, 61]] as [number, number, number][], bendRadius: 12 }

  it('carries its profile along a 3D sketch of its route, bends as arcs', () => {
    const sw: Feature = { id: 2, kind: 'sweep', name: 'Handle', profile: 1, route, op: 'new', visible: true }
    const t = translate([tube(), sw])
    expect(t.untranslated).toEqual([])
    expect(t.translated.at(-1)).toEqual({ feature: 'Handle', kind: 'sweep', as: 'a sweep' })
    const path = stepOf(t.macro, 'Path of Handle')
    expect(path).toContain('Part.SketchManager.Insert3DSketch True')
    // Three straights and two bends; the first straight from the profile,
    // in metres with Y up (ScanRuler's Z).
    expect(path.match(/= Sk3Line\(/g)).toHaveLength(3)
    expect(path.match(/= Sk3Arc\(/g)).toHaveLength(2)
    expect(path).toContain('Sk3Line(0.065, 0.06, 0.092, 0.065, ')
    expect(path.match(/miss = miss \+ Join3\(/g)).toHaveLength(4)
    const step = stepOf(t.macro, 'Handle')
    // The circle is the sketch's one region: the sketch itself is the profile.
    expect(step).toMatch(/Need (sk\d+)\.Select2\(False, 1\), "the profile was not selected"/)
    expect(step.match(/Need (sk\d+)\.Select2\(False, 1\)/)![1]).toBe(stepOf(t.macro, 'Sketch Tube section').match(/Set (sk\d+) = Part\.FeatureByPositionReverse/)![1])
    expect(step).toMatch(/Need sk\d+\.Select2\(True, 4\), "the path was not selected"/)
    expect(step).toContain('CreateDefinition(SweepKind(False))')
    expect(step).toContain('SetMerge q0, False')
    expect(step).toContain('Set feat = Part.FeatureManager.CreateFeature(q0)')
  })

  it('cuts along a path sketch', () => {
    const block = rectangle(10, [-50, -50], [50, 50])
    const base = sketch(3, 'Base', 'z', 0, block.entities, block.constraints)
    const ext = extrude(4, base, { kind: 'distance', from: 0, to: 20 }, 'new')
    // The path on the XZ plane through the circle's middle: down from the
    // profile, then a quarter turn.
    const hole = sketch(5, 'Groove section', 'z', 20, [{ id: 1, kind: 'circle', c: [0, 0], r: 2 }])
    const path = sketch(6, 'Groove path', 'y', 0, [
      // On the XZ plane, u runs along Z and v along X.
      { id: 1, kind: 'line', a: [20, 0], b: [10, 0] },
      { id: 2, kind: 'arc', c: [10, 5], r: 5, start: Math.PI, sweep: Math.PI / 2 },
    ])
    const sw: Feature = { id: 7, kind: 'sweep', name: 'Groove', profile: 5, path: 6, op: 'cut', visible: true }
    const t = translate([base, ext, hole, path, sw])
    expect(t.untranslated).toEqual([])
    const step = stepOf(t.macro, 'Groove')
    expect(step).toContain('CreateDefinition(SweepKind(True))')
    expect(step).not.toContain('SetMerge')
    expect(stepOf(t.macro, 'Path of Groove').match(/= Sk3Arc\(/g)).toHaveLength(1)
  })

  it('falls back where its path does not start on the plane of its profile', () => {
    // A path square to the profile but starting 10 above it: ScanRuler
    // sweeps it, SolidWorks sweeps from the profile's plane.
    const hole = sketch(5, 'Groove section', 'z', 20, [{ id: 1, kind: 'circle', c: [0, 0], r: 2 }])
    const path = sketch(6, 'Groove path', 'y', 0, [{ id: 1, kind: 'line', a: [40, 0], b: [30, 0] }])
    const sw: Feature = { id: 7, kind: 'sweep', name: 'Groove', profile: 5, path: 6, op: 'new', visible: true }
    const t = translate([hole, path, sw])
    expect(t.fallbackAt).toBe('Groove')
    expect(t.untranslated.find((r) => r.feature === 'Groove')?.why).toContain('does not start on the plane of its profile')
    expect(t.macro).not.toContain('CreateDefinition(')
  })
})

describe('a pattern', () => {
  const puck = () => sketch(1, 'Puck plan', 'z', 0, [{ id: 1, kind: 'circle', c: [0, -60], r: 8 }])
  const row = (more: Partial<Extract<Feature, { kind: 'pattern' }>> = {}): Feature => ({ id: 3, kind: 'pattern', name: 'Puck row', body: 2, mode: 'linear', axis: { kind: 'world', axis: 'x' }, count: 3, step: 25, visible: true, ...more })
  const picked = { 3: { id: 3, status: 'ok', picks: { body: [0, -60, 8] } } } as unknown as Record<number, FeatureResult>

  it('copies a body along a line as Move/Copy Body, the body selected where the build found it', () => {
    const t = translate([puck(), extrude(2, puck(), { kind: 'distance', from: 0, to: 8 }, 'new'), row()], true, { results: picked })
    expect(t.untranslated).toEqual([])
    expect(t.translated.at(-1)!.as).toBe('a move/copy body, 2 copies')
    const st = stepOf(t.macro, 'Puck row')
    // On the top face, Y up: ScanRuler (0, -60, 8) is SolidWorks (0, 0.008, 0.06).
    expect(st).toContain('Set q0 = BodyAt(0, 0.008, 0.06)')
    expect(st).toContain('q1.Mark = 1')
    // 25 along X, two copies.
    expect(st).toContain('InsertMoveCopyBody2(0.025, 0, 0, 0, 0, 0, 0, 0, 0, 0, True, 2)')
  })

  it('turns copies about an axis along Z, a pitch apart, about a point on it', () => {
    const base = [puck(), extrude(2, puck(), { kind: 'distance', from: 0, to: 8 }, 'new')]
    // Four round the Z axis: 90° apart. ScanRuler's Z is SolidWorks' Y.
    const t = translate([...base, row({ mode: 'circular', axis: { kind: 'world', axis: 'z' }, count: 4, step: 360 })], true, { results: picked })
    expect(t.untranslated).toEqual([])
    expect(stepOf(t.macro, 'Puck row')).toContain(`InsertMoveCopyBody2(0, 0, 0, 0, 0, 0, 0, 0, ${(Math.PI / 2).toFixed(12)}, 0, True, 3)`)
  })

  it('falls back on a pattern whose body the build did not place', () => {
    const base = [puck(), extrude(2, puck(), { kind: 'distance', from: 0, to: 8 }, 'new')]
    const t = translate([...base, row()])
    expect(t.fallbackAt).toBe('Puck row')
    expect(t.untranslated[0].why).toMatch(/build again/)
  })
})

describe('a revolve', () => {
  it('turns a profile about a centre line of its sketch', () => {
    const rect = rectangle(1, [5, 0], [10, 20])
    const s = sketch(1, 'Section', 'y', 0, rect.entities, rect.constraints)
    const r: RevolveFeature = { id: 2, kind: 'revolve', name: 'Ring', sketchId: 1, regions: regionsOf(s).map((x) => x.key), axis: { kind: 'world', axis: 'z' }, angleDeg: 360, op: 'new', visible: true }
    const t = translate([s, r])
    expect(t.untranslated).toEqual([])
    const profile = stepOf(t.macro, 'Sketch Ring profile')
    // The Z axis is SolidWorks' Y: a centre line along it.
    expect(profile).toMatch(/SkCenterLine\(xf2, 0, -?[\d.]+, 0, 0, [\d.]+, 0\)/)
    expect(stepOf(t.macro, 'Ring')).toContain(`FeatureRevolve2(True, True, False, False, False, False, 0, 0, ${(2 * Math.PI).toFixed(12).replace(/0+$/, '')}`)
  })
  it('falls back on less than a full turn', () => {
    const rect = rectangle(1, [5, 0], [10, 20])
    const s = sketch(1, 'Section', 'y', 0, rect.entities, rect.constraints)
    const r: RevolveFeature = { id: 2, kind: 'revolve', name: 'Half', sketchId: 1, regions: regionsOf(s).map((x) => x.key), axis: { kind: 'world', axis: 'z' }, angleDeg: 180, op: 'new', visible: true }
    const t = translate([s, r])
    expect(t.fallbackAt).toBe('Half')
    expect(t.macro).not.toContain('FeatureRevolve2')
    expect(t.macro).not.toContain('Sketch Half profile')
  })
})

describe('what cannot be translated', () => {
  it('opens the STEP bodies from the first feature on, and lists every one after it', () => {
    const rect = rectangle(1, [0, 0], [10, 10])
    const s = sketch(1, 'Base', 'z', 0, rect.entities, rect.constraints)
    const features: Feature[] = [
      s,
      extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'),
      { id: 3, kind: 'shell', name: 'Shell 3', body: 2, faces: [], thickness: 1, visible: true },
      extrude(4, s, { kind: 'distance', from: 0, to: 9 }, 'join'),
      { ...extrude(5, s, { kind: 'distance', from: 0, to: 9 }, 'join'), suppressed: true },
    ]
    const t = translate(features)
    expect(t.translated.map((r) => r.feature)).toEqual(['Base', 'Extrude 2'])
    expect(t.fallbackAt).toBe('Shell 3')
    expect(t.untranslated.map((r) => r.feature)).toEqual(['Shell 3', 'Extrude 4'])
    expect(t.untranslated[1].why).toMatch(/after Shell 3/)
    const open = stepOf(t.macro, 'Insert the bodies from part-bodies.step (from Shell 3 on)')
    expect(open).toContain('swApp.LoadFile4(Beside("part-bodies.step"), "r", swApp.GetImportFileData(Beside("part-bodies.step")), fbErr)')
    // Into the part the features were built in, which keeps them.
    expect(open).toContain('fbPath = Beside("part-bodies" & Format(Now, "-yyyymmdd-hhnnss") & ".SLDPRT")')
    expect(open).toContain('Set feat = Part.InsertPart3(fbPath, 1, "")')
    expect(open).toContain('fbVol = VolumeOf(fb)')
    expect(t.macro).not.toContain('Extrude 4')
  })
  it('leaves out a feature the build failed on, as the build did', () => {
    const rect = rectangle(1, [0, 0], [10, 10])
    const s = sketch(1, 'Base', 'z', 0, rect.entities, rect.constraints)
    const t = translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new')], true, { results: { 2: { id: 2, status: 'failed', message: 'no' } } })
    expect(t.fallbackAt).toBeNull()
    expect(t.untranslated[0].why).toMatch(/did not build/)
  })
  it('does not draw a sketch with a spline, nor stop for it', () => {
    const s = sketch(1, 'Curvy', 'z', 0, [{ id: 1, kind: 'spline', pts: [[0, 0], [5, 3], [10, 0]] }])
    const t = translate([s])
    expect(t.fallbackAt).toBeNull()
    expect(t.untranslated[0].why).toMatch(/spline/)
    expect(t.macro).not.toContain('Sketch Curvy')
  })
})

describe('the macro file', () => {
  it('is Windows-1252, a character it lacks a question mark', () => {
    expect([...macroBytes('a – b ’ ä € ✓')]).toEqual([97, 32, 150, 32, 98, 32, 146, 32, 228, 32, 128, 32, 63])
  })
  it('names each SolidWorks call once in a helper, and ends every line with CRLF', () => {
    const rect = rectangle(1, [0, 0], [10, 10])
    const s = sketch(1, 'Base', 'z', 0, rect.entities, rect.constraints)
    const t = translate([s, extrude(2, s, { kind: 'symmetric', total: 4 }, 'new')])
    expect(t.macro.split('Function SkLine(').length).toBe(2)
    const main = t.macro.slice(0, t.macro.indexOf('End Sub'))
    const helper = t.macro.slice(t.macro.indexOf('Function SkLine('), t.macro.indexOf('End Function', t.macro.indexOf('Function SkLine(')))
    for (const part of [main, helper]) expect(part.replace(/\r\n/g, '')).not.toMatch(/\n/)
    expect(stepOf(t.macro, 'Extrude 2')).toContain('FeatureExtrusion3(True, False, False, 6, 0, 0.004, 0,')
    // The steps that make something: Prepare, Hide the planes, Finish and
    // Show the notes are housekeeping, run and reported on failure but not
    // counted.
    expect(t.macroSteps).toBe(t.macro.split('On Error GoTo Fail').length - 1 - 4)
    expect(t.macroSteps).toBe(2)
    expect(t.macro).toContain('" of 2 steps built. Not built:"')
  })
})

/** Regions as the build finds them while the features are resolved, and a
 *  TypeError once the translation asks again. */
function throwsWhileWriting(): SolidWorksInput['regionsOf'] {
  let calls = 0
  return (s) => {
    if (++calls > RESOLVE_CALLS) throw new TypeError('boom')
    return regionsOf(s)
  }
}
const RESOLVE_CALLS = 1

describe('what the review found', () => {
  it('merges the corner a coincidence does not hold, where two pieces meet at both ends', () => {
    // A D: a line and a half circle meeting at both ends, a coincidence on
    // one corner only. The other corner must still be merged, or the
    // profile is open in SolidWorks.
    const entities: SketchEntity[] = [
      { id: 1, kind: 'line', a: [5, 0], b: [-5, 0] },
      { id: 2, kind: 'arc', c: [0, 0], r: 5, start: 0, sweep: Math.PI },
    ]
    const constraints: Constraint[] = [{ id: 10, kind: 'coincident', p: { entity: 2, at: 'b' }, q: { entity: 1, at: 'b' } }]
    const s = sketch(1, 'D', 'z', 0, entities, constraints)
    const sk = stepOf(translate([s]).macro, 'Sketch D')
    // The held corner (−5, 0) is merged by the coincidence, the other
    // (5, 0) by the merge of ends: one each, not the held one alone.
    expect(sk.split('junk = RelOn("sgMERGEPOINTS"').length - 1).toBe(1)
    expect(sk).toMatch(/junk = RelOn\("sgMERGEPOINTS", EndOf\(e1\(1\), xf1, 0\.005, 0, 0\)/)
    expect(sk).toMatch(/miss = miss \+ RelOn\("sgMERGEPOINTS", EndOf\(e1\(2\), xf1, -0\.005, 0, 0\)/)
  })

  it('falls back rather than failing the export when a feature throws', () => {
    const rect = rectangle(1, [0, 0], [10, 10])
    const s = sketch(1, 'Base', 'z', 0, rect.entities, rect.constraints)
    // The regions are asked for again while the extrude is written; a
    // TypeError there stands for any slip the translation did not foresee.
    const t = translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new')], true, { regionsOf: throwsWhileWriting() })
    expect(t.fallbackAt).toBe('Extrude 2')
    expect(t.untranslated).toEqual([{ feature: 'Extrude 2', kind: 'extrude', why: 'it could not be written (boom)' }])
    expect(t.macro).toContain('LoadFile4')
  })

  it('holds the bodies opened on a fallback against the bodies in the file', () => {
    const rect = rectangle(1, [0, 0], [10, 10])
    const s = sketch(1, 'Base', 'z', 0, rect.entities, rect.constraints)
    const bad = { regionsOf: throwsWhileWriting() }
    const finish = stepOf(translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new')], true, { volume: 1000, stepVolume: 400, ...bad }).macro, 'Finish and check the volume')
    expect(finish).toContain('v = fbVol')
    expect(finish).toContain('in ScanRuler 400:')
    // Rebuilt whole, the part is held against every body.
    const whole = stepOf(translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new')], true, { volume: 1000, stepVolume: 400 }).macro, 'Finish and check the volume')
    expect(whole).toContain('in ScanRuler 1000:')
  })

  it('hides the loose sketches before the STEP file takes the focus', () => {
    const rect = rectangle(1, [0, 0], [10, 10])
    const s = sketch(1, 'Base', 'z', 0, rect.entities, rect.constraints)
    const m = translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new')], true, { regionsOf: throwsWhileWriting() }).macro
    expect(m.indexOf("' Hide the sketches no feature took")).toBeGreaterThan(0)
    expect(m.indexOf("' Hide the sketches no feature took")).toBeLessThan(m.indexOf('LoadFile4'))
  })

  it('closes a 3D sketch with its own toggle', () => {
    const m = translate([sketch(1, 'High', 'z', 20, [{ id: 1, kind: 'circle', c: [3, 4], r: 5 }])]).macro
    const end = m.slice(m.indexOf('Sub EndSketch()'), m.indexOf('End Sub', m.indexOf('Sub EndSketch()')))
    expect(end).toContain('ActiveSketch.Is3D')
    expect(end).toContain('Insert3DSketch True')
  })
})

describe('what the second review found', () => {
  const base = () => {
    const rect = rectangle(1, [0, 0], [10, 10])
    return sketch(1, 'Base', 'z', 0, rect.entities, rect.constraints)
  }

  it('selects a plane by its feature, and its points from the closed sketch', () => {
    const t = translate([sketch(1, 'High', 'z', 20, [{ id: 1, kind: 'circle', c: [3, 4], r: 5 }])])
    const plane = stepOf(t.macro, 'Plane for High')
    expect(plane).toContain('Need SelectSketchPoints(feat)')
    expect(plane).not.toContain('SelMark(q0')
    expect(plane).toMatch(/Need Not Part\.FeatureManager\.InsertRefPlane\(4, 0, 4, 0, 4, 0\) Is Nothing/)
    expect(plane).toMatch(/Set pl\d+ = Part\.FeatureByPositionReverse\(0\)/)
    expect(t.macro).toContain('Function SelectSketchPoints(')
  })

  it('mirrors one body into a body of its own, whatever the finished part holds', () => {
    const s = base()
    const mirror: Feature = { id: 3, kind: 'mirror', name: 'Mirror 3', body: 2, plane: { kind: 'world', axis: 'x', offset: 0 }, join: false, visible: true }
    const t = translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), mirror])
    expect(t.fallbackAt).toBeNull()
    expect(t.translated.map((r) => r.feature)).toContain('Mirror 3')
    expect(stepOf(t.macro, 'Mirror 3')).toContain('InsertMirrorFeature2(True, False, False, False, 0)')
  })

  it('shows the notes in a step of their own, after a volume that may not be there', () => {
    const m = translate([base(), extrude(2, base(), { kind: 'distance', from: 0, to: 5 }, 'new')]).macro
    expect(stepOf(m, 'Show the notes')).toContain('MsgBox "ScanRuler:" & notes')
    expect(stepOf(m, 'Finish and check the volume')).not.toContain('MsgBox')
    expect(stepOf(m, 'Finish and check the volume')).toContain('If v < 0 Then')
    const vol = m.slice(m.indexOf('Function VolumeOf('), m.indexOf('End Function', m.indexOf('Function VolumeOf(')))
    expect(vol).toContain('On Error Resume Next')
  })

  it('names features as SolidWorks takes them', () => {
    const t = translate([sketch(1, 'A/B: "x"@1', 'z', 0, [{ id: 1, kind: 'circle', c: [0, 0], r: 5 }])])
    expect(t.macro).toContain('"A-B- -x--1"')
  })
})

describe('features on faces and bodies, selected where the build found them', () => {
  const block = () => {
    const rect = rectangle(1, [0, 0], [10, 10])
    return sketch(1, 'Base', 'z', 0, rect.entities, rect.constraints)
  }
  const face = (centroid: [number, number, number], dir: [number, number, number]): FaceRef => ({ kind: 'plane', centroid, dir, area: 100, origin: 2 })
  const ok = (id: number, picks: FeaturePicks): Record<number, FeatureResult> => ({ [id]: { id, status: 'ok', picks } })

  it('opens a shell at points inside its faces, turned and in metres', () => {
    const s = block()
    const shell: Feature = { id: 3, kind: 'shell', name: 'Shell 3', body: 2, faces: [face([5, 5, 5], [0, 0, 1])], thickness: 1.5, visible: true }
    const t = translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), shell], true, { results: ok(3, { faces: [[5, 5, 5]] }) })
    expect(t.fallbackAt).toBeNull()
    const st = stepOf(t.macro, 'Shell 3')
    expect(st).toContain('Need SelFace(0.005, 0.005, -0.005, False, 1)')
    expect(st).toContain('Part.InsertFeatureShell 0.0015, False')
    expect(t.macro).toContain('Function SelFace(')
  })

  it('falls back on a shell the kernel built the long way', () => {
    const s = block()
    const shell: Feature = { id: 3, kind: 'shell', name: 'Shell 3', body: 2, faces: [face([5, 5, 5], [0, 0, 1])], thickness: 1, visible: true }
    const results = { 3: { id: 3, status: 'ok' as const, note: 'Built the long way, by offset and cut.', picks: { faces: [[5, 5, 5]] as [number, number, number][] } } }
    const t = translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), shell], true, { results })
    expect(t.fallbackAt).toBe('Shell 3')
    expect(t.untranslated[0].why).toMatch(/its own way/)
  })

  it('falls back on a shell whose faces the last build did not place', () => {
    const s = block()
    const shell: Feature = { id: 3, kind: 'shell', name: 'Shell 3', body: 2, faces: [face([5, 5, 5], [0, 0, 1])], thickness: 1, visible: true }
    const t = translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), shell])
    expect(t.fallbackAt).toBe('Shell 3')
    expect(t.untranslated[0].why).toMatch(/build again/)
  })

  it('drafts about a plane, one draft for each angle, the way checked by the volume', () => {
    const s = block()
    const draft: Feature = { id: 3, kind: 'draft', name: 'Draft 3', body: 2, neutral: { kind: 'world', axis: 'z', offset: 0 }, faces: [face([0, 5, 2.5], [-1, 0, 0]), face([10, 5, 2.5], [1, 0, 0])], angleDeg: 3, groups: [{ faces: [face([5, 0, 2.5], [0, -1, 0])], angleDeg: 5 }], visible: true }
    const picks: FeaturePicks = { faces: [[0, 5, 2.5], [10, 5, 2.5], [5, 0, 2.5]], angles: [3, 3, 5], neutral: { origin: [0, 0, 0], normal: [0, 0, 1] }, volumeChange: -12.5 }
    const t = translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), draft], true, { results: ok(3, picks) })
    // Its debug log, too, is a macro SolidWorks runs.
    expect(translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), draft], true, { results: ok(3, picks), debug: { file: 'd.txt', info: [] } }).macro).toContain('DbgSel()')
    expect(t.fallbackAt).toBeNull()
    expect(t.translated.at(-1)!.as).toBe('2 drafts, one for each angle')
    const st = stepOf(t.macro, 'Draft 3')
    expect(st).toContain('StdPlane(1).Select2(False, 1)')
    expect(st).toContain('Need SelFace(0, 0.0025, -0.005, True, 2)')
    expect(st.split('InsertMultiFaceDraft(').length - 1).toBe(4)
    // Made the other way where SolidWorks made nothing, or the volume
    // went the way ScanRuler's did not.
    expect(st).toContain('dk3 = Not dr3_0 Is Nothing And Not dr3_1 Is Nothing')
    expect(st).toContain('If dk3 Then dk3 = (VolumeOf(Part) - d1) * 1000000000 * -12.5 >= 0')
    expect(st).toContain('If Not dr3_0 Is Nothing Then dr3_0.Select2 True, 0')
    expect(st).toContain('Part.EditDelete')
    expect(st).toContain('flip = Not flip')
    expect(st.split('Need Not dr3_0 Is Nothing').length - 1).toBe(1)
    // A draft that hardly changes the volume says its way is not checked.
    const flat = translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), draft], true, { results: ok(3, { ...picks, volumeChange: 0 }) })
    expect(flat.translated.at(-1)!.as).toMatch(/not checked/)
    expect(stepOf(flat.macro, 'Draft 3')).not.toContain('VolumeOf(Part) - d1')
  })

  it('takes as many faces as the build found, whatever was picked', () => {
    const s = block()
    // A stored query found two faces where one was picked.
    const shell: Feature = { id: 3, kind: 'shell', name: 'Shell 3', body: 2, faces: [face([5, 5, 5], [0, 0, 1])], thickness: 1, visible: true }
    const t = translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), shell], true, { results: ok(3, { faces: [[5, 5, 5], [5, 5, 0]] }) })
    expect(t.fallbackAt).toBeNull()
    expect(stepOf(t.macro, 'Shell 3').split('SelFace(').length - 1).toBe(2)
  })

  it('says why the build took no points, and refuses points of features changed since', () => {
    const s = block()
    const shell: Feature = { id: 3, kind: 'shell', name: 'Shell 3', body: 2, faces: [face([5, 5, 5], [0, 0, 1])], thickness: 1, visible: true }
    const features = [s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), shell]
    const why = translate(features, true, { results: ok(3, { why: 'it combines a sheet' }) })
    expect(why.untranslated[0].why).toBe('it combines a sheet')
    const stale = translate(features, true, { results: ok(3, { faces: [[5, 5, 5]] }), current: false })
    expect(stale.fallbackAt).toBe('Shell 3')
    expect(stale.untranslated[0].why).toMatch(/changed since the last build/)
  })

  it('combines bodies found by a point on each', () => {
    const s = block()
    const tool = sketch(4, 'Tool', 'z', 0, [{ id: 1, kind: 'circle', c: [10, 10], r: 3 }])
    const cut: Feature = { id: 6, kind: 'boolean', name: 'Combine 6', op: 'cut', body: 2, tool: 5, visible: true }
    const features = [s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), tool, extrude(5, tool, { kind: 'distance', from: 0, to: 8 }, 'new'), cut]
    const t = translate(features, true, { results: ok(6, { body: [1, 1, 5], tools: [[10, 10, 8]] }) })
    expect(t.fallbackAt).toBeNull()
    const st = stepOf(t.macro, 'Combine 6')
    expect(st).toContain('Set cb6(0) = BodyAt(0.001, 0.005, -0.001)')
    expect(st).toContain('Set cb6(1) = BodyAt(0.01, 0.008, -0.01)')
    // Selected first, as SolidWorks 2025 took a cut: the body mark 1, the tools mark 2.
    expect(st).toMatch(/Set feat = CombineSel\(15902, cb6, 1, 2\)[\s\S]*InsertCombineFeature\(15902, cb6\(0\), cb6t\)/)
    const join = translate(features.map((f) => (f.id === 6 ? { ...cut, op: 'join' as const } : f)), true, { results: ok(6, { body: [1, 1, 5], tools: [[10, 10, 8]] }) })
    expect(stepOf(join.macro, 'Combine 6')).toContain('cb6t = Array(cb6(0), cb6(1))')
    expect(stepOf(join.macro, 'Combine 6')).toMatch(/Set feat = CombineSel\(15903, cb6, 2, 2\)[\s\S]*InsertCombineFeature\(15903, Nothing, cb6t\)/)
    // A tool kept as a body is not what SolidWorks' Combine does.
    const kept = translate(features.map((f) => (f.id === 6 ? { ...cut, keep: true } : f)), true, { results: ok(6, { body: [1, 1, 5], tools: [[10, 10, 8]] }) })
    expect(kept.fallbackAt).toBe('Combine 6')
  })

  it('cuts by a plane through all on the side that goes', () => {
    const s = block()
    const cut: Feature = { id: 3, kind: 'cutPlane', name: 'Cut 3', body: 2, plane: { kind: 'world', axis: 'z', offset: 3 }, keep: -1, visible: true }
    const t = translate([s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), cut])
    expect(t.fallbackAt).toBeNull()
    const st = stepOf(t.macro, 'Cut 3')
    // Below the plane is kept: the cut goes up, SolidWorks' +Y — flipped
    // where the sketch's normal points up, as a cut runs against it.
    expect(st).toMatch(/flip = SkDir\(xf\d+, 0, 1, 0\) > 0/)
    expect(st).toMatch(/FeatureCut4\(True, False, flip, 1, 0,/)
    expect(t.macro).toContain('SkLine(')
    expect(t.macro).toMatch(/SkLine\(xf\d+, -5, 0\.003, /)
  })

  it('extrudes up to the next face, and up to a face as its plane or as itself', () => {
    const s = block()
    const top = sketch(3, 'Top', 'z', 20, [{ id: 1, kind: 'circle', c: [5, 5], r: 2 }])
    const base = [s, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), top]
    const next = translate([...base, extrude(4, top, { kind: 'toNext', from: 0, reverse: true }, 'join')])
    expect(next.fallbackAt).toBeNull()
    expect(stepOf(next.macro, 'Extrude 4')).toMatch(/FeatureExtrusion3\(True, False, flip, 2, 0,/)
    expect(stepOf(next.macro, 'Extrude 4')).toContain('* -1 < 0')
    const toFace = (picks: FeaturePicks) => translate([...base, extrude(4, top, { kind: 'toFace', from: 0, body: 2, face: face([5, 5, 5], [0, 0, 1]) }, 'join')], true, { results: ok(4, picks) })
    const flat = toFace({ end: { at: [5, 5, 5], plane: { origin: [5, 5, 5], normal: [0, 0, 1] } } })
    expect(flat.fallbackAt).toBeNull()
    expect(stepOf(flat.macro, 'Extrude 4')).toMatch(/FeatureExtrusion3\(True, False, flip, 0, 0, 0\.015, 0,/)
    const curved = toFace({ end: { at: [5, 5, 7] } })
    const st = stepOf(curved.macro, 'Extrude 4')
    expect(st).toContain('Need SelFace(0.005, 0.007, -0.005, True, 1)')
    expect(st).toMatch(/FeatureExtrusion3\(True, False, flip, 4, 0,/)
    expect(toFace({}).fallbackAt).toBe('Extrude 4')
  })
})

describe('a freeform surface', () => {
  const patch = {
    id: 3,
    kind: 'network',
    name: 'Patch 3',
    nodes: [
      { id: 1, at: [0, 0, 20] },
      { id: 2, at: [10, 0, 20] },
      { id: 3, at: [10, 10, 21] },
      { id: 4, at: [0, 10, 20] },
    ],
    curves: [
      { id: 5, from: 1, to: 2, via: [] },
      { id: 6, from: 2, to: 3, via: [] },
      { id: 7, from: 3, to: 4, via: [] },
      { id: 8, from: 4, to: 1, via: [] },
    ],
    cells: [{ seed: [5, 5, 20], corners: [1, 2, 3, 4] }],
    spans: {},
    fit: { smoothness: 0.001 },
    visible: true,
  } as unknown as Feature
  const results = { 3: { id: 3, status: 'ok' as const } }
  const block = () => {
    const rect = rectangle(1, [0, 0], [10, 10])
    return sketch(1, 'Base', 'z', 0, rect.entities, rect.constraints)
  }

  it('comes over as its own surface, inserted where it stands, and the tree goes on', () => {
    const s = block()
    const t = translate([s, patch, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new')], true, { bodies: [2, 3], results })
    expect(t.fallbackAt).toBeNull()
    expect(t.standIns).toEqual([{ feature: 'Patch 3', body: 3, file: 'part-bodies-surface-1.step' }])
    expect(stepOf(t.macro, 'Patch 3')).toContain('Set feat = InsertSurfaces("part-bodies-surface-1.step")')
    expect(t.macro).toContain('Part.InsertPart3(p, 2, "")')
    expect(t.translated.map((r) => r.feature)).toContain('Extrude 2')
  })

  it('falls back where a feature after it works on it', () => {
    const s = block()
    const join: Feature = { id: 6, kind: 'boolean', name: 'Combine 6', op: 'union', body: 3, tool: 2, visible: true } as unknown as Feature
    const t = translate([s, patch, extrude(2, s, { kind: 'distance', from: 0, to: 5 }, 'new'), join], true, { bodies: [2, 3], results })
    expect(t.fallbackAt).toBe('Patch 3')
    expect(t.untranslated[0].why).toMatch(/Combine 6 works on it after/)
    expect(t.standIns).toEqual([])
  })
})

describe('a sheet', () => {
  const plan = () => {
    const rect = rectangle(1, [0, 0], [10, 10])
    return sketch(1, 'Plan', 'z', 0, rect.entities, rect.constraints)
  }
  const sheet = (from: number, to: number): Feature => ({ id: 3, kind: 'sheet', name: 'Sheet 3', sketchId: 1, from, to, visible: true })

  it('is an extruded surface of its sketch, both ways from the plane', () => {
    const t = translate([plan(), sheet(-10, 4)])
    expect(t.fallbackAt).toBeNull()
    const st = stepOf(t.macro, 'Sheet 3')
    expect(st).toContain('d1 = 0.004: d2 = 0.01')
    expect(st).toContain('Part.FeatureManager.FeatureExtruRefSurface3 False, False, 0, 0, 0, 0, d1, d2,')
    expect(t.translated.at(-1)?.as).toBe('an extruded surface, both ways')
  })

  it('goes one way blind where it starts on the plane', () => {
    const t = translate([plan(), sheet(0, -6)])
    const st = stepOf(t.macro, 'Sheet 3')
    expect(st).toContain('* -1 < 0')
    expect(st).toContain('FeatureExtruRefSurface3 True, flip, 0, 0, 0, 0, 0.006, 0,')
  })

  it('falls back where it starts off its sketch plane', () => {
    const t = translate([plan(), sheet(2, 6)])
    expect(t.fallbackAt).toBe('Sheet 3')
    expect(t.untranslated[0].why).toMatch(/off its sketch plane/)
  })
})
