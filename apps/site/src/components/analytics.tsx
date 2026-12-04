// PostHog on the website (tapry.app), only when the build sets NEXT_PUBLIC_POSTHOG_KEY.
// Page views, clicks and session replays of these public pages, to see where visitors drop off
// before signing up. No cookies or browser storage (memory only, so a visit is one visitor), and
// anything typed into a field (the waitlist's email address) is masked in replays. The app at
// studio.tapry.app loads nothing like this: its product events are sent by its own server.
import { POSTHOG } from "@/content/site";

export function Analytics() {
  if (!POSTHOG) return null;
  const options = {
    api_host: POSTHOG.host,
    persistence: "memory",
    person_profiles: "identified_only",
    capture_pageview: "history_change",
    disable_surveys: true,
    session_recording: { maskAllInputs: true, maskTextSelector: "[data-ph-mask]" },
  };
  // PostHog's own loader: a queue that collects calls until its script has arrived.
  const snippet = `!function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.crossOrigin="anonymous",p.async=!0,p.src=s.api_host.replace(".i.posthog.com","-assets.i.posthog.com")+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],u.toString=function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e},u.people.toString=function(){return u.toString(1)+".people (stub)"},o="capture identify alias people.set people.set_once set_config register register_once unregister opt_out_capturing has_opted_out_capturing opt_in_capturing reset isFeatureEnabled onFeatureFlags getFeatureFlag getFeatureFlagPayload reloadFeatureFlags group".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);posthog.init(${JSON.stringify(POSTHOG.key)},${JSON.stringify(options)});`;
  return <script dangerouslySetInnerHTML={{ __html: snippet }} />;
}
