import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isUnsupportedNodeVersion } from "../src/nodeVersion.js";

describe("isUnsupportedNodeVersion", () => {
  it("refuses Node.js older than 22.12", () => {
    for (const version of ["16.20.2", "20.19.0", "21.7.3", "22.0.0", "22.11.0"]) {
      assert.equal(isUnsupportedNodeVersion(version), true, version);
    }
  });

  it("accepts Node.js 22.12 and later", () => {
    for (const version of ["22.12.0", "22.21.1", "23.0.0", "24.5.0", "26.7.0", "100.0.0"]) {
      assert.equal(isUnsupportedNodeVersion(version), false, version);
    }
  });

  it("lets a version it can't read through", () => {
    assert.equal(isUnsupportedNodeVersion("unknown"), false);
  });
});
