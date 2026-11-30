import * as THREE from 'three';
import { stageVisibility } from '../gl/stage';
import { World } from './world';
import { Stacker } from './pipeline';
import { BACKDROPS, type BackdropId } from './assets';
import { SUBJECT_NAMES, type SubjectId } from './subjects';
import { APERTURE_STOPS, FOCAL_LADDER, ISO_LADDER, SHUTTER_FULL, apertureText, depthOfField, distanceText, focusedFov, nearest, shutterText } from './optics';
import { bindSegments, drawHistogram, evText, lazyStage, setText } from './ui';
import { StudioCamera, type Angle, type Hold } from './camera';
import { Lighting, ambientStops, type FlashMode, type LightColor, type LightKind } from './lights';
import { closestFocus, filterById, widest, type FilterId, type LensId } from './gear';
import { coach, type Advice } from './coach';
import { MISSIONS, type Mission, type Setup, type ShotFacts } from './missions';
import { FloorMap } from './map';
import { picker, tr, type Lang } from './i18n';

/**
 * Wires the studio (Studio.astro): the 3D set, the camera, the panels, the floor plan,
 * the coach, the お題 and the contact sheet. The page's language comes from `data-lang`.
 */

const DIST_LADDER = [0.1, 0.12, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.8, 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40];
const MF_LADDER = [...DIST_LADDER.slice(0, -2), 50, 1000];
const POWER_LADDER = [1 / 128, 1 / 64, 1 / 32, 1 / 16, 1 / 8, 1 / 4, 1 / 2, 1];
const FEC_LADDER = [-3, -2, -1.3, -1, -0.7, -0.3, 0, 0.3, 0.7, 1, 1.3, 2, 3];
const FRAMES_LADDER = [10, 20, 30, 60, 120, 240];
const PL_LADDER = [0, 15, 30, 45, 60, 75, 90];
const LEVEL_LADDER = [-3, -2, -1, 0, 1, 2, 3, 4];
const ISO_FULL = [...ISO_LADDER, 51200];

const SUBJECT_DIST: Record<SubjectId, number> = { bust: 1.6, mannequin: 3.4, horse: 1.4, stilllife: 1.3, camera: 0.6, chess: 1.2, flower: 0.8, tree: 15 };

const mfText = (v: number) => (v >= 999 ? '∞' : distanceText(v));

/** A range input that walks a ladder of values that can change (a zoom's range, a lens's widest aperture). */
class Ladder {
  stops: number[] = [];
  readonly wrap: HTMLElement;
  private input: HTMLInputElement;
  private out: HTMLOutputElement | null;

  constructor(root: ParentNode, ctl: string, private fmt: (v: number) => string, onChange: (v: number) => void) {
    this.wrap = root.querySelector<HTMLElement>(`[data-ctl="${ctl}"]`)!;
    this.input = this.wrap.querySelector('input')!;
    this.out = this.wrap.querySelector('output');
    this.input.addEventListener('input', () => {
      this.paint();
      onChange(this.value);
    });
  }

  get value() {
    return this.stops[Number(this.input.value)] ?? this.stops[0];
  }

  setStops(stops: number[], value: number) {
    this.stops = stops;
    this.input.max = String(Math.max(0, stops.length - 1));
    this.input.disabled = stops.length < 2;
    this.set(value);
  }

  set(value: number) {
    const linear = this.stops.some((v) => v <= 0);
    const gap = (a: number, b: number) => (linear ? Math.abs(a - b) : Math.abs(Math.log(a / b)));
    let best = 0;
    this.stops.forEach((v, i) => {
      if (gap(v, value) < gap(this.stops[best], value)) best = i;
    });
    this.input.value = String(best);
    this.paint();
  }

  private paint() {
    const label = this.fmt(this.value);
    this.input.setAttribute('aria-valuetext', label);
    if (this.out) this.out.textContent = label;
    this.wrap.style.setProperty('--p', String(Number(this.input.value) / Math.max(1, this.stops.length - 1)));
  }
}

interface Photo {
  url: string;
  title: string;
  detail: string;
}

document.querySelectorAll<HTMLElement>('[data-studio]').forEach((root) => {
  const $ = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel);
  const lang: Lang = root.dataset.lang === 'en' ? 'en' : 'ja';
  const t = picker(lang);
  const powerText = (p: number) => (p >= 1 ? t('1/1（フル）', '1/1 (full)') : `1/${Math.round(1 / p)}`);
  const stage = $('.sl-stage')!;
  const af = $('[data-af]');
  const info = $('[data-info]');
  const badges = $('[data-badges]');
  const chip = $('[data-chip]');
  const meterEl = $('.sl-meter');
  const hist = $<HTMLCanvasElement>('[data-hist]');
  const adviceEl = $('[data-advice]');
  const sheet = $('[data-sheet]')!;
  const shutter = $<HTMLButtonElement>('[data-shutter]')!;
  const flashFx = $('[data-flash-fx]');
  const progress = $('[data-progress]')!;
  const toast = $('[data-toast]')!;
  const missionBar = $('[data-mission-bar]')!;
  const missionId = new URLSearchParams(location.search).get('mission');
  let mission: Mission | null = MISSIONS.find(m => m.id === missionId) ?? null;
  const languageLink = document.querySelector<HTMLAnchorElement>('.site-header .language-switch');
  function syncLanguageLink() {
    if (!languageLink) return;
    const target = new URL(languageLink.href);
    if (mission) target.searchParams.set('mission', mission.id);
    else target.searchParams.delete('mission');
    if (mission) target.hash = '#studio';
    else target.hash = ['#studio', '#triangle', '#topics'].includes(location.hash) ? location.hash : '';
    languageLink.href = target.href;
  }
  syncLanguageLink();
  window.addEventListener('hashchange', syncLanguageLink);

  function setMission(next: Mission | null) {
    mission = next;
    const url = new URL(location.href);
    if (next) {
      url.searchParams.set('mission', next.id);
      url.hash = 'studio';
    } else {
      url.searchParams.delete('mission');
    }
    if (url.href !== location.href) history.replaceState(history.state, '', url);
    syncLanguageLink();
  }

  let applyMission: ((m: Mission) => void) | undefined;
  root.querySelectorAll<HTMLButtonElement>('[data-start-mission]').forEach(button => {
    const selected = MISSIONS.find(m => m.id === button.dataset.startMission)!;
    button.addEventListener('click', () => {
      setMission(selected);
      stage.scrollIntoView({ behavior: 'smooth', block: 'start' });
      applyMission?.(selected);
    });
  });

  // tabs
  const tabs = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-tab]'));
  const panels = root.querySelectorAll<HTMLElement>('[data-panel]');
  const activateTab = (tab: HTMLButtonElement) => {
    tabs.forEach(item => {
      item.setAttribute('aria-selected', String(item === tab));
      item.tabIndex = item === tab ? 0 : -1;
    });
    panels.forEach(panel => { panel.hidden = panel.dataset.panel !== tab.dataset.tab; });
  };
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => activateTab(tab));
    tab.addEventListener('keydown', event => {
      let next: number;
      switch (event.key) {
        case 'ArrowRight': next = (index + 1) % tabs.length; break;
        case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
        case 'Home': next = 0; break;
        case 'End': next = tabs.length - 1; break;
        default: return;
      }
      event.preventDefault();
      activateTab(tabs[next]);
      tabs[next].focus();
    });
  });

  // the lightbox
  const photos: Photo[] = [];
  let shotNumber = 0;
  const lb = $<HTMLDialogElement>('[data-lightbox]')!;
  let lbIndex = 0;
  const openPhoto = (i: number) => {
    const p = photos[i];
    if (!p) return;
    lbIndex = i;
    $<HTMLImageElement>('[data-lb-img]')!.src = p.url;
    $<HTMLImageElement>('[data-lb-img]')!.alt = p.title;
    setText($('[data-lb-title]'), p.title);
    setText($('[data-lb-detail]'), p.detail);
    const save = $<HTMLAnchorElement>('[data-lb-save]')!;
    save.href = p.url;
    save.download = `kuas-studio-${shotNumber - i}.jpg`;
    if (!lb.open) lb.showModal();
  };
  $('[data-lb-prev]')?.addEventListener('click', () => openPhoto(Math.max(0, lbIndex - 1)));
  $('[data-lb-next]')?.addEventListener('click', () => openPhoto(Math.min(photos.length - 1, lbIndex + 1)));
  $('[data-lb-close]')?.addEventListener('click', () => lb.close());
  lb.addEventListener('click', (e) => {
    if (e.target === lb) lb.close();
  });
  lb.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') openPhoto(Math.max(0, lbIndex - 1));
    if (e.key === 'ArrowRight') openPhoto(Math.min(photos.length - 1, lbIndex + 1));
  });
  const addPhoto = (p: Photo, open = false) => {
    const number = ++shotNumber;
    photos.unshift(p);
    if (photos.length > 24) {
      photos.pop();
      sheet.querySelector('button:last-of-type')?.remove();
    }
    const button = document.createElement('button');
    button.type = 'button';
    const img = new Image();
    img.src = p.url;
    img.alt = p.title;
    const cap = document.createElement('span');
    cap.textContent = p.title;
    button.append(img, cap);
    button.addEventListener('click', () => openPhoto(shotNumber - number));
    sheet.prepend(button);
    if (open) openPhoto(0);
  };

  let toastTimer = 0;
  const showToast = (html: string, ok: boolean) => {
    toast.innerHTML = html;
    toast.hidden = false;
    toast.classList.toggle('ok', ok);
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (toast.hidden = true), ok ? 4200 : 5200);
  };

  lazyStage(stage, (renderer, _el, invalidate) => {
    lb.addEventListener('close', invalidate);
    let place: BackdropId = mission?.setup.place ?? 'garden';
    let subject: SubjectId = mission?.setup.subject ?? 'bust';
    const world = new World(renderer, { backdrop: place, subject, pinwheel: true });
    world.pinwheelVisible = false;
    const cam = new StudioCamera(renderer, world, { lens: 'std', mm: 50, N: 4, t: 1 / 250, iso: 100, hold: 'tripod' });
    const lighting = new Lighting(world);
    const stacker = new Stacker(renderer);
    const retry = $<HTMLButtonElement>('[data-scene-retry]')!;
    const sceneStatus = $('[data-scene-status]')!;
    let sceneRevision = 0;
    let sceneReady = false;
    let take = false;
    function watchScene() {
      const revision = ++sceneRevision;
      sceneReady = false;
      take = false;
      shutter.disabled = true;
      stage.classList.remove('is-ready', 'is-failed');
      stage.setAttribute('aria-busy', 'true');
      setText(sceneStatus, stage.dataset.loading!);
      retry.hidden = true;
      return world.ready.then(() => {
        if (revision !== sceneRevision) return;
        sceneReady = true;
        shutter.disabled = false;
        stage.classList.add('is-ready');
        stage.setAttribute('aria-busy', 'false');
      }, () => {
        if (revision !== sceneRevision) return;
        stage.classList.add('is-failed');
        stage.setAttribute('aria-busy', 'false');
        setText(sceneStatus, stage.dataset.failed!);
        retry.hidden = false;
      });
    }
    retry.addEventListener('click', () => {
      world.setBackdrop(place);
      world.setSubject(subject);
      void watchScene();
    });
    void watchScene();
    /** Meter readings left in which to settle the exposure by itself (after a change of scene). */
    let autoExpose = 3;
    let placeRevision = 0;
    cam.place.dist = SUBJECT_DIST[subject];
    cam.snap();

    // ---------- controls ----------
    const s = cam.settings;
    const ladders = {
      mm: new Ladder(root, 'mm', (v) => `${Math.round(v)}mm`, (v) => {
        cam.set({ mm: v });
        clampAperture();
      }),
      N: new Ladder(root, 'N', apertureText, (v) => cam.set({ N: v })),
      t: new Ladder(root, 't', shutterText, (v) => cam.set({ t: v })),
      iso: new Ladder(root, 'iso', (v) => `ISO ${v}`, (v) => cam.set({ iso: v })),
      dist: new Ladder(root, 'dist', distanceText, (v) => (cam.place.dist = v)),
      mf: new Ladder(root, 'mf', mfText, (v) => cam.set({ mf: v })),
      fp: new Ladder(root, 'fp', powerText, (v) => (lighting.state.power = v)),
      fec: new Ladder(root, 'fec', evText, (v) => (lighting.state.fec = v)),
      frames: new Ladder(root, 'frames', (v) => t(`${v}枚`, `${v} frames`), () => updateDriveInfo()),
      pl: new Ladder(root, 'pl', (v) => `${v}°`, (v) => cam.set({ plAngle: v })),
      level: new Ladder(root, 'level', (v) => `${Math.round(1000 * 2 ** v).toLocaleString()} lx`, (v) => selected !== null && lighting.update(selected, { level: v })),
    };
    ladders.t.setStops([...SHUTTER_FULL], s.t);
    ladders.iso.setStops(ISO_FULL, s.iso);
    ladders.dist.setStops(DIST_LADDER, cam.place.dist);
    ladders.mf.setStops(MF_LADDER, s.mf);
    ladders.fp.setStops(POWER_LADDER, lighting.state.power);
    ladders.fec.setStops(FEC_LADDER, 0);
    ladders.frames.setStops(FRAMES_LADDER, 30);
    ladders.pl.setStops(PL_LADDER, 0);
    ladders.level.setStops(LEVEL_LADDER, 1);

    /** Fit the zoom and aperture sliders to the lens. */
    const fitLens = () => {
      const lens = cam.lens;
      const mms = [lens.min, ...FOCAL_LADDER.filter((v) => v > lens.min * 1.05 && v < lens.max * 0.95), lens.max].filter((v, i, a) => a.indexOf(v) === i);
      const mm = Math.min(lens.max, Math.max(lens.min, s.mm));
      cam.set({ mm: nearest(mms, mm) });
      ladders.mm.setStops(mms, s.mm);
      clampAperture();
    };
    const clampAperture = () => {
      const w = widest(cam.lens, s.mm);
      const Ns = [w, ...APERTURE_STOPS.filter((v) => v > w * 1.05)];
      if (s.N < w) cam.set({ N: w });
      ladders.N.setStops(Ns, s.N);
    };
    const selectLens = bindSegments(root, 'lens', (v) => {
      cam.set({ lens: v as LensId });
      fitLens();
    });
    fitLens();
    const syncAll = () => {
      fitLens();
      ladders.t.set(s.t);
      ladders.iso.set(s.iso);
      ladders.dist.set(cam.place.dist);
      ladders.mf.set(s.mf);
      ladders.pl.set(s.plAngle);
      selectLens(s.lens);
      selectHold(s.hold);
      selectAngle(cam.place.angle);
      selectFmode(s.focusMode);
      selectFilter(s.filter);
      selectFlash(lighting.state.mode);
      ladders.fp.set(lighting.state.power);
      ladders.fec.set(lighting.state.fec);
      setToggle('peaking', s.peaking);
      setToggle('pinwheel', pinwheelOn);
      showFilterNote();
    };

    const selectHold = bindSegments(root, 'hold', (v) => cam.set({ hold: v as Hold }));
    const selectAngle = bindSegments(root, 'angle', (v) => {
      cam.place.angle = v as Angle;
    });
    const selectFmode = bindSegments(root, 'fmode', (v) => {
      cam.set({ focusMode: v as 'af' | 'mf' });
      if (v === 'mf') {
        // start the ring where AF was, and show peaking to help
        cam.set({ mf: cam.focus, peaking: true });
        ladders.mf.set(cam.focus);
        setToggle('peaking', true);
      }
    });
    const showFilterNote = () => {
      const f = filterById(s.filter);
      setText($('[data-filter-note]'), tr(f.note, lang) ||
          t(
            'レンズの前に付けるフィルター。ND は光を減らし、C-PL は反射を取って空を濃くし、ソフト・ミスト・クロスは光のにじみ方を変えます。',
            'Filters go in front of the lens. ND cuts the light, C-PL removes reflections and deepens the sky, and soft, mist and cross filters change how light spreads.',
          ));
      ladders.pl.wrap.hidden = !f.polarizer;
    };
    const selectFilter = bindSegments(root, 'filter', (v) => {
      cam.set({ filter: v as FilterId });
      showFilterNote();
    });
    const selectFlash = bindSegments(root, 'flash', (v) => (lighting.state.mode = v as FlashMode));
    bindSegments(root, 'curtain', (v) => (lighting.state.curtain = v as 'front' | 'rear'));
    let drive: 'single' | 'interval' = 'single';
    let blend: 'lighten' | 'average' = 'lighten';
    bindSegments(root, 'drive', (v) => {
      drive = v as typeof drive;
      updateDriveInfo();
    });
    bindSegments(root, 'blend', (v) => {
      blend = v as typeof blend;
      updateDriveInfo();
    });
    const updateDriveInfo = () => {
      const n = ladders.frames.value;
      const minutes = (n * (s.t + 1)) / 60;
      const took = minutes < 1 ? t(`${Math.round(minutes * 60)}秒`, `${Math.round(minutes * 60)} s`) : t(`${Math.round(minutes)}分`, `${Math.round(minutes)} min`);
      const how =
        blend === 'lighten'
          ? t(
              '比較明合成：各画素のいちばん明るい値を残すので、星は線（軌跡）に、流れ星は全部写ります。',
              'Lighten: each pixel keeps its brightest value, so stars become trails and every meteor stays in.',
            )
          : t(
              '加算平均：全部を平均するので、ノイズが減ってなめらかに。動くものは消えたり薄くなったりします。',
              'Average: every frame is averaged, so noise drops and the picture gets smoother. Moving things fade or vanish.',
            );
      setText(
        $('[data-drive-info]'),
        drive === 'single'
          ? t(
              'シャッターを押すたびに1枚撮ります。「インターバル撮影」にすると、決めた枚数を続けて撮り、終わったら自動で1枚に重ねます。',
              'One picture for each press of the shutter. With “Interval”, the camera takes the set number of frames in a row and stacks them into one picture at the end.',
            )
          : t(`${n}枚 ×（${shutterText(s.t)} ＋ 間隔1秒）＝ 実際なら約 ${took}。${how}`, `${n} frames × (${shutterText(s.t)} + 1 s gap) = about ${took} for real. ${how}`),
      );
    };
    updateDriveInfo();

    const toggles = new Map<string, HTMLButtonElement>();
    root.querySelectorAll<HTMLButtonElement>('[data-toggle]').forEach((b) => toggles.set(b.dataset.toggle!, b));
    const setToggle = (k: string, v: boolean) => toggles.get(k)?.setAttribute('aria-pressed', String(v));
    let pinwheelOn = false;
    toggles.get('peaking')?.addEventListener('click', () => {
      cam.set({ peaking: !s.peaking });
      setToggle('peaking', s.peaking);
    });
    toggles.get('pinwheel')?.addEventListener('click', () => {
      pinwheelOn = !pinwheelOn;
      world.pinwheelVisible = pinwheelOn;
      setToggle('pinwheel', pinwheelOn);
    });
    $('[data-recenter]')?.addEventListener('click', () => {
      cam.look.x = cam.look.y = 0;
      cam.afPoint = null;
    });

    // ---------- lights on the floor plan ----------
    let selected: number | null = null;
    const lightPanel = $('[data-light-panel]')!;
    const selectKind = bindSegments(root, 'lkind', (v) => selected !== null && lighting.update(selected, { kind: v as LightKind }));
    const selectColor = bindSegments(root, 'lcolor', (v) => selected !== null && lighting.update(selected, { color: v as LightColor }));
    const selectLight = (id: number | null) => {
      selected = id;
      const spec = lighting.lights.find((l) => l.id === id);
      lightPanel.hidden = !spec;
      if (spec) {
        selectKind(spec.kind);
        selectColor(spec.color);
        ladders.level.set(spec.level);
      }
    };
    const addLight = (x?: number, z?: number) => {
      const a = cam.aim;
      const ang = cam.place.yaw + (lighting.lights.length % 2 ? -0.9 : 0.9);
      const spec = lighting.add({ x: x ?? a.x + Math.sin(ang) * 1.5, z: z ?? a.z + Math.cos(ang) * 1.5 });
      if (spec) selectLight(spec.id);
      return spec;
    };
    $('[data-add-light]')?.addEventListener('click', () => {
      if (!addLight()) showToast(t('ライトは3灯までです。', 'Three lights at most.'), false);
    });
    $('[data-remove-light]')?.addEventListener('click', () => {
      if (selected !== null) lighting.remove(selected);
      selectLight(lighting.lights[0]?.id ?? null);
    });
    const mapCanvas = $<HTMLCanvasElement>('[data-map]')!;
    const map = new FloorMap(mapCanvas, {
      camera: (x, z) => {
        cam.standAt(x, z);
        ladders.dist.set(cam.place.dist);
      },
      light: (id, x, z) => lighting.update(id, { x, z }),
      select: selectLight,
    }, t);

    // ---------- places and subjects ----------
    const selectPlace = bindSegments(root, 'place', (v) => void setPlace(v as BackdropId));
    const selectSubject = bindSegments(root, 'subject', (v) => void setSubject(v as SubjectId));
    selectPlace(place);
    selectSubject(subject);
    function setSubject(id: SubjectId, move = true) {
      subject = id;
      selectSubject(id);
      cam.afPoint = null;
      cam.look.x = cam.look.y = 0;
      if (move) {
        cam.place.dist = SUBJECT_DIST[id];
        ladders.dist.set(cam.place.dist);
      }
      world.setSubject(id);
      return watchScene();
    }
    async function setPlace(id: BackdropId, auto = true) {
      const revision = ++placeRevision;
      place = id;
      selectPlace(id);
      // Start both loads in selection order. A slow subject must never issue a later backdrop change.
      if (id === 'flowers' && subject !== 'flower') void setSubject('flower');
      else if (id === 'stars' && subject !== 'tree') void setSubject('tree');
      world.setBackdrop(id);
      const ready = watchScene();
      if (!auto) { await ready; return; }
      autoExpose = 0;
      if (id === 'stars') {
        const mm = cam.lens.min <= 24 ? cam.lens.min : s.mm;
        cam.set({ mm, N: widest(cam.lens, mm), t: 20, iso: 3200, hold: 'tripod', focusMode: 'mf', mf: 1000 });
        cam.place.yaw = Math.PI;
        cam.look.y = 0.3;
      } else {
        if (s.focusMode === 'mf' && s.mf >= 999) cam.set({ focusMode: 'af' });
        if (id === 'lightroom' && !lighting.lights.length) addLight();
        // like a camera in aperture priority: start near a correct exposure
        const ev = BACKDROPS[id].ev - filterById(s.filter).stops + (id === 'lightroom' ? 4 : 0);
        cam.set({ iso: id === 'lightroom' ? 400 : ev < 9 ? 1600 : 100 });
        const evIso = ev + Math.log2(s.iso / 100);
        cam.set({ t: nearest([...SHUTTER_FULL], (s.N * s.N) / 2 ** evIso) });
      }
      syncAll();
      await ready;
      if (revision === placeRevision && id !== 'stars' && world.backdrop.id === id) autoExpose = 3;
    }

    // ---------- お題 ----------
    const cleared = new Set<string>();
    try {
      JSON.parse(localStorage.getItem('kuas-studio-missions') ?? '[]').forEach((id: string) => cleared.add(id));
    } catch {
      /* private mode */
    }
    const paintMissions = () => {
      root.querySelectorAll<HTMLElement>('[data-mission]').forEach((li) => {
        const id = li.dataset.mission!;
        setText(li.querySelector('[data-mstate]'), cleared.has(id) ? t('✓ クリア', '✓ Done') : '');
        li.toggleAttribute('data-active', mission?.id === id);
      });
    };
    paintMissions();
    const applySetup = async (st: Setup) => {
      lighting.clear();
      selectLight(null);
      lighting.state = { mode: 'off', power: 1 / 4, fec: 0, curtain: 'front', ...st.flash };
      cam.set({ focusMode: 'af', mf: 3, filter: 'none', plAngle: 0, peaking: false, ...st.settings });
      // A challenge sets its own exposure, even if the same backdrop is still loading.
      placeRevision++;
      if (st.subject !== subject) void setSubject(st.subject, false);
      else world.setSubject(subject);
      if (st.place !== place) void setPlace(st.place, false);
      else world.setBackdrop(place);
      cam.place.dist = st.dist;
      cam.place.angle = st.angle ?? 'level';
      cam.place.yaw = st.yaw ?? 0;
      cam.look.x = st.look?.x ?? 0;
      cam.look.y = st.look?.y ?? 0;
      cam.afPoint = null;
      pinwheelOn = !!st.pinwheel;
      world.pinwheelVisible = pinwheelOn;
      for (const l of st.lights ?? []) addLight(l.x, l.z);
      for (const [i, l] of (st.lights ?? []).entries()) {
        const id = lighting.lights[i]?.id;
        if (id !== undefined) lighting.update(id, l);
      }
      cam.snap();
      // a challenge starts from its own settings, even right after the page has loaded
      autoExpose = 0;
      syncAll();
      setToggle('pinwheel', pinwheelOn);
      await watchScene();
    };
    const missionHtml = (m: Mission) => `<b>${t('お題：', 'Challenge: ')}${tr(m.title, lang)}</b><br>${tr(m.goal, lang)}`;
    applyMission = m => {
      paintMissions();
      missionBar.hidden = false;
      missionBar.innerHTML = missionHtml(m);
      void applySetup(m.setup);
      showToast(missionHtml(m), false);
    };
    if (mission) {
      setMission(mission);
      applyMission(mission);
      stage.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    const judge = (f: ShotFacts) => {
      if (!mission) return;
      const missing = mission.check(f, t);
      if (!missing.length) {
        cleared.add(mission.id);
        try {
          localStorage.setItem('kuas-studio-missions', JSON.stringify([...cleared]));
        } catch {
          /* private mode */
        }
        showToast(t(`🎉 クリア！「${mission.title.ja}」`, `🎉 Done: “${mission.title.en}”`), true);
        setMission(null);
        missionBar.hidden = true;
        paintMissions();
      } else showToast(t(`あと少し：${missing.join('・')}`, `Almost: ${missing.join('; ')}`), false);
    };

    // ---------- looking, tapping to focus ----------
    let down: { x: number; y: number; lx: number; ly: number } | null = null;
    stage.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('button,input')) return;
      down = { x: e.clientX, y: e.clientY, lx: cam.look.x, ly: cam.look.y };
    });
    stage.addEventListener('pointermove', (e) => {
      if (!down) return;
      const r = stage.getBoundingClientRect();
      const k = Math.min(1, 40 / s.mm);
      cam.look.x = Math.max(-1.2, Math.min(1.2, down.lx - ((e.clientX - down.x) / r.width) * 1.6 * k));
      cam.look.y = Math.max(-0.5, Math.min(0.7, down.ly + ((e.clientY - down.y) / r.height) * 1.0 * k));
    });
    stage.addEventListener('pointerup', (e) => {
      if (!down) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6;
      down = null;
      if (moved || s.focusMode === 'mf') return;
      const r = stage.getBoundingClientRect();
      cam.afPoint = { u: (e.clientX - r.left) / r.width, v: (e.clientY - r.top) / r.height };
    });

    // ---------- shooting ----------
    let run: { total: number; done: number; mode: 'lighten' | 'average'; now: number; meteors: number; target: THREE.WebGLRenderTarget } | null = null;
    let stageTime = 0;
    const sceneButtons = root.querySelectorAll<HTMLButtonElement>('[data-seg="place"], [data-seg="subject"], [data-start-mission]');
    shutter.addEventListener('click', () => {
      if (!sceneReady) return;
      if (run) {
        run.total = run.done;
        return;
      }
      if (drive === 'interval') {
        const { w, h } = cam.pipeline.size;
        run = { total: ladders.frames.value, done: 0, mode: blend, now: stageTime, meteors: 0, target: stacker.begin(w, h, blend) };
        shutter.setAttribute('data-busy', '');
        sceneButtons.forEach(button => { button.disabled = true; });
        progress.hidden = false;
      } else take = true;
    });

    const meteorsInFrame = () => {
      const stars = world.stars;
      if (!stars?.group.visible) return 0;
      let n = 0;
      for (const m of stars.meteors) {
        const mid = m.a.clone().add(m.b).normalize().multiplyScalar(100).add(cam.camera.position).project(cam.camera);
        if (mid.z < 1 && Math.abs(mid.x) < 1 && Math.abs(mid.y) < 1) n++;
      }
      return n;
    };
    const facts = (stack: ShotFacts['stack'], meteors: number): ShotFacts => {
      const sh = cam.shot;
      const d = cam.subjectDistance();
      const dof = depthOfField(sh.mm, sh.N, cam.focus);
      const fl = cam.pipeline.lastFlare;
      return {
        place,
        subject,
        mm: sh.mm,
        N: sh.N,
        t: s.t,
        iso: s.iso,
        tripod: s.hold === 'tripod',
        filterStops: filterById(s.filter).stops,
        focus: cam.focus,
        distance: cam.distanceToSubject(),
        subjectSharp: !cam.tooClose && d >= dof.near * 0.98 && d <= dof.far * 1.02,
        meter: meter.stops,
        clipped: meter.clipped,
        stack,
        meteors,
        sunInFrame: !!fl && fl.x > 0 && fl.x < 1 && fl.y > 0 && fl.y < 1,
        lights: lighting.lights.length,
        flashOn: lighting.state.mode !== 'off',
        flashShort: lighting.result.short,
        pinwheel: pinwheelOn,
      };
    };
    const caption = () => {
      const sh = cam.shot;
      return `${Math.round(sh.mm)}mm ${shutterText(s.t)} ${apertureText(sh.N)} ISO${s.iso}`;
    };
    const detail = (extra = '') => {
      const parts = [
        tr(BACKDROPS[place].name, lang),
        tr(SUBJECT_NAMES[subject].name, lang),
        tr(cam.lens.name, lang),
        s.hold === 'tripod' ? t('三脚', 'Tripod') : s.hold === 'hand' ? t('手持ち', 'Handheld') : t('手持ち＋手ぶれ補正', 'Handheld + stabiliser'),
        t(`ピント ${mfText(cam.focus)}`, `Focus ${mfText(cam.focus)}`),
        s.filter !== 'none' ? t(`フィルター：${tr(filterById(s.filter).name, lang)}`, `Filter: ${tr(filterById(s.filter).name, lang)}`) : '',
        lighting.state.mode !== 'off'
          ? t(`フラッシュ：${lighting.state.mode === 'ttl' ? 'TTL' : 'マニュアル'}`, `Flash: ${lighting.state.mode === 'ttl' ? 'TTL' : 'manual'}`) + ` ${powerText(lighting.result.power)}`
          : '',
        lighting.lights.length ? t(`ライト ${lighting.lights.length}灯`, `${lighting.lights.length} light${lighting.lights.length > 1 ? 's' : ''}`) : '',
        extra,
      ];
      return parts.filter(Boolean).join(' ・ ');
    };
    const flashScreen = () => {
      flashFx?.classList.remove('on');
      void flashFx?.offsetWidth;
      flashFx?.classList.add('on');
    };

    // ---------- live readouts ----------
    let meter = { stops: 0, clipped: 0, crushed: 0 };
    let frame = 0;
    let lastAdvice = '';
    const subjectName = () => tr(SUBJECT_NAMES[subject].short, lang);
    const paintAdvice = () => {
      const sh = cam.shot;
      const list: Advice[] = coach({
        lang,
        s,
        mm: sh.mm,
        N: sh.N,
        lens: cam.lens,
        filter: filterById(s.filter),
        place,
        meter,
        focus: cam.focus,
        tooClose: cam.tooClose,
        subjectDistance: cam.subjectDistance(),
        subjectName: subjectName(),
        flash: lighting.state,
        flashResult: lighting.result,
        flare: cam.pipeline.lastFlare?.amount ?? 0,
        moving: world.moving,
        pinwheel: pinwheelOn,
      });
      const key = list.map((a) => a.title + a.body).join('|');
      if (key !== lastAdvice && adviceEl) {
        lastAdvice = key;
        adviceEl.innerHTML = list
          .slice(0, 5)
          .map((a) => `<li class="${a.level}"><small>${a.topic}</small><b>${a.title}</b>${a.body}</li>`)
          .join('');
      }
      const top = list[0];
      if (chip) {
        const show = top && (top.level === 'bad' || top.level === 'warn');
        setText(chip, show ? top.title : '');
        chip.dataset.level = show ? top.level : '';
      }
    };
    const paintInfo = () => {
      const sh = cam.shot;
      setText(info, `${Math.round(sh.mm)}mm  ${shutterText(s.t)}  ${apertureText(sh.N)}  ISO ${s.iso}`);
      const b = [tr(cam.lens.short, lang)];
      if (s.filter !== 'none') b.push(tr(filterById(s.filter).name, lang));
      if (lighting.state.mode !== 'off') b.push(`⚡${lighting.state.mode === 'ttl' ? 'TTL' : powerText(lighting.state.power)}`);
      b.push(s.focusMode === 'mf' ? 'MF' : 'AF');
      b.push(s.hold === 'tripod' ? t('三脚', 'Tripod') : t('手持ち', 'Handheld'));
      setText(badges, b.join(' · '));
      const dof = depthOfField(sh.mm, sh.N, cam.focus);
      const closest = closestFocus(cam.lens, sh.mm);
      const near = distanceText(dof.near);
      const far = dof.far === Infinity ? '∞' : distanceText(dof.far);
      setText(
        $('[data-focus-info]'),
        t(
          `ピント位置 ${mfText(cam.focus)}・くっきり写る範囲 ${near}〜${far}・このレンズの最短撮影距離 ${distanceText(closest)}${cam.tooClose ? '（近すぎて合いません）' : ''}`,
          `Focused at ${mfText(cam.focus)} · sharp from ${near} to ${far} · this lens focuses no closer than ${distanceText(closest)}${cam.tooClose ? ' (too close to focus)' : ''}`,
        ),
      );
      if (lighting.state.mode !== 'off') {
        const r = lighting.result;
        setText(
          $('[data-flash-info]'),
          lighting.state.mode === 'ttl'
            ? t(
                `TTL：発光量 ${powerText(r.power)}${r.short ? '（フル発光でも足りません）' : ''}。フル発光で届くのは約 ${distanceText(r.reach)}。`,
                `TTL: power ${powerText(r.power)}${r.short ? ' (not enough even at full power)' : ''}. At full power it reaches about ${distanceText(r.reach)}.`,
              )
            : t(
                `マニュアル ${powerText(lighting.state.power)}：ちょうどよく写る距離は約 ${distanceText(r.reach * Math.sqrt(lighting.state.power))}（ガイドナンバー 36 ÷ F値 × √発光量）。`,
                `Manual ${powerText(lighting.state.power)}: right for a subject about ${distanceText(r.reach * Math.sqrt(lighting.state.power))} away (guide number 36 ÷ f-number × √power).`,
              ),
        );
      }
    };
    const paintMeter = () => {
      meterEl?.style.setProperty('--stops', String(Math.max(-3.2, Math.min(3.2, meter.stops))));
      meterEl?.classList.toggle('off', Math.abs(meter.stops) >= 0.34);
    };
    /** Where the AF frame is on the picture (0..1, y down). */
    const afUv = () => {
      if (cam.afPoint) return cam.afPoint;
      if (!world.subject) return { u: 0.5, v: 0.5 };
      const p = world.subject.focus.clone().project(cam.camera);
      return { u: Math.max(0, Math.min(1, p.x * 0.5 + 0.5)), v: Math.max(0, Math.min(1, 0.5 - p.y * 0.5)) };
    };
    const paintAf = () => {
      if (!af) return;
      af.style.display = s.focusMode === 'mf' ? 'none' : '';
      const { u, v } = afUv();
      af.style.left = `${Math.max(3, Math.min(97, u * 100))}%`;
      af.style.top = `${Math.max(4, Math.min(96, v * 100))}%`;
    };
    const paintMap = (smooth = true) => {
      const c = cam.camera;
      const fwd = c.getWorldDirection(new THREE.Vector3());
      const vf = smooth ? THREE.MathUtils.degToRad(c.fov) : focusedFov(cam.shot);
      const src = world.flareSource;
      map.draw({
        aim: { x: cam.aim.x, z: cam.aim.z },
        subject: subjectName(),
        camera: { x: c.position.x, z: c.position.z, heading: Math.atan2(fwd.x, fwd.z), hfov: 2 * Math.atan(Math.tan(vf / 2) * c.aspect) },
        lights: lighting.lights,
        selected,
        sun: src && src.dir.y > -0.05 && place !== 'lightroom' ? { x: src.dir.x, z: src.dir.z } : null,
        north: place === 'stars',
        dots: place === 'flowers' ? world.flowers?.dots ?? null : null,
      }, smooth);
    };

    // On narrow screens the plan and viewfinder can be several screens apart.
    let mapVisible = false;
    let previewVisible = false;
    let mapFrame: number | null = null;
    const requestMap = () => {
      if (lb.open || !mapVisible || previewVisible || document.hidden || mapFrame !== null) return;
      mapFrame = requestAnimationFrame(() => {
        mapFrame = null;
        if (lb.open || !mapVisible || previewVisible || document.hidden) return;
        cam.update(0);
        paintMap(false);
      });
    };
    const mapObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.target === mapCanvas) mapVisible = entry.isIntersecting;
        else previewVisible = entry.isIntersecting;
      }
      requestMap();
    }, stageVisibility);
    mapObserver.observe(mapCanvas);
    mapObserver.observe(stage);
    new ResizeObserver(requestMap).observe(mapCanvas);
    new MutationObserver(requestMap).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    world.onChange = requestMap;
    document.addEventListener('visibilitychange', requestMap);
    lb.addEventListener('close', requestMap);
    root.addEventListener('input', requestMap);
    root.addEventListener('click', requestMap);
    for (const event of ['pointerdown', 'pointerup', 'pointercancel']) mapCanvas.addEventListener(event, requestMap);
    mapCanvas.addEventListener('pointermove', event => { if (event.buttons) requestMap(); });

    const prepare = () => {
      // the flash and lamps are set for the picture about to be taken
      const sh = cam.shot;
      const subj = world.subject?.focus ?? cam.aim;
      lighting.apply(cam.camera, subj, cam.distanceToSubject(), { N: sh.N, t: s.t, iso: s.iso }, ambientStops(world, { N: sh.N, t: s.t, iso: s.iso }) - filterById(s.filter).stops);
      const fwd = cam.camera.getWorldDirection(new THREE.Vector3());
      world.snowCenter.copy(cam.camera.position).addScaledVector(fwd, 2.2);
      world.snowFacing.copy(cam.camera.quaternion);
    };

    // a handle for checking the studio from the console (?debug)
    if (location.search.includes('debug')) Object.assign(window, { studio: { cam, world, lighting, setPlace, setSubject, applySetup, meter: () => meter, missions: MISSIONS } });

    return {
      t0: 1,
      get paused() { return lb.open && !run && !take; },
      resize: (w, h, dpr) => cam.resize(w, h, dpr),
      render(time, dt) {
        if (!sceneReady) return;
        stageTime = time;
        frame++;
        if (run) {
          // interval shooting: render as many frames as fit in this animation frame, then show the stack
          const started = performance.now();
          const step = s.t + 1;
          const previous = run.done;
          while (run.done < run.total) {
            const k = run.done;
            prepare();
            cam.render(run.now + k * step, 'capture', run.target);
            run.meteors += meteorsInFrame();
            stacker.add();
            run.done++;
            if (performance.now() - started >= 24) break;
          }
          if (run.done > previous) stacker.show();
          const mins = Math.round((run.done * step) / 60);
          setText($('[data-progress-text]'), t(`インターバル撮影中 ${run.done} / ${run.total} 枚（実際なら ${mins} 分経過）`, `Interval shooting ${run.done} / ${run.total} (${mins} min for real)`));
          $('[data-progress-fill]')!.style.width = `${(run.done / Math.max(1, run.total)) * 100}%`;
          if (run.done >= run.total) {
            const r = run;
            run = null;
            shutter.removeAttribute('data-busy');
            sceneButtons.forEach(button => { button.disabled = false; });
            progress.hidden = true;
            if (r.done > 0) {
              const url = stacker.toDataURL();
              if (world.stars) world.stars.epoch += r.done * step;
              const what = r.mode === 'lighten' ? t('比較明合成', 'Lighten') : t('加算平均', 'Average');
              const meteorNote = r.meteors ? t(`・流れ星 ${r.meteors}個`, ` · ${r.meteors} meteor${r.meteors > 1 ? 's' : ''}`) : '';
              addPhoto(
                {
                  url,
                  title: t(`${what} ${r.done}枚 ・ ${caption()}`, `${what} ${r.done} frames · ${caption()}`),
                  detail: detail(t(`実際の撮影時間 約${mins}分`, `about ${mins} min for real`) + meteorNote),
                },
                true,
              );
              judge(facts({ count: r.done, mode: r.mode }, r.meteors));
            }
          }
          return;
        }

        cam.update(dt);
        prepare();
        if (take && world.stars?.group.visible) {
          // a new stretch of night for every exposure, so meteors are luck, not timing
          world.stars.epoch += s.t + 1;
        }
        cam.render(time, take ? 'capture' : 'preview');
        if (take) {
          take = false;
          const meteors = meteorsInFrame();
          const url = renderer.domElement.toDataURL('image/jpeg', 0.9);
          addPhoto({ url, title: caption(), detail: detail(meteors ? t(`流れ星 ${meteors}個`, `${meteors} meteor${meteors > 1 ? 's' : ''}`) : '') });
          flashScreen();
          judge(facts(null, meteors));
        }
        if (frame % 6 === 0) {
          const m = cam.pipeline.meter(afUv());
          // a meter reads the night sky as far too dark; judge it against the sky's own brightness instead
          if (place === 'stars') m.stops = cam.pipeline.lastStops;
          const k = autoExpose || Math.abs(m.stops - meter.stops) > 2 ? 1 : 0.5;
          meter = { stops: meter.stops + (m.stops - meter.stops) * k, clipped: m.clipped, crushed: m.crushed };
          paintMeter();
          if (autoExpose > 0) {
            // after a change of scene the camera finds a good shutter speed by itself, as in aperture priority
            autoExpose--;
            const t2 = nearest([...SHUTTER_FULL], s.t / 2 ** meter.stops);
            if (t2 !== s.t) {
              cam.set({ t: t2 });
              ladders.t.set(t2);
              updateDriveInfo();
            }
          }
        }
        if (frame % 12 === 3 && hist?.offsetWidth) drawHistogram(hist, cam.pipeline.histogram(48));
        if (frame % 10 === 1) {
          paintAdvice();
          paintInfo();
        }
        paintAf();
        if (mapVisible && frame % 2 === 0) paintMap();
      },
    };
  });
});

