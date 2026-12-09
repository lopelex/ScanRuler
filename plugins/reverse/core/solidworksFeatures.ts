// SPDX-License-Identifier: AGPL-3.0-only
// The feature list as a SolidWorks macro: each sketch drawn again on the
// plane it lies on, with the relations and dimensions SolidWorks can hold,
// and the extrudes, revolves, rounds, chamfers, holes and mirrors made from
// them as SolidWorks' own features — so the part arrives with its tree and
// not as a dumb solid. What cannot be said in SolidWorks' terms stops the
// translation there: the macro opens the exported STEP bodies instead and
// says from which feature on.
//
// Where a sketch's own frame lands in SolidWorks is not ours to choose: the
// sketch's X on a plane is SolidWorks' pick, and a plane through three
// points faces whichever way SolidWorks makes it. So nothing here assumes
// it. Every point is given in the part's frame (turned Y up when asked, in
// metres), and the macro carries it into the open sketch through the
// sketch's own ModelToSketchTransform; the side an extrude goes and the
// axis a horizontal relation is read on are decided there too, from the
// same transform. A point that does not land on the sketch plane stops the
// step rather than drawing a profile somewhere else.
//
// Relations and dimensions are added only where they hold already: the
// sketch is solved, so each one should change nothing. A dimension is read
// back before it is kept — one SolidWorks places as another kind (a
// horizontal where the line is aligned, a radius where a diameter was
// meant) measures something else, and is taken out again rather than
// driving the sketch to it. One that cannot be added is counted, never
// forced: a sketch with its geometry right and a relation short is a sketch
// to finish in SolidWorks; a sketch moved by a relation is a wrong part.

import { strToU8, zipSync } from 'fflate'
import { featureName, lit, useSketchPointSelection, m, macroBytes, type MacroStep, pt, rad, SolidWorksMacro, str, toSolidWorks } from '../../../src/core/solidworks'
import type { Vec2 } from '../../../src/core/flat/types'
import type { SectionFrame } from '../../../src/core/section/frame'
import type { Vec3 } from '../../../src/core/types'
import { addScaled, cross, dot, normalize, sub } from '../../../src/core/vec'
import type { BuildStep, PlaneGeometry, ResolveContext } from './buildSteps'
import type { FeatureResult } from './buildTypes'
import type { LoopPiece } from './kernelTypes'
import { type ExtrudeFeature, type Feature, FULL_TURN_DEG, patternPitch, referencesOf, type RevolveFeature, type SketchFeature, toolsOf } from './features'
import { liftPoint } from './profiles'
import { loopGeometry, matchRegions, mergeRegions, pointInPolygon, type ProfilePiece2, type Region, regionsByPick } from './regions'
import { resolveFeatures } from './resolve'
import { anchorPoint, type Anchor, arcPoint, type Constraint, isDimension, type Sketch, type SketchEntity } from './sketch'

/** Vertices this close are one: the region graph's own snap (regions.ts). */
const SNAP_MM = 2e-3

/** Half the side of the square a cut by a plane is sketched as: larger
 *  than any part scanned, so the cut takes all of one side. */
const CUT_PLANE_HALF_MM = 5000

/** How far apart the three points a reference plane is laid through are. */
const PLANE_POINTS_MM = 10

/** What the translation did with one feature. */
export interface SolidWorksRow {
  feature: string
  kind: Feature['kind']
  /** What it became in SolidWorks, for a feature translated. */
  as?: string
  /** Why not, for one that was not. */
  why?: string
}

export interface SolidWorksInput {
  /** The features the build runs, in order. */
  features: readonly Feature[]
  ctx: ResolveContext
  regionsOf: (sketch: SketchFeature) => Region[]
  /** What the last build said of each feature: one that failed is left
   *  out, as the build left it out; a round's and a chamfer's edges are
   *  read from it. */
  results?: Readonly<Record<number, FeatureResult>>
  upY: boolean
  /** Whether `results` are of the features as they stand: false where the
   *  features changed since the last build, whose points and edges may
   *  then lie elsewhere. Absent: they are. */
  current?: boolean
  /** The STEP file of the bodies the macro opens where it stops, written
   *  beside it. */
  stepName: string
  /** The bodies the last build made, by id: a freeform surface comes over
   *  as its own body only where it is among them. Absent: none does. */
  bodies?: readonly number[]
  /** The bodies' volume, mm³ — what the macro holds the part against. */
  volume: number | null
  /** The volume of the solid bodies written to the STEP file, mm³, where
   *  that is not all of them (hidden ones left out): what the bodies the
   *  macro opens on a fallback are held against. Absent: `volume`. */
  stepVolume?: number | null
  title?: string
  /** A log the macro writes beside itself as it runs — each step, its
   *  error, the points it computes and selects at — headed by `info`.
   *  For development: the macro a user gets has none. */
  debug?: { file: string; info: string[] }
}

export interface SolidWorksTranslation {
  macro: string
  translated: SolidWorksRow[]
  untranslated: SolidWorksRow[]
  /** The first feature not translated, where the macro opens the STEP
   *  bodies in its place; null when every feature came over. */
  fallbackAt: string | null
  macroSteps: number
  /** The freeform surfaces the macro inserts where they stand in the tree,
   *  each from a STEP file of its own written beside it: the body by id. */
  standIns: SolidWorksStandIn[]
  /** The log the macro writes beside itself as it runs; null when it
   *  writes none. */
  debugFile: string | null
}

export interface SolidWorksStandIn {
  feature: string
  body: number
  file: string
}

/** A feature that cannot be translated, and why. */
class Untranslatable extends Error {}
function refuse(why: string): never {
  throw new Untranslatable(why)
}

/** A plane as the macro selects it: one of SolidWorks' three, or a
 *  reference plane the macro made, by its variable. */
type PlaneHandle = { std: 0 | 1 | 2 } | { ref: string }

/** A sketch drawn in the macro: its feature's variable, its transform's,
 *  and its pieces' array. */
interface DrawnSketch {
  feature: string
  xf: string
  entities: string
  frame: SectionFrame
  /** Whether a feature has taken it as its profile already. */
  used: boolean
}

/** One piece of a sketch as the macro draws it, in sheet millimetres. */
type Piece =
  | { kind: 'line'; id: number; a: Vec2; b: Vec2; construction?: boolean; centerline?: boolean }
  | { kind: 'arc'; id: number; a: Vec2; m: Vec2; b: Vec2; construction?: boolean }
  | { kind: 'circle'; id: number; c: Vec2; r: number; construction?: boolean }
  | { kind: 'point'; id: number; p: Vec2; construction?: boolean }

/**
 * The macro and what came over. Features are taken in order; a suppressed
 * one is skipped as the build skips it, and one the build failed on is
 * left out as the build left it out. The first that cannot be translated
 * ends the translation: the macro opens the STEP bodies, and that feature
 * and every one after it are listed with why.
 */
export function solidWorksFeatures(input: SolidWorksInput): SolidWorksTranslation {
  const w = new Writer(input)
  return w.run()
}

class Writer {
  private readonly macro: SolidWorksMacro
  readonly upY: boolean
  /** The steps written so far — the macro's once the translation ends, so
   *  a feature found untranslatable half way takes its own back. */
  private readonly steps: MacroStep[] = []
  /** The planes made, each with the step it was made in. */
  private readonly planes = new Map<string, { handle: PlaneHandle; at: number }>()
  private readonly sketches = new Map<number, DrawnSketch>()
  private readonly translated: SolidWorksRow[] = []
  private readonly untranslated: SolidWorksRow[] = []
  /** The features that made a solid body so far: a feature that works on
   *  one body is SolidWorks' alike only while there is one. */
  private readonly makers = new Set<number>()
  private readonly standIns: SolidWorksStandIn[] = []
  /** The features after the one being written, unsuppressed. */
  private later: readonly Feature[] = []
  private serial = 0

  constructor(private readonly input: SolidWorksInput) {
    this.upY = input.upY
    this.macro = new SolidWorksMacro(input.title ?? 'ScanRuler - the Reverse engineer feature tree')
    // CRLF inside each helper too, as the rest of the file.
    for (const [name, code] of HELPERS) this.macro.helper(name, code.replace(/\r?\n/g, '\r\n'))
    useSketchPointSelection(this.macro)
    if (input.debug) this.macro.debug(input.debug.file, input.debug.info)
    this.macro.note('Every length is in metres and every angle in radians, as the SolidWorks API takes them.')
    this.macro.note(`Coordinates are ScanRuler's${this.upY ? ', turned Y up (ScanRuler Z is SolidWorks Y)' : ', not turned (ScanRuler Z is SolidWorks Z)'}.`)
  }

  run(): SolidWorksTranslation {
    const { features, ctx, regionsOf, results } = this.input
    const steps = new Map<number, BuildStep>()
    for (const s of resolveFeatures(features, ctx, regionsOf)) steps.set(s.id, s)
    this.prepare()
    let fallbackAt: string | null = null
    for (const [i, f] of features.entries()) {
      if (f.suppressed) continue
      this.later = features.slice(i + 1).filter((g) => !g.suppressed)
      if (fallbackAt !== null) {
        this.untranslated.push({ feature: f.name, kind: f.kind, why: `after ${fallbackAt}, which the STEP bodies stand in for` })
        continue
      }
      const step = steps.get(f.id)
      if (f.kind !== 'sketch' && (step?.kind === 'failed' || results?.[f.id]?.status === 'failed')) {
        this.untranslated.push({ feature: f.name, kind: f.kind, why: 'it did not build in ScanRuler, so the bodies are without it too' })
        continue
      }
      const mark = this.steps.length
      try {
        const as = this.feature(f, step)
        this.translated.push({ feature: f.name, kind: f.kind, as })
        // In the debug log, the part's volume beside ScanRuler's after the
        // same feature: the first that comes out otherwise is the one to
        // look at, though every step reported it was made.
        const volume = results?.[f.id]?.picks?.volume
        if (f.kind !== 'sketch' && volume !== undefined && this.steps.length > mark) this.steps[this.steps.length - 1].lines.push(`DbgVolume ${lit(volume)}`)
      } catch (e) {
        // Anything else a feature throws — a degenerate direction, a region
        // gone missing — is no reason to lose the export: the STEP bodies
        // stand in for it as they do for a feature that is not written.
        const why = e instanceof Untranslatable ? e.message : `it could not be written (${e instanceof Error ? e.message : String(e)})`
        this.drop(mark)
        this.untranslated.push({ feature: f.name, kind: f.kind, why })
        // A sketch that cannot be drawn changes no body: what is made from
        // it stops the translation, if anything is.
        if (f.kind !== 'sketch') fallbackAt = f.name
      }
    }
    // Before the fallback: opening the STEP makes it the active document,
    // and the sketches to hide are in this part.
    this.hideLoose()
    this.hidePlanes()
    if (fallbackAt !== null) this.fallback(fallbackAt)
    this.check(fallbackAt)
    for (const s of this.steps) this.macro.step(s.label, s.lines, s.housekeeping)
    return {
      macro: this.macro.text(),
      translated: this.translated,
      untranslated: this.untranslated,
      fallbackAt,
      macroSteps: this.macro.stepCount,
      standIns: this.standIns,
      debugFile: this.input.debug?.file ?? null,
    }
  }

  // ---- the macro's frame ---------------------------------------------------

  /** Steps a feature wrote before it was found untranslatable are taken
   *  back, and the planes made in them: the macro builds nothing of a
   *  feature it does not finish. */
  private drop(count: number): void {
    this.steps.length = count
    for (const [key, p] of this.planes) if (p.at >= count) this.planes.delete(key)
  }

  private step(label: string, lines: string[], housekeeping = false): void {
    this.steps.push(housekeeping ? { label, lines, housekeeping } : { label, lines })
  }

  private prepare(): void {
    this.step('Prepare', [
      'Dim miss As Long, junk As Long',
      'Dim notes As String',
      'Dim flip As Boolean',
      'Dim d1 As Double, d2 As Double, v As Double',
      'Dim q0 As Object, q1 As Object, q2 As Object',
      'Dim fb As Object',
      'Dim fbErr As Long, fbWarn As Long',
      'Dim fbVol As Double',
      'Dim fbIn As Boolean',
      'Dim fbPath As String',
      'Dim dimPref As Boolean',
      'notes = ""',
      'Set fb = Nothing',
      'fbIn = False',
      // A dimension added while this is on opens SolidWorks' Modify box and
      // waits for a click; the setting is put back in Finish.
      'dimPref = swApp.GetUserPreferenceToggle(10) \' 10 = swInputDimValOnCreate',
      'swApp.SetUserPreferenceToggle 10, False',
    ], true)
  }

  /** A point of a sketch, sheet millimetres, as three metre literals in
   *  SolidWorks' frame. */
  at(frame: SectionFrame, p: Vec2): string {
    return pt(liftPoint(frame, p), this.upY)
  }

  /** A direction in SolidWorks' frame, three plain literals. */
  dir(d: Vec3): string {
    const q = toSolidWorks(d, this.upY)
    return `${lit(q[0])}, ${lit(q[1])}, ${lit(q[2])}`
  }

  private name(n: string): string {
    return str(featureName(n))
  }
  // ---- planes --------------------------------------------------------------

  /** The plane a frame lies on, made in the macro when it is not one of
   *  SolidWorks' three. A frame square to a coordinate axis at zero is
   *  that plane (Front, Top or Right, whichever it is once turned); any
   *  other is a reference plane through three points of its own, kept in
   *  a hidden 3D sketch. Planes alike are made once. */
  private plane(frame: Pick<SectionFrame, 'origin' | 'normal'> & Partial<Pick<SectionFrame, 'basisU' | 'basisV'>>, label: string): PlaneHandle {
    const n0 = normalize(frame.normal)
    if (!n0) refuse('its plane has no direction')
    const n = toSolidWorks(n0!, this.upY)
    const o = toSolidWorks(frame.origin, this.upY)
    // SolidWorks' Front, Top and Right planes stand on its Z, Y and X.
    const std: [0 | 1 | 2, number][] = [
      [0, 2],
      [1, 1],
      [2, 0],
    ]
    for (const [index, k] of std) {
      if (Math.abs(Math.abs(n[k]) - 1) < 1e-12 && Math.abs(o[k]) < 1e-9) return { std: index }
    }
    // One plane however its normal points: the sign made the same.
    let big = 0
    for (let k = 1; k < 3; k++) if (Math.abs(n[k]) > Math.abs(n[big])) big = k
    const s = n[big] < 0 ? -1 : 1
    const key = [...n.map((x) => x * s), dot(o, n) * s].map((x) => x.toFixed(9)).join(',')
    const known = this.planes.get(key)
    if (known) return known.handle
    const u = frame.basisU ?? anyPerpendicular(n0!)
    const v = frame.basisV ?? cross(n0!, u)
    const p0 = frame.origin
    const p1 = addScaled(frame.origin, u, PLANE_POINTS_MM)
    const p2 = addScaled(frame.origin, v, PLANE_POINTS_MM)
    const ref = `pl${++this.serial}`
    const at = this.steps.length
    this.step(`Plane for ${label}`, [
      'EndSketch',
      `Dim ${ref} As Object`,
      'Part.SketchManager.Insert3DSketch True',
      'Part.SketchManager.AddToDB = True',
      `Set q0 = Part.SketchManager.CreatePoint(${pt(p0, this.upY)})`,
      `Set q1 = Part.SketchManager.CreatePoint(${pt(p1, this.upY)})`,
      `Set q2 = Part.SketchManager.CreatePoint(${pt(p2, this.upY)})`,
      'Part.SketchManager.AddToDB = False',
      'Part.SketchManager.Insert3DSketch True',
      'Set feat = Part.FeatureByPositionReverse(0)',
      `NameAs feat, ${this.name(`Points of ${label}`)}`,
      'Part.ClearSelection2 True',
      // The points as the closed sketch holds them, not as they were made:
      // those may no longer select once the sketch is shut.
      'Need SelectSketchPoints(feat), "the points of the plane were not selected"',
      `Need Not Part.FeatureManager.InsertRefPlane(4, 0, 4, 0, 4, 0) Is Nothing, "the plane was not made" ' 4 = swRefPlaneReferenceConstraint_Coincident, for each point`,
      // InsertRefPlane answers a RefPlane, which has no Select2 or Name: the
      // feature is what later steps select and name.
      `Set ${ref} = Part.FeatureByPositionReverse(0)`,
      `NameAs ${ref}, ${this.name(`Plane of ${label}`)}`,
      'HideFeature feat',
      `Set feat = ${ref}`,
    ])
    const handle = { ref }
    this.planes.set(key, { handle, at })
    return handle
  }

  /** The expression that selects a plane, with a selection mark. */
  private selectPlane(p: PlaneHandle, append: boolean, mark: number): string {
    return 'std' in p ? `StdPlane(${p.std}).Select2(${append ? 'True' : 'False'}, ${mark})` : `${p.ref}.Select2(${append ? 'True' : 'False'}, ${mark})`
  }

  // ---- sketches ------------------------------------------------------------

  /**
   * A sketch drawn on its plane: the pieces, then the relations and
   * dimensions given, then closed and named. `merges` are the ends drawn
   * apart that are one point — merged so the profile is closed. Returns
   * what the features on it select it by.
   */
  private sketch(label: string, frame: SectionFrame, pieces: readonly Piece[], extra: (d: DrawnSketch) => string[] = () => [], joined: readonly Join[] = []): DrawnSketch {
    const plane = this.plane(frame, label)
    const k = ++this.serial
    const d: DrawnSketch = { feature: `sk${k}`, xf: `xf${k}`, entities: `e${k}`, frame, used: false }
    const top = Math.max(0, ...pieces.map((p) => p.id))
    const lines = [
      'EndSketch',
      `Dim ${d.feature} As Object, ${d.xf} As Object`,
      `Dim ${d.entities}() As Object`,
      `ReDim ${d.entities}(${top})`,
      'Part.ClearSelection2 True',
      `Need ${this.selectPlane(plane, false, 0)}, "the sketch plane was not selected"`,
      'Part.SketchManager.InsertSketch True',
      'Need Not Part.SketchManager.ActiveSketch Is Nothing, "no sketch was opened"',
      `Set ${d.xf} = Part.SketchManager.ActiveSketch.ModelToSketchTransform`,
      `Dbg "   sketch transform " & DbgArr(${d.xf}.ArrayData)`,
      // Drawn straight into the sketch: no snapping to what is near, and no
      // relation SolidWorks would guess on its own.
      'Part.SketchManager.AddToDB = True',
    ]
    const e = (id: number) => `${d.entities}(${id})`
    for (const p of pieces) {
      switch (p.kind) {
        case 'line':
          lines.push(p.centerline ? `Set ${e(p.id)} = SkCenterLine(${d.xf}, ${this.at(frame, p.a)}, ${this.at(frame, p.b)})` : `Set ${e(p.id)} = SkLine(${d.xf}, ${this.at(frame, p.a)}, ${this.at(frame, p.b)})`)
          break
        case 'arc':
          lines.push(`Set ${e(p.id)} = SkArc(${d.xf}, ${this.at(frame, p.a)}, ${this.at(frame, p.b)}, ${this.at(frame, p.m)})`)
          break
        case 'circle':
          lines.push(`Set ${e(p.id)} = SkCircle(${d.xf}, ${this.at(frame, p.c)}, ${m(p.r)})`)
          break
        case 'point':
          lines.push(`Set ${e(p.id)} = SkPoint(${d.xf}, ${this.at(frame, p.p)})`)
          break
      }
      // A sketch point is never part of a profile, and has no
      // ConstructionGeometry to set: SolidWorks stops on it (error 438).
      if (p.construction && p.kind !== 'point' && !(p.kind === 'line' && p.centerline)) lines.push(`${e(p.id)}.ConstructionGeometry = True`)
    }
    lines.push('Part.SketchManager.AddToDB = False')
    // Ends that are one point, merged: a profile closes on its ends.
    for (const [a, b] of endMerges(pieces).filter(([a, b]) => !isJoined(joined, a, b))) lines.push(`junk = RelOn("sgMERGEPOINTS", EndOf(${e(a.id)}, ${d.xf}, ${this.at(frame, a.p)}), EndOf(${e(b.id)}, ${d.xf}, ${this.at(frame, b.p)}), Nothing)`)
    lines.push(
      ...extra(d),
      'Part.ClearSelection2 True',
      'Part.SketchManager.InsertSketch True',
      `Set ${d.feature} = Part.FeatureByPositionReverse(0)`,
      `Need ${d.feature}.GetTypeName2 = "ProfileFeature", "the sketch was not closed"`,
      `NameAs ${d.feature}, ${this.name(label)}`,
      `Set feat = ${d.feature}`,
    )
    this.step(`Sketch ${label}`, lines)
    return d
  }

  /** A ScanRuler sketch drawn as it is, with its relations and dimensions. */
  private userSketch(f: SketchFeature): string {
    const spline = f.sketch.entities.find((e) => e.kind === 'spline' && !e.construction)
    if (spline) refuse('it has a spline: the curve SolidWorks draws through the same points is not this one')
    const pieces = f.sketch.entities.flatMap((e) => piecesOf(e))
    if (pieces.length === 0) refuse('it has nothing SolidWorks draws')
    const drawn = new Map(f.sketch.entities.filter((e) => e.kind !== 'spline').map((e) => [e.id, e]))
    let total = 0
    // The ends a coincidence joins are merged by it, not twice — by the
    // corner it holds, not by the pair of pieces: a line and an arc that
    // meet at both ends with a coincidence on one corner still have the
    // other corner merged, or the profile stays open in SolidWorks.
    const joined: Join[] = f.sketch.constraints.flatMap((c) => {
      if (c.kind !== 'coincident') return []
      const ep = drawn.get(c.p.entity)
      return ep ? [{ ids: [c.p.entity, c.q.entity] as [number, number], p: anchorPoint(ep, c.p.at) }] : []
    })
    const d = this.sketch(f.name, f.frame, pieces, (d) => {
      const out = relationLines(this, f.sketch, drawn, d)
      total = out.total
      return [
        'miss = 0',
        ...out.lines,
        `If miss > 0 Then notes = notes & Chr(10) & "- " & ${this.name(f.name)} & ": " & miss & " of ${out.total} relations and dimensions not added"`,
      ]
    }, joined)
    this.sketches.set(f.id, d)
    return total > 0 ? `a sketch with ${total} relation${total === 1 ? '' : 's'} and dimension${total === 1 ? '' : 's'}` : 'a sketch'
  }

  /** A sketch of the regions a feature picked, alone: where the sketch
   *  itself would give SolidWorks other regions, or is taken already. On
   *  the sketch's plane, or moved along its normal by `shift`. */
  private profileSketch(f: { name: string }, sketch: SketchFeature, regions: readonly Region[], shift = 0, axis?: { a: Vec2; b: Vec2 }): DrawnSketch {
    const loops = mergeRegions(regions, sketch.sketch).flatMap((r) => [r.outer, ...r.holes])
    const pieces: Piece[] = []
    const vertices: Vec2[][] = []
    for (const loop of loops) {
      const own: Vec2[] = []
      for (const g of loopGeometry(loop, sketch.sketch)) {
        const p = pieceOfProfile(g, pieces.length + 1)
        pieces.push(p)
        if (p.kind === 'line' || p.kind === 'arc') own.push(p.a, p.b)
      }
      vertices.push(own)
    }
    // Two loops touching at a point make a profile SolidWorks reads as one
    // crossing itself.
    for (let i = 0; i < vertices.length; i++)
      for (let j = i + 1; j < vertices.length; j++)
        if (vertices[i].some((p) => vertices[j].some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= SNAP_MM))) refuse('its profiles touch at a corner')
    if (axis) pieces.push({ kind: 'line', id: pieces.length + 1, a: axis.a, b: axis.b, construction: true, centerline: true })
    const frame = shift ? { ...sketch.frame, origin: addScaled(sketch.frame.origin, sketch.frame.normal, shift) } : sketch.frame
    return this.sketch(`${f.name} profile`, frame, pieces)
  }

  // ---- features ------------------------------------------------------------

  private feature(f: Feature, step: BuildStep | undefined): string {
    switch (f.kind) {
      case 'sketch':
        return this.userSketch(f)
      case 'extrude':
        return this.extrude(f, step)
      case 'revolve':
        return this.revolve(f, step)
      case 'sweep':
        return this.sweep(f, step)
      case 'pattern':
        return this.pattern(f, step)
      case 'network':
      case 'surface':
        return this.standIn(f)
      case 'sheet':
        return this.sheet(f, step)
      case 'fillet':
        return this.round(f, step)
      case 'chamfer':
        return this.round(f, step)
      case 'hole':
        return this.hole(f, step)
      case 'mirror':
        return this.mirror(f, step)
      case 'shell':
        return this.shell(f, step)
      case 'draft':
        return this.draft(f, step)
      case 'boolean':
        return this.combine(f, step)
      case 'cutPlane':
        return this.cutPlane(f, step)
      default:
        return refuse(WHY_NOT[f.kind] ?? `SolidWorks has no feature this ${f.kind} is written as yet`)
    }
  }

  /** The regions a feature picked, as the build takes them. */
  private picked(f: ExtrudeFeature | RevolveFeature, sketch: SketchFeature): Region[] {
    const regions = this.input.regionsOf(sketch)
    const given = f.regionPick && f.regionPick.keys.length === f.regions.length && f.regionPick.keys.every((k) => f.regions.includes(k)) ? regionsByPick(f.regionPick.given, regions) : null
    const picked = given ?? matchRegions(f.regions, regions)
    if (picked.length === 0) refuse('its profile is not found in the sketch')
    return picked
  }

  /** The sketch a feature's profile is drawn in: the ScanRuler sketch
   *  itself where SolidWorks takes the same regions from it untold and no
   *  feature has taken it yet, else a sketch of the picked regions alone. */
  private profile(f: ExtrudeFeature, sketch: SketchFeature, shift: number): DrawnSketch {
    const regions = this.picked(f, sketch)
    const drawn = this.sketches.get(sketch.id)
    if (!drawn) refuse(`its sketch, ${sketch.name}, is not in the macro`)
    if (shift === 0 && !drawn!.used) {
      const whole = defaultRegions(sketch.sketch, this.input.regionsOf(sketch))
      if (whole && whole.size === regions.length && regions.every((r) => whole.has(r.key))) {
        drawn!.used = true
        return drawn!
      }
    }
    const own = this.profileSketch(f, sketch, regions, shift)
    own.used = true
    return own
  }

  /** Whether a feature that works on one body works on the one SolidWorks
   *  part body there is — a cut there cuts every body, a selection takes
   *  the body there is. */
  private oneBody(): void {
    // The bodies made so far, not the finished part's: a mirror that makes
    // a body of its own, or a later feature that adds one, does not make
    // an earlier hole or mirror one on several. The macro checks the count
    // again in SolidWorks where it selects the body.
    if (this.makers.size > 1) refuse('it works on one body of several, and SolidWorks would work on all of them')
  }

  private extrude(f: ExtrudeFeature, step: BuildStep | undefined): string {
    if (!step || step.kind !== 'extrude') return refuse('it did not resolve')
    if (step.faceProfile) refuse('it pulls a face of a body, not a sketch')
    if (step.along) refuse('it is swept askew of its sketch plane')
    // A taper is SolidWorks' draft on each direction the extrusion runs.
    // Both lean the sides from the profile — ScanRuler's at the sketch
    // plane, or at the end of the extent nearest it, which is where the
    // profile is moved to below — and both narrow the profile, a boss's or
    // a cut's, as it goes: ScanRuler's positive taper is SolidWorks'
    // inward draft, its negative one an outward draft.
    const tapered = Math.abs(step.draftDeg) > 1e-9
    if (tapered && Math.abs(step.draftDeg) >= 89) refuse('its taper is too steep for a draft')
    const sketch = this.input.features.find((x): x is SketchFeature => x.kind === 'sketch' && x.id === f.sketchId)
    if (!sketch) refuse('its sketch is gone')
    const n = normalize(step.dir)!
    const along = (p: number | PlaneGeometry): number => {
      if (typeof p === 'number') return p
      const pn = normalize(p.normal)
      if (!pn || Math.abs(Math.abs(dot(pn, n)) - 1) > 1e-9) refuse('it ends on a plane at an angle to its sketch')
      return dot(sub(p.origin, step.origin), n)
    }
    const cut = step.op === 'cut'
    let lo: number
    let hi: number
    // Ended on the part: through all, up to the next face, or up to a
    // face selected where the last build found it.
    let through: 'all' | 'next' | 'face' | null = null
    let face: Vec3 | null = null
    let sense = 1
    const until = step.until
    const end = until?.kind === 'face' ? this.built(f)?.picks?.end : undefined
    if (until?.kind === 'face' && !end) refuse('the face it runs up to is not known from the last build — build again')
    const flatEnd = end?.plane && Math.abs(Math.abs(dot(normalize(end.plane.normal) ?? [0, 0, 0], n)) - 1) <= 1e-9 ? end.plane : null
    if (until?.kind === 'face' && flatEnd) {
      // A flat face is its whole plane, as a plane to stop at is: a blind
      // length to it, which SolidWorks reads the same.
      const a = along(step.from)
      const b = dot(sub(flatEnd.origin, step.origin), n)
      lo = zeroed(Math.min(a, b))
      hi = zeroed(Math.max(a, b))
      if (!(hi - lo > 1e-9)) refuse('it has no length')
    } else if (until) {
      lo = hi = zeroed(along(step.from))
      if (until.kind === 'last') {
        if (!cut) refuse('it runs to the far end of a body, which SolidWorks has for a cut only')
        if (until.against !== 'all') this.oneBody()
        through = 'all'
        sense = until.reverse ? -1 : 1
      } else if (until.kind === 'next') {
        if (until.against !== 'all') this.oneBody()
        through = 'next'
        sense = until.reverse ? -1 : 1
      } else if (until.kind === 'face') {
        if (!end!.at) refuse('the face it runs up to has no point inside it to select it by')
        face = end!.at
        through = 'face'
        sense = dot(sub(face!, step.origin), n) >= lo ? 1 : -1
      } else refuse('it ends on a body found on the part, which SolidWorks would find another way')
    } else {
      const a = along(step.from)
      const b = along(step.to)
      // A typed zero is the sketch plane itself.
      lo = zeroed(Math.min(a, b))
      hi = zeroed(Math.max(a, b))
      if (!(hi - lo > 1e-9)) refuse('it has no length')
    }
    if (step.target !== undefined && step.op !== 'new') this.oneBody()
    // The profile at the sketch plane, or moved to where the extrusion
    // starts when it starts off the plane: a blind length from there.
    const shift = through ? lo : lo > 0 ? lo : hi < 0 ? hi : 0
    const d = this.profile(f, sketch!, shift)
    const nn = this.dir(n)
    // SolidWorks runs a cut's first direction against the sketch's normal,
    // into the part, and an extrude's along it.
    const out = cut ? -1 : 1
    const merge = step.op === 'join' ? 'True' : 'False'
    const lines = ['EndSketch', 'Part.ClearSelection2 True', `Need SelSketch(${d.feature}), "the sketch was not selected"`]
    // Dchk1, Dchk2, Ddir1, Ddir2 (True = outward), Dang1, Dang2: the draft
    // on the directions that run, none on a second one that does not.
    const draftArgs = (sd: boolean): string => {
      if (!tapered) return 'False, False, False, False, 0, 0'
      const out = step.draftDeg < 0 ? 'True' : 'False'
      const a = rad(Math.abs(step.draftDeg))
      return sd ? `True, False, ${out}, False, ${a}, 0` : `True, True, ${out}, ${out}, ${a}, ${a}`
    }
    const call = (sd: boolean, dirExpr: string, t1: number, t2: number, d1: string, d2: string) =>
      cut
        ? `Set feat = Part.FeatureManager.FeatureCut4(${sd ? 'True' : 'False'}, False, ${dirExpr}, ${t1}, ${t2}, ${d1}, ${d2}, ${draftArgs(sd)}, False, False, False, False, False, True, True, True, True, False, 0, 0, False, False)`
        : `Set feat = Part.FeatureManager.FeatureExtrusion3(${sd ? 'True' : 'False'}, False, ${dirExpr}, ${t1}, ${t2}, ${d1}, ${d2}, ${draftArgs(sd)}, False, False, False, False, ${merge}, True, True, 0, 0, False)`
    let as: string
    if (through === 'all') {
      lines.push(`flip = SkDir(${d.xf}, ${nn}) * ${sense * out} < 0`, call(true, 'flip', 1, 0, '0', '0'), "' 1 = swEndCondThroughAll")
      as = 'a cut through all'
    } else if (through === 'next') {
      lines.push(`flip = SkDir(${d.xf}, ${nn}) * ${sense * out} < 0`, call(true, 'flip', 2, 0, '0', '0'), "' 2 = swEndCondUpToNext")
      as = `${cut ? 'a cut' : 'an extrude'} up to the next face`
    } else if (through === 'face') {
      lines.push(
        `Need SelFace(${pt(face!, this.upY)}, True, 1), "the face it runs up to was not found where ScanRuler had it"`,
        `flip = SkDir(${d.xf}, ${nn}) * ${sense * out} < 0`,
        call(true, 'flip', 4, 0, '0', '0'),
        "' 4 = swEndCondUpToSurface, the face selected with mark 1",
      )
      as = `${cut ? 'a cut' : 'an extrude'} up to a face`
    } else if (shift !== 0 || lo === 0 || hi === 0) {
      // One way from the plane: along the normal from lo, against it to hi.
      const length = hi - lo
      const way = lo >= 0 ? 1 : -1
      lines.push(`flip = SkDir(${d.xf}, ${nn}) * ${way * out} < 0`, call(true, 'flip', 0, 0, m(length), '0'), "' 0 = swEndCondBlind")
      as = `${cut ? 'a cut' : 'an extrude'}, blind`
    } else if (Math.abs(hi + lo) < 1e-9 && !tapered) {
      lines.push(call(true, 'False', 6, 0, m(hi - lo), '0'), "' 6 = swEndCondMidPlane")
      as = `${cut ? 'a cut' : 'an extrude'}, mid plane`
    } else {
      // Both ways, unequal: direction 1 is the sketch's own normal (a
      // cut's, against it), which may face either way of ScanRuler's.
      // Equal halves come here too when tapered: each direction's draft
      // leans from the sketch plane, as ScanRuler's taper does, where a
      // mid plane's one draft is not said to.
      lines.push(`If SkDir(${d.xf}, ${nn}) * ${out} > 0 Then`, `    d1 = ${m(hi)}: d2 = ${m(-lo)}`, 'Else', `    d1 = ${m(-lo)}: d2 = ${m(hi)}`, 'End If', call(false, 'False', 0, 0, 'd1', 'd2'), "' 0, 0 = swEndCondBlind both ways")
      as = `${cut ? 'a cut' : 'an extrude'}, both ways`
    }
    if (tapered) as += `, drafted ${Math.abs(step.draftDeg).toFixed(2)}° ${step.draftDeg > 0 ? 'in' : 'out'}`
    lines.push(`Need Not feat Is Nothing, "SolidWorks did not make it"`, `NameAs feat, ${this.name(f.name)}`)
    this.step(f.name, lines)
    this.made(f.id, step.op)
    return as
  }

  private made(id: number, op: 'new' | 'join' | 'cut'): void {
    if (op === 'new' || (op === 'join' && this.makers.size === 0)) this.makers.add(id)
  }

  private revolve(f: RevolveFeature, step: BuildStep | undefined): string {
    if (!step || step.kind !== 'revolve') return refuse('it did not resolve')
    if (step.pitch !== 0) refuse('it climbs along its axis (a coil)')
    if (Math.abs((step.angleRad * 180) / Math.PI - FULL_TURN_DEG) > 1e-6) refuse('it turns less than a full turn, and the way SolidWorks turns it is not told in the macro')
    if (step.target !== undefined && step.op !== 'new') this.oneBody()
    const sketch = this.input.features.find((x): x is SketchFeature => x.kind === 'sketch' && x.id === f.sketchId)
    if (!sketch) return refuse('its sketch is gone')
    if (!this.sketches.has(sketch.id)) refuse(`its sketch, ${sketch.name}, is not in the macro`)
    const frame = sketch.frame
    const dir = normalize(step.dir)!
    // The axis is a centre line of the profile's sketch: it has to lie in
    // the sketch plane.
    if (Math.abs(dot(dir, frame.normal)) > 1e-9 || Math.abs(dot(sub(step.origin, frame.origin), frame.normal)) > 1e-6) refuse('its axis does not lie in its sketch plane')
    const regions = this.picked(f, sketch)
    const sheet = (p: Vec3): Vec2 => [dot(sub(p, frame.origin), frame.basisU), dot(sub(p, frame.origin), frame.basisV)]
    const o = sheet(step.origin)
    const d2: Vec2 = [dot(dir, frame.basisU), dot(dir, frame.basisV)]
    let t0 = Infinity
    let t1 = -Infinity
    for (const r of regions)
      for (const p of r.outer.polygon) {
        const t = (p[0] - o[0]) * d2[0] + (p[1] - o[1]) * d2[1]
        t0 = Math.min(t0, t)
        t1 = Math.max(t1, t)
      }
    const pad = Math.max(1, 0.1 * (t1 - t0))
    const axis = { a: [o[0] + d2[0] * (t0 - pad), o[1] + d2[1] * (t0 - pad)] as Vec2, b: [o[0] + d2[0] * (t1 + pad), o[1] + d2[1] * (t1 + pad)] as Vec2 }
    const d = this.profileSketch(f, sketch, regions, 0, axis)
    const cut = step.op === 'cut'
    const merge = step.op === 'new' ? 'False' : 'True'
    this.step(f.name, [
      'EndSketch',
      'Part.ClearSelection2 True',
      `Need SelSketch(${d.feature}), "the sketch was not selected"`,
      // The sketch's one centre line is the axis.
      `Set feat = Part.FeatureManager.FeatureRevolve2(True, True, False, ${cut ? 'True' : 'False'}, False, False, 0, 0, ${rad(360)}, 0, False, False, 0, 0, 0, 0, 0, ${merge}, True, True)`,
      "' SingleDir, IsSolid, IsThin, IsCut, ReverseDir, BothDirectionUpToSameEntity, Dir1Type 0 = swEndCondBlind, Dir2Type, Dir1Angle, Dir2Angle, OffsetReverse1, OffsetReverse2, OffsetDistance1, OffsetDistance2, ThinType, ThinThickness1, ThinThickness2, Merge, UseFeatScope, UseAutoSelect",
      'Need Not feat Is Nothing, "SolidWorks did not make it"',
      `NameAs feat, ${this.name(f.name)}`,
    ])
    this.made(f.id, step.op)
    return cut ? 'a revolved cut, a full turn' : 'a revolve, a full turn'
  }

  /**
   * A sweep: the profile sketch's largest region carried along a 3D sketch
   * of the path's lines and arcs, drawn where the build ran them — from the
   * end nearest the profile, whether the path is a sketch's chain or a
   * route of straights and bends. The path has to start on the profile's
   * plane, as SolidWorks sweeps from there.
   */
  private sweep(f: Extract<Feature, { kind: 'sweep' }>, step: BuildStep | undefined): string {
    if (!step || step.kind !== 'sweep') return refuse('it did not resolve')
    if (step.target !== undefined && step.op !== 'new') this.oneBody()
    const sketch = this.input.features.find((x): x is SketchFeature => x.kind === 'sketch' && x.id === f.profile)
    if (!sketch) return refuse('its profile sketch is gone')
    const drawn = this.sketches.get(sketch.id)
    if (!drawn) refuse(`its profile sketch, ${sketch.name}, is not in the macro`)
    if (step.path.length === 0) refuse('its path is empty')
    for (const p of step.path) if (p.kind !== 'line' && p.kind !== 'arc') refuse(`its path has a ${p.kind}, which is not written yet`)
    const start = step.path[0].kind === 'line' || step.path[0].kind === 'arc' ? step.path[0].a : null
    if (!start || Math.abs(dot(sub(start, sketch.frame.origin), sketch.frame.normal)) > SNAP_MM) refuse('its path does not start on the plane of its profile, where SolidWorks sweeps from')
    // The largest region, as the build takes it: the sketch itself where
    // that is all SolidWorks would take from it, else that region alone.
    const regions = this.input.regionsOf(sketch)
    if (regions.length === 0) refuse('its profile has no closed region')
    const largest = regions.reduce((a, b) => (b.area > a.area ? b : a))
    const whole = defaultRegions(sketch.sketch, regions)
    let d: DrawnSketch
    if (!drawn!.used && whole && whole.size === 1 && whole.has(largest.key)) {
      d = drawn!
      d.used = true
    } else {
      d = this.profileSketch(f, sketch, [largest])
      d.used = true
    }
    const path = this.pathSketch(f.name, step.path as Extract<LoopPiece, { kind: 'line' | 'arc' }>[])
    const cut = step.op === 'cut'
    this.step(f.name, [
      'EndSketch',
      'Part.ClearSelection2 True',
      `Need Not ${d.feature} Is Nothing, "its profile sketch was not built"`,
      `Need Not ${path} Is Nothing, "its path was not built"`,
      // As SolidWorks' own sweep examples: the profile with mark 1, the
      // path with mark 4, then the feature from its default definition.
      `Need ${d.feature}.Select2(False, 1), "the profile was not selected"`,
      `Need ${path}.Select2(True, 4), "the path was not selected"`,
      'Dbg "   " & DbgSel()',
      `Set q0 = Part.FeatureManager.CreateDefinition(SweepKind(${cut ? 'True' : 'False'}))`,
      'Need Not q0 Is Nothing, "SolidWorks gave no sweep definition"',
      ...(cut ? [] : [`SetMerge q0, ${step.op === 'join' ? 'True' : 'False'}`]),
      'Set feat = Part.FeatureManager.CreateFeature(q0)',
      'Need Not feat Is Nothing, "SolidWorks did not make it"',
      `NameAs feat, ${this.name(f.name)}`,
    ])
    this.made(f.id, step.op)
    return cut ? 'a swept cut' : 'a sweep'
  }

  /**
   * A pattern of a body as SolidWorks' Move/Copy Body, the body selected
   * where the build found a point on it alone and copied count − 1 times,
   * each copy a body of its own as the pattern's are in ScanRuler where
   * they do not touch: a step apart along the direction, or a pitch apart
   * about the axis — turned about a point by angles about SolidWorks' X, Y
   * and Z, so an axis along one of them.
   */
  private pattern(f: Extract<Feature, { kind: 'pattern' }>, step: BuildStep | undefined): string {
    if (!step || step.kind !== 'pattern') return refuse('it did not resolve')
    if (step.grid && step.grid.count > 1) refuse('a pattern in two directions is not written yet')
    const at = this.built(f)?.picks?.body
    if (!at) refuse('its body has no point that lies on it alone to select it by, or is not known from the last build — build again')
    const d = normalize(step.dir)
    if (!d) refuse('it has no direction')
    let args: string
    if (step.mode === 'linear') {
      const move = toSolidWorks(d!.map((x) => x * step.step) as Vec3, this.upY)
      args = `${m(move[0])}, ${m(move[1])}, ${m(move[2])}, 0, 0, 0, 0, 0, 0, 0`
    } else {
      const axis = toSolidWorks(d!, this.upY)
      const k = axis.findIndex((x) => Math.abs(Math.abs(x) - 1) < 1e-9)
      if (k < 0) refuse('its axis is not along X, Y or Z, the axes SolidWorks turns a copied body about')
      // ScanRuler turns by the right hand about its axis, SolidWorks about
      // its own X, Y or Z: against it where the axis points the other way.
      const turn = [0, 0, 0]
      turn[k] = Math.sign(axis[k]) * patternPitch(step.step, step.count)
      args = `0, 0, 0, 0, ${pt(step.origin, this.upY)}, ${turn.map((t) => rad(t)).join(', ')}`
    }
    this.step(f.name, [
      'EndSketch',
      `Set q0 = BodyAt(${pt(at!, this.upY)})`,
      'Need Not q0 Is Nothing, "its body was not found where ScanRuler had it"',
      'Part.ClearSelection2 True',
      'Set q1 = Part.SelectionManager.CreateSelectData',
      'q1.Mark = 1',
      'Need q0.Select2(False, q1), "its body was not selected"',
      'Dbg "   " & DbgSel()',
      `Set feat = Part.FeatureManager.InsertMoveCopyBody2(${args}, True, ${step.count - 1})`,
      "' TransX, TransY, TransZ, TransDist, RotPointX, RotPointY, RotPointZ, RotAngleX, RotAngleY, RotAngleZ, BCopy, NumCopies; the body with mark 1",
      'Need Not feat Is Nothing, "SolidWorks did not make it"',
      `NameAs feat, ${this.name(f.name)}`,
    ])
    return `a move/copy body, ${step.count - 1} cop${step.count - 1 === 1 ? 'y' : 'ies'}`
  }

  /** A sweep's path as a 3D sketch, in the part's coordinates: each line
   *  and arc drawn, and the ends where two meet merged, so SolidWorks reads
   *  one chain. Returns the variable the sketch feature is held in. */
  private pathSketch(label: string, pieces: readonly Extract<LoopPiece, { kind: 'line' | 'arc' }>[]): string {
    const k = ++this.serial
    const v = `sk${k}`
    const e = (i: number) => `e${k}(${i})`
    const lines = ['EndSketch', `Dim ${v} As Object`, `Dim e${k}() As Object`, `ReDim e${k}(${pieces.length - 1})`, 'Part.ClearSelection2 True', 'Part.SketchManager.Insert3DSketch True', 'Part.SketchManager.AddToDB = True']
    pieces.forEach((p, i) => lines.push(p.kind === 'line' ? `Set ${e(i)} = Sk3Line(${pt(p.a, this.upY)}, ${pt(p.b, this.upY)})` : `Set ${e(i)} = Sk3Arc(${pt(p.a, this.upY)}, ${pt(p.b, this.upY)}, ${pt(p.m, this.upY)})`))
    lines.push('Part.SketchManager.AddToDB = False')
    for (let i = 1; i < pieces.length; i++) lines.push(`miss = miss + Join3(${e(i - 1)}, ${e(i)}, ${pt(pieces[i].a, this.upY)})`)
    lines.push(
      'Part.SketchManager.Insert3DSketch True',
      `Set ${v} = Part.FeatureByPositionReverse(0)`,
      `Need Not ${v} Is Nothing, "the path sketch was not closed"`,
      `Dbg "   path sketch " & ${v}.GetTypeName2`,
      `NameAs ${v}, ${this.name(`Path of ${label}`)}`,
      `Set feat = ${v}`,
    )
    this.step(`Path of ${label}`, lines)
    return v
  }

  /** A fillet or a chamfer: its edges selected where the build found them,
   *  each the edge through its middle. */
  private round(f: Extract<Feature, { kind: 'fillet' | 'chamfer' }>, step: BuildStep | undefined): string {
    if (!step || step.kind !== f.kind) return refuse('it did not resolve')
    const result = this.built(f)
    const edges = result?.edges
    if (!edges || edges.length === 0) refuse('the edges it rounds are not known from the last build — build again')
    if (result?.note) refuse(`it left edges out in ScanRuler (${result.note})`)
    if (step.kind === 'fillet') {
      if (step.variable?.length) refuse('it rounds at a varying radius')
      if (step.edges.length === 0) refuse('it has no edge at one radius')
    }
    if (step.kind === 'chamfer' && step.mode) refuse('its two sides are cut back unequally, and which face is the first is not told to SolidWorks')
    const select = edges!.map((e, i) => `Need SelEdge(${pt(e.mid, this.upY)}, ${i === 0 ? 'False' : 'True'}), "an edge was not found where ScanRuler had it"`)
    const lines = ['EndSketch', 'Part.ClearSelection2 True', ...select]
    if (step.kind === 'fillet') {
      const call = (options: number, overflow: number) =>
        `Set feat = Part.FeatureManager.FeatureFillet3(${options}, ${m(step.radius)}, 0, 0, 0, ${overflow}, 0, r${f.id}0, r${f.id}1, r${f.id}2, r${f.id}3, r${f.id}4, r${f.id}5, r${f.id}6)`
      lines.push(
        'Dim r' + f.id + '0 As Variant, r' + f.id + '1 As Variant, r' + f.id + '2 As Variant, r' + f.id + '3 As Variant, r' + f.id + '4 As Variant, r' + f.id + '5 As Variant, r' + f.id + '6 As Variant',
        call(195, 0),
        "' Options 195 = swFeatureFilletPropagate 1 + swFeatureFilletUniformRadius 2 + swFeatureFilletAttachEdges 64 + swFeatureFilletKeepFeatures 128; R1; Rad2; Rho; Ftyp 0 = simple; OverflowType 0 = default; ConicRhoType 0; then the per-edge arrays, left empty",
      )
      // A round the kernel made where it runs over onto the faces beside
      // it, SolidWorks' default overflow may refuse (a drain's blend of
      // R8.5 onto a nearly flat floor did): it is tried again keeping the
      // edges, then the surfaces, then without keeping the features it
      // would cut through — the same round, reached another way. The
      // volume after it says whether what came out is ScanRuler's.
      for (const [options, overflow, what] of [[195, 1, 'keeping the edges'], [195, 2, 'keeping the surfaces'], [3, 0, 'without keeping features']] as const) {
        lines.push(
          'If feat Is Nothing Then',
          `    Dbg "   the fillet failed; again, ${what}"`,
          '    Part.ClearSelection2 True',
          ...select.map((l) => `    ${l}`),
          `    ${call(options, overflow)}`,
          'End If',
        )
      }
      lines.push(`' OverflowType 1 = swFilletOverFlowType_KeepEdge, 2 = swFilletOverFlowType_KeepSurface; Options 3 = propagate + uniform radius`)
    } else {
      lines.push(
        `Set feat = Part.FeatureManager.InsertFeatureChamfer(0, 2, ${m(step.distance)}, 0, ${m(step.distance)}, 0, 0, 0)`,
        "' Options 0; ChamferType 2 = swChamferDistanceDistance, the same distance on both faces; Width; Angle; OtherDist; VertexChamDist1 to 3",
      )
    }
    lines.push('Need Not feat Is Nothing, "SolidWorks did not make it"', `NameAs feat, ${this.name(f.name)}`)
    this.step(f.name, lines)
    return `${f.kind === 'fillet' ? 'a fillet' : 'a chamfer'} on ${edges!.length} edge${edges!.length === 1 ? '' : 's'}`
  }

  private hole(f: Extract<Feature, { kind: 'hole' }>, step: BuildStep | undefined): string {
    if (!step || step.kind !== 'hole') return refuse('it did not resolve')
    this.oneBody()
    const n = normalize(step.dir)
    if (!n) return refuse('its axis has no direction')
    const u = anyPerpendicular(n)
    const frame: SectionFrame = { origin: step.origin, normal: n, basisU: u, basisV: cross(n, u) }
    const d = this.sketch(`${f.name} profile`, frame, [{ kind: 'circle', id: 1, c: [0, 0], r: step.radius }])
    const nn = this.dir(n)
    const lines = ['EndSketch', 'Part.ClearSelection2 True', `Need SelSketch(${d.feature}), "the sketch was not selected"`]
    const cut = (sd: boolean, flip: string, t1: number, t2: number, d1: string) =>
      `Set feat = Part.FeatureManager.FeatureCut4(${sd ? 'True' : 'False'}, False, ${flip}, ${t1}, ${t2}, ${d1}, 0, False, False, False, False, 0, 0, False, False, False, False, False, True, True, True, True, False, 0, 0, False, False)`
    let as: string
    if (step.oneWay) {
      // A cut runs against the sketch's normal unless flipped.
      lines.push(`flip = SkDir(${d.xf}, ${nn}) > 0`, step.depth === null ? cut(true, 'flip', 1, 0, '0') : cut(true, 'flip', 0, 0, m(step.depth)), step.depth === null ? "' 1 = swEndCondThroughAll" : "' 0 = swEndCondBlind")
      as = step.depth === null ? 'a cut through all' : 'a blind cut'
    } else if (step.depth === null) {
      lines.push(cut(false, 'False', 1, 1, '0'), "' 1, 1 = swEndCondThroughAll both ways")
      as = 'a cut through all both ways'
    } else {
      lines.push(cut(true, 'False', 6, 0, m(2 * step.depth)), "' 6 = swEndCondMidPlane")
      as = 'a cut, mid plane'
    }
    lines.push('Need Not feat Is Nothing, "SolidWorks did not make it"', `NameAs feat, ${this.name(f.name)}`)
    this.step(f.name, lines)
    return as
  }

  private mirror(f: Extract<Feature, { kind: 'mirror' }>, step: BuildStep | undefined): string {
    if (!step || step.kind !== 'mirror') return refuse('it did not resolve')
    const about = step.plane
    if ('face' in about) refuse('it mirrors about a face of the body')
    this.oneBody()
    const plane = this.plane(about, f.name)
    this.step(f.name, [
      'EndSketch',
      'Part.ClearSelection2 True',
      'Need SelOnlyBody(256), "the part does not have exactly one body to mirror"',
      `Need ${this.selectPlane(plane, true, 2)}, "the mirror plane was not selected"`,
      `Set feat = Part.FeatureManager.InsertMirrorFeature2(True, False, ${f.join ? 'True' : 'False'}, False, 0)`,
      "' BodyMirror, GeometryPattern, Merge, Knit, ScopeOptions; marks: 2 the plane, 256 the bodies",
      'Need Not feat Is Nothing, "SolidWorks did not make it"',
      `NameAs feat, ${this.name(f.name)}`,
    ])
    if (!f.join) this.makers.add(f.id)
    return f.join ? 'a mirror of the body, joined' : 'a mirror of the body, a body of its own'
  }

  // ---- features on faces and bodies, selected by where they lie ----------

  /** What the last build said of a feature, where the macro selects on
   *  the part by it: refused where the features changed since, or where
   *  the build said why it took no points. */
  private built(f: Feature): FeatureResult | undefined {
    if (this.input.current === false) refuse('the features changed since the last build, so where it selects is not known — let it build, then export again')
    const r = this.input.results?.[f.id]
    if (r?.picks?.why) refuse(r.picks.why)
    return r
  }

  /** The points inside a feature's faces the last build found, each the
   *  place the macro selects its face at — as many as the build found,
   *  which a stored query may make more or fewer than were picked. */
  private facePoints(f: Feature): Vec3[] {
    const at = this.built(f)?.picks?.faces
    if (!at) refuse('the faces it takes are not known from the last build — build again')
    if (at!.some((p) => p === null)) refuse('a face it takes has no point inside it to select it by')
    return at as Vec3[]
  }

  private selectFaces(at: readonly Vec3[], mark: number, append: boolean): string[] {
    return at.map((p, i) => `Need SelFace(${pt(p, this.upY)}, ${append || i > 0 ? 'True' : 'False'}, ${mark}), "a face was not found where ScanRuler had it"`)
  }

  private shell(f: Extract<Feature, { kind: 'shell' }>, step: BuildStep | undefined): string {
    if (!step || step.kind !== 'shell') return refuse('it did not resolve')
    const note = this.built(f)?.note
    // Not even a shell built the long way, by offset and cut: where the
    // kernel's thick solid gave up, SolidWorks' shell gave up on it too
    // (error 1001 in SolidWorks 2025), and the part went on without it.
    if (note) refuse(`it was made its own way in ScanRuler (${note})`)
    const at = step.faces.length === 0 ? [] : this.facePoints(f)
    if (at.length === 0) refuse('it is closed, hollow inside, and the macro opens a shell by its faces')
    this.step(f.name, [
      'EndSketch',
      'Set q0 = Part.FeatureByPositionReverse(0)',
      'Part.ClearSelection2 True',
      ...this.selectFaces(at, 1, false),
      `Part.InsertFeatureShell ${m(step.thickness)}, False`,
      "' Thickness, Outward: the wall inside the body, as ScanRuler's; the faces to open selected with mark 1",
      'Set feat = Part.FeatureByPositionReverse(0)',
      'Need feat.Name <> q0.Name, "SolidWorks did not make it"',
      `NameAs feat, ${this.name(f.name)}`,
    ])
    return `a shell opening ${at.length} face${at.length === 1 ? '' : 's'}`
  }

  /** A draft: one SolidWorks draft for each angle its faces lean by, about
   *  a plane laid on its neutral plane. Which way SolidWorks pulls is not
   *  told by the plane, which it may face either way: the macro drafts one
   *  way, and the other where the volume went the way ScanRuler's did not. */
  private draft(f: Extract<Feature, { kind: 'draft' }>, step: BuildStep | undefined): string {
    if (!step || step.kind !== 'draft') return refuse('it did not resolve')
    const picks = this.built(f)?.picks
    if (!picks?.neutral || !picks.angles || picks.volumeChange === undefined) refuse('its faces and neutral plane are not known from the last build — build again')
    const faces = this.facePoints(f)
    if (faces.length === 0 || faces.length !== picks!.angles!.length) refuse('the faces it takes are not known from the last build — build again')
    const plane = this.plane({ origin: picks!.neutral!.origin, normal: picks!.neutral!.normal }, f.name)
    // Faces by the angle they lean at, the sign apart: SolidWorks takes a
    // positive angle, the side it leans to told by FlipDir.
    const groups = new Map<string, { deg: number; neg: boolean; at: Vec3[] }>()
    picks!.angles!.forEach((deg, i) => {
      const key = `${Math.abs(deg).toFixed(9)}|${deg < 0}`
      const g = groups.get(key) ?? { deg: Math.abs(deg), neg: deg < 0, at: [] }
      g.at.push(faces![i]!)
      groups.set(key, g)
    })
    if ([...groups.values()].some((g) => !(g.deg > 1e-9))) refuse('it leans a face by no angle')
    const made = [...groups.values()].map((_, i) => `dr${f.id}_${i}`)
    // The first try may lean the faces into each other, and SolidWorks
    // make nothing: then the other way is tried as well.
    const once = (need: boolean): string[] =>
      [...groups.values()].flatMap((g, i) => [
        'Part.ClearSelection2 True',
        `Need ${this.selectPlane(plane, false, 1)}, "the neutral plane was not selected"`,
        ...this.selectFaces(g.at, 2, true),
        `Dbg "   draft ${i + 1}, flip " & flip & ", ${g.deg.toFixed(4)} deg: " & DbgSel()`,
        `Set ${made[i]} = Part.FeatureManager.InsertMultiFaceDraft(${rad(g.deg)}, ${g.neg ? 'Not flip' : 'flip'}, False, 1, False, False)`,
        `If ${made[i]} Is Nothing Then Dbg "   draft ${i + 1}: InsertMultiFaceDraft made nothing" Else Dbg "   draft ${i + 1}: made " & ${made[i]}.Name`,
        "' Angle, FlipDir, EdgeDraft, PropType 1 = along tangent faces, as the kernel leans them; IsStepDraft, IsBodyDraft; the neutral plane mark 1, the faces mark 2",
        ...(need ? [`Need Not ${made[i]} Is Nothing, "SolidWorks did not make it"`] : []),
      ])
    const want = picks!.volumeChange!
    // A change too small to tell the way by is not checked by it.
    const checked = Math.abs(want) > 1e-3
    const ok = `dk${f.id}`
    const lines = [
      'EndSketch',
      `Dim ${made.join(' As Object, ')} As Object`,
      `Dim ${ok} As Boolean`,
      'd1 = VolumeOf(Part)',
      // A first guess, which the result then checks.
      'flip = False',
      ...once(false),
      `${ok} = ${made.map((d) => `Not ${d} Is Nothing`).join(' And ')}`,
      ...(checked ? [`If ${ok} Then ${ok} = (VolumeOf(Part) - d1) * 1000000000 * ${lit(want)} >= 0`] : []),
      `Dbg "   volume before " & d1 & ", after " & VolumeOf(Part) & ", ScanRuler's change ${lit(want)}, kept " & ${ok}`,
      `If Not ${ok} Then`,
      '    Part.ClearSelection2 True',
      ...made.map((d) => `    If Not ${d} Is Nothing Then ${d}.Select2 True, 0`),
      '    If Part.SelectionManager.GetSelectedObjectCount2(-1) > 0 Then Part.EditDelete',
      '    Dbg "   deleted, " & Part.FeatureManager.GetFeatureCount(True) & " features, volume " & VolumeOf(Part)',
      '    flip = Not flip',
      ...once(true).map((l) => `    ${l}`),
      'End If',
    ]
    lines.push(...made.map((d, i) => `NameAs ${d}, ${this.name(made.length === 1 ? f.name : `${f.name} ${i + 1}`)}`), `Set feat = ${made[made.length - 1]}`)
    this.step(f.name, lines)
    const as = made.length === 1 ? 'a draft' : `${made.length} drafts, one for each angle`
    return checked ? as : `${as}, its way not checked by the volume, which hardly changed`
  }

  /** A combine: its body and its tools found by a point on each that lies
   *  on no other body, and combined as SolidWorks' Combine does. */
  private combine(f: Extract<Feature, { kind: 'boolean' }>, step: BuildStep | undefined): string {
    if (!step || step.kind !== 'boolean') return refuse('it did not resolve')
    if (step.keep) refuse('it keeps its tools as bodies, and SolidWorks\' Combine uses them up')
    const picks = this.built(f)?.picks
    const tools = toolsOf(step)
    if (!picks || picks.body === undefined || !picks.tools || picks.tools.length !== tools.length) refuse('a body or a tool is in pieces, or not known from the last build — build again')
    if (picks!.body === null || picks!.tools!.some((p) => p === null)) refuse('a body it combines has no point that lies on it alone to select it by')
    const v = `cb${f.id}`
    const all = [picks!.body!, ...(picks!.tools as Vec3[])]
    const lines = ['EndSketch', `Dim ${v}(${all.length - 1}) As Object`, `Dim ${v}t As Variant`]
    all.forEach((p, i) => lines.push(`Set ${v}(${i}) = BodyAt(${pt(p, this.upY)})`, `Need Not ${v}(${i}) Is Nothing, "${i === 0 ? 'the body' : 'a tool'} was not found where ScanRuler had it"`))
    const toolList = (from: number) => `Array(${all.slice(from).map((_, i) => `${v}(${i + from})`).join(', ')})`
    lines.push(...all.map((_, i) => `Dbg "   body ${i}: " & ${v}(${i}).Name & ", " & TypeName(${v}(${i}))`), `Dbg "   solid bodies in the part: " & UBound(Part.GetBodies2(0, True)) + 1`)
    // As SolidWorks' own example combines: the bodies selected, none handed
    // over — a cut's body with mark 1 and its tools with mark 2, which
    // SolidWorks 2025 took. Handed over as arrays, it combined nothing; those
    // are tried after, and an add's or a common's other marks.
    if (step.op === 'cut') {
      lines.push(
        `Dim ${v}o(${all.length - 2}) As Object`,
        ...all.slice(1).map((_, i) => `Set ${v}o(${i}) = ${v}(${i + 1})`),
        `Set feat = CombineSel(15902, ${v}, 1, 2)`,
        "' 15902 = SWBODYCUT: the body (mark 1), then the tools (mark 2)",
        `${v}t = ${toolList(1)}`,
        `If feat Is Nothing Then Set feat = Part.FeatureManager.InsertCombineFeature(15902, ${v}(0), ${v}t)`,
        `If feat Is Nothing Then Set feat = Part.FeatureManager.InsertCombineFeature(15902, ${v}(0), ${v}o)`,
      )
    } else {
      const code = step.op === 'join' ? 15903 : 15901
      lines.push(
        // Add and common have no main body: every body is one to combine,
        // the list a cut's tools go in.
        `Set feat = CombineSel(${code}, ${v}, 2, 2)`,
        `' ${code} = ${step.op === 'join' ? 'SWBODYADD' : 'SWBODYINTERSECT'}: every body among those combined (mark 2)`,
        `If feat Is Nothing Then Set feat = CombineSel(${code}, ${v}, 1, 2)`,
        `If feat Is Nothing Then Set feat = CombineSel(${code}, ${v}, 0, 0)`,
        `${v}t = ${toolList(0)}`,
        `If feat Is Nothing Then Set feat = Part.FeatureManager.InsertCombineFeature(${code}, Nothing, ${v}t)`,
        `If feat Is Nothing Then Set feat = Part.FeatureManager.InsertCombineFeature(${code}, Nothing, ${v})`,
      )
    }
    lines.push('Part.ClearSelection2 True', 'Need Not feat Is Nothing, "SolidWorks did not make it"', `NameAs feat, ${this.name(f.name)}`)
    this.step(f.name, lines)
    for (const t of tools) this.makers.delete(t)
    return step.op === 'join' ? 'a combine, added' : step.op === 'cut' ? 'a combine, subtracted' : 'a combine, common'
  }

  /** A cut by a plane: a sketch on the plane larger than any part, cut
   *  through all on the side that goes. */
  private cutPlane(f: Extract<Feature, { kind: 'cutPlane' }>, step: BuildStep | undefined): string {
    if (!step || step.kind !== 'cutPlane') return refuse('it did not resolve')
    this.oneBody()
    const n = normalize(step.plane.normal)
    if (!n) return refuse('its plane has no direction')
    const u = anyPerpendicular(n)
    const frame: SectionFrame = { origin: step.plane.origin, normal: n, basisU: u, basisV: cross(n, u) }
    const h = CUT_PLANE_HALF_MM
    const c: Vec2[] = [[-h, -h], [h, -h], [h, h], [-h, h]]
    const d = this.sketch(`${f.name} profile`, frame, c.map((a, i) => ({ kind: 'line', id: i + 1, a, b: c[(i + 1) % 4] })))
    d.used = true
    // Away from the side kept.
    const away = this.dir([-n[0] * step.keep, -n[1] * step.keep, -n[2] * step.keep])
    this.step(f.name, [
      'EndSketch',
      'Part.ClearSelection2 True',
      `Need SelSketch(${d.feature}), "the sketch was not selected"`,
      // A cut runs against the sketch's normal unless flipped.
      `flip = SkDir(${d.xf}, ${away}) > 0`,
      'Set feat = Part.FeatureManager.FeatureCut4(True, False, flip, 1, 0, 0, 0, False, False, False, False, 0, 0, False, False, False, False, False, True, True, True, True, False, 0, 0, False, False)',
      "' 1 = swEndCondThroughAll",
      'Need Not feat Is Nothing, "SolidWorks did not make it"',
      `NameAs feat, ${this.name(f.name)}`,
    ])
    return 'a cut through all from the plane'
  }

  /** A sheet: SolidWorks' extruded surface of the sketch as it was drawn,
   *  open pieces and all, blind one way or both from the sketch plane. */
  private sheet(f: Extract<Feature, { kind: 'sheet' }>, step: BuildStep | undefined): string {
    if (!step || step.kind !== 'sheet') return refuse('it did not resolve')
    const d = this.sketches.get(f.sketchId)
    if (!d) refuse('its sketch was not drawn in SolidWorks')
    const lo = zeroed(Math.min(step.from, step.to))
    const hi = zeroed(Math.max(step.from, step.to))
    if (!(hi - lo > 1e-9)) refuse('it has no height')
    if (lo > 0 || hi < 0) refuse('it starts off its sketch plane')
    d!.used = true
    const nn = this.dir(normalize(step.dir) ?? [0, 0, 1])
    const lines = ['EndSketch', 'Set q0 = Part.FeatureByPositionReverse(0)', 'Part.ClearSelection2 True', `Need SelSketch(${d!.feature}), "the sketch was not selected"`]
    // Sd, Dir, StartCond (0 = swStartSketchPlane), OffsetVal, T1, T2, D1,
    // D2, then no draft, offset, cap, face deleted or knit.
    const call = (sd: boolean, dirExpr: string, d1: string, d2: string) =>
      `Part.FeatureManager.FeatureExtruRefSurface3 ${sd ? 'True' : 'False'}, ${dirExpr}, 0, 0, 0, 0, ${d1}, ${d2}, False, False, False, False, 0, 0, False, False, False, False, False, False, False, False`
    let as: string
    if (lo === 0 || hi === 0) {
      const way = lo >= 0 ? 1 : -1
      lines.push(`flip = SkDir(${d!.xf}, ${nn}) * ${way} < 0`, call(true, 'flip', m(hi - lo), '0'), "' 0 = swEndCondBlind")
      as = 'an extruded surface, blind'
    } else {
      // Both ways: direction 1 is the sketch's own normal, which may face
      // either way of ScanRuler's.
      lines.push(`If SkDir(${d!.xf}, ${nn}) > 0 Then`, `    d1 = ${m(hi)}: d2 = ${m(-lo)}`, 'Else', `    d1 = ${m(-lo)}: d2 = ${m(hi)}`, 'End If', call(false, 'False', 'd1', 'd2'), "' 0, 0 = swEndCondBlind both ways")
      as = 'an extruded surface, both ways'
    }
    lines.push('Set feat = Part.FeatureByPositionReverse(0)', 'Need feat.Name <> q0.Name, "SolidWorks did not make it"', `NameAs feat, ${this.name(f.name)}`)
    this.step(f.name, lines)
    return as
  }

  /** A freeform surface SolidWorks has no feature for — a patch network,
   *  a surface fitted to the scan — comes over as the body it is: written to
   *  a STEP file of its own and inserted as a surface where it stands, so
   *  the features after it are still built. Only while nothing after it
   *  works on it: the file holds the body as the build ends, not as the
   *  feature left it. */
  private standIn(f: Extract<Feature, { kind: 'network' | 'surface' }>): string {
    const why = f.kind === 'network' ? 'a patch network has no SolidWorks feature' : (WHY_NOT.surface ?? 'it has no SolidWorks feature')
    if (!this.input.bodies?.includes(f.id)) refuse(`${why}, and the build made no surface of it to bring over`)
    const after = this.later.find((g) => referencesOf(g).some((id) => Math.floor(id) === f.id))
    if (after) refuse(`${why}, and ${after.name} works on it after, so the surface as it ends would not be the one it made`)
    const file = solidWorksStandInName(this.input.stepName, this.standIns.length + 1)
    this.standIns.push({ feature: f.name, body: f.id, file })
    this.step(f.name, [
      'EndSketch',
      `Set feat = InsertSurfaces(${str(file)})`,
      `Need Not feat Is Nothing, "the surface from " & ${str(file)} & " was not inserted: put it beside the macro"`,
      `NameAs feat, ${this.name(f.name)}`,
    ])
    return `a surface inserted from ${file}`
  }

  // ---- the end -------------------------------------------------------------

  /** From the first feature not translated on: the finished bodies from
   *  the STEP file, inserted into the part after the features built, so
   *  that those stay in its tree. SolidWorks inserts a part file only: the
   *  STEP is opened, saved as one beside it and closed. A STEP of several
   *  parts opens as an assembly, which is left open as a document of its
   *  own. */
  private fallback(at: string): void {
    const file = str(this.input.stepName)
    const stem = str(this.input.stepName.replace(/\.ste?p$/i, ''))
    this.macro.note(`From ${at} on, the features are not translated: the macro inserts the bodies from ${this.input.stepName}, which has to lie beside it, after the features built.`)
    this.step(`Insert the bodies from ${this.input.stepName} (from ${at} on)`, [
      'EndSketch',
      `Set fb = swApp.LoadFile4(Beside(${file}), "r", swApp.GetImportFileData(Beside(${file})), fbErr)`,
      `Need Not fb Is Nothing, "it did not open: put the STEP file beside the macro (error " & fbErr & ")"`,
      'fbVol = VolumeOf(fb)',
      'Dbg "   opened " & fb.GetTitle & ", type " & fb.GetType & ", volume " & fbVol',
      'If fb.GetType = 1 Then \' 1 = swDocPART',
      // A name of its own each run: the part the macro runs in, or one a
      // run before left open, may be the file of the plain name, and a part
      // inserted into itself is refused.
      `    fbPath = Beside(${stem} & Format(Now, "-yyyymmdd-hhnnss") & ".SLDPRT")`,
      '    Dbg "   part " & Part.GetPathName & ", saving the bodies as " & fbPath',
      '    Need fb.Extension.SaveAs3(fbPath, 0, 1, Nothing, Nothing, fbErr, fbWarn), "the bodies were not saved as a part (error " & fbErr & ")" \' 0 = swSaveAsCurrentVersion, 1 = swSaveAsOptions_Silent',
      '    swApp.CloseDoc fb.GetTitle',
      '    Set fb = Nothing',
      '    swApp.ActivateDoc3 Part.GetTitle, False, 0, fbErr \' 0 = swUserDecision',
      '    Set feat = Part.InsertPart3(fbPath, 1, "") \' 1 = swInsertPartImportSolids',
      '    Dbg "   active " & swApp.ActiveDoc.GetTitle & ", InsertPart3 made " & IIf(feat Is Nothing, "nothing", "a feature")',
      '    Need Not feat Is Nothing, "the bodies were not inserted into the part"',
      `    NameAs feat, ${this.name(`ScanRuler bodies from ${at} on`)}`,
      '    fbIn = True',
      `    notes = notes & Chr(10) & "- From " & ${str(at)} & " on, the part could not be built here: the finished bodies from " & ${file} & " are inserted after the features built (saved as " & fbPath & ")."`,
      'Else',
      `    notes = notes & Chr(10) & "- From " & ${str(at)} & " on, the part could not be built here: " & ${file} & " holds several parts and is opened as an assembly of its own."`,
      'End If',
    ])
  }

  private hideLoose(): void {
    const loose = [...this.sketches.values()].filter((d) => !d.used)
    if (loose.length === 0) return
    this.step('Hide the sketches no feature took', ['EndSketch', ...loose.map((d) => `If Not ${d.feature} Is Nothing Then HideFeature ${d.feature}`)], true)
  }

  /** Every plane in the part hidden at the end: the sketches on them are
   *  built, and the planes stood in the view. The plane's step hid only its
   *  three points. */
  private hidePlanes(): void {
    this.step('Hide the planes', ['EndSketch', 'HidePlanes'], true)
  }

  private check(fallbackAt: string | null): void {
    // The part rebuilt is every body; the file opened on a fallback holds
    // only the bodies exported, so each is held against its own figure.
    const want = fallbackAt === null ? this.input.volume : (this.input.stepVolume ?? this.input.volume)
    // units-ok: the macro's report, read in SolidWorks, gives the volume in the file's own unit
    const unit = 'cubic mm'
    const lines = ['EndSketch', 'swApp.SetUserPreferenceToggle 10, dimPref \' 10 = swInputDimValOnCreate, as it was']
    if (want !== null && want > 0) {
      const what = fallbackAt === null ? 'The part' : 'The bodies from the STEP file'
      lines.push(
        // On a fallback the part holds the features built as well as the
        // bodies inserted: those are measured where they were opened.
        fallbackAt === null ? 'If Not Part Is Nothing Then' : 'If fbIn Or Not fb Is Nothing Then',
        fallbackAt === null ? '    v = VolumeOf(Part)' : '    v = fbVol',
        '    If v < 0 Then',
        `        notes = notes & Chr(10) & "- ${what}: no solid body to measure, against ${lit(Math.round(want * 1000) / 1000)} ${unit} in ScanRuler."`,
        '    Else',
        '        v = v * 1000000000',
        `        notes = notes & Chr(10) & "- ${what}: " & Format(v, "0.000") & " ${unit}, in ScanRuler ${lit(Math.round(want * 1000) / 1000)}: " & Format(Abs(v - ${lit(want)}) / ${lit(want)} * 100, "0.0000") & " % apart."`,
        '    End If',
        'End If',
      )
    }
    this.step('Finish and check the volume', lines, true)
    // A step of its own: whatever went wrong in the check, the notes
    // gathered on the way — relations not added, the fallback — are shown.
    this.step('Show the notes', ['If notes <> "" Then MsgBox "ScanRuler:" & notes'], true)
  }
}

/** Why the kinds SolidWorks has no plain equal for are not written. */
const WHY_NOT: Partial<Record<Feature['kind'], string>> = {
  surface: 'a surface fitted to the scan has no SolidWorks feature',
  network: 'a patch network has no SolidWorks feature',
  trim: 'a trim by a fitted surface has no SolidWorks feature',
  split: 'a split by the scan has no SolidWorks feature',
  loft: 'a loft over fitted profiles is not written yet',
  moveFace: 'a moved face is not written yet',
  deleteFace: 'a deleted face is not written yet',
  thread: 'a modelled thread is not written yet',
  import: 'an imported STEP body comes over with the bodies',
  moveBody: 'a moved body is not written yet',
  extract: 'a body taken from a measured element is not written yet',
  thicken: 'a thickened sheet is not written yet',
  offsetBody: 'an offset body is not written yet',
}

const zeroed = (x: number): number => (Math.abs(x) < 1e-9 ? 0 : x)

/** A unit vector square to `n`. */
function anyPerpendicular(n: Vec3): Vec3 {
  const a: Vec3 = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
  return normalize(cross(n, a)) ?? [1, 0, 0]
}

/** The pieces a sketch entity is drawn as — none for a construction
 *  spline, which a SolidWorks profile does not need. */
function piecesOf(e: SketchEntity): Piece[] {
  const construction = e.construction ? { construction: true } : {}
  switch (e.kind) {
    case 'line':
      return [{ kind: 'line', id: e.id, a: e.a, b: e.b, ...construction }]
    case 'arc':
      return [{ kind: 'arc', id: e.id, a: arcPoint(e, e.start), m: arcPoint(e, e.start + e.sweep / 2), b: arcPoint(e, e.start + e.sweep), ...construction }]
    case 'circle':
      return [{ kind: 'circle', id: e.id, c: e.c, r: e.r, ...construction }]
    case 'point':
      return [{ kind: 'point', id: e.id, p: e.p, ...construction }]
    case 'spline':
      return []
  }
}

function pieceOfProfile(g: ProfilePiece2, id: number): Piece {
  switch (g.kind) {
    case 'line':
      return { kind: 'line', id, a: g.a, b: g.b }
    case 'arc':
      return { kind: 'arc', id, a: g.a, m: g.m, b: g.b }
    case 'circle':
      return { kind: 'circle', id, c: g.c, r: g.r }
    case 'spline':
      return refuse('its profile has a spline, which is not written yet')
  }
}

/** Two pieces held together by a coincidence, at the point it holds. */
interface Join {
  ids: [number, number]
  p: Vec2
}

/** Whether a coincidence already joins these two ends, there. */
function isJoined(joined: readonly Join[], a: { id: number; p: Vec2 }, b: { id: number; p: Vec2 }): boolean {
  return joined.some(
    (j) =>
      ((j.ids[0] === a.id && j.ids[1] === b.id) || (j.ids[0] === b.id && j.ids[1] === a.id)) &&
      Math.hypot(j.p[0] - a.p[0], j.p[1] - a.p[1]) <= SNAP_MM,
  )
}

/** The pairs of ends, of two different pieces, that are one point: each
 *  end joined to the first of the ends at its place. */
export function endMerges(pieces: readonly Piece[]): [{ id: number; p: Vec2 }, { id: number; p: Vec2 }][] {
  const ends: { id: number; p: Vec2 }[] = []
  for (const p of pieces) if ((p.kind === 'line' || p.kind === 'arc') && !p.construction) ends.push({ id: p.id, p: p.a }, { id: p.id, p: p.b })
  const out: [{ id: number; p: Vec2 }, { id: number; p: Vec2 }][] = []
  const first: { id: number; p: Vec2 }[] = []
  for (const e of ends) {
    const at = first.find((f) => Math.hypot(f.p[0] - e.p[0], f.p[1] - e.p[1]) <= SNAP_MM)
    if (!at) first.push(e)
    else if (at.id !== e.id) out.push([at, e])
  }
  return out
}

/**
 * The regions SolidWorks extrudes from a sketch when none is picked —
 * every closed loop, the inner ones holes, the ones inside those solid
 * again — by key; or null where the sketch is not one SolidWorks reads
 * that way: a piece running on past a corner, two loops sharing a piece
 * or a point, a piece in no loop.
 */
export function defaultRegions(sketch: Sketch, regions: readonly Region[]): Set<string> | null {
  const profile = sketch.entities.filter((e) => !e.construction && e.kind !== 'point')
  if (profile.some((e) => e.kind === 'spline')) return null
  const byId = new Map(profile.map((e) => [e.id, e]))
  const covered = new Map<number, number>()
  const loops: Vec2[][] = []
  for (const r of regions) {
    const own: Vec2[] = []
    for (const p of r.outer.pieces) {
      const e = byId.get(p.entity)
      if (!e) return null
      covered.set(e.id, (covered.get(e.id) ?? 0) + Math.abs(p.t1 - p.t0))
      own.push(p.p0, p.p1)
    }
    loops.push(own)
  }
  for (const e of profile) {
    const whole = e.kind === 'line' ? 1 : e.kind === 'arc' ? Math.abs(e.sweep) : 2 * Math.PI
    if (Math.abs((covered.get(e.id) ?? 0) - whole) > 1e-6 * Math.max(1, whole)) return null
  }
  for (let i = 0; i < loops.length; i++)
    for (let j = i + 1; j < loops.length; j++) if (loops[i].some((p) => loops[j].some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= SNAP_MM))) return null
  const out = new Set<string>()
  for (const r of regions) {
    const around = regions.filter((o) => pointInPolygon(r.inside, o.outer.polygon)).length
    if (around % 2 === 1) out.add(r.key)
  }
  return out
}

/** A sketch's relations and dimensions as macro lines, each through a
 *  helper that counts it in `miss` where it cannot be added — and how many
 *  were tried. */
function relationLines(w: Writer, sketch: Sketch, drawn: ReadonlyMap<number, SketchEntity>, d: DrawnSketch): { lines: string[]; total: number } {
  const at = (p: Vec2) => w.at(d.frame, p)
  const dirOf = (v: Vec3) => w.dir(v)
  const seg = (id: number): string | null => (drawn.has(id) ? `${d.entities}(${id})` : null)
  const point = (a: Anchor): string | null => {
    const e = drawn.get(a.entity)
    if (!e) return null
    if (e.kind === 'point') return seg(e.id)
    if ((e.kind === 'arc' || e.kind === 'circle') && a.at === 'center') return `CenterOf(${seg(e.id)})`
    if ((e.kind === 'line' || e.kind === 'arc') && (a.at === 'a' || a.at === 'b')) return `EndOf(${seg(e.id)}, ${d.xf}, ${at(anchorPoint(e, a.at))})`
    return null
  }
  const lift = (p: Vec2): Vec3 => liftPoint(d.frame, p)
  const fixedish = (id: number) => {
    const e = drawn.get(id)
    return Boolean(e && (e.fixed || e.projected))
  }
  const lines: string[] = []
  let total = 0
  const rel = (kind: string, ...items: (string | null)[]) => {
    total++
    if (items.some((x) => x === null)) lines.push('miss = miss + 1')
    else lines.push(`miss = miss + RelOn(${str(kind)}, ${items[0]}, ${items[1] ?? 'Nothing'}, ${items[2] ?? 'Nothing'})`)
  }
  const dim = (a: string | null, b: string | null, place: Vec2, want: string) => {
    total++
    if (a === null || b === null) lines.push('miss = miss + 1')
    else lines.push(`miss = miss + DimOn(${a}, ${b}, ${at(place)}, ${want})`)
  }
  for (const e of drawn.values()) if ((e.fixed || e.projected) && e.kind !== 'spline') rel('sgFIXED', seg(e.id))
  for (const c of sketch.constraints) {
    const kindOf = (id: number) => drawn.get(id)?.kind
    switch (c.kind) {
      case 'coincident':
        rel('sgMERGEPOINTS', point(c.p), point(c.q))
        break
      case 'horizontal':
      case 'vertical': {
        const e = drawn.get(c.entity)
        total++
        if (e?.kind !== 'line') lines.push('miss = miss + 1')
        else lines.push(`miss = miss + HVOn(${seg(e.id)}, ${d.xf}, ${dirOf(normalize(sub(lift(e.b), lift(e.a))) ?? d.frame.basisU)})`)
        break
      }
      case 'parallel':
      case 'perpendicular':
        rel(c.kind === 'parallel' ? 'sgPARALLEL' : 'sgPERPENDICULAR', kindOf(c.a) === 'line' ? seg(c.a) : null, kindOf(c.b) === 'line' ? seg(c.b) : null)
        break
      case 'tangent':
        rel('sgTANGENT', seg(c.a), seg(c.b))
        break
      case 'concentric':
        rel('sgCONCENTRIC', seg(c.a), seg(c.b))
        break
      case 'equal':
        rel('sgSAMELENGTH', seg(c.a), seg(c.b))
        break
      case 'collinear':
        rel('sgCOLINEAR', seg(c.line), 'line' in c.on ? seg(c.on.line) : null)
        break
      case 'pointOn':
        rel('sgCOINCIDENT', point(c.p), 'line' in c.on ? seg(c.on.line) : 'curve' in c.on ? seg(c.on.curve) : null)
        break
      case 'symmetric':
        rel('sgSYMMETRIC', point(c.p), point(c.q), typeof c.about === 'object' && 'line' in c.about ? seg(c.about.line) : null)
        break
      default:
        if (isDimension(c)) dimensionLine(c)
    }
  }
  function dimensionLine(c: Extract<Constraint, { value: number }>): void {
    const ids = c.kind === 'distance' ? [c.p.entity, ...('entity' in c.q ? [c.q.entity] : 'line' in c.q ? [c.q.line] : [])] : c.kind === 'angle' ? [c.a, c.b] : [c.entity]
    // A dimension on a piece held where it is would over-define the sketch.
    if (ids.some(fixedish)) {
      total++
      lines.push('miss = miss + 1')
      return
    }
    switch (c.kind) {
      case 'length': {
        const e = drawn.get(c.entity)
        if (e?.kind !== 'line') return dim(null, null, [0, 0], '0')
        const along = [e.b[0] - e.a[0], e.b[1] - e.a[1]]
        const l = Math.hypot(along[0], along[1]) || 1
        const off = 0.15 * l + 2
        return dim(seg(e.id), 'Nothing', [(e.a[0] + e.b[0]) / 2 - (along[1] / l) * off, (e.a[1] + e.b[1]) / 2 + (along[0] / l) * off], m(c.value))
      }
      case 'radius':
      case 'diameter': {
        const e = drawn.get(c.entity)
        if (e?.kind !== 'arc' && e?.kind !== 'circle') return dim(null, null, [0, 0], '0')
        const angle = e.kind === 'arc' ? e.start + e.sweep / 2 : Math.PI / 4
        return dim(seg(e.id), 'Nothing', arcPoint({ c: e.c, r: e.r * 1.3 + 1 }, angle), m(c.value))
      }
      case 'distance': {
        const p = point(c.p)
        const pe = drawn.get(c.p.entity)
        if (!pe || 'datum' in c.q) return dim(null, null, [0, 0], '0')
        const pp = anchorPoint(pe, c.p.at)
        if ('line' in c.q) {
          const le = drawn.get(c.q.line)
          if (le?.kind !== 'line') return dim(null, null, [0, 0], '0')
          return dim(p, seg(le.id), [(pp[0] + (le.a[0] + le.b[0]) / 2) / 2, (pp[1] + (le.a[1] + le.b[1]) / 2) / 2], m(c.value))
        }
        const qe = drawn.get(c.q.entity)
        if (!qe || c.axis) return dim(null, null, [0, 0], '0')
        const qq = anchorPoint(qe, c.q.at)
        const along = [qq[0] - pp[0], qq[1] - pp[1]]
        const l = Math.hypot(along[0], along[1]) || 1
        const off = 0.15 * l + 2
        return dim(p, point(c.q), [(pp[0] + qq[0]) / 2 - (along[1] / l) * off, (pp[1] + qq[1]) / 2 + (along[0] / l) * off], m(c.value))
      }
      case 'angle': {
        const a = drawn.get(c.a)
        const b = drawn.get(c.b)
        if (a?.kind !== 'line' || b?.kind !== 'line') return dim(null, null, [0, 0], '0')
        const da: Vec2 = [a.b[0] - a.a[0], a.b[1] - a.a[1]]
        const db: Vec2 = [b.b[0] - b.a[0], b.b[1] - b.a[1]]
        const den = da[0] * db[1] - da[1] * db[0]
        if (Math.abs(den) < 1e-9) return dim(null, null, [0, 0], '0')
        // Placed between the two directions as ScanRuler reads them, near
        // where the lines cross: SolidWorks measures the angle the text
        // stands in.
        const t = ((b.a[0] - a.a[0]) * db[1] - (b.a[1] - a.a[1]) * db[0]) / den
        const x: Vec2 = [a.a[0] + da[0] * t, a.a[1] + da[1] * t]
        const la = Math.hypot(da[0], da[1])
        const lb = Math.hypot(db[0], db[1])
        const bis: Vec2 = [da[0] / la + db[0] / lb, da[1] / la + db[1] / lb]
        const lbis = Math.hypot(bis[0], bis[1]) || 1
        const r = Math.min(la, lb) * 0.4 + 2
        return dim(seg(a.id), seg(b.id), [x[0] + (bis[0] / lbis) * r, x[1] + (bis[1] / lbis) * r], rad(c.value))
      }
    }
  }
  return { lines, total }
}

/** What an export for SolidWorks says on the status line: how many
 *  features came over as SolidWorks features, and where it fell back. */
export function solidWorksWords(file: string, t: Pick<SolidWorksTranslation, 'translated' | 'untranslated' | 'fallbackAt'>): string {
  const n = t.translated.length
  const all = n + t.untranslated.length
  const came = `${n} of ${all} feature${all === 1 ? '' : 's'} as SolidWorks features`
  if (t.fallbackAt) return `Exported ${file}: ${came}; from ${t.fallbackAt} on, the macro opens the STEP bodies (${t.untranslated.length} not translated — see the text file in it).`
  if (t.untranslated.length > 0) return `Exported ${file}: ${came}; not translated: ${t.untranslated.map((r) => r.feature).join(', ')}.`
  return `Exported ${file}: ${came} — run the macro in SolidWorks in an empty part.`
}

/** The names an export for SolidWorks writes under one stem. */
export function solidWorksNames(stem: string): { zip: string; step: string; macro: string; report: string } {
  return { zip: `${stem}-solidworks.zip`, step: `${stem}-bodies.step`, macro: `${stem}-features.swb`, report: `${stem}-solidworks.txt` }
}

/** The STEP file the `n`th freeform surface the macro inserts is written
 *  to, beside the bodies' own. */
export function solidWorksStandInName(stepName: string, n: number): string {
  return `${stepName.replace(/\.ste?p$/i, '')}-surface-${n}.step`
}

/** The ZIP an export for SolidWorks is: the bodies' STEP, the macro and a
 *  short report of what came over, under one stem — the macro opens the
 *  STEP from beside itself where it stops translating. */
export function solidWorksZip(stem: string, stepText: string, t: Pick<SolidWorksTranslation, 'macro' | 'translated' | 'untranslated' | 'fallbackAt'> & Partial<Pick<SolidWorksTranslation, 'debugFile'>>, standIns: Readonly<Record<string, string>> = {}): Uint8Array {
  const n = solidWorksNames(stem)
  return zipSync({
    ...Object.fromEntries(Object.entries(standIns).map(([file, text]) => [file, strToU8(text)])),
    [n.step]: strToU8(stepText),
    [n.macro]: macroBytes(t.macro),
    [n.report]: macroBytes(solidWorksReport(t, n.step, n.macro)),
  })
}

/** What came over and what did not, as the text file beside the macro. */
export function solidWorksReport(t: Pick<SolidWorksTranslation, 'translated' | 'untranslated' | 'fallbackAt'> & Partial<Pick<SolidWorksTranslation, 'debugFile'>>, stepName: string, macroName: string): string {
  const out = [
    'ScanRuler - export for SolidWorks',
    '',
    `Open a new part in SolidWorks and run ${macroName} with Tools > Macro > Run. Keep ${stepName} beside it.`,
    ...(t.debugFile ? [`It writes what it does to ${t.debugFile} beside it: send that file along when a step does not build.`] : []),
    '',
    `Translated into SolidWorks features (${t.translated.length}):`,
    ...t.translated.map((r) => `- ${r.feature} (${r.kind}): ${r.as}`),
  ]
  if (t.untranslated.length > 0) out.push('', `Not translated (${t.untranslated.length}):`, ...t.untranslated.map((r) => `- ${r.feature} (${r.kind}): ${r.why}`))
  if (t.fallbackAt) out.push('', `From ${t.fallbackAt} on, the macro inserts the finished bodies from ${stepName} into the part, after the features built.`)
  return out.join('\r\n') + '\r\n'
}

// ---- the macro's helpers ---------------------------------------------------

/** The functions the steps call, written once each after main. Every
 *  coordinate they take is a point in the part's frame, metres. */
const HELPERS: [string, string][] = [
  [
    'Need',
    `
Sub Need(cond As Boolean, what As String)
    If Not cond Then Err.Raise 1001, , what
End Sub`,
  ],
  [
    'NameAs',
    `
Sub NameAs(f As Object, name As String)
    On Error Resume Next
    If Not f Is Nothing Then f.Name = name
End Sub`,
  ],
  [
    'EndSketch',
    `
Sub EndSketch()
    Part.SketchManager.AddToDB = False
    If Part.SketchManager.ActiveSketch Is Nothing Then Exit Sub
    ' A plane's points are a 3D sketch, closed by its own toggle.
    If Part.SketchManager.ActiveSketch.Is3D Then
        Part.SketchManager.Insert3DSketch True
    Else
        Part.SketchManager.InsertSketch True
    End If
End Sub`,
  ],
  [
    'HideFeature',
    `
Sub HideFeature(f As Object)
    On Error Resume Next
    Part.ClearSelection2 True
    ' BlankSketch hides a sketch, not a plane: SolidWorks 2025 left every
    ' plane the macro made showing.
    If f.Select2(False, 0) Then
        If f.GetTypeName2 = "RefPlane" Then Part.BlankRefGeom Else Part.BlankSketch
    End If
    Part.ClearSelection2 True
End Sub`,
  ],
  [
    'Sk3Line',
    `
Function Sk3Line(ByVal x1 As Double, ByVal y1 As Double, ByVal z1 As Double, ByVal x2 As Double, ByVal y2 As Double, ByVal z2 As Double) As Object
    ' In a 3D sketch, in the part's own coordinates.
    Set Sk3Line = Part.SketchManager.CreateLine(x1, y1, z1, x2, y2, z2)
    If Sk3Line Is Nothing Then Dbg "   3D CreateLine refused " & x1 & " " & y1 & " " & z1 & " -> " & x2 & " " & y2 & " " & z2
    If Sk3Line Is Nothing Then Err.Raise 1003, , "a line of the path was not drawn"
End Function`,
  ],
  [
    'Sk3Arc',
    `
Function Sk3Arc(ByVal x1 As Double, ByVal y1 As Double, ByVal z1 As Double, ByVal x2 As Double, ByVal y2 As Double, ByVal z2 As Double, ByVal x3 As Double, ByVal y3 As Double, ByVal z3 As Double) As Object
    ' Start, end, and a point on the arc between, in a 3D sketch.
    Set Sk3Arc = Part.SketchManager.Create3PointArc(x1, y1, z1, x2, y2, z2, x3, y3, z3)
    If Sk3Arc Is Nothing Then Dbg "   3D Create3PointArc refused " & x1 & " " & y1 & " " & z1 & " -> " & x2 & " " & y2 & " " & z2 & " via " & x3 & " " & y3 & " " & z3
    If Sk3Arc Is Nothing Then Err.Raise 1003, , "an arc of the path was not drawn"
End Function`,
  ],
  [
    'End3Of',
    `
Function End3Of(seg As Object, ByVal x As Double, ByVal y As Double, ByVal z As Double) As Object
    ' The end of a 3D sketch's line or arc nearest a point of the part.
    Dim s As Object, e As Object
    On Error GoTo None
    Set End3Of = Nothing
    Set s = seg.GetStartPoint2
    Set e = seg.GetEndPoint2
    If (s.X - x) ^ 2 + (s.Y - y) ^ 2 + (s.Z - z) ^ 2 <= (e.X - x) ^ 2 + (e.Y - y) ^ 2 + (e.Z - z) ^ 2 Then Set End3Of = s Else Set End3Of = e
    Exit Function
None:
    Set End3Of = Nothing
End Function`,
  ],
  [
    'Join3',
    `
Function Join3(a As Object, b As Object, ByVal x As Double, ByVal y As Double, ByVal z As Double) As Long
    ' Two pieces of a path where they meet, merged into one point, or held
    ' coincident where SolidWorks does not merge them: 0 when joined.
    Join3 = RelOn("sgMERGEPOINTS", End3Of(a, x, y, z), End3Of(b, x, y, z), Nothing)
    If Join3 <> 0 Then Join3 = RelOn("sgCOINCIDENT", End3Of(a, x, y, z), End3Of(b, x, y, z), Nothing)
    Dbg "   path joined at " & x & " " & y & " " & z & ": " & (Join3 = 0)
End Function`,
  ],
  [
    'SweepKind',
    `
Function SweepKind(cut As Boolean) As Long
    ' swFmSweep and swFmSweepCut, by name from SolidWorks' constant type
    ' library, which SolidWorks gives a macro it runs: their numbers are
    ' not written anywhere this macro could be checked against. Without
    ' the library the names are empty, and the step says so.
    If cut Then
        If VarType(swFmSweepCut) = 0 Then Err.Raise 1005, , "the SOLIDWORKS Constant type library is not referenced (Tools > References)"
        SweepKind = swFmSweepCut
    Else
        If VarType(swFmSweep) = 0 Then Err.Raise 1005, , "the SOLIDWORKS Constant type library is not referenced (Tools > References)"
        SweepKind = swFmSweep
    End If
    Dbg "   sweep definition " & SweepKind
End Function`,
  ],
  [
    'SetMerge',
    `
Sub SetMerge(sd As Object, ByVal merge As Boolean)
    ' Whether the sweep joins the body there is or stands as one of its
    ' own; the definition's default is left where SolidWorks takes none.
    On Error Resume Next
    sd.Merge = merge
    Dbg "   sweep merge " & merge & ", error " & Err.Number
End Sub`,
  ],
  [
    'InsertSurfaces',
    `
Function InsertSurfaces(name As String) As Object
    ' The surface bodies of a STEP file beside the macro, inserted into the
    ' part: SolidWorks inserts a part file only, so the STEP is opened,
    ' saved as one under a name of its own each run and closed.
    Dim d As Object
    Dim e As Long, w As Long
    Dim p As String
    Set InsertSurfaces = Nothing
    Set d = swApp.LoadFile4(Beside(name), "r", swApp.GetImportFileData(Beside(name)), e)
    If d Is Nothing Then Exit Function
    If d.GetType <> 1 Then Exit Function ' 1 = swDocPART
    p = Beside(Left(name, InStrRev(name, ".") - 1) & Format(Now, "-yyyymmdd-hhnnss") & ".SLDPRT")
    If Not d.Extension.SaveAs3(p, 0, 1, Nothing, Nothing, e, w) Then Exit Function ' 0 = swSaveAsCurrentVersion, 1 = swSaveAsOptions_Silent
    swApp.CloseDoc d.GetTitle
    swApp.ActivateDoc3 Part.GetTitle, False, 0, e ' 0 = swUserDecision
    Set InsertSurfaces = Part.InsertPart3(p, 2, "") ' 2 = swInsertPartImportSurfaces
    Dbg "   surface " & name & " inserted from " & p
End Function`,
  ],
  [
    'HidePlanes',
    `
Sub HidePlanes()
    Dim f As Object
    Dim n As Long
    Set f = Part.FirstFeature
    Do While Not f Is Nothing
        If f.GetTypeName2 = "RefPlane" Then
            HideFeature f
            n = n + 1
        End If
        Set f = f.GetNextFeature
    Loop
    Dbg "   planes hidden: " & n
End Sub`,
  ],
  [
    'DbgVolume',
    `
Sub DbgVolume(ByVal want As Double)
    ' Every solid body's volume together against ScanRuler's after the same
    ' feature, both in cubic millimetres: a step made can still be wrong.
    Dim v As Double
    v = VolumeOf(Part)
    If v < 0 Then
        Dbg "   volume: nothing to measure, ScanRuler " & Format(want, "0.0")
    Else
        v = v * 1000000000
        Dbg "   volume " & Format(v, "0.0") & ", ScanRuler " & Format(want, "0.0") & IIf(Abs(v - want) > 0.001 * Abs(want) + 0.5, "   <-- DIFFERS by " & Format(v - want, "0.0"), "")
    End If
End Sub`,
  ],
  [
    'SelSketch',
    `
Function SelSketch(sk As Object) As Boolean
    ' A sketch whose own step failed is Nothing here: said so, not as
    ' VBA's "object variable not set".
    If sk Is Nothing Then Err.Raise 1004, , "its sketch was not built"
    SelSketch = sk.Select2(False, 0)
End Function`,
  ],
  [
    'SelMark',
    `
Function SelMark(o As Object, mark As Long, append As Boolean) As Boolean
    Dim sd As Object
    Set sd = Part.SelectionManager.CreateSelectData
    sd.Mark = mark
    SelMark = o.Select4(append, sd)
End Function`,
  ],
  [
    'SkPt',
    `
Function SkPt(xf As Object, ByVal x As Double, ByVal y As Double, ByVal z As Double) As Variant
    ' A point of the part, metres, in the open sketch's own coordinates;
    ' one off the sketch plane stops the step.
    Dim r As Variant
    r = XfMul(xf, x, y, z, True)
    Dbg "   SkPt " & x & " " & y & " " & z & " -> " & DbgArr(r)
    If Abs(r(2)) > 0.000001 Then Err.Raise 1002, , "a point lies off the sketch plane"
    SkPt = r
End Function`,
  ],
  [
    'XfMul',
    `
Function XfMul(xf As Object, ByVal x As Double, ByVal y As Double, ByVal z As Double, moved As Boolean) As Variant
    ' A point (moved) or a direction of the part in the frame a transform
    ' takes it to, worked out here from the transform's numbers: in
    ' SolidWorks 2025 MathUtility.CreatePoint, called from a macro, made
    ' every point the origin, whatever array it was handed. ArrayData is
    ' the rotation row by row, the translation, then the scale; a point is
    ' a row multiplied by the rotation, scaled, then moved.
    Dim t As Variant
    Dim r(2) As Double
    Dim j As Integer
    t = xf.ArrayData
    For j = 0 To 2
        r(j) = (x * t(j) + y * t(3 + j) + z * t(6 + j)) * t(12)
        If moved Then r(j) = r(j) + t(9 + j)
    Next j
    XfMul = r
End Function`,
  ],
  [
    'SkDir',
    `
Function SkDir(xf As Object, ByVal x As Double, ByVal y As Double, ByVal z As Double) As Double
    ' How far a direction of the part runs along the open sketch's normal,
    ' the way its features go: above 0 the same way.
    Dim r As Variant
    r = XfMul(xf, x, y, z, False)
    Dbg "   SkDir " & x & " " & y & " " & z & " -> " & DbgArr(r)
    SkDir = r(2)
End Function`,
  ],
  [
    'SkLine',
    `
Function SkLine(xf As Object, ByVal x1 As Double, ByVal y1 As Double, ByVal z1 As Double, ByVal x2 As Double, ByVal y2 As Double, ByVal z2 As Double) As Object
    Dim a As Variant, b As Variant
    a = SkPt(xf, x1, y1, z1)
    b = SkPt(xf, x2, y2, z2)
    Set SkLine = Part.SketchManager.CreateLine(a(0), a(1), 0, b(0), b(1), 0)
    If SkLine Is Nothing Then Dbg "   CreateLine refused " & a(0) & " " & a(1) & " -> " & b(0) & " " & b(1)
    If SkLine Is Nothing Then Err.Raise 1003, , "a line was not drawn"
End Function`,
  ],
  [
    'SkCenterLine',
    `
Function SkCenterLine(xf As Object, ByVal x1 As Double, ByVal y1 As Double, ByVal z1 As Double, ByVal x2 As Double, ByVal y2 As Double, ByVal z2 As Double) As Object
    Dim a As Variant, b As Variant
    a = SkPt(xf, x1, y1, z1)
    b = SkPt(xf, x2, y2, z2)
    Set SkCenterLine = Part.SketchManager.CreateCenterLine(a(0), a(1), 0, b(0), b(1), 0)
    If SkCenterLine Is Nothing Then Err.Raise 1003, , "the axis was not drawn"
End Function`,
  ],
  [
    'SkArc',
    `
Function SkArc(xf As Object, ByVal x1 As Double, ByVal y1 As Double, ByVal z1 As Double, ByVal x2 As Double, ByVal y2 As Double, ByVal z2 As Double, ByVal x3 As Double, ByVal y3 As Double, ByVal z3 As Double) As Object
    ' Start, end, and a point on the arc between: the one description of
    ' an arc that does not depend on which way the sketch faces.
    Dim a As Variant, b As Variant, c As Variant
    a = SkPt(xf, x1, y1, z1)
    b = SkPt(xf, x2, y2, z2)
    c = SkPt(xf, x3, y3, z3)
    Set SkArc = Part.SketchManager.Create3PointArc(a(0), a(1), 0, b(0), b(1), 0, c(0), c(1), 0)
    If SkArc Is Nothing Then Dbg "   Create3PointArc refused " & a(0) & " " & a(1) & " -> " & b(0) & " " & b(1) & " via " & c(0) & " " & c(1)
    If SkArc Is Nothing Then Err.Raise 1003, , "an arc was not drawn"
End Function`,
  ],
  [
    'SkCircle',
    `
Function SkCircle(xf As Object, ByVal x As Double, ByVal y As Double, ByVal z As Double, ByVal r As Double) As Object
    Dim c As Variant
    c = SkPt(xf, x, y, z)
    Set SkCircle = Part.SketchManager.CreateCircleByRadius(c(0), c(1), 0, r)
    If SkCircle Is Nothing Then Err.Raise 1003, , "a circle was not drawn"
End Function`,
  ],
  [
    'SkPoint',
    `
Function SkPoint(xf As Object, ByVal x As Double, ByVal y As Double, ByVal z As Double) As Object
    Dim c As Variant
    c = SkPt(xf, x, y, z)
    Set SkPoint = Part.SketchManager.CreatePoint(c(0), c(1), 0)
    If SkPoint Is Nothing Then Err.Raise 1003, , "a point was not drawn"
End Function`,
  ],
  [
    'EndOf',
    `
Function EndOf(seg As Object, xf As Object, ByVal x As Double, ByVal y As Double, ByVal z As Double) As Object
    ' The end of a line or an arc nearest a point: SolidWorks may run an arc
    ' the other way round, so its start is not ScanRuler's.
    Dim c As Variant, s As Object, e As Object
    On Error GoTo None
    Set EndOf = Nothing
    c = SkPt(xf, x, y, z)
    Set s = seg.GetStartPoint2
    Set e = seg.GetEndPoint2
    If (s.X - c(0)) ^ 2 + (s.Y - c(1)) ^ 2 <= (e.X - c(0)) ^ 2 + (e.Y - c(1)) ^ 2 Then Set EndOf = s Else Set EndOf = e
    Exit Function
None:
    Set EndOf = Nothing
End Function`,
  ],
  [
    'CenterOf',
    `
Function CenterOf(seg As Object) As Object
    On Error GoTo None
    Set CenterOf = seg.GetCenterPoint2
    Exit Function
None:
    Set CenterOf = Nothing
End Function`,
  ],
  [
    'RelOn',
    `
Function RelOn(kind As String, a As Object, b As Object, c As Object) As Long
    ' A relation on up to three pieces or points: 0 when added, 1 when not.
    On Error GoTo Miss
    RelOn = 1
    If a Is Nothing Then Exit Function
    Part.ClearSelection2 True
    If Not a.Select4(False, Nothing) Then Exit Function
    If Not b Is Nothing Then
        If Not b.Select4(True, Nothing) Then Exit Function
    End If
    If Not c Is Nothing Then
        If Not c.Select4(True, Nothing) Then Exit Function
    End If
    Part.SketchAddConstraints kind
    Part.ClearSelection2 True
    RelOn = 0
    Exit Function
Miss:
    Part.ClearSelection2 True
    RelOn = 1
End Function`,
  ],
  [
    'HVOn',
    `
Function HVOn(seg As Object, xf As Object, ByVal x As Double, ByVal y As Double, ByVal z As Double) As Long
    ' ScanRuler's level and upright are along its sheet; SolidWorks' along
    ' the sketch's own X and Y, which may lie another way. The relation the
    ' line has in SolidWorks' sketch, or none.
    Dim r As Variant
    Dim l As Double
    On Error GoTo Miss
    HVOn = 1
    r = XfMul(xf, x, y, z, False)
    l = Sqr(r(0) ^ 2 + r(1) ^ 2)
    If l <= 0 Then Exit Function
    If Abs(r(1)) / l < 0.000000001 Then
        HVOn = RelOn("sgHORIZONTAL2D", seg, Nothing, Nothing)
    ElseIf Abs(r(0)) / l < 0.000000001 Then
        HVOn = RelOn("sgVERTICAL2D", seg, Nothing, Nothing)
    End If
    Exit Function
Miss:
    HVOn = 1
End Function`,
  ],
  [
    'DimOn',
    `
Function DimOn(a As Object, b As Object, ByVal x As Double, ByVal y As Double, ByVal z As Double, ByVal want As Double) As Long
    ' A dimension on one piece or between two, its text at a point of the
    ' part: kept, and set exactly, only when it measures what ScanRuler's
    ' does; taken out again otherwise. 0 when kept, 1 when not.
    Dim dd As Object, dm As Object
    On Error GoTo Miss
    DimOn = 1
    If a Is Nothing Then Exit Function
    Part.ClearSelection2 True
    If Not a.Select4(False, Nothing) Then Exit Function
    If Not b Is Nothing Then
        If Not b.Select4(True, Nothing) Then Exit Function
    End If
    Set dd = Part.AddDimension2(x, y, z)
    Part.ClearSelection2 True
    If dd Is Nothing Then Exit Function
    Set dm = dd.GetDimension2(0)
    If Abs(dm.SystemValue - want) > 0.0000005 Then
        dd.GetAnnotation.Select3 False, Nothing
        Part.EditDelete
        Part.ClearSelection2 True
        Exit Function
    End If
    dm.SystemValue = want
    DimOn = 0
    Exit Function
Miss:
    Part.ClearSelection2 True
    DimOn = 1
End Function`,
  ],
  [
    'PickAt',
    `
Function PickAt(kind As String, rayType As Long, ByVal x As Double, ByVal y As Double, ByVal z As Double, append As Boolean, mark As Long) As Object
    ' The face or edge a point lies on, selected with a mark, and only that.
    ' Found first among the bodies' own, nothing selected on the way: then
    ' one ray, from just off it along its normal back through the point,
    ' which meets it before anything else. SelectByID2 picks along the view
    ' and took faces in front of the point; a wrong pick, once made, did
    ' not come off the selection again with DeSelect2.
    Dim o As Object
    Dim sel As Object
    Dim d As Variant
    Dim n As Long
    Set PickAt = Nothing
    If kind = "FACE" Then Set o = FaceAt(x, y, z) Else Set o = EdgeAt(x, y, z)
    If o Is Nothing Then
        Dbg "   " & kind & " at " & x & " " & y & " " & z & ": no " & kind & " of the bodies passes there"
        Exit Function
    End If
    d = OutAt(o, kind, x, y, z)
    If Not Part.Extension.SelectByRay(x + 0.00001 * d(0), y + 0.00001 * d(1), z + 0.00001 * d(2), -d(0), -d(1), -d(2), 0.000001, rayType, append, mark, 0) Then
        Dbg "   " & kind & " at " & x & " " & y & " " & z & ": the ray along " & DbgArr(d) & " selected nothing"
        Exit Function
    End If
    n = Part.SelectionManager.GetSelectedObjectCount2(-1)
    Set sel = Part.SelectionManager.GetSelectedObject6(n, -1)
    Dbg "   " & kind & " at " & x & " " & y & " " & z & " along " & DbgArr(d) & ": " & OnIt(sel, x, y, z)
    If OnIt(sel, x, y, z) Then Set PickAt = sel
End Function`,
  ],
  [
    'FaceAt',
    `
Function FaceAt(ByVal x As Double, ByVal y As Double, ByVal z As Double) As Object
    ' The face of the part's solid bodies a point lies on; Nothing where none.
    Dim bodies As Variant, faces As Variant
    Dim i As Long, j As Long
    Set FaceAt = Nothing
    bodies = Part.GetBodies2(0, True) ' 0 = swSolidBody
    If IsEmpty(bodies) Then Exit Function
    For i = 0 To UBound(bodies)
        faces = bodies(i).GetFaces
        If Not IsEmpty(faces) Then
            For j = 0 To UBound(faces)
                If OnIt(faces(j), x, y, z) Then
                    Set FaceAt = faces(j)
                    Exit Function
                End If
            Next j
        End If
    Next i
End Function`,
  ],
  [
    'EdgeAt',
    `
Function EdgeAt(ByVal x As Double, ByVal y As Double, ByVal z As Double) As Object
    ' The edge of the part's solid bodies a point lies on; Nothing where none.
    Dim bodies As Variant, edges As Variant
    Dim i As Long, j As Long
    Set EdgeAt = Nothing
    bodies = Part.GetBodies2(0, True) ' 0 = swSolidBody
    If IsEmpty(bodies) Then Exit Function
    For i = 0 To UBound(bodies)
        edges = bodies(i).GetEdges
        If Not IsEmpty(edges) Then
            For j = 0 To UBound(edges)
                If OnIt(edges(j), x, y, z) Then
                    Set EdgeAt = edges(j)
                    Exit Function
                End If
            Next j
        End If
    Next i
End Function`,
  ],
  [
    'OutAt',
    `
Function OutAt(o As Object, kind As String, ByVal x As Double, ByVal y As Double, ByVal z As Double) As Variant
    ' A direction off a face or an edge at a point, unit long: the face's
    ' normal there, or the sum of the normals of the two faces an edge
    ' joins. Which way it points does not matter: a ray from just off the
    ' point back through it meets the face or edge first either way.
    Dim r(2) As Double
    Dim fs As Variant
    Dim i As Long
    Dim l As Double
    If kind = "FACE" Then
        AddNormal r, o, x, y, z
    Else
        fs = o.GetTwoAdjacentFaces2
        If Not IsEmpty(fs) Then
            For i = 0 To UBound(fs)
                If Not fs(i) Is Nothing Then AddNormal r, fs(i), x, y, z
            Next i
        End If
    End If
    l = Sqr(r(0) ^ 2 + r(1) ^ 2 + r(2) ^ 2)
    If l > 0 Then
        r(0) = r(0) / l: r(1) = r(1) / l: r(2) = r(2) / l
    Else
        r(2) = 1
    End If
    OutAt = r
End Function`,
  ],
  [
    'AddNormal',
    `
Sub AddNormal(r() As Double, ByVal fc As Object, ByVal x As Double, ByVal y As Double, ByVal z As Double)
    ' A face's normal at a point, added to r: Normal where the face is
    ' flat, else the surface's, read from EvaluateAtPoint.
    Dim nv As Variant
    Dim e As Variant
    nv = fc.Normal
    Dbg "   Normal " & DbgArr(nv)
    If Not IsEmpty(nv) Then
        If nv(0) ^ 2 + nv(1) ^ 2 + nv(2) ^ 2 > 0 Then
            r(0) = r(0) + nv(0): r(1) = r(1) + nv(1): r(2) = r(2) + nv(2)
            Exit Sub
        End If
    End If
    e = fc.GetSurface.EvaluateAtPoint(x, y, z)
    Dbg "   EvaluateAtPoint " & DbgArr(e)
    If IsEmpty(e) Then Exit Sub
    ' The normal first, then the directions and sizes of the curvature:
    ' a cylinder of 3 read -1 0 0, 0 -1 0, 0 0 -1, 0, 333.3.
    r(0) = r(0) + e(0): r(1) = r(1) + e(1): r(2) = r(2) + e(2)
End Sub`,
  ],
  [
    'CombineSel',
    `
Function CombineSel(op As Long, b() As Object, mainMark As Long, toolMark As Long) As Object
    ' Combine as SolidWorks' own example does it: the bodies selected, the
    ' first with mainMark and the rest with toolMark, then no bodies handed
    ' over. Handed over as arrays, SolidWorks 2025 combined nothing.
    ' Each try logs what it had selected.
    Dim i As Long
    Dim sd As Object
    Part.ClearSelection2 True
    For i = 0 To UBound(b)
        Set sd = Part.SelectionManager.CreateSelectData
        If i = 0 Then sd.Mark = mainMark Else sd.Mark = toolMark
        If Not b(i).Select2(True, sd) Then Dbg "   CombineSel: body " & i & " did not select"
    Next i
    Set CombineSel = Part.FeatureManager.InsertCombineFeature(op, Nothing, Nothing)
    If CombineSel Is Nothing Then Dbg "   CombineSel marks " & mainMark & "/" & toolMark & ": nothing; " & DbgSel() Else Dbg "   CombineSel marks " & mainMark & "/" & toolMark & ": made it"
End Function`,
  ],
  [
    'OnIt',
    `
Function OnIt(ByVal o As Object, ByVal x As Double, ByVal y As Double, ByVal z As Double) As Boolean
    ' Whether a point lies on a face or an edge, to a micrometre.
    Dim c As Variant
    OnIt = False
    If o Is Nothing Then Exit Function
    c = o.GetClosestPointOn(x, y, z)
    OnIt = (c(0) - x) ^ 2 + (c(1) - y) ^ 2 + (c(2) - z) ^ 2 < 0.000001 ^ 2
End Function`,
  ],
  [
    'SelEdge',
    `
Function SelEdge(ByVal x As Double, ByVal y As Double, ByVal z As Double, append As Boolean) As Boolean
    ' The edge through a point, selected for a fillet or a chamfer (mark 1).
    SelEdge = Not PickAt("EDGE", 1, x, y, z, append, 1) Is Nothing ' 1 = swSelEDGES
End Function`,
  ],
  [
    'SelFace',
    `
Function SelFace(ByVal x As Double, ByVal y As Double, ByVal z As Double, append As Boolean, mark As Long) As Boolean
    ' The face a point lies inside, selected with a mark.
    SelFace = Not PickAt("FACE", 2, x, y, z, append, mark) Is Nothing ' 2 = swSelFACES
End Function`,
  ],
  [
    'BodyAt',
    `
Function BodyAt(ByVal x As Double, ByVal y As Double, ByVal z As Double) As Object
    ' The solid body whose face a point lies inside; Nothing where none.
    Dim fc As Object
    Set BodyAt = Nothing
    Part.ClearSelection2 True
    Set fc = PickAt("FACE", 2, x, y, z, False, 0) ' 2 = swSelFACES
    Part.ClearSelection2 True
    If Not fc Is Nothing Then Set BodyAt = fc.GetBody
End Function`,
  ],
  [
    'SelOnlyBody',
    `
Function SelOnlyBody(mark As Long) As Boolean
    ' The part's one solid body, selected; False where it has several.
    Dim bodies As Variant
    Dim sd As Object
    SelOnlyBody = False
    bodies = Part.GetBodies2(0, True) ' 0 = swSolidBody
    If IsEmpty(bodies) Then Exit Function
    If UBound(bodies) <> 0 Then Exit Function
    Set sd = Part.SelectionManager.CreateSelectData
    sd.Mark = mark
    SelOnlyBody = bodies(0).Select2(True, sd)
End Function`,
  ],
  [
    'VolumeOf',
    `
Function VolumeOf(doc As Object) As Double
    ' -1 where there is nothing to measure — no solid body, the first
    ' feature having failed — so the notes are still shown.
    Dim mp As Object
    VolumeOf = -1
    On Error Resume Next
    Set mp = doc.Extension.CreateMassProperty
    If mp Is Nothing Then Exit Function
    VolumeOf = mp.Volume
End Function`,
  ],
  [
    'Beside',
    `
Function Beside(name As String) As String
    ' A file in the folder the macro runs from.
    Dim p As String
    Dim i As Integer
    p = swApp.GetCurrentMacroPathName
    i = Len(p)
    Do While i > 0
        If Mid(p, i, 1) = "\\" Then Exit Do
        i = i - 1
    Loop
    Beside = Left(p, i) & name
End Function`,
  ],
]
