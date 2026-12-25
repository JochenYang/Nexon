"use client";

/**
 * Plugins workbench: top-level main-area view sharing the same ExtensionsPage implementation used
 * inside Settings → Extensions, so marketplace browsing, updates and installed controls stay one
 * source of truth.
 */

import { ExtensionsPage } from "../settings/pages/extensions";

export function PluginsView({ onClose }: { onClose: () => void }) {
  return (
    <div className="mx-auto w-full max-w-5xl px-6 py-6" data-testid="plugins-view">
      <ExtensionsPage variant="page" onClose={onClose} />
    </div>
  );
}
