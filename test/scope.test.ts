import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_PERMISSIONS,
  parseRepository,
  resolvePermissions,
  resolveRepositories,
} from "../app/services/scope.js";

describe("parseRepository", () => {
  it("parses owner/name and tolerates a GitHub URL or .git suffix", () => {
    expect(parseRepository("acme/web")).toEqual({ owner: "acme", name: "web" });
    expect(parseRepository("https://github.com/acme/web.git")).toEqual({
      owner: "acme",
      name: "web",
    });
  });

  it("rejects anything else", () => {
    for (const bad of ["web", "acme/web/x", "acme/", "/web", "acme/we b"]) {
      expect(() => parseRepository(bad)).toThrow(/invalid_input/);
    }
  });
});

describe("resolveRepositories", () => {
  it("passes requested repositories as bare names", () => {
    const scope = resolveRepositories({
      requested: ["acme/web", "Acme/web"],
      allowed: undefined,
      installationOwner: "acme",
    });
    expect(scope).toEqual({ names: ["web"], fullNames: ["Acme/web"] });
  });

  it("returns no limit when nothing is requested or allowed", () => {
    expect(
      resolveRepositories({ requested: undefined, allowed: undefined, installationOwner: "acme" }),
    ).toEqual({
      names: undefined,
      fullNames: [],
    });
  });

  it("defaults to the allowed list when nothing is requested", () => {
    const scope = resolveRepositories({
      requested: [],
      allowed: ["acme/web", "acme/api"],
      installationOwner: "acme",
    });
    expect(scope.names).toEqual(["web", "api"]);
  });

  it("refuses repositories outside allowed_repositories", () => {
    expect(() =>
      resolveRepositories({
        requested: ["acme/secret"],
        allowed: ["acme/web"],
        installationOwner: "acme",
      }),
    ).toThrow(/repository_not_allowed/);
  });

  it("refuses repositories owned by another account", () => {
    expect(() =>
      resolveRepositories({
        requested: ["other/web"],
        allowed: undefined,
        installationOwner: "acme",
      }),
    ).toThrow(/repository_owner_mismatch/);
  });
});

describe("resolvePermissions", () => {
  it("prefers the request, then the identity default, then the broker default", () => {
    expect(
      resolvePermissions({ requested: { contents: "read" }, identityDefault: { issues: "write" } }),
    ).toEqual({
      contents: "read",
    });
    expect(resolvePermissions({ requested: {}, identityDefault: { issues: "write" } })).toEqual({
      issues: "write",
    });
    expect(resolvePermissions({ requested: undefined, identityDefault: undefined })).toEqual(
      DEFAULT_PERMISSIONS,
    );
  });

  it("rejects unknown levels and malformed names", () => {
    expect(() =>
      resolvePermissions({ requested: { contents: "all" }, identityDefault: undefined }),
    ).toThrow(/invalid_input/);
    expect(() =>
      resolvePermissions({ requested: { "Contents!": "read" }, identityDefault: undefined }),
    ).toThrow(/invalid_input/);
  });
});
