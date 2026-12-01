import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURRENT_OPTION_MARKER } from "./constants.ts";
import { formatModelSpec, jevModelId } from "./model.ts";

const JEV_LATEST_SELECTOR = "typesafe/jev-latest";

/** Jev selectors to offer: the latest alias and the configured pinned version. Empty without a TypeSafe key. */
export function jevSelectorChoices(current?: string): string[] {
  if (!process.env.TYPESAFE_API_KEY?.trim()) return [];
  return current && jevModelId(current) && current !== JEV_LATEST_SELECTOR
    ? [JEV_LATEST_SELECTOR, current]
    : [JEV_LATEST_SELECTOR];
}

/**
 * List every available model, plus the Jev selectors, in the host's `select`
 * dialog. OMP and Pi both provide it, and OMP filters long lists as you type.
 * Resolves to a `provider/id` or `typesafe/jev-*` selector, or undefined when
 * there is no UI, nothing to pick, or the dialog is dismissed.
 */
export async function promptForClassifierModel(
  ctx: ExtensionContext,
  current?: string,
): Promise<string | undefined> {
  if (!ctx.hasUI) {
    return undefined;
  }
  const specs = new Set(ctx.modelRegistry.getAvailable().map(formatModelSpec));
  for (const spec of jevSelectorChoices(current)) {
    specs.add(spec);
  }
  if (specs.size === 0) {
    return undefined;
  }

  const selectors = new Map<string, string>();
  for (const spec of [...specs].sort((a, b) => a.localeCompare(b))) {
    const text = jevModelId(spec) ? `${spec} (TypeSafe Jev)` : spec;
    selectors.set(spec === current ? `${text}${CURRENT_OPTION_MARKER}` : text, spec);
  }
  const picked = await ctx.ui.select(
    "Select classifier model\nUse /login for providers; set TYPESAFE_API_KEY for Jev.",
    [...selectors.keys()],
  );
  return picked === undefined ? undefined : selectors.get(picked);
}
