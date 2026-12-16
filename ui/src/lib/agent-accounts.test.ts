import { afterEach, expect, test } from "vitest";
import { setLocale, t } from "../i18n";
import { launchFailureDetail, needsAccountSignIn } from "./agent-accounts";

afterEach(() => setLocale("en"));

test("marked launch failures are shown in the person's words and others as they came", () => {
  const signIn = "ISOLATED_LOGIN_REQUIRED: Sign in to this Brachio-only account in Settings > Agents, then retry.";
  const old = "RUNTIME_TOO_OLD: The running terminal runtime cannot remove inherited variables.";
  for (const locale of ["en", "ko"] as const) {
    setLocale(locale);
    expect(launchFailureDetail(signIn)).toBe(t("settings.accountSignInRequired"));
    expect(launchFailureDetail(old)).toBe(t("terminal.runtimeTooOld"));
    expect(launchFailureDetail(old)).not.toContain("RUNTIME_TOO_OLD");
  }
  expect(launchFailureDetail("the program was not found")).toBe("the program was not found");
  expect(needsAccountSignIn(signIn)).toBe(true);
  expect(needsAccountSignIn(old)).toBe(false);
});
