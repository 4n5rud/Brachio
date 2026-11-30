import { t } from "../i18n";
import { pushToast } from "./toasts";

/** Copies text and confirms with a toast, resolving to whether it worked; a failed copy says so instead of staying silent. */
export async function copyWithToast(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    pushToast({ tone: "success", message: t("terminal.copied") });
    return true;
  } catch {
    pushToast({ tone: "error", message: t("copy.failed") });
    return false;
  }
}
