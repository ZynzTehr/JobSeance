"use client";

import { useEffect } from "react";
import "./globals.css";
import ui from "./components/ui.module.css";

/** Root-layout fallback when RootLayout itself fails (e.g. SiteHeader DB outage). */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(`global_error digest=${error.digest ?? "none"}`);
  }, [error]);

  return (
    <html lang="en" className="h-full">
      <body className="flex min-h-full flex-col">
        <main className={`${ui.page} flex flex-1 items-center`}>
          <div className="mx-auto flex w-full max-w-xl flex-col items-center px-5 py-20 text-center sm:px-8">
            <p className={ui.eyebrow}>Temporary error</p>
            <h1 className={`${ui.title} mt-3`}>JobSeance couldn&rsquo;t load.</h1>
            <p className={`${ui.lede} mt-4`}>
              A server or database error stopped the page from rendering. Try again in a moment.
            </p>
            <div className="mt-8 flex flex-wrap justify-center gap-3">
              <button type="button" onClick={reset} className={`${ui.primary} px-5 py-2.5`}>
                Try again
              </button>
              {/* Plain anchor: Next's router may not be mounted in a root-layout error boundary. */}
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
              <a href="/" className={`${ui.ghost} inline-block px-5 py-2.5`}>
                Reload home
              </a>
            </div>
          </div>
        </main>
      </body>
    </html>
  );
}
