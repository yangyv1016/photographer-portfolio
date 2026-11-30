import { setProgressiveImage, cancelProgressiveImage } from './progressive-image.js?v=20261101-progressive';

export function mountPhotoWall(wall, photos, openPhoto, { showPhotoNames = false, albumHref = '' } = {}) {
  const viewport = wall.querySelector('.wall-lanes');
  const toggle = wall.querySelector('.wall-toggle');
  const edges = [...wall.querySelectorAll('.wall-edge')];
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const mountedImages = new WeakSet();
  if (albumHref) {
    const album = document.createElement('a');
    album.className = 'wall-all';
    album.href = albumHref;
    album.target = '_blank';
    album.rel = 'noopener noreferrer';
    album.setAttribute('aria-label', '在新标签页查看此系列相册');
    album.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="4" y="4" width="6" height="6" rx="1.4"/><rect x="14" y="4" width="6" height="6" rx="1.4"/><rect x="4" y="14" width="6" height="6" rx="1.4"/><rect x="14" y="14" width="6" height="6" rx="1.4"/></svg><span>相册</span>';
    wall.querySelector('.wall-controls').append(album);
  }
  let paused = reducedMotion.matches;
  let hovered = false;
  let keyboardFocused = false;
  let navigationDirection = 0;
  let interactingUntil = 0;
  let visible = false;
  let lanes = [];
  let previousTime = 0;
  let frame = 0;
  let layoutTimer;
  let scrolling = false;
  let touchSource = null;

  function updateWallLayout() {
    const wasScrolling = scrolling;
    scrolling = lanes.length > 0 && lanes.every(state => {
      const gap = Number.parseFloat(getComputedStyle(state.group).columnGap);
      const width = state.originals.reduce((total, button) => total + button.getBoundingClientRect().width, 0) + gap * (state.originals.length - 1);
      return state.originals.length > 1 && width > state.lane.clientWidth;
    });
    if (wasScrolling !== scrolling) touchSource = null;
    wall.classList.toggle('is-static', !scrolling);
    toggle.hidden = !scrolling;
    edges.forEach(edge => { edge.hidden = !scrolling; });
    if (!scrolling) {
      navigationDirection = 0;
      cancelAnimationFrame(frame);
      frame = 0;
    }
    for (const [row, state] of lanes.entries()) {
      state.viewportWidth = state.lane.clientWidth;
      if (scrolling && state.duplicate) {
        // Existing copies share photo geometry; keep native touch scrolling uninterrupted.
        state.width = state.group.getBoundingClientRect().width;
        continue;
      }
      if (state.duplicate) {
        state.duplicate.querySelectorAll('img:not(.progressive-original)').forEach(cancelProgressiveImage);
        state.duplicate.remove();
        state.duplicate = null;
      }
      state.position = 0;
      state.lane.scrollLeft = 0;
      state.track.style.transform = '';
      state.lane.setAttribute('aria-label', `照片墙第 ${row + 1} 行${scrolling ? '，可横向滚动' : ''}`);
      if (scrolling) {
        const duplicate = state.group.cloneNode(true);
        duplicate.setAttribute('aria-hidden', 'true');
        duplicate.querySelectorAll('.progressive-original').forEach(image => image.remove());
        duplicate.querySelectorAll('button').forEach(button => { button.tabIndex = -1; });
        state.track.append(duplicate);
        state.duplicate = duplicate;
        state.width = state.group.getBoundingClientRect().width;
      } else state.width = 0;
      state.track.querySelectorAll('img:not(.progressive-original)').forEach(image => {
        const photo = photos[Number(image.closest('[data-index]').dataset.index)];
        if (!mountedImages.has(image)) {
          setProgressiveImage(image, photo.src, photo.thumbnailSrc);
          mountedImages.add(image);
        }
      });
    }
    if (scrolling && visible && !frame) { previousTime = 0; frame = requestAnimationFrame(animate); }
  }

  function renderWall() {
    viewport.replaceChildren();
    lanes = [];
    toggle.disabled = !photos.length;
    toggle.hidden = true;
    edges.forEach(edge => { edge.hidden = true; });
    if (!photos.length) {
      const empty = document.createElement('p');
      empty.className = 'wall-empty';
      empty.textContent = albumHref ? '照片墙暂无照片，可在「相册」中查看该系列。' : '这个系列的照片还在整理中。';
      viewport.append(empty);
      return;
    }
    const rows = photos.length > 1 ? 2 : 1;
    for (let row = 0; row < rows; row++) {
      const lane = document.createElement('div');
      lane.className = 'wall-lane';
      const track = document.createElement('div');
      track.className = 'wall-track';
      const group = document.createElement('div');
      group.className = 'wall-group';
      photos.forEach((photo, index) => {
        if (index % rows !== row) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'wall-photo';
        button.draggable = false;
        button.dataset.index = String(index);
        button.setAttribute('aria-label', showPhotoNames ? `放大查看${photo.title}` : `放大查看照片 ${index + 1}`);
        const image = document.createElement('img');
        image.src = photo.thumbnailSrc;
        image.alt = showPhotoNames ? photo.alt : `照片 ${index + 1}`;
        image.loading = 'lazy';
        image.draggable = false;
        button.append(image);
        if (showPhotoNames) {
          const caption = document.createElement('span');
          caption.textContent = photo.title;
          button.append(caption);
        }
        group.append(button);
      });
      track.append(group);
      lane.append(track);
      viewport.append(lane);
      const originals = [...group.children];
      const state = { lane, group, track, originals, duplicate: null, position: 0, width: 0, viewportWidth: 0 };
      group.querySelectorAll('img').forEach(image => {
        const updateRatio = () => {
          const index = image.closest('[data-index]').dataset.index;
          track.querySelectorAll(`[data-index="${index}"]`).forEach(button => button.style.setProperty('--ratio', image.naturalWidth / image.naturalHeight));
          clearTimeout(layoutTimer);
          layoutTimer = setTimeout(updateWallLayout, 100);
        };
        image.addEventListener('load', updateRatio);
        if (image.complete && image.naturalHeight > 0) updateRatio();
      });
      track.addEventListener('click', event => {
        const button = event.target.closest('[data-index]');
        if (button) openPhoto(photos, Number(button.dataset.index));
      });
      lanes.push(state);
      lane.addEventListener('scroll', () => {
        const now = performance.now();
        if (!navigationDirection && (now < interactingUntil || hovered || paused || keyboardFocused)) {
          // Safari can report bounce offsets outside the actual horizontal range.
          const position = Math.max(0, Math.min(lane.scrollLeft, lane.scrollWidth - lane.clientWidth));
          const movement = position - state.position;
          state.position = position;
          track.style.transform = '';
          if (scrolling && touchSource === state && now < interactingUntil) {
            interactingUntil = now + 6000;
            for (const other of lanes) {
              if (other === state) continue;
              other.position = ((other.position + movement) % other.width + other.width) % other.width;
              other.lane.scrollLeft = other.position;
              other.track.style.transform = `translateX(${other.lane.scrollLeft - other.position}px)`;
            }
          }
        }
      }, { passive: true });
      lane.addEventListener('pointerdown', event => {
        interactingUntil = performance.now() + 6000;
        touchSource = scrolling && event.pointerType === 'touch' ? state : null;
        if (touchSource) {
          state.position = Math.max(0, Math.min(lane.scrollLeft, lane.scrollWidth - lane.clientWidth));
          track.style.transform = '';
        }
      });
      lane.addEventListener('wheel', () => { touchSource = null; interactingUntil = performance.now() + 6000; }, { passive: true });
    }
    updateWallLayout();
  }

  function animate(time) {
    const elapsed = previousTime ? Math.min(time - previousTime, 64) : 0;
    previousTime = time;
    keyboardFocused = viewport.contains(document.activeElement) && document.activeElement.matches(':focus-visible');
    const browsing = navigationDirection !== 0 || (!paused && !hovered && !keyboardFocused && time >= interactingUntil);
    if (visible && browsing && !document.hidden && !document.querySelector('dialog[open]')) {
      for (const state of lanes) {
        const width = state.width;
        if (width <= state.viewportWidth) continue;
        const speed = navigationDirection ? navigationDirection * 0.12 : 0.012;
        state.position = ((state.position + elapsed * speed) % width + width) % width;
        state.lane.scrollLeft = state.position;
        // Native scroll offsets can round to whole pixels; retain the fractional motion.
        state.track.style.transform = `translateX(${state.lane.scrollLeft - state.position}px)`;
      }
    }
    frame = visible && scrolling ? requestAnimationFrame(animate) : 0;
  }

  const observer = new IntersectionObserver(entries => {
    visible = entries[0].isIntersecting;
    if (visible && scrolling && !frame) { previousTime = 0; frame = requestAnimationFrame(animate); }
  });
  observer.observe(wall);
  viewport.addEventListener('pointerenter', event => { if (event.pointerType === 'mouse') hovered = true; });
  viewport.addEventListener('pointerleave', () => { hovered = false; });
  for (const edge of edges) {
    const direction = Number(edge.dataset.direction);
    edge.addEventListener('pointerenter', event => { if (event.pointerType === 'mouse') navigationDirection = direction; });
    edge.addEventListener('pointerleave', () => { navigationDirection = 0; });
    edge.addEventListener('pointercancel', () => { navigationDirection = 0; });
    edge.addEventListener('click', () => {
      touchSource = null;
      interactingUntil = performance.now() + 1500;
      for (const state of lanes) {
        const width = state.width;
        if (!width) continue;
        state.position = ((state.lane.scrollLeft + direction * state.viewportWidth * 0.6) % width + width) % width;
        state.lane.scrollLeft = state.position;
        state.track.style.transform = '';
      }
    });
  }
  window.addEventListener('resize', () => { clearTimeout(layoutTimer); layoutTimer = setTimeout(updateWallLayout, 150); });
  function updateToggle() {
    toggle.innerHTML = paused
      ? '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l10-6.5Z"/></svg><span>播放</span>'
      : '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg><span>暂停</span>';
    toggle.setAttribute('aria-label', paused ? '播放滚动' : '暂停滚动');
    toggle.setAttribute('aria-pressed', String(paused));
  }
  updateToggle();
  toggle.addEventListener('click', () => {
    paused = !paused;
    updateToggle();
  });
  reducedMotion.addEventListener('change', event => {
    paused = event.matches;
    updateToggle();
  });
  renderWall();
  window.addEventListener('pagehide', () => {
    clearTimeout(layoutTimer);
    cancelAnimationFrame(frame);
    frame = 0;
    visible = false;
    observer.disconnect();
    hovered = false;
    navigationDirection = 0;
    touchSource = null;
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    previousTime = 0;
    observer.observe(wall);
  });
}
