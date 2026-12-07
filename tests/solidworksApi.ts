// SPDX-License-Identifier: AGPL-3.0-only
// Every member of the SolidWorks API (and of VBA's Err) that the macros
// ScanRuler writes call, as the SolidWorks API Help 2024 gives it
// (help.solidworks.com, api/sldworksapi and api/swconst), for swbLint to
// hold the macros against. A member not listed here is a lint error: before
// a macro calls something new, look it up in the help and add it.
//
// An argument is b (Boolean), i (integer), d (Double), s (String) or o
// (an object, array or Variant: anything goes).

export interface ApiMember {
  /** The interface the help lists it on, for whoever checks it again. */
  on: string
  /** The arguments' kinds, one letter each; several for an overload. */
  args: string | string[]
  /** Arguments from this one on may be left out. */
  min?: number
  /** The values an integer argument may take, by its index. */
  values?: Record<number, readonly number[]>
  /** The bits a flags argument may set, by its index. */
  flags?: Record<number, number>
}

// swEndConditions_e.
const END_CONDITIONS = [0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11] as const
// swRefPlaneReferenceConstraints_e: Parallel 1 … OptionReferenceFlip 0x2000.
const REF_PLANE_CONSTRAINTS = 0x3fff
// swFeatureFilletOptions_e: Propagate 1 … Asymmetric 0x4000.
const FILLET_OPTIONS = 0x7fff

export const SOLIDWORKS_API: Record<string, ApiMember> = {
  // ISldWorks, and the macro's Application
  SldWorks: { on: 'Application', args: '' },
  ActiveDoc: { on: 'ISldWorks', args: '' },
  NewDocument: { on: 'ISldWorks', args: 'sidd' },
  LoadFile4: { on: 'ISldWorks', args: 'ssoi' },
  CloseDoc: { on: 'ISldWorks', args: 's' },
  ActivateDoc3: { on: 'ISldWorks', args: 'sbii' },
  GetImportFileData: { on: 'ISldWorks', args: 's' },
  GetMathUtility: { on: 'ISldWorks', args: '' },
  GetCurrentMacroPathName: { on: 'ISldWorks', args: '' },
  RevisionNumber: { on: 'ISldWorks', args: '' },
  GetCurrentLanguage: { on: 'ISldWorks', args: '' },
  // The help gives these preferences no numbers; 8 is swDefaultTemplatePart
  // and 10 swInputDimValOnCreate in the swconst type library.
  GetUserPreferenceStringValue: { on: 'ISldWorks', args: 'i', values: { 0: [8] } },
  GetUserPreferenceToggle: { on: 'ISldWorks', args: 'i', values: { 0: [10] } },
  SetUserPreferenceToggle: { on: 'ISldWorks', args: 'ib', values: { 0: [10] } },

  // IModelDoc2 and IPartDoc
  GetType: { on: 'IModelDoc2', args: '' },
  SaveAs3: { on: 'IModelDocExtension', args: 'siiooii' },
  InsertPart3: { on: 'IPartDoc', args: 'sis' },
  SketchManager: { on: 'IModelDoc2', args: '' },
  FeatureManager: { on: 'IModelDoc2', args: '' },
  Extension: { on: 'IModelDoc2', args: '' },
  SelectionManager: { on: 'IModelDoc2', args: '' },
  ClearSelection2: { on: 'IModelDoc2', args: 'b' },
  AddDimension2: { on: 'IModelDoc2', args: 'ddd' },
  BlankSketch: { on: 'IModelDoc2', args: '' },
  BlankRefGeom: { on: 'IModelDoc2', args: '' },
  EditRebuild3: { on: 'IModelDoc2', args: '' },
  EditDelete: { on: 'IModelDoc2', args: '' },
  FeatureByPositionReverse: { on: 'IModelDoc2', args: 'i' },
  FirstFeature: { on: 'IModelDoc2', args: '' },
  InsertAxis2: { on: 'IModelDoc2', args: 'b' },
  SketchAddConstraints: { on: 'IModelDoc2', args: 's' },
  ViewZoomtofit2: { on: 'IModelDoc2', args: '' },
  // Thickness, Outward; the faces to open selected with mark 1.
  InsertFeatureShell: { on: 'IModelDoc2', args: 'db' },
  GetBodies2: { on: 'IPartDoc', args: 'ib', values: { 0: [-1, 0, 1, 2, 3, 4, 5, 6, 7] } },

  // IModelDocExtension
  SelectByID2: { on: 'IModelDocExtension', args: 'ssdddbioi' },
  SelectByRay: { on: 'IModelDocExtension', args: 'dddddddibii' },
  CreateMassProperty: { on: 'IModelDocExtension', args: '' },

  // IFeatureManager
  FeatureExtrusion3: {
    on: 'IFeatureManager',
    args: 'bbbiiddbbbbddbbbbbbbidb',
    values: { 3: END_CONDITIONS, 4: END_CONDITIONS },
  },
  FeatureCut4: {
    on: 'IFeatureManager',
    args: 'bbbiiddbbbbddbbbbbbbbbbidbb',
    values: { 3: END_CONDITIONS, 4: END_CONDITIONS },
  },
  FeatureRevolve2: {
    on: 'IFeatureManager',
    args: 'bbbbbbiiddbbddiddbbb',
    values: { 6: END_CONDITIONS, 7: END_CONDITIONS },
  },
  FeatureFillet3: {
    on: 'IFeatureManager',
    args: 'idddiiiooooooo',
    flags: { 0: FILLET_OPTIONS },
    // swFeatureFilletType_e and swFilletOverFlowType_e.
    values: { 4: [0, 1, 2, 3], 5: [0, 1, 2] },
  },
  // swChamferType_e.
  InsertFeatureChamfer: { on: 'IFeatureManager', args: 'iidddddd', values: { 1: [1, 2, 3, 16] } },
  InsertMirrorFeature2: { on: 'IFeatureManager', args: 'bbbbi' },
  // Not read from the help page itself (it renders by script, out of reach
  // here) but from its summaries and SolidWorks' examples: InsertFeatureShell,
  // InsertMultiFaceDraft, InsertCombineFeature and IFace2's GetBody and
  // GetClosestPointOn. Check them against the help before trusting them more.
  // Angle, FlipDir, EdgeDraft, PropType (swDraftFacePropagationType_e:
  // none 0, along tangent 1, all faces 2, inner 3, outer 4), IsStepDraft,
  // IsBodyDraft; the neutral plane mark 1, the faces mark 2.
  InsertMultiFaceDraft: { on: 'IFeatureManager', args: 'dbbibb', values: { 3: [0, 1, 2, 3, 4] } },
  // OperationType (swBodyOperationType_e: SWBODYINTERSECT 15901, SWBODYCUT
  // 15902, SWBODYADD 15903), MainBody, ToolBodies.
  InsertCombineFeature: { on: 'IFeatureManager', args: 'ioo', values: { 0: [15901, 15902, 15903] } },
  // A sweep: the profile selected with mark 1, the path with mark 4.
  CreateDefinition: { on: 'IFeatureManager', args: 'i' },
  CreateFeature: { on: 'IFeatureManager', args: 'o' },
  // A linear pattern of a body: the body selected with mark 1.
  InsertMoveCopyBody2: { on: 'IFeatureManager', args: 'ddddddddddbi' },
  Merge: { on: 'ISweepFeatureData', args: '' },
  // An extruded surface, the sketch selected: Sd, Dir, StartCond, OffsetVal,
  // T1, T2, D1, D2, Dchk1, Dchk2, Ddir1, Ddir2, Dang1, Dang2,
  // OffsetReverse1, OffsetReverse2, TranslateSurface1, TranslateSurface2,
  // CapEnd1, CapEnd2, DeleteOriginalFace, KnitResult.
  FeatureExtruRefSurface3: {
    on: 'IFeatureManager',
    args: 'bbidiiddbbbbddbbbbbbbb',
    values: { 4: END_CONDITIONS, 5: END_CONDITIONS },
  },
  InsertRefPlane: {
    on: 'IFeatureManager',
    args: 'ididid',
    flags: { 0: REF_PLANE_CONSTRAINTS, 2: REF_PLANE_CONSTRAINTS, 4: REF_PLANE_CONSTRAINTS },
  },

  // ISketchManager and ISketch
  ActiveSketch: { on: 'ISketchManager', args: '' },
  AddToDB: { on: 'ISketchManager', args: '' },
  InsertSketch: { on: 'ISketchManager', args: 'b' },
  Insert3DSketch: { on: 'ISketchManager', args: 'b' },
  CreateLine: { on: 'ISketchManager', args: 'dddddd' },
  CreateCenterLine: { on: 'ISketchManager', args: 'dddddd' },
  Create3PointArc: { on: 'ISketchManager', args: 'ddddddddd' },
  CreateCircleByRadius: { on: 'ISketchManager', args: 'dddd' },
  // ISketchManager's makes a sketch point, IMathUtility's a math point.
  CreatePoint: { on: 'ISketchManager, IMathUtility', args: ['ddd', 'o'] },
  Is3D: { on: 'ISketch', args: '' },
  ModelToSketchTransform: { on: 'ISketch', args: '' },
  GetSketchPoints2: { on: 'ISketch', args: '' },
  GetSketchSegments: { on: 'ISketch', args: '' },

  // Sketch entities
  ConstructionGeometry: { on: 'ISketchSegment', args: '' },
  GetStartPoint2: { on: 'ISketchLine', args: '' },
  GetEndPoint2: { on: 'ISketchLine', args: '' },
  GetCenterPoint2: { on: 'ISketchArc', args: '' },
  Select4: { on: 'ISketchSegment, ISketchPoint', args: 'bo' },
  X: { on: 'ISketchPoint', args: '' },
  Y: { on: 'ISketchPoint', args: '' },
  Z: { on: 'ISketchPoint', args: '' },

  // IFeature
  Name: { on: 'IFeature', args: '' },
  GetTypeName2: { on: 'IFeature', args: '' },
  GetTitle: { on: 'IModelDoc2', args: '' },
  GetFeatureCount: { on: 'IFeatureManager', args: 'b' },
  GetSpecificFeature2: { on: 'IFeature', args: '' },
  GetNextFeature: { on: 'IFeature', args: '' },
  Select2: { on: 'IFeature', args: 'bi' },

  // Selection
  CreateSelectData: { on: 'ISelectionMgr', args: '' },
  GetSelectedObjectCount2: { on: 'ISelectionMgr', args: 'i' },
  GetSelectedObject6: { on: 'ISelectionMgr', args: 'ii' },
  GetSelectedObjectType3: { on: 'ISelectionMgr', args: 'ii' },
  GetSelectedObjectMark: { on: 'ISelectionMgr', args: 'i' },
  GetPathName: { on: 'IModelDoc2', args: '' },
  Mark: { on: 'ISelectData', args: '' },

  // Dimensions
  GetAnnotation: { on: 'IDisplayDimension', args: '' },
  GetDimension2: { on: 'IDisplayDimension', args: 'i' },
  Select3: { on: 'IAnnotation', args: 'bo' },
  SystemValue: { on: 'IDimension', args: '' },

  // Geometry and maths
  GetClosestPointOn: { on: 'IEdge, IFace2', args: 'ddd' },
  GetBody: { on: 'IFace2', args: '' },
  GetFaces: { on: 'IBody2', args: '' },
  GetEdges: { on: 'IBody2', args: '' },
  GetTwoAdjacentFaces2: { on: 'IEdge', args: '' },
  GetSurface: { on: 'IFace2', args: '' },
  Normal: { on: 'IFace2', args: '' },
  EvaluateAtPoint: { on: 'ISurface', args: 'ddd' },
  CreateVector: { on: 'IMathUtility', args: 'o' },
  MultiplyTransform: { on: 'IMathPoint', args: 'o' },
  ArrayData: { on: 'IMathPoint', args: '' },
  Volume: { on: 'IMassProperty', args: '' },

  // VBA's own error object
  Description: { on: 'Err', args: '' },
  Raise: { on: 'Err', args: 'isooo', min: 1 },
  Number: { on: 'Err', args: '' },
  Source: { on: 'Err', args: '' },

  // Windows' Scripting runtime, for the debug log a development export writes
  OpenTextFile: { on: 'Scripting.FileSystemObject', args: 'sib', min: 1 },
  WriteLine: { on: 'Scripting.TextStream', args: 's', min: 0 },
  Close: { on: 'Scripting.TextStream', args: '' },
}

/** The relations SketchAddConstraints takes, as the help lists them. */
export const SKETCH_CONSTRAINTS: ReadonlySet<string> = new Set(
  (
    'sgALONGX3D sgALONGXPOINTS3D sgALONGY3D sgALONGYPOINTS3D sgALONGZ sgALONGZ3D sgALONGZPOINTS ' +
    'sgALONGZPOINTS3D sgANGLE sgARCANG180 sgARCANG270 sgARCANG90 sgARCANGBOTTOM sgARCANGLEFT ' +
    'sgARCANGRIGHT sgARCANGTOP sgATINTERSECT sgATMIDDLE sgATPIERCE sgCOINCIDENT sgCOLINEAR ' +
    'sgCONCENTRIC sgCORADIAL sgDIAMETER sgDISTANCE sgFIXED sgHORIZONTAL sgHORIZONTAL2D ' +
    'sgHORIZONTALPOINTS2D sgHORIZPOINTS sgMERGEPOINTS sgOFFSETEDGE sgPARALLEL sgPERPENDICULAR ' +
    'sgSAMELENGTH sgSNAPANGLE sgSNAPGRID sgSNAPLENGTH sgSYMMETRIC sgTANGENT sgUSEEDGE sgVERTICAL ' +
    'sgVERTICAL2D sgVERTICALPOINTS2D sgVERTPOINTS'
  ).split(' '),
)
