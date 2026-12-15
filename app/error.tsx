"use client";

import Link from "next/link";
import { useEffect } from "react";
import ui from "./components/ui.module.css";
import styles from "./not-found.module.css";

/** Route-level error boundary: recovers cleanly from transient DB or server errors. */
export default function RouteError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(`page_error digest=${error.digest ?? "none"}`);
  }, [error]);

  return (
    <main className={`${ui.page} flex flex-1 items-center`}>
      <div className="mx-auto flex w-full max-w-xl flex-col items-center px-5 py-20 text-center sm:px-8">
        <p className={`${styles.numeral} select-none`} aria-hidden="true">
          500
        </p>
        <p className={`${ui.eyebrow} mt-2`}>Something went wrong</p>
        <h1 className={`${ui.title} mt-3`}>This page didn&rsquo;t load.</h1>
        <p className={`${ui.lede} mt-4`}>
          Our server or database hit a temporary snag. Try reloading, or head back to the home page.
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <button type="button" onClick={reset} className={`${ui.primary} px-5 py-2.5`}>
            Try again
          </button>
          <Link href="/" className={`${ui.ghost} inline-block px-5 py-2.5`}>
            Go to the home page
          </Link>
        </div>
      </div>
    </main>
  );
}
