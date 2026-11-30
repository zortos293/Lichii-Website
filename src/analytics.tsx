import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { umamiScriptUrl, umamiOrigin, umamiWebsiteId } from '../shared/umami.ts';
import { isPublicTrackingPath, trackingAllowed } from './tracking-policy.ts';

type UmamiPayload = { url?: string; referrer?: string; [key: string]: unknown };
declare global {
  interface Window {
    umami?: { track: (...args: unknown[]) => unknown };
    lichiiUmamiBeforeSend?: (type: string, payload: UmamiPayload) => UmamiPayload | false;
    lichiiTrackingStopped?: boolean;
  }
}

function hasPrivacySignal() {
  return navigator.doNotTrack === '1' || navigator.doNotTrack === 'yes'
    || ('globalPrivacyControl' in navigator && navigator.globalPrivacyControl === true);
}

function stopTracking() {
  window.lichiiTrackingStopped = true;
  for (const script of document.querySelectorAll('script[data-umami-injected]')) script.remove();
}

function pathOnly(value: string | undefined): string | undefined {
  if (!value) return value;
  try {
    const url = new URL(value, window.location.origin);
    return url.origin === window.location.origin ? url.pathname : `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
}

// Last gate before anything leaves the browser: drop events once tracking stopped, under DNT/GPC,
// or for any non-public path, and strip queries and fragments from the page and referrer URLs.
function beforeSend(_type: string, payload: UmamiPayload): UmamiPayload | false {
  if (window.lichiiTrackingStopped || hasPrivacySignal()) return false;
  const path = pathOnly(payload.url);
  if (!path || !isPublicTrackingPath(path)) return false;
  return { ...payload, url: path, referrer: pathOnly(payload.referrer) };
}

function UmamiTracker() {
  useEffect(() => {
    if (document.querySelector('script[data-umami-injected]')) return;
    window.lichiiUmamiBeforeSend = beforeSend;
    const script = document.createElement('script');
    script.defer = true;
    script.src = umamiScriptUrl;
    script.dataset.umamiInjected = 'true';
    script.dataset.websiteId = umamiWebsiteId;
    script.dataset.hostUrl = umamiOrigin;
    script.dataset.doNotTrack = 'true';
    script.dataset.excludeSearch = 'true';
    script.dataset.excludeHash = 'true';
    script.dataset.beforeSend = 'lichiiUmamiBeforeSend';
    document.head.append(script);
  }, []);
  return null;
}

export function TrackingBoundary({ children }: { children: ReactNode }) {
  const location = useLocation();
  const [publicDocument] = useState(() => isPublicTrackingPath(window.location.pathname));
  const crossingBoundary = publicDocument !== isPublicTrackingPath(location.pathname);
  useLayoutEffect(() => {
    if (crossingBoundary) {
      stopTracking();
      window.location.replace(window.location.href);
    }
  }, [crossingBoundary]);
  useEffect(() => {
    const checkPrivacySignal = () => { if (hasPrivacySignal()) stopTracking(); };
    window.addEventListener('pageshow', checkPrivacySignal);
    return () => window.removeEventListener('pageshow', checkPrivacySignal);
  }, []);
  if (crossingBoundary) return null;
  return <>{publicDocument && trackingAllowed(location.pathname, hasPrivacySignal()) && <UmamiTracker />}{children}</>;
}
