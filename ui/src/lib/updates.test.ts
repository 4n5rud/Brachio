import { describe, expect, it } from "vitest";
import { newerRelease } from "./updates";

const release = (tag_name: string, prerelease = true, draft = false) => ({ tag_name, prerelease, draft });

describe("newerRelease", () => {
  it("offers the highest published pre-release while no stable release exists", () => {
    const releases = [release("v0.2.0-rc.9"), release("v0.2.0-rc.10"), release("v0.2.0-rc.11", true, true), release("v0.1.0")];
    expect(newerRelease("0.2.0-rc.4", releases)).toBe("0.2.0-rc.10");
    expect(newerRelease("0.1.0", releases)).toBe("0.2.0-rc.10");
    expect(newerRelease("0.2.0-rc.10", releases)).toBeNull();
  });

  it("never offers a stable build a pre-release once a stable release exists", () => {
    const releases = [release("v0.3.0-rc.1"), release("v0.2.0", false), release("v0.2.0-rc.5")];
    expect(newerRelease("0.2.0", releases)).toBeNull();
    expect(newerRelease("0.1.0", releases)).toBe("0.2.0");
    expect(newerRelease("0.2.0-rc.5", releases.slice(1))).toBe("0.2.0");
  });
});
