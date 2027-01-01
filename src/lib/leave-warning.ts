/** The browser asks before the page closes. Gives back the way to stop that. */
export function warnBeforeLeaving(page: EventTarget): () => void {
  const ask = (event: Event) => {
    event.preventDefault();
    // Older browsers only ask when this is set.
    (event as BeforeUnloadEvent).returnValue = '';
  };
  page.addEventListener('beforeunload', ask);
  return () => page.removeEventListener('beforeunload', ask);
}
