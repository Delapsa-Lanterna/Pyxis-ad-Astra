import { watch, type Ref } from 'vue';

export function useTabStrip(list: Readonly<Ref<HTMLElement | null>>, selector: string) {
  function reveal() {
    const area = list.value;
    const selected = area?.querySelector<HTMLElement>(selector);
    if (!area || !selected) return;
    const bounds = selected.getBoundingClientRect(),
      viewport = area.getBoundingClientRect();
    if (bounds.left < viewport.left || bounds.width > viewport.width) area.scrollLeft += bounds.left - viewport.left;
    else if (bounds.right > viewport.right) area.scrollLeft += bounds.right - viewport.right;
  }
  watch(
    list,
    (area, _, cleanup) => {
      if (!area) return;
      const observer = new ResizeObserver(reveal);
      observer.observe(area);
      cleanup(() => observer.disconnect());
    },
    { flush: 'post' },
  );
  function wheel(event: WheelEvent) {
    const area = event.currentTarget as HTMLElement;
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.deltaX || area.scrollWidth <= area.clientWidth) return;
    const left = area.scrollLeft;
    const unit =
      event.deltaMode === WheelEvent.DOM_DELTA_PAGE
        ? area.clientWidth
        : event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? area.clientHeight
          : 1;
    area.scrollLeft += event.deltaY * unit;
    if (area.scrollLeft !== left) event.preventDefault();
  }
  return { reveal, wheel };
}
