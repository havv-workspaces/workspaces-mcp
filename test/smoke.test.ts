import { expect, it } from "vitest";
import { VERSION } from "../src/version.js";

it("has a version", () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});
