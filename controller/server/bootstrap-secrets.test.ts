// @vitest-environment node
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { namespaceOwner, ensureSecret, secretData } from "../scripts/runtime/bootstrap-secrets.mjs";

const spec = { name: "signing", kind: "ed25519", privateKey: "private.pem", publicKey: "public.pem" };
const owner = { apiVersion: "v1", kind: "Namespace", name: "namespace", uid: "owner-uid", controller: false, blockOwnerDeletion: false };
const metadata = { ownerReferences: [owner], annotations: { "helm.sh/resource-policy": "keep" }, labels: { "app.kubernetes.io/managed-by": "tali-guard-bootstrap", "tasklattice.io/release": "release" } };
const encode = (data: Record<string, string>) => Object.fromEntries(Object.entries(data).map(([key, value]) => [key, Buffer.from(value).toString("base64")]));

describe("in-cluster Secret bootstrap", () => {
  it("generates an Ed25519 key pair, tokens and a 32-byte encryption key", () => {
    const keys = secretData(spec);
    const privateKey = createPrivateKey(keys[spec.privateKey]);
    const publicKey = createPublicKey(keys[spec.publicKey]);
    expect(privateKey.asymmetricKeyType).toBe("ed25519");
    expect(verify(null, Buffer.from("artifact"), publicKey, sign(null, Buffer.from("artifact"), privateKey))).toBe(true);
    expect(secretData(spec)).not.toEqual(keys);
    expect(secretData({ kind: "tokens", keys: ["runner"] }).runner).toMatch(/^[a-f0-9]{64}$/);
    expect(Buffer.from(secretData({ kind: "encryption", keys: ["key"] }).key, "base64")).toHaveLength(32);
  });

  it("creates once and reuses the same keys across subsequent syncs", async () => {
    let stored: unknown;
    const request = vi.fn(async (method: string, _path: string, body?: { stringData: Record<string, string> }) => {
      if (method === "GET") return stored ? { status: 200, body: stored } : { status: 404 };
      stored = { metadata, data: encode(body!.stringData) };
      return { status: 201 };
    });
    expect(await ensureSecret(request, "namespace", "release", spec, owner)).toBe("created");
    const original = stored;
    expect(await ensureSecret(request, "namespace", "release", spec, owner)).toBe("reused");
    expect(stored).toBe(original);
    expect(request.mock.calls.filter(([method]) => method === "POST")).toHaveLength(1);
    const created = request.mock.calls.find(([method]) => method === "POST")![2] as any;
    expect(created.metadata.ownerReferences).toEqual([owner]);
    expect(created.metadata.labels).not.toHaveProperty("app.kubernetes.io/instance");
    expect(created.metadata.annotations["argocd.argoproj.io/sync-options"]).toBe("Prune=false,Delete=false");
    expect(request.mock.calls[0]![1]).toBe("/api/v1/namespaces/namespace/secrets/signing");
  });

  it("does not overwrite a concurrently created Secret", async () => {
    const request = vi.fn().mockResolvedValueOnce({ status: 404 })
      .mockResolvedValueOnce({ status: 409 })
      .mockResolvedValueOnce({ status: 200, body: { metadata, data: encode(await secretData(spec)) } });
    expect(await ensureSecret(request, "namespace", "release", spec, owner)).toBe("reused");
    expect(request.mock.calls.map(([method]) => method)).toEqual(["GET", "POST", "GET"]);
  });

  it("fails on authorization errors without generating or replacing a Secret", async () => {
    const request = vi.fn().mockResolvedValue({ status: 403 });
    await expect(ensureSecret(request, "namespace", "release", spec, owner)).rejects.toThrow("HTTP 403");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("refuses incomplete or mismatched existing keys instead of rotating them", async () => {
    const keys = secretData(spec);
    for (const data of [{}, encode({ ...keys, [spec.publicKey]: secretData(spec)[spec.publicKey] })]) {
      const request = vi.fn().mockResolvedValue({ status: 200, body: { data } });
      await expect(ensureSecret(request, "namespace", "release", spec, owner)).rejects.toThrow(/refusing to replace/);
      expect(request).toHaveBeenCalledTimes(1);
    }
  });

  it("attaches the stable owner to release-owned Secrets without an owner reference without changing credentials", async () => {
    const secret = { metadata: { resourceVersion: "7", labels: { "app.kubernetes.io/managed-by": "tali-guard-bootstrap", "tasklattice.io/release": "release" } }, data: encode(await secretData(spec)) };
    const request = vi.fn().mockResolvedValueOnce({ status: 200, body: secret }).mockResolvedValueOnce({ status: 200 });
    expect(await ensureSecret(request, "namespace", "release", spec, owner)).toBe("reused");
    expect(request.mock.calls[1]).toEqual(["PATCH", "/api/v1/namespaces/namespace/secrets/signing", { metadata: { resourceVersion: "7", ownerReferences: [owner], annotations: { "helm.sh/resource-policy": "keep", "argocd.argoproj.io/compare-options": "IgnoreExtraneous", "argocd.argoproj.io/sync-options": "Prune=false,Delete=false" } } }]);
  });

  it("never takes over another owner's Secret", async () => {
    for (const metadata of [{}, { ownerReferences: [{ ...owner, uid: "another-uid" }] }]) {
      const request = vi.fn().mockResolvedValue({ status: 200, body: { metadata, data: encode(await secretData(spec)) } });
      await expect(ensureSecret(request, "namespace", "release", spec, owner)).rejects.toThrow("another owner");
      expect(request).toHaveBeenCalledOnce();
    }
  });

  it("reads only the installation Namespace UID for ownership", async () => {
    const request = vi.fn().mockResolvedValue({ status: 200, body: { metadata: { name: "namespace", uid: owner.uid } } });
    expect(await namespaceOwner(request, "namespace")).toEqual(owner);
    expect(request).toHaveBeenCalledWith("GET", "/api/v1/namespaces/namespace");
    for (const response of [{ status: 403 }, { status: 200, body: { metadata: { name: "namespace", uid: owner.uid, deletionTimestamp: "2026-01-01" } } }]) {
      await expect(namespaceOwner(vi.fn().mockResolvedValue(response), "namespace")).rejects.toThrow();
    }
  });

  it("refuses Secrets owned by a ConfigMap without modifying credentials", async () => {
    const secret = { metadata: { ...metadata, ownerReferences: [{ apiVersion: "v1", kind: "ConfigMap", name: "controller-config", uid: "config-owner" }] }, data: encode(await secretData(spec)) };
    const request = vi.fn().mockResolvedValue({ status: 200, body: secret });
    await expect(ensureSecret(request, "namespace", "release", spec, owner)).rejects.toThrow("another owner");
    expect(request).toHaveBeenCalledOnce();
  });
});

function clusterFixture(initial: Record<string, any> = {}) {
  const stored = new Map(Object.entries(initial));
  const request = vi.fn(async (method: string, path: string, body?: any) => {
    const name = decodeURIComponent(path.split("/").at(-1)!);
    if (method === "GET") return stored.has(name) ? { status: 200, body: stored.get(name) } : { status: 404 };
    if (method === "PATCH") {
      const secret = stored.get(name);
      const data = { ...secret.data, ...body.data };
      for (const [key, value] of Object.entries(data)) if (value === null) delete data[key];
      stored.set(name, { ...secret, metadata: { ...secret.metadata, ...body.metadata }, data });
      return { status: 200 };
    }
    if (method !== "POST") throw new Error(`Unexpected mutation ${method}`);
    if (stored.has(body.metadata.name)) return { status: 409 };
    stored.set(body.metadata.name, { metadata: body.metadata, data: encode(body.stringData) });
    return { status: 201 };
  });
  return { stored, request };
}

it("keeps distinct default Runner role credentials and matching Controller maps across bootstrap runs", async () => {
  const runnerAuth = { name: "runner-auth-init", kind: "runnerAuth" };
  const { stored, request } = clusterFixture();
  expect(await ensureSecret(request, "namespace", "release", runnerAuth, owner)).toBe("created");
  const secret = stored.get(runnerAuth.name);
  const data = secret.data;
  const read = (key: string) => Buffer.from(data[key], "base64").toString("utf8");
  const control = read("runner-control-token");
  const inbound = read("controller-http-token");
  expect(control).toMatch(/^[a-f0-9]{64}$/);
  expect(inbound).toMatch(/^[a-f0-9]{64}$/);
  expect(inbound).not.toBe(control);
  expect(JSON.parse(read("pool-tokens.json"))).toEqual({ default: control });
  expect(JSON.parse(read("pool-http-tokens.json"))).toEqual({ default: inbound });
  expect(await ensureSecret(request, "namespace", "release", runnerAuth, owner)).toBe("reused");
  expect(stored.get(runnerAuth.name)).toBe(secret);

  data["pool-http-tokens.json"] = data["pool-tokens.json"];
  await expect(ensureSecret(request, "namespace", "release", runnerAuth, owner)).rejects.toThrow("inconsistent Runner credentials");
  expect(request.mock.calls.map(([method]) => method)).toEqual(["GET", "POST", "GET", "GET"]);
});
const dbSpec = { name: "db-init", kind: "database", host: "postgres", username: "guard", database: "guard" };

describe("database, account and gateway bootstrap", () => {
  it("creates matching database fields once and preserves them on retry", async () => {
    const { stored, request } = clusterFixture();
    expect(await ensureSecret(request, "namespace", "release", dbSpec, owner)).toBe("created");
    const original = stored.get(dbSpec.name);
    const value = Buffer.from(original.data["postgres-password"], "base64").toString();
    expect(value).toMatch(/^[a-f0-9]{64}$/);
    expect(original.data.POSTGRES_PASSWORD).toBe(original.data["postgres-password"]);
    expect(Buffer.from(original.data["database-url"], "base64").toString()).toBe(`postgresql://guard:${value}@postgres:5432/guard`);
    expect(await ensureSecret(request, "namespace", "release", dbSpec, owner)).toBe("reused");
    expect(stored.get(dbSpec.name)).toBe(original);
    expect(request.mock.calls.filter(([method]) => method === "POST")).toHaveLength(1);
  });
  it("creates debuggable username/password account data without hash import", async () => {
    const data = await secretData({ kind: "account", username: "admin" });
    expect(data).toMatchObject({ username: "admin", password: "password" });
    expect(data.revision).toMatch(/^[a-f0-9-]{36}$/);
  });
  it("creates the LiteLLM database and gateway together and retains their keys", async () => {
    const database = { ...dbSpec, profile: "litellm" };
    const gateway = { name: "gateway-init", kind: "litellm", username: "admin", databaseSecret: "db-init" };
    const { stored, request } = clusterFixture();
    await ensureSecret(request, "namespace", "release", database, owner);
    await ensureSecret(request, "namespace", "release", gateway, owner);
    const original = stored.get(gateway.name);
    expect(original.data.UI_PASSWORD).toBe(original.data["ui-password"]);
    expect(await ensureSecret(request, "namespace", "release", gateway, owner)).toBe("reused");
    expect(stored.get(gateway.name)).toBe(original);
  });
  it("generates a new gateway against its initialized database", async () => {
    const { stored, request } = clusterFixture();
    await ensureSecret(request, "namespace", "release", dbSpec, owner);
    await ensureSecret(request, "namespace", "release", { name: "gateway-init", kind: "litellm", username: "admin", databaseSecret: "db-init" }, owner);
    const gateway = stored.get("gateway-init").data;
    expect(gateway["database-url"]).toBe(stored.get("db-init").data["database-url"]);
    expect(gateway.UI_PASSWORD).toBe(gateway["ui-password"]);
    expect(Buffer.from(gateway["master-key"], "base64").toString()).toMatch(/^sk-[a-f0-9]{64}$/);
  });
});

it("reuses unchanged account Secrets and replaces legacy credential fields", async () => {
  const spec = { name: "account-init", kind: "account", username: "admin" };
  const unmanaged = { metadata: {}, data: encode({ email: "old@example.com", "password-hash": "old-hash" }) };
  const { stored, request } = clusterFixture({ account: unmanaged });
  expect(await ensureSecret(request, "namespace", "release", spec, owner)).toBe("created");
  expect(stored.get("account-init").data).toEqual({ ...encode({ username: "admin", password: "password" }), revision: expect.any(String) });
  const revision = stored.get("account-init").data.revision;
  request.mockClear();
  expect(await ensureSecret(request, "namespace", "release", spec, owner)).toBe("reused");
  expect(stored.get("account-init").data.revision).toBe(revision);
  expect(request.mock.calls.map(([method]) => method)).toEqual(["GET"]);
  stored.get("account-init").data = encode({ email: "old@example.com", "password-hash": "old-hash", password: "different" });
  expect(await ensureSecret(request, "namespace", "release", spec, owner)).toBe("updated");
  expect(stored.get("account-init").data).toEqual({ ...encode({ username: "admin", password: "password" }), revision: expect.any(String) });
  expect(stored.get("account-init").data.revision).not.toBe(revision);
  expect(stored.get("account")).toBe(unmanaged);
});

it("does not overwrite an account Secret belonging to another release", async () => {
  const spec = { name: "account-init", kind: "account", username: "admin" };
  const { request } = clusterFixture({ "account-init": { metadata: {}, data: {} } });
  await expect(ensureSecret(request, "namespace", "release", spec, owner)).rejects.toThrow("another owner");
  expect(request.mock.calls.every(([method]) => method === "GET")).toBe(true);
});

it("refuses to reuse a gateway when its database credentials differ", async () => {
  const { stored, request } = clusterFixture();
  await ensureSecret(request, "namespace", "release", dbSpec, owner);
  const spec = { name: "gateway-init", kind: "litellm", username: "admin", databaseSecret: "db-init" };
  await ensureSecret(request, "namespace", "release", spec, owner);
  stored.get("db-init").data["database-url"] = Buffer.from("different").toString("base64");
  await expect(ensureSecret(request, "namespace", "release", spec, owner)).rejects.toThrow("no longer matches");
});
