import type { Metadata, Viewport } from "next";
// Geist and Geist Mono from npm packages (OFL-1.1), served with the site: nothing is fetched
// from a font service, at build time or by visitors.
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./site.css";
import { SIGNED_IN_SCRIPT } from "@/components/account-links";
import { Analytics } from "@/components/analytics";
import { OG_IMAGE } from "@/content/site";

const title = "Tapry: record any guest in studio quality";
const description =
  "Every guest is recorded on their own computer and uploaded while you talk, so a bad connection never reaches the recording. Free and open source, on your own server.";

export const metadata: Metadata = {
  // The site's public address (e.g. https://tapry.app), for absolute canonical links. Unset: relative.
  metadataBase: process.env.NEXT_PUBLIC_SITE_URL ? new URL(process.env.NEXT_PUBLIC_SITE_URL) : undefined,
  title,
  description,
  openGraph: { type: "website", siteName: "Tapry", title, description, images: [OG_IMAGE] },
  twitter: { card: "summary_large_image", title, description, images: [OG_IMAGE] },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#ffffff" };

// Without script the landing page's header can't tell when the page has scrolled: keep it solid.
const NO_SCRIPT = ".site-nav-overlay{background:#fff;color:#0b0b0f;border-bottom-color:#ececef}.site-nav-overlay .nav-cta{background:#0b0b0f}.site-nav-overlay .nav-brand svg{color:#e8553d}";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <noscript>
          <style>{NO_SCRIPT}</style>
        </noscript>
        {SIGNED_IN_SCRIPT && <script dangerouslySetInnerHTML={{ __html: SIGNED_IN_SCRIPT }} />}
        {children}
        <Analytics />
      </body>
    </html>
  );
}
