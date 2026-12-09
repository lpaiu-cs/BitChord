import { useSyncExternalStore } from 'react';

/** Below the `sm` breakpoint (styles/global.css, 484px): the phone layout, where the pill player hides and the drawer takes the sidebar's place. */
const PHONE = typeof matchMedia === 'function' ? matchMedia('(max-width: 483.98px)') : null;

const subscribe = (onChange: () => void) => {
  PHONE?.addEventListener('change', onChange);
  return () => PHONE?.removeEventListener('change', onChange);
};

/** Whether the window is phone-sized now; for work a hidden bar shouldn't do (its scrubber's frames). */
export function usePhoneLayout(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => PHONE?.matches ?? false,
    () => false,
  );
}
