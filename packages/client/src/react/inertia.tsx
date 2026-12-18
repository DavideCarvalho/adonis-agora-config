import { router } from '@inertiajs/react';
import { type ReactNode, useEffect, useState } from 'react';
import {
  ConfigProvider,
  type ConfigRealtimeProp,
  type ConfigValues,
  configRealtimeOptions,
  useConfigRealtime,
} from './index.js';

export interface InertiaConfigProviderProps {
  /** The first page (`props.initialPage` in `createInertiaApp`'s `setup`). */
  initialPage: { props: Record<string, unknown> };
  /** The shared prop holding `config.browser()`. Default `config`. */
  prop?: string;
  /**
   * Live updates: with `browser.realtime` in `config/config.ts`, reloads the prop
   * (`router.reload({ only: [prop] })`) when a value the browser reads changes. Supports Transmit
   * (`realtime={{ transmit }}`), Socket (`realtime={{ socket }}`, server `transport: 'socket'`) and
   * polling (`realtime="poll"`); a push transport that fails falls back to polling. Omitted or
   * `false` leaves Inertia's own visits as the only refresh.
   */
  realtime?: ConfigRealtimeProp;
  /** Default fallback poll interval (ms) when `realtime` omits `intervalMs`. */
  pollMs?: number;
  children: ReactNode;
}

function Realtime({
  realtime,
  pollMs,
  prop,
}: {
  realtime: ConfigRealtimeProp;
  pollMs: number | undefined;
  prop: string;
}) {
  useConfigRealtime(
    configRealtimeOptions(realtime, pollMs ?? 30_000, () => router.reload({ only: [prop] })),
  );
  return null;
}

/**
 * `ConfigProvider` for Inertia apps: starts from the first page's shared `config` prop and follows
 * it on every Inertia response (visits, reloads, partial reloads). Mount it in `setup`:
 *
 * ```tsx
 * setup({ el, App, props }) {
 *   createRoot(el).render(
 *     <InertiaConfigProvider initialPage={props.initialPage} realtime={{ socket }}>
 *       <App {...props} />
 *     </InertiaConfigProvider>,
 *   )
 * }
 * ```
 */
export function InertiaConfigProvider({
  initialPage,
  prop = 'config',
  realtime,
  pollMs,
  children,
}: InertiaConfigProviderProps) {
  const [values, setValues] = useState<ConfigValues>(
    (initialPage.props[prop] as ConfigValues | undefined) ?? {},
  );
  useEffect(
    () =>
      // `success` fires for visits and reloads alike. A partial reload without the prop keeps the
      // current values.
      router.on('success', (event: { detail: { page: { props: Record<string, unknown> } } }) => {
        const next = event.detail.page.props[prop] as ConfigValues | undefined;
        if (next) setValues(next);
      }),
    [prop],
  );
  return (
    <ConfigProvider values={values}>
      {realtime === undefined || realtime === false ? null : (
        <Realtime realtime={realtime} pollMs={pollMs} prop={prop} />
      )}
      {children}
    </ConfigProvider>
  );
}
