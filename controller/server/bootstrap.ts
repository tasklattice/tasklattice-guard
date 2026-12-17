import { createLocalAccountIssuer } from "better-auth/db";

import type { ControllerAuth } from "./auth.js";
import { internalAccountEmail, usernameSchema } from "../shared/username.js";
import type { AccountRole } from "../shared/rbac.js";
import type { ProjectService } from "./services/projects.js";

type BootstrapAccountInput = {
  auth: ControllerAuth;
  username: string;
  password: string;
};

type BootstrapAccountState = {
  id: string;
  role: AccountRole;
  banned?: boolean;
  banReason?: string | null;
  banExpires?: Date | null;
  bootstrapRevision?: string | null;
};
const RESET_PENDING = "pending";

export function ensureBootstrapAdmin(input: BootstrapAccountInput) {
  return ensureBootstrapAccount(input, "admin");
}

export function ensureBootstrapUser(input: BootstrapAccountInput) {
  return ensureBootstrapAccount(input, "user");
}

async function ensureBootstrapAccount(
  input: BootstrapAccountInput,
  role: AccountRole,
  synchronization?: { revision: string; force: boolean },
): Promise<"created" | "updated" | undefined> {
  const username = usernameSchema.parse(input.username);
  const context = await input.auth.$context;
  const appliedRevision = synchronization && `applied:${synchronization.revision}`;
  if (!input.password || input.password.length < (context.options.emailAndPassword?.minPasswordLength ?? 8)) {
    throw new Error("Bootstrap password does not meet the configured minimum length.");
  }
  const existing = await context.adapter.findOne<BootstrapAccountState>({ model: "user", where: [{ field: "username", value: username }] });
  if (!existing) {
    const { user } = await input.auth.api.createUser({ body: {
      email: internalAccountEmail(username), password: input.password, name: "",
      role, data: { username },
    } });
    if (appliedRevision) await context.internalAdapter.updateUser(user.id, { bootstrapRevision: appliedRevision });
    return "created";
  }

  const accounts = await context.internalAdapter.findAccounts(existing.id);
  const credential = accounts.find(item => item.providerId === "credential" && item.issuer === createLocalAccountIssuer("credential"));
  // A null revision is an account from before revision tracking. Adopt the
  // current revision without revoking sessions if the account already matches.
  if (appliedRevision && !synchronization?.force
    && (existing.bootstrapRevision == null || existing.bootstrapRevision === appliedRevision)
    && existing.role === role && !existing.banned && !existing.banReason && !existing.banExpires
    && credential?.password && await context.password.verify({ hash: credential.password, password: input.password })) {
    if (existing.bootstrapRevision == null) {
      await context.internalAdapter.updateUser(existing.id, { bootstrapRevision: appliedRevision });
    }
    return;
  }

  // Credential changes and explicit resets revoke existing sessions.
  const password = await context.password.hash(input.password);
  // If a reset is interrupted, retry session revocation even if the password
  // and role already match on the next attempt.
  if (synchronization) await context.internalAdapter.updateUser(existing.id, { bootstrapRevision: RESET_PENDING });
  if (credential) await context.internalAdapter.updatePassword(existing.id, password);
  else await context.internalAdapter.linkAccount({
    providerId: "credential", issuer: createLocalAccountIssuer("credential"),
    accountId: existing.id, userId: existing.id, password,
  });
  await context.internalAdapter.updateUser(existing.id, {
    role, banned: false, banReason: null, banExpires: null,
  });
  await context.internalAdapter.deleteUserSessions(existing.id);
  if (appliedRevision) await context.internalAdapter.updateUser(existing.id, { bootstrapRevision: appliedRevision });
  return "updated";
}

// One coordinator serves startup and mounted-Secret refreshes. A Job rerun
// changes revision even when it writes the same password as last time.
export class BootstrapAccountSynchronizer {
  private applied = new Map<string, string>();
  constructor(private readonly auth: ControllerAuth,
    private readonly projects?: Pick<ProjectService, "ensureBootstrapMembership">) {}

  async synchronize(config: { bootstrapAdmin: Omit<BootstrapAccountInput, "auth"> & { revision?: string } | null;
    bootstrapUser: Omit<BootstrapAccountInput, "auth"> & { revision?: string; project?: string } | null }, { force = false } = {}) {
    const results: { role: string; username: string; status: "created" | "updated" }[] = [];
    for (const [role, account] of [
      ["admin", config.bootstrapAdmin],
      ["user", config.bootstrapUser],
    ] as const) {
      if (!account) continue;
      const signature = JSON.stringify(account);
      if (!force && this.applied.get(role) === signature) continue;
      const status = await ensureBootstrapAccount({ auth: this.auth, ...account }, role, { revision: account.revision ?? "", force });
      if (role === "user" && account.project) {
        if (!this.projects) throw new Error("Bootstrap Project provisioning is not configured.");
        await this.projects.ensureBootstrapMembership(account.username, account.project);
      }
      this.applied.set(role, signature);
      if (status) results.push({ role, username: account.username, status });
    }
    return results;
  }
}
