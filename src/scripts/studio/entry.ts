import { canRenderWebGL } from '../gl/capability';

document.querySelectorAll<HTMLElement>('[data-studio]').forEach(root => {
  const stage = root.querySelector<HTMLElement>('.sl-stage')!;
  const status = stage.querySelector<HTMLElement>('[data-scene-status]')!;
  const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-start-mission]'));
  const requested = new URLSearchParams(location.search).get('mission');
  let missionId = buttons.some(button => button.dataset.startMission === requested) ? requested : null;
  let chooseMission: ((id: string) => void) | undefined;
  const languageLink = document.querySelector<HTMLAnchorElement>('.site-header .language-switch');
  function syncLanguageLink() {
    if (!languageLink) return;
    const target = new URL(languageLink.href);
    if (missionId) target.searchParams.set('mission', missionId);
    else target.searchParams.delete('mission');
    if (missionId) target.hash = '#studio';
    else target.hash = ['#studio', '#triangle', '#topics'].includes(location.hash) ? location.hash : '';
    languageLink.href = target.href;
  }
  syncLanguageLink();
  window.addEventListener('hashchange', syncLanguageLink);

  function setMission(next: string | null) {
    missionId = next;
    const url = new URL(location.href);
    if (next) {
      url.searchParams.set('mission', next);
      url.hash = 'studio';
    } else {
      url.searchParams.delete('mission');
    }
    if (url.href !== location.href) history.replaceState(history.state, '', url);
    syncLanguageLink();
  }

  const showStage = () => {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    stage.scrollIntoView({ behavior: reduceMotion ? 'instant' : 'smooth', block: 'start' });
  };
  for (const button of buttons) {
    button.addEventListener('click', () => {
      const id = button.dataset.startMission!;
      setMission(id);
      stage.focus({ preventScroll: true });
      showStage();
      chooseMission?.(id);
    });
  }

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

  function showUnavailable(message = stage.dataset.unavailable!) {
    stage.classList.add('no-gl');
    stage.setAttribute('aria-busy', 'false');
    status.textContent = message;
  }

  const observer = new IntersectionObserver(async entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    observer.disconnect();
    if (!canRenderWebGL(stage.querySelector('canvas'), false)) {
      showUnavailable();
      return;
    }
    stage.setAttribute('aria-busy', 'true');
    status.textContent = stage.dataset.loading!;
    const runtime = await import('./main').catch(() => null);
    if (!runtime) {
      showUnavailable(stage.dataset.failed!);
      const retry = stage.querySelector<HTMLButtonElement>('[data-scene-retry]')!;
      retry.hidden = false;
      // A failed module import stays cached for this document.
      retry.addEventListener('click', () => location.reload(), { once: true });
      return;
    }
    try {
      chooseMission = runtime.mountStudio(root, missionId, () => setMission(null));
      if (!chooseMission) showUnavailable();
      else if (missionId) {
        setMission(missionId);
        showStage();
      }
    } catch {
      showUnavailable();
    }
  }, { rootMargin: '400px 0px' });
  const observeStage = () => observer.observe(stage);
  if (['#topics', '#triangle'].includes(location.hash) && document.readyState !== 'complete') {
    // Let the browser position the initial lesson fragment before checking the viewfinder.
    window.addEventListener('pageshow', observeStage, { once: true });
  } else {
    observeStage();
  }
});
