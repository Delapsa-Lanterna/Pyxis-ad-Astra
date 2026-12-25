import { inject, ref, shallowRef, watch, nextTick, onScopeDispose } from 'vue';
import { immersiveBlockedKey } from '@/app/components/immersive/immersive-render-context';
import { useLayoutFrame } from '@/shared/runtime/use-layout-frame';

export function useImmersiveDetailPosition() {
  const position = ref({ left: '0px', top: '0px', maxHeight: '' });
  function place(row: DOMRect, height: number, left: number, beside: boolean) {
    let top = Math.max(7, Math.min(row.top, window.innerHeight - height - 7));
    let maxHeight = '';
    if (!beside) {
      // Keep the whole active row clickable when neither side can hold the details.
      const below = window.innerHeight - row.bottom - 7,
        above = row.top - 7;
      maxHeight = Math.max(below, above) + 'px';
      top = below >= above ? row.bottom : Math.max(7, row.top - height);
    }
    const next = { left: left + 'px', top: top + 'px', maxHeight };
    const current = position.value;
    if (next.left !== current.left || next.top !== current.top || next.maxHeight !== current.maxHeight) position.value = next;
  }
  return { position, place };
}

export function useImmersiveHover<T>(
  width: () => number,
  side: () => 'left' | 'right' = () => 'right',
  horizontalAnchor?: () => HTMLElement | null,
) {
  const blocked = inject(immersiveBlockedKey, ref(false));
  const selected = shallowRef<T | null>(null),
    anchor = shallowRef<HTMLElement | null>(null),
    surface = ref<HTMLElement | null>(null);
  const { position, place } = useImmersiveDetailPosition();
  let closeTimer: number | null = null;
  let restoringFocus = false;
  let dismissedAnchor: HTMLElement | null = null;
  let focusOwned = false;
  function keep() {
    if (closeTimer !== null) window.clearTimeout(closeTimer);
    closeTimer = null;
  }
  function locate() {
    if (!anchor.value || !surface.value) return;
    const origin = anchor.value.getBoundingClientRect(),
      edge = horizontalAnchor?.()?.getBoundingClientRect() ?? origin,
      bounds = surface.value.getBoundingClientRect(),
      paneWidth = width();
    const right = edge.right + 3,
      left = edge.left - paneWidth - 3;
    const fitsLeft = left >= 7,
      fitsRight = right + paneWidth + 7 <= window.innerWidth;
    const preferred = side() === 'left' ? (fitsLeft ? left : right) : fitsRight ? right : left;
    const x = Math.max(7, Math.min(preferred, window.innerWidth - paneWidth - 7));
    place(origin, bounds.height, x, !horizontalAnchor || fitsLeft || fitsRight);
  }
  function show(value: T, element: HTMLElement, intent: 'hover' | 'focus' | 'click' = 'hover') {
    if (blocked.value || restoringFocus || (dismissedAnchor === element && intent !== 'click')) return;
    dismissedAnchor = null;
    focusOwned = intent === 'focus' || (focusOwned && anchor.value === element && intent === 'hover');
    keep();
    selected.value = value;
    anchor.value = element;
    void nextTick(locate);
  }
  function close(focus = false) {
    keep();
    const element = anchor.value;
    if (focus) dismissedAnchor = element;
    selected.value = null;
    anchor.value = null;
    focusOwned = false;
    if (focus)
      void nextTick(() => {
        restoringFocus = true;
        element?.focus({ preventScroll: true });
        restoringFocus = false;
      });
  }
  function leave(event: MouseEvent | FocusEvent) {
    const target = event.relatedTarget;
    if (target instanceof Node && (surface.value?.contains(target) || anchor.value?.contains(target))) return;
    if (
      event.type === 'mouseleave' &&
      focusOwned &&
      (anchor.value?.contains(document.activeElement) || surface.value?.contains(document.activeElement))
    )
      return;
    if (event.currentTarget === dismissedAnchor) dismissedAnchor = null;
    if (selected.value === null) return;
    keep();
    closeTimer = window.setTimeout(() => close(), 100);
  }
  watch(blocked, () => close(), { flush: 'sync' });
  const observer = new ResizeObserver(useLayoutFrame(locate));
  watch(
    surface,
    (next, previous) => {
      if (previous) observer.unobserve(previous);
      if (next) observer.observe(next);
    },
    { flush: 'post' },
  );
  window.addEventListener('resize', locate);
  onScopeDispose(() => {
    keep();
    observer.disconnect();
    window.removeEventListener('resize', locate);
  });
  return { selected, anchor, surface, position, show, leave, keep, close, locate };
}
