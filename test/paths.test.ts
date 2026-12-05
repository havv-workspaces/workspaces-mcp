import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findRoot, resolveInRoot } from "../src/paths.js";
import { tmpDir } from "./helpers.js";

describe("resolveInRoot", () => {
  const base = tmpDir();
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  mkdirSync(path.join(root, "go/apps/svc"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(outside, "secret.txt"), "x");

  it("accepts relative path inside root", () => {
    expect(resolveInRoot(root, "go/apps/svc")).toBe(path.join(root, "go", "apps", "svc"));
  });
  it("accepts absolute path inside root", () => {
    expect(resolveInRoot(root, path.join(root, "go"))).toBe(path.join(root, "go"));
  });
  it("rejects ../", () => {
    expect(() => resolveInRoot(root, "../outside")).toThrow(/outside/i);
    expect(() => resolveInRoot(root, "go/../../outside")).toThrow(/outside/i);
  });
  it("rejects absolute path outside root", () => {
    expect(() => resolveInRoot(root, outside)).toThrow(/outside/i);
  });
  it("rejects sibling with common prefix", () => {
    mkdirSync(root + "-evil");
    expect(() => resolveInRoot(root, root + "-evil")).toThrow(/outside/i);
  });
  it("rejects NUL byte and empty", () => {
    expect(() => resolveInRoot(root, "a\0b")).toThrow();
    expect(() => resolveInRoot(root, "")).toThrow();
  });
  it("rejects a dangling link that points outside the root", () => {
    const link = path.join(root, "dangling");
    try {
      symlinkSync(path.join(outside, "does-not-exist"), link);
    } catch {
      return; // creating a symlink needs a privilege some Windows accounts lack; the Rust test covers it on Unix
    }
    expect(() => resolveInRoot(root, "dangling")).toThrow(/outside/i);
  });
  it("rejects symlink escaping root", () => {
    const link = path.join(root, "link");
    try {
      symlinkSync(outside, link, "junction");
    } catch {
      return; // cannot create links here
    }
    expect(() => resolveInRoot(root, "link")).toThrow(/outside/i);
    expect(() => resolveInRoot(root, "link/secret.txt")).toThrow(/outside/i);
  });
});

describe("findRoot", () => {
  const base = tmpDir();
  const root = path.join(base, "ws");
  mkdirSync(path.join(root, "a/b"), { recursive: true });
  writeFileSync(path.join(root, ".gitmodules"), "");
  it("uses WORKSPACES_ROOT", () => {
    expect(findRoot({ env: { WORKSPACES_ROOT: root }, cwd: base })).toBe(root);
  });
  it("walks up to .gitmodules", () => {
    expect(findRoot({ env: {}, cwd: path.join(root, "a/b") })).toBe(root);
  });
  it("throws when not found", () => {
    expect(() => findRoot({ env: {}, cwd: tmpDir() })).toThrow(/root/i);
  });
  it("throws when env root missing", () => {
    expect(() => findRoot({ env: { WORKSPACES_ROOT: path.join(base, "nope") }, cwd: base })).toThrow();
  });
});
