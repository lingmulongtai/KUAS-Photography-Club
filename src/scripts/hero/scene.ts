import * as THREE from 'three';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { capDprForPixels, type Demo } from '../gl/stage';
export { MAX_RENDER_PIXELS, capDprForPixels } from '../gl/stage';
import { computeSnowLatitudeParams, createEnv, EMPTY_CITY_HEIGHT, EMPTY_SIGN_TEX } from './env';
import { createWetnessState, stepWetnessAndRainbow } from './wet-road-glsl';
import {
  computeValleyMistColor,
  computeValleyMistParams,
  type ValleyMistInput,
  type ValleyMistParams,
} from './valley-mist-glsl';
import { KYOTO, directionFrom, jstMinutes, jstParts, localSiderealAngle, moonPosition, sunPosition } from './astro';
import { createLook, kelvin, lookAt, phaseName, windowsLit } from './palette';
import { fromLocal, toLocal, type Box } from './geo';
import {EXPO} from '../../data/kansai-outings';
import { loadBinary, loadGrid, loadJSON, loadTexture, releaseKeptImageBitmap, type TerrainMeta } from './data';
import { initKtx2Textures, sampleCompressedTextureBatch, sampleCompressedTexturePixels } from './ktx2-textures';
import { createHeroLoading, type HeroLoadingCallbacks } from './loading';
import { createFrameQueue } from './frame-queue';
import { createGpuFrameTimer } from './gpu-timer';
import { Grid, loadOpeningHeightfield, type Heightfield } from './heightfield';
import { normalTexture } from './terrain';
import { hasReleasedStaticBuffers, markStaticBufferReleased, releaseAttributeOnUpload, releaseObjectGeometriesOnUpload } from './geometry-memory.ts';
import {prepareRegionBuffers,warmRegionUploadProbe} from './region-upload';
import {clearUploadedTextures,uploadObjectTextures,uploadPhoto} from './upload-photo';
import {createGroundRelief} from './ground-relief';
import { initialNormals, initialTerrainSetup } from './initial-normals';
import { createStartupGeometryWorker } from './startup-geometry';
import { normalMapBytes } from './normal-map';
import { applySouthernNightLights } from './southern-night-lights';
import { buildCelestial, buildSkyDome, moonTint, RADIUS as SKY_RADIUS, starlightNightFactor } from './sky';
import { parseStarCatalog } from './stars-data';
import { createPost } from './post';
import { parseTaaMode, resolveTaaConfig, type TaaMode } from './taa.ts';
import { createSunRays } from './sun-rays';
import { createStarburst } from './starburst';
import { createVolumetricAtmosphere } from './volumetric-atmosphere';
import {
  createTrafficAudioProbe,
  createVoxelWorldRuntime,
  resetTrafficAudioProbe,
  type LiveTrainFleet,
  type TrafficAudioProbe,
  type VoxelWorldRuntime,
} from './voxel/voxel-world';
import type {
  GradeCrossingTable,
  RiderTrainHint,
  evaluateNearestActiveCrossing as EvaluateNearestActiveCrossingFn,
} from './rail-crossings';
import type {
  AudioEnvContext,
  AudioEnvSources,
  BuiltOcclusionSource,
  updateAudioEnvContext as UpdateAudioEnvContextFn,
} from './hero-audio-context';
import { decodeForestTintBinary, type ForestTintLayer } from './voxel/forest-tint-data';
import { loadBuildings } from './buildings-data';
import { buildingCutout } from './building-cutout';
import { prepareCityMaterials } from './city-materials';
import type { CityLodOptions } from './buildings';
import { distantBasin } from './distant-basin';
import { SHADOW_LAYER, createSunShadow } from './shadow';
import { createSlicedShaderWarmup, installDevLazyLinkGuard, type WarmupPriority } from './shader-compile';
import {isLiveScene,nextAnimationFrame,prepareSteps,recordRenderCpu,setLiveScene,yieldFrameWork} from './task-yield';
import { buildLampsSteps, filterRoadLinesOutsideBox, lampsFromBuffers, type buildLamps } from './lights';
import { buildRoadField } from './roads';
import { BUILDINGS_BOX, CAMPUS_CENTER } from './geo';
import { buildBeacons } from './landmarks';
import { biwaSurface, buildWaterAsync, meshFromWaterBuffers, osakaWaterSurface, waterSteps, type BiwaSurface } from './water';
import { createWaterReflection } from './water-reflection';
import { inYogoLake } from './yogo-shoreline';
import { inAirportClearing, AIRPORT_RUNWAYS, AIRPORTS_CATALOG, isKansaiAirport, metricScaleAtLat, resolveAirportLedgerElevation, resolveAirportMeta } from './airports-data';
import { clampBudgetForMobile, clampEffectsForMobile, clampNationwideBudgetForMobile, createAdaptiveQuality, effectiveCarsHz, effectiveHorizonFar, nationwideBudgetForTier, shouldReloadAfterContextLoss, writeSustainedTier0, type QualityPreset, type QualityTier } from './adaptive-quality';
import { createRenderOrigin, JAPAN_BOUNDS, renderToWorldX, renderToWorldZ, updateRenderOrigin, worldToRenderX, worldToRenderZ, type RenderOriginState } from './render-origin';
import { createWaterWakeTracker } from './water-wake.ts';
import { EXPLORE_CEILING } from './free-explore';
import {
  FILM_LOOK_INDEX,
  apertureToStarburstScale,
  clampEvComp,
  evCompToExposureScale,
  focalLengthToVerticalFovDeg,
  type ApertureStop,
  type FilmLookId,
} from './film-look';
import { createStaticGroupCuller, freezeStaticObject, updateDynamicSceneMatrices } from './static-scene';
import { createLabels, type HeroTrip, type MapPinDef } from './labels';
import { resolvePinFovVantage } from '../../data/livecams';
import { createPhotoFovCone, type PhotoFovConeInput } from './photo-fov-cone';
import {
  computeTrainFollowCameraPose,
  getTrainServiceSnapshot,
  pickTrainAtScreenPoint,
  type PickedTrainInfo,
} from './train-spotting';
import { buildMeteors } from './meteors';
import { campusTreeSpots } from './campus';
import { buildClouds } from './clouds';
import { createCloudBlur } from './cloud-blur';
import { createCloudMotionBudget } from './cloud-flight';
import { createCloudHistory } from './cloud-history';
import {
  CLOUD_STYLES,
  atmosphereForWeather,
  createCloudClock,
  createCloudMotion,
  createCloudShadowMotion,
  createSunRayMotion,
  estimateCloudDensityAt,
  lerpWeatherAtmosphere,
  liveCloudWeather,
  manualCloudWeather,
  type WeatherAtmosphere,
  type WeatherChoice,
} from './cloud-weather';
import {
  createAtmosphereSim,
  type AtmosphereOverride,
  type AtmosphereSnapshot,
} from './atmosphere-sim';
import type { buildPrecipitation, StormFlashState, stepStormFlash as StepStormFlashFn } from './precipitation';
import type { LiveKyotoWeather, WeatherCategory } from '../../lib/jma-weather';
import { createLookRotation, createViewZoom, mountLookControls, wheelZoomRatio } from './look-controls';
import {createKamoChannel,kamoMask} from './kamo-channel';
import type { TransportSpan } from './transport-spans';
import { createBuildingMaskAsync, createExactBuildingFootprintFromCsr, type createBuildingMask } from './vegetation-mask';
import type { Woodland } from './woodland';
import { buildWoodlandTextureAsync, buildWoodlandTextureFromDensity, decodeWoodlandDensity } from './woodland-texture';
import { decodeForestBiome, sampleForestBiome, type ForestBiome } from './forest-biome';
import { infrastructureMask } from './forest-infrastructure';
import { buildDaimonji, fireClearing } from './daimonji';
import { landmarkOrbit } from './landmark-orbit';
import { createIdleCamera } from './idle-camera';
import { createSharedPhotoSlot } from './shared-photo';
import { EXTRA_LANDMARKS, NATIONWIDE_LANDMARKS, PANORAMA_VIEWS, VIEWS, KANSAI_BOUNDS, isNationwideView, flightLift, openingPanorama, viewBelowClouds, type ViewDef, type HeroView, type HeroDestination } from './views';
import type { ViewShareState } from './view-share';
import { isViewInCore, NEAR_FOREST_BOX, openingPriorities, openingStartupPlan, planViewStreaming, type DemSlot, type StreamSurveyKey } from './opening-priority';
export type { HeroView, HeroDestination } from './views';
import { buildCityHeightmap, buildOcclusion, CITY_HEIGHT_MAX_M, cityHeightmapTexture, occlusionFile, occlusionTexture } from './building-occlusion';
import { createFacadeSignageTexture } from './facade-signage';
import { buildIslands } from './islands';
import { islandMask } from './island-mask';
import { LINE, loadLines } from './lines-data';
import {todaijiClearing} from './todaiji-grounds';
import { withoutTunnels } from './tunnels';
import {createRegionalLoader,regionAt,regionInView,type CityRegion} from './regional-loader';
import {replacesHeianFootprint} from './heian-shrine';
import {replacesNijoFootprint,replacesNijoBox} from './nijo-castle';
import {replacesKyotoStation,STATION_CENTER} from './kyoto-station';
import stationMatches from '../../data/kyoto-station-replacements.json';
import {kawaramachiFacades} from './kawaramachi-facades';
import {gionStreetscape} from './gion-streetscape';
import {isKameokaBuilding,KAMEOKA_CENTER} from './kameoka-campus-bounds';
import type {OverviewBuilding} from './south-overview';
import type {RailwayRoute} from './railway-path';
import type { RideSeat, RideSession, RideSnapshot } from './ride-mode';
import {containsPhoto,createNearbyPhotos,type PhotoSheet} from './nearby-photos';
import {
  applyAltitudePreset,
  applyOrbitDelta,
  dragOrbitPivot,
  moveExplorer,
  screenRayDirection,
  startGrabPan,
  startOrbitPivot,
  stepExplorerInertia,
  stepGrabPan,
  stepOrbitInertia,
  zoomExplorerTowardRay,
  type AltitudePreset,
  type GrabPanState,
  type OrbitPivotState,
} from './free-explore';
import { BIRD_SPEED_DEFAULT, clampBirdSpeed } from './flight-prefs';
import {
  classifyFlightTouchZone,
  computeFlightOrbitSensitivity,
  computeFlightSteerVector,
  computePinchZoomRatio,
  createFlightOrbitInertia,
  isFlightDoubleTap,
  recordFlightOrbitSample,
  releaseFlightOrbitInertia,
  resetFlightOrbitInertia,
  resolveFlightLookZoneRatio,
  stepFlightOrbitInertia,
  type FlightOrbitInertiaStep,
  type FlightTouchTap,
} from './flight-touch';
import type {
  BirdCameraMode,
  BirdChaseCameraState,
  BirdFlightState,
  EagleFlightPhase,
} from './bird-flight';
import type { ColliderPrimitive } from './building-collider';
import kyotoCatalogExclusions from '../../data/kyoto-catalog-exclusions.json';
import type { BirdRig } from './bird-model';
import type {
  AirlinerCameraMode,
  AirlinerChaseCameraState,
  AirlinerFlightPlan,
  AirlinerFlightState,
  AirlinerPhase,
  ApproachGuidance,
  FlapsSetting,
  TouchdownReport,
} from './airliner-flight';
import type { AirlinerReplayHudState, AirlinerReplayRecorder } from './airliner-replay';
import type { AirlinerGroundShadowRig, CockpitPanelId, PlayerAirlinerRig } from './airliner-model';
import type { CatChaseCamera, CatRig, CatWalkState } from './cat-walker';
import type { DriveCameraMode, DriveCarRig, DriveCarState, DriveChaseCamera, DriveVehicleStyle } from './drive-mode';
import type { SavedTravelState } from './travel-save';
import type { createHeroAudio } from './hero-audio';
import type { SoundMode } from './sound-prefs';
import {
  capMagnitude,
  createSpaceMouseInput,
  zeroCap,
  type SpaceMouseCap,
  type SpaceMousePollResult,
  type SpaceMouseStatus,
} from './spacemouse-input';
import {
  DEFAULT_SPACEMOUSE_SETTINGS,
  WORLD_BOUNDS,
  affineDeltaToCap,
  airlinerRecenterThreshold,
  cameraUpVector,
  decomposeCameraAffine,
  findGroundPivot,
  raycastTerrain,
  recenterThreshold,
  stepSpaceMouseCamera,
  viewForward,
  type SpaceMouseSettings,
} from './spacemouse-camera';
import type { ForestFlightHint } from './voxel/voxel-trees';
import { createNavlibClient, type NavlibState } from './spacemouse-navlib';
import {
  createGamepadInput,
  type GamepadSettings,
  type GamepadStatus,
} from './gamepad-input';
import { computeUnifiedSpeedLines, type UnifiedSpeedLineInput } from './speed-lines';
import {
  createStratosphericArc,
  createStratosphericSample,
  sampleStratosphericArc,
  shouldUseStratosphericArc,
  type StratosphericArc,
  type StratosphericSample,
  type StratosphericStatus,
} from './stratospheric-travel';
import {alpineSnowlineM,audioSeasonProfile,climateOf,seasonWeights,type Season} from './seasons';
import { planNationwideFlyTo, sampleSafeElevation, type GroundElevationSample } from './navigation-plan';
import { bytesToMB, estimateObjectGpuBytes, readJsHeapUsedMB, type HeroTelemetryHook, type SubsystemMemorySnapshot } from './gpu-budget';
import {buildSnow} from './season-effects';
import {buildSeasonalDrift, computeSeasonalDriftState, type SeasonalDriftInput} from './seasonal-drift';
import {philosopherCherries} from './philosopher-cherries';
import {kamoCherries} from './cherry-groves';
import {replacesInari,inariClearing} from './fushimi-inari';
import {createTrafficView} from './traffic-view';
import {katsuraStation} from './katsura-station';
import {replacesByodoin,BYODOIN_CENTER} from './byodoin';
import {inRing,type Ring} from '../kansai/coordinates';
import {json as kansaiJson} from '../kansai/sources';
import type { SacredLodController } from '../kansai/sacred-models';
import {sacredForBox,sacredMatcher,type SacredSite} from '../kansai/sacred-sites';

export interface HeroStatus {
  minutes: number;
  altitude: number;
  azimuth: number;
  phase: string;
  kelvin: number | null;
  moonAge: number;
}

export interface HeroTelemetry {
  lat: number;
  lon: number;
  altitudeM: number;
  aglM: number;
  headingDeg: number;
  pitchDeg: number;
  sunAltDeg: number;
  kelvin: number | null;
}

export type FlightVehicle = 'eagle' | 'airliner' | 'cat' | 'car';

export interface FlightHudSnapshot {
  flying: boolean;
  vehicle: FlightVehicle;
  eaglePhase: EagleFlightPhase;
  eagleThermalLift: number;
  airlinerPhase: AirlinerPhase;
  speedMps: number;
  speedKt: number;
  altitudeAglM: number;
  altitudeAslM: number;
  verticalSpeedMps: number;
  verticalSpeedFpm: number;
  throttle: number;
  flaps: FlapsSetting;
  gearDown: boolean;
  gearDeploy?: number;
  stallWarning: boolean;
  gearWarning: boolean;
  assistEnabled: boolean;
  cameraMode: AirlinerCameraMode | BirdCameraMode | DriveCameraMode;
  driveCruise?: boolean;
  driveAutopilot?: boolean;
  driveAtRedLight?: boolean;
  driveStyle?: DriveVehicleStyle;
  driveHeadlights?: boolean;
  driveKmh?: number;
  runwayRemainingM: number;
  touchdown: TouchdownReport | null;
  approach: {
    runwayLabel: string;
    distToThresholdM: number;
    glideSlopeDots: number;
    localizerDots: number;
    papiWhiteLeftToRight: [boolean, boolean, boolean, boolean];
    inApproachCone: boolean;
    overRunway: boolean;
  } | null;
  loadingItami: boolean;
  cruiseWarp?: boolean;
  approachRunwayId?: string;
  headingDeg?: number;
  pitchDeg?: number;
  bankDeg?: number;
  flightPathDeg?: number;
  camYawDeg?: number;
  camPitchDeg?: number;
  camRollDeg?: number;
  camFovDeg?: number;
  gLoad?: number;
  machNumber?: number;
  spoilers?: number;
  reverser?: number;
  touchdownZoneM?: number;
  flightLevel?: number | null;
  warpArmed?: boolean;
  warpActive?: boolean;
  lastTouchdownRunwayId?: string | null;
  flightPlan?: AirlinerFlightPlan | null;
  replay?: AirlinerReplayHudState | null;
  posX?: number;
  posZ?: number;
}

export interface HeroOptions extends HeroLoadingCallbacks {
  lang?: 'ja' | 'en';
  requestedOpening?: string | null;
  previousOpening?: string | null;
  initialShare?: ViewShareState | null;
  /** Date to render for this frame. */
  now: () => Date;
  /** Cumulative minutes explicitly travelled by a time preset, excluding the live clock. */
  cloudTravelMinutes?:()=>number;
  quality: number;
  qualityPreset?: QualityPreset;
  taaMode?: TaaMode;
  soundMode?: SoundMode;
  trips?: HeroTrip[];
  onStatus?: (s: HeroStatus) => void;
  onTelemetry?: (t: HeroTelemetry) => void;
  /** Called once after the final scene has been submitted, including on the fence fallback. */
  onFrameSubmitted?: () => void;
  /** A neighbouring area is loading; all navigation remains available. */
  onAreaLoading?:(loading:boolean)=>void;
  onExplore?:(exploring:boolean)=>void;
  onBirdFlight?:(flying:boolean)=>void;
  onFlightHud?:(snapshot: FlightHudSnapshot | null)=>void;
  onSpaceMouse?: (status: SpaceMouseStatus, settings: SpaceMouseSettings) => void;
  onGamepad?: (status: GamepadStatus, settings: GamepadSettings) => void;
  onStratosphericTravel?: (status: StratosphericStatus | null) => void;
  /** A map destination was selected. */
  onAction?: (destination: HeroDestination) => void;
  /** The camera started moving to (or arrived at) a view. */
  onMode?: (mode: HeroMode, arrived: boolean) => void;
  reducedMotion?: boolean;
  cameraPaused?: boolean;
  /** Length of the flight to the campus, seconds. */
  flightSeconds?: number;
  /** Screen areas (stage pixels) the place pins should keep out of, such as the headline. */
  avoid?: () => { x: number; y: number; w: number; h: number }[];
  /** Called immediately once scene building completes so the stage loop paints without delay. */
  onBuilt?: () => void;
  onContextLost?: () => void;
  onContextRestored?: () => void;
  onRailwaysReady?: (routeIds: string[]) => void;
  onRideState?: (state: RideSnapshot | null) => void;
  onPinHover?: (pin: MapPinDef | null) => void;
  onTrainFollowChange?: (serviceIndex: number | null) => void;
  onQualityChange?: (tier: QualityTier, preset: QualityPreset, degradedFromPreset?: boolean) => void;
}

export type HeroMode = 'city' | 'campus';

const RAD = Math.PI / 180;

/** Sharper local photos and the views that look over them; each loads when one of its views is first chosen or approached. */
const REGIONAL_PHOTOS: { key: 'arashiyama' | 'higashiyama'; views: HeroView[] }[] = [
  { key: 'arashiyama', views: ['arashiyama','togetsukyo','region-daikakuji','region-hirosawa','region-sagano','region-hozukyo'] },
  { key: 'higashiyama', views: ['shogunzuka','inariRidge','kiyomizu','yasaka','region-nanzenji','region-eikando','region-philosopher'] },
];

export function createHero(
  renderer: THREE.WebGLRenderer,
  el: HTMLElement,
  opts: HeroOptions,
): Demo & {
  burst(n: number): void;
  flyTo(to: 'campus' | HeroView): void;
  cutTo(to: 'campus' | HeroView, lookOpts?: { yaw?: number; pitch?: number }): Promise<boolean>;
  prefetchView(target: 'campus' | HeroView): void;
  cancelPendingCut(): void;
  setCinemaActive(active: boolean): void;
  setSeason(season: Season): void;
  setQualityPreset(preset: QualityPreset): void;
  setSoundMode(mode: SoundMode, preview?: boolean): void;
  setFilmLook(look: FilmLookId): void;
  setCameraFocalLength(mm: number | null): void;
  setCameraAperture(fStop: ApertureStop | null): void;
  setCameraEvComp(ev: number): void;
  capturePhoto(): Promise<Blob | null>;
  setLiveWeather(weather: LiveKyotoWeather | null): void;
  setWeatherPreset(choice: WeatherChoice, liveData?: LiveKyotoWeather | null, immediate?: boolean): void;
  getAtmosphereTelemetry(): AtmosphereSnapshot;
  setAtmosphereOverride(override: AtmosphereOverride | null): void;
  setLanguage(lang: 'ja' | 'en'): void;
  setExploring(enabled: boolean): void;
  setBirdFlight(enabled: boolean, handoverToExplore?: boolean): void;
  setBirdSpeed(mult: number): void;
  setBirdBoost(held: boolean): void;
  setFlightBrake(held: boolean): void;
  triggerFlightTakeoff(): void;
  triggerEagleRoll(dir?: -1 | 1): void;
  setFlightVehicle(vehicle: FlightVehicle): Promise<void>;
  startItamiApproach(runwayId?: string): Promise<void>;
  startAirportApproach(runwayId?: string): Promise<void>;
  setAirlinerThrottle(value: number): void;
  cycleAirlinerFlaps(): void;
  toggleAirlinerGear(): void;
  setAirlinerAssist(enabled: boolean): void;
  setAirlinerCruiseWarp(enabled: boolean): void;
  toggleAirlinerCamera(): void;
  toggleFlightCamera(): void;
  toggleDriveCruise(): void;
  toggleDriveAutopilot(): Promise<boolean>;
  setDriveVehicleStyle(style: DriveVehicleStyle): void;
  ringDriveBell(): void;
  toggleDriveHeadlights(): void;
  resumeSavedTrip(saved: SavedTravelState): Promise<void>;
  setAirlinerCameraMode(mode: AirlinerCameraMode): void;
  resetAirlinerCameraOrbit(): void;
  startAirlinerReplay(opts?: { cameraMode?: AirlinerCameraMode; startBeforeTouchdownSec?: number }): boolean;
  stopAirlinerReplay(): void;
  setAirlinerReplayPaused(paused: boolean): void;
  setAirlinerReplaySpeed(mult: number): void;
  seekAirlinerReplay(offsetSec: number): void;
  retryAirlinerSecondsAgo(secondsBack?: number): boolean;
  flyToWorldPoint(wx: number, wz: number, opts?: { altM?: number; label?: string; preserveFlight?: boolean; instant?: boolean; forVantage?: boolean }): Promise<boolean>;
  cancelStratosphericTravel(): void;
  setFlightPlan(destAirportCode: string | null, destRunwayId?: string): void;
  startScenicFlightPlan(planId: string): Promise<void>;
  getWorldPosition(): { x: number; y: number; z: number };
  readonly flying: boolean;
  readonly vehicle: FlightVehicle;
  setTouchMove(forward: number, side: number, up: number, fast: boolean): void;
  setAnglePreset(preset: 'top' | 'oblique' | 'auto'): void;
  setAltitudePreset(preset: AltitudePreset): void;
  readonly autoOrbit: boolean;
  getTelemetry(): HeroTelemetry;
  invalidateLabels(): void;
  getShareState(): ViewShareState;
  readonly exploring: boolean;
  readonly mode: HeroMode;
  readonly view: HeroView;
  readonly worldJumpLabel: { ja: string; en: string } | null;
  readonly orbiting: boolean;
  startRide(routeId?: string): Promise<boolean>;
  stopRide(flyBack?: boolean): void;
  setRideRoute(routeId: string): boolean;
  setRideSeat(seat: RideSeat): void;
  setRideProgress(progress: number): void;
  setRidePaused(paused: boolean): void;
  setRideSpeed(mult: number): void;
  readonly riding: boolean;
  showPhotoFovCone(spec: PhotoFovConeInput | null, coneOpts?: { lock?: boolean; pulse?: boolean }): void;
  setScoutingLayer(layer: 'fov' | 'pins' | 'rail' | 'street', visible: boolean): void;
  /** Freeze/unfreeze dynamic world simulation (cars, pedestrians, trains, rain/snow, petals, clouds) while keeping camera & viewfinder live. */
  setWorldFrozen(frozen: boolean): void;
  readonly worldFrozen: boolean;
  cancelVantageFlight(): void;
  flyToVantage(spec: {
    lat: number;
    lon: number;
    aglM: number;
    bearingDeg: number;
    pitchDeg: number;
    focalMm?: number;
    labelJa?: string;
    labelEn?: string;
  }): Promise<boolean>;
  pickTrainAt(clientX: number, clientY: number, hitRadiusPx?: number): PickedTrainInfo | null;
  getTrainSnapshot(serviceIndex: number): PickedTrainInfo | null;
  followTrain(serviceIndex: number | null): boolean;
  readonly followingTrainIndex: number | null;
  spaceMouse: {
    connect(): Promise<boolean>;
    connectDriver(timeoutMs?: number): Promise<boolean>;
    disconnect(): Promise<void>;
    getSettings(): SpaceMouseSettings;
    setSettings(patch: Partial<SpaceMouseSettings>): void;
    getStatus(): SpaceMouseStatus;
  };
  gamepad: {
    getSettings(): GamepadSettings;
    setSettings(patch: Partial<GamepadSettings>): void;
    getStatus(): GamepadStatus;
  };
} {
  // Reading shader diagnostic logs synchronously can drain the GPU queue on the first district draw.
  if(import.meta.env.PROD)renderer.debug.checkShaderErrors=false;
  initKtx2Textures(renderer, KTX2Loader);
  const env = createEnv();
  const scene = new THREE.Scene();
  // Skip per-frame recursive matrixWorld traversal across thousands of static meshes;
  // dynamic top-level nodes are updated explicitly via updateDynamicSceneMatrices(scene).
  scene.matrixWorldAutoUpdate = false;
  const staticCuller = createStaticGroupCuller();
  // Floating render origin (bit-for-bit identity inside Kansai; 16,384 m power-of-two snap + true-metre sx/sy nationwide).
  const renderOrigin: RenderOriginState = createRenderOrigin();
  const kansaiRoot = new THREE.Group();
  kansaiRoot.name = 'kansai-root';
  kansaiRoot.matrixAutoUpdate = false;
  kansaiRoot.matrixWorldAutoUpdate = false;
  scene.add(kansaiRoot);
  const kansaiScene = kansaiRoot as unknown as THREE.Scene;
  const nationwideMetricGroup = new THREE.Group();
  nationwideMetricGroup.name = 'nationwide-metric-root';
  scene.add(nationwideMetricGroup);
  const trueMetricGroup = new THREE.Group();
  trueMetricGroup.name = 'nationwide-true-metric-root';
  scene.add(trueMetricGroup);
  const camWorldPos = new THREE.Vector3();
  const camWorldTarget = new THREE.Vector3();
  let lastKansaiOx = 0;
  let lastKansaiOz = 0;
  let lastKansaiSx = 1;
  let lastKansaiSy = 1;
  let lastKansaiVis = true;
  // Light counts are part of Three's program cache key, including custom terrain shaders.
  const landmarkLights={sun:new THREE.DirectionalLight(0,2.6),sky:new THREE.HemisphereLight(0,0,1.65)};
  freezeStaticObject(landmarkLights.sky);
  scene.add(landmarkLights.sun,landmarkLights.sky);
  const gl=renderer.getContext();
  if(import.meta.env.DEV)installDevLazyLinkGuard(gl,isLiveScene);
  const debugInfo=gl.getExtension('WEBGL_debug_renderer_info');
  const gpuRenderer=String((debugInfo?gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL):gl.getParameter(gl.RENDERER))??'');
  const coarse = typeof matchMedia === 'function' ? matchMedia('(pointer: coarse)').matches : false;
  const adaptiveQuality=createAdaptiveQuality({
    cores:typeof navigator!=='undefined'?(navigator.hardwareConcurrency||4):4,
    memoryGb:typeof navigator!=='undefined'?(navigator as {deviceMemory?:number}).deviceMemory:undefined,
    coarse,
    width:typeof window!=='undefined'?window.innerWidth:1440,
    quality:opts.quality,
    renderer:gpuRenderer,
  },opts.quality<0.75?1.5:coarse?2.0:2.25,opts.qualityPreset??'auto');
  const getEffectBudget = () => clampEffectsForMobile(adaptiveQuality.effects, coarse, adaptiveQuality.preset);
  const getRegionalBudget = () => clampBudgetForMobile(adaptiveQuality.budget, coarse, adaptiveQuality.preset);
  const getNationwideBudget = () => clampNationwideBudgetForMobile(nationwideBudgetForTier(adaptiveQuality.tier), coarse, adaptiveQuality.preset);
  let contextLost = false;
  // the near plane sits as far out as the closest views allow: depth precision in the city 5 km
  // away depends on it, and too little of it makes neighbouring rooftops flicker
  // Keep near as far out as close views allow for depth precision, and far well beyond
  // the radial horizon fade so panning never clips the screen center sooner than the edges.
  const DEFAULT_NEAR = 20;
  const RAIL_RIDE_NEAR = 4;
  const BIRD_NEAR = 4;
  const cityNearForView = (v: ViewDef, inKansai: boolean) =>
    !inKansai && !v.orbit && v.above < 15 ? 0.6 : !inKansai && !v.orbit && v.above < 28 ? 2.0 : DEFAULT_NEAR;
  const camera = new THREE.PerspectiveCamera(40, 1, DEFAULT_NEAR, 280000);
  let aircraft: ReturnType<typeof import('./aircraft').buildAircraft> | null = null;
  let aircraftGround: ((x: number, z: number) => number) | undefined;
  const sky = buildSkyDome(env);
  const celestial = buildCelestial(env, opts.quality);
  const meteors = buildMeteors(opts.quality);
  // ?clouds=<seed> pins the visit's weather so a sky can be reproduced in QA; v2 clouds are the default, ?clouds2=0 falls back to the legacy v1 clouds
  const cloudSearch = new URLSearchParams(location.search);
  const cloudSeed = Number(cloudSearch.get('clouds'));
  const cloudsV2 = cloudSearch.get('clouds2') !== '0';
  const cloudsMetrics = cloudSearch.get('cloudsMetrics') === '1';
  const liveSeed=Number.isInteger(cloudSeed)&&cloudSeed>0?cloudSeed:Math.floor(Math.random()*4294967296);
  const clouds = buildClouds(
    env,
    liveSeed,
    opts.quality,
    climateOf('auto', jstParts(opts.now()).month),
    cloudsV2,
    {
      width: getEffectBudget().cloudColumnsWidth,
      height: getEffectBudget().cloudColumnsHeight,
    },
  );
  if (cloudsMetrics && typeof window !== 'undefined') {
    const probeW = 360, probeH = 225;
    let probeTarget: THREE.WebGLRenderTarget | null = null;
    const probeBuf = new Uint8Array(probeW * probeH * 4);
    const probeScene = new THREE.Scene();
    const probeProxy = new THREE.Mesh(clouds.mesh.geometry, clouds.mesh.material);
    probeProxy.frustumCulled = false;
    probeScene.add(probeProxy, new THREE.DirectionalLight(0), new THREE.HemisphereLight(0, 0));
    const savedClear = new THREE.Color();
    const rayClip = new THREE.Vector4();
    const rayWorld = new THREE.Vector3();
    (window as unknown as { __readCloudCoverage?: (threshold?: number) => unknown }).__readCloudCoverage = (threshold = 0.3) => {
      if (!probeTarget) {
        probeTarget = new THREE.WebGLRenderTarget(probeW, probeH, {
          format: THREE.RGBAFormat,
          type: THREE.UnsignedByteType,
          depthBuffer: false,
          stencilBuffer: false,
        });
      }
      camera.updateMatrixWorld();
      clouds.prepareField(renderer, camera.position);
      probeProxy.position.copy(camera.position);
      probeProxy.material = clouds.mesh.material;
      const prevTarget = renderer.getRenderTarget();
      const prevAlpha = renderer.getClearAlpha();
      const prevAutoClear = renderer.autoClear;
      const prevVolOnly = clouds.uniforms.uVolumeOnly.value;
      const prevUseDepth = clouds.uniforms.uUseDepth.value;
      renderer.getClearColor(savedClear);
      try {
        clouds.uniforms.uVolumeOnly.value = true;
        clouds.uniforms.uUseDepth.value = false;
        renderer.setRenderTarget(probeTarget);
        renderer.autoClear = false;
        renderer.setClearColor(0, 0);
        renderer.clear(true, false, false);
        renderer.render(probeScene, camera);
        renderer.readRenderTargetPixels(probeTarget, 0, 0, probeW, probeH, probeBuf);
      } finally {
        clouds.uniforms.uVolumeOnly.value = prevVolOnly;
        clouds.uniforms.uUseDepth.value = prevUseDepth;
        renderer.autoClear = prevAutoClear;
        renderer.setClearColor(savedClear, prevAlpha);
        renderer.setRenderTarget(prevTarget);
      }
      let skyPixels = 0;
      let coveredPixels = 0;
      const invProj = camera.projectionMatrixInverse;
      const camWorld = camera.matrixWorld;
      for (let y = 0; y < probeH; y++) {
        const ndcY = ((y + 0.5) / probeH) * 2 - 1;
        for (let x = 0; x < probeW; x++) {
          const ndcX = ((x + 0.5) / probeW) * 2 - 1;
          rayClip.set(ndcX, ndcY, 1, 1).applyMatrix4(invProj);
          rayWorld.set(rayClip.x, rayClip.y, rayClip.z).transformDirection(camWorld);
          if (rayWorld.y <= 0) continue;
          skyPixels++;
          const alpha = probeBuf[(y * probeW + x) * 4 + 3] / 255;
          if (alpha > threshold) coveredPixels++;
        }
      }
      const w = clouds.weather;
      return {
        isV2: clouds.isV2,
        style: w.style,
        styleName: CLOUD_STYLES[w.style] ?? String(w.style),
        cover: +w.cover.toFixed(3),
        clear: +w.clear.toFixed(3),
        base: Math.round(w.base),
        top: Math.round(w.top),
        threshold,
        skyPixels,
        coveredPixels,
        fraction: skyPixels > 0 ? +(coveredPixels / skyPixels).toFixed(4) : 0,
      };
    };
  }
  const cloudClock=createCloudClock();
  const cloudMotion=createCloudMotion();
  const cloudShadowMotion=createCloudShadowMotion();
  const atmoSim = createAtmosphereSim(liveSeed);
  let lastAtmoSnap: AtmosphereSnapshot | null = null;
  let lastCloudFrameSeconds = 0;
  let shadowWindX = 0;
  let shadowWindZ = 0;
  let shadowVelX = 0;
  let shadowVelZ = 0;
  let shadowWindInit = false;
  const sunRayMotion=createSunRayMotion();
  const cloudBlur=createCloudBlur(renderer,camera,clouds.mesh,opts.quality);
  // Hold subsample=1 until cloudBlur.reconMesh compiles post-open so Frame 1-3 never sync-link it.
  cloudBlur.setAllowSubsample(false);
  const cloudMotionBudget = createCloudMotionBudget();
  const cloudHistory = createCloudHistory(renderer, camera, clouds.mesh);
  // Share one sliced warmup queue between shadow and post on non-KHR browsers so frames never double-slice.
  const sharedShaderWarmup = createSlicedShaderWarmup(renderer);
  // Create sun shadow map before sunRays/post so env.uShadowMap.value is a valid comparison DepthTexture during shader warmup.
  const shadow = createSunShadow(renderer, scene, env, adaptiveQuality.effects.shadowSize, sharedShaderWarmup);
  const sunRays = createSunRays(env, camera, opts.quality);
  const starburst = createStarburst(env, camera, opts.quality);
  const volAtmo = createVolumetricAtmosphere(env, camera, adaptiveQuality.effects);
  renderer.domElement.addEventListener('webglcontextrestored', clouds.restored);
  renderer.domElement.addEventListener('webglcontextrestored', cloudBlur.restored);
  renderer.domElement.addEventListener('webglcontextrestored', cloudHistory.restored);
  renderer.domElement.addEventListener('webglcontextrestored', sunRays.restored);
  renderer.domElement.addEventListener('webglcontextrestored', starburst.restored);
  renderer.domElement.addEventListener('webglcontextrestored', volAtmo.restored);
  scene.add(sky.mesh, celestial.group, meteors.group);
  const post = createPost(renderer, scene, camera, adaptiveQuality.effects.msaaSamples, clouds.mesh, sunRays.pass, starburst, volAtmo, sharedShaderWarmup);
  renderer.domElement.addEventListener('webglcontextrestored', post.restored);
  sunRays.setDepthTexture(post.depthTexture);
  starburst.setDepthTexture(post.depthTexture);
  volAtmo.setSceneDepth(post.depthTexture);
  sunRays.setDepthJitterUv(post.depthJitterUv);
  starburst.setDepthJitterUv(post.depthJitterUv);
  volAtmo.setDepthJitterUv?.(post.depthJitterUv);
  clouds.setDepthJitterUv(post.depthJitterUv);
  cloudBlur.setDepthJitterUv(post.depthJitterUv);
  cloudHistory.setDepthJitterUv(post.depthJitterUv);
  clouds.uniforms.uSceneDepth.value = post.depthTexture;
  const frameQueue = createFrameQueue(renderer.getContext());
  const gpuTimer = createGpuFrameTimer(gl);
  renderer.domElement.addEventListener('webglcontextrestored', frameQueue.restored);
  renderer.domElement.addEventListener('webglcontextrestored', gpuTimer.restored);
  let currentShadowRegion = new THREE.Box3(new THREE.Vector3(-7500, 0, -6000), new THREE.Vector3(3200, 450, 6000));
  const renderShadowBox = new THREE.Box3();
  let setForestShadowRegion: ((box: THREE.Box3) => void) | null = null;
  const rawSetShadowRegion = shadow.setRegion;
  const applyShadowRegionInRenderSpace = () => {
    if (renderOrigin.inKansai) {
      rawSetShadowRegion(currentShadowRegion);
    } else {
      renderShadowBox.min.set(
        worldToRenderX(renderOrigin, currentShadowRegion.min.x),
        currentShadowRegion.min.y,
        worldToRenderZ(renderOrigin, currentShadowRegion.min.z),
      );
      renderShadowBox.max.set(
        worldToRenderX(renderOrigin, currentShadowRegion.max.x),
        currentShadowRegion.max.y,
        worldToRenderZ(renderOrigin, currentShadowRegion.max.z),
      );
      rawSetShadowRegion(renderShadowBox);
    }
  };
  shadow.setRegion = (box: THREE.Box3) => {
    currentShadowRegion.copy(box);
    applyShadowRegionInRenderSpace();
    setForestShadowRegion?.(box);
  };
  const syncRenderOriginGroups = () => {
    nationwideMetricGroup.scale.set(renderOrigin.sx, 1, renderOrigin.sy);
    const nextVis = renderOrigin.distOutsideKansai < 220000;
    if (
      lastKansaiOx !== renderOrigin.ox ||
      lastKansaiOz !== renderOrigin.oz ||
      Math.abs(lastKansaiSx - renderOrigin.sx) > 1e-6 ||
      Math.abs(lastKansaiSy - renderOrigin.sy) > 1e-6 ||
      lastKansaiVis !== nextVis
    ) {
      lastKansaiOx = renderOrigin.ox;
      lastKansaiOz = renderOrigin.oz;
      lastKansaiSx = renderOrigin.sx;
      lastKansaiSy = renderOrigin.sy;
      lastKansaiVis = nextVis;
      kansaiRoot.visible = nextVis;
      kansaiRoot.position.set(-renderOrigin.ox * renderOrigin.sx, 0, -renderOrigin.oz * renderOrigin.sy);
      kansaiRoot.scale.set(renderOrigin.sx, 1, renderOrigin.sy);
      kansaiRoot.updateMatrix();
      if (kansaiRoot.parent) {
        kansaiRoot.matrixWorld.multiplyMatrices(kansaiRoot.parent.matrixWorld, kansaiRoot.matrix);
      } else {
        kansaiRoot.matrixWorld.copy(kansaiRoot.matrix);
      }
      kansaiRoot.matrixWorldNeedsUpdate = false;
      if (nextVis) {
        // Propagate kansaiRoot's floating-origin transform to all frozen static descendants
        // (freezeStaticObject sets matrixWorldAutoUpdate = false, which Three.js updateMatrixWorld skips).
        kansaiRoot.traverse((obj) => {
          if (obj === kansaiRoot) return;
          if (obj.matrixAutoUpdate) obj.updateMatrix();
          if (obj.parent) {
            obj.matrixWorld.multiplyMatrices(obj.parent.matrixWorld, obj.matrix);
          } else {
            obj.matrixWorld.copy(obj.matrix);
          }
          obj.matrixWorldNeedsUpdate = false;
        });
      }
    }
  };
  // Always attach to parent BEFORE freezeStaticObject so world matrices inherit kansaiRoot's floating origin.
  const addFrozen = <T extends THREE.Object3D>(parent: THREE.Object3D, ...objs: T[]) => {
    for (const o of objs) {
      parent.add(o);
      freezeStaticObject(o);
    }
  };
  const casts = (o: THREE.Object3D) => o.traverse((c) => (c as THREE.Mesh).isMesh && !c.userData?.noShadowCast && c.layers.enable(SHADOW_LAYER));
  const look = createLook();

  let width = 1;
  let height = 1;
  let stageDpr = 1;
  let pixelRatio = 1;
  const pointLayers: { uScale: { value: number }; uDpr: { value: number } }[] = [];
  const snow=buildSnow(env,opts.quality);scene.add(snow.points);
  const seasonalDrift = buildSeasonalDrift(env, adaptiveQuality.tier);
  scene.add(seasonalDrift.mesh);
  let seasonalDriftWarmed = false;
  const seasonalDriftInput: SeasonalDriftInput = {
    spring: 0,
    autumn: 0,
    snow: 0,
    rainIntensity: 0,
    stormIntensity: 0,
    camAgl: 120,
    tier: adaptiveQuality.tier,
    reducedMotion: Boolean(opts.reducedMotion),
    suppressed: false,
  };
  // Defer building precipitation InstancedMeshes and compiling their shaders until rain/snow is actually requested.
  const precipitationHost = new THREE.Group();
  precipitationHost.name = 'precipitation-host';
  scene.add(precipitationHost);
  let precipitation: ReturnType<typeof buildPrecipitation> | null = null;
  let precipitationReady = false;
  let precipitationCompiling = false;
  let setVoxelTerrainReflect: ((active: boolean) => void) | null = null;
  let setVoxelForestReflect: ((active: boolean) => void) | null = null;
  let setVoxelExtrasReflect: ((active: boolean) => void) | null = null;
  let setRegionStreetKitReflect: ((active: boolean) => void) | null = null;
  let ensureActiveRegionStreetKit: (() => void) | null = null;
  let updateActiveRegionStreetKit: ((camPos: THREE.Vector3) => void) | null = null;
  let setActiveRegionStreetKitTier: ((tier: number) => void) | null = null;
  let setActiveRegionStreetKitUserVisible: ((visible: boolean) => void) | null = null;
  let disposeActiveRegionStreetKit: (() => void) | null = null;
  let setCoreStreetKitUserVisible: ((visible: boolean) => void) | null = null;
  const scoutingLayers: Record<'fov' | 'pins' | 'rail' | 'street', boolean> = {
    fov: true,
    pins: true,
    rail: true,
    street: true,
  };
  let coreRoadHeightFn: ((x: number, z: number, dx: number, dz: number) => number) | null = null;
  let coreBridgeHeightFn: ((x: number, z: number) => number) | null = null;
  let setVoxelTerrainTier: ((tier: number) => void) | null = null;
  let setVoxelTerrainMobileSafe: ((enabled: boolean) => void) | null = null;
  let setVoxelForestTier: ((tier: number, cacheBytes?: number) => void) | null = null;
  let setVoxelForestMobileSafe: ((enabled: boolean) => void) | null = null;
  let setVoxelExtrasTier: ((tier: number) => void) | null = null;
  let setRegionalTier: ((tier: number) => void) | null = null;
  let setRegionalMobileSafe: ((enabled: boolean) => void) | null = null;
  let setCoreCityAerialTint: ((tex: THREE.Texture | null, box: Box) => void) | null = null;
  let setCoreCityAerialCityTint: ((tex: THREE.Texture | null, box: Box, uv?: Box) => void) | null = null;
  let currentCoreAerialWide: { tex: THREE.Texture; box: Box } | null = null;
  let currentCoreAerialCity: { tex: THREE.Texture; box: Box; uv: Box } | null = null;
  let latestRegionalAerialDetail: { photo: THREE.Texture; box: Box } | null = null;
  let latestRegionalAerialBroad: { photo: THREE.Texture; box: Box } | null = null;
  let resizeCoreRoads: (() => void) | null = null;
  let resizeRegionRoads: (() => void) | null = null;
  const photoFovCone = createPhotoFovCone(() => 40);
  const coneRenderPt = { x: 0, z: 0 };
  const coneWorldToRender = (wx: number, wz: number) => {
    coneRenderPt.x = worldToRenderX(renderOrigin, wx);
    coneRenderPt.z = worldToRenderZ(renderOrigin, wz);
    return coneRenderPt;
  };
  scene.add(photoFovCone.group);
  const waterReflection = createWaterReflection(renderer, scene, env, opts.quality, sky.mesh, celestial.group, [meteors.group, snow.points, seasonalDrift.mesh, precipitationHost], 2);
  waterReflection.setRenderScene((cam) => (
    renderOrigin.inKansai
      ? staticCuller.withFrustumCulling(cam, () => renderer.render(scene, cam))
      : renderer.render(scene, cam)
  ));
  waterReflection.setOnReflectPass((active) => {
    env.uReflectPass.value = active ? 1 : 0;
    nationwide?.ground.setReflectPass(active);
    for (const c of cityLods) c.setReflectionMode?.(active);
    for (const r of residentLods) r.setReflectionMode?.(active);
    setVoxelTerrainReflect?.(active);
    setVoxelForestReflect?.(active);
    setVoxelExtrasReflect?.(active);
    setRegionStreetKitReflect?.(active);
    photoFovCone.setReflectionPass(active);
  });
  let setTerrainCacheLimit: ((limit: number) => void) | null = null;
  let setForestCacheLimit: ((bytes: number) => void) | null = null;
  let setCarsFraction: ((fraction: number) => void) | null = null;
  let birdRig: BirdRig | null = null;
  const effectiveMaxDpr = (w: number, h: number, baseDpr: number) => {
    const eff = getEffectBudget();
    const nativeDpr = typeof window !== 'undefined' ? (window.devicePixelRatio || baseDpr) : baseDpr;
    const tierCeiling = adaptiveQuality.tier >= 4 ? 3 : adaptiveQuality.tier >= 3 ? (coarse ? 2.0 : 2.25) : baseDpr;
    const desired = Math.max(baseDpr, Math.min(nativeDpr, tierCeiling));
    return capDprForPixels(w, h, desired, eff.maxRenderPixels);
  };
  const defaultCloudSteps = clouds.uniforms.uMarchSteps.value;
  const maxCloudSteps = cloudsV2 ? (opts.quality > 0.75 ? 56 : 36) : defaultCloudSteps;
  const syncDepthConsumers = (tex: THREE.DepthTexture | null) => {
    sunRays.setDepthTexture(tex);
    starburst.setDepthTexture(tex);
    volAtmo.setSceneDepth(tex);
    clouds.uniforms.uSceneDepth.value = tex;
    birdRig?.setSceneDepth?.(tex, post.width, post.height);
  };
  let pxPerM = 1000;
  let setSeasonalIllumPixelRatio: ((dpr: number) => void) | null = null;
  let worldFrozen = false;
  let simClockSec = 0;
  /** Pixels per metre at 1 m distance, scaling gl_PointSize sprites cleanly when TSR-lite renders at < 1.0x. */
  const updatePointScale = (dpr = pixelRatio) => {
    const k = (height * dpr) / (2 * Math.tan((camera.fov * RAD) / 2));
    const sceneScale = post.taaEnabled ? post.taaScale : 1;
    const kScene = k * sceneScale;
    const dScene = dpr * sceneScale;
    for (const u of pointLayers) { u.uScale.value = kScene; u.uDpr.value = dScene; }
    pxPerM = k;
    snow.uniforms.uSnowScale.value = kScene;
    celestial.starUniforms.uDpr.value = dScene;
    meteors.spriteUniforms.uDpr.value = dScene;
    setSeasonalIllumPixelRatio?.(dScene);
  };
  let activeTaaMode: TaaMode = parseTaaMode(opts.taaMode);
  let lastTaaReducedMotion = Boolean(opts.reducedMotion);
  let lastTaaOriginOx = renderOrigin.ox;
  let lastTaaOriginOz = renderOrigin.oz;
  let lastTaaOriginInKansai = renderOrigin.inKansai;
  const applyQualityTier = (immediate = false) => {
    const eff = getEffectBudget();
    el.dataset.qualityTier = String(adaptiveQuality.tier);
    el.dataset.qualityPreset = adaptiveQuality.preset;
    sunRays.setBudget(eff.sunRays, eff.sunRaysScale, immediate);
    starburst.setEnabled(eff.starburst);
    starburst.setQualityTier(adaptiveQuality.tier);
    volAtmo.setBudget(eff);
    clouds.uniforms.uMarchSteps.value = Math.min(eff.cloudSteps, maxCloudSteps);
    clouds.setQualityTier(adaptiveQuality.tier);
    clouds.setColumnSize(eff.cloudColumnsWidth, eff.cloudColumnsHeight);
    precipitation?.setQualityTier(adaptiveQuality.tier);
    cloudBlur.setBudget(eff.cloudScale, eff.cloudMaxPixels);
    waterReflection.setBudget(
      eff.waterReflectionScale,
      eff.waterReflectionMaxWidth,
      eff.waterReflection && adaptiveQuality.preset !== 'auto',
    );
    shadow.setSize(eff.shadowSize);
    lastTaaReducedMotion = Boolean(opts.reducedMotion);
    const taaCfg = resolveTaaConfig(activeTaaMode, adaptiveQuality.tier, coarse, lastTaaReducedMotion);
    post.setQuality({
      samples: eff.msaaSamples,
      bloomMaxWidth: eff.bloomMaxWidth,
      bloomMips: eff.bloomMips,
      taa: taaCfg,
      onDepthTextureChange: syncDepthConsumers,
    });
    el.dataset.taa = taaCfg.enabled ? (taaCfg.renderScale < 0.995 ? 'tsr' : 'taa') : 'off';
    updatePointScale();
    const mobileSafeNow = coarse && adaptiveQuality.preset !== 'ultra';
    setTerrainCacheLimit?.(eff.terrainCacheLimit);
    setCarsFraction?.(eff.carsFraction);
    setVoxelTerrainMobileSafe?.(mobileSafeNow);
    setVoxelTerrainTier?.(adaptiveQuality.tier);
    setVoxelForestMobileSafe?.(mobileSafeNow);
    setVoxelForestTier?.(adaptiveQuality.tier, eff.forestCacheBytes);
    setForestCacheLimit?.(eff.forestCacheBytes);
    setVoxelExtrasTier?.(adaptiveQuality.tier);
    setActiveRegionStreetKitTier?.(adaptiveQuality.tier);
    setRegionalTier?.(adaptiveQuality.tier);
    setRegionalMobileSafe?.(mobileSafeNow);
    resizeCoreRoads?.();
    resizeRegionRoads?.();
    if (width > 1 && height > 1) {
      const nextRatio = adaptiveQuality.setMaxDpr(effectiveMaxDpr(width, height, stageDpr));
      if (Math.abs(nextRatio - pixelRatio) > 0.01) pendingPixelRatio = nextRatio;
    }
    opts.onQualityChange?.(adaptiveQuality.tier, adaptiveQuality.preset, adaptiveQuality.degradedFromPreset);
  };
  applyQualityTier(true);
  let lastCloudNoiseRevision = clouds.noiseRevision;
  let labelLanguage = opts.lang ?? 'ja';
  let labels: ReturnType<typeof createLabels> | null = null;
  let campusModel: THREE.Mesh | null = null;
  let ensureCampusModel: (()=>void) | undefined;
  let lastT = 0;
  const campus = new THREE.Vector3(CAMPUS_CENTER.x, 40, CAMPUS_CENTER.z);
  let view: HeroView = 'shogunzuka';
  let worldJumpView: ViewDef | null = null;
  let mode: HeroMode = 'city';
  let VIEW: ViewDef = VIEWS.shogunzuka;
  const eye = new THREE.Vector3(VIEW.eye.x, 260, VIEW.eye.z);
  let groundAt: ((x: number, z: number) => number) | null = null;
  let terrainBayHandoff: { value: number } | null = null;
  let syncTerrainLiveSlots: ((camX: number, camZ: number) => void) | null = null;
  let regional:Awaited<ReturnType<typeof import('./regional-ground').regionalGround>> | undefined;
  const regionalDirection=new THREE.Vector3();
  let activeRegionBox:Box|null=null;
  let regionalCity:Awaited<ReturnType<typeof import('./regional-city').regionalCity>>|undefined;
  let regionalCityPromise:Promise<Awaited<ReturnType<typeof import('./regional-city').regionalCity>>|undefined>|null=null;
  const expoAnchor=toLocal(EXPO.lat,EXPO.lon);
  let expo:ReturnType<typeof import('./regional-expo').expoGrounds>|undefined;
  const prepareWithPriority = (object: THREE.Object3D, priority: WarmupPriority = 'normal') => Promise.all([
    post.prepare(object, priority),
    shadow.prepare(object, priority),
  ]).catch(error => {
    console.warn('Scene shaders will compile on first draw', error);
  });
  const prepare = (object: THREE.Object3D) => prepareWithPriority(object, 'normal');
  // Serialize GPU buffer/texture commits for streamed regional models so arriving at a dense city
  // never uploads multiple heavy tiles, landmarks and orthophotos inside the same frame.
  const flightUploadOptions = {
    paceFrames: () => (birdFlying && !airlinerLoadingItami ? 3 : 1),
    minSliceIntervalMs: () => (birdFlying && !airlinerLoadingItami ? 110 : 0),
    slicePixels: () => (birdFlying && !airlinerLoadingItami ? 512 * 256 : 512 * 512),
  };
  let birdEnteredAt = -Infinity;
  const waitFlightUploadCalm = async (current: () => boolean) => {
    while (
      current() &&
      !pageHidden &&
      birdFlying &&
      !airlinerLoadingItami &&
      (performance.now() - birdEnteredAt < 12000 || (renderOrigin.inKansai && Math.hypot(camWorldPos.x, camWorldPos.z) < 10000))
    ) {
      await new Promise<void>((resolve) => setTimeout(resolve, 180));
    }
  };
  let gpuUploadQueue: Promise<unknown> = Promise.resolve();
  const uploadModel = (model: THREE.Object3D, current: () => boolean) => {
    if (!loading.canDraw) return Promise.resolve();
    const job = gpuUploadQueue.then(async () => {
      await waitFlightUploadCalm(current);
      if (!current()) return;
      await uploadObjectTextures(renderer, model, current, flightUploadOptions);
      if (!current()) return;
      await waitFlightUploadCalm(current);
      if (!current()) return;
      await prepareRegionBuffers(renderer, camera, model, current);
    });
    gpuUploadQueue = job.catch(() => {});
    return job;
  };
  const uploadLiveTexture = (photo: THREE.Texture, needed: () => boolean) => {
    if (!loading.canDraw) return Promise.resolve();
    const job = gpuUploadQueue.then(async () => {
      await waitFlightUploadCalm(needed);
      if (!needed()) return;
      await nextAnimationFrame();
      if (!needed()) return;
      await uploadPhoto(renderer, photo, needed, flightUploadOptions);
    });
    gpuUploadQueue = job.catch(() => {});
    return job;
  };
  let preparingExpo=false,retryExpoAt=0;
  let updateFireworks:ReturnType<typeof import('./regional-fireworks').regionalFireworks>|undefined;
  let updateBasinLod:(()=>void)|undefined;
  let basinLodDetail:THREE.Group|undefined;
  let activeRegionGroup:THREE.Group|undefined;
  let kyotoDetailVisible=true;
  let kyotoCity: NonNullable<Awaited<ReturnType<VoxelWorldRuntime['buildCityAsync']>>> | undefined;
  let kyotoLamps:THREE.Object3D|undefined;
  let basinLampsMesh:THREE.Object3D|undefined;
  let bonfirePoints: THREE.Points | undefined;
  let ensureRegionalGround:(()=>Promise<void>)|undefined;
  let isPointInKyotoTerrain = (_x: number, _z: number) => false;
  const preloadRegionalDestination = async (
    x: number,
    z: number,
    altY: number,
    focusX: number,
    focusZ: number,
    dirX: number,
    dirZ: number,
    stillNeeded: () => boolean,
  ) => {
    if (!regional || !stillNeeded()) return;
    if (isPointInKyotoTerrain(x, z) && isPointInKyotoTerrain(focusX, focusZ)) return;
    const preloadBudget = getRegionalBudget();
    const groundJob = regional.preloadArea(x, z, altY, preloadBudget, {
      focusX,
      focusZ,
      maxPatches: 2,
      timeoutMs: 5500,
      stillNeeded,
    });
    const cityJob = (regionalCity
      ? Promise.resolve(regionalCity)
      : (regionalCityPromise ?? Promise.resolve(undefined))
    ).then((city) => {
      if (!city || !stillNeeded()) return;
      return city.preloadArea(
        focusX,
        focusZ,
        dirX,
        dirZ,
        null,
        { x, y: altY, z },
        preloadBudget,
        { maxNearTiles: 6, maxSkylineTiles: 3, maxNeighborhoodTiles: 3, timeoutMs: 3500, stillNeeded },
      );
    }).catch(() => {});
    await Promise.all([groundJob, cityJob]);
  };
  let colliderExtractMod: Promise<typeof import('./mesh-collider-extract')> | undefined;
  const getColliderExtract = () => (colliderExtractMod ??= import('./mesh-collider-extract'));
  type BuildingColliderWorld = ReturnType<typeof import('./building-collider').createBuildingColliderWorld>;
  let buildingCollider: BuildingColliderWorld | null = null;
  let buildingColliderPromise: Promise<BuildingColliderWorld> | null = null;
  const getBuildingColliderAsync = (): Promise<BuildingColliderWorld> =>
    (buildingColliderPromise ??= import('./building-collider').then((m) => (buildingCollider = m.createBuildingColliderWorld())));
  let birdFlightMod: typeof import('./bird-flight') | null = null;
  let birdFlightModPromise: Promise<typeof import('./bird-flight')> | null = null;
  const loadBirdFlightMod = (): Promise<typeof import('./bird-flight')> =>
    (birdFlightModPromise ??= import('./bird-flight').then((m) => (birdFlightMod = m)));
  let pendingBirdStartGen = 0;
  const EMPTY_COLLIDER_F32 = new Float32Array(0);
  const EMPTY_COLLIDER_U32 = new Uint32Array(0);
  const EMPTY_COLLIDER_U16 = new Uint16Array(0);
  const releaseDeferredColliderGeometry = (root: THREE.Object3D) => {
    const seen = new Set<THREE.BufferGeometry>();
    root.traverse((obj) => {
      const geo = (obj as THREE.Mesh).geometry;
      if (!geo || !(geo instanceof THREE.BufferGeometry) || seen.has(geo)) return;
      seen.add(geo);
      const normAttr = geo.getAttribute('normal') as THREE.BufferAttribute | undefined;
      const colorAttr = (geo.getAttribute('aColor') ?? geo.getAttribute('color')) as THREE.BufferAttribute | undefined;
      const alreadyUploaded = Boolean(
        (normAttr && normAttr.count > 0 && normAttr.array.byteLength === 0) ||
        (colorAttr && colorAttr.count > 0 && colorAttr.array.byteLength === 0),
      );
      const posAttr = geo.getAttribute('position') as THREE.BufferAttribute | undefined;
      if (posAttr && posAttr.array.byteLength >= 4096) {
        if (alreadyUploaded) {
          posAttr.array = EMPTY_COLLIDER_F32;
          markStaticBufferReleased();
        } else {
          releaseAttributeOnUpload(posAttr);
        }
      }
      const idxAttr = geo.index;
      if (idxAttr && idxAttr.array.byteLength >= 4096) {
        if (alreadyUploaded) {
          idxAttr.array = idxAttr.array instanceof Uint32Array ? EMPTY_COLLIDER_U32 : EMPTY_COLLIDER_U16;
          markStaticBufferReleased();
        } else {
          releaseAttributeOnUpload(idxAttr);
        }
      }
    });
  };
  let ensureCoreCollidersAsync: (() => Promise<void>) | undefined;
  let lastTerrainCenterX = VIEW.eye.x;
  let lastTerrainCenterZ = VIEW.eye.z;
  let isUserDragging: () => boolean = () => false;
  const boundsOfBuildings = (data: { boxes: readonly { x: number; z: number }[]; polys: readonly { ring: Float32Array }[] }): Box => {
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < data.boxes.length; i++) {
      const b = data.boxes[i];
      if (b.x < minX) minX = b.x;
      if (b.x > maxX) maxX = b.x;
      if (b.z < minZ) minZ = b.z;
      if (b.z > maxZ) maxZ = b.z;
    }
    for (let i = 0; i < data.polys.length; i++) {
      const ring = data.polys[i].ring;
      for (let k = 0; k < ring.length; k += 2) {
        const vx = ring[k], vz = ring[k + 1];
        if (vx < minX) minX = vx;
        if (vx > maxX) maxX = vx;
        if (vz < minZ) minZ = vz;
        if (vz > maxZ) maxZ = vz;
      }
    }
    return Number.isFinite(minX) ? [minX - 64, minZ - 64, maxX + 64, maxZ + 64] : [-100, -100, 100, 100];
  };
  let lastBirdBumpMs = 0;
  let airportsPromise: Promise<void> | null = null;
  const ensureAirports = (groundFn: (x: number, z: number) => number, priority: WarmupPriority = 'normal') =>
    (airportsPromise ??= (async () => {
      const [{ buildKansaiAirportsAsync }, { atcTowerColliders }, collider] = await Promise.all([
        import('./airports'),
        getColliderExtract(),
        getBuildingColliderAsync(),
      ]);
      const airports = await buildKansaiAirportsAsync(env, groundFn);
      // Scope static Kansai ground ATC tower colliders to Kansai airports only; all 8 nationwide
      // airports own their true-elevation tower/terminal/jetbridge/hangar/bridge colliders.
      collider.registerPrimitiveSource('airport-atc-towers', atcTowerColliders(groundFn, { kansaiOnly: true }));
      releaseObjectGeometriesOnUpload(airports);
      await prepareWithPriority(airports, priority);
      addFrozen(kansaiRoot, airports);
      staticCuller.register(airports);
    })().catch((error) => {
      console.warn('Kansai airports unavailable', error);
    }));
  interface NationwideBundle {
    ground: import('./nationwide-ground').NationwideGroundController;
    city: import('./nationwide-city').NationwideCityController;
    landmarks: import('./nationwide-landmarks').NationwideLandmarksController;
    airports: import('./airports').NationwideAirportsController;
    living: import('./nationwide-living').NationwideLivingController;
    fujiClouds: ReturnType<typeof import('./fuji-sea-of-clouds').createFujiSeaOfClouds>;
    warmupReady: Promise<void>;
  }
  let nationwide: NationwideBundle | null = null;
  let nationwideLoad: Promise<NationwideBundle | null> | null = null;
  let sampleNationwideParkWoodlandFn: ((wx: number, wz: number) => number) | null = null;
  let nwWarmupComplete = false;
  let nwVisited = false;
  let nwCachesTrimmed = true;
  let lastNwLandmarksKey = '';
  let lastNwGroundResident = -1;
  const awaitNationwideWarmup = async (nw: NationwideBundle) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        nw.warmupReady,
        new Promise<void>((r) => { timer = setTimeout(r, 45000); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    nwWarmupComplete = true;
  };
  let pageHidden = false;
  let lastJstMonth = jstParts(opts.now()).month;
  let kansaiGroundAt: ((x: number, z: number) => number) | null = null;
  const inKansaiTerrainBox = (x: number, z: number) =>
    x >= KANSAI_BOUNDS[0] && x <= KANSAI_BOUNDS[2] && z >= KANSAI_BOUNDS[1] && z <= KANSAI_BOUNDS[3];
  const nearNationwideEdge = (x: number, z: number) =>
    x < KANSAI_BOUNDS[0] + 25000 || x > KANSAI_BOUNDS[2] - 25000 ||
    z < KANSAI_BOUNDS[1] + 25000 || z > KANSAI_BOUNDS[3] - 25000;
  const sampleUnifiedGround = (x: number, z: number): GroundElevationSample => {
    const inKansai = inKansaiTerrainBox(x, z);
    const kansaiY = inKansai ? (kansaiGroundAt ? kansaiGroundAt(x, z) : 40) : null;
    const nwH = !inKansai ? nationwide?.ground.groundAt(x, z) : null;
    const airportY = !inKansai && (nwH === null || nwH === undefined) ? resolveAirportLedgerElevation(x, z) : null;
    return sampleSafeElevation({
      inKansai,
      kansaiY,
      nationwideY: nwH,
      airportElevationM: airportY,
    });
  };
  const isGroundLoaded = (x: number, z: number): boolean => sampleUnifiedGround(x, z).loaded;
  const unifiedGroundAt = (x: number, z: number): number => sampleUnifiedGround(x, z).y;
  const ensureNationwide = (): Promise<NationwideBundle | null> =>
    (nationwideLoad ??= Promise.all([
      import('./nationwide-ground'),
      import('./nationwide-city'),
      import('./nationwide-landmarks'),
      import('./airports'),
      import('./nationwide-living'),
      import('./fuji-sea-of-clouds'),
      getBuildingColliderAsync(),
    ])
      .then(async ([groundMod, cityMod, landmarkMod, airportMod, livingMod, fujiCloudsMod, collider]) => {
        const kansaiBoxCopy: Box = [...KANSAI_BOUNDS];
        const existingMask = regional?.boundaryMask ?? null;
        const nwGround = groundMod.createNationwideGround(env, {
          kansaiBox: kansaiBoxCopy,
          boundaryTex: existingMask?.texture ?? null,
          boundaryBox: existingMask?.box,
          aniso,
          renderer,
        });
        nwGround.setAlpineSnowLine(alpineSnowlineM(season, lastJstMonth));
        if (!existingMask) {
          void import('./regional-ground')
            .then((m) => m.loadKansaiBoundaryMask())
            .then((mask) => {
              if (mask && nationwide) {
                nationwide.ground.setKansaiMask(true, mask.texture, mask.box);
                mustPaint = true;
              }
            })
            .catch(() => {});
        }
        const nwCity = cityMod.createNationwideCity(env, {
          collider,
          isExcluded: (x, z) => inAirportClearing(x, z) || landmarkMod.isNearNationwideLandmark(x, z),
          kansaiBox: kansaiBoxCopy,
          sampleAerialRgb: nwGround.sampleAerialRgb,
          sampleWater: nwGround.sampleWater,
        });
        const nwLandmarks = landmarkMod.createNationwideLandmarks(env, { collider });
        const nwAirports = airportMod.createNationwideAirports(env, {
          collider,
          sampleGround: sampleUnifiedGround,
        });
        sampleNationwideParkWoodlandFn = livingMod.sampleNationwideParkWoodland;
        const nwLiving = livingMod.createNationwideLiving(
          env,
          unifiedGroundAt,
          () => nwCity.getLoadedRoadPaths(),
          (wx, wz) => nwGround.sampleWater(wx, wz),
        );
        const nwFujiClouds = fujiCloudsMod.createFujiSeaOfClouds(env);

        // Pre-warm ALL 6 nationwide subsystems (color + SHADOW_LAYER depth materials) staggered 1 leaf
        // per animation frame so ANGLE's synchronous GLSL->HLSL translation never stalls a live frame
        // for multi-second bursts, while D3D11/ANGLE FXC still compiles all shaders in parallel on worker threads.
        const nwWarmupGroup = new THREE.Group();
        nwWarmupGroup.name = 'nationwide-warmup-all';
        const warmupParts = [
          nwGround.getWarmupGroup(),
          nwCity.getWarmupGroup(),
          nwLandmarks.getWarmupGroup(),
          nwAirports.getWarmupGroup(),
          nwLiving.getWarmupGroup(),
          nwFujiClouds.getWarmupGroup(),
        ];
        const warmupLeaves: THREE.Object3D[] = [];
        for (const part of warmupParts) {
          nwWarmupGroup.add(part);
          part.traverse((obj) => {
            if (obj instanceof THREE.Mesh || obj instanceof THREE.Points) {
              warmupLeaves.push(obj);
            }
          });
        }
        // Keep nationwide groups hidden until shader pre-warm completes so live frames NEVER
        // draw an unlinked nationwide material and trigger a synchronous getProgramParameter stall.
        nwWarmupComplete = false;
        nationwideMetricGroup.visible = false;
        trueMetricGroup.visible = false;
        const warmupReady = (async () => {
          const hasParallel = Boolean(renderer.extensions?.has?.('KHR_parallel_shader_compile'));
          const jobs: Promise<unknown>[] = [];
          for (let i = 0; i < warmupLeaves.length; i++) {
            if (pageHidden) break;
            if (i > 0 && !hasParallel) await nextAnimationFrame();
            if (pageHidden) break;
            jobs.push(Promise.resolve(prepareWithPriority(warmupLeaves[i], 'high')).catch(() => {}));
          }
          await Promise.allSettled(jobs);
        })()
          .catch((err) => {
            console.warn('Nationwide shader pre-warm skipped', err);
          })
          .finally(() => {
            nwWarmupGroup.traverse((obj) => {
              if (obj instanceof THREE.Mesh || obj instanceof THREE.Points) {
                obj.geometry?.dispose();
              }
            });
            nwWarmupComplete = true;
            if (!pageHidden) {
              nationwideMetricGroup.visible = true;
              trueMetricGroup.visible = true;
              mustPaint = true;
            }
          });
        if (pageHidden) {
          nwGround.dispose();
          nwCity.dispose();
          nwLandmarks.dispose();
          nwAirports.dispose();
          nwLiving.dispose();
          nwFujiClouds.dispose();
          nationwideLoad = null;
          return null;
        }

        nationwideMetricGroup.add(nwGround.group, nwCity.group, nwLiving.group, nwAirports.runwayGroup);
        trueMetricGroup.add(nwLandmarks.group, nwAirports.towerGroup, nwAirports.trafficGroup, nwFujiClouds.group);
        const bundle: NationwideBundle = {
          ground: nwGround,
          city: nwCity,
          landmarks: nwLandmarks,
          airports: nwAirports,
          living: nwLiving,
          fujiClouds: nwFujiClouds,
          warmupReady,
        };
        nationwide = bundle;
        travelBounds = JAPAN_BOUNDS;
        groundAt = unifiedGroundAt;
        labels?.setGround(unifiedGroundAt, JAPAN_BOUNDS);
        mustPaint = true;
        return bundle;
      })
      .catch((error) => {
        nationwideLoad = null;
        console.warn('Nationwide Japan streaming unavailable', error);
        return null;
      }));
  let flightRequest=0;
  let waitingForGround=false;
  let activeNavAbort: AbortController | null = null;
  let prefetchAbort: AbortController | null = null;
  let prefetchGen = 0;
  const cancelPrefetch = () => {
    prefetchGen++;
    if (prefetchAbort) {
      prefetchAbort.abort();
      prefetchAbort = null;
    }
  };
  let stratEarth: import('./stratospheric-earth').StratosphericEarthHandle | null = null;
  let stratEarthPromise: Promise<import('./stratospheric-earth').StratosphericEarthHandle | null> | null = null;
  const ensureStratEarth = () => {
    if (stratEarth) return Promise.resolve(stratEarth);
    return (stratEarthPromise ??= import('./stratospheric-earth')
      .then(({ createStratosphericEarth }) => {
        if (pageHidden) return null;
        // Mount immediately without queueing behind multi-second nationwide shader warmup batches
        // so the very first stratospheric jump renders the Japanese archipelago from takeoff.
        const handle = createStratosphericEarth(env, () => { mustPaint = true; });
        scene.add(handle.mesh);
        stratEarth = handle;
        return handle;
      })
      .catch((err) => {
        stratEarthPromise = null;
        console.warn('Stratospheric Earth backdrop unavailable', err);
        return null;
      }));
  };
  let activeStratArc: {
    arc: StratosphericArc;
    elapsedSec: number;
    request: number;
    sample: StratosphericSample;
    lastStreamAt: number;
    prevNear: number;
    prevRigVehicle: FlightVehicle | null;
    holding: boolean;
    preloadDone: boolean;
    resolved: boolean;
    hudCleared: boolean;
    resolve: () => void;
  } | null = null;
  let stratFovBoostDeg = 0;
  const stratStatusOut: StratosphericStatus = {
    active: true,
    phase: 'climb',
    progress: 0,
    remainingKm: 0,
    altitudeM: 0,
    labelJa: '',
    labelEn: '',
  };
  const speedLineInput: UnifiedSpeedLineInput = {
    reducedMotion: false,
    qualityTier: 3,
    stratosphericIntensity: 0,
    vehicle: 'none',
    eagleIntensity: 0,
    airliner: { speedMps: 0, sinkRateMps: 0, cruiseWarp: false, onGround: false, cockpitView: false },
    drive: { speedMps: 0, boosting: false, hoodView: false },
  };
  let lastGamepadActive = false;
  const skipStratArc = () => {
    const cur = activeStratArc;
    if (!cur) return;
    cur.elapsedSec = cur.arc.durationSec;
    cur.holding = true;
    stratFovBoostDeg = 0;
    birdWindStreaks = 0;
    post.windStreaks.value = 0;
    if (!cur.hudCleared) {
      cur.hudCleared = true;
      opts.onStratosphericTravel?.(null);
    }
    if (!cur.resolved) {
      cur.resolved = true;
      cur.resolve();
    }
  };
  const finishStratArc = (restoreOnAbort = false) => {
    const cur = activeStratArc;
    if (!cur) return;
    activeStratArc = null;
    stratEarth?.setVisible(false);
    stratFovBoostDeg = 0;
    birdWindStreaks = 0;
    post.windStreaks.value = 0;
    if (!cur.hudCleared) {
      cur.hudCleared = true;
      opts.onStratosphericTravel?.(null);
    }
    if (restoreOnAbort) {
      setNearPlane(cur.prevNear);
      updateRenderOrigin(renderOrigin, camWorldPos.x, camWorldPos.z);
      syncRenderOriginGroups();
      if (birdFlying && cur.prevRigVehicle === flightVehicle) {
        if (cur.prevRigVehicle === 'eagle') birdRig?.setVisible(true);
        else if (cur.prevRigVehicle === 'airliner') {
          airlinerRig?.setVisible(true);
          airlinerGroundShadow?.setVisible(true);
        } else if (cur.prevRigVehicle === 'cat') catRig?.setVisible(true);
        else if (cur.prevRigVehicle === 'car') driveRig?.setVisible(true);
      }
      updateZoom();
    }
    if (!cur.resolved) {
      cur.resolved = true;
      cur.resolve();
    }
  };
  const abortActiveNav = () => {
    cancelPrefetch();
    finishStratArc(true);
    if (activeNavAbort) {
      activeNavAbort.abort();
      activeNavAbort = null;
    }
  };
  const beginNavAbort = (): AbortSignal => {
    abortActiveNav();
    const ctrl = new AbortController();
    activeNavAbort = ctrl;
    return ctrl.signal;
  };
  const notifyDestinationVisible = (targetLabel: string) => {
    if (typeof document !== 'undefined') {
      document.dispatchEvent(new CustomEvent('hero:destination-visible', { detail: { target: targetLabel } }));
    }
  };
  let travelBounds:Box=[-34000,-19000,13000,20000];
  let orbitObstruction: ((x:number,z:number)=>number) | undefined;
  let orbitCanopy: ((x:number,z:number)=>number) | undefined;
  let birdBuildingHeight: ((x:number,z:number)=>number) | undefined;
  let terrainRecenter: ((c: { x: number; z: number },anchored?:boolean) => Promise<void>) | null = null;
  let terrainPrefetch: ((c: { x: number; z: number }) => void) | null = null;
  // Kyoto's terrain yields Osaka Bay to the regional ground once its patches are drawn.
  const bayHandoff = { value: 0 };
  let cancelTerrainRecenter: (() => void) | null = null;
  let ensureRegionalPhoto: ((v: HeroView) => Promise<unknown>) | null = null;
  let prefetchRegionalPhoto: ((v: HeroView) => void) | null = null;
  let ensureNearbyRegionalPhotos: ((p: { x: number; z: number }) => void) | null = null;
  let ensureCityRegion:((center:{x:number;z:number},bearing?:number)=>Promise<void>|undefined)|null=null;
  let prefetchCityRegion:((center:{x:number;z:number},target?:HeroView)=>void)|null=null;
  let plantTreesAsync: ((eye: { x: number; z: number }, bearing: number) => Promise<void>) | null = null;
  let followForest: ((eye: { x: number; z: number }, bearing: number, flight?: ForestFlightHint | boolean) => void) | null = null;
  let cancelTreePlanting: (() => void) | null = null;
  let updateGroundRelief: ((x:number,z:number) => void) | undefined;
  let updateStation: (() => void) | undefined;
  let coreRoadField: ReturnType<typeof buildRoadField> | null = null;
  let rebuildCoreRoads: (() => void) | null = null;
  let rebuildRegionRoads: (() => void) | null = null;
  let lastTrafficLights: boolean | undefined;
  let driveCars: ((dt: number) => void) | null = null;
  // Pre-allocated spatial & seasonal audio context state (zero per-frame heap allocations).
  let railFleet: LiveTrainFleet | null = null;
  let gradeCrossings: GradeCrossingTable | null = null;
  let pendingSpanPaths: TransportSpan[] | null = null;
  let audioWoodlandSampler: ((x: number, z: number) => number) | null = null;
  let audioWaterTester: ((x: number, z: number) => boolean) | null = null;
  const audioBuiltCoreBox: [number, number, number, number] = [...BUILDINGS_BOX];
  const audioBuiltRegionBox: [number, number, number, number] = [0, 0, 0, 0];
  const audioBuiltSource: BuiltOcclusionSource = {
    data: new Uint8Array(0),
    width: 0,
    height: 0,
    stride: 1,
    coreBox: audioBuiltCoreBox,
    regionBox: audioBuiltRegionBox,
    regionActive: false,
  };
  type HeroAudioController = ReturnType<typeof createHeroAudio>;
  const trafficAudioProbe: TrafficAudioProbe = createTrafficAudioProbe();
  const crossingEval: { active: boolean; intensity: number; distM: number; pan: number; crossingId: number; isTram: boolean } = {
    active: false,
    intensity: 0,
    distM: Infinity,
    pan: 0,
    crossingId: -1,
    isTram: false,
  };
  let evalCrossingFn: typeof EvaluateNearestActiveCrossingFn | null = null;
  let audioEnvCtx: AudioEnvContext | null = null;
  let updateAudioEnvContextFn: typeof UpdateAudioEnvContextFn | null = null;
  const audioCamFwd = new THREE.Vector3();
  const audioCamRight = new THREE.Vector3();
  const audioRiderHint: RiderTrainHint = { routeId: '', alongDist: 0, speedMps: 0, inTunnel: false, halfSpanM: 28 };
  const audioRiderEnv = { routeId: '', speedMps: 0, inTunnel: false };
  const audioSeasonsArg = { spring: 0, summer: 0, autumn: 0, winter: 0, freshGreen: 0 };
  const audioCarPassArg = { strength: 0, pan: 0, speedMps: 0, isBus: false };
  const audioTrainArg: {
    presence: number;
    distM: number;
    speedMps: number;
    pan: number;
    kind: 'shinkansen' | 'commuter' | 'randen';
    elevated: boolean;
    radialVel: number;
  } = { presence: 0, distM: Infinity, speedMps: 0, pan: 0, kind: 'commuter', elevated: false, radialVel: 0 };
  const audioCrossingArg = { active: false, intensity: 0, distM: Infinity, pan: 0, isTram: false };
  const audioEnvSources: AudioEnvSources = {
    camX: 0,
    camY: 0,
    camZ: 0,
    rx: 1,
    ry: 0,
    rz: 0,
    groundY: 45,
    aglM: 0,
    inKansai: true,
    latDeg: KYOTO.lat,
    nationwideUrbanDensity: null,
    waterSample: null,
    builtSource: null,
    sampleWoodland: null,
    isWater: null,
    trafficProbe: null,
    trainFleet: null,
    crossingResult: null,
    riderTrain: null,
  };
  const audioEagleArg: NonNullable<Parameters<HeroAudioController['update']>[0]['eagle']> = {
    phase: 'flying',
    speed: 0,
    vy: 0,
    bankDeg: 0,
    boostBlend: 0,
    flapPhase: 0,
    flapAmp: 0,
    diveTuck: 0,
    spreadBrake: 0,
    thermalLift: 0,
    cloudVeil: 0,
    gLoad: 1,
  };
  const audioAirlinerArg: NonNullable<Parameters<HeroAudioController['update']>[0]['airliner']> = {
    phase: 'flying',
    speed: 0,
    engineN1: 0,
    bankDeg: 0,
    spoilers: 0,
    reverser: 0,
    gearDeploy: 0,
    cameraMode: 'chase',
    stallWarning: false,
    gearWarning: false,
    cloudVeil: 0,
    gLoad: 1,
  };
  const audioFrameArg: Parameters<HeroAudioController['update']>[0] = {
    dt: 0,
    aglM: 0,
    nightFactor: 0,
    rainIntensity: 0,
    snowIntensity: 0,
    stormFlash: 0,
    urbanFactor: 0,
    forestFactor: 0,
    mountainFactor: 0,
    waterFactor: 0,
    oceanFactor: 0,
    coastSurfFactor: 0,
    lakeFactor: 0,
    alpineWindFactor: 0,
    airportFactor: 0,
    groundY: 45,
    latDeg: KYOTO.lat,
    roadProximity: 0,
    sunAltDeg: 0,
    clockHour: 12,
    seasons: audioSeasonsArg,
    carPass: audioCarPassArg,
    train: audioTrainArg,
    crossing: audioCrossingArg,
    flying: false,
    vehicle: 'eagle',
    eagle: undefined,
    airliner: undefined,
  };
  const voxelWorld: VoxelWorldRuntime = createVoxelWorldRuntime();
  let updateVoxelTerrainCamera: ((eye: THREE.Vector3) => void) | null = null;
  let updateVoxelRoads: ((eye: THREE.Vector3) => void) | null = null;
  let updateVoxelStreetProps: ((eye: THREE.Vector3) => void) | null = null;
  let updateVoxelStreetlife: ((eye: THREE.Vector3) => void) | null = null;
  let updateJpStreetKit: ((eye: THREE.Vector3) => void) | null = null;
  let updateStreetPedestrians: ((eye: THREE.Vector3, dt: number, umbrellaTarget: number, snap?: boolean) => void) | null = null;
  let updateSeasonalIllumination: ((eye: THREE.Vector3, dt: number) => void) | null = null;
  let updateSakuraGionDetails: ((eye: THREE.Vector3) => void) | null = null;
  let roadNavMod: typeof import('./road-navigation') | null = null;
  let roadAutopilotNet: import('./road-navigation').RoadAutopilotNetwork | null = null;
  let roadAutopilotCursor: import('./road-navigation').AutopilotCursor | null = null;
  let roadAutopilotPromise: Promise<{
    mod: typeof import('./road-navigation');
    net: import('./road-navigation').RoadAutopilotNetwork;
  }> | null = null;
  let ensureRoadAutopilotNet: (() => Promise<{
    mod: typeof import('./road-navigation');
    net: import('./road-navigation').RoadAutopilotNetwork;
  } | null>) | null = null;
  let disposeVoxelExtras: (() => void) | null = null;
  let disposeVoxelTerrain: (() => void) | null = null;
  let disposeVoxelForest: (() => void) | null = null;
  let restoreVoxelForest: (() => void) | null = null;
  let updateVoxelForestView: ((cam: THREE.PerspectiveCamera, flight?: ForestFlightHint | boolean) => void) | null = null;
  let warmRegionalOnInteract: (() => void) | undefined;
  let promoteViewStreaming: ((viewDef: Pick<ViewDef, 'eye' | 'bearing'>, targetCenter?: { x: number; z: number }) => void) | undefined;
  let coarseOverviewsLoaded = !coarse;
  let loadCoarseOverviews: (() => void) | undefined;
  /** Cities whose roofs and far proxies update dynamically with distance, altitude, and quality tier. */
  type ActiveCityController = NonNullable<Awaited<ReturnType<VoxelWorldRuntime['buildCityAsync']>>>;
  const cityLods = new Set<ActiveCityController>();
  const residentLods = new Set<{ updateLod(eye: { x: number; y: number; z: number }, options?: CityLodOptions): void; setReflectionMode?(active: boolean): void; setAerialTint?(tex: THREE.Texture | null, box: Box): void; setAerialCityTint?(tex: THREE.Texture | null, box: Box, uv?: Box): void }>();
  const registerResidentLod = (r: { updateLod(eye: { x: number; y: number; z: number }, options?: CityLodOptions): void; setReflectionMode?(active: boolean): void; setAerialTint?(tex: THREE.Texture | null, box: Box): void; setAerialCityTint?(tex: THREE.Texture | null, box: Box, uv?: Box): void }) => {
    residentLods.add(r);
    if (currentCoreAerialWide) r.setAerialTint?.(currentCoreAerialWide.tex, currentCoreAerialWide.box);
    if (currentCoreAerialCity) r.setAerialCityTint?.(currentCoreAerialCity.tex, currentCoreAerialCity.box, currentCoreAerialCity.uv);
  };
  const sacredLods = new Set<SacredLodController>();
  const eyeOf = (v: ViewDef) => new THREE.Vector3(v.eye.x, (groundAt ? groundAt(v.ref.x, v.ref.z) : 40) + v.above, v.eye.z);
  const currentView = (id: HeroView) => {
    const ref=VIEWS[id].ref;
    return viewBelowClouds(id,groundAt?.(ref.x,ref.z)??40,clouds.weather.base);
  };
  const landscapeCenter = (v: ViewDef) => v.orbit?.center ?? v.eye;
  const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const facadeSignTex = createFacadeSignageTexture(aniso);
  env.uSignTex.value = facadeSignTex;
  env.uSignTexOn.value = 1;
  let coreCityHeightTex: THREE.DataTexture | null = null;
  let activeRegionCityHeight: THREE.DataTexture | null = null;
  const setCityHeightUniforms = (tex: THREE.DataTexture | null, box?: Box | null, maxH = CITY_HEIGHT_MAX_M) => {
    if (tex && box && !pageHidden) {
      env.uCityHeight.value = tex;
      env.uCityHeightBox.value.set(...box);
      env.uCityHeightMaxH.value = maxH;
      env.uCityHeightOn.value = 1;
    } else {
      env.uCityHeight.value = EMPTY_CITY_HEIGHT;
      env.uCityHeightOn.value = 0;
    }
  };
  let heroOpened = false;
  let birdFlying = false;
  let airlinerLoadingItami = false;
  let upgradeOrder = 0;
  const postOpenUpgrades: { priority: number; order: number; essential?: boolean; streamKey?: StreamSurveyKey; task: () => Promise<void>; onCancel?: () => void }[] = [];
  let runningUpgrades = false;
  let postOpenCalmTimer: ReturnType<typeof setTimeout> | null = null;
  const hasRunnableUpgrade = () => postOpenUpgrades.some((u) => !birdFlying || u.essential);
  const cancelPostOpenUpgrades = () => {
    if (postOpenCalmTimer) {
      clearTimeout(postOpenCalmTimer);
      postOpenCalmTimer = null;
    }
    const cancelled = postOpenUpgrades.splice(0);
    for (const item of cancelled) {
      try { item.onCancel?.(); } catch {}
    }
  };
  const drainPostOpenUpgrades = () => {
    if (!heroOpened || runningUpgrades || pageHidden || !hasRunnableUpgrade()) return;
    if (flight || isUserDragging()) {
      if (!postOpenCalmTimer) {
        postOpenCalmTimer = setTimeout(() => {
          postOpenCalmTimer = null;
          drainPostOpenUpgrades();
        }, 220);
      }
      return;
    }
    runningUpgrades = true;
    void (async () => {
      try {
        while (postOpenUpgrades.length && !pageHidden) {
          if (flight || isUserDragging()) {
            await new Promise<void>(r => setTimeout(r, 200));
            continue;
          }
          let best = -1;
          for (let i = 0; i < postOpenUpgrades.length; i++) {
            const a = postOpenUpgrades[i];
            if (birdFlying && !a.essential) continue;
            if (best < 0) {
              best = i;
              continue;
            }
            const b = postOpenUpgrades[best];
            if (a.priority < b.priority || (a.priority === b.priority && a.order < b.order)) best = i;
          }
          if (best < 0) break;
          const next = postOpenUpgrades.splice(best, 1)[0];
          try { await next.task(); }
          catch (error) { console.warn('Background texture upgrade skipped', error); }
          if (pageHidden || !hasRunnableUpgrade()) break;
          // Give the user breathing room between post-open tasks (extra gentle while flying).
          const gapMs = birdFlying ? 120 : next.priority < 0 ? 16 : next.priority === 0 ? 40 : 80;
          await new Promise<void>(r => setTimeout(r, gapMs));
        }
      } finally {
        runningUpgrades = false;
        if (!pageHidden && hasRunnableUpgrade()) drainPostOpenUpgrades();
      }
    })();
  };
  const schedulePostOpenUpgrade = (
    task: () => Promise<void>,
    priority = 1,
    essential = false,
    onCancel?: () => void,
    streamKey?: StreamSurveyKey,
  ) => {
    if (pageHidden) {
      try { onCancel?.(); } catch {}
      return;
    }
    postOpenUpgrades.push({ priority, order: upgradeOrder++, essential, streamKey, task, onCancel });
    if (heroOpened) drainPostOpenUpgrades();
  };
  const reprioritizePostOpenUpgrade = (streamKey: StreamSurveyKey, priority: number, essential?: boolean) => {
    let changed = false;
    for (const item of postOpenUpgrades) {
      if (item.streamKey !== streamKey) continue;
      if (item.priority !== priority) {
        if (priority < item.priority) item.order = upgradeOrder++;
        item.priority = priority;
        changed = true;
      }
      const nextEssential = Boolean(essential);
      if (item.essential !== nextEssential) {
        item.essential = nextEssential;
        changed = true;
      }
    }
    if (changed && heroOpened) drainPostOpenUpgrades();
  };
  let mustPaint = false;
  let shareApplied = false;
  let shareCancelled = false;
  let pendingShareLook: { y: number; p: number; z: number } | null = null;
  let pendingShareFlightId = 0;
  let applyInitialShare = () => {};
  const loading = createHeroLoading({
    ...opts,
    onReady: () => {
      heroOpened = true;
      adaptiveQuality.holdSettle(3.0);
      if (typeof document !== 'undefined') document.dispatchEvent(new Event('hero:first-frame'));
      opts.onReady?.();
      applyInitialShare();
      // Let the browser paint the interactive first frame and settle UI controls before post-open streaming begins.
      requestAnimationFrame(() => setTimeout(drainPostOpenUpgrades, 250));
    },
  }, 100, 1);
  // A task boundary lets the intro paint and accept input without nested setTimeout(0) 4ms clamping.
  const yieldToBrowser = () => yieldFrameWork(0);

  (async () => {
    const voxel = voxelWorld;
    // Launch only opening-critical fixed-path downloads immediately at T=0 in parallel with terrain.json.
    const lite = opts.quality < 0.75;
    el.dataset.heroLite = lite ? '1' : '0';
    // Boot ALL devices on compact 1024px occlusion (184 KB, matching Wave 2 priming — avoids the 502 KB
    // mobile double-fetch and saves 319 KB on desktop boot), then upgrade Kyoto to 2048px post-open when !lite.
    const openingBuiltSize = 1024;
    const builtSize = lite ? 1024 : 2048;
    const sharePanorama = opts.initialShare?.v && (PANORAMA_VIEWS as readonly string[]).includes(opts.initialShare.v)
      ? opts.initialShare.v
      : null;
    const requestedViewId = opts.requestedOpening ?? sharePanorama;
    const tentativeViewKey: HeroView = requestedViewId && requestedViewId in VIEWS
      ? (requestedViewId as HeroView)
      : 'shogunzuka';
    const tentativePlan = openingStartupPlan(VIEWS[tentativeViewKey]);
    const openingNow = opts.now();
    const currentJstMin = jstMinutes(openingNow);
    const openingMin = opts.initialShare?.t ?? currentJstMin;
    const openingDate = opts.initialShare?.t !== undefined
      ? new Date(openingNow.getTime() + (openingMin - currentJstMin) * 60000)
      : openingNow;
    const openingSun = sunPosition(openingDate, KYOTO.lat, KYOTO.lon);
    const openingSunAltDeg = openingSun.altitude / RAD;
    const openingLook = lookAt(openingSunAltDeg, createLook());
    // Match actual seasonal sun altitude (degrees) & lookAt/starburst city-light threshold instead of fixed hours.
    const isOpeningDark = openingLook.city > 0.01 || openingSunAltDeg < 2;

    const coverageFor=(file:string, size:number = builtSize)=>loadBinary(occlusionFile(file,size)).then(
      bytes=>bytes.length===size*size?bytes:null,()=>null);
    const forestBits=(file:string,lake=false)=>loadBinary('forest-masks/'+file.replace(/\.bin$/,lake?'-lake.bin':'.bin')).catch(()=>null);
    const preuploadTexture = (tex: THREE.Texture | null | undefined) => {
      if (!tex || loading.canDraw || pageHidden || renderer.getContext()?.isContextLost?.()) return;
      const img = tex.image as { data?: unknown } | null | undefined;
      if ((tex as THREE.DataTexture).isDataTexture && img && 'data' in img && !img.data) return;
      try {
        renderer.initTexture(tex);
      } catch {
        // Fallback: Three.js uploads on first draw.
      }
    };
    const metadata = loading.track(loadJSON<TerrainMeta>('terrain.json'), 4);
    const cityRegions = loadJSON<{regions:CityRegion[]}>('regions.json')
      .catch(error=>{console.warn('Neighbouring Kyoto index unavailable',error);return {regions:[]};});

    // Prefer compact pre-baked binary woodland & biome grids (~202 KB total for central Kyoto) over the 2.15 MB legacy set.
    const loadBakedWoodland = (file: string, priority?: RequestPriority) =>
      loadBinary(file, priority)
        .then(bytes => {
          const grid = decodeWoodlandDensity(bytes);
          return { ...buildWoodlandTextureFromDensity(grid, renderer.capabilities.maxTextureSize), grid };
        })
        .catch(() => null);
    const loadBakedBiome = (file: string, priority?: RequestPriority) =>
      loadBinary(file, priority).then(decodeForestBiome).catch(() => null);

    let usedNearWoodland = tentativePlan.useNearForestGrids;
    const initialWoodlandPromise = loading.track(
      (tentativePlan.useNearForestGrids
        ? loadBakedWoodland('woodland-density-near.bin').then(r => r ?? (usedNearWoodland = false, loadBakedWoodland('woodland-density.bin')))
        : loadBakedWoodland('woodland-density.bin')),
      4,
    );
    let usedNearBiome = tentativePlan.useNearForestGrids;
    const initialBiomePromise = tentativePlan.useNearForestGrids
      ? loadBakedBiome('forest-biome-near.bin').then(b => b ?? (usedNearBiome = false, loadBakedBiome('forest-biome.bin')))
      : loadBakedBiome('forest-biome.bin');

    let nightLightsPromise: Promise<Uint8Array | null> | undefined;
    const loadNightLights = (priority?: RequestPriority) => nightLightsPromise ??= loadBinary('southern-night-lights.bin', priority).catch(error => {
      console.warn('Southern road lighting unavailable', error);
      return null;
    });
    if (isOpeningDark) void loadNightLights();

    const coreBuildings = loading.track(loadBuildings(), 8);
    const cityCoverage = coverageFor('buildings.bin', openingBuiltSize);
    const coreForestBits = forestBits('lines.bin');
    const forestTintPromise: Promise<ForestTintLayer[] | null> = loadBinary('forest-tint-kyoto.bin.gz', 'high')
      .then(decodeForestTintBinary)
      .catch(() => null);
    const maxCatalogStars = opts.quality >= 0.9 ? undefined : opts.quality >= 0.75 ? 5000 : 3200;
    let starsLoaded = false;
    const ensureStarsCatalog = (priority?: RequestPriority) => {
      if (starsLoaded) return Promise.resolve();
      starsLoaded = true;
      return loadBinary('stars.bin', priority)
        .then((bytes) => celestial.setCatalog(parseStarCatalog(bytes, SKY_RADIUS * 0.9, maxCatalogStars)))
        .catch((err) => console.warn('BSC5 star catalog unavailable; using procedural stars', err));
    };
    // Defer stars.bin (76 KB) even at night — procedural stars render cleanly on Frame 1 and upgrade post-open.
    // Defer the 156 KB Kansai-wide landmarks catalog until regional city loads; opening Kyoto building
    // exclusions use the compact 8.9 KB pre-extracted kyoto-catalog-exclusions.json subset.
    type LandmarkCatalogItem = { id: string; lon: number; lat: number; rings: Ring[] };
    let fullLandmarkCatalogPromise: Promise<LandmarkCatalogItem[]> | null = null;
    const getLandmarkCatalog = () =>
      (fullLandmarkCatalogPromise ??= kansaiJson<LandmarkCatalogItem[]>('landmarks/index.json').catch(() => []));
    const coreSacredPromise = sacredForBox(BUILDINGS_BOX).catch(error => {
      console.warn('Core sacred footprints unavailable', error);
      return [] as SacredSite[];
    });
    // Kyoto Station at every distance beyond its detail model, loaded lazily after the opening view.
    let stationDetailMod: Promise<typeof import('./station-detail')> | undefined;
    const getStationDetailModule = () => (stationDetailMod ??= import('./station-detail'));
    // A resident skyline and the corresponding detailed streets share one survey decode.
    const buildingCache=new Map<string,ReturnType<typeof loadBuildings>>();
    const loadRegionalBuildings=(region:CityRegion,priority?:RequestPriority)=>{
      const file=region.buildings.file;
      if(region.id!=='south'&&region.id!=='yamashina')return loadBuildings(region.buildings.meta,file,priority);
      let result=buildingCache.get(file);
      if(!result){
        result=loadBuildings(region.buildings.meta,file,priority).catch(error=>{buildingCache.delete(file);throw error;});
        buildingCache.set(file,result);
      }
      return result;
    };
    const fetchSurvey=(id:string,priority?:RequestPriority)=>cityRegions.then(async index=>{
      const region=index.regions.find(r=>r.id===id);
      return region?{region,buildings:await loadRegionalBuildings(region,priority)}:null;
    });
    const overviewFiles: Partial<Record<'south'|'osaka'|'north'|'tamba', Promise<Uint8Array | null>>> = {};
    const getOverviewFile = (area: 'south'|'osaka'|'north'|'tamba') =>
      overviewFiles[area] ??= loadBinary(`buildings-${area}-lod.json.gz`, 'low').catch(error => {
        console.warn(`City overview unavailable: ${area}`, error);
        return null;
      });
    const openingHour = ((openingMin / 60) % 24 + 24) % 24;
    const isOpeningMistLikely = (openingHour >= 3.8 && openingHour <= 9.0) || (openingHour >= 16.8 && openingHour <= 20.2);
    const openingSeason = opts.initialShare?.s ?? 'auto';
    const openingWeights = seasonWeights(openingSeason, lastJstMonth);
    // Gate Frame-1 snow warmup strictly on whether snowfall particles are actually visible (not clear December skies).
    const isOpeningSnowVisible = openingSeason === 'winter'
      || (openingWeights.snow >= 0.35 && clouds.weather.cover >= 0.58);
    const isOpeningDriftVisible = computeSeasonalDriftState({
      spring: openingWeights.spring,
      autumn: openingWeights.autumn,
      snow: isOpeningSnowVisible ? 1 : openingWeights.snow,
      rainIntensity: 0,
      stormIntensity: 0,
      camAgl: 120,
      tier: adaptiveQuality.tier,
      reducedMotion: Boolean(opts.reducedMotion),
    }).active;
    seasonalDriftWarmed = isOpeningDriftVisible;
    celestial.group.visible = isOpeningDark;
    snow.points.visible = isOpeningSnowVisible;
    // Smooth continuous shader warmup progress across Frame-1 passes and scene objects (weight 9 of 100).
    const reportShaderProgress = loading.trackProgress(9);
    let passDone = 0;
    let passTotal = 1;
    let warmDone = 0;
    let warmTotal = 0;
    const flushShaderProgress = () => {
      const denom = Math.max(1, passTotal + warmTotal);
      reportShaderProgress((passDone + warmDone) / denom);
    };
    const trackWarmup = (p: Promise<unknown>): Promise<unknown> => {
      warmTotal++;
      flushShaderProgress();
      return p.finally(() => {
        warmDone++;
        flushShaderProgress();
      });
    };
    // Gate Frame-1 shader compilation strictly to passes & objects actually active on Frame 1.
    // Night-only / motion-only / bird / cloudHistory / recon / region-probe shaders warm smoothly post-open.
    const openingSkyObjects: THREE.Object3D[] = [sky.mesh, clouds.mesh, cloudBlur.compositeMesh];
    if (isOpeningDark) openingSkyObjects.push(celestial.group);
    if (isOpeningSnowVisible) openingSkyObjects.push(snow.points);
    if (isOpeningDriftVisible) openingSkyObjects.push(seasonalDrift.mesh);
    const openingPassMeshes: THREE.Object3D[] = [clouds.columnMesh, clouds.columnMaxMesh];
    if (!isOpeningDark && getEffectBudget().sunRays) openingPassMeshes.push(sunRays.rayMesh);
    if (getEffectBudget().starburst) {
      openingPassMeshes.push(...(isOpeningDark ? starburst.nightWarmupMeshes : starburst.dayWarmupMeshes));
    }
    const earlyPrograms: Promise<unknown>[] = [
      ...openingSkyObjects.map((obj) => trackWarmup(prepare(obj))),
      post.preparePasses(openingPassMeshes, {
        warmVolAtmoMist: isOpeningMistLikely,
        warmVolAtmoAurora: false,
        includeBirdOverlay: false,
        onProgress: (done, total) => {
          passDone = done;
          passTotal = Math.max(1, total);
          flushShaderProgress();
        },
      }),
    ];
    // Defer all Frame-1-inactive shaders & 18-frame 3D cloud noise bake to post-open upgrades.
    schedulePostOpenUpgrade(async () => {
      await post.prepareOffscreenMeshes([cloudBlur.reconMesh]);
      cloudBlur.setAllowSubsample(true);
      await prepare(cloudHistory.compositeMesh);
      if (cloudsV2) void clouds.warmupNoise(renderer);
    }, 0);
    schedulePostOpenUpgrade(async () => {
      await post.prepareBirdOverlay();
      await warmRegionUploadProbe(renderer, camera);
    }, 0);
    schedulePostOpenUpgrade(async () => {
      const deferredSky: THREE.Object3D[] = [meteors.group];
      if (!isOpeningDark) deferredSky.push(celestial.group);
      if (!isOpeningSnowVisible) deferredSky.push(snow.points);
      if (!isOpeningDriftVisible) deferredSky.push(seasonalDrift.mesh);
      await Promise.all(deferredSky.map((o) => prepareWithPriority(o, 'idle')));
      seasonalDriftWarmed = true;
      const deferredPasses: THREE.Object3D[] = [];
      if (isOpeningDark || !getEffectBudget().sunRays) deferredPasses.push(sunRays.rayMesh);
      if (!getEffectBudget().starburst) {
        deferredPasses.push(...starburst.warmupMeshes);
      } else {
        deferredPasses.push(...(isOpeningDark ? starburst.dayWarmupMeshes : starburst.nightWarmupMeshes));
      }
      if (deferredPasses.length) await post.prepareOffscreenMeshes(deferredPasses);
    }, 1);
    schedulePostOpenUpgrade(async () => {
      await loadBirdFlightMod().catch(() => undefined);
    }, 2);
    if (!isOpeningMistLikely && volAtmo.mistWarmupMeshes.length) {
      schedulePostOpenUpgrade(async () => {
        await post.prepareOffscreenMeshes(volAtmo.mistWarmupMeshes);
      }, 2);
    }
    if (volAtmo.auroraWarmupMeshes.length) {
      schedulePostOpenUpgrade(async () => {
        await post.prepareOffscreenMeshes(volAtmo.auroraWarmupMeshes);
      }, 4);
    }
    const warmProgram = (object: THREE.Object3D) => { earlyPrograms.push(trackWarmup(prepare(object))); };
    let eastTexture: Promise<THREE.Texture> | undefined;
    let eastBackdrop: { photo: THREE.Texture; box: Box } | null = null;
    let eastPhotoUpgraded = lite;
    let applyEastBackdrop: ((photo: THREE.Texture, box: Box) => void) | undefined;
    const ensureEastBackdrop = (priority?: RequestPriority) => cityRegions.then(index => {
      const region = index.regions.find(r => r.id === 'yamashina');
      if (!region) return null;
      const progressive = !lite && !heroOpened;
      const file = lite || progressive ? region.photo.mobile.file : region.photo.file;
      eastTexture ??= loadTexture(file, aniso, priority).then(async photo => {
        await uploadLiveTexture(photo, () => true);
        eastBackdrop = { photo, box: region.photo.box };
        applyEastBackdrop?.(photo, region.photo.box);
        if (progressive && !eastPhotoUpgraded) {
          eastPhotoUpgraded = true;
          schedulePostOpenUpgrade(async () => {
            const full = await loadTexture(region.photo.file, aniso, 'low');
            await uploadLiveTexture(full, () => true);
            const prev = eastBackdrop?.photo;
            eastBackdrop = { photo: full, box: region.photo.box };
            eastTexture = Promise.resolve(full);
            applyEastBackdrop?.(full, region.photo.box);
            if (prev && prev !== full) prev.dispose();
          }, 0);
        }
        return photo;
      }).catch(error => { eastTexture = undefined; throw error; });
      return eastTexture;
    }).catch(error => { console.warn('Eastern basin imagery unavailable', error); return null; });

    const meta = await metadata;
    const fullWideFile = opts.quality >= .75 && meta.aerialWide.high ? meta.aerialWide.high.file : meta.aerialWide.file;
    const initialWideFile = meta.aerialWide.file;
    const loadedDems = new Set<DemSlot>(tentativePlan.openingDems);
    const elevation = loading.track(loadOpeningHeightfield(meta, tentativePlan.openingDems), 8);

    // Start opening imagery and Kyoto core transport downloads in parallel with elevation.
    // Keep ImageBitmaps alive until createForest() finishes CPU fallback tint sampling (when needed),
    // then release via releaseKeptImageBitmap() so non-parallel shader warmup cannot close them early.
    const widePromise = loading.track(loadTexture(initialWideFile, aniso, undefined, { keepBitmap: true }), 6);
    const fullOuterFile = lite ? 'kansai/basin-mobile.webp' : 'kansai/basin.webp';
    const initialOuterFile = 'kansai/basin-mobile.webp';
    const outerPromise = tentativePlan.loadOuterPhotoAtOpen && meta.aerialOuter
      ? loadTexture(initialOuterFile, aniso, undefined, { keepBitmap: true })
          .catch(error => { console.warn('Outer imagery unavailable; retaining Kyoto imagery', error); return null; })
      : Promise.resolve(null);
    // Always include both Arashiyama and Kamo water details so lines.length matches the
    // pre-baked public/kyoto/forest-masks/lines.bin header (avoiding a 2048x2048 Canvas2D fallback).
    const waterFiles=[...(meta.arashiyama?[meta.arashiyama.water.file]:[]),'water-kamo.json.gz'];
    const atlas=meta.aerialBasin;
    const maxTextureSize=renderer.capabilities.maxTextureSize;
    const targetBasinVariant=atlas && (opts.quality >= 0.95 && maxTextureSize >= 4096 ? atlas : opts.quality > 0.75 && maxTextureSize >= 4096 ? atlas.compact : atlas.mobile);
    const initialBasinVariant=atlas ? atlas.mobile : undefined;
    const citySheet={id:'city',box:meta.aerialCity.box,uv:[0,0,1,1] as Box};
    const basinPhoto=loading.track(initialBasinVariant
      ? loadTexture(initialBasinVariant.file,aniso,undefined,{keepBitmap:true}).then(texture=>({texture,sheets:initialBasinVariant.sheets,atlas:true})).catch(async()=>{
          return {texture:await loadTexture(meta.aerialCity.file,aniso,undefined,{keepBitmap:true}),sheets:[citySheet],atlas:false};
        })
      : loadTexture(meta.aerialCity.file,aniso,undefined,{keepBitmap:true}).then(texture=>({texture,sheets:[citySheet],atlas:false})), 6);
    const linesPromise = loading.track(withoutTunnels(loadLines(waterFiles)), 4);
    const cityData=Promise.all([basinPhoto, coreBuildings, linesPromise]);
    // Join the original promise below; attach a handler now for an early failure.
    void cityData.catch(()=>{});

    let [hf, wide, outer] = await Promise.all([elevation, widePromise, outerPromise]);
    travelBounds=hf.bounds;
    kansaiGroundAt = (x, z) => hf.height(x, z);
    groundAt = unifiedGroundAt;
    view=openingPanorama(groundAt,clouds.weather.base,opts.previousOpening??null,requestedViewId);
    VIEW=currentView(view);
    const startupPlan = openingStartupPlan(VIEW);

    // If a random opening view needed an optional DEM/photo not fetched tentatively, load only that missing piece now.
    const loadOptionalDem = async (slot: DemSlot, priority?: RequestPriority) => {
      if (loadedDems.has(slot)) return false;
      loadedDems.add(slot);
      if (slot === 'arashiyama' && meta.arashiyama) {
        const g = await loadGrid(meta.arashiyama.elevation, priority).catch(() => null);
        if (g) { hf.attachGrid('regional', new Grid(meta.arashiyama.elevation, g)); return true; }
      } else if (slot === 'outer' && meta.outer) {
        const g = await loadGrid(meta.outer, priority).catch(() => null);
        if (g) { hf.attachGrid('outer', new Grid(meta.outer, g)); return true; }
      } else if (slot === 'kameokaCampus' && meta.kameokaCampus) {
        const g = await loadGrid(meta.kameokaCampus.elevation, priority).catch(() => null);
        if (g) { hf.attachGrid('campus', new Grid(meta.kameokaCampus.elevation, g)); return true; }
      } else if (slot === 'sonobe' && meta.sonobeElevation) {
        const g = await loadGrid(meta.sonobeElevation, priority).catch(() => null);
        if (g) { hf.attachGrid('sonobe', new Grid(meta.sonobeElevation, g)); return true; }
      } else if (slot === 'nara' && meta.naraElevation) {
        const g = await loadGrid(meta.naraElevation, priority).catch(() => null);
        if (g) { hf.attachGrid('nara', new Grid(meta.naraElevation, g)); return true; }
      }
      return false;
    };
    const extraOpenJobs: Promise<unknown>[] = [];
    for (const slot of startupPlan.openingDems) {
      if (!loadedDems.has(slot)) extraOpenJobs.push(loadOptionalDem(slot));
    }
    if (startupPlan.loadOuterPhotoAtOpen && !outer && meta.aerialOuter) {
      extraOpenJobs.push(loadTexture(initialOuterFile, aniso, undefined, { keepBitmap: true }).then(tex => { outer = tex; }).catch(() => {}));
    }
    if (extraOpenJobs.length) {
      await Promise.all(extraOpenJobs);
      travelBounds = hf.bounds;
      VIEW = currentView(view);
    }

    const terrainSegments =
      adaptiveQuality.tier === 0
        ? 256
        : (coarse && adaptiveQuality.preset !== 'ultra')
          ? 320
          : opts.quality >= 0.95
            ? 512
            : opts.quality > 0.75
              ? 448
              : 384;
    const normalGrids = [meta.far, meta.near];
    if (loadedDems.has('arashiyama') && meta.arashiyama) normalGrids.push(meta.arashiyama.elevation);
    if (hf.hasOuter() && meta.outer && meta.aerialOuter) normalGrids.push(meta.outer);
    // Compute opening normal maps and the warped terrain grid together off the main thread.
    const terrainSetupPromise = initialTerrainSetup(hf, normalGrids, { center: VIEW.eye, segments: terrainSegments });
    const startupWorker = createStartupGeometryWorker(hf);

    const priorities=openingPriorities(VIEW);
    // Do NOT prefetch multi-megabyte surrounding resident surveys before Frame 1; Priority 0g streams
    // them serially after hero:ready so cold/warm startup never contends on HTTP/2 or decode CPU.
    let southSurveyPromise: ReturnType<typeof fetchSurvey> | undefined;
    const getSouthSurvey = (priority?: RequestPriority) => southSurveyPromise ??= fetchSurvey('south', priority);
    let eastSurveyPromise: ReturnType<typeof fetchSurvey> | undefined;
    const getEastSurvey = (priority?: RequestPriority) => eastSurveyPromise ??= fetchSurvey('yamashina', priority);
    let eastFillPromise: ReturnType<typeof loadBuildings> | undefined;
    const getEastFill = (priority?: RequestPriority) => eastFillPromise ??= loadBuildings('buildings-yamashina-basin.json', 'buildings-yamashina-basin.bin', priority);
    const westSurveyPromises: Partial<Record<'otokuni' | 'otokuni-tennozan', Promise<Awaited<ReturnType<typeof loadBuildings>> | null>>> = {};
    const getWestSurvey = (name: 'otokuni' | 'otokuni-tennozan', priority?: RequestPriority) =>
      westSurveyPromises[name] ??= loadBuildings(`buildings-${name}.json`, `buildings-${name}.bin`, priority).catch(error => {
        console.warn(`Western basin survey unavailable: ${name}`, error);
        return null;
      });
    const openingEastBackdrop = priorities.eastBackdrop === 'opening' ? ensureEastBackdrop() : Promise.resolve(null);
    eye.copy(eyeOf(VIEW));
    if(view!=='shogunzuka')shadow.setRegion(shadowRegion(VIEW,eye));
    campus.y = hf.height(campus.x, campus.z) + 14;
    const regions = REGIONAL_PHOTOS.flatMap((r) => {
      const m = meta[r.key];
      return m ? [{ ...r, meta: m }] : [];
    });
    const { maps, positions: initialTerrainPos } = await terrainSetupPromise;
    let appliedNightLightsBytes: Uint8Array | null = null;
    if (isOpeningDark) {
      appliedNightLightsBytes = await loadNightLights();
      if (appliedNightLightsBytes) {
        try { applySouthernNightLights(appliedNightLightsBytes, [meta.far, meta.outer], maps); }
        catch (error) { console.warn('Southern road lighting unavailable', error); }
      }
    }
    const textureFor = (grid: typeof meta.far) => normalTexture(grid, maps[grid.file]);
    const normalFar = textureFor(meta.far);
    const normalNear = textureFor(meta.near);
    const regionalNormal = loadedDems.has('arashiyama') && meta.arashiyama && maps[meta.arashiyama.elevation.file]
      ? textureFor(meta.arashiyama.elevation)
      : undefined;
    let outerNormal = outer && hf.hasOuter() && meta.outer && maps[meta.outer.file]
      ? textureFor(meta.outer)
      : undefined;
    // Drop raw DEM normal arrays from the outer async closure once uploaded into DataTextures.
    for (const k of Object.keys(maps)) delete maps[k];
    await yieldToBrowser();
    const basin=await basinPhoto;
    const terrainOpts = {
      aerialWide: wide,
      aerialWideBox: meta.aerialWide.box,
      aerialCity: basin.texture,
      sheets: basin.sheets,
      aerialCityBox: meta.aerialCity.box,
      normalFar,
      normalFarBox: meta.far.box,
      normalNear,
      normalNearBox: meta.near.box,
      regional: regionalNormal && meta.arashiyama ? {box:meta.arashiyama.box,normal:regionalNormal} : undefined,
      outer: outer && meta.outer && outerNormal ? {box:meta.outer.box,normal:outerNormal,photo:outer} : undefined,
      // The regional base is composited first; local imagery stays sharper on top.
      photos: [meta.far.box,...regions.map((r) => r.meta.box)],
    };
    const terrain = voxel.buildTerrain(env, hf, VIEW.eye, terrainOpts, terrainSegments, initialTerrainPos, {
      tier: adaptiveQuality.tier,
      coarse: coarse && adaptiveQuality.preset !== 'ultra',
      deferTerraceStart: true,
    });
    // Spread opening texture uploads incrementally across yielded boot frames instead of bursting on Frame 1.
    // Note: voxel.buildTerrain() transfers/disposes normalNear into uLocalNormals, so upload the live uniform texture.
    preuploadTexture(wide);
    preuploadTexture(basin.texture);
    preuploadTexture(outer);
    preuploadTexture(normalFar);
    preuploadTexture(terrain.uniforms.uLocalNormals.value as THREE.Texture | null);
    updateVoxelTerrainCamera = terrain.updateVoxelCamera;
    disposeVoxelTerrain = terrain.dispose;
    setVoxelTerrainTier = terrain.setQualityTier;
    setVoxelTerrainMobileSafe = terrain.setMobileSafeMode;
    setVoxelTerrainReflect = terrain.setReflectionMode;
    // Mutate the shader material's live uniform value instead of replacing the wrapper object reference.
    terrainBayHandoff = terrain.uniforms.uBayHandoff;
    terrainBayHandoff.value = bayHandoff.value;
    const regionalPhotos: (Promise<unknown> | undefined)[] = [];
    // Tennozan and Arashiyama are disjoint, so reuse one sampler to stay within
    // WebGL's minimum texture-unit limit rather than adding a fourth photo slot.
    type Sheet={photo:THREE.Texture;box:Box;raw?:boolean};
    const sharedPhoto=regions.findIndex(r=>r.key==='arashiyama');
    const higashiyamaPhoto=regions.findIndex(r=>r.key==='higashiyama');
    let higashiyamaSheet: Sheet | null = null;
    let tennozanSlot: ReturnType<typeof createSharedPhotoSlot<Sheet>> | null = null;
    const sharedSlot=meta.tennozan&&sharedPhoto>=0?(tennozanSlot=createSharedPhotoSlot<Sheet>(
      async()=>{
        const progressive=!lite&&!heroOpened;
        const photo=await loadTexture(lite||progressive?meta.tennozan!.mobile.file:meta.tennozan!.file,aniso);
        await uploadLiveTexture(photo,()=>true);
        if(progressive){
          schedulePostOpenUpgrade(async()=>{
            const full=await loadTexture(meta.tennozan!.file,aniso,'low');
            await uploadLiveTexture(full,()=>true);
            tennozanSlot?.setChosen({photo:full,box:meta.tennozan!.box});
            photo.dispose();
          },0);
        }
        return {photo,box:meta.tennozan!.box};
      },
      value=>terrain.setPhoto(sharedPhoto+1,value?.photo??null,value?.box,!!value?.raw),
      error=>console.warn('Tennozan imagery unavailable',error),
    )):null;
    const loadRegionalPhotoAt = (i: number) => {
      const r = regions[i];
      let job = regionalPhotos[i];
      if (!job) {
        const progressive = !lite && !heroOpened;
        const file = lite || progressive ? r.meta.mobile.file : r.meta.file;
        job = loadTexture(file, aniso).then(async photo => {
          await uploadLiveTexture(photo, () => true);
          if (i === sharedPhoto && sharedSlot) sharedSlot.setFallback({ photo, box: r.meta.box });
          else {
            if (i === higashiyamaPhoto) higashiyamaSheet = { photo, box: r.meta.box };
            terrain.setPhoto(i + 1, photo, r.meta.box);
            syncTerrainLiveSlots?.(camera.position.x, camera.position.z);
          }
          if (progressive) {
            schedulePostOpenUpgrade(async () => {
              const full = await loadTexture(r.meta.file, aniso, 'low');
              await uploadLiveTexture(full, () => true);
              if (i === sharedPhoto && sharedSlot) sharedSlot.setFallback({ photo: full, box: r.meta.box });
              else {
                if (i === higashiyamaPhoto) higashiyamaSheet = { photo: full, box: r.meta.box };
                terrain.setPhoto(i + 1, full, r.meta.box);
                syncTerrainLiveSlots?.(camera.position.x, camera.position.z);
              }
              photo.dispose();
            }, 0);
          }
        }).catch(error => { regionalPhotos[i] = undefined; console.warn(`${r.key} imagery unavailable`, error); });
        regionalPhotos[i] = job;
      }
      return job;
    };
    const loadViewRegionalPhotos = (v: HeroView) => {
      const pending: Promise<unknown>[] = [];
      regions.forEach((r, i) => {
        if (!r.views.includes(v)) return;
        pending.push(loadRegionalPhotoAt(i));
      });
      return Promise.all(pending);
    };
    ensureNearbyRegionalPhotos = (p) => {
      regions.forEach((r, i) => {
        const b = r.meta.box;
        const dx = Math.max(b[0] - p.x, 0, p.x - b[2]);
        const dz = Math.max(b[1] - p.z, 0, p.z - b[3]);
        if (dx * dx + dz * dz < 2800 * 2800) void loadRegionalPhotoAt(i);
      });
    };
    let localPhoto:Sheet|null=null,regionalPhoto:Sheet|null=null;
    let liveFarSheet:Sheet|null=null,liveWideSheet:Sheet|null=null,liveMidSheet:Sheet|null=null,activeRegionPhoto:Sheet|null=null;
    const closePhotos=createNearbyPhotos(
      async()=> (await loadJSON<{photos:PhotoSheet[]}>('photos-osaka.json')).photos,
      async sheet=>{
        const photo=await loadTexture(lite?sheet.mobile.file:sheet.file,aniso);
        await uploadLiveTexture(photo,()=>true);
        return {photo,box:sheet.box};
      },
      photo=>{localPhoto=photo;sharedSlot?.setOverride(regionalPhoto??localPhoto);},value=>value.photo.dispose(),
      error=>console.warn('Close transport imagery unavailable; retaining regional photo',error),
      meta.otokuni?[meta.otokuni]:[],
    );
    prefetchRegionalPhoto = v => {
      void loadViewRegionalPhotos(v);
    };
    ensureRegionalPhoto = v => {
      const pending = loadViewRegionalPhotos(v);
      sharedSlot?.select(v==='tennozan');
      return pending;
    };
    const openingRegionalPhoto = loadViewRegionalPhotos(view);
    sharedSlot?.select(view==='tennozan');
    // Queue progressive high-res base terrain upgrades in visual priority order after opening local imagery.
    if (basin.atlas && targetBasinVariant && initialBasinVariant && targetBasinVariant !== initialBasinVariant) {
      schedulePostOpenUpgrade(async () => {
        const full = await loadTexture(targetBasinVariant.file, aniso, 'low');
        await uploadLiveTexture(full, () => true);
        terrain.setAerialCity(full, targetBasinVariant.sheets);
        const cityEntry = targetBasinVariant.sheets[0];
        if (cityEntry) {
          currentCoreAerialCity = { tex: full, box: cityEntry.box, uv: cityEntry.uv };
          setCoreCityAerialCityTint?.(full, cityEntry.box, cityEntry.uv);
        }
      }, 1);
    }
    if (fullWideFile !== initialWideFile) {
      schedulePostOpenUpgrade(async () => {
        const full = await loadTexture(fullWideFile, aniso, 'low');
        await uploadLiveTexture(full, () => true);
        terrain.setAerialWide(full);
        currentCoreAerialWide = { tex: full, box: meta.aerialWide.box };
        setCoreCityAerialTint?.(full, meta.aerialWide.box);
      }, 2);
    }
    if (outer && fullOuterFile !== initialOuterFile) {
      schedulePostOpenUpgrade(async () => {
        const full = await loadTexture(fullOuterFile, aniso, 'low');
        await uploadLiveTexture(full, () => true);
        terrain.setOuterPhoto(full);
      }, 3);
    }
    const inKyoto=(p:{x:number;z:number})=>p.x>=hf.bounds[0] && p.z>=hf.bounds[1] && p.x<=hf.bounds[2] && p.z<=hf.bounds[3];
    isPointInKyotoTerrain = (x, z) => x >= hf.bounds[0] && z >= hf.bounds[1] && x <= hf.bounds[2] && z <= hf.bounds[3];
    terrainRecenter = (center,anchored=false)=>{
      if(inKyoto(center)){
        lastTerrainCenterX = center.x;
        lastTerrainCenterZ = center.z;
        return terrain.recenterAsync(center,()=>{
          const recenterAgl = Math.max(0, camera.position.y - (groundAt?.(center.x, center.z) ?? 40));
          const hardShadow = !flight && !(birdFlying && recenterAgl > 200);
          shadow.invalidate(hardShadow);
        },anchored);
      }
      terrain.cancelRecenter();
      return Promise.resolve();
    };
    terrainPrefetch = (center) => {
      if (inKyoto(center)) void terrain.prefetchAsync(center, false).catch(() => {});
    };
    cancelTerrainRecenter = terrain.cancelRecenter;
    setTerrainCacheLimit = terrain.setCacheLimit;
    terrain.setCacheLimit(getEffectBudget().terrainCacheLimit);
    addFrozen(kansaiRoot, terrain.mesh);
    // Dedicated coarse terrain shadow mesh casts sun shadows on SHADOW_LAYER; keep high-res base & terraced shell off SHADOW_LAYER.
    casts(terrain.shadowMesh);
    shadow.invalidate();
    // Compile the heavy terrain shader immediately in the background while JS builds city and forest.
    warmProgram(terrain.mesh);
    let lakeReady:Promise<boolean>|undefined;
    let biwaMesh:BiwaSurface|undefined;
    const ensureLake=()=>lakeReady??=biwaSurface(env,terrain.uniforms,(x,z)=>regional?regional.ground(x,z):hf.height(x,z)).then(async lake=>{
      biwaMesh=lake;
      const biwaBridges = await voxel.buildBiwaBridgesAsync(env);
      await Promise.all([prepare(lake),prepare(biwaBridges)]);
      addFrozen(kansaiRoot, lake, biwaBridges);
      staticCuller.register(lake);
      staticCuller.register(biwaBridges);
      waterReflection.registerWater(lake);
      return true;
    }).catch(error=>{lakeReady=undefined;console.warn('Lake survey unavailable',error);return false;});
    // Defer Lake Biwa download + shader compilation until right after hero:ready so opening never contends on it.
    let openingLake: Promise<boolean> = Promise.resolve(false);
    loading.step(10);
    await yieldToBrowser();
    const [, buildings, lines] = await cityData;
    // Start water triangulation in the background worker immediately while main thread prepares city & landmarks.
    const waterEdge = lite ? 28 : 18;
    const waterJob = startupWorker.available
      ? startupWorker.buildWater(lines, waterEdge, true, false)
          .then(bufs => {
            const w = meshFromWaterBuffers(env, terrain.uniforms, bufs);
            if (w) warmProgram(w);
            return w;
          })
          .catch(() => buildWaterAsync(env, hf, lines, terrain.uniforms, waterEdge, undefined, false, () => true))
      : null;

    let southOverviewMod: Promise<typeof import('./south-overview')> | undefined;
    const getSouthOverview = () => (southOverviewMod ??= import('./south-overview'));
    const basinLod=distantBasin(env,kansaiScene,(x,z)=>hf.height(x,z),prepare,{hasHorizonArchive:true});
    basinLodDetail = basinLod.detail;
    freezeStaticObject(basinLod.detail);
    basinLod.register(buildings);
    await yieldFrameWork(0);
    updateBasinLod=()=>{
      const far=basinLod.update(camera.position.x,camera.position.z,pxPerM);
      kyotoDetailVisible=basinLod.detail.visible;
      terrain.setDistant(far && !inKyoto(camera.position));
    };
    const channel=createKamoChannel(lines,(x,z)=>hf.height(x,z));
    const kamoMaskTex = kamoMask(channel);
    terrain.setChannel(channel, kamoMaskTex);
    preuploadTexture(kamoMaskTex);
    terrain.setRoadLines(lines);
    await yieldFrameWork(0);
    let bridgesHandle: Awaited<ReturnType<typeof voxel.buildBridgesAsync>> | null = null;
    let bridgesDone = false;
    const mountBridgesAsync = async () => {
      if (bridgesHandle) return bridgesHandle;
      const built = await voxel.buildBridgesAsync(env, hf, lines, channel);
      bridgesHandle = built;
      releaseObjectGeometriesOnUpload(built.mesh);
      addFrozen(basinLod.detail, built.mesh);
      casts(built.mesh);
      shadow.invalidate();
      if (loading.canDraw) await prepare(built.mesh);
      else warmProgram(built.mesh);
      bridgesDone = true;
      return built;
    };
    // At night, build bridges pre-ready so street lamps align to bridge decks on Frame 1; in daytime, defer to Priority -1.
    const openedBridges = isOpeningDark ? await mountBridgesAsync() : null;
    const openingLampsJob = isOpeningDark && startupWorker.available
      ? startupWorker.buildLamps(lines, opts.quality, openedBridges?.bridges ?? []).catch(() => null)
      : null;
    await yieldToBrowser();
    const streetGround=Object.create(hf) as Heightfield;
    streetGround.height=(x:number,z:number)=>bridgesHandle?bridgesHandle.heightAt(x,z):hf.height(x,z);
    let spans: Awaited<ReturnType<typeof voxel.buildTransportSpans>> | null = null;
    const roadHeight=(x:number,z:number,dx:number,dz:number)=>{
      const mapped=spans?.heightAt(x,z,dx,dz)??-Infinity;
      return Math.max(mapped,bridgesHandle?bridgesHandle.deckAt(x,z,dx,dz):-Infinity);
    };
    coreRoadHeightFn = roadHeight;
    coreBridgeHeightFn = (x: number, z: number) => (bridgesHandle ? bridgesHandle.deckAt(x, z) : -Infinity);
    let activeWoodlandRaster: { texture: THREE.DataTexture; box: Box; sample: (x: number, z: number) => number; grid?: ReturnType<typeof decodeWoodlandDensity> } | null = await initialWoodlandPromise;
    let activeForestBiome: ForestBiome | null = await initialBiomePromise;
    let hadCover = Boolean(activeWoodlandRaster);
    if (!activeWoodlandRaster) {
      // Fallback to legacy runtime polygon + tree-cover rasterization only if pre-baked binary grids are absent.
      const [woodlandBytes, cover] = await Promise.all([
        loadBinary('woodland.json.gz'),
        loadBinary('tree-cover.bin').then(async (b) => (await import('./tree-cover')).decodeTreeCover(b)).catch(() => null),
      ]);
      hadCover = Boolean(cover);
      const woodlandData = JSON.parse(new TextDecoder().decode(woodlandBytes)) as {polygons: Woodland[]};
      activeWoodlandRaster = await buildWoodlandTextureAsync(woodlandData.polygons, meta.aerialWide.box, cover, renderer.capabilities.maxTextureSize);
      if (cover) (cover as { cells: Uint8Array }).cells = new Uint8Array(0);
      woodlandData.polygons.length = 0;
      usedNearWoodland = false;
    }
    terrain.setWoodland(activeWoodlandRaster.texture, activeWoodlandRaster.box);
    preuploadTexture(activeWoodlandRaster.texture);
    let kiyomizuBeamMounted = false;
    const mountKiyomizuBeam = async () => {
      if (kiyomizuBeamMounted) return;
      kiyomizuBeamMounted = true;
      const { buildKiyomizuBeam } = await import('./kiyomizu-beam');
      const kiyomizuBeam = buildKiyomizuBeam(env,(x,z)=>hf.height(x,z));
      addFrozen(kansaiRoot, kiyomizuBeam);
      if (loading.canDraw) await prepare(kiyomizuBeam);
      else warmProgram(kiyomizuBeam);
    };
    if (isOpeningDark) await mountKiyomizuBeam();
    loading.step(4);
    const kawaramachi = kawaramachiFacades(buildings,hf,{dressedOnly:true});
    await yieldFrameWork(0);
    const gion = gionStreetscape(buildings,hf,{dressedOnly:true});
    const katsura=katsuraStation(buildings.polys,(x,z)=>hf.height(x,z));
    await yieldFrameWork(0);
    // Skip Kawaramachi/Gion thin facade strips so they don't z-fight voxel-buildings.ts; keep dressed set.
    const deferredLandmarkParts = [...katsura.parts];
    const landmarks = await voxel.buildOpeningLandmarksAsync(env, hf, { loadBinary });
    // Keep position/index buffers intact until Priority 0 extracts voxel colliders, releasing normal/color/aVoxel on upload.
    releaseObjectGeometriesOnUpload(landmarks.mesh, { keep: ['position', 'index'] });
    loading.step(6);
    // Non-bespoke catalog landmarks (10 Kyoto GLBs, Osaka Castle, Umeda Sky, etc.) also replace generic buildings.
    // Keep station-district & bespoke Kyoto compounds out so Kyoto Station's fallback set stays intact.
    const bespokeKyotoCatalog = new Set([
      'station-district', 'kyotoTower', 'toji', 'tojiKondo', 'tojiKodo', 'tojiJikido', 'yasaka', 'kiyomizu',
      'heianTorii', 'heianShrine', 'goldenPavilion', 'shishinden', 'ryoanji', 'kiyomizuHall', 'togetsukyo',
      'imperial-palace', 'nijo-castle', 'byodoin', 'inari',
    ]);
    const buildCatalogMatcher = (items: readonly LandmarkCatalogItem[]) => {
      const entries = items
        .filter(r => !bespokeKyotoCatalog.has(r.id) && r.rings.length > 0)
        .map(r => {
          let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
          for (const ring of r.rings) {
            for (const [lon, lat] of ring) {
              const p = toLocal(lat, lon);
              if (p.x < minX) minX = p.x;
              if (p.x > maxX) maxX = p.x;
              if (p.z < minZ) minZ = p.z;
              if (p.z > maxZ) maxZ = p.z;
            }
          }
          return { minX, minZ, maxX, maxZ, rings: r.rings };
        });
      return (box: Box) => {
        const local = entries.filter(
          e => e.maxX >= box[0] - 50 && e.minX <= box[2] + 50 && e.maxZ >= box[1] - 50 && e.minZ <= box[3] + 50,
        );
        if (local.length === 0) return () => false;
        return (x: number, z: number) => {
          for (let i = 0; i < local.length; i++) {
            const e = local[i];
            if (x < e.minX || x > e.maxX || z < e.minZ || z > e.maxZ) continue;
            const { lat, lon } = fromLocal(x, z);
            if (e.rings.some(ring => inRing([lon, lat], ring))) return true;
          }
          return false;
        };
      };
    };
    const isSiteInCatalog = (items: readonly LandmarkCatalogItem[], s: SacredSite) => items.some(r =>
      Math.abs(r.lon - s.lon) < 0.008 && Math.abs(r.lat - s.lat) < 0.007 && r.rings.some(ring => inRing([s.lon, s.lat], ring)),
    );
    const openingKyotoCatalog = kyotoCatalogExclusions as unknown as readonly LandmarkCatalogItem[];
    const isCoreCatalogLandmark = (s: SacredSite) => isSiteInCatalog(openingKyotoCatalog, s);
    const coreCatalogMatcher = buildCatalogMatcher(openingKyotoCatalog);
    let regionalCatalogReady: Promise<{
      catalogBuildingMatcher: (box: Box) => (x: number, z: number) => boolean;
      isCatalogLandmark: (s: SacredSite) => boolean;
    }> | null = null;
    const getRegionalCatalogHelpers = () => (regionalCatalogReady ??= getLandmarkCatalog().then((items) => ({
      catalogBuildingMatcher: buildCatalogMatcher(items),
      isCatalogLandmark: (s: SacredSite) => isSiteInCatalog(items, s),
    })));
    const polyOverlapsFn = (ring: Float32Array, fn: (x: number, z: number) => boolean) => {
      const len = ring.length;
      if (len < 2) return false;
      let sx = 0, sz = 0;
      for (let i = 0; i < len; i += 2) {
        const x = ring[i], z = ring[i + 1];
        sx += x; sz += z;
        if (fn(x, z)) return true;
        const j = i + 2 < len ? i + 2 : 0;
        if (fn((x + ring[j]) * 0.5, (z + ring[j + 1]) * 0.5)) return true;
      }
      return fn(sx / (len * 0.5), sz / (len * 0.5));
    };
    const sacredOverlapsRect = (s: SacredSite, minX: number, minZ: number, maxX: number, maxZ: number) => {
      const c = Math.abs(Math.cos(s.angle)), sn = Math.abs(Math.sin(s.angle));
      const hx = s.w * 0.5 * c + s.d * 0.5 * sn;
      const hz = s.w * 0.5 * sn + s.d * 0.5 * c;
      return s.x + hx >= minX && s.x - hx <= maxX && s.z + hz >= minZ && s.z - hz <= maxZ;
    };
    const hojo = landmarks.positions.ryoanji;
    const hojoBox: Box = [hojo.x - 14.5, hojo.z - 15.5, hojo.x + 14.5, hojo.z + 10.5];
    const replacements = [
      { p: landmarks.positions.kyotoTower, w: 52, d: 40 },
      { p: landmarks.positions.goldenPavilion, w: 25, d: 25 },
      { p: landmarks.positions.kiyomizuHall, w: 40, d: 48 },
      { p: landmarks.positions.kiyomizu, w: 22, d: 22 },
      { p: landmarks.positions.toji, w: 20, d: 20 },
      { p: landmarks.positions.yasaka, w: 16, d: 16 },
      { p: landmarks.positions.heianTorii, w: 34, d: 10 },
      { p: landmarks.positions.ryoanji, w: 29, d: 30 },
      { p: landmarks.positions.tojiKondo, w: 47, d: 32 },
      { p: landmarks.positions.tojiKodo, w: 48, d: 29 },
      { p: landmarks.positions.tojiJikido, w: 42, d: 33 },
      { p: { x: 2095.62, z: -1314.07 }, w: 28, d: 17 },
      // Exclude stray Fushimi Inari boxes overlapping naihaiden and okusha.
      { p: { x: 1241, z: 4023 }, w: 8, d: 8 },
      { p: { x: 1465, z: 4123 }, w: 8, d: 8 },
    ].filter((r): r is { p: { x: number; z: number }; w: number; d: number } => Boolean(r.p));
    // Actual Heian Shrine precinct bounds (clears east/west corridors Poly[12434]/Poly[12439] and north eave boxes).
    const inHeianCompound = (x: number, z: number) => x >= 2024 && x <= 2209 && z >= -1493 && z <= -1278;
    // Exclude stray boxes clipping Nijo Castle east Honmaru.
    const inNijoHonmaruClip = (x: number, z: number) => x >= -1042 && x <= -1026 && z >= -1198 && z <= -1168;
    // Exclude 4 unmatched buildings.bin boxes sitting inside Kyoto Station tracks/concourse.
    const inKyotoStationStrayBox = (x: number, z: number) => x >= -315 && x <= -15 && z >= 1912 && z <= 1942;
    const replaced = (x: number, z: number) =>
      replacesInari(x, z) ||
      replacesNijoBox(x, z) ||
      inHeianCompound(x, z) ||
      inNijoHonmaruClip(x, z) ||
      replacements.some(({ p, w, d }) => Math.abs(x - p.x) < w / 2 && Math.abs(z - p.z) < d / 2);
    const sacredExcludedCore = (s: SacredSite) => {
      if (replaced(s.x, s.z) || isCoreCatalogLandmark(s) || replacesByodoin(s.x, s.z)) return true;
      // Exclude oversized sacred halls whose rotated AABB overlaps Ryoan-ji's Hojo/rock garden or bespoke footprints.
      if (sacredOverlapsRect(s, hojoBox[0], hojoBox[1], hojoBox[2], hojo.z + 22)) return true;
      if (replacements.some(({ p, w, d }) => sacredOverlapsRect(s, p.x - w / 2, p.z - d / 2, p.x + w / 2, p.z + d / 2))) return true;
      // Keep hand-modeled Kyoto compounds (Heian, Imperial Palace, Nijo including southwestTurret, pagodas) intact.
      if (s.x >= 2015 && s.x <= 2210 && s.z >= -1495 && s.z <= -1275) return true;
      if (s.x >= 125 && s.x <= 395 && s.z >= -2638 && s.z <= -2175) return true;
      if (s.x >= -1270 && s.x <= -510 && s.z >= -1460 && s.z <= -870) return true;
      for (const id of ['toji', 'yasaka', 'kiyomizu', 'heianTorii'] as const) {
        const p = landmarks.positions[id];
        if (p && Math.hypot(s.x - p.x, s.z - p.z) < 28) return true;
      }
      return false;
    };
    const coreSacred = (await coreSacredPromise).filter(s => !sacredExcludedCore(s));
    const replacesCoreSacred = sacredMatcher(coreSacred);
    const replacesCoreCatalog = coreCatalogMatcher(BUILDINGS_BOX);
    const filteredCorePolys: typeof buildings.polys = [];
    const stationExcludedPolys: typeof buildings.polys = [];
    const thinCoreForLite = lite || adaptiveQuality.tier === 0;
    {
      let sliceStart = performance.now();
      const rawPolys = buildings.polys;
      for (let i = 0; i < rawPolys.length; i++) {
        const p = rawPolys[i];
        if (replacesKyotoStation(p.ring)) stationExcludedPolys.push(p);
        if (!katsura.replaced.has(p) && !replacesHeianFootprint(p.ring) && !replacesNijoFootprint(p.ring)) {
          const cutPolys = buildingCutout(p, hojoBox, (x, z) => hf.height(x, z));
          for (let j = 0; j < cutPolys.length; j++) {
            const cp = cutPolys[j];
            let x = 0, z = 0, minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
            for (let k = 0; k < cp.ring.length; k += 2) {
              const rx = cp.ring[k], rz = cp.ring[k + 1];
              x += rx; z += rz;
              if (rx < minX) minX = rx;
              if (rx > maxX) maxX = rx;
              if (rz < minZ) minZ = rz;
              if (rz > maxZ) maxZ = rz;
            }
            const cx = x / (cp.ring.length / 2), cz = z / (cp.ring.length / 2);
            if (thinCoreForLite && cp.h <= 8 && (maxX - minX) * (maxZ - minZ) < 95 && Math.hypot(cx - VIEW.eye.x, cz - VIEW.eye.z) > 1500) {
              continue;
            }
            if (!replaced(cx, cz) && !polyOverlapsFn(cp.ring, replacesCoreSacred) && !polyOverlapsFn(cp.ring, replacesCoreCatalog)) {
              filteredCorePolys.push(cp);
            }
          }
        }
        if ((i & 255) === 255 && performance.now() - sliceStart >= 3) {
          await yieldFrameWork(performance.now() - sliceStart);
          sliceStart = performance.now();
        }
      }
    }
    const modeledBuildings = {
      ...buildings,
      polys: filteredCorePolys,
    };
    katsura.replaced.clear();
    await yieldToBrowser();
    const stationExcludedSet = new Set([
      ...stationMatches.boxes.map(([i]) => buildings.boxes[i]),
      ...stationMatches.polys.map(([i]) => buildings.polys[i]),
      ...stationExcludedPolys,
    ]);
    const skipCoreSacredAtBoot = adaptiveQuality.tier === 0 || (coarse && adaptiveQuality.preset !== 'ultra');
    const cityKeep = (b: typeof buildings.boxes[number]) =>
      !replaced(b.x, b.z) &&
      !inKyotoStationStrayBox(b.x, b.z) &&
      (skipCoreSacredAtBoot || !replacesCoreSacred(b.x, b.z)) &&
      !replacesCoreCatalog(b.x, b.z) &&
      (!thinCoreForLite || b.w * b.d > 90 || b.h > 12 || Math.hypot(b.x - VIEW.eye.x, b.z - VIEW.eye.z) < 1800 || Math.hypot(b.x - campus.x, b.z - campus.z) < 1000);
    let cityProgressAwarded = 0;
    const reportCityProgress = (fraction: number) => {
      const target = Math.min(14, Math.floor(Math.max(0, Math.min(1, fraction)) * 14));
      if (target > cityProgressAwarded) {
        loading.step(target - cityProgressAwarded);
        cityProgressAwarded = target;
      }
    };
    // Kick off off-thread voxel city worker in parallel with building mask and forest setup.
    // Precompile ONLY steady opaque city materials pre-ready (2 progs vs 5); fade/detail compile post-open.
    let earlyCityStreetPrograms: Promise<unknown> | null = null;
    const cityPromise = voxel.buildCityAsync(
      env,
      hf,
      modeledBuildings,
      cityKeep,
      opts.quality,
      () => true,
      (b) => kawaramachi.dressed.has(b) || gion.dressed.has(b),
      undefined,
      stationExcludedSet,
      true,
      reportCityProgress,
      { disableDetailStore: lite || adaptiveQuality.tier <= 1, deferFadeUntilEnabled: true },
    ).then((built) => {
      if (built) {
        warmProgram(built.group);
        if (built.overview) warmProgram(built.overview);
        earlyCityStreetPrograms = trackWarmup(prepareCityMaterials(built.steadyMaterials, prepare));
      }
      return built;
    });
    // Defer procedural sacred temple/shrine meshes (78 KB lazy chunk) until Priority -1 right after hero:ready;
    // iconic temples (Kiyomizu, Yasaka, Heian, Toji, Kinkaku, Ryoanji, Inari) already ship in voxel-landmarks-opening.vxb.gz.
    const mountCoreSacredAsync = async () => {
      if (!coreSacred.length) return;
      const sacredLod = await prepareSteps(
        await voxel.buildSacredLodStepsAsync(coreSacred, (x, z) => hf.height(x, z), env, {
          lazyNear: true,
          onNearMeshCreated: (nearMesh) => {
            releaseObjectGeometriesOnUpload(nearMesh);
            freezeStaticObject(nearMesh);
          },
        }),
        () => yieldFrameWork(0),
      );
      const sacredBlocks = sacredLod.group;
      if (sacredBlocks.children.length) {
        sacredBlocks.name = 'kyoto-sacred-buildings';
        releaseObjectGeometriesOnUpload(sacredBlocks);
        addFrozen(basinLod.detail, sacredBlocks);
        await prepare(sacredBlocks);
        sacredLod.updateLod(camera.position, { tier: adaptiveQuality.tier, focalPixels: pxPerM, groundY: hf.height(camera.position.x, camera.position.z) });
        sacredLods.add(sacredLod);
        shadow.invalidate(false);
        mustPaint = true;
      }
    };
    warmProgram(landmarks.mesh);
    await yieldToBrowser();
    const coverage = await cityCoverage;
    let coreBuilt = coverage ? occlusionTexture(coverage, openingBuiltSize) : buildOcclusion(buildings, BUILDINGS_BOX, openingBuiltSize);
    const setBuiltUniforms = (tex: THREE.Texture, regionBox?: Box | null) => {
      const texW = (tex.image as { width?: number } | undefined)?.width || openingBuiltSize;
      env.uBuilt.value = tex;
      env.uBuiltBox.value.set(...BUILDINGS_BOX);
      env.uBuiltTexel.value = (BUILDINGS_BOX[2] - BUILDINGS_BOX[0]) / texW;
      env.uBuiltOn.value = 1;
      if (regionBox) {
        env.uRegionBuiltBox.value.set(...regionBox);
        env.uRegionBuiltTexel.value = (regionBox[2] - regionBox[0]) / texW;
      } else {
        env.uRegionBuiltTexel.value = 0;
      }
    };
    preuploadTexture(coreBuilt);
    setBuiltUniforms(coreBuilt, null);
    if (!pageHidden) {
      const cityHeightRaw = buildCityHeightmap(buildings, BUILDINGS_BOX, 512, CITY_HEIGHT_MAX_M, {
        sanitizeWoodenSpikes: true,
      });
      coreCityHeightTex = cityHeightmapTexture(cityHeightRaw, 512);
      preuploadTexture(coreCityHeightTex);
      setCityHeightUniforms(coreCityHeightTex, BUILDINGS_BOX, CITY_HEIGHT_MAX_M);
    }
    const buildingsMask = await createBuildingMaskAsync(buildings.boxes, buildings.polys);
    const exactBuildingFootprint = createExactBuildingFootprintFromCsr(buildingsMask.toCsr(), 0.25);
    loading.step(3);
    let outerExcluded:(x:number,z:number)=>boolean=()=>false;
    // Defer core Kyoto collider indexing until Priority 0 (time-sliced async), with an instant sync guard
    // (`ensureCoreColliders`) if Bird Flight or Free Explore is entered before Priority 0 completes.
    let coreCollidersState: 'pending' | 'running' | 'done' = 'pending';
    const isCoreCollidersDone = () => coreCollidersState === 'done';
    let openingLandmarksColliderDone = false;
    let coreSacredColliderDone = false;
    let colliderBoxes: typeof buildings.boxes | null = buildings.boxes;
    let colliderPolys: typeof modeledBuildings.polys | null = modeledBuildings.polys;
    let colliderSacredSites: SacredSite[] | null = coreSacred;
    let vPropsColliderReady = false;
    let streetlifeColliderReady = false;
    const clearCoreColliderBuffers = () => {
      if (colliderBoxes) { colliderBoxes.length = 0; colliderBoxes = null; }
      if (colliderPolys) { colliderPolys.length = 0; colliderPolys = null; }
      colliderSacredSites = null;
      stationExcludedSet.clear();
    };
    const maybeClearCoreColliderBuffers = () => {
      if (coreCollidersState !== 'done' || !vPropsColliderReady || !streetlifeColliderReady) return;
      clearCoreColliderBuffers();
    };
    const openingLandmarkExcludePoint = (x: number, z: number) => {
      const towerPos = landmarks.positions.kyotoTower;
      const toriiPos = landmarks.positions.heianTorii;
      return (
        (Boolean(towerPos) && Math.hypot(x - towerPos.x, z - towerPos.z) < 30) ||
        (Boolean(toriiPos) && Math.hypot(x - toriiPos.x, z - toriiPos.z) < 22)
      );
    };
    const registerOpeningLandmarkCollidersAsync = async (collider: BuildingColliderWorld) => {
      if (openingLandmarksColliderDone) return;
      const towerPos = landmarks.positions.kyotoTower;
      const toriiPos = landmarks.positions.heianTorii;
      const { extractMeshVoxelCollidersAsync, kyotoTowerColliders, heianToriiColliders } = await getColliderExtract();
      const meshPrims = await extractMeshVoxelCollidersAsync(landmarks.mesh, {
        cellXZ: 5,
        cellY: 5,
        excludePoint: openingLandmarkExcludePoint,
      });
      if (openingLandmarksColliderDone) return;
      openingLandmarksColliderDone = true;
      const openingPrimitives: ColliderPrimitive[] = [
        ...(towerPos ? kyotoTowerColliders(towerPos) : []),
        ...(toriiPos ? heianToriiColliders(toriiPos) : []),
        ...meshPrims,
      ];
      collider.registerPrimitiveSource('kyoto-landmarks-opening', openingPrimitives);
      releaseDeferredColliderGeometry(landmarks.mesh);
    };
    const registerCoreSacredCollidersAsync = async (collider: BuildingColliderWorld) => {
      if (coreSacredColliderDone) return;
      coreSacredColliderDone = true;
      if (!skipCoreSacredAtBoot && colliderSacredSites?.length) {
        const { sacredBuildingColliders } = await getColliderExtract();
        collider.registerPrimitiveSource(
          'kyoto-core-sacred',
          sacredBuildingColliders(colliderSacredSites, (x, z) => hf.height(x, z)),
        );
      }
      colliderSacredSites = null;
    };
    const coreColliderOptions = {
      boxFilter: (b: typeof buildings.boxes[number]) => cityKeep(b) && !stationExcludedSet.has(b),
      polyFilter: (p: typeof modeledBuildings.polys[number]) => !stationExcludedSet.has(p),
    };
    let coreCollidersPromise: Promise<void> | null = null;
    const registerCoreCollidersAsync = (): Promise<void> => {
      if (coreCollidersState === 'done') return Promise.resolve();
      if (coreCollidersPromise) return coreCollidersPromise;
      coreCollidersState = 'running';
      coreCollidersPromise = (async () => {
        try {
          const collider = await getBuildingColliderAsync();
          // Register initial fallback bounding mass for Kyoto Station until the surveyed model overwrites it.
          if (!stationFar && !stationDetail) {
            const stY = hf.height(STATION_CENTER.x, STATION_CENTER.z);
            collider.registerPrimitiveSource('kyoto-station', [
              {
                kind: 'aabb',
                minX: STATION_CENTER.x - 108,
                maxX: STATION_CENTER.x + 108,
                minZ: STATION_CENTER.z - 42,
                maxZ: STATION_CENTER.z + 42,
                minY: stY - 2,
                maxY: stY + 56,
              },
            ]);
          }
          await nextAnimationFrame();
          if (isCoreCollidersDone()) return;
          await registerOpeningLandmarkCollidersAsync(collider);
          await nextAnimationFrame();
          if (isCoreCollidersDone()) return;
          await registerCoreSacredCollidersAsync(collider);
          await nextAnimationFrame();
          if (isCoreCollidersDone() || !colliderBoxes || !colliderPolys) return;
          const boxes = colliderBoxes;
          const polys = colliderPolys;
          await collider.registerBoxGridSourceWorkerAsync(
            'kyoto-core',
            BUILDINGS_BOX,
            boxes,
            polys,
            hf,
            coreColliderOptions,
            () => yieldFrameWork(3),
          );
          if (isCoreCollidersDone()) return;
          coreCollidersState = 'done';
          maybeClearCoreColliderBuffers();
          nationwide?.landmarks.setCollider(collider);
        } catch (err) {
          coreCollidersState = 'pending';
          coreCollidersPromise = null;
          console.warn('Core Kyoto collider worker unavailable', err);
        }
      })();
      return coreCollidersPromise;
    };
    ensureCoreCollidersAsync = registerCoreCollidersAsync;
    birdBuildingHeight = (x, z) => {
      const roof = buildingCollider?.roofHeightAt(x, z, 0.75) ?? null;
      if (roof !== null) {
        const g = groundAt ? groundAt(x, z) : hf.height(x, z);
        return Math.max(0, roof - g);
      }
      return outerExcluded(x, z) ? 18 : 0;
    };
    const forestMaskBox=regions.reduce<Box>((a,{meta:{box:b}})=>[Math.min(a[0],b[0]),Math.min(a[1],b[1]),
      Math.max(a[2],b[2]),Math.max(a[3],b[3])],BUILDINGS_BOX);
    const bakedCoreForestBits = await coreForestBits;
    const roadsAndWater = infrastructureMask(lines, forestMaskBox, bakedCoreForestBits);
    const validBakedForestBits = Boolean(
      bakedCoreForestBits &&
      bakedCoreForestBits.length === 4 + (2048 * 2048) / 8 &&
      new DataView(bakedCoreForestBits.buffer, bakedCoreForestBits.byteOffset, 4).getUint32(0, true) === lines.length,
    );
    await yieldToBrowser();
    const mountBonfires = async () => {
      if (bonfirePoints) return;
      const bonfires = buildDaimonji(env,hf);
      pointLayers.push(bonfires.uniforms);
      bonfirePoints = bonfires.points;
      bonfirePoints.visible = renderOrigin.inKansai && env.uCity.value > 0.01;
      addFrozen(kansaiRoot, bonfirePoints);
      if (loading.canDraw) {
        updatePointScale();
        await prepare(bonfirePoints);
      } else {
        warmProgram(bonfirePoints);
      }
    };
    if (isOpeningDark) await mountBonfires();
    // the water mask is too coarse for garden islands, so they are tested on their outlines
    const islandRings = lines.filter((f) => f.kind === LINE.waterHole).map((f) => f.pts);
    const island = islandMask(islandRings);
    const garden=landmarks.positions.ryoanji;
    const rockGarden=(x:number,z:number)=>Math.abs(x-garden.x)<14 && z-garden.z>10 && z-garden.z<22;
    const waterArea=islandMask(lines.filter(f=>f.kind===LINE.water).map(f=>f.pts));
    const cherries=[...philosopherCherries((x,z)=>hf.height(x,z),(x,z)=>buildingsMask(x,z)||waterArea(x,z)),
      ...kamoCherries(channel,(x,z)=>hf.height(x,z),(x,z)=>buildingsMask(x,z)||waterArea(x,z),
        (x,z)=>roadsAndWater(x,z)&&!waterArea(x,z))];
    let cultivated:((x:number,z:number)=>boolean)|undefined;
    const forestTerrain={
      get bounds(){return regional?.bounds??hf.bounds;},
      height:(x:number,z:number)=>regional?regional.ground(x,z):hf.height(x,z),
      normal:hf.normal.bind(hf),
    };
    const forestPhotoMaxW = !hadCover && opts.quality > 0.75 ? 1024 : 512;
    const bakedForestTint = await forestTintPromise;
    const hasBakedOuterTint = Boolean(bakedForestTint && bakedForestTint.length >= 3);
    let forestPhotos: ({ pixels: Uint8Array; width: number; height: number; box: Box } | { photo: HTMLImageElement; box: Box; uv?: Box })[];
    if (bakedForestTint && bakedForestTint.length > 0) {
      // Pre-baked compact aerial tint map (~97 KB) eliminates synchronous GPU gl.readPixels stalls during startup.
      forestPhotos = bakedForestTint;
    } else {
      const rawForestPhotos: { texture: THREE.Texture; box: Box; uv?: Box }[] = [
        { texture: basin.texture, box: meta.aerialCity.box, uv: basin.sheets[0].uv },
        { texture: wide, box: meta.aerialWide.box },
        ...(outer && meta.aerialOuter ? [{ texture: outer, box: meta.aerialOuter.box }] : []),
      ];
      const compressedIndices: number[] = [];
      const compressedRequests: { texture: THREE.CompressedTexture; uv?: Box; maxWidth: number }[] = [];
      rawForestPhotos.forEach((entry, idx) => {
        if ((entry.texture as { isCompressedTexture?: boolean }).isCompressedTexture) {
          compressedIndices.push(idx);
          compressedRequests.push({ texture: entry.texture as THREE.CompressedTexture, uv: entry.uv, maxWidth: forestPhotoMaxW });
        }
      });
      const sampledBatch = compressedRequests.length ? sampleCompressedTextureBatch(renderer, compressedRequests) : [];
      const sampledByIndex = new Map(compressedIndices.map((idx, i) => [idx, sampledBatch[i]]));
      forestPhotos = rawForestPhotos.map((entry, idx) => {
        const sampled = sampledByIndex.get(idx);
        if (sampled) return { pixels: sampled.pixels, width: sampled.width, height: sampled.height, box: entry.box };
        return { photo: entry.texture.image as HTMLImageElement, box: entry.box, ...(entry.uv ? { uv: entry.uv } : {}) };
      });
    }
    let landmarkTreeExclusionFn: ((x: number, z: number) => boolean) | null = null;
    const sampleWoodlandCoverageRaw = (x: number, z: number) => {
      const b = activeWoodlandRaster!.box;
      if (x >= b[0] && x < b[2] && z >= b[1] && z < b[3]) {
        const w = activeWoodlandRaster!.sample(x, z);
        if (w > 0) return w;
        return (x >= BUILDINGS_BOX[0] && x <= BUILDINGS_BOX[2] && z >= BUILDINGS_BOX[1] && z <= BUILDINGS_BOX[3] && island(x, z)) ? 1 : 0;
      }
      return regional?.canopy(x, z) ?? 0;
    };
    const sampleWoodlandCoverage = (x: number, z: number) => {
      const b = activeWoodlandRaster!.box;
      if (x >= b[0] && x < b[2] && z >= b[1] && z < b[3]) {
        const w = activeWoodlandRaster!.sample(x, z);
        if (w > 0) return w;
        return (x >= BUILDINGS_BOX[0] && x <= BUILDINGS_BOX[2] && z >= BUILDINGS_BOX[1] && z <= BUILDINGS_BOX[3] && island(x, z)) ? 1 : 0;
      }
      if (!regional) return 0;
      // Never plant distant regional forest trees over terrain patches that have not mounted yet
      // (prevents floating L5/L6 trees in empty sky beyond Kyoto's loaded DEM rim).
      if (!isPointInKyotoTerrain(x, z) && !regional.isPatchMounted(x, z)) return 0;
      return regional.canopy(x, z);
    };
    audioWoodlandSampler = sampleWoodlandCoverageRaw;
    audioWaterTester = (x, z) => waterArea(x, z) || channel.contains(x, z);
    const forestExcluded = (x: number, z: number) => (roadsAndWater(x,z) && !island(x,z)) || buildingsMask(x,z) || outerExcluded(x,z) || !!cultivated?.(x,z) ||
      fireClearing(x,z) || rockGarden(x,z) || inariClearing(x,z) || replacesByodoin(x,z) || todaijiClearing(x,z) ||
      inAirportClearing(x,z) || inYogoLake(x,z) || landmarkTreeExclusionFn?.(x,z)===true || regionalCity?.excludesTree(x,z)===true;
    // Fast main-thread post-filter run only on surviving trees returned by the Forest Web Worker
    // (dynamic closures + O(1) analytic clearings; static buildings/roads/woodland/biome run off-thread).
    const forestWorkerPostFilter = (x: number, z: number) =>
      (!validBakedForestBits && roadsAndWater(x, z) && !island(x, z)) ||
      outerExcluded(x, z) || !!cultivated?.(x, z) ||
      fireClearing(x, z) || rockGarden(x, z) || inariClearing(x, z) || replacesByodoin(x, z) || todaijiClearing(x, z) ||
      inAirportClearing(x, z) || inYogoLake(x, z) || landmarkTreeExclusionFn?.(x, z) === true || regionalCity?.excludesTree(x, z) === true;
    const workerWoodlandGrid = activeWoodlandRaster?.grid ?? null;
    const workerForestPhotos = forestPhotos.filter(
      (p): p is { pixels: Uint8Array; width: number; height: number; box: Box } => 'pixels' in p,
    );
    // Cooperatively slice ONLY the 9 L0-L1 near/mid voxel tree templates before createForest (skipping 10 unused far templates).
    await voxel.prewarmTreeTemplatesAsync({ nearOnly: true });
    const forest = voxel.createForest(env, forestTerrain, opts.quality, forestPhotos, sampleWoodlandCoverage,
      forestExcluded, [...campusTreeSpots(hf),...cherries], !hadCover, (x,z) => sampleForestBiome(activeForestBiome, x, z),
      (shadowTouched) => { if (shadowTouched) shadow.invalidate(false); },
      {
        renderer,
        deferImpostorBake: true,
        deferImpostorBakeAfterReady: true,
        lite: lite || adaptiveQuality.tier <= 1,
        coarse: coarse && adaptiveQuality.preset !== 'ultra',
        atlasSize: getEffectBudget().forestImpostorAtlasSize,
        workerInputs: workerWoodlandGrid ? {
          heightfieldSnapshot: hf.snapshot(),
          woodlandGrid: workerWoodlandGrid,
          buildingsBox: BUILDINGS_BOX,
          biomeGrid: activeForestBiome,
          roadsAndWater: validBakedForestBits && bakedCoreForestBits ? { bits: bakedCoreForestBits, box: forestMaskBox } : null,
          buildingsMaskCsr: buildingsMask.toCsr(),
          forestPhotos: workerForestPhotos,
          islandRings,
          postFilterExcluded: forestWorkerPostFilter,
        } : undefined,
      });
    // Release CPU-side ImageBitmaps on opening aerials now that createForest() finished any CPU sampling.
    releaseKeptImageBitmap(wide);
    releaseKeptImageBitmap(basin.texture);
    releaseKeptImageBitmap(outer);
    // Drop large worker-transfer copies on Tier 0 / coarse mobile so JS Heap stays well below 250 MB.
    if (adaptiveQuality.tier === 0 || (coarse && adaptiveQuality.preset !== 'ultra')) {
      if (activeWoodlandRaster) activeWoodlandRaster.grid = undefined;
      islandRings.length = 0;
      forestPhotos = [];
    }
    disposeVoxelForest = forest.dispose;
    restoreVoxelForest = forest.restored;
    updateVoxelForestView = forest.updateView;
    setVoxelForestTier = forest.setQualityTier;
    setVoxelForestMobileSafe = forest.setMobileSafeMode;
    setVoxelForestReflect = forest.setReflectionMode;
    setForestShadowRegion = forest.setShadowRegion;
    forest.setQualityTier(adaptiveQuality.tier, getEffectBudget().forestCacheBytes);
    forest.setShadowRegion(currentShadowRegion);
    let forestRefreshPending=false;
    let forestFullRefresh=false;
    const pendingForestBoxes: Box[] = [];
    const refreshForest = (region?: Box | Box[]) => {
      if (!region) forestFullRefresh = true;
      else if (Array.isArray(region[0])) pendingForestBoxes.push(...(region as Box[]));
      else pendingForestBoxes.push(region as Box);
      if(forestRefreshPending)return;
      forestRefreshPending=true;
      queueMicrotask(()=>{
        forestRefreshPending=false;
        const full = forestFullRefresh;
        const boxes = pendingForestBoxes.splice(0);
        forestFullRefresh = false;
        void forest.refreshExclusions(full ? undefined : boxes).then(() => shadow.invalidate(false)).catch(error => console.warn('Forest update failed', error));
      });
    };
    // Sightlines clear the ground actually drawn there: outside Kyoto that is the regional
    // survey, not Kyoto's elevation grid clamped at its edge.
    orbitObstruction = (x,z) => (groundAt ? groundAt(x,z) : hf.height(x,z))+4;
    orbitCanopy = (x,z) => forest.contains(x,z) ? 20 : 0;
    // Defer groundRelief (8 fetches, 146 KB, +1 heavy shader) until post-open Priority 0g so cold boot never contends on it.
    let groundReliefReady: Promise<void> | null = null;
    const ensureGroundReliefAsync = () => (groundReliefReady ??= (async () => {
      const groundRelief = createGroundRelief(env, terrain.uniforms,
        (x, z) => groundAt ? groundAt(x, z) : hf.height(x, z),
        (x, z) => channel.bed(x, z, hf.height(x, z)),
        refreshForest, prepare, () => Boolean(regional));
      kansaiRoot.add(groundRelief.group);
      cultivated = groundRelief.containsField;
      updateGroundRelief = groundRelief.update;
      await groundRelief.prepareInitial(camera.position.x, camera.position.z).catch(error => {
        console.warn('Opening ground detail unavailable', error);
      });
    })());
    // Warm ONLY foreground 3D tree shaders pre-ready (6 meshes vs 13); impostor shaders + 512-draw bake run in Priority -1.
    kansaiRoot.add(forest.group);
    for (const m of forest.getOpeningWarmupMeshes()) warmProgram(m);
    // Plant foreground & Higashiyama hillside forest chunks (l <= 1) before first draw; far ridges & impostor bake stream right after ready.
    await forest.plantInitialAsync(landscapeCenter(VIEW), VIEW.bearing, 2000);
    loading.step(6);
    const planted = (work: Promise<void> | undefined) =>
      work ? work.then(() => shadow.invalidate(false)).catch(error => console.warn('Forest planting failed',error)) : Promise.resolve();
    plantTreesAsync = (eye,bearing) => (regional || inKyoto(eye)) ? planted(forest.plantAsync(eye,bearing)) : Promise.resolve();
    followForest = (eye,bearing,flightHint) => {if(regional || inKyoto(eye))planted(forest.follow(eye,bearing,flightHint));};
    cancelTreePlanting = forest.cancelPlant;
    setForestCacheLimit = forest.setCacheLimit;
    forest.setCacheLimit(getEffectBudget().forestCacheBytes);
    ensureCampusModel = () => {
      ensureCampusModel = undefined;
      void (async () => {
        try {
          const [{ mesh }, { extractMeshVoxelCollidersAsync }, collider] = await Promise.all([
            prepareSteps(await voxel.buildCampusStepsAsync(env, hf)),
            getColliderExtract(),
            getBuildingColliderAsync(),
          ]);
          collider.registerPrimitiveSource('kuas-uzumasa-campus', await extractMeshVoxelCollidersAsync(mesh, { cellXZ: 5, cellY: 4 }));
          releaseObjectGeometriesOnUpload(mesh);
          casts(mesh);
          await prepare(mesh);
          addFrozen(kansaiRoot, mesh);
          campusModel = mesh;
        } catch (error) {
          console.warn('Campus detail unavailable', error);
        }
      })();
    };
    // Join off-thread voxel city worker now that building mask and foreground forest finished.
    const city = await cityPromise;
    if (!city) throw new Error('Initial city preparation cancelled');
    const wideTexNow = terrain.uniforms.uAerialWide.value as THREE.Texture;
    currentCoreAerialWide = { tex: wideTexNow, box: meta.aerialWide.box };
    city.setAerialTint(wideTexNow, meta.aerialWide.box);
    const cityTexNow = terrain.uniforms.uAerialCity.value as THREE.Texture;
    const cityUvNow = basin.sheets[0]?.uv ?? ([0, 0, 1, 1] as Box);
    const cityBoxNow = basin.sheets[0]?.box ?? meta.aerialCity.box;
    currentCoreAerialCity = { tex: cityTexNow, box: cityBoxNow, uv: cityUvNow };
    city.setAerialCityTint(cityTexNow, cityBoxNow, cityUvNow);
    setCoreCityAerialTint = (tex, box) => {
      city.setAerialTint(tex, box);
      for (const r of residentLods) r.setAerialTint?.(tex, box);
    };
    setCoreCityAerialCityTint = (tex, box, uv) => {
      city.setAerialCityTint(tex, box, uv);
      for (const r of residentLods) r.setAerialCityTint?.(tex, box, uv);
    };
    if (cityProgressAwarded < 14) {
      loading.step(14 - cityProgressAwarded);
      cityProgressAwarded = 14;
    }
    // Detach top-level decoded building arrays once city worker scan has finished; colliderBoxes/colliderPolys clear after Priority 0.
    buildings.boxes = [];
    buildings.polys.length = 0;
    modeledBuildings.boxes = [];
    modeledBuildings.polys = [];
    kawaramachi.dressed.clear();
    gion.dressed.clear();
    const streetPrograms = earlyCityStreetPrograms ?? trackWarmup(prepareCityMaterials(city.steadyMaterials, prepare));
    city.fallback.name = 'Station district fallback';
    // Pure Early-Z opaque voxel-buildings eliminate the legacy 12-sector panoramaCity split (~470 saved draws/frame + lower JS heap).
    if(view==='shogunzuka'){
      city.updateLod(eyeOf(VIEW),0,undefined,{tier:adaptiveQuality.tier,focalPixels:pxPerM,groundY:hf.height(VIEW.eye.x,VIEW.eye.z),dt:0});
    }
    addFrozen(basinLod.detail, city.group);
    kansaiRoot.add(landmarks.mesh);
    freezeStaticObject(landmarks.mesh);
    staticCuller.register(landmarks.mesh);
    const station = new THREE.Vector3(STATION_CENTER.x, hf.height(STATION_CENTER.x, STATION_CENTER.z), STATION_CENTER.z);
    let stationDetail: Awaited<ReturnType<typeof import('./station-detail').loadStationDetail>> | undefined;
    let stationFar: typeof stationDetail;
    // The mapped footprints stay as a fallback only if the distant survey model is missing.
    const showDistantStation = (show: boolean) => {
      if (stationFar) stationFar.group.visible = show;
      else city.fallback.visible = show;
    };
    const loadStationFar = async (preloadedBakedBytes?: Promise<Uint8Array | null>) => {
      try {
        const baked = await voxel.loadStationFarAsync(env, hf, station, async (file, priority) => {
          if (preloadedBakedBytes && file === 'voxel-kyoto-station-far.vxb.gz') {
            const preloaded = await preloadedBakedBytes;
            if (preloaded) return preloaded;
            throw new Error('Pre-baked distant Kyoto Station asset unavailable');
          }
          return loadBinary(file, priority);
        });
        if (baked) {
          if (!stationDetail) {
            await nextAnimationFrame();
            const [{ extractMeshVoxelCollidersAsync }, collider] = await Promise.all([
              getColliderExtract(),
              getBuildingColliderAsync(),
            ]);
            collider.registerPrimitiveSource(
              'kyoto-station',
              await extractMeshVoxelCollidersAsync(baked.group, { cellXZ: 8, cellY: 6 }),
            );
          }
          releaseObjectGeometriesOnUpload(baked.group);
          await nextAnimationFrame();
          await prepare(baked.group);
          stationFar = baked;
          baked.group.visible = city.fallback.visible;
          city.fallback.visible = false;
          addFrozen(basinLod.detail, baked.group);
          shadow.invalidate();
          return;
        }

        const bytes = await loadBinary('kyoto-station-district-far.glb', 'low').catch(error => {
          console.warn('Distant Kyoto Station unavailable; using the mapped footprints', error);
          return null;
        });
        if (!bytes) return;
        const model = await (await getStationDetailModule()).loadStationDetail(env, hf, station, 'far', bytes);
        if (!stationDetail) {
          await nextAnimationFrame();
          const [{ extractMeshVoxelCollidersAsync }, collider] = await Promise.all([
            getColliderExtract(),
            getBuildingColliderAsync(),
          ]);
          collider.registerPrimitiveSource(
            'kyoto-station',
            await extractMeshVoxelCollidersAsync(model.group, { cellXZ: 8, cellY: 6, skipNamePattern: /^Plaza-/i }),
          );
        }
        await nextAnimationFrame();
        {
          const origDispose = model.dispose;
          const vox = await voxel.voxelizeObjectInPlaceAsync(model.group, env, 1.4, { name: 'voxel-kyoto-station-far' });
          origDispose();
          model.dispose = vox.dispose;
        }
        releaseObjectGeometriesOnUpload(model.group);
        await nextAnimationFrame();
        await prepare(model.group);
        stationFar = model;
        model.group.visible = city.fallback.visible;
        city.fallback.visible = false;
        addFrozen(basinLod.detail, model.group);
        shadow.invalidate();
      } catch (error) {
        console.warn('Distant Kyoto Station failed to load', error);
      }
    };
    let stationLoading = false;
    let retryStationAt = 0;
    updateStation = () => {
      const distanceSq = camera.position.distanceToSquared(station);
      if (stationDetail) {
        const group = stationDetail.group;
        const range = group.visible ? 1450 : 1100;
        const visible = distanceSq <= range * range;
        if (visible !== group.visible) {
          group.visible = visible;
          showDistantStation(!visible);
          shadow.invalidate();
        }
        if (distanceSq > 6500 * 6500) {
          staticCuller.unregister(group);
          kansaiRoot.remove(group);
          stationDetail.dispose();
          stationDetail = undefined;
        }
      } else if (!birdFlying && !flight && distanceSq < 1250 * 1250 && !stationLoading && performance.now() >= retryStationAt) {
        stationLoading = true;
        void getStationDetailModule().then(m => m.loadStationDetail(env, hf, station, lite ? 'compact' : 'full')).then(async detail => {
          // Pre-compile station shaders and stream its 10 textures + 10 MB buffers before swapping it in.
          const [{ extractMeshVoxelCollidersAsync }, collider] = await Promise.all([
            getColliderExtract(),
            getBuildingColliderAsync(),
          ]);
          collider.registerPrimitiveSource(
            'kyoto-station',
            await extractMeshVoxelCollidersAsync(detail.group, { cellXZ: 6, cellY: 5, skipNamePattern: /^Plaza-/i }),
          );
          await yieldToBrowser();
          {
            const origDispose = detail.dispose;
            const vox = await voxel.voxelizeObjectInPlaceAsync(detail.group, env, 1.0, { name: 'voxel-kyoto-station-detail' });
            origDispose();
            detail.dispose = vox.dispose;
          }
          releaseObjectGeometriesOnUpload(detail.group);
          await prepare(detail.group);
          await uploadModel(detail.group, () => true);
          stationDetail = detail;
          detail.group.visible = false;
          kansaiRoot.add(detail.group);
          freezeStaticObject(detail.group);
          staticCuller.register(detail.group);
          updateStation?.();
        }).catch(error => {
          retryStationAt = performance.now() + 30000;
          console.warn('Kyoto Station detail failed to load', error);
        }).finally(() => { stationLoading = false; });
      }
    };
    if (city.overview) addFrozen(basinLod.detail, city.overview);
    // voxel-buildings owns Layer-0 visual meshes vs Layer-1 shadow-proxy meshes directly.
    kyotoCity = city;
    cityLods.add(city);
    casts(landmarks.mesh);
    shadow.invalidate();
    const tops = [landmarks.positions.kyotoTower.clone().setY(landmarks.positions.kyotoTower.y + 131.5)];
    const mountBeacons = async () => {
      const beacons = buildBeacons(env, tops);
      addFrozen(kansaiRoot, beacons);
      if (loading.canDraw) await prepare(beacons);
      else warmProgram(beacons);
    };
    if (isOpeningDark) await mountBeacons();

    let transportLines: Awaited<ReturnType<typeof loadLines>> = [];
    const roadBox:Box=[...BUILDINGS_BOX];
    let coreRoadLines=lines;
    let coreRoadFieldSize=0;
    let coreRoadRebuildSeq=0;
    const bakeCoreRoads=(sourceLines:typeof lines = coreRoadLines)=>{
      const budgetRoad = heroOpened ? getEffectBudget().roadFieldSize : Math.min(2048, getEffectBudget().roadFieldSize);
      const nextSize=Math.min(renderer.capabilities.maxTextureSize,budgetRoad);
      coreRoadField?.dispose();
      coreRoadField=buildRoadField(renderer,sourceLines,nextSize,roadBox,true,exactBuildingFootprint);
      coreRoadFieldSize=nextSize;
      terrain.uniforms.uRoads.value=coreRoadField.texture;
    };
    const ensureCoreRoadsAtTier=(force=false)=>{
      const budgetRoad = heroOpened ? getEffectBudget().roadFieldSize : Math.min(2048, getEffectBudget().roadFieldSize);
      const nextSize=Math.min(renderer.capabilities.maxTextureSize,budgetRoad);
      if(!force && coreRoadField && coreRoadFieldSize===nextSize)return;
      if(coreRoadLines.length>0){
        bakeCoreRoads(coreRoadLines);
        mustPaint=true;
        return;
      }
      const seq=++coreRoadRebuildSeq;
      void (async()=>{
        try{
          const [baseLines,basinLines]=await Promise.all([
            withoutTunnels(loadLines(waterFiles,undefined,undefined,undefined,'low')),
            meta.basinTransport
              ? loadLines(undefined,meta.basinTransport.file,meta.basinTransport.box,meta.basinTransport.q,'low').catch(()=>[])
              : Promise.resolve([]),
          ]);
          if(pageHidden || seq!==coreRoadRebuildSeq)return;
          const combined=basinLines.length?baseLines.concat(basinLines):baseLines;
          if(!combined.length)return;
          bakeCoreRoads(combined);
          mustPaint=true;
        }catch(error){
          console.warn('Core road field resize unavailable',error);
        }
      })();
    };
    bakeCoreRoads();
    rebuildCoreRoads=()=>ensureCoreRoadsAtTier(true);
    resizeCoreRoads=()=>ensureCoreRoadsAtTier(false);
    await yieldToBrowser();
    terrain.uniforms.uRoadBox.value.set(...roadBox);
    terrain.uniforms.uRoadsOn.value = 1;
    const water = waterJob
      ? await waterJob
      : await buildWaterAsync(env, hf, lines, terrain.uniforms, waterEdge, channel, false, () => true);
    if (water) { addFrozen(basinLod.detail, water); warmProgram(water); waterReflection.registerWater(water); }
    const islands = buildIslands(env, hf, lines);
    releaseObjectGeometriesOnUpload(islands);
    addFrozen(basinLod.detail, islands);
    warmProgram(islands);
    let openingLampsMounted = false;
    if (openingLampsJob) {
      try {
        const bufs = await openingLampsJob;
        if (bufs) {
          const built = lampsFromBuffers(env, bufs, -2);
          pointLayers.push(built.uniforms);
          kyotoLamps = built.points;
          releaseObjectGeometriesOnUpload(built.points, { keep: ['position', 'uv', 'index'], skipBounds: true });
          addFrozen(kansaiRoot, built.points);
          warmProgram(built.points);
          openingLampsMounted = true;
        }
      } catch (error) {
        console.warn('Opening street lamps unavailable', error);
      } finally {
        startupWorker.dispose();
      }
    } else {
      startupWorker.dispose();
    }
    labels = createLabels(el, hf, (id) => opts.onAction?.(id), opts.avoid, opts.trips, labelLanguage, {
      worldToRender: (wx, wz) => ({
        x: worldToRenderX(renderOrigin, wx),
        z: worldToRenderZ(renderOrigin, wz),
      }),
      renderToWorld: (rx, rz) => ({
        x: renderToWorldX(renderOrigin, rx),
        z: renderToWorldZ(renderOrigin, rz),
      }),
      onHover: (pin) => {
        opts.onPinHover?.(pin);
        if (photoFovCone.locked) return;
        const pinsMuted = !scoutingLayers.pins && (exploring || birdFlying);
        if (!pin || !scoutingLayers.fov || pinsMuted || birdFlying || rideCtrl?.active || cinemaActive) {
          photoFovCone.hide(false);
        } else {
          photoFovCone.show(resolvePinFovVantage(pin, camWorldPos), { lock: false });
        }
        mustPaint = true;
      },
    });
    updatePointScale();
    loading.step(4);
    // Catch any remaining lightweight active scene materials inside kansaiRoot without triggering
    // hidden deferred sky objects (celestial.group, meteors.group, snow.points) on Frame 1.
    const scenePrograms = trackWarmup(prepare(kansaiRoot));
    // Neighbouring basins are intentionally absent from the initial transfer. At most
    // one additional city is alive, and switching destinations never queues all four.
    type VoxelTrafficHandle = Awaited<ReturnType<typeof voxel.buildCarsStepsAsync>> extends Generator<unknown, infer R, unknown> ? R : never;
    let cars: VoxelTrafficHandle | null = null;
    let regionalDrive: VoxelTrafficHandle['update'] | null = null;
    let railDrive:((dt:number)=>void)|null=null;
    const loadRailways = async () => {
      try {
        const bytes = await loadBinary('railways.json.gz', 'low');
        const routes=(JSON.parse(new TextDecoder().decode(bytes)) as {routes:RailwayRoute[]}).routes;
        loadedRailways = new Map(routes.map(r => [r.id, r]));
        opts.onRailwaysReady?.(routes.map(r => r.id));
        const railways = await voxel.buildRailwaysAsync(env,(x,z)=>hf.height(x,z),routes,katsura.complete,transportLines,
          transportLines.length?meta.basinTransport?.trackBox:undefined);
        await prepare(railways.group);
        basinLod.detail.add(railways.group);
        freezeStaticObject(railways.group);
        railDrive=railways.update;
        railFleet=railways.fleet;
        shadow.invalidate();
        const spanSnapshot = pendingSpanPaths ?? undefined;
        pendingSpanPaths = null;
        try {
          const rc = await import('./rail-crossings');
          evalCrossingFn = rc.evaluateNearestActiveCrossing;
          gradeCrossings = await rc.buildGradeCrossingsAsync(routes, coreRoadLines, (x, z) => hf.height(x, z), {
            roadHeight,
            transportSpans: spanSnapshot,
          });
        } catch (error) {
          console.warn('Grade crossing spatial audio table unavailable', error);
        }
      } catch (error) {
        console.warn('Railway scenery unavailable', error);
      } finally {
        railwaysDone = true;
        maybeReleaseCoreLines();
      }
    };
    const trafficView=new THREE.Frustum(),trafficProjection=new THREE.Matrix4(),streetView=createTrafficView();
    const kyotoCarsBounds=new THREE.Box3(
      new THREE.Vector3(BUILDINGS_BOX[0]-120, -40, BUILDINGS_BOX[1]-120),
      new THREE.Vector3(BUILDINGS_BOX[2]+120, 620, BUILDINGS_BOX[3]+120),
    );
    let carStepAcc=0;
    driveCars=(dt)=>{
      if(typeof document!=='undefined' && document.hidden)return;
      const kyotoNearby=kyotoDetailVisible && camera.position.lengthSq()<18000*18000;
      if((!kyotoNearby || (!cars && !railDrive)) && !regionalDrive){
        if(cars)cars.group.visible=false;
        resetTrafficAudioProbe(trafficAudioProbe);
        return;
      }
      // Cap CPU traffic simulation while preserving immediate updates on time scrubs (dt === 0).
      if(dt>0){
        carStepAcc+=dt;
        const rate=effectiveCarsHz(getEffectBudget().carsHz,{birdFlying,altitudeM:Math.max(0,camera.position.y-(groundAt?.(camera.position.x,camera.position.z)??40)),exploring});
        if(carStepAcc<1/(rate+2))return;
        dt=Math.min(0.15,carStepAcc);
        carStepAcc=0;
      }else{
        carStepAcc=0;
      }
      camera.updateMatrixWorld();
      trafficProjection.copy(camera.projectionMatrix);
      // Include the glow of headlights centred just outside the viewport.
      trafficProjection.elements[0]/=1+24/Math.max(1,width);
      trafficProjection.elements[5]/=1+24/Math.max(1,height);
      streetView.update(camera,trafficProjection);
      trafficView.setFromProjectionMatrix(trafficProjection.multiply(camera.matrixWorldInverse));
      const kyotoCarsInView=kyotoNearby && trafficView.intersectsBox(kyotoCarsBounds);
      if(cars)cars.group.visible=kyotoCarsInView;
      resetTrafficAudioProbe(trafficAudioProbe);
      if(kyotoCarsInView){cars?.update(dt,trafficView,streetView.contains,camera.position,trafficAudioProbe);railDrive?.(dt);}
      else if(kyotoNearby){railDrive?.(dt);}
      regionalDrive?.(dt,trafficView,streetView.contains,camera.position,trafficAudioProbe);
    };
    const overviews:((region:CityRegion|null)=>void)[]=[];
    let detailRegion:CityRegion|null=null;
    const installOverview=(item:{mesh:THREE.Object3D;lodMesh?:THREE.Object3D;setDetailBox(box:Box|null):void;setFadeStart?(t:number):void},parent:THREE.Object3D=kansaiRoot)=>{
      const update=(region:CityRegion|null)=>item.setDetailBox(region?.box??null);
      update(detailRegion);overviews.push(update);
      if (isLiveScene() && item.setFadeStart) {
        const triggerFade = item.setFadeStart;
        let hookTarget: THREE.Object3D = item.mesh;
        if (!(hookTarget as THREE.Mesh).isMesh) {
          item.mesh.traverse((o) => { if (hookTarget === item.mesh && (o as THREE.Mesh).isMesh) hookTarget = o; });
        }
        const prevBeforeRender = hookTarget.onBeforeRender;
        hookTarget.onBeforeRender = function (...args) {
          triggerFade(worldFrozen ? -999 : env.uTime.value);
          hookTarget.onBeforeRender = prevBeforeRender;
          prevBeforeRender.apply(this, args);
        };
      }
      // Compile first: drawing a never-linked program blocks the frame on its link (1-2 s on D3D11 the first time a user explores).
      let removed=false;
      void prepare(item.mesh).then(()=>{if(!removed)addFrozen(parent, item.mesh);});
      if(item.lodMesh){const lod=item.lodMesh;void prepare(lod).then(()=>{if(!removed)addFrozen(parent, lod);});}
      return ()=>{
        removed=true;
        const i=overviews.indexOf(update);
        if(i>=0)overviews.splice(i,1);
        parent.remove(item.mesh);
        disposeGroup(item.mesh);
        if(item.lodMesh){parent.remove(item.lodMesh);disposeGroup(item.lodMesh);}
      };
    };
    const setOverviewDetail=(region:CityRegion|null)=>{
      detailRegion=region;
      // These two resident surveys are removed footprint by footprint at bake time.
      // Their bounding boxes also contain streets outside the survey.
      activeRegionBox=region && region.id!=='south' && region.id!=='yamashina'?region.box:null;
      for(const update of overviews)update(region);
    };
    const disposeGroup=(group:THREE.Object3D)=>{
      const geometries=new Set<THREE.BufferGeometry>(),materials=new Set<THREE.Material>();
      group.traverse(o=>{const mesh=o as THREE.Mesh;if(!mesh.isMesh)return;
        geometries.add(mesh.geometry);
        for(const material of Array.isArray(mesh.material)?mesh.material:[mesh.material])materials.add(material);
        if(mesh.userData.depthMaterial)materials.add(mesh.userData.depthMaterial);
      });
      geometries.forEach(g=>g.dispose());materials.forEach(m=>m.dispose());
    };
    // Reuse the regional photo slot for the eastern basin between detailed regions.
    // Keep its texture alive while a different region temporarily owns that slot.
    let districtBase:Sheet|null=null;
    let lastHighAltSlot0 = false;
    const syncSlot0=()=>{
      const highAltFar = camera.position.y > 5500 && Boolean(liveFarSheet);
      lastHighAltSlot0 = highAltFar;
      if (highAltFar && liveFarSheet) {
        terrain.setPhoto(0, liveFarSheet.photo, liveFarSheet.box, !!liveFarSheet.raw);
        return;
      }
      const closeDetail=detailRegion&&(detailRegion.id==='kameoka-campus'||detailRegion.id==='uji-detail');
      if(closeDetail&&activeRegionPhoto){
        terrain.setPhoto(0,activeRegionPhoto.photo,activeRegionPhoto.box,false);
        return;
      }
      if(liveWideSheet){
        terrain.setPhoto(0,liveWideSheet.photo,liveWideSheet.box,!!liveWideSheet.raw);
        return;
      }
      if(detailRegion&&activeRegionPhoto){
        terrain.setPhoto(0,activeRegionPhoto.photo,activeRegionPhoto.box,false);
        return;
      }
      const backdrop=districtBase??eastBackdrop;
      terrain.setPhoto(0,backdrop?.photo??null,backdrop?.box,false);
    };
    let lastMidSlotKey='';
    syncTerrainLiveSlots=(camX:number,camZ:number)=>{
      const highAltFarNow = camera.position.y > 5500 && Boolean(liveFarSheet);
      if (highAltFarNow !== lastHighAltSlot0) syncSlot0();
      if(higashiyamaPhoto<0)return;
      const hb=regions[higashiyamaPhoto].meta.box;
      const distH=Math.hypot(Math.max(hb[0]-camX,0,camX-hb[2]),Math.max(hb[1]-camZ,0,camZ-hb[3]));
      const useMid=Boolean(liveMidSheet && distH>4500);
      const nextSheet=useMid?liveMidSheet:higashiyamaSheet;
      const nextKey=`${useMid?1:0}:${nextSheet?.photo.id??0}`;
      if(nextKey===lastMidSlotKey)return;
      lastMidSlotKey=nextKey;
      terrain.setPhoto(higashiyamaPhoto+1,nextSheet?.photo??null,nextSheet?.box,!!nextSheet?.raw);
    };
    applyEastBackdrop=(photo,box)=>{
      if((!detailRegion && !districtBase && !liveWideSheet) || (detailRegion?.id==='yamashina' && !liveWideSheet))terrain.setPhoto(0,photo,box,false);
    };
    const loadRegionalPhoto=async(r:CityRegion)=>{
      const progressive=r.id!=='yamashina'&&!lite&&!heroOpened;
      const file=lite||progressive?r.photo.mobile.file:r.photo.file;
      if(r.id!=='yamashina')return {photo:await loadTexture(file,aniso),upgradeFile:progressive?r.photo.file:null};
      const photo=await (eastTexture??=loadTexture(file,aniso).then(async loaded=>{
        await uploadLiveTexture(loaded,()=>true);
        eastBackdrop={photo:loaded,box:r.photo.box};
        if(!detailRegion && !districtBase && !liveWideSheet)terrain.setPhoto(0,loaded,r.photo.box,false);
        return loaded;
      }).catch(error=>{eastTexture=undefined;throw error;}));
      return {photo,upgradeFile:null as string|null};
    };
    const LAKE_REMAINDERS=new Set(['yamashina','uji','south','tennozan']);
    const regionLoader=createRegionalLoader(async(r:CityRegion)=>{
      const remainderId=r.id==='uji-detail'?'uji':r.id;
      const hasLakeRemainder=LAKE_REMAINDERS.has(remainderId);
      const lakeRemainderFile=hasLakeRemainder?`kansai/${remainderId}-lake-remainder.json.gz`:undefined;
      // Never block Stage-1 regional buildings/roads/lamps on Lake Biwa mesh+shader compilation:
      // kick off ensureLake() lazily for Stage-2 water/forest masks while Stage-1 assets fetch immediately.
      const lakePromise=hasLakeRemainder?ensureLake().catch(()=>false):Promise.resolve(false);
      const regionBuiltSize = !heroOpened || lite ? 1024 : builtSize;
      const results=await Promise.allSettled([loadRegionalBuildings(r),
        withoutTunnels(loadLines(undefined,r.lines.file,r.lines.box,r.lines.q)),loadRegionalPhoto(r),coverageFor(r.buildings.file,regionBuiltSize)] as const);
      const [b,l,p,coverage]=results;
      let livePhoto=p.status==='fulfilled'?p.value.photo:null;
      const upgradeFile=p.status==='fulfilled'?p.value.upgradeFile:null;
      const disposePhoto=()=>{if(livePhoto&&r.id!=='yamashina')livePhoto.dispose();};
      if(b.status==='rejected'||l.status==='rejected'||p.status==='rejected'){
        disposePhoto();
        throw results.find(result=>result.status==='rejected')!.reason;
      }
      return {
        buildings:b.value,lines:l.value,photo:p.value.photo,upgradeFile,
        setPhoto(next:THREE.Texture){livePhoto=next;},
        lakePromise,
        lakeRemainderFile,
        coverage:coverage.status==='fulfilled'?coverage.value:null,
        coverageSize:regionBuiltSize,
        dispose:disposePhoto,
      };
    },async(r,data,current,releasePrevious)=>{
      const group=new THREE.Group();group.name=`region-${r.id}`;
      const step=async()=>{
        if(loading.canDraw)await yieldFrameWork(0);
        else await yieldToBrowser();
        if(!current() || pageHidden)throw new Error('Region superseded');
      };
      let campusNormal:THREE.Texture|null=null;
      let regionKameokaClearing:((u:number,v:number)=>boolean)|null=null;
      let regionWater:THREE.Object3D|null=null;
      let regionRoadFieldSize=0;
      let road!:ReturnType<typeof buildRoadField>,built!:THREE.Texture;
      let rebuildThisRegionRoads!:()=>void,resizeThisRegionRoads!:()=>void;
      let regionCityHeight: THREE.DataTexture | null = null;
      let city:ActiveCityController,lamps:ReturnType<typeof buildLamps>;
      let traffic:VoxelTrafficHandle|null=null;
      let regionStreetKit: import('./japanese-street-kit').JapaneseStreetKitResult | null = null;
      let regionStreetKitLoading = false;
      let regionStreetKitLoaded = false;
      let regionStreetKitInReflect = false;
      let regionStreetKitSavedVis = true;
      let regionSacredLod:SacredLodController|null=null;
      let mask:ReturnType<typeof createBuildingMask>|null=null;
      let infrastructure:ReturnType<typeof infrastructureMask>|null=null;
      let regionSacredList: SacredSite[] = [];
      let replacesRegionSacredFn: (x: number, z: number) => boolean = () => false;
      let replacesRegionCatalogFn: (x: number, z: number) => boolean = () => false;
      let isOsakaLandmarkFn: ((x: number, z: number) => boolean) | null = null;
      let regionPolys: typeof data.buildings.polys = [];
      let campusForColliders: THREE.Object3D | null = null;
      const regionColliderId = `region-${r.id}`;
      const regionSacredColliderId = `region-${r.id}-sacred`;
      const regionCampusColliderId = `region-${r.id}-campus`;
      const detailedCampus=r.id==='kameoka-campus';
      // Stage 1 (Fast Core Visual City): build and mount 3D buildings, high-res road SDF, 3D streetlamps,
      // aerial photo, and occlusion FIRST so foreground cities appear within ~1-3 s instead of waiting
      // on water/sacred/traffic/forest masks/colliders.
      try {
      const { catalogBuildingMatcher, isCatalogLandmark } = await getRegionalCatalogHelpers();
      const replacesRegionCatalog = catalogBuildingMatcher(r.box);
      replacesRegionCatalogFn = replacesRegionCatalog;
      const isOsakaLandmark = r.id === 'osaka' ? (await import('./osaka-landmarks')).inOsakaLandmarkMask : null;
      isOsakaLandmarkFn = isOsakaLandmark;
      const regionSacred=(await sacredForBox(r.box).catch(() => [] as SacredSite[])).filter(s=>!replacesByodoin(s.x,s.z)&&!isCatalogLandmark(s)&&(!isOsakaLandmark||!isOsakaLandmark(s.x,s.z))&&(!detailedCampus||!isKameokaBuilding(s.x,s.z)));
      regionSacredList = regionSacred;
      const replacesRegionSacred=sacredMatcher(regionSacred);
      replacesRegionSacredFn = replacesRegionSacred;
      const polys=detailedCampus?data.buildings.polys.filter(p=>{
        let x=0,z=0;for(let i=0;i<p.ring.length;i+=2){x+=p.ring[i];z+=p.ring[i+1];}return !isKameokaBuilding(x/(p.ring.length/2),z/(p.ring.length/2));
      }):data.buildings.polys;
      const filteredPolys: typeof data.buildings.polys = [];
      {
        let sliceStart = performance.now();
        for (let i = 0; i < polys.length; i++) {
          const p = polys[i];
          let x = 0, z = 0;
          for (let j = 0; j < p.ring.length; j += 2) { x += p.ring[j]; z += p.ring[j + 1]; }
          const cx = x / (p.ring.length / 2), cz = z / (p.ring.length / 2);
          if (!replacesByodoin(cx, cz) && !polyOverlapsFn(p.ring, replacesRegionSacred) && !polyOverlapsFn(p.ring, replacesRegionCatalog) && (!isOsakaLandmark || !polyOverlapsFn(p.ring, isOsakaLandmark))) {
            filteredPolys.push(p);
          }
          if ((i & 255) === 255 && performance.now() - sliceStart >= 3) {
            await step();
            sliceStart = performance.now();
          }
        }
      }
      regionPolys = filteredPolys;
      await step();
      const regionKeep = (b: typeof data.buildings.boxes[number]) => !replacesByodoin(b.x,b.z)&&!replacesRegionSacred(b.x,b.z)&&!replacesRegionCatalog(b.x,b.z)&&(!isOsakaLandmark||!isOsakaLandmark(b.x,b.z))&&(!detailedCampus||!isKameokaBuilding(b.x,b.z))&&(!lite||r.id==='tennozan'||r.id==='yamashina'||b.w*b.d>65||b.h>10);
      const builtCity = await voxel.buildCityAsync(
        env,
        hf,
        { ...data.buildings, polys: filteredPolys },
        regionKeep,
        opts.quality,
        current,
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        { disableDetailStore: lite || adaptiveQuality.tier <= 1, deferFadeUntilEnabled: true },
      );
      if (!builtCity || !current() || pageHidden) throw new Error('Region superseded');
      city = builtCity;
      group.add(city.group);
      await step();
      lamps=await prepareSteps(buildLampsSteps(env,hf,data.lines,lite ? .4 : .7),step);
      releaseObjectGeometriesOnUpload(lamps.points, { keep: ['position', 'uv', 'index'], skipBounds: true });
      group.add(lamps.points);
      await step();
      const bakeRegionRoads=(force=true)=>{
        const budgetRoad = heroOpened ? getEffectBudget().roadFieldSize : Math.min(2048, getEffectBudget().roadFieldSize);
        // Match central Kyoto road sharpness (~3.5 m/texel) on desktop Tier >= 2 while respecting Tier 0 budget.
        const desktopMinRoad = coarse || lite || adaptiveQuality.tier === 0 ? 0 : (adaptiveQuality.tier >= 2 ? 4096 : 2048);
        const nextSize=Math.min(renderer.capabilities.maxTextureSize,Math.max(budgetRoad,desktopMinRoad));
        if(!force && road && regionRoadFieldSize===nextSize)return;
        road?.dispose();
        road=buildRoadField(renderer,data.lines,nextSize,r.box);
        regionRoadFieldSize=nextSize;
        if(rebuildRegionRoads===rebuildThisRegionRoads)terrain.uniforms.uRegionRoads.value=road.texture;
      };
      rebuildThisRegionRoads=()=>bakeRegionRoads(true);
      resizeThisRegionRoads=()=>bakeRegionRoads(false);
      // On mobile, release the previous region's GPU textures/RTs/buffers BEFORE allocating the next
      // region's roadField RT, occlusion map, 4K photo, and meshes to eliminate double-region VRAM spikes.
      if (coarse) releasePrevious();
      bakeRegionRoads(true);
      await step();
      const programs=prepare(group);
      built=data.coverage?occlusionTexture(data.coverage,data.coverageSize,coreBuilt):buildOcclusion(data.buildings,r.box,data.coverageSize,coreBuilt);
      regionCityHeight=cityHeightmapTexture(
        buildCityHeightmap(data.buildings,r.box,512,CITY_HEIGHT_MAX_M,{sanitizeWoodenSpikes:true}),
        512,
      );
      await programs;
      await uploadLiveTexture(data.photo, () => current() && !pageHidden);
      if(!current() || pageHidden)throw new Error('Region superseded');
      await uploadModel(group, () => current() && !pageHidden);
      await step();
      } catch(error) {
        disposeGroup(group);road?.dispose();built?.dispose();regionCityHeight?.dispose();regionCityHeight=null;
        throw error;
      }
      if (!current() || pageHidden) {
        disposeGroup(group);road?.dispose();built?.dispose();regionCityHeight?.dispose();regionCityHeight=null;
        throw new Error('Region superseded');
      }
      releasePrevious();
      let oldRegional: ReturnType<typeof terrain.getRegionalNormal> | null = null;
      let forestMaskChanged=false,released=false;
      let regionStreetKitFailed = false;
      let triggerRegionStreetKit: (() => void) | null = null;
      let updateThisRegionStreetKit: ((camPos: THREE.Vector3) => void) | null = null;
      let reflectThisRegionStreetKit: ((active: boolean) => void) | null = null;
      let setThisRegionStreetKitTier: ((tier: number) => void) | null = null;
      let setThisRegionStreetKitUserVisible: ((visible: boolean) => void) | null = null;
      let disposeThisRegionStreetKit: (() => void) | null = null;
      const release=(releaseData=true)=>{
        released=true;
        setOverviewDetail(null);
        cityLods.delete(city);
        if(regionSacredLod)sacredLods.delete(regionSacredLod);
        regionalDrive=null;
        if (regionStreetKit) {
          regionStreetKit.dispose();
          regionStreetKit = null;
        }
        if (ensureActiveRegionStreetKit === triggerRegionStreetKit) ensureActiveRegionStreetKit = null;
        if (updateActiveRegionStreetKit === updateThisRegionStreetKit) updateActiveRegionStreetKit = null;
        if (setRegionStreetKitReflect === reflectThisRegionStreetKit) setRegionStreetKitReflect = null;
        if (setActiveRegionStreetKitTier === setThisRegionStreetKitTier) setActiveRegionStreetKitTier = null;
        if (setActiveRegionStreetKitUserVisible === setThisRegionStreetKitUserVisible) setActiveRegionStreetKitUserVisible = null;
        if (disposeActiveRegionStreetKit === disposeThisRegionStreetKit) disposeActiveRegionStreetKit = null;
        if(regionWater){waterReflection.unregisterWater(regionWater);regionWater=null;}
        if (activeRegionGroup === group) activeRegionGroup = undefined;
        kansaiRoot.remove(group);disposeGroup(group);
        for(const layer of [lamps.uniforms,traffic?.uniforms]){
          if(!layer)continue;
          const i=pointLayers.indexOf(layer);if(i>=0)pointLayers.splice(i,1);
        }
        terrain.uniforms.uRegionRoadsOn.value=0;
        terrain.uniforms.uRegionRoads.value=terrain.uniforms.uAerialWide.value;
        terrain.uniforms.uRegionClose.value=0;
        activeRegionPhoto=null;
        syncSlot0();
        setBuiltUniforms(coreBuilt, null);
        if (activeRegionCityHeight === regionCityHeight) activeRegionCityHeight = null;
        setCityHeightUniforms(coreCityHeightTex, coreCityHeightTex ? BUILDINGS_BOX : null, CITY_HEIGHT_MAX_M);
        outerExcluded=()=>false;
        buildingCollider?.unregisterSource(regionColliderId);
        buildingCollider?.unregisterSource(regionSacredColliderId);
        buildingCollider?.unregisterSource(regionCampusColliderId);
        if(forestMaskChanged)refreshForest(r.box);
        if(rebuildRegionRoads===rebuildThisRegionRoads)rebuildRegionRoads=null;
        if(resizeRegionRoads===resizeThisRegionRoads)resizeRegionRoads=null;
        road.dispose();built.dispose();regionCityHeight?.dispose();regionCityHeight=null;if(releaseData)data.dispose();shadow.invalidate();
        if(campusNormal && oldRegional){terrain.setRegionalNormal(oldRegional.normal,oldRegional.box,oldRegional.on);campusNormal.dispose();}
      };
      try {
      rebuildRegionRoads=rebuildThisRegionRoads;
      resizeRegionRoads=resizeThisRegionRoads;
      terrain.uniforms.uRegionRoads.value=road.texture;
      terrain.uniforms.uRegionRoadBox.value.set(...r.box);
      terrain.uniforms.uRegionRoadsOn.value=1;
      activeRegionPhoto={photo:data.photo,box:r.photo.box};
      city.setAerialTint(data.photo, r.photo.box);
      if (adaptiveQuality.tier > 0 && city.deferredMaterials.length) {
        const targetCity = city;
        schedulePostOpenUpgrade(async () => {
          if (released || pageHidden) return;
          await prepareCityMaterials(targetCity.deferredMaterials, prepare);
          if (!released && !pageHidden && !birdFlying) targetCity.enableFadeMaterials();
        }, 1, false);
      }
      syncSlot0();
      if(data.upgradeFile){
        const upgradeFile=data.upgradeFile,initialPhoto=data.photo;
        schedulePostOpenUpgrade(async()=>{
          if(released)return;
          const full=await loadTexture(upgradeFile,aniso,'low');
          if(released){full.dispose();return;}
          await uploadLiveTexture(full,()=>!released);
          if(released){full.dispose();return;}
          data.setPhoto(full);
          city.setAerialTint(full, r.photo.box);
          activeRegionPhoto={photo:full,box:r.photo.box};
          syncSlot0();
          initialPhoto.dispose();
        },0);
      }
      terrain.uniforms.uRegionClose.value=(detailedCampus||r.id==='uji-detail')?1:0;
      setBuiltUniforms(built, r.box);
      if (regionCityHeight) {
        if (!current() || pageHidden) {
          regionCityHeight.dispose();
          regionCityHeight = null;
          setCityHeightUniforms(null);
        } else {
          if (activeRegionCityHeight && activeRegionCityHeight !== regionCityHeight) {
            activeRegionCityHeight.dispose();
          }
          activeRegionCityHeight = regionCityHeight;
          setCityHeightUniforms(regionCityHeight, r.box, CITY_HEIGHT_MAX_M);
        }
      }
      reflectThisRegionStreetKit = (active: boolean) => {
        if (active === regionStreetKitInReflect) return;
        regionStreetKitInReflect = active;
        if (!regionStreetKit) return;
        if (active) {
          regionStreetKitSavedVis = regionStreetKit.group.visible;
          regionStreetKit.group.visible = false;
        } else {
          regionStreetKit.group.visible = regionStreetKitSavedVis;
        }
      };
      updateThisRegionStreetKit = (camPos: THREE.Vector3) => {
        regionStreetKit?.update(camPos);
      };
      setThisRegionStreetKitTier = (tier: number) => {
        if (regionStreetKit) {
          regionStreetKit.setQualityTier(tier <= 0 ? 0 : Math.min(tier, 2));
        }
      };
      setThisRegionStreetKitUserVisible = (visible: boolean) => {
        regionStreetKit?.setUserVisible(visible);
      };
      disposeThisRegionStreetKit = () => {
        if (regionStreetKit) {
          regionStreetKit.dispose();
          regionStreetKit = null;
        }
      };
      triggerRegionStreetKit = () => {
        if (
          released ||
          regionStreetKitLoaded ||
          regionStreetKitLoading ||
          regionStreetKitFailed ||
          adaptiveQuality.tier === 0 ||
          (coarse && adaptiveQuality.preset !== 'ultra') ||
          pageHidden
        ) {
          return;
        }
        regionStreetKitLoading = true;
        void (async () => {
          try {
            const { buildJapaneseStreetKitAsync } = await import('./japanese-street-kit');
            await nextAnimationFrame();
            if (released || pageHidden || adaptiveQuality.tier === 0) return;
            const kit = await buildJapaneseStreetKitAsync(env, hf, data.lines, coreRoadHeightFn ?? undefined, {
              tier: Math.min(adaptiveQuality.tier, 2),
              bounds: r.box,
              includeSkylinePylons: false,
              isBuilding: mask ? createExactBuildingFootprintFromCsr(mask.toCsr(), 0.25) : undefined,
            });
            if (released || pageHidden || Number(adaptiveQuality.tier) === 0) {
              kit.dispose();
              return;
            }
            await prepare(kit.group);
            if (released || pageHidden || Number(adaptiveQuality.tier) === 0) {
              kit.dispose();
              return;
            }
            if (regionStreetKitInReflect) {
              regionStreetKitSavedVis = kit.group.visible;
              kit.group.visible = false;
            }
            regionStreetKit = kit;
            regionStreetKitLoaded = true;
            group.add(kit.group);
            freezeStaticObject(kit.group);
            kit.setUserVisible(scoutingLayers.street);
            kit.setQualityTier(Math.min(adaptiveQuality.tier, 2));
            kit.update(camera.position);
            mustPaint = true;
          } catch (error) {
            regionStreetKitFailed = true;
            console.warn('Regional street kit unavailable', error);
          } finally {
            regionStreetKitLoading = false;
          }
        })();
      };
      ensureActiveRegionStreetKit = triggerRegionStreetKit;
      updateActiveRegionStreetKit = updateThisRegionStreetKit;
      setRegionStreetKitReflect = reflectThisRegionStreetKit;
      setActiveRegionStreetKitTier = setThisRegionStreetKitTier;
      setActiveRegionStreetKitUserVisible = setThisRegionStreetKitUserVisible;
      disposeActiveRegionStreetKit = disposeThisRegionStreetKit;
      pointLayers.push(lamps.uniforms);updatePointScale();
      activeRegionGroup = group;
      group.visible = renderOrigin.inKansai;
      addFrozen(kansaiRoot, group);cityLods.add(city);shadow.invalidate();
      setOverviewDetail(r);
      mustPaint = true;

      // Stage 2 (Seamless Enrichment): stream water, islands, sacred architecture, Kameoka campus,
      // moving traffic, forest masks, and colliders into the already-visible regional city.
      // Guard on `!released && !pageHidden` (NOT `current()`) so an aborted/failed switch to another
      // region never permanently amputates Stage 2 from the still-mounted active region.
      const stage2Alive = () => !released && !pageHidden;
      const stage2Step = async () => {
        if (loading.canDraw) await yieldFrameWork(0);
        else await yieldToBrowser();
        if (!stage2Alive()) throw new Error('Region Stage 2 superseded');
      };
      void (async () => {
        try {
          const hasLake = await data.lakePromise;
          if (!stage2Alive()) return;
          const [waterLines, regionForest] = await Promise.all([
            hasLake && data.lakeRemainderFile
              ? withoutTunnels(loadLines(data.lakeRemainderFile, r.lines.file, r.lines.box, r.lines.q)).catch(() => data.lines)
              : Promise.resolve(data.lines),
            forestBits(r.lines.file, r.id === 'yamashina' && hasLake),
          ]);
          if (!stage2Alive()) return;
          const wideWater = r.id === 'tennozan' || r.id === 'osaka';
          const waterEdge = wideWater ? (lite ? 80 : 60) : (lite ? 36 : 24);
          const nextWater = await prepareSteps(
            waterSteps(env, hf, waterLines, terrain.uniforms, waterEdge, undefined, r.id === 'yamashina' || wideWater),
            stage2Step,
          );
          await prepare(nextWater);
          await uploadModel(nextWater, stage2Alive);
          if (!stage2Alive()) {
            disposeGroup(nextWater);
            return;
          }
          regionWater = nextWater;
          group.add(nextWater);
          freezeStaticObject(nextWater);
          waterReflection.registerWater(nextWater);
          mustPaint = true;

          const regIslands = buildIslands(env, hf, waterLines);
          releaseObjectGeometriesOnUpload(regIslands);
          await prepare(regIslands);
          if (!stage2Alive()) {
            disposeGroup(regIslands);
            return;
          }
          group.add(regIslands);
          freezeStaticObject(regIslands);
          mustPaint = true;

          if (regionSacredList.length) {
            const nextSacred = await prepareSteps(
              await voxel.buildSacredLodStepsAsync(regionSacredList, (x, z) => hf.height(x, z), env, {
                lazyNear: true,
                onNearMeshCreated: (nearMesh) => {
                  releaseObjectGeometriesOnUpload(nearMesh);
                  freezeStaticObject(nearMesh);
                },
              }),
              stage2Step,
            );
            if (!stage2Alive()) {
              disposeGroup(nextSacred.group);
              return;
            }
            if (nextSacred.group.children.length) {
              nextSacred.group.name = `region-${r.id}-sacred`;
              nextSacred.updateLod(camera.position, {
                tier: adaptiveQuality.tier,
                focalPixels: pxPerM,
                groundY: hf.height(camera.position.x, camera.position.z),
              });
              await prepare(nextSacred.group);
              if (!stage2Alive()) {
                disposeGroup(nextSacred.group);
                return;
              }
              regionSacredLod = nextSacred;
              group.add(nextSacred.group);
              freezeStaticObject(nextSacred.group);
              sacredLods.add(nextSacred);
              shadow.invalidate(false);
              mustPaint = true;
            } else {
              nextSacred.dispose();
            }
          }

          if (detailedCampus) {
            const [{ buildKameokaCampus }, { kameokaClearing }] = await Promise.all([
              import('./kameoka-campus'),
              import('./kameoka-grounds'),
            ]);
            if (!stage2Alive()) return;
            regionKameokaClearing = kameokaClearing;
            const campusRaw = buildKameokaCampus(env, hf);
            const campus = (await voxel.voxelizeObjectInPlaceAsync(campusRaw, env, 1.25, { name: 'voxel-kameoka-campus' })).object;
            if (!stage2Alive()) {
              disposeGroup(campus);
              return;
            }
            await prepare(campus);
            if (!stage2Alive()) {
              disposeGroup(campus);
              return;
            }
            campusForColliders = campus;
            group.add(campus);
            casts(campus);
            freezeStaticObject(campus);
            if (meta.kameokaCampus) {
              const grid = meta.kameokaCampus.elevation;
              const nextNormal = normalTexture(grid, await normalMapBytes(hf, grid));
              if (!stage2Alive()) {
                nextNormal.dispose();
                return;
              }
              oldRegional = terrain.getRegionalNormal();
              campusNormal = nextNormal;
              terrain.setRegionalNormal(campusNormal, meta.kameokaCampus.box, 1);
            }
            shadow.invalidate(false);
            mustPaint = true;
          }

          const nextTraffic = await prepareSteps(
            await voxel.buildCarsStepsAsync(env, hf, data.lines, lite ? .25 : .45, roadHeight),
            stage2Step,
          );
          if (!stage2Alive()) {
            disposeGroup(nextTraffic.group);
            return;
          }
          await prepare(nextTraffic.group);
          if (!stage2Alive()) {
            disposeGroup(nextTraffic.group);
            return;
          }
          traffic = nextTraffic;
          group.add(nextTraffic.group);
          freezeStaticObject(nextTraffic.group);
          regionalDrive = nextTraffic.update;
          pointLayers.push(nextTraffic.uniforms);
          updatePointScale();
          mustPaint = true;

          mask = await createBuildingMaskAsync(data.buildings.boxes, data.buildings.polys, stage2Step);
          infrastructure = infrastructureMask(waterLines, r.box, regionForest);
          if (!stage2Alive()) return;
          const liveMask = mask;
          const liveInfra = infrastructure;
          outerExcluded = (x, z) =>
            liveMask(x, z) ||
            liveInfra(x, z) ||
            (detailedCampus && (isKameokaBuilding(x, z) || Boolean(regionKameokaClearing?.(x - KAMEOKA_CENTER.x, z - KAMEOKA_CENTER.z))));
          forestMaskChanged = true;
          refreshForest(r.box);

          const collider = await getBuildingColliderAsync();
          if (released || pageHidden) return;
          await collider.registerBoxGridSourceAsync(
            regionColliderId,
            r.box,
            data.buildings.boxes,
            regionPolys,
            (x, z) => hf.height(x, z),
            {
              boxFilter: (b) =>
                !replacesByodoin(b.x, b.z) &&
                !replacesRegionSacredFn(b.x, b.z) &&
                !replacesRegionCatalogFn(b.x, b.z) &&
                (!isOsakaLandmarkFn || !isOsakaLandmarkFn(b.x, b.z)) &&
                (!detailedCampus || !isKameokaBuilding(b.x, b.z)),
            },
            () => yieldFrameWork(5),
          );
          if (released || pageHidden) {
            collider.unregisterSource(regionColliderId);
            return;
          }
          if (regionSacredList.length) {
            const { sacredBuildingColliders } = await getColliderExtract();
            if (released || pageHidden) return;
            collider.registerPrimitiveSource(
              regionSacredColliderId,
              sacredBuildingColliders(regionSacredList, (x, z) => hf.height(x, z)),
            );
          }
          if (campusForColliders) {
            const { extractMeshVoxelCollidersAsync } = await getColliderExtract();
            if (released || pageHidden) return;
            const prims = await extractMeshVoxelCollidersAsync(campusForColliders, { cellXZ: 5, cellY: 4 });
            releaseObjectGeometriesOnUpload(campusForColliders);
            if (released || pageHidden) return;
            if (prims.length) collider.registerPrimitiveSource(regionCampusColliderId, prims);
          }
        } catch (error) {
          if (!released && !(error instanceof Error && error.message === 'Region Stage 2 superseded')) {
            console.warn(`Regional Stage 2 enrichment skipped: ${r.id}`, error);
          }
        }
      })();
      } catch(error) {release(false);throw error;}
      return ()=>release();
    },error=>console.warn('Neighbouring Kyoto area unavailable; retaining terrain',error));
    const regionManifest=await cityRegions;
    const easternBasin=regionManifest.regions.find(r=>r.id==='yamashina');
    const eastBackdropReady=openingEastBackdrop.then(photo=>{
      if(photo && easternBasin && !detailRegion && !districtBase && !liveWideSheet)terrain.setPhoto(0,photo,easternBasin.photo.box,false);
    });
    let lastAreaRequest:{id:string|null;promise?:Promise<void>;retry?:ReturnType<typeof setTimeout>}|undefined;
    let lastPhotoX=0,lastPhotoZ=0,lastCloseArea:string|null=null;
    const resolveCityRegion=(center:{x:number;z:number},bearing?:number)=>{
      const activeRegions=regional?regionManifest.regions.filter(r=>r.id!=='osaka'):regionManifest.regions;
      let region=bearing===undefined?regionAt(activeRegions,center):regionInView(activeRegions,center,bearing);
      if(region?.id==='kameoka'&&meta.kameokaCampus&&Math.hypot(center.x-KAMEOKA_CENTER.x,center.z-KAMEOKA_CENTER.z)<1300)
        region={...region,id:'kameoka-campus',photo:meta.kameokaCampus};
      if(region?.id==='uji'&&meta.byodoin&&Math.hypot(center.x-BYODOIN_CENTER.x,center.z-BYODOIN_CENTER.z)<2000)
        region={...region,id:'uji-detail',photo:meta.byodoin};
      return region;
    };
    ensureCityRegion=(center,bearing)=>{
      const region=resolveCityRegion(center,bearing);
      const id=region?.id??null;
      const changed=lastAreaRequest?.id!==id;
      const closeArea=meta.otokuni&&containsPhoto(meta.otokuni.box,center)?'otokuni':(id==='osaka'&&!regional)?'osaka':null;
      if(changed || closeArea!==lastCloseArea || bearing===undefined || (closeArea && Math.hypot(center.x-lastPhotoX,center.z-lastPhotoZ)>=600)){
        sharedSlot?.select(id==='tennozan');
        void closePhotos.update(closeArea?center:null);
        lastCloseArea=closeArea;
        lastPhotoX=center.x;lastPhotoZ=center.z;
      }
      if(!changed)return region && regionLoader.id!==id ? lastAreaRequest?.promise : undefined;
      clearTimeout(lastAreaRequest?.retry);
      const request:NonNullable<typeof lastAreaRequest>={id};
      lastAreaRequest=request;
      let delay=5000;
      const attempt=()=>{
        opts.onAreaLoading?.(!!region&&id!==regionLoader.id);
        const pending=regionLoader.request(region).finally(()=>{
          if(request!==lastAreaRequest)return;
          opts.onAreaLoading?.(false);
          if(region && regionLoader.id!==id){
            request.retry=setTimeout(attempt,delay);
            delay=Math.min(30000,delay*2);
          }
        });
        request.promise=pending;
        return pending;
      };
      return attempt();
    };
    prefetchCityRegion=(center)=>{
      const next=resolveCityRegion(center);
      if(next)regionLoader.prefetch(next);
      if((next?.id==='osaka'&&!regional)||(meta.otokuni&&containsPhoto(meta.otokuni.box,center)))void closePhotos.prefetch(center);
    };
    const osakaOverviewRemovers: (() => void)[] = [];
    let regionalCityReady = false;
    let southSampleRemove: (() => void) | undefined;
    let southOuterRemove: (() => void) | undefined;
    let southOuterBuildings: OverviewBuilding[] | undefined;
    let southResidentInstalled = false;
    let otokuniTennozanMask: ((x: number, z: number) => boolean) | null = null;
    const clearSouthSample = () => {
      southResidentInstalled = true;
      southSampleRemove?.();
      southSampleRemove = undefined;
    };
    const isTallOverviewSkyline = (b: OverviewBuilding) => b[4] >= 16 || (b[2] * b[3] >= 1800 && b[4] >= 13);
    const isTallResidentSkyline = (b: OverviewBuilding) => b[4] >= 18 || (b[2] * b[3] >= 2200 && b[4] >= 15);
    const refineSouthOuter = async (mask: (x: number, z: number) => boolean) => {
      otokuniTennozanMask = mask;
      const source = southOuterBuildings;
      if (!source) return;
      southOuterBuildings = undefined;
      const filtered = source.filter((b) => isTallOverviewSkyline(b) && !mask(b[0], b[1]));
      const { buildTiledOverview } = await getSouthOverview();
      const next = await buildTiledOverview(env, filtered, (x, z) => hf.height(x, z));
      next.mesh.name = 'south-overview';
      await prepare(next.mesh);
      southOuterRemove?.();
      southOuterRemove = installOverview(next);
    };

    const residentYield = () => loading.canDraw ? yieldFrameWork(0) : yieldToBrowser();
    const buildResCity = voxel.buildResidentCity;
    const thinResidentData = <T extends { boxes: typeof buildings.boxes; polys: typeof buildings.polys }>(data: T): T => (
      adaptiveQuality.tier === 0 || lite
        ? { ...data, boxes: data.boxes.filter((b) => b.w * b.d > 75 || b.h > 9) }
        : data
    );
    const effectiveBuildingTier = (): QualityTier =>
      (coarse && adaptiveQuality.preset !== 'ultra')
        ? (Math.min(adaptiveQuality.tier, 1) as QualityTier)
        : adaptiveQuality.tier;
    const initialLodOpts = (): CityLodOptions => ({
      tier: effectiveBuildingTier(),
      focalPixels: pxPerM,
      groundY: hf.height(camera.position.x, camera.position.z),
    });
    let residentSouthDone = false;
    let residentSouthJob: Promise<boolean> | undefined;
    const ensureResidentSouth = (priority?: RequestPriority) => {
      if (residentSouthDone) return Promise.resolve(true);
      return residentSouthJob ??= getSouthSurvey(priority).then(async survey=>{
        if(!survey)return false;
        const viewData = thinResidentData(survey.buildings);
        const skyline=await buildResCity(env,hf,viewData,survey.region.box,residentYield,{disableDetailStore:lite||adaptiveQuality.tier<=1});
        skyline.mesh.name='southern-basin-buildings';
        skyline.lodMesh.name='southern-basin-buildings-lod';
        await Promise.all([prepare(skyline.mesh),prepare(skyline.lodMesh)]);
        basinLod.register(viewData);
        buildingCache.delete(survey.region.buildings.file);
        southSurveyPromise = undefined;
        residentSouthDone = true;
        residentSouthJob = undefined;
        skyline.updateLod(camera.position,initialLodOpts());
        registerResidentLod(skyline);
        installOverview(skyline,basinLod.detail);
        clearSouthSample();
        mustPaint = true;
        void (async () => {
          try {
            const collider = await getBuildingColliderAsync();
            if (pageHidden) return;
            await collider.registerBoxGridSourceAsync('resident-south', survey.region.box, survey.buildings.boxes, survey.buildings.polys, (x, z) => hf.height(x, z), undefined, () => yieldFrameWork(5));
          } catch {}
        })();
        return true;
      }).catch(error=>{residentSouthJob=undefined;console.warn('Southern survey unavailable; using sampled skyline',error);return false;});
    };
    let residentEastDone = false;
    let residentEastJob: Promise<void> | undefined;
    const ensureResidentEast = (priority?: RequestPriority) => {
      if (residentEastDone) return Promise.resolve();
      return residentEastJob ??= getEastSurvey(priority).then(async survey=>{
        if(!survey)return;
        const viewData = thinResidentData(survey.buildings);
        const skyline=await buildResCity(env,hf,viewData,undefined,residentYield,{disableDetailStore:lite||adaptiveQuality.tier<=1});
        skyline.mesh.name='yamashina-survey';
        skyline.lodMesh.name='yamashina-survey-lod';
        await Promise.all([prepare(skyline.mesh),prepare(skyline.lodMesh)]);
        const update=(region:CityRegion|null)=>{const show=region?.id!=='yamashina';skyline.mesh.visible=show;skyline.lodMesh.visible=show;};
        basinLod.register(viewData);
        buildingCache.delete(survey.region.buildings.file);
        eastSurveyPromise = undefined;
        residentEastDone = true;
        residentEastJob = undefined;
        update(detailRegion);overviews.push(update);
        skyline.updateLod(camera.position,initialLodOpts());
        registerResidentLod(skyline);
        addFrozen(basinLod.detail, skyline.mesh, skyline.lodMesh);
        mustPaint = true;
        void (async () => {
          try {
            const collider = await getBuildingColliderAsync();
            if (pageHidden) return;
            await collider.registerBoxGridSourceAsync('resident-yamashina', boundsOfBuildings(survey.buildings), survey.buildings.boxes, survey.buildings.polys, (x, z) => hf.height(x, z), undefined, () => yieldFrameWork(5));
          } catch {}
        })();
      }).catch(error=>{residentEastJob=undefined;console.warn('Yamashina survey unavailable',error);});
    };
    let residentEastFillDone = false;
    let residentEastFillJob: Promise<void> | undefined;
    const ensureResidentEastFill = (priority?: RequestPriority) => {
      if (residentEastFillDone) return Promise.resolve();
      return residentEastFillJob ??= getEastFill(priority).then(async data=>{
        // These footprints have no detailed counterpart on either side of the ward edge.
        const viewData = thinResidentData(data);
        const skyline=await buildResCity(env,hf,viewData,undefined,residentYield,{disableDetailStore:lite||adaptiveQuality.tier<=1});
        skyline.mesh.name='yamashina-basin';
        skyline.lodMesh.name='yamashina-basin-lod';
        await Promise.all([prepare(skyline.mesh),prepare(skyline.lodMesh)]);
        basinLod.register(viewData);
        eastFillPromise = undefined;
        residentEastFillDone = true;
        residentEastFillJob = undefined;
        skyline.updateLod(camera.position,initialLodOpts());
        registerResidentLod(skyline);
        addFrozen(basinLod.detail, skyline.mesh, skyline.lodMesh);
        mustPaint = true;
        void (async () => {
          try {
            const collider = await getBuildingColliderAsync();
            if (pageHidden) return;
            await collider.registerBoxGridSourceAsync('resident-yamashina-basin', boundsOfBuildings(data), data.boxes, data.polys, (x, z) => hf.height(x, z), undefined, () => yieldFrameWork(5));
          } catch {}
        })();
      }).catch(error=>{residentEastFillJob=undefined;console.warn('Yamashina basin outlines unavailable',error);});
    };
    const residentWestDone: Partial<Record<'otokuni' | 'otokuni-tennozan', ((x: number, z: number) => boolean) | null>> = {};
    const residentWestJobs: Partial<Record<'otokuni' | 'otokuni-tennozan', Promise<((x: number, z: number) => boolean) | null>>> = {};
    const ensureResidentWest = (name: 'otokuni' | 'otokuni-tennozan', priority?: RequestPriority) => {
      if (name in residentWestDone) return Promise.resolve(residentWestDone[name] ?? null);
      return residentWestJobs[name] ??= getWestSurvey(name, priority).then(async data=>{
        if(!data)return null;
        const sampledRoofMask=name==='otokuni-tennozan'?await createBuildingMaskAsync(data.boxes,data.polys,residentYield):null;
        const viewData = thinResidentData(data);
        const skyline=await buildResCity(env,hf,viewData,undefined,residentYield,{disableDetailStore:lite||adaptiveQuality.tier<=1});
        skyline.mesh.name=name;
        skyline.lodMesh.name=`${name}-lod`;
        await Promise.all([prepare(skyline.mesh),prepare(skyline.lodMesh)]);
        if(name==='otokuni-tennozan'){
          // Only these footprints have a counterpart in the detailed confluence survey.
          // The southern ward rectangle also covers Muko but supplies no houses there.
          const update=(region:CityRegion|null)=>{const show=region?.id!=='tennozan';skyline.mesh.visible=show;skyline.lodMesh.visible=show;};
          update(detailRegion);overviews.push(update);
        }
        basinLod.register(viewData);
        delete westSurveyPromises[name];
        residentWestDone[name] = sampledRoofMask;
        delete residentWestJobs[name];
        skyline.updateLod(camera.position,initialLodOpts());
        registerResidentLod(skyline);
        addFrozen(basinLod.detail, skyline.mesh, skyline.lodMesh);
        mustPaint = true;
        if(sampledRoofMask)await refineSouthOuter(sampledRoofMask);
        void (async () => {
          try {
            const collider = await getBuildingColliderAsync();
            if (pageHidden) return;
            await collider.registerBoxGridSourceAsync(`resident-${name}`, boundsOfBuildings(data), data.boxes, data.polys, (x, z) => hf.height(x, z), undefined, () => yieldFrameWork(5));
          } catch {}
        })();
        return sampledRoofMask;
      }).catch(error=>{
        delete residentWestJobs[name];
        console.warn(`Western basin roofs unavailable: ${name}`,error);
        return null;
      });
    };
    let basinTransportDone = !meta.basinTransport;
    let releaseCoreLinesHook: () => void = () => {};
    let basinTransportPromise: Promise<void> | undefined;
    const ensureBasinTransport = () => {
      if (!meta.basinTransport) {
        basinTransportDone = true;
        releaseCoreLinesHook();
        return Promise.resolve();
      }
      // Check Tier 0 BEFORE memoizing so raising quality later still loads basinTransport & 3D lamps.
      if (adaptiveQuality.tier === 0) return Promise.resolve();
      return basinTransportPromise ??= (async () => {
        try {
          const nextTransport = await loadLines(undefined, meta.basinTransport!.file, meta.basinTransport!.box, meta.basinTransport!.q, 'high')
            .catch(error => { console.warn('Basin street network unavailable', error); return []; });
          if (!nextTransport.length || pageHidden) {
            basinTransportPromise = undefined;
            return;
          }
          const baseLines = lines.length > 0
            ? lines
            : await withoutTunnels(loadLines(waterFiles, undefined, undefined, undefined, 'low')).catch(() => []);
          if (!baseLines.length || pageHidden) {
            basinTransportPromise = undefined;
            return;
          }
          transportLines = nextTransport;
          roadBox[3] = meta.basinTransport!.box[3];
          coreRoadLines = baseLines.concat(transportLines);
          bakeCoreRoads(coreRoadLines);
          terrain.uniforms.uRoadBox.value.set(...roadBox);
          // Populate real 3D streetlamps along z=6200..13300 (outside core BUILDINGS_BOX),
          // dynamically clipping away whichever detailed region box is currently active.
          const outerRoadLines = filterRoadLinesOutsideBox(nextTransport, BUILDINGS_BOX);
          if (outerRoadLines.length && !pageHidden) {
            const basinLamps = await prepareSteps(
              buildLampsSteps(env, hf, outerRoadLines, lite ? .4 : .7),
              residentYield,
            );
            if (pageHidden) {
              disposeGroup(basinLamps.points);
              return;
            }
            releaseObjectGeometriesOnUpload(basinLamps.points, { keep: ['position', 'uv', 'index'], skipBounds: true });
            await prepare(basinLamps.points);
            if (!pageHidden) {
              basinLamps.setExcludeBox(detailRegion?.box ?? null);
              overviews.push((region) => basinLamps.setExcludeBox(region?.box ?? null));
              pointLayers.push(basinLamps.uniforms);
              basinLampsMesh = basinLamps.points;
              basinLampsMesh.visible = renderOrigin.inKansai && env.uCity.value > 0.16 && camera.position.lengthSq() < 65000 * 65000;
              addFrozen(kansaiRoot, basinLamps.points);
              updatePointScale();
            } else {
              disposeGroup(basinLamps.points);
            }
          }
          mustPaint = true;
        } finally {
          basinTransportDone = true;
          releaseCoreLinesHook();
        }
      })();
    };
    // Unified camera-driven streaming scheduler: NEVER bypass `postOpenUpgrades` with off-view surveys.
    // Opening and view switches both rank surveys + basinTransport strictly by forward frustum and distance.
    const scheduledSurveyKeys = new Set<StreamSurveyKey>();
    const runStreamSurveyKey = async (key: StreamSurveyKey): Promise<void> => {
      if (pageHidden) {
        scheduledSurveyKeys.delete(key);
        return;
      }
      const skipHeavy = adaptiveQuality.tier === 0 || coarse;
      const camDist = Math.hypot(camera.position.x, camera.position.z);
      const viewDist = Math.hypot(VIEW.eye.x, VIEW.eye.z);
      const farFromKyoto = Math.min(camDist, viewDist) > 24000;
      if (key === 'basinTransport') {
        if (adaptiveQuality.tier === 0 || farFromKyoto) {
          scheduledSurveyKeys.delete(key);
          return;
        }
        await ensureBasinTransport();
        if (!basinTransportPromise) scheduledSurveyKeys.delete(key);
        return;
      }
      if (key === 'biwa') {
        openingLake = ensureLake();
        await openingLake;
        return;
      }
      if (skipHeavy || farFromKyoto) {
        // Release from scheduled set so returning to Kyoto or raising quality tier later can load it.
        scheduledSurveyKeys.delete(key);
        return;
      }
      if (key === 'south') await ensureResidentSouth('low');
      else if (key === 'otokuni') await ensureResidentWest('otokuni', 'low');
      else if (key === 'otokuniTennozan') await ensureResidentWest('otokuni-tennozan', 'low');
      else if (key === 'yamashina') await ensureResidentEast('low');
      else if (key === 'yamashinaBasin') await ensureResidentEastFill('low');
      else if (key === 'eastBackdrop') await ensureEastBackdrop('low');
    };
    const scheduleStreamSurvey = (key: StreamSurveyKey, priority: number, essential = false) => {
      if (scheduledSurveyKeys.has(key)) {
        reprioritizePostOpenUpgrade(key, priority, essential);
        return;
      }
      scheduledSurveyKeys.add(key);
      const onCancel = () => {
        scheduledSurveyKeys.delete(key);
        if (key === 'basinTransport') {
          basinTransportDone = true;
          releaseCoreLinesHook();
        }
      };
      schedulePostOpenUpgrade(async () => {
        await runStreamSurveyKey(key);
      }, priority, essential, onCancel, key);
    };
    promoteViewStreaming = (viewDef, targetCenter) => {
      // Skip Kyoto-basin survey promotion for distant Kansai viewpoints (> 24 km away, e.g. Osaka/Nara/KIX).
      if (Math.hypot(viewDef.eye.x, viewDef.eye.z) > 24000) return;
      const activeRegionId = targetCenter
        ? (resolveCityRegion(targetCenter)?.id ?? null)
        : (detailRegion?.id ?? lastAreaRequest?.id ?? null);
      const plan = planViewStreaming(viewDef, activeRegionId);
      for (const entry of plan) {
        if (entry.tier === 'onInteract' && entry.key !== 'basinTransport') {
          // Demote any previously queued now-off-cone surveys so the new viewpoint's midground runs first.
          if (scheduledSurveyKeys.has(entry.key)) reprioritizePostOpenUpgrade(entry.key, entry.priority, false);
          continue;
        }
        scheduleStreamSurvey(entry.key, entry.priority, entry.priority < 0);
      }
    };
    const warmDeferredSurveys = () => {
      if (adaptiveQuality.tier === 0 || coarse) return;
      if (Math.hypot(VIEW.eye.x, VIEW.eye.z) > 24000 && Math.hypot(camera.position.x, camera.position.z) > 24000) return;
      // Route remaining off-cone surveys through the unified queue at lowest priority (5)
      // so they NEVER starve the active foreground region (-3), basinTransport (-2), or midground (-1).
      const plan = planViewStreaming(VIEW, detailRegion?.id ?? lastAreaRequest?.id ?? null);
      for (const entry of plan) {
        if (!scheduledSurveyKeys.has(entry.key)) {
          scheduleStreamSurvey(entry.key, Math.max(entry.priority, 5), false);
        }
      }
    };
    // Open the first complete view and enable controls as soon as core meshes, opening aerials, and Frame-1
    // shaders are ready. Stream any outer opening city region (e.g. Tennozan / Kameoka Campus) FIRST
    // at Priority -3 so foreground 3D cities mount within ~1-3 s ahead of distant/core cosmetics.
    const shareFreePos =
      opts.initialShare?.m === 'free' && opts.initialShare.fp
        ? { x: opts.initialShare.fp[0], z: opts.initialShare.fp[2] }
        : null;
    const openingViewCenter = shareFreePos ?? landscapeCenter(VIEW);
    const openingCityRegion = resolveCityRegion(openingViewCenter);
    const openingInCore = isViewInCore(openingViewCenter);
    const openingLowBasin = Boolean(
      shareFreePos &&
        Math.abs(shareFreePos.x) < 12_200 &&
        Math.abs(shareFreePos.z) < 12_200 &&
        (opts.initialShare?.fp?.[1] ?? 999) < 260,
    );
    const coreBridgePrio = openingInCore ? -1 : 2;
    const coreDecorPrio = openingLowBasin ? -2 : openingInCore ? 0 : 2;
    const openingRegionalPhotoTracked = loading.track(openingRegionalPhoto, 2);
    const shadersReady = Promise.all([Promise.all(earlyPrograms), scenePrograms, streetPrograms]).finally(() => {
      reportShaderProgress(1);
    });
    await Promise.all([openingRegionalPhotoTracked, shadersReady]);
    forest.enableStreamFade();
    loading.built();
    setLiveScene(true);
    mustPaint = true;
    opts.onBuilt?.();
    if (openingCityRegion) {
      schedulePostOpenUpgrade(async () => {
        await (ensureCityRegion?.(openingViewCenter) ?? Promise.resolve()).catch(() => {});
        prefetchCityRegion?.(openingViewCenter, view);
      }, -3, true);
    }
    promoteViewStreaming(VIEW, openingViewCenter);
    // Retain zero-network regional warmup materials so Three.js WebGLPrograms keeps usedTimes >= 1
    // and never evicts precompiled regional shaders before streamed districts/landmarks arrive.
    // On KHR_parallel_shader_compile browsers (desktop/modern mobile), precompile regional-ground &
    // regional-city off-thread early (Priority 1) so jumping to Itami/Osaka/Kobe never stalls 10 s on
    // cold D3D11/ANGLE FXC compilation.
    const retainedWarmupMaterials: THREE.Material[] = [];
    if (!coarse && renderer.extensions.has('KHR_parallel_shader_compile')) {
      schedulePostOpenUpgrade(async () => {
        // Avoid competing for ANGLE/FXC shader compiler threads while navigating directly to a nationwide destination.
        if (waitingForGround || !renderOrigin.inKansai || Boolean(nationwideLoad)) return;
        const [{ createRegionalGroundWarmupMesh }, { createRegionalCityWarmupMesh }] = await Promise.all([
          import('./regional-ground'),
          import('./regional-city'),
        ]);
        const regGround = createRegionalGroundWarmupMesh(env);
        regGround.mesh.layers.enable(SHADOW_LAYER);
        const regCity = createRegionalCityWarmupMesh(env);
        retainedWarmupMaterials.push(regGround.material, regCity.material);
        try {
          // Warm regional-ground first so ANGLE/FXC finishes the terrain shader without competing with regional-city variants.
          await prepareWithPriority(regGround.mesh, 'idle');
          await prepareWithPriority(regCity.mesh, 'idle');
        } finally {
          regGround.disposeGeometry();
          regCity.disposeGeometry();
        }
      }, 1, true);
    }
    schedulePostOpenUpgrade(async () => {
      if (!renderer.extensions.has('KHR_parallel_shader_compile')) {
        const [
          { createLandmarkNightWarmupGroup },
          { createBiwaBridgesWarmupMesh },
          { createRegionalFireworksWarmupPoints },
          { createRegionalCityWarmupMesh },
          { createRegionalGroundWarmupMesh },
        ] = await Promise.all([
          import('./landmark-night'),
          import('./biwa-bridges'),
          import('./regional-fireworks'),
          import('./regional-city'),
          import('./regional-ground'),
        ]);
        if (birdFlying) return;
        const biwa = createBiwaBridgesWarmupMesh(env);
        const fw = createRegionalFireworksWarmupPoints(env);
        const regCity = createRegionalCityWarmupMesh(env);
        const regGround = createRegionalGroundWarmupMesh(env);
        const lm = createLandmarkNightWarmupGroup(env);
        retainedWarmupMaterials.push(biwa.material, fw.material, regCity.material, regGround.material, ...lm.materials);
        try {
          await prepareWithPriority(biwa.mesh, 'idle');
          await prepareWithPriority(fw.points, 'idle');
          await prepareWithPriority(regCity.mesh, 'idle');
          await prepareWithPriority(regGround.mesh, 'idle');
          await prepareWithPriority(lm.group, 'idle');
        } finally {
          biwa.disposeGeometry();
          fw.disposeGeometry();
          regCity.disposeGeometry();
          regGround.disposeGeometry();
          lm.disposeGeometry();
        }
      }
    }, 4);

    const liveStep = () => yieldFrameWork(0);
    const applyNightLightsLive = (bytes: Uint8Array) => {
      const liveMaps: Record<string, Uint8Array> = {};
      const farImg = normalFar.image as { data?: Uint8Array } | undefined;
      if (farImg?.data) liveMaps[meta.far.file] = farImg.data;
      const outerImg = outerNormal?.image as { data?: Uint8Array } | undefined;
      if (outerNormal && meta.outer && outerImg?.data) liveMaps[meta.outer.file] = outerImg.data;
      if (!Object.keys(liveMaps).length) return;
      try {
        applySouthernNightLights(bytes, [meta.far, meta.outer], liveMaps);
        normalFar.needsUpdate = true;
        if (outerNormal) outerNormal.needsUpdate = true;
      } catch (error) {
        console.warn('Southern road lighting unavailable', error);
      }
    };

    // Priority -1 (instant post-open): bake distant forest impostors, start terrace worker, mount
    // deferred Kamo bridges & sacred roofs, and kick off colliders + Eagle rig warmup right after Frame 1.
    schedulePostOpenUpgrade(async () => {
      terrain.startTerraceWorker();
      const impWarmup = forest.getImpostorWarmupMeshes();
      if (impWarmup.length) {
        const rawBakeMeshes = impWarmup.filter((m) => (m as THREE.Mesh).material instanceof THREE.RawShaderMaterial);
        const sceneImpMeshes = impWarmup.filter((m) => !((m as THREE.Mesh).material instanceof THREE.RawShaderMaterial));
        await Promise.all([
          rawBakeMeshes.length ? post.prepareOffscreenMeshes(rawBakeMeshes) : Promise.resolve(),
          ...sceneImpMeshes.map((m) => prepare(m)),
        ]);
      }
      await forest.bakeImpostorsAsync();
      mustPaint = true;
    }, -1, true);
    schedulePostOpenUpgrade(async () => {
      if (!bridgesDone) {
        try {
          await mountBridgesAsync();
        } catch (error) {
          console.warn('Kamo bridges unavailable', error);
          bridgesDone = true;
        } finally {
          maybeReleaseCoreLines();
        }
      }
      if (!skipCoreSacredAtBoot) {
        await mountCoreSacredAsync().catch((error) => console.warn('Sacred blocks unavailable', error));
      }
      void registerCoreCollidersAsync();
      void ensureBirdRig('idle');
    }, coreBridgePrio, openingInCore);
    // Warm deferred building LOD fade & detail shaders and enable smooth Bayer transitions post-open
    // (non-essential so flying never gets interrupted by 75 KB fade shader compiles, and skipped on Tier 0).
    schedulePostOpenUpgrade(async () => {
      if (adaptiveQuality.tier > 0 && city.deferredMaterials.length) {
        await prepareCityMaterials(city.deferredMaterials, prepare);
        kyotoDetailMatReady = true;
        if (!pageHidden && !birdFlying) city.enableFadeMaterials();
      }
      if (!isOpeningDark) {
        await Promise.all([mountKiyomizuBeam(), mountBonfires(), mountBeacons()]);
      }
    }, 1, false);
    // Prefetch adjacent basin region when opening inside central Kyoto (outer opening regions already ran at -3).
    if (!openingCityRegion) {
      schedulePostOpenUpgrade(async () => {
        await (ensureCityRegion?.(landscapeCenter(VIEW)) ?? Promise.resolve());
        prefetchCityRegion?.(landscapeCenter(VIEW), view);
      }, -1, true);
    }
    if (openingViewCenter.x < -6000) {
      schedulePostOpenUpgrade(async () => {
        await loadOverview('tamba');
      }, -2, true);
    }
    if (
      priorities.south === 'opening' ||
      priorities.otokuni === 'opening' ||
      priorities.otokuniTennozan === 'opening' ||
      openingViewCenter.z > 4000
    ) {
      // Priority -2 (before forest impostors & multi-MB ensureCityRegion) so 80 KB South Kyoto /
      // Nagaokakyo / Fushimi 3D buildings populate the plain within ~150 ms of Frame 1.
      schedulePostOpenUpgrade(async () => {
        await loadOverview('south');
      }, -2, true);
    }

    // Split Priority 0 into individual bird-flight-pausable tasks so clicking Bird Flight right after
    // entering immediately pauses all non-essential background geometry builds and network downloads.
    let vRoadsHandle: Awaited<ReturnType<typeof voxel.buildRoadsAsync>> | null = null;
    let vPropsHandle: Awaited<ReturnType<typeof voxel.buildStreetPropsAsync>> | null = null;
    let streetlifeHandle: import('./streetlife-atlas').StreetlifeAtlasResult | null = null;
    let jpStreetKitHandle: import('./japanese-street-kit').JapaneseStreetKitResult | null = null;
    let streetPedsHandle: import('./street-pedestrians').StreetPedestriansResult | null = null;
    let seasonalIllumHandle: import('./seasonal-illumination').SeasonalIlluminationResult | null = null;
    let sakuraGionHandle: import('./kyoto-sakura-gion-details').KyotoSakuraGionResult | null = null;
    let deferredLandmarksMesh: THREE.Object3D | null = null;
    let vRoadsSavedVis = true;
    let vPropsSavedVis = true;
    let streetlifeSavedVis = true;
    let jpStreetKitSavedVis = true;
    let streetPedsSavedVis = true;
    let seasonalIllumSavedVis = true;
    let sakuraGionSavedVis = true;
    let carsSavedVis = true;
    let deferredLandmarksSavedVis = true;
    let extrasInReflection = false;
    setVoxelExtrasReflect = (active: boolean) => {
      if (active === extrasInReflection) return;
      extrasInReflection = active;
      if (active) {
        if (vRoadsHandle) { vRoadsSavedVis = vRoadsHandle.group.visible; vRoadsHandle.group.visible = false; }
        if (vPropsHandle) { vPropsSavedVis = vPropsHandle.group.visible; vPropsHandle.group.visible = false; }
        if (streetlifeHandle) { streetlifeSavedVis = streetlifeHandle.group.visible; streetlifeHandle.group.visible = false; }
        if (jpStreetKitHandle) { jpStreetKitSavedVis = jpStreetKitHandle.group.visible; jpStreetKitHandle.group.visible = false; }
        if (streetPedsHandle) { streetPedsSavedVis = streetPedsHandle.group.visible; streetPedsHandle.group.visible = false; }
        if (seasonalIllumHandle) { seasonalIllumSavedVis = seasonalIllumHandle.group.visible; seasonalIllumHandle.group.visible = false; }
        if (sakuraGionHandle) { sakuraGionSavedVis = sakuraGionHandle.group.visible; sakuraGionHandle.group.visible = false; }
        if (cars) { carsSavedVis = cars.group.visible; cars.group.visible = false; }
        if (deferredLandmarksMesh) { deferredLandmarksSavedVis = deferredLandmarksMesh.visible; deferredLandmarksMesh.visible = false; }
      } else {
        if (vRoadsHandle) vRoadsHandle.group.visible = vRoadsSavedVis;
        if (vPropsHandle) vPropsHandle.group.visible = vPropsSavedVis;
        if (streetlifeHandle) streetlifeHandle.group.visible = streetlifeSavedVis;
        if (jpStreetKitHandle) jpStreetKitHandle.group.visible = jpStreetKitSavedVis;
        if (streetPedsHandle) streetPedsHandle.group.visible = streetPedsSavedVis;
        if (seasonalIllumHandle) seasonalIllumHandle.group.visible = seasonalIllumSavedVis;
        if (sakuraGionHandle) sakuraGionHandle.group.visible = sakuraGionSavedVis;
        if (cars) cars.group.visible = carsSavedVis;
        if (deferredLandmarksMesh) deferredLandmarksMesh.visible = deferredLandmarksSavedVis;
      }
    };
    let vRoadsLoaded = false;
    let vRoadsLoading = false;
    let vRoadsPromise: Promise<void> | null = null;
    let vPropsDone = false;
    let streetlifeLoaded = false;
    let streetlifeLoading = false;
    let streetlifeDone = false;
    let jpStreetKitLoaded = false;
    let jpStreetKitLoading = false;
    let jpStreetKitDone = false;
    let streetPedsLoaded = false;
    let streetPedsLoading = false;
    let streetPedsDone = false;
    let seasonalIllumLoaded = false;
    let seasonalIllumLoading = false;
    let sakuraGionLoaded = false;
    let sakuraGionLoading = false;
    let carsDone = false;
    let lampsDone = openingLampsMounted;
    let railwaysDone = false;
    const maybeReleaseCoreLines = () => {
      if (vRoadsLoading || streetlifeLoading || jpStreetKitLoading || streetPedsLoading) return;
      if (!bridgesDone || !vPropsDone || !streetlifeDone || !jpStreetKitDone || !streetPedsDone || !carsDone || !lampsDone || !basinTransportDone || !railwaysDone) return;
      if (!vRoadsLoaded && adaptiveQuality.tier > 0 && !(coarse && adaptiveQuality.preset !== 'ultra')) return;
      if (!hasReleasedStaticBuffers()) return;
      lines.length = 0;
      transportLines = [];
      coreRoadLines = [];
    };
    releaseCoreLinesHook = maybeReleaseCoreLines;
    const ensureVoxelRoads = () => {
      if (vRoadsLoaded || vRoadsLoading || adaptiveQuality.tier === 0 || (coarse && adaptiveQuality.preset !== 'ultra') || pageHidden) return;
      vRoadsLoading = true;
      vRoadsPromise = (async () => {
        try {
          const roadLines = lines.length > 0 ? lines.slice() : await withoutTunnels(loadLines(waterFiles));
          await nextAnimationFrame();
          const buildTier = adaptiveQuality.tier;
          if (buildTier === 0 || pageHidden) return;
          const vRoads = await voxel.buildRoadsAsync(env, hf, roadLines, roadHeight, {
            tier: buildTier,
            isBuilding: exactBuildingFootprint,
          });
          if (pageHidden) {
            vRoads.dispose();
            return;
          }
          vRoadsHandle = vRoads;
          vRoadsLoaded = true;
          await nextAnimationFrame();
          if (pageHidden) return;
          await prepare(vRoads.group);
          basinLod.detail.add(vRoads.group);
          updateVoxelRoads = vRoads.update;
          vRoads.setQualityTier(adaptiveQuality.tier);
          vRoads.update(camera.position);
          mustPaint = true;
        } catch (error) {
          console.warn('Voxel roads unavailable', error);
        } finally {
          vRoadsLoading = false;
          maybeReleaseCoreLines();
        }
      })();
      void vRoadsPromise;
    };
    let extrasDisposed = false;
    const ensureStreetlife = () => {
      if (
        streetlifeLoaded ||
        streetlifeLoading ||
        adaptiveQuality.tier === 0 ||
        (coarse && adaptiveQuality.preset !== 'ultra') ||
        pageHidden ||
        extrasDisposed
      ) {
        return;
      }
      streetlifeLoading = true;
      void (async () => {
        try {
          const { buildStreetlifeAtlasAsync } = await import('./streetlife-atlas');
          await nextAnimationFrame();
          const buildTier = adaptiveQuality.tier;
          if (buildTier === 0 || pageHidden || extrasDisposed) return;

          const hasCoreBuffers = Boolean(colliderBoxes && colliderBoxes.length > 0);
          const loadedBuildings = hasCoreBuffers ? null : await loadBuildings();
          const guardBoxes = hasCoreBuffers ? colliderBoxes!.slice() : loadedBuildings!.boxes;
          const signHostBoxes = hasCoreBuffers
            ? guardBoxes.filter((b) => cityKeep(b) && !stationExcludedSet.has(b))
            : guardBoxes.filter((b) => cityKeep(b));
          const signHostPolys = hasCoreBuffers
            ? (colliderPolys ?? []).filter((p) => !stationExcludedSet.has(p))
            : loadedBuildings!.polys;
          const slLines = lines.length > 0 ? lines.slice() : await withoutTunnels(loadLines(waterFiles));
          if (adaptiveQuality.tier === 0 || pageHidden || extrasDisposed) return;

          const sl = await buildStreetlifeAtlasAsync(
            env,
            hf,
            guardBoxes,
            slLines,
            adaptiveQuality.tier,
            { signHostBoxes, signHostPolys },
          );
          if (extrasDisposed || pageHidden) {
            sl.dispose();
            return;
          }
          await nextAnimationFrame();
          if (extrasDisposed || pageHidden) {
            sl.dispose();
            return;
          }
          await prepare(sl.group);
          if (extrasDisposed || pageHidden) {
            sl.dispose();
            return;
          }
          if (extrasInReflection) {
            streetlifeSavedVis = sl.group.visible;
            sl.group.visible = false;
          }
          streetlifeHandle = sl;
          streetlifeLoaded = true;
          addFrozen(basinLod.detail, sl.group);
          updateVoxelStreetlife = sl.update;
          sl.setQualityTier(adaptiveQuality.tier);
          sl.update(camera.position);
          mustPaint = true;
        } catch (error) {
          console.warn('Streetlife atlas unavailable', error);
        } finally {
          streetlifeLoading = false;
          streetlifeDone = true;
          streetlifeColliderReady = true;
          maybeClearCoreColliderBuffers();
          maybeReleaseCoreLines();
        }
      })();
    };
    const ensureJpStreetKit = () => {
      if (
        jpStreetKitLoaded ||
        jpStreetKitLoading ||
        adaptiveQuality.tier === 0 ||
        (coarse && adaptiveQuality.preset !== 'ultra') ||
        pageHidden ||
        extrasDisposed
      ) {
        return;
      }
      jpStreetKitLoading = true;
      void (async () => {
        try {
          const [{ buildJapaneseStreetKitAsync }, { getDefaultKyotoStreetMeta }] = await Promise.all([
            import('./japanese-street-kit'),
            import('./osm-street-meta'),
          ]);
          if (vRoadsPromise && !vRoadsHandle) {
            await vRoadsPromise.catch(() => undefined);
          }
          await nextAnimationFrame();
          const buildTier = adaptiveQuality.tier;
          if (buildTier === 0 || pageHidden || extrasDisposed) return;

          const kitLines = lines.length > 0 ? lines.slice() : await withoutTunnels(loadLines(waterFiles));
          if (adaptiveQuality.tier === 0 || pageHidden || extrasDisposed) return;

          const kit = await buildJapaneseStreetKitAsync(env, hf, kitLines, roadHeight, {
            tier: adaptiveQuality.tier,
            intersections: vRoadsHandle?.intersections,
            streetMeta: getDefaultKyotoStreetMeta(),
            includeRandenTracks: true,
            isBuilding: exactBuildingFootprint,
          });
          if (extrasDisposed || pageHidden) {
            kit.dispose();
            return;
          }
          await nextAnimationFrame();
          if (extrasDisposed || pageHidden) {
            kit.dispose();
            return;
          }
          await prepare(kit.group);
          if (extrasDisposed || pageHidden) {
            kit.dispose();
            return;
          }
          kit.setUserVisible(scoutingLayers.street);
          kit.setQualityTier(adaptiveQuality.tier);
          kit.update(camera.position);
          if (extrasInReflection) {
            jpStreetKitSavedVis = kit.group.visible;
            kit.group.visible = false;
          }
          jpStreetKitHandle = kit;
          jpStreetKitLoaded = true;
          addFrozen(kansaiRoot, kit.group);
          updateJpStreetKit = kit.update;
          mustPaint = true;
        } catch (error) {
          console.warn('Japanese street kit unavailable', error);
        } finally {
          jpStreetKitLoading = false;
          jpStreetKitDone = true;
          maybeReleaseCoreLines();
        }
      })();
    };
    const ensureStreetPedestrians = () => {
      if (
        streetPedsLoaded ||
        streetPedsLoading ||
        adaptiveQuality.tier === 0 ||
        (coarse && adaptiveQuality.preset !== 'ultra') ||
        pageHidden ||
        extrasDisposed
      ) {
        return;
      }
      streetPedsLoading = true;
      void (async () => {
        let completedOrPermanent = false;
        try {
          const { buildStreetPedestriansAsync } = await import('./street-pedestrians');
          await nextAnimationFrame();
          const buildTier = adaptiveQuality.tier;
          if (buildTier === 0 || extrasDisposed) {
            completedOrPermanent = true;
            return;
          }
          if (pageHidden) return;

          const pedLines = lines.length > 0 ? lines.slice() : await withoutTunnels(loadLines(waterFiles));
          if (adaptiveQuality.tier === 0 || extrasDisposed) {
            completedOrPermanent = true;
            return;
          }
          if (pageHidden) return;

          const peds = await buildStreetPedestriansAsync(env, hf, pedLines, roadHeight, {
            tier: adaptiveQuality.tier,
            isBlocked: (x, z) => buildingsMask(x, z) || waterArea(x, z) || channel.contains(x, z),
          });
          if (extrasDisposed || pageHidden) {
            peds.dispose();
            if (extrasDisposed) completedOrPermanent = true;
            return;
          }
          await nextAnimationFrame();
          if (extrasDisposed || pageHidden) {
            peds.dispose();
            if (extrasDisposed) completedOrPermanent = true;
            return;
          }
          await prepare(peds.group);
          if (extrasDisposed || pageHidden) {
            peds.dispose();
            if (extrasDisposed) completedOrPermanent = true;
            return;
          }
          peds.setUserVisible(scoutingLayers.street);
          peds.setQualityTier(adaptiveQuality.tier);
          if (extrasInReflection) {
            streetPedsSavedVis = peds.group.visible;
            peds.group.visible = false;
          }
          streetPedsHandle = peds;
          streetPedsLoaded = true;
          completedOrPermanent = true;
          addFrozen(kansaiRoot, peds.group);
          updateStreetPedestrians = peds.update;
          mustPaint = true;
        } catch (error) {
          console.warn('Street pedestrians unavailable', error);
          completedOrPermanent = true;
        } finally {
          streetPedsLoading = false;
          if (completedOrPermanent) streetPedsDone = true;
          maybeReleaseCoreLines();
        }
      })();
    };
    const ensureSeasonalIllumination = () => {
      if (
        seasonalIllumLoaded ||
        seasonalIllumLoading ||
        adaptiveQuality.tier === 0 ||
        (coarse && adaptiveQuality.preset !== 'ultra') ||
        pageHidden ||
        extrasDisposed
      ) {
        return;
      }
      seasonalIllumLoading = true;
      void (async () => {
        try {
          const { buildSeasonalIllumination } = await import('./seasonal-illumination');
          await nextAnimationFrame();
          const buildTier = adaptiveQuality.tier;
          if (buildTier === 0 || pageHidden || extrasDisposed) return;

          const illum = buildSeasonalIllumination(env, hf, {
            tier: adaptiveQuality.tier,
            cherryTrees: cherries,
            isBlocked: (x, z) => buildingsMask(x, z) || waterArea(x, z) || channel.contains(x, z),
          });
          if (extrasDisposed || pageHidden) {
            illum.dispose();
            return;
          }
          await nextAnimationFrame();
          if (extrasDisposed || pageHidden) {
            illum.dispose();
            return;
          }
          await prepare(illum.group);
          if (extrasDisposed || pageHidden) {
            illum.dispose();
            return;
          }
          illum.setPixelRatio(pixelRatio * (post.taaEnabled ? post.taaScale : 1));
          illum.setUserVisible(scoutingLayers.street);
          illum.setQualityTier(adaptiveQuality.tier);
          if (extrasInReflection) {
            seasonalIllumSavedVis = illum.group.visible;
            illum.group.visible = false;
          }
          seasonalIllumHandle = illum;
          seasonalIllumLoaded = true;
          addFrozen(kansaiRoot, illum.group);
          updateSeasonalIllumination = illum.update;
          setSeasonalIllumPixelRatio = illum.setPixelRatio;
          mustPaint = true;
        } catch (error) {
          console.warn('Seasonal illumination unavailable', error);
        } finally {
          seasonalIllumLoading = false;
        }
      })();
    };
    const ensureSakuraGionDetails = () => {
      if (
        sakuraGionLoaded ||
        sakuraGionLoading ||
        adaptiveQuality.tier === 0 ||
        (coarse && adaptiveQuality.preset !== 'ultra') ||
        pageHidden ||
        extrasDisposed
      ) {
        return;
      }
      sakuraGionLoading = true;
      void (async () => {
        try {
          const { buildKyotoSakuraGionDetails } = await import('./kyoto-sakura-gion-details');
          await nextAnimationFrame();
          const buildTier = adaptiveQuality.tier;
          if (buildTier === 0 || pageHidden || extrasDisposed) return;

          const sg = buildKyotoSakuraGionDetails(env, hf, {
            tier: adaptiveQuality.tier,
            cherryTrees: cherries,
            isBlocked: (x, z) => buildingsMask(x, z) || waterArea(x, z) || channel.contains(x, z),
          });
          if (extrasDisposed || pageHidden) {
            sg.dispose();
            return;
          }
          await nextAnimationFrame();
          if (extrasDisposed || pageHidden) {
            sg.dispose();
            return;
          }
          await prepare(sg.group);
          if (extrasDisposed || pageHidden) {
            sg.dispose();
            return;
          }
          sg.setUserVisible(scoutingLayers.street);
          sg.setQualityTier(adaptiveQuality.tier);
          if (extrasInReflection) {
            sakuraGionSavedVis = sg.group.visible;
            sg.group.visible = false;
          }
          sakuraGionHandle = sg;
          sakuraGionLoaded = true;
          addFrozen(kansaiRoot, sg.group);
          updateSakuraGionDetails = sg.update;
          mustPaint = true;
        } catch (error) {
          console.warn('Sakura & Gion street details unavailable', error);
        } finally {
          sakuraGionLoading = false;
        }
      })();
    };
    ensureRoadAutopilotNet = () => {
      if (roadNavMod && roadAutopilotNet) {
        return Promise.resolve({ mod: roadNavMod, net: roadAutopilotNet });
      }
      roadAutopilotPromise ??= (async () => {
        const mod = await import('./road-navigation');
        const srcLines = lines.length > 0 ? lines.slice() : await withoutTunnels(loadLines(waterFiles));
        // Match voxel-vehicles.ts signal approach limit 1:1 so stop bars & phases stay perfectly synced (C4)
        const signalLimit = opts.quality >= 0.95 ? 520 : opts.quality > 0.75 ? 420 : 260;
        const net = mod.buildRoadAutopilotNetwork(srcLines, (x, z) => hf.height(x, z), roadHeight, signalLimit);
        roadNavMod = mod;
        roadAutopilotNet = net;
        return { mod, net };
      })().catch((err) => {
        roadAutopilotPromise = null;
        throw err;
      });
      return roadAutopilotPromise.catch(() => null);
    };
    setCoreStreetKitUserVisible = (visible: boolean) => {
      jpStreetKitHandle?.setUserVisible(visible);
      streetPedsHandle?.setUserVisible(visible);
      seasonalIllumHandle?.setUserVisible(visible);
      sakuraGionHandle?.setUserVisible(visible);
    };
    setVoxelExtrasTier = (tier: number) => {
      vRoadsHandle?.setQualityTier(tier);
      vPropsHandle?.setQualityTier(tier);
      streetlifeHandle?.setQualityTier(tier);
      jpStreetKitHandle?.setQualityTier(tier);
      streetPedsHandle?.setQualityTier(tier);
      seasonalIllumHandle?.setQualityTier(tier);
      sakuraGionHandle?.setQualityTier(tier);
      if (tier > 0 && !(coarse && adaptiveQuality.preset !== 'ultra')) {
        if (!vRoadsLoaded && !vRoadsLoading) ensureVoxelRoads();
        if (!streetlifeLoaded && !streetlifeLoading) ensureStreetlife();
        if (!jpStreetKitLoaded && !jpStreetKitLoading) ensureJpStreetKit();
        if (!streetPedsLoaded && !streetPedsLoading) ensureStreetPedestrians();
        if (!seasonalIllumLoaded && !seasonalIllumLoading) ensureSeasonalIllumination();
        if (!sakuraGionLoaded && !sakuraGionLoading) ensureSakuraGionDetails();
      } else if (tier === 0 || (coarse && adaptiveQuality.preset !== 'ultra')) {
        maybeReleaseCoreLines();
      }
    };
    disposeVoxelExtras = () => {
      extrasDisposed = true;
      vRoadsHandle?.dispose();
      vPropsHandle?.dispose();
      streetlifeHandle?.dispose();
      streetlifeHandle = null;
      updateVoxelStreetlife = null;
      jpStreetKitHandle?.dispose();
      jpStreetKitHandle = null;
      updateJpStreetKit = null;
      streetPedsHandle?.dispose();
      streetPedsHandle = null;
      updateStreetPedestrians = null;
      seasonalIllumHandle?.dispose();
      seasonalIllumHandle = null;
      updateSeasonalIllumination = null;
      setSeasonalIllumPixelRatio = null;
      sakuraGionHandle?.dispose();
      sakuraGionHandle = null;
      updateSakuraGionDetails = null;
    };

    // Priority 0a: Raised 3D voxel roads + Wave Q Japanese street kit + Wave U pedestrians & seasonal illumination
    // (scheduled ahead of distant deferred landmarks so street-level views mount roads, curbs & tram tracks immediately).
    schedulePostOpenUpgrade(async () => {
      if (adaptiveQuality.tier === 0 || (coarse && adaptiveQuality.preset !== 'ultra')) {
        jpStreetKitDone = true;
        streetPedsDone = true;
        maybeReleaseCoreLines();
        return;
      }
      ensureVoxelRoads();
      ensureJpStreetKit();
      ensureStreetPedestrians();
      ensureSeasonalIllumination();
      ensureSakuraGionDetails();
    }, coreDecorPrio, false, () => {
      jpStreetKitDone = true;
      streetPedsDone = true;
      maybeReleaseCoreLines();
    });

    // Priority 0b: Deferred Kyoto landmark compounds (pre-baked VXB1 incl. Katsura Station -> 0ms live voxelization).
    // Skipped on Tier 0 and mobile-safe coarse devices (iconic landmarks already ship in voxel-landmarks-opening.vxb.gz).
    schedulePostOpenUpgrade(async () => {
      if (adaptiveQuality.tier === 0 || (coarse && adaptiveQuality.preset !== 'ultra')) {
        deferredLandmarkParts.length = 0;
        return;
      }
      try {
        const extra = await voxel.buildDeferredLandmarksAsync(env, hf, deferredLandmarkParts, env.uTime.value, { loadBinary });
        if (extra) {
          await nextAnimationFrame();
          const [{ extractMeshVoxelCollidersAsync }, collider] = await Promise.all([
            getColliderExtract(),
            getBuildingColliderAsync(),
          ]);
          collider.registerPrimitiveSource(
            'kyoto-landmarks-deferred',
            await extractMeshVoxelCollidersAsync(extra.mesh, { cellXZ: 5, cellY: 5 }),
          );
          releaseObjectGeometriesOnUpload(extra.mesh);
          casts(extra.mesh);
          await nextAnimationFrame();
          await prepare(extra.mesh);
          extra.setFadeStart(worldFrozen ? -999 : env.uTime.value);
          deferredLandmarksMesh = extra.mesh;
          addFrozen(kansaiRoot, extra.mesh);
          shadow.invalidate(false);
          mustPaint = true;
        }
      } catch (error) {
        console.warn('Deferred landmark compounds unavailable', error);
      } finally {
        deferredLandmarkParts.length = 0;
      }
    }, coreDecorPrio, false, () => {
      deferredLandmarkParts.length = 0;
    });

    // Priority 0c: Pre-baked Kyoto street-life props (~4.2ms decode, <= 3ms tile build; skipped on Tier 0 & mobile-safe).
    schedulePostOpenUpgrade(async () => {
      if (adaptiveQuality.tier === 0 || (coarse && adaptiveQuality.preset !== 'ultra')) {
        vPropsDone = true;
        maybeReleaseCoreLines();
        return;
      }
      try {
        await nextAnimationFrame();
        const vProps = await voxel.buildStreetPropsAsync(
          env,
          hf,
          lines,
          { boxes: colliderBoxes ?? [], polys: colliderPolys ?? [] },
          roadHeight,
          { loadBinary, tier: adaptiveQuality.tier },
        );
        vPropsHandle = vProps;
        await nextAnimationFrame();
        await prepare(vProps.group);
        basinLod.detail.add(vProps.group);
        updateVoxelStreetProps = vProps.update;
        vProps.setQualityTier(adaptiveQuality.tier);
        vProps.update(camera.position);
        voxel.updateLightsForCamera(camera.position, env.uCity.value);
        mustPaint = true;
      } catch (error) {
        console.warn('Voxel street-props unavailable', error);
      } finally {
        vPropsDone = true;
        vPropsColliderReady = true;
        maybeClearCoreColliderBuffers();
        maybeReleaseCoreLines();
      }
    }, coreDecorPrio, false, () => {
      vPropsDone = true;
      vPropsColliderReady = true;
      maybeClearCoreColliderBuffers();
      maybeReleaseCoreLines();
    });

    // Priority 0c2 (Wave M): 1-DC Kyoto illuminated projecting shop signs & coin-parking atlas (lazy chunk, 0 startup bytes).
    schedulePostOpenUpgrade(async () => {
      if (adaptiveQuality.tier === 0 || (coarse && adaptiveQuality.preset !== 'ultra')) {
        streetlifeDone = true;
        streetlifeColliderReady = true;
        maybeClearCoreColliderBuffers();
        maybeReleaseCoreLines();
        return;
      }
      ensureStreetlife();
    }, coreDecorPrio, false, () => {
      streetlifeDone = true;
      streetlifeColliderReady = true;
      maybeClearCoreColliderBuffers();
      maybeReleaseCoreLines();
    });

    // Priority 0d: Elevated transport spans (needed before traffic so cars follow viaduct decks; skipped on Tier 0).
    schedulePostOpenUpgrade(async () => {
      if (adaptiveQuality.tier === 0) return;
      try {
        const bytes = await loadBinary('transport-spans.json.gz', 'low').catch(error => {
          console.warn('Mapped elevated transport unavailable', error);
          return null;
        });
        if (bytes) {
          await nextAnimationFrame();
          const { paths } = JSON.parse(new TextDecoder().decode(bytes)) as { paths: TransportSpan[] };
          pendingSpanPaths = paths;
          const built = await voxel.buildTransportSpans(
            env,
            paths,
            (x, z) => hf.height(x, z),
            bridgesHandle?.bridges ?? [],
            coarse && adaptiveQuality.preset !== 'ultra' ? { stepMetres: 65, pierInterval: 65 } : undefined,
          );
          releaseObjectGeometriesOnUpload(built.group);
          await nextAnimationFrame();
          await prepare(built.group);
          spans = built;
          addFrozen(basinLod.detail, built.group);
          mustPaint = true;
        }
      } catch (error) {
        console.warn('Mapped elevated transport unavailable', error);
      }
    }, coreDecorPrio);

    // Fallback street lamps when startupWorker is unavailable (essential Priority -2 so Kyoto lights up right away).
    if (!openingLampsMounted) {
      schedulePostOpenUpgrade(async () => {
        try {
          await nextAnimationFrame();
          const built = await prepareSteps(buildLampsSteps(env, streetGround, lines, opts.quality), liveStep);
          pointLayers.push(built.uniforms);
          kyotoLamps = built.points;
          releaseObjectGeometriesOnUpload(built.points, { keep: ['position', 'uv', 'index'], skipBounds: true });
          await prepare(built.points);
          addFrozen(kansaiRoot, built.points);
          updatePointScale();
          mustPaint = true;
        } catch (error) {
          console.warn('Street lamps unavailable', error);
        } finally {
          startupWorker.dispose();
          lampsDone = true;
          maybeReleaseCoreLines();
        }
      }, -2, true);
    }

    // Priority 0f: Kyoto street traffic (cooperative steps after spans).
    schedulePostOpenUpgrade(async () => {
      try {
        await nextAnimationFrame();
        const carQuality = adaptiveQuality.tier === 0 ? 0.12 : (coarse && adaptiveQuality.preset !== 'ultra') ? Math.min(opts.quality, 0.35) : opts.quality;
        const built = await prepareSteps(await voxel.buildCarsStepsAsync(env, hf, lines, carQuality, roadHeight), liveStep);
        built.setFadeStart(worldFrozen ? -999 : env.uTime.value);
        setCarsFraction = built.setActiveFraction;
        built.setActiveFraction(getEffectBudget().carsFraction);
        pointLayers.push(built.uniforms);
        await prepare(built.group);
        cars = built;
        addFrozen(basinLod.detail, built.group);
        updatePointScale();
        mustPaint = true;
      } catch (error) {
        console.warn('Street traffic unavailable', error);
      } finally {
        carsDone = true;
        maybeReleaseCoreLines();
      }
    }, coreDecorPrio, false, () => {
      carsDone = true;
      maybeReleaseCoreLines();
    });

    // Priority 0g: Distant Kyoto Station (pre-baked VXB1 primary path; glTF fallback) & ground relief.
    // Surrounding resident surveys are scheduled directly via `promoteViewStreaming` above.
    schedulePostOpenUpgrade(async () => {
      await nextAnimationFrame();
      const skipHeavyRelief = adaptiveQuality.tier === 0 || (coarse && adaptiveQuality.preset !== 'ultra');
      if (adaptiveQuality.tier > 0) await loadStationFar();
      await Promise.all([
        eastBackdropReady,
        skipHeavyRelief ? Promise.resolve() : ensureGroundReliefAsync(),
      ]);
    }, coreDecorPrio);
    // Upgrade core Kyoto occlusion from 1024px boot texture to full 2048px post-open on desktop quality.
    if (!lite && builtSize > openingBuiltSize) {
      schedulePostOpenUpgrade(async () => {
        const hi = await coverageFor('buildings.bin', builtSize);
        if (!hi || pageHidden) return;
        const upgraded = occlusionTexture(hi, builtSize);
        await uploadLiveTexture(upgraded, () => !pageHidden);
        if (pageHidden) {
          upgraded.dispose();
          return;
        }
        const prevCoreBuilt = coreBuilt;
        coreBuilt = upgraded;
        if (env.uBuilt.value === prevCoreBuilt) {
          setBuiltUniforms(upgraded, null);
          mustPaint = true;
        }
        prevCoreBuilt.dispose();
      }, 2);
    }

    // Priority 1a: Upgrade from compact 20x18 km near forest grids to full 49x56 km coverage.
    // Skipped on Tier 0 (18 km forest range fits cleanly inside near grids and avoids +40 MB heap spike).
    schedulePostOpenUpgrade(async () => {
      if (adaptiveQuality.tier === 0) return;
      if (usedNearWoodland || usedNearBiome) {
        const [fullWoodland, fullBiome] = await Promise.all([
          usedNearWoodland ? loadBakedWoodland('woodland-density.bin', 'low') : Promise.resolve(null),
          usedNearBiome ? loadBakedBiome('forest-biome.bin', 'low') : Promise.resolve(null),
        ]);
        if (fullWoodland) {
          activeWoodlandRaster = fullWoodland;
          terrain.setWoodland(fullWoodland.texture, fullWoodland.box);
          usedNearWoodland = false;
        }
        if (fullBiome) {
          activeForestBiome = fullBiome;
          usedNearBiome = false;
        }
        if (fullWoodland || fullBiome) {
          void forest.updateCoverage(
            sampleWoodlandCoverage,
            (x, z) => sampleForestBiome(activeForestBiome, x, z),
            !hadCover,
            NEAR_FOREST_BOX,
            {
              woodlandGrid: fullWoodland ? fullWoodland.grid : undefined,
              biomeGrid: fullBiome ? activeForestBiome : undefined,
              buildingsBox: BUILDINGS_BOX,
            },
          ).then(() => shadow.invalidate(false)).catch(() => {});
        }
      }
    }, 1);

    // Priority 1b: Stream outer Kansai DEM + aerial imagery if deferred at opening (skipped on Tier 0).
    schedulePostOpenUpgrade(async () => {
      if (adaptiveQuality.tier === 0) return;
      if (!hf.hasOuter() && meta.outer) {
        const [outerLoaded, outerTex] = await Promise.all([
          loadOptionalDem('outer', 'low'),
          meta.aerialOuter ? loadTexture(initialOuterFile, aniso, 'low', { keepBitmap: !hasBakedOuterTint }).catch(() => null) : Promise.resolve(null),
        ]);
        if (outerLoaded && outerTex && meta.aerialOuter) {
          outer = outerTex;
          const outerMaps = await initialNormals(hf, [meta.outer]);
          const nextOuterNormal = normalTexture(meta.outer, outerMaps[meta.outer.file]);
          outerNormal = nextOuterNormal;
          if (appliedNightLightsBytes) applyNightLightsLive(appliedNightLightsBytes);
          await uploadLiveTexture(outerTex, () => true);
          if (!regional) travelBounds = hf.bounds;
          forest.syncWorkerHeightfield(hf.snapshot());
          terrain.setOuterLayer(nextOuterNormal, outerTex, meta.outer.box, worldFrozen ? -999 : env.uTime.value);
          if (!hasBakedOuterTint) {
            if ((outerTex as { isCompressedTexture?: boolean }).isCompressedTexture) {
              const sampled = sampleCompressedTexturePixels(renderer, outerTex as THREE.CompressedTexture, [0, 0, 1, 1], forestPhotoMaxW);
              forest.addPhotoSampler({ pixels: sampled.pixels, width: sampled.width, height: sampled.height, box: meta.aerialOuter.box });
            } else {
              forest.addPhotoSampler(outerTex.image as HTMLImageElement, meta.aerialOuter.box);
            }
            releaseKeptImageBitmap(outerTex);
          }
          void terrain.recenterAsync(VIEW.eye, () => shadow.invalidate(!flight), false);
          mustPaint = true;
          if (fullOuterFile !== initialOuterFile) {
            schedulePostOpenUpgrade(async () => {
              const full = await loadTexture(fullOuterFile, aniso, 'low');
              await uploadLiveTexture(full, () => true);
              terrain.setOuterPhoto(full);
            }, 3);
          }
        }
      }
    }, 1);

    // Priority 1c: Stream remaining optional DEMs (Arashiyama, Kameoka Campus, Sonobe, Nara; skipped on Tier 0).
    schedulePostOpenUpgrade(async () => {
      if (adaptiveQuality.tier === 0) return;
      const remainingDems = startupPlan.deferredDems.filter(slot => slot !== 'outer' && !loadedDems.has(slot));
      if (remainingDems.length) {
        const loaded = await Promise.all(remainingDems.map(async slot => ({ slot, ok: await loadOptionalDem(slot, 'low') })));
        if (loaded.some(r => r.ok)) {
          terrain.invalidateCache();
          forest.syncWorkerHeightfield(hf.snapshot());
        }
        if (loaded.some(r => r.slot === 'arashiyama' && r.ok) && meta.arashiyama && !terrain.getRegionalNormal().on) {
          const araMaps = await initialNormals(hf, [meta.arashiyama.elevation]);
          if (!terrain.getRegionalNormal().on) {
            terrain.setRegionalNormal(normalTexture(meta.arashiyama.elevation, araMaps[meta.arashiyama.elevation.file]), meta.arashiyama.box, 1);
          }
        }
      }
    }, 1);

    // Priority 2a: Railways, southern night lights, star catalog, and aircraft scenery.
    // (Basin transport lines + middle-band 3D streetlamps are scheduled via `promoteViewStreaming`.)
    schedulePostOpenUpgrade(async () => {
      await Promise.all([
        adaptiveQuality.tier > 0 ? loadRailways() : (() => { railwaysDone = true; maybeReleaseCoreLines(); return Promise.resolve(); })(),
        !isOpeningDark
          ? loadNightLights('low').then(bytes => {
              if (!bytes) return;
              appliedNightLightsBytes = bytes;
              applyNightLightsLive(bytes);
            })
          : Promise.resolve(),
        ensureStarsCatalog('low'),
      ]);
    }, 2, false, () => {
      railwaysDone = true;
      maybeReleaseCoreLines();
    });
    schedulePostOpenUpgrade(async () => {
      try {
        const { buildAircraft } = await import('./aircraft');
        const next = buildAircraft(env, aircraftGround);
        await prepare(next.mesh);
        addFrozen(kansaiRoot, next.mesh);
        aircraft = next;
        mustPaint = true;
      } catch (error) {
        console.warn('Aircraft scenery unavailable', error);
      }
    }, 2);
    if (!coarse) {
      schedulePostOpenUpgrade(async () => {
        await Promise.all([loadOverview('south'), loadOverview('osaka'), loadOverview('north'), loadOverview('tamba')]);
      }, 0, true);
    }
    let regionalLoad:Promise<void>|undefined;
    ensureRegionalGround=()=>regionalLoad??=import('./regional-ground')
      .then(async({regionalGround})=>{
        // Keep only the harmonized central Kyoto core quiet on opening; everywhere else (including
        // Daikaku-ji / Hirosawa Pond, Sagano, Itami, Umeda, Kameoka, Uji, Kobe Airport, KIX & Lake Yogo)
        // receives the wider two-tier live GSI orthophoto pyramid without static tile-seam cutoffs.
        const [cw,cn,ce,cs]=meta.aerialCity.box;
        const photoLegacy:Box[]=[[cw+700,cn+700,ce-700,cs-700]];
        return regionalGround(kansaiScene,env,hf,aniso,photoLegacy,(layers)=>{
          districtBase=layers.district;
          liveFarSheet=layers.far;
          liveWideSheet=layers.wide??layers.far;
          liveMidSheet=layers.mid;
          syncSlot0();
          lastMidSlotKey='';
          syncTerrainLiveSlots?.(camera.position.x,camera.position.z);
          // Only route close/inset imagery into sharedSlot so distant districts like yodo never evict tennozan-detail.
          regionalPhoto=layers.inset??layers.close;
          sharedSlot?.setOverride(regionalPhoto??localPhoto);
          latestRegionalAerialDetail = layers.inset ?? layers.close ?? layers.mid ?? layers.district ?? null;
          latestRegionalAerialBroad = layers.wide ?? layers.far ?? layers.district ?? null;
          regionalCity?.setAerialPhoto(latestRegionalAerialDetail, latestRegionalAerialBroad);
        },prepare,(photo,needed)=>uploadPhoto(renderer,photo,needed,flightUploadOptions),()=>shadow.invalidate(false),uploadModel,(mountedBox)=>{
          refreshForest([mountedBox]);
          mustPaint = true;
        });
      })
      .then(async result=>{
        regional=result;
        setRegionalTier = result.setQualityTier;
        setRegionalMobileSafe = result.setMobileSafeMode;
        result.setQualityTier(adaptiveQuality.tier);
        result.setMobileSafeMode(coarse && adaptiveQuality.preset !== 'ultra');
        if(result.boundaryMask && nationwide){
          nationwide.ground.setKansaiMask(true, result.boundaryMask.texture, result.boundaryMask.box);
        }
        if(regionLoader.id==='osaka')void regionLoader.request(null);
        // Pace heavy regional ensemble builds across separate animation frames so first-interaction travel never hitches.
        await nextAnimationFrame();
        aircraftGround = result.ground;
        aircraft?.setGround(result.ground);
        // Unlock full Japan travel envelope once regional/nationwide ground is active.
        travelBounds = JAPAN_BOUNDS;
        kansaiGroundAt = result.ground;
        groundAt = unifiedGroundAt;
        labels?.setGround(unifiedGroundAt, JAPAN_BOUNDS);
        terrain.uniforms.uTerrainBounds.value.set(...result.bounds);
        terrain.uniforms.uSurveyOn.value=1;
        // Wait for any active camera transition or Kyoto-basin eagle flight (or any active mobile flight)
        // to finish before building heavy distant Kansai water & Osaka/Nara landmark ensembles.
        const waitForFlight = async () => {
          while (flight || (birdFlying && (coarse || camera.position.z < 12000))) await nextAnimationFrame();
        };
        // Decouple Kansai airports from mobile-flight deferral so flying south toward Itami/KIX/Kobe
        // on mobile always mounts runways, towers, and colliders well before arrival without hitching Kyoto cruise.
        void (async () => {
          while (flight || (birdFlying && camera.position.z < 8000)) {
            if (pageHidden) return;
            await nextAnimationFrame();
          }
          if (pageHidden) return;
          await ensureAirports(result.ground, 'normal');
        })();
        void (async()=>{
          await waitForFlight();
          if(!biwaMesh)await ensureLake();
          if(biwaMesh)await biwaMesh.refitAsync(result.ground);
          const osakaWater=await osakaWaterSurface(env,terrain.uniforms,result.ground);
          await prepare(osakaWater);
          addFrozen(kansaiRoot, osakaWater);
          staticCuller.register(osakaWater);
          waterReflection.registerWater(osakaWater);
          // Defer heavy Osaka/Nara landmark voxelization until approaching southern Kansai (> 14 km south)
          // so interacting/flying inside Kyoto or Atago never spikes memory on distant Osaka landmarks.
          while (flight || (birdFlying && coarse) || camera.position.z < 14000) {
            if (pageHidden) return;
            await nextAnimationFrame();
          }
          const {inLandmarkTreeExclusion}=await import('./osaka-landmarks');
          landmarkTreeExclusionFn=inLandmarkTreeExclusion;
          const osakaIcons = await voxel.buildOsakaLandmarksAsync(env, result.ground);
          {
            const [{ abenoHarukasColliders, tsutenkakuColliders, extractMeshVoxelCollidersAsync }, collider] = await Promise.all([
              getColliderExtract(),
              getBuildingColliderAsync(),
            ]);
            const osakaPrims: ColliderPrimitive[] = [
              ...abenoHarukasColliders(result.ground),
              ...tsutenkakuColliders(result.ground),
            ];
            for (const child of osakaIcons.children) {
              if (child instanceof THREE.Mesh && /(?:voxel-)?osaka-usj|(?:voxel-)?nara-heijo-palace/.test(child.name)) {
                osakaPrims.push(...(await extractMeshVoxelCollidersAsync(child, { cellXZ: 6, cellY: 5 })));
              }
            }
            collider.registerPrimitiveSource('osaka-nara-landmarks', osakaPrims);
          }
          releaseObjectGeometriesOnUpload(osakaIcons);
          casts(osakaIcons);
          await prepare(osakaIcons);
          addFrozen(kansaiRoot, osakaIcons);
          staticCuller.register(osakaIcons);shadow.invalidate(false);
          refreshForest([[-32360, 34980, -27360, 39980], [-100, 31800, 6900, 37800]]);
        })().catch(error=>{
          console.warn('Regional ensembles unavailable',error);
        });
        void import('./regional-fireworks').then(({regionalFireworks})=>{
          updateFireworks=regionalFireworks(kansaiScene,env,result.ground,!!opts.reducedMotion,prepare);
        }).catch(error=>console.warn('Regional fireworks unavailable',error));
        regionalCityPromise = Promise.all([cityRegions,import('./regional-city'),getBuildingColliderAsync()]).then(([index,module,collider])=>
          module.regionalCity(kansaiScene,env,landmarkLights,result.ground,[BUILDINGS_BOX,...index.regions.filter(r=>r.id!=='osaka').map(r=>r.box)],lite,prepare,()=>shadow.invalidate(false),uploadModel,staticCuller,collider)
        ).then(city=>{
          regionalCity=city;
          regionalCityReady=true;
          city.setAerialPhoto(latestRegionalAerialDetail, latestRegionalAerialBroad);
          while(osakaOverviewRemovers.length)osakaOverviewRemovers.pop()?.();
          if(city.clearingBoxes.length)refreshForest(city.clearingBoxes);
          return city;
        }).catch(error=>{console.warn('Regional city index unavailable',error);return undefined;});
      }).catch(error=>{regionalLoad=undefined;console.warn('Regional terrain unavailable',error);});
    // Defer the 10 MB outer five-prefecture ground and off-frustum surveys until interaction or navigation,
    // so opening the initial panorama only fetches and builds what lies ahead of the camera.
    loadCoarseOverviews = () => {
      if (coarseOverviewsLoaded) return;
      coarseOverviewsLoaded = true;
      void Promise.all([loadOverview('south'), loadOverview('osaka'), loadOverview('north'), loadOverview('tamba')]);
    };
    warmRegionalOnInteract = () => {
      warmRegionalOnInteract = undefined;
      warmDeferredSurveys();
      void ensureRegionalGround?.();
    };
    const overviewStarted = new Set<'south'|'osaka'|'north'|'tamba'>();
    async function loadOverview(area:'south'|'osaka'|'north'|'tamba') {
      if (overviewStarted.has(area)) return;
      overviewStarted.add(area);
      try {
        const bytes=await getOverviewFile(area);
        delete overviewFiles[area];
        if(!bytes){overviewStarted.delete(area);return;}
        const data=JSON.parse(new TextDecoder().decode(bytes)) as {buildings:OverviewBuilding[];towers?:OverviewBuilding[];residentCount?:number};
        const {buildTiledOverview}=await getSouthOverview();
        if(area==='south'){
          const southSample=(data.residentCount?data.buildings.slice(0,data.residentCount):[]).filter(isTallResidentSkyline);
          const outerSample=(data.residentCount?data.buildings.slice(data.residentCount):data.buildings).filter(isTallOverviewSkyline);
          // Show authentic mid/high-rise skyline buildings (>= 14 m or major complexes) evenly across
          // South Kyoto / Nagaokakyo / Muko / Fushimi without scattering isolated 6-10 m low cottage crumbs.
          if(!southResidentInstalled&&southSample.length){
            const sample=await buildTiledOverview(env,southSample,(x,z)=>hf.height(x,z));
            sample.mesh.name='south-resident-overview';
            if(southResidentInstalled)disposeGroup(sample.mesh);
            else southSampleRemove=installOverview(sample);
          }
          const mask=otokuniTennozanMask;
          const outerBuildings=mask?outerSample.filter(([x,z])=>!mask(x,z)):outerSample;
          const overview=await buildTiledOverview(env,outerBuildings,(x,z)=>hf.height(x,z));
          overview.mesh.name='south-overview';
          southOuterRemove=installOverview(overview);
          if(!mask){
            southOuterBuildings=outerSample;
            if(otokuniTennozanMask)await refineSouthOuter(otokuniTennozanMask);
          }
          return;
        }
        if(area==='osaka' && regionalCityReady)return;
        const overview=await buildTiledOverview(env,data.buildings,(x,z)=>hf.height(x,z));
        overview.mesh.name=`${area}-overview`;
        const removeOverview=installOverview(overview);
        if(area==='osaka')osakaOverviewRemovers.push(removeOverview);
        if(data.towers){
          // Osaka's tallest measured towers exceed the detailed city's height encoding.
          const skyline=await buildTiledOverview(env,data.towers,(x,z)=>hf.height(x,z));
          skyline.mesh.name=`${area}-towers-overview`;
          let removed=false;
          const removeTowers=()=>{removed=true;kansaiRoot.remove(skyline.mesh);disposeGroup(skyline.mesh);};
          if(area==='osaka')osakaOverviewRemovers.push(removeTowers);
          void prepare(skyline.mesh).then(()=>{if(!removed)addFrozen(kansaiRoot, skyline.mesh);});
        }
        if(area==='osaka' && regionalCityReady){
          while(osakaOverviewRemovers.length)osakaOverviewRemovers.pop()?.();
        }
      } catch(error){overviewStarted.delete(area);console.warn(`City overview unavailable: ${area}`,error);}
    }
  })().catch((err) => { console.error('Kyoto data failed to load', err); loading.fail(err); });

  let lastStatus = '';

  let season:Season=opts.initialShare?.s??'auto';
  let weatherChoice: WeatherChoice = 'auto';
  let liveWeather:LiveKyotoWeather|null=null;
  let currentAtmo: WeatherAtmosphere = atmosphereForWeather(null);
  let fromAtmo: WeatherAtmosphere = atmosphereForWeather(null);
  let targetAtmo: WeatherAtmosphere = atmosphereForWeather(null);
  let atmoElapsed = 2.4;
  const ATMO_TRANSITION_SEC = 2.4;
  const stormFlash: StormFlashState = {
    cooldown: 3.5,
    pulseTime: -1,
    pulseDuration: 0.46,
    intensity: 0,
  };
  let stepStormFlashFn: typeof StepStormFlashFn | null = null;
  let currentStormFlash = 0;
  const wetnessState = createWetnessState();
  let wetnessSnapPending = true;
  const OVERCAST_GREY = new THREE.Color();
  const SUMMER_ZENITH=new THREE.Color('#0a44b8');
  const SUMMER_MID=new THREE.Color('#3288e0');
  const SUMMER_HORIZON=new THREE.Color('#c8e8fa');
  const SUMMER_DUSK_HORIZON=new THREE.Color('#ff8446');

  const resolveWeatherCategory = (): WeatherCategory | null => {
    if (weatherChoice === 'auto') return null;
    if (weatherChoice === 'live') return liveWeather?.category ?? null;
    return weatherChoice;
  };

  const ensurePrecipitation = () => {
    if (precipitation || precipitationCompiling) return;
    precipitationCompiling = true;
    void import('./precipitation')
      .then(({ buildPrecipitation, stepStormFlash }) => {
        if (pageHidden) {
          precipitationCompiling = false;
          return;
        }
        stepStormFlashFn = stepStormFlash;
        const built = buildPrecipitation(env, adaptiveQuality.tier);
        precipitation = built;
        return Promise.all([prepare(built.rainMesh), prepare(built.snowMesh)])
          .catch(() => {})
          .finally(() => {
            precipitationCompiling = false;
            if (pageHidden || precipitation !== built) {
              if (precipitation === built) precipitation = null;
              built.dispose();
              return;
            }
            precipitationHost.add(built.group);
            precipitationReady = true;
            mustPaint = true;
          });
      })
      .catch((error) => {
        precipitationCompiling = false;
        console.warn('Precipitation effects unavailable', error);
      });
  };

  const applyWeatherChoice = (
    nextChoice: WeatherChoice,
    liveData: LiveKyotoWeather | null = null,
    immediate = false,
  ) => {
    weatherChoice = nextChoice;
    liveWeather = nextChoice === 'live' ? liveData : null;
    const climate = climateOf(season, jstParts(opts.now()).month);
    const nextCloud =
      nextChoice === 'auto'
        ? null
        : nextChoice === 'live'
          ? (liveData ? liveCloudWeather(liveData, liveSeed, climate) : null)
          : manualCloudWeather(nextChoice, liveSeed, climate);
    const snap = immediate || Boolean(opts.reducedMotion);
    clouds.setLiveWeather(nextCloud, snap);
    const nextCat = resolveWeatherCategory();
    fromAtmo = { ...currentAtmo };
    targetAtmo = atmosphereForWeather(nextCat, nextChoice === 'live' ? liveData?.snowIntensity : undefined);
    atmoElapsed = snap ? ATMO_TRANSITION_SEC : 0;
    if (snap) {
      currentAtmo = { ...targetAtmo };
      wetnessSnapPending = true;
    }
    if (targetAtmo.rainIntensity > 0.001 || targetAtmo.snowIntensity > 0.001) {
      ensurePrecipitation();
    }
    if (snap) {
      cloudBlur.invalidate();
      waterReflection.markDirty();
    }
    lastAtmoSnap = null;
    cloudHistory.invalidate();
    mustPaint = true;
  };

  const applySkyWeather = (col: THREE.Color, dim: number, desat: number, stormAmt = 0) => {
    if (desat > 0.001) {
      const luma = col.r * 0.2126 + col.g * 0.7152 + col.b * 0.0722;
      const rScale = 0.88 - 0.14 * stormAmt;
      const gScale = 0.94 - 0.12 * stormAmt;
      const bScale = 1.06 - 0.04 * stormAmt;
      OVERCAST_GREY.setRGB(luma * rScale, luma * gScale, luma * bScale);
      col.lerp(OVERCAST_GREY, desat);
    }
    col.multiplyScalar(dim);
  };

  if (typeof window !== 'undefined' && Number.isInteger(cloudSeed) && cloudSeed > 0) {
    (window as unknown as { __triggerStormFlash?: () => boolean }).__triggerStormFlash = () => {
      if (currentAtmo.stormIntensity < 0.35 || opts.reducedMotion) return false;
      stormFlash.pulseTime = 0.07;
      stormFlash.pulseDuration = 0.72;
      stormFlash.intensity = 1.0;
      stormFlash.cooldown = 8.0;
      currentStormFlash = 1.0;
      cloudHistory.invalidate();
      mustPaint = true;
      return true;
    };
  }

  const WARM_GROUND_BOUNCE = new THREE.Color(0.55, 0.45, 0.32);
  let lastDirectSun = 0;
  let lastMistSunAltDeg = 30;
  let lastMistMinutesJst = 720;
  let lastBaseExposure = 1.0;
  let cameraEvComp = 0;
  let smoothedNationwideBaseY = NaN;
  let lastMistInKansai = true;
  const FUJI_BASIN_LOCAL = toLocal(35.515, 138.755);
  const mistInput: ValleyMistInput = {
    sunAltDeg: 30,
    minutesJst: 720,
    wetness: 0,
    rainIntensity: 0,
    fogDensity: 4.2e-5,
    autumn: 0,
    spring: 0,
    snow: 0,
    inKansai: true,
    camWx: 0,
    camWz: 0,
    groundUnderCamY: 40,
    explicitFog: false,
    volumetricMistActive: false,
  };
  const mistOut: ValleyMistParams = {
    density: 0,
    baseY: 38,
    scaleH: 44,
    seaSuppress: 1,
    warmGlow: 0,
  };
  const syncValleyMistUniforms = (groundY: number, dt = 0, snap = false) => {
    mistInput.sunAltDeg = lastMistSunAltDeg;
    mistInput.minutesJst = lastMistMinutesJst;
    mistInput.wetness = env.uWetness.value;
    mistInput.rainIntensity = env.uRainIntensity.value;
    mistInput.fogDensity = env.uFogDensity.value;
    mistInput.autumn = env.uAutumn.value;
    mistInput.spring = env.uSpring.value;
    mistInput.snow = env.uSnow.value;
    mistInput.inKansai = renderOrigin.inKansai;
    mistInput.camWx = camWorldPos.x;
    mistInput.camWz = camWorldPos.z;
    mistInput.groundUnderCamY = groundY;
    mistInput.explicitFog = false;
    mistInput.volumetricMistActive = Boolean(volAtmo.active && volAtmo.mode === 0);
    computeValleyMistParams(mistInput, mistOut);
    if (lastAtmoSnap) {
      const humNorm = Math.max(0, Math.min(1, (lastAtmoSnap.humidityPct - 30) / 65));
      mistOut.density *= 0.78 + 0.44 * humNorm;
    }

    if (!renderOrigin.inKansai) {
      // Anchor Fuji Five Lakes / Kawaguchiko sea-of-clouds overlook (~830 m) smoothly,
      // and damp nationwide ridge-crossing baseY changes so the horizon mist stays steady during flight.
      const dFuji = Math.hypot(camWorldPos.x - FUJI_BASIN_LOCAL.x, camWorldPos.z - FUJI_BASIN_LOCAL.z);
      const fujiW = 1 - THREE.MathUtils.smoothstep(dFuji, 14000, 38000);
      const targetBaseY = mistOut.baseY + (830 - mistOut.baseY) * fujiW;
      if (snap || !Number.isFinite(smoothedNationwideBaseY) || lastMistInKansai) {
        smoothedNationwideBaseY = targetBaseY;
      } else if (dt > 0) {
        const k = 1 - Math.exp(-Math.min(dt, 0.25) / 1.8);
        smoothedNationwideBaseY += (targetBaseY - smoothedNationwideBaseY) * k;
      }
      mistOut.baseY = smoothedNationwideBaseY;
    } else {
      smoothedNationwideBaseY = NaN;
    }
    lastMistInKansai = renderOrigin.inKansai;

    env.uValleyMist.value.set(mistOut.density, mistOut.baseY, mistOut.scaleH, mistOut.seaSuppress);
    computeValleyMistColor(
      env.uHorizon.value,
      env.uGlow.value,
      env.uSunLight.value,
      env.uCity.value,
      mistOut.warmGlow,
      env.uValleyMistColor.value,
    );
    const oxScaled = renderOrigin.ox * renderOrigin.sx;
    const ozScaled = renderOrigin.oz * renderOrigin.sy;
    env.uValleyMistOrigin.value.set(
      ((oxScaled % 2048) + 2048) % 2048,
      ((ozScaled % 2048) + 2048) % 2048,
    );
  };
  function applyTime(date: Date, t: number, dt = 0) {
    const astroGeo = renderOrigin.inKansai ? KYOTO : fromLocal(camWorldPos.x, camWorldPos.z);
    const astroLat = astroGeo.lat;
    const astroLon = astroGeo.lon;
    const sun = sunPosition(date, astroLat, astroLon);
    const alt = sun.altitude / RAD;
    lastMistSunAltDeg = alt;
    lookAt(alt, look);
    const minutes = jstMinutes(date);
    lastMistMinutesJst = minutes;
    env.uTime.value = t;
    const month = jstParts(date).month;
    lastJstMonth = month;
    const weights=seasonWeights(season,month);
    nationwide?.ground.setAlpineSnowLine(alpineSnowlineM(season, month));
    const previousBase=clouds.weather.base;
    const snapTransitions = Boolean(opts.reducedMotion || worldFrozen);
    clouds.setClimate(climateOf(season,month), !snapTransitions);
    if (clouds.stepWeather(dt, snapTransitions)) {
      cloudHistory.invalidate();
      mustPaint = true;
    }
    if (atmoElapsed < ATMO_TRANSITION_SEC) {
      atmoElapsed = snapTransitions ? ATMO_TRANSITION_SEC : Math.min(ATMO_TRANSITION_SEC, atmoElapsed + dt);
      currentAtmo = lerpWeatherAtmosphere(fromAtmo, targetAtmo, atmoElapsed / ATMO_TRANSITION_SEC);
      mustPaint = true;
    } else {
      currentAtmo = targetAtmo;
    }
    currentStormFlash =
      stormFlash && stepStormFlashFn && currentAtmo.stormIntensity > 0.001
        ? stepStormFlashFn(stormFlash, dt, currentAtmo.stormIntensity, snapTransitions)
        : 0;
    if (currentStormFlash > 0.002) cloudHistory.invalidate();

    const adjustedView=previousBase!==clouds.weather.base && !worldJumpView ? currentView(view) : VIEW;
    if(adjustedView.above!==VIEW.above){
      VIEW=adjustedView;
      eye.copy(eyeOf(VIEW));
      if(flight?.to==='city'){
        flight.p3.copy(eye);
        shapeFlightArc(flight);
      }
      if(!exploring && !birdFlying && !rideCtrl?.active && (flight?.to??mode)==='city'){
        terrainRecenter?.(eye);
        plantTreesAsync?.(eye,VIEW.bearing);
        ensureCityRegion?.(eye);
        shadow.setRegion(shadowRegion(VIEW,eye));
      }
    }
    const explicitWeather = weatherChoice !== 'auto';
    const snowWeight = season === 'auto' && currentAtmo.groundSnowHint > 0
      ? Math.max(weights.snow, currentAtmo.groundSnowHint)
      : weights.snow;
    env.uSpring.value=weights.spring;env.uSummer.value=weights.summer;env.uAutumn.value=weights.autumn;env.uSnow.value=snowWeight;
    if (renderOrigin.inKansai) {
      env.uSnowLatScale.value = 1.0;
      env.uSnowAltFloor.value = 90.0;
    } else {
      const snowLat = computeSnowLatitudeParams(astroLat);
      env.uSnowLatScale.value = snowLat.latScale;
      env.uSnowAltFloor.value = snowLat.altFloor;
    }
    // Only show seasonal snowfall particles in explicit winter mode or under overcast cold northern/Kyoto skies;
    // avoid clear-daytime white snow specks over warm coastal Osaka Bay or subtropical Okinawa under default Auto season.
    const autoSnowFlurries = season === 'winter'
      || currentAtmo.snowIntensity > 0
      || (snowWeight >= 0.35 && clouds.weather.cover >= 0.58 && astroLat >= 34.82);
    snow.points.visible = !explicitWeather && snowWeight > 0 && autoSnowFlurries && env.uSnowLatScale.value >= 0.05;
    env.uFogDensity.value = currentAtmo.fogDensity;
    const summerDay=weights.summer*THREE.MathUtils.smoothstep(alt,4,20);
    const summerDusk=weights.summer*THREE.MathUtils.smoothstep(alt,-4,3)*(1-THREE.MathUtils.smoothstep(alt,6,18));
    env.uSunDir.value.set(...directionFrom(sun));
    const snapWet = wetnessSnapPending || snapTransitions;
    wetnessSnapPending = false;
    stepWetnessAndRainbow(
      wetnessState,
      currentAtmo.rainIntensity,
      currentAtmo.fogDensity,
      env.uSunDir.value.y,
      clouds.weather.cover,
      currentAtmo.stormIntensity,
      dt,
      snapWet,
      currentAtmo.sunDim,
    );
    env.uWetness.value = wetnessState.wetness;
    env.uRainIntensity.value = wetnessState.rainIntensity;
    env.uRainbow.value = wetnessState.rainbow;
    env.uCirrus.value = clouds.weather.cirrus;
    env.uZenith.value.copy(look.zenith);
    env.uMid.value.copy(look.mid);
    env.uHorizon.value.copy(look.horizon);
    if(summerDay>0){
      env.uZenith.value.lerp(SUMMER_ZENITH,.64*summerDay);
      env.uMid.value.lerp(SUMMER_MID,.52*summerDay);
      env.uHorizon.value.lerp(SUMMER_HORIZON,.40*summerDay);
    }
    if(summerDusk>0){
      env.uHorizon.value.lerp(SUMMER_DUSK_HORIZON,.28*summerDusk);
    }
    const dayWeatherScale = 0.22 + 0.78 * THREE.MathUtils.smoothstep(alt, -5, 10);
    const skyDim = 1 - (1 - currentAtmo.skyDim) * dayWeatherScale;
    const skyDesat = currentAtmo.skyDesat * dayWeatherScale;
    const stormAmt = currentAtmo.stormIntensity;
    applySkyWeather(env.uZenith.value, skyDim, skyDesat, stormAmt);
    applySkyWeather(env.uMid.value, skyDim, skyDesat, stormAmt);
    applySkyWeather(env.uHorizon.value, 1 - (1 - skyDim) * (0.85 + 0.08 * stormAmt), skyDesat * 0.92, stormAmt);
    if (currentStormFlash > 0.002) {
      env.uZenith.value.r += 0.22 * currentStormFlash;
      env.uZenith.value.g += 0.28 * currentStormFlash;
      env.uZenith.value.b += 0.42 * currentStormFlash;
      env.uMid.value.r += 0.20 * currentStormFlash;
      env.uMid.value.g += 0.26 * currentStormFlash;
      env.uMid.value.b += 0.38 * currentStormFlash;
    }
    const glowDim = 1 - (1 - currentAtmo.sunDim) * 0.78;
    env.uGlow.value.copy(look.glow).multiplyScalar(look.glowAmt * glowDim);
    const directSun = look.sunAmt * THREE.MathUtils.smoothstep(alt, -1.2, 1.2) * (1 + .18 * summerDay) * currentAtmo.sunDim;
    env.uSunLight.value.copy(look.sun).multiplyScalar(directSun);
    post.rainbow.value = wetnessState.rainbow;
    post.sunDir.value.copy(env.uSunDir.value);
    post.sunLight.value.copy(env.uSunLight.value);
    lastDirectSun = directSun;
    env.uCloudShadowOn.value = directSun > 0 ? 1 : 0;
    env.uSunbreak.value = directSun > 0 ? THREE.MathUtils.clamp(clouds.weather.cover * 1.55, .35, .85) * THREE.MathUtils.smoothstep(alt, 1.5, 16) * currentAtmo.sunDim : 0;
    env.uCloudLight.value.copy(look.cloud).multiplyScalar(look.cloudAmt * (1 + .24 * summerDay) * currentAtmo.cloudDim);
    clouds.uniforms.uStormDark.value = stormAmt;
    clouds.uniforms.uStormFlash.value = currentStormFlash;
    if (currentStormFlash > 0.002) {
      env.uCloudLight.value.r += 1.25 * currentStormFlash;
      env.uCloudLight.value.g += 1.40 * currentStormFlash;
      env.uCloudLight.value.b += 1.85 * currentStormFlash;
    }
    if (currentAtmo.rainIntensity > 0.001 || currentAtmo.snowIntensity > 0.001) {
      ensurePrecipitation();
    }
    if (precipitation && precipitationReady) {
      precipitation.update({
        rainIntensity: currentAtmo.rainIntensity,
        snowIntensity: currentAtmo.snowIntensity,
        stormIntensity: currentAtmo.stormIntensity,
        flash: currentStormFlash,
        nearPlane: camera.near,
        pxPerM,
        reducedMotion: Boolean(opts.reducedMotion),
        dt,
      });
    }
    env.uCity.value = look.city;
    if (bonfirePoints) bonfirePoints.visible = renderOrigin.inKansai && look.city > 0;
    env.uLit.value = windowsLit(minutes);
    env.uClock.value = minutes / 60;
    env.uVenus.value = THREE.MathUtils.smoothstep(alt, -8, -2) * (1 - THREE.MathUtils.smoothstep(alt, 1, 5)) * currentAtmo.sunDim;

    const moon = moonPosition(date, astroLat, astroLon);
    env.uMoonDir.value.set(...directionFrom(moon));
    const moonUp = THREE.MathUtils.smoothstep(moon.altitude, -0.02, 0.03);
    const mTint = moonTint(moon.altitude / RAD);
    sky.uniforms.uMoonTint.value.set(mTint[0], mTint[1], mTint[2]);
    const dark = look.stars;
    const overcastVeil = 1 - THREE.MathUtils.smoothstep(clouds.weather.cover, 0.36, 0.62) * 0.78 * currentAtmo.skyDesat;
    sky.uniforms.uMoonVis.value = moonUp * (0.3 + 0.7 * dark) * overcastVeil;
    sky.uniforms.uMoonIllum.value = moon.illumination;
    env.uMoonLight.value
      .setRGB(0.5 * (0.4 + 0.6 * mTint[0]), 0.58 * (0.35 + 0.65 * mTint[1]), 0.78 * (0.3 + 0.7 * mTint[2]))
      .multiplyScalar(0.07 * moon.illumination * moonUp * dark * overcastVeil);
    // Keep Three.js PBR lights (used by Expo 3D Tiles and regional GLB landmarks) evenly balanced across all angles.
    landmarkLights.sun.color.copy(env.uSunLight.value).add(env.uMoonLight.value);
    landmarkLights.sun.position.copy(directSun > 0 ? env.uSunDir.value : env.uMoonDir.value);
    landmarkLights.sun.updateMatrixWorld();
    landmarkLights.sky.color.copy(env.uMid.value).lerp(env.uZenith.value, .28);
    landmarkLights.sky.groundColor.copy(env.uHorizon.value).multiplyScalar(.42);
    const warmBounce = directSun * Math.max(0, env.uSunDir.value.y) * 0.14;
    if (warmBounce > 0) {
      landmarkLights.sky.groundColor.r += WARM_GROUND_BOUNCE.r * warmBounce;
      landmarkLights.sky.groundColor.g += WARM_GROUND_BOUNCE.g * warmBounce;
      landmarkLights.sky.groundColor.b += WARM_GROUND_BOUNCE.b * warmBounce;
    }
    // moonlight brightens much faster than the lit fraction grows (a full moon is ~10× a half
    // moon): under a full moon only the brighter stars show and the Milky Way fades; with the
    // moon new or down the sky fills with faint stars
    const moonlight = Math.pow(moon.illumination, 2) * moonUp;
    env.uStars.value = dark * (1.3 - 0.65 * moonlight) * overcastVeil;
    celestial.group.visible = env.uStars.value > 0.001;
    const starlightNight = starlightNightFactor(alt);
    celestial.setBoost(starlightNight);
    celestial.setLatitude(astroLat);
    celestial.setSidereal(localSiderealAngle(date, astroLon));

    lastBaseExposure = look.exposure * (1 + .05 * summerDay + .18 * starlightNight);
    renderer.toneMappingExposure = lastBaseExposure * evCompToExposureScale(cameraEvComp);
    // after dusk the threshold drops below the lamps and windows, so every light (the far towns
    // included) glows by its own brightness; by day and at sunset only the brightest highlights pass
    const night = THREE.MathUtils.smoothstep(look.city, .55, 1);
    post.bloom.strength = look.bloom * (1 + .12 * look.city + .7 * night);
    post.bloom.radius = .5 + .18 * look.city;
    post.bloom.threshold = THREE.MathUtils.lerp(1.05, .14, night);
    // by day and at sunset the sun and the sky round it glow with all their light, so the setting
    // sun spreads into a big soft glow; at night only the light above the low threshold glows
    post.bloomWhole.value = 1 - night;
    post.grade.value = THREE.MathUtils.smoothstep(alt, -6, 8);

    const azimuth = ((sun.azimuth / RAD) % 360 + 360) % 360;
    const status: HeroStatus = { minutes, altitude: alt, azimuth, phase: phaseName(alt, minutes), kelvin: kelvin(alt), moonAge: moon.age };
    lastSunAltDeg = alt;
    lastKelvin = status.kelvin;
    const dayParts = jstParts(date);
    const key = `${dayParts.year}-${dayParts.month}-${dayParts.day}|${Math.floor(minutes)}|${Math.round(alt)}|${status.phase}`;
    if (key !== lastStatus) {
      lastStatus = key;
      opts.onStatus?.(status);
    }
  }

  /* ---------- camera: the view from Shogunzuka, and a flight to the campus ---------- */

  const rotation = createLookRotation();
  const idleCamera = createIdleCamera();
  let cinemaActive = false;
  let autoOrbitActive = false;
  let lastSunAltDeg = 0;
  let lastKelvin: number | null = null;
  let lastTelemetryMs = 0;
  let kyotoDetailMatReady = false;
  const panVel = { vx: 0, vz: 0 };
  let grabState: GrabPanState | null = null;
  let orbitState: OrbitPivotState | null = null;
  let orbitDragging = false;
  const clearExploreMotion = () => {
    panVel.vx = 0;
    panVel.vz = 0;
    grabState = null;
    orbitState = null;
    orbitDragging = false;
  };
  const telemetryDir = new THREE.Vector3();
  let freeEase: {
    t: number;
    dur: number;
    fromPos: THREE.Vector3;
    toPos: THREE.Vector3;
    fromPitch: number;
    toPitch: number;
    fromBearing?: number;
    toBearing?: number;
    mode: 'free' | 'pitch';
  } | null = null;
  let trainFollowIndex: number | null = null;
  let vantageRequestId = 0;
  const clearTrainFollow = (notify = true) => {
    if (trainFollowIndex === null) return;
    trainFollowIndex = null;
    if (notify) opts.onTrainFollowChange?.(null);
  };
  const zoom = createViewZoom();
  let baseFov = camera.fov;
  let flightVehicle: FlightVehicle = 'eagle';
  let birdState: BirdFlightState | null = null;
  let birdChase: BirdChaseCameraState | null = null;
  let birdSpeedMult = BIRD_SPEED_DEFAULT;
  let birdTouchBoost = false;
  let birdTouchBrake = false;
  let birdTakeoffQueued = false;
  let birdRollQueued: -1 | 0 | 1 = 0;
  let birdLastRollDir: -1 | 1 = 1;
  let lastEagleSteerTap: { dir: -1 | 1; at: number } = { dir: 1, at: -1000 };
  let birdFovResidual = 0;
  let birdCloudVeil = 0;
  let birdWindStreaks = 0;
  const waterWake = createWaterWakeTracker(env);
  const stepWaterWake = (wx: number, wz: number, y: number, speedMps: number, dtSec: number, enabled: boolean) => {
    if (!enabled) {
      waterWake.update(wx, wz, y + 100, 0, 0, false, dtSec);
      return;
    }
    const overWater = renderOrigin.inKansai
      ? Boolean(audioWaterTester?.(wx, wz))
      : (nationwide?.ground.sampleWater(wx, wz) ?? 0) > 0.30;
    const surfY = birdSurfaceAt(wx, wz);
    waterWake.update(wx, wz, y, surfY, speedMps, overWater, dtSec);
  };
  let airlinerMod: typeof import('./airliner-flight') | null = null;
  let airlinerReplayRecorder: AirlinerReplayRecorder | null = null;
  let airlinerReplayActive = false;
  let airlinerReplayPaused = false;
  let airlinerReplaySpeed = 1;
  let airlinerReplayTime = 0;
  let airlinerReplayBackup: { state: AirlinerFlightState; prevCameraMode: AirlinerCameraMode } | null = null;
  let airlinerState: AirlinerFlightState | null = null;
  let airlinerChase: AirlinerChaseCameraState | null = null;
  let airlinerRig: PlayerAirlinerRig | null = null;
  let airlinerGroundShadow: AirlinerGroundShadowRig | null = null;
  let airlinerRigPromise: Promise<{ mod: typeof import('./airliner-flight'); rig: PlayerAirlinerRig }> | null = null;
  let airlinerAssist = coarse;
  let airlinerCruiseWarp = false;
  let airlinerApproachRunwayId = 'itm-32L';
  let airlinerLastGuidance: ApproachGuidance | null = null;
  let airlinerEfbNightOverride: boolean | null = null;
  const airlinerCockpitCtx: {
    runwayLabel: string;
    distKm: number | null;
    locDots: number | null;
    gsDots: number | null;
    navDestCode: string | null;
    navBearingDeg: number | null;
    navRelBearingDeg: number | null;
    navDistKm: number | null;
    navEtaSec: number | null;
    navTodKm: number | null;
    navTodActive: boolean;
    runwayHeadingDeg: number | null;
    glideSlopeAngleDeg: number | null;
    windDirDeg: number;
    windKt: number;
    nightOverride: boolean | null;
  } = {
    runwayLabel: 'FREE FLT',
    distKm: null,
    locDots: null,
    gsDots: null,
    navDestCode: null,
    navBearingDeg: null,
    navRelBearingDeg: null,
    navDistKm: null,
    navEtaSec: null,
    navTodKm: null,
    navTodActive: false,
    runwayHeadingDeg: null,
    glideSlopeAngleDeg: null,
    windDirDeg: 295,
    windKt: 7,
    nightOverride: null,
  };
  let cockpitPlanCache: AirlinerFlightPlan | null = null;
  let cockpitPlanDest: string | null = null;
  let cockpitPlanRwy: string | undefined;
  let cockpitPlanPhase = '';
  let cockpitPlanMs = -1e9;
  let cockpitPlanX = Number.NaN;
  let cockpitPlanY = Number.NaN;
  let cockpitPlanZ = Number.NaN;
  let cockpitPlanYaw = Number.NaN;

  const resolveAirlinerCockpitCtx = (state: AirlinerFlightState) => {
    if (state.cameraMode !== 'cockpit') return null;
    let plan: AirlinerFlightPlan | null = null;
    if (activeFlightPlanDestCode && airlinerMod) {
      const nowMs = performance.now();
      const cacheFresh =
        cockpitPlanDest === activeFlightPlanDestCode &&
        cockpitPlanRwy === activeFlightPlanDestRunwayId &&
        cockpitPlanPhase === state.phase &&
        nowMs - cockpitPlanMs < 120 &&
        Math.abs(state.x - cockpitPlanX) < 0.002 &&
        Math.abs(state.z - cockpitPlanZ) < 0.002 &&
        Math.abs(state.y - cockpitPlanY) < 25 &&
        Math.abs(state.yawDeg - cockpitPlanYaw) < 2;
      if (cacheFresh) {
        plan = cockpitPlanCache;
      } else {
        plan = airlinerMod.evaluateFlightPlan(state, activeFlightPlanDestCode, activeFlightPlanDestRunwayId);
        cockpitPlanCache = plan;
        cockpitPlanDest = activeFlightPlanDestCode;
        cockpitPlanRwy = activeFlightPlanDestRunwayId;
        cockpitPlanPhase = state.phase;
        cockpitPlanMs = nowMs;
        cockpitPlanX = state.x;
        cockpitPlanY = state.y;
        cockpitPlanZ = state.z;
        cockpitPlanYaw = state.yawDeg;
      }
    } else {
      cockpitPlanCache = null;
      cockpitPlanDest = null;
    }
    const ilsActive =
      state.phase === 'flying' &&
      airlinerLastGuidance !== null &&
      airlinerLastGuidance.inApproachCone &&
      airlinerLastGuidance.alongM < airlinerLastGuidance.runway.aimingAlong - 20;
    airlinerCockpitCtx.runwayLabel =
      airlinerLastGuidance?.runway.label ??
      (activeFlightPlanDestCode
        ? `${activeFlightPlanDestCode} ARR`
        : state.activeRunwayId
          ? state.activeRunwayId.toUpperCase()
          : 'FREE FLT');
    airlinerCockpitCtx.distKm =
      airlinerLastGuidance && Number.isFinite(airlinerLastGuidance.distToThresholdM)
        ? Math.max(0, airlinerLastGuidance.distToThresholdM / 1000)
        : null;
    airlinerCockpitCtx.locDots = ilsActive && airlinerLastGuidance ? airlinerLastGuidance.localizerDots : null;
    airlinerCockpitCtx.gsDots = ilsActive && airlinerLastGuidance ? airlinerLastGuidance.glideSlopeDots : null;
    airlinerCockpitCtx.navDestCode = plan?.destCode ?? null;
    airlinerCockpitCtx.navBearingDeg = plan?.bearingDeg ?? null;
    airlinerCockpitCtx.navRelBearingDeg = plan?.relativeBearingDeg ?? null;
    airlinerCockpitCtx.navDistKm = plan?.distanceKm ?? null;
    airlinerCockpitCtx.navEtaSec = plan?.etaSec ?? null;
    airlinerCockpitCtx.navTodKm = plan?.todDistanceKm ?? null;
    airlinerCockpitCtx.navTodActive = Boolean(plan?.todActive);
    airlinerCockpitCtx.runwayHeadingDeg = airlinerLastGuidance?.runway.headingDeg ?? null;
    airlinerCockpitCtx.glideSlopeAngleDeg = ilsActive && airlinerLastGuidance ? airlinerLastGuidance.glideSlopeAngleDeg : null;
    airlinerCockpitCtx.windDirDeg = Number.isFinite(state.windDirDeg) ? (state.windDirDeg as number) : 295;
    airlinerCockpitCtx.windKt = Number.isFinite(state.windSpeedKt) ? (state.windSpeedKt as number) : 7;
    airlinerCockpitCtx.nightOverride = airlinerEfbNightOverride;
    return airlinerCockpitCtx;
  };
  const syncAirlinerGroundShadow = (state: AirlinerFlightState | null) => {
    if (!airlinerGroundShadow) return;
    if (!state || !birdFlying || flightVehicle !== 'airliner') {
      airlinerGroundShadow.setVisible(false);
      return;
    }
    const gY =
      airlinerLastGuidance && airlinerLastGuidance.overRunway
        ? airlinerLastGuidance.deckY
        : groundAt
          ? groundAt(state.x, state.z)
          : 12;
    airlinerGroundShadow.update(
      state,
      gY,
      worldToRenderX(renderOrigin, state.x),
      worldToRenderZ(renderOrigin, state.z),
    );
  };
  let activeFlightPlanDestCode: string | null = null;
  let activeFlightPlanDestRunwayId: string | undefined;
  let lastTouchdownRunwayId: string | null = null;
  let flightSwitchGen = 0;
  let lastFlightHudMs = 0;
  let flightOrbitDrag: {
    id: number;
    pointerType: string;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    fromUpperZone: boolean;
  } | null = null;
  const flightTouches = new Map<number, { x: number; y: number }>();
  let flightPinching = false;
  let lastFlightUpperTap: FlightTouchTap | null = null;
  let lastFlightTouchEndMs = -10000;
  const flightOrbitInertia = createFlightOrbitInertia();
  const flightOrbitInertiaOut: FlightOrbitInertiaStep = { dx: 0, dy: 0, active: false };
  const touchStickEl = el.querySelector<HTMLElement>('[data-flight-touch-stick]');
  const touchStickKnobEl = touchStickEl?.querySelector<HTMLElement>('[data-flight-touch-knob]') ?? null;
  let touchStickVisible = false;
  const showTouchStick = (stageX: number, stageY: number) => {
    if (!touchStickEl) return;
    touchStickEl.style.transform = `translate3d(${stageX.toFixed(1)}px, ${stageY.toFixed(1)}px, 0)`;
    if (touchStickKnobEl) touchStickKnobEl.style.transform = 'translate3d(0px, 0px, 0)';
    if (!touchStickVisible) {
      touchStickVisible = true;
      touchStickEl.classList.add('is-active');
    }
  };
  const moveTouchStickKnob = (knobX: number, knobY: number) => {
    if (!touchStickVisible || !touchStickKnobEl) return;
    touchStickKnobEl.style.transform = `translate3d(${knobX.toFixed(1)}px, ${knobY.toFixed(1)}px, 0)`;
  };
  const hideTouchStick = () => {
    if (!touchStickEl || !touchStickVisible) return;
    touchStickVisible = false;
    touchStickEl.classList.remove('is-active');
    if (touchStickKnobEl) touchStickKnobEl.style.transform = 'translate3d(0px, 0px, 0)';
  };
  let cockpitHoverPointer = false;
  const pickSavedCamPos = new THREE.Vector3();
  const pickSavedCamQuat = new THREE.Quaternion();
  const pickRenderTarget = new THREE.Vector3();
  let birdPointerSteer: {
    id: number;
    pointerType: string;
    originX: number;
    originY: number;
    steerX: number;
    steerY: number;
    moved: boolean;
  } | null = null;
  const birdPosVec = new THREE.Vector3();
  const birdSurfaceAt = (x: number, z: number) => {
    const g = groundAt ? groundAt(x, z) : 40;
    const b = birdBuildingHeight?.(x, z) ?? 0;
    const c = orbitCanopy?.(x, z) ?? 0;
    return g + Math.max(b, c);
  };
  let birdRigReady: Promise<unknown> | null = null;
  const ensureBirdRig = (priority: WarmupPriority = 'normal') => {
    if (!birdRig && !birdRigReady) {
      // Keep the published sculpted Golden Eagle rig (#9) realistic and render it in post.setBirdOverlay()
      // after CloudOverlayPass so flying birds never cut halos out of clouds.
      birdRigReady = import('./bird-model')
        .then(({ buildBirdRig }) => buildBirdRig(env))
        .then((rig) => {
          birdRig = rig;
          rig.setSceneDepth?.(post.depthTexture, post.width, post.height);
          rig.setDepthJitterUv?.(post.depthJitterUv);
          // Temporarily make the root and every child mesh (including hidden wingtip trails) visible
          // while detached so post.prepare() compiles all 3 bird programs before Bird Flight starts.
          const hiddenChildren: THREE.Object3D[] = [];
          rig.group.traverse((obj) => {
            if (obj !== rig.group && !obj.visible) {
              hiddenChildren.push(obj);
              obj.visible = true;
            }
          });
          rig.group.visible = true;
          birdRigReady = Promise.all([
            post.prepare(rig.group, priority),
            post.prepareBirdOverlay(),
          ]).then(() => {
            for (const obj of hiddenChildren) obj.visible = false;
            rig.setVisible(birdFlying && flightVehicle === 'eagle');
            if (birdState) {
              rig.update(birdState, 0, birdSurfaceAt, Boolean(opts.reducedMotion), camera.position, 1, renderOrigin.sx, renderOrigin.sy);
              rig.group.position.set(
                worldToRenderX(renderOrigin, birdState.x),
                birdState.y,
                worldToRenderZ(renderOrigin, birdState.z),
              );
              rig.group.updateMatrixWorld(true);
            }
            if (birdRig === rig) post.setBirdOverlay(rig.group);
            if (birdFlying && flightVehicle === 'eagle') mustPaint = true;
          });
          return birdRigReady;
        })
        .catch((err) => {
          birdRigReady = null;
          console.warn('Eagle model unavailable', err);
        });
    }
    return birdRig;
  };
  // Strictly lazy-loaded: keep realistic Boeing 787-8 (#7), never voxelized; nothing downloads until user picks 旅客機.
  let airlinerRigReady = false;
  const ensureAirliner = () => {
    if (airlinerMod && airlinerRig && airlinerRigReady) {
      return Promise.resolve({ mod: airlinerMod, rig: airlinerRig });
    }
    airlinerRigPromise ??= Promise.all([
      import('./airliner-flight'),
      import('./airliner-model'),
      import('./airliner-replay'),
    ])
      .then(async ([flightModule, modelModule, replayModule]) => {
        airlinerMod = flightModule;
        airlinerReplayRecorder ??= replayModule.createAirlinerReplayRecorder();
        const rig = modelModule.buildPlayerAirlinerRig(env);
        airlinerRig = rig;
        await rig.loadPhotorealGlb?.();
        if (pageHidden || airlinerRig !== rig) {
          rig.dispose();
          throw new Error('airliner load cancelled');
        }
        const groundShadow = modelModule.createAirlinerGroundShadow(env);
        airlinerGroundShadow = groundShadow;
        const hiddenChildren: THREE.Object3D[] = [];
        const prevRootVisible = rig.group.visible;
        try {
          rig.group.traverse((obj) => {
            if (obj !== rig.group && !obj.visible) {
              hiddenChildren.push(obj);
              obj.visible = true;
            }
          });
          rig.group.visible = true;
          await prepareWithPriority(rig.group, 'high');
        } finally {
          for (const obj of hiddenChildren) obj.visible = false;
          rig.group.visible = prevRootVisible;
        }
        if (pageHidden || airlinerRig !== rig) {
          groundShadow.dispose();
          if (airlinerGroundShadow === groundShadow) airlinerGroundShadow = null;
          throw new Error('airliner load cancelled');
        }
        if (airlinerRig === rig && !rig.group.parent) scene.add(rig.group);
        try {
          groundShadow.mesh.visible = true;
          await prepareWithPriority(groundShadow.mesh, 'high');
        } finally {
          groundShadow.mesh.visible = false;
        }
        if (pageHidden || airlinerRig !== rig) {
          groundShadow.dispose();
          if (airlinerGroundShadow === groundShadow) airlinerGroundShadow = null;
          throw new Error('airliner load cancelled');
        }
        if (airlinerGroundShadow === groundShadow && !groundShadow.mesh.parent) scene.add(groundShadow.mesh);
        airlinerRigReady = true;
        return { mod: flightModule, rig };
      })
      .catch((err) => {
        airlinerRigPromise = null;
        airlinerRigReady = false;
        throw err;
      });
    return airlinerRigPromise;
  };
  let catMod: typeof import('./cat-walker') | null = null;
  let catState: CatWalkState | null = null;
  let catChase: CatChaseCamera | null = null;
  let catRig: CatRig | null = null;
  let catRigPromise: Promise<{ mod: typeof import('./cat-walker'); rig: CatRig }> | null = null;
  let catRigReady = false;
  let lastNonFlightAnchor: { x: number; z: number; yawDeg: number } | null = null;
  const ensureCatWalker = () => {
    if (catMod && catRig && catRigReady) {
      return Promise.resolve({ mod: catMod, rig: catRig });
    }
    catRigPromise ??= import('./cat-walker')
      .then(async (mod) => {
        catMod = mod;
        const rig = mod.createCatRig(env);
        catRig = rig;
        const prevRootVisible = rig.group.visible;
        rig.group.visible = true;
        await prepareWithPriority(rig.group, 'high');
        if (catRig === rig && !rig.group.parent) scene.add(rig.group);
        rig.group.visible = prevRootVisible;
        catRigReady = true;
        return { mod, rig };
      })
      .catch((err) => {
        catRigPromise = null;
        catRigReady = false;
        throw err;
      });
    return catRigPromise;
  };
  let driveMod: typeof import('./drive-mode') | null = null;
  let driveState: DriveCarState | null = null;
  let driveChase: DriveChaseCamera | null = null;
  let driveRig: DriveCarRig | null = null;
  let driveRigPromise: Promise<{ mod: typeof import('./drive-mode'); rig: DriveCarRig }> | null = null;
  let driveRigReady = false;
  let autopilotRequestId = 0;
  let autopilotLoading = false;
  const autoStepScratch: import('./road-navigation').AutopilotStepResult = {
    x: 0,
    z: 0,
    yawDeg: 0,
    speedMps: 0,
    steerAngleRad: 0,
    braking: false,
    turnSignal: 0,
    atRedLight: false,
    turning: false,
  };
  const cancelDriveAutopilot = () => {
    autopilotRequestId++;
    autopilotLoading = false;
    roadAutopilotCursor = null;
    if (driveState) {
      driveState.autopilotOn = false;
      driveState.atRedLight = false;
    }
  };
  const driveSurfaceAt = (x: number, z: number): number => {
    const base = unifiedGroundAt(x, z);
    if (!renderOrigin.inKansai) return base;
    const bridgeDeck = coreBridgeHeightFn ? coreBridgeHeightFn(x, z) : -Infinity;
    let spanY = -Infinity;
    if (coreRoadHeightFn) {
      const yawRad = (driveState?.yawDeg ?? 0) * RAD;
      spanY = coreRoadHeightFn(x, z, Math.sin(yawRad), -Math.cos(yawRad));
    }
    const deckY = Math.max(bridgeDeck, spanY);
    return Number.isFinite(deckY) && deckY > base ? deckY : base;
  };
  const isDriveWaterAt = (x: number, z: number): boolean => {
    const base = unifiedGroundAt(x, z);
    if (renderOrigin.inKansai) {
      const bridgeDeck = coreBridgeHeightFn ? coreBridgeHeightFn(x, z) : -Infinity;
      let spanY = -Infinity;
      if (coreRoadHeightFn) {
        const yawRad = (driveState?.yawDeg ?? 0) * RAD;
        spanY = coreRoadHeightFn(x, z, Math.sin(yawRad), -Math.cos(yawRad));
      }
      // Bridge decks and elevated road spans cross rivers safely above water at any yaw angle
      if (Math.max(bridgeDeck, spanY) > base + 0.35) return false;
      if (audioWaterTester?.(x, z)) return true;
      // Open Osaka Bay beyond seawall (low elevation ocean)
      if (x < -19500 && z > 28500 && base <= 0.25) return true;
      return false;
    }
    return (nationwide?.ground.sampleWater(x, z) ?? 0) > 0.38;
  };
  const driveEnvQuery: import('./drive-mode').DriveEnvironmentQuery = {
    isWater: isDriveWaterAt,
    wetness: 0,
    snow: 0,
    onImpact: (intensity, kind) => {
      driveMod?.playDriveImpactSound(intensity, kind, heroAudio.mode !== 'off');
    },
  };
  const setDriveVehicleStyleInternal = (style: DriveVehicleStyle) => {
    if (!birdFlying || flightVehicle !== 'car' || !driveState) return;
    if (driveState.vehicleStyle === style) return;
    driveState.vehicleStyle = style;
    driveState.leanDeg = 0;
    // Update active lane offset smoothly if already on Kyoto Auto-Drive
    if (driveState.autopilotOn && roadAutopilotNet && roadNavMod) {
      const snapped = roadNavMod.snapToNearestLane(
        roadAutopilotNet,
        driveState.x,
        driveState.z,
        driveState.yawDeg,
        Math.abs(driveState.speed),
        style === 'bike',
      );
      if (snapped) roadAutopilotCursor = snapped;
    }
    post.invalidateTaa();
    heroAudio.playCameraClick();
    emitFlightHud(true);
    mustPaint = true;
  };
  const ringDriveBellInternal = () => {
    if (!birdFlying || flightVehicle !== 'car' || !driveState || !driveMod) return;
    driveState.bellRingAnim = 1;
    driveMod.playDriveBellSound(driveState.vehicleStyle, heroAudio.mode !== 'off');
    mustPaint = true;
  };
  const toggleDriveAutopilotInternal = async (): Promise<boolean> => {
    if (!birdFlying || flightVehicle !== 'car' || !driveState) return false;
    if (driveState.autopilotOn || autopilotLoading) {
      cancelDriveAutopilot();
      heroAudio.playCameraClick();
      emitFlightHud(true);
      mustPaint = true;
      return false;
    }
    const reqId = ++autopilotRequestId;
    autopilotLoading = true;
    const loaded = ensureRoadAutopilotNet ? await ensureRoadAutopilotNet() : null;
    if (reqId !== autopilotRequestId || !birdFlying || flightVehicle !== 'car' || !driveState) {
      if (reqId === autopilotRequestId) autopilotLoading = false;
      return false;
    }
    autopilotLoading = false;
    if (loaded && renderOrigin.inKansai) {
      const snapped = loaded.mod.snapToNearestLane(
        loaded.net,
        driveState.x,
        driveState.z,
        driveState.yawDeg,
        Math.max(4, Math.abs(driveState.speed)),
        driveState.vehicleStyle === 'bike',
      );
      if (snapped) {
        roadAutopilotCursor = snapped;
        driveState.autopilotOn = true;
        driveState.cruiseOn = false;
        driveState.atRedLight = false;
        heroAudio.playCameraClick();
        emitFlightHud(true);
        mustPaint = true;
        return true;
      }
    }
    // Outside Kyoto road network (e.g. nationwide highway or mountain), fall back gracefully to smooth Auto-Cruise.
    driveState.cruiseOn = !driveState.cruiseOn;
    heroAudio.playCameraClick();
    emitFlightHud(true);
    mustPaint = true;
    return driveState.cruiseOn;
  };
  const ensureDriveCar = () => {
    if (driveMod && driveRig && driveRigReady) {
      return Promise.resolve({ mod: driveMod, rig: driveRig });
    }
    driveRigPromise ??= import('./drive-mode')
      .then(async (mod) => {
        driveMod = mod;
        const rig = mod.createDriveCarRig(env);
        if (pageHidden) {
          rig.dispose();
          driveRigPromise = null;
          driveRigReady = false;
          return { mod, rig };
        }
        driveRig = rig;
        const prevRootVisible = rig.group.visible;
        rig.group.visible = true;
        await prepareWithPriority(rig.group, 'high');
        if (pageHidden || driveRig !== rig) {
          rig.dispose();
          if (driveRig === rig) driveRig = null;
          driveRigPromise = null;
          driveRigReady = false;
          return { mod, rig };
        }
        if (!rig.group.parent) scene.add(rig.group);
        rig.group.visible = prevRootVisible;
        driveRigReady = true;
        return { mod, rig };
      })
      .catch((err) => {
        driveRigPromise = null;
        driveRigReady = false;
        throw err;
      });
    return driveRigPromise;
  };
  let lastEagleHudKey = '';
  const airlinerNearForCamera = (camMode: AirlinerCameraMode | undefined): number =>
    camMode === 'cockpit' ? 1.4 : camMode === 'wing' ? 0.62 : BIRD_NEAR;

  const resolveLiveAirlinerCameraMode = (): AirlinerCameraMode => {
    const raw: AirlinerCameraMode =
      airlinerReplayActive && airlinerReplayBackup
        ? airlinerReplayBackup.prevCameraMode
        : (airlinerState?.cameraMode ?? 'chase');
    return raw === 'flyby' || raw === 'spotter' ? 'chase' : raw;
  };

  const setCockpitHoverCursor = (active: boolean) => {
    if (cockpitHoverPointer === active) return;
    cockpitHoverPointer = active;
    el.style.cursor = active ? 'pointer' : '';
  };

  const clearFlightPointerState = (resetOpticalZoom = false) => {
    birdPointerSteer = null;
    flightOrbitDrag = null;
    flightTouches.clear();
    flightPinching = false;
    lastFlightUpperTap = null;
    resetFlightOrbitInertia(flightOrbitInertia);
    hideTouchStick();
    el.classList.remove('is-dragging');
    setCockpitHoverCursor(false);
    if (resetOpticalZoom && cameraFocalMm === null && zoom.scale !== 1) {
      zoom.reset();
      updateZoom();
    }
  };

  const resetAirlinerReplayState = (clearBuffer = true) => {
    airlinerReplayActive = false;
    airlinerReplayPaused = false;
    airlinerReplaySpeed = 1;
    airlinerReplayTime = 0;
    airlinerReplayBackup = null;
    clearFlightPointerState(false);
    if (clearBuffer) airlinerReplayRecorder?.clear();
  };

  const applyAirlinerCameraSwitch = (nextMode: AirlinerCameraMode) => {
    if (!airlinerState) return;
    const prevMode = airlinerState.cameraMode;
    airlinerState.cameraMode = nextMode;
    if (airlinerChase) {
      if (prevMode === nextMode) {
        airlinerChase.fixedCamMode = undefined;
      }
      airlinerChase.orbitYawDeg = 0;
      airlinerChase.orbitPitchDeg = 0;
      airlinerChase.orbitDistScale = 1;
      airlinerChase.orbitReturning = false;
      airlinerChase.spotterFovOffset = 0;
      airlinerChase.vx = 0;
      airlinerChase.vy = 0;
      airlinerChase.vz = 0;
    }
    clearFlightPointerState(true);
    post.invalidateTaa();
    heroAudio.playCameraClick();
    emitFlightHud(true);
    mustPaint = true;
  };

  const buildAirlinerReplayHud = (): AirlinerReplayHudState | null => {
    if (!airlinerReplayRecorder) return null;
    const r = airlinerReplayRecorder.getRange();
    const currentSec = airlinerReplayActive
      ? Math.max(0, Math.min(r.durationSec, airlinerReplayTime - r.startTime))
      : r.durationSec;
    const touchdownOffsetSec =
      r.latestTouchdownTime !== null ? Math.max(0, r.latestTouchdownTime - r.startTime) : null;
    return {
      active: airlinerReplayActive,
      paused: airlinerReplayPaused,
      speedMult: airlinerReplaySpeed,
      currentSec,
      durationSec: r.durationSec,
      touchdownOffsetSec,
      canReplay: r.durationSec >= 1.5,
      canRetry30s: r.durationSec >= 3.0,
    };
  };

  const enterAirlinerReplayInternal = (
    replayOpts?: { cameraMode?: AirlinerCameraMode; startBeforeTouchdownSec?: number },
  ): boolean => {
    if (!birdFlying || flightVehicle !== 'airliner' || !airlinerState || !airlinerMod || !airlinerReplayRecorder) {
      return false;
    }
    const r = airlinerReplayRecorder.getRange();
    if (r.durationSec < 1.5) return false;
    if (!airlinerReplayActive) {
      airlinerReplayBackup = {
        state: {
          ...airlinerState,
          quat: airlinerState.quat ? ([...airlinerState.quat] as [number, number, number, number]) : undefined,
          touchdown: airlinerState.touchdown ? { ...airlinerState.touchdown } : null,
        },
        prevCameraMode: airlinerState.cameraMode,
      };
    }
    airlinerReplayActive = true;
    airlinerReplayPaused = false;
    airlinerReplaySpeed = 1;
    clearKeys();
    const leadSec = replayOpts?.startBeforeTouchdownSec ?? 10;
    airlinerReplayTime =
      r.latestTouchdownTime !== null
        ? Math.max(r.startTime, r.latestTouchdownTime - leadSec)
        : r.startTime;
    const desiredCam: AirlinerCameraMode =
      replayOpts?.cameraMode ?? (r.latestTouchdownTime !== null ? 'spotter' : 'flyby');
    airlinerState.cameraMode = desiredCam;
    airlinerReplayRecorder.sampleAt(airlinerReplayTime, airlinerState);
    if (airlinerChase) {
      airlinerChase.fixedCamMode = undefined;
      airlinerChase.orbitYawDeg = 0;
      airlinerChase.orbitPitchDeg = 0;
      airlinerChase.orbitDistScale = 1;
      airlinerChase.orbitReturning = false;
    }
    post.invalidateTaa();
    heroAudio.playCameraClick();
    emitFlightHud(true);
    mustPaint = true;
    return true;
  };

  const exitAirlinerReplayInternal = (restoreBackup = true) => {
    if (!airlinerReplayActive) return;
    const backup = airlinerReplayBackup;
    resetAirlinerReplayState(false);
    if (restoreBackup && backup && airlinerState) {
      const prevCam = backup.prevCameraMode;
      Object.assign(airlinerState, backup.state);
      airlinerState.cameraMode = prevCam;
      airlinerState.justTouchedDown = false;
      airlinerState.justNoseTouchedDown = false;
      if (airlinerChase) {
        airlinerChase.fixedCamMode = undefined;
        airlinerChase.orbitYawDeg = 0;
        airlinerChase.orbitPitchDeg = 0;
        airlinerChase.orbitDistScale = 1;
        airlinerChase.orbitReturning = false;
        airlinerChase.spotterFovOffset = 0;
        airlinerChase.fovOffset = 0;
        airlinerChase.fovVel = 0;
        airlinerChase.camYawDeg = airlinerState.yawDeg;
        airlinerChase.camYawVel = 0;
      }
      setNearPlane(airlinerNearForCamera(airlinerState.cameraMode));
      syncAirlinerGroundShadow(airlinerState);
    }
    post.invalidateTaa();
    emitFlightHud(true);
    mustPaint = true;
  };

  const retryAirlinerSecondsAgoInternal = (secondsBack = 30): boolean => {
    if (!birdFlying || flightVehicle !== 'airliner' || !airlinerState || !airlinerMod || !airlinerReplayRecorder) {
      return false;
    }
    const nextState = airlinerReplayRecorder.buildRetryState(secondsBack, {
      cameraMode: resolveLiveAirlinerCameraMode(),
      assistEnabled: airlinerAssist,
      cruiseWarp: airlinerCruiseWarp,
    });
    if (!nextState) return false;
    resetAirlinerReplayState(false);
    airlinerState = nextState;
    const fwd = {
      x: Math.sin(nextState.yawDeg * RAD),
      y: 0,
      z: -Math.cos(nextState.yawDeg * RAD),
    };
    airlinerChase = airlinerMod.createAirlinerChaseCamera(
      { x: nextState.x, y: nextState.y, z: nextState.z },
      fwd,
      { vx: nextState.vx, vy: nextState.vy, vz: nextState.vz },
      nextState,
      birdSurfaceAt,
      true,
    );
    airlinerLastGuidance = airlinerMod.findBestRunwayGuidance(
      nextState,
      groundAt ?? (() => 12),
      nextState.activeRunwayId,
      { groundLoaded: isGroundLoaded },
    );
    airlinerRig?.update(
      nextState,
      0,
      Boolean(opts.reducedMotion),
      renderOrigin.sx,
      renderOrigin.sy,
      airlinerChase?.rollDeg,
      resolveAirlinerCockpitCtx(nextState),
    );
    syncAirlinerGroundShadow(nextState);
    camera.position.set(airlinerChase.x, airlinerChase.y, airlinerChase.z);
    lastTarget.set(airlinerChase.lookX, airlinerChase.lookY, airlinerChase.lookZ);
    post.invalidateTaa();
    heroAudio.playModeChime('itami');
    emitFlightHud(true);
    mustPaint = true;
    return true;
  };

  const emitFlightHud = (force = false) => {
    if (!opts.onFlightHud) return;
    if (!birdFlying) {
      lastEagleHudKey = '';
      opts.onFlightHud(null);
      return;
    }
    const nowMs = performance.now();
    const hudIntervalMs = flightVehicle === 'airliner' && airlinerState?.cameraMode === 'cockpit' ? 20 : 85;
    if (!force && nowMs - lastFlightHudMs < hudIntervalMs) return;
    if (flightVehicle === 'airliner' && airlinerState && airlinerMod) {
      lastFlightHudMs = nowMs;
      lastEagleHudKey = '';
      const g = airlinerLastGuidance;
      const airlinerHeadingDeg = ((airlinerState.yawDeg % 360) + 360) % 360;
      const airlinerFlightLevel = airlinerState.y >= 1500 ? Math.round((airlinerState.y * 3.280839895) / 100) : null;
      const airlinerWarpActive = Boolean(
        airlinerCruiseWarp &&
        airlinerState.phase === 'flying' &&
        airlinerState.flapsDeploy < 0.05 &&
        airlinerState.gearDeploy < 0.05 &&
        airlinerState.spoilers < 0.05 &&
        airlinerState.wheelAgl > 1500,
      );
      const flightPlan = activeFlightPlanDestCode
        ? airlinerMod.evaluateFlightPlan(airlinerState, activeFlightPlanDestCode, activeFlightPlanDestRunwayId)
        : null;
      const flightPathDeg = airlinerState.speed > 1
        ? Math.asin(THREE.MathUtils.clamp(airlinerState.verticalSpeedMps / airlinerState.speed, -1, 1)) / RAD
        : airlinerState.pitchDeg;
      let camYawDeg = airlinerHeadingDeg;
      let camPitchDeg = airlinerState.pitchDeg - 2.6;
      let camRollDeg = airlinerChase?.rollDeg ?? 0;
      if (airlinerChase) {
        const ldx = (airlinerChase.lookX - airlinerChase.x) * renderOrigin.sx;
        const ldy = airlinerChase.lookY - airlinerChase.y;
        const ldz = (airlinerChase.lookZ - airlinerChase.z) * renderOrigin.sy;
        const lLen = Math.hypot(ldx, ldy, ldz);
        if (lLen > 1e-4) {
          const fx = ldx / lLen;
          const fy = ldy / lLen;
          const fz = ldz / lLen;
          camYawDeg = (((Math.atan2(fx, -fz) / RAD) % 360) + 360) % 360;
          camPitchDeg = Math.asin(THREE.MathUtils.clamp(fy, -1, 1)) / RAD;
          if (
            typeof airlinerChase.upX === 'number' &&
            typeof airlinerChase.upY === 'number' &&
            typeof airlinerChase.upZ === 'number' &&
            Number.isFinite(airlinerChase.upX) &&
            Math.hypot(fx, fz) > 1e-3
          ) {
            const ux = airlinerChase.upX;
            const uy = airlinerChase.upY;
            const uz = airlinerChase.upZ;
            // Camera right = forward × up; roll = atan2(-right.y, up.y)
            const ry = fz * ux - fx * uz;
            camRollDeg = ((((Math.atan2(-ry, uy) / RAD + 180) % 360) + 360) % 360) - 180;
          }
        }
      }
      opts.onFlightHud({
        flying: true,
        vehicle: 'airliner',
        eaglePhase: 'flying',
        eagleThermalLift: 0,
        airlinerPhase: airlinerState.phase,
        speedMps: airlinerState.speed,
        speedKt: airlinerMod.mpsToKnots(airlinerState.speed),
        altitudeAglM: airlinerState.wheelAgl,
        altitudeAslM: airlinerState.y,
        verticalSpeedMps: airlinerState.verticalSpeedMps,
        verticalSpeedFpm: airlinerMod.mpsToFpm(airlinerState.verticalSpeedMps),
        throttle: airlinerState.throttle,
        flaps: airlinerState.flaps,
        gearDown: airlinerState.gearDown,
        gearDeploy: airlinerState.gearDeploy,
        stallWarning: airlinerState.stallWarning,
        gearWarning: airlinerState.gearWarning,
        assistEnabled: airlinerState.assistEnabled,
        cameraMode: airlinerState.cameraMode,
        runwayRemainingM: airlinerState.runwayRemainingM,
        touchdown: airlinerState.touchdown,
        approach: g
          ? {
              runwayLabel: g.runway.label,
              distToThresholdM: g.distToThresholdM,
              glideSlopeDots: g.glideSlopeDots,
              localizerDots: g.localizerDots,
              papiWhiteLeftToRight: g.papiWhiteLeftToRight,
              inApproachCone: g.inApproachCone,
              overRunway: g.overRunway,
            }
          : null,
        loadingItami: airlinerLoadingItami,
        cruiseWarp: airlinerCruiseWarp,
        approachRunwayId: airlinerApproachRunwayId,
        headingDeg: airlinerHeadingDeg,
        pitchDeg: airlinerState.pitchDeg,
        bankDeg: airlinerState.bankDeg,
        flightPathDeg,
        camYawDeg,
        camPitchDeg,
        camRollDeg,
        camFovDeg: camera.fov,
        gLoad: airlinerState.gLoad ?? 1,
        machNumber: airlinerState.machNumber,
        spoilers: airlinerState.spoilers,
        reverser: airlinerState.reverser,
        touchdownZoneM: airlinerState.touchdown?.alongM,
        flightLevel: airlinerFlightLevel,
        warpArmed: airlinerCruiseWarp,
        warpActive: airlinerWarpActive,
        lastTouchdownRunwayId,
        flightPlan,
        replay: buildAirlinerReplayHud(),
        posX: airlinerState.x,
        posZ: airlinerState.z,
      });
      return;
    }
    if (flightVehicle === 'cat' && catState) {
      const catHeadingDeg = (((catState.yawDeg % 360) + 360) % 360);
      const catSpeed = Math.hypot(catState.vx, catState.vz);
      const hudKey = `cat:${catState.grounded ? 1 : 0}:${catState.cameraMode}:${Math.round(catHeadingDeg / 3)}:${Math.round(catState.x / 20)}:${Math.round(catState.z / 20)}`;
      if (!force && hudKey === lastEagleHudKey) return;
      lastFlightHudMs = nowMs;
      lastEagleHudKey = hudKey;
      opts.onFlightHud({
        flying: true,
        vehicle: 'cat',
        eaglePhase: catState.grounded ? 'landed' : 'flying',
        eagleThermalLift: 0,
        airlinerPhase: 'flying',
        speedMps: catSpeed,
        speedKt: catSpeed * 1.943844,
        altitudeAglM: catState.jumpOffset,
        altitudeAslM: catState.y,
        verticalSpeedMps: catState.jumpVel,
        verticalSpeedFpm: catState.jumpVel * 196.85,
        throttle: 0,
        flaps: 0,
        gearDown: false,
        stallWarning: false,
        gearWarning: false,
        assistEnabled: airlinerAssist,
        cameraMode: catState.cameraMode,
        runwayRemainingM: 0,
        touchdown: null,
        approach: null,
        loadingItami: airlinerLoadingItami,
        cruiseWarp: false,
        approachRunwayId: airlinerApproachRunwayId,
        headingDeg: catHeadingDeg,
        pitchDeg: catState.pitchDeg,
        bankDeg: 0,
        gLoad: 1,
        flightLevel: null,
        warpArmed: false,
        warpActive: false,
        lastTouchdownRunwayId,
        flightPlan: null,
        posX: catState.x,
        posZ: catState.z,
      });
      return;
    }
    if (flightVehicle === 'car' && driveState) {
      const carHeadingDeg = (((driveState.yawDeg % 360) + 360) % 360);
      const carSpeed = Math.abs(driveState.speed);
      const carKmh = Math.round(carSpeed * 3.6);
      const hudKey = `car:${driveState.vehicleStyle}:${driveState.cameraMode}:${driveState.autopilotOn ? 1 : 0}:${driveState.atRedLight ? 1 : 0}:${driveState.cruiseOn ? 1 : 0}:${driveState.headlightsLit ? 1 : 0}:${carKmh}:${Math.round(carHeadingDeg / 3)}:${Math.round(driveState.x / 20)}:${Math.round(driveState.z / 20)}`;
      if (!force && hudKey === lastEagleHudKey) return;
      lastFlightHudMs = nowMs;
      lastEagleHudKey = hudKey;
      opts.onFlightHud({
        flying: true,
        vehicle: 'car',
        eaglePhase: driveState.cruiseOn || driveState.autopilotOn ? 'flying' : 'landed',
        eagleThermalLift: 0,
        airlinerPhase: 'flying',
        speedMps: carSpeed,
        speedKt: carSpeed * 1.943844,
        altitudeAglM: driveState.vehicleStyle === 'bike' ? 1.48 : 1.3,
        altitudeAslM: driveState.y,
        verticalSpeedMps: 0,
        verticalSpeedFpm: 0,
        throttle: 0,
        flaps: 0,
        gearDown: false,
        stallWarning: false,
        gearWarning: false,
        assistEnabled: airlinerAssist,
        cameraMode: driveState.cameraMode,
        driveCruise: driveState.cruiseOn,
        driveAutopilot: driveState.autopilotOn,
        driveAtRedLight: driveState.atRedLight,
        driveStyle: driveState.vehicleStyle,
        driveHeadlights: driveState.headlightsLit,
        driveKmh: carKmh,
        runwayRemainingM: 0,
        touchdown: null,
        approach: null,
        loadingItami: airlinerLoadingItami,
        cruiseWarp: false,
        approachRunwayId: airlinerApproachRunwayId,
        headingDeg: carHeadingDeg,
        pitchDeg: driveState.pitchDeg,
        bankDeg: driveState.rollDeg,
        gLoad: 1,
        flightLevel: null,
        warpArmed: false,
        warpActive: false,
        lastTouchdownRunwayId,
        flightPlan: null,
        posX: driveState.x,
        posZ: driveState.z,
      });
      return;
    }
    const st = birdState;
    const eaglePhase = st?.phase ?? 'flying';
    const eagleCameraMode: BirdCameraMode = st?.cameraMode ?? 'chase';
    const lift = st?.thermalLift ?? 0;
    const eagleHeadingDeg = st ? (((st.yawDeg % 360) + 360) % 360) : 0;
    const hudKey = `${eaglePhase}:${eagleCameraMode}:${airlinerLoadingItami ? 1 : 0}:${Math.round(eagleHeadingDeg / 3)}:${Math.round((st?.x ?? 0) / 250)}:${Math.round((st?.z ?? 0) / 250)}`;
    if (!force && hudKey === lastEagleHudKey) return;
    lastFlightHudMs = nowMs;
    lastEagleHudKey = hudKey;
    const floorHere = st ? (groundAt ? groundAt(st.x, st.z) : 40) : 40;
    opts.onFlightHud({
      flying: true,
      vehicle: 'eagle',
      eaglePhase,
      eagleThermalLift: lift,
      airlinerPhase: 'flying',
      speedMps: st?.speed ?? 0,
      speedKt: (st?.speed ?? 0) * 1.943844,
      altitudeAglM: st ? Math.max(0, st.y - floorHere) : 0,
      altitudeAslM: st?.y ?? 0,
      verticalSpeedMps: st?.vy ?? 0,
      verticalSpeedFpm: (st?.vy ?? 0) * 196.85,
      throttle: 0,
      flaps: 0,
      gearDown: false,
      stallWarning: false,
      gearWarning: false,
      assistEnabled: airlinerAssist,
      cameraMode: eagleCameraMode,
      runwayRemainingM: 0,
      touchdown: null,
      approach: null,
      loadingItami: airlinerLoadingItami,
      cruiseWarp: false,
      approachRunwayId: airlinerApproachRunwayId,
      headingDeg: eagleHeadingDeg,
      pitchDeg: st?.pitchDeg,
      bankDeg: st?.bankDeg,
      gLoad: st?.gLoad ?? 1,
      flightLevel: null,
      warpArmed: false,
      warpActive: false,
      lastTouchdownRunwayId,
      flightPlan: null,
      posX: st?.x,
      posZ: st?.z,
    });
  };
  const currentBirdFov = () => {
    if (opts.reducedMotion) return 0;
    if (activeStratArc) return stratFovBoostDeg;
    if (!birdFlying) return birdFovResidual;
    if (flightVehicle === 'airliner' && airlinerChase) return airlinerChase.fovOffset;
    if (flightVehicle === 'cat' && catChase) return catChase.fovOffset;
    if (flightVehicle === 'car' && driveChase) return driveChase.fovOffset;
    if (birdChase) return birdChase.fovOffset;
    return 0;
  };
  let cameraFocalMm: number | null = null;
  let pendingCaptures: Array<(blob: Blob | null) => void> = [];
  const flushPendingCaptures = (blob: Blob | null) => {
    if (!pendingCaptures.length) return;
    const list = pendingCaptures;
    pendingCaptures = [];
    for (let i = 0; i < list.length; i++) list[i](blob);
  };
  const desiredCameraFov = () =>
    cameraFocalMm !== null
      ? focalLengthToVerticalFovDeg(cameraFocalMm)
      : THREE.MathUtils.clamp(zoom.fov(Math.max(15, baseFov + currentBirdFov())), 12, 105);
  const updateZoom = () => { camera.fov = desiredCameraFov(); camera.updateProjectionMatrix(); updatePointScale(); };
  const lookDrag = rotation.state;
  // Lift applied to an orbiting eye this frame, eased so terrain and tree crowns crossing the
  // sightline raise the camera smoothly instead of in steps as it turns.
  let orbitPoseLift = 0, orbitLift: number | null = null;
  let nwEyeReseating = false;
  // Lazy-load 148 KB procedural audio synth + spatial audio context ONLY once a user gesture unlocks AudioContext.
  let heroAudioReal: HeroAudioController | null = null;
  let heroAudioLoading: Promise<void> | null = null;
  let heroAudioMode: SoundMode = opts.soundMode ?? 'on';
  let heroAudioHidden = false;
  let heroAudioDisposed = false;
  let heroAudioPendingChime: Parameters<HeroAudioController['playModeChime']>[0] | null = null;
  const loadHeroAudio = () => {
    if (heroAudioReal || heroAudioLoading || heroAudioDisposed) return;
    heroAudioLoading = Promise.all([import('./hero-audio'), import('./hero-audio-context')])
      .then(([audioMod, ctxMod]) => {
        if (heroAudioDisposed) return;
        audioEnvCtx = ctxMod.createAudioEnvContext();
        updateAudioEnvContextFn = ctxMod.updateAudioEnvContext;
        const inst = audioMod.createHeroAudio(heroAudioMode);
        inst.setHidden(heroAudioHidden);
        heroAudioReal = inst;
        if (heroAudioMode !== 'off') inst.unlock();
        if (heroAudioPendingChime) {
          const pending = heroAudioPendingChime;
          heroAudioPendingChime = null;
          inst.playModeChime(pending);
        }
      })
      .catch((error) => {
        heroAudioLoading = null;
        console.warn('Hero audio unavailable', error);
      });
  };
  const heroAudio = {
    get mode(): SoundMode {
      return heroAudioReal ? heroAudioReal.mode : heroAudioMode;
    },
    get isLoaded(): boolean {
      return heroAudioReal !== null;
    },
    unlock() {
      if (heroAudioDisposed) return;
      if (heroAudioReal) {
        heroAudioReal.unlock();
        return;
      }
      if (heroAudioMode !== 'off') loadHeroAudio();
    },
    setMode(next: SoundMode) {
      heroAudioMode = next;
      if (heroAudioReal) {
        heroAudioReal.setMode(next);
      } else if (next !== 'off') {
        loadHeroAudio();
      }
    },
    setHidden(hidden: boolean) {
      heroAudioHidden = hidden;
      heroAudioReal?.setHidden(hidden);
    },
    update(frame: Parameters<HeroAudioController['update']>[0]) {
      heroAudioReal?.update(frame);
    },
    playFlapChange(flaps: FlapsSetting) {
      heroAudioReal?.playFlapChange(flaps);
    },
    playGearToggle(gearDown: boolean) {
      heroAudioReal?.playGearToggle(gearDown);
    },
    playCameraClick() {
      heroAudioReal?.playCameraClick();
    },
    playModeChime(kind: Parameters<HeroAudioController['playModeChime']>[0]) {
      if (heroAudioReal) heroAudioReal.playModeChime(kind);
      else if (heroAudioMode !== 'off') {
        heroAudioPendingChime = kind;
        loadHeroAudio();
      }
    },
    playTouchdown(
      grade: Parameters<HeroAudioController['playTouchdown']>[0],
      sinkMps: number,
      gearWasDown: boolean,
    ) {
      heroAudioReal?.playTouchdown(grade, sinkMps, gearWasDown);
    },
    playNoseTouchdown(speedMps?: number) {
      heroAudioReal?.playNoseTouchdown(speedMps);
    },
    playGpwsCallout(altM: number) {
      heroAudioReal?.playGpwsCallout(altM);
    },
    playEagleEvent(kind: Parameters<HeroAudioController['playEagleEvent']>[0]) {
      heroAudioReal?.playEagleEvent(kind);
    },
    dispose() {
      heroAudioDisposed = true;
      heroAudioPendingChime = null;
      heroAudioReal?.dispose();
      heroAudioReal = null;
    },
  };
  const heroControls = el.closest<HTMLElement>('.hero') ?? el;
  const heldPointers = new Set<number>();
  heroControls.addEventListener('pointerdown', event => {
    heroAudio.unlock();
    heldPointers.add(event.pointerId);
    idleCamera.pause();
    const target = event.target as Element;
    if (el.contains(target)) {
      shareCancelled = true;
      pendingShareLook = null;
      pendingShareFlightId = 0;
      if (!target.closest('button, a, input, select, textarea, .sync-pip, .train-spot-card, .minimal-dock, .spacemouse-panel')) {
        freeEase = null;
        clearTrainFollow();
        clearExploreMotion();
        autoOrbitActive = false;
      }
    }
    // Only warm 5-prefecture Kansai ground when actually approaching Kyoto's rim or navigating outside Kyoto
    // — never flood 8+ MB of regional data on a casual tap/drag inside central Kyoto!
  }, true);
  isUserDragging = () => heldPointers.size > 0;
  const releasePointer = (event: PointerEvent) => {
    if (heldPointers.delete(event.pointerId)) idleCamera.pause();
  };
  window.addEventListener('pointerup', releasePointer, true);
  window.addEventListener('pointercancel', releasePointer, true);
  heroControls.addEventListener('keydown', () => { heroAudio.unlock(); idleCamera.pause(); }, true);
  let exploring=false,freeBearing=0,freePitch=0,freeRoll=0,lastInput=performance.now(),nextAreaCheck=0,lastRecenterAt=0,recenterPending=false;
  const freePosition=new THREE.Vector3(),freeCenter=new THREE.Vector3();
  let spaceMouseSettings: SpaceMouseSettings = { ...DEFAULT_SPACEMOUSE_SETTINGS };
  let navlibState: NavlibState = 'disconnected';
  let navlibError: string | null = null;
  let navlibMoving = false;
  let navlibFrames = 0;
  let navlibLastFrameTime = 0;
  let navlibLastAffine: number[] | null = null;
  let navlibLastAffineAt = 0;
  let navlibCap: SpaceMouseCap = zeroCap();
  let navlibPivot: [number, number, number] | null = null;
  const navlibHit: {
    origin: [number, number, number];
    direction: [number, number, number];
    aperture: number;
    selectionOnly: boolean;
  } = {
    origin: [0, 0, 0],
    direction: [0, 0, -1],
    aperture: 1,
    selectionOnly: false,
  };

  const combineSpaceMouseStatus = (base: SpaceMouseStatus): SpaceMouseStatus => {
    if (navlibState === 'connected') {
      return {
        ...base,
        supported: true,
        driverSupported: true,
        connected: true,
        transport: '3dxware',
        deviceName: '3DxWare (3DxNLServer)',
        active: navlibMoving || capMagnitude(navlibCap) > 0,
        cap: { ...navlibCap },
        rawCap: { ...navlibCap },
        error: null,
        reportCount: navlibFrames,
        vidPid: '127.51.68.120',
        lastReportInfo: navlibFrames > 0 ? `${navlibFrames} frames` : '',
      };
    }
    if (navlibError && !base.connected && !base.error) {
      return {
        ...base,
        supported: base.supported || base.driverSupported,
        error: navlibError,
      };
    }
    return {
      ...base,
      supported: base.supported || base.driverSupported,
    };
  };

  const spaceMouse = createSpaceMouseInput({
    onButton: (buttonIndex) => {
      if (navlibState === 'connected') return;
      if (buttonIndex === 0) {
        spaceMouseSettings = {
          ...spaceMouseSettings,
          mode: spaceMouseSettings.mode === 'earth' ? 'drone' : 'earth',
        };
        mustPaint = true;
        opts.onSpaceMouse?.(combineSpaceMouseStatus(spaceMouse.getStatus()), { ...spaceMouseSettings });
      } else if (buttonIndex === 1) {
        returnToCurrentVantage(false);
      }
    },
    onStatus: (status) => {
      mustPaint = true;
      opts.onSpaceMouse?.(combineSpaceMouseStatus(status), { ...spaceMouseSettings });
    },
  });

  const getCombinedSpaceMouseStatus = (): SpaceMouseStatus => combineSpaceMouseStatus(spaceMouse.getStatus());

  const gamepadInput = createGamepadInput({
    onStatus: (status) => {
      const cfg = gamepadInput.getSettings();
      gamepadInvertY = cfg.invertY;
      mustPaint = true;
      opts.onGamepad?.(status, cfg);
    },
  });
  let gamepadInvertY = gamepadInput.getSettings().invertY;

  const currentSpaceMouseAngles = () => {
    if (exploring) {
      return {
        yaw: freeBearing + lookDrag.yaw,
        pitch: THREE.MathUtils.clamp(freePitch + lookDrag.pitch, -88, 85),
      };
    }
    const d = lastTarget.clone().sub(camera.position);
    if (d.lengthSq() < 1e-6) return { yaw: 0, pitch: -15 };
    d.normalize();
    return {
      yaw: Math.atan2(d.x, -d.z) / RAD,
      pitch: THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(d.y, -1, 1)) / RAD, -88, 85),
    };
  };

  const resetNavlibMotion = () => {
    navlibMoving = false;
    navlibCap = zeroCap();
    navlibLastAffine = null;
    navlibPivot = null;
  };

  const navlib = createNavlibClient({
    appName: 'KUAS Kyoto 3D Map',
    commands: [
      { id: 'reset_view', label: 'Reset view', description: 'Return to panorama view' },
      { id: 'toggle_horizon', label: 'Toggle horizon lock', description: 'Lock or unlock camera roll' },
    ],
    model: {
      read(property) {
        const g = groundAt ?? (() => 40);
        const angles = currentSpaceMouseAngles();
        switch (property) {
          case 'coordinateSystem':
            return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
          case 'views.front':
            return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
          case 'view.affine':
            camera.updateMatrixWorld();
            return Array.from(camera.matrixWorld.elements);
          case 'view.perspective':
            return true;
          case 'view.rotatable':
            return true;
          case 'view.fov':
            return camera.fov * RAD;
          case 'view.frustum': {
            const top = camera.near * Math.tan((camera.fov * RAD) / 2);
            const right = top * camera.aspect;
            return [-right, right, -top, top, camera.near, camera.far];
          }
          case 'view.target': {
            const p = findGroundPivot(camera.position, angles.yaw, angles.pitch, g);
            return [p.x, p.y, p.z];
          }
          case 'pivot.position': {
            if (navlibPivot) return navlibPivot.slice();
            const p = findGroundPivot(camera.position, angles.yaw, angles.pitch, g);
            return [p.x, p.y, p.z];
          }
          case 'view.constructionPlane': {
            const p = navlibPivot ?? (() => {
              const gp = findGroundPivot(camera.position, angles.yaw, angles.pitch, g);
              return [gp.x, gp.y, gp.z] as [number, number, number];
            })();
            return [0, 1, 0, -p[1]];
          }
          case 'model.floorPlane':
            return [0, 1, 0, 0];
          case 'model.unitsToMeters':
            return 1;
          case 'model.extents': {
            const gp = findGroundPivot(camera.position, angles.yaw, angles.pitch, g);
            const agl = Math.max(WORLD_BOUNDS.minAgl, camera.position.y - g(camera.position.x, camera.position.z));
            const r = THREE.MathUtils.clamp(Math.max(agl * 4, gp.dist * 1.5), 400, 14000);
            return [gp.x - r, Math.max(0, gp.y - 100), gp.z - r, gp.x + r, gp.y + Math.max(400, r * 0.5), gp.z + r];
          }
          case 'selection.empty':
            return true;
          case 'pointer.position':
            return null;
          case 'hit.lookat': {
            if (navlibHit.selectionOnly) return null;
            return raycastTerrain(navlibHit.origin, navlibHit.direction, g, 20000);
          }
          case 'frame.timingSource':
            return 1;
          case 'frame.time':
            return navlibLastFrameTime || performance.now();
          default:
            return undefined;
        }
      },
      write(property, value) {
        switch (property) {
          case 'motion': {
            const introOpen =
              typeof document !== 'undefined' && document.documentElement.classList.contains('hero-intro-open');
            const moving = Boolean(value);
            if (moving && (rideCtrl?.active || birdFlying || cinemaActive || introOpen)) {
              navlibMoving = false;
              return true;
            }
            navlibMoving = moving;
            if (moving) {
              if (!exploring) {
                setExploringInternal(true, false, false);
              }
              clearExploreMotion();
              freeEase = null;
              autoOrbitActive = false;
              if (!lookDrag.dragging && (lookDrag.yaw !== 0 || lookDrag.pitch !== 0)) {
                freeBearing += lookDrag.yaw;
                freePitch = THREE.MathUtils.clamp(freePitch + lookDrag.pitch, -88, 85);
                rotation.reset();
              }
              const yawDeg = freeBearing + lookDrag.yaw;
              const pitchDeg = THREE.MathUtils.clamp(freePitch + lookDrag.pitch, -88, 85);
              const fwd = viewForward(yawDeg, pitchDeg);
              const up = cameraUpVector(yawDeg, pitchDeg, freeRoll);
              camera.position.copy(freePosition);
              camera.up.set(up.x, up.y, up.z);
              lastTarget.set(freePosition.x + fwd.x * 1000, freePosition.y + fwd.y * 1000, freePosition.z + fwd.z * 1000);
              camera.lookAt(lastTarget);
              camera.updateMatrixWorld();
              navlibLastAffine = Array.from(camera.matrixWorld.elements);
              navlibLastAffineAt = performance.now();
              navlib.sendFrame(navlibLastAffineAt);
              mustPaint = true;
            } else {
              resetNavlibMotion();
            }
            opts.onSpaceMouse?.(getCombinedSpaceMouseStatus(), { ...spaceMouseSettings });
            return true;
          }
          case 'view.affine': {
            const introOpen =
              typeof document !== 'undefined' && document.documentElement.classList.contains('hero-intro-open');
            if (rideCtrl?.active || birdFlying || cinemaActive || introOpen) return true;
            if (!Array.isArray(value) || value.length !== 16) return false;
            if (!exploring) setExploringInternal(true, false, false);
            clearExploreMotion();
            freeEase = null;
            autoOrbitActive = false;
            const g = groundAt ?? (() => 40);
            const nextPose = decomposeCameraAffine(value as number[], g, {
              horizonLock: spaceMouseSettings.horizonLock,
              fallbackYaw: freeBearing + lookDrag.yaw,
              bounds: travelBounds,
            });
            if (!nextPose) return false;

            const now = performance.now();
            const dt = navlibLastAffineAt > 0 ? Math.min(0.1, Math.max(0.004, (now - navlibLastAffineAt) / 1000)) : 1 / 60;
            const refDist = Math.max(WORLD_BOUNDS.minAgl, freePosition.y - g(freePosition.x, freePosition.z));
            const instCap = affineDeltaToCap(navlibLastAffine, value as number[], dt, refDist);
            for (const k of Object.keys(navlibCap) as (keyof SpaceMouseCap)[]) {
              navlibCap[k] = navlibCap[k] * 0.65 + instCap[k] * 0.35;
            }
            navlibLastAffine = (value as number[]).slice();
            navlibLastAffineAt = now;
            const firstFrame = navlibFrames === 0;
            navlibFrames++;

            freePosition.set(nextPose.x, nextPose.y, nextPose.z);
            freeBearing = nextPose.yaw - lookDrag.yaw;
            freePitch = nextPose.pitch - lookDrag.pitch;
            freeRoll = nextPose.roll;

            const fwd = viewForward(nextPose.yaw, nextPose.pitch);
            const up = cameraUpVector(nextPose.yaw, nextPose.pitch, nextPose.roll);
            camera.position.copy(freePosition);
            camera.up.set(up.x, up.y, up.z);
            lastTarget.set(freePosition.x + fwd.x * 1000, freePosition.y + fwd.y * 1000, freePosition.z + fwd.z * 1000);
            camera.lookAt(lastTarget);
            camera.updateMatrixWorld();
            mustPaint = true;
            if (firstFrame) {
              opts.onSpaceMouse?.(getCombinedSpaceMouseStatus(), { ...spaceMouseSettings });
            }
            return true;
          }
          case 'transaction':
            if (value === 0) mustPaint = true;
            return true;
          case 'pivot.position':
            if (Array.isArray(value) && value.length >= 3 && value.slice(0, 3).every((n) => typeof n === 'number' && Number.isFinite(n))) {
              navlibPivot = [value[0], value[1], value[2]];
            }
            return true;
          case 'hit.lookfrom':
            if (Array.isArray(value) && value.length >= 3 && value.slice(0, 3).every((n) => typeof n === 'number' && Number.isFinite(n))) {
              navlibHit.origin = [value[0], value[1], value[2]];
            }
            return true;
          case 'hit.direction':
            if (Array.isArray(value) && value.length >= 3 && value.slice(0, 3).every((n) => typeof n === 'number' && Number.isFinite(n))) {
              navlibHit.direction = [value[0], value[1], value[2]];
            }
            return true;
          case 'hit.aperture':
            if (typeof value === 'number' && Number.isFinite(value)) navlibHit.aperture = value;
            return true;
          case 'hit.selectionOnly':
            navlibHit.selectionOnly = Boolean(value);
            return true;
          case 'commands.activeCommand':
            if (value === 'reset_view') {
              returnToCurrentVantage(false);
            } else if (value === 'toggle_horizon') {
              spaceMouseSettings = { ...spaceMouseSettings, horizonLock: !spaceMouseSettings.horizonLock };
              if (spaceMouseSettings.horizonLock) {
                freeRoll = 0;
                camera.up.set(0, 1, 0);
              }
              mustPaint = true;
              opts.onSpaceMouse?.(getCombinedSpaceMouseStatus(), { ...spaceMouseSettings });
            }
            return true;
          case 'pivot.visible':
          case 'view.target':
          case 'view.fov':
          case 'view.extents':
          case 'events.keyPress':
          case 'events.keyRelease':
          case 'settings.changed':
          case 'selection.affine':
            return true;
          default:
            return false;
        }
      },
    },
    onState: (state, error) => {
      navlibState = state;
      navlibError = state === 'error' ? error : null;
      if (state !== 'connected') {
        navlibFrames = 0;
        resetNavlibMotion();
      }
      mustPaint = true;
      opts.onSpaceMouse?.(getCombinedSpaceMouseStatus(), { ...spaceMouseSettings });
    },
  });

  const syncNavlibFocus = () => {
    if (!navlib.isConnected()) return;
    const focused =
      typeof document !== 'undefined'
        ? (typeof document.hasFocus === 'function' ? document.hasFocus() : true) && !document.hidden
        : true;
    navlib.setFocus(focused);
  };
  const onNetworkOnline = () => {
    nationwide?.ground.onNetworkOnline();
    nationwide?.city.onNetworkOnline();
    mustPaint = true;
  };
  let lastFrameDrawCalls = 0;
  let lastFrameTriangles = 0;
  const getMemorySnapshot = (): SubsystemMemorySnapshot => {
    const nwG = nationwide?.ground.getStats();
    const nwC = nationwide?.city.getStats();
    // Pre-register offscreen render-target textures already accounted for in `rtBytes`
    // so shader uniforms (uShadowMap, uCloudShadowColumns, uSceneDepth, uPlanarTex, etc.)
    // are never double-counted in `texBytes`, while non-RT textures and road fields stay counted.
    const seenTextures = new Set<THREE.Texture>();
    for (const tex of post.getRenderTargetTextures()) seenTextures.add(tex);
    for (const tex of shadow.getRenderTargetTextures()) seenTextures.add(tex);
    for (const tex of clouds.getRenderTargetTextures()) seenTextures.add(tex);
    for (const tex of waterReflection.getRenderTargetTextures()) seenTextures.add(tex);
    for (const tex of sunRays.getRenderTargetTextures()) seenTextures.add(tex);
    const gpuSummary = estimateObjectGpuBytes(scene, undefined, seenTextures);
    const geomBytes = gpuSummary.geometryBytes;
    const texBytes = gpuSummary.textureBytes;
    const rtBytes =
      post.getRenderTargetBytes() +
      shadow.getRenderTargetBytes() +
      waterReflection.getRenderTargetBytes() +
      sunRays.getRenderTargetBytes() +
      starburst.getRenderTargetBytes() +
      volAtmo.getRenderTargetBytes() +
      cloudHistory.getRenderTargetBytes() +
      cloudBlur.getRenderTargetBytes() +
      clouds.getRenderTargetBytes();
    const drawCalls = lastFrameDrawCalls > 0 ? lastFrameDrawCalls : renderer.info.render.calls;
    const triangles = lastFrameTriangles > 0 ? lastFrameTriangles : renderer.info.render.triangles;
    return {
      terrainTiles: nwG?.residentTiles ?? 0,
      cityTiles: nwC?.residentCityTiles ?? 0,
      buildingMeshes: gpuSummary.meshCount,
      treeChunks: null,
      workerCacheEntries: null,
      pendingRequests: (nwG?.pendingRequests ?? 0) + (nwC?.pendingRequests ?? 0),
      estimatedGpuGeometryMB: bytesToMB(geomBytes),
      estimatedGpuTextureMB: bytesToMB(texBytes),
      estimatedGpuRenderTargetMB: bytesToMB(rtBytes),
      estimatedGpuTotalMB: bytesToMB(geomBytes + texBytes + rtBytes),
      jsHeapUsedMB: readJsHeapUsedMB(),
      processMemoryMB: null,
      drawCallsTotal: drawCalls,
      trianglesTotal: triangles,
      rendererInfo: {
        geometries: renderer.info.memory.geometries,
        textures: renderer.info.memory.textures,
      },
    };
  };
  const registerTelemetryHook = () => {
    if (typeof window === 'undefined') return;
    const win = window as unknown as { __HERO_TELEMETRY__?: HeroTelemetryHook };
    const existing = win.__HERO_TELEMETRY__;
    win.__HERO_TELEMETRY__ = {
      ...(existing ?? {}),
      getMemorySnapshot,
      getState: () => {
        const activeFlightChase =
          !birdFlying
            ? null
            : flightVehicle === 'airliner'
              ? airlinerChase
              : flightVehicle === 'cat'
                ? catChase
                : flightVehicle === 'car'
                  ? driveChase
                  : birdChase;
        const activeFlightCamMode =
          !birdFlying
            ? null
            : flightVehicle === 'airliner'
              ? (airlinerState?.cameraMode ?? null)
              : flightVehicle === 'cat'
                ? (catState?.cameraMode ?? null)
                : flightVehicle === 'car'
                  ? (driveState?.cameraMode ?? null)
                  : (birdState?.cameraMode ?? 'chase');
        return {
          actualMode: birdFlying ? (flightVehicle === 'airliner' ? 'airliner' : flightVehicle === 'cat' ? 'cat' : flightVehicle === 'car' ? 'car' : 'bird') : (exploring ? 'free' : mode),
          view: mode === 'campus' ? 'campus' : view,
          flightVehicle: birdFlying ? flightVehicle : null,
          flightCameraMode: activeFlightCamMode,
          cameraOrbitYaw: activeFlightChase ? (activeFlightChase.orbitYawDeg ?? 0) : null,
          cameraOrbitPitch: activeFlightChase ? (activeFlightChase.orbitPitchDeg ?? 0) : null,
          cameraDistScale: activeFlightChase ? (activeFlightChase.orbitDistScale ?? 1) : null,
          cameraZoomScale: zoom.scale,
          cameraFov: camera.fov,
          selectedQuality: adaptiveQuality.preset,
          effectiveQualityTier: adaptiveQuality.tier,
          areaLoading: waitingForGround || airlinerLoadingItami,
          drawCallsTotal: lastFrameDrawCalls > 0 ? lastFrameDrawCalls : renderer.info.render.calls,
          trianglesTotal: lastFrameTriangles > 0 ? lastFrameTriangles : renderer.info.render.triangles,
        };
      },
    };
  };
  registerTelemetryHook();
  const onPageHide = () => {
    pageHidden = true;
    clearFlightPointerState(false);
    flushPendingCaptures(null);
    pendingBirdStartGen++;
    cancelPostOpenUpgrades();
    abortActiveNav();
    if (precipitation) {
      precipitation.dispose();
      precipitation = null;
      precipitationReady = false;
    }
    seasonalDrift.dispose();
    if (typeof window !== 'undefined') {
      const win = window as unknown as { __HERO_TELEMETRY__?: HeroTelemetryHook };
      if (win.__HERO_TELEMETRY__) {
        delete win.__HERO_TELEMETRY__.getMemorySnapshot;
        delete win.__HERO_TELEMETRY__.getState;
      }
    }
    window.removeEventListener('online', onNetworkOnline);
    disposeVoxelExtras?.();
    disposeActiveRegionStreetKit?.();
    disposeVoxelTerrain?.();
    disposeVoxelForest?.();
    if (nationwide) {
      nationwide.ground.dispose();
      nationwide.city.dispose();
      nationwide.landmarks.dispose();
      nationwide.airports.dispose();
      nationwide.living.dispose();
      nationwide.fujiClouds.dispose();
      nationwide = null;
    }
    nationwideLoad = null;
    buildingCollider?.clear();
    renderer.domElement.removeEventListener('webglcontextrestored', clouds.restored);
    renderer.domElement.removeEventListener('webglcontextrestored', cloudBlur.restored);
    renderer.domElement.removeEventListener('webglcontextrestored', cloudHistory.restored);
    renderer.domElement.removeEventListener('webglcontextrestored', sunRays.restored);
    renderer.domElement.removeEventListener('webglcontextrestored', starburst.restored);
    renderer.domElement.removeEventListener('webglcontextrestored', volAtmo.restored);
    renderer.domElement.removeEventListener('webglcontextrestored', post.restored);
    renderer.domElement.removeEventListener('webglcontextrestored', frameQueue.restored);
    renderer.domElement.removeEventListener('webglcontextrestored', gpuTimer.restored);
    waterReflection.dispose();
    shadow.dispose();
    cloudHistory.dispose();
    cloudBlur.dispose();
    clouds.dispose();
    starburst.dispose();
    sunRays.dispose();
    volAtmo.dispose();
    post.dispose();
    photoFovCone.dispose();
    birdRig?.dispose();
    birdRig = null;
    airlinerRig?.dispose();
    airlinerRig = null;
    airlinerGroundShadow?.dispose();
    airlinerGroundShadow = null;
    airlinerRigReady = false;
    catRig?.dispose();
    catRig = null;
    catRigReady = false;
    driveRig?.dispose();
    driveRig = null;
    driveRigReady = false;
    driveMod?.disposeDriveBellAudio();
    cancelDriveAutopilot();
    roadAutopilotNet = null;
    roadAutopilotPromise = null;
    if (stratEarth) {
      scene.remove(stratEarth.mesh);
      stratEarth.dispose();
      stratEarth = null;
    }
    stratEarthPromise = null;
    sharedShaderWarmup.dispose();
    heroAudio.dispose();
    env.uSignTexOn.value = 0;
    env.uSignTex.value = EMPTY_SIGN_TEX;
    facadeSignTex.dispose();
    env.uCityHeightOn.value = 0;
    env.uCityHeight.value = EMPTY_CITY_HEIGHT;
    if (activeRegionCityHeight) {
      activeRegionCityHeight.dispose();
      activeRegionCityHeight = null;
    }
    if (coreCityHeightTex) {
      coreCityHeightTex.dispose();
      coreCityHeightTex = null;
    }
    flushPendingCaptures(null);
    navlib.destroy();
    spaceMouse.destroy();
    gamepadInput.destroy();
    finishStratArc(false);
  };
  window.addEventListener('online', onNetworkOnline);
  window.addEventListener('focus', syncNavlibFocus);
  window.addEventListener('blur', syncNavlibFocus);
  document.addEventListener('visibilitychange', syncNavlibFocus);
  window.addEventListener('pagehide', onPageHide);
  const keys=new Set<string>();
  const touchMove={forward:0,side:0,up:0,fast:false};
  const clearKeys=()=>{ heldPointers.clear(); idleCamera.pause(); keys.clear(); touchMove.forward=touchMove.side=touchMove.up=0; touchMove.fast=false; birdTouchBoost=false; birdTouchBrake=false; birdTakeoffQueued=false; birdRollQueued=0; clearFlightPointerState(false); clearExploreMotion(); freeEase=null; };
  window.addEventListener('blur',clearKeys);
  document.addEventListener('visibilitychange',()=>{heroAudio.setHidden(document.hidden);if(document.hidden)clearKeys();});
  el.addEventListener('keydown',e=>{
    if(!exploring||e.ctrlKey||e.metaKey||e.altKey||(e.target as Element).closest('button,a,input,select,textarea'))return;
    if(['KeyW','KeyA','KeyS','KeyD','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','KeyQ','KeyE','ShiftLeft','ShiftRight'].includes(e.code)){
      e.preventDefault();keys.add(e.code);
    }
  });
  const BIRD_KEYS = new Set([
    'KeyW','KeyA','KeyS','KeyD','ArrowUp','ArrowDown','ArrowLeft','ArrowRight',
    'ShiftLeft','ShiftRight','Space','KeyB','KeyX','KeyQ','KeyE','KeyV','Home',
  ]);
  const AIRLINER_ONLY_KEYS = new Set([
    'KeyF','KeyG','KeyC','KeyR','Digit1','Digit2','Digit3','Digit4','Digit5',
  ]);
  const DRIVE_ONLY_KEYS = new Set([
    'KeyC','KeyK','KeyL','KeyR','KeyH','KeyU','KeyM',
  ]);
  window.addEventListener('keydown', (e) => {
    if (!birdFlying || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    const t = e.target;
    if (t instanceof HTMLElement && (t.isContentEditable || t.closest('textarea, select, input:not([type="range"])'))) return;
    if (t instanceof HTMLInputElement && t.type === 'range' && (e.code.startsWith('Arrow') || e.code === 'Home' || e.code === 'End')) return;
    if (e.code === 'Space' && t instanceof HTMLElement && t.closest('button, a')) return;
    if (e.code === 'Escape') {
      if (flightVehicle === 'airliner' && airlinerReplayActive && cameraFocalMm === null) {
        e.preventDefault();
        exitAirlinerReplayInternal(true);
      }
      return;
    }
    const isAirlinerKey = flightVehicle === 'airliner' && AIRLINER_ONLY_KEYS.has(e.code);
    const isDriveKey = flightVehicle === 'car' && DRIVE_ONLY_KEYS.has(e.code);
    if (BIRD_KEYS.has(e.code) || isAirlinerKey || isDriveKey) {
      e.preventDefault();
      if (!e.repeat && flightVehicle === 'eagle' && birdState) {
        if (e.code === 'KeyQ') {
          birdRollQueued = -1;
          birdLastRollDir = -1;
          mustPaint = true;
        } else if (e.code === 'KeyE') {
          birdRollQueued = 1;
          birdLastRollDir = 1;
          mustPaint = true;
        } else if (e.code === 'KeyV') {
          birdState.cameraMode = birdState.cameraMode === 'first-person' ? 'chase' : 'first-person';
          clearFlightPointerState(true);
          post.invalidateTaa();
          heroAudio.playCameraClick();
          emitFlightHud(true);
          mustPaint = true;
        } else if (e.code === 'Home' && birdChase && birdFlightMod) {
          resetActiveFlightCameraOrbit();
          return;
        } else if (e.code === 'KeyA' || e.code === 'ArrowLeft' || e.code === 'KeyD' || e.code === 'ArrowRight') {
          const tapDir: -1 | 1 = e.code === 'KeyA' || e.code === 'ArrowLeft' ? -1 : 1;
          const nowTap = performance.now();
          if (lastEagleSteerTap.dir === tapDir && nowTap - lastEagleSteerTap.at <= 260) {
            birdRollQueued = tapDir;
            birdLastRollDir = tapDir;
            lastEagleSteerTap = { dir: tapDir, at: -1000 };
            mustPaint = true;
          } else {
            lastEagleSteerTap = { dir: tapDir, at: nowTap };
          }
        }
      }
      if (!e.repeat && flightVehicle === 'airliner' && airlinerState && airlinerMod) {
        if (e.code === 'KeyR') {
          if (cameraFocalMm !== null) return;
          if (airlinerReplayActive) exitAirlinerReplayInternal(true);
          else enterAirlinerReplayInternal();
          return;
        }
        if (airlinerReplayActive && e.code === 'Space') {
          airlinerReplayPaused = !airlinerReplayPaused;
          emitFlightHud(true);
          mustPaint = true;
          return;
        }
        if (e.code === 'Home' && airlinerChase) {
          resetActiveFlightCameraOrbit();
          return;
        }
        const camDigitIdx =
          e.code === 'Digit1' ? 0
          : e.code === 'Digit2' ? 1
          : e.code === 'Digit3' ? 2
          : e.code === 'Digit4' ? 3
          : e.code === 'Digit5' ? 4
          : -1;
        if (camDigitIdx >= 0) {
          applyAirlinerCameraSwitch(airlinerMod.AIRLINER_CAMERA_MODES[camDigitIdx]);
          return;
        }
        if (e.code === 'KeyV' || e.code === 'KeyC') {
          applyAirlinerCameraSwitch(airlinerMod.nextAirlinerCameraMode(airlinerState.cameraMode));
          return;
        }
        if (!airlinerReplayActive) {
          if (e.code === 'KeyF') {
            airlinerState.flaps = airlinerState.flaps === 0 ? 15 : airlinerState.flaps === 15 ? 30 : 0;
            heroAudio.playFlapChange(airlinerState.flaps);
            emitFlightHud(true);
          } else if (e.code === 'KeyG' && airlinerState.phase === 'flying') {
            airlinerState.gearDown = !airlinerState.gearDown;
            heroAudio.playGearToggle(airlinerState.gearDown);
            emitFlightHud(true);
          }
        }
      }
      if (!e.repeat && flightVehicle === 'cat' && catState) {
        if (e.code === 'KeyV') {
          catState.cameraMode = catState.cameraMode === 'first-person' ? 'chase' : 'first-person';
          clearFlightPointerState(true);
          post.invalidateTaa();
          heroAudio.playCameraClick();
          emitFlightHud(true);
          mustPaint = true;
        } else if (e.code === 'Home' && catChase && catMod) {
          resetActiveFlightCameraOrbit();
          return;
        } else if (e.code === 'Space') {
          birdTakeoffQueued = true;
          mustPaint = true;
        }
      }
      if (!e.repeat && flightVehicle === 'car' && driveState && driveMod) {
        if (e.code === 'KeyV' || e.code === 'KeyC') {
          driveState.cameraMode = driveState.cameraMode === 'hood' ? 'chase' : 'hood';
          clearFlightPointerState(true);
          post.invalidateTaa();
          heroAudio.playCameraClick();
          emitFlightHud(true);
          mustPaint = true;
          return;
        } else if (e.code === 'Home' && driveChase) {
          resetActiveFlightCameraOrbit();
          return;
        } else if (e.code === 'KeyK') {
          if (driveState.autopilotOn || autopilotLoading) {
            cancelDriveAutopilot();
          } else {
            driveState.cruiseOn = !driveState.cruiseOn;
          }
          heroAudio.playCameraClick();
          emitFlightHud(true);
          mustPaint = true;
          return;
        } else if (e.code === 'KeyU') {
          void toggleDriveAutopilotInternal();
          return;
        } else if (e.code === 'KeyM') {
          setDriveVehicleStyleInternal(driveState.vehicleStyle === 'bike' ? 'car' : 'bike');
          return;
        } else if (e.code === 'KeyH') {
          ringDriveBellInternal();
          return;
        } else if (e.code === 'KeyL') {
          driveState.headlightsManual = !driveState.headlightsLit;
          driveState.headlightsLit = driveState.headlightsManual;
          heroAudio.playCameraClick();
          emitFlightHud(true);
          mustPaint = true;
          return;
        } else if (e.code === 'KeyR') {
          cancelDriveAutopilot();
          const spot = driveMod.findClearDriveSpot(
            driveState.x,
            driveState.z,
            driveState.yawDeg,
            driveSurfaceAt,
            buildingCollider ?? undefined,
            renderOrigin.sx,
            renderOrigin.sy,
            isDriveWaterAt,
          );
          driveState.x = spot.x;
          driveState.y = spot.y;
          driveState.z = spot.z;
          driveState.yawDeg = spot.yawDeg;
          driveState.speed = 0;
          driveState.vx = 0;
          driveState.vz = 0;
          driveState.yawRateDeg = 0;
          driveState.steerInputSmoothed = 0;
          driveState.reverseDwellSec = 0;
          driveState.suspPitchDeg = 0;
          driveState.suspPitchVel = 0;
          driveState.suspRollDeg = 0;
          driveState.suspRollVel = 0;
          driveState.suspBounceM = 0;
          driveState.suspBounceVel = 0;
          driveState.impactIntensity = 0;
          driveState.prevGroundY = spot.y;
          driveState.cruiseOn = false;
          if (driveChase) {
            driveMod.stepDriveChaseCamera(
              driveChase,
              driveState,
              0.016,
              driveSurfaceAt,
              true,
              buildingCollider ?? undefined,
              renderOrigin.sx,
              renderOrigin.sy,
              true,
            );
          }
          post.invalidateTaa();
          heroAudio.playCameraClick();
          emitFlightHud(true);
          mustPaint = true;
          return;
        }
      }
      if (!airlinerReplayActive) keys.add(e.code);
    }
  });
  window.addEventListener('keyup',e=>keys.delete(e.code));
  // Pointer steering & camera orbit/zoom while in flight mode:
  // - Desktop mouse: left-drag steers; right-drag / middle-drag / Alt+drag orbits (left-drag in Replay); wheel zooms.
  // - Mobile touch: upper region drags camera orbit/look with smooth flick inertia (double-tap resets);
  //   lower region steers with circular radial deadzone + floating thumb-stick ring; two-finger pinch zooms smoothly.
  const flightTouchDistance = () => {
    if (flightTouches.size < 2) return 0;
    let first: { x: number; y: number } | null = null;
    for (const pt of flightTouches.values()) {
      if (!first) {
        first = pt;
      } else {
        return Math.hypot(first.x - pt.x, first.y - pt.y);
      }
    }
    return 0;
  };
  const canOrbitActiveFlightCamera = () => {
    if (!birdFlying) return false;
    if (flightVehicle === 'airliner') {
      return Boolean(
        airlinerState &&
        airlinerChase &&
        airlinerMod &&
        (airlinerState.cameraMode === 'chase' || airlinerState.cameraMode === 'wing' || airlinerState.cameraMode === 'cockpit'),
      );
    }
    if (flightVehicle === 'cat') return Boolean(catState && catChase && catMod);
    if (flightVehicle === 'car') return Boolean(driveState && driveChase && driveMod);
    return Boolean(birdState && birdChase && birdFlightMod);
  };
  const applyFlightCameraOrbitDelta = (dx: number, dy: number, isTouch: boolean) => {
    if (!birdFlying) return;
    const { yawDegPerPx, pitchDegPerPx } = computeFlightOrbitSensitivity(width, height, isTouch);
    const dPitch = dy * pitchDegPerPx;
    if (flightVehicle === 'airliner' && airlinerState && airlinerChase && airlinerMod) {
      // Grab-scene drag (`-dx`, `+dy`) in cockpit/wing matches look-controls.ts; turntable (`+dx`, `+dy`) in chase.
      const yawSign = airlinerState.cameraMode === 'chase' ? 1 : -1;
      airlinerMod.orbitAirlinerChaseCamera(airlinerChase, dx * yawDegPerPx * yawSign, dPitch, airlinerState.cameraMode);
      mustPaint = true;
    } else if (flightVehicle === 'cat' && catState && catChase && catMod) {
      const yawSign = catState.cameraMode === 'chase' ? 1 : -1;
      catMod.orbitCatChaseCamera(catChase, dx * yawDegPerPx * yawSign, dPitch, catState.cameraMode);
      mustPaint = true;
    } else if (flightVehicle === 'car' && driveState && driveChase && driveMod) {
      const yawSign = driveState.cameraMode === 'chase' ? 1 : -1;
      driveMod.orbitDriveChaseCamera(driveChase, dx * yawDegPerPx * yawSign, dPitch, driveState.cameraMode);
      mustPaint = true;
    } else if (flightVehicle === 'eagle' && birdState && birdChase && birdFlightMod) {
      const eagleCam = birdState.cameraMode ?? 'chase';
      const yawSign = eagleCam === 'chase' ? 1 : -1;
      birdFlightMod.orbitBirdChaseCamera(birdChase, dx * yawDegPerPx * yawSign, dPitch, eagleCam);
      mustPaint = true;
    }
  };
  // Angular right-stick camera orbit/look (viewport-size independent, natural stick signs in FP/cockpit/hood/wing).
  const applyFlightCameraGamepadOrbit = (dYawDeg: number, dPitchDeg: number) => {
    if (!birdFlying) return;
    if (flightVehicle === 'airliner' && airlinerState && airlinerChase && airlinerMod) {
      const pitchSign = airlinerState.cameraMode === 'chase' ? -1 : 1;
      airlinerMod.orbitAirlinerChaseCamera(airlinerChase, dYawDeg, dPitchDeg * pitchSign, airlinerState.cameraMode);
      mustPaint = true;
    } else if (flightVehicle === 'cat' && catState && catChase && catMod) {
      const pitchSign = catState.cameraMode === 'chase' ? -1 : 1;
      catMod.orbitCatChaseCamera(catChase, dYawDeg, dPitchDeg * pitchSign, catState.cameraMode);
      mustPaint = true;
    } else if (flightVehicle === 'car' && driveState && driveChase && driveMod) {
      const pitchSign = driveState.cameraMode === 'chase' ? -1 : 1;
      driveMod.orbitDriveChaseCamera(driveChase, dYawDeg, dPitchDeg * pitchSign, driveState.cameraMode);
      mustPaint = true;
    } else if (flightVehicle === 'eagle' && birdState && birdChase && birdFlightMod) {
      const eagleCam = birdState.cameraMode ?? 'chase';
      const pitchSign = eagleCam === 'chase' ? -1 : 1;
      birdFlightMod.orbitBirdChaseCamera(birdChase, dYawDeg, dPitchDeg * pitchSign, eagleCam);
      mustPaint = true;
    }
  };
  const applyFlightCameraZoomRatio = (zoomRatio: number) => {
    if (!birdFlying || cameraFocalMm !== null || !Number.isFinite(zoomRatio) || zoomRatio <= 0) return;
    if (flightVehicle === 'airliner' && airlinerState && airlinerChase && airlinerMod) {
      if (airlinerState.cameraMode === 'chase') {
        airlinerMod.zoomAirlinerChaseCamera(airlinerChase, 1 / zoomRatio);
      } else {
        zoom.pinch(zoomRatio);
        updateZoom();
      }
      mustPaint = true;
      return;
    }
    if (flightVehicle === 'cat' && catState && catChase && catMod) {
      if (catState.cameraMode === 'chase') {
        catMod.zoomCatChaseCamera(catChase, 1 / zoomRatio);
      } else {
        zoom.pinch(zoomRatio);
        updateZoom();
      }
      mustPaint = true;
      return;
    }
    if (flightVehicle === 'car' && driveState && driveChase && driveMod) {
      if (driveState.cameraMode === 'chase') {
        driveMod.zoomDriveChaseCamera(driveChase, 1 / zoomRatio);
      } else {
        zoom.pinch(zoomRatio);
        updateZoom();
      }
      mustPaint = true;
      return;
    }
    if (flightVehicle === 'eagle' && birdState && birdChase && birdFlightMod) {
      if (birdState.cameraMode !== 'first-person' && birdState.cameraMode !== 'cockpit') {
        birdFlightMod.zoomBirdChaseCamera(birdChase, 1 / zoomRatio);
      } else {
        zoom.pinch(zoomRatio);
        updateZoom();
      }
      mustPaint = true;
    }
  };
  const resetActiveFlightCameraOrbit = () => {
    if (!birdFlying) return;
    resetFlightOrbitInertia(flightOrbitInertia);
    let changed = false;
    if (flightVehicle === 'airliner' && airlinerChase && airlinerMod) {
      airlinerMod.resetAirlinerChaseOrbit(airlinerChase);
      changed = true;
    } else if (flightVehicle === 'cat' && catChase && catMod) {
      catMod.resetCatChaseOrbit(catChase);
      changed = true;
    } else if (flightVehicle === 'car' && driveChase && driveMod) {
      driveMod.resetDriveChaseCameraOrbit(driveChase);
      changed = true;
    } else if (flightVehicle === 'eagle' && birdChase && birdFlightMod) {
      birdFlightMod.resetBirdChaseOrbit(birdChase);
      changed = true;
    }
    if (cameraFocalMm === null && zoom.scale !== 1) {
      zoom.reset();
      updateZoom();
      changed = true;
    }
    if (changed) mustPaint = true;
  };
  heroControls.addEventListener('contextmenu', (e) => {
    if (birdFlying) e.preventDefault();
  });
  const hitTestCockpitPanelInRenderSpace = (ndcX: number, ndcY: number): CockpitPanelId | null => {
    if (!birdFlying || flightVehicle !== 'airliner' || !airlinerState || !airlinerRig || airlinerReplayActive) return null;
    if (airlinerState.cameraMode !== 'cockpit' || !airlinerRig.hitTestCockpitPanel) return null;
    if (renderOrigin.inKansai) {
      return airlinerRig.hitTestCockpitPanel(ndcX, ndcY, camera);
    }
    // Outside Kansai, render() restores camera to Kyoto world space in finally, while airlinerRig sits in
    // floating render-origin space. Temporarily project camera into render space (0 allocations) for exact hits!
    pickSavedCamPos.copy(camera.position);
    pickSavedCamQuat.copy(camera.quaternion);
    try {
      camera.position.set(
        worldToRenderX(renderOrigin, camWorldPos.x),
        camWorldPos.y,
        worldToRenderZ(renderOrigin, camWorldPos.z),
      );
      pickRenderTarget.set(
        worldToRenderX(renderOrigin, camWorldTarget.x),
        camWorldTarget.y,
        worldToRenderZ(renderOrigin, camWorldTarget.z),
      );
      camera.lookAt(pickRenderTarget);
      camera.updateMatrixWorld(true);
      return airlinerRig.hitTestCockpitPanel(ndcX, ndcY, camera);
    } finally {
      camera.position.copy(pickSavedCamPos);
      camera.quaternion.copy(pickSavedCamQuat);
      camera.updateMatrixWorld(true);
    }
  };
  heroControls.addEventListener('dblclick', (e) => {
    if (!birdFlying) return;
    // Touch resets are exclusively handled by the upper-zone double-tap detector in endBirdPointer;
    // suppress browser-synthesized dblclick after touch so rapid lower-zone steering taps never reset orbit.
    if (performance.now() - lastFlightTouchEndMs < 550) return;
    const target = e.target as Element | null;
    if (!target || !el.contains(target)) return;
    if (target.closest('.bird-hud, .flight-replay-bar, .flight-touchdown-card, .flight-approach-hud, .camera-dock, .sky-chip, .sky-toggle, button, a, input, select')) return;
    if (flightVehicle === 'airliner' && airlinerState?.cameraMode === 'cockpit') {
      const { ndcX, ndcY } = ndcOf(e.clientX, e.clientY);
      if (hitTestCockpitPanelInRenderSpace(ndcX, ndcY)) return;
    }
    resetActiveFlightCameraOrbit();
  });
  heroControls.addEventListener('pointerdown', (e) => {
    if (!birdFlying) return;
    const target = e.target as Element | null;
    if (!target || !el.contains(target)) return;
    if (target.closest('.bird-hud, .flight-replay-bar, .bird-boost-btn, .bird-brake-btn, .flight-approach-hud, .flight-touchdown-card, .camera-dock, .views, .spot-nav, .sky-chip, .sky-toggle, .atlas-backdrop, .frame-panel, [role="dialog"], a, input, select, textarea')) return;
    if (target.closest('button') && !target.closest('.pin-trigger')) return;
    setCockpitHoverCursor(false);
    const isTouch = e.pointerType === 'touch' || e.pointerType === 'pen';
    if (isTouch) {
      const existingPt = flightTouches.get(e.pointerId);
      if (existingPt) {
        existingPt.x = e.clientX;
        existingPt.y = e.clientY;
      } else {
        flightTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (flightTouches.size >= 2) {
        flightPinching = true;
        birdPointerSteer = null;
        flightOrbitDrag = null;
        lastFlightUpperTap = null;
        resetFlightOrbitInertia(flightOrbitInertia);
        hideTouchStick();
        el.classList.remove('is-dragging');
        return;
      }
      if (flightPinching) return;
      const rect = el.getBoundingClientRect();
      const lookRatio = resolveFlightLookZoneRatio(rect.width, rect.height);
      const zone = classifyFlightTouchZone(e.clientY, rect.top, rect.height, lookRatio);
      if (zone === 'look' || airlinerReplayActive) {
        if (flightOrbitDrag && e.pointerId !== flightOrbitDrag.id) return;
        resetFlightOrbitInertia(flightOrbitInertia);
        recordFlightOrbitSample(flightOrbitInertia, 0, 0, performance.now());
        flightOrbitDrag = {
          id: e.pointerId,
          pointerType: e.pointerType,
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          moved: false,
          fromUpperZone: zone === 'look',
        };
        el.classList.add('is-dragging');
        return;
      }
      if (birdPointerSteer && e.pointerId !== birdPointerSteer.id) return;
      resetFlightOrbitInertia(flightOrbitInertia);
      birdPointerSteer = { id: e.pointerId, pointerType: e.pointerType, originX: e.clientX, originY: e.clientY, steerX: 0, steerY: 0, moved: false };
      if (cameraFocalMm === null) showTouchStick(e.clientX - rect.left, e.clientY - rect.top);
      el.classList.add('is-dragging');
      return;
    }
    const wantsMouseOrbit =
      canOrbitActiveFlightCamera() &&
      (e.button === 2 || e.button === 1 || (e.button === 0 && (e.altKey || airlinerReplayActive || flightVehicle === 'car')));
    if (wantsMouseOrbit) {
      if (flightOrbitDrag && e.pointerId !== flightOrbitDrag.id) return;
      flightOrbitDrag = {
        id: e.pointerId,
        pointerType: e.pointerType,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
        fromUpperZone: false,
      };
      el.classList.add('is-dragging');
      return;
    }
    if (airlinerReplayActive) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (birdPointerSteer && e.pointerId !== birdPointerSteer.id) return;
    birdPointerSteer = { id: e.pointerId, pointerType: e.pointerType, originX: e.clientX, originY: e.clientY, steerX: 0, steerY: 0, moved: false };
    el.classList.add('is-dragging');
  });
  const tryActivateCockpitPanelAt = (clientX: number, clientY: number): CockpitPanelId | null => {
    if (!birdFlying || flightVehicle !== 'airliner' || !airlinerState || !airlinerRig || airlinerReplayActive) return null;
    if (airlinerState.cameraMode !== 'cockpit') return null;
    const { ndcX, ndcY } = ndcOf(clientX, clientY);
    const hit = hitTestCockpitPanelInRenderSpace(ndcX, ndcY);
    if (!hit) return null;
    if (hit === 'mcp') {
      airlinerAssist = !airlinerAssist;
      airlinerState.assistEnabled = airlinerAssist;
      heroAudio.playCameraClick();
    } else if (hit === 'nd-eicas') {
      if (airlinerState.phase === 'flying') {
        airlinerState.gearDown = !airlinerState.gearDown;
        heroAudio.playGearToggle(airlinerState.gearDown);
      } else {
        heroAudio.playCameraClick();
      }
    } else if (hit === 'pfd') {
      airlinerState.flaps = airlinerState.flaps === 0 ? 15 : airlinerState.flaps === 15 ? 30 : 0;
      heroAudio.playFlapChange(airlinerState.flaps);
    } else if (hit === 'efb') {
      const currentNight = airlinerEfbNightOverride ?? (env.uCity.value > 0.35);
      airlinerEfbNightOverride = !currentNight;
      heroAudio.playCameraClick();
    }
    airlinerRig.update(
      airlinerState,
      0,
      Boolean(opts.reducedMotion),
      renderOrigin.sx,
      renderOrigin.sy,
      airlinerChase?.rollDeg,
      resolveAirlinerCockpitCtx(airlinerState),
    );
    airlinerRig.group.position.set(
      worldToRenderX(renderOrigin, airlinerState.x),
      airlinerState.y,
      worldToRenderZ(renderOrigin, airlinerState.z),
    );
    airlinerRig.group.updateMatrixWorld(true);
    emitFlightHud(true);
    mustPaint = true;
    return hit;
  };
  window.addEventListener('pointermove', (e) => {
    const trackedTouch = flightTouches.get(e.pointerId);
    if (trackedTouch) {
      if (flightPinching && birdFlying && flightTouches.size >= 2) {
        const beforeDist = flightTouchDistance();
        trackedTouch.x = e.clientX;
        trackedTouch.y = e.clientY;
        const afterDist = flightTouchDistance();
        const ratio = computePinchZoomRatio(beforeDist, afterDist);
        if (ratio !== null) applyFlightCameraZoomRatio(ratio);
        return;
      }
      trackedTouch.x = e.clientX;
      trackedTouch.y = e.clientY;
      if (flightPinching) return;
    }
    if (flightOrbitDrag && e.pointerId === flightOrbitDrag.id) {
      if (birdFlying) {
        const dx = e.clientX - flightOrbitDrag.lastX;
        const dy = e.clientY - flightOrbitDrag.lastY;
        flightOrbitDrag.lastX = e.clientX;
        flightOrbitDrag.lastY = e.clientY;
        if (!flightOrbitDrag.moved && Math.hypot(e.clientX - flightOrbitDrag.startX, e.clientY - flightOrbitDrag.startY) >= 6) {
          flightOrbitDrag.moved = true;
        }
        const isTouchOrbit = flightOrbitDrag.pointerType !== 'mouse';
        if (isTouchOrbit) {
          recordFlightOrbitSample(flightOrbitInertia, dx, dy, performance.now());
        }
        applyFlightCameraOrbitDelta(dx, dy, isTouchOrbit);
      }
      return;
    }
    if (birdFlying && birdPointerSteer && e.pointerId === birdPointerSteer.id) {
      const rawDx = e.clientX - birdPointerSteer.originX;
      const rawDy = e.clientY - birdPointerSteer.originY;
      if (!birdPointerSteer.moved && Math.hypot(rawDx, rawDy) >= 6) {
        birdPointerSteer.moved = true;
      }
      const radius = Math.min(136, Math.max(64, Math.min(width, height) * 0.22));
      const steer = computeFlightSteerVector(rawDx, rawDy, radius);
      birdPointerSteer.steerX = steer.steerX;
      birdPointerSteer.steerY = steer.steerY;
      if (birdPointerSteer.pointerType !== 'mouse') {
        moveTouchStickKnob(steer.knobX, steer.knobY);
      }
      return;
    }
    if (
      e.pointerType === 'mouse' &&
      birdFlying &&
      flightVehicle === 'airliner' &&
      airlinerState?.cameraMode === 'cockpit' &&
      airlinerRig &&
      !airlinerReplayActive &&
      !birdPointerSteer &&
      !flightOrbitDrag
    ) {
      const target = e.target as Element | null;
      if (target && el.contains(target)) {
        const { ndcX, ndcY } = ndcOf(e.clientX, e.clientY);
        setCockpitHoverCursor(Boolean(hitTestCockpitPanelInRenderSpace(ndcX, ndcY)));
      } else {
        setCockpitHoverCursor(false);
      }
    } else if (cockpitHoverPointer) {
      setCockpitHoverCursor(false);
    }
  });
  const endBirdPointer = (e: PointerEvent) => {
    if (e.pointerType === 'touch' || e.pointerType === 'pen') {
      lastFlightTouchEndMs = performance.now();
    }
    if (flightTouches.has(e.pointerId)) {
      flightTouches.delete(e.pointerId);
      if (flightPinching) {
        if (flightTouches.size === 0) flightPinching = false;
        return;
      }
    }
    if (flightOrbitDrag && e.pointerId === flightOrbitDrag.id) {
      const prevOrbit = flightOrbitDrag;
      flightOrbitDrag = null;
      el.classList.remove('is-dragging');
      if (
        e.type === 'pointerup' &&
        prevOrbit.pointerType !== 'mouse' &&
        !prevOrbit.moved &&
        birdFlying
      ) {
        // Short tap on an interactive 3D cockpit screen (e.g. left-pillar EFB) activates it instead of resetting orbit
        if (tryActivateCockpitPanelAt(e.clientX, e.clientY)) {
          lastFlightUpperTap = null;
          return;
        }
        if (prevOrbit.fromUpperZone) {
          const nowMs = performance.now();
          if (isFlightDoubleTap(lastFlightUpperTap, e.clientX, e.clientY, nowMs)) {
            lastFlightUpperTap = null;
            resetActiveFlightCameraOrbit();
          } else {
            lastFlightUpperTap = { x: e.clientX, y: e.clientY, atMs: nowMs };
          }
        }
      } else if (prevOrbit.moved) {
        lastFlightUpperTap = null;
        if (e.type === 'pointerup' && prevOrbit.pointerType !== 'mouse' && birdFlying) {
          releaseFlightOrbitInertia(flightOrbitInertia, performance.now(), Boolean(opts.reducedMotion));
        } else {
          resetFlightOrbitInertia(flightOrbitInertia);
        }
      } else {
        resetFlightOrbitInertia(flightOrbitInertia);
      }
    }
    if (!birdPointerSteer || e.pointerId !== birdPointerSteer.id) return;
    const prevSteer = birdPointerSteer;
    birdPointerSteer = null;
    hideTouchStick();
    el.classList.remove('is-dragging');
    if (
      e.type === 'pointerup' &&
      birdFlying &&
      !prevSteer.moved &&
      Math.hypot(e.clientX - prevSteer.originX, e.clientY - prevSteer.originY) < 6
    ) {
      tryActivateCockpitPanelAt(e.clientX, e.clientY);
    }
  };
  window.addEventListener('pointerup', endBirdPointer);
  window.addEventListener('pointercancel', endBirdPointer);
  el.addEventListener('wheel',e=>{
    if (birdFlying && cameraFocalMm === null) {
      if ((e.target as Element).closest('button,a,input,select,textarea')) return;
      e.preventDefault();
      applyFlightCameraZoomRatio(wheelZoomRatio(e.deltaY, e.deltaMode, height));
      return;
    }
    if(!exploring)return;
    if(e.ctrlKey||e.metaKey) {
      e.preventDefault();
      if (cameraFocalMm === null) { zoom.pinch(wheelZoomRatio(e.deltaY,e.deltaMode,height)); updateZoom(); }
      return;
    }
    if((e.target as Element).closest('button,a,input,select,textarea'))return;
    e.preventDefault();
    clearTrainFollow();
    clearExploreMotion();
    freeEase=null;
    const r=el.getBoundingClientRect();
    ray.setFromCamera(
      new THREE.Vector2(((e.clientX-r.left)/Math.max(1,r.width))*2-1,1-((e.clientY-r.top)/Math.max(1,r.height))*2),
      camera,
    );
    zoomExplorerTowardRay(freePosition,ray.ray.direction,wheelZoomRatio(e.deltaY,e.deltaMode,height),groundAt??(()=>40),travelBounds);
    mustPaint=true;
  },{passive:false});
  const ray = new THREE.Raycaster();
  const ndcOf = (clientX: number, clientY: number) => {
    const r = el.getBoundingClientRect();
    const w = Math.max(1, r.width);
    const h = Math.max(1, r.height);
    return {
      ndcX: ((clientX - r.left) / w) * 2 - 1,
      ndcY: 1 - ((clientY - r.top) / h) * 2,
      width: w,
      height: h,
    };
  };
  const absorbLookDrag = () => {
    if (lookDrag.yaw !== 0 || lookDrag.pitch !== 0) {
      freeBearing += lookDrag.yaw;
      freePitch = THREE.MathUtils.clamp(freePitch + lookDrag.pitch, -88, 85);
      rotation.reset();
    }
  };
  const resetLook = mountLookControls(
    el,
    rotation,
    (e) => {
      const r = el.getBoundingClientRect();
      ray.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, 1 - (e.clientY - r.top) / r.height * 2), camera);
      if (ray.ray.direction.y > .01) meteors.burst(1);
    },
    () => !flight && !birdFlying,
    () => !exploring && !birdFlying && !rideCtrl?.active && (mode === 'campus' || !!VIEW.orbit),
    (ratio) => { if (cameraFocalMm === null) { zoom.pinch(ratio); updateZoom(); } },
    () => true,
    (deltaDeg) => {
      rotation.state.yaw -= deltaDeg;
      rotation.state.vx = 0;
      mustPaint = true;
    },
    {
      active: () => exploring && !birdFlying && !rideCtrl?.active && !flight,
      onPanStart: (clientX, clientY) => {
        freeEase = null;
        clearTrainFollow();
        clearExploreMotion();
        absorbLookDrag();
        const { ndcX, ndcY } = ndcOf(clientX, clientY);
        grabState = startGrabPan(
          freePosition,
          freeBearing,
          freePitch,
          camera.fov,
          camera.aspect,
          ndcX,
          ndcY,
          clientX,
          clientY,
          groundAt ?? (() => 40),
          freeRoll,
        );
      },
      onPan: (_dx, _dy, dt, clientX, clientY) => {
        freeEase = null;
        absorbLookDrag();
        const cx = clientX ?? 0;
        const cy = clientY ?? 0;
        const { ndcX, ndcY, height: viewH } = ndcOf(cx, cy);
        const g = groundAt ?? (() => 40);
        grabState ??= startGrabPan(
          freePosition,
          freeBearing,
          freePitch,
          camera.fov,
          camera.aspect,
          ndcX,
          ndcY,
          cx,
          cy,
          g,
          freeRoll,
        );
        const v = stepGrabPan(
          freePosition,
          grabState,
          freeBearing,
          freePitch,
          camera.fov,
          camera.aspect,
          ndcX,
          ndcY,
          cx,
          cy,
          viewH,
          dt,
          g,
          travelBounds,
          freeRoll,
        );
        panVel.vx = v.vx;
        panVel.vz = v.vz;
        mustPaint = true;
      },
      onPanEnd: (cancel) => {
        grabState = null;
        if (cancel) {
          panVel.vx = 0;
          panVel.vz = 0;
        }
      },
      onOrbitStart: () => {
        freeEase = null;
        clearTrainFollow();
        clearExploreMotion();
        absorbLookDrag();
        orbitDragging = true;
        orbitState = startOrbitPivot(
          { x: freePosition.x, y: freePosition.y, z: freePosition.z, yaw: freeBearing, pitch: freePitch },
          groundAt ?? (() => 40),
        );
      },
      onOrbit: (dx, dy, dt) => {
        freeEase = null;
        absorbLookDrag();
        const g = groundAt ?? (() => 40);
        const pose = { x: freePosition.x, y: freePosition.y, z: freePosition.z, yaw: freeBearing, pitch: freePitch };
        orbitState ??= startOrbitPivot(pose, g);
        orbitDragging = true;
        dragOrbitPivot(pose, orbitState, dx, dy, width, height, dt, g, travelBounds);
        freePosition.set(pose.x, pose.y, pose.z);
        freeBearing = pose.yaw;
        freePitch = pose.pitch;
        mustPaint = true;
      },
      onOrbitEnd: (cancel) => {
        orbitDragging = false;
        if (cancel && orbitState) {
          orbitState.vyaw = 0;
          orbitState.vpitch = 0;
          orbitState = null;
        }
      },
      onTwoFingerStart: () => {
        freeEase = null;
        clearTrainFollow();
        clearExploreMotion();
        absorbLookDrag();
        orbitDragging = true;
        orbitState = startOrbitPivot(
          { x: freePosition.x, y: freePosition.y, z: freePosition.z, yaw: freeBearing, pitch: freePitch },
          groundAt ?? (() => 40),
        );
      },
      onTwoFinger: (pinchRatio, twistDeg, tiltDy, midX, midY, dt) => {
        freeEase = null;
        absorbLookDrag();
        const g = groundAt ?? (() => 40);
        if (Math.abs(pinchRatio - 1) > 1e-4) {
          const { ndcX, ndcY } = ndcOf(midX, midY);
          const rayDir = screenRayDirection(ndcX, ndcY, freeBearing, freePitch, camera.fov, camera.aspect, freeRoll);
          zoomExplorerTowardRay(freePosition, rayDir, pinchRatio, g, travelBounds);
          // Re-anchor pivot after camera dolly so simultaneous twist/tilt still orbits screen centre.
          orbitState = startOrbitPivot(
            { x: freePosition.x, y: freePosition.y, z: freePosition.z, yaw: freeBearing, pitch: freePitch },
            g,
          );
        }
        if (twistDeg !== 0 || tiltDy !== 0) {
          const pose = { x: freePosition.x, y: freePosition.y, z: freePosition.z, yaw: freeBearing, pitch: freePitch };
          orbitState ??= startOrbitPivot(pose, g);
          orbitDragging = true;
          const dYaw = -twistDeg;
          const dPitch = -(tiltDy / Math.max(240, height)) * 140;
          const beforePitch = pose.pitch;
          const res = applyOrbitDelta(pose, orbitState, dYaw, dPitch, g, travelBounds);
          const safeDt = Math.max(1 / 120, dt);
          orbitState.vyaw = THREE.MathUtils.clamp(dYaw / safeDt, -180, 180);
          orbitState.vpitch = res.pitchClamped ? 0 : THREE.MathUtils.clamp((pose.pitch - beforePitch) / safeDt, -90, 90);
          freePosition.set(pose.x, pose.y, pose.z);
          freeBearing = pose.yaw;
          freePitch = pose.pitch;
        }
        mustPaint = true;
      },
      onTwoFingerEnd: (cancel) => {
        orbitDragging = false;
        if (cancel && orbitState) {
          orbitState.vyaw = 0;
          orbitState.vpitch = 0;
          orbitState = null;
        }
      },
      onDoubleTap: (e) => {
        if (!exploring || flight) return;
        clearExploreMotion();
        const r = el.getBoundingClientRect();
        ray.setFromCamera(
          new THREE.Vector2(((e.clientX - r.left) / Math.max(1, r.width)) * 2 - 1, 1 - ((e.clientY - r.top) / Math.max(1, r.height)) * 2),
          camera,
        );
        const target = freePosition.clone();
        zoomExplorerTowardRay(target, ray.ray.direction, 2, groundAt ?? (() => 40), travelBounds);
        if (opts.reducedMotion) {
          freePosition.copy(target);
        } else {
          freeEase = {
            t: 0,
            dur: 0.35,
            fromPos: freePosition.clone(),
            toPos: target,
            fromPitch: freePitch,
            toPitch: freePitch,
            mode: 'free',
          };
        }
        mustPaint = true;
      },
    },
  );

  let loadedRailways = new Map<string, RailwayRoute>();
  let rideMod: typeof import('./ride-mode') | null = null;
  let rideModPromise: Promise<typeof import('./ride-mode')> | null = null;
  let rideCtrl: ReturnType<typeof import('./ride-mode').createRideController> | null = null;
  let rideRequestId = 0;
  const ensureRideModule = async () => {
    rideMod ??= await (rideModPromise ??= import('./ride-mode'));
    rideCtrl ??= rideMod.createRideController();
    return { mod: rideMod, ctrl: rideCtrl };
  };
  let rideSession: RideSession | null = null;
  let latestRideSnap: RideSnapshot | null = null;
  let lastRideEmitMs = 0;
  let lastRideEmitKey = '';
  const rideRecenterAt = new THREE.Vector3(Infinity, 0, Infinity);
  let nextRideAreaCheck = 0;
  const setNearPlane = (near: number) => {
    if (Math.abs(camera.near - near) > 0.01) {
      camera.near = near;
      camera.updateProjectionMatrix();
    }
  };
  const buildRideSession = (routeId: string): RideSession | null => {
    if (!rideMod) return null;
    const meta = rideMod.RIDE_ROUTES.find((r) => r.id === routeId) ?? rideMod.RIDE_ROUTES[0];
    if (meta.kind === 'rail' && !loadedRailways.has(meta.id)) return null;
    return rideMod.createRideSession(meta, groundAt ?? (() => 40), {
      railwayRoute: loadedRailways.get(meta.id),
      cloudBase: clouds.weather.base,
    });
  };
  const emitRideState = (snap: RideSnapshot, force = false) => {
    latestRideSnap = snap;
    const now = performance.now();
    const key = `${snap.route.id}|${snap.seat}|${snap.paused}|${snap.speedMult}|${snap.inTunnel}|${snap.calloutJa}`;
    if (!force && key === lastRideEmitKey && now - lastRideEmitMs < 120) return;
    lastRideEmitMs = now;
    lastRideEmitKey = key;
    opts.onRideState?.(snap);
  };
  const stopRideInternal = (flyBack = false, recenterReturn = !flyBack) => {
    ++rideRequestId;
    if (!rideCtrl?.active) return;
    rideCtrl.stop();
    rideSession = null;
    latestRideSnap = null;
    lastRideEmitKey = '';
    setNearPlane(DEFAULT_NEAR);
    resetLook();
    zoom.reset();
    updateZoom();
    if (!exploring) el.removeAttribute('tabindex');
    env.uHighlight.value = mode === 'campus' ? 1 : 0;
    opts.onRideState?.(null);
    if (flyBack) {
      returnToCurrentVantage(false);
      return;
    }
    if (recenterReturn) {
      const center = mode === 'campus' ? CAMPUS_CENTER : landscapeCenter(VIEW);
      ensureCityRegion?.(center);
      terrainRecenter?.(center);
      plantTreesAsync?.(center, VIEW.bearing);
      shadow.setRegion(
        mode === 'campus'
          ? new THREE.Box3(new THREE.Vector3(campus.x - 700, 0, campus.z - 700), new THREE.Vector3(campus.x + 700, 200, campus.z + 700))
          : shadowRegion(VIEW, eye),
      );
    }
    labels?.invalidateLayout();
    mustPaint = true;
  };
  const startRide = async (routeId?: string): Promise<boolean> => {
    const reqId = ++rideRequestId;
    const { ctrl } = await ensureRideModule();
    if (reqId !== rideRequestId) return false;
    const nextId = routeId ?? ctrl.routeId;
    const nextSession = buildRideSession(nextId);
    if (!nextSession) return false;
    shareCancelled = true;
    pendingShareLook = null;
    pendingShareFlightId = 0;
    freeEase = null;
    autoOrbitActive = false;
    vantageRequestId++;
    clearTrainFollow();
    labels?.clearHover();
    clearExploreMotion();
    if (activeStratArc || waitingForGround) { ++flightRequest; abortActiveNav(); waitingForGround = false; opts.onAreaLoading?.(false); }
    flight = null;
    freeRoll = 0;
    camera.up.set(0, 1, 0);
    spaceMouse.zero();
    resetNavlibMotion();
    recenterPending = false;
    if (birdFlying) setBirdFlightInternal(false, false);
    if (exploring) {
      exploring = false;
      clearKeys();
      el.removeAttribute('tabindex');
      opts.onExplore?.(false);
    }
    warmRegionalOnInteract?.();
    idleCamera.pause();
    resetLook();
    zoom.reset();
    updateZoom();
    ctrl.start(nextId);
    rideSession = nextSession;
    el.tabIndex = 0;
    setNearPlane(nextSession.route.kind === 'rail' ? RAIL_RIDE_NEAR : DEFAULT_NEAR);
    const { pose, snapshot } = ctrl.step(
      nextSession,
      0,
      0,
      0,
      groundAt ?? (() => 40),
      Boolean(opts.reducedMotion),
    );
    camera.position.set(pose.pos.x, pose.pos.y, pose.pos.z);
    lastTarget.set(pose.target.x, pose.target.y, pose.target.z);
    rideRecenterAt.copy(camera.position);
    nextRideAreaCheck = performance.now() + 250;
    terrainRecenter?.(camera.position, true);
    followForest?.(camera.position, pose.headingDeg);
    ensureCityRegion?.(camera.position, pose.headingDeg);
    ensureNearbyRegionalPhotos?.(camera.position);
    shadow.setRegion(shadowRegion(VIEW, camera.position, true));
    post.invalidateTaa();
    env.uHighlight.value = 0;
    emitRideState(snapshot, true);
    labels?.invalidateLayout();
    mustPaint = true;
    return true;
  };

  let flight: {
    to: HeroMode;
    t: number;
    dur: number;
    fromHighlight: number;
    p0: THREE.Vector3;
    t0: THREE.Vector3;
    p1: THREE.Vector3;
    p2: THREE.Vector3;
    p3: THREE.Vector3;
    /** Destination ground centre for mid-arc region & terrain handoff so departure stays crisp. */
    destCenter: { x: number; z: number };
    /** re-centre the terrain and re-plant the trees for the new view at the top of the arc */
    regrow: boolean;
  } | null = null;
  env.uCampus.value.set(CAMPUS_CENTER.x, CAMPUS_CENTER.z);
  const ORBIT = { radius: 230, height: 165, start: 25 * RAD };
  const pose = { pos: new THREE.Vector3(), target: new THREE.Vector3() };
  const ease = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

  function shapeFlightArc({p0,p1,p2,p3}:NonNullable<typeof flight>) {
    const lift=flightLift(p0.y,p3.y,p0.distanceTo(p3),clouds.weather.base);
    p1.lerpVectors(p0,p3,.3).y+=lift;
    p2.lerpVectors(p0,p3,.75).y+=lift*.7;
  }

  function cityPose(out = pose) {
    if (VIEW.orbit) {
      const p = landmarkOrbit(VIEW.orbit,eye,lookDrag.yaw,lookDrag.pitch,groundAt ?? (()=>40),orbitObstruction,orbitCanopy);
      orbitPoseLift = p.lift;
      out.pos.set(p.pos.x,p.pos.y,p.pos.z);
      out.target.set(p.target.x,p.target.y,p.target.z);
      return out;
    }
    const focus=VIEW.focusBearing??VIEW.bearing;
    const framing=THREE.MathUtils.clamp(camera.aspect/1.35,.35,1);
    const b = (focus + (VIEW.bearing-focus)*framing + lookDrag.yaw) * RAD;
    const p = THREE.MathUtils.clamp(VIEW.pitch + lookDrag.pitch, -80, 89) * RAD;
    out.pos.copy(eye);
    out.target.set(eye.x + Math.sin(b) * Math.cos(p) * 1000, eye.y + Math.sin(p) * 1000, eye.z - Math.cos(b) * Math.cos(p) * 1000);
    return out;
  }

  function campusPose(out = pose) {
    const a = ORBIT.start + lookDrag.yaw * RAD;
    out.target.copy(campus).setY(campus.y);
    // A spherical orbit reaches an overhead view without passing through the ground.
    const elevation = THREE.MathUtils.clamp(Math.atan2(ORBIT.height, ORBIT.radius) / RAD + lookDrag.pitch, 5, 89) * RAD;
    // Portrait framing keeps all four wings in view. On wide screens the campus sits
    // to the left of its information card rather than disappearing underneath it.
    const framing=Math.max(1,1/Math.max(.45,camera.aspect));
    const distance = Math.hypot(ORBIT.radius, ORBIT.height)*framing;
    const radius = Math.cos(elevation) * distance;
    out.pos.set(campus.x + Math.sin(a) * radius, out.target.y + Math.sin(elevation) * distance, campus.z - Math.cos(a) * radius);
    const offset=THREE.MathUtils.smoothstep(camera.aspect,1.3,1.7)*40;
    out.target.x-=Math.cos(a)*offset;out.target.z-=Math.sin(a)*offset;
    return out;
  }

  /** Region the sun shadows cover for a view: tight around spot orbits, wider for panoramas and Free Explore. */
  function needsFlightShadowShift(pos: THREE.Vector3) {
    const halfW = (currentShadowRegion.max.x - currentShadowRegion.min.x) * 0.5;
    const halfD = (currentShadowRegion.max.z - currentShadowRegion.min.z) * 0.5;
    if (halfW <= 0 || halfD <= 0) return true;
    const marginX = Math.min(2000, halfW * 0.45);
    const marginZ = Math.min(2000, halfD * 0.45);
    return (
      pos.x < currentShadowRegion.min.x + marginX ||
      pos.x > currentShadowRegion.max.x - marginX ||
      pos.z < currentShadowRegion.min.z + marginZ ||
      pos.z > currentShadowRegion.max.z - marginZ
    );
  }

  function shadowRegion(v: ViewDef, e: THREE.Vector3, isExploring = exploring) {
    const localG = groundAt ? groundAt(e.x, e.z) : 40;
    const minY = Math.min(0, localG - 200);
    const maxY = Math.max(900, localG + 1800, !renderOrigin.inKansai ? 3950 : 900);
    if (v.orbit && !isExploring) {
      const orbitRadius = Math.hypot(v.eye.x - v.orbit.center.x, v.eye.z - v.orbit.center.z);
      const r = Math.max(2200, Math.round(orbitRadius * 5.5));
      const { x, z } = v.orbit.center;
      const orbitG = groundAt ? groundAt(x, z) : localG;
      return new THREE.Box3(
        new THREE.Vector3(x - r, Math.min(0, orbitG - 200), z - r),
        new THREE.Vector3(x + r, Math.max(750, orbitG + 1600, !renderOrigin.inKansai ? 3950 : 750), z + r),
      );
    }
    const r = isExploring
      ? (adaptiveQuality.tier <= 1 ? 2600 : 4500)
      : (adaptiveQuality.tier <= 1 ? 4500 : 6200);
    let cx = e.x;
    let cz = e.z;
    if (isExploring) {
      const shadowDir = new THREE.Vector3();
      camera.getWorldDirection(shadowDir);
      const fwdLen = Math.hypot(shadowDir.x, shadowDir.z);
      if (fwdLen > 1e-4) {
        const bias = r * 0.25;
        cx += (shadowDir.x / fwdLen) * bias;
        cz += (shadowDir.z / fwdLen) * bias;
      }
    }
    return new THREE.Box3(new THREE.Vector3(cx - r, minY, cz - r), new THREE.Vector3(cx + r, maxY, cz + r));
  }

  const needsRegionalGround = (target: 'campus' | HeroView) => {
    if (target === 'campus') return false;
    if (isNationwideView(target)) return false;
    const v: ViewDef = VIEWS[target];
    const p = v.orbit?.center ?? v.ref;
    return p.x < -9000 || p.x > 4600 || p.z < -7000 || p.z > 6200 || target.startsWith('region-');
  };

  /** Fly to the campus, or to one of the viewpoints over the city. */
  function flyTo(target: 'campus' | HeroView, preserveShare = false, alreadyPreloaded = false, existingRequestId?: number) {
    pendingBirdStartGen++;
    if (birdFlying) setBirdFlightInternal(false, false);
    if (rideCtrl?.active) stopRideInternal(false, false);
    if (!preserveShare) {
      shareCancelled = true;
      pendingShareLook = null;
      pendingShareFlightId = 0;
    }
    freeEase = null;
    autoOrbitActive = false;
    vantageRequestId++;
    clearTrainFollow();
    clearExploreMotion();
    const hadWorldJump = worldJumpView !== null;
    worldJumpView = null;
    const isNwTarget = target !== 'campus' && isNationwideView(target);
    if (!isNwTarget) warmRegionalOnInteract?.();
    idleCamera.pause();
    if (!alreadyPreloaded) {
      abortActiveNav();
      if (waitingForGround) { waitingForGround = false; opts.onAreaLoading?.(false); }
    }
    const request = existingRequestId ?? ++flightRequest;
    if (preserveShare && pendingShareLook) pendingShareFlightId = request;

    const performNationwideTeleport = (nwTarget: HeroView, nw: NationwideBundle | null) => {
      const destV: ViewDef = VIEWS[nwTarget];
      const destPt = destV.orbit?.center ?? destV.ref;
      freeRoll = 0;
      camera.up.set(0, 1, 0);
      spaceMouse.zero();
      resetNavlibMotion();
      recenterPending = false;
      if (exploring) { exploring = false; clearKeys(); el.removeAttribute('tabindex'); opts.onExplore?.(false); labels?.invalidateLayout(); }
      if (preserveShare && pendingShareLook) {
        zoom.set(pendingShareLook.z);
        rotation.state.yaw = pendingShareLook.y;
        rotation.state.pitch = pendingShareLook.p;
        rotation.state.vx = 0;
        rotation.state.vy = 0;
        pendingShareLook = null;
        pendingShareFlightId = 0;
      } else {
        zoom.reset();
        resetLook();
      }
      updateZoom();
      cancelTerrainRecenter?.();
      cancelTreePlanting?.();
      view = nwTarget;
      VIEW = currentView(nwTarget);
      eye.copy(eyeOf(VIEW));
      flight = null;
      orbitLift = null;
      nwEyeReseating = false;
      mode = 'city';
      env.uHighlight.value = 0;
      updateRenderOrigin(renderOrigin, destPt.x, destPt.z);
      syncRenderOriginGroups();
      setNearPlane(cityNearForView(VIEW, renderOrigin.inKansai));
      labels?.filter(null);
      waterReflection.invalidate();
      adaptiveQuality.holdSettle(3.0);
      nw?.landmarks.update(destPt.x, destPt.z, renderOrigin, unifiedGroundAt, eye.y);
      nw?.airports.update(destPt.x, destPt.z, renderOrigin, unifiedGroundAt, clock, null, sampleUnifiedGround);
      shadow.setRegion(shadowRegion(VIEW, eye));
      shadow.invalidate(true);
      cloudHistory.invalidate();
      cloudBlur.invalidate();
      post.invalidateTaa();
      mustPaint = true;
      opts.onMode?.('city', false);
      opts.onMode?.('city', true);
      notifyDestinationVisible(nwTarget);
      labels?.invalidateLayout();
    };

    if (isNwTarget) {
      const destV: ViewDef = VIEWS[target];
      const destPt = destV.orbit?.center ?? destV.ref;
      const nwPlan = planNationwideFlyTo({
        fromX: camWorldPos.x,
        fromZ: camWorldPos.z,
        destX: destPt.x,
        destZ: destPt.z,
        hasNationwide: Boolean(nationwide),
        isNationwideTarget: true,
        alreadyPreloaded,
      });
      if (nwPlan.needsPreload || (nationwide && !nwWarmupComplete)) {
        const navSignal = beginNavAbort();
        waitingForGround = true;
        opts.onAreaLoading?.(true);
        void (async () => {
          try {
            const nw = await ensureNationwide();
            if (!nw || request !== flightRequest || (preserveShare && shareCancelled) || navSignal.aborted) return;
            const nwBudget = getNationwideBudget();
            const rawFwdX = destV.orbit
              ? destV.orbit.center.x - destV.eye.x
              : Math.sin(destV.bearing * RAD);
            const rawFwdZ = destV.orbit
              ? destV.orbit.center.z - destV.eye.z
              : -Math.cos(destV.bearing * RAD);
            const rawFwdLen = Math.hypot(rawFwdX, rawFwdZ) || 1;
            const fwdX = rawFwdX / rawFwdLen;
            const fwdZ = rawFwdZ / rawFwdLen;
            // Preload DEM terrain AND shader warmup in parallel so unifiedGroundAt returns real elevation
            // and nationwide meshes are immediately visible when the loading curtain clears.
            await Promise.all([
              nw.ground.preloadArea(destPt.x, destPt.z, 18000, 4200, nwBudget, fwdX, fwdZ, navSignal),
              awaitNationwideWarmup(nw),
            ]);
            if (request !== flightRequest || (preserveShare && shareCancelled) || navSignal.aborted) return;
            await nw.city.preloadArea(destPt.x, destPt.z, 2400, unifiedGroundAt, nwBudget, navSignal);
            if (request !== flightRequest || (preserveShare && shareCancelled) || navSignal.aborted) return;
            waitingForGround = false;
            opts.onAreaLoading?.(false);
            if (nwPlan.transition === 'teleport' || opts.reducedMotion) {
              performNationwideTeleport(target, nw);
              return;
            }
            // Non-recursive continuation for the 25-60 km band: alreadyPreloaded = true skips preload forever.
            flyTo(target, preserveShare, true, request);
          } catch (error) {
            console.warn('Nationwide navigation preload failed', error);
          } finally {
            if (request === flightRequest && waitingForGround) {
              waitingForGround = false;
              opts.onAreaLoading?.(false);
            }
          }
        })();
        return;
      }
      if (nwPlan.transition === 'teleport' || opts.reducedMotion) {
        performNationwideTeleport(target, nationwide);
        return;
      }
    }
    const needsRegional = needsRegionalGround(target);
    if (needsRegional && !alreadyPreloaded && ensureRegionalGround) {
      const destV: ViewDef = VIEWS[target as HeroView];
      const destPt = destV.orbit?.center ?? destV.ref;
      const destEye = destV.eye;
      const needsPatchPreload =
        !regional ||
        (!isPointInKyotoTerrain(destPt.x, destPt.z) && !regional.isPatchMounted(destPt.x, destPt.z)) ||
        (!isPointInKyotoTerrain(destEye.x, destEye.z) && !regional.isPatchMounted(destEye.x, destEye.z));
      if (needsPatchPreload) {
        waitingForGround = true;
        opts.onAreaLoading?.(true);
        void (async () => {
          try {
            if (!regional) await ensureRegionalGround();
            if (request !== flightRequest || (preserveShare && shareCancelled)) return;
            const rawFwdX = destV.orbit ? destV.orbit.center.x - destV.eye.x : Math.sin(destV.bearing * RAD);
            const rawFwdZ = destV.orbit ? destV.orbit.center.z - destV.eye.z : -Math.cos(destV.bearing * RAD);
            const rawFwdLen = Math.hypot(rawFwdX, rawFwdZ) || 1;
            const estY = (regional?.ground(destEye.x, destEye.z) ?? 80) + (destV.above ?? 180);
            await preloadRegionalDestination(
              destEye.x,
              destEye.z,
              estY,
              destPt.x,
              destPt.z,
              rawFwdX / rawFwdLen,
              rawFwdZ / rawFwdLen,
              () => request === flightRequest && !(preserveShare && shareCancelled),
            );
            if (request !== flightRequest || (preserveShare && shareCancelled)) return;
            waitingForGround = false;
            opts.onAreaLoading?.(false);
            if (regional) flyTo(target, preserveShare, true, request);
          } catch (error) {
            console.warn('Regional ground preload failed', error);
          } finally {
            if (request === flightRequest && waitingForGround) {
              waitingForGround = false;
              opts.onAreaLoading?.(false);
            }
          }
        })();
        return;
      }
    }
    freeRoll = 0;
    camera.up.set(0, 1, 0);
    spaceMouse.zero();
    resetNavlibMotion();
    recenterPending = false;
    const keepingShare = preserveShare || (pendingShareFlightId !== 0 && pendingShareFlightId === request);
    const fromExplorer=exploring?{pos:camera.position.clone(),target:lastTarget.clone()}:null;
    if(exploring){exploring=false;clearKeys();el.removeAttribute('tabindex');opts.onExplore?.(false);labels?.invalidateLayout();}
    if (keepingShare && pendingShareLook) {
      zoom.set(pendingShareLook.z);
    } else {
      zoom.reset();
    }
    updateZoom();
    const to: HeroMode = target === 'campus' ? 'campus' : 'city';
    const nextView = target === 'campus' ? view : target;
    const destination=currentView(nextView);
    const destCenter=target==='campus'?CAMPUS_CENTER:landscapeCenter(destination);
    const farJump=Math.hypot(destCenter.x-camera.position.x,destCenter.z-camera.position.z)>=4000;
    // Prefetch the destination silently immediately, but wait until the mid-flight arc to unload
    // the departure region on long jumps so the nearby view stays crisp as the camera lifts off.
    if(target==='campus')ensureCampusModel?.();
    else {
      prefetchCityRegion?.(destCenter,nextView);
      promoteViewStreaming?.(destination, destCenter);
    }
    if(opts.reducedMotion || !farJump)ensureCityRegion?.(destCenter);
    if (!fromExplorer && !flight && !hadWorldJump && mode === to && (to === 'campus' || nextView === view)) {
      if (keepingShare && pendingShareLook) {
        rotation.state.yaw = pendingShareLook.y;
        rotation.state.pitch = pendingShareLook.p;
        rotation.state.vx = 0;
        rotation.state.vy = 0;
        pendingShareLook = null;
        pendingShareFlightId = 0;
        mustPaint = true;
      } else {
        resetLook();
      }
      opts.onMode?.(to,false);
      opts.onMode?.(to,true);
      notifyDestinationVisible(target);
      labels?.invalidateLayout();
      return;
    }
    cancelTerrainRecenter?.();
    cancelTreePlanting?.();
    const blank = () => ({ pos: new THREE.Vector3(), target: new THREE.Vector3() });
    const from = fromExplorer ?? (flight ? { pos: camera.position.clone(), target: lastTarget.clone() } : mode === 'city' ? cityPose(blank()) : campusPose(blank()));
    if (keepingShare && pendingShareLook) {
      rotation.state.yaw = pendingShareLook.y;
      rotation.state.pitch = pendingShareLook.p;
      rotation.state.vx = 0;
      rotation.state.vy = 0;
    } else {
      resetLook();
    }
    const seconds = opts.flightSeconds ?? 5;
    const viewChanged = nextView !== view || hadWorldJump;
    const locationChanged = viewChanged || mode !== to || !!flight || !!fromExplorer;
    if (viewChanged) {
      view = nextView;
      VIEW = destination;
      eye.copy(eyeOf(VIEW));
      ensureRegionalPhoto?.(view);
    }
    setNearPlane(to === 'campus' ? DEFAULT_NEAR : cityNearForView(VIEW, inKansaiTerrainBox(destCenter.x, destCenter.z)));
    const region =
      to === 'campus'
        ? new THREE.Box3(new THREE.Vector3(campus.x - 700, 0, campus.z - 700), new THREE.Vector3(campus.x + 700, 200, campus.z + 700))
        : shadowRegion(VIEW, eye);
    shadow.setRegion(region);
    labels?.filter(to === 'campus' ? ['kuas', 'arashiyama', 'atago', 'nijo', 'tower', 'kinkaku'] : null);

    if (opts.reducedMotion || (!renderOrigin.inKansai && Math.hypot(destCenter.x - camWorldPos.x, destCenter.z - camWorldPos.z) > 80000)) {
      // Cut straight to the destination under reduced motion or on cross-Japan returns (>80 km).
      if (locationChanged) {
        const center = to === 'campus' ? CAMPUS_CENTER : landscapeCenter(VIEW);
        updateRenderOrigin(renderOrigin, center.x, center.z);
        syncRenderOriginGroups();
        setNearPlane(cityNearForView(VIEW, renderOrigin.inKansai));
        if (renderOrigin.inKansai && !nearNationwideEdge(center.x, center.z) && nationwide) {
          nationwide.city.drainForKansai();
        }
        terrainRecenter?.(center);
        plantTreesAsync?.(center, VIEW.bearing);
        shadow.setRegion(region);
        shadow.invalidate(true);
        cloudHistory.invalidate();
        cloudBlur.invalidate();
        post.invalidateTaa();
      }
      flight = null;
      mode = to;
      pendingShareLook = null;
      pendingShareFlightId = 0;
      post.invalidateTaa();
      mustPaint = true;
      env.uHighlight.value = to === 'campus' ? 1 : 0;
      opts.onMode?.(to, false);
      opts.onMode?.(to, true);
      notifyDestinationVisible(target);
      labels?.invalidateLayout();
      return;
    }

    const end = to === 'city' ? cityPose(blank()) : campusPose(blank());
    const p0 = from.pos;
    const p3 = end.pos;
    flight = {
      to,
      t: 0,
      dur: seconds,
      fromHighlight: env.uHighlight.value,
      p0,
      t0: from.target,
      p1: new THREE.Vector3(),
      p2: new THREE.Vector3(),
      p3,
      destCenter,
      regrow: locationChanged,
    };
    shapeFlightArc(flight);
    opts.onMode?.(to, false);
    labels?.invalidateLayout();
  }

  /** Warm caches for an upcoming destination without moving the camera or changing what is on screen. */
  function prefetchView(target: 'campus' | HeroView) {
    if (target !== 'campus' && isNationwideView(target)) {
      cancelPrefetch();
      const myGen = prefetchGen;
      const ctrl = new AbortController();
      prefetchAbort = ctrl;
      const signal = ctrl.signal;
      const destV: ViewDef = VIEWS[target];
      const destPt = destV.orbit?.center ?? destV.ref;
      const rawFwdX = destV.orbit ? destV.orbit.center.x - destV.eye.x : Math.sin(destV.bearing * RAD);
      const rawFwdZ = destV.orbit ? destV.orbit.center.z - destV.eye.z : -Math.cos(destV.bearing * RAD);
      const rawFwdLen = Math.hypot(rawFwdX, rawFwdZ) || 1;
      void ensureNationwide().then((nw) => {
        if (!nw || pageHidden || signal.aborted || myGen !== prefetchGen) return;
        const nwBudget = getNationwideBudget();
        void nw.ground
          .preloadArea(destPt.x, destPt.z, 14000, 4000, nwBudget, rawFwdX / rawFwdLen, rawFwdZ / rawFwdLen, signal)
          .then(() => {
            if (!pageHidden && !signal.aborted && myGen === prefetchGen) {
              return nw.city.preloadArea(destPt.x, destPt.z, 2000, unifiedGroundAt, nwBudget, signal);
            }
          })
          .catch(() => {});
      });
      return;
    }
    if (needsRegionalGround(target) && !regional && ensureRegionalGround) {
      void ensureRegionalGround().catch(() => {});
    }
    if (target === 'campus') {
      ensureCampusModel?.();
      terrainPrefetch?.(CAMPUS_CENTER);
      return;
    }
    const destination = currentView(target);
    const destCenter = landscapeCenter(destination);
    prefetchCityRegion?.(destCenter, target);
    prefetchRegionalPhoto?.(target);
    terrainPrefetch?.(destCenter);
  }

  /** Instant, curtain-ready cut to a viewpoint with regional/terrain preloading (used by Cinema Tour). */
  async function cutTo(target: 'campus' | HeroView, lookOpts?: { yaw?: number; pitch?: number }): Promise<boolean> {
    const cutStartMs = performance.now();
    if (birdFlying) setBirdFlightInternal(false, false);
    if (rideCtrl?.active) stopRideInternal(false, false);
    shareCancelled = true;
    pendingShareLook = null;
    pendingShareFlightId = 0;
    freeEase = null;
    vantageRequestId++;
    clearTrainFollow();
    panVel.vx = 0;
    panVel.vz = 0;
    const isNwCut = target !== 'campus' && isNationwideView(target);
    if (!isNwCut) warmRegionalOnInteract?.();
    idleCamera.pause();
    abortActiveNav();
    if (waitingForGround) { waitingForGround = false; opts.onAreaLoading?.(false); }
    const request = ++flightRequest;
    if (isNwCut) {
      const destV: ViewDef = VIEWS[target];
      const destPt = destV.orbit?.center ?? destV.ref;
      const navSignal = beginNavAbort();
      waitingForGround = true;
      opts.onAreaLoading?.(true);
      try {
        const nw = await ensureNationwide();
        if (!nw || request !== flightRequest || navSignal.aborted) return false;
        const nwBudget = getNationwideBudget();
        const rawFwdX = destV.orbit ? destV.orbit.center.x - destV.eye.x : Math.sin(destV.bearing * RAD);
        const rawFwdZ = destV.orbit ? destV.orbit.center.z - destV.eye.z : -Math.cos(destV.bearing * RAD);
        const rawFwdLen = Math.hypot(rawFwdX, rawFwdZ) || 1;
        await Promise.all([
          nw.ground.preloadArea(destPt.x, destPt.z, 18000, 4200, nwBudget, rawFwdX / rawFwdLen, rawFwdZ / rawFwdLen, navSignal),
          awaitNationwideWarmup(nw),
        ]);
        if (request !== flightRequest || navSignal.aborted) return false;
        await nw.city.preloadArea(destPt.x, destPt.z, 2400, unifiedGroundAt, nwBudget, navSignal);
        if (request !== flightRequest || navSignal.aborted) return false;
        updateRenderOrigin(renderOrigin, destPt.x, destPt.z);
        syncRenderOriginGroups();
        setNearPlane(cityNearForView(currentView(target), renderOrigin.inKansai));
        adaptiveQuality.holdSettle(3.0);
        nw.landmarks.update(destPt.x, destPt.z, renderOrigin, unifiedGroundAt, eyeOf(currentView(target)).y);
        nw.airports.update(destPt.x, destPt.z, renderOrigin, unifiedGroundAt, clock, null, sampleUnifiedGround);
      } finally {
        if (request === flightRequest) {
          waitingForGround = false;
          opts.onAreaLoading?.(false);
        }
      }
    }
    if (needsRegionalGround(target) && ensureRegionalGround) {
      const destV: ViewDef = VIEWS[target as HeroView];
      const destPt = destV.orbit?.center ?? destV.ref;
      const destEye = destV.eye;
      const needsPatchPreload =
        !regional ||
        (!isPointInKyotoTerrain(destPt.x, destPt.z) && !regional.isPatchMounted(destPt.x, destPt.z)) ||
        (!isPointInKyotoTerrain(destEye.x, destEye.z) && !regional.isPatchMounted(destEye.x, destEye.z));
      if (needsPatchPreload) {
        waitingForGround = true;
        opts.onAreaLoading?.(true);
        try {
          if (!regional) await ensureRegionalGround();
          if (request !== flightRequest || !regional) return false;
          const rawFwdX = destV.orbit ? destV.orbit.center.x - destV.eye.x : Math.sin(destV.bearing * RAD);
          const rawFwdZ = destV.orbit ? destV.orbit.center.z - destV.eye.z : -Math.cos(destV.bearing * RAD);
          const rawFwdLen = Math.hypot(rawFwdX, rawFwdZ) || 1;
          const estY = regional.ground(destEye.x, destEye.z) + (destV.above ?? 180);
          await preloadRegionalDestination(
            destEye.x,
            destEye.z,
            estY,
            destPt.x,
            destPt.z,
            rawFwdX / rawFwdLen,
            rawFwdZ / rawFwdLen,
            () => request === flightRequest,
          );
        } catch {
          return false;
        } finally {
          if (request === flightRequest) {
            waitingForGround = false;
            opts.onAreaLoading?.(false);
          }
        }
        if (request !== flightRequest || !regional) return false;
      }
    }
    freeRoll = 0;
    camera.up.set(0, 1, 0);
    spaceMouse.zero();
    resetNavlibMotion();
    recenterPending = false;
    if (exploring) {
      exploring = false;
      clearKeys();
      el.removeAttribute('tabindex');
      opts.onExplore?.(false);
      labels?.invalidateLayout();
    }
    zoom.reset();
    updateZoom();
    cancelTerrainRecenter?.();
    cancelTreePlanting?.();
    const hadWorldJump = worldJumpView !== null;
    worldJumpView = null;
    const to: HeroMode = target === 'campus' ? 'campus' : 'city';
    const nextView = target === 'campus' ? view : target;
    const destination = currentView(nextView);
    const destCenter = to === 'campus' ? CAMPUS_CENTER : landscapeCenter(destination);
    let regionReady: Promise<void> = Promise.resolve();
    if (to === 'campus') ensureCampusModel?.();
    else {
      prefetchCityRegion?.(destCenter, nextView);
      promoteViewStreaming?.(destination, destCenter);
      regionReady = ensureCityRegion?.(destCenter) ?? Promise.resolve();
    }
    let regionalPhotoReady: Promise<unknown> = Promise.resolve();
    if (nextView !== view || hadWorldJump) {
      view = nextView;
      VIEW = destination;
      eye.copy(eyeOf(VIEW));
      regionalPhotoReady = ensureRegionalPhoto?.(view) ?? Promise.resolve();
    }
    flight = null;
    orbitLift = null;
    nwEyeReseating = false;
    mode = to;
    if (!isNwCut && !renderOrigin.inKansai) {
      updateRenderOrigin(renderOrigin, destCenter.x, destCenter.z);
      syncRenderOriginGroups();
    }
    setNearPlane(to === 'campus' ? DEFAULT_NEAR : cityNearForView(VIEW, renderOrigin.inKansai));
    rotation.state.yaw = lookOpts?.yaw ?? 0;
    rotation.state.pitch = lookOpts?.pitch ?? 0;
    rotation.state.vx = 0;
    rotation.state.vy = 0;
    env.uHighlight.value = to === 'campus' ? 1 : 0;
    const region =
      to === 'campus'
        ? new THREE.Box3(new THREE.Vector3(campus.x - 700, 0, campus.z - 700), new THREE.Vector3(campus.x + 700, 200, campus.z + 700))
        : shadowRegion(VIEW, eye);
    shadow.setRegion(region);
    const withTimeout = async (promise: Promise<unknown>, ms: number) => {
      if (ms <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          promise.catch(() => {}),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    const terrainTreesWait = withTimeout(
      Promise.all([
        terrainRecenter?.(destCenter) ?? Promise.resolve(),
        plantTreesAsync?.(destCenter, VIEW.bearing) ?? Promise.resolve(),
      ]),
      650,
    );
    const regionBudgetMs = Math.max(0, Math.min(3000, 3500 - (performance.now() - cutStartMs)));
    const regionWait = withTimeout(
      Promise.all([regionReady.catch(() => {}), regionalPhotoReady.catch(() => {})]),
      regionBudgetMs,
    );
    await Promise.all([terrainTreesWait, regionWait]);
    if (request !== flightRequest) return false;
    shadow.invalidate();
    cloudHistory.invalidate();
    cloudBlur.invalidate();
    post.invalidateTaa();
    waterReflection.invalidate();
    labels?.filter(to === 'campus' ? ['kuas', 'arashiyama', 'atago', 'nijo', 'tower', 'kinkaku'] : null);
    mustPaint = true;
    opts.onMode?.(to, false);
    opts.onMode?.(to, true);
    notifyDestinationVisible(target);
    labels?.invalidateLayout();
    opts.onBuilt?.();
    return true;
  }

  function cancelPendingCut() {
    ++flightRequest;
    abortActiveNav();
    if (waitingForGround) {
      waitingForGround = false;
      opts.onAreaLoading?.(false);
    }
  }

  const lastTarget = new THREE.Vector3();
  const bez = new THREE.Vector3();
  function placeCamera(dt: number) {
    rotation.step(dt, opts.reducedMotion ?? false);
    const now = performance.now();
    const frameSeconds = (now - lastInput) / 1000;
    lastInput = now;
    const inputDt = Math.min(.1, frameSeconds);
    const driverConnected = navlib.isConnected();
    let sm: SpaceMousePollResult;
    if (driverConnected) {
      if (navlibMoving) {
        navlibLastFrameTime = now;
        navlib.sendFrame(now);
        mustPaint = true;
      } else if (capMagnitude(navlibCap) > 0) {
        const decay = Math.exp(-10 * inputDt);
        for (const k of Object.keys(navlibCap) as (keyof SpaceMouseCap)[]) {
          const next = navlibCap[k] * decay;
          navlibCap[k] = Math.abs(next) < 1e-4 ? 0 : next;
        }
        mustPaint = true;
      }
      sm = {
        cap: zeroCap(),
        rawCap: zeroCap(),
        active: navlibMoving,
        rawActive: navlibMoving,
      };
    } else {
      sm = spaceMouse.poll(inputDt, {
        dominant: spaceMouseSettings.dominant,
        reducedMotion: opts.reducedMotion ?? false,
        now,
      });
    }
    if (sm.rawActive || sm.active) mustPaint = true;
    const gp = gamepadInput.poll();
    lastGamepadActive = gp.active;
    if (gp.active) mustPaint = true;
    const introOpen = typeof document !== 'undefined' && document.documentElement.classList.contains('hero-intro-open');
    if ((sm.rawActive || gp.active) && !exploring && !birdFlying && !rideCtrl?.active && !cinemaActive && !introOpen && !activeStratArc) {
      setExploringInternal(true, false, false);
    }
    const focus = document.activeElement;
    // Only a keyboard visit to a pin holds the camera; a mouse brushing past one must not.
    const readingPin = focus && labels?.layer.contains(focus) && focus.matches(':focus-visible');
    const worldStepDt = worldFrozen ? 0 : inputDt;
    if (frameSeconds > 1 || opts.reducedMotion || opts.cameraPaused || worldFrozen || flight || activeStratArc || waitingForGround || exploring || birdFlying || rideCtrl?.active || heldPointers.size || readingPin ||
        introOpen) {
      idleCamera.pause();
    } else if (autoOrbitActive && (mode === 'campus' || !!VIEW.orbit)) {
      lookDrag.yaw += 6.5 * inputDt;
    } else {
      // The animation clock caps long frames; camera speed follows real time while the scene is visible.
      idleCamera.step(frameSeconds, lookDrag, mode === 'campus' ? undefined : VIEW.sweep, cinemaActive || autoOrbitActive);
    }
    if (!birdFlying && birdFovResidual > 0.005) {
      birdFovResidual = opts.reducedMotion ? 0 : birdFovResidual * Math.exp(-8 * inputDt);
      if (birdFovResidual < 0.01) birdFovResidual = 0;
      updateZoom();
      mustPaint = true;
    }
    if (!birdFlying && !activeStratArc && (birdWindStreaks > 0.002 || birdCloudVeil > 0.002)) {
      const decay = opts.reducedMotion ? 0 : Math.exp(-7 * inputDt);
      birdWindStreaks = birdWindStreaks * decay < 0.004 ? 0 : birdWindStreaks * decay;
      birdCloudVeil = birdCloudVeil * decay < 0.004 ? 0 : birdCloudVeil * decay;
      post.windStreaks.value = birdWindStreaks;
      post.cloudVeil.value = birdCloudVeil;
      mustPaint = true;
    }
    if (!birdFlying && env.uWaterWakeActive.value > 0) {
      waterWake.reset();
    }
    if (!birdFlying && flightOrbitInertia.active) {
      resetFlightOrbitInertia(flightOrbitInertia);
    } else if (birdFlying && !flightOrbitDrag && !flightPinching && flightOrbitInertia.active) {
      stepFlightOrbitInertia(flightOrbitInertia, inputDt, Boolean(opts.reducedMotion), flightOrbitInertiaOut);
      if (Math.abs(flightOrbitInertiaOut.dx) > 1e-4 || Math.abs(flightOrbitInertiaOut.dy) > 1e-4) {
        applyFlightCameraOrbitDelta(flightOrbitInertiaOut.dx, flightOrbitInertiaOut.dy, true);
      }
    }
    if (activeStratArc) {
      orbitLift = null;
      nwEyeReseating = false;
      if (!activeStratArc.holding) {
        activeStratArc.elapsedSec += Math.min(0.05, Math.max(0, dt));
      }
      const s = sampleStratosphericArc(activeStratArc.arc, activeStratArc.elapsedSec, activeStratArc.sample);
      camera.position.set(s.x, s.y, s.z);
      lastTarget.set(s.lookX, s.lookY, s.lookZ);
      camera.up.set(0, 1, 0);
      updateRenderOrigin(renderOrigin, s.x, s.z);
      syncRenderOriginGroups();
      stratEarth?.syncOrigin(renderOrigin);
      setNearPlane(Math.max(DEFAULT_NEAR, Math.min(80, s.altitudeM * 0.008)));
      stratFovBoostDeg = opts.reducedMotion || activeStratArc.holding ? 0 : s.fovBoostDeg;
      if (Math.abs(camera.fov - desiredCameraFov()) > 0.005) updateZoom();
      if (opts.reducedMotion || activeStratArc.holding) {
        birdWindStreaks = 0;
        post.windStreaks.value = 0;
      } else {
        speedLineInput.reducedMotion = false;
        speedLineInput.qualityTier = adaptiveQuality.tier;
        speedLineInput.stratosphericIntensity = s.speedLineIntensity;
        speedLineInput.vehicle = 'none';
        const targetStreaks = computeUnifiedSpeedLines(speedLineInput);
        birdWindStreaks += (targetStreaks - birdWindStreaks) * (1 - Math.exp(-9 * inputDt));
        if (birdWindStreaks < 0.003 && targetStreaks === 0) birdWindStreaks = 0;
        post.windStreaks.value = birdWindStreaks;
      }
      if (s.done || activeStratArc.holding) {
        const enteringHold = !activeStratArc.holding;
        activeStratArc.holding = true;
        if (!activeStratArc.hudCleared) {
          activeStratArc.hudCleared = true;
          opts.onStratosphericTravel?.(null);
        }
        if (!activeStratArc.resolved) {
          activeStratArc.resolved = true;
          activeStratArc.resolve();
        }
        if (activeStratArc.preloadDone) {
          finishStratArc(false);
          updateZoom();
          mustPaint = true;
        } else if (enteringHold) {
          mustPaint = true;
        }
      } else {
        stratStatusOut.active = true;
        stratStatusOut.phase = s.phase;
        stratStatusOut.progress = s.progress;
        stratStatusOut.remainingKm = s.remainingKm;
        stratStatusOut.altitudeM = s.altitudeM;
        stratStatusOut.labelJa = activeStratArc.arc.labelJa;
        stratStatusOut.labelEn = activeStratArc.arc.labelEn;
        opts.onStratosphericTravel?.(stratStatusOut);
        mustPaint = true;
      }
    } else if (rideCtrl?.active && rideSession) {
      orbitLift = null;
      nwEyeReseating = false;
      camera.up.set(0, 1, 0);
      const g = groundAt ?? (() => 40);
      const lookYaw = THREE.MathUtils.clamp(lookDrag.yaw, -110, 110);
      const lookPitch = THREE.MathUtils.clamp(lookDrag.pitch, -55, 65);
      const { pose, snapshot } = rideCtrl.step(
        rideSession,
        worldFrozen ? 0 : dt,
        lookYaw,
        lookPitch,
        g,
        Boolean(opts.reducedMotion || worldFrozen),
      );
      camera.position.set(pose.pos.x, pose.pos.y, pose.pos.z);
      lastTarget.set(pose.target.x, pose.target.y, pose.target.z);
      followForest?.(camera.position, pose.headingDeg);
      if (now >= nextRideAreaCheck) {
        ensureCityRegion?.(camera.position, pose.headingDeg);
        ensureNearbyRegionalPhotos?.(camera.position);
        nextRideAreaCheck = now + 250;
      }
      if (rideRecenterAt.distanceTo(camera.position) > 500) {
        rideRecenterAt.copy(camera.position);
        terrainRecenter?.(camera.position, true);
        prefetchCityRegion?.({
          x: camera.position.x + Math.sin(pose.headingDeg * RAD) * 1200,
          z: camera.position.z - Math.cos(pose.headingDeg * RAD) * 1200,
        });
        shadow.setRegion(shadowRegion(VIEW, camera.position, true));
      }
      emitRideState(snapshot);
    } else if (birdFlying && flightVehicle === 'airliner' && airlinerState && airlinerChase && airlinerMod) {
      orbitLift = null;
      nwEyeReseating = false;
      const pressed = (...codes: string[]) => (codes.some((code) => keys.has(code)) ? 1 : 0);
      const gpPitchY = gamepadInvertY ? gp.axes.ly : -gp.axes.ly;
      const steerX = THREE.MathUtils.clamp(
        pressed('KeyD', 'ArrowRight') - pressed('KeyA', 'ArrowLeft') + (birdPointerSteer?.steerX ?? 0) + gp.axes.lx,
        -1,
        1,
      );
      const steerY = THREE.MathUtils.clamp(
        pressed('KeyS', 'ArrowDown') - pressed('KeyW', 'ArrowUp') + (birdPointerSteer?.steerY ?? 0) + gpPitchY,
        -1,
        1,
      );
      const throttleUp = Boolean(pressed('ShiftLeft', 'ShiftRight', 'Space', 'KeyE')) || birdTouchBoost || gp.axes.rt > 0.22 || gp.held.a;
      const throttleDown = Boolean(pressed('KeyQ')) || gp.axes.lt > 0.22;
      const brake = Boolean(pressed('KeyB', 'KeyX')) || birdTouchBrake || gp.held.b;
      if (gp.pressed.a) birdTakeoffQueued = true;
      if (gp.pressed.lb && !airlinerReplayActive) {
        airlinerState.flaps = airlinerState.flaps === 0 ? 15 : airlinerState.flaps === 15 ? 30 : 0;
        heroAudio.playFlapChange(airlinerState.flaps);
        emitFlightHud(true);
      }
      if (gp.pressed.rb && !airlinerReplayActive && airlinerState.phase === 'flying') {
        airlinerState.gearDown = !airlinerState.gearDown;
        heroAudio.playGearToggle(airlinerState.gearDown);
        emitFlightHud(true);
      }
      if (gp.pressed.y) {
        applyAirlinerCameraSwitch(airlinerMod.nextAirlinerCameraMode(airlinerState.cameraMode));
      }
      if (Math.abs(gp.axes.rx) > 0.01 || Math.abs(gp.axes.ry) > 0.01) {
        applyFlightCameraGamepadOrbit(gp.axes.rx * 115 * inputDt, gp.axes.ry * 75 * inputDt);
      }
      const reduced = Boolean(opts.reducedMotion);

      const prevAirlinerPhase = airlinerState.phase;
      const prevAirlinerTd = airlinerState.touchdown;
      if (birdTakeoffQueued && !airlinerReplayActive) {
        birdTakeoffQueued = false;
        if (airlinerState.phase === 'stopped' || airlinerState.phase === 'rollout') {
          airlinerMod.beginAirlinerTakeoff(airlinerState, groundAt ?? (() => 12), { groundLoaded: isGroundLoaded });
          heroAudio.playModeChime('takeoff');
        }
      } else if (airlinerReplayActive) {
        birdTakeoffQueued = false;
      }

      const rawCloud = estimateCloudDensityAt(
        airlinerState,
        clouds.weather,
        [clouds.uniforms.uWind.value.x, clouds.uniforms.uWind.value.y],
      );
      const targetVeil = reduced ? 0 : rawCloud;
      const veilRate = targetVeil > birdCloudVeil ? 3.2 : 2.2;
      birdCloudVeil += (targetVeil - birdCloudVeil) * (1 - Math.exp(-veilRate * inputDt));
      if (birdCloudVeil < 0.003 && targetVeil === 0) birdCloudVeil = 0;

      let rigAnimDt = worldStepDt;
      if (airlinerReplayActive && airlinerReplayRecorder) {
        const range = airlinerReplayRecorder.getRange();
        const prevReplayT = airlinerReplayTime;
        let looped = false;
        if (!airlinerReplayPaused && !worldFrozen && range.durationSec > 0) {
          airlinerReplayTime += inputDt * airlinerReplaySpeed;
          if (airlinerReplayTime > range.endTime) {
            airlinerReplayTime = range.startTime;
            looped = true;
          }
        }
        const sampleRes = airlinerReplayRecorder.sampleAt(
          airlinerReplayTime,
          airlinerState,
          !looped && airlinerReplayTime >= prevReplayT ? prevReplayT : undefined,
        );
        if (looped) post.invalidateTaa();
        if (sampleRes.crossedTouchdown && sampleRes.touchdown) {
          heroAudio.playTouchdown(sampleRes.touchdown.grade, sampleRes.touchdown.sinkMps, sampleRes.touchdown.gearWasDown);
        }
        if (sampleRes.crossedNoseTouchdown) {
          heroAudio.playNoseTouchdown(airlinerState.speed);
        }
        airlinerLastGuidance = airlinerMod.findBestRunwayGuidance(
          airlinerState,
          groundAt ?? (() => 12),
          airlinerState.activeRunwayId,
          { groundLoaded: isGroundLoaded },
        );
        rigAnimDt = (airlinerReplayPaused || worldFrozen) ? 0 : inputDt * airlinerReplaySpeed;
      } else {
        const stepRes = airlinerMod.stepAirlinerFlight(
          airlinerState,
          {
            steerX,
            steerY,
            throttleUp,
            throttleDown,
            brake,
            assist: airlinerAssist,
            cruiseWarp: airlinerCruiseWarp,
            weatherRain: currentAtmo.rainIntensity,
            weatherSnow: currentAtmo.snowIntensity,
            cloudVeil: birdCloudVeil,
          },
          worldStepDt,
          birdSurfaceAt,
          groundAt ?? (() => 12),
          travelBounds,
          buildingCollider ?? undefined,
          { groundLoaded: isGroundLoaded },
        );
        airlinerLastGuidance = stepRes.guidance;
        // Skip recording pre-teleport frames while an airport approach jump is streaming
        if (!airlinerLoadingItami) {
          airlinerReplayRecorder?.record(airlinerState, inputDt);
        }

        if (
          airlinerState.justTouchedDown ||
          (airlinerState.touchdown && airlinerState.touchdown !== prevAirlinerTd)
        ) {
          const td = airlinerState.touchdown;
          lastTouchdownRunwayId = airlinerState.activeRunwayId ?? airlinerLastGuidance?.runway.runwayId ?? lastTouchdownRunwayId;
          if (td) heroAudio.playTouchdown(td.grade, td.sinkMps, td.gearWasDown);
        }
        if (airlinerState.justNoseTouchedDown) {
          heroAudio.playNoseTouchdown(airlinerState.speed);
        }
        if (typeof airlinerState.gpwsCalloutM === 'number') {
          heroAudio.playGpwsCallout(airlinerState.gpwsCalloutM);
        }
        if (prevAirlinerPhase === 'rollout' && airlinerState.phase === 'stopped') {
          heroAudio.playModeChime('stopped');
        } else if (prevAirlinerPhase === 'stopped' && airlinerState.phase === 'takeoff') {
          heroAudio.playModeChime('takeoff');
        }
      }

      airlinerMod.stepAirlinerChaseCamera(
        airlinerChase,
        airlinerState,
        inputDt,
        birdSurfaceAt,
        reduced || (airlinerReplayActive && airlinerReplayPaused),
        groundAt ?? (() => 12),
        buildingCollider ?? undefined,
        airlinerLastGuidance,
      );

      setNearPlane(airlinerNearForCamera(airlinerState.cameraMode));
      camera.position.set(airlinerChase.x, airlinerChase.y, airlinerChase.z);
      lastTarget.set(airlinerChase.lookX, airlinerChase.lookY, airlinerChase.lookZ);
      airlinerRig?.update(
        airlinerState,
        rigAnimDt,
        reduced,
        renderOrigin.sx,
        renderOrigin.sy,
        airlinerChase.rollDeg,
        resolveAirlinerCockpitCtx(airlinerState),
      );
      syncAirlinerGroundShadow(airlinerState);

      // Drive live ICAO PAPI lights on the runways from exact airliner world position
      env.uPapiActive.value = 1;
      env.uPapiEye.value.set(airlinerState.x, airlinerState.y, airlinerState.z);
      stepWaterWake(
        airlinerState.x,
        airlinerState.z,
        airlinerState.y,
        airlinerState.speed,
        rigAnimDt,
        !reduced && adaptiveQuality.tier > 0 && airlinerState.phase !== 'stopped',
      );

      if (reduced) {
        birdWindStreaks = 0;
      } else {
        speedLineInput.reducedMotion = false;
        speedLineInput.qualityTier = adaptiveQuality.tier;
        speedLineInput.stratosphericIntensity = 0;
        speedLineInput.vehicle = 'airliner';
        speedLineInput.airliner!.speedMps = airlinerState.speed;
        speedLineInput.airliner!.sinkRateMps = Math.max(0, -airlinerState.vy);
        speedLineInput.airliner!.cruiseWarp = Boolean(airlinerState.cruiseWarp);
        speedLineInput.airliner!.onGround = airlinerState.phase === 'stopped' || airlinerState.phase === 'rollout';
        speedLineInput.airliner!.cockpitView = airlinerState.cameraMode === 'cockpit';
        const airlinerTargetStreaks = computeUnifiedSpeedLines(speedLineInput);
        const airlinerStreakRate = airlinerTargetStreaks > birdWindStreaks ? 6.0 : 5.0;
        birdWindStreaks += (airlinerTargetStreaks - birdWindStreaks) * (1 - Math.exp(-airlinerStreakRate * inputDt));
        if (birdWindStreaks < 0.004 && airlinerTargetStreaks === 0) birdWindStreaks = 0;
      }
      post.windStreaks.value = birdWindStreaks;
      post.cloudVeil.value = birdCloudVeil;

      if (
        typeof airlinerChase.upX === 'number' &&
        typeof airlinerChase.upY === 'number' &&
        typeof airlinerChase.upZ === 'number' &&
        Number.isFinite(airlinerChase.upX) &&
        Number.isFinite(airlinerChase.upY) &&
        Number.isFinite(airlinerChase.upZ)
      ) {
        camera.up.set(airlinerChase.upX, airlinerChase.upY, airlinerChase.upZ);
      } else {
        const lookDx = airlinerChase.lookX - airlinerChase.x;
        const lookDy = airlinerChase.lookY - airlinerChase.y;
        const lookDz = airlinerChase.lookZ - airlinerChase.z;
        const lookLen = Math.hypot(lookDx, lookDy, lookDz) || 1;
        const camYaw = Math.atan2(lookDx / lookLen, -lookDz / lookLen) / RAD;
        const camPitch = Math.asin(THREE.MathUtils.clamp(lookDy / lookLen, -1, 1)) / RAD;
        const up = cameraUpVector(camYaw, camPitch, airlinerChase.rollDeg);
        camera.up.set(up.x, up.y, up.z);
      }
      if (Math.abs(camera.fov - desiredCameraFov()) > 0.005) {
        updateZoom();
      }

      birdPosVec.set(airlinerState.x, airlinerState.y, airlinerState.z);
      const agl = Math.max(12, airlinerState.y - (groundAt ? groundAt(airlinerState.x, airlinerState.z) : 40));
      const airlinerFast = airlinerState.cruiseWarp || airlinerState.speed > 95 || agl > 240;
      followForest?.(birdPosVec, airlinerState.yawDeg, { speed: airlinerState.speed, agl, fastFlight: airlinerFast });
      if (now >= nextAreaCheck) {
        if (Math.hypot(airlinerState.x, airlinerState.z) > 14000) warmRegionalOnInteract?.();
        // Skip heavy street-level CityRegion swaps during fast/high-altitude cruise on both Desktop & Mobile
        // (regional ground + live orthophotos + overview buildings remain smooth without 4096^2 roadField spikes).
        const maxSpeedForRegion = coarse ? 95 : 110;
        const maxAglForRegion = coarse ? 240 : 300;
        if (airlinerState.speed <= maxSpeedForRegion && agl <= maxAglForRegion) {
          ensureCityRegion?.(birdPosVec, airlinerState.yawDeg);
        }
        ensureNearbyRegionalPhotos?.(birdPosVec);
        nextAreaCheck = now + (coarse ? 600 : 350);
      }
      const moved = freeCenter.distanceTo(birdPosVec);
      const threshold = airlinerRecenterThreshold(agl, airlinerState.speed);
      if (moved > threshold && now - lastRecenterAt > 1800) {
        freeCenter.copy(birdPosVec);
        lastRecenterAt = now;
        recenterPending = false;
        if (agl <= 1200) terrainRecenter?.(birdPosVec, true);
        if (airlinerState.speed <= 110 && agl <= 300) {
          prefetchCityRegion?.({
            x: airlinerState.x + Math.sin(airlinerState.yawDeg * RAD) * 1800,
            z: airlinerState.z - Math.cos(airlinerState.yawDeg * RAD) * 1800,
          });
        }
        if (needsFlightShadowShift(birdPosVec)) {
          shadow.setRegion(shadowRegion(VIEW, birdPosVec, true));
        }
      }
      emitFlightHud(airlinerState.justTouchedDown || Boolean(airlinerState.justNoseTouchedDown));
      mustPaint = true;
    } else if (birdFlying && flightVehicle === 'cat' && catState && catChase && catMod) {
      orbitLift = null;
      nwEyeReseating = false;
      env.uPapiActive.value = 0;
      if (env.uWaterWakeActive.value > 0) waterWake.reset();
      const pressed = (...codes: string[]) => (codes.some((code) => keys.has(code)) ? 1 : 0);
      const isTouchDrag = birdPointerSteer?.pointerType === 'touch' || birdPointerSteer?.pointerType === 'pen';
      const kbForward = pressed('KeyW', 'ArrowUp') - pressed('KeyS', 'ArrowDown');
      // On touchscreens, dragging up/down walks forward/backward AND holding Dash advances at sprint speed.
      const touchForward = isTouchDrag
        ? (birdPointerSteer?.steerY ?? 0)
        : (birdTouchBoost && kbForward === 0 ? 1 : 0);
      const forward = THREE.MathUtils.clamp(kbForward + touchForward + gp.axes.ly, -1, 1);
      const turn = THREE.MathUtils.clamp(
        pressed('KeyD', 'ArrowRight') - pressed('KeyA', 'ArrowLeft') + (birdPointerSteer?.steerX ?? 0) + gp.axes.lx,
        -1,
        1,
      );
      const lookPitch = THREE.MathUtils.clamp(
        pressed('KeyE') - pressed('KeyQ') + (!isTouchDrag ? (birdPointerSteer?.steerY ?? 0) : 0) + gp.axes.ry,
        -1,
        1,
      );
      const sprint = Boolean(pressed('ShiftLeft', 'ShiftRight')) || birdTouchBoost || gp.axes.rt > 0.25 || gp.held.rb;
      const jump = birdTakeoffQueued || gp.pressed.a;
      if (gp.pressed.y) {
        catState.cameraMode = catState.cameraMode === 'first-person' ? 'chase' : 'first-person';
        clearFlightPointerState(true);
        post.invalidateTaa();
        heroAudio.playCameraClick();
        emitFlightHud(true);
      }
      if (Math.abs(gp.axes.rx) > 0.01) {
        applyFlightCameraGamepadOrbit(gp.axes.rx * 110 * inputDt, 0);
      }
      birdTakeoffQueued = false;
      const reduced = Boolean(opts.reducedMotion);

      catMod.stepCatWalk(
        catState,
        { forward, turn, lookPitch, sprint, jump, speedMult: birdSpeedMult },
        worldStepDt,
        unifiedGroundAt,
        travelBounds,
        buildingCollider ?? undefined,
        renderOrigin.sx,
        renderOrigin.sy,
      );
      catMod.stepCatChaseCamera(
        catChase,
        catState,
        inputDt,
        unifiedGroundAt,
        reduced,
        buildingCollider ?? undefined,
        renderOrigin.sx,
        renderOrigin.sy,
      );

      setNearPlane(0.28);
      camera.position.set(catChase.x, catChase.y, catChase.z);
      lastTarget.set(catChase.lookX, catChase.lookY, catChase.lookZ);
      camera.up.set(0, 1, 0);
      catRig?.update(catState, worldStepDt, reduced || worldFrozen, renderOrigin.sx, renderOrigin.sy);

      birdWindStreaks *= Math.exp(-8 * inputDt);
      if (birdWindStreaks < 0.004) birdWindStreaks = 0;
      birdCloudVeil *= Math.exp(-6 * inputDt);
      if (birdCloudVeil < 0.003) birdCloudVeil = 0;
      post.windStreaks.value = birdWindStreaks;
      post.cloudVeil.value = birdCloudVeil;
      if (Math.abs(camera.fov - desiredCameraFov()) > 0.005) {
        updateZoom();
      }

      birdPosVec.set(catState.x, catState.y, catState.z);
      if (renderOrigin.inKansai) {
        followForest?.(birdPosVec, catState.yawDeg, { speed: Math.hypot(catState.vx * renderOrigin.sx, catState.vz * renderOrigin.sy), agl: 1, fastFlight: false });
        if (now >= nextAreaCheck) {
          ensureCityRegion?.(birdPosVec, catState.yawDeg);
          ensureNearbyRegionalPhotos?.(birdPosVec);
          nextAreaCheck = now + 500;
        }
      }
      const moved = freeCenter.distanceTo(birdPosVec);
      if (moved > 45 && now - lastRecenterAt > 1200) {
        freeCenter.copy(birdPosVec);
        lastRecenterAt = now;
        recenterPending = false;
        if (renderOrigin.inKansai) terrainRecenter?.(birdPosVec, true);
        if (needsFlightShadowShift(birdPosVec)) {
          shadow.setRegion(shadowRegion(VIEW, birdPosVec, true));
        }
      }
      emitFlightHud(false);
      mustPaint = true;
    } else if (birdFlying && flightVehicle === 'car' && driveState && driveChase && driveMod) {
      orbitLift = null;
      nwEyeReseating = false;
      env.uPapiActive.value = 0;
      if (env.uWaterWakeActive.value > 0) waterWake.reset();
      const pressed = (...codes: string[]) => (codes.some((code) => keys.has(code)) ? 1 : 0);
      const isTouchDrag = birdPointerSteer?.pointerType === 'touch' || birdPointerSteer?.pointerType === 'pen';
      const kbThrottle = pressed('KeyW', 'ArrowUp') - pressed('KeyS', 'ArrowDown');
      const steerDragY = birdPointerSteer?.steerY ?? 0;
      const touchThrottle =
        birdTouchBoost && kbThrottle === 0 && steerDragY >= -0.15
          ? 1
          : isTouchDrag
            ? steerDragY
            : 0;
      const gpDriveThrottle = (gp.axes.rt - gp.axes.lt) + (Math.abs(gp.axes.ly) > 0.1 ? gp.axes.ly * 0.75 : 0);
      const throttle = THREE.MathUtils.clamp(kbThrottle + touchThrottle + gpDriveThrottle, -1, 1);
      const steer = THREE.MathUtils.clamp(
        pressed('KeyD', 'ArrowRight') - pressed('KeyA', 'ArrowLeft') + (birdPointerSteer?.steerX ?? 0) + gp.axes.lx,
        -1,
        1,
      );
      const boost = Boolean(pressed('ShiftLeft', 'ShiftRight')) || birdTouchBoost || gp.held.a || gp.held.rb;
      const brake = Boolean(pressed('Space', 'KeyB', 'KeyX')) || birdTouchBrake || gp.held.b;
      if (gp.pressed.y) {
        driveState.cameraMode = driveState.cameraMode === 'hood' ? 'chase' : 'hood';
        clearFlightPointerState(true);
        post.invalidateTaa();
        heroAudio.playCameraClick();
        emitFlightHud(true);
      }
      if (gp.pressed.x) {
        if (driveState.autopilotOn || autopilotLoading) {
          cancelDriveAutopilot();
        } else {
          driveState.cruiseOn = !driveState.cruiseOn;
        }
        heroAudio.playCameraClick();
        emitFlightHud(true);
      }
      if (gp.pressed.lb) {
        driveState.headlightsManual = !driveState.headlightsLit;
        driveState.headlightsLit = driveState.headlightsManual;
        heroAudio.playCameraClick();
        emitFlightHud(true);
      }
      if (Math.abs(gp.axes.rx) > 0.01 || Math.abs(gp.axes.ry) > 0.01) {
        applyFlightCameraGamepadOrbit(gp.axes.rx * 110 * inputDt, gp.axes.ry * 68 * inputDt);
      }
      const reduced = Boolean(opts.reducedMotion);

      if (driveState.autopilotOn) {
        if (
          brake ||
          boost ||
          throttle < -0.15 ||
          throttle > 0.25 ||
          Math.abs(steer) > 0.35 ||
          !renderOrigin.inKansai ||
          !roadAutopilotNet ||
          !roadAutopilotCursor ||
          !roadNavMod
        ) {
          cancelDriveAutopilot();
          emitFlightHud(true);
        }
      }

      if (driveState.autopilotOn && roadAutopilotNet && roadAutopilotCursor && roadNavMod) {
        const autoStep = roadNavMod.stepRoadAutopilot(
          roadAutopilotNet,
          roadAutopilotCursor,
          worldStepDt,
          env.uTime.value,
          birdSpeedMult,
          driveState.vehicleStyle === 'bike',
          autoStepScratch,
        );
        driveMod.applyAutopilotStepToDriveState(
          driveState,
          autoStep,
          worldStepDt,
          driveSurfaceAt,
          travelBounds,
          renderOrigin.sx,
          renderOrigin.sy,
          env.uCity.value,
        );
      } else {
        driveEnvQuery.wetness = env.uWetness.value;
        driveEnvQuery.snow = env.uSnow.value * env.uSnowLatScale.value;
        driveMod.stepDriveMode(
          driveState,
          { throttle, steer, boost, brake, speedMult: birdSpeedMult, cityNight: env.uCity.value },
          worldStepDt,
          driveSurfaceAt,
          travelBounds,
          buildingCollider ?? undefined,
          renderOrigin.sx,
          renderOrigin.sy,
          driveEnvQuery,
        );
      }
      driveMod.stepDriveChaseCamera(
        driveChase,
        driveState,
        inputDt,
        driveSurfaceAt,
        reduced,
        buildingCollider ?? undefined,
        renderOrigin.sx,
        renderOrigin.sy,
        false,
        Boolean(flightOrbitDrag),
      );

      setNearPlane(0.32);
      camera.position.set(driveChase.x, driveChase.y, driveChase.z);
      lastTarget.set(driveChase.lookX, driveChase.lookY, driveChase.lookZ);
      if (Math.abs(driveChase.rollDeg) > 0.02) {
        // Inline zero-GC banked camera up vector matching cameraUpVector() (I7)
        const camDx = driveChase.lookX - driveChase.x;
        const camDy = driveChase.lookY - driveChase.y;
        const camDz = driveChase.lookZ - driveChase.z;
        const horiz = Math.max(1e-3, Math.hypot(camDx, camDz));
        const yawR = Math.atan2(camDx, -camDz);
        const pitchR = Math.atan2(camDy, horiz);
        const rollR = driveChase.rollDeg * RAD;
        const sy = Math.sin(yawR), cy = Math.cos(yawR);
        const sp = Math.sin(pitchR), cp = Math.cos(pitchR);
        const cr = Math.cos(rollR), sr = Math.sin(rollR);
        camera.up.set(-sy * sp * cr + cy * sr, cp * cr, cy * sp * cr + sy * sr);
      } else {
        camera.up.set(0, 1, 0);
      }
      driveRig?.update(driveState, worldStepDt, reduced || worldFrozen, renderOrigin.sx, renderOrigin.sy);

      if (reduced) {
        birdWindStreaks = 0;
      } else {
        speedLineInput.reducedMotion = false;
        speedLineInput.qualityTier = adaptiveQuality.tier;
        speedLineInput.stratosphericIntensity = 0;
        speedLineInput.vehicle = 'car';
        speedLineInput.drive!.speedMps = driveState.speed;
        speedLineInput.drive!.boosting = boost;
        speedLineInput.drive!.hoodView = driveState.cameraMode === 'hood';
        const driveTargetStreaks = computeUnifiedSpeedLines(speedLineInput);
        const driveStreakRate = driveTargetStreaks > birdWindStreaks ? 6.5 : 5.5;
        birdWindStreaks += (driveTargetStreaks - birdWindStreaks) * (1 - Math.exp(-driveStreakRate * inputDt));
        if (birdWindStreaks < 0.004 && driveTargetStreaks === 0) birdWindStreaks = 0;
      }
      birdCloudVeil *= Math.exp(-6 * inputDt);
      if (birdCloudVeil < 0.003) birdCloudVeil = 0;
      post.windStreaks.value = birdWindStreaks;
      post.cloudVeil.value = birdCloudVeil;
      if (Math.abs(camera.fov - desiredCameraFov()) > 0.005) {
        updateZoom();
      }

      birdPosVec.set(driveState.x, driveState.y, driveState.z);
      if (renderOrigin.inKansai) {
        followForest?.(birdPosVec, driveState.yawDeg, { speed: Math.abs(driveState.speed), agl: 1.5, fastFlight: false });
        if (now >= nextAreaCheck) {
          if (Math.hypot(driveState.x, driveState.z) > 14000) warmRegionalOnInteract?.();
          ensureCityRegion?.(birdPosVec, driveState.yawDeg);
          ensureNearbyRegionalPhotos?.(birdPosVec);
          nextAreaCheck = now + 450;
        }
      }
      const moved = freeCenter.distanceTo(birdPosVec);
      if (moved > 95 && now - lastRecenterAt > 1600) {
        freeCenter.copy(birdPosVec);
        lastRecenterAt = now;
        recenterPending = false;
        if (renderOrigin.inKansai) terrainRecenter?.(birdPosVec, true);
        if (needsFlightShadowShift(birdPosVec)) {
          shadow.setRegion(shadowRegion(VIEW, birdPosVec, true));
        }
      }
      emitFlightHud(false);
      mustPaint = true;
    } else if (birdFlying && birdState && birdChase) {
      orbitLift = null;
      nwEyeReseating = false;
      env.uPapiActive.value = 0;
      const pressed = (...codes: string[]) => (codes.some((code) => keys.has(code)) ? 1 : 0);
      const gpEaglePitchY = gamepadInvertY ? gp.axes.ly : -gp.axes.ly;
      const steerX = THREE.MathUtils.clamp(
        pressed('KeyD', 'ArrowRight') - pressed('KeyA', 'ArrowLeft') + (birdPointerSteer?.steerX ?? 0) + gp.axes.lx,
        -1,
        1,
      );
      const steerY = THREE.MathUtils.clamp(
        pressed('KeyS', 'ArrowDown') - pressed('KeyW', 'ArrowUp') + (birdPointerSteer?.steerY ?? 0) + gpEaglePitchY,
        -1,
        1,
      );
      const boost = Boolean(pressed('ShiftLeft', 'ShiftRight', 'Space')) || birdTouchBoost || gp.axes.rt > 0.25 || gp.held.a;
      const brake = Boolean(pressed('KeyB', 'KeyX')) || birdTouchBrake || gp.axes.lt > 0.25 || gp.held.b;
      const takeoff = birdTakeoffQueued || gp.pressed.a;
      birdTakeoffQueued = false;
      const rollTrigger = birdRollQueued || (gp.pressed.lb ? -1 : gp.pressed.rb ? 1 : 0);
      birdRollQueued = 0;
      if (gp.pressed.y) {
        birdState.cameraMode = birdState.cameraMode === 'first-person' ? 'chase' : 'first-person';
        clearFlightPointerState(true);
        post.invalidateTaa();
        heroAudio.playCameraClick();
        emitFlightHud(true);
      }
      if (Math.abs(gp.axes.rx) > 0.01 || Math.abs(gp.axes.ry) > 0.01) {
        applyFlightCameraGamepadOrbit(gp.axes.rx * 115 * inputDt, gp.axes.ry * 75 * inputDt);
      }
      const reduced = Boolean(opts.reducedMotion);
      const rawCloud = estimateCloudDensityAt(
        birdState,
        clouds.weather,
        [clouds.uniforms.uWind.value.x, clouds.uniforms.uWind.value.y],
      );
      const targetVeil = reduced ? 0 : rawCloud;
      const veilRate = targetVeil > birdCloudVeil ? 3.2 : 2.2;
      birdCloudVeil += (targetVeil - birdCloudVeil) * (1 - Math.exp(-veilRate * inputDt));
      if (birdCloudVeil < 0.003 && targetVeil === 0) birdCloudVeil = 0;

      const prevEaglePhase = birdState.phase;
      const prevRollDir = birdState.rollDir;
      const bf = birdFlightMod;
      if (bf) {
        bf.stepBirdFlight(
          birdState,
          { steerX, steerY, boost, brake, takeoff, rollTrigger, speedMult: birdSpeedMult, cloudRush: birdCloudVeil },
          worldStepDt,
          birdSurfaceAt,
          travelBounds,
          groundAt ?? undefined,
          buildingCollider ?? undefined,
          { groundLoaded: isGroundLoaded },
        );
      }
      if ((birdState.collisionBump ?? 0) > 0.14 && now - lastBirdBumpMs > 360) {
        lastBirdBumpMs = now;
        heroAudio.playEagleEvent('bump');
      }
      if (prevRollDir === 0 && birdState.rollDir !== 0) {
        heroAudio.playEagleEvent('roll');
      }
      if (prevEaglePhase !== 'landed' && birdState.phase === 'landed') {
        heroAudio.playEagleEvent('land');
      } else if (prevEaglePhase === 'landed' && birdState.phase === 'takeoff') {
        heroAudio.playEagleEvent('takeoff');
      }
      if (bf) {
        bf.stepBirdChaseCamera(
          birdChase,
          birdState,
          inputDt,
          birdSurfaceAt,
          reduced,
          birdCloudVeil,
          groundAt ?? undefined,
          buildingCollider ?? undefined,
        );
      }

      const eagleFirstPerson =
        birdState.cameraMode === 'first-person' ||
        birdState.cameraMode === 'cockpit' ||
        (birdChase.fpBlend ?? 0) > 0.12;
      setNearPlane(eagleFirstPerson ? 1.2 : birdState.perchBlend > 0.15 ? 1.6 : BIRD_NEAR);
      camera.position.set(birdChase.x, birdChase.y, birdChase.z);
      lastTarget.set(birdChase.lookX, birdChase.lookY, birdChase.lookZ);
      const effectsAllowed = !reduced && adaptiveQuality.tier > 0;
      birdRig?.update(birdState, inputDt, birdSurfaceAt, reduced, camera.position, effectsAllowed ? 1 : 0, renderOrigin.sx, renderOrigin.sy);
      stepWaterWake(
        birdState.x,
        birdState.z,
        birdState.y,
        birdState.speed,
        inputDt,
        effectsAllowed && birdState.phase !== 'landed',
      );

      if (reduced) {
        birdWindStreaks = 0;
      } else {
        const rawEagleStreaks = effectsAllowed && birdState.phase !== 'landed' && bf
          ? bf.computeWindStreakIntensity({
              speed: birdState.speed,
              boostBlend: birdState.boostBlend,
              agl: Math.max(0, birdState.y - birdSurfaceAt(birdState.x, birdState.z)),
              cloudRush: birdCloudVeil,
            })
          : 0;
        speedLineInput.reducedMotion = false;
        speedLineInput.qualityTier = adaptiveQuality.tier;
        speedLineInput.stratosphericIntensity = 0;
        speedLineInput.vehicle = 'eagle';
        speedLineInput.eagleIntensity = rawEagleStreaks;
        const targetStreaks = computeUnifiedSpeedLines(speedLineInput);
        const streakRate = targetStreaks > birdWindStreaks ? 6.5 : 4.5;
        birdWindStreaks += (targetStreaks - birdWindStreaks) * (1 - Math.exp(-streakRate * inputDt));
        if (birdWindStreaks < 0.003 && targetStreaks === 0) birdWindStreaks = 0;
      }
      post.windStreaks.value = birdWindStreaks;
      post.cloudVeil.value = birdCloudVeil;
      const lookDx = birdChase.lookX - birdChase.x;
      const lookDy = birdChase.lookY - birdChase.y;
      const lookDz = birdChase.lookZ - birdChase.z;
      const lookLen = Math.hypot(lookDx, lookDy, lookDz) || 1;
      const camYaw = Math.atan2(lookDx / lookLen, -lookDz / lookLen) / RAD;
      const camPitch = Math.asin(THREE.MathUtils.clamp(lookDy / lookLen, -1, 1)) / RAD;
      const up = cameraUpVector(camYaw, camPitch, birdChase.rollDeg);
      camera.up.set(up.x, up.y, up.z);
      if (Math.abs(camera.fov - desiredCameraFov()) > 0.005) {
        updateZoom();
      }

      // Reuse the exact free-explore streaming pipeline around the flying eagle.
      birdPosVec.set(birdState.x, birdState.y, birdState.z);
      const agl = Math.max(12, birdState.y - (groundAt ? groundAt(birdState.x, birdState.z) : 40));
      followForest?.(birdPosVec, birdState.yawDeg, { speed: birdState.speed, agl, fastFlight: birdState.speed > 75 || agl > 240 });
      if (now >= nextAreaCheck) {
        const nearBoundEdge =
          travelBounds !== JAPAN_BOUNDS &&
          (birdState.x < travelBounds[0] + 2500 ||
            birdState.x > travelBounds[2] - 2500 ||
            birdState.z < travelBounds[1] + 2500 ||
            birdState.z > travelBounds[3] - 2500);
        if (Math.hypot(birdState.x, birdState.z) > 14000 || nearBoundEdge) warmRegionalOnInteract?.();
        if (!coarse || (birdState.speed <= 75 && agl <= 240)) {
          ensureCityRegion?.(birdPosVec, birdState.yawDeg);
        }
        ensureNearbyRegionalPhotos?.(birdPosVec);
        nextAreaCheck = now + (coarse ? 500 : 250);
      }
      const moved = freeCenter.distanceTo(birdPosVec);
      const threshold = recenterThreshold(agl);
      if (moved > threshold && now - lastRecenterAt > 650) {
        freeCenter.copy(birdPosVec);
        lastRecenterAt = now;
        recenterPending = false;
        if (agl <= 1200) terrainRecenter?.(birdPosVec, true);
        prefetchCityRegion?.({
          x: birdState.x + Math.sin(birdState.yawDeg * RAD) * 1200,
          z: birdState.z - Math.cos(birdState.yawDeg * RAD) * 1200,
        });
        if (needsFlightShadowShift(birdPosVec)) {
          shadow.setRegion(shadowRegion(VIEW, birdPosVec, true));
        }
      }
      emitFlightHud(birdState.phase !== prevEaglePhase);
      mustPaint = true;
    } else if(exploring){
      orbitLift = null;
      nwEyeReseating = false;
      const pressed=(...codes:string[])=>codes.some(code=>keys.has(code))?1:0;
      const axis=(value:number)=>Math.max(-1,Math.min(1,value));
      const fx = axis(pressed('KeyW','ArrowUp')-pressed('KeyS','ArrowDown')+touchMove.forward+gp.axes.ly);
      const fs = axis(pressed('KeyD','ArrowRight')-pressed('KeyA','ArrowLeft')+touchMove.side+gp.axes.lx);
      const fu = axis(pressed('KeyE')-pressed('KeyQ')+touchMove.up+(gp.axes.rt-gp.axes.lt));
      const gpLookActive = Math.abs(gp.axes.rx) > 0.01 || Math.abs(gp.axes.ry) > 0.01;
      if (fx || fs || fu || sm.rawActive || gpLookActive) {
        clearTrainFollow();
        clearExploreMotion();
        freeEase = null;
        if (sm.rawActive || gpLookActive) autoOrbitActive = false;
      }
      if (gpLookActive) {
        freeBearing += gp.axes.rx * 115 * inputDt;
        freePitch = THREE.MathUtils.clamp(freePitch + gp.axes.ry * 75 * inputDt, -88, 85);
      }
      if (gp.pressed.x) {
        returnToCurrentVantage(false);
      }
      if (trainFollowIndex !== null) {
        const pose = computeTrainFollowCameraPose(railFleet, trainFollowIndex, unifiedGroundAt, 32, 36, 72);
        if (!pose) {
          clearTrainFollow();
        } else {
          const followK = opts.reducedMotion ? 1 : 1 - Math.exp(-5.5 * Math.max(0.001, dt));
          freePosition.x += (pose.pos.x - freePosition.x) * followK;
          freePosition.y += (pose.pos.y - freePosition.y) * followK;
          freePosition.z += (pose.pos.z - freePosition.z) * followK;
          const yawDelta = ((pose.bearingDeg - freeBearing + 540) % 360) - 180;
          freeBearing = ((freeBearing + yawDelta * followK) % 360 + 360) % 360;
          freePitch += (pose.pitchDeg - freePitch) * followK;
          freeRoll *= 1 - followK;
          freeEase = null;
          mustPaint = true;
        }
      } else {
        moveExplorer(freePosition,freeBearing+lookDrag.yaw,fx,fs,fu,inputDt,!!pressed('ShiftLeft','ShiftRight')||touchMove.fast||gp.held.a||gp.held.rb,groundAt??(()=>40),travelBounds);
      }
      if (freeEase && freeEase.mode === 'free') {
        freeEase.t = opts.reducedMotion ? 1 : Math.min(1, freeEase.t + dt / freeEase.dur);
        const te = ease(freeEase.t);
        freePosition.lerpVectors(freeEase.fromPos, freeEase.toPos, te);
        freePitch = THREE.MathUtils.lerp(freeEase.fromPitch, freeEase.toPitch, te);
        if (freeEase.fromBearing !== undefined && freeEase.toBearing !== undefined) {
          const yawDelta = ((freeEase.toBearing - freeEase.fromBearing + 540) % 360) - 180;
          freeBearing = ((freeEase.fromBearing + yawDelta * te) % 360 + 360) % 360;
        }
        if (freeEase.t >= 1) freeEase = null;
      } else if (trainFollowIndex === null && !fx && !fs && !fu && !heldPointers.size && !sm.active) {
        const g = groundAt ?? (() => 40);
        const panned = stepExplorerInertia(freePosition, panVel, inputDt, opts.reducedMotion ?? false, g, travelBounds);
        let orbited = false;
        if (orbitState && !orbitDragging) {
          const pose = { x: freePosition.x, y: freePosition.y, z: freePosition.z, yaw: freeBearing, pitch: freePitch };
          orbited = stepOrbitInertia(pose, orbitState, inputDt, opts.reducedMotion ?? false, g, travelBounds);
          if (orbited) {
            freePosition.set(pose.x, pose.y, pose.z);
            freeBearing = pose.yaw;
            freePitch = pose.pitch;
          } else {
            orbitState = null;
          }
        }
        if (panned || orbited) mustPaint = true;
      }
      if (autoOrbitActive && !heldPointers.size && !opts.reducedMotion && !sm.active) {
        freeBearing += 6.5 * inputDt;
      }
      if (driverConnected) {
        if (!navlibMoving && spaceMouseSettings.horizonLock && Math.abs(freeRoll) > 0.01) {
          freeRoll = opts.reducedMotion ? 0 : freeRoll * Math.exp(-10 * inputDt);
          if (Math.abs(freeRoll) < 0.05) freeRoll = 0;
        }
      } else if (sm.active || Math.abs(freeRoll) > 0.01) {
        if (!lookDrag.dragging && sm.rawActive) {
          freeBearing += lookDrag.yaw;
          freePitch = THREE.MathUtils.clamp(freePitch + lookDrag.pitch, -88, 85);
          rotation.reset();
        }
        const smPose = stepSpaceMouseCamera(
          {
            x: freePosition.x,
            y: freePosition.y,
            z: freePosition.z,
            yaw: freeBearing + lookDrag.yaw,
            pitch: THREE.MathUtils.clamp(freePitch + lookDrag.pitch, -88, 85),
            roll: freeRoll,
          },
          sm.cap,
          inputDt,
          spaceMouseSettings,
          groundAt ?? (() => 40),
          opts.reducedMotion ?? false,
          travelBounds,
        );
        freePosition.set(smPose.x, smPose.y, smPose.z);
        freeBearing = smPose.yaw - lookDrag.yaw;
        freePitch = smPose.pitch - lookDrag.pitch;
        freeRoll = smPose.roll;
      }
      if (!freeEase) {
        buildingCollider?.resolveSphere(freePosition, 2.8, { verticalRadius: 2.2 });
        const exploreFloor = (groundAt ? groundAt(freePosition.x, freePosition.z) : 40) + 12;
        if (freePosition.y < exploreFloor) freePosition.y = exploreFloor;
      }
      const yawDeg = freeBearing + lookDrag.yaw;
      const pitchDeg = THREE.MathUtils.clamp(freePitch + lookDrag.pitch, -88, 85);
      const fwd = viewForward(yawDeg, pitchDeg);
      const up = cameraUpVector(yawDeg, pitchDeg, freeRoll);
      camera.position.copy(freePosition);
      camera.up.set(up.x, up.y, up.z);
      lastTarget.set(freePosition.x + fwd.x * 1000, freePosition.y + fwd.y * 1000, freePosition.z + fwd.z * 1000);
      followForest?.(freePosition, yawDeg);
      if(now>=nextAreaCheck){
        if (Math.hypot(freePosition.x, freePosition.z) > 6500) warmRegionalOnInteract?.();
        ensureCityRegion?.(freePosition, yawDeg);
        ensureNearbyRegionalPhotos?.(freePosition);
        nextAreaCheck=now+250;
      }
      const agl = Math.max(25, freePosition.y - (groundAt ? groundAt(freePosition.x, freePosition.z) : 40));
      const moved = freeCenter.distanceTo(freePosition);
      const threshold = recenterThreshold(agl);
      if (moved > threshold) recenterPending = true;
      if ((moved > threshold && now - lastRecenterAt > 450) || (!sm.active && (recenterPending || moved > 600) && now - lastRecenterAt > 450)) {
        freeCenter.copy(freePosition);
        lastRecenterAt = now;
        recenterPending = false;
        terrainRecenter?.(freePosition,true);
        prefetchCityRegion?.({x:freePosition.x+Math.sin(yawDeg * RAD)*1200,z:freePosition.z-Math.cos(yawDeg * RAD)*1200});
        shadow.setRegion(shadowRegion(VIEW,freePosition,true));
      }
    }else if (flight) {
      orbitLift = null;
      nwEyeReseating = false;
      camera.up.set(0, 1, 0);
      flight.t = opts.reducedMotion ? 1 : Math.min(1, flight.t + dt / flight.dur);
      const e = ease(flight.t);
      const u = 1 - e;
      bez.copy(flight.p0).multiplyScalar(u * u * u)
        .addScaledVector(flight.p1, 3 * u * u * e)
        .addScaledVector(flight.p2, 3 * u * e * e)
        .addScaledVector(flight.p3, e * e * e);
      const end = flight.to === 'city' ? cityPose() : campusPose();
      // look ahead a little sooner than we move
      const te = ease(Math.min(1, flight.t * 1.2));
      lastTarget.copy(flight.t0).lerp(end.target, te);
      camera.position.copy(bez);
      if (flight.regrow && flight.t >= 0.5) {
        flight.regrow = false;
        const center = flight.to === 'campus' ? CAMPUS_CENTER : landscapeCenter(VIEW);
        ensureCityRegion?.(flight.destCenter);
        terrainRecenter?.(center);
        plantTreesAsync?.(center, VIEW.bearing);
        shadow.invalidate();
      }
      env.uHighlight.value = flight.to === 'campus'
        ? THREE.MathUtils.lerp(flight.fromHighlight,1,THREE.MathUtils.smoothstep(flight.t,0.4,1))
        : flight.fromHighlight*(1-THREE.MathUtils.smoothstep(flight.t,0,0.5));
      if (flight.t >= 1) {
        mode = flight.to;
        flight = null;
        pendingShareLook = null;
        pendingShareFlightId = 0;
        opts.onMode?.(mode, true);
        notifyDestinationVisible(mode === 'campus' ? 'campus' : view);
        labels?.invalidateLayout();
      }
    } else {
      camera.up.set(0, 1, 0);
      if (freeEase && freeEase.mode === 'pitch') {
        freeEase.t = opts.reducedMotion ? 1 : Math.min(1, freeEase.t + dt / freeEase.dur);
        rotation.state.pitch = THREE.MathUtils.lerp(freeEase.fromPitch, freeEase.toPitch, ease(freeEase.t));
        rotation.state.vy = 0;
        if (freeEase.t >= 1) freeEase = null;
      }
      if (mode === 'city' && !renderOrigin.inKansai && nationwide && VIEW.above > 0) {
        // Re-seat fixed nationwide viewpoints whenever finer z12/z14/5m DEM tiles stream in so
        // steep ridges (e.g. Arakurayama / Mt. Hakodate) can never rise above the camera.
        const liveRef = nationwide.ground.groundAt(VIEW.ref.x, VIEW.ref.z);
        const liveEye = nationwide.ground.groundAt(VIEW.eye.x, VIEW.eye.z);
        const refGround = liveRef !== null && Number.isFinite(liveRef)
          ? liveRef
          : (liveEye !== null && Number.isFinite(liveEye) ? liveEye : null);
        if (refGround !== null) {
          const eyeGround = liveEye !== null && Number.isFinite(liveEye) ? liveEye : refGround;
          const minClearance = VIEW.above < 16 ? Math.max(1.2, VIEW.above) : Math.min(28, Math.max(16, VIEW.above));
          const desiredEyeY = VIEW.orbit
            ? refGround + VIEW.above
            : Math.max(refGround + VIEW.above, eyeGround + Math.max(minClearance, VIEW.above));
          if (!VIEW.orbit) {
            const hardFloorY = eyeGround + minClearance;
            if (eye.y < hardFloorY) {
              eye.y = hardFloorY;
              nwEyeReseating = true;
              mustPaint = true;
            }
          }
          const deltaY = desiredEyeY - eye.y;
          if (Math.abs(deltaY) > 2 || (nwEyeReseating && Math.abs(deltaY) > 0.15)) {
            if (opts.reducedMotion || Math.abs(deltaY) <= 0.15) {
              eye.y = desiredEyeY;
              nwEyeReseating = false;
            } else {
              // Rise quickly as finer DEM lifts terrain; settle gently if terrain refines lower.
              const tau = deltaY > 0 ? 0.2 : 0.45;
              eye.y += deltaY * (1 - Math.exp(-Math.max(dt, 1 / 60) / tau));
              nwEyeReseating = Math.abs(desiredEyeY - eye.y) > 0.15;
              if (!nwEyeReseating) eye.y = desiredEyeY;
            }
            mustPaint = true;
          } else {
            nwEyeReseating = false;
          }
        }
      } else {
        nwEyeReseating = false;
      }
      const p = mode === 'city' ? cityPose() : campusPose();
      camera.position.copy(p.pos);
      if (mode === 'city' && VIEW.orbit) {
        // Rise quickly so the eye never sinks into a crest, settle back down slowly.
        const raw = orbitPoseLift;
        orbitLift = orbitLift === null || opts.reducedMotion ? raw
          : orbitLift + (raw - orbitLift) * (1 - Math.exp(-dt / (raw > orbitLift ? .12 : .6)));
        camera.position.y += orbitLift - raw;
      } else orbitLift = null;
      lastTarget.copy(p.target);
      if (mode === 'city' && !renderOrigin.inKansai && nationwide) {
        // Final belt-and-suspenders floor at the resolved camera XZ (including orbiting nationwide
        // views) so the near plane never slices underground on the exact frame a steeper DEM lands.
        const camGround = nationwide.ground.groundAt(camera.position.x, camera.position.z);
        if (camGround !== null && Number.isFinite(camGround)) {
          const floorClearance = VIEW.above < 12 ? Math.max(1.0, VIEW.above) : Math.min(24, Math.max(12, VIEW.above));
          const camFloorY = camGround + floorClearance;
          if (camera.position.y < camFloorY) {
            const lift = camFloorY - camera.position.y;
            camera.position.y = camFloorY;
            if (!VIEW.orbit) lastTarget.y += lift;
          }
        }
      }
    }
    camera.lookAt(lastTarget);
    camWorldPos.copy(camera.position);
    camWorldTarget.copy(lastTarget);
    if (opts.onTelemetry && now - lastTelemetryMs >= 180) {
      lastTelemetryMs = now;
      opts.onTelemetry(getTelemetry());
    }
    updateStation?.();
    updateGroundRelief?.(camera.position.x,camera.position.z);
    const nearCampus = mode === 'campus' || flight?.to === 'campus' || camera.position.distanceToSquared(campus) < 2200 * 2200;
    const detail = env.uHighlight.value > 0.02 && nearCampus;
    if(detail)ensureCampusModel?.();
    if (campusModel && campusModel.visible !== detail) {
      campusModel.visible = detail;
      env.uCampusDetail.value = detail ? 1 : 0;
      shadow.invalidate();
    }
    sky.mesh.position.copy(camera.position);
    celestial.group.position.copy(camera.position);
    clouds.mesh.position.copy(camera.position);
    let roofsChanged = false;
    let detailPick: { distance: number; build?: () => void } = { distance: Infinity };
    const scheduleDetail = (distance: number, build: () => void) => {
      if (!flight && distance < detailPick.distance) detailPick = { distance, build };
    };
    const lodGroundY = groundAt ? groundAt(camera.position.x, camera.position.z) : 45;
    const lodOptions: CityLodOptions = {
      tier: (coarse && adaptiveQuality.preset !== 'ultra')
        ? (Math.min(adaptiveQuality.tier, 1) as QualityTier)
        : adaptiveQuality.tier,
      focalPixels: pxPerM,
      groundY: lodGroundY,
      dt,
    };
    for (const c of cityLods) {
      if (c === kyotoCity && !kyotoDetailVisible) continue;
      roofsChanged = c.updateLod(camera.position, 0, scheduleDetail, lodOptions) || roofsChanged;
    }
    if (kyotoDetailVisible) {
      for (const r of residentLods) r.updateLod(camera.position, lodOptions);
    }
    for (const s of sacredLods) {
      if (s.group.parent && !s.group.parent.visible) continue;
      roofsChanged = s.updateLod(camera.position, lodOptions) || roofsChanged;
    }
    if (
      !flight &&
      (!birdFlying ||
        ((flightVehicle === 'cat' || (flightVehicle === 'car' && Math.abs(driveState?.speed ?? 0) < 6)) &&
          kyotoDetailMatReady &&
          (lodOptions.tier ?? 0) > 0))
    ) {
      detailPick.build?.();
    }
    if (roofsChanged) shadow.invalidate(false);

    const audioGround = lodGroundY;
    const audioAgl =
      birdFlying && flightVehicle === 'airliner' && airlinerState
        ? airlinerState.wheelAgl
        : birdFlying && flightVehicle === 'cat' && catState
          ? Math.max(0.35, catState.jumpOffset + 0.35)
          : birdFlying && flightVehicle === 'car' && driveState
            ? 1.4
            : birdFlying && birdState
              ? Math.max(0, birdState.y - audioGround)
              : Math.max(0, camera.position.y - audioGround);

    // Derive camera right vector zero-GC (scene.matrixWorldAutoUpdate is false).
    audioCamFwd.subVectors(lastTarget, camera.position);
    if (audioCamFwd.lengthSq() < 1e-6) audioCamFwd.set(0, 0, -1);
    else audioCamFwd.normalize();
    audioCamRight.crossVectors(audioCamFwd, camera.up);
    if (audioCamRight.lengthSq() < 1e-6) audioCamRight.set(1, 0, 0);
    else audioCamRight.normalize();

    // Refresh CPU-side building occlusion descriptor without heap allocation.
    const builtTex = env.uBuilt.value as THREE.DataTexture | null;
    const builtImg = builtTex?.image as { data?: Uint8Array; width?: number; height?: number } | undefined;
    let builtSrc: BuiltOcclusionSource | null = null;
    if (builtImg?.data && builtImg.width && builtImg.height) {
      const pixels = builtImg.width * builtImg.height;
      audioBuiltSource.data = builtImg.data;
      audioBuiltSource.width = builtImg.width;
      audioBuiltSource.height = builtImg.height;
      audioBuiltSource.stride = pixels > 0 ? Math.max(1, Math.round(builtImg.data.length / pixels)) : 1;
      const bb = env.uBuiltBox.value;
      audioBuiltCoreBox[0] = bb.x;
      audioBuiltCoreBox[1] = bb.y;
      audioBuiltCoreBox[2] = bb.z;
      audioBuiltCoreBox[3] = bb.w;
      const rb = env.uRegionBuiltBox.value;
      audioBuiltRegionBox[0] = rb.x;
      audioBuiltRegionBox[1] = rb.y;
      audioBuiltRegionBox[2] = rb.z;
      audioBuiltRegionBox[3] = rb.w;
      audioBuiltSource.regionActive = env.uRegionBuiltTexel.value > 0;
      builtSrc = audioBuiltSource;
    }

    let activeRiderHint: RiderTrainHint | null = null;
    let activeRiderEnv: { routeId: string; speedMps: number; inTunnel: boolean } | null = null;
    if (rideCtrl?.active && rideSession?.route.kind === 'rail' && latestRideSnap && rideSession.lengthM > 0) {
      const speedMps = latestRideSnap.paused ? 0 : latestRideSnap.speedKmh / 3.6;
      audioRiderHint.routeId = latestRideSnap.route.id;
      audioRiderHint.alongDist = latestRideSnap.progress * rideSession.lengthM;
      audioRiderHint.speedMps = speedMps;
      audioRiderHint.inTunnel = latestRideSnap.inTunnel;
      activeRiderHint = audioRiderHint;
      audioRiderEnv.routeId = latestRideSnap.route.id;
      audioRiderEnv.speedMps = speedMps;
      audioRiderEnv.inTunnel = latestRideSnap.inTunnel;
      activeRiderEnv = audioRiderEnv;
    }

    if (heroAudio.mode === 'off' || !heroAudio.isLoaded || !audioEnvCtx || !updateAudioEnvContextFn) {
      heroAudio.update(audioFrameArg);
      return;
    }
    const motionFrozen = worldFrozen || (Boolean(opts.reducedMotion) && dt === 0);
    const inKansaiAudio = renderOrigin.inKansai;
    const nwAudioEnabled = !inKansaiAudio && !motionFrozen;
    const nwAudio = nwAudioEnabled
      ? (nationwide?.living.sampleAudioSources(camera.position.x, camera.position.z, true) ?? null)
      : null;
    if (!inKansaiAudio) {
      resetTrafficAudioProbe(trafficAudioProbe);
      crossingEval.active = false;
      crossingEval.intensity = 0;
    } else if (gradeCrossings && evalCrossingFn && !motionFrozen) {
      evalCrossingFn(
        gradeCrossings,
        railFleet,
        camera.position.x,
        camera.position.y,
        camera.position.z,
        audioCamRight.x,
        audioCamRight.y,
        audioCamRight.z,
        crossingEval,
        activeRiderHint,
      );
    }

    audioEnvSources.camX = camera.position.x;
    audioEnvSources.camY = camera.position.y;
    audioEnvSources.camZ = camera.position.z;
    audioEnvSources.rx = audioCamRight.x;
    audioEnvSources.ry = audioCamRight.y;
    audioEnvSources.rz = audioCamRight.z;
    audioEnvSources.groundY = audioGround;
    audioEnvSources.aglM = audioAgl;
    audioEnvSources.inKansai = inKansaiAudio;
    audioEnvSources.latDeg = inKansaiAudio ? KYOTO.lat : fromLocal(camera.position.x, camera.position.z).lat;
    audioEnvSources.nationwideUrbanDensity = !inKansaiAudio ? (nationwide?.city.sampleUrbanDensity ?? null) : null;
    audioEnvSources.waterSample = !inKansaiAudio ? (nationwide?.ground.sampleWater ?? null) : null;
    audioEnvSources.builtSource = inKansaiAudio ? builtSrc : null;
    audioEnvSources.sampleWoodland = inKansaiAudio ? audioWoodlandSampler : sampleNationwideParkWoodlandFn;
    audioEnvSources.isWater = inKansaiAudio ? audioWaterTester : null;
    audioEnvSources.trafficProbe = inKansaiAudio && !motionFrozen ? trafficAudioProbe : (nwAudio?.trafficProbe ?? null);
    audioEnvSources.trainFleet = inKansaiAudio && !motionFrozen ? railFleet : (nwAudio?.trainFleet ?? null);
    audioEnvSources.crossingResult = inKansaiAudio && !motionFrozen && gradeCrossings ? crossingEval : null;
    audioEnvSources.riderTrain = inKansaiAudio && !motionFrozen ? activeRiderEnv : null;
    updateAudioEnvContextFn(audioEnvSources, audioEnvCtx);

    const audioSeason = audioSeasonProfile(season, lastJstMonth);
    audioSeasonsArg.spring = audioSeason.spring;
    audioSeasonsArg.summer = audioSeason.summer;
    audioSeasonsArg.autumn = audioSeason.autumn;
    audioSeasonsArg.winter = Math.max(audioSeason.winter, env.uSnow.value);
    audioSeasonsArg.freshGreen = audioSeason.freshGreen;

    audioCarPassArg.strength = audioEnvCtx.carPassStrength;
    audioCarPassArg.pan = audioEnvCtx.carPassPan;
    audioCarPassArg.speedMps = audioEnvCtx.carPassSpeed;
    audioCarPassArg.isBus = audioEnvCtx.carIsBus;

    audioTrainArg.presence = audioEnvCtx.trainPresence;
    audioTrainArg.distM = audioEnvCtx.trainDistM;
    audioTrainArg.speedMps = audioEnvCtx.trainSpeedMps;
    audioTrainArg.pan = audioEnvCtx.trainPan;
    audioTrainArg.kind = audioEnvCtx.trainKind;
    audioTrainArg.elevated = audioEnvCtx.trainElevated;
    // hero-audio-context emits +radialVel approaching; hero-audio Doppler expects d(dist)/dt (< 0 approaching).
    audioTrainArg.radialVel = -audioEnvCtx.trainRadialVel;

    audioCrossingArg.active = audioEnvCtx.crossingActive;
    audioCrossingArg.intensity = audioEnvCtx.crossingIntensity;
    audioCrossingArg.distM = audioEnvCtx.crossingDistM;
    audioCrossingArg.pan = audioEnvCtx.crossingPan;
    audioCrossingArg.isTram = audioEnvCtx.crossingIsTram;

    audioFrameArg.dt = inputDt;
    audioFrameArg.aglM = audioAgl;
    audioFrameArg.nightFactor = env.uCity.value;
    audioFrameArg.rainIntensity = currentAtmo.rainIntensity;
    audioFrameArg.snowIntensity = currentAtmo.snowIntensity;
    audioFrameArg.stormFlash = currentStormFlash;
    audioFrameArg.urbanFactor = audioEnvCtx.urbanFactor;
    audioFrameArg.forestFactor = audioEnvCtx.forestFactor;
    audioFrameArg.mountainFactor = audioEnvCtx.mountainFactor;
    audioFrameArg.waterFactor = audioEnvCtx.waterFactor;
    audioFrameArg.oceanFactor = audioEnvCtx.oceanFactor;
    audioFrameArg.coastSurfFactor = audioEnvCtx.coastSurfFactor;
    audioFrameArg.lakeFactor = audioEnvCtx.lakeFactor;
    audioFrameArg.alpineWindFactor = audioEnvCtx.alpineWindFactor;
    audioFrameArg.airportFactor = audioEnvCtx.airportFactor;
    audioFrameArg.groundY = audioGround;
    audioFrameArg.latDeg = audioEnvCtx.latDeg;
    audioFrameArg.roadProximity = audioEnvCtx.roadProximity;
    audioFrameArg.sunAltDeg = lastSunAltDeg;
    audioFrameArg.clockHour = env.uClock.value;
    audioFrameArg.flying = birdFlying && flightVehicle !== 'cat' && flightVehicle !== 'car';
    audioFrameArg.vehicle = flightVehicle === 'airliner' ? 'airliner' : 'eagle';
    if (birdState) {
      audioEagleArg.phase = birdState.phase;
      audioEagleArg.speed = birdState.speed;
      audioEagleArg.vy = birdState.vy;
      audioEagleArg.bankDeg = birdState.bankDeg;
      audioEagleArg.boostBlend = birdState.boostBlend;
      audioEagleArg.flapPhase = birdState.flapPhase;
      audioEagleArg.flapAmp = birdState.flapAmp;
      audioEagleArg.diveTuck = birdState.diveTuck;
      audioEagleArg.spreadBrake = birdState.spreadBrake;
      audioEagleArg.thermalLift = birdState.thermalLift;
      audioEagleArg.cloudVeil = birdCloudVeil;
      audioEagleArg.gLoad = birdState.gLoad ?? 1;
      audioFrameArg.eagle = audioEagleArg;
    } else {
      audioFrameArg.eagle = undefined;
    }
    if (airlinerState) {
      audioAirlinerArg.phase = airlinerState.phase;
      audioAirlinerArg.speed = airlinerState.speed;
      audioAirlinerArg.engineN1 = airlinerState.engineN1;
      audioAirlinerArg.bankDeg = airlinerState.bankDeg;
      audioAirlinerArg.spoilers = airlinerState.spoilers;
      audioAirlinerArg.reverser = airlinerState.reverser;
      audioAirlinerArg.gearDeploy = airlinerState.gearDeploy;
      audioAirlinerArg.cameraMode = airlinerState.cameraMode;
      audioAirlinerArg.stallWarning = airlinerState.stallWarning;
      audioAirlinerArg.gearWarning = airlinerState.gearWarning;
      audioAirlinerArg.cloudVeil = birdCloudVeil;
      audioAirlinerArg.gLoad = airlinerState.gLoad ?? 1;
      audioAirlinerArg.rolloutRumble = airlinerState.rolloutRumble ?? 0;
      audioAirlinerArg.replaySpeed = airlinerReplayActive ? (airlinerReplayPaused ? 0 : airlinerReplaySpeed) : 1;
      audioAirlinerArg.windTurbulence = airlinerState.turbulenceLevel ?? 0;
      if (airlinerMod && airlinerChase) {
        const obs = airlinerMod.computeAirlinerAudioObserver(airlinerState, airlinerChase);
        audioAirlinerArg.observerDistM = obs.observerDistM;
        audioAirlinerArg.radialVelMps = obs.radialVelMps;
        audioAirlinerArg.exhaustCone = obs.exhaustCone;
      } else {
        audioAirlinerArg.observerDistM = undefined;
        audioAirlinerArg.radialVelMps = undefined;
        audioAirlinerArg.exhaustCone = undefined;
      }
      audioFrameArg.airliner = audioAirlinerArg;
    } else {
      audioFrameArg.airliner = undefined;
    }
    heroAudio.update(audioFrameArg);
  }

  const forward = new THREE.Vector3();
  const prevIdleCamPos = new THREE.Vector3(NaN, NaN, NaN);
  const prevIdleCamDir = new THREE.Vector3(NaN, NaN, NaN);
  let stationarySince = 0;
  let lastPacedRenderSec = -Infinity;
  let carAccumDt = 0;
  let clock = 0;
  let firstDrawClock: number | null = null;
  let pendingPixelRatio: number | null = null;
  let appliedCssW = 0;
  let appliedCssH = 0;
  let appliedDpr = 0;
  const rendererSize = new THREE.Vector2();
  function setResolution(d: number) {
    pixelRatio = d;
    const backingW = Math.max(1, Math.floor(width * d));
    const backingH = Math.max(1, Math.floor(height * d));
    const canvasEl = renderer.domElement;
    const dprChanged = Math.abs(renderer.getPixelRatio() - d) > 1e-4;
    const backingChanged = canvasEl.width !== backingW || canvasEl.height !== backingH;
    const cssChanged = appliedCssW !== width || appliedCssH !== height;
    if (dprChanged || backingChanged || cssChanged || Math.abs(appliedDpr - d) > 1e-4) {
      // WebGLRenderer.setPixelRatio() internally calls setSize(_w, _h, false); only invoke
      // setSize() afterward if the renderer size or backing buffer still differs from target.
      if (dprChanged) renderer.setPixelRatio(d);
      renderer.getSize(rendererSize);
      if (
        canvasEl.width !== backingW ||
        canvasEl.height !== backingH ||
        rendererSize.x !== width ||
        rendererSize.y !== height
      ) {
        renderer.setSize(width, height, false);
      }
      post.setSize(width, height, d);
      appliedCssW = width;
      appliedCssH = height;
      appliedDpr = d;
    }
    updatePointScale(d);
  }

  const applyExploreShare = (share: ViewShareState) => {
    if (!share.fp || shareCancelled) return;
    const [fx, fy, fz] = share.fp;
    const floorY = groundAt?.(fx, fz) ?? 40;
    const clampedY = Math.max(floorY + 2, fy);
    // Position camera BEFORE setExploringInternal so warmRegionalOnInteract/terrainRecenter/ensureCityRegion
    // target the destination immediately instead of triggering Kyoto surveys and Kyoto ground patches first.
    camera.position.set(fx, clampedY, fz);
    setExploringInternal(true, true);
    freePosition.set(fx, clampedY, fz);
    freeCenter.copy(freePosition);
    freeBearing = share.fb ?? 0;
    freePitch = THREE.MathUtils.clamp(share.fk ?? 0, -85, 85);
    rotation.reset();
    if (share.z !== undefined) {
      zoom.set(share.z);
      updateZoom();
    }
    post.invalidateTaa();
    terrainRecenter?.(freePosition, true);
    ensureCityRegion?.(freePosition, freeBearing);
    ensureNearbyRegionalPhotos?.(freePosition);
    shadow.setRegion(shadowRegion(VIEW, freePosition, true));
    if (regional) {
      const bRad = freeBearing * RAD;
      const pRad = freePitch * RAD;
      const cosP = Math.cos(pRad);
      const dx = Math.sin(bRad) * cosP;
      const dz = -Math.cos(bRad) * cosP;
      const dy = Math.sin(pRad);
      const h = Math.hypot(dx, dz) || 1;
      regional.update(fx, fz, clampedY, performance.now() / 1000 + 1, undefined, dx / h, dz / h, getRegionalBudget(), dy, false, false);
    }
    idleCamera.pause();
    mustPaint = true;
    opts.onBuilt?.();
  };

  applyInitialShare = () => {
    const share = opts.initialShare;
    if (!share || shareApplied || shareCancelled) return;
    shareApplied = true;
    if (share.m === 'free' && share.fp) {
      const [fx, , fz] = share.fp;
      const outsideCore = fx < travelBounds[0] + 500 || fx > travelBounds[2] - 500 || fz < travelBounds[1] + 500 || fz > travelBounds[3] - 500;
      if (outsideCore && !regional && ensureRegionalGround) {
        waitingForGround = true;
        opts.onAreaLoading?.(true);
        void ensureRegionalGround().then(() => {
          waitingForGround = false;
          opts.onAreaLoading?.(false);
          applyExploreShare(share);
        }).catch(() => {
          waitingForGround = false;
          opts.onAreaLoading?.(false);
        });
      } else {
        applyExploreShare(share);
      }
      return;
    }
    const target = share.m === 'campus'
      ? 'campus'
      : share.v && share.v !== 'free' && (share.v === 'campus' || Object.prototype.hasOwnProperty.call(VIEWS, share.v))
        ? (share.v as HeroView | 'campus')
        : null;
    if (target && (target === 'campus' || target !== view)) {
      pendingShareLook = { y: share.y ?? 0, p: share.p ?? 0, z: share.z ?? 1 };
      flyTo(target, true);
      return;
    }
    if (share.y !== undefined) rotation.state.yaw = share.y;
    if (share.p !== undefined) rotation.state.pitch = share.p;
    rotation.state.vx = 0;
    rotation.state.vy = 0;
    if (share.z !== undefined) {
      zoom.set(share.z);
      updateZoom();
    }
    idleCamera.pause();
    mustPaint = true;
    opts.onBuilt?.();
  };

  const setBirdFlightInternal = (enabled: boolean, handoverToExplore = true) => {
    pendingBirdStartGen++;
    vantageRequestId++;
    autopilotRequestId++;
    roadAutopilotCursor = null;
    if (driveState) {
      driveState.autopilotOn = false;
      driveState.atRedLight = false;
    }
    if (enabled) {
      clearTrainFollow();
      labels?.clearHover();
    }
    shareCancelled = true;
    pendingShareLook = null;
    pendingShareFlightId = 0;
    freeEase = null;
    autoOrbitActive = false;
    if (birdFlying === enabled) return;

    if (enabled) {
      if (!birdFlightMod) {
        const startGen = pendingBirdStartGen;
        void loadBirdFlightMod().then(() => {
          if (!pageHidden && pendingBirdStartGen === startGen && !birdFlying) {
            setBirdFlightInternal(true, handoverToExplore);
          }
        }).catch((err) => console.warn('Bird flight module unavailable', err));
        return;
      }
      const bf = birdFlightMod;
      // Kick off off-thread building collider worker (0ms main-thread block) instead of freezing 3+ seconds synchronously.
      void ensureCoreCollidersAsync?.();
      // Keep regional ground lazy while still inside Kyoto/Kameoka basin (prevents +350 MB VBO / 2 GB heap spikes
      // on clicking Fly from Atago/Kameoka); outer-rim/altitude triggers load it seamlessly when leaving the basin.
      if (Math.hypot(camera.position.x, camera.position.z) >= 14000 || camera.position.y >= 1400) {
        warmRegionalOnInteract?.();
        if (!regional && ensureRegionalGround) void ensureRegionalGround();
      }
      idleCamera.pause();
      if (rideCtrl?.active) stopRideInternal(false, false);
      if (activeStratArc || waitingForGround) { ++flightRequest; abortActiveNav(); waitingForGround = false; opts.onAreaLoading?.(false); }
      flight = null;
      const prevPos = camera.position.clone();
      const prevDir = lastTarget.clone().sub(camera.position);
      if (prevDir.lengthSq() < 1e-6) prevDir.set(0, 0, -1);
      else prevDir.normalize();
      const prevYaw = Math.atan2(prevDir.x, -prevDir.z) / RAD;
      const prevPitch = Math.asin(THREE.MathUtils.clamp(prevDir.y, -1, 1)) / RAD;
      const prevGroundHere = unifiedGroundAt(prevPos.x, prevPos.z);
      const orbitDistXZ = Math.hypot(lastTarget.x - prevPos.x, lastTarget.z - prevPos.z);
      lastNonFlightAnchor =
        prevPos.y - prevGroundHere > 25 && orbitDistXZ > 15 && orbitDistXZ < 800
          ? { x: lastTarget.x, z: lastTarget.z, yawDeg: prevYaw }
          : { x: prevPos.x, z: prevPos.z, yawDeg: prevYaw };
      const prevVel = exploring ? { vx: panVel.vx, vy: 0, vz: panVel.vz } : { vx: 0, vy: 0, vz: 0 };

      if (exploring) {
        exploring = false;
        clearKeys();
        opts.onExplore?.(false);
      } else {
        clearKeys();
      }
      resetLook();
      zoom.reset();
      birdFovResidual = 0;

      flightSwitchGen++;
      flightVehicle = 'eagle';
      airlinerState = null;
      airlinerChase = null;
      airlinerLastGuidance = null;
      airlinerLoadingItami = false;
      airlinerRig?.setVisible(false);
      airlinerGroundShadow?.setVisible(false);
      catState = null;
      catChase = null;
      catRig?.setVisible(false);
      driveState = null;
      driveChase = null;
      driveRig?.setVisible(false);
      env.uPapiActive.value = 0;

      birdState = bf.createInitialBirdState(prevPos, prevYaw, prevPitch, birdSurfaceAt, travelBounds, birdSpeedMult, groundAt ?? undefined, buildingCollider ?? undefined);
      birdChase = bf.createBirdChaseCamera(prevPos, prevDir, prevVel, birdState, birdSurfaceAt);
      const rig = ensureBirdRig();
      if (rig) {
        rig.setVisible(true);
        rig.update(birdState, 0, birdSurfaceAt, Boolean(opts.reducedMotion), camera.position, 1, renderOrigin.sx, renderOrigin.sy);
        rig.group.position.set(
          worldToRenderX(renderOrigin, birdState.x),
          birdState.y,
          worldToRenderZ(renderOrigin, birdState.z),
        );
        rig.group.updateMatrixWorld(true);
      }

      birdFlying = true;
      birdEnteredAt = performance.now();
      setNearPlane(BIRD_NEAR);
      updateZoom();
      env.uHighlight.value = 1;

      freeCenter.set(birdState.x, birdState.y, birdState.z);
      lastRecenterAt = performance.now();
      recenterPending = false;
      // Avoid rebuilding the entire 409k-vertex terrain mesh on click when launching right at the current terrain center.
      if (Math.hypot(freeCenter.x - lastTerrainCenterX, freeCenter.z - lastTerrainCenterZ) > 350) {
        terrainRecenter?.(freeCenter, true);
      }
      followForest?.(freeCenter, birdState.yawDeg);
      const nextShadow = shadowRegion(VIEW, freeCenter, true);
      const sameShadow =
        Math.abs(nextShadow.min.x - currentShadowRegion.min.x) < 150 &&
        Math.abs(nextShadow.max.x - currentShadowRegion.max.x) < 150 &&
        Math.abs(nextShadow.min.z - currentShadowRegion.min.z) < 150 &&
        Math.abs(nextShadow.max.z - currentShadowRegion.max.z) < 150;
      if (!sameShadow) shadow.setRegion(nextShadow);
      // Give the first 1 s of eagle launch clean GPU/CPU priority before checking neighboring region swaps.
      nextAreaCheck = performance.now() + 1000;

      el.tabIndex = 0;
      el.focus({ preventScroll: true });
      heroAudio.playModeChime('flight-enter');
      opts.onBirdFlight?.(true);
      emitFlightHud(true);
      labels?.invalidateLayout();
      post.invalidateTaa();
      mustPaint = true;
      opts.onBuilt?.();
      return;
    }

    // Exit flight; optionally hand over smoothly to free-explore at the current pose & velocity.
    if (activeStratArc || waitingForGround) {
      ++flightRequest;
      abortActiveNav();
      waitingForGround = false;
      opts.onAreaLoading?.(false);
    }
    flightSwitchGen++;
    const exitPos = camera.position.clone();
    const exitDir = lastTarget.clone().sub(camera.position);
    if (exitDir.lengthSq() < 1e-6) exitDir.set(0, 0, -1);
    else exitDir.normalize();
    const exitYaw = Math.atan2(exitDir.x, -exitDir.z) / RAD;
    const exitPitch = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(exitDir.y, -1, 1)) / RAD, -85, 85);
    const activeChase = flightVehicle === 'airliner' ? airlinerChase : flightVehicle === 'cat' ? catChase : flightVehicle === 'car' ? driveChase : birdChase;
    const activeState = flightVehicle === 'airliner' ? airlinerState : flightVehicle === 'cat' ? catState : flightVehicle === 'car' ? driveState : birdState;
    const exitVx = activeChase ? activeChase.vx : (activeState?.vx ?? 0);
    const exitVz = activeChase ? activeChase.vz : (activeState?.vz ?? 0);
    birdFovResidual = opts.reducedMotion ? 0 : (activeChase?.fovOffset ?? 0);

    birdFlying = false;
    if (postOpenUpgrades.length) setTimeout(drainPostOpenUpgrades, 0);
    flightVehicle = 'eagle';
    birdState = null;
    birdChase = null;
    airlinerState = null;
    airlinerChase = null;
    airlinerLastGuidance = null;
    airlinerCruiseWarp = false;
    resetAirlinerReplayState(true);
    catState = null;
    catChase = null;
    driveState = null;
    driveChase = null;
    activeFlightPlanDestCode = null;
    activeFlightPlanDestRunwayId = undefined;
    if (airlinerLoadingItami) {
      airlinerLoadingItami = false;
      opts.onAreaLoading?.(false);
    }
    clearKeys();
    birdRig?.setVisible(false);
    airlinerRig?.setVisible(false);
    airlinerGroundShadow?.setVisible(false);
    catRig?.setVisible(false);
    driveRig?.setVisible(false);
    env.uPapiActive.value = 0;
    waterWake.reset();
    setNearPlane(handoverToExplore ? DEFAULT_NEAR : cityNearForView(VIEW, renderOrigin.inKansai));
    camera.up.set(0, 1, 0);
    freeRoll = 0;
    opts.onBirdFlight?.(false);
    emitFlightHud(true);

    if (handoverToExplore) {
      resetLook();
      freePosition.copy(exitPos);
      freeBearing = exitYaw;
      freePitch = exitPitch;
      freeRoll = 0;
      const floor = groundAt?.(exitPos.x, exitPos.z) ?? 40;
      if (freePosition.y < floor + 25) {
        const liftTarget = new THREE.Vector3(
          THREE.MathUtils.clamp(exitPos.x + exitVx * 0.25, travelBounds[0] + 500, travelBounds[2] - 500),
          floor + 25,
          THREE.MathUtils.clamp(exitPos.z + exitVz * 0.25, travelBounds[1] + 500, travelBounds[3] - 500),
        );
        if (opts.reducedMotion) {
          freePosition.copy(liftTarget);
        } else {
          freeEase = {
            t: 0,
            dur: 0.45,
            fromPos: exitPos.clone(),
            toPos: liftTarget,
            fromPitch: exitPitch,
            toPitch: Math.min(exitPitch, -4),
            mode: 'free',
          };
        }
      } else {
        panVel.vx = THREE.MathUtils.clamp(exitVx, -1800, 1800);
        panVel.vz = THREE.MathUtils.clamp(exitVz, -1800, 1800);
      }
      freeCenter.copy(freePosition);
      lastRecenterAt = performance.now();
      recenterPending = false;
      exploring = true;
      env.uHighlight.value = 1;
      el.tabIndex = 0;
      el.focus({ preventScroll: true });
      opts.onExplore?.(true);
    } else {
      if (!exploring) el.removeAttribute('tabindex');
    }
    labels?.invalidateLayout();
    post.invalidateTaa();
    mustPaint = true;
  };

  const ensureBirdFlightStartedAsync = async (): Promise<boolean> => {
    if (birdFlying) return true;
    const startGen = ++pendingBirdStartGen;
    try {
      await loadBirdFlightMod();
    } catch (err) {
      console.warn('Bird flight module unavailable', err);
      return false;
    }
    if (pageHidden || pendingBirdStartGen !== startGen) return false;
    if (!birdFlying) setBirdFlightInternal(true);
    return birdFlying;
  };

  const settleWorldJumpView = (targetView: ViewDef) => {
    if (activeStratArc || waitingForGround) {
      ++flightRequest;
      abortActiveNav();
      waitingForGround = false;
      opts.onAreaLoading?.(false);
    }
    worldJumpView = targetView;
    freeRoll = 0;
    camera.up.set(0, 1, 0);
    spaceMouse.zero();
    resetNavlibMotion();
    recenterPending = false;
    if (exploring) {
      exploring = false;
      clearKeys();
      el.removeAttribute('tabindex');
      opts.onExplore?.(false);
    }
    resetLook();
    zoom.reset();
    updateZoom();
    cancelTerrainRecenter?.();
    cancelTreePlanting?.();
    VIEW = targetView;
    eye.copy(eyeOf(VIEW));
    flight = null;
    orbitLift = null;
    nwEyeReseating = false;
    mode = 'city';
    env.uHighlight.value = 0;
    const destPt = landscapeCenter(VIEW);
    updateRenderOrigin(renderOrigin, destPt.x, destPt.z);
    syncRenderOriginGroups();
    setNearPlane(cityNearForView(VIEW, renderOrigin.inKansai));
    labels?.filter(null);
    waterReflection.markDirty();
    adaptiveQuality.holdSettle(2.0);
    const nw = nationwide;
    if (nw && !renderOrigin.inKansai) {
      const nwBudget = getNationwideBudget();
      const fwdX = Math.sin(VIEW.bearing * RAD);
      const fwdZ = -Math.cos(VIEW.bearing * RAD);
      nw.ground.update(eye.x, eye.y, eye.z, fwdX, fwdZ, renderOrigin, nwBudget, false);
      nw.city.update(eye.x, eye.y, eye.z, fwdX, fwdZ, renderOrigin, nwBudget, unifiedGroundAt, false, destPt.x, destPt.z);
      nw.landmarks.update(destPt.x, destPt.z, renderOrigin, unifiedGroundAt, eye.y);
      nw.airports.update(destPt.x, destPt.z, renderOrigin, unifiedGroundAt, clock, null, sampleUnifiedGround);
    } else if (renderOrigin.inKansai) {
      if (nw && !nearNationwideEdge(destPt.x, destPt.z)) nw.city.drainForKansai();
      terrainRecenter?.(eye, true);
      followForest?.(eye, VIEW.bearing);
      ensureCityRegion?.(eye, VIEW.bearing);
      ensureNearbyRegionalPhotos?.(eye);
    }
    shadow.setRegion(shadowRegion(VIEW, eye));
    shadow.invalidate(true);
    cloudHistory.invalidate();
    cloudBlur.invalidate();
    post.invalidateTaa();
    mustPaint = true;
    opts.onMode?.('city', true);
    labels?.invalidateLayout();
  };

  const buildLocalWorldJumpView = (
    cx: number,
    cy: number,
    cz: number,
    bearingDeg: number,
    pitchDeg: number,
    label?: string,
  ): ViewDef => {
    const camFloor = unifiedGroundAt(cx, cz);
    const agl = Math.max(80, cy - camFloor);
    const lookDist = Math.max(360, Math.min(2400, agl / Math.tan(Math.max(14, Math.min(55, Math.abs(pitchDeg) || 24)) * RAD)));
    const { sx, sy } = metricScaleAtLat(fromLocal(cx, cz).lat);
    const fwdX = Math.sin(bearingDeg * RAD);
    const fwdZ = -Math.cos(bearingDeg * RAD);
    const rx = THREE.MathUtils.clamp(cx + (fwdX * lookDist) / sx, JAPAN_BOUNDS[0] + 1000, JAPAN_BOUNDS[2] - 1000);
    const rz = THREE.MathUtils.clamp(cz + (fwdZ * lookDist) / sy, JAPAN_BOUNDS[1] + 1000, JAPAN_BOUNDS[3] - 1000);
    const refGround = unifiedGroundAt(rx, rz);
    let ja = label || '現在地周辺';
    let en = label || 'Nearby View';
    if (!label) {
      // Name nearby local vantages cleanly when settling far from the original viewpoint after Explore/Flight.
      let bestDist = 18_000;
      for (const m of NATIONWIDE_LANDMARKS) {
        const lp = toLocal(m.lat, m.lon);
        const d = Math.hypot(rx - lp.x, rz - lp.z);
        if (d < bestDist) {
          bestDist = d;
          ja = `${m.ja} 周辺`;
          en = `Near ${m.en}`;
        }
      }
      for (const m of EXTRA_LANDMARKS) {
        const lp = toLocal(m.lat, m.lon);
        const d = Math.hypot(rx - lp.x, rz - lp.z);
        if (d < bestDist) {
          bestDist = d;
          ja = `${m.ja} 周辺`;
          en = `Near ${m.en}`;
        }
      }
    }
    return {
      ja,
      en,
      eye: { x: cx, z: cz },
      ref: { x: rx, z: rz },
      above: Math.max(80, cy - refGround),
      bearing: ((bearingDeg % 360) + 360) % 360,
      pitch: THREE.MathUtils.clamp(pitchDeg, -80, 15),
      orbit: { center: { x: rx, z: rz }, targetHeight: 18 },
    };
  };

  const returnToCurrentVantage = (preferLocalIfFar: boolean) => {
    if (mode === 'campus') {
      flyTo('campus');
      return;
    }
    if (worldJumpView) {
      settleWorldJumpView(worldJumpView);
      return;
    }
    if (preferLocalIfFar) {
      const anchor = landscapeCenter(VIEWS[view]);
      if (Math.hypot(camera.position.x - anchor.x, camera.position.z - anchor.z) > 12000) {
        const localView = buildLocalWorldJumpView(
          camera.position.x,
          camera.position.y,
          camera.position.z,
          freeBearing,
          freePitch,
        );
        settleWorldJumpView(localView);
        return;
      }
    }
    flyTo(view);
  };

  const setExploringInternal = (enabled: boolean, preserveShare = false, focusStage = true) => {
    pendingBirdStartGen++;
    if (!preserveShare) {
      shareCancelled = true;
      pendingShareLook = null;
      pendingShareFlightId = 0;
    }
    freeEase = null;
    autoOrbitActive = false;
    vantageRequestId++;
    clearTrainFollow();
    clearExploreMotion();
    if (birdFlying) {
      setBirdFlightInternal(false, enabled);
      if (enabled) return;
    }
    if (exploring === enabled) return;
    if (enabled) {
      void ensureCoreCollidersAsync?.();
      if (Math.hypot(camera.position.x, camera.position.z) > 14000) warmRegionalOnInteract?.();
    }
    idleCamera.pause();
    if (enabled) {
      if (rideCtrl?.active) stopRideInternal(false, false);
      if (activeStratArc || waitingForGround) { ++flightRequest; abortActiveNav(); waitingForGround = false; opts.onAreaLoading?.(false); }
      flight = null; resetLook(); freePosition.copy(camera.position); freeCenter.copy(freePosition);
      if (Math.hypot(freePosition.x - lastTerrainCenterX, freePosition.z - lastTerrainCenterZ) > 350) {
        terrainRecenter?.(freePosition, true);
      }
      shadow.setRegion(shadowRegion(VIEW, freePosition, true));
      const d = lastTarget.clone().sub(camera.position);
      if (d.lengthSq() < 1e-6) d.set(0, 0, -1);
      else d.normalize();
      freeBearing = Math.atan2(d.x, -d.z) / RAD;
      freePitch = Math.asin(THREE.MathUtils.clamp(d.y, -1, 1)) / RAD;
      freeRoll = 0;
      camera.up.set(0, 1, 0);
      setNearPlane(DEFAULT_NEAR);
      lastRecenterAt = performance.now();
      recenterPending = false;
      ensureCityRegion?.(freePosition, freeBearing); nextAreaCheck = performance.now() + 250;
      exploring = true; env.uHighlight.value = 1; el.tabIndex = 0;
      if (focusStage) el.focus({ preventScroll: true });
      opts.onExplore?.(true);
      labels?.invalidateLayout();
    } else { returnToCurrentVantage(true); labels?.invalidateLayout(); }
  };

  function getTelemetry(): HeroTelemetry {
    const pos = camWorldPos.lengthSq() > 0 || camera.position.lengthSq() === 0 ? camWorldPos : camera.position;
    const geo = fromLocal(pos.x, pos.z);
    const floor = groundAt?.(pos.x, pos.z) ?? 0;
    camera.getWorldDirection(telemetryDir);
    const headingDeg = ((Math.atan2(telemetryDir.x, -telemetryDir.z) / RAD) % 360 + 360) % 360;
    const pitchDeg = Math.asin(THREE.MathUtils.clamp(telemetryDir.y, -1, 1)) / RAD;
    return {
      lat: geo.lat,
      lon: geo.lon,
      altitudeM: pos.y,
      aglM: Math.max(0, pos.y - floor),
      headingDeg,
      pitchDeg,
      sunAltDeg: lastSunAltDeg,
      kelvin: lastKelvin,
    };
  }

  function setAnglePreset(preset: 'top' | 'oblique' | 'auto') {
    if (preset === 'auto') {
      if (opts.reducedMotion) return;
      autoOrbitActive = !autoOrbitActive;
      idleCamera.pause();
      mustPaint = true;
      return;
    }
    clearExploreMotion();
    if (exploring) {
      const targetPitch = preset === 'top' ? -72 : -20;
      const targetPos = freePosition.clone();
      if (preset === 'top') {
        const floor = groundAt?.(targetPos.x, targetPos.z) ?? 40;
        if (targetPos.y < floor + 240) targetPos.y = Math.min(Math.max(EXPLORE_CEILING, floor + 4000), floor + 240);
      }
      freeBearing += lookDrag.yaw;
      freePitch = THREE.MathUtils.clamp(freePitch + lookDrag.pitch, -85, 85);
      lookDrag.yaw = 0;
      lookDrag.pitch = 0;
      lookDrag.vx = 0;
      lookDrag.vy = 0;
      if (opts.reducedMotion) {
        freePosition.copy(targetPos);
        freePitch = targetPitch;
        freeEase = null;
        post.invalidateTaa();
      } else {
        freeEase = {
          t: 0,
          dur: 0.4,
          fromPos: freePosition.clone(),
          toPos: targetPos,
          fromPitch: freePitch,
          toPitch: targetPitch,
          mode: 'free',
        };
      }
      mustPaint = true;
      return;
    }
    const targetPitch = preset === 'top' ? (mode === 'campus' ? 52 : VIEW.orbit ? 62 : -45) : 0;
    if (opts.reducedMotion) {
      rotation.state.pitch = targetPitch;
      rotation.state.vy = 0;
      freeEase = null;
      post.invalidateTaa();
    } else {
      freeEase = {
        t: 0,
        dur: 0.4,
        fromPos: camera.position.clone(),
        toPos: camera.position.clone(),
        fromPitch: rotation.state.pitch,
        toPitch: targetPitch,
        mode: 'pitch',
      };
    }
    mustPaint = true;
  }

  function setAltitudePreset(preset: AltitudePreset) {
    if (!exploring) setExploringInternal(true);
    clearExploreMotion();
    const g = groundAt ?? (() => 40);
    const target = freePosition.clone();
    const { pitchDeg } = applyAltitudePreset(target, preset, g, travelBounds);
    freeBearing += lookDrag.yaw;
    freePitch = THREE.MathUtils.clamp(freePitch + lookDrag.pitch, -85, 85);
    lookDrag.yaw = 0;
    lookDrag.pitch = 0;
    lookDrag.vx = 0;
    lookDrag.vy = 0;
    if (opts.reducedMotion) {
      freePosition.copy(target);
      freePitch = pitchDeg;
      freeEase = null;
    } else {
      freeEase = {
        t: 0,
        dur: 0.42,
        fromPos: freePosition.clone(),
        toPos: target,
        fromPitch: freePitch,
        toPitch: pitchDeg,
        mode: 'free',
      };
    }
    mustPaint = true;
  }

  return {
    /** Send a few shooting stars at once. */
    burst: (n: number) => meteors.burst(n),
    /** Fly to the campus or back to the view from Shogunzuka. */
    flyTo: (target) => flyTo(target),
    setSeason(value){season=value;lastAtmoSnap=null;},
    setQualityPreset(nextPreset) {
      adaptiveQuality.setPreset(nextPreset);
      applyQualityTier(true);
      const targetRatio = adaptiveQuality.pixelRatio;
      if (Math.abs(targetRatio - pixelRatio) > 0.01) {
        pendingPixelRatio = targetRatio;
      }
      mustPaint = true;
    },
    setSoundMode(nextMode, preview = false) {
      heroAudio.setMode(nextMode);
      if (nextMode !== 'off') {
        heroAudio.unlock();
        if (preview) heroAudio.playModeChime('stopped');
      }
    },
    setFilmLook(look) {
      post.filmLook.value = FILM_LOOK_INDEX[look] ?? 0;
      mustPaint = true;
    },
    setCameraFocalLength(mm) {
      if (mm !== null) clearFlightPointerState(false);
      cameraFocalMm = mm !== null && Number.isFinite(mm) && mm > 0 ? mm : null;
      updateZoom();
      mustPaint = true;
    },
    setCameraAperture(fStop) {
      starburst.setApertureScale(fStop !== null ? apertureToStarburstScale(fStop) : 1.0);
      mustPaint = true;
    },
    setCameraEvComp(ev) {
      cameraEvComp = clampEvComp(ev);
      renderer.toneMappingExposure = lastBaseExposure * evCompToExposureScale(cameraEvComp);
      mustPaint = true;
    },
    capturePhoto() {
      return new Promise<Blob | null>((resolve) => {
        if (heroAudioDisposed || contextLost || pageHidden || !loading.canDraw || renderer.getContext?.()?.isContextLost?.()) {
          resolve(null);
          return;
        }
        pendingCaptures.push(resolve);
        mustPaint = true;
      });
    },
    setLiveWeather(next){
      applyWeatherChoice(next ? 'live' : 'auto', next);
    },
    setWeatherPreset(choice, liveData = null, immediate = false) {
      applyWeatherChoice(choice, liveData, immediate);
    },
    getAtmosphereTelemetry(): AtmosphereSnapshot {
      if (lastAtmoSnap) return lastAtmoSnap;
      const date = opts.now();
      const parts = jstParts(date);
      const snap = atmoSim.step({
        cloudSeconds: lastCloudFrameSeconds,
        jstMinutes: jstMinutes(date),
        climate: climateOf(season, parts.month),
        category: resolveWeatherCategory(),
        baseWeather: clouds.weather,
        liveWeather,
        reducedMotion: Boolean(opts.reducedMotion || worldFrozen),
      });
      lastAtmoSnap = snap;
      return snap;
    },
    setAtmosphereOverride(override: AtmosphereOverride | null) {
      atmoSim.setOverride(override);
      lastAtmoSnap = null;
      cloudHistory.invalidate();
      cloudBlur.invalidate();
      waterReflection.markDirty();
      mustPaint = true;
    },
    setLanguage(language) {
      labelLanguage = language;
      labels?.setLanguage(language);
    },
    invalidateLabels() {
      labels?.invalidateLayout();
    },
    getShareState(): ViewShareState {
      const freeActive = exploring || birdFlying;
      const activeFlight =
        flightVehicle === 'airliner'
          ? airlinerState
          : flightVehicle === 'cat'
            ? catState
            : flightVehicle === 'car'
              ? driveState
              : birdState;
      const freePos = birdFlying && activeFlight ? activeFlight : freePosition;
      const freeYaw = birdFlying && activeFlight ? activeFlight.yawDeg : freeBearing + lookDrag.yaw;
      const freeTilt = birdFlying && activeFlight ? activeFlight.pitchDeg : THREE.MathUtils.clamp(freePitch + lookDrag.pitch, -85, 85);
      return {
        v: mode === 'campus' ? 'campus' : view,
        m: freeActive ? 'free' : mode,
        y: freeActive ? 0 : lookDrag.yaw,
        p: freeActive ? 0 : lookDrag.pitch,
        z: zoom.scale,
        ...(freeActive
          ? {
              fp: [freePos.x, freePos.y, freePos.z],
              fb: freeYaw,
              fk: freeTilt,
            }
          : {}),
        s: season,
      };
    },
    setTouchMove(forward,side,up,fast){
      const axis=(value:number)=>exploring&&Number.isFinite(value)?Math.max(-1,Math.min(1,value)):0;
      touchMove.forward=axis(forward);touchMove.side=axis(side);touchMove.up=axis(up);touchMove.fast=exploring&&fast;
    },
    setAnglePreset,
    setAltitudePreset,
    get autoOrbit() { return autoOrbitActive; },
    getTelemetry,
    setExploring(enabled) {
      setExploringInternal(enabled);
    },
    setBirdFlight(enabled, handoverToExplore = true) {
      setBirdFlightInternal(enabled, handoverToExplore);
    },
    setBirdSpeed(mult) {
      birdSpeedMult = clampBirdSpeed(mult);
    },
    setBirdBoost(held) {
      birdTouchBoost = birdFlying && Boolean(held);
    },
    setFlightBrake(held) {
      birdTouchBrake = birdFlying && Boolean(held);
    },
    triggerFlightTakeoff() {
      if (!birdFlying) return;
      birdTakeoffQueued = true;
      mustPaint = true;
    },
    triggerEagleRoll(dir) {
      if (!birdFlying || flightVehicle !== 'eagle' || !birdState) return;
      const chosen: -1 | 1 =
        dir === -1 || dir === 1
          ? dir
          : Math.abs(birdState.bankDeg) > 6
            ? (birdState.bankDeg < 0 ? -1 : 1)
            : (birdLastRollDir === 1 ? -1 : 1);
      birdLastRollDir = chosen;
      birdRollQueued = chosen;
      mustPaint = true;
    },
    async setFlightVehicle(nextVehicle) {
      if (!(await ensureBirdFlightStartedAsync())) return;
      if (flightVehicle === nextVehicle) {
        emitFlightHud(true);
        return;
      }
      const gen = ++flightSwitchGen;
      if (activeStratArc || waitingForGround) {
        ++flightRequest;
        abortActiveNav();
        waitingForGround = false;
        opts.onAreaLoading?.(false);
      }
      clearFlightPointerState(true);
      if (airlinerLoadingItami) {
        airlinerLoadingItami = false;
        opts.onAreaLoading?.(false);
        emitFlightHud(true);
      }
      const prevPos = camera.position.clone();
      const prevDir = lastTarget.clone().sub(camera.position);
      if (prevDir.lengthSq() < 1e-6) prevDir.set(0, 0, -1);
      else prevDir.normalize();
      const prevYaw = Math.atan2(prevDir.x, -prevDir.z) / RAD;
      const prevPitch = Math.asin(THREE.MathUtils.clamp(prevDir.y, -1, 1)) / RAD;

      if (nextVehicle === 'eagle') {
        const bf = birdFlightMod ?? await loadBirdFlightMod();
        if (gen !== flightSwitchGen || !birdFlying) return;
        const prevVel = airlinerChase
          ? { vx: airlinerChase.vx, vy: airlinerChase.vy, vz: airlinerChase.vz }
          : catChase
            ? { vx: catChase.vx, vy: catChase.vy, vz: catChase.vz }
            : driveChase
              ? { vx: driveChase.vx, vy: driveChase.vy, vz: driveChase.vz }
              : { vx: 0, vy: 0, vz: 0 };
        flightVehicle = 'eagle';
        airlinerState = null;
        airlinerChase = null;
        airlinerLastGuidance = null;
        airlinerRig?.setVisible(false);
      airlinerGroundShadow?.setVisible(false);
        resetAirlinerReplayState(true);
        catState = null;
        catChase = null;
        catRig?.setVisible(false);
        cancelDriveAutopilot();
        driveState = null;
        driveChase = null;
        driveRig?.setVisible(false);
        camera.up.set(0, 1, 0);
        env.uPapiActive.value = 0;
        birdState = bf.createInitialBirdState(prevPos, prevYaw, prevPitch, birdSurfaceAt, travelBounds, birdSpeedMult, groundAt ?? undefined, buildingCollider ?? undefined);
        birdChase = bf.createBirdChaseCamera(prevPos, prevDir, prevVel, birdState, birdSurfaceAt);
        const rig = ensureBirdRig();
        if (rig) {
          rig.setVisible(true);
          rig.update(birdState, 0, birdSurfaceAt, Boolean(opts.reducedMotion), camera.position, 1, renderOrigin.sx, renderOrigin.sy);
          rig.group.position.set(
            worldToRenderX(renderOrigin, birdState.x),
            birdState.y,
            worldToRenderZ(renderOrigin, birdState.z),
          );
          rig.group.updateMatrixWorld(true);
        }
        setNearPlane(BIRD_NEAR);
        post.invalidateTaa();
        heroAudio.playModeChime('eagle');
        emitFlightHud(true);
        mustPaint = true;
        return;
      }

      if (nextVehicle === 'cat') {
        const [{ mod, rig }] = await Promise.all([
          ensureCatWalker(),
          renderOrigin.inKansai && ensureCoreCollidersAsync
            ? ensureCoreCollidersAsync().catch(() => {})
            : Promise.resolve(),
        ]);
        if (!birdFlying || gen !== flightSwitchGen) return;
        flightVehicle = 'cat';
        birdRig?.setVisible(false);
        birdState = null;
        birdChase = null;
        airlinerRig?.setVisible(false);
      airlinerGroundShadow?.setVisible(false);
        airlinerState = null;
        airlinerChase = null;
        airlinerLastGuidance = null;
        resetAirlinerReplayState(true);
        cancelDriveAutopilot();
        driveState = null;
        driveChase = null;
        driveRig?.setVisible(false);
        env.uPapiActive.value = 0;
        const prevGround = unifiedGroundAt(prevPos.x, prevPos.z);
        const lookDistXZ = Math.hypot(lastTarget.x - prevPos.x, lastTarget.z - prevPos.z);
        const recentSpotAnchor =
          lastNonFlightAnchor && performance.now() - birdEnteredAt < 6500
            ? lastNonFlightAnchor
            : null;
        const spawnAnchor = recentSpotAnchor
          ? { x: recentSpotAnchor.x, z: recentSpotAnchor.z }
          : prevPos.y - prevGround > 25 && lookDistXZ > 15 && lookDistXZ < 800
            ? { x: lastTarget.x, z: lastTarget.z }
            : { x: prevPos.x, z: prevPos.z };
        const spawnYaw = recentSpotAnchor ? recentSpotAnchor.yawDeg : prevYaw;
        catState = mod.createInitialCatState(
          spawnAnchor,
          spawnYaw,
          unifiedGroundAt,
          travelBounds,
          buildingCollider ?? undefined,
          'chase',
        );
        catChase = mod.createCatChaseCamera(catState, unifiedGroundAt, buildingCollider ?? undefined, renderOrigin.sx, renderOrigin.sy);
        rig.setVisible(true);
        rig.update(catState, 0, Boolean(opts.reducedMotion), renderOrigin.sx, renderOrigin.sy);
        rig.group.position.set(
          worldToRenderX(renderOrigin, catState.x),
          catState.y,
          worldToRenderZ(renderOrigin, catState.z),
        );
        rig.group.updateMatrixWorld(true);
        camera.position.set(catChase.x, catChase.y, catChase.z);
        lastTarget.set(catChase.lookX, catChase.lookY, catChase.lookZ);
        camera.up.set(0, 1, 0);
        setNearPlane(0.28);
        updateZoom();
        post.invalidateTaa();
        heroAudio.playModeChime('eagle');
        emitFlightHud(true);
        mustPaint = true;
        return;
      }

      if (nextVehicle === 'car') {
        const [{ mod, rig }] = await Promise.all([
          ensureDriveCar(),
          renderOrigin.inKansai && ensureCoreCollidersAsync
            ? ensureCoreCollidersAsync().catch(() => {})
            : Promise.resolve(),
        ]);
        if (!birdFlying || gen !== flightSwitchGen) return;
        flightVehicle = 'car';
        birdRig?.setVisible(false);
        birdState = null;
        birdChase = null;
        catRig?.setVisible(false);
        catState = null;
        catChase = null;
        airlinerRig?.setVisible(false);
        airlinerGroundShadow?.setVisible(false);
        airlinerState = null;
        airlinerChase = null;
        airlinerLastGuidance = null;
        resetAirlinerReplayState(true);
        env.uPapiActive.value = 0;
        const prevGround = unifiedGroundAt(prevPos.x, prevPos.z);
        const lookDistXZ = Math.hypot(lastTarget.x - prevPos.x, lastTarget.z - prevPos.z);
        const recentSpotAnchor =
          lastNonFlightAnchor && performance.now() - birdEnteredAt < 6500
            ? lastNonFlightAnchor
            : null;
        const spawnAnchor = recentSpotAnchor
          ? { x: recentSpotAnchor.x, z: recentSpotAnchor.z }
          : prevPos.y - prevGround > 25 && lookDistXZ > 15 && lookDistXZ < 800
            ? { x: lastTarget.x, z: lastTarget.z }
            : { x: prevPos.x, z: prevPos.z };
        const spawnYaw = recentSpotAnchor ? recentSpotAnchor.yawDeg : prevYaw;
        driveState = mod.createInitialDriveState(
          spawnAnchor,
          spawnYaw,
          driveSurfaceAt,
          travelBounds,
          buildingCollider ?? undefined,
          'chase',
          env.uCity.value,
          renderOrigin.sx,
          renderOrigin.sy,
          isDriveWaterAt,
        );
        driveChase = mod.createDriveChaseCamera(driveState, driveSurfaceAt, buildingCollider ?? undefined, renderOrigin.sx, renderOrigin.sy);
        rig.setVisible(true);
        rig.update(driveState, 0, Boolean(opts.reducedMotion), renderOrigin.sx, renderOrigin.sy);
        rig.group.position.set(
          worldToRenderX(renderOrigin, driveState.x),
          driveState.y,
          worldToRenderZ(renderOrigin, driveState.z),
        );
        rig.group.updateMatrixWorld(true);
        camera.position.set(driveChase.x, driveChase.y, driveChase.z);
        lastTarget.set(driveChase.lookX, driveChase.lookY, driveChase.lookZ);
        camera.up.set(0, 1, 0);
        setNearPlane(0.32);
        updateZoom();
        post.invalidateTaa();
        heroAudio.playModeChime('eagle');
        emitFlightHud(true);
        mustPaint = true;
        return;
      }

      // Switch to Airliner: lazy-load & compile 787 rig only now; keep Kansai airports lazy until
      // approaching southern Kansai or explicitly jumping via jumpToAirport so cruise p95 stays flat.
      if (adaptiveQuality.tier > 0) {
        warmRegionalOnInteract?.();
      }
      const { mod, rig } = await ensureAirliner();
      if (!birdFlying || gen !== flightSwitchGen) return;
      const prevVel = birdChase
        ? { vx: birdChase.vx, vy: birdChase.vy, vz: birdChase.vz }
        : catChase
          ? { vx: catChase.vx, vy: catChase.vy, vz: catChase.vz }
          : driveChase
            ? { vx: driveChase.vx, vy: driveChase.vy, vz: driveChase.vz }
            : { vx: 0, vy: 0, vz: 0 };
      flightVehicle = 'airliner';
      birdRig?.setVisible(false);
      birdState = null;
      birdChase = null;
      catRig?.setVisible(false);
      catState = null;
      catChase = null;
      cancelDriveAutopilot();
      driveRig?.setVisible(false);
      driveState = null;
      driveChase = null;
      camera.up.set(0, 1, 0);
      airlinerState = mod.createAirlinerCruiseState(prevPos, prevYaw, prevPitch, birdSurfaceAt, travelBounds, airlinerAssist);
      resetAirlinerReplayState(true);
      airlinerReplayRecorder?.record(airlinerState, 0);
      airlinerChase = mod.createAirlinerChaseCamera(prevPos, prevDir, prevVel, airlinerState, birdSurfaceAt, false);
      airlinerLastGuidance = mod.findBestRunwayGuidance(airlinerState, groundAt ?? (() => 12), null, { groundLoaded: isGroundLoaded });
      rig.setVisible(true);
      rig.update(
        airlinerState,
        0,
        Boolean(opts.reducedMotion),
        renderOrigin.sx,
        renderOrigin.sy,
        airlinerChase?.rollDeg,
        resolveAirlinerCockpitCtx(airlinerState),
      );
      rig.group.position.set(
        worldToRenderX(renderOrigin, airlinerState.x),
        airlinerState.y,
        worldToRenderZ(renderOrigin, airlinerState.z),
      );
      rig.group.updateMatrixWorld(true);
      env.uPapiActive.value = 1;
      env.uPapiEye.value.set(
        worldToRenderX(renderOrigin, airlinerState.x),
        airlinerState.y,
        worldToRenderZ(renderOrigin, airlinerState.z),
      );
      setNearPlane(BIRD_NEAR);
      post.invalidateTaa();
      heroAudio.playModeChime('airliner');
      emitFlightHud(true);
      mustPaint = true;
    },
    async startAirportApproach(runwayId = 'itm-32L') {
      if (!(await ensureBirdFlightStartedAsync())) return;
      const gen = ++flightSwitchGen;
      if (activeStratArc || waitingForGround) {
        ++flightRequest;
        abortActiveNav();
        waitingForGround = false;
        opts.onAreaLoading?.(false);
      }
      clearFlightPointerState(true);
      if (airlinerLoadingItami) {
        airlinerLoadingItami = false;
        opts.onAreaLoading?.(false);
        emitFlightHud(true);
      }
      const stillNeeded = () => birdFlying && gen === flightSwitchGen;
      airlinerApproachRunwayId = runwayId;
      airlinerCruiseWarp = false;
      if (airlinerState) airlinerState.cruiseWarp = false;
      const prefix = runwayId.split('-')[0].toLowerCase();
      const resolvedAirportId =
        AIRPORT_RUNWAYS.find((r) => r.id === runwayId)?.airportId ??
        AIRPORTS_CATALOG.find((a) => a.id === runwayId || a.iata.toLowerCase() === prefix)?.id ??
        'itami';
      if (activeFlightPlanDestCode) {
        const planMeta = resolveAirportMeta(activeFlightPlanDestCode);
        const sameAirport = planMeta?.id === resolvedAirportId;
        const sameRunway = !activeFlightPlanDestRunwayId || !runwayId.includes('-') || activeFlightPlanDestRunwayId === runwayId;
        if (!sameAirport || !sameRunway) {
          activeFlightPlanDestCode = null;
          activeFlightPlanDestRunwayId = undefined;
        }
      }
      airlinerLoadingItami = true;
      opts.onAreaLoading?.(true);
      emitFlightHud(true);
      try {
        const initialKansai = isKansaiAirport(resolvedAirportId);
        if (initialKansai) warmRegionalOnInteract?.();
        const [loaded, initialNwBundle] = await Promise.all([
          ensureAirliner(),
          initialKansai
            ? (ensureRegionalGround ? ensureRegionalGround().then(() => null) : Promise.resolve(null))
            : ensureNationwide(),
        ]);
        if (!stillNeeded()) return;

        const { mod, rig } = loaded;
        const rwy = mod.getRunwayFrame(runwayId);
        if (activeFlightPlanDestCode) {
          const planMeta = resolveAirportMeta(activeFlightPlanDestCode);
          const sameAirport = planMeta?.id === rwy.airportId;
          const sameRunway = !activeFlightPlanDestRunwayId || activeFlightPlanDestRunwayId === rwy.runwayId;
          if (!sameAirport || !sameRunway) {
            activeFlightPlanDestCode = null;
            activeFlightPlanDestRunwayId = undefined;
          }
        }
        const kansaiRwy = isKansaiAirport(rwy.airportId);
        const nwBundle = kansaiRwy ? null : (initialNwBundle ?? (await ensureNationwide()));
        if (!stillNeeded()) return;
        const focusAlong = 250;
        const focusX = rwy.startX + (rwy.ux * focusAlong) / rwy.sx;
        const focusZ = rwy.startZ + (rwy.uz * focusAlong) / rwy.sy;
        const preloadBudget = getRegionalBudget();
        // Foreground point ~700 m ahead of the 3.5 km final-approach spawn point so Kawasaki / urban foreground
        // directly beneath the approaching aircraft is preloaded instead of Tokyo Bay / cleared runway space.
        const fgDistBeforeThreshold = Math.max(600, mod.AIRLINER_FINAL_DIST_M - 700);
        const fgX = rwy.startX - (rwy.ux * fgDistBeforeThreshold) / rwy.sx;
        const fgZ = rwy.startZ - (rwy.uz * fgDistBeforeThreshold) / rwy.sy;

        if (!kansaiRwy && nwBundle) {
          // Await terrain DEM first so runway, ATC tower, city buildings, and 787 approach sit flush on real elevation,
          // while background shader compilation (`nwBundle.warmupReady`) runs in parallel from T=0.
          const nwBudget = getNationwideBudget();
          await nwBundle.ground.preloadArea(focusX, focusZ, 18000, 3200, nwBudget, rwy.ux, rwy.uz);
          if (!stillNeeded()) return;
          await nwBundle.city.preloadArea(fgX, fgZ, 2400, unifiedGroundAt, nwBudget);
          if (!stillNeeded()) return;
        }

        const gFn = kansaiRwy ? (regional?.ground ?? groundAt ?? (() => 12)) : unifiedGroundAt;
        const liveCamMode = resolveLiveAirlinerCameraMode();
        const spawnState = mod.createRunwayApproachState(
          gFn,
          runwayId,
          mod.AIRLINER_FINAL_DIST_M,
          airlinerAssist,
          liveCamMode,
          { groundLoaded: isGroundLoaded },
        );

        if (kansaiRwy) {
          const preloadJobs: Promise<unknown>[] = [];
          if (regional) {
            preloadJobs.push(ensureAirports(regional.ground, 'high'));
            preloadJobs.push(
              regional.preloadArea(spawnState.x, spawnState.z, spawnState.y, preloadBudget, {
                focusX,
                focusZ,
                radiusM: 12000,
                maxPatches: 4,
                timeoutMs: 12000,
                stillNeeded,
              }),
            );
          }
          const cityReadyPromise = regionalCity
            ? Promise.resolve(regionalCity)
            : (regionalCityPromise ?? Promise.resolve(undefined));
          const approachMidX = (spawnState.x + focusX) * 0.5;
          const approachMidZ = (spawnState.z + focusZ) * 0.5;
          preloadJobs.push(
            cityReadyPromise.then((city) => {
              if (!city || !stillNeeded()) return;
              return city.preloadArea(
                approachMidX,
                approachMidZ,
                rwy.ux,
                rwy.uz,
                activeRegionBox,
                { x: spawnState.x, y: spawnState.y, z: spawnState.z },
                preloadBudget,
                {
                  maxNearTiles: 10,
                  maxSkylineTiles: 4,
                  maxNeighborhoodTiles: 6,
                  timeoutMs: 12000,
                  stillNeeded,
                },
              );
            }),
          );
          await Promise.allSettled(preloadJobs);
          if (!stillNeeded()) return;
        } else if (nwBundle) {
          updateRenderOrigin(renderOrigin, spawnState.x, spawnState.z);
          syncRenderOriginGroups();
          await Promise.all([
            nwBundle.airports.ensureAirportAsync(rwy.airportId, renderOrigin, gFn, sampleUnifiedGround),
            Promise.race([nwBundle.warmupReady, new Promise<void>((r) => setTimeout(r, 45000))]),
          ]);
          if (!stillNeeded()) return;
          nwWarmupComplete = true;
          nationwideMetricGroup.visible = true;
          trueMetricGroup.visible = true;
          nwBundle.landmarks.update(spawnState.x, spawnState.z, renderOrigin, gFn, spawnState.y);
        }

        adaptiveQuality.holdSettle(3.0);
        labels?.filter(null);
        waterReflection.invalidate();

        flightVehicle = 'airliner';
        birdRig?.setVisible(false);
        birdState = null;
        birdChase = null;
        catRig?.setVisible(false);
        catState = null;
        catChase = null;
        cancelDriveAutopilot();
        driveRig?.setVisible(false);
        driveState = null;
        driveChase = null;
        camera.up.set(0, 1, 0);
        clearKeys();
        resetAirlinerReplayState(true);
        airlinerState = spawnState;
        airlinerReplayRecorder?.record(spawnState, 0);
        airlinerLastGuidance = mod.findBestRunwayGuidance(airlinerState, gFn, runwayId, { groundLoaded: isGroundLoaded });
        const fwd = viewForward(airlinerState.yawDeg, airlinerState.pitchDeg);
        airlinerChase = mod.createAirlinerChaseCamera(
          { x: airlinerState.x, y: airlinerState.y, z: airlinerState.z },
          fwd,
          { vx: airlinerState.vx, vy: airlinerState.vy, vz: airlinerState.vz },
          airlinerState,
          birdSurfaceAt,
          true,
        );
        rig.setVisible(true);
        rig.update(
          airlinerState,
          0,
          Boolean(opts.reducedMotion),
          renderOrigin.sx,
          renderOrigin.sy,
          airlinerChase?.rollDeg,
          resolveAirlinerCockpitCtx(airlinerState),
        );
        rig.group.position.set(
          worldToRenderX(renderOrigin, airlinerState.x),
          airlinerState.y,
          worldToRenderZ(renderOrigin, airlinerState.z),
        );
        rig.group.updateMatrixWorld(true);
        syncAirlinerGroundShadow(airlinerState);
        camera.position.set(airlinerChase.x, airlinerChase.y, airlinerChase.z);
        lastTarget.set(airlinerChase.lookX, airlinerChase.lookY, airlinerChase.lookZ);
        camWorldPos.copy(camera.position);
        camWorldTarget.copy(lastTarget);
        env.uPapiActive.value = 1;
        env.uPapiEye.value.set(
          worldToRenderX(renderOrigin, airlinerState.x),
          airlinerState.y,
          worldToRenderZ(renderOrigin, airlinerState.z),
        );
        setNearPlane(airlinerNearForCamera(airlinerState.cameraMode));
        updateZoom();

        freeCenter.set(airlinerState.x, airlinerState.y, airlinerState.z);
        lastRecenterAt = performance.now();
        recenterPending = false;
        const nowSec = performance.now() / 1000;
        if (kansaiRwy) {
          terrainRecenter?.(freeCenter, true);
          followForest?.(freeCenter, airlinerState.yawDeg);
          ensureCityRegion?.(freeCenter, airlinerState.yawDeg);
          ensureNearbyRegionalPhotos?.(freeCenter);
          regional?.update(
            camera.position.x,
            camera.position.z,
            camera.position.y,
            nowSec,
            { x: focusX, z: focusZ },
            rwy.ux,
            rwy.uz,
            preloadBudget,
            -0.12,
            true,
            true,
          );
          const nextBayHandoff = regional?.bayHandoffReady() ? 1 : 0;
          bayHandoff.value = nextBayHandoff;
          if (terrainBayHandoff) terrainBayHandoff.value = nextBayHandoff;
          syncTerrainLiveSlots?.(camera.position.x, camera.position.z);
          regionalCity?.update(
            focusX,
            focusZ,
            rwy.ux,
            rwy.uz,
            nowSec,
            activeRegionBox,
            camera.position,
            preloadBudget,
            pxPerM,
            0,
          );
        } else if (nwBundle) {
          const nwBudget = getNationwideBudget();
          nwBundle.ground.update(spawnState.x, spawnState.y, spawnState.z, rwy.ux, rwy.uz, renderOrigin, nwBudget, false);
          nwBundle.city.update(spawnState.x, spawnState.y, spawnState.z, rwy.ux, rwy.uz, renderOrigin, nwBudget, gFn, false, fgX, fgZ);
        }
        shadow.setRegion(shadowRegion(VIEW, freeCenter, true));
        shadow.invalidate(true);
        cloudHistory.invalidate();
        cloudBlur.invalidate();
        post.invalidateTaa();
        nextAreaCheck = performance.now() + 200;
        el.focus({ preventScroll: true });
        heroAudio.playModeChime('itami');
        mustPaint = true;
      } finally {
        if (gen === flightSwitchGen) {
          airlinerLoadingItami = false;
          opts.onAreaLoading?.(false);
          emitFlightHud(true);
        }
      }
    },
    startItamiApproach(runwayId = 'itm-32L') {
      return this.startAirportApproach(runwayId);
    },
    setAirlinerCruiseWarp(enabled) {
      const next = Boolean(enabled);
      if (!next && (airlinerCruiseWarp || airlinerState?.cruiseWarp)) {
        adaptiveQuality.holdSettle(2.5);
      }
      airlinerCruiseWarp = next;
      if (airlinerState) airlinerState.cruiseWarp = airlinerCruiseWarp;
      emitFlightHud(true);
      mustPaint = true;
    },
    setAirlinerThrottle(value) {
      if (airlinerState && Number.isFinite(value)) {
        airlinerState.throttle = THREE.MathUtils.clamp(value, 0, 1);
        emitFlightHud(true);
      }
    },
    cycleAirlinerFlaps() {
      if (!airlinerState) return;
      airlinerState.flaps = airlinerState.flaps === 0 ? 15 : airlinerState.flaps === 15 ? 30 : 0;
      heroAudio.playFlapChange(airlinerState.flaps);
      emitFlightHud(true);
      mustPaint = true;
    },
    toggleAirlinerGear() {
      if (!airlinerState || airlinerState.phase !== 'flying') return;
      airlinerState.gearDown = !airlinerState.gearDown;
      heroAudio.playGearToggle(airlinerState.gearDown);
      emitFlightHud(true);
      mustPaint = true;
    },
    setAirlinerAssist(enabled) {
      airlinerAssist = Boolean(enabled);
      if (airlinerState) airlinerState.assistEnabled = airlinerAssist;
      emitFlightHud(true);
    },
    toggleAirlinerCamera() {
      if (!airlinerState || !airlinerMod) return;
      applyAirlinerCameraSwitch(airlinerMod.nextAirlinerCameraMode(airlinerState.cameraMode));
    },
    toggleFlightCamera() {
      if (flightVehicle === 'airliner' && airlinerState && airlinerMod) {
        applyAirlinerCameraSwitch(airlinerMod.nextAirlinerCameraMode(airlinerState.cameraMode));
      } else if (flightVehicle === 'cat' && catState) {
        catState.cameraMode = catState.cameraMode === 'first-person' ? 'chase' : 'first-person';
        clearFlightPointerState(true);
        post.invalidateTaa();
        heroAudio.playCameraClick();
        emitFlightHud(true);
        mustPaint = true;
      } else if (flightVehicle === 'car' && driveState) {
        driveState.cameraMode = driveState.cameraMode === 'hood' ? 'chase' : 'hood';
        clearFlightPointerState(true);
        post.invalidateTaa();
        heroAudio.playCameraClick();
        emitFlightHud(true);
        mustPaint = true;
      } else if (flightVehicle === 'eagle' && birdState) {
        birdState.cameraMode = birdState.cameraMode === 'first-person' ? 'chase' : 'first-person';
        clearFlightPointerState(true);
        post.invalidateTaa();
        heroAudio.playCameraClick();
        emitFlightHud(true);
        mustPaint = true;
      }
    },
    toggleDriveCruise() {
      if (!birdFlying || flightVehicle !== 'car' || !driveState) return;
      if (driveState.autopilotOn || autopilotLoading) {
        cancelDriveAutopilot();
      } else {
        driveState.cruiseOn = !driveState.cruiseOn;
      }
      heroAudio.playCameraClick();
      emitFlightHud(true);
      mustPaint = true;
    },
    toggleDriveAutopilot() {
      return toggleDriveAutopilotInternal();
    },
    setDriveVehicleStyle(style: DriveVehicleStyle) {
      setDriveVehicleStyleInternal(style);
    },
    ringDriveBell() {
      ringDriveBellInternal();
    },
    toggleDriveHeadlights() {
      if (!birdFlying || flightVehicle !== 'car' || !driveState) return;
      driveState.headlightsManual = !driveState.headlightsLit;
      driveState.headlightsLit = driveState.headlightsManual;
      heroAudio.playCameraClick();
      emitFlightHud(true);
      mustPaint = true;
    },
    async resumeSavedTrip(saved: SavedTravelState) {
      if (!saved || pageHidden) return;
      const pt = toLocal(saved.lat, saved.lon);
      if (saved.mode === 'free') {
        if (!exploring) setExploringInternal(true);
        const ok = await this.flyToWorldPoint(pt.x, pt.z, {
          altM: 120,
          label: saved.placeName || undefined,
          preserveFlight: false,
          instant: true,
        });
        if (!ok || pageHidden || !exploring) return;
        const groundY = unifiedGroundAt(pt.x, pt.z);
        const targetAsl = Math.max(groundY + 12, Math.min(groundY + 4500, saved.altM));
        freePosition.set(pt.x, targetAsl, pt.z);
        freeCenter.copy(freePosition);
        freeBearing = saved.headingDeg;
        freePitch = THREE.MathUtils.clamp(saved.pitchDeg, -85, 85);
        camera.position.copy(freePosition);
        const fwd = viewForward(freeBearing, freePitch);
        lastTarget.set(freePosition.x + fwd.x * 1000, freePosition.y + fwd.y * 1000, freePosition.z + fwd.z * 1000);
        camWorldPos.copy(freePosition);
        camWorldTarget.copy(lastTarget);
        updateRenderOrigin(renderOrigin, freePosition.x, freePosition.z);
        syncRenderOriginGroups();
        if (renderOrigin.inKansai) terrainRecenter?.(freePosition, true);
        shadow.setRegion(shadowRegion(VIEW, freePosition, true));
        shadow.invalidate(true);
        post.invalidateTaa();
        mustPaint = true;
        return;
      }

      const ok = await this.flyToWorldPoint(pt.x, pt.z, {
        altM: saved.mode === 'car' || saved.mode === 'cat' ? 45 : 280,
        label: saved.placeName || undefined,
        preserveFlight: false,
        instant: true,
      });
      if (!ok || pageHidden) return;

      // Sync camera pose directly to the resumed destination BEFORE entering flight mode so
      // setBirdFlightInternal(true) reads the destination instead of the pre-jump camera.
      const groundY = unifiedGroundAt(pt.x, pt.z);
      const isGroundVehicle = saved.mode === 'car' || saved.mode === 'cat';
      const targetAltAsl = isGroundVehicle
        ? groundY + 12
        : Math.max(groundY + (saved.mode === 'airliner' ? 220 : 60), Math.min(groundY + 6000, saved.altM));
      const targetPitch = isGroundVehicle ? -6 : THREE.MathUtils.clamp(saved.pitchDeg, -35, 25);
      const fwd = viewForward(saved.headingDeg, targetPitch);
      camera.position.set(pt.x, targetAltAsl, pt.z);
      lastTarget.set(pt.x + fwd.x * 180, targetAltAsl + fwd.y * 180, pt.z + fwd.z * 180);
      camWorldPos.copy(camera.position);
      camWorldTarget.copy(lastTarget);
      updateRenderOrigin(renderOrigin, pt.x, pt.z);
      syncRenderOriginGroups();

      await this.setFlightVehicle(saved.mode);
      if (!birdFlying || pageHidden) return;

      if (saved.mode === 'eagle' && birdState && birdChase && birdFlightMod) {
        birdState.x = pt.x;
        birdState.y = targetAltAsl;
        birdState.z = pt.z;
        birdState.yawDeg = saved.headingDeg;
        birdState.pitchDeg = targetPitch;
        birdChase = birdFlightMod.createBirdChaseCamera(
          { x: pt.x, y: targetAltAsl, z: pt.z },
          fwd,
          { vx: birdState.vx, vy: birdState.vy, vz: birdState.vz },
          birdState,
          birdSurfaceAt,
        );
        camera.position.set(birdChase.x, birdChase.y, birdChase.z);
        lastTarget.set(birdChase.lookX, birdChase.lookY, birdChase.lookZ);
      } else if (saved.mode === 'airliner' && airlinerState && airlinerChase && airlinerMod) {
        airlinerState.x = pt.x;
        airlinerState.y = targetAltAsl;
        airlinerState.z = pt.z;
        airlinerState.yawDeg = saved.headingDeg;
        airlinerState.pitchDeg = THREE.MathUtils.clamp(targetPitch, -12, 12);
        airlinerChase = airlinerMod.createAirlinerChaseCamera(
          { x: pt.x, y: targetAltAsl, z: pt.z },
          fwd,
          { vx: airlinerState.vx, vy: airlinerState.vy, vz: airlinerState.vz },
          airlinerState,
          birdSurfaceAt,
          true,
        );
        camera.position.set(airlinerChase.x, airlinerChase.y, airlinerChase.z);
        lastTarget.set(airlinerChase.lookX, airlinerChase.lookY, airlinerChase.lookZ);
      }
      camWorldPos.copy(camera.position);
      camWorldTarget.copy(lastTarget);
      post.invalidateTaa();
      emitFlightHud(true);
      mustPaint = true;
    },
    setAirlinerCameraMode(nextMode) {
      if (!airlinerState || !airlinerMod || !airlinerMod.isAirlinerCameraMode(nextMode)) return;
      applyAirlinerCameraSwitch(nextMode);
    },
    resetAirlinerCameraOrbit() {
      resetActiveFlightCameraOrbit();
    },
    startAirlinerReplay(replayOpts) {
      return enterAirlinerReplayInternal(replayOpts);
    },
    stopAirlinerReplay() {
      exitAirlinerReplayInternal(true);
    },
    setAirlinerReplayPaused(paused) {
      if (!airlinerReplayActive) return;
      airlinerReplayPaused = Boolean(paused);
      emitFlightHud(true);
      mustPaint = true;
    },
    setAirlinerReplaySpeed(mult) {
      if (!airlinerReplayActive || !Number.isFinite(mult)) return;
      airlinerReplaySpeed = THREE.MathUtils.clamp(mult, 0.25, 2);
      emitFlightHud(true);
      mustPaint = true;
    },
    seekAirlinerReplay(offsetSec) {
      if (!airlinerReplayActive || !airlinerReplayRecorder || !airlinerState || !Number.isFinite(offsetSec)) return;
      const r = airlinerReplayRecorder.getRange();
      airlinerReplayTime = THREE.MathUtils.clamp(r.startTime + offsetSec, r.startTime, r.endTime);
      airlinerReplayRecorder.sampleAt(airlinerReplayTime, airlinerState);
      if (airlinerMod) {
        airlinerLastGuidance = airlinerMod.findBestRunwayGuidance(
          airlinerState,
          groundAt ?? (() => 12),
          airlinerState.activeRunwayId,
          { groundLoaded: isGroundLoaded },
        );
      }
      airlinerRig?.update(
        airlinerState,
        0,
        Boolean(opts.reducedMotion),
        renderOrigin.sx,
        renderOrigin.sy,
        airlinerChase?.rollDeg,
        resolveAirlinerCockpitCtx(airlinerState),
      );
      syncAirlinerGroundShadow(airlinerState);
      post.invalidateTaa();
      emitFlightHud(true);
      mustPaint = true;
    },
    retryAirlinerSecondsAgo(secondsBack = 30) {
      return retryAirlinerSecondsAgoInternal(secondsBack);
    },
    cancelStratosphericTravel() {
      skipStratArc();
      updateZoom();
      mustPaint = true;
    },
    async flyToWorldPoint(wx: number, wz: number, pointOpts?: { altM?: number; label?: string; preserveFlight?: boolean; instant?: boolean; forVantage?: boolean }): Promise<boolean> {
      if (!Number.isFinite(wx) || !Number.isFinite(wz)) return false;
      if (!pointOpts?.forVantage) vantageRequestId++;
      autopilotRequestId++;
      roadAutopilotCursor = null;
      if (driveState) {
        driveState.autopilotOn = false;
        driveState.atRedLight = false;
      }
      const keepFlight = birdFlying && pointOpts?.preserveFlight !== false;
      const startFlightGen = flightSwitchGen;
      const prevVehicle: FlightVehicle = flightVehicle;
      const prevEagleSnap =
        keepFlight && prevVehicle === 'eagle' && birdState
          ? { yawDeg: birdState.yawDeg, speed: birdState.speed, cameraMode: birdState.cameraMode }
          : null;
      const prevCatSnap =
        keepFlight && prevVehicle === 'cat' && catState
          ? { yawDeg: catState.yawDeg, cameraMode: catState.cameraMode }
          : null;
      const prevCarSnap =
        keepFlight && prevVehicle === 'car' && driveState
          ? {
              yawDeg: driveState.yawDeg,
              cameraMode: driveState.cameraMode,
              vehicleStyle: driveState.vehicleStyle,
              headlightsManual: driveState.headlightsManual,
            }
          : null;
      const prevAirlinerSnap =
        keepFlight && prevVehicle === 'airliner' && airlinerState
          ? {
              yawDeg: airlinerState.yawDeg,
              speed: airlinerState.speed,
              cameraMode: resolveLiveAirlinerCameraMode(),
              assistEnabled: airlinerState.assistEnabled,
              cruiseWarp: airlinerState.cruiseWarp,
            }
          : null;
      if (!keepFlight) {
        pendingBirdStartGen++;
        if (birdFlying) setBirdFlightInternal(false, false);
      }
      if (rideCtrl?.active) stopRideInternal(false, false);
      shareCancelled = true;
      pendingShareLook = null;
      pendingShareFlightId = 0;
      freeEase = null;
      autoOrbitActive = false;
      clearTrainFollow();
      clearExploreMotion();
      idleCamera.pause();
      abortActiveNav();
      if (waitingForGround) { waitingForGround = false; opts.onAreaLoading?.(false); }
      const request = ++flightRequest;
      const navSignal = beginNavAbort();
      flight = null;

      const bearingDeg = prevEagleSnap?.yawDeg ?? prevCatSnap?.yawDeg ?? prevCarSnap?.yawDeg ?? prevAirlinerSnap?.yawDeg ?? -16;
      const fwdX = Math.sin(bearingDeg * RAD);
      const fwdZ = -Math.cos(bearingDeg * RAD);
      const inKansaiPt = inKansaiTerrainBox(wx, wz);
      const nearOrOutsideKansai = !inKansaiPt || nearNationwideEdge(wx, wz);

      // Launch Stratospheric Fast-Travel Arc in parallel with destination preloading for jumps >= 35 km.
      const fromGeo = fromLocal(camWorldPos.x, camWorldPos.z);
      const toGeo = fromLocal(wx, wz);
      const midScale = metricScaleAtLat((fromGeo.lat + toGeo.lat) * 0.5);
      const jumpDistM = Math.hypot((wx - camWorldPos.x) * midScale.sx, (wz - camWorldPos.z) * midScale.sy);
      const useStratArc = shouldUseStratosphericArc(jumpDistM, {
        reducedMotion: Boolean(opts.reducedMotion),
        instant: Boolean(pointOpts?.instant),
      });
      let stratArcPromise: Promise<void> = Promise.resolve();
      let settledAtDest = false;
      if (useStratArc) {
        const destScale = metricScaleAtLat(toGeo.lat);
        const estGroundY = unifiedGroundAt(wx, wz);
        const estVantageAgl = keepFlight
          ? (prevCarSnap || prevCatSnap ? 32 : prevAirlinerSnap ? (pointOpts?.altM ?? 650) : (pointOpts?.altM ?? 220))
          : (typeof pointOpts?.altM === 'number' && Number.isFinite(pointOpts.altM) && pointOpts.altM > 0
              ? pointOpts.altM
              : Math.max(420, Math.min(2200, estGroundY * 0.45 + 480)));
        const estHorizDist = estVantageAgl / Math.tan(28 * RAD);
        const estCamX = THREE.MathUtils.clamp(wx - (fwdX * estHorizDist) / destScale.sx, JAPAN_BOUNDS[0] + 1000, JAPAN_BOUNDS[2] - 1000);
        const estCamZ = THREE.MathUtils.clamp(wz - (fwdZ * estHorizDist) / destScale.sy, JAPAN_BOUNDS[1] + 1000, JAPAN_BOUNDS[3] - 1000);
        const estCamY = keepFlight
          ? estGroundY + estVantageAgl
          : Math.max(estGroundY + 120, estGroundY + estVantageAgl);
        const arc = createStratosphericArc({
          fromPos: { x: camWorldPos.x, y: camWorldPos.y, z: camWorldPos.z },
          fromLook: { x: camWorldTarget.x, y: camWorldTarget.y, z: camWorldTarget.z },
          toPos: { x: estCamX, y: estCamY, z: estCamZ },
          toLook: { x: wx, y: estGroundY, z: wz },
          distanceM: jumpDistM,
          labelJa: pointOpts?.label || '目的地',
          labelEn: pointOpts?.label || 'Destination',
        });
        let prevRigVehicle: FlightVehicle | null = null;
        if (keepFlight && birdFlying) {
          prevRigVehicle = flightVehicle;
          birdRig?.setVisible(false);
          airlinerRig?.setVisible(false);
          airlinerGroundShadow?.setVisible(false);
          catRig?.setVisible(false);
          driveRig?.setVisible(false);
          env.uPapiActive.value = 0;
        }
        stratArcPromise = new Promise<void>((resolve) => {
          activeStratArc = {
            arc,
            elapsedSec: 0,
            request,
            sample: createStratosphericSample(),
            lastStreamAt: 0,
            prevNear: camera.near,
            prevRigVehicle,
            holding: false,
            preloadDone: false,
            resolved: false,
            hudCleared: false,
            resolve,
          };
        });
        void ensureStratEarth().then((earth) => {
          if (!earth || !activeStratArc || activeStratArc.request !== request) return;
          earth.beginCorridor(fromGeo.lat, fromGeo.lon, toGeo.lat, toGeo.lon);
          earth.syncOrigin(renderOrigin);
          mustPaint = true;
        });
        mustPaint = true;
      }

      waitingForGround = true;
      opts.onAreaLoading?.(true);
      try {
        const preloadWork = (async () => {
          if (inKansaiPt) warmRegionalOnInteract?.();
          const regPromise = inKansaiPt && ensureRegionalGround
            ? ensureRegionalGround().catch(() => {})
            : Promise.resolve();
          const nwPromise = nearOrOutsideKansai ? ensureNationwide() : Promise.resolve(nationwide);
          const [, nw] = await Promise.all([regPromise, nwPromise]);
          if (request !== flightRequest || navSignal.aborted) return null;

          if (inKansaiPt && regional && !isPointInKyotoTerrain(wx, wz)) {
            const estY = regional.ground(wx, wz) + (typeof pointOpts?.altM === 'number' && pointOpts.altM > 0 ? pointOpts.altM : 480);
            await preloadRegionalDestination(
              wx,
              wz,
              estY,
              wx,
              wz,
              fwdX,
              fwdZ,
              () => request === flightRequest && !navSignal.aborted,
            );
            if (request !== flightRequest || navSignal.aborted) return null;
          }

          if (nearOrOutsideKansai && nw) {
            const nwBudget = getNationwideBudget();
            await Promise.all([
              nw.ground.preloadArea(wx, wz, 18000, 4200, nwBudget, fwdX, fwdZ, navSignal),
              awaitNationwideWarmup(nw),
            ]);
            if (request !== flightRequest || navSignal.aborted) return null;
            await nw.city.preloadArea(wx, wz, 2400, unifiedGroundAt, nwBudget, navSignal);
            if (request !== flightRequest || navSignal.aborted) return null;
          }

          // Refine stratospheric descent endpoint (x, y, z & lookY) once destination DEM tiles have landed.
          if (activeStratArc && activeStratArc.request === request) {
            const refinedGroundY = unifiedGroundAt(wx, wz);
            const refinedScale = metricScaleAtLat(toGeo.lat);
            const refinedVantageAgl = keepFlight
              ? (prevCarSnap || prevCatSnap ? 32 : prevAirlinerSnap ? (pointOpts?.altM ?? 650) : (pointOpts?.altM ?? 220))
              : (typeof pointOpts?.altM === 'number' && Number.isFinite(pointOpts.altM) && pointOpts.altM > 0
                  ? pointOpts.altM
                  : Math.max(420, Math.min(2200, refinedGroundY * 0.45 + 480)));
            const refinedHoriz = refinedVantageAgl / Math.tan(28 * RAD);
            const refinedCamX = THREE.MathUtils.clamp(wx - (fwdX * refinedHoriz) / refinedScale.sx, JAPAN_BOUNDS[0] + 1000, JAPAN_BOUNDS[2] - 1000);
            const refinedCamZ = THREE.MathUtils.clamp(wz - (fwdZ * refinedHoriz) / refinedScale.sy, JAPAN_BOUNDS[1] + 1000, JAPAN_BOUNDS[3] - 1000);
            const refinedFloor = unifiedGroundAt(refinedCamX, refinedCamZ);
            activeStratArc.arc.toX = refinedCamX;
            activeStratArc.arc.toZ = refinedCamZ;
            activeStratArc.arc.toY = keepFlight
              ? refinedGroundY + refinedVantageAgl
              : Math.max(refinedFloor + 120, refinedGroundY + refinedVantageAgl);
            activeStratArc.arc.toLookY = refinedGroundY;
            activeStratArc.preloadDone = true;
          }
          return nw;
        })();

        const [nw] = await Promise.all([preloadWork, stratArcPromise]);
        if (request !== flightRequest || navSignal.aborted || (keepFlight && flightSwitchGen !== startFlightGen)) return false;
        if (activeStratArc && activeStratArc.request === request) {
          finishStratArc(false);
        }
        stratFovBoostDeg = 0;
        birdWindStreaks = 0;
        post.windStreaks.value = 0;

        const groundY = unifiedGroundAt(wx, wz);

        if (keepFlight && birdFlying && (prevEagleSnap || prevCatSnap || prevCarSnap || prevAirlinerSnap)) {
          clearFlightPointerState(false);
          freeRoll = 0;
          camera.up.set(0, 1, 0);
          spaceMouse.zero();
          resetNavlibMotion();
          resetLook();
          zoom.reset();
          cancelTerrainRecenter?.();
          cancelTreePlanting?.();
          mode = 'city';
          orbitLift = null;
          env.uHighlight.value = 1;
          waterWake.reset();
          updateRenderOrigin(renderOrigin, wx, wz);
          syncRenderOriginGroups();
          adaptiveQuality.holdSettle(3.0);
          labels?.filter(null);
          waterReflection.invalidate();

          if (prevEagleSnap) {
            const bf = birdFlightMod ?? await loadBirdFlightMod();
            if (request !== flightRequest || !birdFlying || navSignal.aborted || flightSwitchGen !== startFlightGen) return false;
            const resumed = bf.computeResumedEagleSpawn(wx, wz, groundY, prevEagleSnap, pointOpts?.altM);
            flightVehicle = 'eagle';
            airlinerRig?.setVisible(false);
            airlinerGroundShadow?.setVisible(false);
            catRig?.setVisible(false);
            driveRig?.setVisible(false);
            birdState = resumed;
            const fwd = viewForward(resumed.yawDeg, resumed.pitchDeg);
            birdChase = bf.createBirdChaseCamera(
              { x: resumed.x, y: resumed.y, z: resumed.z },
              fwd,
              { vx: resumed.vx, vy: resumed.vy, vz: resumed.vz },
              resumed,
              birdSurfaceAt,
            );
            const rig = ensureBirdRig();
            if (rig) {
              rig.setVisible(true);
              rig.update(resumed, 0, birdSurfaceAt, Boolean(opts.reducedMotion), camera.position, 1, renderOrigin.sx, renderOrigin.sy);
              rig.group.position.set(
                worldToRenderX(renderOrigin, resumed.x),
                resumed.y,
                worldToRenderZ(renderOrigin, resumed.z),
              );
              rig.group.updateMatrixWorld(true);
            }
            camera.position.set(birdChase.x, birdChase.y, birdChase.z);
            lastTarget.set(birdChase.lookX, birdChase.lookY, birdChase.lookZ);
            camWorldPos.copy(camera.position);
            camWorldTarget.copy(lastTarget);
            freeCenter.set(resumed.x, resumed.y, resumed.z);
            setNearPlane(
              resumed.cameraMode === 'first-person' || resumed.cameraMode === 'cockpit' ? 1.2 : BIRD_NEAR,
            );
            updateZoom();
          } else if (prevCatSnap) {
            const { mod, rig } = await ensureCatWalker();
            if (request !== flightRequest || !birdFlying || navSignal.aborted) return false;
            flightVehicle = 'cat';
            birdRig?.setVisible(false);
            birdState = null;
            birdChase = null;
            airlinerRig?.setVisible(false);
      airlinerGroundShadow?.setVisible(false);
            airlinerState = null;
            airlinerChase = null;
            airlinerLastGuidance = null;
            env.uPapiActive.value = 0;
            catState = mod.createInitialCatState(
              { x: wx, z: wz },
              prevCatSnap.yawDeg,
              unifiedGroundAt,
              travelBounds,
              buildingCollider ?? undefined,
              prevCatSnap.cameraMode,
            );
            catChase = mod.createCatChaseCamera(catState, unifiedGroundAt, buildingCollider ?? undefined, renderOrigin.sx, renderOrigin.sy);
            rig.setVisible(true);
            rig.update(catState, 0, Boolean(opts.reducedMotion), renderOrigin.sx, renderOrigin.sy);
            rig.group.position.set(
              worldToRenderX(renderOrigin, catState.x),
              catState.y,
              worldToRenderZ(renderOrigin, catState.z),
            );
            rig.group.updateMatrixWorld(true);
            camera.position.set(catChase.x, catChase.y, catChase.z);
            lastTarget.set(catChase.lookX, catChase.lookY, catChase.lookZ);
            camWorldPos.copy(camera.position);
            camWorldTarget.copy(lastTarget);
            freeCenter.set(catState.x, catState.y, catState.z);
            setNearPlane(0.28);
            updateZoom();
          } else if (prevCarSnap) {
            const { mod, rig } = await ensureDriveCar();
            if (request !== flightRequest || !birdFlying || navSignal.aborted) return false;
            flightVehicle = 'car';
            birdRig?.setVisible(false);
            birdState = null;
            birdChase = null;
            catRig?.setVisible(false);
            catState = null;
            catChase = null;
            airlinerRig?.setVisible(false);
            airlinerGroundShadow?.setVisible(false);
            airlinerState = null;
            airlinerChase = null;
            airlinerLastGuidance = null;
            env.uPapiActive.value = 0;
            driveState = mod.createInitialDriveState(
              { x: wx, z: wz },
              prevCarSnap.yawDeg,
              driveSurfaceAt,
              travelBounds,
              buildingCollider ?? undefined,
              prevCarSnap.cameraMode,
              env.uCity.value,
              renderOrigin.sx,
              renderOrigin.sy,
              isDriveWaterAt,
            );
            driveState.vehicleStyle = prevCarSnap.vehicleStyle;
            driveState.headlightsManual = prevCarSnap.headlightsManual;
            driveState.headlightsLit =
              driveState.headlightsManual !== null ? driveState.headlightsManual : env.uCity.value > 0.18;
            driveChase = mod.createDriveChaseCamera(driveState, driveSurfaceAt, buildingCollider ?? undefined, renderOrigin.sx, renderOrigin.sy);
            rig.setVisible(true);
            rig.update(driveState, 0, Boolean(opts.reducedMotion), renderOrigin.sx, renderOrigin.sy);
            rig.group.position.set(
              worldToRenderX(renderOrigin, driveState.x),
              driveState.y,
              worldToRenderZ(renderOrigin, driveState.z),
            );
            rig.group.updateMatrixWorld(true);
            camera.position.set(driveChase.x, driveChase.y, driveChase.z);
            lastTarget.set(driveChase.lookX, driveChase.lookY, driveChase.lookZ);
            camWorldPos.copy(camera.position);
            camWorldTarget.copy(lastTarget);
            freeCenter.set(driveState.x, driveState.y, driveState.z);
            setNearPlane(0.32);
            updateZoom();
          } else if (prevAirlinerSnap) {
            const { mod, rig } = await ensureAirliner();
            if (request !== flightRequest || !birdFlying || navSignal.aborted || flightSwitchGen !== startFlightGen) return false;
            const resumed = mod.computeResumedAirlinerSpawn(
              wx,
              wz,
              groundY,
              prevAirlinerSnap,
              undefined,
              pointOpts?.altM ?? 650,
            );
            flightVehicle = 'airliner';
            birdRig?.setVisible(false);
            birdState = null;
            birdChase = null;
            catRig?.setVisible(false);
            catState = null;
            catChase = null;
            driveRig?.setVisible(false);
            driveState = null;
            driveChase = null;
            resetAirlinerReplayState(true);
            airlinerState = resumed;
            airlinerReplayRecorder?.record(resumed, 0);
            airlinerLastGuidance = mod.findBestRunwayGuidance(resumed, unifiedGroundAt, null, { groundLoaded: isGroundLoaded });
            const fwd = viewForward(resumed.yawDeg, resumed.pitchDeg);
            airlinerChase = mod.createAirlinerChaseCamera(
              { x: resumed.x, y: resumed.y, z: resumed.z },
              fwd,
              { vx: resumed.vx, vy: resumed.vy, vz: resumed.vz },
              resumed,
              birdSurfaceAt,
              true,
            );
            rig.setVisible(true);
            rig.update(
              resumed,
              0,
              Boolean(opts.reducedMotion),
              renderOrigin.sx,
              renderOrigin.sy,
              airlinerChase?.rollDeg,
              resolveAirlinerCockpitCtx(resumed),
            );
            rig.group.position.set(
              worldToRenderX(renderOrigin, resumed.x),
              resumed.y,
              worldToRenderZ(renderOrigin, resumed.z),
            );
            rig.group.updateMatrixWorld(true);
            camera.position.set(airlinerChase.x, airlinerChase.y, airlinerChase.z);
            lastTarget.set(airlinerChase.lookX, airlinerChase.lookY, airlinerChase.lookZ);
            camWorldPos.copy(camera.position);
            camWorldTarget.copy(lastTarget);
            freeCenter.set(resumed.x, resumed.y, resumed.z);
            env.uPapiActive.value = 1;
            env.uPapiEye.value.set(
              worldToRenderX(renderOrigin, resumed.x),
              resumed.y,
              worldToRenderZ(renderOrigin, resumed.z),
            );
            setNearPlane(resumed.cameraMode === 'cockpit' ? 1.4 : BIRD_NEAR);
            updateZoom();
          }

          lastRecenterAt = performance.now();
          recenterPending = false;
          if (nw && !renderOrigin.inKansai) {
            const nwBudget = getNationwideBudget();
            nw.ground.update(camWorldPos.x, camWorldPos.y, camWorldPos.z, fwdX, fwdZ, renderOrigin, nwBudget, false);
            nw.city.update(camWorldPos.x, camWorldPos.y, camWorldPos.z, fwdX, fwdZ, renderOrigin, nwBudget, unifiedGroundAt, false, wx, wz);
            nw.landmarks.update(camWorldPos.x, camWorldPos.z, renderOrigin, unifiedGroundAt, camWorldPos.y);
            nw.airports.update(camWorldPos.x, camWorldPos.z, renderOrigin, unifiedGroundAt, clock, flightVehicle === 'airliner' ? airlinerState : flightVehicle === 'cat' ? catState : flightVehicle === 'car' ? driveState : birdState, sampleUnifiedGround);
          } else if (renderOrigin.inKansai) {
            if (nw && !nearNationwideEdge(wx, wz)) nw.city.drainForKansai();
            terrainRecenter?.(freeCenter, true);
            followForest?.(freeCenter, bearingDeg);
            ensureCityRegion?.(freeCenter, bearingDeg);
            ensureNearbyRegionalPhotos?.(freeCenter);
          }
          shadow.setRegion(shadowRegion(VIEW, freeCenter, true));
          shadow.invalidate(true);
          cloudHistory.invalidate();
          cloudBlur.invalidate();
          post.invalidateTaa();
          el.focus({ preventScroll: true });
          emitFlightHud(true);
          labels?.invalidateLayout();
          mustPaint = true;
          settledAtDest = true;
          notifyDestinationVisible(pointOpts?.label ?? 'world-point');
          return true;
        }

        const vantageAgl =
          typeof pointOpts?.altM === 'number' && Number.isFinite(pointOpts.altM) && pointOpts.altM > 0
            ? pointOpts.altM
            : Math.max(420, Math.min(2200, groundY * 0.45 + 480));
        const { sx, sy } = metricScaleAtLat(fromLocal(wx, wz).lat);
        const horizDist = vantageAgl / Math.tan(28 * RAD);
        const bounds = JAPAN_BOUNDS;
        const camX = THREE.MathUtils.clamp(wx - (fwdX * horizDist) / sx, bounds[0] + 1000, bounds[2] - 1000);
        const camZ = THREE.MathUtils.clamp(wz - (fwdZ * horizDist) / sy, bounds[1] + 1000, bounds[3] - 1000);
        const camFloor = unifiedGroundAt(camX, camZ);
        const camY = Math.max(camFloor + 120, groundY + vantageAgl);

        const dxM = (wx - camX) * sx;
        const dzM = (wz - camZ) * sy;
        const dy = groundY - camY;
        const actualBearing = ((Math.atan2(dxM, -dzM) / RAD) % 360 + 360) % 360;
        const actualPitch = THREE.MathUtils.clamp(Math.atan2(dy, Math.hypot(dxM, dzM)) / RAD, -80, 15);

        if (pointOpts?.forVantage) {
          freeRoll = 0;
          camera.up.set(0, 1, 0);
          spaceMouse.zero();
          resetNavlibMotion();
          resetLook();
          zoom.reset();
          updateZoom();
          cancelTerrainRecenter?.();
          cancelTreePlanting?.();
          mode = 'city';
          orbitLift = null;
          env.uHighlight.value = 1;
          updateRenderOrigin(renderOrigin, wx, wz);
          syncRenderOriginGroups();
          camera.position.set(camX, camY, camZ);
          lastTarget.set(wx, groundY, wz);
          camWorldPos.copy(camera.position);
          camWorldTarget.copy(lastTarget);
          adaptiveQuality.holdSettle(2.5);
          waterReflection.invalidate();
          mustPaint = true;
          return true;
        }

        const jumpView: ViewDef = {
          ja: pointOpts?.label || '選択地点',
          en: pointOpts?.label || 'Selected Location',
          eye: { x: camX, z: camZ },
          ref: { x: wx, z: wz },
          above: Math.max(80, camY - groundY),
          bearing: actualBearing,
          pitch: actualPitch,
          orbit: { center: { x: wx, z: wz }, targetHeight: 18 },
        };
        worldJumpView = jumpView;

        if (!exploring) {
          settleWorldJumpView(jumpView);
          settledAtDest = true;
          notifyDestinationVisible(pointOpts?.label ?? 'world-point');
          return true;
        }

        freeRoll = 0;
        camera.up.set(0, 1, 0);
        spaceMouse.zero();
        resetNavlibMotion();
        resetLook();
        zoom.reset();
        updateZoom();
        cancelTerrainRecenter?.();
        cancelTreePlanting?.();
        mode = 'city';
        VIEW = jumpView;
        eye.copy(eyeOf(VIEW));
        orbitLift = null;
        env.uHighlight.value = 1;

        freePosition.set(camX, camY, camZ);
        freeCenter.copy(freePosition);
        freeBearing = actualBearing;
        freePitch = actualPitch;
        camera.position.copy(freePosition);
        lastTarget.set(wx, groundY, wz);
        camWorldPos.copy(freePosition);
        camWorldTarget.set(wx, groundY, wz);
        lastRecenterAt = performance.now();
        recenterPending = false;

        el.tabIndex = 0;
        el.focus({ preventScroll: true });

        updateRenderOrigin(renderOrigin, camX, camZ);
        syncRenderOriginGroups();
        setNearPlane(DEFAULT_NEAR);
        adaptiveQuality.holdSettle(3.0);
        labels?.filter(null);
        waterReflection.markDirty();

        if (nw && !renderOrigin.inKansai) {
          const nwBudget = getNationwideBudget();
          nw.ground.update(camX, camY, camZ, fwdX, fwdZ, renderOrigin, nwBudget, false);
          nw.city.update(camX, camY, camZ, fwdX, fwdZ, renderOrigin, nwBudget, unifiedGroundAt, false, wx, wz);
          nw.landmarks.update(camX, camZ, renderOrigin, unifiedGroundAt, camY);
          nw.airports.update(camX, camZ, renderOrigin, unifiedGroundAt, clock, null, sampleUnifiedGround);
        } else if (renderOrigin.inKansai) {
          if (nw && !nearNationwideEdge(camX, camZ)) nw.city.drainForKansai();
          terrainRecenter?.(freePosition, true);
          followForest?.(freePosition, actualBearing);
          ensureCityRegion?.(freePosition, actualBearing);
          ensureNearbyRegionalPhotos?.(freePosition);
        }

        shadow.setRegion(shadowRegion(VIEW, freePosition, true));
        shadow.invalidate(true);
        cloudHistory.invalidate();
        cloudBlur.invalidate();
        post.invalidateTaa();
        labels?.invalidateLayout();
        mustPaint = true;
        settledAtDest = true;
        opts.onMode?.('city', true);
        notifyDestinationVisible(pointOpts?.label ?? 'world-point');
        return true;
      } finally {
        if (activeStratArc && activeStratArc.request === request) {
          finishStratArc(!settledAtDest);
        }
        if (request === flightRequest) {
          waitingForGround = false;
          opts.onAreaLoading?.(false);
        }
      }
    },
    setFlightPlan(destAirportCode: string | null, destRunwayId?: string) {
      if (!destAirportCode) {
        activeFlightPlanDestCode = null;
        activeFlightPlanDestRunwayId = undefined;
      } else {
        activeFlightPlanDestCode = destAirportCode;
        activeFlightPlanDestRunwayId = destRunwayId;
      }
      emitFlightHud(true);
      mustPaint = true;
    },
    async startScenicFlightPlan(planId: string) {
      if (!(await ensureBirdFlightStartedAsync())) return;
      const gen = ++flightSwitchGen;
      if (activeStratArc || waitingForGround) {
        ++flightRequest;
        abortActiveNav();
        waitingForGround = false;
        opts.onAreaLoading?.(false);
      }
      clearFlightPointerState(true);
      if (airlinerLoadingItami) {
        airlinerLoadingItami = false;
        opts.onAreaLoading?.(false);
        emitFlightHud(true);
      }
      const stillNeeded = () => birdFlying && gen === flightSwitchGen;
      airlinerLoadingItami = true;
      opts.onAreaLoading?.(true);
      emitFlightHud(true);
      try {
        const { mod, rig } = await ensureAirliner();
        if (!stillNeeded()) return;
        const plan = mod.SCENIC_FLIGHT_PLANS.find((p) => p.id === planId);
        if (!plan) return;

        activeFlightPlanDestCode = plan.destCode;
        activeFlightPlanDestRunwayId = plan.destRunwayId;
        airlinerApproachRunwayId = plan.destRunwayId;

        const originMeta = AIRPORTS_CATALOG.find(
          (a) => a.id === plan.originAirportId || a.iata === plan.originCode,
        );
        const destMeta = AIRPORTS_CATALOG.find(
          (a) => a.id === plan.destAirportId || a.iata === plan.destCode,
        );
        const originLat = originMeta?.lat ?? KYOTO.lat;
        const originLon = originMeta?.lon ?? KYOTO.lon;
        const destLat = destMeta?.lat ?? KYOTO.lat;
        const destLon = destMeta?.lon ?? KYOTO.lon;
        const originLocal = toLocal(originLat, originLon);
        const originKansai = originMeta ? isKansaiAirport(originMeta.id) : true;

        const phi1 = originLat * RAD;
        const phi2 = destLat * RAD;
        const dLon = (destLon - originLon) * RAD;
        const bearingDeg =
          ((Math.atan2(
            Math.sin(dLon) * Math.cos(phi2),
            Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon),
          ) /
            RAD) %
            360 +
            360) %
          360;
        const fwdX = Math.sin(bearingDeg * RAD);
        const fwdZ = -Math.cos(bearingDeg * RAD);

        if (originKansai) warmRegionalOnInteract?.();
        const regJob = originKansai && !regional && ensureRegionalGround
          ? ensureRegionalGround().catch(() => {})
          : Promise.resolve();
        const nwBundle = await ensureNationwide();
        if (!stillNeeded()) return;
        if (originKansai) {
          await regJob;
          if (!stillNeeded()) return;
        }

        const nwBudget = getNationwideBudget();
        if (!originKansai && nwBundle) {
          await Promise.all([
            nwBundle.ground.preloadArea(originLocal.x, originLocal.z, 22000, 4500, nwBudget, fwdX, fwdZ),
            awaitNationwideWarmup(nwBundle),
          ]);
          if (!stillNeeded()) return;
          await nwBundle.city.preloadArea(originLocal.x, originLocal.z, 2400, unifiedGroundAt, nwBudget);
          if (!stillNeeded()) return;
        } else if (originKansai && regional) {
          await Promise.allSettled([
            ensureAirports(regional.ground, 'high'),
            regional.preloadArea(originLocal.x, originLocal.z, plan.cruiseAltM, getRegionalBudget(), {
              focusX: originLocal.x,
              focusZ: originLocal.z,
              radiusM: 9000,
              timeoutMs: 4500,
              stillNeeded,
            }),
          ]);
          if (!stillNeeded()) return;
        }

        const gFn = originKansai ? (regional?.ground ?? unifiedGroundAt) : unifiedGroundAt;
        const originGroundY = gFn(originLocal.x, originLocal.z);
        const { sx, sy } = metricScaleAtLat(originLat);
        const departAheadM = 2500;
        const spawnX = originLocal.x + (fwdX * departAheadM) / sx;
        const spawnZ = originLocal.z + (fwdZ * departAheadM) / sy;
        const spawnY = THREE.MathUtils.clamp(plan.cruiseAltM, originGroundY + 1600, mod.AIRLINER_CEILING - 200);
        const spawnPitch = 1.5;

        const spawnState = mod.createAirlinerCruiseState(
          { x: spawnX, y: spawnY + mod.AIRLINER_CHASE_HEIGHT, z: spawnZ },
          bearingDeg,
          spawnPitch,
          birdSurfaceAt,
          JAPAN_BOUNDS,
          airlinerAssist,
        );
        spawnState.x = spawnX;
        spawnState.y = spawnY;
        spawnState.z = spawnZ;
        spawnState.yawDeg = bearingDeg;
        spawnState.pitchDeg = spawnPitch;
        spawnState.speed = 215;
        spawnState.throttle = 0.86;
        spawnState.engineN1 = 0.86;
        spawnState.vx = (fwdX * spawnState.speed) / sx;
        spawnState.vy = 0;
        spawnState.vz = (fwdZ * spawnState.speed) / sy;
        spawnState.wheelAgl = Math.max(0, spawnY - (gFn(spawnX, spawnZ) + mod.AIRLINER_GEAR_HEIGHT));
        spawnState.cruiseWarp = airlinerCruiseWarp;
        spawnState.cameraMode = resolveLiveAirlinerCameraMode();

        updateRenderOrigin(renderOrigin, spawnState.x, spawnState.z);
        syncRenderOriginGroups();
        adaptiveQuality.holdSettle(3.0);
        labels?.filter(null);
        waterReflection.invalidate();

        flightVehicle = 'airliner';
        birdRig?.setVisible(false);
        birdState = null;
        birdChase = null;
        catRig?.setVisible(false);
        catState = null;
        catChase = null;
        cancelDriveAutopilot();
        driveRig?.setVisible(false);
        driveState = null;
        driveChase = null;
        camera.up.set(0, 1, 0);
        clearKeys();
        resetAirlinerReplayState(true);
        airlinerState = spawnState;
        airlinerReplayRecorder?.record(spawnState, 0);
        airlinerLastGuidance = mod.findBestRunwayGuidance(airlinerState, gFn, plan.destRunwayId, { groundLoaded: isGroundLoaded });
        const fwd = viewForward(airlinerState.yawDeg, airlinerState.pitchDeg);
        airlinerChase = mod.createAirlinerChaseCamera(
          { x: airlinerState.x, y: airlinerState.y, z: airlinerState.z },
          fwd,
          { vx: airlinerState.vx, vy: airlinerState.vy, vz: airlinerState.vz },
          airlinerState,
          birdSurfaceAt,
          true,
        );
        rig.setVisible(true);
        rig.update(
          airlinerState,
          0,
          Boolean(opts.reducedMotion),
          renderOrigin.sx,
          renderOrigin.sy,
          airlinerChase?.rollDeg,
          resolveAirlinerCockpitCtx(airlinerState),
        );
        rig.group.position.set(
          worldToRenderX(renderOrigin, airlinerState.x),
          airlinerState.y,
          worldToRenderZ(renderOrigin, airlinerState.z),
        );
        rig.group.updateMatrixWorld(true);
        syncAirlinerGroundShadow(airlinerState);
        camera.position.set(airlinerChase.x, airlinerChase.y, airlinerChase.z);
        lastTarget.set(airlinerChase.lookX, airlinerChase.lookY, airlinerChase.lookZ);
        camWorldPos.copy(camera.position);
        camWorldTarget.copy(lastTarget);
        env.uPapiActive.value = 1;
        env.uPapiEye.value.set(
          worldToRenderX(renderOrigin, airlinerState.x),
          airlinerState.y,
          worldToRenderZ(renderOrigin, airlinerState.z),
        );
        setNearPlane(airlinerNearForCamera(airlinerState.cameraMode));
        updateZoom();

        freeCenter.set(airlinerState.x, airlinerState.y, airlinerState.z);
        lastRecenterAt = performance.now();
        recenterPending = false;
        if (!originKansai && nwBundle) {
          if (originMeta) nwBundle.airports.ensureAirport(originMeta.id, renderOrigin, gFn);
          nwBundle.ground.update(spawnState.x, spawnState.y, spawnState.z, fwdX, fwdZ, renderOrigin, nwBudget, false);
          nwBundle.city.update(spawnState.x, spawnState.y, spawnState.z, fwdX, fwdZ, renderOrigin, nwBudget, gFn, false, spawnState.x, spawnState.z);
          nwBundle.landmarks.update(spawnState.x, spawnState.z, renderOrigin, gFn, spawnState.y);
        } else {
          terrainRecenter?.(freeCenter, true);
          followForest?.(freeCenter, airlinerState.yawDeg);
          ensureCityRegion?.(freeCenter, airlinerState.yawDeg);
          ensureNearbyRegionalPhotos?.(freeCenter);
        }
        shadow.setRegion(shadowRegion(VIEW, freeCenter, true));
        shadow.invalidate(true);
        cloudHistory.invalidate();
        cloudBlur.invalidate();
        post.invalidateTaa();
        nextAreaCheck = performance.now() + 200;
        el.focus({ preventScroll: true });
        heroAudio.playModeChime('airliner');
        mustPaint = true;
      } finally {
        if (gen === flightSwitchGen) {
          airlinerLoadingItami = false;
          opts.onAreaLoading?.(false);
          emitFlightHud(true);
        }
      }
    },
    get flying() { return birdFlying; },
    get vehicle() { return flightVehicle; },
    getWorldPosition() {
      return { x: camWorldPos.x, y: camWorldPos.y, z: camWorldPos.z };
    },
    spaceMouse: {
      connect: () => {
        navlibError = null;
        navlib.disconnect();
        return spaceMouse.connect();
      },
      connectDriver: async (timeoutMs?: number) => {
        await spaceMouse.disconnect();
        return navlib.connect(timeoutMs);
      },
      disconnect: async () => {
        navlibError = null;
        navlib.disconnect();
        await spaceMouse.disconnect();
        opts.onSpaceMouse?.(getCombinedSpaceMouseStatus(), { ...spaceMouseSettings });
      },
      getSettings: () => ({ ...spaceMouseSettings }),
      setSettings(patch) {
        const next: SpaceMouseSettings = {
          mode: patch.mode === 'drone' ? 'drone' : patch.mode === 'earth' ? 'earth' : spaceMouseSettings.mode,
          direction: patch.direction === 'grab' ? 'grab' : patch.direction === 'camera' ? 'camera' : spaceMouseSettings.direction,
          speed:
            typeof patch.speed === 'number' && Number.isFinite(patch.speed)
              ? THREE.MathUtils.clamp(patch.speed, 0.25, 3)
              : spaceMouseSettings.speed,
          horizonLock: typeof patch.horizonLock === 'boolean' ? patch.horizonLock : spaceMouseSettings.horizonLock,
          dominant: typeof patch.dominant === 'boolean' ? patch.dominant : spaceMouseSettings.dominant,
        };
        spaceMouseSettings = next;
        mustPaint = true;
        opts.onSpaceMouse?.(getCombinedSpaceMouseStatus(), { ...spaceMouseSettings });
      },
      getStatus: () => getCombinedSpaceMouseStatus(),
    },
    gamepad: {
      getSettings: () => gamepadInput.getSettings(),
      setSettings: (patch) => {
        const next = gamepadInput.setSettings(patch);
        gamepadInvertY = next.invertY;
        mustPaint = true;
      },
      getStatus: () => gamepadInput.getStatus(),
    },
    get exploring(){return exploring;},
    get mode() {
      return flight ? flight.to : mode;
    },
    get view() {
      return view;
    },
    get worldJumpLabel() {
      return worldJumpView ? { ja: worldJumpView.ja, en: worldJumpView.en } : null;
    },
    get orbiting() { return !!VIEW.orbit; },
    startRide,
    stopRide(flyBack = false) {
      stopRideInternal(flyBack);
    },
    setRideRoute(routeId: string) {
      if (!rideCtrl) return false;
      const next = buildRideSession(routeId);
      if (!next) return false;
      rideCtrl.setRoute(routeId);
      rideSession = next;
      if (rideCtrl.active) {
        setNearPlane(next.route.kind === 'rail' ? RAIL_RIDE_NEAR : DEFAULT_NEAR);
        const { pose, snapshot } = rideCtrl.step(
          next,
          0,
          THREE.MathUtils.clamp(lookDrag.yaw, -110, 110),
          THREE.MathUtils.clamp(lookDrag.pitch, -55, 65),
          groundAt ?? (() => 40),
          Boolean(opts.reducedMotion),
        );
        camera.position.set(pose.pos.x, pose.pos.y, pose.pos.z);
        lastTarget.set(pose.target.x, pose.target.y, pose.target.z);
        rideRecenterAt.copy(camera.position);
        terrainRecenter?.(camera.position, true);
        shadow.setRegion(shadowRegion(VIEW, camera.position, true));
        post.invalidateTaa();
        emitRideState(snapshot, true);
        labels?.invalidateLayout();
        mustPaint = true;
      }
      return true;
    },
    setRideSeat(seat: RideSeat) {
      if (!rideCtrl) return;
      rideCtrl.setSeat(seat);
      if (rideCtrl.active && rideSession) {
        const { snapshot } = rideCtrl.step(
          rideSession,
          0,
          THREE.MathUtils.clamp(lookDrag.yaw, -110, 110),
          THREE.MathUtils.clamp(lookDrag.pitch, -55, 65),
          groundAt ?? (() => 40),
          Boolean(opts.reducedMotion),
        );
        post.invalidateTaa();
        emitRideState(snapshot, true);
        mustPaint = true;
      }
    },
    setRideProgress(progress: number) {
      if (!rideCtrl) return;
      rideCtrl.setProgress(progress);
      if (rideCtrl.active && rideSession) {
        const { snapshot } = rideCtrl.step(
          rideSession,
          0,
          THREE.MathUtils.clamp(lookDrag.yaw, -110, 110),
          THREE.MathUtils.clamp(lookDrag.pitch, -55, 65),
          groundAt ?? (() => 40),
          Boolean(opts.reducedMotion),
        );
        post.invalidateTaa();
        emitRideState(snapshot, true);
        mustPaint = true;
      }
    },
    setRidePaused(paused: boolean) {
      if (!rideCtrl) return;
      rideCtrl.setPaused(paused);
      if (rideCtrl.active && rideSession) {
        const { snapshot } = rideCtrl.step(
          rideSession,
          0,
          THREE.MathUtils.clamp(lookDrag.yaw, -110, 110),
          THREE.MathUtils.clamp(lookDrag.pitch, -55, 65),
          groundAt ?? (() => 40),
          Boolean(opts.reducedMotion),
        );
        emitRideState(snapshot, true);
        mustPaint = true;
      }
    },
    setRideSpeed(mult: number) {
      if (!rideCtrl) return;
      rideCtrl.setSpeedMult(mult);
      if (rideCtrl.active && rideSession) {
        const { snapshot } = rideCtrl.step(
          rideSession,
          0,
          THREE.MathUtils.clamp(lookDrag.yaw, -110, 110),
          THREE.MathUtils.clamp(lookDrag.pitch, -55, 65),
          groundAt ?? (() => 40),
          Boolean(opts.reducedMotion),
        );
        emitRideState(snapshot, true);
        mustPaint = true;
      }
    },
    get riding() { return Boolean(rideCtrl?.active); },
    showPhotoFovCone(spec, coneOpts) {
      if (!spec) {
        photoFovCone.hide(true);
        labels?.clearHover();
        mustPaint = true;
        return;
      }
      if (!scoutingLayers.fov && !coneOpts?.lock) return;
      photoFovCone.show(spec, coneOpts);
      mustPaint = true;
    },
    setScoutingLayer(layer, visible) {
      scoutingLayers[layer] = Boolean(visible);
      if (layer === 'fov' && !visible) {
        photoFovCone.hide(false);
      } else if (layer === 'pins') {
        labels?.setUserHidden(!visible && (exploring || birdFlying));
        if (!visible && !photoFovCone.locked) photoFovCone.hide(false);
      } else if (layer === 'rail' && !visible) {
        clearTrainFollow();
      } else if (layer === 'street') {
        setCoreStreetKitUserVisible?.(visible);
        setActiveRegionStreetKitUserVisible?.(visible);
      }
      mustPaint = true;
    },
    setWorldFrozen(frozen) {
      const next = Boolean(frozen);
      if (next === worldFrozen) return;
      worldFrozen = next;
      post.invalidateTaa();
      mustPaint = true;
    },
    get worldFrozen() {
      return worldFrozen;
    },
    cancelVantageFlight() {
      vantageRequestId++;
    },
    async flyToVantage(spec) {
      if (!Number.isFinite(spec.lat) || !Number.isFinite(spec.lon)) return false;
      const reqId = ++vantageRequestId;
      clearTrainFollow();
      const pt = toLocal(spec.lat, spec.lon);
      const inKansaiPt = inKansaiTerrainBox(pt.x, pt.z);
      const distM = Math.hypot(pt.x - camWorldPos.x, pt.z - camWorldPos.z);
      if ((!inKansaiPt && renderOrigin.inKansai) || distM > 35000) {
        const jumped = await this.flyToWorldPoint(pt.x, pt.z, {
          altM: Math.max(25, spec.aglM),
          label: labelLanguage === 'en' ? spec.labelEn : spec.labelJa,
          preserveFlight: false,
          forVantage: true,
        });
        if (!jumped || reqId !== vantageRequestId) return false;
      }
      if (reqId !== vantageRequestId) return false;
      setExploringInternal(true, false, false);
      const gnd = unifiedGroundAt(pt.x, pt.z);
      const safeGnd = Number.isFinite(gnd) ? gnd : 40;
      const toPos = new THREE.Vector3(pt.x, safeGnd + Math.max(12, spec.aglM), pt.z);
      resetLook();
      const startBearing = ((freeBearing % 360) + 360) % 360;
      const targetBearing = ((spec.bearingDeg % 360) + 360) % 360;
      const targetPitch = THREE.MathUtils.clamp(spec.pitchDeg, -85, 80);
      freeEase = {
        t: 0,
        dur: opts.reducedMotion ? 0.01 : 0.95,
        fromPos: freePosition.clone(),
        toPos,
        fromPitch: freePitch,
        toPitch: targetPitch,
        fromBearing: startBearing,
        toBearing: targetBearing,
        mode: 'free',
      };
      if (typeof spec.focalMm === 'number' && Number.isFinite(spec.focalMm) && spec.focalMm > 0) {
        this.setCameraFocalLength(spec.focalMm);
      }
      photoFovCone.pulse();
      mustPaint = true;
      return true;
    },
    pickTrainAt(clientX, clientY, hitRadiusPx) {
      if (!railFleet || !renderOrigin.inKansai || !loading.canDraw) return null;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return pickTrainAtScreenPoint(
        railFleet,
        camera,
        rect.width,
        rect.height,
        clientX - rect.left,
        clientY - rect.top,
        { hitRadiusPx },
      );
    },
    getTrainSnapshot(serviceIndex) {
      if (!railFleet || !renderOrigin.inKansai) return null;
      return getTrainServiceSnapshot(railFleet, serviceIndex, camera, width, height);
    },
    followTrain(serviceIndex) {
      if (serviceIndex === null) {
        clearTrainFollow();
        return true;
      }
      if (!railFleet || !renderOrigin.inKansai) return false;
      const pose = computeTrainFollowCameraPose(railFleet, serviceIndex, unifiedGroundAt, 32, 36, 72);
      if (!pose) return false;
      if (!exploring) setExploringInternal(true, false, false);
      if (cameraFocalMm !== null) {
        cameraFocalMm = null;
        updateZoom();
      }
      resetLook();
      freeEase = null;
      trainFollowIndex = serviceIndex;
      opts.onTrainFollowChange?.(serviceIndex);
      mustPaint = true;
      return true;
    },
    get followingTrainIndex() { return trainFollowIndex; },
    cutTo,
    prefetchView,
    cancelPendingCut,
    setCinemaActive(active: boolean) {
      cinemaActive = active;
      if (active) {
        vantageRequestId++;
        clearTrainFollow();
        labels?.clearHover();
        autoOrbitActive = false;
        if (birdFlying) setBirdFlightInternal(false, false);
        if (rideCtrl?.active) stopRideInternal(false);
      }
      if (!active) cancelPendingCut();
      idleCamera.pause();
      mustPaint = true;
    },
    t0: 0,
    resize(w, h, d) {
      width = w;
      height = h;
      stageDpr = d;
      camera.aspect = w / h;
      labels?.invalidateLayout();
      // about 68° across on a wide screen: Kyoto Tower and Toji on the left to Nijo Castle and Atago on the right
      baseFov = THREE.MathUtils.clamp((2 * Math.atan(Math.tan(34 * RAD) / camera.aspect)) / RAD, 36, 66);
      updateZoom();
      adaptiveQuality.setMaxDpr(effectiveMaxDpr(w, h, d));
      pendingPixelRatio = null;
      setResolution(adaptiveQuality.pixelRatio);
      // Resizing the drawing buffer clears it to transparent; the immediate follow-up render must never be skipped.
      mustPaint = true;
    },
    onContextLost() {
      contextLost = true;
      clearFlightPointerState(false);
      flushPendingCaptures(null);
      clearUploadedTextures(renderer);
      waterReflection.invalidate();
      cloudHistory.invalidate();
      cloudBlur.invalidate();
      regional?.trimDistant();
      if (coarse) {
        writeSustainedTier0(typeof localStorage !== 'undefined' ? localStorage : null, true);
      }
      opts.onContextLost?.();
    },
    onContextRestored() {
      contextLost = false;
      try {
        if (renderer.getContext().isContextLost() || hasReleasedStaticBuffers()) {
          if (coarse) {
            writeSustainedTier0(typeof localStorage !== 'undefined' ? localStorage : null, true);
          }
          const storage = typeof sessionStorage !== 'undefined' ? sessionStorage : null;
          if (typeof location !== 'undefined' && shouldReloadAfterContextLoss(storage)) {
            location.reload();
            return;
          }
          // Circuit-breaker tripped (already reloaded recently): attempt in-place safe recovery at lowest tier
          // rather than trapping mobile browsers in an endless reload loop.
          if (adaptiveQuality.preset === 'auto' && adaptiveQuality.tier > 0) {
            adaptiveQuality.setPreset('lowest');
            applyQualityTier(true);
          }
        }
        rebuildCoreRoads?.();
        rebuildRegionRoads?.();
        cloudHistory.invalidate();
        cloudBlur.invalidate();
        cloudMotionBudget.reset();
        restoreVoxelForest?.();
        waterReflection.invalidate();
        shadow.invalidate(true);
        mustPaint = true;
        opts.onContextRestored?.();
      } catch (error) {
        console.warn('WebGL recovery failed', error);
        const storage = typeof sessionStorage !== 'undefined' ? sessionStorage : null;
        if (typeof location !== 'undefined' && shouldReloadAfterContextLoss(storage)) {
          location.reload();
        }
      }
    },
    render(t) {
      // The poster covers startup. Avoid rendering an invisible, incomplete scene
      // while the page is already usable; draw once after the complete scene is built.
      if (contextLost) return;
      if (!loading.canDraw || (!mustPaint && !frameQueue.available())) return;
      const travel = opts.cloudTravelMinutes?.() ?? 0;
      const nowSec = performance.now() / 1000;
      const precipActive = adaptiveQuality.tier > 0 && (currentAtmo.rainIntensity > 0.005 || currentAtmo.snowIntensity > 0.005);
      const userActive = Boolean(
        heldPointers.size || keys.size || touchMove.forward || touchMove.side || touchMove.up ||
        flight || activeStratArc || birdFlying || rideCtrl?.active || cinemaActive || autoOrbitActive || freeEase ||
        lastGamepadActive || gamepadInput.getStatus().connected ||
        clouds.transitioning || atmoElapsed < ATMO_TRANSITION_SEC ||
        (!worldFrozen && (precipActive || currentStormFlash > 0.002)) || wetnessState.transitioning ||
        photoFovCone.animating || trainFollowIndex !== null ||
        Math.abs(travel) > 1e-4 || Math.abs(lookDrag.vx) > 0.05 || Math.abs(lookDrag.vy) > 0.05 ||
        Math.abs(panVel.vx) > 0.05 || Math.abs(panVel.vz) > 0.05 || pendingPixelRatio !== null
      );
      if (userActive || mustPaint) stationarySince = 0;
      // When the camera and time-of-day are completely still for >2 s (e.g. paused home view or parked explore),
      // pace WebGL redraws to ~15 Hz to save battery while keeping clouds, water, and beacons animating gently.
      const idlePacing = !userActive && !mustPaint && stationarySince > 0 && (nowSec - stationarySince) >= 2.0;
      if (idlePacing && nowSec - lastPacedRenderSec < (1 / 15)) return;
      lastPacedRenderSec = nowSec;
      const frameCpuStart = performance.now();
      // Apply deferred adaptive-DPR resizes before drawing so setSize() never wipes a finished frame.
      if (pendingPixelRatio !== null) {
        const nextRatio = pendingPixelRatio;
        pendingPixelRatio = null;
        if (Math.abs(nextRatio - pixelRatio) > 0.01) setResolution(nextRatio);
      }
      mustPaint = false;
      const dt = Math.min(0.1, Math.max(0, t - lastT));
      lastT = t;
      clock = t;
      if (firstDrawClock === null) firstDrawClock = t;
      const simDt = worldFrozen ? 0 : dt;
      simClockSec += simDt;
      const date=opts.now();
      applyTime(date, simClockSec, simDt);
      const activeClimate = climateOf(season, lastJstMonth);
      const cloudSeconds=cloudClock.step(worldFrozen ? 0 : travel, simDt, opts.reducedMotion || worldFrozen);
      const cloudFrame=cloudMotion.step(
        cloudSeconds,
        simDt,
        lastAtmoSnap ? lastAtmoSnap.windVec : clouds.weather.wind,
        opts.reducedMotion || worldFrozen,
      );
      lastCloudFrameSeconds = cloudFrame.seconds;
      const atmoSnap = atmoSim.step({
        cloudSeconds: cloudFrame.seconds,
        jstMinutes: lastMistMinutesJst,
        climate: activeClimate,
        category: resolveWeatherCategory(),
        baseWeather: clouds.weather,
        liveWeather,
        reducedMotion: Boolean(opts.reducedMotion || worldFrozen),
      });
      lastAtmoSnap = atmoSnap;
      clouds.uniforms.uWind.value.set(atmoSnap.windOffset[0], atmoSnap.windOffset[1]);
      clouds.setAtmosphereDynamics(
        atmoSnap.windDir,
        atmoSnap.convectPhase,
        atmoSnap.thermo,
        atmoSnap.slab,
        dt,
      );
      env.uSunRayBlur.value.set(cloudFrame.blur[0],cloudFrame.blur[1]);
      env.uSunRayMotion.value=sunRayMotion.step(cloudFrame.seconds,env.uSunDir.value,simDt,opts.reducedMotion || worldFrozen);
      const shadowFrame=cloudShadowMotion.step(cloudSeconds,simDt,clouds.weather.wind,env.uSunDir.value,opts.reducedMotion || worldFrozen);
      const shadowSnap = Boolean(opts.reducedMotion || worldFrozen || !shadowWindInit);
      const targetShadowX = atmoSnap.windOffset[0];
      const targetShadowZ = atmoSnap.windOffset[1];
      if (shadowSnap) {
        shadowWindX = targetShadowX;
        shadowWindZ = targetShadowZ;
        shadowVelX = 0;
        shadowVelZ = 0;
        shadowWindInit = true;
      } else if (simDt > 0) {
        const h = Math.min(0.1, simDt);
        const omega = 1.75;
        const decay = Math.exp(-omega * h);
        const dx = shadowWindX - targetShadowX;
        const tx = (shadowVelX + omega * dx) * h;
        shadowWindX = targetShadowX + (dx + tx) * decay;
        shadowVelX = (shadowVelX - omega * tx) * decay;
        const dz = shadowWindZ - targetShadowZ;
        const tz = (shadowVelZ + omega * dz) * h;
        shadowWindZ = targetShadowZ + (dz + tz) * decay;
        shadowVelZ = (shadowVelZ - omega * tz) * decay;
      }
      env.uCloudShadowWind.value.set(shadowWindX, shadowWindZ);
      env.uCloudShadowSun.value.set(shadowFrame.sunDir[0],shadowFrame.sunDir[1],shadowFrame.sunDir[2]);
      env.uCloudShadowBlur.value.set(shadowFrame.blur[0],shadowFrame.blur[1]);
      placeCamera(dt);
      const originRebased = updateRenderOrigin(renderOrigin, camWorldPos.x, camWorldPos.z);
      syncRenderOriginGroups();
      const camGroundYNow = groundAt?.(camWorldPos.x, camWorldPos.z) ?? 40;
      syncValleyMistUniforms(camGroundYNow, dt, originRebased);
      snow.setGroundY(camGroundYNow);
      seasonalDriftInput.spring = env.uSpring.value;
      seasonalDriftInput.autumn = env.uAutumn.value;
      seasonalDriftInput.snow = Math.max(env.uSnow.value, currentAtmo.snowIntensity, snow.points.visible ? 1 : 0);
      seasonalDriftInput.rainIntensity = currentAtmo.rainIntensity;
      seasonalDriftInput.stormIntensity = currentAtmo.stormIntensity;
      seasonalDriftInput.camAgl = Math.max(0, camera.position.y - camGroundYNow);
      seasonalDriftInput.tier = adaptiveQuality.tier;
      seasonalDriftInput.reducedMotion = Boolean(opts.reducedMotion);
      seasonalDriftInput.suppressed =
        !seasonalDriftWarmed ||
        (birdFlying && flightVehicle === 'airliner' && airlinerState?.cameraMode === 'cockpit');
      seasonalDrift.update(
        seasonalDriftInput,
        camGroundYNow,
        camera.near,
        renderOrigin.ox * renderOrigin.sx,
        renderOrigin.oz * renderOrigin.sy,
      );
      if (renderOrigin.inKansai) {
        env.uSnowLatScale.value = 1.0;
        env.uSnowAltFloor.value = 90.0;
      } else {
        const snowLatNow = computeSnowLatitudeParams(fromLocal(camWorldPos.x, camWorldPos.z).lat);
        env.uSnowLatScale.value = snowLatNow.latScale;
        env.uSnowAltFloor.value = snowLatNow.altFloor;
        if (env.uSnowLatScale.value < 0.05) snow.points.visible = false;
      }
      if (originRebased) {
        applyShadowRegionInRenderSpace();
        shadow.invalidate(true);
        cloudHistory.invalidate();
        cloudBlur.invalidate();
        post.invalidateTaa();
      }
      if (heroOpened && (birdFlying || exploring)) {
        const distFromKyoto = Math.hypot(camWorldPos.x, camWorldPos.z);
        const nearLocalTravelEdge =
          travelBounds !== JAPAN_BOUNDS &&
          (camWorldPos.x < travelBounds[0] + 2500 ||
            camWorldPos.x > travelBounds[2] - 2500 ||
            camWorldPos.z < travelBounds[1] + 2500 ||
            camWorldPos.z > travelBounds[3] - 2500);
        if (!regional && ensureRegionalGround && (camera.position.y > 1600 || distFromKyoto > 15000 || nearLocalTravelEdge)) {
          warmRegionalOnInteract?.();
          void ensureRegionalGround();
        }
        if (travelBounds !== JAPAN_BOUNDS) {
          // Only trigger nationwide streaming near Kansai's outer rim (never from Kyoto's inner 11 km hf.bounds!).
          if (nearNationwideEdge(camWorldPos.x, camWorldPos.z)) {
            warmRegionalOnInteract?.();
            if (!regional && ensureRegionalGround) void ensureRegionalGround();
            if (!nationwide && !nationwideLoad) void ensureNationwide();
          }
        }
      }
      const kyotoLampsVis = renderOrigin.inKansai && env.uCity.value > 0.16 && camera.position.lengthSq() < 65000 * 65000;
      if (kyotoLamps) kyotoLamps.visible = kyotoLampsVis;
      if (basinLampsMesh) basinLampsMesh.visible = kyotoLampsVis;
      if (bonfirePoints) {
        bonfirePoints.visible = renderOrigin.inKansai && env.uCity.value > 0.01;
      }
      if (activeRegionGroup) {
        activeRegionGroup.visible = renderOrigin.inKansai;
      }
      if (renderOrigin.inKansai) {
        updateBasinLod?.();
        if (!coarseOverviewsLoaded && camera.position.x * camera.position.x + camera.position.z * camera.position.z > 14000 * 14000) {
          loadCoarseOverviews?.();
        }
        updateFireworks?.(camera, simDt, pxPerM);
      } else {
        if (basinLodDetail) basinLodDetail.visible = false;
        kyotoDetailVisible = false;
      }
      const regionalTime=performance.now()/1000;
      camera.getWorldDirection(regionalDirection);
      const horizontal=Math.hypot(regionalDirection.x,regionalDirection.z)||1;
      const dirX=regionalDirection.x/horizontal,dirZ=regionalDirection.z/horizontal;
      const budget=getRegionalBudget();
      // Lazily activate nationwide Japan streaming ONLY when leaving or approaching Kansai's outer rim (+0 B / +0 ms on Kyoto startup).
      const nwZoneActive = !renderOrigin.inKansai || nearNationwideEdge(camWorldPos.x, camWorldPos.z);
      if (nwZoneActive) {
        nwVisited = true;
        nwCachesTrimmed = false;
      }
      if (nwZoneActive && !nationwide && !nationwideLoad) {
        void ensureNationwide();
      }
      let nwHasResident = false;
      if (nationwide) {
        let cachedGroundStats = nationwide.ground.getStats();
        let cachedCityStats = nationwide.city.getStats();
        const checkAnyResident = () =>
          cachedGroundStats.residentTiles > 0 ||
          cachedCityStats.residentCityTiles > 0 ||
          cachedCityStats.skylineTowers > 0 ||
          (cachedCityStats.horizonInstances ?? 0) > 0 ||
          nationwide!.landmarks.getMountedIds().length > 0 ||
          nationwide!.airports.getMountedIds().length > 0 ||
          nationwide!.living.getStats().activeDrawCalls > 0;
        nwHasResident = checkAnyResident();
        if (!waitingForGround && !airlinerLoadingItami && (nwZoneActive || originRebased || nwHasResident)) {
          const nwBudget = getNationwideBudget();
          // Inside central Kyoto (`!nwZoneActive`), pass zero-fetch drain budgets to ground & city so returning from
          // Tokyo/Sapporo/Okinawa immediately rebases & evicts distant tiles and colliders without fetching Kyoto tiles.
          const nwGroundBudget = nwZoneActive
            ? nwBudget
            : { ...nwBudget, maxTerrainTiles: 0, maxConcurrentIdle: 0, maxConcurrentFlight: 0, maxUploadsPerFrame: 0 };
          const nwCityBudget = nwZoneActive
            ? nwBudget
            : { ...nwBudget, maxCityTiles: 0, maxConcurrentIdle: 0, maxConcurrentFlight: 0, maxUploadsPerFrame: 0 };
          const fastFlight = Boolean(
            birdFlying && (
              (flightVehicle === 'airliner' && (airlinerState?.cruiseWarp || (airlinerState?.speed ?? 0) > 130)) ||
              (birdState && birdState.speed > 75)
            ),
          );
          const orbitingTarget = !exploring && !birdFlying && !rideCtrl?.active && !flight && mode === 'city' && Boolean(VIEW.orbit);
          let detailWorldX: number;
          let detailWorldZ: number;
          let nwStreamDirX = dirX;
          let nwStreamDirZ = dirZ;
          if (birdFlying && flightVehicle === 'eagle' && birdState && birdFlightMod) {
            const focus = birdFlightMod.computeEagleStreamFocus(birdState, 2.6, camGroundYNow);
            nwStreamDirX = focus.fwdX;
            nwStreamDirZ = focus.fwdZ;
            detailWorldX = focus.focusWx;
            detailWorldZ = focus.focusWz;
          } else if (birdFlying && flightVehicle === 'airliner' && airlinerState && airlinerMod) {
            const activePlan = activeFlightPlanDestCode
              ? airlinerMod.evaluateFlightPlan(airlinerState, activeFlightPlanDestCode, activeFlightPlanDestRunwayId)
              : null;
            const focus = airlinerMod.computeAirlinerStreamFocus(airlinerState, 3.5, {
              flightPlan: activePlan,
              targetRunwayId: activeFlightPlanDestRunwayId ?? airlinerApproachRunwayId,
              groundY: camGroundYNow,
            });
            nwStreamDirX = focus.fwdX;
            nwStreamDirZ = focus.fwdZ;
            detailWorldX = focus.focusWx;
            detailWorldZ = focus.focusWz;
          } else if (orbitingTarget) {
            detailWorldX = camWorldTarget.x;
            detailWorldZ = camWorldTarget.z;
          } else {
            const aheadM = THREE.MathUtils.clamp(Math.max(0, camWorldPos.y - camGroundYNow) * 0.65 + 180, 180, 450);
            detailWorldX = camWorldPos.x + (dirX * aheadM) / (renderOrigin.sx || 1);
            detailWorldZ = camWorldPos.z + (dirZ * aheadM) / (renderOrigin.sy || 1);
          }
          const nwFlightSpeedMps = birdFlying
            ? (flightVehicle === 'airliner'
                ? (airlinerState?.speed ?? 0)
                : flightVehicle === 'cat'
                  ? (catState ? Math.hypot(catState.vx, catState.vz) : 0)
                  : flightVehicle === 'car'
                    ? (driveState ? Math.abs(driveState.speed) : 0)
                    : (birdState?.speed ?? 0))
            : 0;
          nationwide.ground.update(
            camWorldPos.x,
            camWorldPos.y,
            camWorldPos.z,
            nwStreamDirX,
            nwStreamDirZ,
            renderOrigin,
            nwGroundBudget,
            fastFlight,
            detailWorldX,
            detailWorldZ,
            nwFlightSpeedMps,
          );
          if (!nwZoneActive && renderOrigin.inKansai) {
            if (cachedCityStats.residentCityTiles > 0 || cachedCityStats.skylineTowers > 0 || (cachedCityStats.horizonInstances ?? 0) > 0 || cachedCityStats.activeColliderSources > 0 || cachedCityStats.pendingRequests > 0) {
              nationwide.city.drainForKansai();
            }
          } else {
            // Clamp z16 building streaming focus near the aircraft foreground (<= 1000 m ahead) even when
            // terrain DEM looks 3.5+ km ahead to the runway, so approaching aircraft always fly over dense 3D buildings.
            const cityFocusAheadM = THREE.MathUtils.clamp(Math.max(0, camWorldPos.y - camGroundYNow) * 1.4 + 450, 450, 1000);
            const rawDx = (detailWorldX - camWorldPos.x) * (renderOrigin.sx || 1);
            const rawDz = (detailWorldZ - camWorldPos.z) * (renderOrigin.sy || 1);
            const rawDist = Math.hypot(rawDx, rawDz);
            const cityDetailX = rawDist > cityFocusAheadM
              ? camWorldPos.x + (nwStreamDirX * cityFocusAheadM) / (renderOrigin.sx || 1)
              : detailWorldX;
            const cityDetailZ = rawDist > cityFocusAheadM
              ? camWorldPos.z + (nwStreamDirZ * cityFocusAheadM) / (renderOrigin.sy || 1)
              : detailWorldZ;
            nationwide.city.update(camWorldPos.x, camWorldPos.y, camWorldPos.z, nwStreamDirX, nwStreamDirZ, renderOrigin, nwCityBudget, unifiedGroundAt, fastFlight, cityDetailX, cityDetailZ);
          }
          const camAglNw = Math.max(0, camWorldPos.y - camGroundYNow);
          nationwide.living.update(simDt, camWorldPos.x, camWorldPos.z, adaptiveQuality.tier, renderOrigin.inKansai, renderOrigin, Boolean(opts.reducedMotion || worldFrozen), fastFlight, camAglNw);
          nationwide.landmarks.update(camWorldPos.x, camWorldPos.z, renderOrigin, unifiedGroundAt, camera.position.y);
          nationwide.fujiClouds.setForcedIntensity(!worldJumpView && view === 'fujiUnkai' && !birdFlying && !exploring && mode === 'city' ? 0.95 : null);
          nationwide.fujiClouds.update(camWorldPos.x, camWorldPos.z, camWorldPos.y, renderOrigin);
          const playerPosForAirports = birdFlying
            ? (flightVehicle === 'airliner' ? airlinerState : flightVehicle === 'cat' ? catState : flightVehicle === 'car' ? driveState : birdState)
            : undefined;
          nationwide.airports.update(camWorldPos.x, camWorldPos.z, renderOrigin, unifiedGroundAt, simClockSec, playerPosForAirports, sampleUnifiedGround);
          cachedGroundStats = nationwide.ground.getStats();
          const mountedLandmarksKey = nationwide.landmarks.getMountedIds().join(',');
          if (!renderOrigin.inKansai && (mountedLandmarksKey !== lastNwLandmarksKey || cachedGroundStats.residentTiles !== lastNwGroundResident)) {
            lastNwLandmarksKey = mountedLandmarksKey;
            lastNwGroundResident = cachedGroundStats.residentTiles;
            waterReflection.markDirty();
          }
          if (
            renderOrigin.inKansai &&
            !nwZoneActive &&
            nwVisited &&
            !nwCachesTrimmed &&
            cachedGroundStats.residentTiles === 0
          ) {
            nationwide.ground.trimCaches();
            nationwide.city.drainForKansai();
            nwCachesTrimmed = true;
          }
          cachedCityStats = nationwide.city.getStats();
          nwHasResident = checkAnyResident();
        }
      }
      nationwideMetricGroup.visible = nwWarmupComplete && (nwZoneActive || nwHasResident);
      trueMetricGroup.visible = nwWarmupComplete && (nwZoneActive || nwHasResident);
      const camAglNow = Math.max(0, camWorldPos.y - camGroundYNow);
      // Keep far/near <= 100,000:1 during low-angle Cat Walk (near = 0.28 m -> far = 28 km)
      // so 24-bit depth never saturates >= 0.99999 across mid-distant skylines or mountains;
      // during stratospheric arcs ensure far >= 265 km so the archipelago Earth plane never hard-clips.
      const targetFar = activeStratArc
        ? Math.max(265000, effectiveHorizonFar(adaptiveQuality.tier, camAglNow) + 45000)
        : (birdFlying && (flightVehicle === 'cat' || flightVehicle === 'car')
          ? (flightVehicle === 'car' ? 32000 : 28000)
          : Math.max(150000, effectiveHorizonFar(adaptiveQuality.tier, camAglNow) + 45000));
      if (Math.abs(camera.far - targetFar) > 4000) {
        camera.far = targetFar;
        camera.updateProjectionMatrix();
      }
      // Hold departure high-res aerial imagery & nearby buildings during the first half of a flight,
      // then center on the destination/orbit landmark (so wide airports & lakes load crisp edge-to-edge).
      const photoTarget = flight
        ? (flight.t >= 0.45 ? flight.destCenter : undefined)
        : (!exploring && !birdFlying && !rideCtrl?.active && mode === 'city' && VIEW.orbit ? VIEW.orbit.center : undefined);
      const isAirlinerApproach = Boolean(
        birdFlying &&
        flightVehicle === 'airliner' &&
        airlinerLastGuidance &&
        (airlinerLastGuidance.inApproachCone || airlinerLastGuidance.overRunway),
      );
      const approachPhotoTarget = isAirlinerApproach && airlinerLastGuidance
        ? {
            x: airlinerLastGuidance.runway.startX + (airlinerLastGuidance.runway.ux * 250) / airlinerLastGuidance.runway.sx,
            z: airlinerLastGuidance.runway.startZ + (airlinerLastGuidance.runway.uz * 250) / airlinerLastGuidance.runway.sy,
          }
        : undefined;
      if (!airlinerLoadingItami) {
        if (renderOrigin.inKansai && !waitingForGround) {
          regional?.update(camera.position.x,camera.position.z,camera.position.y,regionalTime,photoTarget ?? approachPhotoTarget,dirX,dirZ,budget,regionalDirection.y,birdFlying,isAirlinerApproach);
          const nextBayHandoff=regional?.bayHandoffReady()?1:0;
          bayHandoff.value=nextBayHandoff;
          if(terrainBayHandoff)terrainBayHandoff.value=nextBayHandoff;
          syncTerrainLiveSlots?.(camera.position.x,camera.position.z);
          let detailEye:{x:number;z:number}=flight&&flight.t>=0.48
            ? flight.destCenter
            : (!exploring&&!birdFlying&&!rideCtrl?.active&&mode==='city'&&VIEW.orbit?VIEW.orbit.center:camera.position);
          if(exploring && !birdFlying && !rideCtrl?.active && !flight){
            const exploreAlt=Math.max(0,camera.position.y-(groundAt?.(camera.position.x,camera.position.z)??0));
            const detailAhead=Math.min(exploreAlt*0.9,Math.min(900,budget.detailRadius*240));
            detailEye={x:camera.position.x+dirX*detailAhead,z:camera.position.z+dirZ*detailAhead};
          }
          if(regionalCity){
            regionalCity.update(detailEye.x,detailEye.z,dirX,dirZ,regionalTime,activeRegionBox,camera.position,budget,pxPerM,dt,Boolean(flight || birdFlying));
          }
        }
      }
      const expoDistance=Math.hypot(camera.position.x-expoAnchor.x,camera.position.z-expoAnchor.z);
      if(expoDistance<8500 && !expo && !preparingExpo && regionalTime>=retryExpoAt){
        preparingExpo=true;
        void import('./regional-expo').then(({expoGrounds})=>{expo=expoGrounds(kansaiScene,env,camera,renderer,prepare);})
          .catch(error=>{retryExpoAt=performance.now()/1000+20;console.warn('Expo archive unavailable',error);})
          .finally(()=>{preparingExpo=false;});
      }
      if(expo && expoDistance>11000){expo.dispose();expo=undefined;}
      else if(expo){camera.updateMatrixWorld();expo.update();}
      // Switch camera & dynamic overlays into Floating Render Origin space for GPU submission (strict no-op inside Kansai).
      const useFloatingRender = !renderOrigin.inKansai;
      if (useFloatingRender) {
        camera.position.set(
          worldToRenderX(renderOrigin, camWorldPos.x),
          camWorldPos.y,
          worldToRenderZ(renderOrigin, camWorldPos.z),
        );
        camera.lookAt(
          worldToRenderX(renderOrigin, camWorldTarget.x),
          camWorldTarget.y,
          worldToRenderZ(renderOrigin, camWorldTarget.z),
        );
        sky.mesh.position.copy(camera.position);
        celestial.group.position.copy(camera.position);
        clouds.mesh.position.copy(camera.position);
      }
      // birdRoot / planeRoot sit at local (0, 0, 0) so GPU vertex/instance buffers stay near zero;
      // anchor each rig group in render-origin space (equals canonical coords inside Kansai).
      if (birdFlying && birdState && birdRig) {
        birdRig.group.position.set(
          worldToRenderX(renderOrigin, birdState.x),
          birdState.y,
          worldToRenderZ(renderOrigin, birdState.z),
        );
        birdRig.group.updateMatrixWorld(true);
      } else if (birdRig && (birdRig.group.position.x !== 0 || birdRig.group.position.y !== 0 || birdRig.group.position.z !== 0)) {
        birdRig.group.position.set(0, 0, 0);
        birdRig.group.updateMatrixWorld(true);
      }
      if (birdFlying && airlinerState && airlinerRig) {
        airlinerRig.group.position.set(
          worldToRenderX(renderOrigin, airlinerState.x),
          airlinerState.y,
          worldToRenderZ(renderOrigin, airlinerState.z),
        );
        airlinerRig.group.updateMatrixWorld(true);
        syncAirlinerGroundShadow(airlinerState);
        env.uPapiEye.value.set(
          worldToRenderX(renderOrigin, airlinerState.x),
          airlinerState.y,
          worldToRenderZ(renderOrigin, airlinerState.z),
        );
      } else {
        airlinerGroundShadow?.setVisible(false);
        if (airlinerRig && (airlinerRig.group.position.x !== 0 || airlinerRig.group.position.y !== 0 || airlinerRig.group.position.z !== 0)) {
          airlinerRig.group.position.set(0, 0, 0);
          airlinerRig.group.updateMatrixWorld(true);
        }
      }
      if (birdFlying && flightVehicle === 'cat' && catState && catRig) {
        catRig.group.position.set(
          worldToRenderX(renderOrigin, catState.x),
          catState.y,
          worldToRenderZ(renderOrigin, catState.z),
        );
        catRig.group.updateMatrixWorld(true);
      } else if (catRig && (catRig.group.position.x !== 0 || catRig.group.position.y !== 0 || catRig.group.position.z !== 0)) {
        catRig.group.position.set(0, 0, 0);
        catRig.group.updateMatrixWorld(true);
      }
      if (birdFlying && flightVehicle === 'car' && driveState && driveRig) {
        driveRig.group.position.set(
          worldToRenderX(renderOrigin, driveState.x),
          driveState.y,
          worldToRenderZ(renderOrigin, driveState.z),
        );
        driveRig.group.updateMatrixWorld(true);
      } else if (driveRig && (driveRig.group.position.x !== 0 || driveRig.group.position.y !== 0 || driveRig.group.position.z !== 0)) {
        driveRig.group.position.set(0, 0, 0);
        driveRig.group.updateMatrixWorld(true);
      }
      // Project active water-skimming wake knots into final floating-origin GPU render space AFTER updateRenderOrigin()
      waterWake.syncRenderOrigin(renderOrigin);
      if (photoFovCone.active) {
        const coneBright = THREE.MathUtils.lerp(0.90, 0.13, env.uCity.value);
        const animatingCone = photoFovCone.update(
          dt,
          coneWorldToRender,
          unifiedGroundAt,
          camera.position,
          coneBright,
        );
        if (animatingCone) mustPaint = true;
      }
      try {
      clouds.prepareField(renderer,camera.position,!heroOpened);
      if (clouds.noiseRevision !== lastCloudNoiseRevision) {
        lastCloudNoiseRevision = clouds.noiseRevision;
        cloudHistory.invalidate();
        cloudBlur.invalidate();
      }
      const trafficLights = env.uCity.value > 0;
      // The clock can move across dusk even when reduced motion holds cars still.
      if (driveCars && renderOrigin.inKansai) {
        carAccumDt += simDt;
        const camAlt = Math.max(0, camWorldPos.y - (groundAt?.(camWorldPos.x, camWorldPos.z) ?? 40));
        const carRate = trainFollowIndex !== null
          ? 240
          : effectiveCarsHz(getEffectBudget().carsHz, { birdFlying, altitudeM: camAlt, exploring });
        const carInterval = trainFollowIndex !== null ? 0 : 1 / carRate;
        if (lastTrafficLights !== trafficLights || (simDt > 0 && carAccumDt >= carInterval)) {
          driveCars(carAccumDt);
          carAccumDt = 0;
          lastTrafficLights = trafficLights;
        }
      } else if (!renderOrigin.inKansai) {
        resetTrafficAudioProbe(trafficAudioProbe);
      }
      if (simDt > 0 && !opts.reducedMotion && renderOrigin.inKansai) {
        const avoidPos = birdFlying && flightVehicle === 'airliner' && airlinerState ? airlinerState : null;
        aircraft?.update(simDt, avoidPos);
      }
      const half = Math.atan(Math.tan((camera.fov * RAD) / 2) * camera.aspect);
      camera.getWorldDirection(forward);
      if (userActive) {
        stationarySince = 0;
      } else {
        const camMoved =
          !Number.isFinite(prevIdleCamPos.x) ||
          camWorldPos.distanceToSquared(prevIdleCamPos) > 0.0004 ||
          forward.distanceToSquared(prevIdleCamDir) > 1e-7;
        if (camMoved) stationarySince = 0;
        else if (stationarySince === 0) stationarySince = nowSec;
      }
      prevIdleCamPos.copy(camWorldPos);
      prevIdleCamDir.copy(forward);
      const az = Math.atan2(forward.x, -forward.z);
      const top = Math.asin(THREE.MathUtils.clamp(forward.y, -1, 1)) + camera.fov * RAD / 2;
      meteors.update(simClockSec, simDt, camera.position, { az, half, top }, Math.min(1, env.uStars.value), pxPerM);
      if (Boolean(opts.reducedMotion) !== lastTaaReducedMotion) {
        lastTaaReducedMotion = Boolean(opts.reducedMotion);
        const taaCfg = resolveTaaConfig(activeTaaMode, adaptiveQuality.tier, coarse, lastTaaReducedMotion);
        post.setTaa(taaCfg, syncDepthConsumers);
        el.dataset.taa = taaCfg.enabled ? (taaCfg.renderScale < 0.995 ? 'tsr' : 'taa') : 'off';
        updatePointScale();
      }
      if (
        renderOrigin.ox !== lastTaaOriginOx ||
        renderOrigin.oz !== lastTaaOriginOz ||
        renderOrigin.inKansai !== lastTaaOriginInKansai
      ) {
        lastTaaOriginOx = renderOrigin.ox;
        lastTaaOriginOz = renderOrigin.oz;
        lastTaaOriginInKansai = renderOrigin.inKansai;
        post.invalidateTaa();
      }
      // Render opaque scene + resolve depth first so clouds raymarch & composite against live scene depth without feedback loops.
      const liveFlightSpeed = birdFlying
        ? (flightVehicle === 'airliner'
            ? (airlinerState?.speed ?? 0)
            : flightVehicle === 'cat'
              ? (catState ? Math.hypot(catState.vx, catState.vz) : 0)
              : flightVehicle === 'car'
                ? (driveState ? Math.abs(driveState.speed) : 0)
                : (birdState?.speed ?? 0))
        : 0;
      const vehicleMoving = Boolean(
        birdFlying && (
          flightVehicle === 'cat'
            ? liveFlightSpeed > 0.08
            : flightVehicle === 'car'
              ? liveFlightSpeed > 0.1
              : liveFlightSpeed > 0.25
        ),
      );
      const exploreMoving = Boolean(
        keys.size > 0 ||
        touchMove.forward || touchMove.side || touchMove.up ||
        lastGamepadActive ||
        autoOrbitActive || freeEase || navlibMoving || trainFollowIndex !== null ||
        heldPointers.size > 0 ||
        Math.abs(lookDrag.vx) > 0.25 || Math.abs(lookDrag.vy) > 0.25 ||
        Math.abs(panVel.vx) > 0.25 || Math.abs(panVel.vz) > 0.25,
      );
      const taaMotionBoost = vehicleMoving || flight || activeStratArc || rideCtrl?.active || exploreMoving ? 0.85 : 0.0;
      const drawScene = () => renderOrigin.inKansai
        ? staticCuller.withFrustumCulling(camera, () => { post.renderScene(taaMotionBoost); })
        : post.renderScene(taaMotionBoost);
      const liveFastFlight = Boolean(
        birdFlying && (
          (flightVehicle === 'airliner' && (airlinerState?.cruiseWarp || liveFlightSpeed > 95 || camAglNow > 240)) ||
          (birdState && (birdState.speed > 75 || camAglNow > 240))
        ),
      );
      shadow.setFastFlight(birdFlying || liveFastFlight);
      if (voxelWorld && renderOrigin.inKansai) {
        voxelWorld.updateLightsForCamera(camera.position, env.uCity.value);
        updateVoxelTerrainCamera?.(camera.position);
        updateVoxelRoads?.(camera.position);
        updateVoxelStreetProps?.(camera.position);
        updateVoxelStreetlife?.(camera.position);
        updateJpStreetKit?.(camera.position);
        const umbrellaTarget = Math.max(
          currentAtmo.rainIntensity > 0.08 ? Math.min(1, currentAtmo.rainIntensity * 1.8) : 0,
          currentAtmo.snowIntensity > 0.10 || (snow.points.visible && env.uSnow.value > 0.35) ? 0.9 : 0,
        );
        updateStreetPedestrians?.(camera.position, opts.reducedMotion ? 0 : simDt, umbrellaTarget, Boolean(opts.reducedMotion || worldFrozen));
        updateSeasonalIllumination?.(camera.position, opts.reducedMotion ? 0 : simDt);
        updateSakuraGionDetails?.(camera.position);
        if (camAglNow < 180 && (exploring || (birdFlying && (flightVehicle === 'car' || flightVehicle === 'cat')))) {
          ensureActiveRegionStreetKit?.();
        }
        updateActiveRegionStreetKit?.(camera.position);
        updateVoxelForestView?.(camera, birdFlying ? { speed: liveFlightSpeed, agl: camAglNow, fastFlight: liveFastFlight } : undefined);
      }
      updateDynamicSceneMatrices(scene);
      volAtmo.updateContext({
        camera,
        clockHour: env.uClock.value,
        latDeg: renderOrigin.lat0,
        cloudCover: clouds.weather.cover,
        cloudWindX: clouds.uniforms.uWind.value.x,
        cloudWindZ: clouds.uniforms.uWind.value.y,
        inKansai: renderOrigin.inKansai,
        originX: renderOrigin.ox,
        originZ: renderOrigin.oz,
        scaleX: renderOrigin.sx,
        scaleZ: renderOrigin.sy,
        time: simClockSec,
        reducedMotion: Boolean(opts.reducedMotion || worldFrozen),
      });
      env.uAurora.value = volAtmo.active && volAtmo.mode === 1 ? volAtmo.auroraIntensity : 0;
      const prevInfoAutoReset = renderer.info.autoReset;
      renderer.info.autoReset = false;
      renderer.info.reset();
      gpuTimer.begin();
      try {
        const effNow = getEffectBudget();
        shadow.update(env.uSunDir.value, lastDirectSun);
        waterReflection.update(camera, width, height, pixelRatio, unifiedGroundAt, effNow.waterReflection && !flight && !activeStratArc, birdFlying, true, renderOrigin);
        drawScene();
        clouds.uniforms.uSceneDepth.value = post.depthTexture;
        clouds.uniforms.uViewFromClip.value.copy(camera.projectionMatrixInverse);
        clouds.uniforms.uDepthRes.value.set(post.width, post.height);
        clouds.uniforms.uUseDepth.value = true;
        birdRig?.setSceneDepth?.(post.depthTexture, post.width, post.height);
        sunRays.setDepthTexture(post.depthTexture);
        starburst.setDepthTexture(post.depthTexture);
        volAtmo.setSceneDepth(post.depthTexture);
        const compose = () => post.compose(simClockSec);
        const steadySky = mode === 'city' && !flight && !activeStratArc && !birdFlying && !rideCtrl?.active &&
          !clouds.transitioning && currentStormFlash <= 0.002 &&
          cloudFrame.blur[0] === 0 && cloudFrame.blur[1] === 0 &&
          camera.position.y < clouds.weather.base - 150 && clouds.weather.base > 1050;
        const fullPanorama = steadySky && !exploring;
        const cloudRatio = pixelRatio * (fullPanorama ? 1 : effNow.cloudScale);
        const MAX_CLOUD_HISTORY_PIXELS = 2_140_000;
        const cloudHistoryCap = adaptiveQuality.tier >= 4
          ? effNow.cloudHistoryMaxPixels
          : Math.min(MAX_CLOUD_HISTORY_PIXELS, effNow.cloudHistoryMaxPixels);
        const rawCloudW = width * cloudRatio, rawCloudH = height * cloudRatio;
        const cloudFit = rawCloudW * rawCloudH > cloudHistoryCap
          ? Math.sqrt(cloudHistoryCap / (rawCloudW * rawCloudH))
          : 1;
        const cloudW = Math.max(1, Math.floor(rawCloudW * cloudFit));
        const cloudH = Math.max(1, Math.floor(rawCloudH * cloudFit));
        const suppressLowCumulusForUnkai = Boolean(
          nationwide?.fujiClouds.group.visible && !worldJumpView && view === 'fujiUnkai' && mode === 'city' && !birdFlying && !exploring,
        );
        clouds.withLowLayerSuppressed(suppressLowCumulusForUnkai, () => {
          if (!steadySky) cloudHistory.invalidate();
          if (steadySky && cloudHistory.render(cloudW, cloudH,
            clouds.weather, travel, date.getTime(), compose, dt)) {
            cloudBlur.invalidate();
          } else {
            const inCloudMotion = Boolean(
              birdFlying || flight || activeStratArc || rideCtrl?.active || heldPointers.size || keys.size ||
              touchMove.forward || touchMove.side || touchMove.up || lastGamepadActive || autoOrbitActive || freeEase ||
              trainFollowIndex !== null ||
              Math.abs(lookDrag.vx) > 0.05 || Math.abs(lookDrag.vy) > 0.05 ||
              Math.abs(panVel.vx) > 0.05 || Math.abs(panVel.vz) > 0.05
            );
            const eff = effNow;
            const scaledW = Math.max(1, Math.round(width * pixelRatio * eff.cloudScale));
            const scaledH = Math.max(1, Math.round(height * pixelRatio * eff.cloudScale));
            const reconPixels = Math.min(eff.cloudMaxPixels, scaledW * scaledH);
            const subsample = cloudMotionBudget.step({
              tier: adaptiveQuality.tier,
              inMotion: inCloudMotion,
              cloudCover: clouds.weather.cover,
              gpuMs: gpuTimer.gpuMs,
              dt,
              reconPixels,
            });
            cloudBlur.render(cloudFrame.blur, width, height, pixelRatio, compose, {
              subsample,
              stormFlash: currentStormFlash,
            });
          }
        });
      } finally {
        lastFrameDrawCalls = renderer.info.render.calls;
        lastFrameTriangles = renderer.info.render.triangles;
        renderer.info.autoReset = prevInfoAutoReset;
        gpuTimer.end();
      }
      if (pendingCaptures.length) {
        const list = pendingCaptures;
        pendingCaptures = [];
        try {
          const dom = renderer.domElement;
          if (dom && typeof dom.toBlob === 'function') {
            dom.toBlob((blob) => {
              for (let i = 0; i < list.length; i++) list[i](blob);
            }, 'image/png');
          } else {
            for (let i = 0; i < list.length; i++) list[i](null);
          }
        } catch {
          for (let i = 0; i < list.length; i++) list[i](null);
        }
      }
      frameQueue.submitted();
      const submittedNowMs = performance.now();
      recordRenderCpu(submittedNowMs - frameCpuStart);
      opts.onFrameSubmitted?.();
      if (typeof window !== 'undefined') {
        const heroTelemetry = (window as unknown as { __HERO_TELEMETRY__?: HeroTelemetryHook }).__HERO_TELEMETRY__;
        heroTelemetry?.onFrameSubmitted?.(submittedNowMs);
      }
      labels?.setUserHidden(!scoutingLayers.pins && (exploring || birdFlying));
      labels?.update(camera, width, height);
      loading.frame();
      } finally {
        if (useFloatingRender) {
          camera.position.copy(camWorldPos);
          camera.lookAt(camWorldTarget);
          camera.updateMatrixWorld();
        }
      }
      // Dynamically adjust pixel ratio and regional draw-distance tier bidirectionally with live FPS & GPU time.
      // Defer the canvas resize to the start of the next frame so the buffer just drawn is never cleared.
      if (dt > 0 && !idlePacing) {
        const settle = mode === 'city' && !flight && !activeStratArc && !exploring && !birdFlying && !rideCtrl?.active && (clock - (firstDrawClock ?? clock)) < 5;
        const qualityState = adaptiveQuality.step(dt, regionalTime, settle, gpuTimer.gpuMs);
        if (qualityState.tierChanged) applyQualityTier();
        if (qualityState.sustainedTier0Changed && adaptiveQuality.preset === 'auto') {
          writeSustainedTier0(typeof localStorage !== 'undefined' ? localStorage : null, qualityState.sustainedTier0);
          if (qualityState.sustainedTier0) {
            const essentialOnly: typeof postOpenUpgrades = [];
            const dropped: typeof postOpenUpgrades = [];
            for (const u of postOpenUpgrades) {
              if (u.essential) essentialOnly.push(u);
              else dropped.push(u);
            }
            postOpenUpgrades.length = 0;
            postOpenUpgrades.push(...essentialOnly);
            for (const u of dropped) u.onCancel?.();
            if (el.dataset.heroLite !== '1') el.dataset.heroLite = 'runtime';
          }
        }
        if (qualityState.dprChanged && Math.abs(qualityState.pixelRatio - pixelRatio) > 0.01) {
          pendingPixelRatio = qualityState.pixelRatio;
        }
      }
    },
  };
}
