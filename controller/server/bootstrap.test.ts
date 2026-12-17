// @vitest-environment node
import { runnerAuthEnv } from "../test/runner-auth-fixture.js";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it, vi } from "vitest";
import { createAuth, type ControllerAuth } from "./auth.js";
import type { ControllerDatabase } from "./db/client.js";
import { loadConfig } from "./config.js";
import { BootstrapAccountSynchronizer, ensureBootstrapAdmin, ensureBootstrapUser } from "./bootstrap.js";
import { createHttpApp } from "./http/app.js";
import type { ModelConfigurationService } from "./model-config/service.js";
import type { ControllerMetrics } from "./metrics.js";
import type { ControlPlaneService } from "./services/control-plane.js";
import type { RunnerControlServer } from "./control-channel/control-server.js";

function fixture() {
  const config = loadConfig({ NODE_ENV: "test", CONTROLLER_DATABASE_URL: "postgresql://unused:unused@localhost/unused",
    ...runnerAuthEnv("test-runner-token-at-least-32-characters"), CONTROLLER_ARTIFACT_SIGNING_KEY_PATH: "/unused-key",
    BETTER_AUTH_SECRET: "test-auth-secret-at-least-32-characters", CONTROLLER_PUBLIC_URL: "http://localhost:8080" });
  const data: Record<string, Array<Record<string, any>>> = { user: [], account: [], session: [], verification: [] };
  const options = createAuth(config, {} as ControllerDatabase).options;
  const auth = betterAuth({ ...options, database: memoryAdapter(data),
    databaseHooks: { ...options.databaseHooks, session: undefined } });
  return { auth: auth as unknown as ControllerAuth, config, data };
}

describe("username authentication and authoritative bootstrap", () => {
  it.each([["admin", ensureBootstrapAdmin], ["user", ensureBootstrapUser]] as const)("signs in the %s role through Better Auth", async (role, ensure) => {
    const { auth, data } = fixture();
    expect(await ensure({ auth, username: role, password: "password" })).toBe("created");
    const login = await auth.api.signInUsername({ body: { username: role.toUpperCase(), password: "password" } });
    expect(login.user).toMatchObject({ username: role, role });
    expect(data.account[0]!.password).not.toBe("password");
    expect(data.account[0]!.password).not.toBe(Buffer.from("password").toString("base64"));
    await expect(auth.api.signInUsername({ body: { username: role, password: "Password" } })).rejects.toThrow();
    await expect(auth.api.signInUsername({ body: { username: `${role}@tasklattice.local`, password: "password" } })).rejects.toThrow();
  });
  it.each([["admin", ensureBootstrapAdmin], ["user", ensureBootstrapUser]] as const)("overwrites existing %s credentials and role, retains ID and revokes sessions", async (role, ensure) => {
    const { auth, data } = fixture();
    const input = { auth, username: role, password: "previous-password" };
    await ensure(input);
    const login = await auth.api.signInUsername({ body: { username: role, password: input.password } });
    expect(data.session).toHaveLength(1);
    data.user[0]!.role = role === "admin" ? "user" : "admin";
    data.user[0]!.banned = true;
    expect(await ensure({ ...input, password: "password" })).toBe("updated");
    expect(data.user).toHaveLength(1);
    expect(data.user[0]).toMatchObject({ id: login.user.id, role, banned: false });
    expect(data.session).toHaveLength(0);
    await expect(auth.api.signInUsername({ body: { username: role, password: input.password } })).rejects.toThrow();
    expect((await auth.api.signInUsername({ body: { username: role, password: "password" } })).user.id).toBe(login.user.id);
  });
  it("disables email login, sign-up and recovery over HTTP", async () => {
    const { auth } = fixture();
    await ensureBootstrapAdmin({ auth, username: "admin", password: "password" });
    for (const path of ["/sign-in/email", "/sign-up/email", "/request-password-reset", "/reset-password", "/change-email", "/send-verification-email", "/verify-email"]) {
      const response = await auth.handler(new Request(`http://localhost:8080/api/auth${path}`, { method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:8080" },
        body: JSON.stringify({ email: "admin@users.guard.invalid", password: "password" }) }));
      expect(response.status, path).toBe(404);
    }
    const response = await auth.handler(new Request("http://localhost:8080/api/auth/sign-in/username", { method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:8080" }, body: JSON.stringify({ username: "admin", password: "password" }) }));
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie().join(";")).toContain("tali-guard.session_token");
  });
  it("reapplies the same password after a Job revision changes and skips ordinary polls", async () => {
    const { auth, data } = fixture();
    const synchronizer = new BootstrapAccountSynchronizer(auth);
    const config = { bootstrapAdmin: { username: "admin", password: "password", revision: "first" }, bootstrapUser: null };
    await synchronizer.synchronize(config);
    const login = await auth.api.signInUsername({ body: { username: "admin", password: "password" } });
    expect(await synchronizer.synchronize(config)).toEqual([]);
    expect(data.session).toHaveLength(1);
    const context = await auth.$context;
    await context.internalAdapter.updatePassword(login.user.id, await context.password.hash("changed-through-ui"));
    expect(await synchronizer.synchronize({ ...config, bootstrapAdmin: { ...config.bootstrapAdmin, revision: "rerun" } })).toEqual([
      { role: "admin", username: "admin", status: "updated" },
    ]);
    expect(data.session).toHaveLength(0);
    expect((await auth.api.signInUsername({ body: { username: "admin", password: "password" } })).user.id).toBe(login.user.id);
  });

  it("keeps model configuration accessible across startup and revokes the session on a new revision", async () => {
    const { auth, config, data } = fixture();
    const bootstrap = { bootstrapAdmin: { username: "admin", password: "password", revision: "initial" }, bootstrapUser: null };
    await ensureBootstrapAdmin({ auth, ...bootstrap.bootstrapAdmin });
    const app = createHttpApp({
      config, auth,
      models: { view: async () => ({ models: [] }) } as unknown as ModelConfigurationService,
      service: {} as ControlPlaneService, runnerControl: {} as RunnerControlServer, metrics: {} as ControllerMetrics,
    });
    const login = await auth.api.signInUsername({ body: { username: "admin", password: "password" }, asResponse: true });
    const headers = new Headers({ cookie: login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ") });
    const getModels = () => app.request("/api/v1/model-configuration", { headers });
    expect((await getModels()).status).toBe(200);
    // Adopt an existing account, then start a fresh synchronizer with the
    // recorded revision, as another Controller process would on startup.
    await new BootstrapAccountSynchronizer(auth).synchronize(bootstrap);
    expect(data.user[0]?.bootstrapRevision).toBe("applied:initial");
    await new BootstrapAccountSynchronizer(auth).synchronize(bootstrap);
    expect((await getModels()).status).toBe(200);
    expect((await auth.api.getSession({ headers }))?.user).not.toHaveProperty("bootstrapRevision");
    await new BootstrapAccountSynchronizer(auth).synchronize({
      ...bootstrap, bootstrapAdmin: { ...bootstrap.bootstrapAdmin, revision: "explicit-reset" },
    });
    expect((await getModels()).status).toBe(401);
  });

  it("retries session revocation after an interrupted password reset", async () => {
    const { auth, data } = fixture();
    const config = { bootstrapAdmin: { username: "admin", password: "old-password" }, bootstrapUser: null };
    await new BootstrapAccountSynchronizer(auth).synchronize(config);
    await auth.api.signInUsername({ body: config.bootstrapAdmin });
    const context = await auth.$context;
    const revoke = vi.spyOn(context.internalAdapter, "deleteUserSessions").mockRejectedValueOnce(new Error("interrupted"));
    const change = { ...config, bootstrapAdmin: { ...config.bootstrapAdmin, password: "new-password" } };
    try {
      await expect(new BootstrapAccountSynchronizer(auth).synchronize(change)).rejects.toThrow("interrupted");
      expect(data.session).toHaveLength(1);
      await new BootstrapAccountSynchronizer(auth).synchronize(change);
      expect(data.session).toHaveLength(0);
      await expect(auth.api.signInUsername({ body: change.bootstrapAdmin })).resolves.toMatchObject({ user: { username: "admin" } });
    } finally {
      revoke.mockRestore();
    }
  });

  it("validates before creating an account", async () => {
    const { auth, data } = fixture();
    for (const input of [{ username: "admin@example.com", password: "password" }, { username: "admin", password: "short" }]) {
      await expect(ensureBootstrapAdmin({ auth, ...input })).rejects.toThrow();
    }
    expect(data.user).toHaveLength(0);
  });
});
