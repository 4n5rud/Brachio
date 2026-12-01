import { t } from "../i18n";

/** Warn before user-controlled examples so the safety information is visible first. */
export function unverifiedIgnoredWarning(paths: readonly string[]): string | undefined {
  if (paths.length === 0) return undefined;
  return t("task.deleteUnverifiedIgnored")
    .replace("{count}", () => String(paths.length))
    .replace("{names}", () => paths.slice(0, 5).join(", "));
}
